import { roomPlanClock } from "./planner/models/room/state.ts";
import { roomOutdoorSeries } from "./room-outdoor.ts";
import { heatingDraw } from "./planner/weather-heating.ts";
import {
  heatingModelRuns,
  type HeatingModelSource,
} from "./planner/heating-bands.ts";
import {
  backgroundRateForSlot,
  roomTransition,
} from "./planner/models/room/thermal.ts";
import {
  isThermostat,
  type ThermostatInput,
} from "./planner/thermostat.ts";
import type { RoomHeatingPlan, RoomQuarter } from "./room-heating-schedule.ts";
import type {
  Member,
  Retained,
  RoomPrices,
  RoomServices,
  Zone,
} from "./rules-room-services.ts";
import type { OptimisationSnapshot } from "./planner/planning-contracts.ts";
import type { DeviceCommand } from "./planner/device-commands.ts";
import { roomHeater, roomHeaterDraw, roomHeaterRun, roomHeaterRunDraw, roomHeaterState, roomHeaterCommand, type RoomHeater } from "./planner/room-heater.ts";
import { advanceRun, runHour, RUNNING_HOUR } from "./planner/heat-pump-draw.ts";
import { projectThermostatQuarter, type ThermostatRoomState } from "./planner/thermostat.ts";

/** Verification forecasts the same interval heating it would execute in Controlling. */
export function schedulableRoomThermostat(member: Member, scope: OptimisationSnapshot["operating_scope"]):
  member is Member & { thermostat: ThermostatInput } {
  const native = member.thermostat;
  if (!isThermostat(native)) return false;
  // An interval command must be expressible in both directions on this native
  // surface. Otherwise retain settings and measured demand rather than promise
  // an OFF state that a thermostat at its frost minimum cannot carry out.
  if (native.current_temperature_c - 1 <= native.minimum_c ||
    native.current_temperature_c + 1 >= native.maximum_c) return false;
  if (native.hvac_action !== "off") return true;
  const mode = scope?.modes[scope.device_owners[member.key]];
  return member.category === "heating" && native.can_activate_heat === true &&
    (mode === "controlling" || mode === "control_verification");
}

/** Empirical room thermostats and comfort relays keep their measured duty profile.
 * An explicit retained switch instead fixes the relay's electrical state. */
export function empiricalHeaterWatts(member: Member, slot: number, retained?: DeviceCommand, outdoorC: number | null = null): number {
  const heater = roomHeater(member);
  const state = heater ? roomHeaterState(heater, retained) : undefined;
  if (state !== undefined) return state ? roomHeaterDraw(heater!, outdoorC)?.watts ?? heater!.power.on_w : 0;
  return Math.max(0, member.forecast_w_by_slot[slot]);
}

export function electricalSource(
  member: Member,
  draw: ReturnType<typeof heatingDraw>,
  run?: { hour: number; band_c: number; revision: number },
): HeatingModelSource {
  const point = draw?.band;
  return run
    ? { kind: "heat_pump_run", ...run }
    : point
    ? { kind: "band", band_c: point.band_c, revision: point.revision }
    : draw?.anchors_c
    ? {
      kind: "weather_curve",
      revision: draw.reference ?? member.weather_heating?.revision ?? null,
      anchors_c: draw.anchors_c,
    }
    : member.active_power_w != null
    ? {
      kind: "running_power",
      watts: member.active_power_w,
      ...member.running_power_model,
    }
    : { kind: "empirical" };
}

