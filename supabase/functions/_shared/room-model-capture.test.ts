// Every room, model and reading below is SYNTHETIC; none is a measured household.
import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { createClient } from "@supabase/supabase-js";
import { cpuPlanningSource } from "../../../tests/planner-handler-cpu.fixture.ts";
import { prepareRoomModels, captureRoomPlanningState, type RoomDeviceMapping } from "./room-model-capture.ts";
import { prepareRoomBatch, prepareRoomServices } from "./rules-room-services.ts";
import type { DeviceModelBundle } from "./device-model-store.ts";
import { actionablePlanningWarnings } from "./planner/planning-warnings.ts";
import { connectedRoomReference } from "./room-rest-model/connected.ts";
import { connectedHeaterReference } from "./room-rest-model/connected-heater-plan.ts";
import type { RoomRestHeater, RoomRestModel } from "./room-rest-model/fit.ts";
import { readStoredHouseRest } from "./room-rest-model/house.ts";
import { holdingPowerKw, plannerRoomModel, restTemperature, steadyLiftCPerKw, stepRoomRest } from "./room-rest-model/forecast.ts";
import type { StoredRoomRest } from "./room-rest-model/planning.ts";
import type { RoomRestCapture } from "./room-rest-model/capture.ts";

const QUARTER = 900_000, HOUR = 3_600_000;

/** A room that loses heat outdoors and to an unmeasured place at 20 °C: it rests at 15 °C in 0 °C weather. */
const restModel = (overrides: Partial<RoomRestModel> = {}, heater: Partial<RoomRestHeater> = {}): RoomRestModel => {
  const model: RoomRestModel = { version: 2, peers: [], constant_c_per_h: 1.2, outdoor_per_h: 0.02, peers_per_h: [], unobserved_per_h: 0.06, sun: null,
    return_per_h: 0, heater: { c_per_kwh: 1.25, lag_h: 0, standard_error_c_per_kwh: null, measured_share: 1, heated_hours: 120, measured_kwh: 90,
      default_c_per_kwh: 1.25, rated_kw: 0.8, ...heater },
    fit: { from_hour: 480_000, to_hour: 489_000, hours: 8_800, downweighted_hours: 0, residual_c_per_h: 0.1, r2: 0.6 }, ...overrides };
  return { ...model, return_per_h: model.outdoor_per_h + model.unobserved_per_h + (model.outdoor_day_per_h ?? 0) * 0 + model.peers_per_h.reduce((sum, share) => sum + share, 0) };
};
const storedFit = (key: string, model: RoomRestModel | null, references: StoredRoomRest["peer_references"] = {}): StoredRoomRest =>
  ({ room_key: key, model, peer_references: references, fitted_at: "2026-02-01T06:00:00.000Z" });
const capture = (fits: StoredRoomRest[], extra: Partial<RoomRestCapture> = {}): RoomRestCapture =>
  ({ rooms: new Map(fits.map(fit => [fit.room_key, fit])), names: {}, location: null, due: false, unavailable: false, ...extra });

function syntheticCapture() {
  const snapshot = cpuPlanningSource(true).snapshot;
  const rooms = snapshot.thermal_zones!;
  const mappings: RoomDeviceMapping[] = rooms.map(room => ({ key: room.device_keys[0],
    control_type_override: "setpoint", room: { key: room.key, name: room.name } }));
  // Seven of the nine rooms have a stored fit, handed over in another order than the inventory's.
  const stored = capture(rooms.filter(room => room.model).map(room => storedFit(room.key, restModel())).reverse());
  const bundle: DeviceModelBundle = { rooms: [], pool: null, devices: [], revisions: { rooms: {}, pool: null } };
  snapshot.thermal_zones = [];
  return { snapshot, mappings, bundle, stored };
}

type Endpoints = Record<string, (body: Record<string, unknown>) => unknown>;
/** A database that answers only the named reads and fails on any other, so a new read cannot go unnoticed. */
function database(endpoints: Endpoints, calls: string[] = []) {
  return createClient("http://localhost:54321", "synthetic-service", { auth: { persistSession: false }, global: { fetch: (url, request) => {
    const endpoint = new URL(String(url)).pathname.split("/").at(-1)!;
    calls.push(endpoint);
    if (!endpoints[endpoint]) throw new Error(`Unexpected capture dependency ${endpoint}`);
    const answer = endpoints[endpoint](request?.body ? JSON.parse(String(request.body)) : {});
    return Promise.resolve(answer instanceof Response ? answer : Response.json(answer));
  } } });
}
const routine = (keys: string[], high = 21) => keys.map(key => ({ room_key: key, weekday_modes: Array(96).fill("high-temp"),
  weekend_modes: Array(96).fill("high-temp"), off_temperature_c: 16, low_temperature_c: 19, high_temperature_c: high }));
const latest = (keys: string[], capturedAt: string, temperature = 19, quartersAgo = 1) => keys.map(key => ({ room_key: key, room_temperature_c: temperature,
  start_ts: new Date(Math.floor(Date.parse(capturedAt) / QUARTER) * QUARTER - quartersAgo * QUARTER).toISOString() }));

Deno.test("room model assembly keeps inventory order and joins each room's stored fit by room identity", () => {
  const { snapshot, mappings, bundle, stored } = syntheticCapture();
  const before = structuredClone({ snapshot, mappings, bundle, fits: [...stored.rooms.values()] });
  const prepared = prepareRoomModels(snapshot, mappings, bundle, stored);
  assertEquals(prepared.rooms.map(room => room.key), mappings.map(mapping => mapping.room!.key));
  // The planner is handed the stored fit in its own form, with no coefficient changed on the way.
  assertEquals(prepared.rooms[0].model, plannerRoomModel(restModel()).model);
  assertEquals(prepared.rooms[0].model_source, { kind: "general", revision: "2026-02-01T06:00:00.000Z" });
  assertEquals(prepared.rooms[0].rated_power_w, 800);
  assertEquals(prepared.rooms[0].device_keys, [mappings[0].key]);
  // A room with no stored fit is still a room of the plan, and the note names it.
  const unfitted = prepared.rooms.at(-1)!;
  assertEquals([unfitted.model, unfitted.rated_power_w], [null, 800]);
  const notes = prepared.snapshot.planning_warnings!.filter(warning => warning.code === "room_model_pending");
  assertEquals(notes.map(note => note.scope), prepared.rooms.filter(room => !room.model).map(room => room.key));
  assert(notes[0].message.startsWith(`${prepared.rooms.find(room => !room.model)!.name}: `) && notes[0].consequence.includes("measured electricity"));
  assertEquals(actionablePlanningWarnings(notes), []);
  assertEquals({ snapshot, mappings, bundle, fits: [...stored.rooms.values()] }, before);
});

Deno.test("a room without a usable fit, and a home whose fits cannot be read, keep their rooms and measured electrical demand", () => {
  const { snapshot, mappings } = syntheticCapture();
  // Too short a history, a heater the fit says nothing about, and a heater with no effect: none can be planned from.
  const [short, silent, inert] = mappings.map(mapping => mapping.room!.key);
  const stored = capture([storedFit(short, null), storedFit(silent, restModel({ heater: null })), storedFit(inert, restModel({}, { c_per_kwh: 0 }))]);
  const prepared = prepareRoomModels(snapshot, mappings, null, stored);
  assertEquals(prepared.rooms.length, 9);
  assertEquals(prepared.rooms.every(room => room.model === null && room.rated_power_w === 800), true);
  assertEquals(prepared.snapshot.device_models, snapshot.device_models);
  assert(prepared.snapshot.planning_warnings!.find(warning => warning.scope === short)!.message.includes("still too short"));
  // The stored fits could not be read at all: one note for the home, not one per room.
  const unread = prepareRoomModels(snapshot, mappings, null, capture([], { unavailable: true }));
  assertEquals(unread.rooms.every(room => room.model === null), true);
  assertEquals(unread.snapshot.planning_warnings!.filter(warning => warning.code.startsWith("room_model")).map(warning => [warning.code, warning.scope]),
    [["room_models_unavailable", "rooms"]]);
});

Deno.test("capture reads current temperatures, routines and the last day, and fits or searches nothing", async () => {
  const { snapshot, mappings, bundle, stored } = syntheticCapture();
  const prepared = prepareRoomModels(snapshot, mappings, bundle, stored);
  const keys = prepared.rooms.map(room => room.key), calls: string[] = [];
  const db = database({
    get_energy_latest_room_temperatures: () => latest(keys, snapshot.captured_at),
    energy_optimisation_comfort_schedules: () => routine(keys),
    get_energy_room_planning_history: () => [],
  }, calls);
  const result = await captureRoomPlanningState(db, "synthetic-customer", "synthetic-home", prepared.snapshot, prepared.rooms, prepared.rest);
  // No model reads a connected room here, so nothing is read about one. The rooms' dew points are one
  // more small read; this database has no answer for it, which costs the plan nothing (below).
  assertEquals(calls.sort(), ["capture_energy_room_dew_points", "energy_optimisation_comfort_schedules", "get_energy_latest_room_temperatures", "get_energy_room_planning_history"]);
  assertEquals(result.planning_warnings!.filter(warning => /dew_point|vacation/.test(warning.code)), []);
  assertEquals(result.thermal_zones!.map(room => room.key), keys);
  assertEquals(Object.keys(result.room_targets!.members), keys);
  assertEquals(result.room_targets!.slots[0][keys[0]], {mode:'high-temp', target_c:21});
  assert(result.thermal_zones!.every(room => Number.isFinite(room.start_temperature_c)));
  assert(result.thermal_zones!.filter(room => room.model).every(room => room.temperature_observation?.mean_c === 19));
  assertEquals(result.thermal_zones!.every(room => room.target_c.every(value => value === 21)), true);
  const zone = result.thermal_zones![0];
  assertEquals(zone.model, prepared.rooms[0].model);
  // The unmeasured place this room exchanges heat with is at 20 °C in every quarter of the plan.
  assertEquals(zone.doorway_boundary_c!.length, snapshot.slots.length);
  for (const boundary of zone.doorway_boundary_c!) assertAlmostEquals(boundary, 20, 1e-9);
  // Neither the sun nor surroundings that follow the weather are in this fit: the room is given nothing.
  assertEquals(zone.passive_heat_c_per_h, snapshot.slots.map(() => 0));
  // The earlier learner's connected network is no longer captured.
  assertEquals([result.room_network_capture, result.room_network], [undefined, undefined]);
});

