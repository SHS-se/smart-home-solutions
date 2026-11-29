// Every room below is SYNTHETIC (synthetic-room.fixture.ts); none is a measured household.
import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { roomTransition, stepRoom } from "../planner/models/room/thermal.ts";
import { bridgePeerGaps, coveredPeers, hourlyRoomSeries, mergeHourlySeries, selectPeers } from "./hourly.ts";
import { DEFAULT_HEATING_RATE_C_PER_H, fitRoomRest, type RoomRestModel } from "./fit.ts";
import { holdingPowerKw, plannerRoomModel, restTemperature, steadyLiftCPerKw, stepRoomRest } from "./forecast.ts";
import { backtestRoomRest, heatingRunPoints, restDayPoints, returnBins } from "./evidence.ts";
import { roomRestHours, roomRestView } from "./view.ts";
import { connectedRoomKeys, roomRestRow } from "./read.ts";
import { SYNTHETIC_ROOM, syntheticRestC, syntheticReturnPerH, syntheticRoomRows, type SyntheticRoom } from "./synthetic-room.fixture.ts";

const PEERS = ["peer-a"];
const fit = (room: SyntheticRoom, ratedKw: number | null = room.rated_kw) => {
  const series = hourlyRoomSeries(syntheticRoomRows(room), room.peers.map(peer => peer.key));
  const model = fitRoomRest(series, { rated_kw: ratedKw });
  assert(model, "the synthetic room is identifiable");
  return { series, model };
};
const within = (actual: number, expected: number, share: number, label: string) =>
  assert(Math.abs(actual - expected) <= share * Math.abs(expected), `${label}: ${actual} is not within ${share * 100}% of ${expected}`);
const restError = (room: SyntheticRoom, model: RoomRestModel, outdoorC: number, peerC: number[]) =>
  Math.abs(restTemperature(model, outdoorC, peerC)! - syntheticRestC(room, outdoorC, peerC));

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
  assert(restError(room, model, 0, [21]) < 0.5, `rest error ${restError(room, model, 0, [21])}`);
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
  assertEquals([hours.kind, hours.room_c.length, hours.peer_c.length, hours.peer_c[0].length], ["room_rest_hours_v1", 72, 1, 72]);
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
