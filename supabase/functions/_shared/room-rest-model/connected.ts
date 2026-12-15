/**
 * Room resting-temperature model: a connected room's temperature over a plan.
 *
 * A room's plan needs the temperature of each room it is connected to for
 * every interval ahead. That temperature is taken from the connected room's
 * own history: the hours at the same time of day with a similar outdoor
 * temperature, the most recent counting most, with the room's present
 * difference from them fading over a few hours. A room whose temperature
 * follows something other than the weather and the clock is forecast better
 * by holding its present temperature, and which of the two a room gets is
 * decided on its own last days. Colder than anything in the history, the
 * coldest reference is continued along the room's own change with the cold,
 * never warmer than that reference, and the caller is told so it can say so.
 *
 * The history is reduced once into a small table when the room is refitted.
 * A plan only looks the table up: its work is in proportion to the plan's
 * length, not the history's. Nothing here reads a database or fits a room.
 * See docs/energy-optimisation/room-rest-model.md, "Planner use".
 */

/** Outdoor temperature step of the table, °C. */
export const CONNECTED_STEP_C = 1.5;
/** Past hours count when their outdoor temperature is within this of the step's; widened when too few do. */
export const CONNECTED_WIDTHS_C: readonly number[] = [1.5, 3, 6];
/** Fewer matching hours than this widens the outdoor range. */
export const CONNECTED_MIN_HOURS = 5;
/** Past hours count within this many hours of the time of day. */
export const CONNECTED_CLOCK_HOURS = 1;
/** A past hour counts half as much for every this many days of age. */
export const CONNECTED_HALF_LIFE_DAYS = 45;
/** The room's present difference from its reference halves every this many hours. */
export const CONNECTED_FADE_HALF_LIFE_H = 6;
/** The room's own last days on which the reference and holding are compared. */
export const CONNECTED_CHECK_DAYS = 14;
/** In the comparison a forecast is made every this many hours, for the next 24. */
const CHECK_EVERY_H = 6;
const CHECK_AHEAD_H = 24;
/** The room's change with the cold is measured over this much outdoor temperature above its coldest hours, °C. */
export const CONNECTED_COLD_SPAN_C = 6;

export interface ConnectedRoomHistory {
  /** Hours since the Unix epoch of the first hour. */
  start_hour: number;
  /** Hourly mean room and outdoor temperature, NaN where missing. */
  room_c: Float64Array;
  outdoor_c: Float64Array;
}

export interface ConnectedRoomReference {
  version: 1;
  /** Outdoor temperature of the first step, °C; step `i` is `outdoor_from_c + i * outdoor_step_c`. */
  outdoor_from_c: number;
  outdoor_step_c: number;
  /** For each hour of the day (UTC) and outdoor step: the room's reference temperature in tenths of a degree, null where the history has too few hours. */
  reference_dc: (number | null)[][];
  /** For each hour of the day: the room's change per °C outdoors over its coldest hours, never negative. */
  cold_c_per_c: number[];
  /** Past hours behind the table. */
  hours: number;
  /** The coldest outdoor hour in the history, °C. */
  coldest_outdoor_c: number;
  /** What forecast the room's own last days better. */
  method: "reference" | "hold";
  /** The comparison behind `method`: mean error in °C of each, a day ahead; null when the history is too short to compare. */
  check: null | { days: number; forecasts: number; reference_error_c: number; hold_error_c: number };
}

const hourOfDay = (hour: number) => ((Math.floor(hour) % 24) + 24) % 24;

/** The median of `values` by weight. */
function weightedMedian(values: number[], weights: number[]): number {
  // The values' places in rising order, equal values staying in the order given: the order a stable sort
  // gives, so the weights below are added in the same order as ever. A merge over whole-number arrays
  // reaches it several times faster than a sort with a comparison callback, and a table needs thousands.
  const count = values.length;
  let order = new Int32Array(count), spare = new Int32Array(count);
  for (let i = 0; i < count; i++) order[i] = i;
  for (let width = 1; width < count; width *= 2) {
    for (let low = 0; low < count; low += 2 * width) {
      const middle = Math.min(low + width, count), high = Math.min(low + 2 * width, count);
      let a = low, b = middle, k = low;
      while (a < middle && b < high) spare[k++] = values[order[b]] < values[order[a]] ? order[b++] : order[a++];
      while (a < middle) spare[k++] = order[a++];
      while (b < high) spare[k++] = order[b++];
    }
    const swap = order; order = spare; spare = swap;
  }
  let total = 0;
  for (const w of weights) total += w;
  let seen = 0;
  for (const i of order) {
    seen += weights[i];
    if (seen >= total / 2) return values[i];
  }
  return values[order[order.length - 1]];
}

