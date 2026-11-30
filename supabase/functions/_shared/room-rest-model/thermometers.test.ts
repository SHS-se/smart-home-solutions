// Every room below is SYNTHETIC (synthetic-room.fixture.ts); none is a measured household.
import { assert, assertEquals } from "@std/assert";
import { fitRoomRest } from "./fit.ts";
import { hourlyRoomSeries, type HourlyRoomSeries } from "./hourly.ts";
import { SYNTHETIC_ROOM, syntheticRoomRows } from "./synthetic-room.fixture.ts";
import { alignThermometers, EXCHANGE_GAP_HOURS } from "./thermometers.ts";

const START = Date.UTC(2025, 10, 1), PEERS = ["peer-a"];
/** Heated in two-hour runs every morning: between runs the room moves smoothly, as measured rooms do. */
const room = () => hourlyRoomSeries(syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 40,
  control: { kind: "runs", starts_h: Array.from({ length: 40 }, (_, day) => day * 24 + 5), hours: 2 } }, START), PEERS);
/** A thermostat that switches every hour: its sawtooth is the hardest case for reading a step. */
const chattering = () => hourlyRoomSeries(syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 40 }, START), PEERS);
/** The same room as two thermometers recorded it: the one read up to `at` reads `higher` °C above the one read since. */
const exchanged = (series: HourlyRoomSeries, at: number, higher: number): HourlyRoomSeries =>
  ({ ...series, room_c: Float64Array.from(series.room_c, (value, t) => t < at ? value + higher : value) });
const worst = (a: Float64Array, b: Float64Array) => a.reduce((most, value, t) => Number.isNaN(value + b[t]) ? most : Math.max(most, Math.abs(value - b[t])), 0);

Deno.test("an exchanged thermometer's steady difference is measured at the exchange and earlier readings are shifted by it", () => {
  const whole = room();
  // During the morning's heater run, just after it and in a quiet evening hour.
  for (const at of [30 * 24 + 6, 30 * 24 + 8, 30 * 24 + 21]) {
    const recorded = exchanged(whole, at, 0.9), { series, thermometers } = alignThermometers(recorded, [whole.start_hour + at]);
    assertEquals(thermometers.length, 1);
    assertEquals(thermometers[0].hour, whole.start_hour + at);
    // The room's own change over that hour is told from earlier days and from the hours either side.
    assert(Math.abs(thermometers[0].offset_c! + 0.9) < 0.15, `offset ${thermometers[0].offset_c} at hour ${at % 24}`);
    assert(worst(series.room_c, whole.room_c) < 0.15);
    // Under a thermostat that switches every hour the step is read less exactly, and still most of it.
    const harsh = chattering(), read = alignThermometers(exchanged(harsh, at, 0.9), [harsh.start_hour + at]);
    assert(Math.abs(read.thermometers[0].offset_c! + 0.9) < 0.45, `chattering offset ${read.thermometers[0].offset_c} at hour ${at % 24}`);
    assertEquals(Array.from(series.room_c.subarray(at)), Array.from(whole.room_c.subarray(at)), "readings by the present thermometer are untouched");
    // The model of the aligned history is the room's; the model of the recorded one saw a room that cooled.
    const truth = fitRoomRest(whole)!, aligned = fitRoomRest(series)!, stepped = fitRoomRest(recorded)!;
    assert(Math.abs(aligned.heater!.c_per_kwh - truth.heater!.c_per_kwh) < Math.abs(stepped.heater!.c_per_kwh - truth.heater!.c_per_kwh) + 1e-9);
  }
  assertEquals(alignThermometers(whole, []), { series: whole, thermometers: [] });
});

