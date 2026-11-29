/**
 * Room resting-temperature model: the stored hourly history.
 *
 * One row per room and UTC day in `energy_room_rest_days`, reduced from the
 * same source-qualified native reader the Model tab used. Only the days whose
 * observations are new or corrected are read again, in bounded pieces, so a
 * view reads a few hundred small rows instead of the raw history.
 * See docs/energy-optimisation/room-rest-model.md, "Stored hourly history".
 */
import { readConnectedRoomPlanningRows } from "../device-model-learning/room.ts";
import { roomHeatingDirectionKnown } from "../planner/models/room/observation.ts";
import { emptyHourlySeries, hourlyRoomSeries, type HourlyRoomSeries, type RoomRestRow } from "./hourly.ts";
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
export const ARCHIVE_REDUCTION = 2;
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
}

/** Electricity counts as heating only when the meter and the heating direction are both known. */
export const roomRestRow = (row: { start_ms: number; duration_s?: number; room_c: number | null; outdoor_c: number | null;
  heat_w: number | null; cooling: boolean | null; operation_fact?: string; solar_w_per_m2?: number | null;
  peer_c?: Record<string, number | null> }): RoomRestRow => ({
  start_ms: row.start_ms, duration_s: row.duration_s ?? 900, room_c: row.room_c, outdoor_c: row.outdoor_c,
  heat_w: typeof row.heat_w === "number" && Number.isFinite(row.heat_w) && row.heat_w >= 0 && roomHeatingDirectionKnown(row) ? row.heat_w : null,
  undirected_w: typeof row.heat_w === "number" && Number.isFinite(row.heat_w) && row.heat_w >= 0 && row.cooling !== true ? row.heat_w : null,
  solar_w_m2: row.solar_w_per_m2 ?? null,
  ...(row.peer_c ? { peer_c: row.peer_c } : {}),
});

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

/** The room's stored hourly history, oldest first. */
export async function readRoomRestArchive(
  // deno-lint-ignore no-explicit-any
  service: any, homeId: string, roomKey: string, peers: readonly string[],
): Promise<HourlyRoomSeries> {
  const days: RoomRestDay[] = [];
  for (let from = 0;; from += 1000) {
    const { data, error } = await service.from("energy_room_rest_days")
      .select("day,room_c,outdoor_c,heater_kw,undirected_kw,solar_w_m2,peer_c").eq("home_id", homeId).eq("room_key", roomKey)
      .order("day").range(from, from + 999);
    if (error) throw new Error(`energy_room_rest_days: ${error.message}`);
    for (const row of data ?? []) days.push({ ...row, day: dayOf(row.day) });
    if ((data?.length ?? 0) < 1000) break;
  }
  return seriesFromArchiveDays(days, peers);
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
  read: typeof readConnectedRoomPlanningRows = readConnectedRoomPlanningRows,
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
  // A first run, and a reviewed meter or thermometer assignment, which can
  // alter any day: every day from the earliest reading. Otherwise the days
  // still waiting, the days whose evidence changed, and every day since the
  // last sync, which also covers readings the change clock does not see.
  const everything = !continued || (changes.policy_at ?? null) !== (state.policy_at ?? null);
  const waiting = (everything
    ? through(Number.isSafeInteger(changes.first_day) ? changes.first_day! : today - UNDATED_HISTORY_DAYS)
    : [...state.pending_days ?? [], ...changes.days, ...through(Math.floor(Date.parse(state.evidence_at!) / DAY_MS))]).filter(day => day <= today);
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
    const days = archiveDays(hourlyRoomSeries(rows.map(roomRestRow), peers), fromDay, toDay);
    const { error } = await service.from("energy_room_rest_days").upsert(days.map(day => ({ ...day, day: isoDay(day.day),
      home_id: homeId, customer_id: customerId, room_key: roomKey, reduced_at: new Date(nowMs).toISOString() })), { onConflict: "home_id,room_key,day" });
    if (error) throw new RoomRestSyncError("store", `energy_room_rest_days: ${error.message}`);
    reduced += days.length;
  }
  const saved = await service.from("energy_room_rest_archives").upsert({ home_id: homeId, customer_id: customerId, room_key: roomKey,
    peers: [...peers], evidence_at: changes.clock, policy_at: changes.policy_at ?? null, pending_days: rest, reduction: ARCHIVE_REDUCTION,
    updated_at: new Date(nowMs).toISOString() }, { onConflict: "home_id,room_key" });
  if (saved.error) throw new RoomRestSyncError("store", `energy_room_rest_archives: ${saved.error.message}`);
  return { reduced_days: reduced, pending_days: rest.length, failed: false };
}
