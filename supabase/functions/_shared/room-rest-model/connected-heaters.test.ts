// Every room below is SYNTHETIC (synthetic-room.fixture.ts); none is a measured household.
import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { archiveDays, readRoomRestHistory } from "./archive.ts";
import { chooseConnectedHeaters, connectedHeaterCandidates, withConnectedHeating } from "./connected-heaters.ts";
import { fitRoomRest, type RoomRestModel } from "./fit.ts";
import { holdingPowerKw } from "./forecast.ts";
import { readStoredRoomRest, roomRestConnectedPlan, roomRestDoorPlan, roomRestPlanForcing, roomRestPlanWeather } from "./planning.ts";
import { hourlyRoomSeries, sliceHourly, type HourlyRoomSeries } from "./hourly.ts";
import { storedRoomRestFit } from "./stored.ts";
import { fitRoomRestHistory, roomRestViewFromFit } from "./view.ts";
import { SYNTHETIC_ROOM, syntheticConnectedHeaterKw, syntheticReturnPerH, syntheticRoomRows, type SyntheticRoom } from "./synthetic-room.fixture.ts";

// A room that a heat pump in the connected room keeps warm: it runs all day but the small hours, and rests every sixth day.
const HEATER = { peer: "peer-a", c_per_h: 0.4, kw: 0.8, off_from_h: 23, off_to_h: 4, rest_every_days: 6 };
const WARMED: SyntheticRoom = { ...SYNTHETIC_ROOM, seed: 23, connected_heater: HEATER };
const OPTIONS = { rated_kw: WARMED.rated_kw };
/** The room's history, and the same with the connected room's heater electricity read beside it. */
const histories = (room: SyntheticRoom, heatPump = true) => {
  const plain = hourlyRoomSeries(syntheticRoomRows(room), room.peers.map(peer => peer.key)), kw = syntheticConnectedHeaterKw(room);
  return { plain, heated: { ...plain, peer_heater_kw: [kw], peer_undirected_kw: [kw], peer_heat_pump: [heatPump] } as HourlyRoomSeries };
};
const within = (actual: number, expected: number, share: number, label: string) =>
  assert(Math.abs(actual - expected) <= share * Math.abs(expected), `${label}: ${actual} is not within ${share * 100}% of ${expected}`);

Deno.test("a connected heat pump that warms the room while it runs is found, and the room then loses heat as fast as it does", () => {
  const { plain, heated } = histories(WARMED), without = fitRoomRestHistory(plain, OPTIONS), fit = fitRoomRestHistory(heated, OPTIONS);
  assertEquals(fit.connected_heaters, [{ peer: "peer-a", heat_pump: true, used: true }]);
  const rate = fit.connected_model!.connected_heaters![0];
  assertEquals([rate.peer, rate.form], ["peer-a", "runs"]);
  within(rate.c_per_h_running!, HEATER.c_per_h, 0.2, "warming while it runs");
  within(fit.connected_model!.return_per_h, syntheticReturnPerH(WARMED), 0.2, "return rate with the heat pump as an input");
  // The model without the connected heaters is exactly the fit of a history read without them.
  assertEquals([fit.model, fit.door_model, fit.peers], [without.model, without.door_model, without.peers]);
  assertEquals([without.connected_heaters, without.connected_model], [[], null]);
  assertEquals(fit.model!.connected_heaters, undefined);
});