/** The table from the hours before `end`, without the comparison. */
function table(history: ConnectedRoomHistory, end: number, halfLifeDays: number): Omit<ConnectedRoomReference, "method" | "check"> | null {
  // Each hour of the day's past hours, sorted by outdoor temperature.
  const byClock: { outdoor: number; room: number; weight: number }[][] = Array.from({ length: 24 }, () => []);
  let coldest = Infinity, warmest = -Infinity, hours = 0;
  for (let t = 0; t < end; t++) {
    const room = history.room_c[t], outdoor = history.outdoor_c[t];
    if (Number.isNaN(room + outdoor)) continue;
    hours++;
    if (outdoor < coldest) coldest = outdoor;
    if (outdoor > warmest) warmest = outdoor;
    byClock[hourOfDay(history.start_hour + t)].push({ outdoor, room, weight: Math.pow(0.5, (end - 1 - t) / (halfLifeDays * 24)) });
  }
  if (!hours) return null;
  for (const list of byClock) list.sort((a, b) => a.outdoor - b.outdoor);
  const step = CONNECTED_STEP_C, from = Math.round(coldest / step) * step, steps = Math.round((warmest - from) / step) + 1;
  const first = (list: { outdoor: number }[], value: number) => {
    let low = 0, high = list.length;
    while (low < high) { const mid = (low + high) >> 1; if (list[mid].outdoor < value) low = mid + 1; else high = mid; }
    return low;
  };
  const near = (clock: number) => [-1, 0, 1].filter(shift => Math.abs(shift) <= CONNECTED_CLOCK_HOURS).map(shift => byClock[(clock + shift + 24) % 24]);
  const reference: (number | null)[][] = [], cold: number[] = [];
  for (let clock = 0; clock < 24; clock++) {
    const lists = near(clock), row: (number | null)[] = [];
    // The room's change per °C outdoors over its coldest hours at this time of
    // day: a weighted straight line through them. A room that is warmer when it
    // is colder outdoors has no change to continue, so the slope is never negative.
    let n = 0, sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0, low = Infinity;
    for (const list of lists) if (list.length && list[0].outdoor < low) low = list[0].outdoor;
    for (const list of lists) {
      for (let k = 0; k < list.length && list[k].outdoor <= low + CONNECTED_COLD_SPAN_C; k++) {
        const { outdoor, room, weight } = list[k];
        n++; sw += weight; sx += weight * outdoor; sy += weight * room; sxx += weight * outdoor * outdoor; sxy += weight * outdoor * room;
      }
    }
    const spread = sw > 0 ? sxx - sx * sx / sw : 0;
    const slope = Math.max(0, n >= CONNECTED_MIN_HOURS && spread > 1e-9 ? (sxy - sx * sy / sw) / spread : 0);
    for (let i = 0; i < steps; i++) {
      const centre = from + i * step;
      let value: number | null = null;
      for (const width of CONNECTED_WIDTHS_C) {
        const rooms: number[] = [], weights: number[] = [];
        let milder = 0, weight = 0;
        for (const list of lists) {
          for (let k = first(list, centre - width); k < list.length && list[k].outdoor <= centre + width; k++) {
            rooms.push(list[k].room); weights.push(list[k].weight);
            milder += list[k].weight * (list[k].outdoor - centre); weight += list[k].weight;
          }
        }
        if (rooms.length < CONNECTED_MIN_HOURS) continue;
        // At the cold end the hours that match a step are mostly milder than it.
        // Their median is moved to the step along the room's change with the cold,
        // so the coldest references are not warmer than the room was.
        const moved = centre < low + CONNECTED_COLD_SPAN_C ? slope * Math.max(0, milder / weight) : 0;
        value = Math.round((weightedMedian(rooms, weights) - moved) * 10);
        break;
      }
      row.push(value);
    }
    reference.push(row);
    cold.push(Math.round(slope * 1000) / 1000);
  }
  return { version: 1, outdoor_from_c: from, outdoor_step_c: step, reference_dc: reference, cold_c_per_c: cold, hours, coldest_outdoor_c: Math.round(coldest * 10) / 10 };
}

type Table = Pick<ConnectedRoomReference, "outdoor_from_c" | "outdoor_step_c" | "reference_dc" | "cold_c_per_c">;

