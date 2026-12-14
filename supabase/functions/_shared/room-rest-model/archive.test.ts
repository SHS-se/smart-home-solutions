// Every room below is SYNTHETIC (synthetic-room.fixture.ts); none is a measured household.
import { assert, assertEquals, assertRejects } from "@std/assert";
import { alignThermometers, shiftForThermometerChanges } from "./thermometers.ts";
import { ARCHIVE_CONTEXT_DAYS, ARCHIVE_REDUCTION, archiveDays, daySources, nextArchiveRuns, readRoomRestArchive, readRoomRestHistory, RoomRestSyncError, seriesFromArchiveDays, syncRoomRestArchive, thermometerChangeHours, type RoomRestDay } from "./archive.ts";
import { ROOM_REST_HALF_LIFE_DAYS, fitRoomRest } from "./fit.ts";
import { hourlyRoomSeries, type RoomRestRow } from "./hourly.ts";
import type { RoomHumidityDayRow } from "./humidity.ts";
import { readRoomRestView } from "./read.ts";
import { captureStoredRoomRest } from "./capture.ts";
import { refreshStoredRoomRest, ROOM_REST_REFIT_HOURS, ROOM_REST_RETRY_MINUTES, type RoomRestRefitClaim } from "./stored.ts";
import { readStoredRoomRest, roomRestPlanForcing, roomRestPlanWeather } from "./planning.ts";
import { hourlySeriesFromHours, roomRestViewFromSeries } from "./view.ts";
import { SYNTHETIC_ROOM, syntheticRoomRows } from "./synthetic-room.fixture.ts";

const PEERS = ["peer-a"], DAY_MS = 86_400_000, START = Date.UTC(2025, 10, 1), HOME = "home", CUSTOMER = "customer", ROOM = "studio";

/** An in-memory stand-in for the two archive tables, the change listing and the raw reader. */
function household(rows: RoomRestRow[], nowMs: number, native = true) {
  const days = new Map<string, Record<string, unknown>>();
  // The fits stored for planning, by room.
  const models = new Map<string, Record<string, unknown>>();
  let state: Record<string, unknown> | null = null, clock = 0, policy: string | null = null;
  // What the home says about its latest change of assignments: nothing known, a failed answer, or a reading time (null: no reading).
  let bounded: string | null | undefined;
  // Each raw row carries the tick at which it last changed, as learning_updated_at does.
  const changed = new Map<number, number>(rows.map(row => [row.start_ms, ++clock]));
  const reads: [from: string, to: string][] = [];
  // Stored humidity by room, beside the stored hours; "fails" is a table that cannot be read.
  let humidity: Map<string, RoomHumidityDayRow[]> | "fails" = new Map();
  const humidityReads: string[] = [];
  // One second per tick, ending shortly before `nowMs`, so the listing's clock falls on the current day.
  const stamp = (tick: number) => new Date(nowMs - 4 * 3_600_000 + tick * 1000).toISOString();
  const table = (name: string) => {
    if (name === "energy_room_humidity_days") {
      let key = "", from = "", to = "9999";
      const stored = { select: () => stored, eq: (column: string, value: string) => { if (column === "room_key") key = value; return stored; },
        gte: (_column: string, value: string) => { from = value; return stored; }, lte: (_column: string, value: string) => { to = value; return stored; }, order: () => stored,
        range: (first: number, last: number) => { humidityReads.push(key); return Promise.resolve(humidity === "fails" ? { data: null, error: { message: "synthetic failure" } }
          : { data: (humidity.get(key) ?? []).filter(row => row.day >= from && row.day <= to).slice(first, last + 1), error: null }); } };
      return stored;
    }
    // Only this room's days are stored here; a connected room has none.
    let room = ROOM;
    const query = {
      select: () => query, eq: (column: string, value: string) => { if (column === "room_key") room = value; return query; }, order: () => query,
      range: (from: number, to: number) => Promise.resolve({ data: room !== ROOM ? [] : [...days.values()].sort((a, b) => String(a.day).localeCompare(String(b.day))).slice(from, to + 1), error: null }),
      maybeSingle: () => Promise.resolve({ data: state, error: null }),
      single: () => Promise.resolve({ data: { customer_id: CUSTOMER }, error: null }),
      upsert: (value: Record<string, unknown> | Record<string, unknown>[]) => {
        if (name === "energy_room_rest_archives") state = value as Record<string, unknown>;
        else if (name === "energy_room_rest_models") { const row = value as Record<string, unknown>; models.set(String(row.room_key), { ...models.get(String(row.room_key)), ...row }); }
        else for (const row of value as Record<string, unknown>[]) days.set(String(row.day), row);
        return Promise.resolve({ error: null });
      },
      update: (values: Record<string, unknown>) => {
        let key = ROOM;
        const filtered = { eq: (column: string, value: string) => { if (column === "room_key") key = value; return filtered; },
          then: (resolve: (result: { error: null }) => void) => { models.set(key, { ...models.get(key), ...values }); resolve({ error: null }); } };
        return filtered;
      },
    };
    return query;
  };
  const service = {
    from: table,
    rpc: (name: string, args: Record<string, unknown>) => {
      if (name === "read_energy_room_connections") return Promise.resolve({ data: { connections: [{ rooms: [ROOM, "peer-a"] }] }, error: null });
      if (name === "get_energy_heating_change_from") return Promise.resolve(bounded === undefined ? { data: { bounded: false }, error: null }
        : bounded === "fails" ? { data: null, error: { message: "synthetic failure" } } : { data: { bounded: true, from: bounded }, error: null });
      if (name !== "get_energy_room_rest_changes") return Promise.resolve({ data: null, error: null });
      const listed = new Set<number>();
      if (args.p_since !== null) for (const row of rows) if (Date.parse(stamp(changed.get(row.start_ms)!)) > Date.parse(args.p_since as string)) listed.add(Math.floor(row.start_ms / DAY_MS));
      // The listing's own clock is later than the newest change by more than the overlap.
      return Promise.resolve({ data: { clock: stamp(clock + 301), policy_at: policy, days: [...listed].sort((a, b) => a - b),
        first_day: native && rows.length ? Math.floor(Math.min(...rows.map(row => row.start_ms)) / DAY_MS) : null }, error: null });
    },
  };
  const read = (_db: unknown, _home: string, _customer: string, _room: string, from: string, to: string) => {
    reads.push([from, to]);
    return Promise.resolve(rows.filter(row => row.start_ms >= Date.parse(from) && row.start_ms < Date.parse(to)).map(row => ({
      start_ms: row.start_ms, duration_s: 900 as const, room_c: row.room_c, outdoor_c: row.outdoor_c, house_c: null, peer_c: row.peer_c,
      solar_w_per_m2: row.solar_w_m2 ?? null, heat_w: row.heat_w, cooling: false, ...(row.source ? { source_key: row.source } : {}) })));
  };
  return { service, read, reads, days, models, state: () => state, humidityReads,
    /** What is stored of each room's humidity; "fails" makes the table unreadable. */
    storeHumidity: (stored: Record<string, RoomHumidityDayRow[]> | "fails") => { humidity = stored === "fails" ? stored : new Map(Object.entries(stored)); },
    /** A correction or a late arrival: the row changes and its clock advances by an hour. */
    change: (at: number, patch: Partial<RoomRestRow>) => { Object.assign(rows[at], patch); clock += 302; changed.set(rows[at].start_ms, clock); },
    /** The home's reviewed meter and thermometer assignments change. */
    review: (from?: string | null) => { policy = stamp(++clock); bounded = from; } };
}

