/**
 * Room resting-temperature model: a room read by more than one thermometer over time.
 *
 * Two thermometers in one room differ by a steady amount. When the room's
 * thermometer is exchanged, the stored temperature steps by that amount with no
 * cause the model can see. The room itself cannot move that fast, so the step
 * at the exchange, less what the room itself did over the same hours, is the
 * difference between the instruments. Earlier readings are shifted by it, and
 * the whole history is then in the frame of the thermometer the room has now.
 * On the owner's stored hours this reads a known difference to within 0.07 °C
 * at the median and 0.3 °C nine times in ten.
 * No fitting, and nothing is added to the model.
 * See docs/energy-optimisation/room-sensor-inputs.md.
 */
import type { HourlyRoomSeries } from "./hourly.ts";

export interface ThermometerChange {
  /** The first hour read by the new thermometer, hours since the Unix epoch. */
  hour: number;
  /** New minus old at the exchange, °C, applied to every earlier reading.
   * Null when it could not be measured; earlier readings are then left as they were. */
  offset_c: number | null;
}

/** The last old reading and the first new one must be this close for the step to be the instruments'. */
export const EXCHANGE_GAP_HOURS = 3;
/** Two thermometers in one room have not been seen further apart than this; a
 * larger step says the new one is somewhere else, which no shift repairs. */
export const EXCHANGE_LIMIT_C = 5;
/** Earlier days used for what the room usually does over the same hours. */
const USUAL_DAYS = 7;
const USUAL_DAYS_NEEDED = 3;

/**
 * What the room itself did from hour `before` to hour `after`, without using
 * that change: by the same hours on earlier days, by the last change before
 * carried forward, by the first change after carried back, or by the mean of
 * those two. The rule used is the one that was closest for these hours of the
 * day on the earlier days, so a heater that runs every morning is expected
 * and a quiet hour is simply continued. Readings from `lower` up to `before`
 * are the old thermometer's and those from `after` below `upper` the new one's;
 * only differences within one thermometer are taken.
 */
function ownChange(room: Float64Array, before: number, after: number, lower: number, upper: number): number {
  const span = after - before, known = (t: number) => t >= lower && t < upper && !Number.isNaN(room[t]);
  // Guesses for the pair moved `back` days into the old thermometer's readings; 0 is the exchange itself.
  const guesses = (back: number): (number | null)[] => {
    const a = before - 24 * back, b = after - 24 * back;
    let usual = 0, days = 0;
    for (let day = back + 1; day <= back + USUAL_DAYS; day++) {
      const x = before - 24 * day, y = after - 24 * day;
      if (!known(x) || !known(y)) continue;
      usual += room[y] - room[x];
      days++;
    }
    const carried = known(a - 1) && known(a) ? (room[a] - room[a - 1]) * span : null;
    const returned = known(b + 1) && known(b) ? (room[b + 1] - room[b]) * span : null;
    return [days >= USUAL_DAYS_NEEDED ? usual / days : null, carried, returned, carried !== null && returned !== null ? (carried + returned) / 2 : null];
  };
  const now = guesses(0), miss = now.map(() => 0), scored = now.map(() => 0);
  for (let back = 1; back <= USUAL_DAYS; back++) {
    const a = before - 24 * back, b = after - 24 * back;
    if (!known(a) || !known(b) || b >= before) continue;
    guesses(back).forEach((guess, rule) => {
      if (guess === null) return;
      miss[rule] += Math.abs(room[b] - room[a] - guess);
      scored[rule]++;
    });
  }
  let best = -1;
  for (let rule = 0; rule < now.length; rule++) {
    if (now[rule] === null || scored[rule] < USUAL_DAYS_NEEDED) continue;
    if (best < 0 || miss[rule] / scored[rule] < miss[best] / scored[best]) best = rule;
  }
  if (best >= 0) return now[best]!;
  // Too little history to judge the rules: the middle of what there is, and with nothing at all, no change.
  const some = now.slice(0, 3).filter((guess): guess is number => guess !== null).sort((x, y) => x - y);
  return !some.length ? 0 : some.length % 2 ? some[some.length >> 1] : (some[0] + some[1]) / 2;
}

/**
 * Put every reading in the frame of the newest thermometer. `changeHours` are
 * the first hours read by each new thermometer, in hours since the Unix epoch.
 * An exchange whose step cannot be measured is reported with a null offset and
 * shifts nothing.
 */
export function alignThermometers(series: HourlyRoomSeries, changeHours: readonly number[]): { series: HourlyRoomSeries; thermometers: ThermometerChange[] } {
  const count = series.room_c.length, room = series.room_c;
  const at = [...new Set(changeHours)].filter(Number.isSafeInteger).map(hour => hour - series.start_hour)
    .filter(t => t > 0 && t < count).sort((a, b) => a - b);
  if (!at.length) return { series, thermometers: [] };
  const offsets = at.map((t, k): number | null => {
    const from = k ? at[k - 1] : 0;
    let before = t - 1, after = t;
    while (before >= from && Number.isNaN(room[before])) before--;
    while (after < count && after < (at[k + 1] ?? count) && Number.isNaN(room[after])) after++;
    if (before < from || after >= (at[k + 1] ?? count) || after - before > EXCHANGE_GAP_HOURS) return null;
    const offset = room[after] - room[before] - ownChange(room, before, after, from, at[k + 1] ?? count);
    return Math.abs(offset) <= EXCHANGE_LIMIT_C ? offset : null;
  });
  const aligned = Float64Array.from(room);
  // From the newest exchange backwards, each earlier stretch carries every later offset.
  let shift = 0;
  for (let k = at.length - 1; k >= 0; k--) {
    shift += offsets[k] ?? 0;
    if (shift !== 0) for (let t = k ? at[k - 1] : 0; t < at[k]; t++) aligned[t] += shift;
  }
  return { series: { ...series, room_c: aligned },
    thermometers: at.map((t, k) => ({ hour: series.start_hour + t, offset_c: offsets[k] === null ? null : Math.round(offsets[k]! * 100) / 100 })) };
}

/**
 * The same shifts applied to another series of that room's readings: its
 * temperature as a connected room sees it. `changes` are the room's exchanges
 * as `alignThermometers` reported them, and `startHour` is the hour of
 * `values[0]`. An exchange that could not be measured shifts nothing.
 */
export function shiftForThermometerChanges(values: Float64Array, startHour: number, changes: readonly ThermometerChange[]): Float64Array {
  const sorted = changes.filter(change => Number.isSafeInteger(change.hour)).sort((a, b) => a.hour - b.hour);
  if (!sorted.some(change => change.offset_c)) return values;
  const shifted = Float64Array.from(values);
  let shift = 0;
  for (let k = sorted.length - 1; k >= 0; k--) {
    shift += sorted[k].offset_c ?? 0;
    if (shift === 0) continue;
    const from = Math.max(0, k ? sorted[k - 1].hour - startHour : 0), to = Math.min(shifted.length, sorted[k].hour - startHour);
    for (let t = from; t < to; t++) shifted[t] += shift;
  }
  return shifted;
}
