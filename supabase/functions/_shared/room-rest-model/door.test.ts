// Every room below is SYNTHETIC: generated here, not measured in any household.
import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { dewPointC, dewPointDifference, DOOR_MIN_HOURS, doorPlanShare, doorState, doorUsualShare, learnDoorSplit, roomDoors } from "./door.ts";
import { fitRoomRest, ROOM_REST_HALF_LIFE_DAYS } from "./fit.ts";
import { roomRestAtDoor, stepRoomRest } from "./forecast.ts";
import { emptyHourlySeries, type HourlyRoomSeries } from "./hourly.ts";
import { captureStoredRoomRest, newestRoomHumidity } from "./capture.ts";
import { readStoredRoomRest, roomRestDoorPlan } from "./planning.ts";
import { storedRoomRestFit } from "./stored.ts";
import { fitRoomRestHistory, roomRestViewFromFit } from "./view.ts";

const START_HOUR = Math.floor(Date.UTC(2026, 5, 1) / 3_600_000), OPTIONS = { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS };
/** A repeatable stand-in for chance. */
function chance(seed: number) { let state = seed; return () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296; }; }
/** Relative humidity that gives air at `temperatureC` the dew point `dewC`: the inverse of dewPointC. */
const humidityFor = (temperatureC: number, dewC: number) => 100 * Math.exp(17.62 * dewC / (243.12 + dewC) - 17.62 * temperatureC / (243.12 + temperatureC));

/**
 * A room beside a warm, damp one. With `openPerH` and `shutPerH` different the door matters: open in long
 * stretches and shut in short ones, the room's air close to the neighbour's dew point while open and drier
 * while shut. With them equal the same humidity is recorded and the door changes nothing in the heat.
 */
function plant(days: number, openPerH: number, shutPerH: number, seed = 7): { series: HourlyRoomSeries; open: Uint8Array } {
  const hours = days * 24, random = chance(seed), series: HourlyRoomSeries = { ...emptyHourlySeries(["warm"]), start_hour: START_HOUR,
    room_c: new Float64Array(hours), outdoor_c: new Float64Array(hours), heater_kw: new Float64Array(hours), undirected_kw: new Float64Array(hours),
    solar_w_m2: new Float64Array(hours).fill(NaN), peer_c: [new Float64Array(hours)], humidity_pct: new Float64Array(hours), humidity_max_pct: new Float64Array(hours).fill(NaN),
    peer_humidity_pct: [new Float64Array(hours)] };
  const open = new Uint8Array(hours);
  let room = 21, door = 1, left = 60;
  for (let t = 0; t < hours; t++) {
    if (--left <= 0) { door = 1 - door; left = door ? 40 + Math.floor(random() * 80) : 8 + Math.floor(random() * 16); }
    open[t] = door;
    const outdoor = 6 + 7 * Math.sin(t / 131) + 3 * Math.sin(t / 24 * 2 * Math.PI), warm = 26 + 0.6 * Math.sin(t / 53);
    series.outdoor_c[t] = outdoor; series.peer_c[0][t] = warm; series.room_c[t] = room + (random() - 0.5) * 0.04;
    const warmDew = 12 + 1.5 * Math.sin(t / 77);
    series.peer_humidity_pct![0]![t] = humidityFor(warm, warmDew);
    series.humidity_pct![t] = humidityFor(series.room_c[t], warmDew - (door ? 0.7 : 3.6) + (random() - 0.5) * 0.5);
    room += 0.012 * (outdoor - room) + (door ? openPerH : shutPerH) * (warm - room);
  }
  return { series, open };
}

Deno.test("the dew point follows the air's water, and an unknown reading leaves it unknown", () => {
  assertAlmostEquals(dewPointC(20, 50), 9.26, 0.05);
  assertAlmostEquals(dewPointC(25, 100), 25, 1e-9);
  assertAlmostEquals(dewPointC(21, humidityFor(21, 8)), 8, 1e-9);
  assert([dewPointC(NaN, 50), dewPointC(20, NaN), dewPointC(20, 0), dewPointC(20, 120)].every(Number.isNaN));
  const { series } = plant(3, 0.04, 0.04);
  assertEquals(dewPointDifference({ ...series, humidity_pct: undefined }, 0), null);
  assertEquals(dewPointDifference({ ...series, peer_humidity_pct: [null] }, 0), null);
  series.humidity_pct![5] = NaN;
  const difference = dewPointDifference(series, 0)!;
  assert(Number.isNaN(difference[5]) && difference[6] < 0);
});

