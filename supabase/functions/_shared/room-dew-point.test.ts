// Synthetic hours; no household's readings.
import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { DEW_POINT_WINDOW_HOURS, readRoomDewPoints } from "./room-dew-point.ts";
import { dewPointC } from "./room-rest-model/door.ts";

const NOW_HOUR = 499_000, NOW = NOW_HOUR * 3_600_000 + 20 * 60_000;
const hours = (count: number, temperature: number, humidity: number, from = NOW_HOUR - count + 1) =>
  Array.from({ length: count }, (_, i) => [from + i, temperature, humidity]);

Deno.test("a room's figure is the median of the last day's hourly dew points, each from that hour's own readings", () => {
  // 20 °C at 60 % is a dew point of 12.0 °C.
  const steady = readRoomDewPoints([{ room_key: "bath", measured: true, hours: hours(24, 20, 60) }], NOW).get("bath")!;
  assertAlmostEquals(steady.dew_point_c!, dewPointC(20, 60), 1e-12);
  assertAlmostEquals(steady.dew_point_c!, 12.0, 0.05);
  assertEquals([steady.measured, steady.hours], [true, 24]);
});

Deno.test("a shower's two damp hours do not move the figure a room is held at", () => {
  const day = hours(24, 20, 60);
  day[10] = [day[10][0], 23, 95]; day[11] = [day[11][0], 22, 90];
  const shower = readRoomDewPoints([{ room_key: "bath", measured: true, hours: day }], NOW).get("bath")!;
  assertAlmostEquals(shower.dew_point_c!, dewPointC(20, 60), 1e-12);
});

Deno.test("a room cooling at the same moisture keeps its dew point, as its relative humidity rises", () => {
  // The same air at 20, 16 and 12 °C: relative humidity 60, 77 and nearly 100 %, dew point unchanged.
  const moisture = dewPointC(20, 60);
  const cooling = [20, 18, 16, 14, 13].map((temperature, i) => {
    const saturation = (t: number) => Math.exp(17.62 * t / (243.12 + t));
    return [NOW_HOUR - 4 + i, temperature, 100 * saturation(moisture) / saturation(temperature)];
  });
  const result = readRoomDewPoints([{ room_key: "bed", measured: true, hours: cooling }], NOW).get("bed")!;
  assertAlmostEquals(result.dew_point_c!, moisture, 1e-9);
});

Deno.test("only the last day's hours count, and a room with none has no figure but is still known to measure", () => {
  const old = hours(30, 20, 40, NOW_HOUR - 60), recent = hours(6, 20, 60);
  const result = readRoomDewPoints([
    { room_key: "mixed", measured: true, hours: [...old, ...recent] },
    { room_key: "stale", measured: true, hours: old },
    { room_key: "never", measured: false, hours: [] },
  ], NOW);
  assertEquals(result.get("mixed")!.hours, 6);
  assertAlmostEquals(result.get("mixed")!.dew_point_c!, dewPointC(20, 60), 1e-12);
  assertEquals(result.get("stale"), { measured: true, dew_point_c: null, hours: 0 });
  assertEquals(result.get("never"), { measured: false, dew_point_c: null, hours: 0 });
  // The window is a day back from now; an hour at its edge is in, one before it is out.
  const edge = readRoomDewPoints([{ room_key: "edge", measured: true,
    hours: [[NOW_HOUR - DEW_POINT_WINDOW_HOURS, 20, 60], [NOW_HOUR - DEW_POINT_WINDOW_HOURS + 1, 20, 60]] }], NOW).get("edge")!;
  assertEquals(edge.hours, 1);
});

Deno.test("anything that is not a reading is passed over, and nothing throws", () => {
  for (const rows of [null, undefined, "rows", 5, {}, [null, 5, "x", {}, { room_key: 5 }, { room_key: "" }]]) {
    assertEquals(readRoomDewPoints(rows, NOW).size, 0);
  }
  const result = readRoomDewPoints([{ room_key: "odd", hours: [null, "x", [NOW_HOUR], [NOW_HOUR, "20", 60], [NOW_HOUR, 20, null],
    [NOW_HOUR, 20, 0], [NOW_HOUR, 20, 140], [NOW_HOUR + 5, 20, 60], [NOW_HOUR, 20, 60]] }], NOW).get("odd")!;
  // One real hour; having it is itself evidence that the room measures humidity.
  assertEquals([result.hours, result.measured], [1, true]);
  assert(Number.isFinite(result.dew_point_c));
  assertEquals(readRoomDewPoints([{ room_key: "none", hours: "soon" }], NOW).get("none"), { measured: false, dew_point_c: null, hours: 0 });
});
