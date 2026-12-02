/**
 * A heat pump's planned electricity against its meter, on a room's own hourly
 * history. Pure: the command-line script (scripts/heat-pump-evaluate.ts) reads
 * the private export and prints what these return.
 *
 * Two questions, kept apart because they have different remedies:
 *
 * 1. Given the hours the unit ran, is the planned draw right? Answered for the
 *    draw as planned until 2 December 2026 (one figure per outdoor
 *    temperature) and as planned since (by the hour of the run), with the
 *    planner's own functions.
 * 2. Given the temperatures the room reached, does the room model ask for the
 *    electricity the meter shows, and does the answer change with the outdoor
 *    temperature? A heat pump's heat per kWh falls in the cold; a resistive
 *    heater's does not, so the other rooms are the control.
 *
 * Every figure is out of sample: each held-out week is predicted from a fit on
 * the history before it, never from itself.
 */
import { fitWeatherHeating, type HeatingDay } from "../../supabase/functions/_shared/device-learning/weather-heating.ts";
import { learnHeatPumpStartup, type HeatPumpInterval } from "../../supabase/functions/_shared/device-learning/heat-pump-startup.ts";
import { advanceRun, heatPumpRunAfter, plannedRunHoursW, readHeatPumpRunBands, runHour, RUNNING_HOUR, STANDBY_W,
  type HeatPumpRun } from "../../supabase/functions/_shared/planner/heat-pump-draw.ts";
import { heatingBand } from "../../supabase/functions/_shared/planner/heating-bands.ts";
import { heatingCurveAt } from "../../supabase/functions/_shared/planner/weather-heating.ts";
import { heldOutRoomRestCheck } from "../../supabase/functions/_shared/room-rest-model/evidence.ts";
import { sliceHourly, type HourlyRoomSeries } from "../../supabase/functions/_shared/room-rest-model/hourly.ts";
import { fitRoomRestHistory, type RoomRestViewOptions } from "../../supabase/functions/_shared/room-rest-model/view.ts";

const HOUR_MS = 3_600_000, WEEK_HOURS = 168, QUARTERS = 4;
/** A week is predicted only from at least this much history before it. */
const MINIMUM_HISTORY_HOURS = 28 * 24;

export interface DrawTally {
  hours: number;
  metered_kwh: number;
  /** One figure per outdoor temperature, as planned until 2 December 2026. */
  flat_kwh: number;
  /** By the hour of the run, as planned since. */
  run_kwh: number;
  /** Sum of the hourly absolute errors, kWh; divide by `hours` for the mean. */
  flat_error_kwh: number;
  run_error_kwh: number;
}
const tally = (): DrawTally => ({ hours: 0, metered_kwh: 0, flat_kwh: 0, run_kwh: 0, flat_error_kwh: 0, run_error_kwh: 0 });

export interface DrawComparison {
  weeks: { from_hour: number; total: DrawTally }[];
  total: DrawTally;
  /** By the hour of the run: 0 the hour it starts in, then the hours after, last steady running. */
  by_run_hour: DrawTally[];
  by_band: { band_c: number; total: DrawTally }[];
  /** Running hours left out because the outdoor temperature was unknown. */
  skipped_hours: number;
}

/** A unit's place in a run after hourly metered kW, oldest first; an unknown hour is never idle. */
function runAfterHours(kw: Float64Array, from: number, to: number): HeatPumpRun {
  const quarters: (number | null)[] = [];
  for (let t = Math.max(0, from); t < to; t++) for (let q = 0; q < QUARTERS; q++) quarters.push(Number.isNaN(kw[t]) ? null : kw[t] * 1000);
  return heatPumpRunAfter(quarters);
}

