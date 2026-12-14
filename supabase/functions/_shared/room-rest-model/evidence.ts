/**
 * Room resting-temperature model: the evidence shown beside it.
 *
 * Measured points for the three graphs and an out-of-sample forecast check.
 * Each point is a measurement; each line the UI draws beside it comes from the
 * RoomRestModel that also drives planning. Nothing here feeds the fit.
 */
import { sliceHourly, type HourlyRoomSeries } from "./hourly.ts";
import { delayedHeaterKw, fitRoomRest, HEATED_KW, type RoomRestModel, type RoomRestOptions } from "./fit.ts";
import { heaterCPerKwh, heaterOffChangeCPerH, hourlyConnectedHeaterWarming, hourlyGivenWarming, hourlySunWarming, restTemperature, roomRestAtDoor, stepRoomRest, steadyLiftCPerKw } from "./forecast.ts";
import { doorStepShare, roomDoors } from "./door.ts";
import { stepRoomRestBreakdown, type RoomRestDayBreakdown } from "./breakdown.ts";
import { connectedRoomReference, forecastConnectedRoom } from "./connected.ts";
import type { SunLocation } from "./sun.ts";

const peersAt = (series: HourlyRoomSeries, t: number) => series.peer_c.map(values => values[t]);
/** The hourly warming the model takes as given, the sun's and the surroundings' (hourlyGivenWarming), computed once per call. */
type Sun = Float64Array;
const surroundingsAt = (series: HourlyRoomSeries, sun: Sun, t: number) =>
  !Number.isNaN(series.outdoor_c[t] + sun[t]) && series.peer_c.every(values => !Number.isNaN(values[t]));
const completeAt = (series: HourlyRoomSeries, sun: Sun, t: number) => !Number.isNaN(series.room_c[t]) && surroundingsAt(series, sun, t);
/** Mean conditions between two adjacent hours. */
const betweenHours = (series: HourlyRoomSeries, sun: Sun, t: number) => ({ outdoor_c: (series.outdoor_c[t] + series.outdoor_c[t + 1]) / 2,
  peer_c: series.peer_c.map(values => (values[t] + values[t + 1]) / 2), sun_c_per_h: (sun[t] + sun[t + 1]) / 2 });

export interface RestDayPoint {
  /** First hour of the day, hours since the Unix epoch. */
  hour: number;
  outdoor_c: number;
  /** Mean room temperature, less the heater's own contribution on heated days. */
  rest_c: number;
  /** The model's resting temperature under that day's conditions. */
  expected_c: number | null;
  heater_kwh: number;
  /** "off": measured directly, heater off all day. "heated": heater contribution removed using the model. */
  kind: "off" | "heated";
}

/** Graph 1 — where the room settles: one point per complete day. */
export function restDayPoints(series: HourlyRoomSeries, model: RoomRestModel, location: SunLocation | null = null): RestDayPoint[] {
  const sun = hourlyGivenWarming(series, model, location);
  const points: RestDayPoint[] = [];
  const first = Math.ceil(series.start_hour / 24) * 24 - series.start_hour;
  for (let from = first; from + 24 <= series.room_c.length; from += 24) {
    let room = 0, outdoor = 0, kwh = 0, expected = 0, valid = true;
    for (let t = from; t < from + 24 && valid; t++) {
      if (!completeAt(series, sun, t) || Number.isNaN(series.heater_kw[t])) { valid = false; break; }
      room += series.room_c[t];
      outdoor += series.outdoor_c[t];
      kwh += series.heater_kw[t];
      expected += restTemperature(model, series.outdoor_c[t], peersAt(series, t), sun[t]) ?? NaN;
    }
    if (!valid) continue;
    // A heat pump's lift is the day's: its warming per kWh at the day's mean outdoor temperature.
    const heated = kwh > HEATED_KW, lift = steadyLiftCPerKw(model, outdoor / 24);
    if (heated && lift === null) continue;
    // Net warming over the day is heat still on its way back to rest.
    const drift = model.return_per_h > 1e-9 ? (series.room_c[from + 23] - series.room_c[from]) / (23 * model.return_per_h) : 0;
    points.push({ hour: series.start_hour + from, outdoor_c: outdoor / 24,
      rest_c: room / 24 - (heated ? lift! * kwh / 24 : 0) + drift,
      expected_c: Number.isNaN(expected) ? null : expected / 24, heater_kwh: kwh, kind: heated ? "heated" : "off" });
  }
  return points;
}

export interface ReturnBin {
  /** Room temperature above (+) or below (−) its resting temperature, °C. */
  above_rest_c: number;
  /** Measured mean change, °C per hour. The model's line is −return_per_h × above_rest_c. */
  change_c_per_h: number;
  hours: number;
}

