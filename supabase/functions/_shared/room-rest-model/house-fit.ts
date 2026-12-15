/**
 * The house as a whole: the fit, and the one bounded piece of work that keeps it current.
 *
 * Once a day per home, in a request of its own (energy-room-rest-refit, after the home's rooms): the last
 * HOUSE_REST_DAYS of every room's stored hourly history are read, one room per statement by primary key,
 * reduced to the mean of the rooms' thermometers and the sum of their metered heating, and fitted with the
 * room model's own equation and solver (fit.ts) with no connected rooms. Raw observations are never read,
 * no room's fit is touched and nothing here knows about vacation or Off mode. The result is a few hundred
 * bytes in `energy_home_rest_models`, which planning reads with the rooms' fits (capture.ts, house.ts).
 *
 * Planning and ingest must not import this module (tests/planner-component-boundaries.test.ts).
 * See docs/energy-optimisation/room-rest-model.md, "The house as a whole".
 */
import { type RoomRestDay, seriesFromArchiveDays } from "./archive.ts";
import { fitRoomRest, ROOM_REST_HALF_LIFE_DAYS } from "./fit.ts";
import { type HouseRestModel, houseRestView, type HouseRestView, type HouseRoomCurve } from "./house.ts";
import { bridgePeerGaps, dayMeanOutdoor, type HourlyRoomSeries, withDefaultHeatingDirection, withoutUnmovingReadings } from "./hourly.ts";
import { ROOM_REST_REFIT_HOURS, storedHomeLocation } from "./stored.ts";

const DAY_MS = 86_400_000;
/** The stored days read for the fit. With the fit's 45-day half-life an hour older than this counts for less
 * than a sixth of a new one, and the read stays a few hundred pages whatever the length of the history. */
export const HOUSE_REST_DAYS = 120;
/** A room's thermometer is part of the mean when it has a reading in this share of the hours any room has:
 * the share a connected room needs to be part of a room's model (hourly.ts, `coveredPeers`). */
export const HOUSE_ROOM_SHARE = 0.8;

// deno-lint-ignore no-explicit-any
type Database = any;

/** One room's stored days, as `energy_room_rest_days` holds them. */
export interface HouseRoomDays { room_key: string; days: readonly RoomRestDay[] }

export interface HouseHourly {
  /** The mean of the rooms as `room_c`, all metered room heating as `heater_kw`, no connected rooms. */
  series: HourlyRoomSeries;
  /** The rooms whose thermometers make the mean, and those with metered heating. */
  rooms: string[];
  heated_rooms: string[];
  /** Every room's own temperatures over the same hours, as the mean read them, by room key. */
  room_c: Record<string, Float64Array>;
}

/**
 * The home's hourly history from its rooms' stored days.
 *
 * *The mean.* Every room with a thermometer counts once, whether it has stored days of its own or is only
 * stored as another room's connected room. A thermometer that repeats one reading for half a day is left
 * out for those hours and gaps of up to three hours are bridged, as for a room's fit. A room is part of the
 * mean when it has a reading in HOUSE_ROOM_SHARE of the hours. So that a thermometer that drops out does
 * not move the mean by being absent, each room counts by its difference from the mean of all of them in
 * the newest hour every one had a reading: an hour's mean is the mean of the rooms present, each less that
 * difference. An hour with under half of the rooms is unknown, and so is every hour of a home in which the
 * rooms never all have a reading at once.
 *
 * *The heating.* The sum of the electricity each room's own meter recorded as heating, a heat pump whose
 * direction was not recorded counted as it is in its own room's fit. An hour is unknown when it is unknown
 * for any room that has a meter: unknown electricity is not zero.
 */