Deno.test("the fit stored for planning carries the model with the connected heater and how that heater usually runs, and a plan counts on it", () => {
  const { plain, heated } = histories(WARMED), fit = fitRoomRestHistory(heated, OPTIONS), stored = storedRoomRestFit(fit), bare = storedRoomRestFit(fitRoomRestHistory(plain, OPTIONS));
  // Beside the model without it, which is stored exactly as it is for a room read without connected heaters.
  const { connected, ...own } = stored.model!;
  assertEquals(own as RoomRestModel, bare.model);
  assertEquals([connected!.model, connected!.heaters.map(heater => [heater.peer, heater.form, heater.running !== null])], [fit.connected_model!, [["peer-a", "runs", true]]]);
  assertEquals(bare.model!.connected, undefined);
  // The connected room's temperature has a table whenever either model reads it.
  assert(stored.peer_references["peer-a"]);

  // What a planning capture reads back, through JSON as the database returns it.
  const row = JSON.parse(JSON.stringify({ room_key: "studio", model: stored.model, peer_references: stored.peer_references, fitted_at: "2026-02-01T06:00:00.000Z" }));
  const read = readStoredRoomRest(row)!, usable = { ...read, model: read.model! };
  const door = roomRestDoorPlan(usable, { room_key: "studio", hour: 0, room_c: 19, peer_c: {}, humidity: null });
  const plan = roomRestConnectedPlan(usable, door);
  assertEquals([plan.unknown, plan.heaters.map(heater => [heater.peer, heater.form]), plan.model.connected_heaters?.length], [[], [["peer-a", "runs"]], 1]);
  within(plan.heaters[0].rate, HEATER.c_per_h, 0.2, "the rate a plan uses");
  // A day's plan in steady weather, in quarters from midnight UTC of a day the heater runs.
  const start = Date.UTC(2026, 2, 3), starts = Array.from({ length: 96 }, (_, i) => start + i * 900_000);
  const weather = roomRestPlanWeather({ starts_ms: starts, now_ms: start, outdoor_c: starts.map(() => 2) });
  const now = { "peer-a": 21 };
  const withHeater = roomRestPlanForcing({ model: plan.model, peer_references: read.peer_references, heaters: plan.heaters }, weather, now);
  const before = roomRestPlanForcing({ model: read.model!, peer_references: read.peer_references }, weather, now);
  // The room is given the heater's warming while it usually runs and nothing from it in the small hours.
  const given = (i: number) => withHeater.given_c_per_h[i] - (roomRestPlanForcing({ model: plan.model, peer_references: read.peer_references }, weather, now).given_c_per_h[i]);
  within(given(48), plan.heaters[0].rate * 5 / 6, 0.15, "at noon, on five days in six");
  assert(given(6) < 0.05 * plan.heaters[0].rate, `at 01:30 it is off: ${given(6)}`);
  assert(withHeater.heaters_mean_c_per_h > 0.5 * plan.heaters[0].rate && before.heaters_mean_c_per_h === 0);
  // And the plan's model is the one that loses heat as fast as the room does.
  assert(withHeater.model.house_coupling_per_h + withHeater.model.cooling_constant_per_h > 5 * (before.model.house_coupling_per_h + before.model.cooling_constant_per_h));
  // Holding 20 °C at noon takes less of the room's own heater than the same model would need with that heater off.
  const hold = (sun: number) => holdingPowerKw(plan.model, 20, 2, [21], sun)!;
  assert(hold(withHeater.given_c_per_h[48]) < hold(withHeater.given_c_per_h[48] - given(48)) - 0.3);

  // How the heater usually runs is not known: the room is planned from the model without it, and the heater's room is named.
  const untabled = readStoredRoomRest({ ...row, model: { ...row.model, connected: { ...row.model.connected, heaters: [{ peer: "peer-a", form: "runs", running: null }] } } })!;
  const waiting = { ...untabled, model: untabled.model! }, without = roomRestConnectedPlan(waiting, roomRestDoorPlan(waiting, { room_key: "studio", hour: 0, room_c: 19, peer_c: {}, humidity: null }));
  assertEquals([without.model === untabled.model, without.heaters, without.unknown], [true, [], ["peer-a"]]);
  // The room's doors could not be read: the model without doors is also the one without connected heaters.
  assertEquals(roomRestConnectedPlan(usable, { model: read.model!, unknown: ["peer-a"], open_share: {} }), { model: read.model!, heaters: [], unknown: [] });
  // Anything malformed is no model with connected heaters; the room keeps its own.
  for (const broken of [{ model: null, heaters: [] }, { ...row.model.connected, heaters: [] }, { ...row.model.connected, heaters: [{ peer: "elsewhere", form: "runs", running: null }] },
    { ...row.model.connected, model: { ...row.model.connected.model, connected_heaters: [{ peer: "peer-a", form: "runs", c_per_h_running: -1 }] } },
    { ...row.model.connected, model: { ...row.model.connected.model, connected_heaters: [{ peer: "peer-a", form: "runs" }] } }, "x"]) {
    const kept = readStoredRoomRest({ ...row, model: { ...row.model, connected: broken } })!;
    assertEquals([kept.connected, kept.model !== null], [null, true]);
  }
});

