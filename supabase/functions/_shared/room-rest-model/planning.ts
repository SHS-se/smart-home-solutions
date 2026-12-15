/**
 * Room resting-temperature model: what planning reads.
 *
 * A stored fit is the model and one reference table for each connected room
 * the model reads. From it and the plan's weather this builds, for every
 * interval of a plan, the two things the planner's room form needs beside the
 * outdoor temperature: the temperature the room exchanges heat with, and the
 * warming it is given whatever its own temperature. Nothing here fits,
 * searches the history or reads the database, and nothing here may import a
 * module that does (tests/planner-component-boundaries.test.ts). A missing
 * reading never throws: it is replaced by the nearest thing known and reported.
 * See docs/energy-optimisation/room-rest-model.md, "Switching planning to this model".
 */
import { type ConnectedRoomCooling, forecastConnectedRoom, type ConnectedRoomReference } from "./connected.ts";
import { connectedHeaterAhead, usableConnectedHeaterReference, type ConnectedHeaterReference } from "./connected-heater-plan.ts";
import { dewPointC, doorPlanShare, type DoorSplit } from "./door.ts";
import type { ConnectedHeaterInput, RoomRestModel } from "./fit.ts";
import { holdingPowerKw, plannerRoomModel, roomRestAtDoor, stepRoomRest, sunWarmingCPerH, sunWarms, surroundingsFollow, surroundingsWarmingCPerH } from "./forecast.ts";
import { OUTDOOR_DAY_HOURS } from "./hourly.ts";
import { type SunLocation, wallIrradianceAt } from "./sun.ts";

const HOUR_MS = 3_600_000, QUARTER_MS = 900_000;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** One room's fit as it is stored for planning. */
export interface StoredRoomRest {
  room_key: string;
  /** Null when the room's history is still too short to fit. */
  model: RoomRestModel | null;
  /** For each connected room in the model, its reference temperatures (connected.ts). */
  peer_references: Record<string, ConnectedRoomReference | null>;
  fitted_at: string | null;
  /** The model whose exchange with some connected rooms depends on their doors, with what was learned
   * of each door; null or absent when the room uses no door. `model` is always the model without
   * doors: what the room is planned from when a door's humidity is missing. */
  door?: StoredRoomDoor | null;
  /** The model given the connected rooms' heaters that earned their place, with how each of them usually
   * runs; null or absent when the room uses none. `model` is always the model without them: what the room
   * is planned from when a heater's usual running is not known. */
  connected?: StoredRoomConnected | null;
}

/** A room's door model as it is stored beside the model without doors (inside the stored model, as `door`). */
export interface StoredRoomDoor { model: RoomRestModel; connections: (DoorSplit & { peer: string })[] }

/**
 * A room's model with connected rooms' heaters as it is stored beside the model without them (inside the
 * stored model, as `connected`). `model.connected_heaters` holds what each gives the room; `heaters` holds,
 * in the same order, how each usually runs by time of day and outdoor temperature, null when its history
 * could not show it. When doors are in use, `model` carries their two figures as the door model does.
 */
export interface StoredRoomConnected { model: RoomRestModel; heaters: (ConnectedHeaterInput & { running: ConnectedHeaterReference | null })[] }

/** A stored row as planning may use it; anything malformed is treated as not fitted. */
export function readStoredRoomRest(row: unknown): StoredRoomRest | null {
  const value = row as { room_key?: unknown; model?: unknown; peer_references?: unknown; fitted_at?: unknown } | null;
  if (!value || typeof value.room_key !== "string" || !value.room_key) return null;
  const model = value.model as (RoomRestModel & { door?: unknown; connected?: unknown }) | null | undefined, usable = usableModel(model);
  const references = value.peer_references && typeof value.peer_references === "object" && !Array.isArray(value.peer_references)
    ? value.peer_references as Record<string, ConnectedRoomReference | null> : {};
  return { room_key: value.room_key, model: usable ? model! : null, peer_references: references,
    fitted_at: typeof value.fitted_at === "string" ? value.fitted_at : null, door: usable ? readStoredDoor(model!.door) : null,
    connected: usable ? readStoredConnected(model!.connected) : null };
}