Deno.test("a vacation puts every room in Off mode for its quarters, in what is planned and in the floor the app is sent", async () => {
  const { snapshot, mappings, bundle, stored } = syntheticCapture();
  const prepared = prepareRoomModels(snapshot, mappings, bundle, stored);
  const keys = prepared.rooms.map(room => room.key), n = snapshot.slots.length;
  const db = database({
    get_energy_latest_room_temperatures: () => latest(keys, snapshot.captured_at),
    energy_optimisation_comfort_schedules: () => routine(keys),
    get_energy_room_planning_history: () => [],
    capture_energy_room_dew_points: () => [],
  });
  // It ends a day into the plan, part-way through a quarter.
  const end = new Date(Date.parse(snapshot.slots[96].start) + 5 * 60_000).toISOString();
  const run = (vacation: unknown) => captureRoomPlanningState(db, "synthetic-customer", "synthetic-home",
    { ...structuredClone(prepared.snapshot), vacation }, prepared.rooms, prepared.rest);
  const away = await run({ revision: 3, enabled: true, start: null, end });
  for (const key of keys) {
    const zone = away.thermal_zones!.find(room => room.key === key)!;
    // Off at the 16 °C Off temperature through the quarter the end falls in, the routine's Comfort after it.
    assertEquals(zone.target_c, Array.from({ length: n }, (_, i) => i <= 96 ? 16 : 21));
    assertEquals(zone.comfort_min_c, zone.target_c);
    assertEquals(away.room_targets!.slots.map(slot => slot[key]),
      Array.from({ length: n }, (_, i) => i <= 96 ? { mode: "off", target_c: 16 } : { mode: "high-temp", target_c: 21 }));
  }
  // Said once, naming the rooms. It is what the household asked for, so it is a routine note and not a warning.
  const notes = away.planning_warnings!.filter(warning => warning.code.startsWith("vacation"));
  assertEquals(notes.map(note => [note.code, note.scope]), [["vacation_mode", "home"]]);
  assert(notes[0].message.startsWith("Vacation mode until "), notes[0].message);
  for (const room of prepared.rooms) assert(notes[0].message.includes(room.name), notes[0].message);
  assertEquals(actionablePlanningWarnings(notes), []);
  // A room on vacation is still planned from its model: it is a room with a lower target, not a room left out.
  const services = prepareRoomServices(away);
  assertEquals(Object.keys(services.temperature).sort(), [...keys].sort());

  // Switched off, set for later than the plan covers, or never set: the routine alone, and nothing said.
  for (const vacation of [undefined, { revision: 4, enabled: false, start: null, end }, { revision: 5, enabled: true, start: "2099-01-01T00:00:00Z", end: null }]) {
    const home = await run(vacation);
    assert(home.thermal_zones!.every(room => room.target_c.every(value => value === 21)));
    assertEquals(home.planning_warnings!.filter(warning => warning.code.startsWith("vacation")), []);
  }
  // A record that cannot be read is no vacation. The plan is made, every room is in it, and the plan says what was wrong.
  const broken = await run({ revision: 6, enabled: true, start: end, end: snapshot.slots[0].start });
  assertEquals(broken.thermal_zones!.map(room => room.key), keys);
  assert(broken.thermal_zones!.every(room => room.target_c.every(value => value === 21)));
  const problem = broken.planning_warnings!.find(warning => warning.code === "vacation_unreadable")!;
  assert(problem.message.includes("ends before it starts"), problem.message);
  assertEquals(actionablePlanningWarnings(broken.planning_warnings!).some(warning => warning.code === "vacation_unreadable"), true);
});

Deno.test("a ticked room that measures humidity is held above its dew point; a room that does not, or whose humidity is missing, keeps its Off temperature", async () => {
  const { snapshot, mappings, bundle, stored } = syntheticCapture();
  const prepared = prepareRoomModels(snapshot, mappings, bundle, stored);
  const keys = prepared.rooms.map(room => room.key), [damp, stale, never, cleared] = keys;
  const name = (key: string) => prepared.rooms.find(room => room.key === key)!.name;
  const hour = Math.floor(Date.parse(snapshot.captured_at) / HOUR);
  // Every room is in Off mode all day, at a 12 °C Off temperature; all but one have the box ticked.
  const schedules = keys.map(key => ({ room_key: key, weekday_modes: Array(96).fill("off"), weekend_modes: Array(96).fill("off"),
    off_temperature_c: 12, low_temperature_c: 18, high_temperature_c: 21, off_above_dew_point: key !== cleared }));
  // 20 °C at 60 % is a dew point of 12.0 °C, so 17.0 °C is held.
  const day = Array.from({ length: 24 }, (_, i) => [hour - 23 + i, 20, 60]);
  const dewPoints = () => [
    { room_key: damp, measured: true, hours: day },
    { room_key: stale, measured: true, hours: [] },
    { room_key: never, measured: false, hours: [] },
    { room_key: cleared, measured: true, hours: day },
  ];
  const asked: Record<string, unknown>[] = [];
  const run = (answer: (body: Record<string, unknown>) => unknown) => captureRoomPlanningState(database({
    get_energy_latest_room_temperatures: () => latest(keys, snapshot.captured_at),
    energy_optimisation_comfort_schedules: () => schedules,
    get_energy_room_planning_history: () => [],
    capture_energy_room_dew_points: body => { asked.push(body); return answer(body); },
  }), "synthetic-customer", "synthetic-home", structuredClone(prepared.snapshot), prepared.rooms, prepared.rest);
  const result = await run(dewPoints);
  assertEquals(asked[0], { p_home_id: "synthetic-home", p_customer_id: "synthetic-customer", p_room_keys: keys });
  const held = (key: string) => [...new Set(result.thermal_zones!.find(room => room.key === key)!.target_c)];
  assertEquals(held(damp), [17]);
  assertEquals([held(stale), held(never), held(cleared)], [[12], [12], [12]]);
  // The floor the app holds is the same figure.
  assertEquals(result.room_targets!.slots[0][damp], { mode: "off", target_c: 17 });
  assertEquals(result.room_targets!.slots[0][cleared], { mode: "off", target_c: 12 });
  // Humidity that has stopped arriving is said, naming the room. A room held above its dew point is what was asked for.
  const notes = result.planning_warnings!.filter(warning => warning.code.startsWith("room_dew_point"));
  assertEquals(notes.map(note => [note.code, note.scope]), [["room_dew_point_missing", stale]]);
  assert(notes[0].message.startsWith(`${name(stale)}: `), notes[0].message);
  assertEquals(actionablePlanningWarnings(notes).map(note => note.code), ["room_dew_point_missing"]);

  // Dew points that cannot be read cost the plan nothing: every room is planned at its Off temperature, and the plan names the rooms.
  for (const failing of [() => new Response("database unavailable", { status: 500 }), () => { throw new Error("connection lost"); }]) {
    const without = await run(failing);
    assertEquals(without.thermal_zones!.map(room => room.key), keys);
    assert(without.thermal_zones!.every(room => room.target_c.every(value => value === 12)));
    const unavailable = without.planning_warnings!.filter(warning => warning.code.startsWith("room_dew_point"));
    assertEquals(unavailable.map(warning => warning.code), ["room_dew_point_unavailable"]);
    for (const key of [damp, stale, never]) assert(unavailable[0].consequence.includes(name(key)), unavailable[0].consequence);
  }
});

Deno.test("the planner schedules a room from its stored fit, and a room without one from its measured electricity", async () => {
  const { snapshot, mappings, bundle, stored } = syntheticCapture();
  snapshot.slots = snapshot.slots.slice(0, 8);
  snapshot.outdoor_temperature_c = snapshot.slots.map(() => 0);
  snapshot.house_temperature_c = undefined;
  const [fitted, unfitted] = [mappings[0], mappings.at(-1)!];
  snapshot.device_models = snapshot.device_models.filter(device => [fitted.key, unfitted.key].includes(device.key));
  for (const device of snapshot.device_models) device.forecast_w_by_slot = snapshot.slots.map(() => 200);
  const prepared = prepareRoomModels(snapshot, [fitted, unfitted], bundle, stored);
  const keys = prepared.rooms.map(room => room.key), model = restModel();
  const db = database({
    get_energy_latest_room_temperatures: () => latest(keys, snapshot.captured_at, 15),
    energy_optimisation_comfort_schedules: () => routine(keys, 17).map(row => ({ ...row, off_temperature_c: 10, low_temperature_c: 12 })),
    get_energy_room_planning_history: body => (body.p_room_keys as string[]).map(key => ({ room_key: key, temperature_starts: [], heater_quarters: [], outdoor_quarters: [] })),
  });
  const result = await captureRoomPlanningState(db, "synthetic-customer", "synthetic-home", prepared.snapshot, prepared.rooms, prepared.rest);
  // At its resting temperature with the heater off the room stays where it is.
  assertAlmostEquals(result.thermal_zones![0].start_temperature_c!, restTemperature(model, 0, [])!, 1e-6);
  const services = prepareRoomServices(result);
  const key = fitted.room!.key, planned = services.temperature[key], watts = services.room_power[key];
  assert(planned.every(value => typeof value === "number" && Number.isFinite(value)), "the fitted room has a planned temperature in every quarter");
  // The plan's own temperatures are the model's: step the model with the planned power and compare.
  let state = { temperature_c: result.thermal_zones![0].start_temperature_c!, delayed_kw: 0 };
  for (let i = 0; i < 8; i++) {
    state = stepRoomRest(model, state, { outdoor_c: 0, peer_c: [], heater_kw: watts[i] / 1000 }, 0.25);
    assertAlmostEquals(planned[i]!, state.temperature_c, 1e-6);
  }
  assert(watts.some(value => value > 0), "a 17 °C target above a 15 °C rest needs heating");
  // The room without a fit keeps its comfort instructions and its measured demand, and no temperature is invented for it.
  const other = unfitted.room!.key;
  assertEquals([services.temperature[other], services.power[unfitted.key]], [Array(8).fill(null), Array(8).fill(200)]);
});

