// Every heater below is SYNTHETIC; none is a measured household.
import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { connectedHeaterAhead, connectedHeaterReference, usableConnectedHeaterReference } from "./connected-heater-plan.ts";

const HOUR = 3_600_000, START = Math.floor(Date.UTC(2025, 10, 1) / HOUR);
// 90 days of a heat pump that is off from 23:00 to 04:00, and on mild afternoons above 8 °C outdoors.
const hours = 90 * 24;
const outdoor = Float64Array.from({ length: hours }, (_, t) => 3 + 7 * Math.sin(t / 131) + 3 * Math.sin((((START + t) % 24) - 9) / 24 * 2 * Math.PI));
const clock = (t: number) => (START + t) % 24;
const drive = Float64Array.from({ length: hours }, (_, t) => clock(t) >= 23 || clock(t) < 4 || (outdoor[t] > 8 && clock(t) >= 12 && clock(t) < 17) ? 0 : 1);
const at = (day: number, hourOfDay: number) => START + (90 + day) * 24 + hourOfDay + 0.5;

Deno.test("a connected heater's usual running is read by time of day and outdoor temperature", () => {
  const reference = connectedHeaterReference({ start_hour: START, drive, outdoor_c: outdoor })!;
  assert(usableConnectedHeaterReference(reference));
  assertEquals([reference.version, reference.drive_m.length, reference.hours], [1, 24, hours]);
  const ahead = (outdoorC: number | null) => connectedHeaterAhead(reference, outdoorC, Array.from({ length: 24 }, (_, h) => ({ hour: at(0, h), outdoor_c: outdoorC })));
  const cold = ahead(0);
  // Off in the small hours, on through the day, with the hours around a change in between.
  assertAlmostEquals(cold[1], 0, 0.05);
  assertAlmostEquals(cold[10], 1, 0.05);
  assertAlmostEquals(cold[20], 1, 0.05);
  assert(cold[4] > 0.2 && cold[4] < 0.9 && cold[23] < 0.8, `the hours it starts and stops: ${cold[4]}, ${cold[23]}`);
  // On a mild day it rests in the afternoon, as it did on mild days.
  const mild = ahead(10);
  assert(mild[14] < 0.3 && mild[9] > 0.9, `a mild afternoon and morning: ${mild[14]}, ${mild[9]}`);
  // Colder or warmer than anything in its history: the nearest it has, never more.
  assertEquals(ahead(-30), ahead(reference.outdoor_from_c));
  assert(ahead(40).every(value => value >= 0 && value <= 1));
  // A day's sum is the hours it usually runs.
  assertAlmostEquals(cold.reduce((sum, value) => sum + value, 0), 19, 1);
});

Deno.test("a plan is never refused a connected heater's running for a missing forecast, and a broken table is no table", () => {
  const reference = connectedHeaterReference({ start_hour: START, drive, outdoor_c: outdoor })!, mean = reference.mean_m / 1000;
  // No outdoor temperature at all: its mean over its history.
  assertEquals(connectedHeaterAhead(reference, null, [{ hour: at(0, 12), outdoor_c: null }, { hour: at(0, 1), outdoor_c: null }]), [mean, mean]);
  // A gap in the forecast takes the nearest temperature before it.
  const gap = connectedHeaterAhead(reference, 0, [{ hour: at(0, 12), outdoor_c: null }, { hour: at(0, 13), outdoor_c: 0 }]);
  assertAlmostEquals(gap[0], gap[1], 0.05);
  // Unknown electricity and unknown weather are left out of the table; with nothing left there is no table.
  const sparse = Float64Array.from(drive, (value, t) => t % 3 ? NaN : value);
  assert(connectedHeaterReference({ start_hour: START, drive: sparse, outdoor_c: outdoor })!.hours === hours / 3);
  assertEquals(connectedHeaterReference({ start_hour: START, drive: new Float64Array(48).fill(NaN), outdoor_c: outdoor.subarray(0, 48) }), null);
  // A heater counted by its kWh keeps its kW.
  const kw = connectedHeaterReference({ start_hour: START, drive: Float64Array.from(drive, value => value * 0.6), outdoor_c: outdoor })!;
  assertAlmostEquals(connectedHeaterAhead(kw, 0, [{ hour: at(0, 10), outdoor_c: 0 }])[0], 0.6, 0.03);
  for (const broken of [null, {}, { ...reference, version: 2 }, { ...reference, drive_m: reference.drive_m.slice(1) }, { ...reference, mean_m: "0.5" }, { ...reference, drive_m: reference.drive_m.map(() => ["x"]) }]) {
    assertEquals(usableConnectedHeaterReference(broken), false);
  }
});