/** A malformed model with connected heaters is none: the room is then planned from its model without them. */
function readStoredConnected(input: unknown): StoredRoomConnected | null {
  const value = input as { model?: RoomRestModel; heaters?: unknown } | null | undefined;
  if (!value || typeof value !== "object" || !usableModel(value.model) || !Array.isArray(value.heaters) || !value.heaters.length) return null;
  const model = value.model!, rates = model.connected_heaters, heaters = value.heaters as StoredRoomConnected["heaters"];
  if (!Array.isArray(rates) || rates.length !== heaters.length) return null;
  const sound = heaters.every((heater, k) => !!heater && typeof heater.peer === "string" && (heater.form === "runs" || heater.form === "kwh") &&
    rates[k]?.peer === heater.peer && rates[k]?.form === heater.form && finite(connectedHeaterRate(model, k)) && connectedHeaterRate(model, k) >= 0);
  if (!sound) return null;
  const doors = model.doors;
  if (doors !== undefined && !(Array.isArray(doors) && doors.every(door => !!door && model.peers.includes(door.peer) && finite(door.open_per_h) && door.open_per_h >= 0 && finite(door.shut_per_h) && door.shut_per_h >= 0))) return null;
  return { model, heaters: heaters.map(heater => ({ peer: heater.peer, form: heater.form, running: usableConnectedHeaterReference(heater.running) ? heater.running : null })) };
}

/** What the model's `k`th connected heater gives the room: °C per hour while it runs, or °C per kWh. */
const connectedHeaterRate = (model: RoomRestModel, k: number): number => {
  const rate = model.connected_heaters?.[k];
  return rate ? rate.form === "runs" ? rate.c_per_h_running ?? NaN : rate.c_per_kwh ?? NaN : NaN;
};

/** A malformed door model is no door model: the room is then planned from its model without doors. */
function readStoredDoor(input: unknown): StoredRoomDoor | null {
  const value = input as { model?: RoomRestModel; connections?: unknown } | null | undefined;
  if (!value || typeof value !== "object" || !usableModel(value.model) || !Array.isArray(value.connections) || !value.connections.length) return null;
  const model = value.model!, rates = model.doors;
  if (!Array.isArray(rates) || !rates.every(door => !!door && model.peers.includes(door.peer) && finite(door.open_per_h) && door.open_per_h >= 0 && finite(door.shut_per_h) && door.shut_per_h >= 0)) return null;
  const connections = value.connections as (DoorSplit & { peer: string })[];
  if (!connections.every(door => !!door && typeof door.peer === "string" && rates.some(rate => rate.peer === door.peer) && finite(door.split_c) && typeof door.open_above === "boolean" &&
    [door.open_share, door.shuts_per_h, door.opens_per_h].every(share => finite(share) && share >= 0 && share <= 1))) return null;
  return { model, connections };
}

function usableModel(model: RoomRestModel | null | undefined): boolean {
  return !!model && typeof model === "object" && model.version === 2 && Array.isArray(model.peers) && Array.isArray(model.peers_per_h) &&
    model.peers.length === model.peers_per_h.length && model.peers.every(key => typeof key === "string") &&
    [model.constant_c_per_h, model.outdoor_per_h, model.unobserved_per_h, model.return_per_h, ...model.peers_per_h].every(number => finite(number) && number >= 0) &&
    (model.outdoor_day_per_h === undefined || finite(model.outdoor_day_per_h) && model.outdoor_day_per_h >= 0) &&
    (model.sun === null || !!model.sun && [model.sun.south, model.sun.east, model.sun.west, model.sun.mean_c_per_h].every(finite)) &&
    (model.heater === null || !!model.heater && finite(model.heater.c_per_kwh) && model.heater.c_per_kwh >= 0 && finite(model.heater.lag_h) && model.heater.lag_h >= 0 &&
      (model.heater.outdoor === undefined || !!model.heater.outdoor && [model.heater.outdoor.from_c, model.heater.outdoor.to_c, model.heater.outdoor.c_per_kwh_per_c].every(finite) &&
        model.heater.outdoor.to_c > model.heater.outdoor.from_c && model.heater.outdoor.c_per_kwh_per_c >= 0)) &&
    !!model.fit && [model.fit.hours, model.fit.r2, model.fit.residual_c_per_h].every(finite);
}

