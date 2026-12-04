/**
 * A heat pump's learned draw while it heats at its own setting: the unit's
 * electrical response, by the room's temperature at the start of a quarter and
 * the outdoor temperature. Physics only: no search, fitting or prices.
 *
 * Decided 4 December 2026 and subject to change; see
 * docs/energy-optimisation/room-heat-pump-model.md, "Heat pump runs".
 * Learned by room-rest-model/heat-pump-draw.ts; planned by planner/heat-pump-room.ts.
 */

export const HEAT_PUMP_DRAW_METHOD = "room_heat_pump_draw_v1";


/** A heat pump's learned draw while it heats at its own setting: a straight line in the room's
 * and the outdoor temperature, held at the nearer end outside the temperatures it was measured over. */
export interface HeatPumpDrawResponse {
  method: typeof HEAT_PUMP_DRAW_METHOD;
  /** Draw at the reference temperatures, W. */
  w: number;
  reference_room_c: number;
  reference_outdoor_c: number;
  /** W per °C of the room's temperature at the start of a quarter; negative: less as the room warms. */
  w_per_room_c: number;
  /** W per °C outdoors; zero or negative. */
  w_per_outdoor_c: number;
  /** The room and outdoor temperatures the line was measured over, coldest first. */
  room_range_c: [number, number];
  outdoor_range_c: [number, number];
  /** Hours the line was fitted on, and its mean absolute error on them, W. */
  hours: number;
  error_w: number;
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const range = (value: unknown): value is [number, number] =>
  Array.isArray(value) && value.length === 2 && finite(value[0]) && finite(value[1]) && value[0] <= value[1];

/** A stored response as planning may use it; anything malformed is none, and the room is planned as before. */
export function isHeatPumpDrawResponse(value: unknown): value is HeatPumpDrawResponse {
  const r = value as HeatPumpDrawResponse | null;
  return !!r && typeof r === "object" && r.method === HEAT_PUMP_DRAW_METHOD &&
    [r.w, r.reference_room_c, r.reference_outdoor_c, r.w_per_room_c, r.w_per_outdoor_c, r.hours, r.error_w].every(finite) &&
    r.w > 0 && r.w_per_room_c < 0 && r.w_per_outdoor_c <= 0 && range(r.room_range_c) && range(r.outdoor_range_c);
}

/** What the unit draws while heating, W: never below zero, and outside the measured temperatures
 * the nearer end's figure. An unknown outdoor temperature is taken at the cold end, where it draws most. */
export function heatPumpDrawW(response: HeatPumpDrawResponse, roomC: number, outdoorC: number | null | undefined): number {
  const room = Math.min(response.room_range_c[1], Math.max(response.room_range_c[0], roomC));
  const outdoor = finite(outdoorC)
    ? Math.min(response.outdoor_range_c[1], Math.max(response.outdoor_range_c[0], outdoorC))
    : response.outdoor_range_c[0];
  return Math.max(0, response.w + response.w_per_room_c * (room - response.reference_room_c) +
    response.w_per_outdoor_c * (outdoor - response.reference_outdoor_c));
}

/** The most the line ever draws: the cold end of both ranges. */
export const heatPumpDrawMaxW = (response: HeatPumpDrawResponse): number =>
  heatPumpDrawW(response, response.room_range_c[0], response.outdoor_range_c[0]);
