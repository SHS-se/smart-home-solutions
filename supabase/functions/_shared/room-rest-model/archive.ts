/**
 * Room resting-temperature model: the stored hourly history.
 *
 * One row per room and UTC day in `energy_room_rest_days`, reduced from the
 * same source-qualified native reader the Model tab used. Only the days whose
 * observations are new or corrected are read again, in bounded pieces, so a
 * view reads a few hundred small rows instead of the raw history.
 * See docs/energy-optimisation/room-rest-model.md, "Stored hourly history".
 */
import { readConnectedRoomSourceRows } from "../device-model-learning/room.ts";
import { roomHeatingDirectionKnown } from "../planner/models/room/observation.ts";
import { emptyHourlySeries, hourlyRoomSeries, type HourlyRoomSeries, type RoomRestRow } from "./hourly.ts";
import { readRoomHeaters } from "./heaters.ts";
import { readRoomHumidity } from "./humidity.ts";
import { fillRoomRestSunlight } from "./sunlight.ts";
import { alignThermometers, shiftForThermometerChanges, type ThermometerChange } from "./thermometers.ts";
import type { RoomRestSync } from "./view.ts";

const HOUR_MS = 3_600_000, DAY_MS = 24 * HOUR_MS;
/** Raw history read either side of the days being reduced, for the read-time source qualification. */
export const ARCHIVE_CONTEXT_DAYS = 2;
/** Days of raw history a Model tab view may reduce before it answers. */
export const VIEW_SYNC_DAYS = 10;
/** Days of raw history one explicit sync request reduces. */
export const SYNC_DAYS = 90;
/** Changes are listed again from this long before the stored clock, so a row
 * committed late by a slow statement is not missed. */
const CLOCK_OVERLAP_MS = 5 * 60_000;
/** Raised when the stored days gain or change a field, so that every room's days are reduced again. */
export const ARCHIVE_REDUCTION = 3;
/** Characters of a thermometer's source key kept with each day: enough to tell one room's thermometers apart. */
const SOURCE_TAG = 8;
/** A home with no native readings at all starts this far back, as the view did before the archive. */
const UNDATED_HISTORY_DAYS = 90;

/** A sync that stopped, with the part it stopped in. */
export class RoomRestSyncError extends Error {
  constructor(readonly step: NonNullable<RoomRestSync["step"]>, message: string) { super(message); }
}

export interface RoomRestDay {
  /** Days since the Unix epoch, UTC. */
  day: number;
  room_c: (number | null)[];
  outdoor_c: (number | null)[];
  heater_kw: (number | null)[];
  /** Absent in days stored before the heat pump direction default. */
  undirected_kw?: (number | null)[] | null;
  solar_w_m2: (number | null)[];
  peer_c: Record<string, (number | null)[]>;
  /** The thermometer the room was read from at the end of the day, as the first
   * characters of its source key. Null when not known; absent in days stored before it was kept. */
  source?: string | null;
  /** The first hour of the day read from `source` when an earlier hour of the
   * day was read from another thermometer; null on every other day. */
  source_hour?: number | null;
}

/** Electricity counts as heating only when the meter and the heating direction are both known. */
export const roomRestRow = (row: { start_ms: number; duration_s?: number; room_c: number | null; outdoor_c: number | null;
  heat_w: number | null; cooling: boolean | null; operation_fact?: string; solar_w_per_m2?: number | null;
  peer_c?: Record<string, number | null>; source_key?: string | null }): RoomRestRow => ({
  start_ms: row.start_ms, duration_s: row.duration_s ?? 900, room_c: row.room_c, outdoor_c: row.outdoor_c,
  heat_w: typeof row.heat_w === "number" && Number.isFinite(row.heat_w) && row.heat_w >= 0 && roomHeatingDirectionKnown(row) ? row.heat_w : null,
  undirected_w: typeof row.heat_w === "number" && Number.isFinite(row.heat_w) && row.heat_w >= 0 && row.cooling !== true ? row.heat_w : null,
  solar_w_m2: row.solar_w_per_m2 ?? null,
  ...(row.peer_c ? { peer_c: row.peer_c } : {}),
  ...(typeof row.source_key === "string" && row.source_key ? { source: row.source_key } : {}),
});

