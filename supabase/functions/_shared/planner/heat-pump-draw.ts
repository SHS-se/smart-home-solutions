/**
 * What a heat pump's heating quarter is expected to draw, by where the quarter
 * falls in the unit's run.
 *
 * User requirement, 2 December 2026: a heat pump must not be planned as one
 * fixed consumption. It draws more while it recovers from standing idle than
 * it does once it is running steadily, and how much more depends on the
 * outdoor temperature. The device's learned start-up model
 * (device-learning/heat-pump-startup.ts) already states both per 5 °C outdoor
 * band, with the mean outdoor temperature each band was measured at: the draw of the hour a run starts in, of the two hours after it, and
 * of steady running. This is the planner's reading of that model.
 *
 * A run starts with the first heating quarter after the unit has stood idle
 * for a whole hour, the learner's standby hour. Shorter pauses belong to the
 * run they interrupt. A quarter's place in its run is the hour of the run it
 * falls in. Nothing here fits, reads a database or chooses a schedule.
 * See docs/energy-optimisation/room-heat-pump-model.md, "The planned draw".
 */
import { HEATING_BAND_WIDTH_C, heatingBand } from "./heating-bands.ts";

export const HEAT_PUMP_STARTUP_METHOD = "heat_pump_startup_v1";
/** Below this mean draw the compressor did not run (fan and electronics only). */
export const STANDBY_W = 100;
/** Hours after the start hour that belong to its recovery. */
export const RECOVERY_HOURS = 2;
/** The hour of a run from which the unit is running steadily. */
export const RUNNING_HOUR = RECOVERY_HOURS + 1;
const QUARTERS_PER_HOUR = 4;
/** Idle quarters after which the next heating quarter is a start: one standby hour. */
export const IDLE_QUARTERS = QUARTERS_PER_HOUR;
const RUNNING_QUARTERS = RUNNING_HOUR * QUARTERS_PER_HOUR;

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

export interface HeatPumpRunBand {
  band_c: number;
  /** Mean outdoor temperature of the hours the band's figures were measured in. */
  outdoor_c: number;
  /** Mean draw, W, in each hour of a run: the hour it starts in, each recovery hour after it,
   * and last steady running. Null where the band never showed that hour. */
  hours_w: (number | null)[];
}

/** Where a unit stands in a run before a quarter. */
export interface HeatPumpRun {
  /** Quarters since the run began; null when no run is in progress. */
  age_quarters: number | null;
  /** Idle quarters up to now, counted to `IDLE_QUARTERS`. */
  idle_quarters: number;
}

/** A unit that has been running for hours: what is assumed where nothing says it stood idle. */
export const STEADY_RUN: HeatPumpRun = { age_quarters: RUNNING_QUARTERS, idle_quarters: 0 };

/** The start-up model as a planning capture carries it, with the stored model's revision. */
export interface HeatPumpRunDraw {
  method: typeof HEAT_PUMP_STARTUP_METHOD;
  revision: number;
  bands: HeatPumpRunBand[];
  /** Where the unit stood at capture, from the last day's metered quarters. Absent when the
   * meter is not the unit's alone; the unit is then taken to be running steadily. */
  run?: HeatPumpRun;
}

/**
 * The planner's figures from a stored start-up model; null when it states none.
 *
 * The start hour usually begins part-way through its clock hour, so its metered
 * mean understates a whole hour of starting. A start is therefore planned at no
 * less than the hour after it.
 */
export function readHeatPumpRunBands(value: unknown): HeatPumpRunBand[] | null {
  const model = value as { method?: unknown; bands?: unknown } | null;
  if (!model || typeof model !== "object" || model.method !== HEAT_PUMP_STARTUP_METHOD || !Array.isArray(model.bands)) return null;
  const draw = (watts: unknown) => finite(watts) && watts > 0 ? watts : null;
  const bands = new Map<number, HeatPumpRunBand>();
  for (const item of model.bands as { band_c?: unknown; outdoor_c?: unknown; first_hour_w?: unknown; recovery_w?: unknown; running_w?: unknown }[]) {
    if (!item || typeof item !== "object" || !finite(item.band_c) || heatingBand(item.band_c) !== item.band_c) continue;
    // A band's figures belong to the outdoor temperature they were measured at; a model that does not say takes the band's middle.
    const outdoor_c = finite(item.outdoor_c) ? Math.min(item.band_c + HEATING_BAND_WIDTH_C, Math.max(item.band_c, item.outdoor_c)) : item.band_c + HEATING_BAND_WIDTH_C / 2;
    const recovery = Array.from({ length: RECOVERY_HOURS }, (_, hour) => draw(Array.isArray(item.recovery_w) ? item.recovery_w[hour] : null));
    const first = draw(item.first_hour_w);
    const start = first === null ? null : Math.max(first, recovery[0] ?? 0);
    const hours_w = [start, ...recovery, draw(item.running_w)];
    if (hours_w.some(watts => watts !== null)) bands.set(item.band_c, { band_c: item.band_c, outdoor_c, hours_w });
  }
  return bands.size ? [...bands.values()].sort((a, b) => a.band_c - b.band_c) : null;
}

