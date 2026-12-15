/**
 * Heat one room's plan gives the room next to it (owner, 16 December 2026).
 *
 * Rooms are planned one after another. A room whose model is given the heater
 * of a connected room is planned after that room, with the heater running and
 * the connected room as warm as the plan just made for it says. One pass over
 * the rooms in a fixed order: no room is planned twice and nothing is
 * iterated. Where the connected room has no such plan, the room keeps what
 * the capture counted: the heater as it usually runs or, in Off mode, what
 * holds its own room.
 *
 * Pure, and it never throws: whatever cannot be used leaves the room as the
 * capture made it. See docs/energy-optimisation/room-rest-model.md, "A room's
 * planned heat is passed on to the next room".
 */
import type { SharedHeatSource, ThermalZonePlanningInput } from "./planner/planning-contracts.ts";

type Zone = ThermalZonePlanningInput;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const series = (values: unknown, length: number): values is number[] => Array.isArray(values) && values.length === length && values.every(finite);

/** A heater drawing no more than this is not heating: the room model's own figure (fit.ts, `HEATED_KW`). */
const HEATING_W = 50;

/**
 * The order rooms are planned in. A room comes after the rooms whose heaters warm it. Among the rooms that
 * are ready, the heater that gives other rooms the most warmth per kWh goes first, so that the rooms it
 * warms, and the household's remaining power, are planned around it. Rooms that share nothing keep the
 * order they came in. Where rooms warm each other, the one that shares most goes first and is itself
 * planned with what the capture counted.
 */
export function sharingOrder(zones: readonly Zone[]): Zone[] {
  const at = new Map(zones.map((zone, i) => [zone.key, i])), sources = zones.map(() => new Set<number>()), shared = zones.map(() => 0);
  zones.forEach((zone, i) => {
    for (const source of zone.shared_heat ?? []) {
      const from = at.get(source.room_key);
      if (from === undefined || from === i || !finite(source.rate) || !(source.rate > 0)) continue;
      sources[i].add(from);
      // A heater counted while it runs gives its warmth for an hour at its rated power.
      const kw = zones[from].rated_power_w / 1000, perKwh = source.form === "kwh" ? source.rate : kw > 0 ? source.rate / kw : 0;
      if (finite(perKwh)) shared[from] += perKwh;
    }
  });
  const left = new Set(zones.keys()), order: Zone[] = [];
  while (left.size) {
    const ready = [...left].filter(i => ![...sources[i]].some(from => left.has(from)));
    const next = (ready.length ? ready : [...left]).reduce((best, i) => shared[i] > shared[best] ? i : best);
    left.delete(next); order.push(zones[next]);
  }
  return order;
}

/**
 * How much of each quarter a heater runs, from its planned power. A quarter that draws less than the rest of
 * the same run, because the run starts or ends in it, counts for its share of the run's highest draw.
 */
export function runningShare(power: readonly number[]): number[] {
  const share = power.map(() => 0);
  for (let i = 0; i < power.length;) {
    if (!(power[i] > HEATING_W)) { i++; continue; }
    let end = i, most = 0;
    while (end < power.length && power[end] > HEATING_W) most = Math.max(most, power[end++]);
    for (; i < end; i++) share[i] = power[i] / most;
  }
  return share;
}

/** What has been planned so far, by room key (rules-room-services.ts, `RoomServices`). */
export interface PlannedRooms {
  room_power: Readonly<Record<string, readonly number[] | undefined>>;
  temperature: Readonly<Record<string, readonly (number | null)[] | undefined>>;
}

/**
 * The room as its neighbours' plans leave it: each connected heater's warmth, and its room's temperature, as
 * planned, in the place of what the capture counted. The same object when no neighbour that warms it has a
 * plan with a temperature for every quarter.
 */
export function withPlannedNeighbours(zone: Zone, zones: readonly Zone[], planned: PlannedRooms): Zone {
  const passive = zone.passive_heat_c_per_h, boundary = zone.doorway_boundary_c, n = passive?.length ?? 0;
  if (!zone.shared_heat?.length || !passive || !n || !passive.every(finite)) return zone;
  let given = passive, indoor = boundary;
  for (const source of zone.shared_heat) {
    const power = planned.room_power[source.room_key], temperature = planned.temperature[source.room_key];
    if (!usable(source, n) || !series(power, n) || !series(temperature, n)) continue;
    const drive = source.form === "kwh" ? power.map(watts => Math.max(0, watts) / 1000) : runningShare(power);
    const made = given.map((value, i) => value - source.counted_c_per_h[i] + source.rate * drive[i]);
    let warmed = indoor;
    if (source.boundary_per_c > 0 && series(indoor, n)) {
      // A quarter's temperature is planned for its end; the room exchanges heat with its mean.
      const start = zones.find(room => room.key === source.room_key)?.start_temperature_c;
      warmed = indoor.map((value, i) => value + source.boundary_per_c * ((temperature[i] + (i ? temperature[i - 1] : finite(start) ? start : temperature[0])) / 2 - source.taken_c[i]));
    }
    if (!made.every(finite) || warmed && !warmed.every(finite)) continue;
    given = made; indoor = warmed;
  }
  return given === passive ? zone : { ...zone, passive_heat_c_per_h: given, ...(indoor ? { doorway_boundary_c: indoor } : {}) };
}

const usable = (source: SharedHeatSource, n: number): boolean => finite(source.rate) && source.rate > 0 && (source.form === "runs" || source.form === "kwh") &&
  series(source.counted_c_per_h, n) && series(source.taken_c, n) && finite(source.boundary_per_c);