/**
 * Which thermometer each day's room readings came from. An hour read from two
 * thermometers is a reading of neither and is listed in `mixed`, to be left
 * out of the stored day.
 */
export function daySources(rows: readonly RoomRestRow[], fromDay: number, toDay: number): { source: string | null; source_hour: number | null; mixed: number[] }[] {
  const byHour = new Map<number, string>();
  for (const row of rows) {
    // A source key is a hexadecimal digest; anything else is not a thermometer's name and is not kept.
    if (typeof row.source !== "string" || !/^[0-9a-f]{8,64}$/.test(row.source) || typeof row.room_c !== "number" || !Number.isFinite(row.room_c) || !Number.isFinite(row.start_ms)) continue;
    const hour = Math.floor(row.start_ms / HOUR_MS), tag = row.source.slice(0, SOURCE_TAG), seen = byHour.get(hour);
    byHour.set(hour, seen === undefined || seen === tag ? tag : "");
  }
  const out: { source: string | null; source_hour: number | null; mixed: number[] }[] = [];
  for (let day = fromDay; day <= toDay; day++) {
    const hours = Array.from({ length: 24 }, (_, hour) => byHour.get(day * 24 + hour));
    const mixed = hours.flatMap((tag, hour) => tag === "" ? [hour] : []);
    let source: string | null = null, since = 0, earlier = false;
    for (let hour = 0; hour < 24; hour++) {
      const tag = hours[hour];
      if (tag === undefined) continue;
      if (tag === "") { source = null; earlier = true; continue; }
      if (tag !== source) { if (source !== null) earlier = true; source = tag; since = hour; }
    }
    out.push({ source, source_hour: source !== null && earlier ? since : null, mixed });
  }
  return out;
}

/** The first hour read by each new thermometer, in hours since the Unix epoch, from the stored days. */
export function thermometerChangeHours(days: readonly RoomRestDay[]): number[] {
  const out: number[] = [];
  let current: string | null = null;
  for (const row of [...days].filter(row => Number.isSafeInteger(row.day)).sort((a, b) => a.day - b.day)) {
    if (typeof row.source !== "string" || !row.source) continue;
    const hour = row.source_hour;
    if (typeof hour === "number" && Number.isInteger(hour) && hour > 0 && hour < 24) out.push(row.day * 24 + hour);
    else if (current !== null && row.source !== current) out.push(row.day * 24);
    current = row.source;
  }
  return out;
}

/** The newest waiting days first, as runs of consecutive days, within `budgetDays`. */
export function nextArchiveRuns(pending: readonly number[], budgetDays: number): { runs: [from: number, to: number][]; rest: number[] } {
  const days = [...new Set(pending)].filter(Number.isSafeInteger).sort((a, b) => b - a);
  const taken = days.slice(0, Math.max(0, budgetDays)), runs: [number, number][] = [];
  for (const day of taken) {
    const last = runs[runs.length - 1];
    if (last && last[0] === day + 1) last[0] = day;
    else runs.push([day, day]);
  }
  return { runs, rest: days.slice(taken.length).reverse() };
}

/** Every day from `fromDay` to `toDay` inclusive as a stored row; hours the series lacks are null. */
export function archiveDays(series: HourlyRoomSeries, fromDay: number, toDay: number): RoomRestDay[] {
  const out: RoomRestDay[] = [];
  const hours = (values: Float64Array, day: number) => Array.from({ length: 24 }, (_, hour) => {
    const value = values[day * 24 + hour - series.start_hour];
    return value === undefined || Number.isNaN(value) ? null : value;
  });
  for (let day = fromDay; day <= toDay; day++) {
    out.push({ day, room_c: hours(series.room_c, day), outdoor_c: hours(series.outdoor_c, day), heater_kw: hours(series.heater_kw, day),
      undirected_kw: hours(series.undirected_kw, day), solar_w_m2: hours(series.solar_w_m2, day),
      peer_c: Object.fromEntries(series.peers.map((key, j) => [key, hours(series.peer_c[j], day)])) });
  }
  return out;
}