export function compileRoomSchedule(
  snapshot: OptimisationSnapshot,
  zone: Zone,
  controlled: Member[],
  retained: Retained,
  remaining: number[],
  surplus: number[],
  prices: RoomPrices | undefined,
  result: RoomServices,
) {
  const model = zone.model!, n = snapshot.slots.length;
  const outdoor = roomOutdoorSeries(snapshot);
  if (!outdoor) throw new Error("Room weather has no observed or forecast basis");
  const shared = snapshot.schema_version >= 12;
  const heaters = controlled.map(member => {
    const contract = roomHeater(member);
    if (!contract) throw new Error(`${member.name}: no supported room heating contract`);
    return contract;
  });
  // Native temperature settings are controller-owned. All planning inputs are
  // interval-constant heat, including Setpoint equipment.
  const electricalUse = controlled.map(() => [] as HeatingModelSource[]);
  const clock = roomPlanClock(snapshot);
  const quarters: RoomQuarter[] = snapshot.slots.map((_slot, i) => {
    const hours = clock.hours[i];
    const steps = Math.ceil(hours * 60);
    // One response throughout; the quarter's outdoor temperature is its input.
    const physics = model;
    const conditions = {
      hours,
      outdoor_c: outdoor[i],
      house_c: (zone.doorway_boundary_c ?? snapshot.house_temperature_c)?.[i],
      background_c_per_h: backgroundRateForSlot(
        physics,
        i,
        snapshot.solar_irradiance_w_per_m2,
        zone.passive_heat_c_per_h,
      ),
    };
    const maximum_w = Math.max(
      0,
      Math.min(zone.maximum_power_w_by_slot[i], remaining[i]),
    );
    // Steady running first: a heat pump's place in a run is known only once a
    // programme exists (followRunDraws below).
    const runningPower = heaters.map(heater => roomHeaterRunDraw(heater, conditions.outdoor_c, RUNNING_HOUR));
    if (zone.model_source) {
      controlled.forEach((member, j) => electricalUse[j].push(electricalSource(member, runningPower[j].weather, runningPower[j].run)));
    }
    const transition = roomTransition(physics, conditions);
    return {
      hours,
      steps,
      transition,
      step: roomTransition(physics, {
        ...conditions,
        hours: steps ? hours / steps : 0,
      }),
      required_c: Math.max(
        zone.comfort_min_c[i],
        zone.comfort_min_c[i + 1] ?? zone.comfort_min_c[i],
      ),
      maximum_c: zone.comfort_max_c[i],
      maximum_w,
      relay_w: runningPower.map(draw => draw.watts),
      fixed_relays: controlled.map((member, j) => roomHeaterState(heaters[j], retained[i]?.device_commands?.[member.key]) ?? null),
      fixed_targets_c: [],
      ...(shared ? { room_target: { preferred_c: zone.target_c[i], fixed_c: null, fixed_switches: [] } } : {}),
      import_sek_per_kwh: prices?.import_sek_per_kwh[i] ?? 1,
      export_sek_per_kwh: prices?.export_sek_per_kwh[i] ?? 1,
      surplus_w: surplus[i],
    };
  });
  if (zone.model_source) {
    (result.heating_model_use ??= {})[zone.key] = {
      thermal: [{ from: 0, through: n - 1, source: zone.model_source }],
      electrical: Object.fromEntries(
        controlled.map((
          member,
          i,
        ) => [member.key, heatingModelRuns(electricalUse[i])]),
      ),
    };
  }
  return { quarters, controlled, heaters, outdoor, interval_heaters: heaters.map(heater =>
    heater.power.kind === "fixed" ? {kind: "fixed" as const, on_w: heater.power.on_w} : {kind: "inverter" as const}) };
}

type RunDraw = ReturnType<typeof roomHeaterRunDraw>;

/**
 * What every quarter would draw from each heater under a programme, heating or
 * not: a heat pump's draw follows the hour of its run, counted from where the
 * unit stood at capture. An idle quarter carries what it would draw if it were
 * turned on, which is what a search weighing that quarter needs to know.
 */
export function programmeDraws(heaters: readonly RoomHeater[], outdoor: readonly (number | null)[],
  relaysOn: readonly (readonly boolean[])[]): RunDraw[][] {
  const runs = heaters.map(roomHeaterRun);
  return relaysOn.map((on, i) => heaters.map((heater, j) => {
    const draw = roomHeaterRunDraw(heater, outdoor[i], runHour(runs[j]));
    runs[j] = advanceRun(runs[j], on[j] === true);
    return draw;
  }));
}

const withDraws = (quarters: readonly RoomQuarter[], draws: readonly RunDraw[][]): RoomQuarter[] =>
  quarters.map((quarter, i) => ({ ...quarter, relay_w: draws[i].map(draw => draw.watts) }));

