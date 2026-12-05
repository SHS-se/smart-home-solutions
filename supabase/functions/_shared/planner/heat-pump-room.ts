/**
 * A room heated only by a heat pump at its own setting: which quarters it heats.
 *
 * Decided 4 December 2026 and subject to change; see
 * docs/energy-optimisation/room-heat-pump-model.md, "Heat pump runs".
 *
 * The control is two states: Heat at the unit's own setting, or Off. Nothing
 * here chooses a thermostat temperature. A heating quarter draws what the
 * unit's learned draw response gives for the room's temperature at the start
 * of the quarter and the outdoor temperature, so the draw is worked out inside
 * the search from each candidate's own temperature. The heat pump's model
 * states how much electricity a start counts as; the search charges it at the
 * quarter's import price, so the unit stops and restarts only where that saves
 * more. That figure is a scheduling preference and never part of a cost.
 *
 * Nothing here fits, reads a database or imports from outside the planner.
 */

import { heatPumpDrawW, type HeatPumpDrawResponse } from "./models/room/heat-pump-draw.ts";

/**
 * Electricity a heat pump's start counts as, kWh. A scheduling preference
 * stated by the heat pump model, not measured wear and not a fee: accepted by
 * the owner as a starting value on 4 December 2026, subject to change.
 */
export const HEAT_PUMP_START_KWH = 0.75;

/** One quarter as the search needs it. The room's transition has no delayed heat:
 * next = decay·T + offset_c + gain_c_per_w·W. */
export interface HeatPumpRoomQuarter {
  hours: number;
  decay: number;
  offset_c: number;
  gain_c_per_w: number;
  outdoor_c: number | null;
  /** The room temperature the quarter must end at or above. */
  required_c: number;
  room_floor_c?: number;
  room_floor_maximum_w?: number;
  fixed_goal_c?: number;
  /** The most the room may draw this quarter, W. */
  maximum_w: number;
  /** A retained or committed instruction: the unit heats (true) or not (false) whatever the search finds. */
  fixed: boolean | null;
  import_sek_per_kwh: number;
  export_sek_per_kwh: number;
  /** Forecast solar left over, W; heating it covers is priced at the export price. */
  surplus_w: number;
}

export interface HeatPumpRoomPlan {
  heating: boolean[];
  /** What the unit draws in each quarter, W; zero where it does not heat. */
  power_w: number[];
  /** What it would draw in each quarter were it heating, from the room's planned temperature at the quarter's start, W. */
  draw_w: number[];
  /** The room at the end of each quarter. */
  temperature_c: number[];
  shortfall_c: number[];
  starts: number;
  room_targets_c?: number[];
}

/** Weight of a degree of comfort shortfall, the same as every other room's (planner-core room_policy.rs). */
const SHORTFALL_WEIGHT = 10_000;
const GRID_STEP_C = 0.05;

function energyCost(q: HeatPumpRoomQuarter, watts: number): number {
  const covered = Math.min(watts, Math.max(0, q.surplus_w));
  return q.hours / 1000 * (q.export_sek_per_kwh * covered + q.import_sek_per_kwh * (watts - covered));
}

/** Compile a finite room goal from a candidate opportunity and replay the same latch.
 * The learned electrical draw remains quarter-start based, as in the search. */
export function projectHeatPumpControl(q: HeatPumpRoomQuarter, initialC: number, before: boolean, opportunity: boolean, draw: number, certify = true) {
  const floor = q.room_floor_c!;
  const steps = Math.ceil(q.hours * 60);
  const decay = steps ? Math.pow(q.decay, 1 / steps) : 1;
  const share = steps ? q.decay === 1 ? 1 / steps : (1 - decay) / (1 - q.decay) : 0;
  const fixedGoal = !opportunity || q.fixed_goal_c == null ? undefined : Math.max(floor, q.fixed_goal_c);
  const replay = (goal?: number) => {
    let temperature = initialC, heating = before, energySteps = 0, starts = 0, offMax = -Infinity, onMax = -Infinity;
    const observe = () => { if (heating) onMax = Math.max(onMax, temperature); else offMax = Math.max(offMax, temperature); };
    for (let k = 0; k < steps; k++) {
      if (opportunity) observe();
      const target = opportunity ? goal : floor;
      const requested = target === undefined || temperature < target + (heating ? .25 : 0);
      const on = requested && (draw <= (q.room_floor_maximum_w ?? q.maximum_w) + 1e-6 || q.fixed === true && opportunity);
      if (on && !heating) starts++;
      energySteps += Number(on);
      temperature = decay * temperature + share * (q.offset_c + q.gain_c_per_w * (on ? draw : 0));
      heating = on;
    }
    if (opportunity) observe();
    return {temperature, heating, power_w: steps ? draw * energySteps / steps : 0, starts, offMax, onMax};
  };
  const projected = replay(fixedGoal);
  const accepts = (goal: number) => projected.offMax < goal && projected.onMax < goal + .25;
  const lower = Math.max(projected.offMax, projected.onMax - .25);
  let goal = fixedGoal ?? (!opportunity || accepts(floor) ? floor : (Math.floor(lower * 10) + 1) / 10);
  if (fixedGoal === undefined && !accepts(goal)) goal += .1;
  if (!certify) return {...projected, goal_c: goal};
  // The chosen target is an instruction: the finite-controller replay must
  // produce the same power, starts and state as its economic opportunity.
  const finite = replay(goal);
  if (finite.temperature !== projected.temperature || finite.heating !== projected.heating ||
      finite.power_w !== projected.power_w || finite.starts !== projected.starts) {
    throw new Error("Heat pump room goal does not reproduce its heating trace");
  }
  return {...finite, goal_c: goal};
}