/** Stored days joined into one series; days and connected rooms that are not stored stay missing. */
export function seriesFromArchiveDays(days: readonly RoomRestDay[], peers: readonly string[]): HourlyRoomSeries {
  let first = Infinity, last = -Infinity;
  for (const row of days) {
    if (!Number.isSafeInteger(row.day)) continue;
    if (row.day < first) first = row.day;
    if (row.day > last) last = row.day;
  }
  if (!(last >= first)) return emptyHourlySeries(peers);
  const count = (last - first + 1) * 24, blank = () => new Float64Array(count).fill(NaN);
  const series: HourlyRoomSeries = { start_hour: first * 24, peers: [...peers], room_c: blank(), outdoor_c: blank(), heater_kw: blank(),
    undirected_kw: blank(), solar_w_m2: blank(), peer_c: peers.map(blank) };
  const put = (into: Float64Array, values: readonly (number | null)[] | null | undefined, at: number) => {
    if (!Array.isArray(values)) return;
    for (let hour = 0; hour < 24 && hour < values.length; hour++) {
      const value = values[hour];
      if (typeof value === "number" && Number.isFinite(value)) into[at + hour] = value;
    }
  };
  for (const row of days) {
    if (!Number.isSafeInteger(row.day)) continue;
    const at = (row.day - first) * 24;
    put(series.room_c, row.room_c, at);
    put(series.outdoor_c, row.outdoor_c, at);
    put(series.heater_kw, row.heater_kw, at);
    put(series.undirected_kw, row.undirected_kw, at);
    put(series.solar_w_m2, row.solar_w_m2, at);
    peers.forEach((key, j) => put(series.peer_c[j], row.peer_c?.[key], at));
  }
  // The stored range ends with the newest day; hours that have not happened yet are trimmed.
  let end = count;
  while (end > 0 && Number.isNaN(series.room_c[end - 1]) && Number.isNaN(series.outdoor_c[end - 1]) &&
    Number.isNaN(series.heater_kw[end - 1]) && series.peer_c.every(values => Number.isNaN(values[end - 1]))) end--;
  const cut = (values: Float64Array) => values.subarray(0, end);
  return { ...series, room_c: cut(series.room_c), outdoor_c: cut(series.outdoor_c), heater_kw: cut(series.heater_kw),
    undirected_kw: cut(series.undirected_kw), solar_w_m2: cut(series.solar_w_m2), peer_c: series.peer_c.map(cut) };
}

const dayOf = (iso: string) => Math.floor(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);
const isoDay = (day: number) => new Date(day * DAY_MS).toISOString().slice(0, 10);
const samePeers = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join("\u0000") === [...b].sort().join("\u0000");

/** The room's stored hourly history, oldest first, in the frame of the thermometer it has now. */
export const readRoomRestArchive = async (
  // deno-lint-ignore no-explicit-any
  service: any, homeId: string, roomKey: string, peers: readonly string[],
): Promise<HourlyRoomSeries> => (await readRoomRestHistory(service, homeId, roomKey, peers)).series;

/** A room's stored days, oldest first, with the named columns. */
// deno-lint-ignore no-explicit-any
async function storedDays(service: any, homeId: string, roomKey: string, columns: string): Promise<RoomRestDay[]> {
  const days: RoomRestDay[] = [];
  for (let from = 0;; from += 1000) {
    const { data, error } = await service.from("energy_room_rest_days")
      .select(columns).eq("home_id", homeId).eq("room_key", roomKey).order("day").range(from, from + 999);
    if (error) throw new Error(`energy_room_rest_days: ${error.message}`);
    for (const row of data ?? []) days.push({ ...row, day: dayOf(row.day) });
    if ((data?.length ?? 0) < 1000) break;
  }
  return days;
}

/**
 * The exchanges of a connected room's own thermometer, measured on that room's
 * stored days. Its temperatures are only read in full when its days show an
 * exchange. A room that is not stored, or cannot be read, has none: a
 * neighbour's history never fails this room's.
 */