Deno.test("waiting days are taken newest first as runs of consecutive days within the budget", () => {
  assertEquals(nextArchiveRuns([10, 11, 12, 20, 21, 30], 4), { runs: [[30, 30], [20, 21], [12, 12]], rest: [10, 11] });
  assertEquals(nextArchiveRuns([5, 5, 4], 10), { runs: [[4, 5]], rest: [] });
  assertEquals(nextArchiveRuns([], 10), { runs: [], rest: [] });
  assertEquals(nextArchiveRuns([3, 2, 1], 0), { runs: [], rest: [1, 2, 3] });
});

Deno.test("stored days join into the same hours, and so the same model, as a fresh reduction", () => {
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 60 }, START).map((row, i) => ({ ...row, solar_w_m2: 100 + i % 96 }));
  const whole = hourlyRoomSeries(rows, PEERS), first = Math.floor(START / DAY_MS);
  // Through JSON, as the database returns it.
  const stored = JSON.parse(JSON.stringify(archiveDays(whole, first, first + 59))) as RoomRestDay[];
  assertEquals(stored.length, 60);
  assertEquals(stored[0].room_c.length, 24);
  const joined = seriesFromArchiveDays(stored, PEERS);
  assertEquals(joined.start_hour, whole.start_hour);
  for (const key of ["room_c", "outdoor_c", "heater_kw", "solar_w_m2"] as const) assertEquals(Array.from(joined[key]), Array.from(whole[key]));
  assertEquals(Array.from(joined.peer_c[0]), Array.from(whole.peer_c[0]));
  assertEquals(fitRoomRest(joined, { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS }), fitRoomRest(whole, { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS }));
  // A connected room that was never stored is missing, not an error; no days is an empty series.
  assert(seriesFromArchiveDays(stored, ["peer-a", "new-neighbour"]).peer_c[1].every(Number.isNaN));
  assertEquals(seriesFromArchiveDays([], PEERS).room_c.length, 0);
});

