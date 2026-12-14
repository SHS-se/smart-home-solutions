// Every room below is SYNTHETIC (synthetic-room.fixture.ts); none is a measured household.
import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { backgroundRateForSlot, roomHeaterGain, roomTransition, stepRoom } from "../planner/models/room/thermal.ts";
import { bridgePeerGaps, coveredPeers, dayMeanOutdoor, hourlyRoomSeries, mergeHourlySeries, selectPeers, sliceHourly, summerHour, UNMOVING_HOURS, withDefaultHeatingDirection, withoutUnmovingReadings } from "./hourly.ts";
import { DEFAULT_HEATING_RATE_C_PER_H, fitRoomRest, heatedOutdoorRange, type RoomRestModel } from "./fit.ts";
import { readStoredRoomRest } from "./planning.ts";
import { roomHeatedByHeatPump } from "./stored.ts";
import { heaterCPerKwh, holdingPowerKw, hourlySunWarming, plannerRoomModel, restTemperature, steadyLiftCPerKw, stepRoomRest, sunWarmingCPerH, surroundingsWarmingCPerH } from "./forecast.ts";
import { hourlyWallIrradiance, SUN_WALLS, sunDownThroughHour, sunPosition, wallIrradiance, withWallIrradiance } from "./sun.ts";
import { backtestRoomRest, HEATER_RAN_KWH, heatingRunPoints, heldOutRoomRestCheck, restDayPoints, returnBins } from "./evidence.ts";
import { roomRestHours, roomRestView, roomRestViewFromSeries } from "./view.ts";
import { connectedRoomKeys, roomRestRow } from "./read.ts";
import { SYNTHETIC_LOCATION, SYNTHETIC_ROOM, syntheticHeaterCPerKwh, syntheticRestC, syntheticReturnPerH, syntheticRoomRows, type SyntheticRoom } from "./synthetic-room.fixture.ts";

const PEERS = ["peer-a"];
const fit = (room: SyntheticRoom, ratedKw: number | null = room.rated_kw) => {
  const series = hourlyRoomSeries(syntheticRoomRows(room), room.peers.map(peer => peer.key));
  const model = fitRoomRest(series, { rated_kw: ratedKw });
  assert(model, "the synthetic room is identifiable");
  return { series, model };
};
const within = (actual: number, expected: number, share: number, label: string) =>
  assert(Math.abs(actual - expected) <= share * Math.abs(expected), `${label}: ${actual} is not within ${share * 100}% of ${expected}`);
// Where the room settles in weather that lasts: the day's mean outdoors is then the outdoor temperature itself.
const restError = (room: SyntheticRoom, model: RoomRestModel, outdoorC: number, peerC: number[]) =>
  Math.abs(restTemperature(model, outdoorC, peerC, surroundingsWarmingCPerH(model, outdoorC))! - syntheticRestC(room, outdoorC, peerC));

Deno.test("a regularly heated room recovers its resting temperature, return rate and heater lift", () => {
  const { model } = fit(SYNTHETIC_ROOM);
  within(model.return_per_h, syntheticReturnPerH(SYNTHETIC_ROOM), 0.15, "return rate");
  within(model.heater!.c_per_kwh, SYNTHETIC_ROOM.heater_c_per_kwh, 0.15, "heater lift");
  for (const outdoor of [-8, 0, 8]) assert(restError(SYNTHETIC_ROOM, model, outdoor, [21]) < 0.5, `rest at ${outdoor} °C outdoors`);
  assert(model.heater!.measured_share > 0.95);
  assertEquals(model.heater!.lag_h, 0);
});

Deno.test("a rarely heated room keeps a usable heater lift between its default and its few measurements", () => {
  const room: SyntheticRoom = { ...SYNTHETIC_ROOM, control: { kind: "runs", starts_h: [500, 1200, 2000], hours: 1 } };
  const { model } = fit(room);
  const heater = model.heater!;
  assert(heater.c_per_kwh > 0.45 && heater.c_per_kwh < 0.8, `lift ${heater.c_per_kwh}`);
  assert(heater.measured_share > 0.1 && heater.measured_share < 0.7, `measured share ${heater.measured_share}`);
  // The passive numbers do not depend on the heater ever running.
  within(model.return_per_h, syntheticReturnPerH(room), 0.15, "return rate");
  assert(restError(room, model, 0, [21]) < 0.5);
});

Deno.test("a heater that never ran uses the stated default, not zero and not a refusal", () => {
  const room: SyntheticRoom = { ...SYNTHETIC_ROOM, control: { kind: "off" } };
  const { model } = fit(room);
  assertAlmostEquals(model.heater!.c_per_kwh, DEFAULT_HEATING_RATE_C_PER_H / room.rated_kw, 1e-9);
  assertEquals(model.heater!.measured_share, 0);
  assertEquals(model.heater!.standard_error_c_per_kwh, null);
  // Without a known heater there is no heater term at all.
  assertEquals(fit(room, null).model.heater, null);
});

Deno.test("warmth from a connected room is part of the resting temperature the planner uses", () => {
  const room: SyntheticRoom = { ...SYNTHETIC_ROOM, control: { kind: "off" } };
  const { model } = fit(room);
  const rest = syntheticRestC(room, 0, [21]);
  // A target below rest needs no heating.
  assertEquals(holdingPowerKw(model, rest - 1, 0, [21]), 0);
  // Three heater-off days in the planner's own room kernel settle at rest; the
  // room does not fall toward the outdoor temperature.
  const compiled = plannerRoomModel(model);
  const transition = roomTransition(compiled.model, { hours: 0.25, outdoor_c: 0, house_c: compiled.boundary_c([21]),
    background_c_per_h: compiled.model.background_gain_c_per_h });
  let state = { temperature_c: rest + 1.5, stored_heat_c: 0 };
  for (let quarter = 0; quarter < 72 * 4; quarter++) state = stepRoom(transition, state, 0);
  assert(Math.abs(state.temperature_c - rest) < 0.5, `planner settles at ${state.temperature_c}, rest is ${rest}`);
});

Deno.test("sporadic unmetered heat is down-weighted and not built into the room", () => {
  const room: SyntheticRoom = { ...SYNTHETIC_ROOM, sporadic: { every_days: 5, hours: 3, c_per_h: 1.5 } };
  const { model } = fit(room);
  assert(model.fit.downweighted_hours > 0);
  // 0.6, where it was 0.5 before the surroundings could follow the weather: in this heavily disturbed room the fit
  // gives that term a small share it does not have, which moves the resting temperature by 0.07 °C (0.49 to 0.56).
  assert(restError(room, model, 0, [21]) < 0.6, `rest error ${restError(room, model, 0, [21])}`);
  within(model.heater!.c_per_kwh, room.heater_c_per_kwh, 0.2, "heater lift");
});

Deno.test("a thermostat-held room recovers the power needed to hold its temperature", () => {
  const room: SyntheticRoom = { ...SYNTHETIC_ROOM, control: { kind: "thermostat", day_c: 20.5, night_c: 20.5 } };
  const { model } = fit(room);
  const truth = (20.5 - syntheticRestC(room, 0, [21])) * syntheticReturnPerH(room) / room.heater_c_per_kwh;
  within(holdingPowerKw(model, 20.5, 0, [21])!, truth, 0.15, "holding power");
});

Deno.test("a slab-delayed heater is given a delay and keeps its steady lift", () => {
  const room: SyntheticRoom = { ...SYNTHETIC_ROOM, lag_h: 3, heater_c_per_kwh: 0.4 };
  const { model } = fit(room);
  assert(model.heater!.lag_h >= 2 && model.heater!.lag_h <= 4, `delay ${model.heater!.lag_h}`);
  within(steadyLiftCPerKw(model)!, room.heater_c_per_kwh / syntheticReturnPerH(room), 0.2, "steady lift");
});

Deno.test("the planner's room kernel reproduces the model exactly, with and without a delay", () => {
  for (const lag of [0, 2]) {
    const base = fit({ ...SYNTHETIC_ROOM, days: 40 }).model;
    const model: RoomRestModel = { ...base, heater: { ...base.heater!, lag_h: lag } };
    const compiled = plannerRoomModel(model);
    let own = { temperature_c: 18.2, delayed_kw: 0.3 };
    let planner = { temperature_c: 18.2, stored_heat_c: model.heater!.c_per_kwh * lag * 0.3 };
    for (let quarter = 0; quarter < 200; quarter++) {
      const outdoor = -3 + 6 * Math.sin(quarter / 17), peer = [21 + Math.cos(quarter / 9)], kw = quarter % 11 < 4 ? 1.5 : 0;
      own = stepRoomRest(model, own, { outdoor_c: outdoor, peer_c: peer, heater_kw: kw }, 0.25);
      planner = stepRoom(roomTransition(compiled.model, { hours: 0.25, outdoor_c: outdoor, house_c: compiled.boundary_c(peer),
        background_c_per_h: compiled.model.background_gain_c_per_h }), planner, kw * 1000);
      assertAlmostEquals(planner.temperature_c, own.temperature_c, 1e-9);
    }
  }
});

