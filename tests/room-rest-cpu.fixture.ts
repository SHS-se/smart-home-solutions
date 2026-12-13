/**
 * Independently SYNTHETIC rooms for the CPU checks of the room resting-temperature
 * model as planning uses it. No household data.
 *
 * Two pieces of hosted work are measured, each in its own cold process:
 * - one room's refit: 420 days of stored hours with three connected rooms are
 *   made ready, the connected rooms are chosen, the model is fitted, each
 *   connected room's door and two connected rooms' heaters are tried, and a
 *   reference table is made for each connected room and each heater used;
 * - one plan's admission: thirteen heated rooms' stored fits are parsed, joined
 *   to the inventory and turned into 72 hours of what each room exchanges heat
 *   with and is given, and the admission request is serialised.
 * Only the generation of the synthetic inputs is untimed.
 */
import { assert, assertEquals } from "@std/assert";
import { createClient } from "@supabase/supabase-js";
import { cpuPlanningSource } from "./planner-handler-cpu.fixture.ts";
import { PlanningJobs } from "../supabase/functions/_shared/energy-planning-jobs.ts";
import { resolveRulePolicy } from "../supabase/functions/_shared/planner-wasm/rule-policy.ts";
import { captureRoomPlanningState, prepareRoomModels, type RoomDeviceMapping } from "../supabase/functions/_shared/room-model-capture.ts";
import { captureStoredRoomRest } from "../supabase/functions/_shared/room-rest-model/capture.ts";
import { connectedRoomReference } from "../supabase/functions/_shared/room-rest-model/connected.ts";
import { ROOM_REST_HALF_LIFE_DAYS, type RoomRestModel } from "../supabase/functions/_shared/room-rest-model/fit.ts";
import { hourlyRoomSeries, type HourlyRoomSeries } from "../supabase/functions/_shared/room-rest-model/hourly.ts";
import { storedRoomRestFit } from "../supabase/functions/_shared/room-rest-model/stored.ts";
import { SYNTHETIC_LOCATION, SYNTHETIC_ROOM, syntheticConnectedHeaterKw, syntheticRoomRows } from "../supabase/functions/_shared/room-rest-model/synthetic-room.fixture.ts";
import { fitRoomRestHistory } from "../supabase/functions/_shared/room-rest-model/view.ts";
import { captureRulesPlanningInput, type CapturedRulesInput, type RulesPlanningSource } from "../supabase/functions/_shared/rules-planning-capture.ts";

const HOME = "11111111-1111-4111-8111-111111111111", HOUR = 3_600_000, QUARTER = 900_000;
const PEERS = ["peer-a", "peer-b", "peer-c"];

/** The days of history a refit reads, and so the days of the synthetic room. */
export const ROOM_REST_FIT_CPU_DAYS = 420;

/**
 * A SYNTHETIC room shaped like the heaviest a home has: 420 days of hours, three connected rooms
 * that all measure humidity (so each door is tried), and heaters in two of them tried as inputs
 * to this room, one a heat pump that does warm it and one that does not. Some hours of sunlight
 * are unreported, by day and by night, as in a stored history. Generated from the simulated plant
 * and seeded streams; nothing is measured.
 */
export function syntheticHeavyRoomSeries(days = ROOM_REST_FIT_CPU_DAYS): HourlyRoomSeries {
  const room = { ...SYNTHETIC_ROOM, days, seed: 31, peers: PEERS.map((key, j) => ({ key, per_h: 0.02 + 0.01 * j, mean_c: 22 + j, swing_c: 1.5 })),
    connected_heater: { peer: PEERS[0], c_per_h: 0.3, kw: 0.8, off_from_h: 23, off_to_h: 4, rest_every_days: 6 } };
  const series = hourlyRoomSeries(syntheticRoomRows(room), PEERS), hours = series.room_c.length, heatPumpKw = syntheticConnectedHeaterKw(room);
  let state = 12345;
  const chance = () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296; };
  // A second connected room's heater that runs mornings and some evenings and gives this room nothing.
  const otherKw = Float64Array.from({ length: hours }, (_, t) => (t % 24 >= 6 && t % 24 < 9) || (Math.floor(t / 24) % 3 === 0 && t % 24 >= 17 && t % 24 < 21) ? 0.4 + 0.6 * chance() : 0);
  const humidityFor = (dewC: number, temperatureC: number) => 100 * Math.exp(17.62 * dewC / (243.12 + dewC) - 17.62 * temperatureC / (243.12 + temperatureC));
  const own = new Float64Array(hours), peerHumidity = PEERS.map(() => new Float64Array(hours)), door = [1, 1, 0], left = [50, 30, 20];
  for (let t = 0; t < hours; t++) {
    const dew = 8 + 2 * Math.sin(t / 77);
    let apart = 0;
    for (let j = 0; j < PEERS.length; j++) {
      if (--left[j] <= 0) { door[j] = 1 - door[j]; left[j] = door[j] ? 30 + Math.floor(chance() * 60) : 8 + Math.floor(chance() * 20); }
      peerHumidity[j][t] = humidityFor(dew + j + (chance() - 0.5) * 0.4, series.peer_c[j][t]);
      apart += door[j] ? 0.5 : 2.5 + j;
    }
    own[t] = humidityFor(dew - apart / 3 + (chance() - 0.5) * 0.4, series.room_c[t]);
    if (chance() < 0.01) own[t] = NaN;
  }
  for (let t = 0; t < hours; t++) if (chance() < 0.05) series.solar_w_m2[t] = NaN;
  return { ...series, humidity_pct: own, humidity_max_pct: Float64Array.from(own), peer_humidity_pct: peerHumidity,
    peer_heater_kw: [heatPumpKw, otherKw, null], peer_undirected_kw: [heatPumpKw, otherKw, null], peer_heat_pump: [true, false, false] };
}