/** One hour of the day's reference at an outdoor temperature, and whether that is colder than every reference it has. */
function clockReference(reference: Table, clock: number, outdoorC: number): { c: number; colder: boolean } | null {
  const row = reference.reference_dc[clock], step = reference.outdoor_step_c;
  let low = 0, high = row.length - 1;
  while (low < row.length && row[low] === null) low++;
  while (high >= 0 && row[high] === null) high--;
  if (low > high) return null;
  const position = (outdoorC - reference.outdoor_from_c) / step;
  // Colder than the coldest reference: continue along the room's own change with the cold.
  if (position < low) return { c: row[low]! / 10 - reference.cold_c_per_c[clock] * (low - position) * step, colder: true };
  if (position >= high) return { c: row[high]! / 10, colder: false };
  // Between two steps; a step without a reference takes the nearest ones either side.
  let below = Math.floor(position), above = below + 1;
  while (row[below] === null) below--;
  while (row[above] === null) above++;
  const share = (position - below) / (above - below);
  return { c: (row[below]! + (row[above]! - row[below]!) * share) / 10, colder: false };
}

/** The reference at a time and outdoor temperature, between the two hours of the day either side of it. */
function referenceAt(reference: Table, hour: number, outdoorC: number): { c: number; colder: boolean } | null {
  // An hourly mean describes the middle of its hour.
  const at = hour - 0.5, share = at - Math.floor(at);
  const before = clockReference(reference, hourOfDay(at), outdoorC), after = clockReference(reference, hourOfDay(at + 1), outdoorC);
  if (!before || !after) return before ?? after;
  return { c: before.c + (after.c - before.c) * share, colder: before.colder || after.colder };
}

/**
 * How an unheated house cools, as a plan follows it for a connected room in Off mode: the share of the
 * gap to the resting temperature closed per hour, and that resting temperature for each interval of the
 * plan, null where it is not known (house.ts, `houseCoolingAhead`).
 */
export interface ConnectedRoomCooling { return_per_h: number; rest_c: readonly (number | null | undefined)[] }

export interface ConnectedRoomForecast {
  /** The room's temperature for each interval asked for, °C; null only when nothing is known about the room at all. */
  temperature_c: (number | null)[];
  method: "reference" | "hold";
  /** True when an interval's outdoor temperature is colder than the room's references reach, so the
   * forecast continues along the room's change with the cold. The plan says so, naming the room. */
  colder_than_history: boolean;
  /** The coldest outdoor temperature in the room's history, °C, for that note. */
  coldest_outdoor_c: number | null;
}

/**
 * A connected room's temperature for each interval ahead. `hour` is the middle
 * of an interval in hours since the Unix epoch, fractions included. A missing
 * reading never fails the forecast: without the room's present temperature the
 * reference stands alone, without a reference the present temperature is held,
 * and an interval with no outdoor forecast takes the nearest one before it.
 *
 * `off` marks the intervals in which the room is in Off mode (owner, 13
 * December 2026). The reference is the room as it was while it was heated, so
 * in those intervals the room is never taken warmer than it is now: its
 * present temperature, or its reference where that is colder. Without a
 * present temperature there is nothing to hold and the reference stands, for
 * the caller to say so. Without `off`, or with none set, nothing changes.
 *
 * `cooling` is how the house as a whole cools, as this room may follow it
 * (owner, 15 December 2026; house.ts). With it, a room in Off mode is not kept
 * at that figure for the whole stretch either: from the first interval of each
 * Off stretch it closes the gap to the resting temperature given, at the pace
 * given, as if nothing heated it, and is never taken warmer than the figure
 * above for the same interval. That holds for a room that is held as for one
 * read from its reference. Without `cooling`, without a present temperature, or in an
 * interval the resting temperature is not known for, the figure above stands
 * exactly; outside Off intervals `cooling` is not read at all.
 */