/** A room's newest known humidity: the hour (hours since the Unix epoch) and its mean, %. */
export interface RoomHumidityNow { hour: number; pct: number }

/**
 * The model a plan made now is given for a room. A room that uses no door is planned from its model.
 * A room that uses doors is planned from its door model with each door at one figure for the coming
 * day: as the newest humidity of the two rooms shows it, drifting to its usual state (door.ts,
 * `doorPlanShare`). When that humidity or either temperature is missing for any of its doors, the
 * room is planned from its model without doors, exactly as before humidity was used, and the doors
 * are named in `unknown` for the plan's note. Never throws.
 */
export function roomRestDoorPlan(stored: { model: RoomRestModel; door?: StoredRoomDoor | null }, now: {
  room_key: string; hour: number; room_c: number | null | undefined; peer_c: Readonly<Record<string, number | null | undefined>>;
  humidity: ReadonlyMap<string, RoomHumidityNow> | null | undefined;
}): { model: RoomRestModel; unknown: string[]; open_share: Record<string, number> } {
  const door = stored.door;
  if (!door) return { model: stored.model, unknown: [], open_share: {} };
  const shares: Record<string, number> = {}, unknown: string[] = [], own = now.humidity?.get(now.room_key);
  for (const connection of door.connections) {
    const other = now.humidity?.get(connection.peer);
    const difference = own && other ? dewPointC(now.room_c ?? NaN, own.pct) - dewPointC(now.peer_c[connection.peer] ?? NaN, other.pct) : NaN;
    if (Number.isNaN(difference)) { unknown.push(connection.peer); continue; }
    const seen = (difference > connection.split_c) === connection.open_above ? 1 : 0;
    shares[connection.peer] = doorPlanShare(connection, seen, now.hour - Math.min(own!.hour, other!.hour));
  }
  return unknown.length ? { model: stored.model, unknown, open_share: {} } : { model: roomRestAtDoor(door.model, shares), unknown: [], open_share: shares };
}

/** A connected heater as a plan uses it: what it gives the room per unit of its input, and how it usually runs. */
export interface RoomRestPlanHeater { peer: string; form: ConnectedHeaterInput["form"]; rate: number; running: ConnectedHeaterReference }

/**
 * The model a plan made now is given for a room whose model uses connected rooms' heaters, after its
 * doors (`door` is what `roomRestDoorPlan` returned). The room is planned from the model with those
 * heaters, each taken to run as it usually does at each time of day and outdoor temperature. It is
 * planned from the model without them, exactly as before they were used, when how one of them
 * usually runs is not known (named in `unknown` for the plan's note), or when the room's doors could
 * not be read: the model without doors is also the one without connected heaters. Never throws.
 */
export function roomRestConnectedPlan(stored: { model: RoomRestModel; door?: StoredRoomDoor | null; connected?: StoredRoomConnected | null },
  door: { model: RoomRestModel; unknown: string[]; open_share: Record<string, number> }): { model: RoomRestModel; heaters: RoomRestPlanHeater[]; unknown: string[] } {
  const connected = stored.connected;
  if (!connected || door.unknown.length) return { model: door.model, heaters: [], unknown: [] };
  const unknown = connected.heaters.filter(heater => !heater.running).map(heater => heater.peer);
  if (unknown.length) return { model: door.model, heaters: [], unknown };
  return { model: roomRestAtDoor(connected.model, door.open_share), unknown: [],
    heaters: connected.heaters.map((heater, k) => ({ peer: heater.peer, form: heater.form, rate: connectedHeaterRate(connected.model, k), running: heater.running! })) };
}

/** The weather a plan's rooms share, worked out once for the home. */
export interface RoomRestPlanWeather {
  /** Start of each interval, ms. */
  starts_ms: number[];
  now_ms: number;
  /** Outdoor forecast for each interval; null where there is none. */
  outdoor_c: (number | null)[];
  /** The outdoor temperature now: the newest measured one, else the first forecast. */
  outdoor_now_c: number | null;
  /** Mean outdoor temperature over the day up to the end of each interval, from the
   * measured day before the plan and the forecast; null where under a quarter of that day is known. */
  outdoor_day_c: (number | null)[];
  /** Forecast irradiance on the south, east and west walls for each interval, W/m²; null
   * where the irradiance forecast or the home's location is missing. */
  walls_w_m2: ([number, number, number] | null)[];
}