Deno.test("the split between door open and door shut is learned from the pair's own hours, wherever its two levels lie", () => {
  const { series, open } = plant(60, 0.04, 0.005), difference = dewPointDifference(series, 0)!, split = learnDoorSplit(difference)!;
  assert(split.split_c < -1.2 && split.split_c > -3.1 && split.open_above, JSON.stringify(split));
  const state = doorState(difference, split);
  let agree = 0, opened = 0;
  for (let t = 0; t < open.length; t++) { if (state[t] === open[t]) agree++; opened += open[t]; }
  assert(agree >= 0.995 * open.length, `the learned state is the door: ${agree} of ${open.length}`);
  assertAlmostEquals(split.open_share, opened / open.length, 0.01);
  // How often it changes is counted from the same hours: open stretches last about 80 hours, shut ones about 16.
  assert(split.shuts_per_h > 0.006 && split.shuts_per_h < 0.03 && split.opens_per_h > 0.03 && split.opens_per_h < 0.13, JSON.stringify(split));
  // The same pair shifted and turned over: nothing about the levels themselves is assumed, only that open is the closer one.
  const turned = learnDoorSplit(difference.map(value => -value))!;
  assertAlmostEquals(turned.split_c, -split.split_c, 1e-9);
  assertEquals([turned.open_above, turned.open_share], [false, split.open_share]);
  // Too few hours, or hours that are all the same, show no two levels; unknown hours are left out and stay unknown.
  assertEquals(learnDoorSplit(difference.subarray(0, DOOR_MIN_HOURS - 1)), null);
  assertEquals(learnDoorSplit(new Float64Array(200).fill(-1)), null);
  assertEquals(learnDoorSplit(new Float64Array(200).fill(NaN)), null);
  const holed = Float64Array.from(difference, (value, t) => t % 5 === 0 ? NaN : value);
  assert(Math.abs(learnDoorSplit(holed)!.split_c - split.split_c) < 0.3 && Number.isNaN(doorState(holed, split)[0]));
  // Learned only from the hours before `to`.
  assertEquals(learnDoorSplit(difference, 400), learnDoorSplit(difference.subarray(0, 400)));
});

Deno.test("a plan's one door figure starts from the door as last seen and drifts to its usual state", () => {
  const door = { split_c: -2, open_above: true, open_share: 0.8, shuts_per_h: 0.01, opens_per_h: 0.04 };
  assertAlmostEquals(doorUsualShare(door), 0.8, 1e-9);
  const open = doorPlanShare(door, 1, 0), shut = doorPlanShare(door, 0, 0);
  assert(open > 0.8 && open < 1 && shut > 0.2 && shut < 0.8, `${open} ${shut}`);
  // The longer ago the door was seen, the less it says; long ago, and when it was never seen, the door is at its usual state.
  assert(doorPlanShare(door, 0, 12) > shut && doorPlanShare(door, 1, 12) < open);
  assertAlmostEquals(doorPlanShare(door, 0, 2000), 0.8, 1e-6);
  assertEquals(doorPlanShare(door, NaN, 0), doorUsualShare(door));
  // A door that has never changed stays as it was seen; one seen in the future is taken as seen now.
  assertEquals([doorPlanShare({ ...door, shuts_per_h: 0, opens_per_h: 0 }, 0, 5), doorPlanShare(door, 1, -3)], [0, open]);
});