/** A captured profile as planning may use it; anything malformed is treated as absent. */
export function isHeatPumpRunDraw(value: unknown): value is HeatPumpRunDraw {
  const draw = value as HeatPumpRunDraw | null;
  return !!draw && typeof draw === "object" && draw.method === HEAT_PUMP_STARTUP_METHOD && finite(draw.revision) &&
    Array.isArray(draw.bands) && draw.bands.length > 0 && draw.bands.every(band => band && finite(band.band_c) && finite(band.outdoor_c) &&
      Array.isArray(band.hours_w) && band.hours_w.length === RUNNING_HOUR + 1 &&
      band.hours_w.every(watts => watts === null || finite(watts) && watts > 0)) &&
    (draw.run === undefined || !!draw.run && (draw.run.age_quarters === null || finite(draw.run.age_quarters) && draw.run.age_quarters >= 0) &&
      finite(draw.run.idle_quarters) && draw.run.idle_quarters >= 0);
}

/** The hour of its run a heating quarter falls in, given where the unit stood before it. */
export function runHour(run: HeatPumpRun): number {
  return run.age_quarters === null ? 0 : Math.min(RUNNING_HOUR, Math.floor(run.age_quarters / QUARTERS_PER_HOUR));
}

/** Where the unit stands after one more quarter, heating or idle. */
export function advanceRun(run: HeatPumpRun, heating: boolean): HeatPumpRun {
  if (heating) return { age_quarters: Math.min(RUNNING_QUARTERS, (run.age_quarters ?? 0) + 1), idle_quarters: 0 };
  const idle = Math.min(IDLE_QUARTERS, run.idle_quarters + 1);
  return { idle_quarters: idle, age_quarters: idle >= IDLE_QUARTERS || run.age_quarters === null ? null
    : Math.min(RUNNING_QUARTERS, run.age_quarters + 1) };
}

/**
 * Where a unit stands after its metered quarters, oldest first, in mean W.
 * A quarter with no reading is unknown, never idle: it counts as heating, so
 * missing or late data cannot turn the next quarter into a start.
 */
export function heatPumpRunAfter(quartersW: readonly (number | null | undefined)[]): HeatPumpRun {
  let run = STEADY_RUN;
  for (const watts of quartersW) run = advanceRun(run, !finite(watts) || watts >= STANDBY_W);
  return run;
}

/**
 * An hour's draw at an outdoor temperature: a straight line between the two
 * bands on either side that state the hour, each at the mean outdoor
 * temperature its figures were measured at. A unit's draw changes a great deal
 * across one 5 °C band, so a figure that stepped at band edges was measurably
 * worse than this (docs/energy-optimisation/room-heat-pump-model.md). Colder
 * or warmer than every band that states the hour, the nearest one's figure
 * stands in: nothing is extended beyond what was measured. `band_c` names the
 * nearer band.
 */
export function heatPumpRunDrawAt(bands: readonly HeatPumpRunBand[], hour: number, outdoorC: number | null | undefined):
  { watts: number; band_c: number } | null {
  if (!finite(outdoorC)) return null;
  const at = Math.min(RUNNING_HOUR, hour);
  let below: HeatPumpRunBand | null = null, above: HeatPumpRunBand | null = null;
  for (const band of bands) {
    if (band.hours_w[at] === null || band.hours_w[at] === undefined) continue;
    if (band.outdoor_c <= outdoorC ? !below || band.outdoor_c > below.outdoor_c : !above || band.outdoor_c < above.outdoor_c) {
      if (band.outdoor_c <= outdoorC) below = band; else above = band;
    }
  }
  const end = below ?? above;
  if (!end) return null;
  if (!below || !above) return { watts: end.hours_w[at]!, band_c: end.band_c };
  const share = (outdoorC - below.outdoor_c) / (above.outdoor_c - below.outdoor_c);
  return { watts: below.hours_w[at]! + (above.hours_w[at]! - below.hours_w[at]!) * share, band_c: (share <= 0.5 ? below : above).band_c };
}

/** The hour of its run each quarter of a programme falls in; null for an idle quarter. */
export function runHours(heating: readonly boolean[], before: HeatPumpRun = STEADY_RUN): (number | null)[] {
  let run = before;
  return heating.map(on => {
    const hour = on ? runHour(run) : null;
    run = advanceRun(run, on);
    return hour;
  });
}

/**
 * What a heating quarter is planned to draw in each hour of a run at one
 * outdoor temperature, as the Model tab shows it: the figure on the line
 * between the bands, never below steady running. The last entry is steady running; null there
 * means the model states none and the unit's measured running power is used.
 */
export function plannedRunHoursW(bands: readonly HeatPumpRunBand[], outdoorC: number): (number | null)[] {
  const steady = heatPumpRunDrawAt(bands, RUNNING_HOUR, outdoorC)?.watts ?? null;
  return Array.from({ length: RUNNING_HOUR + 1 }, (_, hour) => {
    if (hour === RUNNING_HOUR) return steady;
    const started = heatPumpRunDrawAt(bands, hour, outdoorC)?.watts ?? null;
    return started === null ? steady : Math.max(started, steady ?? 0);
  });
}