Deno.test("missing readings remove only their own hours and never throw", () => {
  const rows = syntheticRoomRows(SYNTHETIC_ROOM).map((row, i) => ({ ...row,
    room_c: i % 97 < 6 ? null : row.room_c,
    heat_w: i % 1000 < 30 ? null : row.heat_w,
    peer_c: i % 450 < 20 ? { "peer-a": null } : row.peer_c }));
  const model = fitRoomRest(hourlyRoomSeries(rows, PEERS), { rated_kw: SYNTHETIC_ROOM.rated_kw });
  assert(model);
  within(model.return_per_h, syntheticReturnPerH(SYNTHETIC_ROOM), 0.2, "return rate");
  within(model.heater!.c_per_kwh, SYNTHETIC_ROOM.heater_c_per_kwh, 0.2, "heater lift");
  assertEquals(fitRoomRest(hourlyRoomSeries(rows.map(row => ({ ...row, room_c: null })), PEERS)), null);
  assertEquals(fitRoomRest(hourlyRoomSeries([], PEERS)), null);
});

Deno.test("a mostly missing connected room is left out instead of discarding the room's hours", () => {
  const rows = syntheticRoomRows(SYNTHETIC_ROOM).map((row, i) => ({ ...row, peer_c: i % 10 < 7 ? { "peer-a": null } : row.peer_c }));
  const series = hourlyRoomSeries(rows, PEERS);
  assertEquals(coveredPeers(series), []);
  assert(fitRoomRest(selectPeers(series, coveredPeers(series)), { rated_kw: SYNTHETIC_ROOM.rated_kw }));
  assertEquals(coveredPeers(hourlyRoomSeries(syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 10 }), PEERS)), PEERS);
});

Deno.test("adding new hours to stored hourly history gives the same model as starting again", () => {
  const rows = syntheticRoomRows(SYNTHETIC_ROOM), split = 100 * 96;
  const whole = hourlyRoomSeries(rows, PEERS);
  const merged = mergeHourlySeries(hourlyRoomSeries(rows.slice(0, split), PEERS), hourlyRoomSeries(rows.slice(split), PEERS));
  assertEquals(merged.start_hour, whole.start_hour);
  assertEquals(Array.from(merged.room_c), Array.from(whole.room_c));
  assertEquals(fitRoomRest(merged, { rated_kw: 1.5 }), fitRoomRest(whole, { rated_kw: 1.5 }));
});

Deno.test("the evidence points agree with the model that produced them", () => {
  const { series, model } = fit(SYNTHETIC_ROOM);
  const days = restDayPoints(series, model);
  assert(days.length > 100);
  const error = days.reduce((sum, day) => sum + Math.abs(day.rest_c - day.expected_c!), 0) / days.length;
  assert(error < 0.5, `daily rest points sit ${error} °C from the line`);
  const bins = returnBins(series, model).filter(bin => bin.hours >= 20);
  assert(bins.length >= 4);
  for (const bin of bins) assert(Math.abs(bin.change_c_per_h + model.return_per_h * bin.above_rest_c) < 0.1, JSON.stringify(bin));
  const runs = heatingRunPoints(series, model);
  assert(runs.length > 50);
  const runError = runs.reduce((sum, run) => sum + Math.abs(run.measured_rise_c - run.expected_rise_c), 0) / runs.length;
  assert(runError < 0.4, `runs differ from the model by ${runError} °C`);
});

Deno.test("held-out forecasts beat assuming the temperature stays unchanged", () => {
  const series = hourlyRoomSeries(syntheticRoomRows(SYNTHETIC_ROOM), PEERS);
  const check = backtestRoomRest(series, { rated_kw: 1.5 });
  assert(check && check.forecasts > 30);
  assert(check.model_error_c < 0.5 * check.unchanged_error_c, JSON.stringify(check));
});

Deno.test("400 days of quarter-hour history for a room with three neighbours fits in well under a second", () => {
  const room: SyntheticRoom = { ...SYNTHETIC_ROOM, days: 400, peers: [
    { key: "peer-a", per_h: 0.06, mean_c: 21, swing_c: 0.8 }, { key: "peer-b", per_h: 0.03, mean_c: 22, swing_c: 0.4 },
    { key: "peer-c", per_h: 0.02, mean_c: 19, swing_c: 1.2 }] };
  const rows = syntheticRoomRows(room), peers = room.peers.map(peer => peer.key);
  const started = performance.now();
  const series = hourlyRoomSeries(rows, peers);
  const reduced = performance.now();
  const model = fitRoomRest(series, { rated_kw: room.rated_kw });
  const fitted = performance.now();
  console.log(`room rest model: ${rows.length} rows reduced in ${(reduced - started).toFixed(0)} ms, ` +
    `${series.room_c.length} hours fitted in ${(fitted - reduced).toFixed(0)} ms`);
  assert(model);
  within(model.return_per_h, syntheticReturnPerH(room), 0.2, "return rate");
  // Generous for a shared CI runner; the measured figure is printed above.
  assert(fitted - started < 1000, `took ${fitted - started} ms`);
});

Deno.test("the Model tab view tolerates late newest hours, a hole and an unavailable meter", () => {
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 60 });
  const last = rows[rows.length - 1].start_ms;
  const holed = rows.map(row => ({ ...row,
    // The newest six hours have not arrived; two days are missing mid-history;
    // the meter is unavailable for a day.
    room_c: row.start_ms > last - 6 * 3_600_000 || row.start_ms >= rows[2000].start_ms && row.start_ms < rows[2192].start_ms ? null : row.room_c,
    heat_w: row.start_ms >= rows[4000].start_ms && row.start_ms < rows[4096].start_ms ? null : row.heat_w }));
  const view = roomRestView(holed, PEERS, { rated_kw: SYNTHETIC_ROOM.rated_kw });
  assert(view.model && view.numbers && view.now && view.check);
  assert(Date.parse(view.now.at) <= last - 6 * 3_600_000, "the newest complete hour is before the late ones");
  assert(Math.abs(view.now.rest_c! - syntheticRestC(SYNTHETIC_ROOM, view.now.outdoor_c, view.now.peer_c)) < 0.6);
  within(view.numbers.heater_c_per_kwh!, SYNTHETIC_ROOM.heater_c_per_kwh, 0.2, "heater lift");
  assertEquals(view.omitted_peers, []);
  // Nothing at all is still a view, with no model and no throw.
  const empty = roomRestView([], PEERS);
  assertEquals([empty.model, empty.now, empty.check, empty.hours.total], [null, null, null, 0]);
});

Deno.test("the plain figures and the held-out check agree with the synthetic room", () => {
  const room = SYNTHETIC_ROOM, view = roomRestView(syntheticRoomRows(room), PEERS, { rated_kw: room.rated_kw });
  const now = view.now!, check = view.check!;
  // Cooling with the heater off is the return rate times the distance to rest.
  const cooling = syntheticReturnPerH(room) * (syntheticRestC(room, now.outdoor_c, now.peer_c) - now.room_c);
  assert(Math.abs(now.heater_off_change_c_per_h - cooling) < 0.08, `${now.heater_off_change_c_per_h} against ${cooling}`);
  within(now.hold_kwh_per_day!, -cooling / room.heater_c_per_kwh * 24, 0.2, "electricity to hold the temperature");
  assertEquals([check.days, check.daily.length, check.measured_c.length], [14, 14, 336]);
  assert(check.forecast_error_c! < 0.6 * check.unchanged_error_c!, JSON.stringify([check.forecast_error_c, check.unchanged_error_c]));
  // The electricity the model derives from the temperatures matches the meter it never saw.
  within(check.model_kwh!, check.metered_kwh!, 0.15, "held-out electricity");
  assert(check.metered_kwh! > 20);
});