Deno.test("a connected room's forecast forms the temperature the room exchanges heat with, and notes name the rooms", async () => {
  const { snapshot, mappings, bundle } = syntheticCapture();
  snapshot.slots = snapshot.slots.slice(0, 96);
  const mapping = mappings[0], key = mapping.room!.key;
  snapshot.device_models = snapshot.device_models.filter(device => device.key === mapping.key);
  snapshot.device_models[0].forecast_w_by_slot = snapshot.slots.map(() => 200);
  const at = Date.parse(snapshot.captured_at);
  // 80 days of a connected room that follows the weather and the clock: 18 °C at 0 °C outdoors, warmer by day.
  const hours = 80 * 24, start = Math.floor(at / HOUR) - hours;
  const outdoor = Float64Array.from({ length: hours }, (_, t) => 2 + 6 * Math.sin(t / 97) + 3 * Math.sin((t % 24) / 24 * 2 * Math.PI));
  const room = Float64Array.from({ length: hours }, (_, t) => 18 + 0.15 * outdoor[t] + 0.8 * Math.sin(((start + t) % 24) / 24 * 2 * Math.PI));
  const reference = connectedRoomReference({ start_hour: start, room_c: room, outdoor_c: outdoor })!;
  assertEquals(reference.method, "reference");
  const model = restModel({ peers: ["library", "store"], peers_per_h: [0.04, 0] });
  const compiled = plannerRoomModel(model);
  const run = async (stored: RoomRestCapture, probes: unknown[] | Response, outdoorC = 4, peerRoomTemperature?: number) => {
    const source = structuredClone(snapshot);
    source.outdoor_temperature_c = source.slots.map(() => outdoorC);
    const prepared = prepareRoomModels(source, [mapping], bundle, stored), calls: string[] = [];
    const db = database({
      get_energy_latest_room_temperatures: () => [...latest([key], source.captured_at, 19), ...(peerRoomTemperature === undefined ? [] : latest(["library"], source.captured_at, peerRoomTemperature))],
      energy_optimisation_comfort_schedules: () => routine([key]),
      get_energy_room_planning_history: () => [],
      get_energy_doorway_probes: body => { assertEquals([body.p_room_keys, body.p_from], [[key], null]); return probes; },
    }, calls);
    const result = await captureRoomPlanningState(db, "synthetic-customer", "synthetic-home", prepared.snapshot, prepared.rooms, prepared.rest);
    return { snapshot:result, zone: result.thermal_zones![0], warnings: (result.planning_warnings ?? []).filter(warning => warning.scope === key), calls };
  };
  const fit = (references: StoredRoomRest["peer_references"]) => capture([storedFit(key, model, references)], { names: { library: "Library", store: "Unheated store" } });
  const reading = (c: number) => [{ room_key: key, other_key: "library", room_source: "a", other_source: "b", quarters: [[at - QUARTER, c]] }];

  // The connected room's own latest reading is read, once, and its forecast follows its reference from there.
  const followed = await run(fit({ library: reference, store: null }), reading(21));
  assertEquals(followed.calls.filter(call => call === "get_energy_doorway_probes").length, 1);
  const boundary = followed.zone.doorway_boundary_c!;
  assertEquals(boundary.length, 96);
  // Now: the reading itself. A day ahead: the reference, the present difference from it having faded.
  assertAlmostEquals(boundary[0], compiled.boundary_c([21, 0])!, 0.05);
  const peerAhead = (boundary[95] * 0.10 - 1.2) / 0.04;
  assert(Math.abs(peerAhead - 18.6) < 1.2, `a day ahead the connected room is near its reference, not held at 21: ${peerAhead}`);
  assert(followed.zone.model, "the room is planned from its model");
  assertEquals(followed.warnings.filter(warning => warning.code.startsWith("room_connected")), []);
  assertEquals(followed.snapshot.room_network, undefined, "current connected room-rest planning does not revive the retired response network");
  assertEquals(followed.snapshot.room_network_capture, undefined);
  const controlled = prepareRoomServices(followed.snapshot);
  assert(controlled.control_targets?.[key],"current connected room-rest planning publishes a finite control goal");
  assertEquals(controlled.control_targets![key].length,96);
  assert(controlled.control_targets![key].every((goal,i)=>goal>=followed.snapshot.room_targets!.slots[i][key].target_c));

  // No reading of its own thermometer: the connected room's room temperature stands in; with neither, its reference alone.
  const fromRoom = await run(fit({ library: reference, store: null }), [], 4, 22);
  assertAlmostEquals(fromRoom.zone.doorway_boundary_c![0], compiled.boundary_c([22, 0])!, 0.05);
  const alone = await run(fit({ library: reference, store: null }), new Response("unavailable", { status: 503 }));
  assert(alone.zone.model && Math.abs((alone.zone.doorway_boundary_c![0] * 0.10 - 1.2) / 0.04 - 18.6) < 1.5);

  // A room that is held keeps its present temperature through the plan.
  const held = await run(fit({ library: { ...reference, method: "hold" }, store: null }), reading(25.5));
  for (const value of held.zone.doorway_boundary_c!) assertAlmostEquals(value, compiled.boundary_c([25.5, 0])!, 1e-9);

  // Colder than anything in the connected room's history: continued with the cold, and the note names both rooms.
  const cold = await run(fit({ library: reference, store: null }), reading(18), -25);
  const [note] = cold.warnings.filter(warning => warning.code === "room_connected_colder");
  assert(note.message.includes("Library") && note.message.startsWith(`${key}: `) && note.message.includes("°C outdoors"), note.message);
  assertEquals(actionablePlanningWarnings([note]), []);
  assert(cold.zone.model);

  // Nothing at all is known about the connected room: the room is planned on its measured electricity, and says why.
  const unknown = await run(fit({ store: null }), []);
  assertEquals([unknown.zone.model, unknown.zone.doorway_boundary_c], [null, undefined]);
  const [missing] = unknown.warnings.filter(warning => warning.code === "room_connected_unknown");
  assert(missing.message.includes("Library") && missing.consequence.includes("measured electricity"), missing.message);
  // The connected room with no share in the model is never needed, known or not.
  assert(!unknown.warnings.some(warning => warning.message.includes("Unheated store")));

  // A room whose model uses the door to the connected room: 0.08 per hour with the door open, 0.01 shut, 0.04 when not known.
  const doorModel: RoomRestModel = { ...model, doors: [{ peer: "library", open_per_h: 0.08, shut_per_h: 0.01 }] };
  const door = { model: doorModel, connections: [{ peer: "library", split_c: -2, open_above: true, open_share: 0.8, shuts_per_h: 0.01, opens_per_h: 0.04 }] };
  const doored = (humidity?: RoomRestCapture["humidity"]) => capture([{ ...storedFit(key, model, { library: reference, store: null }), door }],
    { names: { library: "Library" }, ...(humidity ? { humidity } : {}) });
  const hour = Math.floor(at / HOUR), exchange = (zone: { model?: { house_coupling_per_h?: number } | null }) => zone.model!.house_coupling_per_h! - 0.06;
  // Both rooms at 19 and 21 °C with the same share of water in the air: the dew points are close, so the door is open.
  const open = await run(doored(new Map([[key, { hour: hour - 1, pct: 50 }], ["library", { hour: hour - 1, pct: 46 }]])), reading(21));
  assert(exchange(open.zone) > 0.06 && exchange(open.zone) < 0.08, `open now, drifting to its usual state over the day: ${exchange(open.zone)}`);
  assertEquals(open.warnings.filter(warning => warning.code === "room_door_unknown"), []);
  // The connected room's air much damper: the door is shut, and the plan counts on less from it.
  const shut = await run(doored(new Map([[key, { hour: hour - 1, pct: 30 }], ["library", { hour: hour - 1, pct: 60 }]])), reading(21));
  assert(exchange(shut.zone) > 0.01 && exchange(shut.zone) < 0.04, `shut now: ${exchange(shut.zone)}`);
  // Humidity missing for either room, or not read at all: planned exactly as before humidity was used, with a note naming the room and the door.
  for (const missingHumidity of [undefined, new Map([[key, { hour: hour - 1, pct: 50 }]])]) {
    const before = await run(doored(missingHumidity), reading(21));
    assertEquals(before.zone, followed.zone);
    const [doorNote] = before.warnings.filter(warning => warning.code === "room_door_unknown");
    assert(doorNote.message.startsWith(`${key}: `) && doorNote.message.includes("Library") && doorNote.consequence.includes("before humidity was used"), doorNote.message);
  }
});

Deno.test("a room whose model is given a connected room's heater is planned with that heater running as it usually does, and without it until that is known", async () => {
  const { snapshot, mappings, bundle } = syntheticCapture();
  snapshot.slots = snapshot.slots.slice(0, 96);
  const mapping = mappings[0], key = mapping.room!.key;
  snapshot.device_models = snapshot.device_models.filter(device => device.key === mapping.key);
  snapshot.device_models[0].forecast_w_by_slot = snapshot.slots.map(() => 200);
  snapshot.outdoor_temperature_c = snapshot.slots.map(() => 3);
  const at = Date.parse(snapshot.captured_at), hours = 60 * 24, start = Math.floor(at / HOUR) - hours;
  // 60 days of the heat pump in the connected room: off from 23:00 to 04:00 UTC, running otherwise.
  const outdoor = Float64Array.from({ length: hours }, (_, t) => 3 + 4 * Math.sin(t / 97));
  const running = connectedHeaterReference({ start_hour: start, outdoor_c: outdoor, drive: Float64Array.from({ length: hours }, (_, t) => (start + t) % 24 >= 23 || (start + t) % 24 < 4 ? 0 : 1) })!;
  const library = connectedRoomReference({ start_hour: start, room_c: Float64Array.from(outdoor, value => 20 + 0.1 * value), outdoor_c: outdoor })!;
  // Without the heat pump as an input the room is fitted as hardly losing heat; with it, as losing it five times as fast.
  const own = restModel({ peers: ["library"], peers_per_h: [0.004], outdoor_per_h: 0, unobserved_per_h: 0.01, constant_c_per_h: 0.2 });
  const given = { ...restModel({ peers: ["library"], peers_per_h: [0.02], outdoor_per_h: 0.03, unobserved_per_h: 0.05, constant_c_per_h: 0.9 }),
    connected_heaters: [{ peer: "library", form: "runs" as const, c_per_h_running: 0.5 }] };
  const stored = (table: typeof running | null): StoredRoomRest => ({ ...storedFit(key, own, { library }), connected: { model: given, heaters: [{ peer: "library", form: "runs", running: table }] } });
  const run = async (fit: StoredRoomRest) => {
    const source = structuredClone(snapshot), prepared = prepareRoomModels(source, [mapping], bundle, capture([fit], { names: { library: "Library" } }));
    const db = database({ get_energy_latest_room_temperatures: () => latest([key], source.captured_at, 19), energy_optimisation_comfort_schedules: () => routine([key]),
      get_energy_room_planning_history: () => [], get_energy_doorway_probes: () => [{ room_key: key, other_key: "library", room_source: "a", other_source: "b", quarters: [[at - QUARTER, 20.5]] }] });
    const result = await captureRoomPlanningState(db, "synthetic-customer", "synthetic-home", prepared.snapshot, prepared.rooms, prepared.rest);
    return { zone: result.thermal_zones![0], notes: (result.planning_warnings ?? []).filter(warning => warning.scope === key && warning.code.startsWith("room_connected_heater")) };
  };
  const before = await run(storedFit(key, own, { library })), planned = await run(stored(running));
  // The plan's model is the one given the heat pump, and what the room is given follows the heat pump's day.
  assertEquals(planned.zone.model!.cooling_constant_per_h, 0.03);
  assertAlmostEquals(planned.zone.model!.house_coupling_per_h, 0.07, 1e-12);
  const extra = planned.zone.passive_heat_c_per_h!.map((value, i) => value - before.zone.passive_heat_c_per_h![i]);
  const slotAt = (hourOfDay: number) => snapshot.slots.findIndex(slot => new Date(slot.start).getUTCHours() === hourOfDay && new Date(slot.start).getUTCMinutes() === 30);
  assertAlmostEquals(extra[slotAt(14)], 0.5, 0.02);
  assertAlmostEquals(extra[slotAt(1)], 0, 0.02);
  // That is the ordinary case and raises nothing.
  assertEquals(planned.notes, []);
  // How the heat pump usually runs is not stored: the room is planned exactly as before, and the plan says so, naming both rooms.
  const waiting = await run(stored(null));
  assertEquals(waiting.zone, before.zone);
  assertEquals(waiting.notes.map(entry => entry.code), ["room_connected_heater_unknown"]);
  assert(waiting.notes[0].message.includes("Library") && waiting.notes[0].consequence.includes("before connected rooms' heaters were used"));
  assertEquals(before.notes, []);
});

