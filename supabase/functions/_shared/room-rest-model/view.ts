/**
 * Room resting-temperature model: everything the Model tab shows for one room.
 *
 * Pure. The browser draws these numbers and series as given and fits nothing.
 * Every figure is computed from the same RoomRestModel; how a figure is worded
 * for the user never feeds back into the model.
 */
import { heatPumpDrawW } from "../planner/models/room/heat-pump-draw.ts";
import { fitHeatPumpDraw } from "./heat-pump-draw.ts";
import { bridgePeerGaps, hourlyRoomSeries, selectPeers, UNMOVING_HOURS, withDefaultHeatingDirection, withoutUnmovingReadings, type HourlyRoomSeries, type RoomRestRow } from "./hourly.ts";
import { fitRoomRest, type RoomRestModel, type RoomRestOptions } from "./fit.ts";
import { heaterCPerKwh, heaterOffChangeCPerH, holdingPowerKw, hourlyConnectedHeaterWarming, hourlyGivenWarming, hourlySunWarming, restTemperature, returnHalfLifeH, roomRestAtDoor, steadyLiftCPerKw, sunWarms } from "./forecast.ts";
import { doorCandidates, doorPlanShare, roomDoors, type DoorSplit, type RoomDoor } from "./door.ts";
import { chooseConnectedHeaters, withConnectedHeating, type ConnectedHeaterNote } from "./connected-heaters.ts";
import { SUN_WALLS, withWallIrradiance, type SunWall } from "./sun.ts";
import { heldOutRoomRestCheck, type RoomRestCheck } from "./evidence.ts";
import type { ThermometerChange } from "./thermometers.ts";

/** How current the stored hourly history is after a request. */
export interface RoomRestSync {
  /** Days listed as new or corrected that this request reduced. */
  reduced_days: number;
  /** Days still waiting; the caller repeats the sync while this is above zero. */
  pending_days: number;
  /** True when the newest readings could not be added; the stored history is still served. */
  failed: boolean;
  /** Where a failed sync stopped: listing what changed, reading the observations, or storing the hours. */
  step?: "list" | "read" | "store";
}