Deno.test("a first sync reads the history in bounded pieces, newest first, and then only what changed", async () => {
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 40 }, START), now = START + 40 * DAY_MS + 12 * 3_600_000, home = household(rows, now);
  const sync = (budget: number) => syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, PEERS, budget, now, home.read);
  // Forty days of readings and today: every day from the earliest reading, without listing a single row.
  assertEquals(await sync(15), { reduced_days: 15, pending_days: 26, failed: false });
  assert(home.days.has("2025-12-11") && home.days.has("2025-12-10") && !home.days.has("2025-11-01"), "the newest days come first");
  let left = 26;
  for (let guard = 0; left > 0 && guard < 5; guard++) left = (await sync(15)).pending_days;
  assertEquals(left, 0);
  const whole = hourlyRoomSeries(rows, PEERS), archived = await readRoomRestArchive(home.service, HOME, ROOM, PEERS);
  assertEquals(Array.from(archived.room_c), Array.from(whole.room_c));
  assertEquals(Array.from(archived.heater_kw), Array.from(whole.heater_kw));
  assertEquals(fitRoomRest(archived), fitRoomRest(whole));

  // Nothing new: only the day of the last sync is read again.
  const today = Math.floor(now / DAY_MS), window = (day: number) => [new Date((day - ARCHIVE_CONTEXT_DAYS) * DAY_MS).toISOString(),
    new Date(Math.min(Math.floor(now / 3_600_000) * 3_600_000, (day + 1 + ARCHIVE_CONTEXT_DAYS) * DAY_MS)).toISOString()];
  home.reads.length = 0;
  assertEquals(await sync(15), { reduced_days: 1, pending_days: 0, failed: false });
  assertEquals(home.reads, [window(today)]);

  // One corrected quarter far back re-reduces its own day, read with its context days.
  const at = 20 * 96 + 5, day = Math.floor(rows[at].start_ms / DAY_MS);
  home.change(at, { room_c: rows[at].room_c! + 4 });
  home.reads.length = 0;
  assertEquals(await sync(15), { reduced_days: 2, pending_days: 0, failed: false });
  assertEquals(home.reads, [window(today), window(day)]);
  const corrected = await readRoomRestArchive(home.service, HOME, ROOM, PEERS);
  assertEquals(Array.from(corrected.room_c), Array.from(hourlyRoomSeries(rows, PEERS).room_c));

  // A reviewed meter or thermometer assignment can alter any day: every day is listed again.
  home.review();
  assertEquals(await sync(15), { reduced_days: 15, pending_days: 26, failed: false });
});

Deno.test("late newest quarters, a hole and an unavailable meter are stored as missing and repaired when they arrive", async () => {
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 30 }, START), late = rows.length - 3;
  // The newest three quarters have not arrived, a day is missing mid-history and the meter is unavailable for a day.
  const kept = { room_c: rows[late].room_c, heat_w: rows[late].heat_w };
  for (let i = late; i < rows.length; i++) Object.assign(rows[i], { room_c: null, heat_w: null });
  const present = rows.filter((_, i) => i < 10 * 96 || i >= 11 * 96).map((row, i) => i >= 15 * 96 && i < 16 * 96 ? { ...row, heat_w: null } : row);
  const now = START + 30 * DAY_MS, home = household(present, now);
  const sync = () => syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, PEERS, 90, now, home.read);
  assertEquals(await sync(), { reduced_days: 31, pending_days: 0, failed: false });
  const archived = await readRoomRestArchive(home.service, HOME, ROOM, PEERS);
  assert(Number.isNaN(archived.room_c[archived.room_c.length - 1]), "an hour missing a quarter of its readings is not a mean");
  assert(archived.room_c.subarray(10 * 24, 11 * 24).every(Number.isNaN), "the missing day stays missing");
  assert(fitRoomRest(archived), "the room is still modelled");
  // The late quarters arrive: their day is read again and its last hour is now known.
  const from = present.length - 3;
  for (let i = from; i < present.length; i++) home.change(i, kept);
  home.reads.length = 0;
  assertEquals((await sync()).failed, false);
  assert(home.reads.length <= 2, "only the days since the last sync and the changed day are read");
  const repaired = await readRoomRestArchive(home.service, HOME, ROOM, PEERS);
  assert(!Number.isNaN(repaired.room_c[repaired.room_c.length - 1]));
});

Deno.test("a changed set of connected rooms lists every day again, and a failed read loses nothing", async () => {
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 12 }, START), now = START + 12 * DAY_MS + 3_600_000, home = household(rows, now);
  await syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, PEERS, 90, now, home.read);
  assertEquals(await syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, ["peer-a", "peer-b"], 5, now, home.read),
    { reduced_days: 5, pending_days: 8, failed: false });
  assertEquals((home.state() as { peers: string[] }).peers, ["peer-a", "peer-b"]);
  const before = JSON.stringify(home.state());
  const failure = await assertRejects(() => syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, ["peer-a", "peer-b"], 5, now,
    () => Promise.reject(new Error("history unavailable"))), RoomRestSyncError, "history unavailable");
  assertEquals(failure.step, "read");
  assertEquals(JSON.stringify(home.state()), before, "the waiting days are still listed");
});

Deno.test("days stored by an older reduction are all reduced again, and now keep the electricity whose direction was not recorded", async () => {
  // A reversible unit: no direction recorded.
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 12 }, START), now = START + 12 * DAY_MS + 3_600_000, home = household(rows, now);
  const read: typeof home.read = async (...args) => (await home.read(...args)).map(row => ({ ...row, cooling: null }));
  const sync = (budget: number) => syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, PEERS, budget, now, read);
  await sync(90);
  assertEquals((home.state() as { reduction: number }).reduction, ARCHIVE_REDUCTION);
  const archived = await readRoomRestArchive(home.service, HOME, ROOM, PEERS), whole = hourlyRoomSeries(rows, PEERS);
  assert(archived.heater_kw.every(Number.isNaN), "nothing was recorded as heating");
  assertEquals(Array.from(archived.undirected_kw), Array.from(whole.heater_kw));
  // The same archive as an older version left it: every day is listed again.
  (home.state() as { reduction: number }).reduction = 1;
  assertEquals(await sync(5), { reduced_days: 5, pending_days: 8, failed: false });
  // A day stored without the field reads as unknown, not as zero.
  for (const day of home.days.values()) delete day.undirected_kw;
  assert((await readRoomRestArchive(home.service, HOME, ROOM, PEERS)).undirected_kw.every(Number.isNaN));
});