Deno.test("a connected room in Off mode is held at its reading and its heater counts for what holds its own room, in a vacation or by its own routine; elsewhere nothing changes", async () => {
  const { snapshot, mappings, bundle } = syntheticCapture();
  snapshot.slots = snapshot.slots.slice(0, 192);
  // Two planned rooms; the first is connected to the second and to a passage that has no heater of ours.
  const [mapping, neighbour] = mappings, key = mapping.room!.key, next = neighbour.room!.key;
  snapshot.device_models = snapshot.device_models.filter(device => device.key === mapping.key || device.key === neighbour.key);
  for (const device of snapshot.device_models) device.forecast_w_by_slot = snapshot.slots.map(() => 200);
  snapshot.outdoor_temperature_c = snapshot.slots.map(() => -2);
  const at = Date.parse(snapshot.captured_at), hours = 80 * 24, start = Math.floor(at / HOUR) - hours, n = snapshot.slots.length;
  // 80 days of a heated house: both connected rooms near 20 °C, and the neighbour's heat pump running by day.
  const outdoor = Float64Array.from({ length: hours }, (_, t) => 1 + 5 * Math.sin(t / 97) + 2 * Math.sin((t % 24) / 24 * 2 * Math.PI));
  const heated = { ...connectedRoomReference({ start_hour: start, room_c: Float64Array.from(outdoor, value => 20 + 0.1 * value), outdoor_c: outdoor })!, method: "reference" as const };
  const running = connectedHeaterReference({ start_hour: start, outdoor_c: outdoor, drive: Float64Array.from({ length: hours }, (_, t) => (start + t) % 24 >= 23 || (start + t) % 24 < 4 ? 0 : 1) })!;
  const own = restModel({ peers: [next, "passage"], peers_per_h: [0.03, 0.02] });
  const given = { ...restModel({ peers: [next, "passage"], peers_per_h: [0.03, 0.02] }), connected_heaters: [{ peer: next, form: "runs" as const, c_per_h_running: 0.5 }] };
  const fits = [{ ...storedFit(key, own, { [next]: heated, passage: heated }), connected: { model: given, heaters: [{ peer: next, form: "runs" as const, running }] } }, storedFit(next, restModel())];
  const compiled = plannerRoomModel(given);
  const run = async (options: { vacation?: unknown; neighbourOff?: boolean; passage?: number | null; neighbourC?: number | null; neighbourFit?: boolean; neighbourRoutine?: boolean } = {}) => {
    const source = structuredClone(snapshot), prepared = prepareRoomModels(source, [mapping, neighbour], bundle,
      capture(options.neighbourFit === false ? fits.slice(0, 1) : fits, { names: { passage: "Unheated passage" } }));
    const neighbourC = options.neighbourC === undefined ? 7 : options.neighbourC;
    const passage = options.passage === undefined ? 6 : options.passage;
    const db = database({
      // The house has cooled: 11 °C in the planned room, 7 °C in its neighbour, 6 °C in the passage.
      get_energy_latest_room_temperatures: () => [...latest([key], source.captured_at, 11), ...(neighbourC === null ? [] : latest([next], source.captured_at, neighbourC))],
      energy_optimisation_comfort_schedules: () => routine(options.neighbourRoutine === false ? [key] : [key, next]).map(row => row.room_key === next && options.neighbourOff
        ? { ...row, weekday_modes: Array(96).fill("off"), weekend_modes: Array(96).fill("off") } : row),
      get_energy_room_planning_history: () => [], capture_energy_room_dew_points: () => [],
      get_energy_doorway_probes: () => passage === null ? [] : [{ room_key: key, other_key: "passage", room_source: "a", other_source: "b", quarters: [[at - QUARTER, passage]] }],
    });
    const result = await captureRoomPlanningState(db, "synthetic-customer", "synthetic-home",
      { ...structuredClone(prepared.snapshot), ...(options.vacation ? { vacation: options.vacation } : {}) }, prepared.rooms, prepared.rest);
    const zone = result.thermal_zones!.find(room => room.key === key)!;
    return { zone, boundary: zone.doorway_boundary_c!, given: zone.passive_heat_c_per_h!, notes: (result.planning_warnings ?? []).filter(warning => warning.scope === key && warning.code.startsWith("room_connected")) };
  };
  const home = await run();
  // At home the connected rooms are taken back to their heated history within the day, and the neighbour's heat pump warms the room.
  assert(home.boundary[n - 1] > compiled.boundary_c([18, 18])!, `at home a cold neighbour is taken back to its history: ${home.boundary[n - 1]}`);
  const noon = snapshot.slots.findIndex(slot => new Date(slot.start).getUTCHours() === 12);
  assertAlmostEquals(home.given[noon], 0.5, 0.02);
  // A vacation switched off, or set for later than the plan covers, is the same plan input, number for number.
  for (const vacation of [{ revision: 1, enabled: false, start: null, end: null }, { revision: 2, enabled: true, start: "2099-01-01T00:00:00Z", end: null }]) {
    assertEquals((await run({ vacation })).zone, home.zone);
  }

  // A vacation over the whole plan: both connected rooms held where they are, the passage included. The neighbour's heat
  // pump counts for what it needs to hold the neighbour at its own Off temperature, 16 °C, from the neighbour's own
  // model: the continuous power that holds 16 °C at −2 °C outdoors, as a share of its rated power. The neighbour is at
  // 7 °C, so its heat pump runs flat out at first; that surge is not counted, only the holding share, from the first quarter.
  const away = await run({ vacation: { revision: 3, enabled: true, start: null, end: null } });
  for (const value of away.boundary) assertAlmostEquals(value, compiled.boundary_c([7, 6])!, 1e-9);
  // Its rated power is stated twice, by its device and by its fit (0.8 kW); the share is of the larger.
  const ratedKw = Math.max(0.8, snapshot.device_models.find(device => device.key === neighbour.key)!.active_power_w! / 1000);
  const share = holdingPowerKw(restModel(), 16, -2, [])! / ratedKw;
  assert(share > 0.02 && share < 0.5, `a part of the time, far from how it usually runs: ${share}`);
  for (const value of away.given) assertAlmostEquals(value, 0.5 * share, 1e-9);
  assertEquals(away.notes, []);
  assert(away.zone.model, "the room is planned from its model");
  // A neighbour warmer than its Off temperature needs nothing until it has cooled to it, and never more than holding after.
  const warm = await run({ vacation: { revision: 3, enabled: true, start: null, end: null }, neighbourC: 19 });
  assertEquals(warm.given.slice(0, 8), Array(8).fill(0));
  assertAlmostEquals(warm.given[n - 1], 0.5 * share, 1e-9);
  assert(warm.given.every((value, i) => value <= 0.5 * share + 1e-12 && (i === 0 || value >= warm.given[i - 1] - 1e-12)), "nothing, then rising to the holding share and no further");
  assertEquals(warm.notes, []);
  // What the neighbour's heat pump needs cannot be worked out: the neighbour has no reading, no stored fit, or no Comfort
  // routine. Its heat pump then counts for nothing, as before; the room is still planned, and the plan says so, naming both rooms.
  for (const missing of [{ neighbourC: null }, { neighbourFit: false }, { neighbourRoutine: false }]) {
    const unknown = await run({ vacation: { revision: 3, enabled: true, start: null, end: null }, ...missing });
    assert(unknown.zone.model, "the room is planned from its model");
    assertEquals(unknown.given, unknown.given.map(() => 0));
    const noted = unknown.notes.filter(note => note.code === "room_connected_heater_off_unknown");
    assertEquals(noted.length, 1);
    assert(noted[0].message.startsWith(`${mapping.room!.name}: `) && noted[0].message.includes(neighbour.room!.name) && noted[0].consequence.includes(neighbour.room!.name), noted[0].message);
    assertEquals(actionablePlanningWarnings(noted).length, 1);
  }

  // A vacation that ends a day into the plan: held through the quarter the end falls in, and after it exactly what a home with no vacation is given.
  const end = new Date(Date.parse(snapshot.slots[96].start) + 5 * 60_000).toISOString();
  const back = await run({ vacation: { revision: 4, enabled: true, start: null, end } });
  for (let i = 0; i <= 96; i++) { assertAlmostEquals(back.boundary[i], compiled.boundary_c([7, 6])!, 1e-9); assertAlmostEquals(back.given[i], 0.5 * share, 1e-9); }
  assertEquals([back.boundary.slice(97), back.given.slice(97)], [home.boundary.slice(97), home.given.slice(97)]);

  // No vacation, the neighbour in Off mode by its own routine: it is held and its heat pump counts for its holding share. The passage, which has no routine, is forecast as ever.
  const off = await run({ neighbourOff: true });
  for (const value of off.given) assertAlmostEquals(value, 0.5 * share, 1e-9);
  const passageAlone = (boundary: number[], i: number, neighbourC: number) => (boundary[i] * (0.02 + 0.06 + 0.03 + 0.02) - 1.2 - 0.03 * neighbourC) / 0.02;
  for (const i of [0, 95, n - 1]) {
    const neighbourAtHome = (home.boundary[i] * 0.13 - 1.2 - 0.02 * passageAlone(off.boundary, i, 7)) / 0.03;
    assert(i === 0 || neighbourAtHome > 7.5, `left to its history the neighbour warms: ${neighbourAtHome}`);
    assert(off.boundary[i] <= home.boundary[i] + 1e-9);
  }
  assert(passageAlone(off.boundary, n - 1, 7) > 18, "the passage is not in Off mode outside a vacation");

  // The passage has no reading during a vacation: it cannot be held, so it is forecast as before, the room is still planned, and the plan says so by name.
  const unread = await run({ vacation: { revision: 5, enabled: true, start: null, end: null }, passage: null });
  assert(unread.zone.model, "a missing reading does not take the room out of the plan");
  assertEquals(unread.given, away.given);
  assertEquals(unread.notes.map(note => note.code), ["room_connected_off_unread"]);
  assert(unread.notes[0].message.startsWith(`${mapping.room!.name}: `) && unread.notes[0].message.includes("Unheated passage") && unread.notes[0].consequence.includes("Unheated passage"), unread.notes[0].message);
  assert(passageAlone(unread.boundary, n - 1, 7) > 18, "with no reading the passage keeps its reference");
  assertEquals(actionablePlanningWarnings(unread.notes).length, 1);
});