export interface RoomRestView {
  kind: "room_rest_v2";
  from_at: string | null;
  to_at: string | null;
  /** `unmoving`: hours of the room's thermometer left out because its reading did not move at all for UNMOVING_HOURS or more. */
  /** `assumed_heating`: hours of a reversible heat pump's electricity counted as heating because its
   * direction was not recorded and it was not summer. */
  hours: { total: number; usable: number; unmoving?: number; assumed_heating?: number };
  /** Connected rooms in the model, in its peer order. */
  peers: string[];
  /** Connected rooms that are not in the model. */
  omitted_peers: string[];
  /** Share of this room's usable hours in which each connected room's thermometer was present. */
  peer_coverage: { key: string; share: number }[];
  /** Null when the history has fewer usable hours than the model has numbers. */
  model: RoomRestModel | null;
  numbers: null | {
    return_half_life_h: number | null;
    heater_c_per_kwh: number | null;
    /** A heat pump's warming per kWh at the cold and the warm end of the outdoor temperatures it
     * has run in; `heater_c_per_kwh` is then the cold end's. Null or absent for any other heater. */
    heater_by_outdoor?: null | { cold_c: number; cold_c_per_kwh: number; warm_c: number; warm_c_per_kwh: number };
    /** A heat pump's learned draw while it heats at its own setting, from the line plans use
     * (heat-pump-draw.ts): at `outdoor_c`, with the room at the cold and the warm end of the
     * temperatures it was measured over, and how much less it draws for every 5 °C milder outdoors.
     * Null or absent where none is learned. */
    heat_pump_draw?: null | { outdoor_c: number; cold_room_c: number; cold_room_w: number; warm_room_c: number; warm_room_w: number;
      less_w_per_5c_milder: number; hours: number; error_w: number };
    steady_lift_c_per_kw: number | null;
    full_power_lift_c: number | null;
    /** Warming from strong sun (SUN_REFERENCE_W_M2) on the wall the room is warmed through most, °C per hour;
     * 0 when the room shows none, null when the sun is not modelled. `sun_wall` is that wall. */
    sun_c_per_h: number | null;
    sun_wall: SunWall | null;
    /** How far where the room settles moves per °C of a lasting change outdoors, connected rooms unchanged:
     * the outdoor share and the surroundings' share of the return rate. Null with no measurable return;
     * absent from a reply written before the surroundings followed the weather. */
    rest_c_per_outdoor_c?: number | null;
  };
  /** The newest hour with every reading, and what the model says about it. */
  now: null | {
    at: string;
    room_c: number;
    outdoor_c: number;
    peer_c: number[];
    /** The sun's warming in that hour, °C per hour; null when the sun is not modelled. */
    sun_c_per_h: number | null;
    /** Where the room settles with its heater off; null with no measurable return. */
    rest_c: number | null;
    /** Change with the heater off at the room's present temperature, °C/h; negative is cooling. */
    heater_off_change_c_per_h: number;
    /** Continuous power, and its daily electricity, that keeps the present temperature
     * in the present surroundings with the last 24 hours' mean sun. */
    hold_kw: number | null;
    hold_kwh_per_day: number | null;
  };
  check: RoomRestCheck | null;
  /** Each connected room whose door could be read from the two rooms' humidity, and whether the model uses it.
   * Absent when the room or all its connected rooms have no humidity. Every other figure of the view is the
   * model with each used door as it is now (`open_now`). */
  doors?: RoomRestDoorView[];
  /** Each connected room's heater that was looked at as an input to this room, and whether the model uses it.
   * Absent when no connected room has a heater that has run. Every figure of the view is the model with
   * the ones it uses, which is also what a plan uses, each such heater running as it usually does. */
  connected_heaters?: RoomRestConnectedHeaterView[];
  /** True when the room's stored humidity could not be read: the room is then modelled as one with no humidity sensor. */
  humidity_unread?: boolean;
  /** How current the stored history behind this view is; absent when the view was built from rows directly. */
  history?: RoomRestSync;
  /** Each exchange of the room's thermometer in the history, oldest first, and the
   * shift applied to earlier readings for it; absent when there was none. */
  thermometers?: { at: string; offset_c: number | null; settling_hours?: number }[];
}

/** What the Model tab says about one connected room's heater as an input to the room. */
export interface RoomRestConnectedHeaterView extends ConnectedHeaterNote {
  /** What it gives the room: °C per hour while it runs (a heat pump), or °C per kWh it uses. Present when used. */
  c_per_h_running?: number;
  c_per_kwh?: number;
}

/** What the Model tab says about the door between the room and one connected room. */
export interface RoomRestDoorView {
  peer: string;
  used: boolean;
  /** Why the door is not used: `too_little` shared humidity to find or test two levels, or `no_gain`:
   * using the two levels did not make the held-out forecast better. Absent when it is used. */
  reason?: "too_little" | "no_gain";
  /** The door in the newest hour both rooms' humidity is known: true open, false shut, null not known. */
  open_now?: boolean | null;
  /** Share of recent hours with the door open, 0 to 1. */
  open_share?: number;
  /** The share of the coming day a plan made now takes the door to be open, 0 to 1; null when the door is not known now. */
  plan_open_share?: number | null;
  /** The connection's exchange with the door open and with it shut, per hour. */
  open_per_h?: number;
  shut_per_h?: number;
}