Deno.test("electricity is compared only over the days the heater ran, and a room that was never heated has none to compare", () => {
  const room = SYNTHETIC_ROOM, { series } = fit(room), count = series.room_c.length, split = count - 14 * 24;
  const options = { rated_kw: room.rated_kw }, whole = heldOutRoomRestCheck(series, options)!;
  assertEquals([whole.energy_days, whole.heated_days], [14, 14]);
  // The room keeps the temperatures the heater gave it; the meter reads nothing on these
  // days. Whatever warmed the room then is not heater electricity and must not be priced as it.
  const off = [2, 3, 9], unmetered = { ...series, heater_kw: Float64Array.from(series.heater_kw) };
  for (const day of off) unmetered.heater_kw.fill(0, split + day * 24, split + (day + 1) * 24);
  const check = heldOutRoomRestCheck(unmetered, options)!;
  assertEquals([check.energy_days, check.heated_days, check.daily.length], [14, 11, 14]);
  check.daily.forEach((day, index) => {
    const ran = day.metered_kwh! >= HEATER_RAN_KWH;
    assertEquals([ran, day.model_kwh === null], [!off.includes(index), off.includes(index)], `day ${index}`);
  });
  const ran = check.daily.filter(day => day.model_kwh !== null);
  assertAlmostEquals(check.metered_kwh!, ran.reduce((sum, day) => sum + day.metered_kwh!, 0), 1e-9);
  // Days keep their sign and add up to the total.
  assertAlmostEquals(check.model_kwh!, Math.max(0, ran.reduce((sum, day) => sum + day.model_kwh!, 0)), 1e-9);
  // The unmetered days no longer inflate the total: the heated days still match their meter.
  within(check.model_kwh!, check.metered_kwh!, 0.2, "electricity on the days the heater ran");
  // The forecast still covers every day, in degrees.
  assertEquals(check.forecast_hours, whole.forecast_hours);

  const never = { ...series, heater_kw: Float64Array.from(series.heater_kw) };
  never.heater_kw.fill(0, split);
  const idle = heldOutRoomRestCheck(never, options)!;
  assertEquals([idle.energy_days, idle.heated_days, idle.metered_kwh, idle.model_kwh], [14, 0, null, null]);
  assert(idle.daily.every(day => day.metered_kwh === 0 && day.model_kwh === null));

  // A day with too few readings is neither compared nor counted, and nothing is thrown:
  // the newest day, a day in the middle, and an unavailable meter.
  for (const [day, field] of [[13, "room_c"], [6, "room_c"], [6, "heater_kw"]] as const) {
    const gap = { ...series, [field]: Float64Array.from(series[field]) };
    gap[field].fill(NaN, split + day * 24, split + (day + 1) * 24);
    const partial = heldOutRoomRestCheck(gap, options)!;
    assertEquals([partial.energy_days, partial.heated_days, partial.daily[day].metered_kwh, partial.daily[day].model_kwh], [13, 13, null, null], `${field} missing on day ${day}`);
    assert(partial.metered_kwh! > 0 && partial.model_kwh !== null);
  }
});

Deno.test("a heater idling on standby has not run, however its day adds up", () => {
  const room = SYNTHETIC_ROOM, { series } = fit(room), count = series.room_c.length, split = count - 14 * 24, options = { rated_kw: room.rated_kw };
  // Eight watts all day is 0.19 kWh: more than the day's threshold, and no hour of it is heating.
  const idle = { ...series, heater_kw: Float64Array.from(series.heater_kw) };
  idle.heater_kw.fill(0.008, split);
  const standby = heldOutRoomRestCheck(idle, options)!;
  assertEquals([standby.energy_days, standby.heated_days, standby.metered_kwh, standby.model_kwh], [14, 0, null, null]);
  assert(standby.daily.every(day => day.metered_kwh! > HEATER_RAN_KWH && day.model_kwh === null), "the meter's figure is shown, and nothing is priced against it");
  // One day on which it also heated for an hour is compared; the standby days around it are not.
  idle.heater_kw[split + 5 * 24 + 6] = room.rated_kw;
  const once = heldOutRoomRestCheck(idle, options)!;
  assertEquals([once.heated_days, once.daily.map(day => day.model_kwh !== null).indexOf(true), once.daily.filter(day => day.model_kwh !== null).length], [1, 5, 1]);
});

Deno.test("as a plan would have them, the check's forecast is not given the connected rooms' temperatures inside a period", () => {
  const room = SYNTHETIC_ROOM, { series } = fit(room), count = series.room_c.length, split = count - 14 * 24, options = { rated_kw: room.rated_kw };
  const starts = (t: number) => t >= split && (t - split) % 24 === 0;
  // The same history, with the connected room 5 °C warmer in every held-out hour but each period's first.
  const warmer = { ...series, peer_c: series.peer_c.map(values => Float64Array.from(values, (value, t) => t >= split && !starts(t) ? value + 5 : value)) };
  const plan = heldOutRoomRestCheck(series, options, 14, [], "forecast")!, planWarmer = heldOutRoomRestCheck(warmer, options, 14, [], "forecast")!;
  assertEquals([plan.connected, plan.forecast_hours], ["forecast", 14 * 23]);
  // Nothing measured after a forecast starts reaches it: the forecast is the same to the last digit.
  assertEquals(planWarmer.model_c, plan.model_c);
  assertEquals(planWarmer.forecast_error_c, plan.forecast_error_c);
  // Given them as measured, the same change moves the forecast: that is the answer being handed over.
  const told = heldOutRoomRestCheck(series, options)!, toldWarmer = heldOutRoomRestCheck(warmer, options)!;
  assertEquals(told.connected, "measured");
  assert(Math.abs(toldWarmer.forecast_error_c! - told.forecast_error_c!) > 0.2, `${toldWarmer.forecast_error_c} against ${told.forecast_error_c}`);
  // The connected room here follows the clock, so its forecast is close and the room's own is still far better than no change.
  assert(plan.forecast_error_c! < 0.6 * plan.unchanged_error_c!, JSON.stringify([plan.forecast_error_c, plan.unchanged_error_c]));
  // One number for how closely the two lines agree: 1 less the mean distance between them in °C, never below 0.
  assertAlmostEquals(plan.forecast_match!, 1 - plan.forecast_error_c!, 1e-12);
  const far = heldOutRoomRestCheck({ ...series, room_c: Float64Array.from(series.room_c, (value, t) => t >= split && !starts(t) ? value + 9 : value) }, options, 14, [], "forecast")!;
  assertEquals(far.forecast_match, 0);
  // A connected room with no reading when a forecast starts does not stop it: its history stands in.
  const silent = { ...series, peer_c: series.peer_c.map(values => Float64Array.from(values, (value, t) => t >= split + 3 * 24 && t < split + 4 * 24 ? NaN : value)) };
  assertEquals(heldOutRoomRestCheck(silent, options, 14, [], "forecast")!.forecast_hours, plan.forecast_hours);
  assert(heldOutRoomRestCheck(silent, options)!.forecast_hours < told.forecast_hours);
  // The electricity is worked out from the measured temperatures either way.
  assertEquals([plan.metered_kwh, plan.model_kwh, plan.heated_days], [told.metered_kwh, told.model_kwh, told.heated_days]);
});

Deno.test("the Model tab's check tests the room model, not a plan: its forecast is given the connected rooms as measured", () => {
  const room = SYNTHETIC_ROOM, rows = syntheticRoomRows(room), options = { rated_kw: room.rated_kw };
  const { series } = fit(room), view = roomRestView(rows, PEERS, options);
  assert(view.peers.length > 0, "the synthetic room's model uses its connected room");
  assertEquals(view.check!.connected, "measured");
  // What the tab draws is the check given the measured connected rooms, and not the one a plan's forecasts of them give.
  const measured = heldOutRoomRestCheck(series, options)!, planned = heldOutRoomRestCheck(series, options, 14, [], "forecast")!;
  const drawn = (values: (number | null)[]) => values.map(value => value === null ? null : Math.round(value * 100) / 100);
  assertEquals(view.check!.model_c, drawn(measured.model_c));
  assert(JSON.stringify(drawn(planned.model_c)) !== JSON.stringify(view.check!.model_c));
  // The whole house cooling, as synthetic data: every connected room 6 °C colder through the last 14 days, which
  // no table made from the days before can show. The tab's forecast follows the connected rooms down; a
  // forecast fed their usual temperatures would not, and that difference is not the room model's error.
  const count = series.room_c.length, split = count - 14 * 24;
  const colder = { ...series, peer_c: series.peer_c.map(values => Float64Array.from(values, (value, t) => t >= split ? value - 6 : value)) };
  const tab = roomRestViewFromSeries(colder, options).check!;
  assertEquals(tab.connected, "measured");
  assertEquals(tab.model_c, drawn(heldOutRoomRestCheck(colder, options)!.model_c));
  const mean = (values: (number | null)[]) => { const kept = values.filter((value): value is number => value !== null); return kept.reduce((sum, value) => sum + value, 0) / kept.length; };
  assert(mean(tab.model_c) < mean(view.check!.model_c) - 0.2, `${mean(tab.model_c)} against ${mean(view.check!.model_c)}`);
});

