import { assertEquals } from "jsr:@std/assert@1";
import { ingestRoomHumidity, parseRoomHumidity, ROOM_HUMIDITY_RUN_HOURS } from "./room-humidity.ts";

// Synthetic rooms and readings only; no household data.
const HOUR = 3_600_000, DAY = 24 * HOUR;
const FROM = Date.parse("2026-01-01T00:00:00Z"), TO = Date.parse("2026-12-03T10:00:00Z");
const blank = () => new Array(24).fill(null);

Deno.test("room humidity runs are folded into one row per room and UTC day, unknown hours staying unknown", () => {
  const parsed = parseRoomHumidity([
    { room_key: "study", start: "2026-12-01T22:00:00+00:00", mean_pct: [41, null, 43.5, 44], max_pct: [42, null, 47, null] },
    { room_key: "bath", start: "2026-12-02T01:00:00Z", mean_pct: [60], max_pct: [85] },
  ], FROM, TO);
  const first = blank(), firstMax = blank(), second = blank(), secondMax = blank(), bath = blank(), bathMax = blank();
  first[22] = 41; firstMax[22] = 42; second[0] = 43.5; secondMax[0] = 47; second[1] = 44; bath[1] = 60; bathMax[1] = 85;
  assertEquals(parsed.days, [
    { room_key: "bath", day: "2026-12-02", mean_pct: bath, max_pct: bathMax },
    { room_key: "study", day: "2026-12-01", mean_pct: first, max_pct: firstMax },
    { room_key: "study", day: "2026-12-02", mean_pct: second, max_pct: secondMax },
  ]);
  assertEquals([parsed.received, parsed.hours, parsed.ignored], [4, 4, {}]);
});

Deno.test("a reading that cannot be stored is left out for good and still counted as taken in", () => {
  const parsed = parseRoomHumidity([
    { room_key: "study", start: "2026-12-02T00:00:00Z", mean_pct: [140, -1, "50", 55, 56], max_pct: [150, 0, 60, 40, 130] },
    { room_key: "study", start: "2025-06-01T00:00:00Z", mean_pct: [50] },
    { room_key: "study", start: "2026-12-03T09:00:00Z", mean_pct: [50, 51] },
    { room_key: "", start: "2026-12-02T00:00:00Z", mean_pct: [50] },
    { room_key: "study", start: "2026-12-02T00:30:00Z", mean_pct: [50] },
    { room_key: "study", start: "2026-12-02T00:00:00Z", mean_pct: new Array(ROOM_HUMIDITY_RUN_HOURS + 1).fill(50) },
    { room_key: "study", start: "2026-12-02T00:00:00Z" },
    null,
  ], FROM, TO);
  // Only the two readings that are a relative humidity inside the kept history are stored;
  // a highest reading that is not one, or is below the mean, is left unknown on its own.
  const mean = blank(), max = blank(), late = blank();
  mean[3] = 55; mean[4] = 56; late[9] = 50;
  assertEquals(parsed.days, [{ room_key: "study", day: "2026-12-02", mean_pct: mean, max_pct: max }, { room_key: "study", day: "2026-12-03", mean_pct: late, max_pct: blank() }]);
  assertEquals(parsed.hours, 3);
  // Every hour sent with a reading is confirmed, so the app never sends a hopeless hour again.
  assertEquals(parsed.received, 5 + 1 + 2 + 1 + 1 + ROOM_HUMIDITY_RUN_HOURS + 1);
  assertEquals(parsed.ignored, { invalid_room_humidity_reading: 3, room_humidity_outside_history: 2, invalid_room_humidity_run: 5 });
  assertEquals(parseRoomHumidity({ rooms: [] }, FROM, TO), { days: [], received: 0, hours: 0, ignored: { invalid_room_humidity: 1 } });
});

Deno.test("a later hour of the same room and time replaces an earlier one within an upload", () => {
  const parsed = parseRoomHumidity([
    { room_key: "study", start: "2026-12-02T05:00:00Z", mean_pct: [40], max_pct: [45] },
    { room_key: "study", start: "2026-12-02T05:00:00Z", mean_pct: [42] },
  ], FROM, TO);
  assertEquals([parsed.days[0].mean_pct[5], parsed.days[0].max_pct[5], parsed.received, parsed.hours], [42, null, 2, 1]);
});

Deno.test("the website always says it stores humidity, and confirms hours only when they were stored", async () => {
  const calls: Record<string, unknown>[] = [];
  const db = (error: unknown) => ({ rpc: (name: string, args: Record<string, unknown>) => { calls.push({ name, ...args }); return Promise.resolve({ data: 2, error }); } });
  const scope = { homeId: "home", customerId: "customer", fromMs: FROM, toMs: TO };
  const humidity = [{ room_key: "study", start: "2026-12-02T05:00:00Z", mean_pct: [40, 41], max_pct: [45, 46] }];
  assertEquals((await ingestRoomHumidity(db(null), { ...scope, humidity: undefined })).exchange, { room_humidity_supported: true });
  assertEquals(calls.length, 0);
  assertEquals((await ingestRoomHumidity(db(null), { ...scope, humidity })).exchange, { room_humidity_supported: true, room_humidity_accepted: 2 });
  assertEquals([calls[0].name, calls[0].p_home_id, calls[0].p_customer_id, (calls[0].p_rows as unknown[]).length], ["record_energy_room_humidity", "home", "customer", 1]);
  // A failed write is not an error of the upload: the hours are unconfirmed and the app sends them again.
  assertEquals((await ingestRoomHumidity(db({ message: "timeout" }), { ...scope, humidity })).exchange, { room_humidity_supported: true, room_humidity_accepted: null });
  assertEquals((await ingestRoomHumidity({ rpc: () => Promise.reject(new Error("offline")) }, { ...scope, humidity })).exchange, { room_humidity_supported: true, room_humidity_accepted: null });
  // Nothing storable is nothing to write, and still confirmed.
  assertEquals((await ingestRoomHumidity({ rpc: () => { throw new Error("not called"); } }, { ...scope, humidity: [{ room_key: "study", start: "2020-01-01T00:00:00Z", mean_pct: [40] }] })).exchange,
    { room_humidity_supported: true, room_humidity_accepted: 1 });
  assertEquals(DAY, 24 * HOUR);
});
