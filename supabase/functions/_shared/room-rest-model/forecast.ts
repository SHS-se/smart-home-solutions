/**
 * Room resting-temperature model: what the fitted numbers mean and predict.
 *
 * Everything shown to the user and everything handed to the planner is
 * computed here from the same RoomRestModel. No coefficient is edited between
 * the fit and the plan.
 */
import type { DynamicThermalZoneModel } from "../planner/models/room/thermal.ts";
import { connectedHeaterAt, REST_REFERENCE_C, type RoomRestModel } from "./fit.ts";
import { dayMeanOutdoor, type HourlyRoomSeries } from "./hourly.ts";
import { hourlyWallIrradiance, type SunLocation } from "./sun.ts";

export interface RoomRestConditions {
  outdoor_c: number;
  /** Connected-room temperatures in the model's peer order. */
  peer_c: readonly number[];
  heater_kw: number;
  /** Warming in these conditions that does not depend on the room's own temperature, °C per hour:
   * the sun's (sunWarmingCPerH) and the surroundings' (surroundingsWarmingCPerH). Absent is none. */
  sun_c_per_h?: number;
}

export interface RoomRestState {
  temperature_c: number;
  /** Heater power as the room currently feels it through the delay, kW. */
  delayed_kw: number;
}

/** Warming rate from the surroundings and the sun at 0 °C room temperature, °C/h. */
function forcing(model: RoomRestModel, outdoorC: number, peerC: readonly number[], sunCPerH = 0): number {
  let value = model.constant_c_per_h + model.outdoor_per_h * outdoorC + model.unobserved_per_h * REST_REFERENCE_C + sunCPerH;
  for (let j = 0; j < model.peers_per_h.length; j++) value += model.peers_per_h[j] * peerC[j];
  return value;
}

/**
 * The model for a known door: each connection whose exchange depends on its
 * door is given the exchange for `openShare` of the time open (1 open, 0 shut,
 * between for an expectation). A share that is unknown, or a connection not
 * named, keeps the figure the model holds for a door that is not known. The
 * result is an ordinary model with one figure per connection, which is what
 * every step, figure and plan is computed from.
 */
export function roomRestAtDoor(model: RoomRestModel, openShare: Readonly<Record<string, number | null | undefined>>): RoomRestModel {
  if (!model.doors?.length) return model;
  const peers = model.peers_per_h.map((rate, j) => {
    const door = model.doors!.find(entry => entry.peer === model.peers[j]), share = door ? openShare[door.peer] : null;
    return door && typeof share === "number" && Number.isFinite(share) ? Math.min(1, Math.max(0, share)) * door.open_per_h + (1 - Math.min(1, Math.max(0, share))) * door.shut_per_h : rate;
  });
  return { ...model, peers_per_h: peers, return_per_h: model.outdoor_per_h + model.unobserved_per_h + peers.reduce((sum, rate) => sum + rate, 0) };
}

/** Whether the room shows any warming from the sun. */
export const sunWarms = (model: RoomRestModel): boolean => model.sun !== null && model.sun.south + model.sun.east + model.sun.west > 0;

/** The sun's warming, °C per hour, for irradiance on the south, east and west walls (sun.ts). */
export const sunWarmingCPerH = (model: RoomRestModel, wallsWm2: readonly number[]): number =>
  model.sun ? model.sun.south * wallsWm2[0] + model.sun.east * wallsWm2[1] + model.sun.west * wallsWm2[2] : 0;

/** Whether the room's unmeasured surroundings follow the weather at all. */
export const surroundingsFollow = (model: RoomRestModel): boolean => (model.outdoor_day_per_h ?? 0) > 0;

/** Warming from the unmeasured surroundings at a mean outdoor temperature over the last day, °C per hour. */
export const surroundingsWarmingCPerH = (model: RoomRestModel, outdoorDayC: number): number => (model.outdoor_day_per_h ?? 0) * outdoorDayC;

/**
 * Each hour's warming from each connected heater the model uses, °C per hour, in the model's order.
 * NaN where that heater's electricity is unknown: an unknown hour is not an hour off. With
 * `carry`, an unknown hour takes the newest known hour before it, for a figure about "right now"
 * when a connected room's history has not caught up. Empty for a model that uses none.
 */