Deno.test("a room is planned after the room whose heater warms it, with that heater's planned running, however the work is divided", async () => {
  const { snapshot, mappings, bundle } = syntheticCapture();
  snapshot.slots = snapshot.slots.slice(0, 96);
  // The warmed room comes first in the inventory; its neighbour's heater warms it while it runs.
  const [mapping, neighbour, apart] = mappings, key = mapping.room!.key, next = neighbour.room!.key;
  const used = [mapping, neighbour, apart];
  snapshot.device_models = snapshot.device_models.filter(device => used.some(item => item.key === device.key));
  for (const device of snapshot.device_models) device.forecast_w_by_slot = snapshot.slots.map(() => 200);
  snapshot.outdoor_temperature_c = snapshot.slots.map(() => -2);
  snapshot.house_temperature_c = undefined;
  const cold = { constant_c_per_h: 0.6 }, own = restModel({ ...cold, peers: [next], peers_per_h: [0.03] });
  const given = { ...own, connected_heaters: [{ peer: next, form: "runs" as const, c_per_h_running: 0.5 }] };
  const running = { version: 1 as const, outdoor_from_c: -10, outdoor_step_c: 1.5, drive_m: Array.from({ length: 24 }, () => Array(12).fill(100)), mean_m: 100, hours: 900 };
  const run = async (neighbourFit: boolean) => {
    const fits = [{ ...storedFit(key, own), connected: { model: given, heaters: [{ peer: next, form: "runs" as const, running }] } },
      ...(neighbourFit ? [storedFit(next, restModel({ constant_c_per_h: 0.8 }))] : []), storedFit(apart.room!.key, restModel())];
    const prepared = prepareRoomModels(structuredClone(snapshot), used, bundle, capture(fits)), keys = prepared.rooms.map(room => room.key);
    const db = database({
      get_energy_latest_room_temperatures: () => latest(keys, snapshot.captured_at, 16.2),
      energy_optimisation_comfort_schedules: () => routine(keys, 20).map(row => ({ ...row, weekday_modes: Array(96).fill("off"), weekend_modes: Array(96).fill("off") })),
      get_energy_room_planning_history: () => [], capture_energy_room_dew_points: () => [], get_energy_doorway_probes: () => [],
    });
    return await captureRoomPlanningState(db, "synthetic-customer", "synthetic-home", prepared.snapshot, prepared.rooms, prepared.rest);
  };
  const result = await run(true), zones = result.thermal_zones!, room = zones.find(zone => zone.key === key)!, n = snapshot.slots.length;
  assertEquals(zones.map(zone => zone.key), [next, key, apart.room!.key]);
  const [shared] = room.shared_heat!;
  // What the capture counted is on the heater's own account: with no sun, it is all the room is given.
  for (let i = 0; i < n; i++) assertAlmostEquals(shared.counted_c_per_h[i], room.passive_heat_c_per_h![i], 1e-5);
  assertAlmostEquals(shared.boundary_per_c, plannerRoomModel(given).boundary_c([1])! - plannerRoomModel(given).boundary_c([0])!, 1e-12);

  const services = prepareRoomServices(structuredClone(result)), power = services.room_power[next], warm = services.temperature[next] as number[];
  assert(power.some(watts => watts > 50), `the neighbour's heater runs: ${power.map(Math.round)}`);
  // The plan's temperatures are the room model's with the neighbour as planned: step it and compare.
  let state = { temperature_c: room.start_temperature_c!, delayed_kw: 0 }, most = 0, i = 0;
  const share = power.map(() => 0);
  while (i < n) { if (!(power[i] > 50)) { i++; continue; } let end = i; most = 0; while (end < n && power[end] > 50) most = Math.max(most, power[end++]); for (; i < end; i++) share[i] = power[i] / most; }
  for (i = 0; i < n; i++) {
    const beside = (warm[i] + (i ? warm[i - 1] : zones[0].start_temperature_c!)) / 2;
    state = stepRoomRest(given, state, { outdoor_c: -2, peer_c: [beside], sun_c_per_h: 0.5 * share[i], heater_kw: services.room_power[key][i] / 1000 }, 0.25);
    // Within a quarter the plan may heat for only a part of it, which the step spreads over the whole.
    assertAlmostEquals(services.temperature[key][i]!, state.temperature_c, 2e-3);
  }
  // With the capture's count alone the same room is planned with more electricity of its own.
  const total = (values: number[]) => values.reduce((sum, watts) => sum + watts, 0);
  const alone = structuredClone(result); for (const zone of alone.thermal_zones!) delete zone.shared_heat;
  const before = prepareRoomServices(alone);
  assertEquals(before.room_power[next], power);
  assertEquals(before.room_power[apart.room!.key], services.room_power[apart.room!.key]);
  assert(total(services.room_power[key]) < total(before.room_power[key]), `${total(services.room_power[key])} W against ${total(before.room_power[key])} W`);

  // One room per request, its progress stored in between, is the same plan.
  const inputs = { snapshot: structuredClone(result), retained: [] };
  let progress = prepareRoomBatch(inputs, undefined, null, 1);
  while (progress.next_room < zones.length) progress = prepareRoomBatch(inputs, undefined, structuredClone(progress), 1);
  assertEquals([progress.services.room_power, progress.services.temperature], [services.room_power, services.temperature]);

  // The neighbour has no fit: it has no plan to pass on, and the room is planned exactly as the capture counted it.
  const unfitted = await run(false), cleared = structuredClone(unfitted);
  for (const zone of cleared.thermal_zones!) delete zone.shared_heat;
  assertEquals(prepareRoomServices(unfitted).room_power, prepareRoomServices(cleared).room_power);
  assert(unfitted.thermal_zones!.find(zone => zone.key === key)!.model, "the room is still planned from its model");
});

Deno.test("with the home's fit a connected room in Off mode cools along the house's curve; without it the room stays put and the plan names it", async () => {
  // SYNTHETIC: one planned room beside a passage with no heater of ours, caught at 15 °C just after something warmed it.
  const { snapshot, mappings, bundle } = syntheticCapture();
  snapshot.slots = snapshot.slots.slice(0, 288);
  const [mapping] = mappings, key = mapping.room!.key, n = snapshot.slots.length;
  snapshot.device_models = snapshot.device_models.filter(device => device.key === mapping.key);
  for (const device of snapshot.device_models) device.forecast_w_by_slot = snapshot.slots.map(() => 200);
  snapshot.outdoor_temperature_c = snapshot.slots.map(() => -2);
  const at = Date.parse(snapshot.captured_at), own = restModel({ peers: ["passage"], peers_per_h: [0.05] }), compiled = plannerRoomModel(own);
  // The house closes 2 % of its gap per hour and settles 5 °C above the outdoors: at 3 °C in this weather.
  const house = { version: 1 as const, constant_c_per_h: 0.1, outdoor_per_h: 0.02, unobserved_per_h: 0, outdoor_day_per_h: 0, outdoor_day_mean_c_per_h: 0, return_per_h: 0.02,
    heater_c_per_kwh: 0.1, rooms: 2, heated_rooms: 1, fit: { from_hour: 480_000, to_hour: 482_000, hours: 1_900, residual_c_per_h: 0.05, r2: 0.6 }, latest: null };
  const run = async (options: { house?: unknown; vacation?: unknown; passage?: number | null } = {}) => {
    const source = structuredClone(snapshot);
    const prepared = prepareRoomModels(source, [mapping], bundle, capture([storedFit(key, own, { passage: null })], { names: { passage: "Unheated passage" }, house: options.house as never }));
    const db = database({
      get_energy_latest_room_temperatures: () => latest([key], source.captured_at, 11), energy_optimisation_comfort_schedules: () => routine([key]),
      get_energy_room_planning_history: () => [], capture_energy_room_dew_points: () => [],
      get_energy_doorway_probes: () => options.passage === null ? [] : [{ room_key: key, other_key: "passage", room_source: "a", other_source: "b", quarters: [[at - QUARTER, 15]] }],
    });
    const result = await captureRoomPlanningState(db, "synthetic-customer", "synthetic-home",
      { ...structuredClone(prepared.snapshot), ...(options.vacation ? { vacation: options.vacation } : {}) }, prepared.rooms, prepared.rest);
    const zone = result.thermal_zones!.find(room => room.key === key)!;
    return { zone, boundary: zone.doorway_boundary_c!, notes: (result.planning_warnings ?? []).filter(warning => warning.code.startsWith("room_connected")) };
  };
  const vacation = { revision: 1, enabled: true, start: null, end: null };
  // No vacation and no room in Off mode: the home's fit changes nothing, number for number, and nothing is noted.
  const home = await run(), homeWith = await run({ house });
  assertEquals([homeWith.zone, homeWith.notes], [home.zone, []]);
  // A vacation without the home's fit: the passage stays at 15 °C for three days, as before, and the plan says so by name.
  const kept = await run({ vacation });
  for (const value of kept.boundary) assertAlmostEquals(value, compiled.boundary_c([15])!, 1e-9);
  assertEquals(kept.notes.map(note => [note.code, note.scope]), [["room_connected_off_held", "rooms"]]);
  assert(kept.notes[0].message.startsWith("Unheated passage: ") && kept.notes[0].consequence.includes("Unheated passage"), kept.notes[0].message);
  // A stored fit that is not sound is no fit: the same plan and the same note, never a failure.
  for (const broken of [{ ...house, return_per_h: 0 }, { version: 7 }, "x"]) {
    const prepared = await run({ vacation, house: readStoredHouseRest(broken) });
    assertEquals([prepared.boundary, prepared.notes.map(note => note.code)], [kept.boundary, ["room_connected_off_held"]]);
  }
  // With it: the passage cools from 15 °C towards 3 °C at 2 % of the gap per hour, so the peak at capture is not
  // carried through the plan. Every quarter is at or below what it was, and nothing is noted.
  const cooled = await run({ vacation, house });
  assertEquals(cooled.notes, []);
  cooled.boundary.forEach((value, i) => {
    assertAlmostEquals(value, compiled.boundary_c([3 + 12 * Math.exp(-0.02 * (i / 4 + 0.125))])!, 1e-6);
    assert(value <= kept.boundary[i] + 1e-12);
  });
  assert(compiled.boundary_c([15])! - cooled.boundary[n - 1] > 1, "three days on the room is planned beside a colder passage");
  assert(cooled.zone.model, "the room is planned from its model");
  // A passage that holds its temperature whatever the house does is all but kept: its own pace is the slower.
  const steady = await run({ vacation, house: { ...house, room_curves: { passage: { return_per_h: 0.0002 } } } });
  assert(kept.boundary[n - 1] - steady.boundary[n - 1] < 0.1 && steady.boundary[n - 1] < kept.boundary[n - 1]);
  // A vacation that ends a day into the plan: after it, exactly what a home with no vacation is given.
  const back = await run({ house, vacation: { revision: 2, enabled: true, start: null, end: new Date(Date.parse(snapshot.slots[96].start) + 5 * 60_000).toISOString() } });
  assertEquals(back.boundary.slice(97), home.boundary.slice(97));
  assertEquals(back.boundary.slice(0, 97), cooled.boundary.slice(0, 97));
  // No reading for the passage: nothing to follow from, as before the fit; the room is still planned and the plan says so.
  const unread = await run({ vacation, house, passage: null });
  assertEquals(unread.notes.map(note => note.code), ["room_connected_unknown"]);
});