/** A programme carried through the room with the draws given, by the projector the search's own baseline uses. */
export function projectProgramme(zone: Zone, quarters: readonly RoomQuarter[], plan: RoomHeatingPlan): RoomHeatingPlan {
  let state: ThermostatRoomState = { temperature_c: zone.start_temperature_c!, stored_heat_c: zone.start_stored_heat_c ?? 0, heating_mask: 0 };
  const power_w: number[] = [], temperature_c: number[] = [], shortfall_c: number[] = [];
  quarters.forEach((quarter, i) => {
    const watts = quarter.relay_w.reduce((sum, draw, j) => sum + (plan.relays_on[i][j] ? draw : 0), 0);
    state = projectThermostatQuarter(quarter, [], state, [], watts).state;
    power_w.push(watts);
    temperature_c.push(state.temperature_c);
    shortfall_c.push(Math.max(0, quarter.required_c - state.temperature_c));
  });
  return { ...plan, power_w, temperature_c, shortfall_c };
}

/**
 * Let a heat pump's draw follow its runs (user requirement, 2 December 2026).
 *
 * The search chooses whole quarters and is given each quarter's draw before it
 * starts, but a heat pump's draw depends on the programme: more in the hours
 * after a start than once it runs steadily. So the first programme is searched
 * at steady draws, every quarter is then given the draw its place in that
 * programme's runs implies, and the search is repeated once on those. If the
 * second programme moved a run, its quarters are finally carried through the
 * room with the draws its own runs imply, so the published power, temperature
 * and comfort always belong to the published programme. Nothing here can fail
 * a plan: a second search that cannot be made keeps the first programme.
 */
export function followRunDraws(zone: Zone, compiled: { quarters: RoomQuarter[]; heaters: readonly RoomHeater[]; outdoor: readonly (number | null)[] },
  first: RoomHeatingPlan, search: (quarters: RoomQuarter[]) => RoomHeatingPlan): { quarters: RoomQuarter[]; plan: RoomHeatingPlan; draws: RunDraw[][] } {
  const { heaters, outdoor } = compiled;
  const implied = programmeDraws(heaters, outdoor, first.relays_on);
  const differs = (quarters: readonly RoomQuarter[], draws: readonly RunDraw[][], on?: readonly (readonly boolean[])[]) =>
    quarters.some((quarter, i) => quarter.relay_w.some((watts, j) => (!on || on[i][j]) && watts !== draws[i][j].watts));
  // No quarter draws anything but its steady figure: the first search already stands.
  if (!differs(compiled.quarters, implied)) return { quarters: compiled.quarters, plan: first, draws: implied };
  const labelled = withDraws(compiled.quarters, implied);
  let plan = first, searched = false;
  try {
    plan = search(labelled);
    searched = true;
  } catch (error) {
    console.warn("[ROOM-SCHEDULE] run-following search not made; the first programme is kept", zone.key, error instanceof Error ? error.message : String(error));
  }
  const draws = searched ? programmeDraws(heaters, outdoor, plan.relays_on) : implied;
  const quarters = withDraws(compiled.quarters, draws);
  return { quarters, draws, plan: searched && !differs(labelled, draws, plan.relays_on) ? plan : projectProgramme(zone, quarters, plan) };
}

export function storeRoomCommands(
  result: RoomServices,
  controlled: Member[],
  retained: Retained,
  plan: RoomHeatingPlan,
  quarters: RoomQuarter[],
) {
  for (const [index, member] of controlled.entries()) {
    const heater = roomHeater(member);
    if (!heater) throw new Error(`${member.name}: room heater contract changed`);
    result.commands[member.key] = [];
    result.power[member.key] = [];
    for (let i = 0; i < quarters.length; i++) {
      const heating = plan.relays_on[i][index];
      const held = retained[i]?.device_commands?.[member.key];
      result.commands[member.key].push(roomHeaterState(heater, held) !== undefined ? held! : roomHeaterCommand(heater, heating));
      result.power[member.key].push(heating ? quarters[i].relay_w[index] : 0);
    }
  }
}