export function houseHourlySeries(rooms: readonly HouseRoomDays[], latitude?: number | null): HouseHourly {
  const own = rooms.map(room => {
    const peers = [...new Set(room.days.flatMap(day => Object.keys(day.peer_c ?? {})))].sort();
    const stored = seriesFromArchiveDays(room.days as RoomRestDay[], peers);
    return { key: room.room_key, series: withoutUnmovingReadings(withDefaultHeatingDirection(stored, latitude).series).series };
  }).filter(room => room.series.room_c.length > 0);
  if (!own.length) return { series: emptyHouse(), rooms: [], heated_rooms: [], room_c: {} };
  const start = Math.min(...own.map(room => room.series.start_hour)), end = Math.max(...own.map(room => room.series.start_hour + room.series.room_c.length));
  const count = end - start, blank = () => new Float64Array(count).fill(NaN);
  const temperatures = new Map<string, Float64Array>(), outdoor = blank(), put = (into: Float64Array, values: Float64Array, shift: number) => {
    for (let t = 0; t < values.length; t++) if (Number.isNaN(into[shift + t]) && !Number.isNaN(values[t])) into[shift + t] = values[t];
  };
  // A room's own days come first; a room stored only as a connected room is read from the rooms that list it.
  for (const room of own) { temperatures.set(room.key, blank()); put(temperatures.get(room.key)!, room.series.room_c, room.series.start_hour - start); }
  for (const room of own) {
    const shift = room.series.start_hour - start;
    put(outdoor, room.series.outdoor_c, shift);
    room.series.peers.forEach((peer, j) => {
      if (own.some(other => other.key === peer)) return;
      if (!temperatures.has(peer)) temperatures.set(peer, blank());
      put(temperatures.get(peer)!, room.series.peer_c[j], shift);
    });
  }
  const keys = [...temperatures.keys()].sort();
  const frame: HourlyRoomSeries = { start_hour: start, peers: keys, room_c: blank(), outdoor_c: outdoor, heater_kw: blank(), undirected_kw: blank(), solar_w_m2: blank(),
    peer_c: keys.map(key => temperatures.get(key)!) };
  const bridged = bridgePeerGaps(frame).peer_c;
  let any = 0;
  const seen = keys.map(() => 0);
  for (let t = 0; t < count; t++) {
    let present = false;
    for (let j = 0; j < keys.length; j++) if (!Number.isNaN(bridged[j][t])) { seen[j]++; present = true; }
    if (present) any++;
  }
  const counted = keys.map((_, j) => j).filter(j => any > 0 && seen[j] >= HOUSE_ROOM_SHARE * any);
  // Each counted room's difference from the mean of all of them in the newest hour every one had a reading
  // (before the first such hour, in that first one): what a room counts less by while others are missing.
  const whole = (t: number): number => {
    let sum = 0;
    for (const j of counted) { if (Number.isNaN(bridged[j][t])) return NaN; sum += bridged[j][t]; }
    return counted.length ? sum / counted.length : NaN;
  };
  let first = 0;
  while (first < count && Number.isNaN(whole(first))) first++;
  const mean = blank(), difference = counted.map(j => first < count ? bridged[j][first] - whole(first) : 0);
  for (let t = 0; t < count && first < count; t++) {
    const all = whole(t);
    if (!Number.isNaN(all)) { mean[t] = all; counted.forEach((j, k) => { difference[k] = bridged[j][t] - all; }); continue; }
    let sum = 0, present = 0;
    counted.forEach((j, k) => { if (!Number.isNaN(bridged[j][t])) { sum += bridged[j][t] - difference[k]; present++; } });
    if (2 * present >= counted.length) mean[t] = sum / present;
  }
  // All metered room heating: unknown in an hour in which it is unknown for a room that has a meter.
  const metered = own.filter(room => room.series.heater_kw.some(kw => !Number.isNaN(kw)));
  const heating = metered.length ? new Float64Array(count) : blank();
  for (const room of metered) {
    const shift = room.series.start_hour - start, kw = room.series.heater_kw;
    for (let t = 0; t < count; t++) { const at = t - shift; heating[t] += at >= 0 && at < kw.length ? kw[at] : NaN; }
  }
  return { series: { start_hour: start, peers: [], room_c: mean, outdoor_c: outdoor, heater_kw: heating, undirected_kw: heating, solar_w_m2: blank(), peer_c: [] },
    rooms: counted.map(j => keys[j]), heated_rooms: metered.map(room => room.key).sort(), room_c: Object.fromEntries(keys.map((key, j) => [key, bridged[j]])) };
}