Deno.test("two exchanges add up, and an exchange outside the history changes nothing", () => {
  const whole = room(), first = 12 * 24 + 3, second = 31 * 24 + 14;
  const recorded = exchanged(exchanged(whole, second, -0.6), first, 1.1);
  const { series, thermometers } = alignThermometers(recorded, [whole.start_hour + second, whole.start_hour + first, whole.start_hour - 5, whole.start_hour + 10_000]);
  assertEquals(thermometers.map(change => change.hour), [whole.start_hour + first, whole.start_hour + second]);
  assert(Math.abs(thermometers[0].offset_c! + 1.1) < 0.15 && Math.abs(thermometers[1].offset_c! - 0.6) < 0.15, JSON.stringify(thermometers));
  // Readings before both exchanges carry both shifts.
  assert(worst(series.room_c, whole.room_c) < 0.3);
});

Deno.test("readings missing at the exchange, a hole before it and a short history leave a bounded answer, never an invented one", () => {
  const whole = room(), at = 30 * 24 + 9;
  // The newest reading before the exchange is late and a short hole follows it: still within reach.
  const near = exchanged(whole, at, 0.9);
  near.room_c[at - 1] = NaN;
  near.room_c[at] = NaN;
  assert(Math.abs(alignThermometers(near, [whole.start_hour + at]).thermometers[0].offset_c! + 0.9) < 0.3);
  // The old thermometer stopped long before the new one started: the step is not the instruments'.
  const far = exchanged(whole, at, 0.9);
  for (let t = at - EXCHANGE_GAP_HOURS; t <= at; t++) far.room_c[t] = NaN;
  const unknown = alignThermometers(far, [whole.start_hour + at]);
  assertEquals(unknown.thermometers, [{ hour: whole.start_hour + at, offset_c: null }]);
  assertEquals(Array.from(unknown.series.room_c), Array.from(far.room_c), "nothing is shifted by a difference that was not measured");
  // A thermometer that is plainly somewhere else is not a steady difference.
  assertEquals(alignThermometers(exchanged(whole, at, 16), [whole.start_hour + at]).thermometers[0].offset_c, null);
  // Days missing before the exchange: fewer earlier days to learn the usual change from, still an answer.
  const holed = exchanged(whole, at, 0.9);
  holed.room_c.fill(NaN, at - 6 * 24, at - 2 * 24);
  assert(Math.abs(alignThermometers(holed, [whole.start_hour + at]).thermometers[0].offset_c! + 0.9) < 0.6);
  // An exchange in the second hour of the history has no earlier days at all.
  assert(alignThermometers(exchanged(whole, 1, 0.9), [whole.start_hour + 1]).thermometers[0].offset_c !== null);
});

Deno.test("a thermometer still reaching the room's temperature has its first hour left out and the step measured after it", () => {
  const whole = room(), at = 30 * 24 + 21;
  // Carried in from somewhere colder: half a degree short in its first hour, then steady 0.9 °C below the old one.
  const settling = exchanged(whole, at, 0.9);
  settling.room_c[at] -= 0.5;
  const read = alignThermometers(settling, [whole.start_hour + at]);
  assertEquals(read.thermometers[0].settling_hours, 1);
  assert(Math.abs(read.thermometers[0].offset_c! + 0.9) < 0.2, `offset ${read.thermometers[0].offset_c}`);
  assert(Number.isNaN(read.series.room_c[at]), "the settling hour is not a reading of the room");
  assert(worst(read.series.room_c, whole.room_c) < 0.2);
  // One that was already at the room's temperature keeps its first hour.
  const steady = alignThermometers(exchanged(whole, at, 0.9), [whole.start_hour + at]);
  assertEquals("settling_hours" in steady.thermometers[0], false);
  assert(!Number.isNaN(steady.series.room_c[at]));
  // With a missing hour already between the two thermometers nothing more is left out.
  const apart = exchanged(whole, at, 0.9);
  apart.room_c[at] = NaN;
  apart.room_c[at + 1] -= 0.5;
  assertEquals("settling_hours" in alignThermometers(apart, [whole.start_hour + at]).thermometers[0], false);
});