/** One row per day and 5 °C outdoor band: the mean draw of the hours the unit ran, as the weather draw is learned. */
function heatingDays(kw: Float64Array, outdoor: Float64Array, startHour: number, to: number): HeatingDay[] {
  const days = new Map<string, { wh: number; hours: number; outdoor: number }>();
  for (let t = 0; t < to; t++) {
    if (Number.isNaN(kw[t] + outdoor[t]) || kw[t] * 1000 < STANDBY_W) continue;
    const key = `${Math.floor((startHour + t) / 24)}|${heatingBand(outdoor[t])}`;
    const day = days.get(key) ?? { wh: 0, hours: 0, outdoor: 0 };
    day.wh += kw[t] * 1000; day.hours++; day.outdoor += outdoor[t];
    days.set(key, day);
  }
  return [...days].map(([key, day]) => ({ day: new Date(Number(key.split("|")[0]) * 24 * HOUR_MS).toISOString().slice(0, 10),
    outdoor_c: day.outdoor / day.hours, watts: day.wh / day.hours, hours: day.hours }));
}

/**
 * Question 1. `kw` is the unit's mean electrical kW per hour (NaN unknown),
 * `outdoor` the outdoor temperature. Each of the last `weeks` weeks is
 * predicted from the start-up model and the weather draw fitted on the hours
 * before it, for the hours the unit actually ran.
 */
export function compareDraw(kw: Float64Array, outdoor: Float64Array, startHour: number, weeks: number): DrawComparison {
  const count = kw.length;
  const result: DrawComparison = { weeks: [], total: tally(), by_run_hour: Array.from({ length: RUNNING_HOUR + 1 }, tally), by_band: [], skipped_hours: 0 };
  const bands = new Map<number, DrawTally>();
  for (let k = weeks; k >= 1; k--) {
    const from = count - k * WEEK_HOURS, to = from + WEEK_HOURS;
    if (from < MINIMUM_HISTORY_HOURS) continue;
    const intervals: HeatPumpInterval[] = [];
    const running: number[] = [];
    for (let t = 0; t < from; t++) {
      if (Number.isNaN(kw[t])) continue;
      intervals.push({ start_ms: (startHour + t) * HOUR_MS, duration_s: 3600, energy_kwh: kw[t], peak_w: null,
        outdoor_c: Number.isNaN(outdoor[t]) ? null : outdoor[t] });
      if (kw[t] * 1000 >= STANDBY_W) running.push(kw[t] * 1000);
    }
    if (!running.length) continue;
    const learned = readHeatPumpRunBands(learnHeatPumpStartup(intervals, (startHour + from) * HOUR_MS));
    const weather = fitWeatherHeating("evaluation", heatingDays(kw, outdoor, startHour, from)).points;
    // Where neither model reaches, the unit's single running-power figure, as planning falls back.
    running.sort((a, b) => a - b);
    const runningPowerW = running[running.length >> 1];
    const week = tally();
    let run = runAfterHours(kw, from - 24, from);
    for (let t = from; t < to; t++) {
      const heating = Number.isNaN(kw[t]) || kw[t] * 1000 >= STANDBY_W;
      if (!Number.isNaN(kw[t]) && heating) {
        if (Number.isNaN(outdoor[t])) result.skipped_hours++;
        else {
          const hour = runHour(run), flat = heatingCurveAt(weather, outdoor[t])?.watts ?? runningPowerW;
          const planned = (learned ? plannedRunHoursW(learned, outdoor[t])[hour] : null) ?? flat;
          const band = bands.get(heatingBand(outdoor[t])) ?? tally();
          bands.set(heatingBand(outdoor[t]), band);
          for (const part of [week, result.total, result.by_run_hour[hour], band]) {
            part.hours++;
            part.metered_kwh += kw[t];
            part.flat_kwh += flat / 1000;
            part.run_kwh += planned / 1000;
            part.flat_error_kwh += Math.abs(flat / 1000 - kw[t]);
            part.run_error_kwh += Math.abs(planned / 1000 - kw[t]);
          }
        }
      }
      for (let q = 0; q < QUARTERS; q++) run = advanceRun(run, heating);
    }
    result.weeks.push({ from_hour: startHour + from, total: week });
  }
  result.by_band = [...bands].sort(([a], [b]) => a - b).map(([band_c, total]) => ({ band_c, total }));
  return result;
}