Deno.test("each stored day keeps its thermometer, and an exchange is aligned when the history is read", async () => {
  const OLD = "a1".repeat(32), NEW = "b2".repeat(32);
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 30 }, START), whole = hourlyRoomSeries(rows, PEERS);
  // Exchanged half-way through the eleventh hour of day 20 for a thermometer reading 0.9 °C lower.
  const at = (20 * 24 + 10) * 4 + 2;
  const recorded = rows.map((row, i) => ({ ...row, room_c: i < at ? row.room_c! + 0.9 : row.room_c, source: i < at ? OLD : NEW }));
  const first = Math.floor(START / DAY_MS);
  assertEquals(daySources(recorded, first + 19, first + 21), [{ source: OLD.slice(0, 8), source_hour: null, mixed: [] },
    { source: NEW.slice(0, 8), source_hour: 11, mixed: [10] }, { source: NEW.slice(0, 8), source_hour: null, mixed: [] }]);
  // A key that is not a digest is not a thermometer's name, and a reading without a temperature has no thermometer.
  assertEquals(daySources([{ ...recorded[0], source: "living room" }, { ...recorded[1], room_c: null }], first, first), [{ source: null, source_hour: null, mixed: [] }]);

  const now = START + 30 * DAY_MS + 3_600_000, home = household(recorded, now);
  // In two pieces, newest first: the exchange is found whichever piece its day falls in.
  await syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, PEERS, 12, now, home.read);
  await syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, PEERS, 90, now, home.read);
  const stored = [...home.days.values()] as unknown as (Omit<RoomRestDay, "day"> & { day: string })[];
  assertEquals(stored.filter(day => day.source_hour !== null).map(day => [day.day, day.source_hour]), [["2025-11-21", 11]]);
  const exchange = whole.start_hour + 20 * 24 + 11;
  assertEquals(thermometerChangeHours(stored.map(day => ({ ...day, day: Math.floor(Date.parse(`${day.day}T00:00:00Z`) / DAY_MS) }))), [exchange]);
  const { series, thermometers } = await readRoomRestHistory(home.service, HOME, ROOM, PEERS);
  assertEquals(thermometers.map(change => change.hour), [exchange]);
  assert(Math.abs(thermometers[0].offset_c! + 0.9) < 0.15, `offset ${thermometers[0].offset_c}`);
  assert(Number.isNaN(series.room_c[20 * 24 + 10]), "the hour read by both thermometers is a reading of neither");
  for (let t = 0; t < whole.room_c.length; t++) if (t !== 20 * 24 + 10 && !Number.isNaN(whole.room_c[t])) {
    assert(Math.abs(series.room_c[t] - whole.room_c[t]) < 0.15, `hour ${t}`);
  }
  // An exchange at midnight is the first hour of its day; days stored before the thermometer was kept say nothing.
  const midnight = [{ day: 5, source: "a1a1a1a1", source_hour: null }, { day: 6, source: "b2b2b2b2", source_hour: null }, { day: 7, source: null }, { day: 8 },
    { day: 9, source: "b2b2b2b2" }] as unknown as RoomRestDay[];
  assertEquals(thermometerChangeHours(midnight), [6 * 24]);
  // The view reports it; the hourly export carries it beside the aligned readings.
  const viewed = await readRoomRestView({ rpc: () => Promise.resolve({ data: null, error: null }) }, home.service, HOME, ROOM, "rest", now);
  assert("rest" in viewed && viewed.rest.thermometers?.length === 1 && viewed.rest.thermometers[0].at === new Date(exchange * 3_600_000).toISOString());
  const exported = await readRoomRestView({ rpc: () => Promise.resolve({ data: null, error: null }) }, home.service, HOME, ROOM, "rest-hours", now);
  assert("hours" in exported && exported.hours.thermometers?.[0].hour === exchange);
});

Deno.test("a home with no native readings starts from the last ninety days", async () => {
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 5 }, START), now = START + 5 * DAY_MS + 3_600_000, home = household(rows, now, false);
  assertEquals(await syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, PEERS, 200, now, home.read), { reduced_days: 91, pending_days: 0, failed: false });
  assertEquals(Array.from((await readRoomRestArchive(home.service, HOME, ROOM, PEERS)).room_c.subarray(-5 * 24)),
    Array.from(hourlyRoomSeries(rows, PEERS).room_c));
});

