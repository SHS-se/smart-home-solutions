/**
 * A heat pump's draw while it heats at its own setting, learned from the room's stored hours.
 *
 * Decided 4 December 2026 and subject to change; see
 * docs/energy-optimisation/room-heat-pump-model.md, "Heat pump runs".
 *
 * At its own setting the unit draws more while the room is cold and ramps down as
 * it warms. This is that, as a straight line: the hour's metered kW against the
 * room's temperature the hour before and the hour's outdoor temperature, over the
 * hours in the middle of a run (the unit heated in the hour before, the hour itself
 * and the hour after), weighted by recency as the room model is. A first or last
 * hour of a run is only partly run, so it is left out.
 *
 * No line is stored when there is too little to draw one through, or when the draw
 * does not fall as the room warms; the room is then planned as before. That is the
 * choice of what to plan with, not a gate: nothing is left out of a plan.
 */
import { HEAT_PUMP_DRAW_METHOD, type HeatPumpDrawResponse } from "../planner/models/room/heat-pump-draw.ts";
import type { HourlyRoomSeries } from "./hourly.ts";

/** Below this mean kW the compressor did not run (fan and electronics only); planner/heat-pump-draw.ts STANDBY_W. */
const RUNNING_KW = 0.1;
/** Fewest hours in the middle of a run to draw a line through. */
export const DRAW_MIN_HOURS = 24;
/** Narrowest spread of the room's temperature over those hours for its slope to mean anything, °C. */
export const DRAW_MIN_ROOM_SPREAD_C = 1;
/** Share of the hours left out at each end of a temperature range, so one freak hour does not set it. */
const RANGE_TAIL = 0.05;

const quantile = (sorted: readonly number[], share: number) =>
  sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(share * (sorted.length - 1))))];

/** Weighted least squares on the columns given; null when it cannot be solved. */
function solve(rows: readonly number[][], y: readonly number[], w: readonly number[]): number[] | null {
  const p = rows[0]?.length ?? 0;
  const a = Array.from({ length: p }, () => new Array<number>(p + 1).fill(0));
  rows.forEach((x, i) => {
    for (let r = 0; r < p; r++) {
      for (let c = 0; c < p; c++) a[r][c] += w[i] * x[r] * x[c];
      a[r][p] += w[i] * x[r] * y[i];
    }
  });
  for (let c = 0; c < p; c++) {
    let pivot = c;
    for (let r = c + 1; r < p; r++) if (Math.abs(a[r][c]) > Math.abs(a[pivot][c])) pivot = r;
    if (!(Math.abs(a[pivot][c]) > 1e-12)) return null;
    [a[c], a[pivot]] = [a[pivot], a[c]];
    for (let r = 0; r < p; r++) {
      if (r === c) continue;
      const factor = a[r][c] / a[c][c];
      for (let k = c; k <= p; k++) a[r][k] -= factor * a[c][k];
    }
  }
  return a.map((row, r) => row[p] / row[r]);
}

/** The heat pump's draw line from a room's hours ready for the fit (heating direction already settled). */
export function fitHeatPumpDraw(series: Pick<HourlyRoomSeries, "room_c" | "outdoor_c" | "heater_kw">,
  options: { recency_half_life_days?: number | null } = {}): HeatPumpDrawResponse | null {
  const { room_c: room, outdoor_c: outdoor, heater_kw: kw } = series, n = kw.length;
  const running = (t: number) => t >= 0 && t < n && kw[t] >= RUNNING_KW;
  const at: number[] = [];
  for (let t = 1; t + 1 < n; t++) {
    if (running(t - 1) && running(t) && running(t + 1) && Number.isFinite(room[t - 1]) && Number.isFinite(outdoor[t])) at.push(t);
  }
  if (at.length < DRAW_MIN_HOURS) return null;
  const rooms = at.map(t => room[t - 1]).sort((a, b) => a - b), outdoors = at.map(t => outdoor[t]).sort((a, b) => a - b);
  const roomRange: [number, number] = [quantile(rooms, RANGE_TAIL), quantile(rooms, 1 - RANGE_TAIL)];
  const outdoorRange: [number, number] = [quantile(outdoors, RANGE_TAIL), quantile(outdoors, 1 - RANGE_TAIL)];
  if (roomRange[1] - roomRange[0] < DRAW_MIN_ROOM_SPREAD_C) return null;
  const halfLife = options.recency_half_life_days, newest = n - 1;
  const weight = at.map(t => halfLife && halfLife > 0 ? Math.pow(0.5, (newest - t) / (halfLife * 24)) : 1);
  const total = weight.reduce((sum, value) => sum + value, 0);
  const meanRoom = at.reduce((sum, t, i) => sum + weight[i] * room[t - 1], 0) / total;
  const meanOutdoor = at.reduce((sum, t, i) => sum + weight[i] * outdoor[t], 0) / total;
  const watts = at.map(t => kw[t] * 1000);
  // Centred on the weighted means, so the intercept is the draw there.
  let coefficients = solve(at.map(t => [1, room[t - 1] - meanRoom, outdoor[t] - meanOutdoor]), watts, weight);
  // A draw that rises with the outdoor temperature is not a heat pump's; the line is then the room's alone.
  if (coefficients && coefficients[2] > 0) {
    const roomOnly = solve(at.map(t => [1, room[t - 1] - meanRoom]), watts, weight);
    coefficients = roomOnly ? [roomOnly[0], roomOnly[1], 0] : null;
  }
  if (!coefficients || !(coefficients[0] > 0) || !(coefficients[1] < 0)) return null;
  const [w, perRoom, perOutdoor] = coefficients;
  const error = at.reduce((sum, t, i) =>
    sum + weight[i] * Math.abs(w + perRoom * (room[t - 1] - meanRoom) + perOutdoor * (outdoor[t] - meanOutdoor) - watts[i]), 0) / total;
  const round = (value: number, places: number) => Math.round(value * 10 ** places) / 10 ** places;
  return { method: HEAT_PUMP_DRAW_METHOD, w: round(w, 1), reference_room_c: round(meanRoom, 3), reference_outdoor_c: round(meanOutdoor, 3),
    w_per_room_c: round(perRoom, 2), w_per_outdoor_c: round(perOutdoor, 2),
    room_range_c: [round(roomRange[0], 2), round(roomRange[1], 2)], outdoor_range_c: [round(outdoorRange[0], 2), round(outdoorRange[1], 2)],
    hours: at.length, error_w: round(error, 1) };
}