Deno.test("the room is given the sun on its walls and its surroundings' share of the last day outdoors, with the fitted mean where a forecast is missing", async () => {
  const { snapshot, mappings, bundle } = syntheticCapture();
  snapshot.slots = snapshot.slots.slice(0, 96);
  const mapping = mappings[0], key = mapping.room!.key;
  snapshot.device_models = snapshot.device_models.filter(device => device.key === mapping.key);
  snapshot.device_models[0].forecast_w_by_slot = snapshot.slots.map(() => 200);
  snapshot.outdoor_temperature_c = snapshot.slots.map(() => 6);
  const model = restModel({ outdoor_day_per_h: 0.01, outdoor_day_mean_c_per_h: 0.07, sun: { south: 0.002, east: 0, west: 0, mean_c_per_h: 0.05 } });
  const run = async (location: RoomRestCapture["location"], irradiance: (number | null)[] | undefined, observed: boolean) => {
    const source = structuredClone(snapshot);
    source.solar_irradiance_w_per_m2 = irradiance;
    const prepared = prepareRoomModels(source, [mapping], bundle, capture([storedFit(key, model)], { location }));
    const db = database({
      get_energy_latest_room_temperatures: () => latest([key], source.captured_at),
      energy_optimisation_comfort_schedules: () => routine([key]),
      get_energy_room_planning_history: body => {
        const from = Date.parse(body.p_from as string);
        return [{ room_key: key, temperature_starts: [], heater_quarters: [],
          outdoor_quarters: observed ? Array.from({ length: 96 }, (_, i) => [from + i * QUARTER, -2]) : [] }];
      },
    });
    const result = await captureRoomPlanningState(db, "synthetic-customer", "synthetic-home", prepared.snapshot, prepared.rooms, prepared.rest);
    return { zone: result.thermal_zones![0], notes: (result.planning_warnings ?? []).filter(warning => /^room_(sun|surroundings)_estimate$/.test(warning.code)) };
  };
  const stockholm = { latitude: 59.3, longitude: 18.1 };
  // The plan starts at noon UTC on 1 February: dark from the late afternoon, then a forecast of 300 W/m².
  const forecast = snapshot.slots.map((_, i) => i < 8 ? 300 : 0);
  const full = await run(stockholm, forecast, true), given = full.zone.passive_heat_c_per_h!;
  assertEquals(given.length, 96);
  // The first quarter: the last day outdoors was -2 °C, and the south wall is in a low winter sun.
  assert(given[0] > 0.01 * -2 + 0.002 * 300 * 0.5, `sun on the south wall and a cold last day: ${given[0]}`);
  // After dark only the surroundings are left, moving from the measured -2 °C toward the forecast 6 °C as the day rolls on.
  assertAlmostEquals(given[20], 0.01 * (-2 * 75 + 6 * 21) / 96, 1e-9);
  assertAlmostEquals(given[95], 0.01 * 6, 1e-9);
  assert(given[20] < given[60] && given[60] < given[95]);
  assertEquals(full.notes, []);
  // The plan's own irradiance series never reaches the room a second time.
  assertEquals([full.zone.model!.response_family, (full.zone.model as { solar_gain_c_per_h_per_wm2?: number | null }).solar_gain_c_per_h_per_wm2], ["finite", null]);

  // No location, or no irradiance forecast: the fitted mean warming from the sun stands in, and the home is told once.
  for (const without of [await run(null, forecast, true), await run(stockholm, undefined, true)]) {
    assertAlmostEquals(without.zone.passive_heat_c_per_h![95], 0.05 + 0.01 * 6, 1e-9);
    assertEquals(without.notes.map(note => [note.code, note.scope]), [["room_sun_estimate", "rooms"]]);
    assertEquals(actionablePlanningWarnings(without.notes), []);
    assert(without.zone.model, "a missing forecast never takes the room out of the plan");
  }
  // The last day outdoors was not received: its fitted mean stands in until the forecast covers enough of a day.
  const unobserved = await run(stockholm, forecast, false);
  assertAlmostEquals(unobserved.zone.passive_heat_c_per_h![12], 0.07, 1e-9);
  assertAlmostEquals(unobserved.zone.passive_heat_c_per_h![95], 0.01 * 6, 1e-9);
  assertEquals(unobserved.notes.map(note => note.code), ["room_surroundings_estimate"]);
});

Deno.test("room history identifies late observations and every older gap by room and source", async () => {
  const { snapshot, mappings, bundle } = syntheticCapture();
  const [first, second] = mappings;
  const delayed = restModel({}, { lag_h: 0.5 });
  const prepared = prepareRoomModels(snapshot, [first, second], bundle, capture([storedFit(first.room!.key, delayed), storedFit(second.room!.key, delayed)]));
  const [room, neighbour] = prepared.rooms;
  const run = async (missingTemperature: number[], missingHeat: number[], unavailable = false) => {
    let quarters: number[] = [];
    const db = database({
      get_energy_latest_room_temperatures: () => latest([room.key, neighbour.key], snapshot.captured_at),
      energy_optimisation_comfort_schedules: () => routine([room.key, neighbour.key]),
      get_energy_room_planning_history: body => {
        if (unavailable) return Response.json({ message: "Unavailable" }, { status: 503 });
        const start = Date.parse(body.p_from as string);
        quarters = Array.from({ length: 96 }, (_, i) => start + i * QUARTER);
        assertEquals(start % QUARTER, 0);
        assertEquals(quarters.at(-1)! + QUARTER, Date.parse(body.p_to as string));
        return [
          { room_key: room.key, temperature_starts: quarters.filter((_, i) => !missingTemperature.includes(i)),
            heater_quarters: quarters.flatMap((at, i) => missingHeat.includes(i) ? [] : [[at, i === 40 ? 0 : 800]]),
            outdoor_quarters: quarters.map(at => [at, 7]) },
          { room_key: neighbour.key, temperature_starts: quarters.filter((_, i) => i !== 40), heater_quarters: quarters.map(at => [at, 0]),
            outdoor_quarters: quarters.map(at => [at, 7]) },
        ];
      },
    });
    const result = await captureRoomPlanningState(db, "synthetic-customer", "synthetic-home", structuredClone(prepared.snapshot), [room, neighbour], prepared.rest);
    return { quarters, warnings: (result.planning_warnings ?? []).filter(warning => warning.scope === room.key || warning.scope === "rooms"), zone: result.thermal_zones!.find(zone => zone.key === room.key)! };
  };
  const complete = await run([], []);
  assertEquals(actionablePlanningWarnings(complete.warnings), []);
  // The newest quarter of electricity has not arrived yet: a routine note, and less stored heat is counted.
  const late = await run([], [95]);
  assertEquals(late.warnings.map(warning => warning.code), ["room_heat_history_late"]);
  assertEquals(actionablePlanningWarnings(late.warnings), []);
  assert(late.zone.start_stored_heat_c! < complete.zone.start_stored_heat_c!);
  const small = await run([40], [86, 87, 88, 89, 90, 91, 94, 95]);
  assertEquals(actionablePlanningWarnings(small.warnings)[0].evidence?.quarters, 7);
  const large = await run([60, 61, 62, 63, 64, 65], [64, 65, 66, 67, 94, 95]);
  const [warning] = actionablePlanningWarnings(large.warnings);
  assertEquals(actionablePlanningWarnings(large.warnings).length, 1);
  assertEquals(warning.scope, room.key);
  assertEquals(warning.message, `${room.name} has 2 h of missing room history.`);
  const { quarters } = large;
  assertEquals(warning.evidence, { quarters: 8, intervals: JSON.stringify([
    { from: quarters[60], until: quarters[64], sources: "Room temperature" },
    { from: quarters[64], until: quarters[66], sources: "Room temperature and Heater energy" },
    { from: quarters[66], until: quarters[68], sources: "Heater energy" },
  ]) });
  const unreported = await run([], Array.from({ length: 96 }, (_, i) => i));
  assertEquals(unreported.zone.start_stored_heat_c, 0);
  assertEquals(actionablePlanningWarnings(unreported.warnings)[0].evidence?.quarters, 94);
  // The history cannot be read: the room keeps its model, and the home is told.
  const failed = await run([], [], true);
  assertEquals(actionablePlanningWarnings(failed.warnings).map(w => w.code), ["room_evidence_unavailable"]);
  assertEquals(failed.zone.model, complete.zone.model);
  // A later complete capture repairs the estimate with no relearning and no manual step.
  assertEquals(actionablePlanningWarnings((await run([], [])).warnings), []);
});

