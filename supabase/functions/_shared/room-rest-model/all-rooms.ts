/**
 * The all-rooms model: a trial shown beside a room's own model, and read by nothing else.
 *
 * A room's model (fit.ts) exchanges heat with the rooms the home connected by a doorway, and puts what it
 * cannot place down to surroundings nothing measures: a place at one temperature all year. This is the same
 * equation and the same solver with two differences, the same for every room and home:
 *
 * - *Every measured room is a candidate.* Heat also passes walls and floors. The solve keeps every rate at
 *   zero or above, so a room that explains nothing gets nothing.
 * - *No unmeasured place.* Warmth that is left is a steady figure (`constant`), shown as unexplained.
 *
 * It is worked out when the Model tab asks for it, from the stored hourly history of the home's rooms, and
 * judged over exactly the days the room's own model is judged over. Nothing is stored. No plan reads it, and
 * planning and ingest must not import this module (tests/planner-component-boundaries.test.ts).
 * See docs/energy-optimisation/room-rest-model.md, "The all-rooms model, on trial".
 */
import { type RoomRestDay, seriesFromArchiveDays, thermometerChangeHours } from "./archive.ts";
import { withConnectedHeating } from "./connected-heaters.ts";
import { type ConnectedHeaterInput, fitRoomRest, ROOM_REST_HALF_LIFE_DAYS, type RoomRestModel, type RoomRestOptions } from "./fit.ts";
import { readRoomHeaters } from "./heaters.ts";
import { type HouseRoomDays, houseHourlySeries } from "./house-fit.ts";
import { type HourlyRoomSeries, withDefaultHeatingDirection, withoutUnmovingReadings } from "./hourly.ts";
import { storedHomeLocation } from "./stored.ts";
import { type SunLocation, withWallIrradiance } from "./sun.ts";
import { alignThermometers } from "./thermometers.ts";
import { type RoomRestView, roomRestViewFromFit } from "./view.ts";

const DAY_MS = 86_400_000;
/** A room is a candidate when its thermometer has a reading in this share of the hours, both over the whole
 * history read and over the days the model is judged on: a missing reading costs every forecast that hour. */
export const CANDIDATE_SHARE = 0.95;
/** The days at the end of the history the model is judged on, as for the room's own model (view.ts). */
const CHECK_HOURS = 14 * 24;

// deno-lint-ignore no-explicit-any
type Database = any;

export interface AllRoomsOptions {
  location: SunLocation | null;
  /** Rooms heated by a heat pump alone. */
  heat_pumps: ReadonlySet<string>;
  /** The connected rooms' heaters the room's own model was given (connected-heaters.ts), taken over as they are. */
  connected_heaters: readonly ConnectedHeaterInput[];
  /** The history ends before this hour (hours since the epoch), so that both models are judged on the same days. */
  to_hour: number;
}

/** A room's stored days in the frame of the thermometer it has now, as its own model reads them. */
function inOneFrame(room: HouseRoomDays): HouseRoomDays {
  const hours = thermometerChangeHours(room.days);
  if (!hours.length) return room;
  const { series } = alignThermometers(seriesFromArchiveDays(room.days, []), hours);
  return { ...room, days: room.days.map(day => ({ ...day, room_c: Array.from({ length: 24 }, (_, hour) => {
    const value = series.room_c[day.day * 24 + hour - series.start_hour];
    return value === undefined || Number.isNaN(value) ? null : value;
  }) })) };
}

/** The room's history with every measured room of the home as a connected room. Null without one. */
export function allRoomsSeries(recorded: readonly HouseRoomDays[], roomKey: string, options: AllRoomsOptions): HourlyRoomSeries | null {
  const rooms = recorded.map(inOneFrame), house = houseHourlySeries(rooms, options.location?.latitude), days = rooms.find(room => room.room_key === roomKey)?.days;
  if (!days || !house.room_c[roomKey]) return null;
  const start = house.series.start_hour, count = Math.min(house.series.room_c.length, options.to_hour - start);
  if (!(count > CHECK_HOURS)) return null;
  const frame = (values: Float64Array, from: number) => {
    const out = new Float64Array(count).fill(NaN);
    for (let t = 0; t < values.length; t++) { const at = from - start + t; if (at >= 0 && at < count) out[at] = values[t]; }
    return out;
  };
  const stored = (room: HouseRoomDays) => seriesFromArchiveDays(room.days as RoomRestDay[], []);
  const own = withoutUnmovingReadings(withDefaultHeatingDirection(stored({ room_key: roomKey, days }), options.location?.latitude).series).series;
  const share = (values: Float64Array, from: number) => { let seen = 0; for (let t = from; t < count; t++) if (!Number.isNaN(values[t])) seen++; return seen / (count - from); };
  const wanted = new Set(options.connected_heaters.map(heater => heater.peer));
  const peers = Object.keys(house.room_c).filter(key => key !== roomKey && (wanted.has(key) ||
    (share(house.room_c[key], 0) >= CANDIDATE_SHARE && share(house.room_c[key], count - CHECK_HOURS) >= CANDIDATE_SHARE))).sort();
  const heaters = peers.map(key => { const room = wanted.has(key) ? rooms.find(other => other.room_key === key) : undefined; return room ? stored(room) : null; });
  const series: HourlyRoomSeries = { start_hour: start, peers, room_c: frame(own.room_c, own.start_hour), outdoor_c: house.series.outdoor_c.slice(0, count),
    heater_kw: frame(own.heater_kw, own.start_hour), undirected_kw: frame(own.undirected_kw, own.start_hour), solar_w_m2: frame(own.solar_w_m2, own.start_hour),
    peer_c: peers.map(key => house.room_c[key].slice(0, count)),
    peer_heater_kw: heaters.map(heater => heater ? frame(heater.heater_kw, heater.start_hour) : null),
    peer_undirected_kw: heaters.map(heater => heater ? frame(heater.undirected_kw, heater.start_hour) : null) };
  const heated = withConnectedHeating(series, options.location?.latitude);
  return options.location ? withWallIrradiance(heated, options.location) : heated;
}