Deno.test("the view is served from the stored history, says what is still waiting, and survives a failed sync", async () => {
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 45 }, START), now = START + 45 * DAY_MS + 12 * 3_600_000, home = household(rows, now);
  const caller = { rpc: () => Promise.resolve({ error: null }) };
  // deno-lint-ignore no-explicit-any
  const service: any = home.service;
  // The first view reduces its few days and reports the rest as waiting.
  const original = service.rpc;
  const reader = home.read;
  // readRoomRestView uses the real reader; route the fake through the service for this test.
  service.rpc = (name: string, args: Record<string, unknown>) => {
    if (name === "get_energy_room_thermal_interval_capture") {
      return reader(null, HOME, CUSTOMER, ROOM, args.p_from as string, args.p_to as string).then(found => ({ error: null, data: { sources: [],
        rows: found.map(row => ({ room_key: ROOM, room_name: "Studio", active_power_w: 1500, start_ts: new Date(row.start_ms).toISOString(), duration_s: 900,
          room_temperature_c: row.room_c, cooling: false, outdoor_temperature_c: row.outdoor_c, solar_w_per_m2: null, house_temperature_c: null,
          heat_w: row.heat_w, source: "recorder_5minute_mean", heat_attributed: false, temperature_source_key: null, probe_values: null })) } }));
    }
    if (name === "get_energy_room_operation_facts") return Promise.resolve({ data: [], error: null });
    return original(name, args);
  };
  const first = await readRoomRestView(caller, service, HOME, ROOM, "rest", now);
  assert("rest" in first && first.rest.history);
  assertEquals(first.rest.history, { reduced_days: 10, pending_days: 36, failed: false });
  // The fit behind the view is stored for planning: what the tab shows is what planning reads. With older
  // history still waiting, the room is not marked as checked, so the refit goes on to read the rest.
  assertEquals(home.models.get(ROOM)!.model, first.rest.model);
  assertEquals([home.models.get(ROOM)!.fitted_at, home.models.get(ROOM)!.checked_at], [new Date(now).toISOString(), undefined]);
  const synced = await readRoomRestView(caller, service, HOME, ROOM, "rest-sync", now);
  // The waiting days and, as on every sync, the day of the previous one.
  assertEquals(synced, { sync: { reduced_days: 37, pending_days: 0, failed: false } });
  const hours = await readRoomRestView(caller, service, HOME, ROOM, "rest-hours", now);
  assert("hours" in hours);
  assertEquals([hours.hours.kind, hours.hours.room_c.length, hours.hours.solar_w_m2.length], ["room_rest_hours_v2", 45 * 24, 45 * 24]);
  // The change listing is unavailable: the stored history is still described.
  service.rpc = (name: string, args: Record<string, unknown>) => name === "get_energy_room_rest_changes"
    ? Promise.resolve({ data: null, error: { message: "unavailable" } }) : original(name, args);
  const failed = await readRoomRestView(caller, service, HOME, ROOM, "rest", now);
  assert("rest" in failed && failed.rest.model && failed.rest.hours.usable > 1000);
  assertEquals(failed.rest.history, { reduced_days: 0, pending_days: 0, failed: true, step: "list" });
});

Deno.test("a connected room's exchanged thermometer is shifted in its neighbour's history by what its own days measured", async () => {
  // Two synthetic rooms. The connected room's thermometer is exchanged on day 20 for one reading 0.9 °C lower.
  const days = 40, first = Math.floor(START / DAY_MS), step = -0.9, exchange = (first + 20) * 24;
  const level = (hour: number) => 19 + Math.sin(hour / 24 * 2 * Math.PI);
  const read = (hour: number) => level(hour) + (hour >= exchange ? step : 0);
  const stored = (room: string) => Array.from({ length: days }, (_, d) => ({ day: new Date((first + d) * DAY_MS).toISOString().slice(0, 10),
    room_c: Array.from({ length: 24 }, (_, h) => room === "peer-a" ? read((first + d) * 24 + h) : 20),
    outdoor_c: Array(24).fill(5), heater_kw: Array(24).fill(0), undirected_kw: Array(24).fill(0), solar_w_m2: Array(24).fill(0),
    peer_c: room === ROOM ? { "peer-a": Array.from({ length: 24 }, (_, h) => read((first + d) * 24 + h)) } : {},
    source: room === "peer-a" ? (d < 20 ? "aaaaaaaa" : "bbbbbbbb") : "cccccccc", source_hour: null }));
  let failing = false;
  const service = { from: () => {
    let room = "";
    const query = { select: () => query, order: () => query, eq: (column: string, value: string) => { if (column === "room_key") room = value; return query; },
      range: () => Promise.resolve(failing && room === "peer-a" ? { data: null, error: { message: "synthetic failure" } } : { data: stored(room), error: null }) };
    return query;
  } };
  const { series, thermometers } = await readRoomRestHistory(service, HOME, ROOM, PEERS);
  assertEquals(thermometers, []);
  // Before the exchange the neighbour's temperature is in the frame of the thermometer it has now; after it, as read.
  const at = (hour: number) => series.peer_c[0][hour - series.start_hour];
  assert(Math.abs(at(exchange - 30) - (level(exchange - 30) + step)) < 0.1);
  assertEquals(at(exchange + 30), read(exchange + 30));
  // The step is gone from the neighbour's series.
  assert(Math.abs(at(exchange) - at(exchange - 1) - (level(exchange) - level(exchange - 1))) < 0.1);
  // A neighbour whose days cannot be read leaves this room's history as stored.
  failing = true;
  const unshifted = await readRoomRestHistory(service, HOME, ROOM, PEERS);
  assertEquals(unshifted.series.peer_c[0][exchange - 30 - unshifted.series.start_hour], read(exchange - 30));
  // The shift is the one the room's own alignment applies.
  const own = alignThermometers(seriesFromArchiveDays(stored("peer-a").map(row => ({ ...row, day: Math.floor(Date.parse(row.day) / DAY_MS) })), []), [exchange]);
  assertEquals(Array.from(shiftForThermometerChanges(Float64Array.from({ length: 4 }, () => 1), exchange - 2, [{ hour: exchange, offset_c: own.thermometers[0].offset_c }])),
    [1 + own.thermometers[0].offset_c!, 1 + own.thermometers[0].offset_c!, 1, 1]);
});