/** Graph 2 — how fast it returns: heater-off hours grouped by distance from rest. */
export function returnBins(series: HourlyRoomSeries, model: RoomRestModel, widthC = 0.25, location: SunLocation | null = null): ReturnBin[] {
  const sun = hourlyGivenWarming(series, model, location);
  const delayed = delayedHeaterKw(series.heater_kw, model.heater?.lag_h ?? 0);
  const bins = new Map<number, { gap: number; change: number; hours: number }>();
  for (let t = 0; t + 1 < series.room_c.length; t++) {
    if (!completeAt(series, sun, t) || !completeAt(series, sun, t + 1)) continue;
    if (!(delayed[t] <= HEATED_KW / 5) || !(delayed[t + 1] <= HEATED_KW / 5)) continue;
    const mean = betweenHours(series, sun, t), rest = restTemperature(model, mean.outdoor_c, mean.peer_c, mean.sun_c_per_h);
    if (rest === null) continue;
    const gap = (series.room_c[t] + series.room_c[t + 1]) / 2 - rest, key = Math.round(gap / widthC);
    const bin = bins.get(key) ?? { gap: 0, change: 0, hours: 0 };
    bin.gap += gap;
    bin.change += series.room_c[t + 1] - series.room_c[t];
    bin.hours++;
    bins.set(key, bin);
  }
  return [...bins.entries()].sort((a, b) => a[0] - b[0])
    .map(([, bin]) => ({ above_rest_c: bin.gap / bin.hours, change_c_per_h: bin.change / bin.hours, hours: bin.hours }));
}

export interface HeatingRunPoint {
  hour: number;
  hours: number;
  heater_kwh: number;
  outdoor_c: number;
  /** Measured change from the hour before the run to the hour it ends. */
  measured_rise_c: number;
  /** The model's change for the same electricity and surroundings. */
  expected_rise_c: number;
}

/** Graph 3 — what the heater adds: each measured run beside the model's answer for it. */
export function heatingRunPoints(series: HourlyRoomSeries, model: RoomRestModel, location: SunLocation | null = null): HeatingRunPoint[] {
  const sun = hourlyGivenWarming(series, model, location);
  const points: HeatingRunPoint[] = [], kw = series.heater_kw;
  const delayed = delayedHeaterKw(kw, model.heater?.lag_h ?? 0);
  for (let t = 1; t < kw.length; t++) {
    if (!(kw[t] > HEATED_KW) || kw[t - 1] > HEATED_KW) continue;
    let end = t;
    while (end + 1 < kw.length && kw[end + 1] > HEATED_KW) end++;
    const from = t - 1;
    let valid = !Number.isNaN(delayed[from]), kwh = 0, outdoor = 0;
    for (let i = from; i <= end && valid; i++) valid = completeAt(series, sun, i) && !Number.isNaN(kw[i]);
    if (valid) {
      let state = { temperature_c: series.room_c[from], delayed_kw: delayed[from] };
      for (let i = from; i < end; i++) state = stepRoomRest(model, state, { ...betweenHours(series, sun, i), heater_kw: (kw[i] + kw[i + 1]) / 2 }, 1);
      for (let i = t; i <= end; i++) { kwh += kw[i]; outdoor += series.outdoor_c[i]; }
      points.push({ hour: series.start_hour + t, hours: end - t + 1, heater_kwh: kwh, outdoor_c: outdoor / (end - t + 1),
        measured_rise_c: series.room_c[end] - series.room_c[from], expected_rise_c: state.temperature_c - series.room_c[from] });
    }
    t = end;
  }
  return points;
}

export interface RoomRestBacktest {
  horizon_h: number;
  forecasts: number;
  /** Mean absolute error of the model's forecast at the horizon, °C. */
  model_error_c: number;
  /** The same for "the temperature stays where it is", for scale. */
  unchanged_error_c: number;
}

/**
 * Fit on the earlier part of the history and forecast the rest with the
 * electricity and surroundings that actually occurred. The model never sees
 * the room temperature inside a forecast.
 */