/** Compact hourly history, for analysis outside the model. */
export interface RoomRestHours {
  kind: "room_rest_hours_v2";
  start_hour: number;
  peers: string[];
  room_c: (number | null)[];
  outdoor_c: (number | null)[];
  heater_kw: (number | null)[];
  /** Electricity not recorded as cooling, kW; `heater_kw` is the part recorded as heating. */
  undirected_kw: (number | null)[];
  /** Mean global irradiance on the horizontal, W/m². */
  solar_w_m2: (number | null)[];
  peer_c: (number | null)[][];
  /** Mean relative humidity, %, from the room's humidity sensor. Absent when the room has none stored. */
  humidity_pct?: (number | null)[];
  /** The hour's highest relative humidity reading, %. */
  humidity_max_pct?: (number | null)[];
  /** Each connected room's mean relative humidity, in `peers` order; null for one with none stored. */
  peer_humidity_pct?: ((number | null)[] | null)[];
  /** Exchanges of the room's thermometer; `room_c` already carries their shifts. Absent when there was none. */
  thermometers?: ThermometerChange[];
}

const HOUR_MS = 3_600_000;
/** The irradiance the sun's warming is quoted at: strong sun on a wall. */
export const SUN_REFERENCE_W_M2 = 500;
/** A connected room is used from the start when its thermometer covers this share of the room's usable hours. */
const PEER_SHARE = 0.8;
/** A sparser connected room is added only when it improves the held-out forecast by this factor. */
const PEER_IMPROVEMENT = 0.95;
/** A door is used only when it improves the held-out forecast by the same factor: two levels can be
 * found in any series of humidity, so the split alone is no evidence of a door. */
const DOOR_IMPROVEMENT = PEER_IMPROVEMENT;
const round = (value: number, digits = 3) => { const scale = 10 ** digits; return Math.round(value * scale) / scale; };
const optional = (value: number | null, digits = 3) => value === null || !Number.isFinite(value) ? null : round(value, digits);
const at = (hour: number) => new Date(hour * HOUR_MS).toISOString();

/** Connected rooms that are mostly present, then any sparser one that makes
 * held-out forecasts better. Using a sparse neighbour costs the hours it is
 * missing, so it has to earn its place; the rule is the same for every room. */
function peerShares(series: HourlyRoomSeries): number[] {
  let usable = 0;
  const seen = series.peers.map(() => 0);
  for (let t = 0; t < series.room_c.length; t++) {
    if (Number.isNaN(series.room_c[t] + series.outdoor_c[t])) continue;
    usable++;
    for (let j = 0; j < seen.length; j++) if (!Number.isNaN(series.peer_c[j][t])) seen[j]++;
  }
  return seen.map(count => usable ? count / usable : 0);
}

function choosePeers(all: HourlyRoomSeries, options: RoomRestOptions): { peers: string[]; coverage: { key: string; share: number }[] } {
  const shares = peerShares(all);
  const coverage = all.peers.map((key, j) => ({ key, share: shares[j] }));
  let chosen = coverage.filter(peer => peer.share >= PEER_SHARE).map(peer => peer.key);
  const sparse = coverage.filter(peer => peer.share > 0 && peer.share < PEER_SHARE).sort((a, b) => b.share - a.share);
  if (!sparse.length) return { peers: chosen, coverage };
  const error = (peers: string[]) => {
    const check = heldOutRoomRestCheck(selectPeers(all, peers), options);
    return check && check.forecast_hours >= 48 ? check.forecast_error_c : null;
  };
  let best = error(chosen);
  for (const candidate of sparse) {
    const trial = all.peers.filter(key => chosen.includes(key) || key === candidate.key), trialError = error(trial);
    if (trialError !== null && (best === null || trialError < PEER_IMPROVEMENT * best)) { chosen = trial; best = trialError; }
  }
  return { peers: chosen, coverage };
}

/** `unmoving_hours`: 0 keeps readings that do not move; default UNMOVING_HOURS.
 * `default_heating`: false counts only electricity recorded as heating. */
export type RoomRestViewOptions = RoomRestOptions & { unmoving_hours?: number; default_heating?: boolean;
  /** Exchanges of the room's thermometer already applied to `recorded`, to be reported with the view. */
  thermometers?: readonly ThermometerChange[] };