Deno.test("the Model tab shows the model with the connected heater, credits its warming to that room's bar, and says what was decided", () => {
  const { plain, heated } = histories(WARMED), before = roomRestViewFromFit(fitRoomRestHistory(plain, OPTIONS), OPTIONS), view = roomRestViewFromFit(fitRoomRestHistory(heated, OPTIONS), OPTIONS);
  const shown = view.connected_heaters![0];
  assertEquals([shown.peer, shown.used, shown.heat_pump, shown.c_per_kwh], ["peer-a", true, true, undefined]);
  within(shown.c_per_h_running!, HEATER.c_per_h, 0.2, "the figure shown");
  assertEquals(before.connected_heaters, undefined);
  assert(view.model!.connected_heaters?.length === 1, "the figures are the model with it");
  // The held-out check is the model with it, and it is closer to what happened.
  assert(view.check!.forecast_error_c! < 0.8 * before.check!.forecast_error_c!, `${view.check!.forecast_error_c} against ${before.check!.forecast_error_c}`);
  assert(view.check!.forecast_match! > before.check!.forecast_match!);
  // Every day's parts still add up to the forecast's change, and the connected room's bar carries the heat pump.
  let credited = 0, exchanged = 0;
  view.check!.breakdown.forEach((day, i) => {
    assertAlmostEquals(day.heater_c + day.outdoor_c + day.solar_c + day.background_c + day.peers_c.reduce((sum, value) => sum + value, 0), day.modeled_c, 1e-9);
    credited += day.peers_c[0];
    exchanged += before.check!.breakdown[i].peers_c[0];
  });
  assert(credited > exchanged + 14 * 0.4 * 8, `the connected room is credited ${credited} °C over the days against ${exchanged} without its heat pump`);
});

Deno.test("a heater whose room is colder is not tried, one that changes nothing is not kept, and any other heater counts by its kWh", () => {
  // Heat does not go from a colder room to a warmer one.
  const colder = histories({ ...WARMED, peers: [{ ...WARMED.peers[0], mean_c: 14 }] }), cold = fitRoomRestHistory(colder.heated, OPTIONS);
  assertEquals(connectedHeaterCandidates(colder.heated).map(candidate => candidate.warmer), [false]);
  assertEquals([cold.connected_heaters, cold.connected_model], [[{ peer: "peer-a", heat_pump: true, used: false, reason: "colder" }], null]);
  // A heater that runs and gives this room nothing.
  const idle = histories({ ...WARMED, connected_heater: { ...HEATER, c_per_h: 0 } }), none = fitRoomRestHistory(idle.heated, OPTIONS);
  assertEquals([none.connected_heaters, none.connected_model], [[{ peer: "peer-a", heat_pump: true, used: false, reason: "no_gain" }], null]);
  assertEquals(roomRestViewFromFit(none, OPTIONS).connected_heaters, [{ peer: "peer-a", heat_pump: true, used: false, reason: "no_gain" }]);
  // A heater that is not a heat pump warms in proportion to its electricity.
  const radiator = fitRoomRestHistory(histories(WARMED, false).heated, OPTIONS), rate = radiator.connected_model!.connected_heaters![0];
  assertEquals([radiator.connected_heaters, rate.form], [[{ peer: "peer-a", heat_pump: false, used: true }], "kwh"]);
  within(rate.c_per_kwh!, HEATER.c_per_h / HEATER.kw, 0.2, "warming per kWh");
  // Too little history to hold four weeks back: not used, and said so.
  const short = fitRoomRestHistory(sliceHourly(histories({ ...WARMED, days: 20 }).heated, 0), OPTIONS);
  assertEquals(short.connected_heaters, [{ peer: "peer-a", heat_pump: true, used: false, reason: "too_little" }]);
  // A heater that has never run is not looked at.
  const never = { ...colder.plain, peer_heater_kw: [new Float64Array(colder.plain.room_c.length)], peer_heat_pump: [true] };
  assertEquals(fitRoomRestHistory(never, OPTIONS).connected_heaters, []);
});

