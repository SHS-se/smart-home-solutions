import type { RoomRestView } from './room-rest-view';

type Check = NonNullable<RoomRestView['check']>;

/** The hours a chart shows, as positions in its series: from the first to the last, both whole or part hours. */
export interface HourWindow { from: number; to: number }

/** The least a chart can be zoomed in to. */
export const LEAST_HOURS = 24;

/** A window of at least LEAST_HOURS that stays inside a series of `count` hours. */
export function clampWindow(window: HourWindow, count: number): HourWindow {
  const last = Math.max(1, count - 1), width = Math.min(last, Math.max(Math.min(LEAST_HOURS, last), window.to - window.from));
  const from = Math.min(Math.max(0, window.from), last - width);
  return { from, to: from + width };
}

/** Zoom by `factor` (above 1 shows less) so that `around` stays where it is on the screen. */
export function zoomWindow(window: HourWindow, count: number, factor: number, around: number): HourWindow {
  if (!(factor > 0) || !Number.isFinite(factor)) return clampWindow(window, count);
  const last = Math.max(1, count - 1), least = Math.min(LEAST_HOURS, last), width = window.to - window.from;
  const next = Math.min(last, Math.max(least, width / factor)), share = width > 0 ? (around - window.from) / width : 0.5;
  return clampWindow({ from: around - share * next, to: around + (1 - share) * next }, count);
}

/**
 * Where two fingers have taken the window: the two hours they were put on stay under them. Fingers that only
 * move together pan; fingers that move apart or together zoom as well.
 */
export function pinchWindow(start: HourWindow, count: number, began: readonly [number, number], now: readonly [number, number], left: number, width: number): HourWindow {
  const hour = (x: number) => start.from + (x - left) / Math.max(1, width) * (start.to - start.from);
  const a = hour(Math.min(...began)), b = hour(Math.max(...began)), p = Math.min(...now), q = Math.max(...now);
  // Fingers closer together than this say nothing about how far to zoom; the window then only follows them.
  const spread = Math.max(...began) - Math.min(...began), perPixel = spread < 12 || q - p < 12 ? (start.to - start.from) / Math.max(1, width) : (b - a) / (q - p);
  const last = Math.max(1, count - 1), total = Math.min(last, Math.max(Math.min(LEAST_HOURS, last), perPixel * width)), each = total / Math.max(1, width);
  const middle = (a + b) / 2, from = middle - ((p + q) / 2 - left) * each;
  return clampWindow({ from, to: from + total }, count);
}

/** A line through hourly values. It breaks where a value is missing and, for a forecast, where it starts again. */
export function hourlyPath(values: readonly (number | null)[], x: (index: number) => number, y: (value: number) => number, restartEvery = 0): string {
  let path = '', drawing = false;
  values.forEach((value, index) => {
    if (value === null || !Number.isFinite(value)) { drawing = false; return; }
    if (restartEvery > 0 && index % restartEvery === 0) drawing = false;
    path += `${drawing ? 'L' : 'M'}${Math.round(x(index) * 10) / 10} ${Math.round(y(value) * 10) / 10}`;
    drawing = true;
  });
  return path;
}

/** The trial's forecast hour by hour beside the room's own check; null where it has none. */
export function alignedForecast(check: Check, trial: Check | null | undefined): (number | null)[] | null {
  if (!trial) return null;
  const shift = check.start_hour - trial.start_hour;
  // Both start again every 24 hours; on other hours they are not the same forecasts and are not compared.
  if (shift % 24 !== 0) return null;
  const line = check.measured_c.map((_, index) => trial.model_c[index + shift] ?? null);
  return line.some(value => value !== null) ? line : null;
}

export interface ModelScore {
  /** Mean distance between the forecast and the measured temperature, °C. */
  error_c: number;
  /** The owner's one figure, 0 to 1: 1 is the same line, each 0.01 less is 0.01 °C, 0 is 1 °C or more. */
  match: number;
}

/** How far each forecast is from what was measured, over the hours in which all the lines are drawn. */
export function scoreForecasts(measured: readonly (number | null)[], forecasts: readonly (readonly (number | null)[])[]): (ModelScore | null)[] {
  let hours = 0;
  const sums = forecasts.map(() => 0);
  measured.forEach((value, index) => {
    if (value === null || forecasts.some(line => typeof line[index] !== 'number')) return;
    hours++;
    forecasts.forEach((line, k) => { sums[k] += Math.abs((line[index] as number) - value); });
  });
  return sums.map(sum => hours ? { error_c: sum / hours, match: Math.max(0, 1 - sum / hours) } : null);
}

export interface HeatSources {
  /** Connected rooms, most warming or cooling first. */
  rooms: { key: string; c: number }[];
  heater_c: number;
  sun_c: number;
  /** Warmth the model cannot place: its steady figure and its surroundings that nothing measures. */
  unexplained_c: number;
  outdoor_c: number;
  modeled_c: number;
  measured_c: number;
  /** Hours of forecast and measurements behind a day; the mean of the days for an average. */
  hours: number;
  days: number;
}

/**
 * What warmed and cooled the room, °C: on the day that begins at `hour`, or on an average day of the check.
 * Null where there is no forecast with measurements beside it. The parts add up to `modeled_c`.
 */
export function heatSources(view: Pick<RoomRestView, 'peers' | 'check'>, hour: number | null): HeatSources | null {
  const days = (view.check?.breakdown ?? []).filter(day => hour === null || day.hour === hour);
  if (!days.length) return null;
  const mean = (value: (day: Check['breakdown'][number]) => number) => days.reduce((sum, day) => sum + value(day), 0) / days.length;
  return { rooms: view.peers.map((key, j) => ({ key, c: mean(day => day.peers_c[j] ?? 0) })).sort((a, b) => Math.abs(b.c) - Math.abs(a.c)),
    heater_c: mean(day => day.heater_c), sun_c: mean(day => day.solar_c), unexplained_c: mean(day => day.background_c), outdoor_c: mean(day => day.outdoor_c),
    modeled_c: mean(day => day.modeled_c), measured_c: mean(day => day.measured_c), hours: mean(day => day.hours), days: days.length };
}