/** A room's history made ready for the fit, and the fit: the one path from stored hours to a model.
 * The Model tab's view and the fit that planning reads (planning.ts) are both made from this. */
export interface RoomRestFit {
  /** The history the model was fitted on: its chosen connected rooms only, short gaps in them bridged. */
  series: HourlyRoomSeries;
  /** The same with every connected room, for the ones left out. */
  all: HourlyRoomSeries;
  peers: string[];
  /** Share of this room's usable hours with each connected room's measured reading, in `all.peers` order. */
  present: number[];
  unmoving: number;
  assumed_heating: number;
  /** Null when the history has fewer usable hours than the model has numbers. */
  model: RoomRestModel | null;
  /** The doors the model uses, with each hour's state, and what was decided about every door that could be read. */
  doors: RoomDoor[];
  door_notes: { peer: string; used: boolean; reason?: "too_little" | "no_gain" }[];
  /** The model with each used door's exchange in two figures; null when no door is used. `model` is always
   * the model without doors, which is what a plan falls back to when a door's humidity is missing. */
  door_model: RoomRestModel | null;
  /** Every connected room's heater that was looked at as an input, and what was decided about it. */
  connected_heaters: ConnectedHeaterNote[];
  /** The model given the connected heaters that earned their place, with the doors in use; null when
   * none did. It is what the Model tab shows and what is stored for a plan beside `model` and
   * `door_model`, which are exactly what they are without it (stored.ts). */
  connected_model: RoomRestModel | null;
}

/**
 * Which connected rooms' doors the model uses. A door can be read when both rooms have humidity and
 * their dew-point difference shows two levels; it is used when that makes the room's held-out forecast
 * better, one connection after another. The rule is the same for every room and never fails a fit:
 * with no humidity, too little of it, or no gain, the room is fitted as before.
 */
function chooseDoors(series: HourlyRoomSeries, options: RoomRestOptions): Pick<RoomRestFit, "doors" | "door_notes" | "door_model"> {
  const candidates = doorCandidates(series), none = { doors: [], door_notes: [], door_model: null };
  if (!candidates.length) return none;
  const halfLifeH = options.recency_half_life_days ? options.recency_half_life_days * 24 : null, heldOut = series.room_c.length - 14 * 24;
  const error = (peers: string[]) => { const check = heldOutRoomRestCheck(series, options, 14, peers); return check && check.forecast_hours >= 48 ? check.forecast_error_c : null; };
  let best = error([]);
  const chosen: string[] = [], notes: RoomRestFit["door_notes"] = [];
  for (const peer of candidates) {
    // Two levels have to be found in the hours the held-out check learns from, not only in the whole history.
    if (best === null || !roomDoors(series, [peer], heldOut, halfLifeH).length) { notes.push({ peer, used: false, reason: "too_little" }); continue; }
    const trial = error([...chosen, peer]);
    if (trial !== null && trial < DOOR_IMPROVEMENT * best) { chosen.push(peer); best = trial; notes.push({ peer, used: true }); }
    else notes.push({ peer, used: false, reason: "no_gain" });
  }
  if (!chosen.length) return { ...none, door_notes: notes };
  const doors = roomDoors(series, chosen, series.room_c.length, halfLifeH);
  const model = fitRoomRest(series, { ...options, doors: doors.map(door => ({ peer: door.peer, state: door.state, open_share: door.split.open_share })) });
  return model?.doors?.length ? { doors, door_notes: notes, door_model: model }
    : { ...none, door_notes: notes.map(note => note.used ? { peer: note.peer, used: false, reason: "too_little" as const } : note) };
}

/**
 * Which connected rooms' heaters the room's model is given, and the model with them
 * (connected-heaters.ts). Their electricity is in the history only when it was read beside it,
 * which the Model tab's view does; without it nothing is tried and nothing changes.
 */