// deno-lint-ignore no-explicit-any
async function connectedRoomThermometers(service: any, homeId: string, roomKey: string): Promise<ThermometerChange[]> {
  try {
    if (!thermometerChangeHours(await storedDays(service, homeId, roomKey, "day,source,source_hour")).length) return [];
    const days = await storedDays(service, homeId, roomKey, "day,room_c,source,source_hour");
    return alignThermometers(seriesFromArchiveDays(days, []), thermometerChangeHours(days)).thermometers;
  } catch {
    return [];
  }
}

/**
 * The same history with each exchange of the room's thermometer and the shift
 * applied for it. A connected room's exchange steps in this room's history as
 * well, so that room's temperatures are shifted by what its own days measured.
 */
export async function readRoomRestHistory(
  // deno-lint-ignore no-explicit-any
  service: any, homeId: string, roomKey: string, peers: readonly string[], options: { connected_heaters?: boolean } = {},
): Promise<{ series: HourlyRoomSeries; thermometers: ThermometerChange[]; humidity_unread: boolean }> {
  const days = await storedDays(service, homeId, roomKey, "day,room_c,outdoor_c,heater_kw,undirected_kw,solar_w_m2,peer_c,source,source_hour");
  const own = alignThermometers(seriesFromArchiveDays(days, peers), thermometerChangeHours(days));
  const peer_c = await Promise.all(peers.map(async (peer, j) =>
    shiftForThermometerChanges(own.series.peer_c[j], own.series.start_hour, await connectedRoomThermometers(service, homeId, peer))));
  const humidity = await roomHumidityFields(service, homeId, roomKey, peers, own.series.start_hour, own.series.room_c.length);
  const heaters = options.connected_heaters ? await connectedHeaterFields(service, homeId, peers, own.series.start_hour, own.series.room_c.length) : {};
  return { series: { ...own.series, peer_c, ...humidity.fields, ...heaters }, thermometers: own.thermometers, humidity_unread: humidity.unread };
}

/**
 * The heater electricity of the room's connected rooms for the same hours, from
 * each connected room's own stored days. Read for a fit, which tries them as
 * inputs to the room (connected-heaters.ts), and not for the export: one read of
 * the home's heating devices, then one small read per connected room that has
 * a heater, by primary key, one after another. A connected room's days are as
 * current as that room's own history, which can be a day behind this one's.
 * Electricity that cannot be read is never a failure of the history: the room
 * is then fitted with no connected heater.
 */
async function connectedHeaterFields(
  // deno-lint-ignore no-explicit-any
  service: any, homeId: string, peers: readonly string[], startHour: number, hours: number,
): Promise<Pick<HourlyRoomSeries, "peer_heater_kw" | "peer_undirected_kw" | "peer_heat_pump">> {
  if (!(hours > 0) || !peers.length) return {};
  try {
    const rooms = await readRoomHeaters(service, homeId);
    if (!peers.some(peer => rooms.has(peer))) return {};
    const heater: (Float64Array | null)[] = [], undirected: (Float64Array | null)[] = [];
    for (const peer of peers) {
      if (!rooms.has(peer)) { heater.push(null); undirected.push(null); continue; }
      const kw = new Float64Array(hours).fill(NaN), other = new Float64Array(hours).fill(NaN);
      let known = false;
      for (const day of await storedDays(service, homeId, peer, "day,heater_kw,undirected_kw")) {
        for (let hour = 0; hour < 24; hour++) {
          const at = day.day * 24 + hour - startHour, heating = day.heater_kw?.[hour], drawn = day.undirected_kw?.[hour];
          if (at < 0 || at >= hours) continue;
          if (typeof heating === "number" && Number.isFinite(heating)) { kw[at] = heating; known = true; }
          if (typeof drawn === "number" && Number.isFinite(drawn)) { other[at] = drawn; known = true; }
        }
      }
      heater.push(known ? kw : null);
      undirected.push(known ? other : null);
    }
    return heater.some(Boolean) ? { peer_heater_kw: heater, peer_undirected_kw: undirected, peer_heat_pump: peers.map(peer => rooms.get(peer)?.heat_pump === true) } : {};
  } catch (failure) {
    console.error("[ROOM-REST] connected heaters not read", failure instanceof Error ? failure.message : String(failure));
    return {};
  }
}