export function hourlyConnectedHeaterWarming(series: HourlyRoomSeries, model: RoomRestModel, carry = false): Float64Array[] {
  return (model.connected_heaters ?? []).map(rate => {
    const kw = series.peer_heater_kw?.[series.peers.indexOf(rate.peer)], out = new Float64Array(series.room_c.length).fill(NaN);
    if (!kw) return out;
    let last = NaN;
    for (let t = 0; t < out.length; t++) {
      const drive = connectedHeaterAt(kw, rate.form, t);
      if (!Number.isNaN(drive)) last = drive * (rate.form === "runs" ? rate.c_per_h_running ?? 0 : rate.c_per_kwh ?? 0);
      out[t] = Number.isNaN(drive) ? carry ? last : NaN : last;
    }
    return out;
  });
}

/** Each hour's warming that does not depend on the room's own temperature: the
 * sun's, the surroundings' and that of the connected heaters the model uses. NaN
 * where the model needs a reading that is unknown: irradiance, three quarters of
 * the last day's outdoor temperature, or a connected heater's electricity. */
export function hourlyGivenWarming(series: HourlyRoomSeries, model: RoomRestModel, location: SunLocation | null | undefined, carryConnected = false): Float64Array {
  const out = hourlySunWarming(series, model, location);
  if (surroundingsFollow(model)) {
    const day = dayMeanOutdoor(series.outdoor_c);
    for (let t = 0; t < out.length; t++) out[t] += surroundingsWarmingCPerH(model, day[t]);
  }
  for (const warming of hourlyConnectedHeaterWarming(series, model, carryConnected)) for (let t = 0; t < out.length; t++) out[t] += warming[t];
  return out;
}

/** Each hour's warming from the sun, °C per hour. Zero throughout for a room
 * the sun does not warm; NaN where the model needs irradiance that is unknown,
 * or the home's location is: unknown irradiance is not darkness. */
export function hourlySunWarming(series: HourlyRoomSeries, model: RoomRestModel, location: SunLocation | null | undefined): Float64Array {
  const out = new Float64Array(series.room_c.length);
  if (!sunWarms(model)) return out;
  if (!location) return out.fill(NaN);
  const walls = hourlyWallIrradiance(series, location);
  for (let t = 0; t < out.length; t++) out[t] = sunWarmingCPerH(model, [walls[0][t], walls[1][t], walls[2][t]]);
  return out;
}

/** Where the room settles with its heater off. Null when the room shows no
 * measurable return, so no resting temperature exists. */
export function restTemperature(model: RoomRestModel, outdoorC: number, peerC: readonly number[], sunCPerH = 0): number | null {
  return model.return_per_h > 1e-9 ? forcing(model, outdoorC, peerC, sunCPerH) / model.return_per_h : null;
}

/** Temperature change per hour with the heater off, °C/h; negative is cooling. */
export const heaterOffChangeCPerH = (model: RoomRestModel, temperatureC: number, outdoorC: number, peerC: readonly number[], sunCPerH = 0): number =>
  forcing(model, outdoorC, peerC, sunCPerH) - model.return_per_h * temperatureC;

/** Hours for half of a gap to the resting temperature to close. */
export const returnHalfLifeH = (model: RoomRestModel): number | null =>
  model.return_per_h > 1e-9 ? Math.LN2 / model.return_per_h : null;

/**
 * The heater's warming per kWh at an outdoor temperature. One figure for a
 * heater whose kWh is a kWh of heat in any weather. For a heat pump, a line
 * over the outdoor temperatures it has run in, held at the nearer end's figure
 * outside them. Without a temperature it is the cold end's figure, the least
 * the history shows.
 */
export function heaterCPerKwh(model: RoomRestModel, outdoorC?: number | null): number {
  const heater = model.heater;
  if (!heater) return 0;
  const line = heater.outdoor;
  if (!line || typeof outdoorC !== "number" || !Number.isFinite(outdoorC)) return heater.c_per_kwh;
  return heater.c_per_kwh + line.c_per_kwh_per_c * (Math.min(line.to_c, Math.max(line.from_c, outdoorC)) - line.from_c);
}