function chooseConnected(series: HourlyRoomSeries, options: RoomRestOptions, model: RoomRestModel, doors: readonly RoomDoor[]): Pick<RoomRestFit, "connected_heaters" | "connected_model"> {
  const lagH = model.heater?.lag_h ?? 0, { inputs, notes } = chooseConnectedHeaters(series, options, lagH);
  if (!inputs.length) return { connected_heaters: notes, connected_model: null };
  const fitted = fitRoomRest(series, { ...options, lags_h: [lagH], connected_heaters: inputs,
    doors: doors.length ? doors.map(door => ({ peer: door.peer, state: door.state, open_share: door.split.open_share })) : null });
  return fitted?.connected_heaters?.length ? { connected_heaters: notes, connected_model: fitted }
    : { connected_heaters: notes.map(note => note.used ? { peer: note.peer, heat_pump: note.heat_pump, used: false, reason: "too_little" as const } : note), connected_model: null };
}

/** The newest hour in which a door's state is known, and that state; null when it never is. */
export function doorLastSeen(door: RoomDoor): { at: number; open: boolean } | null {
  for (let t = door.state.length - 1; t >= 0; t--) if (!Number.isNaN(door.state[t])) return { at: t, open: door.state[t] === 1 };
  return null;
}

export function fitRoomRestHistory(recorded: HourlyRoomSeries, options: RoomRestViewOptions = {}): RoomRestFit {
  // A thermometer that repeats one reading for half a day is not measuring the room.
  const directed = options.default_heating === false ? { series: recorded, assumed: 0 } : withDefaultHeatingDirection(recorded, options.location?.latitude);
  const { series: measured, removed } = withoutUnmovingReadings(directed.series, options.unmoving_hours ?? UNMOVING_HOURS);
  // The shares shown are of measured readings; the model also uses short bridged gaps.
  const present = peerShares(measured), heated = withConnectedHeating(bridgePeerGaps(measured), options.location?.latitude);
  // Where the sun stood in each hour is worked out once for every fit and trial below.
  const all = options.location ? withWallIrradiance(heated, options.location) : heated;
  const { peers } = choosePeers(all, options), series = selectPeers(all, peers);
  const fitted = fitRoomRest(series, options);
  // A heat pump's draw is learned beside the room model from the same hours (heat-pump-draw.ts).
  const draw = fitted && options.heater_follows_outdoor ? fitHeatPumpDraw(series, options) : null;
  const model = fitted && draw ? { ...fitted, heat_pump_draw: draw } : fitted;
  const doors = model ? chooseDoors(series, options) : { doors: [], door_notes: [], door_model: null };
  return { series, all, peers, present, unmoving: removed, assumed_heating: directed.assumed, model, ...doors,
    ...(model ? chooseConnected(series, options, model, doors.doors) : { connected_heaters: [], connected_model: null }) };
}

export const roomRestViewFromSeries = (recorded: HourlyRoomSeries, options: RoomRestViewOptions = {}): RoomRestView =>
  roomRestViewFromFit(fitRoomRestHistory(recorded, options), options);