Deno.test("a door that matters is found, fitted as two exchange figures, shown, stored and planned; every figure is the model at a door state", async () => {
  const { series, open } = plant(120, 0.04, 0.005), fit = fitRoomRestHistory(series, OPTIONS);
  assert(fit.model && fit.door_model, "both models are fitted");
  assertEquals(fit.door_notes, [{ peer: "warm", used: true }]);
  const rates = fit.door_model.doors![0];
  assert(Math.abs(rates.open_per_h - 0.04) < 0.008 && rates.shut_per_h < 0.012 && rates.open_per_h > 3 * rates.shut_per_h, JSON.stringify(rates));
  // The model without doors is still the one a room with no humidity gets: one figure between the two.
  assertEquals(fit.model, fitRoomRest(fit.series, OPTIONS));
  assert(fit.model.doors === undefined && fit.model.peers_per_h[0] > rates.shut_per_h && fit.model.peers_per_h[0] < rates.open_per_h);
  // At a door state the model is an ordinary one: one figure per connection and the return rate made from it.
  const atOpen = roomRestAtDoor(fit.door_model, { warm: 1 }), atShut = roomRestAtDoor(fit.door_model, { warm: 0 }), half = roomRestAtDoor(fit.door_model, { warm: 0.5 });
  assertEquals([atOpen.peers_per_h[0], atShut.peers_per_h[0]], [rates.open_per_h, rates.shut_per_h]);
  assertAlmostEquals(half.peers_per_h[0], (rates.open_per_h + rates.shut_per_h) / 2, 1e-12);
  assertAlmostEquals(atOpen.return_per_h, atOpen.outdoor_per_h + atOpen.unobserved_per_h + rates.open_per_h, 1e-12);
  assertEquals([roomRestAtDoor(fit.door_model, {}).peers_per_h, roomRestAtDoor(fit.door_model, { warm: NaN }).peers_per_h, roomRestAtDoor(fit.model, { warm: 1 })], [fit.door_model.peers_per_h, fit.door_model.peers_per_h, fit.model]);
  const conditions = { outdoor_c: 5, peer_c: [26], heater_kw: 0 }, from = { temperature_c: 20, delayed_kw: 0 };
  assert(stepRoomRest(atOpen, from, conditions, 6).temperature_c > stepRoomRest(atShut, from, conditions, 6).temperature_c + 0.5, "an open door to the warm room warms the room");

  // The view: the door is named, with its state now, and the held-out forecast is better than the model without doors makes.
  const view = roomRestViewFromFit(fit, OPTIONS), plain = roomRestViewFromFit({ ...fit, doors: [], door_notes: [], door_model: null }, OPTIONS);
  const [shown] = view.doors!;
  assertEquals([shown.peer, shown.used, shown.open_now], ["warm", true, open[open.length - 1] === 1]);
  assert(shown.open_share! > 0.7 && shown.plan_open_share! >= 0 && shown.plan_open_share! <= 1 && shown.open_per_h! > shown.shut_per_h!);
  assertEquals(view.model!.peers_per_h[0], shown.open_now ? rates.open_per_h : rates.shut_per_h);
  assert(view.check!.forecast_error_c! < 0.95 * plain.check!.forecast_error_c!, `${view.check!.forecast_error_c} against ${plain.check!.forecast_error_c}`);
  // The chart is told when the model took the door to be open: every hour of the held-out days, as the humidity showed it.
  const strip = view.check!.doors![0];
  assertEquals([strip.peer, strip.open.length], ["warm", 14 * 24]);
  let right = 0;
  strip.open.forEach((value, i) => { if (value === (open[open.length - 14 * 24 + i] === 1)) right++; });
  assert(right >= 0.98 * strip.open.length, `the strip is the door: ${right}`);
  assertEquals(plain.check!.doors, undefined);

  // Stored: the model without doors as before, the door model beside it, and a reference for the connected room either needs.
  const stored = storedRoomRestFit(fit), read = readStoredRoomRest({ room_key: "study", model: JSON.parse(JSON.stringify(stored.model)), peer_references: stored.peer_references, fitted_at: "2026-10-01T00:00:00Z" })!;
  assert(stored.peer_references.warm, "the connected room has its reference temperatures");
  assertEquals(read.door!.connections[0].peer, "warm");
  assertAlmostEquals(read.door!.model.doors![0].open_per_h, rates.open_per_h, 1e-12);
  const { door: _door, ...withoutDoor } = stored.model!;
  assertEquals(JSON.parse(JSON.stringify(read.model)), JSON.parse(JSON.stringify({ ...withoutDoor, door: stored.model!.door })));

  // Planned: with both rooms' humidity the door model at one figure for the day; without it, the model without doors.
  const hour = START_HOUR + 120 * 24, now = { room_key: "study", hour, room_c: 21, peer_c: { warm: 26 } };
  const humid = (own: number, other: number, age = 1) => new Map([["study", { hour: hour - age, pct: humidityFor(21, own) }], ["warm", { hour: hour - age, pct: humidityFor(26, other) }]]);
  const seenOpen = roomRestDoorPlan(read as never, { ...now, humidity: humid(11.3, 12) }), seenShut = roomRestDoorPlan(read as never, { ...now, humidity: humid(8.4, 12) });
  assertEquals([seenOpen.unknown, seenShut.unknown], [[], []]);
  assert(seenOpen.open_share.warm > seenShut.open_share.warm && seenOpen.model.peers_per_h[0] > seenShut.model.peers_per_h[0]);
  assert(seenShut.model.peers_per_h[0] >= rates.shut_per_h && seenOpen.model.peers_per_h[0] <= rates.open_per_h);
  for (const humidity of [null, undefined, new Map(), new Map([["study", { hour, pct: 50 }]]), new Map([["warm", { hour, pct: 50 }]])]) {
    const fallback = roomRestDoorPlan(read as never, { ...now, humidity });
    assertEquals([fallback.model, fallback.unknown, fallback.open_share], [read.model!, ["warm"], {}]);
  }
  // A temperature missing leaves the door unknown just the same; a room that uses no door is planned from its model.
  assertEquals(roomRestDoorPlan(read as never, { ...now, room_c: null, humidity: humid(11.3, 12) }).unknown, ["warm"]);
  assertEquals(roomRestDoorPlan({ model: read.model!, door: null }, { ...now, humidity: null }), { model: read.model!, unknown: [], open_share: {} });
  // A stored door model that is malformed is no door model, and never a failure.
  for (const broken of [{ ...stored.model!.door, connections: [] }, { ...stored.model!.door, model: { ...stored.model!.door!.model, doors: [{ peer: "elsewhere", open_per_h: 1, shut_per_h: 0 }] } },
    { model: null, connections: stored.model!.door!.connections }, { ...stored.model!.door, connections: [{ ...stored.model!.door!.connections[0], open_share: 7 }] }, "door", 3]) {
    const damaged = readStoredRoomRest({ room_key: "study", model: { ...JSON.parse(JSON.stringify(stored.model)), door: broken }, peer_references: {}, fitted_at: null })!;
    assert(damaged.model && damaged.door === null);
  }

  // The capture reads the newest humidity only for a home where a planned room uses a door, and survives its failure.
  const calls: string[] = [], row = { room_key: "study", model: JSON.parse(JSON.stringify(stored.model)), peer_references: {}, fitted_at: "2026-10-01T00:00:00Z" };
  const database = (rooms: unknown[], humidity: () => unknown) => ({ rpc: (name: string) => { calls.push(name);
    return Promise.resolve(name === "capture_energy_room_rest_models" ? { data: { rooms, names: {}, location: null, due: false }, error: null } : humidity() as { data: unknown; error: { message: string } | null }); } });
  const day = new Date(hour * 3_600_000).toISOString().slice(0, 10), mean = Array.from({ length: 24 }, (_, at) => at < 5 ? 40 + at : null);
  const captured = await captureStoredRoomRest(database([row], () => ({ data: [{ room_key: "study", day, mean_pct: mean }], error: null })), "home", "customer", ["study"]);
  assertEquals([calls, captured.humidity!.get("study")], [["capture_energy_room_rest_models", "capture_energy_room_humidity"], { hour: Math.round(Date.parse(`${day}T00:00:00Z`) / 3_600_000) + 4, pct: 44 }]);
  calls.length = 0;
  const plainRow = { ...row, model: { ...row.model, door: undefined } };
  assertEquals([(await captureStoredRoomRest(database([plainRow], () => { throw new Error("not asked"); }), "home", "customer", ["study"])).humidity, calls], [undefined, ["capture_energy_room_rest_models"]]);
  for (const failure of [() => ({ data: null, error: { message: "timeout" } }), () => { throw new Error("offline"); }]) {
    const survived = await captureStoredRoomRest(database([row], failure), "home", "customer", ["study"]);
    assert(survived.rooms.get("study")!.door && survived.humidity === undefined && !survived.unavailable);
  }
  assertEquals([...newestRoomHumidity([{ room_key: "a", day: "2026-12-02", mean_pct: [50, null, 0, 130] }, { room_key: "a", day: "2026-12-01", mean_pct: mean }, { room_key: 3 }, null]).entries()],
    [["a", { hour: Math.round(Date.UTC(2026, 11, 2) / 3_600_000), pct: 50 }]]);
  assertEquals(newestRoomHumidity("rows").size, 0);
});