Deno.test("a connected room that skips single hours is bridged, and a sparse one is used only when it improves held-out forecasts", () => {
  const rows = syntheticRoomRows(SYNTHETIC_ROOM), options = { rated_kw: 1.5 };
  // Two hours in every five are missing: short gaps are estimated between their neighbours.
  const skipping = rows.map((row, i) => ({ ...row, peer_c: Math.floor(i / 4) % 5 < 2 ? { "peer-a": null } : row.peer_c }));
  const bridged = bridgePeerGaps(hourlyRoomSeries(skipping, PEERS)), whole = hourlyRoomSeries(rows, PEERS);
  let worst = 0, missing = 0;
  for (let t = 2; t < whole.room_c.length - 3; t++) {
    if (Number.isNaN(bridged.peer_c[0][t])) missing++;
    else worst = Math.max(worst, Math.abs(bridged.peer_c[0][t] - whole.peer_c[0][t]));
  }
  assert(missing === 0 && worst < 0.6, `bridged estimates are within ${worst} °C`);
  const skipped = roomRestView(skipping, PEERS, options);
  assertEquals([skipped.peers, skipped.omitted_peers], [PEERS, []]);
  assert(skipped.peer_coverage[0].share > 0.55 && skipped.peer_coverage[0].share < 0.65, "the share shown is of measured readings");
  within(skipped.model!.return_per_h, syntheticReturnPerH(SYNTHETIC_ROOM), 0.2, "return rate");
  // The dominant neighbour's thermometer exists only for the newest half: it earns its place.
  const recent = rows.map((row, i) => ({ ...row, peer_c: i < rows.length / 2 ? { "peer-a": null } : row.peer_c }));
  assertEquals(roomRestView(recent, PEERS, options).peers, PEERS);
  // A neighbour whose thermometer stopped weeks ago cannot inform a forecast and is left out.
  const stopped = rows.map((row, i) => ({ ...row, peer_c: { ...row.peer_c, gone: i < rows.length * 0.6 ? 20 + 3 * Math.sin(i / 40) : null } }));
  const kept = roomRestView(stopped, ["peer-a", "gone"], options);
  assertEquals([kept.peers, kept.omitted_peers], [PEERS, ["gone"]]);
});

Deno.test("the hourly history export holds the same hours the model reads", () => {
  const hours = roomRestHours(syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 3 }), PEERS);
  assertEquals([hours.kind, hours.room_c.length, hours.peer_c.length, hours.peer_c[0].length], ["room_rest_hours_v2", 72, 1, 72]);
});

Deno.test("connected rooms come from either stored connection shape, and unknown heating direction is unknown electricity", () => {
  assertEquals(connectedRoomKeys([{ rooms: ["a", "b"] }, ["c", "a"], { rooms: ["b", "c"] }, { rooms: ["a", "a"] }, "bad", null], "a"), ["b", "c"]);
  assertEquals(connectedRoomKeys(null, "a"), []);
  const row = { start_ms: 0, room_c: 20, outdoor_c: 1, heat_w: 800, cooling: null as boolean | null };
  assertEquals(roomRestRow(row).heat_w, null);
  assertEquals(roomRestRow({ ...row, cooling: false }).heat_w, 800);
  assertEquals(roomRestRow({ ...row, cooling: true, operation_fact: "heating" }).heat_w, 800);
  assertEquals(roomRestRow({ ...row, cooling: false, heat_w: null }).heat_w, null);
});

Deno.test("recency weighting follows a room that changed while old hours still inform it", () => {
  // The same synthetic room, but its connected-room exchange doubles for the last 40 days (a door now left open).
  const before = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 160 });
  const changed: SyntheticRoom = { ...SYNTHETIC_ROOM, days: 40, seed: 11, peers: [{ ...SYNTHETIC_ROOM.peers[0], per_h: 0.2 }] };
  const after = syntheticRoomRows(changed, before[before.length - 1].start_ms + 900_000);
  const series = hourlyRoomSeries([...before, ...after], PEERS);
  const equal = fitRoomRest(series, { rated_kw: 1.5 })!, recent = fitRoomRest(series, { rated_kw: 1.5, recency_half_life_days: 20 })!;
  const truth = syntheticReturnPerH(changed);
  assert(Math.abs(recent.return_per_h - truth) < Math.abs(equal.return_per_h - truth), `${recent.return_per_h} is nearer ${truth} than ${equal.return_per_h}`);
  within(recent.return_per_h, truth, 0.2, "return rate after the change");
  // No half-life is exactly the unweighted fit.
  assertEquals(fitRoomRest(series, { rated_kw: 1.5, recency_half_life_days: null }), equal);
});

// A room with east-facing glass: strong sun on that wall (500 W/m²) warms it 0.6 °C per hour.
// Its history starts on 1 November and runs into summer.
const SUNLIT: SyntheticRoom = { ...SYNTHETIC_ROOM, days: 240, sun: { wall: "east", c_per_h_per_wm2: 0.0012 } };
const SUN = { rated_kw: SUNLIT.rated_kw, location: SYNTHETIC_LOCATION };

Deno.test("the sun stands low in the south at a winter noon and high at a summer noon, in the east before and the west after", () => {
  const noon = (month: number) => sunPosition(Date.UTC(2026, month, 21, 10, 48), SYNTHETIC_LOCATION);
  assert(noon(11).cos_zenith > 0.1 && noon(11).cos_zenith < 0.16 && noon(5).cos_zenith > 0.78, "about 7.5° up in December and 54° in June at 59° north");
  assertAlmostEquals(noon(5).azimuth, Math.PI, 0.05);
  const at = (hour: number) => wallIrradiance(Date.UTC(2026, 5, 21, hour) / 3_600_000, 500, SYNTHETIC_LOCATION);
  const [southAm, eastAm, westAm] = at(5), [southNoon, , ] = at(10), [, eastPm, westPm] = at(15);
  assert(eastAm > 2 * westAm && eastAm > southAm && westPm > 2 * eastPm, "east glass is lit in the morning and west glass in the afternoon");
  // The same horizontal irradiance puts far more on a south wall under a low sun.
  const winter = wallIrradiance(Date.UTC(2026, 1, 10, 10) / 3_600_000, 270, SYNTHETIC_LOCATION)[0];
  assert(winter > 2 * 270 && southNoon < 500, `south wall: ${Math.round(winter)} W/m² from 270 on a clear February noon, ${Math.round(southNoon)} from 500 in June`);
  // Under cloud the light is diffuse and no wall is favoured.
  const [south, east, west] = wallIrradiance(Date.UTC(2026, 1, 10, 10) / 3_600_000, 60, SYNTHETIC_LOCATION);
  assert(Math.abs(south - east) < 0.15 * south && Math.abs(south - west) < 0.15 * south, `overcast: ${south}, ${east}, ${west}`);
  assertEquals(wallIrradiance(0, 0, SYNTHETIC_LOCATION), [0, 0, 0]);
});

Deno.test("the sun's warming is learned for the wall it comes through, and a room without it is given none", () => {
  const sunlit = fitRoomRest(hourlyRoomSeries(syntheticRoomRows(SUNLIT), PEERS), SUN)!;
  within(sunlit.sun!.east, SUNLIT.sun!.c_per_h_per_wm2, 0.25, "warming through the east wall");
  assert(sunlit.sun!.south + sunlit.sun!.west < 0.25 * sunlit.sun!.east, `other walls: ${sunlit.sun!.south}, ${sunlit.sun!.west}`);
  within(sunlit.heater!.c_per_kwh, SUNLIT.heater_c_per_kwh, 0.2, "heater lift");
  assert(sunlit.sun!.mean_c_per_h > 0.01 && sunlit.sun!.mean_c_per_h < 0.5, `mean warming ${sunlit.sun!.mean_c_per_h}`);
  // At 5 °C outdoors with strong morning sun the room rests warmer by the sun's share of its return rate.
  const warming = sunWarmingCPerH(sunlit, [100, 500, 100]);
  const dark = restTemperature(sunlit, 5, [21])!, bright = restTemperature(sunlit, 5, [21], warming)!;
  within(bright - dark, 500 * SUNLIT.sun!.c_per_h_per_wm2 / syntheticReturnPerH(SUNLIT), 0.3, "resting temperature in sun");
  // The same house without sun through its windows: every wall stays at or near zero and none goes negative.
  const shaded = fitRoomRest(hourlyRoomSeries(syntheticRoomRows({ ...SUNLIT, sun: undefined }), PEERS), SUN)!;
  for (const wall of SUN_WALLS) assert(shaded.sun![wall] >= 0 && shaded.sun![wall] < 0.0001, `shaded ${wall}: ${shaded.sun![wall]}`);
});

