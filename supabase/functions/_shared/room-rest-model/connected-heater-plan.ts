/**
 * Room resting-temperature model: how a connected room's heater usually runs,
 * for a plan of the room it also warms.
 *
 * A room whose model is given a connected room's heater (connected-heaters.ts)
 * can only be planned with that heater's running over the plan. A plan takes
 * it from the heater's own history, as it takes a connected room's
 * temperature (connected.ts): how much of each hour of the day the heater ran
 * at a similar outdoor temperature, the most recent hours counting most. That
 * is the heater as its room's own control runs it, which is what warms the
 * room next to it; nothing is assumed about a plan made for it.
 *
 * The history is reduced once into a small table when the room is refitted. A
 * plan only looks the table up. Pure: no database, no fitting.
 * See docs/energy-optimisation/room-rest-model.md, "Connected rooms' heaters".
 */
import { CONNECTED_CLOCK_HOURS, CONNECTED_HALF_LIFE_DAYS, CONNECTED_MIN_HOURS, CONNECTED_STEP_C, CONNECTED_WIDTHS_C } from "./connected.ts";

export interface ConnectedHeaterHistory {
  /** Hours since the Unix epoch of the first hour. */
  start_hour: number;
  /** The heater's input to the room in each hour: 1 while it ran and 0 while it did not, or its mean kW
   * (fit.ts, `connectedHeaterAt`). NaN where its electricity is unknown. */
  drive: Float64Array;
  outdoor_c: Float64Array;
}

export interface ConnectedHeaterReference {
  version: 1;
  /** Outdoor temperature of the first step, °C; step `i` is `outdoor_from_c + i * outdoor_step_c`. */
  outdoor_from_c: number;
  outdoor_step_c: number;
  /** For each hour of the day (UTC) and outdoor step: the heater's mean input in thousandths, null where the history has too few hours. */
  drive_m: (number | null)[][];
  /** Its mean input over the whole history, in thousandths, for an hour of the day with no reference at all. */
  mean_m: number;
  /** Past hours behind the table. */
  hours: number;
}

const hourOfDay = (hour: number) => ((Math.floor(hour) % 24) + 24) % 24;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Reduce a connected heater's hourly history to its table. Null when no hour has both its electricity and the outdoor temperature. */
export function connectedHeaterReference(history: ConnectedHeaterHistory, halfLifeDays = CONNECTED_HALF_LIFE_DAYS): ConnectedHeaterReference | null {
  const count = Math.min(history.drive.length, history.outdoor_c.length);
  // Each hour of the day's past hours, sorted by outdoor temperature.
  const byClock: { outdoor: number; drive: number; weight: number }[][] = Array.from({ length: 24 }, () => []);
  let coldest = Infinity, warmest = -Infinity, hours = 0, total = 0, weights = 0;
  for (let t = 0; t < count; t++) {
    const drive = history.drive[t], outdoor = history.outdoor_c[t];
    if (Number.isNaN(drive + outdoor)) continue;
    const weight = Math.pow(0.5, (count - 1 - t) / (halfLifeDays * 24));
    hours++; total += weight * drive; weights += weight;
    if (outdoor < coldest) coldest = outdoor;
    if (outdoor > warmest) warmest = outdoor;
    byClock[hourOfDay(history.start_hour + t)].push({ outdoor, drive, weight });
  }
  if (!hours) return null;
  for (const list of byClock) list.sort((a, b) => a.outdoor - b.outdoor);
  const step = CONNECTED_STEP_C, from = Math.round(coldest / step) * step, steps = Math.round((warmest - from) / step) + 1;
  const first = (list: { outdoor: number }[], value: number) => {
    let low = 0, high = list.length;
    while (low < high) { const mid = (low + high) >> 1; if (list[mid].outdoor < value) low = mid + 1; else high = mid; }
    return low;
  };
  const table: (number | null)[][] = [];
  for (let clock = 0; clock < 24; clock++) {
    const lists = [-1, 0, 1].filter(shift => Math.abs(shift) <= CONNECTED_CLOCK_HOURS).map(shift => byClock[(clock + shift + 24) % 24]), row: (number | null)[] = [];
    for (let i = 0; i < steps; i++) {
      const centre = from + i * step;
      let value: number | null = null;
      for (const width of CONNECTED_WIDTHS_C) {
        let found = 0, sum = 0, weight = 0;
        for (const list of lists) {
          for (let k = first(list, centre - width); k < list.length && list[k].outdoor <= centre + width; k++) { found++; sum += list[k].weight * list[k].drive; weight += list[k].weight; }
        }
        if (found < CONNECTED_MIN_HOURS) continue;
        value = Math.round(sum / weight * 1000);
        break;
      }
      row.push(value);
    }
    table.push(row);
  }
  return { version: 1, outdoor_from_c: from, outdoor_step_c: step, drive_m: table, mean_m: Math.round(total / weights * 1000), hours };
}

