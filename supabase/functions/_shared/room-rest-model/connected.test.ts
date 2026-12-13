// Every room below is SYNTHETIC, generated here; none is a measured household.
import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { CONNECTED_FADE_HALF_LIFE_H, connectedRoomReference, forecastConnectedRoom, type ConnectedRoomHistory, type ConnectedRoomReference } from "./connected.ts";

const START = Math.floor(Date.UTC(2025, 9, 1) / 3_600_000);
/** A repeatable stream of numbers between 0 and 1. */
function stream(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
}
/** Outdoor temperature with a season, a daily swing and weather that lasts a few days. */
function weather(hours: number, seed: number, meanC = 4, seasonC = 8): Float64Array {
  const next = stream(seed), out = new Float64Array(hours);
  let spell = 0;
  for (let t = 0; t < hours; t++) {
    if (t % 72 === 0) spell = (next() - 0.5) * 8;
    out[t] = meanC - seasonC * Math.cos(2 * Math.PI * t / (24 * 180)) + 3 * Math.sin(2 * Math.PI * ((START + t) % 24) / 24) + spell + (next() - 0.5);
  }
  return out;
}
/** A room that is warmer by day and cooler when it is cold outdoors. */
const followsWeather = (hour: number, outdoorC: number) => 20 + 0.15 * outdoorC + 0.8 * Math.sin(2 * Math.PI * ((hour % 24) - 9) / 24);
function weatherRoom(days: number, seed = 3, shift: (t: number) => number = () => 0): ConnectedRoomHistory {
  const hours = days * 24, outdoor = weather(hours, seed), next = stream(seed + 1), room = new Float64Array(hours);
  for (let t = 0; t < hours; t++) room[t] = followsWeather(START + t, outdoor[t]) + shift(t) + (next() - 0.5) * 0.2;
  return { start_hour: START, room_c: room, outdoor_c: outdoor };
}
/** A room that wanders slowly whatever the weather does, as a room beside a heated pool does. */
function wanderingRoom(days: number, seed = 5): ConnectedRoomHistory {
  const hours = days * 24, outdoor = weather(hours, seed), next = stream(seed + 1), room = new Float64Array(hours);
  let level = 25;
  for (let t = 0; t < hours; t++) { level += (next() - 0.5) * 0.12; room[t] = level; }
  return { start_hour: START, room_c: room, outdoor_c: outdoor };
}
const reference = (history: ConnectedRoomHistory) => {
  const made = connectedRoomReference(history);
  assert(made, "the room has a history");
  return made;
};
const at = (made: ConnectedRoomReference, hour: number, outdoorC: number, roomC: number | null = null) =>
  forecastConnectedRoom({ ...made, method: "reference" }, { hour, room_c: roomC, outdoor_c: outdoorC }, [{ hour, outdoor_c: outdoorC }]).temperature_c[0]!;

Deno.test("a room that follows the weather and the clock is forecast from its reference hours", () => {
  const made = reference(weatherRoom(200));
  assertEquals(made.method, "reference");
  assert(made.check && made.check.reference_error_c < 0.5 * made.check.hold_error_c, `reference ${made.check?.reference_error_c} against holding ${made.check?.hold_error_c}`);
  assertEquals(made.check.days, 14);
  // The table gives the room back at times and outdoor temperatures it has seen.
  for (const [clock, outdoor] of [[3, -2], [9, 4], [15, 8], [21, 0]]) {
    const hour = START + 24 * 400 + clock + 0.5;
    assert(Math.abs(at(made, hour, outdoor) - followsWeather(hour, outdoor)) < 0.35, `${clock}:30 at ${outdoor} °C: ${at(made, hour, outdoor)}`);
  }
});

Deno.test("a room that follows neither is held at its present temperature", () => {
  const made = reference(wanderingRoom(200));
  assertEquals(made.method, "hold");
  assert(made.check && made.check.hold_error_c < made.check.reference_error_c);
  const forecast = forecastConnectedRoom(made, { hour: START + 5000.5, room_c: 26.2, outdoor_c: 3 }, [1, 6, 24].map(h => ({ hour: START + 5000.5 + h, outdoor_c: -4 })));
  assertEquals(forecast.method, "hold");
  assertEquals(forecast.temperature_c, [26.2, 26.2, 26.2]);
  assertEquals(forecast.colder_than_history, false);
});

Deno.test("the room's present difference from its reference fades and is not carried through the plan", () => {
  const made = reference(weatherRoom(200)), hour = START + 24 * 400 + 12.5, outdoor = 5;
  const usual = at(made, hour, outdoor), ahead = [0, CONNECTED_FADE_HALF_LIFE_H, 4 * CONNECTED_FADE_HALF_LIFE_H].map(h => ({ hour: hour + h, outdoor_c: outdoor }));
  const warm = forecastConnectedRoom(made, { hour, room_c: usual + 2, outdoor_c: outdoor }, ahead).temperature_c as number[];
  const plain = forecastConnectedRoom(made, { hour, room_c: usual, outdoor_c: outdoor }, ahead).temperature_c as number[];
  assertAlmostEquals(warm[0] - plain[0], 2, 1e-9);
  assertAlmostEquals(warm[1] - plain[1], 1, 1e-9);
  assertAlmostEquals(warm[2] - plain[2], 0.125, 1e-9);
});