export function backtestRoomRest(series: HourlyRoomSeries, options: RoomRestOptions = {}, horizonH = 12, holdout = 0.25): RoomRestBacktest | null {
  const count = series.room_c.length, split = Math.floor(count * (1 - holdout));
  const model = fitRoomRest(sliceHourly(series, 0, split), options);
  if (!model) return null;
  const delayed = delayedHeaterKw(series.heater_kw, model.heater?.lag_h ?? 0), sun = hourlyGivenWarming(series, model, options.location);
  let forecasts = 0, modelError = 0, unchanged = 0;
  for (let from = split; from + horizonH < count; from += horizonH) {
    let valid = !Number.isNaN(delayed[from]);
    for (let t = from; t <= from + horizonH && valid; t++) valid = completeAt(series, sun, t) && !Number.isNaN(series.heater_kw[t]);
    if (!valid) continue;
    let state = { temperature_c: series.room_c[from], delayed_kw: delayed[from] };
    for (let t = from; t < from + horizonH; t++) {
      state = stepRoomRest(model, state, { ...betweenHours(series, sun, t), heater_kw: (series.heater_kw[t] + series.heater_kw[t + 1]) / 2 }, 1);
    }
    forecasts++;
    modelError += Math.abs(state.temperature_c - series.room_c[from + horizonH]);
    unchanged += Math.abs(series.room_c[from] - series.room_c[from + horizonH]);
  }
  return forecasts ? { horizon_h: horizonH, forecasts, model_error_c: modelError / forecasts, unchanged_error_c: unchanged / forecasts } : null;
}

export interface RoomRestCheck {
  /** Whole 24-hour periods at the end of the history that the model did not learn from. */
  days: number;
  forecast_hours: number;
  /** Mean absolute error over every forecast hour, °C. */
  forecast_error_c: number | null;
  /**
   * How closely the forecast line follows the measured line, from 0 to 1, over the hours in which
   * both are drawn: 1 is the same line, each 0.01 less is 0.01 °C between them on average, and 0
   * is 1 °C or more. It is `forecast_error_c` on a fixed scale, so one number reads the same for
   * every room. Null when no hour has both.
   */
  forecast_match: number | null;
  /** The same for "the temperature stays where the period began". */
  unchanged_error_c: number | null;
  /**
   * Where each forecast took the connected rooms' temperatures from. "measured": as they turned
   * out, so that the check tests this room's model alone; the Model tab shows this. "forecast":
   * from each connected room's own history before the periods and its reading when the forecast
   * starts, as a plan takes them (connected.ts), which also tests those forecasts.
   */
  connected: "measured" | "forecast";
  /**
   * Heating electricity over the periods in which the heater ran: metered, and
   * what the model says the measured temperatures needed. Null when it ran in none.
   */
  metered_kwh: number | null;
  model_kwh: number | null;
  /** Periods observed well enough to compare electricity, and those of them in which the heater ran. */
  energy_days: number;
  heated_days: number;
  /** The electricity in a period at or above which the heater counts as having run, kWh. */
  heater_ran_kwh: number;
  /** Per period. The model's figure is signed, and null for a period in which the heater did not run. */
  daily: { hour: number; metered_kwh: number | null; model_kwh: number | null }[];
  /** Signed contributions along each day-ahead forecast, with a matching measured change. */
  breakdown: RoomRestDayBreakdown[];
  /** For each connection whose exchange depends on its door: whether the model took the door to be
   * open in each hour of the periods, from the two rooms' humidity; null where it did not know. The
   * forecast is made with the door as it was, like the temperatures of the connected rooms. Absent
   * when no connection uses a door. */
  doors?: { peer: string; open: (boolean | null)[] }[];
  /** Hour-by-hour series over the periods; null where a reading or forecast is missing. */
  start_hour: number;
  measured_c: (number | null)[];
  model_c: (number | null)[];
  heater_kw: (number | null)[];
}

/**
 * Fit on everything before the last `days` 24-hour periods, then for each
 * period (a) forecast the temperature from its first reading with the
 * electricity and surroundings that occurred, and (b) work out the electricity
 * the measured temperatures would have needed. The model sees neither the
 * temperatures inside a forecast nor the metered electricity it is compared with.
 *
 * `connected` says where a forecast takes the connected rooms' temperatures from.
 * As measured, a room that follows a connected room is handed most of its own
 * answer: the connected room's temperature for the next day, which nothing knows
 * in advance. As forecast, each connected room is forecast the way a plan
 * forecasts it (connected.ts), from its own hours before the periods and its
 * reading when the forecast starts, with the measured outdoor temperature
 * standing in for the weather forecast. The Model tab shows the first, as do
 * the choices made with this check (which connected rooms and doors a model
 * uses, view.ts): a room model is judged on its own accuracy, independent of
 * the plan (owner, 14 December 2026). The second also tests the connected
 * rooms' forecasts, which are planning's; from 3 to 14 December 2026 the tab
 * showed it. The electricity in (b) is worked out from measured temperatures
 * either way: that is what it is the price of.
 *
 * Electricity is compared only over periods in which the heater ran. With the
 * heater off, whatever warmed the room (a door, a neighbour's heat pump, people)
 * would be priced as heater electricity against a meter that read nothing; those
 * periods are judged by the forecast, in degrees.
 */
