/**
 * The house as a whole: how the mean of a home's measured rooms cools, as planning and the Model tab read it.
 *
 * One fit per home (house-fit.ts), of the same equation a room has, with no connected rooms:
 *
 *   dT/dt = constant + outdoor·(T_out − T) + unobserved·(0 °C − T) + surroundings·T_day + heater·S
 *
 * where T is the mean of the home's room thermometers and S all its metered room heating. A plan uses it for
 * one thing: a connected room in Off mode is taken to cool from its present reading as an unheated house
 * does, instead of staying where it is (owner, 15 December 2026). The rooms' own models do not read it.
 *
 * Nothing here fits, reads a database or knows about vacation or Off mode, and nothing here may import a
 * module that reads a room's history (tests/planner-component-boundaries.test.ts). A stored fit that is not
 * sound is no fit: the caller then plans exactly as it did without one. Never throws.
 * See docs/energy-optimisation/room-rest-model.md, "The house as a whole".
 */
import type { ConnectedRoomCooling } from "./connected.ts";
import { REST_REFERENCE_C } from "./fit.ts";

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** A home's fit as it is stored (`energy_home_rest_models.model`). Rates are per hour, as a room's are. */
export interface HouseRestModel {
  version: 1;
  constant_c_per_h: number;
  outdoor_per_h: number;
  unobserved_per_h: number;
  /** Warming per °C of the last day's mean outdoor temperature, and its mean over the fitted hours. */
  outdoor_day_per_h: number;
  outdoor_day_mean_c_per_h: number;
  /** The share of the gap to the resting temperature closed per hour. */
  return_per_h: number;
  /** What a kWh of the home's metered room heating warms the mean of its rooms, °C; null when none is metered. */
  heater_c_per_kwh: number | null;
  /** Rooms whose thermometers make the mean, and how many of them have metered heating. */
  rooms: number;
  heated_rooms: number;
  /**
   * Each room's own curve, by room key: the same equation fitted to that room's thermometer alone against the
   * outdoors and all metered room heating. `return_per_h` is the share of a gap that room has been seen to
   * close per hour; a plan never takes a connected room to cool faster than that. A room with no metered
   * heater of its own also carries where it settles by itself with no room heating (`constant_c_per_h` and
   * the two outdoor rates, over `return_per_h`): such a room may be kept warm by something that is not
   * metered, and a plan never takes it to cool further than that. A room with a metered heater does not
   * carry it: its history is of a thermostat holding it, which says nothing of where it settles unheated.
   * Absent in a fit stored before it; a room not listed cools as the house does.
   */
  room_curves?: Record<string, HouseRoomCurve>;
  fit: { from_hour: number; to_hour: number; hours: number; residual_c_per_h: number; r2: number };
  /** The newest hour with the mean and the outdoor temperature, for the Model tab's figures; null when there is none. */
  latest: null | { hour: number; house_c: number; outdoor_c: number; outdoor_day_c: number | null };
}

export interface HouseRoomCurve { return_per_h: number; constant_c_per_h?: number; outdoor_per_h?: number; outdoor_day_per_h?: number; outdoor_day_mean_c_per_h?: number }

/** A stored fit as a plan may use it. Anything that is not a sound set of numbers is no fit. */
export function readStoredHouseRest(input: unknown): HouseRestModel | null {
  const model = input as HouseRestModel | null | undefined;
  if (!model || typeof model !== "object" || model.version !== 1) return null;
  const rates = [model.constant_c_per_h, model.outdoor_per_h, model.unobserved_per_h, model.outdoor_day_per_h, model.return_per_h];
  if (!rates.every(rate => finite(rate) && rate >= 0) || !(model.return_per_h > 1e-9) || !finite(model.outdoor_day_mean_c_per_h)) return null;
  if (model.heater_c_per_kwh !== null && !(finite(model.heater_c_per_kwh) && model.heater_c_per_kwh >= 0)) return null;
  if (!model.fit || ![model.fit.from_hour, model.fit.to_hour, model.fit.hours, model.fit.residual_c_per_h, model.fit.r2].every(finite)) return null;
  // A room's curve that is not sound numbers is left out; the room then cools as the house does.
  const curves: Record<string, HouseRoomCurve> = {};
  if (model.room_curves && typeof model.room_curves === "object" && !Array.isArray(model.room_curves)) {
    for (const [key, curve] of Object.entries(model.room_curves)) {
      if (!curve || typeof curve !== "object" || !(finite(curve.return_per_h) && curve.return_per_h >= 0)) continue;
      const own = [curve.constant_c_per_h, curve.outdoor_per_h, curve.outdoor_day_per_h];
      curves[key] = own.every(rate => finite(rate) && rate >= 0) && finite(curve.outdoor_day_mean_c_per_h)
        ? { return_per_h: curve.return_per_h, constant_c_per_h: curve.constant_c_per_h, outdoor_per_h: curve.outdoor_per_h, outdoor_day_per_h: curve.outdoor_day_per_h, outdoor_day_mean_c_per_h: curve.outdoor_day_mean_c_per_h }
        : { return_per_h: curve.return_per_h };
    }
  }
  const latest = model.latest;
  const sound = !!latest && typeof latest === "object" && finite(latest.hour) && finite(latest.house_c) && finite(latest.outdoor_c);
  return { ...model, rooms: finite(model.rooms) ? model.rooms : 0, heated_rooms: finite(model.heated_rooms) ? model.heated_rooms : 0, room_curves: curves,
    latest: sound ? { hour: latest!.hour, house_c: latest!.house_c, outdoor_c: latest!.outdoor_c, outdoor_day_c: finite(latest!.outdoor_day_c) ? latest!.outdoor_day_c : null } : null };
}