/** Share of a day's outdoor temperature that must be known for its mean to be used over a plan.
 * Lower than the fit's three quarters: a plan is not refused its weather for a gap in the upload,
 * and the fitted mean stands in only when almost nothing is known. */
const PLAN_DAY_SHARE = 0.25;

export function roomRestPlanWeather(input: {
  starts_ms: readonly number[]; now_ms: number; outdoor_c: readonly (number | null | undefined)[] | null | undefined;
  /** Measured outdoor temperature before the plan, as [quarter start ms, °C]. */
  observed_outdoor?: readonly (readonly [number, number])[];
  irradiance_w_m2?: readonly (number | null | undefined)[] | null; location?: SunLocation | null;
}): RoomRestPlanWeather {
  const starts = [...input.starts_ms], outdoor = starts.map((_, i) => finite(input.outdoor_c?.[i]) ? input.outdoor_c![i]! : null);
  // One timeline of quarters: what was measured, then what is forecast.
  const known = new Map<number, number>();
  let newest = -Infinity, newestC: number | null = null;
  for (const [at, value] of input.observed_outdoor ?? []) {
    if (!finite(at) || !finite(value)) continue;
    const quarter = Math.floor(at / QUARTER_MS);
    known.set(quarter, value);
    if (at <= input.now_ms && at > newest) { newest = at; newestC = value; }
  }
  starts.forEach((start, i) => { if (outdoor[i] !== null) known.set(Math.floor(start / QUARTER_MS), outdoor[i]!); });
  const span = OUTDOOR_DAY_HOURS * 4;
  const day = starts.map(start => {
    const last = Math.floor(start / QUARTER_MS);
    let sum = 0, count = 0;
    for (let quarter = last - span + 1; quarter <= last; quarter++) {
      const value = known.get(quarter);
      if (value !== undefined) { sum += value; count++; }
    }
    return count >= PLAN_DAY_SHARE * span ? sum / count : null;
  });
  const location = input.location && finite(input.location.latitude) && finite(input.location.longitude) ? input.location : null;
  const walls = starts.map((start, i) => {
    const horizontal = input.irradiance_w_m2?.[i];
    return location && finite(horizontal) ? wallIrradianceAt(start + QUARTER_MS / 2, Math.max(0, horizontal), location) : null;
  });
  return { starts_ms: starts, now_ms: input.now_ms, outdoor_c: outdoor, outdoor_now_c: newestC ?? outdoor.find(finite) ?? null, outdoor_day_c: day, walls_w_m2: walls };
}

export interface RoomRestPlanForcing {
  /** The planner's form of the stored model. */
  model: ReturnType<typeof plannerRoomModel>["model"];
  /** The temperature the room exchanges heat with besides outdoors, per interval; null when it has no such exchange. */
  boundary_c: number[] | null;
  /** Warming the room is given whatever its own temperature, per interval, °C per hour. */
  given_c_per_h: number[];
  /** Connected rooms whose forecast runs colder than their history, for the plan's note. */
  colder: { peer: string; coldest_outdoor_c: number | null }[];
  /** Connected rooms the model reads about which nothing is known: no reading now and no reference.
   * The room cannot be forecast with them; the caller plans it on its measured electricity. */
  unknown_peers: string[];
  /** True where the fitted mean stood in for a forecast in any interval. */
  mean_sun: boolean;
  mean_surroundings: boolean;
  /** The part of `given_c_per_h` that is the connected rooms' heaters running as they usually do, as its mean over
   * the plan, °C per hour; 0 with none. What `addConnectedHolding` adds afterwards is not in it. */
  heaters_mean_c_per_h: number;
  /** Connected rooms in Off mode in some interval that have no reading now, so could not be held at it:
   * they are forecast from their reference as if no interval were Off, for the plan's note. */
  off_unread_peers: string[];
  /** Connected rooms in Off mode in some interval, with a reading now, that were not followed along the house's
   * cooling curve because none was given: they stay at that reading (or their colder reference) throughout
   * those intervals, as before the curve was used, for the plan's note. */
  off_held_peers: string[];
  /** Each connected room's temperature per interval, in the model's order, as `boundary_c` was made from them
   * (zeros for a connected room with no share): what `roomRestHeaterHolding` steps the room's own equation with. */
  peers_c: number[][];
  /** Each connected room's heater that warms this room, with its part of `given_c_per_h` per interval: what a plan
   * made for that room takes the place of (room-shared-heat.ts). `addConnectedHolding` adds its part here too. */
  shared: RoomRestSharedHeater[];
}