/** A heater that used less than this in a 24-hour period, in the hours it was heating, did not run.
 * Standby draw is not heating: an hour counts only above the power at which the fit counts an hour
 * as heated (HEATED_KW), so a heat pump idling all day at a few watts has not run however the day adds up. */
export const HEATER_RAN_KWH = 0.1;

/** Each connected room's temperature as a plan starting at each period's first hour would take it:
 * from the room's own hours before `split` and its reading at that hour (connected.ts). NaN where
 * nothing is known of the room at all. */
function forecastConnectedRooms(series: HourlyRoomSeries, split: number): Float64Array[] {
  const count = series.room_c.length, present = (value: number) => Number.isNaN(value) ? null : value;
  return series.peer_c.map(room => {
    const reference = connectedRoomReference({ start_hour: series.start_hour, room_c: room.subarray(0, split), outdoor_c: series.outdoor_c.subarray(0, split) });
    const out = new Float64Array(count).fill(NaN);
    for (let from = split; from + 24 <= count; from += 24) {
      // An hourly mean describes the middle of its hour. The first hour is the reading itself.
      const ahead = Array.from({ length: 24 }, (_, i) => ({ hour: series.start_hour + from + i + 0.5, outdoor_c: present(series.outdoor_c[from + i]) }));
      const forecast = forecastConnectedRoom(reference, { hour: series.start_hour + from + 0.5, room_c: present(room[from]), outdoor_c: present(series.outdoor_c[from]) }, ahead);
      forecast.temperature_c.forEach((value, i) => { out[from + i] = value ?? NaN; });
    }
    return out;
  });
}