Deno.test("unknown connected electricity is not an hour off: it is left out of the fit, ends a forecast, and never throws", () => {
  const { heated } = histories(WARMED), count = heated.room_c.length, kw = Float64Array.from(heated.peer_heater_kw![0]!);
  // A week of the connected room's electricity is missing in the middle, and the newest day has not arrived.
  kw.fill(NaN, count - 60 * 24, count - 53 * 24);
  kw.fill(NaN, count - 24);
  const gaps = { ...heated, peer_heater_kw: [kw], peer_undirected_kw: [kw] }, fit = fitRoomRestHistory(gaps, OPTIONS), view = roomRestViewFromFit(fit, OPTIONS);
  assertEquals(fit.connected_heaters, [{ peer: "peer-a", heat_pump: true, used: true }]);
  within(fit.connected_model!.connected_heaters![0].c_per_h_running!, HEATER.c_per_h, 0.2, "warming while it runs");
  // The last day's forecast cannot be made; the others are, and the figures for now use the heater as last known.
  assertEquals(view.check!.forecast_hours, 13 * 23);
  assert(view.now !== null && Date.parse(view.now.at) >= (gaps.start_hour + count - 2) * 3_600_000, "the newest hour is still described");
  // Without the connected room's electricity at all, the input named to a fit is simply left out.
  const { connected_heaters: _none, ...model } = fitRoomRest({ ...heated, peer_heater_kw: [null] }, { ...OPTIONS, connected_heaters: [{ peer: "peer-a", form: "runs" }, { peer: "nowhere", form: "kwh" }] })!;
  assertEquals(_none, undefined);
  assertEquals(model, fitRoomRest(heated, OPTIONS)!);
  assertEquals(chooseConnectedHeaters({ ...heated, peer_heater_kw: [null] }, OPTIONS, 0), { inputs: [], notes: [] });
});

Deno.test("electricity of unrecorded direction counts as heating outside summer and as none in it", () => {
  // Two days around midsummer and two in winter, at a northern latitude. Recorded heating is unknown throughout.
  const hours = 48, summer = Date.UTC(2026, 6, 1) / 3_600_000, winter = Date.UTC(2026, 0, 10) / 3_600_000;
  const series = (start: number): HourlyRoomSeries => ({ start_hour: start, peers: ["peer-a"], room_c: new Float64Array(hours).fill(20), outdoor_c: new Float64Array(hours).fill(5),
    heater_kw: new Float64Array(hours), undirected_kw: new Float64Array(hours), solar_w_m2: new Float64Array(hours), peer_c: [new Float64Array(hours).fill(21)],
    peer_heater_kw: [new Float64Array(hours).fill(NaN)], peer_undirected_kw: [new Float64Array(hours).fill(0.6)], peer_heat_pump: [true] });
  assertEquals(Array.from(withConnectedHeating(series(winter), 59).peer_heater_kw![0]!.subarray(0, 3)), [0.6, 0.6, 0.6]);
  assertEquals(Array.from(withConnectedHeating(series(summer), 59).peer_heater_kw![0]!.subarray(0, 3)), [0, 0, 0]);
  // Without the home's latitude the summer cannot be told, and nothing is assumed.
  assert(withConnectedHeating(series(winter), null).peer_heater_kw![0]!.every(Number.isNaN));
  // Recorded heating always stands.
  const recorded = series(summer);
  recorded.peer_heater_kw![0]!.fill(0.9, 0, 2);
  assertEquals(Array.from(withConnectedHeating(recorded, 59).peer_heater_kw![0]!.subarray(0, 3)), [0.9, 0.9, 0]);
});