/** One connected room's heater in a room's forcing. */
export interface RoomRestSharedHeater {
  peer: string;
  form: ConnectedHeaterInput["form"];
  rate: number;
  counted_c_per_h: number[];
  /** Its room's temperature per interval as the forcing took it, and what one °C of it adds to `boundary_c`. */
  taken_c: number[];
  boundary_per_c: number;
}

/** For each connected room by room key, the intervals of a plan in which it is in Off mode; absent or null when in none. */
export type RoomRestPeerOff = Readonly<Record<string, readonly boolean[] | null | undefined>>;

/**
 * One room's forcing over a plan. `peerNowC` is the latest reading of each
 * connected room by room key; a missing one leaves that room to its reference.
 *
 * `peerOff` says in which intervals each connected room is in Off mode: inside
 * a vacation, or by its own Comfort routine (owner, 13 December 2026). There
 * the connected room is never taken warmer than its reading now, and its
 * heater does not run as it usually does: that is how it ran while its room
 * was heated. Here it gives nothing in those intervals; the capture then adds
 * what the heater needs to hold its own room at its own minimum
 * (`roomRestHeaterHolding`, `addConnectedHolding`; owner, 14 December 2026),
 * and leaves the nothing where that cannot be worked out. Without `peerOff`,
 * or with no interval set, the forcing is exactly what it was before.
 *
 * `cooling` gives, for a connected room, how the house as a whole cools over
 * this plan at that room's pace (house.ts, `houseCoolingAhead` and
 * `roomCoolingAhead`; owner, 15 December 2026). With it a connected room in
 * Off mode cools from its reading along that curve through each Off stretch
 * and is never taken warmer than it was taken without it. It is read in Off
 * intervals only: everywhere else, and without it, every number is the same.
 */