/**
 * Where the mean of the rooms settles with no heating, at an outdoor temperature. `outdoorDayC` is the
 * last day's mean outdoor temperature; without it the surroundings give their mean warming over the fit.
 */
export function houseRestC(house: HouseRestModel, outdoorC: number, outdoorDayC?: number | null): number {
  const surroundings = finite(outdoorDayC) ? house.outdoor_day_per_h * outdoorDayC : house.outdoor_day_mean_c_per_h;
  return (house.constant_c_per_h + house.outdoor_per_h * outdoorC + house.unobserved_per_h * REST_REFERENCE_C + surroundings) / house.return_per_h;
}

type AheadWeather = { outdoor_c: readonly (number | null | undefined)[]; outdoor_now_c: number | null | undefined; outdoor_day_c?: readonly (number | null | undefined)[] };

/** Where something settles in each interval of a plan. An interval with no outdoor forecast takes the nearest one
 * before it, else the present reading or the first forecast, as the connected rooms' own forecasts do. */
function restAhead(weather: AheadWeather, rest: (outdoorC: number, outdoorDayC: number | null | undefined) => number): (number | null)[] | null {
  let outdoor = finite(weather.outdoor_now_c) ? weather.outdoor_now_c : weather.outdoor_c.find(finite) ?? null;
  if (outdoor === null) return null;
  return weather.outdoor_c.map((value, i) => {
    if (finite(value)) outdoor = value;
    const settles = rest(outdoor!, weather.outdoor_day_c?.[i]);
    return finite(settles) ? settles : null;
  });
}

/**
 * The house's cooling over a plan, for `forecastConnectedRoom`: its pace and its unheated resting
 * temperature in each interval. Null when there is no fit or no outdoor temperature at all: the caller
 * then forecasts connected rooms as it did without it.
 */
export function houseCoolingAhead(house: HouseRestModel | null | undefined, weather: AheadWeather): ConnectedRoomCooling | null {
  const rest = house ? restAhead(weather, (outdoor, day) => houseRestC(house, outdoor, day)) : null;
  return house && rest ? { return_per_h: house.return_per_h, rest_c: rest } : null;
}

/**
 * The same curve for one connected room, bounded by that room's own history (`room_curves`). The same rule
 * for every room, with no threshold:
 *
 * - *No faster than the room itself.* It closes its gap at the house's pace, or at its own where that is slower.
 * - *No further than the room itself,* for a room with no metered heater of its own: towards the warmer of
 *   where the house settles and where the room settles by itself with no room heating. A room kept warm by
 *   something that is not metered therefore stays near where that keeps it.
 *
 * So a room is taken somewhere between the house's curve and where it was taken before the curve was used,
 * never outside them. A room with no curve of its own cools as the house does.
 */
export function roomCoolingAhead(cooling: ConnectedRoomCooling | null, house: HouseRestModel | null | undefined, roomKey: string, weather?: AheadWeather): ConnectedRoomCooling | null {
  const own = house?.room_curves?.[roomKey];
  if (!cooling || !own || !(finite(own.return_per_h) && own.return_per_h >= 0)) return cooling;
  const pace = Math.min(own.return_per_h, cooling.return_per_h);
  if (!finite(own.constant_c_per_h) || !finite(own.outdoor_per_h) || !weather) return pace < cooling.return_per_h ? { return_per_h: pace, rest_c: cooling.rest_c } : cooling;
  // A room that shows no return to anywhere has nowhere of its own to settle: it is kept where it is by its pace of zero.
  const settles = own.return_per_h > 1e-9 ? restAhead(weather, (outdoor, day) =>
    (own.constant_c_per_h! + own.outdoor_per_h! * outdoor + (finite(day) ? (own.outdoor_day_per_h ?? 0) * day : own.outdoor_day_mean_c_per_h ?? 0)) / own.return_per_h) : null;
  return { return_per_h: pace, rest_c: cooling.rest_c.map((rest, i) => { const mine = settles?.[i]; return finite(rest) && finite(mine) ? Math.max(rest, mine) : rest; }) };
}

