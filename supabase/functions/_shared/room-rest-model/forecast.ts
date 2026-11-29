/**
 * Room resting-temperature model: what the fitted numbers mean and predict.
 *
 * Everything shown to the user and everything handed to the planner is
 * computed here from the same RoomRestModel. No coefficient is edited between
 * the fit and the plan.
 */
import type { DynamicThermalZoneModel } from "../planner/models/room/thermal.ts";
import { REST_REFERENCE_C, type RoomRestModel } from "./fit.ts";

export interface RoomRestConditions {
  outdoor_c: number;
  /** Connected-room temperatures in the model's peer order. */
  peer_c: readonly number[];
  heater_kw: number;
}

export interface RoomRestState {
  temperature_c: number;
  /** Heater power as the room currently feels it through the delay, kW. */
  delayed_kw: number;
}

/** Warming rate from the surroundings at 0 °C room temperature, °C/h. */
function forcing(model: RoomRestModel, outdoorC: number, peerC: readonly number[]): number {
  let value = model.constant_c_per_h + model.outdoor_per_h * outdoorC + model.unobserved_per_h * REST_REFERENCE_C;
  for (let j = 0; j < model.peers_per_h.length; j++) value += model.peers_per_h[j] * peerC[j];
  return value;
}

/** Where the room settles with its heater off. Null when the room shows no
 * measurable return, so no resting temperature exists. */
export function restTemperature(model: RoomRestModel, outdoorC: number, peerC: readonly number[]): number | null {
  return model.return_per_h > 1e-9 ? forcing(model, outdoorC, peerC) / model.return_per_h : null;
}

/** Temperature change per hour with the heater off, °C/h; negative is cooling. */
export const heaterOffChangeCPerH = (model: RoomRestModel, temperatureC: number, outdoorC: number, peerC: readonly number[]): number =>
  forcing(model, outdoorC, peerC) - model.return_per_h * temperatureC;

/** Hours for half of a gap to the resting temperature to close. */
export const returnHalfLifeH = (model: RoomRestModel): number | null =>
  model.return_per_h > 1e-9 ? Math.LN2 / model.return_per_h : null;

/** Steady temperature above rest per kW of continuous heating. */
export const steadyLiftCPerKw = (model: RoomRestModel): number | null =>
  model.heater && model.return_per_h > 1e-9 ? model.heater.c_per_kwh / model.return_per_h : null;

/** Continuous power that holds `targetC`; 0 when the room rests at or above it.
 * Null when the heater has no effect or the room has no measurable return. */
export function holdingPowerKw(model: RoomRestModel, targetC: number, outdoorC: number, peerC: readonly number[]): number | null {
  const rest = restTemperature(model, outdoorC, peerC), lift = steadyLiftCPerKw(model);
  if (rest === null || lift === null || !(lift > 0)) return null;
  return Math.max(0, targetC - rest) / lift;
}

/** Exact response to constant conditions over `hours`. */
export function stepRoomRest(model: RoomRestModel, state: RoomRestState, conditions: RoomRestConditions, hours: number): RoomRestState {
  const k = model.return_per_h, gain = model.heater?.c_per_kwh ?? 0, lag = model.heater?.lag_h ?? 0;
  const power = conditions.heater_kw, drive = forcing(model, conditions.outdoor_c, conditions.peer_c) + gain * power;
  const decay = Math.exp(-k * hours);
  // (1 − e^{−kh}) / k, continuous through k = 0.
  const effect = k * hours > 1e-9 ? -Math.expm1(-k * hours) / k : hours;
  let temperature = decay * state.temperature_c + drive * effect;
  if (!(lag > 0) || gain === 0) return { temperature_c: temperature, delayed_kw: power };
  const carry = Math.exp(-hours / lag), excess = state.delayed_kw - power, rate = k - 1 / lag;
  temperature += gain * excess * (Math.abs(rate) > 1e-9 ? (carry - decay) / rate : hours * decay);
  return { temperature_c: temperature, delayed_kw: power + excess * carry };
}

/** Temperatures at the end of each interval. */
export function simulateRoomRest(model: RoomRestModel, start: RoomRestState, conditions: readonly RoomRestConditions[], hours = 1): number[] {
  const out: number[] = [];
  let state = start;
  for (const row of conditions) {
    state = stepRoomRest(model, state, row, hours);
    out.push(state.temperature_c);
  }
  return out;
}

/**
 * The same model in the planner's existing room form, so the plan is driven by
 * exactly the coefficients above. Every non-outdoor exchange is folded into one
 * boundary temperature; nothing is left as a background term for the planner
 * to drop or keep.
 */
export function plannerRoomModel(model: RoomRestModel): {
  model: DynamicThermalZoneModel;
  /** Boundary ("house") temperature for one interval; null when the room has no such exchange. */
  boundary_c: (peerC: readonly number[]) => number | null;
} {
  const house = model.return_per_h - model.outdoor_per_h, coupled = house > 1e-9;
  const interior = (peerC: readonly number[]) => forcing(model, 0, peerC);
  const gain = model.heater?.c_per_kwh ?? 0;
  return {
    model: {
      response_family: "finite",
      gain_c_per_wh: gain / 1000,
      cooling_constant_per_h: model.outdoor_per_h,
      house_coupling_per_h: coupled ? house : 0,
      background_gain_c_per_h: coupled ? 0 : model.constant_c_per_h + model.unobserved_per_h * REST_REFERENCE_C,
      solar_gain_c_per_h_per_wm2: null,
      heat_lag_h: model.heater?.lag_h ?? 0,
      thermal_capacity_wh_per_c: gain > 0 ? 1000 / gain : null,
      heat_loss_w_per_c: gain > 0 ? 1000 * model.return_per_h / gain : null,
      time_constant_h: model.return_per_h > 1e-9 ? 1 / model.return_per_h : null,
      heating_rate_c_per_h: model.heater ? gain * model.heater.rated_kw : null,
      r2: model.fit.r2,
      sample_count: model.fit.hours,
      residual_std_c: model.fit.residual_c_per_h,
    },
    boundary_c: peerC => coupled ? interior(peerC) / house : null,
  };
}