export function roomRestViewFromFit(fit: RoomRestFit, options: RoomRestViewOptions = {}): RoomRestView {
  const { series, all, peers } = fit, count = series.room_c.length;
  // Every figure below is the model with each used door as it is now; without doors it is the model itself.
  const seen = fit.doors.map(door => ({ door, last: doorLastSeen(door) }));
  // With connected heaters in use it is the model given them, which carries the doors in use as well.
  const fitted = fit.connected_model ?? fit.door_model;
  const model = fitted ? roomRestAtDoor(fitted, Object.fromEntries(seen.map(({ door, last }) => [door.peer, last ? Number(last.open) : null]))) : fit.model;
  const connected = (fit.connected_model?.connected_heaters ?? []).map(({ peer, form }) => ({ peer, form }));
  const doorViews: RoomRestDoorView[] = fit.door_notes.map(note => {
    const known = seen.find(entry => entry.door.peer === note.peer), rates = (fit.connected_model?.doors ?? fit.door_model?.doors)?.find(entry => entry.peer === note.peer);
    if (!note.used || !known || !rates) return { peer: note.peer, used: false, reason: note.reason ?? "too_little" };
    const split: DoorSplit = known.door.split, last = known.last;
    return { peer: note.peer, used: true, open_now: last ? last.open : null, open_share: round(split.open_share, 2),
      plan_open_share: last ? round(doorPlanShare(split, Number(last.open), count - 1 - last.at), 2) : null,
      open_per_h: round(rates.open_per_h, 4), shut_per_h: round(rates.shut_per_h, 4) };
  });
  const coverage = all.peers.map((key, j) => ({ key, share: fit.present[j] }));
  let usable = 0;
  const complete = (t: number) => !Number.isNaN(series.room_c[t] + series.outdoor_c[t]) && series.peer_c.every(values => !Number.isNaN(values[t]));
  for (let t = 0; t < count; t++) if (complete(t)) usable++;
  const view: RoomRestView = { kind: "room_rest_v2", from_at: count ? at(series.start_hour) : null,
    to_at: count ? at(series.start_hour + count) : null, hours: { total: count, usable, unmoving: fit.unmoving, assumed_heating: fit.assumed_heating }, peers,
    omitted_peers: all.peers.filter(key => !peers.includes(key)),
    peer_coverage: coverage.map(peer => ({ key: peer.key, share: round(peer.share, 2) })), model: null, numbers: null, now: null, check: null,
    ...(doorViews.length ? { doors: doorViews } : {}),
    ...(fit.connected_heaters.length ? { connected_heaters: fit.connected_heaters.map((note): RoomRestConnectedHeaterView => {
      const rate = note.used ? fit.connected_model?.connected_heaters?.find(entry => entry.peer === note.peer) : undefined;
      return { ...note, ...(rate?.form === "runs" ? { c_per_h_running: round(rate.c_per_h_running ?? 0, 2) } : rate ? { c_per_kwh: round(rate.c_per_kwh ?? 0, 2) } : {}) };
    }) } : {}),
    ...(options.thermometers?.length ? { thermometers: options.thermometers.map(change => ({ at: at(change.hour), offset_c: change.offset_c,
      ...(change.settling_hours ? { settling_hours: change.settling_hours } : {}) })) } : {}) };
  if (!model) return view;
  const lift = steadyLiftCPerKw(model), sunny = sunWarms(model), sun = hourlySunWarming(series, model, options.location);
  // What the room is given whatever its own temperature: the sun, surroundings that follow the last day outdoors,
  // and the connected heaters the model uses. A connected room's history can be a day behind this room's, so
  // for the newest hour a connected heater is taken as it was when last known.
  const given = hourlyGivenWarming(series, model, options.location, true);
  const wall = model.sun ? SUN_WALLS.reduce((best, key) => model.sun![key] > model.sun![best] ? key : best) : null;
  const line = model.heater?.outdoor;
  // The draw line is learned beside the model without doors or connected heaters, so it is read from there.
  const draw = fit.model?.heat_pump_draw, drawAt = draw ? Math.min(draw.outdoor_range_c[1], Math.max(draw.outdoor_range_c[0], 0)) : 0;
  view.model = model;
  view.numbers = { return_half_life_h: optional(returnHalfLifeH(model), 2), heater_c_per_kwh: optional(model.heater?.c_per_kwh ?? null),
    heater_by_outdoor: line ? { cold_c: round(line.from_c, 1), cold_c_per_kwh: round(heaterCPerKwh(model, line.from_c)), warm_c: round(line.to_c, 1), warm_c_per_kwh: round(heaterCPerKwh(model, line.to_c)) } : null,
    heat_pump_draw: draw ? { outdoor_c: round(drawAt, 1), cold_room_c: round(draw.room_range_c[0], 1), cold_room_w: Math.round(heatPumpDrawW(draw, draw.room_range_c[0], drawAt)),
      warm_room_c: round(draw.room_range_c[1], 1), warm_room_w: Math.round(heatPumpDrawW(draw, draw.room_range_c[1], drawAt)),
      less_w_per_5c_milder: Math.round(-5 * draw.w_per_outdoor_c), hours: draw.hours, error_w: Math.round(draw.error_w) } : null,
    steady_lift_c_per_kw: optional(lift, 2), full_power_lift_c: optional(lift === null || !model.heater ? null : lift * model.heater.rated_kw, 1),
    sun_c_per_h: model.sun && wall ? round(model.sun[wall] * SUN_REFERENCE_W_M2, 2) : null, sun_wall: sunny ? wall : null,
    rest_c_per_outdoor_c: model.return_per_h > 1e-9 ? round((model.outdoor_per_h + (model.outdoor_day_per_h ?? 0)) / model.return_per_h, 2) : null };
  // The newest hour with every reading the model uses; unknown irradiance is not darkness.
  let last = count - 1;
  while (last >= 0 && !(complete(last) && !Number.isNaN(given[last]))) last--;
  if (last >= 0) {
    const room = series.room_c[last], outdoor = series.outdoor_c[last], peerC = series.peer_c.map(values => values[last]);
    // A day's electricity depends on the day's sun, not on this hour's; and likewise on how much of
    // the day the connected heaters ran, not on whether one is running in this hour.
    let daySun = 0, sunHours = 0, dayHeaters = 0, heaterHours = 0;
    const heaters = hourlyConnectedHeaterWarming(series, model, true), heatersAt = (t: number) => heaters.reduce((sum, values) => sum + values[t], 0);
    for (let t = Math.max(0, last - 23); t <= last; t++) {
      if (!Number.isNaN(sun[t])) { daySun += sun[t]; sunHours++; }
      if (heaters.length && !Number.isNaN(heatersAt(t))) { dayHeaters += heatersAt(t); heaterHours++; }
    }
    const hold = holdingPowerKw(model, room, outdoor, peerC, (sunHours ? daySun / sunHours : 0) + given[last] - sun[last] +
      (heaters.length ? (heaterHours ? dayHeaters / heaterHours : 0) - heatersAt(last) : 0));
    view.now = { at: at(series.start_hour + last), room_c: round(room, 2), outdoor_c: round(outdoor, 2), peer_c: peerC.map(value => round(value, 2)),
      sun_c_per_h: model.sun ? round(sun[last]) : null,
      rest_c: optional(restTemperature(model, outdoor, peerC, given[last]), 2), heater_off_change_c_per_h: round(heaterOffChangeCPerH(model, room, outdoor, peerC, given[last])),
      hold_kw: optional(hold), hold_kwh_per_day: optional(hold === null ? null : hold * 24, 1) };
  }
  // What the tab shows tests the room's model and nothing of a plan (owner, 14 December 2026): each forecast
  // is given the connected rooms' temperatures as measured, like the choices above (which connected rooms and
  // doors the model uses). How a plan forecasts connected rooms is planning's own and is not judged here.
  const check = heldOutRoomRestCheck(series, connected.length ? { ...options, connected_heaters: connected } : options, 14, fit.doors.map(door => door.peer), "measured");
  const series2 = (values: (number | null)[]) => values.map(value => optional(value, 2));
  view.check = check && { ...check, forecast_error_c: optional(check.forecast_error_c, 2), forecast_match: optional(check.forecast_match, 2),
    unchanged_error_c: optional(check.unchanged_error_c, 2), metered_kwh: optional(check.metered_kwh, 1), model_kwh: optional(check.model_kwh, 1),
    daily: check.daily.map(day => ({ hour: day.hour, metered_kwh: optional(day.metered_kwh, 2), model_kwh: optional(day.model_kwh, 2) })),
    measured_c: series2(check.measured_c), model_c: series2(check.model_c), heater_kw: series2(check.heater_kw) };
  return view;
}