export function roomRestPlanForcing(stored: { model: RoomRestModel; peer_references: Record<string, ConnectedRoomReference | null>; heaters?: readonly RoomRestPlanHeater[] },
  weather: RoomRestPlanWeather, peerNowC: Readonly<Record<string, number | null | undefined>>, peerOff: RoomRestPeerOff = {},
  cooling: ((peer: string) => ConnectedRoomCooling | null) | null = null): RoomRestPlanForcing {
  const model = stored.model, compiled = plannerRoomModel(model), count = weather.starts_ms.length;
  const colder: RoomRestPlanForcing["colder"] = [], unknown: string[] = [], unread: string[] = [], kept: string[] = [];
  const offOf = (key: string) => { const off = peerOff[key]; return Array.isArray(off) && off.some(flag => flag === true) ? off as readonly boolean[] : null; };
  const ahead = weather.starts_ms.map((start, i) => ({ hour: (start + QUARTER_MS / 2) / HOUR_MS, outdoor_c: weather.outdoor_c[i] }));
  const peers = model.peers.map((key, j) => {
    // A connected room with no share is multiplied by zero; its temperature is not needed.
    if (!(model.peers_per_h[j] > 0)) return new Array<number>(count).fill(0);
    const now = peerNowC[key], off = offOf(key), curve = off && cooling ? cooling(key) : null;
    const forecast = forecastConnectedRoom(stored.peer_references[key] ?? null,
      { hour: weather.now_ms / HOUR_MS, room_c: finite(now) ? now : null, outdoor_c: weather.outdoor_now_c }, ahead, off, curve);
    if (forecast.temperature_c.some(value => !finite(value))) { unknown.push(key); return new Array<number>(count).fill(NaN); }
    if (off && !finite(now)) unread.push(key);
    else if (off && !curve) kept.push(key);
    if (forecast.colder_than_history) colder.push({ peer: key, coldest_outdoor_c: forecast.coldest_outdoor_c });
    return forecast.temperature_c as number[];
  });
  const sunny = sunWarms(model), follows = surroundingsFollow(model);
  let meanSun = false, meanSurroundings = false;
  const given = weather.starts_ms.map((_, i) => {
    let warming = 0;
    if (sunny) {
      const walls = weather.walls_w_m2[i];
      if (walls) warming += sunWarmingCPerH(model, walls);
      else { warming += model.sun!.mean_c_per_h; meanSun = true; }
    }
    if (follows) {
      const day = weather.outdoor_day_c[i];
      if (day !== null) warming += surroundingsWarmingCPerH(model, day);
      else { warming += model.outdoor_day_mean_c_per_h ?? 0; meanSurroundings = true; }
    }
    return warming;
  });
  // The connected rooms' heaters the model uses, each as it usually runs at that time of day and
  // outdoor temperature. A rate that is not a number gives nothing: a plan never counts on warmth it cannot size.
  // Nor does a heater whose room is in Off mode give anything in those intervals: how it usually runs is how it
  // ran while its room was heated.
  let heaters = 0;
  const zero = compiled.boundary_c(model.peers.map(() => 0)), shared: RoomRestSharedHeater[] = [];
  for (const heater of stored.heaters ?? []) {
    if (!(finite(heater.rate) && heater.rate > 0)) continue;
    const off = offOf(heater.peer), j = model.peers.indexOf(heater.peer), counted = new Array<number>(count).fill(0);
    const one = zero === null || j < 0 ? null : compiled.boundary_c(model.peers.map((_, k) => k === j ? 1 : 0));
    shared.push({ peer: heater.peer, form: heater.form, rate: heater.rate, counted_c_per_h: counted,
      taken_c: j < 0 ? new Array<number>(count).fill(0) : peers[j], boundary_per_c: one === null ? 0 : one - zero! });
    connectedHeaterAhead(heater.running, weather.outdoor_now_c, ahead).forEach((drive, i) => {
      if (off?.[i] === true) return;
      given[i] += heater.rate * drive; heaters += heater.rate * drive; counted[i] += heater.rate * drive;
    });
  }
  const boundary = zero !== null && !unknown.length ? weather.starts_ms.map((_, i) => compiled.boundary_c(peers.map(values => values[i]))!) : null;
  return { model: compiled.model, boundary_c: boundary, given_c_per_h: given, colder, unknown_peers: unknown, mean_sun: meanSun, mean_surroundings: meanSurroundings,
    heaters_mean_c_per_h: count ? heaters / count : 0, off_unread_peers: unread, off_held_peers: kept, peers_c: peers, shared };
}

/**
 * What a room's own heater needs over a plan to hold the room at its own target, kW per interval, from the
 * room's own stored fit and the forcing already built for it. This is what the heater is counted for in the
 * room next to it while its own room is in Off mode (owner, 14 December 2026): one room at a time, nothing
 * iterated, nothing searched. See docs/energy-optimisation/room-rest-model.md, "A connected heater in Off
 * mode counts for what holds its own room".
 *
 * From the room's present reading, each interval is the model's exact step. While the room stays at or above
 * its target with the heater off, nothing. Otherwise the power that ends the interval at the target, but never
 * more than the continuous power that holds the target in that interval's conditions: a cold room's heater
 * runs flat out until the room is there, and that surge is not warmth a neighbour may count on. Never more
 * than `capability_kw` either: the heater's rated power, 0 where the room may not be heated. The delay of a
 * floor slab is left out; holding is a steady quantity. An interval with no outdoor forecast takes the
 * nearest one before it, else the first one known, as the connected rooms' forecasts do; an interval with
 * no target is not held.
 *
 * Null when it cannot be worked out: no present reading, no outdoor temperature at all, a connected room
 * about which nothing is known, a heater with no effect, a room with no measurable return, or a figure that
 * is not a number. The caller then counts the heater for nothing and says so. Never throws.
 */