/** What the Model tab's card "The house as a whole" shows: plain figures from the stored fit, nothing fitted. */
export interface HouseRestView {
  kind: "house_rest_v1";
  fitted_at: string | null;
  rooms: number;
  heated_rooms: number;
  from_at: string;
  to_at: string;
  /** The share of the gap to where the house settles that closes in an hour, 0 to 1. */
  return_per_h: number;
  /** Rooms that, by their own history, a plan takes to stay at least 2 °C warmer than the house three days into an
   * unheated spell in the newest hour's weather, from the house's temperature now, by room key, warmest first. The
   * 2 °C is for this list only; a plan uses each room's curve as it is. */
  steady_rooms: string[];
  /** The newest hour of the fit: the mean of the rooms, outdoors, where the house settles unheated in that
   * weather, how fast it is cooling towards it with no heating (°C per hour; negative is cooling), the metered
   * room heating per day that would keep it where it is, and where it is after one and three unheated days.
   * Null when the fit has no such hour. */
  now: null | { at: string; house_c: number; outdoor_c: number; rest_c: number; unheated_change_c_per_h: number; hold_kwh_per_day: number | null;
    /** The mean of the rooms one day and three days on with no heating, in that weather. */
    after_day_c: number; after_three_days_c: number };
}

const round = (value: number, digits = 3) => Number(value.toFixed(digits));
const stamp = (hour: number) => new Date(hour * 3_600_000).toISOString();

export function houseRestView(stored: unknown, fittedAt: string | null = null): HouseRestView | null {
  const house = readStoredHouseRest(stored);
  if (!house) return null;
  const latest = house.latest, rest = latest ? houseRestC(house, latest.outdoor_c, latest.outdoor_day_c) : NaN;
  const change = latest ? house.return_per_h * (rest - latest.house_c) : NaN;
  // Keeping the mean where it is takes the heating that cancels its unheated change; none where it would warm.
  const hold = finite(change) && house.heater_c_per_kwh !== null && house.heater_c_per_kwh > 1e-9 ? Math.max(0, -change) / house.heater_c_per_kwh * 24 : null;
  // Three days of the curve from where the house is now, for the house and for each room by its own curve.
  const weather: AheadWeather | null = latest ? { outdoor_c: [latest.outdoor_c], outdoor_now_c: latest.outdoor_c, outdoor_day_c: [latest.outdoor_day_c] } : null;
  const cooling = weather ? houseCoolingAhead(house, weather) : null;
  const after = (curve: ConnectedRoomCooling) => { const settles = curve.rest_c[0]; return finite(settles) ? Math.min(latest!.house_c, settles + (latest!.house_c - settles) * Math.exp(-curve.return_per_h * 72)) : latest!.house_c; };
  const steady = cooling ? Object.keys(house.room_curves ?? {}).map(key => ({ key, c: after(roomCoolingAhead(cooling, house, key, weather!)!) }))
    .filter(room => room.c - after(cooling) >= 2).sort((a, b) => b.c - a.c || a.key.localeCompare(b.key)).map(room => room.key) : [];
  return { kind: "house_rest_v1", fitted_at: fittedAt, rooms: house.rooms, heated_rooms: house.heated_rooms,
    from_at: stamp(house.fit.from_hour), to_at: stamp(house.fit.to_hour), return_per_h: round(house.return_per_h, 4),
    steady_rooms: steady,
    now: latest && finite(rest) && finite(change) ? { at: stamp(latest.hour), house_c: round(latest.house_c, 2), outdoor_c: round(latest.outdoor_c, 2),
      rest_c: round(rest, 2), unheated_change_c_per_h: round(change), hold_kwh_per_day: hold === null ? null : round(hold, 1),
      after_day_c: round(rest + (latest.house_c - rest) * Math.exp(-house.return_per_h * 24), 2), after_three_days_c: round(rest + (latest.house_c - rest) * Math.exp(-house.return_per_h * 72), 2) } : null };
}