Deno.test("colder than the history the forecast continues along the room's change with the cold, never warmer than its coldest reference", () => {
  const made = reference(weatherRoom(200));
  const hour = START + 24 * 400 + 5.5, coldest = made.coldest_outdoor_c;
  const known = forecastConnectedRoom(made, { hour, room_c: null, outdoor_c: coldest + 2 }, [{ hour, outdoor_c: coldest + 2 }]);
  assertEquals(known.colder_than_history, false);
  const cold = forecastConnectedRoom(made, { hour, room_c: null, outdoor_c: coldest - 6 }, [0, 3, 6].map(c => ({ hour, outdoor_c: coldest - c })));
  assertEquals(cold.colder_than_history, true);
  assertEquals(cold.coldest_outdoor_c, coldest);
  const [edge, colder, coldestYet] = cold.temperature_c as number[];
  assert(colder <= edge && coldestYet < colder, `${edge}, ${colder}, ${coldestYet}`);
  // The synthetic room loses 0.15 °C per °C outdoors; the continuation is close to that and leans cold.
  const perC = (colder - coldestYet) / 3;
  assert(perC > 0.08 && perC < 0.3, `change per °C ${perC}`);
  assert(coldestYet <= followsWeather(hour, coldest - 6) + 0.6, `leans cold: ${coldestYet} against ${followsWeather(hour, coldest - 6)}`);
});

Deno.test("a room that is warmer when it is colder outdoors is not continued warmer", () => {
  const hours = 200 * 24, outdoor = weather(hours, 9), room = Float64Array.from(outdoor, (value, t) => 21 - 0.2 * value + 0.3 * Math.sin(t / 5));
  const made = reference({ start_hour: START, room_c: room, outdoor_c: outdoor });
  assert(made.cold_c_per_c.every(slope => slope === 0));
  const hour = START + 24 * 400 + 5.5, coldest = made.coldest_outdoor_c;
  const [edge, beyond] = forecastConnectedRoom({ ...made, method: "reference" }, { hour, room_c: null, outdoor_c: coldest }, [0, 8].map(c => ({ hour, outdoor_c: coldest - c }))).temperature_c as number[];
  assert(beyond <= edge + 1e-9);
});

Deno.test("recent hours count for more than old ones", () => {
  // The room has been 2 °C warmer for its last 40 days.
  const made = reference(weatherRoom(240, 3, t => t >= 200 * 24 ? 2 : 0));
  const hour = START + 24 * 400 + 12.5;
  const value = at(made, hour, 4), before = followsWeather(hour, 4);
  assert(value > before + 1, `${value} against ${before} before the change`);
});

Deno.test("outdoor temperatures with too few hours widen, and a step with none takes its neighbours", () => {
  // Ten days at about 10 °C and ten at about -5 °C, with nothing in between.
  const hours = 20 * 24, outdoor = new Float64Array(hours), room = new Float64Array(hours);
  for (let t = 0; t < hours; t++) { outdoor[t] = (t < 240 ? 10 : -5) + 0.4 * Math.sin(t); room[t] = t < 240 ? 21 : 19; }
  const made = reference({ start_hour: START, room_c: room, outdoor_c: outdoor });
  const hour = START + 24 * 400 + 12.5;
  assertAlmostEquals(at(made, hour, 10), 21, 0.05);
  assertAlmostEquals(at(made, hour, -5), 19, 0.05);
  const between = at(made, hour, 2.5);
  assert(between > 19 && between < 21, `between the two: ${between}`);
});

Deno.test("missing readings are ordinary input", () => {
  const history = weatherRoom(120);
  // A hole in the middle, a late newest day and an outdoor sensor that was away for a week.
  history.room_c.fill(NaN, 1000, 1100);
  history.room_c.fill(NaN, history.room_c.length - 24);
  history.outdoor_c.fill(NaN, 1500, 1668);
  const made = reference(history), hour = START + 120 * 24 + 0.5;
  // No present reading: the reference stands alone. No outdoor forecast for an interval: the nearest before it.
  const forecast = forecastConnectedRoom({ ...made, method: "reference" }, { hour, room_c: null, outdoor_c: 3 }, [{ hour: hour + 1, outdoor_c: null }, { hour: hour + 2, outdoor_c: 1 }, { hour: hour + 3, outdoor_c: null }]);
  assert(forecast.temperature_c.every(value => value !== null && Number.isFinite(value)));
  // Nothing known outdoors at all: the present temperature is held.
  assertEquals(forecastConnectedRoom({ ...made, method: "reference" }, { hour, room_c: 20.4, outdoor_c: null }, [{ hour: hour + 1, outdoor_c: null }]).temperature_c, [20.4]);
  // No history at all, and a room with a reading but no table.
  const empty = { start_hour: START, room_c: new Float64Array(48).fill(NaN), outdoor_c: new Float64Array(48).fill(2) };
  assertEquals(connectedRoomReference(empty), null);
  assertEquals(forecastConnectedRoom(null, { hour, room_c: 19, outdoor_c: 2 }, [{ hour: hour + 1, outdoor_c: 2 }]).temperature_c, [19]);
  assertEquals(forecastConnectedRoom(null, { hour, room_c: null, outdoor_c: 2 }, [{ hour: hour + 1, outdoor_c: 2 }]).temperature_c, [null]);
});