/** Steady temperature above rest per kW of continuous heating, at an outdoor temperature for a heat pump. */
export const steadyLiftCPerKw = (model: RoomRestModel, outdoorC?: number | null): number | null =>
  model.heater && model.return_per_h > 1e-9 ? heaterCPerKwh(model, outdoorC) / model.return_per_h : null;

/** Continuous power that holds `targetC`; 0 when the room rests at or above it.
 * Null when the heater has no effect or the room has no measurable return. */
export function holdingPowerKw(model: RoomRestModel, targetC: number, outdoorC: number, peerC: readonly number[], sunCPerH = 0): number | null {
  const rest = restTemperature(model, outdoorC, peerC, sunCPerH), lift = steadyLiftCPerKw(model, outdoorC);
  if (rest === null || lift === null || !(lift > 0)) return null;
  return Math.max(0, targetC - rest) / lift;
}

/** Exact response to constant conditions over `hours`. */
export function stepRoomRest(model: RoomRestModel, state: RoomRestState, conditions: RoomRestConditions, hours: number): RoomRestState {
  const k = model.return_per_h, gain = heaterCPerKwh(model, conditions.outdoor_c), lag = model.heater?.lag_h ?? 0;
  const power = conditions.heater_kw, drive = forcing(model, conditions.outdoor_c, conditions.peer_c, conditions.sun_c_per_h ?? 0) + gain * power;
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
 * to drop or keep. The warming the room is given whatever its own temperature
 * (the sun on its walls and the surroundings that follow the weather) is not
 * in this form: the planner's solar series is one for the whole plan, in
 * W/m², so each room's warming in °C per hour travels in the room's own
 * series instead (planning.ts, `given_c_per_h`). `given_mean_c_per_h` is the
 * fitted mean of that warming, which stands in where there is no forecast.
 */
export function plannerRoomModel(model: RoomRestModel): {
  model: DynamicThermalZoneModel;
  /** Boundary ("house") temperature for one interval; null when the room has no such exchange. */
  boundary_c: (peerC: readonly number[]) => number | null;
  given_mean_c_per_h: number;
} {
  const house = model.return_per_h - model.outdoor_per_h, coupled = house > 1e-9;
  const interior = (peerC: readonly number[]) => forcing(model, 0, peerC);
  // A heat pump's line is stated from its warm end, where its warming per kWh is largest and
  // above zero whenever the heater warms the room at all; the planner holds it at both ends.
  const line = model.heater?.outdoor, gain = line ? heaterCPerKwh(model, line.to_c) : model.heater?.c_per_kwh ?? 0;
  return {
    model: {
      response_family: "finite",
      gain_c_per_wh: gain / 1000,
      cooling_constant_per_h: model.outdoor_per_h,
      house_coupling_per_h: coupled ? house : 0,
      background_gain_c_per_h: coupled ? 0 : model.constant_c_per_h + model.unobserved_per_h * REST_REFERENCE_C,
      solar_gain_c_per_h_per_wm2: null,
      solar_mean_w_per_m2: null,
      heat_lag_h: model.heater?.lag_h ?? 0,
      ...(line && gain > 0 ? { gain_reference_outdoor_c: line.to_c, gain_outdoor_slope_per_c: line.c_per_kwh_per_c / gain,
        gain_outdoor_range_c: [line.from_c, line.to_c] as [number, number] } : {}),
      thermal_capacity_wh_per_c: gain > 0 ? 1000 / gain : null,
      heat_loss_w_per_c: gain > 0 ? 1000 * model.return_per_h / gain : null,
      time_constant_h: model.return_per_h > 1e-9 ? 1 / model.return_per_h : null,
      heating_rate_c_per_h: model.heater ? gain * model.heater.rated_kw : null,
      r2: model.fit.r2,
      sample_count: model.fit.hours,
      residual_std_c: model.fit.residual_c_per_h,
    },
    boundary_c: peerC => coupled ? interior(peerC) / house : null,
    given_mean_c_per_h: (sunWarms(model) ? model.sun!.mean_c_per_h : 0) + (surroundingsFollow(model) ? model.outdoor_day_mean_c_per_h ?? 0 : 0),
  };
}
