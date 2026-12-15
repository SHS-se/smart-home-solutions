// Every room and figure below is SYNTHETIC; none is a measured household.
import { assert, assertAlmostEquals, assertEquals, assertStrictEquals } from "@std/assert";
import { runningShare, sharingOrder, withPlannedNeighbours } from "./room-shared-heat.ts";
import type { SharedHeatSource, ThermalZonePlanningInput } from "./planner/planning-contracts.ts";

const N = 8, flat = (value: number) => Array<number>(N).fill(value);
const source = (room_key: string, extra: Partial<SharedHeatSource> = {}): SharedHeatSource =>
  ({ room_key, form: "runs", rate: 0.5, counted_c_per_h: flat(0.05), taken_c: flat(12), boundary_per_c: 0.25, ...extra });
const zone = (key: string, shared?: SharedHeatSource[], rated = 1000): ThermalZonePlanningInput =>
  ({ key, name: key, device_keys: [`${key}-heater`], model: null, start_temperature_c: 12, rated_power_w: rated, passive_heat_c_per_h: flat(0.1), doorway_boundary_c: flat(14),
    comfort_min_c: flat(12), target_c: flat(12), comfort_max_c: flat(20), maximum_power_w_by_slot: flat(rated), unplanned_power_w: flat(0), ...(shared ? { shared_heat: shared } : {}) });
const order = (zones: ThermalZonePlanningInput[]) => sharingOrder(zones).map(room => room.key);

Deno.test("a room is planned after the rooms whose heaters warm it, the heater that shares most per kWh first", () => {
  // Nothing shared: the order is untouched.
  assertEquals(order([zone("den"), zone("loft"), zone("attic")]), ["den", "loft", "attic"]);
  // The den is warmed by the loft, the loft by the attic; the porch shares nothing and keeps its place.
  assertEquals(order([zone("porch"), zone("den", [source("loft")]), zone("loft", [source("attic")]), zone("attic")]), ["attic", "loft", "porch", "den"]);
  // Two heat pumps warm another room the same while they run; the one that draws half as much shares more per kWh.
  assertEquals(order([zone("large", undefined, 2000), zone("small", undefined, 1000), zone("den", [source("large")]), zone("loft", [source("small")])]), ["small", "large", "den", "loft"]);
  // Per kWh and per running hour are compared as warmth per kWh, and one heater warming two rooms counts for both.
  assertEquals(order([zone("floor"), zone("pump"), zone("den", [source("floor", { form: "kwh", rate: 0.8 }), source("pump")]), zone("loft", [source("pump")])]), ["pump", "floor", "den", "loft"]);
  // Rooms that warm each other: the one that gives most goes first, every room is planned once, and it ends.
  assertEquals(order([zone("a", [source("b", { rate: 0.2 })]), zone("b", [source("a", { rate: 0.6 })]), zone("c")]), ["c", "a", "b"]);
  // A room that is not planned, the room itself and a rate that is not a number decide nothing.
  assertEquals(order([zone("den", [source("gone"), source("den"), source("loft", { rate: NaN })]), zone("loft")]), ["den", "loft"]);
});

Deno.test("a quarter in which a run starts or ends counts for its share of the run", () => {
  assertEquals(runningShare([0, 450, 900, 900, 0, 40, 300, 300]), [0, 0.5, 1, 1, 0, 0, 1, 1]);
  assertEquals(runningShare([]), []);
});

Deno.test("a neighbour's planned running and temperature take the place of what the capture counted", () => {
  const loft = zone("loft"), den = zone("den", [source("loft")]), zones = [loft, den];
  const power = [0, 450, 900, 900, 0, 0, 0, 0], temperature = [12, 12.4, 13, 13.6, 13.2, 12.8, 12.5, 12.2];
  const made = withPlannedNeighbours(den, zones, { room_power: { loft: power }, temperature: { loft: temperature } });
  const drive = [0, 0.5, 1, 1, 0, 0, 0, 0];
  for (let i = 0; i < N; i++) {
    // The sun's 0.05 °C per hour stays; the heater's counted 0.05 gives way to its planned running.
    assertAlmostEquals(made.passive_heat_c_per_h![i], 0.05 + 0.5 * drive[i], 1e-12);
    // The room exchanges heat with the quarter's mean temperature next door, not with the 12 °C it was taken at.
    assertAlmostEquals(made.doorway_boundary_c![i], 14 + 0.25 * ((temperature[i] + (i ? temperature[i - 1] : 12)) / 2 - 12), 1e-12);
  }
  // Nothing else about the room changes, and the captured room is not written to.
  assertEquals({ ...made, passive_heat_c_per_h: den.passive_heat_c_per_h, doorway_boundary_c: den.doorway_boundary_c }, den);
  assertEquals(den.passive_heat_c_per_h, flat(0.1));
  // A heater counted per kWh gives its planned kW.
  const perKwh = withPlannedNeighbours(zone("den", [source("loft", { form: "kwh", rate: 0.3 })]), zones, { room_power: { loft: power }, temperature: { loft: temperature } });
  assertAlmostEquals(perKwh.passive_heat_c_per_h![2], 0.05 + 0.3 * 0.9, 1e-12);
  // A neighbour planned not to run gives nothing: what was counted for it is taken away again.
  const idle = withPlannedNeighbours(den, zones, { room_power: { loft: flat(0) }, temperature: { loft: flat(12) } });
  for (const value of idle.passive_heat_c_per_h!) assertAlmostEquals(value, 0.05, 1e-12);
});

Deno.test("without a usable plan for the neighbour the room is exactly as captured", () => {
  const loft = zone("loft"), den = zone("den", [source("loft")]), zones = [loft, den], good = { room_power: { loft: flat(900) }, temperature: { loft: flat(13) } };
  // Not planned yet, planned on its measured electricity (no temperatures), or a figure that is not a number.
  for (const planned of [{ room_power: {}, temperature: {} }, { ...good, temperature: { loft: Array(N).fill(null) } }, { ...good, temperature: { loft: [NaN, ...flat(13).slice(1)] } },
    { ...good, room_power: { loft: flat(900).slice(1) } }]) assertStrictEquals(withPlannedNeighbours(den, zones, planned), den);
  // A malformed account of what was counted.
  for (const broken of [{ rate: NaN }, { rate: 0 }, { counted_c_per_h: [1] }, { taken_c: flat(NaN) }, { boundary_per_c: NaN }]) {
    const room = zone("den", [source("loft", broken)]);
    assertStrictEquals(withPlannedNeighbours(room, zones, good), room);
  }
  const alone = zone("den");
  assertStrictEquals(withPlannedNeighbours(alone, zones, good), alone);
  // One neighbour without a plan does not stop the other's from being used.
  const both = withPlannedNeighbours(zone("den", [source("gone"), source("loft")]), zones, good);
  assert(both.passive_heat_c_per_h![0] > 0.5);
});