export interface ElectricityByOutdoor {
  band_c: number;
  /** Days on which the heater ran and the room was observed well enough to compare. */
  days: number;
  metered_kwh: number;
  /** What the room model says the measured temperatures needed. */
  model_kwh: number;
}

export interface RoomElectricityReview {
  bands: ElectricityByOutdoor[];
  days: number;
  metered_kwh: number;
  model_kwh: number;
  /** Sum over the days of the absolute difference between model and meter, kWh. */
  error_kwh: number;
  /** Day-ahead temperature forecast given the electricity that was used: mean absolute
   * error over every forecast hour, and the same for "the temperature stays where the day began". */
  forecast_hours: number;
  forecast_error_c: number | null;
  unchanged_error_c: number | null;
}

/**
 * Question 2. Each of the last `weeks` weeks is checked against a room model
 * fitted on the history before it; the days are grouped by their mean outdoor
 * temperature. A model whose heater warms the room by one figure per kWh asks
 * for too little electricity on cold days if the heater is a heat pump. The
 * same review scores a change to the model: run it with and without the
 * change (`options`) and compare.
 */
export function reviewRoomElectricity(recorded: HourlyRoomSeries, options: RoomRestViewOptions, weeks: number): RoomElectricityReview {
  // The room's history as the fit reads it: its chosen connected rooms, unmoving readings left out.
  const series = fitRoomRestHistory(recorded, options).series, count = series.room_c.length;
  const bands = new Map<number, ElectricityByOutdoor>();
  const review: RoomElectricityReview = { bands: [], days: 0, metered_kwh: 0, model_kwh: 0, error_kwh: 0, forecast_hours: 0, forecast_error_c: null, unchanged_error_c: null };
  let forecast = 0, unchanged = 0;
  for (let k = weeks; k >= 1; k--) {
    const end = count - (k - 1) * WEEK_HOURS;
    if (end - WEEK_HOURS < MINIMUM_HISTORY_HOURS) continue;
    const check = heldOutRoomRestCheck(sliceHourly(series, 0, end), options, 7);
    if (!check) continue;
    review.forecast_hours += check.forecast_hours;
    forecast += (check.forecast_error_c ?? 0) * check.forecast_hours;
    unchanged += (check.unchanged_error_c ?? 0) * check.forecast_hours;
    for (const day of check.daily) {
      if (day.metered_kwh === null || day.model_kwh === null) continue;
      const from = day.hour - series.start_hour;
      let outdoor = 0, known = 0;
      for (let t = from; t < from + 24; t++) if (!Number.isNaN(series.outdoor_c[t])) { outdoor += series.outdoor_c[t]; known++; }
      if (!known) continue;
      const band_c = heatingBand(outdoor / known), band = bands.get(band_c) ?? { band_c, days: 0, metered_kwh: 0, model_kwh: 0 };
      band.days++; band.metered_kwh += day.metered_kwh; band.model_kwh += day.model_kwh;
      bands.set(band_c, band);
      review.days++; review.metered_kwh += day.metered_kwh; review.model_kwh += day.model_kwh;
      review.error_kwh += Math.abs(day.model_kwh - day.metered_kwh);
    }
  }
  if (review.forecast_hours) { review.forecast_error_c = forecast / review.forecast_hours; review.unchanged_error_c = unchanged / review.forecast_hours; }
  review.bands = [...bands.values()].sort((a, b) => a.band_c - b.band_c);
  return review;
}

export const electricityByOutdoor = (recorded: HourlyRoomSeries, options: RoomRestViewOptions, weeks: number): ElectricityByOutdoor[] =>
  reviewRoomElectricity(recorded, options, weeks).bands;