export function forecastConnectedRoom(
  reference: ConnectedRoomReference | null,
  now: { hour: number; room_c: number | null; outdoor_c: number | null },
  ahead: readonly { hour: number; outdoor_c: number | null }[],
  off?: readonly (boolean | null | undefined)[] | null,
  cooling?: ConnectedRoomCooling | null,
): ConnectedRoomForecast {
  const finite = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value);
  const present = finite(now.room_c) ? now.room_c : null;
  // Along the house's cooling curve through each stretch of Off intervals. `settled` is where the room has
  // come to at the middle of the interval before, null outside a stretch; `usual` is what the interval is
  // given without the curve, which the room is never taken above.
  const pace = cooling && finite(cooling.return_per_h) && cooling.return_per_h >= 0 && present !== null && off ? cooling.return_per_h : null;
  let settled: number | null = null, before = now.hour;
  const cooled = (i: number, usual: number): number => {
    if (pace === null || off![i] !== true) { settled = null; return usual; }
    const rest = cooling!.rest_c[i], from: number = settled ?? usual, hours = Math.max(0, ahead[i].hour - (settled === null && i > 0 ? ahead[i].hour : before));
    before = ahead[i].hour;
    // Without a resting temperature for the interval the room stays where the curve has brought it.
    const next: number = finite(rest) ? rest + (from - rest) * Math.exp(-pace * hours) : from;
    settled = finite(next) ? Math.min(usual, next) : usual;
    return settled;
  };
  const held: ConnectedRoomForecast = { temperature_c: present === null ? ahead.map(() => null) : ahead.map((_, i) => cooled(i, present)),
    method: "hold", colder_than_history: false, coldest_outdoor_c: reference?.coldest_outdoor_c ?? null };
  if (!reference || (reference.method === "hold" && present !== null)) return held;
  settled = null; before = now.hour;
  let outdoor = finite(now.outdoor_c) ? now.outdoor_c : ahead.map(interval => interval.outdoor_c).find(finite) ?? null;
  if (outdoor === null) return held;
  const start = referenceAt(reference, now.hour, outdoor);
  // The room's present difference from its reference fades; it is not assumed to last the plan.
  const difference = present !== null && start ? present - start.c : 0;
  let colder = false;
  const temperature = ahead.map((interval, i) => {
    if (finite(interval.outdoor_c)) outdoor = interval.outdoor_c;
    const found = referenceAt(reference, interval.hour, outdoor!);
    if (!found) return present === null ? present : cooled(i, present);
    const value = found.c + difference * Math.pow(0.5, Math.max(0, interval.hour - now.hour) / CONNECTED_FADE_HALF_LIFE_H);
    // In Off mode the room is not taken warmer than its present temperature; the reference is then not what was read.
    if (off?.[i] === true && present !== null && present <= value) return cooled(i, present);
    if (found.colder) colder = true;
    return cooled(i, value);
  });
  return { temperature_c: temperature, method: "reference", colder_than_history: colder, coldest_outdoor_c: reference.coldest_outdoor_c };
}

/**
 * Reduce a room's hourly history to its reference table and decide, on the
 * room's own last days, between the reference and holding the present
 * temperature. The comparison makes a forecast every six hours for the next
 * 24 from a table that has not seen those days, with the measured outdoor
 * temperature standing in for its forecast. Null when the room has no hour
 * with both its own and the outdoor temperature.
 */
export function connectedRoomReference(history: ConnectedRoomHistory, options: { half_life_days?: number; check_days?: number } = {}): ConnectedRoomReference | null {
  const count = Math.min(history.room_c.length, history.outdoor_c.length), halfLife = options.half_life_days ?? CONNECTED_HALF_LIFE_DAYS;
  const whole = table(history, count, halfLife);
  if (!whole) return null;
  // A short history is compared over half of itself, so a new room is judged on what it has.
  const days = Math.min(options.check_days ?? CONNECTED_CHECK_DAYS, Math.floor(count / 48)), split = count - days * 24;
  const earlier = days >= 1 ? table(history, split, halfLife) : null;
  let forecasts = 0, referenceError = 0, holdError = 0;
  if (earlier) {
    const tested: ConnectedRoomReference = { ...earlier, method: "reference", check: null };
    for (let from = split; from + CHECK_AHEAD_H < count; from += CHECK_EVERY_H) {
      const room = history.room_c[from], outdoor = history.outdoor_c[from];
      if (Number.isNaN(room + outdoor)) continue;
      const ahead = Array.from({ length: CHECK_AHEAD_H }, (_, i) => ({ hour: history.start_hour + from + 1 + i + 0.5,
        outdoor_c: Number.isNaN(history.outdoor_c[from + 1 + i]) ? null : history.outdoor_c[from + 1 + i] }));
      const forecast = forecastConnectedRoom(tested, { hour: history.start_hour + from + 0.5, room_c: room, outdoor_c: outdoor }, ahead).temperature_c;
      let error = 0, hold = 0, hours = 0;
      for (let i = 0; i < CHECK_AHEAD_H; i++) {
        const measured = history.room_c[from + 1 + i], value = forecast[i];
        if (Number.isNaN(measured) || value === null) continue;
        hours++; error += Math.abs(value - measured); hold += Math.abs(room - measured);
      }
      if (!hours) continue;
      forecasts++; referenceError += error / hours; holdError += hold / hours;
    }
  }
  const check = forecasts ? { days, forecasts, reference_error_c: Math.round(referenceError / forecasts * 1000) / 1000, hold_error_c: Math.round(holdError / forecasts * 1000) / 1000 } : null;
  // Without a comparison the present temperature is held: a table nothing has tested is not preferred to a reading.
  return { ...whole, method: check && check.reference_error_c < check.hold_error_c ? "reference" : "hold", check };
}