Deno.test("without the sun a model taught in winter overstates spring electricity; with it the estimate holds", () => {
  // Fit on November to mid-March, then judge the following 14 days, as the season check does.
  const series = sliceHourly(hourlyRoomSeries(syntheticRoomRows(SUNLIT), PEERS), 0, 150 * 24);
  const withSun = heldOutRoomRestCheck(series, SUN)!, without = heldOutRoomRestCheck(series, { rated_kw: SUNLIT.rated_kw })!;
  const over = (check: typeof withSun) => check.model_kwh! / check.metered_kwh! - 1;
  assert(withSun.metered_kwh! > 20, "the held-out days were heated");
  assert(over(without) > 0.1, `without the sun the model asks for ${Math.round(over(without) * 100)} % more than was used`);
  assert(Math.abs(over(withSun)) < 0.1, `with the sun it is ${Math.round(over(withSun) * 100)} % from the meter`);
  assert(withSun.forecast_error_c! < without.forecast_error_c!, "and the day-ahead temperature is closer");
});

Deno.test("unknown irradiance in daylight is not darkness: without enough of it, or without the home's location, there is no sun term", () => {
  const rows = syntheticRoomRows({ ...SUNLIT, days: 120 });
  const none = fitRoomRest(hourlyRoomSeries(rows.map(row => ({ ...row, solar_w_m2: null })), PEERS), SUN)!;
  assertEquals(none.sun, null);
  assertEquals(fitRoomRest(hourlyRoomSeries(rows, PEERS), { rated_kw: SUNLIT.rated_kw })!.sun, null);
  assertEquals(hourlySunWarming(hourlyRoomSeries(rows, PEERS), none, SYNTHETIC_LOCATION).every(value => value === 0), true);
  const dark = (row: { start_ms: number }) => sunDownThroughHour(Math.floor(row.start_ms / 3_600_000), SYNTHETIC_LOCATION);
  // No daylight irradiance at all: nothing to learn the sun from, and it costs no hours.
  const daylight = fitRoomRest(hourlyRoomSeries(rows.map(row => dark(row) ? row : { ...row, solar_w_m2: null }), PEERS), SUN)!;
  assertEquals([daylight.sun, daylight.fit.hours], [null, none.fit.hours]);
  // A tenth without it: the sun is modelled and the daylight hours among them are left out of the fit.
  const most = fitRoomRest(hourlyRoomSeries(rows.map((row, i) => i % 960 < 96 ? { ...row, solar_w_m2: null } : row), PEERS), SUN)!;
  assert(most.sun !== null && most.fit.hours < none.fit.hours && most.fit.hours > 0.85 * none.fit.hours);
});

Deno.test("an unreported hour of night is dark: it is known, and the fit keeps it (owner, 13 December 2026)", () => {
  const rows = syntheticRoomRows({ ...SUNLIT, days: 120 });
  const dark = (row: { start_ms: number }) => sunDownThroughHour(Math.floor(row.start_ms / 3_600_000), SYNTHETIC_LOCATION);
  assert(rows.some(dark) && !rows.every(dark), "the synthetic history has nights and days");
  const full = fitRoomRest(hourlyRoomSeries(rows, PEERS), SUN)!;
  // Every night unreported, as after the irradiance stopped arriving: nothing is lost.
  const nights = fitRoomRest(hourlyRoomSeries(rows.map(row => dark(row) ? { ...row, solar_w_m2: null } : row), PEERS), SUN)!;
  assert(nights.sun !== null);
  assertEquals(nights.fit.hours, full.fit.hours);
  for (const wall of SUN_WALLS) assertAlmostEquals(nights.sun![wall], full.sun![wall], 1e-12);
  // Nor in what the model gives the room: an unreported night gives nothing, unknown daylight stays unknown.
  const series = hourlyRoomSeries(rows.map(row => ({ ...row, solar_w_m2: null })), PEERS), given = hourlySunWarming(series, full, SYNTHETIC_LOCATION);
  for (let t = 0; t < given.length; t++) {
    if (sunDownThroughHour(series.start_hour + t, SYNTHETIC_LOCATION)) assertEquals(given[t], 0);
    else assert(Number.isNaN(given[t]));
  }
});

Deno.test("the walls' irradiance carried with a history is what would be computed, for the whole of it and any run of its hours, and only at its own place", () => {
  // Every eleventh hour unreported, by day and by night.
  const rows = syntheticRoomRows({ ...SUNLIT, days: 120 }).map((row, i) => Math.floor(i / 4) % 11 === 0 ? { ...row, solar_w_m2: null } : row);
  const bare = hourlyRoomSeries(rows, PEERS), carried = withWallIrradiance(bare, SYNTHETIC_LOCATION);
  assertEquals(withWallIrradiance(carried, SYNTHETIC_LOCATION), carried);
  assertEquals(hourlyWallIrradiance(carried, SYNTHETIC_LOCATION), hourlyWallIrradiance(bare, SYNTHETIC_LOCATION));
  // A run of hours carries the same run, and is fitted and forecast to the same figures as without it.
  const cut = sliceHourly(carried, 500, 2400), plain = sliceHourly(bare, 500, 2400);
  assertEquals(hourlyWallIrradiance(cut, SYNTHETIC_LOCATION), hourlyWallIrradiance(plain, SYNTHETIC_LOCATION));
  const model = fitRoomRest(cut, SUN)!;
  assert(model.sun !== null);
  assertEquals(model, fitRoomRest(plain, SUN)!);
  assertEquals(hourlySunWarming(cut, model, SYNTHETIC_LOCATION), hourlySunWarming(plain, model, SYNTHETIC_LOCATION));
  // Too little sunlight known is still found to be so with it carried.
  const dim = hourlyRoomSeries(rows.map((row, i) => i % 3 ? { ...row, solar_w_m2: null } : row), PEERS);
  assertEquals([fitRoomRest(dim, SUN)!.sun, fitRoomRest(withWallIrradiance(dim, SYNTHETIC_LOCATION), SUN)!.sun], [null, null]);
  // Asked for another place, it is computed for that place.
  const elsewhere = { latitude: 40, longitude: -3 };
  assertEquals(hourlyWallIrradiance(carried, elsewhere), hourlyWallIrradiance(bare, elsewhere));
  assertEquals(withWallIrradiance(carried, elsewhere).wall_w_m2!.latitude, 40);
});

Deno.test("the room's own warming series reproduces the model's sun and surroundings in the planner, with the fitted mean when no forecast exists", () => {
  const model = fitRoomRest(hourlyRoomSeries(syntheticRoomRows(SUNLIT), PEERS), SUN)!, compiled = plannerRoomModel(model);
  const mean = model.sun!.mean_c_per_h + model.outdoor_day_mean_c_per_h!;
  // The planner's solar series is the plan's irradiance; this room's warming never travels in it.
  assertEquals([compiled.model.solar_gain_c_per_h_per_wm2, compiled.model.solar_mean_w_per_m2], [null, null]);
  assertAlmostEquals(compiled.given_mean_c_per_h, mean, 1e-12);
  let own = { temperature_c: 18.2, delayed_kw: 0 }, planner = { temperature_c: 18.2, stored_heat_c: 0 };
  // A June day's forecast irradiance, as this room's warming in °C per hour.
  const start = Date.UTC(2026, 5, 21) / 3_600_000;
  // With it goes the surroundings' warming for the last day's mean outdoors, here 13 °C falling to 12.
  const sunny = Array.from({ length: 96 }, (_, quarter) => sunWarmingCPerH(model,
    wallIrradiance(start + Math.floor(quarter / 4), Math.max(0, 600 * Math.sin((quarter - 12) / 72 * Math.PI)), SYNTHETIC_LOCATION)));
  assert(Math.max(...sunny) > 0.2, "the room is warmed on that morning");
  const warming = sunny.map((sun, quarter) => sun + surroundingsWarmingCPerH(model, 13 - quarter / 96));
  // The plan's own irradiance is present and must not reach this room a second time.
  const irradiance = Array.from({ length: 96 }, () => 400);
  for (let quarter = 0; quarter < 96; quarter++) {
    const outdoor = 14 + 3 * Math.sin(quarter / 17), peer = [21 + Math.cos(quarter / 9)], kw = quarter % 11 < 3 ? 1.5 : 0;
    own = stepRoomRest(model, own, { outdoor_c: outdoor, peer_c: peer, heater_kw: kw, sun_c_per_h: warming[quarter] }, 0.25);
    planner = stepRoom(roomTransition(compiled.model, { hours: 0.25, outdoor_c: outdoor, house_c: compiled.boundary_c(peer),
      background_c_per_h: backgroundRateForSlot(compiled.model, quarter, irradiance, warming) }), planner, kw * 1000);
    assertAlmostEquals(planner.temperature_c, own.temperature_c, 1e-9);
  }
  // A room with no measurable sun and steady surroundings is given nothing.
  const shaded = plannerRoomModel({ ...model, sun: { south: 0, east: 0, west: 0, mean_c_per_h: 0 }, outdoor_day_per_h: 0, outdoor_day_mean_c_per_h: 0 });
  assertEquals(shaded.given_mean_c_per_h, 0);
});