Deno.test("a room in Off mode is never forecast warmer than it is now, and nothing changes where it is not", () => {
  const made = { ...reference(weatherRoom(120)), method: "reference" as const }, hour = START + 120 * 24 + 0.5;
  const ahead = Array.from({ length: 288 }, (_, i) => ({ hour: hour + 0.125 + i / 4, outdoor_c: -2 }));
  // A cold room in a house that is not being heated: 9 °C where its heated history has about 20 °C.
  const now = { hour, room_c: 9, outdoor_c: -2 };
  const usual = forecastConnectedRoom(made, now, ahead);
  assert(usual.temperature_c[287]! > 18, `left to its history it is back among its heated hours: ${usual.temperature_c[287]}`);
  // No flags, an empty list and a list with none set are all the forecast as it was, number for number.
  for (const off of [undefined, null, [], ahead.map(() => false)]) assertEquals(forecastConnectedRoom(made, now, ahead, off), usual);
  // Off throughout: held at its present temperature.
  assertEquals(forecastConnectedRoom(made, now, ahead, ahead.map(() => true)).temperature_c, ahead.map(() => 9));
  // Off for the first day only: held there, and exactly the usual forecast in every interval after it.
  const first = ahead.map((_, i) => i < 96), part = forecastConnectedRoom(made, now, ahead, first).temperature_c;
  assertEquals(part, usual.temperature_c.map((value, i) => i < 96 ? 9 : value));
  // A room warmer than its history is not held warm: the colder of the two stands, so Off can only lower a forecast.
  const warm = { hour, room_c: 26, outdoor_c: -2 }, warmUsual = forecastConnectedRoom(made, warm, ahead).temperature_c;
  assertEquals(forecastConnectedRoom(made, warm, ahead, ahead.map(() => true)).temperature_c, warmUsual.map(value => Math.min(26, value!)));
  // No present reading: there is nothing to hold, so the reference stands and nothing fails.
  const unread = { hour, room_c: null, outdoor_c: -2 };
  assertEquals(forecastConnectedRoom(made, unread, ahead, ahead.map(() => true)), forecastConnectedRoom(made, unread, ahead));
  // Colder than the history is said only of intervals read from the reference, not of a room held throughout.
  const frost = ahead.map(interval => ({ ...interval, outdoor_c: -30 }));
  assertEquals(forecastConnectedRoom(made, { ...now, outdoor_c: -30 }, frost).colder_than_history, true);
  assertEquals(forecastConnectedRoom(made, { ...now, outdoor_c: -30 }, frost, frost.map(() => true)).colder_than_history, false);
  assertEquals(forecastConnectedRoom(made, { ...now, outdoor_c: -30 }, frost, first).colder_than_history, true);
});

Deno.test("a room with a few days of history is compared on half of them, and one with a day is held", () => {
  const short = reference(weatherRoom(6));
  assertEquals(short.check?.days, 3);
  const day = reference(weatherRoom(1));
  assertEquals(day.check, null);
  assertEquals(day.method, "hold");
});

Deno.test("the table is small and a plan only looks it up", () => {
  const history = weatherRoom(410);
  const started = performance.now(), made = reference(history), built = performance.now() - started;
  const bytes = JSON.stringify(made).length;
  assert(bytes < 12_000, `${bytes} bytes`);
  // 72 hours of quarters, as a plan asks.
  const hour = START + 410 * 24 + 0.125, ahead = Array.from({ length: 288 }, (_, i) => ({ hour: hour + i / 4, outdoor_c: 2 - i / 100 }));
  const looked = performance.now();
  for (let i = 0; i < 100; i++) forecastConnectedRoom(made, { hour, room_c: 20, outdoor_c: 2 }, ahead);
  const perPlan = (performance.now() - looked) / 100;
  // Generous bounds for a slow test machine: the build is a few milliseconds and a plan's lookups well under one.
  assert(built < 500, `built in ${built} ms`);
  assert(perPlan < 5, `${perPlan} ms per plan`);
});
