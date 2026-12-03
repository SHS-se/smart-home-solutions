/** Diagnostic heat balance along the unchanged room forecast, in °C, not thermal kWh. */
import type { RoomRestModel } from "./fit.ts";
import { heaterCPerKwh, heaterOffChangeCPerH, stepRoomRest, type RoomRestConditions, type RoomRestState } from "./forecast.ts";

export interface RoomRestContributions {
  heater_c: number;
  outdoor_c: number;
  solar_c: number;
  background_c: number;
  /** One signed transfer per connected room, in the model's peer order. */
  peers_c: number[];
}

export interface RoomRestDayBreakdown extends RoomRestContributions {
  hour: number;
  /** Elapsed forecast hours, ending at an observed temperature. Never scaled to a full day. */
  hours: number;
  measured_c: number;
  modeled_c: number;
}

/** `connectedCPerH`: what each connected room's heater gives this room directly, in the model's peer
 * order. It is credited to that connected room, beside the exchange with its air. */
export function stepRoomRestBreakdown(model: RoomRestModel, state: RoomRestState, conditions: RoomRestConditions,
  solarCPerH: number, hours: number, connectedCPerH: readonly number[] = []): { state: RoomRestState; contributions: RoomRestContributions } {
  const next = stepRoomRest(model, state, conditions, hours);
  const gain = heaterCPerKwh(model, conditions.outdoor_c), lag = model.heater?.lag_h ?? 0;
  const heater = gain * (conditions.heater_kw * hours + (lag > 0
    ? (state.delayed_kw - conditions.heater_kw) * lag * -Math.expm1(-hours / lag) : 0));
  const change = next.temperature_c - state.temperature_c;
  // Integrate dT/dt = forcing + heater - return*T. This recovers the exact
  // integral of the forecast temperature, including the heater's delayed heat.
  // With zero return, all exchange coefficients are zero and this integral is unused.
  const integral = model.return_per_h === 0 ? 0
    : (heaterOffChangeCPerH(model, 0, conditions.outdoor_c, conditions.peer_c, conditions.sun_c_per_h) * hours + heater - change) / model.return_per_h;
  const outdoor = model.outdoor_per_h * (conditions.outdoor_c * hours - integral);
  const peers = model.peers_per_h.map((rate, j) => rate * (conditions.peer_c[j] * hours - integral) + (connectedCPerH[j] ?? 0) * hours);
  const solar = solarCPerH * hours;
  // The remainder is the fitted constant and unmeasured surroundings, including
  // their slow weather response. Keep it separate from direct outdoor exchange.
  const background = change - heater - outdoor - solar - peers.reduce((sum, value) => sum + value, 0);
  return { state: next, contributions: { heater_c: heater, outdoor_c: outdoor, solar_c: solar, background_c: background, peers_c: peers } };
}