export function roomRestHeaterHolding(model: RoomRestModel, forcing: Pick<RoomRestPlanForcing, "given_c_per_h" | "peers_c" | "unknown_peers">,
  weather: Pick<RoomRestPlanWeather, "starts_ms" | "outdoor_c" | "outdoor_now_c">,
  own: { room_c: number | null | undefined; target_c: readonly (number | null | undefined)[]; capability_kw: readonly (number | null | undefined)[] }): number[] | null {
  if (!finite(own.room_c) || forcing.unknown_peers.length || !model.heater) return null;
  const hours = QUARTER_MS / HOUR_MS, out: number[] = [];
  let outdoor = weather.outdoor_c.find(finite) ?? (finite(weather.outdoor_now_c) ? weather.outdoor_now_c : null), temperature = own.room_c;
  if (outdoor === null) return null;
  for (let i = 0; i < weather.starts_ms.length; i++) {
    if (finite(weather.outdoor_c[i])) outdoor = weather.outdoor_c[i]!;
    const conditions = { outdoor_c: outdoor, peer_c: forcing.peers_c.map(values => values[i]), sun_c_per_h: forcing.given_c_per_h[i] };
    const free = stepRoomRest(model, { temperature_c: temperature, delayed_kw: 0 }, { ...conditions, heater_kw: 0 }, hours).temperature_c;
    const target = own.target_c[i], capability = finite(own.capability_kw[i]) ? Math.max(0, own.capability_kw[i]!) : 0;
    let power = 0, counted = 0, end = free;
    if (finite(target) && capability > 0 && free < target) {
      // The room's equation is linear in the heater's power, so two steps give the power that ends the interval at the target.
      const full = stepRoomRest(model, { temperature_c: temperature, delayed_kw: capability }, { ...conditions, heater_kw: capability }, hours).temperature_c;
      const holding = holdingPowerKw(model, target, outdoor, conditions.peer_c, conditions.sun_c_per_h);
      if (holding === null || !(full > free)) return null;
      power = Math.min(capability, (target - free) * capability / (full - free));
      counted = Math.min(power, holding);
      end = free + (full - free) * power / capability;
    }
    if (!finite(end) || !finite(counted)) return null;
    out.push(counted); temperature = end;
  }
  return out;
}

/**
 * Adds to what a room is given (`given_c_per_h`, in place) the warming of each connected heater in the
 * intervals its own room is in Off mode, where `roomRestPlanForcing` counted nothing: the heater's rate
 * times what it needs to hold its own room (`holding_kw`, from `roomRestHeaterHolding`). A heater counted
 * while it runs is taken to run for that power's share of its rated power, between 0 and 1; a heat pump
 * that holds its room at part load runs for longer than that, so the share understates it. A heater
 * counted per kWh gives its kW. Intervals outside Off mode are not touched. Returns the connected rooms
 * whose heater's need is not known (`holding_kw` null, or no rated power for a share): those heaters keep
 * counting for nothing, for the plan's warning. What is added is also put on each heater's own account in
 * `shared`, the forcing's.
 */
export function addConnectedHolding(given: number[], heaters: readonly RoomRestPlanHeater[], peerOff: RoomRestPeerOff,
  holding: (peer: string) => { holding_kw: readonly number[] | null; rated_kw: number | null | undefined } | null, shared: readonly RoomRestSharedHeater[] = []): string[] {
  const unknown: string[] = [];
  for (const heater of heaters) {
    if (!(finite(heater.rate) && heater.rate > 0)) continue;
    const off = peerOff[heater.peer];
    if (!Array.isArray(off) || !off.some(flag => flag === true)) continue;
    const own = holding(heater.peer), rated = own?.rated_kw, account = shared.find(entry => entry.peer === heater.peer)?.counted_c_per_h;
    if (!own?.holding_kw || heater.form === "runs" && !(finite(rated) && rated > 0)) { if (!unknown.includes(heater.peer)) unknown.push(heater.peer); continue; }
    for (let i = 0; i < given.length; i++) {
      const kw = own.holding_kw[i];
      if (off[i] !== true || !finite(kw) || !(kw > 0)) continue;
      const added = heater.rate * (heater.form === "runs" ? Math.min(1, kw / rated!) : kw);
      given[i] += added;
      if (account) account[i] += added;
    }
  }
  return unknown;
}