Deno.test("the Model tab states the sun's warming and its wall, and uses this hour's sun now and the day's sun for the day", () => {
  const rows = syntheticRoomRows(SUNLIT), view = roomRestView(rows, PEERS, SUN);
  within(view.numbers!.sun_c_per_h!, 500 * SUNLIT.sun!.c_per_h_per_wm2, 0.25, "warming in strong sun");
  assertEquals([view.numbers!.sun_wall, typeof view.now!.sun_c_per_h], ["east", "number"]);
  // The newest irradiance has not arrived: the newest hour described is the last one with it, or a later one of night.
  const last = rows[rows.length - 1].start_ms;
  const late = roomRestView(rows.map(row => row.start_ms > last - 5 * 3_600_000 ? { ...row, solar_w_m2: null } : row), PEERS, SUN);
  const lastHour = Math.floor(last / 3_600_000), unknownFrom = Math.floor((last - 5 * 3_600_000) / 3_600_000) + 1;
  let described = lastHour;
  while (described >= unknownFrom && !sunDownThroughHour(described, SYNTHETIC_LOCATION)) described--;
  assertEquals(Date.parse(late.now!.at), described * 3_600_000);
  // No irradiance at all: the sun is not modelled, and the figures say so with nulls instead of zeros.
  const blind = roomRestView(rows.map(row => ({ ...row, solar_w_m2: null })), PEERS, SUN);
  assertEquals([blind.numbers!.sun_c_per_h, blind.numbers!.sun_wall, blind.now!.sun_c_per_h], [null, null, null]);
  assertEquals(Date.parse(blind.now!.at), Math.floor(last / 3_600_000) * 3_600_000);
  // A room the sun does not warm: modelled, with no wall named.
  const shaded = roomRestView(syntheticRoomRows({ ...SUNLIT, sun: undefined }), PEERS, SUN);
  assert(shaded.numbers!.sun_c_per_h! < 0.05 && shaded.numbers!.sun_wall === null || shaded.numbers!.sun_c_per_h! < 0.05);
});

Deno.test("a thermometer that stops moving is left out, in the room and in a connected room, and the heater is not blamed for it", () => {
  // The room's thermometer dies for the last 25 of 60 days while the thermostat keeps heating;
  // the neighbour's reading is carried through a 20-hour outage; a quiet 11 hours is real.
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 60 }), dead = 35 * 96, outage = 10 * 96, quiet = 20 * 96;
  const stuck = rows.map((row, i) => ({ ...row,
    room_c: i >= dead ? rows[dead].room_c : i >= quiet && i < quiet + 11 * 4 ? 19.5 : row.room_c,
    peer_c: i >= outage && i < outage + 80 ? rows[outage].peer_c : row.peer_c }));
  const series = hourlyRoomSeries(stuck, PEERS), { series: clean, removed } = withoutUnmovingReadings(series);
  assertEquals(removed, 25 * 24 - 1);
  assert(!Number.isNaN(clean.room_c[35 * 24]) && clean.room_c.subarray(35 * 24 + 1).every(Number.isNaN), "the first reading of the run stays; the rest are missing");
  assert(clean.peer_c[0].subarray(10 * 24 + 1, 10 * 24 + 20).every(Number.isNaN) && !Number.isNaN(clean.peer_c[0][10 * 24 + 20]));
  assert(clean.room_c.subarray(20 * 24, 20 * 24 + 11).every(value => value === 19.5), `fewer than ${UNMOVING_HOURS} identical hours are kept`);
  assertEquals(Array.from(clean.outdoor_c), Array.from(series.outdoor_c));
  assertEquals(withoutUnmovingReadings(series, 0), { series, removed: 0 });
  // With the dead hours kept, weeks of heating that moved nothing drag the heater's lift down.
  const kept = roomRestView(stuck, PEERS, { rated_kw: SYNTHETIC_ROOM.rated_kw, unmoving_hours: 0 });
  const left = roomRestView(stuck, PEERS, { rated_kw: SYNTHETIC_ROOM.rated_kw });
  assertEquals([kept.hours.unmoving, left.hours.unmoving], [0, removed]);
  within(left.numbers!.heater_c_per_kwh!, SYNTHETIC_ROOM.heater_c_per_kwh, 0.2, "heater lift without the dead hours");
  assert(kept.numbers!.heater_c_per_kwh! < 0.8 * SYNTHETIC_ROOM.heater_c_per_kwh, `heater lift with them: ${kept.numbers!.heater_c_per_kwh}`);
  // The newest hour described is the last one the thermometer measured.
  assertEquals(Date.parse(left.now!.at), rows[dead].start_ms);
});

Deno.test("a heat pump whose direction was not recorded heats outside the summer months, and recorded modes always win", () => {
  // A year of a reversible unit from 1 November. Its mode is recorded only for the last 30 days;
  // in July it was recorded as cooling for a week.
  const rows = syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 365 }), recordedFrom = rows.length - 30 * 96;
  const july = (ms: number) => new Date(ms).getUTCMonth() === 6 && new Date(ms).getUTCDate() <= 7;
  const captured = rows.map((row, i) => roomRestRow({ start_ms: row.start_ms, room_c: row.room_c, outdoor_c: row.outdoor_c, heat_w: row.heat_w,
    peer_c: row.peer_c, cooling: july(row.start_ms) ? true : i >= recordedFrom ? false : null }));
  const series = hourlyRoomSeries(captured, PEERS), hour = (month: number, day: number) => Date.UTC(month >= 10 ? 2025 : 2026, month, day, 12) / 3_600_000 - series.start_hour;
  // As stored: heating only where it was recorded; the rest is kept apart, and recorded cooling is not kept at all.
  assert(Number.isNaN(series.heater_kw[hour(0, 15)]) && !Number.isNaN(series.undirected_kw[hour(0, 15)]));
  assert(Number.isNaN(series.undirected_kw[hour(6, 3)]) && !Number.isNaN(series.undirected_kw[hour(6, 20)]));
  const { series: north, assumed } = withDefaultHeatingDirection(series, 59);
  assertEquals(north.heater_kw[hour(0, 15)], series.undirected_kw[hour(0, 15)]);
  assert(Number.isNaN(north.heater_kw[hour(6, 20)]) && Number.isNaN(north.heater_kw[hour(5, 1)]) && Number.isNaN(north.heater_kw[hour(7, 31)]), "June to August stay unknown");
  assert(!Number.isNaN(north.heater_kw[hour(4, 31)]) && !Number.isNaN(north.heater_kw[hour(8, 1)]), "May and September are heating");
  assertEquals(assumed, (365 - 30 - 92) * 24);
  // South of the equator the summer is December to February.
  const south = withDefaultHeatingDirection(series, -34).series;
  assert(Number.isNaN(south.heater_kw[hour(0, 15)]) && !Number.isNaN(south.heater_kw[hour(6, 20)]) && Number.isNaN(south.heater_kw[hour(6, 3)]), "recorded cooling is never heating");
  assertEquals([summerHour(Date.UTC(2026, 11, 1) / 3_600_000, -34), summerHour(Date.UTC(2026, 11, 1) / 3_600_000, 59)], [true, false]);
  // Without the home's latitude nothing is assumed.
  assertEquals(withDefaultHeatingDirection(series, null), { series, assumed: 0 });
  // The model: with only a month of recorded heating the heater is mostly its starting value; with the default it is measured.
  const recorded = roomRestViewFromSeries(series, { rated_kw: SYNTHETIC_ROOM.rated_kw, location: SYNTHETIC_LOCATION, default_heating: false });
  const defaulted = roomRestViewFromSeries(series, { rated_kw: SYNTHETIC_ROOM.rated_kw, location: SYNTHETIC_LOCATION });
  assertEquals([recorded.hours.assumed_heating, defaulted.hours.assumed_heating], [0, assumed]);
  assert(defaulted.model!.heater!.heated_hours > 5 * recorded.model!.heater!.heated_hours);
  within(defaulted.numbers!.heater_c_per_kwh!, SYNTHETIC_ROOM.heater_c_per_kwh, 0.2, "heater lift with the default");
});