Deno.test("a change of assignments that says from when it counts has only those days read again", async () => {
  const days = 30, first = Math.floor(START / DAY_MS), nowMs = START + days * DAY_MS + 3_600_000;
  const home = household(syntheticRoomRows({ ...SYNTHETIC_ROOM, days }, START), nowMs);
  const sync = () => syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, PEERS, 1000, nowMs, home.read);
  // The home already has assignments when the history is first stored.
  home.review();
  await sync();
  await sync();
  const settle = async () => { home.reads.length = 0; const result = await sync(); return { result, from: home.reads.map(([from]) => Math.floor(Date.parse(from) / DAY_MS) + ARCHIVE_CONTEXT_DAYS) }; };
  // A thermometer exchanged five days ago: the days from then, and nothing earlier.
  home.review(new Date((first + 25) * DAY_MS + 7 * 3_600_000).toISOString());
  let pass = await settle();
  assertEquals(Math.min(...pass.from), first + 25);
  assertEquals(pass.result.pending_days, 0);
  // A change that alters no reading reads only what a sync always reads.
  await sync();
  home.review(null);
  pass = await settle();
  assert(Math.min(...pass.from) >= first + days - 1);
  // No answer, a failed answer, and "any reading": every day, as before.
  for (const answer of [undefined, "fails"] as const) {
    await sync();
    home.review(answer);
    pass = await settle();
    assertEquals(Math.min(...pass.from), first, String(answer));
  }
});

Deno.test("sunlight given to earlier stored days makes the fit due, as a correction does; one that cannot be had changes nothing", async () => {
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 30 }, START), now = START + 30 * DAY_MS + 12 * 3_600_000;
  const home = household(rows, now), today = Math.floor(now / DAY_MS);
  await syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, PEERS, 90, now, home.read);
  // Nothing new to reduce: the sync's only news is the sunlight, from twelve days ago.
  const asked: string[] = [];
  const filled = (oldest: number | null) => (_service: unknown, _home: string, room: string) => {
    asked.push(room);
    return Promise.resolve({ patched_days: oldest === null ? 0 : 12, oldest_day: oldest, unknown_hours: 0 });
  };
  const detail: { oldest_day?: number } = {};
  await syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, PEERS, 90, now, home.read, detail, filled(today - 12));
  assertEquals([asked, detail.oldest_day], [[ROOM], today - 12]);
  const quiet: { oldest_day?: number } = {};
  await syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, PEERS, 90, now, home.read, quiet, filled(null));
  // Only the days since the last sync were reduced again: nothing older than yesterday.
  assert(quiet.oldest_day === undefined || quiet.oldest_day >= today - 1);
});

Deno.test("a room nobody views is kept current one bounded request at a time, and refitted daily or when earlier history changes", async () => {
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 200 }, START), HOUR = 3_600_000;
  let now = START + 200 * DAY_MS + 12 * HOUR;
  const home = household(rows, now);
  const stored = () => home.models.get(ROOM) ?? {};
  const claim = (): RoomRestRefitClaim => ({ room_key: ROOM, customer_id: CUSTOMER, fitted_at: (stored().fitted_at as string | undefined) ?? null,
    backlog: (stored().backlog as number | null | undefined) ?? null, more: false });
  // As the database hands a room out: the claim puts it off in case the request never comes back.
  const refresh = () => {
    home.models.set(ROOM, { ...stored(), claimed_until: new Date(now + 3 * 60_000).toISOString(), retry_after: new Date(now + ROOM_REST_RETRY_MINUTES * 60_000).toISOString() });
    return refreshStoredRoomRest(home.service, HOME, claim(), now, home.read);
  };

  // A long unread history: each request reads one bounded piece and leaves the room due; it does not also fit.
  assertEquals(await refresh(), { room_key: ROOM, outcome: "reading", reduced_days: 90, pending_days: 111 });
  assertEquals([stored().backlog, stored().checked_at, stored().model], [111, undefined, undefined]);
  // Its own progress does not put it off: the delay the claim recorded is cleared with the claim.
  assertEquals([stored().retry_after, stored().claimed_until], [null, null]);
  assertEquals((await refresh()).outcome, "reading");
  assertEquals((await refresh()).pending_days, 0);
  assertEquals([stored().backlog, stored().checked_at], [0, undefined]);
  // With nothing left to read, the next request fits the room and stores what planning reads.
  const fitted = await refresh();
  assertEquals([fitted.outcome, fitted.fitted, fitted.pending_days, fitted.peers], ["fitted", true, 0, 1]);
  assert(fitted.stored_bytes! < 20_000, `a stored fit is a few kilobytes: ${fitted.stored_bytes}`);
  assertEquals([stored().checked_at, stored().fitted_at, stored().backlog, stored().claimed_until, stored().retry_after], [new Date(now).toISOString(), new Date(now).toISOString(), null, null, null]);
  // It is the fit the Model tab shows for the same stored history.
  const { series } = await readRoomRestHistory(home.service, HOME, ROOM, PEERS);
  assertEquals(stored().model, roomRestViewFromSeries(series, { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS, location: null, thermometers: [] }).model);
  // Its connected room has a reference table made from this room's own stored hours.
  const reference = (stored().peer_references as Record<string, { version: number; method: string; hours: number } | null>)["peer-a"];
  assert(reference && reference.version === 1 && reference.hours > 4000);

  // Three hours later nothing older than yesterday has changed: the history is checked and the fit is kept.
  now += 3 * HOUR;
  const fittedAt = stored().fitted_at;
  assertEquals((await refresh()).outcome, "current");
  assertEquals([stored().fitted_at, stored().checked_at, stored().retry_after, stored().claimed_until], [fittedAt, new Date(now).toISOString(), null, null]);
  // An hour of last month is corrected: the room is fitted again at once, not at the daily turn.
  home.change(170 * 96 + 8, { room_c: rows[170 * 96 + 8].room_c! + 1.5 });
  now += 3 * HOUR;
  assertEquals((await refresh()).outcome, "fitted");
  assertEquals(stored().fitted_at, new Date(now).toISOString());
  // Otherwise the fit is made again when it is ROOM_REST_REFIT_HOURS old.
  now += (ROOM_REST_REFIT_HOURS - 1) * HOUR;
  assertEquals((await refresh()).outcome, "current");
  now += HOUR;
  assertEquals((await refresh()).outcome, "fitted");
  // A home planned once a day: the capture comes at the same time each day and the refit it wakes ends a few
  // minutes later, so at the next capture the fit is a few minutes short of 24 hours. It is still refitted.
  now += 24 * HOUR - 3 * 60_000;
  assertEquals((await refresh()).outcome, "fitted");
  assertEquals(stored().fitted_at, new Date(now).toISOString());

  // A history that does not get shorter is left alone for a while instead of being read again and again.
  const stuck = household(syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 200 }, START), now);
  const report = await refreshStoredRoomRest(stuck.service, HOME, { room_key: ROOM, customer_id: CUSTOMER, fitted_at: null, backlog: 100, more: false }, now, stuck.read);
  assertEquals([report.outcome, typeof stuck.models.get(ROOM)!.retry_after], ["stalled", "string"]);
});