export function heldOutRoomRestCheck(series: HourlyRoomSeries, options: RoomRestOptions = {}, days = 14, doorPeers: readonly string[] = [],
  connected: "measured" | "forecast" = "measured"): RoomRestCheck | null {
  const count = series.room_c.length, split = count - days * 24;
  if (split < 48) return null;
  // A door is learned, like everything else, only from the hours before the periods: where the two
  // levels divide and the exchange at each. Inside the periods its state is read from the humidity.
  const doors = doorPeers.length ? roomDoors(series, doorPeers, split, options.recency_half_life_days ? options.recency_half_life_days * 24 : null) : [];
  const fitted = fitRoomRest(sliceHourly(series, 0, split), { ...options,
    doors: doors.map(door => ({ peer: door.peer, state: door.state.subarray(0, split), open_share: door.split.open_share })) });
  if (!fitted) return null;
  const model = fitted;
  /** The model for the step from hour `t`, with each door as the humidity showed it. */
  const during = (t: number) => doors.length ? roomRestAtDoor(fitted, Object.fromEntries(doors.map(door => [door.peer, doorStepShare(door.state, t)]))) : fitted;
  const kw = series.heater_kw;
  const delayed = delayedHeaterKw(kw, model.heater?.lag_h ?? 0);
  const present = (value: number) => Number.isNaN(value) ? null : value;
  const check: RoomRestCheck = { days, forecast_hours: 0, forecast_error_c: null, forecast_match: null, unchanged_error_c: null, connected, metered_kwh: null, model_kwh: null,
    energy_days: 0, heated_days: 0, heater_ran_kwh: HEATER_RAN_KWH, daily: [], breakdown: [],
    ...(doors.length ? { doors: doors.map(door => ({ peer: door.peer, open: Array.from(door.state.subarray(split), value => Number.isNaN(value) ? null : value === 1) })) } : {}),
    start_hour: series.start_hour + split, measured_c: Array.from(series.room_c.subarray(split), present),
    model_c: new Array(count - split).fill(null), heater_kw: Array.from(kw.subarray(split), present) };
  const sun = hourlyGivenWarming(series, model, options.location);
  const solar = hourlySunWarming(series, model, options.location);
  const between = (t: number) => betweenHours(series, sun, t), complete = (t: number) => completeAt(series, sun, t);
  // What each connected heater the model uses gives the room, credited to its room's own bar. It is
  // part of `sun` above, the warming the room is given, so a forecast ends where its electricity is unknown.
  const heaterWarming = hourlyConnectedHeaterWarming(series, model), heaterPeer = (model.connected_heaters ?? []).map(rate => model.peers.indexOf(rate.peer));
  const connectedHeat = (t: number): number[] => {
    if (!heaterWarming.length) return [];
    const out = model.peers.map(() => 0);
    heaterWarming.forEach((values, k) => { if (heaterPeer[k] >= 0) out[heaterPeer[k]] += (values[t] + values[t + 1]) / 2; });
    return out;
  };
  // What a forecast is given of the connected rooms: their measured temperatures, or their forecasts.
  const given = connected === "forecast" ? { ...series, peer_c: forecastConnectedRooms(series, split) } : series;
  const surroundings = (t: number) => surroundingsAt(given, sun, t);
  let error = 0, unchanged = 0, metered = 0, needed = 0;
  for (let from = split; from + 24 <= count; from += 24) {
    if (!Number.isNaN(series.room_c[from]) && surroundings(from) && !Number.isNaN(delayed[from])) {
      let state = { temperature_c: series.room_c[from], delayed_kw: delayed[from] };
      const balance: RoomRestDayBreakdown = { hour: series.start_hour + from, hours: 0, heater_c: 0, outdoor_c: 0,
        solar_c: 0, background_c: 0, peers_c: model.peers.map(() => 0), measured_c: 0, modeled_c: 0 };
      let observed: RoomRestDayBreakdown | null = null;
      check.model_c[from - split] = state.temperature_c;
      for (let t = from; t + 1 < from + 24; t++) {
        // A forecast ends at the first hour whose surroundings or electricity are unknown.
        if (!surroundings(t + 1) || Number.isNaN(kw[t] + kw[t + 1])) break;
        const step = stepRoomRestBreakdown(during(t), state, { ...betweenHours(given, sun, t), heater_kw: (kw[t] + kw[t + 1]) / 2 }, (solar[t] + solar[t + 1]) / 2, 1, connectedHeat(t));
        state = step.state;
        balance.hours++;
        balance.heater_c += step.contributions.heater_c;
        balance.outdoor_c += step.contributions.outdoor_c;
        balance.solar_c += step.contributions.solar_c;
        balance.background_c += step.contributions.background_c;
        balance.peers_c = balance.peers_c.map((value, j) => value + step.contributions.peers_c[j]);
        check.model_c[t + 1 - split] = state.temperature_c;
        if (Number.isNaN(series.room_c[t + 1])) continue;
        observed = { ...balance, peers_c: [...balance.peers_c], measured_c: series.room_c[t + 1] - series.room_c[from],
          modeled_c: state.temperature_c - series.room_c[from] };
        check.forecast_hours++;
        error += Math.abs(state.temperature_c - series.room_c[t + 1]);
        unchanged += Math.abs(series.room_c[from] - series.room_c[t + 1]);
      }
      if (observed) check.breakdown.push(observed);
    }
    let dayMetered = 0, dayHeating = 0, dayNeeded = 0, steps = 0;
    for (let t = from; t + 1 < from + 24 && model.heater; t++) {
      if (!complete(t) || !complete(t + 1) || Number.isNaN(kw[t] + kw[t + 1])) continue;
      const conditions = between(t), mid = (series.room_c[t] + series.room_c[t + 1]) / 2, at = during(t), gain = heaterCPerKwh(at, conditions.outdoor_c);
      // An hour in which the heater is credited with no warming at all cannot be priced in electricity.
      if (!(gain > 0)) continue;
      dayNeeded += (series.room_c[t + 1] - series.room_c[t] - heaterOffChangeCPerH(at, mid, conditions.outdoor_c, conditions.peer_c, conditions.sun_c_per_h)) / gain;
      dayMetered += (kw[t] + kw[t + 1]) / 2;
      if (Math.max(kw[t], kw[t + 1]) > HEATED_KW) dayHeating += (kw[t] + kw[t + 1]) / 2;
      steps++;
    }
    // A period counts toward the electricity comparison when most of it was observed.
    const counted = steps >= 20, ran = counted && dayHeating >= HEATER_RAN_KWH;
    // A day's figure keeps its sign, so the days add up to the total: flooring
    // each day would count a room's unexplained warm days and discard its cold ones.
    check.daily.push({ hour: series.start_hour + from, metered_kwh: counted ? dayMetered : null, model_kwh: ran ? dayNeeded : null });
    if (counted) check.energy_days++;
    if (ran) { metered += dayMetered; needed += dayNeeded; check.heated_days++; }
  }
  if (check.forecast_hours) {
    check.forecast_error_c = error / check.forecast_hours;
    check.forecast_match = Math.max(0, 1 - check.forecast_error_c);
    check.unchanged_error_c = unchanged / check.forecast_hours;
  }
  if (check.heated_days) { check.metered_kwh = metered; check.model_kwh = Math.max(0, needed); }
  return check;
}