Deno.test("history reconstructs the heat a delayed heater still has on the way, and bounds missing readings", async () => {
  const { snapshot, mappings, bundle } = syntheticCapture();
  const mapping = mappings[0], key = mapping.room!.key;
  // 2 °C per kWh reaching the room through a two-hour delay.
  const prepared = prepareRoomModels(snapshot, [mapping], bundle, capture([storedFit(key, restModel({}, { lag_h: 2, c_per_kwh: 2 }))]));
  const room = prepared.rooms[0];
  const run = (missing: number[], missingEnergy: number[] = []) => captureRoomPlanningState(database({
    get_energy_latest_room_temperatures: () => latest([key], snapshot.captured_at),
    energy_optimisation_comfort_schedules: () => routine([key]),
    get_energy_room_planning_history: body => {
      const starts = Array.from({ length: 96 }, (_, i) => Date.parse(body.p_from as string) + i * QUARTER);
      return [{ room_key: key, temperature_starts: starts.filter((_start, i) => !missing.includes(i)),
        heater_quarters: starts.flatMap((start, i) => missingEnergy.includes(i) ? [] : [[start, 800]]), outdoor_quarters: starts.map(start => [start, -7]) }];
    },
  }), "synthetic-customer", "synthetic-home", structuredClone(prepared.snapshot), [room], prepared.rest);
  let expected = 0;
  for (let i = 0; i < 96; i++) expected = Math.exp(-.25 / 2) * expected + .002 * 2 * -Math.expm1(-.25 / 2) * 800;
  const complete = await run([]);
  assertAlmostEquals(complete.thermal_zones![0].start_stored_heat_c!, expected, 1e-9);
  // A missing thermometer quarter does not erase independently received electricity.
  assertAlmostEquals((await run([95])).thermal_zones![0].start_stored_heat_c!, expected, 1e-9);
  // A hole in the middle keeps the room and never overstates its stored heat.
  const hole = await run([40]);
  assert(hole.thermal_zones![0].model && hole.thermal_zones![0].start_stored_heat_c! <= expected + 1e-9);
  // An unavailable counter contributes no assumed warmth and says so.
  const noEnergy = await run([], Array.from({ length: 96 }, (_, i) => i));
  assert(noEnergy.thermal_zones![0].model);
  assertEquals(noEnergy.thermal_zones![0].start_stored_heat_c, 0);
  assert(noEnergy.planning_warnings!.some(warning => warning.code === "room_heat_history_missing"));
  // A later complete capture repairs the estimate with no relearning.
  assertAlmostEquals((await run([])).thermal_zones![0].start_stored_heat_c!, expected, 1e-9);
});

Deno.test("weather draw is pinned only for the matching device in Verification", () => {
  const { snapshot, mappings, bundle, stored } = syntheticCapture();
  const device = snapshot.device_models.find(model => model.key === mappings[0].key)!;
  const read = (value: typeof snapshot) => value.device_models.find(model => model.key === device.key)?.weather_heating;
  const binding = "climate.unit|sensor.power|sensor.energy";
  device.load_type = "inverter";
  device.weather_heating_binding = binding;
  const p = (outdoor_c: number, watts: number) =>
    ({ outdoor_c, min_c: outdoor_c, max_c: outdoor_c, watts, spread_w: 50, hours: 4, days: 2 });
  bundle.devices = [{ device_key: device.key, model_revision: 14, operating_points: {
    method: "weather_heating_draw_v1", binding, points: [p(-10, 1600), p(20, 500)],
  } }];
  snapshot.outdoor_temperature_c = snapshot.slots.map(() => -10);
  snapshot.operating_scope = { modes: { [device.key]: "control_verification" },
    device_owners: { [device.key]: device.key }, external_demands: {} };
  const prepared = prepareRoomModels(snapshot, mappings, bundle, stored);
  assertEquals(read(prepared.snapshot)?.revision, 14);
  assertEquals(prepared.rooms[0].maximum_power_w_by_slot[0], 1600);
  snapshot.operating_scope.modes[device.key] = "controlling";
  assertEquals(read(prepareRoomModels(snapshot, mappings, bundle, stored).snapshot), undefined);
  snapshot.operating_scope.modes[device.key] = "control_verification";
  device.weather_heating_binding = "replaced";
  assertEquals(read(prepareRoomModels(snapshot, mappings, bundle, stored).snapshot), undefined);
});

Deno.test("a heat pump's learned run is captured from its stored model, with where the unit stood at capture", async () => {
  const { snapshot, mappings, bundle, stored } = syntheticCapture();
  const mapping = mappings[0], device = snapshot.device_models.find(model => model.key === mapping.key)!;
  const binding = "climate.unit|sensor.power|sensor.energy";
  device.load_type = "inverter";
  device.weather_heating_binding = binding;
  // Whatever a client sends in this field is not the stored model and is dropped.
  device.heat_pump_run = { method: "heat_pump_startup_v1", revision: 99, bands: [{ band_c: 0, outdoor_c: 2, hours_w: [9000, 9000, 9000, 9000] }] };
  const startup = { method: "heat_pump_startup_v1", bands: [
    { band_c: 0, outdoor_c: 2, first_hour_w: 1500, recovery_w: [1800, 1100], running_w: 700 }, { band_c: 10, outdoor_c: 12, first_hour_w: 900, recovery_w: [600, null], running_w: 400 }] };
  bundle.devices = [{ device_key: device.key, model_revision: 14, operating_points: { method: "weather_heating_draw_v1", binding, points: [], heat_pump: startup } }];
  snapshot.outdoor_temperature_c = snapshot.slots.map(() => 2);
  const read = (value: typeof snapshot) => value.device_models.find(model => model.key === device.key)?.heat_pump_run;
  const prepared = prepareRoomModels(snapshot, mappings, bundle, stored);
  // The start hour is planned at no less than the hour after it; no weather draw is needed for the run to be read.
  assertEquals(read(prepared.snapshot), { method: "heat_pump_startup_v1", revision: 14,
    bands: [{ band_c: 0, outdoor_c: 2, hours_w: [1800, 1800, 1100, 700] }, { band_c: 10, outdoor_c: 12, hours_w: [900, 600, null, 400] }] });
  assertEquals(prepared.snapshot.device_models.find(model => model.key === device.key)?.weather_heating, undefined);
  // The room's ceiling admits a start at the forecast temperature.
  assertEquals(prepared.rooms[0].maximum_power_w_by_slot[0], 1800);
  // A model learned on another meter or actuator is not this device's.
  device.weather_heating_binding = "replaced";
  assertEquals(read(prepareRoomModels(snapshot, mappings, bundle, stored).snapshot), undefined);
  device.weather_heating_binding = binding;

  const keys = prepared.rooms.map(room => room.key), end = Math.floor(Date.parse(snapshot.captured_at) / QUARTER) * QUARTER;
  const run = async (watts: (quartersAgo: number) => number | null) => {
    const db = database({
      get_energy_latest_room_temperatures: () => latest(keys, snapshot.captured_at),
      energy_optimisation_comfort_schedules: () => routine(keys),
      get_energy_room_planning_history: () => [{ room_key: mapping.room!.key, temperature_starts: [], outdoor_quarters: [],
        heater_quarters: Array.from({ length: 96 }, (_, i) => [end - (96 - i) * QUARTER, watts(96 - i)]).filter(([, value]) => value !== null) }],
    });
    const result = await captureRoomPlanningState(db, "synthetic-customer", "synthetic-home", prepared.snapshot, prepared.rooms, prepared.rest);
    return read(result)!.run;
  };
  // Idle all day: the next heating quarter is a start.
  assertEquals(await run(() => 20), { age_quarters: null, idle_quarters: 4 });
  // Started half an hour ago.
  assertEquals(await run(ago => ago <= 2 ? 1500 : 20), { age_quarters: 2, idle_quarters: 0 });
  // Idle, but the two newest quarters have not arrived: they are unknown, never idle.
  assertEquals(await run(ago => ago <= 2 ? null : 20), { age_quarters: 2, idle_quarters: 0 });
  // Nothing read at all: running steadily.
  assertEquals(await run(() => null), { age_quarters: 12, idle_quarters: 0 });
});

Deno.test("a heat pump room is planned with its heat per kWh by outdoor temperature, and a forecast colder than it was measured in says so", async () => {
  const { snapshot, mappings, bundle, stored } = syntheticCapture();
  const mapping = mappings[0], key = mapping.room!.key;
  // 1.0 °C per kWh at 0 °C outdoors, 1.5 at 10 °C; the heat pump has run between those.
  const model = restModel({}, { c_per_kwh: 1.0, outdoor: { from_c: 0, to_c: 10, c_per_kwh_per_c: 0.05 } });
  stored.rooms.set(key, storedFit(key, model));
  const plan = async (outdoor: number) => {
    snapshot.outdoor_temperature_c = snapshot.slots.map(() => outdoor);
    const prepared = prepareRoomModels(snapshot, mappings, bundle, stored), keys = prepared.rooms.map(room => room.key);
    const db = database({
      get_energy_latest_room_temperatures: () => latest(keys, snapshot.captured_at),
      energy_optimisation_comfort_schedules: () => routine(keys),
      get_energy_room_planning_history: () => [],
    });
    return captureRoomPlanningState(db, "synthetic-customer", "synthetic-home", prepared.snapshot, prepared.rooms, prepared.rest);
  };
  const mild = await plan(5), zone = mild.thermal_zones!.find(room => room.key === key)!;
  // The planner's form states the line from its warm end and the range it holds it over.
  assertEquals([zone.model!.gain_reference_outdoor_c, zone.model!.gain_outdoor_range_c], [10, [0, 10]]);
  assertAlmostEquals((zone.model as { gain_c_per_wh: number }).gain_c_per_wh, 0.0015, 1e-12);
  assertEquals((mild.planning_warnings ?? []).filter(warning => warning.code === "room_heater_outdoor_range"), []);
  const cold = await plan(-8), [note] = (cold.planning_warnings ?? []).filter(warning => warning.code === "room_heater_outdoor_range");
  // The note names the room and both temperatures, and is routine: nothing is left out of the plan.
  assert(note.scope === key && note.message.startsWith(`${mapping.room!.name}:`) && note.message.includes("-8.0 °C") && note.consequence.includes("0.0 °C"), note.message);
  assertEquals(actionablePlanningWarnings([note]), []);
  assert(cold.thermal_zones!.find(room => room.key === key)!.model, "the room is still planned from its model");
});