const emptyHouse = (): HourlyRoomSeries => ({ start_hour: 0, peers: [], room_c: new Float64Array(0), outdoor_c: new Float64Array(0), heater_kw: new Float64Array(0),
  undirected_kw: new Float64Array(0), solar_w_m2: new Float64Array(0), peer_c: [] });

/**
 * The home's fit: the room model's equation and solver for the mean of the rooms, recent hours counting
 * for more by the rooms' own half-life. The sun is not a term of its own, so its mean warming is in the
 * constant. Null when the history has fewer usable hours than the equation has numbers, or shows no return
 * to anywhere: there is then no curve to follow, and a plan forecasts connected rooms as it did without one.
 */
export function fitHouseRest(house: HouseHourly): HouseRestModel | null {
  const { series } = house, model = fitRoomRest(series, { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS });
  if (!model || !(model.return_per_h > 1e-9)) return null;
  // Each room's own curve: the same equation for that room's thermometer alone, against the outdoors and the same
  // metered heating. Its return rate is kept for every room, and where it settles by itself only for a room with no
  // metered heater of its own (house.ts, `room_curves`). A room the equation cannot be fitted for has none, and a
  // plan then lets it cool as the house does.
  const curves: Record<string, HouseRoomCurve> = {}, short = (value: number) => Number(value.toPrecision(5));
  for (const [key, room] of Object.entries(house.room_c)) {
    const own = fitRoomRest({ ...series, room_c: room }, { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS });
    if (!own || !Number.isFinite(own.return_per_h) || !(own.return_per_h >= 0)) continue;
    curves[key] = house.heated_rooms.includes(key) ? { return_per_h: short(own.return_per_h) } : { return_per_h: short(own.return_per_h), constant_c_per_h: short(own.constant_c_per_h),
      outdoor_per_h: short(own.outdoor_per_h), outdoor_day_per_h: short(own.outdoor_day_per_h ?? 0), outdoor_day_mean_c_per_h: short(own.outdoor_day_mean_c_per_h ?? 0) };
  }
  const day = dayMeanOutdoor(series.outdoor_c);
  let last = series.room_c.length - 1;
  while (last >= 0 && Number.isNaN(series.room_c[last] + series.outdoor_c[last])) last--;
  return { version: 1, constant_c_per_h: model.constant_c_per_h, outdoor_per_h: model.outdoor_per_h, unobserved_per_h: model.unobserved_per_h,
    outdoor_day_per_h: model.outdoor_day_per_h ?? 0, outdoor_day_mean_c_per_h: model.outdoor_day_mean_c_per_h ?? 0, return_per_h: model.return_per_h,
    heater_c_per_kwh: model.heater ? model.heater.c_per_kwh : null, rooms: house.rooms.length, heated_rooms: house.heated_rooms.length, room_curves: curves,
    fit: { from_hour: model.fit.from_hour, to_hour: model.fit.to_hour, hours: model.fit.hours, residual_c_per_h: model.fit.residual_c_per_h, r2: model.fit.r2 },
    latest: last >= 0 ? { hour: series.start_hour + last, house_c: series.room_c[last], outdoor_c: series.outdoor_c[last], outdoor_day_c: Number.isNaN(day[last]) ? null : day[last] } : null };
}

const isoDay = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);

/** The last HOUSE_REST_DAYS of each room's stored days, one room per statement, one after another. */
export async function readHouseRoomDays(service: Database, homeId: string, roomKeys: readonly string[], nowMs: number): Promise<HouseRoomDays[]> {
  const from = isoDay(Math.floor(nowMs / DAY_MS) - HOUSE_REST_DAYS), rooms: HouseRoomDays[] = [];
  for (const key of roomKeys) {
    const { data, error } = await service.from("energy_room_rest_days").select("day,room_c,outdoor_c,heater_kw,undirected_kw,peer_c")
      .eq("home_id", homeId).eq("room_key", key).gte("day", from).order("day").range(0, HOUSE_REST_DAYS + 1);
    if (error) throw new Error(`energy_room_rest_days: ${error.message}`);
    const days = ((data ?? []) as (Omit<RoomRestDay, "day" | "solar_w_m2"> & { day: string })[]).map((row): RoomRestDay => ({ ...row, solar_w_m2: [], day: Math.floor(Date.parse(`${row.day}T00:00:00Z`) / DAY_MS) }));
    if (days.length) rooms.push({ room_key: key, days });
  }
  return rooms;
}