/** The synthetic heavy room's hours as the archive hands them to a refit. */
export interface RoomRestFitCpuFixture { start_hour: number; peers: string[]; columns: Record<string, (number | null)[]>; peer_c: (number | null)[][];
  peer_humidity_pct: (number | null)[][]; peer_heater_kw: ((number | null)[] | null)[]; peer_heat_pump: boolean[] }
export function roomRestFitCpuInput(): Uint8Array<ArrayBuffer> {
  const series = syntheticHeavyRoomSeries();
  const list = (values: Float64Array) => Array.from(values, value => Number.isNaN(value) ? null : value);
  return new TextEncoder().encode(JSON.stringify({ start_hour: series.start_hour, peers: series.peers,
    columns: { room_c: list(series.room_c), outdoor_c: list(series.outdoor_c), heater_kw: list(series.heater_kw), undirected_kw: list(series.undirected_kw), solar_w_m2: list(series.solar_w_m2),
      humidity_pct: list(series.humidity_pct!) },
    peer_c: series.peer_c.map(list), peer_humidity_pct: series.peer_humidity_pct!.map(values => list(values!)),
    peer_heater_kw: series.peer_heater_kw!.map(values => values ? list(values) : null), peer_heat_pump: series.peer_heat_pump! } satisfies RoomRestFitCpuFixture));
}
/** What a refit computes for one room once its hours are read (stored.ts, `refreshStoredRoomRest`): the history made ready,
 * the connected rooms chosen, the model with its delay search, every door and connected heater tried, and what is stored. */
export function runRoomRestFitCpu(fixture: RoomRestFitCpuFixture) {
  const values = (list: (number | null)[]) => Float64Array.from(list, value => value ?? NaN);
  const heaters = fixture.peer_heater_kw.map(list => list ? values(list) : null);
  const series: HourlyRoomSeries = { start_hour: fixture.start_hour, peers: fixture.peers, room_c: values(fixture.columns.room_c), outdoor_c: values(fixture.columns.outdoor_c),
    heater_kw: values(fixture.columns.heater_kw), undirected_kw: values(fixture.columns.undirected_kw), solar_w_m2: values(fixture.columns.solar_w_m2), peer_c: fixture.peer_c.map(values),
    humidity_pct: values(fixture.columns.humidity_pct), humidity_max_pct: values(fixture.columns.humidity_pct), peer_humidity_pct: fixture.peer_humidity_pct.map(values),
    peer_heater_kw: heaters, peer_undirected_kw: heaters, peer_heat_pump: fixture.peer_heat_pump };
  const fit = fitRoomRestHistory(series, { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS, location: SYNTHETIC_LOCATION, thermometers: [] });
  const stored = storedRoomRestFit(fit);
  return { hours: series.room_c.length, peers: fit.peers.length, doors_tried: fit.door_notes.length, connected_heaters: fit.connected_heaters, stored, stored_bytes: JSON.stringify(stored).length };
}
export function checkRoomRestFitCpu(result: ReturnType<typeof runRoomRestFitCpu>) {
  assertEquals(result.hours, ROOM_REST_FIT_CPU_DAYS * 24);
  assert(result.stored.model?.heater && result.stored.model.sun && result.peers === 3, "the room is fitted with its three connected rooms and the sun");
  assertEquals(Object.values(result.stored.peer_references).filter(Boolean).length, 3, "each connected room has its reference table");
  // The whole of a refit's work was done: every door was tried, and both connected heaters, of which the one that warms the room is stored.
  assertEquals(result.doors_tried, 3, "each connected room's door is tried");
  assertEquals(result.connected_heaters.map(note => [note.peer, note.used]), [[PEERS[0], true], [PEERS[1], false]]);
  assertEquals(result.stored.model.connected?.heaters.map(heater => [heater.peer, heater.form, heater.running !== null]), [[PEERS[0], "runs", true]]);
  assert(result.stored_bytes < 40_000, `a stored fit stays a few kilobytes per connected room: ${result.stored_bytes}`);
  return { hours: result.hours, connected_rooms: result.peers, doors_tried: result.doors_tried, connected_heaters_tried: result.connected_heaters.length, stored_bytes: result.stored_bytes };
}