/**
 * The humidity of the room and of its connected rooms for the same hours, read
 * beside the stored history (docs/energy-optimisation/room-humidity.md). One
 * small read per room, by primary key range. A connected room is read only
 * when this room has humidity of its own: a door needs both, and a room with
 * no sensor costs one read that finds nothing. Humidity that cannot be read is
 * never a failure of the history: the room is then fitted as one with no
 * humidity sensor, and the caller is told.
 */
async function roomHumidityFields(
  // deno-lint-ignore no-explicit-any
  service: any, homeId: string, roomKey: string, peers: readonly string[], startHour: number, hours: number,
): Promise<{ fields: Pick<HourlyRoomSeries, "humidity_pct" | "humidity_max_pct" | "peer_humidity_pct">; unread: boolean }> {
  if (!(hours > 0)) return { fields: {}, unread: false };
  try {
    const own = await readRoomHumidity(service, homeId, roomKey, startHour, hours);
    if (!own) return { fields: {}, unread: false };
    const connected: (Float64Array | null)[] = [];
    // One room per statement, one after another: the Micro instance is not asked for several at once.
    for (const peer of peers) connected.push((await readRoomHumidity(service, homeId, peer, startHour, hours))?.mean_pct ?? null);
    return { fields: { humidity_pct: own.mean_pct, humidity_max_pct: own.max_pct, peer_humidity_pct: connected }, unread: false };
  } catch (failure) {
    console.error("[ROOM-REST] humidity not read", failure instanceof Error ? failure.message : String(failure));
    return { fields: {}, unread: true };
  }
}

/**
 * Bring the stored history up to date: list the days whose observations are
 * new or corrected since the last sync, with the days since that sync, then
 * reduce the newest of them within `budgetDays` of raw reading. Days beyond the budget stay listed for the next
 * call. Safe to repeat and to run twice at once: a day is always rewritten
 * whole from the raw observations, and a lost update only lists days again.
 */