Deno.test("two levels of humidity that change nothing in the heat are not a door: the room is fitted, shown and stored as before", () => {
  const { series } = plant(120, 0.03, 0.03), fit = fitRoomRestHistory(series, OPTIONS);
  assertEquals([fit.door_model, fit.doors, fit.door_notes], [null, [], [{ peer: "warm", used: false, reason: "no_gain" }]]);
  const plain = fitRoomRestHistory({ ...series, humidity_pct: undefined, humidity_max_pct: undefined, peer_humidity_pct: undefined }, OPTIONS);
  assertEquals(fit.model, plain.model);
  assertEquals(storedRoomRestFit(fit), storedRoomRestFit(plain));
  const { doors, ...view } = roomRestViewFromFit(fit, OPTIONS);
  assertEquals(view, roomRestViewFromFit(plain, OPTIONS));
  assertEquals(doors, [{ peer: "warm", used: false, reason: "no_gain" }]);
  // Too little shared humidity to find or test two levels: said so, and nothing else changes.
  const late = { ...series, humidity_pct: Float64Array.from(series.humidity_pct!, (value, t) => t < series.room_c.length - 30 ? NaN : value) };
  const short = fitRoomRestHistory(late, OPTIONS);
  assertEquals([short.door_model, short.door_notes, short.model], [null, [{ peer: "warm", used: false, reason: "too_little" }], plain.model]);
  // Only one of the two rooms measures humidity: there is no door to read and nothing to say.
  assertEquals(fitRoomRestHistory({ ...series, peer_humidity_pct: [null] }, OPTIONS).door_notes, []);
  assertEquals(roomDoors({ ...series, peer_humidity_pct: [null] }, ["warm"]), []);
});