Deno.test("planning reads the stored fits in one statement and a failed read is an ordinary input", async () => {
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 60 }, START), now = START + 60 * DAY_MS + 3_600_000, home = household(rows, now);
  await syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, PEERS, 200, now, home.read);
  await refreshStoredRoomRest(home.service, HOME, { room_key: ROOM, customer_id: CUSTOMER, fitted_at: null, backlog: null, more: false }, now, home.read);
  // Through JSON, as the database returns it.
  const row = JSON.parse(JSON.stringify({ ...home.models.get(ROOM), room_key: ROOM }));
  const calls: unknown[] = [];
  const db = { rpc: (name: string, args: Record<string, unknown>) => { calls.push([name, args]);
    return Promise.resolve({ data: { rooms: [row, { room_key: "broken", model: { version: 1 }, fitted_at: "2026-01-01T00:00:00Z" }, null], names: { studio: "Studio", odd: 7 },
      location: { latitude: 59.3, longitude: 18.1 }, due: true }, error: null }); } };
  const captured = await captureStoredRoomRest(db, HOME, CUSTOMER, [ROOM, "broken", ROOM]);
  assertEquals(calls, [["capture_energy_room_rest_models", { p_home_id: HOME, p_customer_id: CUSTOMER, p_room_keys: ["broken", ROOM] }]]);
  assertEquals([captured.due, captured.unavailable, captured.names, captured.location], [true, false, { studio: "Studio" }, { latitude: 59.3, longitude: 18.1 }]);
  // A row from an older or malformed fit is a room without a fit, never an error.
  assertEquals([captured.rooms.get("broken")!.model, captured.rooms.size], [null, 2]);
  const fit = captured.rooms.get(ROOM)!;
  assertEquals(fit, readStoredRoomRest(row));
  assert(fit.model && fit.model.heater);
  // The stored fit and one day of weather are all a plan needs for the room: 96 quarters of what it exchanges heat with and is given.
  const starts = Array.from({ length: 96 }, (_, i) => now + i * 900_000);
  const weather = roomRestPlanWeather({ starts_ms: starts, now_ms: now, outdoor_c: starts.map(() => 3), observed_outdoor: starts.map(start => [start - DAY_MS, 3] as const) });
  const forcing = roomRestPlanForcing({ model: fit.model, peer_references: fit.peer_references }, weather, { "peer-a": 21 });
  assertEquals([forcing.boundary_c?.length, forcing.given_c_per_h.length, forcing.unknown_peers, forcing.mean_surroundings], [96, 96, [], false]);
  assert(forcing.boundary_c!.every(Number.isFinite) && forcing.given_c_per_h.every(Number.isFinite));
  // No rooms asked for: nothing is read. An unreadable database: no fits, and the caller is told.
  assertEquals((await captureStoredRoomRest(db, HOME, CUSTOMER, [])).rooms.size, 0);
  assertEquals(calls.length, 1);
  const failed = await captureStoredRoomRest({ rpc: () => Promise.resolve({ data: null, error: { message: "synthetic outage" } }) }, HOME, CUSTOMER, [ROOM]);
  assertEquals([failed.rooms.size, failed.unavailable, failed.due], [0, true, false]);
});

