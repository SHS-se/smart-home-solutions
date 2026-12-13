// SYNTHETIC rooms; no household data. See room-rest-fit-unchanged.fixture.ts for what is pinned and why.
import { assert, assertEquals } from "@std/assert";
import { ROOM_REST_FIT_UNCHANGED_PATH, roomRestFitUnchangedCases } from "./room-rest-fit-unchanged.fixture.ts";

/** Every number to twelve significant figures: the pinned figures were reproduced to the last bit where they were
 * written, and this leaves room only for another machine's last digit of a sine or a power. */
const rounded = (value: unknown): unknown => typeof value === "number" ? Number(value.toPrecision(12))
  : Array.isArray(value) ? value.map(rounded)
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, rounded(entry)])) : value;

Deno.test("the faster fit stores the model the fit stored before it, for every kind of room it was changed for", async () => {
  const pinned = (JSON.parse(await Deno.readTextFile(ROOM_REST_FIT_UNCHANGED_PATH)) as { cases: Record<string, unknown> }).cases, now = roomRestFitUnchangedCases();
  assertEquals(Object.keys(now), Object.keys(pinned));
  for (const name of Object.keys(pinned)) assertEquals(rounded(now[name]), rounded(pinned[name]), name);
  // The cases reach what they are there for: a delay found by the search, a heat pump's line, doors in the fit, a connected heater in use.
  const cases = now as Record<string, { model?: { heater?: { lag_h: number; outdoor?: unknown }; connected?: unknown }; doors?: unknown[]; connected_heaters?: unknown[] }>;
  assert(cases.slab_stored.model!.heater!.lag_h > 1, "the slab's delay is found");
  assert(cases.heat_pump_stored.model!.heater!.outdoor, "the heat pump's warming follows the outdoor temperature");
  assert(cases.heavy_stored.model!.connected, "the heavy room stores its connected heater");
  assertEquals([cases.heavy_with_doors.doors!.length, cases.heavy_with_doors.connected_heaters!.length], [3, 2]);
});
