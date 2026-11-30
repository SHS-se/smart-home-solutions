import { assertEquals } from "https://deno.land/std@0.190.0/testing/asserts.ts";
import { parseRoomUpload } from "./upload.ts";

Deno.test("probe-only quarters do not require a mapped device and reject only unusable samples", () => {
  const correct = { room_key: "hall", start: "2026-11-17T08:00:00Z", temperature_c: 18.5 };
  const upload = parseRoomUpload({
    home_id: "untrusted",
    rooms: { hall: { name: "Hall", source_key: "a".repeat(64) }, garage: { name: "Garage", source_key: null } },
    slots: [correct, correct, { ...correct, room_key: "garage" },
      { ...correct, start: "2026-11-17T08:15:00Z" },
      { ...correct, temperature_c: null }, { ...correct, start: "2026-11-17T07:15:00Z" }],
  }, Date.parse("2026-11-17T08:21:00Z"));
  assertEquals(upload?.ignored, 4);
  assertEquals(upload?.slots, [
    { room_key: "hall", start_ts: "2026-11-17T08:00:00.000Z", temperature_c: 18.5 },
    { room_key: "hall", start_ts: "2026-11-17T07:15:00.000Z", temperature_c: 18.5 },
  ]);
});

Deno.test("a room's dated thermometers are kept when sound and left out when not, without failing the upload", () => {
  const now = Date.parse("2026-11-17T08:21:00Z"), key = "a".repeat(64);
  const rooms = (thermometers: unknown, source_key: string | null = key) =>
    parseRoomUpload({ rooms: { hall: { name: "Hall", source_key, thermometers } }, slots: [] }, now);
  // From the beginning, then an exchange; times are normalised.
  const kept = rooms([{ id: "synthetic-old", from: null }, { id: "synthetic-new", from: "2026-11-09T10:00:00+01:00" }]);
  assertEquals(kept?.rooms.hall.thermometers, [{ id: "synthetic-old", from: null }, { id: "synthetic-new", from: "2026-11-09T09:00:00.000Z" }]);
  assertEquals(kept?.thermometerListsIgnored, 0);
  // A stretch with no thermometer, and a room that has none now.
  assertEquals(rooms([{ id: null, from: "2026-01-01T00:00:00Z" }, { id: "synthetic-new", from: "2026-02-01T00:00:00Z" }])?.rooms.hall.thermometers?.length, 2);
  assertEquals(rooms([{ id: "synthetic-old" }, { id: null, from: "2026-02-01T00:00:00Z" }], null)?.rooms.hall.thermometers?.length, 2);
  // An older app sends no list.
  assertEquals("thermometers" in (rooms(undefined)?.rooms.hall ?? {}), false);
  for (const unusable of [
    [], "synthetic", [{ id: "", from: null }], [{ id: "none", from: null }], [{ id: "x".repeat(201), from: null }],
    [{ id: "synthetic-old", from: null }, { id: "synthetic-new", from: null }],
    [{ id: "synthetic-old", from: "2026-02-01T00:00:00Z" }, { id: "synthetic-new", from: "2026-02-01T00:00:00Z" }],
    [{ id: "synthetic-old", from: "2026-02-01T00:00:00Z" }, { id: "synthetic-new", from: "2026-01-01T00:00:00Z" }],
    [{ id: "synthetic-new", from: "not a time" }], [{ id: "synthetic-new", from: "2026-11-19T00:00:00Z" }],
    [{ id: "synthetic-old", from: null }, { id: null, from: "2026-02-01T00:00:00Z" }],
    Array.from({ length: 33 }, (_, i) => ({ id: `synthetic-${i}`, from: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() })),
  ]) {
    const upload = rooms(unusable);
    assertEquals(upload?.rooms.hall, { name: "Hall", source_key: key }, JSON.stringify(unusable));
    assertEquals(upload?.thermometerListsIgnored, 1);
  }
});