Deno.test("a room's humidity is read beside its stored hours, and a connected room's only when the room has its own", async () => {
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 5 }, START), now = START + 5 * DAY_MS + 3_600_000, home = household(rows, now);
  await syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, PEERS, 90, now, home.read);
  // A room that names no humidity sensor: one read that finds nothing, and the history is as it always was.
  const plain = await readRoomRestHistory(home.service, HOME, ROOM, PEERS);
  assertEquals([plain.humidity_unread, plain.series.humidity_pct, plain.series.peer_humidity_pct, home.humidityReads], [false, undefined, undefined, [ROOM]]);

  const iso = (day: number) => new Date(START + day * DAY_MS).toISOString().slice(0, 10);
  const hours = (value: number) => Array.from({ length: 24 }, (_, hour) => hour === 5 ? null : value + hour);
  home.storeHumidity({ [ROOM]: [{ day: iso(1), mean_pct: hours(40), max_pct: hours(45) }, { day: iso(3), mean_pct: hours(50), max_pct: null }],
    "peer-a": [{ day: iso(1), mean_pct: hours(60), max_pct: hours(61) }] });
  home.humidityReads.length = 0;
  const read = await readRoomRestHistory(home.service, HOME, ROOM, PEERS), series = read.series, at = (day: number, hour: number) => day * 24 + hour;
  assertEquals([read.humidity_unread, home.humidityReads], [false, [ROOM, "peer-a"]]);
  assertEquals(series.humidity_pct!.length, series.room_c.length);
  assertEquals([series.humidity_pct![at(1, 0)], series.humidity_max_pct![at(1, 0)], series.humidity_pct![at(3, 23)], series.peer_humidity_pct![0]![at(1, 7)]], [40, 45, 73, 67]);
  // An unknown hour, a day with nothing stored and a day whose highest readings are missing are all just unknown.
  assert([series.humidity_pct![at(1, 5)], series.humidity_pct![at(0, 0)], series.humidity_pct![at(2, 12)], series.humidity_max_pct![at(3, 0)], series.peer_humidity_pct![0]![at(3, 0)]].every(Number.isNaN));
  // The temperatures and electricity are the same hours either way.
  for (const key of ["room_c", "outdoor_c", "heater_kw", "solar_w_m2"] as const) assertEquals(Array.from(series[key]), Array.from(plain.series[key]));

  // A connected room with nothing stored has none, and is not an error.
  home.storeHumidity({ [ROOM]: [{ day: iso(1), mean_pct: hours(40), max_pct: hours(45) }] });
  assertEquals((await readRoomRestHistory(home.service, HOME, ROOM, PEERS)).series.peer_humidity_pct, [null]);
});

Deno.test("humidity that cannot be read leaves the history, the fit and the view exactly as for a room without a humidity sensor", async () => {
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 60 }, START), now = START + 60 * DAY_MS + 3_600_000, home = household(rows, now);
  await syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, PEERS, 90, now, home.read);
  const plain = await readRoomRestHistory(home.service, HOME, ROOM, PEERS);
  home.storeHumidity("fails");
  const unread = await readRoomRestHistory(home.service, HOME, ROOM, PEERS);
  assertEquals([unread.humidity_unread, unread.series.humidity_pct, unread.series.peer_humidity_pct], [true, undefined, undefined]);
  assertEquals(roomRestViewFromSeries(unread.series, { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS }), roomRestViewFromSeries(plain.series, { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS }));
  // The room's Model tab and its refit both still answer.
  const viewed = await readRoomRestView({ rpc: () => Promise.resolve({ data: null, error: null }) }, home.service, HOME, ROOM, "rest", now);
  assert("rest" in viewed && viewed.rest.model !== null);
});

Deno.test("humidity that shows no door changes nothing: the fit and the view equal those without it, and the view says the door is not used", async () => {
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 60 }, START), now = START + 60 * DAY_MS + 3_600_000, home = household(rows, now);
  await syncRoomRestArchive(home.service, HOME, CUSTOMER, ROOM, PEERS, 90, now, home.read);
  const plain = await readRoomRestHistory(home.service, HOME, ROOM, PEERS);
  const iso = (day: number) => new Date(START + day * DAY_MS).toISOString().slice(0, 10);
  const day = (index: number, base: number) => ({ day: iso(index), mean_pct: Array.from({ length: 24 }, (_, hour) => base + (index * 7 + hour * 3) % 20), max_pct: null });
  home.storeHumidity({ [ROOM]: Array.from({ length: 60 }, (_, index) => day(index, 40)), "peer-a": Array.from({ length: 60 }, (_, index) => day(index, 55)) });
  const humid = await readRoomRestHistory(home.service, HOME, ROOM, PEERS);
  assert(humid.series.humidity_pct && humid.series.peer_humidity_pct?.[0]);
  const options = { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS };
  assertEquals(fitRoomRest(humid.series, options), fitRoomRest(plain.series, options));
  const { doors, ...view } = roomRestViewFromSeries(humid.series, options);
  assertEquals(view, roomRestViewFromSeries(plain.series, options));
  assertEquals(doors, [{ peer: "peer-a", used: false, reason: "no_gain" }]);
  // The hourly export carries it for the owner's own analysis, and reads back the same.
  const exported = await readRoomRestView({ rpc: () => Promise.resolve({ data: null, error: null }) }, home.service, HOME, ROOM, "rest-hours", now);
  assert("hours" in exported && exported.hours.humidity_pct?.length === humid.series.room_c.length && exported.hours.peer_humidity_pct?.[0]);
  const back = hourlySeriesFromHours([exported.hours]);
  assertEquals(Array.from(back.humidity_pct!), Array.from(humid.series.humidity_pct));
  assertEquals(Array.from(back.peer_humidity_pct![0]!), Array.from(humid.series.peer_humidity_pct[0]));
});
