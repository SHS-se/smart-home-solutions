import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { stepRoomRestBreakdown } from "./breakdown.ts";
import { heldOutRoomRestCheck } from "./evidence.ts";
import type { RoomRestModel } from "./fit.ts";
import { hourlyRoomSeries } from "./hourly.ts";
import { SYNTHETIC_ROOM, syntheticRoomRows } from "./synthetic-room.fixture.ts";

/** Independently specified synthetic equilibrium, with two distinct connected rooms. */
const MODEL: RoomRestModel = {
  version: 2, peers: ["warm-room", "cool-room"], constant_c_per_h: .3, outdoor_per_h: .01,
  peers_per_h: [.02, .03], unobserved_per_h: .04, return_per_h: .1, sun: null,
  heater: { c_per_kwh: .5, lag_h: 0, standard_error_c_per_kwh: null, measured_share: 1,
    heated_hours: 100, measured_kwh: 100, default_c_per_kwh: .5, rated_kw: 1 },
  fit: { from_hour: 0, to_hour: 100, hours: 100, downweighted_hours: 0, residual_c_per_h: 0, r2: 1 },
};

Deno.test("heat contributions separate each neighbour, outdoor exchange, sun and background at equilibrium", () => {
  const { state, contributions: c } = stepRoomRestBreakdown(MODEL, { temperature_c: 20, delayed_kw: .8 },
    { outdoor_c: 0, peer_c: [25, 15], heater_kw: .8, sun_c_per_h: .35 }, .2, 1);
  assertAlmostEquals(state.temperature_c, 20, 1e-12);
  for (const [actual, expected] of [[c.heater_c, .4], [c.outdoor_c, -.2], [c.peers_c[0], .1],
    [c.peers_c[1], -.15], [c.solar_c, .2], [c.background_c, -.35]]) assertAlmostEquals(actual, expected, 1e-12);
});

Deno.test("contributions integrate changing room temperature and delayed heat, rather than charging stored heat to sunlight", () => {
  const model = { ...MODEL, heater: { ...MODEL.heater!, lag_h: 4 } };
  const result = stepRoomRestBreakdown(model, { temperature_c: 20, delayed_kw: 1 },
    { outdoor_c: 0, peer_c: [25, 15], heater_kw: 0, sun_c_per_h: .35 }, .2, 1);
  const c = result.contributions, heater = .5 * 4 * (1 - Math.exp(-1 / 4));
  // Independent analytic solution: forcing is 1.6 °C/h; delayed heater is .5*exp(-t/4).
  const effect = (rate: number) => (1 - Math.exp(-rate)) / rate;
  const integral = 20 * effect(.1) + 1.6 * (1 - effect(.1)) / .1 + .5 * (effect(.25) - effect(.1)) / (.1 - .25);
  assertAlmostEquals(c.heater_c, heater, 1e-12);
  assertAlmostEquals(c.outdoor_c, -.01 * integral, 1e-12);
  assertAlmostEquals(c.peers_c[0], .02 * (25 - integral), 1e-12);
  assertAlmostEquals(c.background_c, .45 - .04 * integral, 1e-12);
  assertAlmostEquals(c.heater_c + c.outdoor_c + c.solar_c + c.background_c + c.peers_c.reduce((a, b) => a + b, 0), result.state.temperature_c - 20, 1e-12);
  const integrator = { ...model, outdoor_per_h: 0, peers_per_h: [0, 0], unobserved_per_h: 0, return_per_h: 0 };
  const noReturn = stepRoomRestBreakdown(integrator, { temperature_c: 20, delayed_kw: 1 },
    { outdoor_c: 0, peer_c: [25, 15], heater_kw: 0, sun_c_per_h: .35 }, .2, 1);
  assertAlmostEquals(noReturn.contributions.background_c, .45, 1e-12);
  assertAlmostEquals(noReturn.state.temperature_c - 20, .65 + heater, 1e-12);
});

Deno.test("daily breakdown reconciles to the existing held-out forecast, including days with the heater off", () => {
  const series = hourlyRoomSeries(syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 45 }), ["peer-a"]);
  const check = heldOutRoomRestCheck(series, { rated_kw: SYNTHETIC_ROOM.rated_kw })!;
  assertEquals(check.breakdown.length, 14);
  for (const day of check.breakdown) {
    const from = day.hour - check.start_hour, to = from + day.hours;
    assertEquals(day.hours, 23);
    assertAlmostEquals(day.modeled_c, check.model_c[to]! - check.model_c[from]!, 1e-10);
    assertAlmostEquals(day.measured_c, check.measured_c[to]! - check.measured_c[from]!, 1e-10);
    assertAlmostEquals(day.heater_c + day.outdoor_c + day.solar_c + day.background_c + day.peers_c.reduce((a, b) => a + b, 0), day.modeled_c, 1e-10);
  }
  series.heater_kw.fill(0);
  const idle = heldOutRoomRestCheck(series, { rated_kw: SYNTHETIC_ROOM.rated_kw })!;
  assertEquals(idle.breakdown.length, 14);
  assert(idle.breakdown.every(day => day.heater_c === 0));
});

Deno.test("late newest readings, an interior gap and an unavailable meter produce honest partial coverage, never zero-filled days", () => {
  for (const field of ["room_c", "heater_kw"] as const) for (const newest of [false, true]) {
    const series = hourlyRoomSeries(syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 45 }), ["peer-a"]);
    const n = series.room_c.length, at = newest ? n - 1 : n - 24 * 5 + 10;
    series[field][at] = NaN;
    const check = heldOutRoomRestCheck(series, { rated_kw: SYNTHETIC_ROOM.rated_kw })!;
    const start = check.start_hour + Math.floor((at - (n - 14 * 24)) / 24) * 24;
    const day = check.breakdown.find(row => row.hour === start)!;
    if (field === "room_c" && !newest) assertEquals(day.hours, 23); // The forecast needs no interior room measurements.
    else assert(day.hours > 0 && day.hours < 23);
    assertEquals(Number.isFinite(day.modeled_c + day.measured_c), true);
    assertEquals(check.breakdown.length, 14);
  }
  const series = hourlyRoomSeries(syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 45 }), ["peer-a"]);
  series.heater_kw.fill(NaN, series.room_c.length - 24);
  const check = heldOutRoomRestCheck(series, { rated_kw: SYNTHETIC_ROOM.rated_kw })!;
  assertEquals(check.breakdown.length, 13);
});