/** Thirteen heated rooms, each reading three to seven connected rooms, and what the capture reads about them. */
export interface RoomRestAdmissionCpuFixture {
  source: RulesPlanningSource;
  mappings: RoomDeviceMapping[];
  /** Raw database response bodies; they are parsed inside the timed operation. */
  fits_json: string; latest_json: string; schedules_json: string; history_json: string; probes_json: string;
}
export function roomRestAdmissionCpuInput(): Uint8Array<ArrayBuffer> {
  const source = cpuPlanningSource(true), snapshot = source.snapshot, at = Date.parse(snapshot.captured_at);
  // The fixture's nine heated rooms and four more, each with its own heater.
  const template = snapshot.thermal_zones![0], device = snapshot.device_models.find(model => model.key === template.device_keys[0])!;
  const keys = [...snapshot.thermal_zones!.map(zone => zone.key), ...Array.from({ length: 4 }, (_, i) => `cpu_rest_room_${i}`)];
  for (const key of keys.slice(snapshot.thermal_zones!.length)) snapshot.device_models.push({ ...structuredClone(device), key, name: key, statistic_id: `sensor.${key}`,
    thermostat: device.thermostat ? { ...device.thermostat, entity_id: `climate.${key}` } : device.thermostat });
  if (snapshot.operating_scope) for (const key of keys) {
    snapshot.operating_scope.modes[key] ??= "controlling";
    snapshot.operating_scope.device_owners[key] ??= key;
  }
  const mappings: RoomDeviceMapping[] = keys.map(key => ({ key, control_type_override: "setpoint", room: { key, name: key } }));
  snapshot.thermal_zones = [];
  snapshot.solar_irradiance_w_per_m2 = snapshot.slots.map((_, i) => Math.max(0, 250 * Math.sin((i % 96 - 30) / 96 * 2 * Math.PI)));
  // One connected room's 400 days, reduced once; every room reads its own copy, as stored rows do.
  const hours = 400 * 24, start = Math.floor(at / HOUR) - hours;
  const outdoor = Float64Array.from({ length: hours }, (_, t) => 4 + 9 * Math.sin(t / 1400) + 3 * Math.sin((t % 24) / 24 * 2 * Math.PI));
  const reference = (shift: number) => connectedRoomReference({ start_hour: start, outdoor_c: outdoor,
    room_c: Float64Array.from({ length: hours }, (_, t) => 18 + shift + 0.12 * outdoor[t] + 0.7 * Math.sin(((start + t) % 24) / 24 * 2 * Math.PI)) })!;
  const fits = keys.map((key, i) => {
    const peers = (i === 0 ? [1, 12, 4, 2, 3, 5, 6] : [1, 12, 4]).map(offset => keys[(i + offset) % keys.length]);
    const shares = peers.map((_, j) => 0.015 + 0.005 * j);
    const model: RoomRestModel = { version: 2, peers, constant_c_per_h: 0.9, outdoor_per_h: 0.02, peers_per_h: shares, unobserved_per_h: 0.05,
      outdoor_day_per_h: 0.008, outdoor_day_mean_c_per_h: 0.03, sun: { south: 0.0015, east: 0.0004, west: 0, mean_c_per_h: 0.04 },
      return_per_h: 0.07 + shares.reduce((sum, share) => sum + share, 0),
      heater: { c_per_kwh: 1.1 + 0.05 * i, lag_h: i % 3 === 0 ? 2 : 0, standard_error_c_per_kwh: 0.05, measured_share: 0.9, heated_hours: 300, measured_kwh: 200, default_c_per_kwh: 1.25, rated_kw: 0.8 },
      fit: { from_hour: start, to_hour: start + hours, hours: 9000, downweighted_hours: 120, residual_c_per_h: 0.12, r2: 0.55 } };
    return { room_key: key, model, peer_references: Object.fromEntries(peers.map((peer, j) => [peer, reference(j * 0.3)])), fitted_at: new Date(at - 6 * HOUR).toISOString() };
  });
  const starts = Array.from({ length: 96 }, (_, i) => Math.floor(at / QUARTER) * QUARTER - (96 - i) * QUARTER);
  return new TextEncoder().encode(JSON.stringify({ source, mappings,
    fits_json: JSON.stringify({ rooms: fits, names: Object.fromEntries(keys.map(key => [key, key])), location: SYNTHETIC_LOCATION, due: false }),
    latest_json: JSON.stringify(keys.map((key, i) => ({ room_key: key, start_ts: new Date(at - QUARTER).toISOString(), room_temperature_c: 20 + i * 0.1 }))),
    schedules_json: JSON.stringify(keys.map(key => ({ room_key: key, weekday_modes: Array(96).fill("high-temp"), weekend_modes: Array(96).fill("high-temp"),
      off_temperature_c: 16, low_temperature_c: 19, high_temperature_c: 21 }))),
    history_json: JSON.stringify(keys.map(key => ({ room_key: key, temperature_starts: starts, heater_quarters: starts.map(quarter => [quarter, 400]), outdoor_quarters: starts.map(quarter => [quarter, 5]) }))),
    probes_json: JSON.stringify(fits.flatMap(fit => fit.model.peers.map((peer, j) => ({ room_key: fit.room_key, other_key: peer, room_source: "a", other_source: "b", quarters: [[at - QUARTER, 19 + j * 0.4]] })))),
  } satisfies RoomRestAdmissionCpuFixture));
}
export async function runRoomRestAdmissionCpu(fixture: RoomRestAdmissionCpuFixture) {
  let serialized = "";
  const body = (json: string) => Promise.resolve(new Response(json, { headers: { "content-type": "application/json" } }));
  const db = createClient("https://synthetic-admission.test", "synthetic-service", { auth: { persistSession: false }, global: { fetch: (url, init) => {
    const name = String(url).split("/").at(-1)!;
    if (name === "capture_energy_room_rest_models") return body(fixture.fits_json);
    if (name === "get_energy_latest_room_temperatures") return body(fixture.latest_json);
    if (name === "get_energy_room_planning_history") return body(fixture.history_json);
    if (name === "get_energy_doorway_probes") return body(fixture.probes_json);
    if (String(url).includes("/energy_optimisation_comfort_schedules?")) return body(fixture.schedules_json);
    if (name === "accept_energy_planning_job") {
      serialized = String(init?.body);
      return Promise.resolve(Response.json({ job_id: HOME, snapshot_id: fixture.source.snapshot.snapshot_id, state: "pending", pending: true, retry_after_ms: 100 }));
    }
    throw new Error(`Unexpected synthetic admission read ${String(url)}`);
  } } });
  const stored = await captureStoredRoomRest(db, HOME, HOME, fixture.mappings.map(mapping => mapping.room!.key));
  const prepared = prepareRoomModels(fixture.source.snapshot, fixture.mappings, null, stored);
  const snapshot = await captureRoomPlanningState(db, HOME, HOME, prepared.snapshot, prepared.rooms, prepared.rest);
  const capture = captureRulesPlanningInput({ ...fixture.source, snapshot }, null, resolveRulePolicy());
  await new PlanningJobs(db).accept({ homeId: HOME, customerId: HOME, snapshotId: snapshot.snapshot_id, sourceHash: "c".repeat(64), input: capture,
    context: { request_id: "synthetic-admission", integration_version: "synthetic", reference_plan_id: null, fixed_revision: 0,
      observed_replan_request_id: null, replan_request_id: null, completion_basis: "publication", exchange: {} } });
  return { serialized, rooms: prepared.rooms.length, fits_bytes: new TextEncoder().encode(fixture.fits_json).length, admission_bytes: new TextEncoder().encode(serialized).length };
}
export function checkRoomRestAdmissionCpu(result: Awaited<ReturnType<typeof runRoomRestAdmissionCpu>>) {
  assertEquals(result.rooms, 13);
  const input = (JSON.parse(result.serialized) as { input: CapturedRulesInput }).input, zones = input.snapshot.thermal_zones!, slots = input.snapshot.slots.length;
  assertEquals([zones.length, slots], [13, 288]);
  assert(zones.every(zone => zone.model !== null), "every fitted room is planned from its model");
  assert(zones.every(zone => zone.doorway_boundary_c?.length === slots && zone.passive_heat_c_per_h?.length === slots && zone.doorway_boundary_c.every(Number.isFinite)),
    "each room has what it exchanges heat with and what it is given for every quarter");
  // The earlier learner's connected network is neither captured nor carried.
  assertEquals([input.snapshot.room_network_capture, input.snapshot.room_network], [undefined, undefined]);
  return { fits_bytes: result.fits_bytes, admission_bytes: result.admission_bytes, rooms: zones.length,
    connected_room_forecasts: zones.length * 3 + 4 };
}