/**
 * The cheapest heat/off programme that meets comfort, with a start counted as
 * `startKwh` at its quarter's import price. `heatingBefore` is whether the unit
 * heated in the quarter before the plan. Never throws for a finite input.
 */
export function planHeatPumpRoom(startC: number, heatingBefore: boolean, quarters: readonly HeatPumpRoomQuarter[],
  response: HeatPumpDrawResponse, startKwh = HEAT_PUMP_START_KWH): HeatPumpRoomPlan {
  const n = quarters.length;
  let low = startC, high = startC;
  for (const q of quarters) { low = Math.min(low, q.required_c); high = Math.max(high, q.required_c); }
  low -= 3; high += 4;
  const size = Math.max(2, Math.ceil((high - low) / GRID_STEP_C) + 1);
  const read = (table: Float64Array, temperature: number): number => {
    const x = Math.min(size - 1 - 1e-9, Math.max(0, (temperature - low) / GRID_STEP_C)), j = Math.floor(x), f = x - j;
    return table[j] * (1 - f) + table[j + 1] * f;
  };
  // values[i][p]: cost from the start of quarter i on, with the unit heating (p = 1) or not in the quarter before.
  const values: [Float64Array, Float64Array][] = new Array(n + 1);
  values[n] = [new Float64Array(size), new Float64Array(size)];
  const choose = (i: number, temperature: number, before: boolean, certify = false) => {
    const q = quarters[i], next = values[i + 1];
    if (q.room_floor_c !== undefined) {
      const draw = heatPumpDrawW(response, temperature, q.outdoor_c);
      const evaluate = (opportunity: boolean) => {
        const projected = projectHeatPumpControl(q, temperature, before, opportunity, draw, certify);
        const value = energyCost(q, projected.power_w) + SHORTFALL_WEIGHT * Math.max(0, q.required_c - projected.temperature) +
          projected.starts * startKwh * q.import_sek_per_kwh + read(next[Number(projected.heating)], projected.temperature);
        return {...projected, heat: opportunity, value, draw};
      };
      if (q.fixed !== null) return evaluate(q.fixed);
      const off = evaluate(false);
      if (draw > q.maximum_w + 1e-6) return off;
      const on = evaluate(true);
      return on.value < off.value - 1e-9 || Math.abs(on.value - off.value) <= 1e-9 && before ? on : off;
    }
    const passive = q.decay * temperature + q.offset_c;
    const off = SHORTFALL_WEIGHT * Math.max(0, q.required_c - passive) + read(next[0], passive);
    const draw = heatPumpDrawW(response, temperature, q.outdoor_c), heated = passive + q.gain_c_per_w * draw;
    const allowed = q.fixed === true || (q.fixed !== false && draw <= q.maximum_w + 1e-6);
    const on = allowed ? energyCost(q, draw) + SHORTFALL_WEIGHT * Math.max(0, q.required_c - heated) +
      (before || q.hours === 0 ? 0 : startKwh * q.import_sek_per_kwh) + read(next[1], heated) : Infinity;
    // A retained Off is kept; otherwise, at equal value, the unit keeps doing what it did.
    const heat = q.fixed === false ? false : q.fixed === true ? true
      : on < off - 1e-9 || (Math.abs(on - off) <= 1e-9 && before);
    return { heat, value: heat ? on : off, draw, temperature: heat ? heated : passive, power_w: heat ? draw : 0,
      heating: heat, starts: heat && !before && q.hours > 0 ? 1 : 0, goal_c: undefined };
  };
  for (let i = n - 1; i >= 0; i--) {
    const row: [Float64Array, Float64Array] = [new Float64Array(size), new Float64Array(size)];
    for (let j = 0; j < size; j++) {
      const temperature = low + j * GRID_STEP_C;
      row[0][j] = choose(i, temperature, false).value;
      row[1][j] = choose(i, temperature, true).value;
    }
    values[i] = row;
  }
  // Forward from the measured start, each quarter chosen again at the room's exact temperature.
  const plan: HeatPumpRoomPlan = { heating: [], power_w: [], draw_w: [], temperature_c: [], shortfall_c: [], starts: 0 };
  let temperature = startC, before = heatingBefore;
  for (let i = 0; i < n; i++) {
    const step = choose(i, temperature, before, true);
    plan.starts += step.starts;
    plan.heating.push(step.heat);
    plan.draw_w.push(step.draw);
    plan.power_w.push(step.power_w);
    if (step.goal_c !== undefined) (plan.room_targets_c ??= []).push(step.goal_c);
    temperature = step.temperature;
    plan.temperature_c.push(temperature);
    plan.shortfall_c.push(Math.max(0, quarters[i].required_c - temperature));
    if (quarters[i].hours > 0) before = step.heating;
  }
  return plan;
}

/**
 * The room left to the unit's own thermostat for comparison: Heat whenever the room is below
 * the quarter's target and the draw fits, at the draw the response gives. Retained instructions hold.
 */
export function heatPumpRoomBaseline(startC: number, quarters: readonly HeatPumpRoomQuarter[], targetsC: readonly number[],
  response: HeatPumpDrawResponse): { power_w: number[]; temperature_c: number[] } {
  const power_w: number[] = [], temperature_c: number[] = [];
  let temperature = startC;
  quarters.forEach((q, i) => {
    const draw = heatPumpDrawW(response, temperature, q.outdoor_c);
    const heat = q.fixed ?? (temperature < targetsC[i] && draw <= q.maximum_w + 1e-6);
    const watts = heat ? draw : 0;
    temperature = q.decay * temperature + q.offset_c + q.gain_c_per_w * watts;
    power_w.push(watts);
    temperature_c.push(temperature);
  });
  return { power_w, temperature_c };
}