/** The trial as the Model tab shows it: the room's own view, made from this model. Null when it cannot be made. */
export function allRoomsView(rooms: readonly HouseRoomDays[], roomKey: string, options: AllRoomsOptions): RoomRestView | null {
  const series = allRoomsSeries(rooms, roomKey, options);
  if (!series) return null;
  const fitting: RoomRestOptions = { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS, location: options.location, heater_follows_outdoor: options.heat_pumps.has(roomKey), fixed_sink: false };
  const given = options.connected_heaters.filter(heater => series.peer_heater_kw?.[series.peers.indexOf(heater.peer)]);
  const model: RoomRestModel | null = fitRoomRest(series, given.length ? { ...fitting, connected_heaters: given } : fitting);
  if (!model) return null;
  return roomRestViewFromFit({ series, all: series, peers: series.peers, present: series.peers.map(() => 1), unmoving: 0, assumed_heating: 0, model,
    doors: [], door_notes: [], door_model: null, connected_heaters: [], connected_model: model.connected_heaters?.length ? model : null }, fitting);
}

/** The connected heaters a stored fit was given, in a shape that can be fitted again. */
function storedConnectedHeaters(model: unknown): ConnectedHeaterInput[] {
  const heaters = (model as { connected?: { model?: { connected_heaters?: unknown } } } | null)?.connected?.model?.connected_heaters;
  return (Array.isArray(heaters) ? heaters : []).flatMap((heater): ConnectedHeaterInput[] =>
    heater && typeof heater.peer === "string" && (heater.form === "runs" || heater.form === "kwh") ? [{ peer: heater.peer, form: heater.form }] : []);
}

/** Days read for one room at most: more than the stored history holds. */
const MOST_DAYS = 1_000;
const OWN_DAYS = "day,room_c,outdoor_c,heater_kw,undirected_kw,solar_w_m2,peer_c,source,source_hour";
/** Of another room only its thermometer and those of the rooms connected to it are used, and its heater when the
 * room's own model was given it. */
const OTHER_DAYS = "day,room_c,peer_c,source,source_hour", HEATED_DAYS = "day,room_c,heater_kw,undirected_kw,peer_c,source,source_hour";

/**
 * The Model tab's request for the trial. The caller RPC performs the same customer/staff authorization as the
 * room's own view. Reads the stored days of each of the home's rooms, the whole history as the room's own model
 * does, one room per statement by primary key, one after another. Raw observations are never read and nothing
 * is written.
 */
export async function readAllRoomsView(
  // deno-lint-ignore no-explicit-any
  caller: any, service: Database, homeId: string, roomKey: string, toHour: number,
): Promise<{ all_rooms: RoomRestView | null }> {
  const access = await caller.rpc("get_energy_room_response_evidence", { p_home_id: homeId, p_room_key: roomKey });
  if (access.error) throw new Error(`Room access: ${access.error.message}`);
  const models = await service.from("energy_room_rest_models").select("room_key").eq("home_id", homeId).order("room_key");
  if (models.error) throw new Error(`energy_room_rest_models: ${models.error.message}`);
  const own = await service.from("energy_room_rest_models").select("model").eq("home_id", homeId).eq("room_key", roomKey).maybeSingle();
  if (own.error) throw new Error(`energy_room_rest_models: ${own.error.message}`);
  const connected = storedConnectedHeaters(own.data?.model), rooms: HouseRoomDays[] = [];
  const keys = [...new Set([roomKey, ...(models.data ?? []).map((row: { room_key: string }) => row.room_key)])];
  for (const key of keys) {
    const { data, error } = await service.from("energy_room_rest_days").select(key === roomKey ? OWN_DAYS : connected.some(heater => heater.peer === key) ? HEATED_DAYS : OTHER_DAYS)
      .eq("home_id", homeId).eq("room_key", key).order("day", { ascending: false }).range(0, MOST_DAYS - 1);
    if (error) throw new Error(`energy_room_rest_days: ${error.message}`);
    const days = ((data ?? []) as (Partial<RoomRestDay> & { day: unknown; room_c: RoomRestDay["room_c"] })[]).map((row): RoomRestDay =>
      ({ outdoor_c: [], heater_kw: [], solar_w_m2: [], peer_c: {}, ...row, day: Math.floor(Date.parse(`${row.day}T00:00:00Z`) / DAY_MS) })).reverse();
    if (days.length) rooms.push({ room_key: key, days });
  }
  const [location, heaters] = await Promise.all([storedHomeLocation(service, homeId).catch(() => null), readRoomHeaters(service, homeId).catch(() => new Map<string, { heat_pump: boolean }>())]);
  return { all_rooms: allRoomsView(rooms, roomKey, { location, heat_pumps: new Set([...heaters].filter(([, room]) => room.heat_pump).map(([key]) => key)), connected_heaters: connected, to_hour: toHour }) };
}