/** One hour of the day's reference at an outdoor temperature. Outside the outdoor temperatures the
 * history covers it is the nearest one's: nothing is continued beyond what was measured. */
function clockDrive(reference: ConnectedHeaterReference, clock: number, outdoorC: number): number | null {
  const row = reference.drive_m[clock];
  if (!Array.isArray(row)) return null;
  let low = 0, high = row.length - 1;
  while (low < row.length && !finite(row[low])) low++;
  while (high >= 0 && !finite(row[high])) high--;
  if (low > high) return null;
  const position = (outdoorC - reference.outdoor_from_c) / reference.outdoor_step_c;
  if (position <= low) return row[low]! / 1000;
  if (position >= high) return row[high]! / 1000;
  let below = Math.floor(position), above = below + 1;
  while (!finite(row[below])) below--;
  while (!finite(row[above])) above++;
  return (row[below]! + (row[above]! - row[below]!) * (position - below) / (above - below)) / 1000;
}

/**
 * The heater's input to the room for each interval ahead. `hour` is the middle
 * of an interval in hours since the Unix epoch, fractions included. Never
 * fails: an interval with no outdoor forecast takes the nearest one before
 * it, and an hour of the day with no reference at all takes the heater's mean
 * over its history. With no outdoor temperature at all, that mean throughout.
 */
export function connectedHeaterAhead(reference: ConnectedHeaterReference, outdoorNowC: number | null, ahead: readonly { hour: number; outdoor_c: number | null }[]): number[] {
  const mean = finite(reference.mean_m) ? Math.max(0, reference.mean_m / 1000) : 0;
  let outdoor = finite(outdoorNowC) ? outdoorNowC : ahead.map(interval => interval.outdoor_c).find(finite) ?? null;
  return ahead.map(interval => {
    if (finite(interval.outdoor_c)) outdoor = interval.outdoor_c;
    if (outdoor === null || !finite(interval.hour)) return mean;
    // An hourly mean describes the middle of its hour.
    const at = interval.hour - 0.5, share = at - Math.floor(at);
    const before = clockDrive(reference, hourOfDay(at), outdoor), after = clockDrive(reference, hourOfDay(at + 1), outdoor);
    const value = before !== null && after !== null ? before + (after - before) * share : before ?? after ?? mean;
    return Math.max(0, value);
  });
}

/** Whether a stored table has the shape a plan can look up; anything else is treated as no table. */
export function usableConnectedHeaterReference(input: unknown): input is ConnectedHeaterReference {
  const value = input as ConnectedHeaterReference | null | undefined;
  return !!value && typeof value === "object" && value.version === 1 && finite(value.outdoor_from_c) && finite(value.outdoor_step_c) && value.outdoor_step_c > 0 &&
    finite(value.mean_m) && Array.isArray(value.drive_m) && value.drive_m.length === 24 &&
    value.drive_m.every(row => Array.isArray(row) && row.every(entry => entry === null || finite(entry)));
}