export async function syncRoomRestArchive(
  // deno-lint-ignore no-explicit-any
  service: any, homeId: string, customerId: string, roomKey: string, peers: readonly string[], budgetDays: number, nowMs = Date.now(),
  read: typeof readConnectedRoomSourceRows = readConnectedRoomSourceRows,
  /** Filled with the oldest UTC day this call reduced or gave sunlight, when there is one: a day older
   * than yesterday means earlier history was corrected, and the stored fit is made again (stored.ts). */
  detail?: { oldest_day?: number },
  fillSunlight: typeof fillRoomRestSunlight = fillRoomRestSunlight,
): Promise<RoomRestSync> {
  const stored = await service.from("energy_room_rest_archives").select("peers,evidence_at,policy_at,pending_days,reduction")
    .eq("home_id", homeId).eq("room_key", roomKey).maybeSingle();
  if (stored.error) throw new RoomRestSyncError("list", `energy_room_rest_archives: ${stored.error.message}`);
  const state = stored.data as { peers: string[]; evidence_at: string | null; policy_at: string | null; pending_days: number[]; reduction?: number } | null;
  // A different set of connected rooms needs their columns for every day, and
  // days stored by an older reduction lack what this one stores.
  const continued = state !== null && state.evidence_at !== null && samePeers(state.peers ?? [], peers) && state.reduction === ARCHIVE_REDUCTION;
  const { data: listed, error: listError } = await service.rpc("get_energy_room_rest_changes", { p_home_id: homeId, p_customer_id: customerId,
    p_room_key: roomKey, p_since: continued ? new Date(Date.parse(state.evidence_at!) - CLOCK_OVERLAP_MS).toISOString() : null });
  if (listError) throw new RoomRestSyncError("list", `get_energy_room_rest_changes: ${listError.message}`);
  if (!listed || !Array.isArray(listed.days)) throw new RoomRestSyncError("list", "Room history changes unavailable");
  const changes = listed as { clock: string; policy_at: string | null; first_day: number | null; days: number[] };
  const today = Math.floor(nowMs / DAY_MS), through = (from: number) => Array.from({ length: Math.max(0, today - from + 1) }, (_, i) => from + i);
  // A first run, and a changed assignment that may alter any day: every day
  // from the earliest reading. Otherwise the days still waiting, the days whose
  // evidence changed, and every day since the last sync, which also covers
  // readings the change clock does not see.
  // A changed assignment says from which reading time it counts, when that is
  // known: a room's thermometer exchanged today alters no earlier day. Without
  // that, or when the answer cannot be had, every day is taken, as before.
  const reassigned = continued && (changes.policy_at ?? null) !== (state.policy_at ?? null);
  let reassignedFrom: number | null | undefined;
  if (reassigned && state.policy_at) {
    const { data, error } = await service.rpc("get_energy_heating_change_from", { p_home_id: homeId, p_customer_id: customerId, p_since: state.policy_at });
    const at = !error && data?.bounded === true ? (data.from === null ? null : Date.parse(data.from)) : undefined;
    if (at === null) reassignedFrom = null;
    else if (typeof at === "number" && Number.isFinite(at)) reassignedFrom = Math.floor(at / DAY_MS);
  }
  const everything = !continued || (reassigned && reassignedFrom === undefined);
  const earliest = Number.isSafeInteger(changes.first_day) ? changes.first_day! : today - UNDATED_HISTORY_DAYS;
  const waiting = (everything
    ? through(earliest)
    : [...state.pending_days ?? [], ...changes.days, ...through(Math.floor(Date.parse(state.evidence_at!) / DAY_MS)),
      // A change dated before the history began still reads no day the history lacks.
      ...(typeof reassignedFrom === "number" ? through(Math.max(reassignedFrom, earliest)) : [])]).filter(day => day <= today);
  const { runs, rest } = nextArchiveRuns(waiting, budgetDays);
  const nowHour = Math.floor(nowMs / HOUR_MS) * HOUR_MS;
  let reduced = 0;
  for (const [fromDay, toDay] of runs) {
    const from = (fromDay - ARCHIVE_CONTEXT_DAYS) * DAY_MS, to = Math.min(nowHour, (toDay + 1 + ARCHIVE_CONTEXT_DAYS) * DAY_MS);
    let rows: Awaited<ReturnType<typeof read>> = [];
    try {
      if (to > from) rows = await read(service, homeId, customerId, roomKey, new Date(from).toISOString(), new Date(to).toISOString(), peers);
    } catch (failure) {
      throw new RoomRestSyncError("read", failure instanceof Error ? failure.message : String(failure));
    }
    const native = rows.map(roomRestRow), sources = daySources(native, fromDay, toDay);
    const days = archiveDays(hourlyRoomSeries(native, peers), fromDay, toDay).map((day, i) => ({ ...day,
      room_c: day.room_c.map((value, hour) => sources[i].mixed.includes(hour) ? null : value),
      source: sources[i].source, source_hour: sources[i].source_hour }));
    const { error } = await service.from("energy_room_rest_days").upsert(days.map(day => ({ ...day, day: isoDay(day.day),
      home_id: homeId, customer_id: customerId, room_key: roomKey, reduced_at: new Date(nowMs).toISOString() })), { onConflict: "home_id,room_key,day" });
    if (error) throw new RoomRestSyncError("store", `energy_room_rest_days: ${error.message}`);
    reduced += days.length;
  }
  const saved = await service.from("energy_room_rest_archives").upsert({ home_id: homeId, customer_id: customerId, room_key: roomKey,
    peers: [...peers], evidence_at: changes.clock, policy_at: changes.policy_at ?? null, pending_days: rest, reduction: ARCHIVE_REDUCTION,
    updated_at: new Date(nowMs).toISOString() }, { onConflict: "home_id,room_key" });
  if (saved.error) throw new RoomRestSyncError("store", `energy_room_rest_archives: ${saved.error.message}`);
  // The observations carry no sunlight since the room learner was switched off; the stored days are given
  // the home's from the irradiance provider (sunlight.ts). It never fails the sync.
  const sunlight = await fillSunlight(service, homeId, roomKey, nowMs);
  const oldest = [...runs.map(run => run[0]), ...(sunlight.oldest_day === null ? [] : [sunlight.oldest_day])];
  if (detail && oldest.length) detail.oldest_day = Math.min(...oldest);
  return { reduced_days: reduced, pending_days: rest.length, failed: false };
}
