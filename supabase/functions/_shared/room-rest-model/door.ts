/**
 * Room resting-temperature model: the door between two connected rooms, read
 * from their humidity.
 *
 * When both rooms of a connection measure humidity, the difference between
 * their dew points takes two levels: close together while the door is open
 * and the rooms share air, apart while it is shut. The value that separates
 * the two levels is learned from the pair's own hours; no figure about the
 * difference is written here. Whether a connection's exchange is then allowed
 * to depend on the door is decided by the room's held-out forecast (view.ts),
 * never by the split alone: two levels can be found in any series.
 *
 * Pure: no database, no fitting. Missing humidity is ordinary input and
 * leaves an hour's door unknown. See docs/energy-optimisation/room-humidity.md.
 */
import type { HourlyRoomSeries } from "./hourly.ts";

/** Hours of known difference a pair needs before two levels are looked for: two days. */
export const DOOR_MIN_HOURS = 48;
/** Hours over which a plan's one door figure is averaged: the coming day. */
export const DOOR_PLAN_HOURS = 24;

/** Dew point from air temperature and relative humidity (Magnus formula), °C; NaN when either is unknown. */
export function dewPointC(temperatureC: number, humidityPct: number): number {
  if (!Number.isFinite(temperatureC) || !Number.isFinite(humidityPct) || !(humidityPct > 0) || humidityPct > 100) return NaN;
  const gamma = Math.log(humidityPct / 100) + 17.62 * temperatureC / (243.12 + temperatureC);
  return 243.12 * gamma / (17.62 - gamma);
}

/** This room's dew point less the connected room's, per hour; null when either room has no humidity at all. */
export function dewPointDifference(series: HourlyRoomSeries, peer: number): Float64Array | null {
  const own = series.humidity_pct, other = series.peer_humidity_pct?.[peer], count = series.room_c.length;
  if (!own || !other) return null;
  const out = new Float64Array(count).fill(NaN);
  for (let t = 0; t < count; t++) out[t] = dewPointC(series.room_c[t], own[t]) - dewPointC(series.peer_c[peer][t], other[t]);
  return out;
}

/** What a pair's own hours say about its door. */
export interface DoorSplit {
  /** The dew-point difference that separates the two levels, °C. */
  split_c: number;
  /** True when the door is open above the split: the level nearer zero is the one where the rooms share air. */
  open_above: boolean;
  /** Share of the pair's hours with the door open, recent hours counting for more. */
  open_share: number;
  /** The chance per hour that an open door shuts, and that a shut one opens, from the pair's own changes. */
  shuts_per_h: number;
  opens_per_h: number;
}

const weightAt = (t: number, newest: number, halfLifeH: number | null | undefined) => halfLifeH && halfLifeH > 0 ? Math.pow(0.5, (newest - t) / halfLifeH) : 1;

/**
 * Divide the hours before `to` into two levels by the one value that leaves
 * the least spread inside each (the least-squares split of a series in two),
 * recent hours counting for more. Null when too few hours are known.
 */