function continuityCapture(model = restModel()) {
  const { snapshot, mappings, bundle } = syntheticCapture();
  const mapping = mappings[0], key = mapping.room!.key;
  snapshot.slots = snapshot.slots.slice(0, 2);
  snapshot.captured_at = snapshot.slots[0].start;
  snapshot.device_models = snapshot.device_models.filter(device => device.key === mapping.key);
  snapshot.device_models[0].forecast_w_by_slot = [200, 200];
  snapshot.outdoor_temperature_c = [0, 0];
  snapshot.house_temperature_c = undefined;
  snapshot.solar_irradiance_w_per_m2 = [0, 0];
  const prepared = prepareRoomModels(snapshot, [mapping], bundle, capture([storedFit(key, model)]));
  const room = prepared.rooms[0];
  const calls: { endpoint: string; from?: number; to?: number }[] = [];
  const run = (readingStart: number, mean: number, watts: number, omitPower: number[] = [], siblings: typeof prepared.rooms = [room]) => {
    calls.length = 0;
    const db = database({
      get_energy_latest_room_temperatures: () => { calls.push({ endpoint: "get_energy_latest_room_temperatures" });
        return siblings.map(candidate => ({ room_key: candidate.key, room_temperature_c: mean, start_ts: new Date(readingStart).toISOString() })); },
      energy_optimisation_comfort_schedules: () => { calls.push({ endpoint: "energy_optimisation_comfort_schedules" });
        return siblings.map(candidate => ({ room_key: candidate.key, weekday_modes: Array(96).fill("high-temp"), weekend_modes: Array(96).fill("high-temp"),
          off_temperature_c: 10, low_temperature_c: 12, high_temperature_c: 15 })); },
      get_energy_room_planning_history: body => {
        const from = Date.parse(body.p_from as string), to = Date.parse(body.p_to as string);
        calls.push({ endpoint: "get_energy_room_planning_history", from, to });
        const starts = Array.from({ length: (to - from) / QUARTER }, (_, i) => from + i * QUARTER);
        return siblings.map(candidate => ({ room_key: candidate.key, temperature_starts: starts,
          heater_quarters: starts.filter(start => !omitPower.includes(start)).map(start => [start, watts]), outdoor_quarters: starts.map(start => [start, 0]) }));
      },
    });
    return captureRoomPlanningState(db, "synthetic-customer", "synthetic-home", structuredClone(prepared.snapshot), siblings, prepared.rest);
  };
  return { prepared, room, key, calls, capture: run, model };
}

Deno.test("capture carries the room from its latest reading to the capture instant with the model, heater included", async () => {
  const f = continuityCapture(), captured = Date.parse(f.prepared.snapshot.captured_at);
  // Held by 500 W for a day: the room is at its steady temperature for that power, and stays there.
  const steady = restTemperature(f.model, 0, [])! + steadyLiftCPerKw(f.model)! * 0.5;
  const held = await f.capture(captured - QUARTER, steady, 500);
  assertAlmostEquals(held.thermal_zones![0].start_temperature_c!, steady, 1e-9);
  assertEquals(held.thermal_zones![0].temperature_observation, { start_ms: captured - QUARTER, end_ms: captured, mean_c: steady });
  // The newest quarter's electricity is late: it is given no assumed warmth, so the estimate is the cooler one.
  const late = await f.capture(captured - 2 * QUARTER, steady, 500, [captured - QUARTER]);
  let cooled = { temperature_c: steady, delayed_kw: 0.5 };
  cooled = stepRoomRest(f.model, cooled, { outdoor_c: 0, peer_c: [], heater_kw: 0 }, 0.25);
  assertAlmostEquals(late.thermal_zones![0].start_temperature_c!, cooled.temperature_c, 1e-3);
  assert(late.planning_warnings!.some(w => w.code === "room_heat_history_late"));
  // The next capture has it, and repairs the state with the same model and no fitting.
  const repaired = await f.capture(captured - QUARTER, steady, 500);
  assertAlmostEquals(repaired.thermal_zones![0].start_temperature_c!, steady, 1e-9);
  assertEquals(late.thermal_zones![0].model, repaired.thermal_zones![0].model);
  assert(f.calls.every(call => ["get_energy_latest_room_temperatures", "get_energy_room_planning_history", "energy_optimisation_comfort_schedules"].includes(call.endpoint)));
  assert(!repaired.planning_warnings?.some(w => w.code === "room_heat_history_missing" || w.code === "room_heat_history_late"));
});

Deno.test("capture extends history beyond one day for an older reading without rejecting its age", async () => {
  const f = continuityCapture(), captured = Date.parse(f.prepared.snapshot.captured_at);
  const start = captured - 36 * HOUR, rest = restTemperature(f.model, 0, [])!;
  const result = await f.capture(start, 22, 0);
  const reads = f.calls.filter(call => call.endpoint === "get_energy_room_planning_history");
  assertEquals(reads.length, 2);
  assertEquals([reads[0].from, reads[1].from, reads[1].to], [captured - 24 * HOUR, start - 24 * HOUR, captured]);
  // A day and a half with the heater off: the room has come most of the way down to its resting temperature.
  const expected = rest + (22 - rest) * Math.exp(-f.model.return_per_h * 35.875);
  assertAlmostEquals(result.thermal_zones![0].start_temperature_c!, expected, 0.02);
  assert(result.thermal_zones![0].model);
  assertEquals(result.thermal_zones![0].temperature_observation?.end_ms, start + QUARTER);
});

Deno.test("a malformed room state cannot stop a healthy sibling or either comfort service", async () => {
  const f = continuityCapture(), captured = Date.parse(f.prepared.snapshot.captured_at);
  const broken = { ...f.room, key: "synthetic-broken-room", name: "Synthetic malformed room",
    device_keys: ["synthetic-broken-heater"], model: { ...f.room.model!, background_gain_c_per_h: NaN } };
  const device = f.prepared.snapshot.device_models[0];
  f.prepared.snapshot.device_models.push({ ...device, key: broken.device_keys[0] });
  const result = await f.capture(captured - QUARTER, 20, 500, [], [f.room, broken]);
  assert(result.thermal_zones!.find(zone => zone.key === f.key)!.model);
  assertEquals(result.thermal_zones!.find(zone => zone.key === broken.key)!.model, null);
  const services = prepareRoomServices(result);
  assertEquals(services.commands[broken.device_keys[0]].length, 2);
  assertEquals(services.commands[device.key].length, 2);
  assert(result.planning_warnings?.some(w => w.scope === broken.key));
});

Deno.test("room capture resolves missing weather from observed history without an age cutoff or persisting measurements", async () => {
  const { snapshot, mappings, bundle, stored } = syntheticCapture();
  const prepared = prepareRoomModels(snapshot, mappings, bundle, stored);
  const keys = prepared.rooms.map(room => room.key);
  const missing = structuredClone(prepared.snapshot); delete missing.outdoor_temperature_c;
  const calls: string[] = [];
  const db = database({
    energy_optimisation_outdoor_slots: () => [{ start_ts: "2000-01-01T00:00:00Z", temperature_c: -4 }],
    get_energy_latest_room_temperatures: () => latest(keys, snapshot.captured_at),
    energy_optimisation_comfort_schedules: () => routine(keys),
    get_energy_room_planning_history: () => [],
  }, calls);
  const result = await captureRoomPlanningState(db, "synthetic-customer", "synthetic-home", missing, prepared.rooms, prepared.rest);
  assertEquals(result.room_outdoor_estimate_c, -4);
  assertEquals(result.outdoor_temperature_c, undefined);
  assert(result.thermal_zones!.some(room => room.model !== null));
  assert(result.planning_warnings!.some(w => w.code === "outdoor_estimate"));
  assert(calls.includes("energy_optimisation_outdoor_slots"));
  assertEquals(calls.filter(name => /insert|update|publish|record/.test(name)), []);
  const partial = { ...missing, outdoor_temperature_c: snapshot.slots.map((_, i) => i === 0 ? null : -20) };
  const observed = { ...missing, outdoor_temperature_c: snapshot.slots.map(() => -4) };
  const [coldFuture, knownNow] = await Promise.all([
    captureRoomPlanningState(db, "synthetic-customer", "synthetic-home", partial, prepared.rooms, prepared.rest),
    captureRoomPlanningState(db, "synthetic-customer", "synthetic-home", observed, prepared.rooms, prepared.rest),
  ]);
  assertEquals(coldFuture.thermal_zones!.map(room => room.start_temperature_c),
    knownNow.thermal_zones!.map(room => room.start_temperature_c), "future cold cannot change the reconstructed current state");
});

Deno.test('configured targets survive model-free summer capture, full publication and sliced retained quarters', async () => {
  const { snapshot, mappings } = syntheticCapture();
  const shift = Date.parse('2026-07-04T00:00:00Z') - Date.parse(snapshot.slots[0].start);
  snapshot.slots = snapshot.slots.map(slot => ({...slot, start:new Date(Date.parse(slot.start)+shift).toISOString()}));
  snapshot.captured_at = snapshot.slots[0].start;
  for (const demand of Object.values(snapshot.operating_scope?.external_demands ?? {})) {
    if (demand.recent_observation) {
      demand.recent_observation.start = new Date(Date.parse(demand.recent_observation.start)+shift).toISOString();
      demand.recent_observation.end = new Date(Date.parse(demand.recent_observation.end)+shift).toISOString();
    }
  }
  const prepared = prepareRoomModels(snapshot, mappings, null, capture([]));
  assertEquals(prepared.rooms.length, mappings.length, 'summer and missing models cannot erase configured rooms');
  const keys = prepared.rooms.map(room=>room.key);
  const db = database({get_energy_latest_room_temperatures:()=>latest(keys,snapshot.captured_at,26),
    energy_optimisation_comfort_schedules:()=>routine(keys), get_energy_room_planning_history:()=>[]});
  const captured = await captureRoomPlanningState(db,'synthetic-customer','synthetic-home',prepared.snapshot,prepared.rooms,prepared.rest);
  const {generateRulesPlan,prepareRulesPlanningInput} = await import('./rules-planner.ts');
  const {resolveRulePolicy} = await import('./planner-wasm/rule-policy.ts');
  const input = (now:string) => ({snapshot:captured,now,price_archive:[],resolved_price_outlook:{
    shaped:true,observed_days:1,effective_days:1,level_sek_per_kwh:1.5,
    shadow_import_sek_per_kwh:captured.slots.map(()=>1.5)}});
  const first = generateRulesPlan(prepareRulesPlanningInput(input(captured.captured_at),null,resolveRulePolicy())).plan;
  assertEquals(first.room_members, captured.room_targets!.members);
  const published = first.plans.priority.slots;
  for (const slot of published) {
    assertEquals(slot.room_targets![keys[0]], {mode:'high-temp',target_c:21});
    assertEquals(slot.room_control_targets![keys[0]],21);
    assertEquals(slot.device_commands![prepared.rooms[0].device_keys[0]], {type:'heating_schedule',heating:false});
  }
  captured.captured_at = captured.slots[1].start;
  const later = generateRulesPlan(prepareRulesPlanningInput(input(captured.slots[1].start),
    {plan_id:first.plan_id,slots:published},resolveRulePolicy())).plan;
  assertEquals(later.plans.priority.slots[0].start,captured.slots[1].start);
  assertEquals(later.plans.priority.slots[0].room_targets, captured.room_targets!.slots[1]);
  assertEquals(later.room_members,first.room_members);
  assertEquals(later.plans.priority.slots[0].room_control_targets, published[1].room_control_targets);
});