Deno.test("the connected rooms' heaters are read beside the history only when asked for, one room at a time, and an unreadable one is not a failure", async () => {
  const { plain } = histories({ ...WARMED, days: 6 }), startDay = Math.ceil(plain.start_hour / 24), kw = syntheticConnectedHeaterKw({ ...WARMED, days: 6 });
  const iso = (day: number) => new Date(day * 86_400_000).toISOString().slice(0, 10);
  const own = archiveDays(plain, startDay, startDay + 5).map(day => ({ ...day, day: iso(day.day) }));
  // The connected room's own stored days: its heater's electricity, recorded as heating.
  const neighbour = Array.from({ length: 6 }, (_, d) => ({ day: iso(startDay + d), heater_kw: Array.from(kw.subarray(d * 24, d * 24 + 24)), undirected_kw: Array.from(kw.subarray(d * 24, d * 24 + 24)) }));
  const reads: string[] = [];
  let devices: "ok" | "fails" = "ok";
  const service = { from: (table: string) => {
    let room = "";
    const query = { select: () => query, eq: (column: string, value: string) => { if (column === "room_key") room = value; return query; }, gte: () => query, lte: () => query, order: () => query,
      range: (first: number) => {
        reads.push(`${table}:${room}`);
        if (table === "energy_optimisation_devices") return Promise.resolve(devices === "fails" ? { data: null, error: { message: "synthetic failure" } }
          : { data: [{ suggested_load_type: "inverter", mapping_summary: { room_key: "peer-a" } }, { suggested_load_type: "resistive", mapping_summary: { room_key: "studio" } }], error: null });
        if (table === "energy_room_rest_days") return Promise.resolve({ data: first ? [] : room === "studio" ? own : room === "peer-a" ? neighbour : [], error: null });
        return Promise.resolve({ data: [], error: null });
      } };
    return query;
  } };
  const asked = (await readRoomRestHistory(service, "home", "studio", ["peer-a", "peer-b"], { connected_heaters: true })).series;
  assertEquals([asked.peer_heat_pump, asked.peer_heater_kw![1], asked.peer_heater_kw![0]!.length], [[true, false], null, asked.room_c.length]);
  for (let t = 0; t < asked.room_c.length; t++) assertEquals(asked.peer_heater_kw![0]![t], kw[asked.start_hour + t - startDay * 24], `hour ${t}`);
  // A connected room with no heater is not read for one.
  const afterDevices = reads.slice(reads.indexOf("energy_optimisation_devices:"));
  assert(afterDevices.includes("energy_room_rest_days:peer-a") && !afterDevices.includes("energy_room_rest_days:peer-b"), afterDevices.join(", "));
  // Not asked for: nothing about heaters is read, and the history is the room's own.
  reads.length = 0;
  const unasked = (await readRoomRestHistory(service, "home", "studio", ["peer-a", "peer-b"])).series;
  assertEquals([unasked.peer_heater_kw, unasked.peer_heat_pump, reads.includes("energy_optimisation_devices:")], [undefined, undefined, false]);
  assertEquals(unasked.room_c, asked.room_c);
  // The home's heaters cannot be read: the history is served without them.
  devices = "fails";
  const failed = (await readRoomRestHistory(service, "home", "studio", ["peer-a", "peer-b"], { connected_heaters: true })).series;
  assertEquals([failed.peer_heater_kw, failed.room_c], [undefined, asked.room_c]);
});