export const roomRestView = (rows: readonly RoomRestRow[], peers: readonly string[], options: RoomRestViewOptions = {}): RoomRestView =>
  roomRestViewFromSeries(hourlyRoomSeries(rows, peers), options);

export const roomRestHours = (rows: readonly RoomRestRow[], peers: readonly string[]): RoomRestHours =>
  roomRestHoursFromSeries(hourlyRoomSeries(rows, peers));

export function roomRestHoursFromSeries(series: HourlyRoomSeries, thermometers: readonly ThermometerChange[] = []): RoomRestHours {
  const compact = (values: Float64Array, digits: number) => Array.from(values, value => Number.isNaN(value) ? null : round(value, digits));
  return { kind: "room_rest_hours_v2", start_hour: series.start_hour, peers: series.peers, room_c: compact(series.room_c, 2),
    outdoor_c: compact(series.outdoor_c, 2), heater_kw: compact(series.heater_kw, 3), undirected_kw: compact(series.undirected_kw, 3), solar_w_m2: compact(series.solar_w_m2, 0),
    peer_c: series.peer_c.map(values => compact(values, 2)),
    ...(series.humidity_pct ? { humidity_pct: compact(series.humidity_pct, 1) } : {}),
    ...(series.humidity_max_pct ? { humidity_max_pct: compact(series.humidity_max_pct, 1) } : {}),
    ...(series.peer_humidity_pct ? { peer_humidity_pct: series.peer_humidity_pct.map(values => values ? compact(values, 1) : null) } : {}),
    ...(thermometers.length ? { thermometers: [...thermometers] } : {}) };
}