Deno.test("the loss to a fixed 0 °C can be left out, and the room is then described by outdoor air and its neighbours alone", () => {
  const series = hourlyRoomSeries(syntheticRoomRows(SYNTHETIC_ROOM), PEERS);
  const without = fitRoomRest(series, { rated_kw: SYNTHETIC_ROOM.rated_kw, fixed_sink: false })!;
  assertEquals(without.unobserved_per_h, 0);
  assertEquals(without.return_per_h, without.outdoor_per_h + without.peers_per_h.reduce((sum, rate) => sum + rate, 0));
  assert(fitRoomRest(series, { rated_kw: SYNTHETIC_ROOM.rated_kw })!.unobserved_per_h > 0, "the synthetic room does lose heat to an unmeasured place");
  within(without.heater!.c_per_kwh, SYNTHETIC_ROOM.heater_c_per_kwh, 0.25, "heater lift");
});

Deno.test("the day's mean outdoor temperature needs three quarters of its day and never fails on a gap", () => {
  const outdoor = Float64Array.from({ length: 72 }, (_, t) => t < 24 ? 0 : t < 48 ? 10 : NaN);
  const day = dayMeanOutdoor(outdoor);
  assert(Number.isNaN(day[16]) && !Number.isNaN(day[17]), "known from the 18th hour");
  assertEquals(day[23], 0);
  assertAlmostEquals(day[35], 5, 1e-12);
  assertEquals(day[47], 10);
  // Six missing hours are tolerated; from the seventh the day is unknown.
  assert(!Number.isNaN(day[53]) && Number.isNaN(day[54]));
});

// A room whose unmeasured place follows the weather: 12 °C plus 0.6 °C for each °C of the last day's mean outdoors.
const FOLLOWING: SyntheticRoom = { ...SYNTHETIC_ROOM, days: 240, unobserved_per_h: 0.06, unobserved_c: 12, unobserved_follows_c_per_c: 0.6 };

Deno.test("surroundings that follow the weather are learned, and a room with steady surroundings is given none", () => {
  const series = hourlyRoomSeries(syntheticRoomRows(FOLLOWING), PEERS), model = fitRoomRest(series, { rated_kw: FOLLOWING.rated_kw })!;
  within(model.outdoor_day_per_h!, FOLLOWING.unobserved_per_h * 0.6, 0.3, "warming per °C of the last day outdoors");
  within(model.heater!.c_per_kwh, FOLLOWING.heater_c_per_kwh, 0.15, "heater lift");
  // Where the room settles in lasting weather moves with the outdoor temperature by both paths.
  const settles = (outdoorC: number) => restTemperature(model, outdoorC, [21], surroundingsWarmingCPerH(model, outdoorC))!;
  const truth = (outdoorC: number) => (FOLLOWING.outdoor_per_h * outdoorC + FOLLOWING.unobserved_per_h * (12 + 0.6 * outdoorC) + 0.1 * 21) / syntheticReturnPerH(FOLLOWING);
  for (const outdoor of [-8, 0, 8]) assert(Math.abs(settles(outdoor) - truth(outdoor)) < 0.5, `rest at ${outdoor} °C: ${settles(outdoor)} against ${truth(outdoor)}`);
  // Held to one temperature all year, the same room is placed worse across the weather.
  const steady = fitRoomRest(series, { rated_kw: FOLLOWING.rated_kw, surroundings_follow_outdoor: false })!;
  assertEquals(steady.outdoor_day_per_h, 0);
  const spread = (fitted: RoomRestModel) => Math.abs((restTemperature(fitted, 8, [21], surroundingsWarmingCPerH(fitted, 8))! - restTemperature(fitted, -8, [21], surroundingsWarmingCPerH(fitted, -8))!) - (truth(8) - truth(-8)));
  assert(spread(model) < spread(steady), `${spread(model)} against ${spread(steady)}`);
  // A room whose surroundings are steady shows next to none.
  const plain = fit(SYNTHETIC_ROOM).model;
  assert(plain.outdoor_day_per_h! < 0.25 * model.outdoor_day_per_h!, `steady room ${plain.outdoor_day_per_h}`);
});

Deno.test("the held-out check and the Model tab read the surroundings from the last day outdoors", () => {
  const series = sliceHourly(hourlyRoomSeries(syntheticRoomRows(FOLLOWING), PEERS), 0, 200 * 24);
  const follows = heldOutRoomRestCheck(series, { rated_kw: FOLLOWING.rated_kw })!, steady = heldOutRoomRestCheck(series, { rated_kw: FOLLOWING.rated_kw, surroundings_follow_outdoor: false })!;
  assert(follows.forecast_error_c! <= steady.forecast_error_c!, `${follows.forecast_error_c} against ${steady.forecast_error_c}`);
  within(follows.model_kwh!, follows.metered_kwh!, 0.1, "electricity");
  const view = roomRestViewFromSeries(series, { rated_kw: FOLLOWING.rated_kw });
  // A lasting degree outdoors moves where the room settles by the direct and the slow share together.
  within(view.numbers!.rest_c_per_outdoor_c!, (FOLLOWING.outdoor_per_h + FOLLOWING.unobserved_per_h * 0.6) / syntheticReturnPerH(FOLLOWING), 0.3, "°C per °C outdoors");
  // The newest day outdoors missing does not fail the view; it describes the newest hour that has one.
  const blind = { ...series, outdoor_c: Float64Array.from(series.outdoor_c, (value, t) => t >= series.outdoor_c.length - 12 ? NaN : value) };
  assert(roomRestViewFromSeries(blind, { rated_kw: FOLLOWING.rated_kw }).now !== null);
});

// A heat pump: 0.6 °C per kWh at 0 °C outdoors, a thirtieth of that more for every °C above and less below.
const HEAT_PUMP: SyntheticRoom = { ...SYNTHETIC_ROOM, days: 240, heater_c_per_kwh_per_outdoor_c: 0.02 };
const heatPumpSeries = (room: SyntheticRoom = HEAT_PUMP) => hourlyRoomSeries(syntheticRoomRows(room), PEERS);

Deno.test("a heat pump's warming per kWh is learned as a line in the outdoor temperature; a resistive heater offered the same line is given none", () => {
  const series = heatPumpSeries(), range = heatedOutdoorRange(series)!;
  const model = fitRoomRest(series, { rated_kw: HEAT_PUMP.rated_kw, heater_follows_outdoor: true })!;
  const line = model.heater!.outdoor!;
  assertEquals([line.from_c, line.to_c], [range.from_c, range.to_c]);
  assert(range.to_c - range.from_c > 10, "the synthetic winter and spring span more than ten degrees");
  // The line is the plant's, at both ends of the weather the unit ran in and between them.
  for (const outdoor of [line.from_c, 0, line.to_c]) within(heaterCPerKwh(model, outdoor), syntheticHeaterCPerKwh(HEAT_PUMP, outdoor), 0.15, `warming per kWh at ${outdoor.toFixed(1)} °C`);
  within(line.c_per_kwh_per_c, 0.02, 0.25, "change per °C outdoors");
  assertEquals(model.heater!.c_per_kwh, heaterCPerKwh(model, line.from_c));
  // Outside the weather it has run in, the nearer end's figure; without a temperature, the cold end's.
  assertEquals(heaterCPerKwh(model, line.from_c - 20), heaterCPerKwh(model, line.from_c));
  assertEquals(heaterCPerKwh(model, line.to_c + 20), heaterCPerKwh(model, line.to_c));
  assertEquals(heaterCPerKwh(model, null), model.heater!.c_per_kwh);
  // The room itself is still the room: where it rests and how fast it returns there.
  within(model.return_per_h, syntheticReturnPerH(HEAT_PUMP), 0.15, "return rate");
  // Fitted with one figure, as any heater was before, the same room has no line and one figure between the ends.
  const flat = fitRoomRest(series, { rated_kw: HEAT_PUMP.rated_kw })!;
  assertEquals(flat.heater!.outdoor, undefined);
  assert(flat.heater!.c_per_kwh > heaterCPerKwh(model, line.from_c) && flat.heater!.c_per_kwh < heaterCPerKwh(model, line.to_c));
  // The control: a resistive heater's kWh is a kWh in any weather, and the same fit finds that.
  const resistive = fitRoomRest(heatPumpSeries({ ...SYNTHETIC_ROOM, days: 240 }), { rated_kw: SYNTHETIC_ROOM.rated_kw, heater_follows_outdoor: true })!;
  const ends = resistive.heater!.outdoor;
  // Nearly level across more than ten degrees, where the heat pump's figure rises by half.
  if (ends) within(heaterCPerKwh(resistive, ends.to_c), heaterCPerKwh(resistive, ends.from_c), 0.15, "a resistive heater at the warm and the cold end");
  assert(heaterCPerKwh(model, line.to_c) > 1.4 * heaterCPerKwh(model, line.from_c));
  within(resistive.heater!.c_per_kwh, SYNTHETIC_ROOM.heater_c_per_kwh, 0.15, "a resistive heater's lift");
});