export function learnDoorSplit(difference: Float64Array, to = difference.length, halfLifeH?: number | null): DoorSplit | null {
  const rows: [value: number, weight: number][] = [];
  for (let t = 0; t < to && t < difference.length; t++) if (!Number.isNaN(difference[t])) rows.push([difference[t], weightAt(t, to - 1, halfLifeH)]);
  if (rows.length < DOOR_MIN_HOURS) return null;
  rows.sort((a, b) => a[0] - b[0]);
  let total = 0, sum = 0;
  for (const [value, weight] of rows) { total += weight; sum += weight * value; }
  let below = 0, belowSum = 0, best = -1, at = -1, lowWeight = 0, lowSum = 0;
  for (let i = 0; i + 1 < rows.length; i++) {
    below += rows[i][1];
    belowSum += rows[i][1] * rows[i][0];
    if (rows[i + 1][0] === rows[i][0]) continue;
    const gap = belowSum / below - (sum - belowSum) / (total - below), between = below * (total - below) * gap * gap;
    if (between > best) { best = between; at = i; lowWeight = below; lowSum = belowSum; }
  }
  // Every hour the same: there are no two levels.
  if (at < 0) return null;
  const low = lowSum / lowWeight, high = (sum - lowSum) / (total - lowWeight), openAbove = Math.abs(high) < Math.abs(low);
  const split: DoorSplit = { split_c: (rows[at][0] + rows[at + 1][0]) / 2, open_above: openAbove,
    open_share: (openAbove ? total - lowWeight : lowWeight) / total, shuts_per_h: 0, opens_per_h: 0 };
  // How often the door changes, counted over the same hours.
  const state = doorState(difference, split);
  let open = 0, shut = 0, shuts = 0, opens = 0;
  for (let t = 0; t + 1 < to && t + 1 < state.length; t++) {
    if (Number.isNaN(state[t] + state[t + 1])) continue;
    const weight = weightAt(t, to - 1, halfLifeH);
    if (state[t] === 1) { open += weight; if (state[t + 1] === 0) shuts += weight; }
    else { shut += weight; if (state[t + 1] === 1) opens += weight; }
  }
  split.shuts_per_h = open ? shuts / open : 0;
  split.opens_per_h = shut ? opens / shut : 0;
  return split;
}

/** Each hour's door by a learned split: 1 open, 0 shut, NaN unknown. */
export function doorState(difference: Float64Array, split: Pick<DoorSplit, "split_c" | "open_above">): Float64Array {
  return Float64Array.from(difference, value => Number.isNaN(value) ? NaN : (value > split.split_c) === split.open_above ? 1 : 0);
}

/** A step between two adjacent hours counts as open only when the door was open at both; unknown when either is. */
export const doorStepShare = (state: Float64Array, t: number): number =>
  Number.isNaN(state[t] + state[t + 1]) ? NaN : state[t] === 1 && state[t + 1] === 1 ? 1 : 0;

/** Where a door spends its time in the long run, from how often it changes; its share of open hours when it never has. */
export const doorUsualShare = (door: DoorSplit): number =>
  door.shuts_per_h + door.opens_per_h > 0 ? door.opens_per_h / (door.shuts_per_h + door.opens_per_h) : door.open_share;

/**
 * The share of time a door is taken to be open over the coming day, as one
 * figure: as last seen, drifting to its usual state at the pace its own
 * changes show, averaged over `hours`. `seen` is 1 or 0 and `ageH` how long
 * ago that was. One figure because the planner's room form has one exchange
 * per room for a whole plan; the backtest of 3 December 2026 found it as good
 * as the hour-by-hour drift.
 */
export function doorPlanShare(door: DoorSplit, seen: number, ageH: number, hours = DOOR_PLAN_HOURS): number {
  const usual = doorUsualShare(door), keep = Math.min(1, Math.max(0, 1 - door.shuts_per_h - door.opens_per_h));
  if (seen !== 0 && seen !== 1) return usual;
  let sum = 0;
  for (let h = 0; h < hours; h++) sum += usual + (seen - usual) * Math.pow(keep, Math.max(0, ageH) + h + 0.5);
  return Math.min(1, Math.max(0, sum / hours));
}

/** A connection's door over a history: each hour's state and what was learned from the hours before `to`. */
export interface RoomDoor { peer: string; state: Float64Array; split: DoorSplit }

/** The doors of the named connections that can be read at all: both rooms measure humidity and two levels were found. */
export function roomDoors(series: HourlyRoomSeries, peers: readonly string[], to = series.room_c.length, halfLifeH?: number | null): RoomDoor[] {
  const doors: RoomDoor[] = [];
  for (const peer of peers) {
    const j = series.peers.indexOf(peer), difference = j < 0 ? null : dewPointDifference(series, j), split = difference && learnDoorSplit(difference, to, halfLifeH);
    if (difference && split) doors.push({ peer, state: doorState(difference, split), split });
  }
  return doors;
}

/** Connected rooms whose door could be read: this room and that one both have some humidity. */
export const doorCandidates = (series: HourlyRoomSeries): string[] =>
  series.humidity_pct ? series.peers.filter((_peer, j) => !!series.peer_humidity_pct?.[j]) : [];