/** One series from an export's pieces of a room's hours: the inverse of `roomRestHoursFromSeries`.
 * Hours no piece covers stay missing; the newest piece names the connected rooms. */
export function hourlySeriesFromHours(pieces: readonly RoomRestHours[]): HourlyRoomSeries {
  const values = (list: readonly (number | null)[]) => Float64Array.from(list, value => value === null ? NaN : value);
  const parts = [...pieces].sort((a, b) => a.start_hour - b.start_hour), peers = parts[parts.length - 1].peers;
  const start = parts[0].start_hour, end = Math.max(...parts.map(part => part.start_hour + part.room_c.length));
  const blank = () => new Float64Array(end - start).fill(NaN);
  const out: HourlyRoomSeries = { start_hour: start, peers, room_c: blank(), outdoor_c: blank(), heater_kw: blank(), undirected_kw: blank(), solar_w_m2: blank(), peer_c: peers.map(blank) };
  for (const part of parts) {
    const at = part.start_hour - start;
    out.room_c.set(values(part.room_c), at);
    out.outdoor_c.set(values(part.outdoor_c), at);
    out.heater_kw.set(values(part.heater_kw), at);
    // Exports made before 29 November 2026 carry no irradiance.
    if (part.solar_w_m2) out.solar_w_m2.set(values(part.solar_w_m2), at);
    // Exports made before the heat pump direction default carry only recorded heating.
    out.undirected_kw.set(values(part.undirected_kw ?? part.heater_kw), at);
    peers.forEach((key, j) => { const from = part.peers.indexOf(key); if (from >= 0) out.peer_c[j].set(values(part.peer_c[from]), at); });
    // Humidity is in an export only for a room that has some stored.
    if (part.humidity_pct) (out.humidity_pct ??= blank()).set(values(part.humidity_pct), at);
    if (part.humidity_max_pct) (out.humidity_max_pct ??= blank()).set(values(part.humidity_max_pct), at);
    if (part.peer_humidity_pct) peers.forEach((key, j) => {
      const from = part.peers.indexOf(key), stored = from >= 0 ? part.peer_humidity_pct![from] : null;
      if (stored) ((out.peer_humidity_pct ??= peers.map(() => null))[j] ??= blank()).set(values(stored), at);
    });
  }
  return out;
}