export interface HouseRestRefitReport {
  house: true;
  /** `fitted`: a fit was stored; `short`: the history does not give one yet, and the home is asked again in a day. */
  outcome: "fitted" | "short";
  rooms: number;
  heated_rooms: number;
  days: number;
  hours: number;
  fit_ms: number;
  stored_bytes: number;
}

/**
 * Make the home's fit when it is due: it has none, or its fit is ROOM_REST_REFIT_HOURS old, the rooms' own
 * daily age. Null when it is not due, when a room of the home is being refreshed, or when no room of the
 * home is planned any more. The claim itself puts the home off for the delay a failed room waits, so a
 * request that is killed is not repeated at once; ending normally clears it.
 */
export async function refreshStoredHouseRest(service: Database, homeId: string, nowMs = Date.now()): Promise<HouseRestRefitReport | null> {
  const claimed = await service.rpc("claim_energy_home_rest_refit", { p_home_id: homeId, p_refit_hours: ROOM_REST_REFIT_HOURS });
  if (claimed.error) throw new Error(`claim_energy_home_rest_refit: ${claimed.error.message}`);
  const claim = claimed.data as { room_keys?: unknown } | null;
  if (!claim) return null;
  const keys = Array.isArray(claim.room_keys) ? claim.room_keys.filter((key): key is string => typeof key === "string" && key.length > 0) : [];
  const [rooms, location] = await Promise.all([readHouseRoomDays(service, homeId, keys, nowMs), storedHomeLocation(service, homeId).catch(() => null)]);
  const started = performance.now();
  const hourly = houseHourlySeries(rooms, location?.latitude), model = fitHouseRest(hourly);
  const fitMs = Math.round(performance.now() - started), at = new Date(nowMs).toISOString();
  const { error } = await service.from("energy_home_rest_models").update({ model, fitted_at: at, fit_ms: fitMs,
    through_hour: hourly.series.room_c.length ? hourly.series.start_hour + hourly.series.room_c.length - 1 : null, claimed_until: null, retry_after: null }).eq("home_id", homeId);
  if (error) throw new Error(`energy_home_rest_models: ${error.message}`);
  return { house: true, outcome: model ? "fitted" : "short", rooms: hourly.rooms.length, heated_rooms: hourly.heated_rooms.length,
    days: rooms.reduce((sum, room) => sum + room.days.length, 0), hours: model?.fit.hours ?? 0, fit_ms: fitMs, stored_bytes: model ? JSON.stringify(model).length : 0 };
}

/** Release the home's claim after a failure; its delay stands, so it is tried again later and not at once. */
export async function releaseHouseRestRefit(service: Database, homeId: string): Promise<void> {
  await service.from("energy_home_rest_models").update({ claimed_until: null }).eq("home_id", homeId);
}

/**
 * The Model tab's card "The house as a whole", from the stored fit: one row by primary key, nothing
 * fitted and no history read. The caller RPC performs the same customer/staff authorization as the room's
 * own view. Null when the home has no fit yet.
 */
export async function readHouseRestView(
  // deno-lint-ignore no-explicit-any
  caller: any, service: Database, homeId: string, roomKey: string,
): Promise<{ house: HouseRestView | null }> {
  const access = await caller.rpc("get_energy_room_response_evidence", { p_home_id: homeId, p_room_key: roomKey });
  if (access.error) throw new Error(`Room access: ${access.error.message}`);
  const { data, error } = await service.from("energy_home_rest_models").select("model,fitted_at").eq("home_id", homeId).maybeSingle();
  if (error) throw new Error(`energy_home_rest_models: ${error.message}`);
  return { house: data ? houseRestView(data.model, typeof data.fitted_at === "string" ? data.fitted_at : null) : null };
}