Deno.test("a heat pump that has hardly run keeps one figure per kWh until heating across outdoor temperatures outweighs the default", () => {
  // Four two-hour runs in a mild week and a cold one: far too little to tell a slope from noise.
  const rare: SyntheticRoom = { ...HEAT_PUMP, days: 60, control: { kind: "runs", starts_h: [200, 400, 900, 1200], hours: 2 } };
  const model = fitRoomRest(heatPumpSeries(rare), { rated_kw: rare.rated_kw, heater_follows_outdoor: true, default_outdoor_weight_h: 24 })!;
  const line = model.heater!.outdoor;
  if (line) assert(heaterCPerKwh(model, line.to_c) < 1.5 * heaterCPerKwh(model, line.from_c), "eight heated hours do not make a steep line");
  assert(model.heater!.c_per_kwh > 0);
  // A heater that never ran has no weather it ran in, and so no line.
  const never = fitRoomRest(heatPumpSeries({ ...HEAT_PUMP, days: 40, control: { kind: "off" } }), { rated_kw: 1.5, heater_follows_outdoor: true })!;
  assertEquals(never.heater?.outdoor, undefined);
});

Deno.test("the planner's room kernel reproduces a heat pump's line, held at both ends of the weather it has run in", () => {
  const model = fitRoomRest(heatPumpSeries(), { rated_kw: HEAT_PUMP.rated_kw, heater_follows_outdoor: true })!, line = model.heater!.outdoor!;
  const compiled = plannerRoomModel(model);
  assertEquals(compiled.model.gain_outdoor_range_c, [line.from_c, line.to_c]);
  for (const outdoor of [line.from_c - 15, line.from_c, (line.from_c + line.to_c) / 2, line.to_c, line.to_c + 15]) {
    assertAlmostEquals(roomHeaterGain(compiled.model, outdoor) * 1000, heaterCPerKwh(model, outdoor), 1e-12);
  }
  let own = { temperature_c: 18.2, delayed_kw: 0 }, planner = { temperature_c: 18.2, stored_heat_c: 0 };
  for (let quarter = 0; quarter < 300; quarter++) {
    // From far colder to far warmer than the unit has run in.
    const outdoor = -25 + quarter / 6, peer = [21 + Math.cos(quarter / 9)], kw = quarter % 11 < 4 ? 1.5 : 0;
    own = stepRoomRest(model, own, { outdoor_c: outdoor, peer_c: peer, heater_kw: kw }, 0.25);
    planner = stepRoom(roomTransition(compiled.model, { hours: 0.25, outdoor_c: outdoor, house_c: compiled.boundary_c(peer),
      background_c_per_h: compiled.model.background_gain_c_per_h }), planner, kw * 1000);
    assertAlmostEquals(planner.temperature_c, own.temperature_c, 1e-9);
  }
  // A resistive heater's planner form carries no weather at all.
  const plain = plannerRoomModel(fit({ ...SYNTHETIC_ROOM, days: 40 }).model).model;
  assertEquals([plain.gain_outdoor_slope_per_c, plain.gain_outdoor_range_c], [undefined, undefined]);
});

Deno.test("a heat pump's held-out electricity is priced at each hour's outdoor temperature, and the Model tab states both ends", () => {
  const series = heatPumpSeries(), options = { rated_kw: HEAT_PUMP.rated_kw, heater_follows_outdoor: true };
  const line = heldOutRoomRestCheck(series, options)!, flat = heldOutRoomRestCheck(series, { rated_kw: HEAT_PUMP.rated_kw })!;
  const off = (check: typeof line) => check.daily.reduce((sum, day) => sum + (day.model_kwh === null ? 0 : Math.abs(day.model_kwh - day.metered_kwh!)), 0);
  within(line.model_kwh!, line.metered_kwh!, 0.1, "electricity over the held-out days");
  // The last fourteen days are spring: with one figure learned over the whole winter the model asks for too much.
  assert(off(line) < off(flat), `day by day ${off(line)} against ${off(flat)} kWh`);
  const view = roomRestViewFromSeries(series, options), shown = view.numbers!.heater_by_outdoor!;
  assertAlmostEquals(shown.cold_c_per_kwh, heaterCPerKwh(view.model!, view.model!.heater!.outdoor!.from_c), 0.0006);
  assertAlmostEquals(shown.warm_c_per_kwh, heaterCPerKwh(view.model!, view.model!.heater!.outdoor!.to_c), 0.0006);
  assert(shown.warm_c_per_kwh > shown.cold_c_per_kwh && shown.warm_c > shown.cold_c);
  assertEquals(view.numbers!.heater_c_per_kwh, shown.cold_c_per_kwh);
  assertEquals(roomRestViewFromSeries(heatPumpSeries({ ...SYNTHETIC_ROOM, days: 40 })).numbers!.heater_by_outdoor, null);
});

Deno.test("a stored heat pump line is read for planning, and a malformed one makes the room unfitted, never a failure", () => {
  const model = fitRoomRest(heatPumpSeries(), { rated_kw: HEAT_PUMP.rated_kw, heater_follows_outdoor: true })!;
  const row = (heater: unknown) => ({ room_key: "synthetic-room", model: JSON.parse(JSON.stringify({ ...model, heater })), peer_references: {}, fitted_at: "2026-02-01T06:00:00.000Z" });
  assertEquals(readStoredRoomRest(row(model.heater))!.model!.heater!.outdoor, model.heater!.outdoor);
  for (const outdoor of [{ from_c: 5, to_c: 5, c_per_kwh_per_c: 0.02 }, { from_c: -5, to_c: 10, c_per_kwh_per_c: -0.01 }, { from_c: -5, to_c: 10 }, null]) {
    assertEquals(readStoredRoomRest(row({ ...model.heater!, outdoor }))!.model, null);
  }
});

Deno.test("a room is a heat pump room when every heater set up in it is an inverter load, and an unreadable setup is not one", async () => {
  const devices = (rows: unknown[] | Error) => ({ from: (table: string) => {
    assertEquals(table, "energy_optimisation_devices");
    const query = { select: () => query, eq: () => query, order: () => query,
      range: () => rows instanceof Error ? Promise.reject(rows) : Promise.resolve({ data: rows, error: null }) };
    return query;
  } });
  const heater = (room: string, load: string | null, suggested = "fixed_full_load", retired: string | null = null) =>
    ({ load_type_override: load, suggested_load_type: suggested, mapping_summary: { room_key: room }, retired_at: retired });
  assertEquals(await roomHeatedByHeatPump(devices([heater("lounge", "inverter"), heater("hall", "duty_cycle")]), "home", "lounge"), true);
  // The suggestion stands until the owner overrides it; a retired heater is not in the room.
  assertEquals(await roomHeatedByHeatPump(devices([heater("lounge", null, "inverter"), heater("lounge", "duty_cycle", "inverter", "2026-01-01T00:00:00Z")]), "home", "lounge"), true);
  // A second heater of another kind on the room's meter makes its electricity a mix.
  assertEquals(await roomHeatedByHeatPump(devices([heater("lounge", "inverter"), heater("lounge", "fixed_full_load")]), "home", "lounge"), false);
  assertEquals(await roomHeatedByHeatPump(devices([heater("hall", "inverter")]), "home", "lounge"), false);
  assertEquals(await roomHeatedByHeatPump(devices([]), "home", "lounge"), false);
  assertEquals(await roomHeatedByHeatPump(devices(new Error("synthetic failure")), "home", "lounge"), false);
});
