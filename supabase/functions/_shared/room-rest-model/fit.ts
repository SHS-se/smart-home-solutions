/**
 * Room resting-temperature model: the learner.
 *
 * One equation per room, in °C per hour:
 *
 *   dT/dt = constant + outdoor·(T_out − T) + Σ peer_j·(T_j − T)
 *           + unobserved·(REFERENCE − T) + surroundings·T_day + sun·G + heater·S
 *
 * A connected room's heater can be one more input, heaters_j·H_j: what it gives this room
 * directly, which the two rooms' thermometers do not show (connected-heaters.ts).
 *
 * For a heat pump the heater's warming per kWh also follows the outdoor
 * temperature, heater = a + b·(T_out − T_cold), because its heat per kWh falls
 * in the cold (docs/energy-optimisation/room-heat-pump-model.md).
 *
 * T_day is the outdoor temperature averaged over the last day (hourly.ts): the
 * unmeasured surroundings follow the weather at that pace, not hour by hour.
 *
 * sun·G is one term for each of the home's south, east and west walls, with G
 * the irradiance on that wall in W/m² (sun.ts). S is the heater's electrical
 * kW, optionally delayed through a floor slab.
 * Every coefficient is nonnegative, the constant included. Warmth with no
 * measured source can therefore raise the resting temperature, but nothing
 * can cool the room except a difference to somewhere colder, so cooling
 * always slows as the room approaches its surroundings. The three
 * numbers shown to the user follow from these coefficients and nothing else:
 * the resting temperature (where dT/dt = 0 with the heater off), the return
 * rate (the sum of the exchange rates) and the heater lift (°C per kWh).
 *
 * The fit is one small constrained least-squares solve over hourly steps. It
 * has no particles, no latent heat states, no response families and no gates.
 * A heater that has rarely or never run starts from a stated default that
 * measured heating outweighs hour by hour. See
 * docs/energy-optimisation/room-rest-model.md.
 */
import type { HeatPumpDrawResponse } from "../planner/models/room/heat-pump-draw.ts";
import { dayMeanOutdoor, type HourlyRoomSeries } from "./hourly.ts";
import { hourlyWallIrradiance, keptWallIrradiance, sunDownThroughHour, type SunLocation } from "./sun.ts";

/** Unobserved surroundings (ground, unmetered spaces) are taken to be no colder
 * than this: with a nonnegative constant their temperature is
 * REFERENCE + constant / unobserved. */
export const REST_REFERENCE_C = 0;
/** Candidate delays between heater electricity and room warming, hours. */
export const REST_LAGS_H: readonly number[] = [0, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 12];
/** Default initial warming at full heater power until heating is measured. */
export const DEFAULT_HEATING_RATE_C_PER_H = 1;
/** The default counts as this many hours of measured full-power heating. */
export const DEFAULT_HEATING_WEIGHT_H = 3;
/** Recent hours count for more: an hour counts half as much for every this
 * many days of age. Found on the owner's whole history, 29 November 2026. */
export const ROOM_REST_HALF_LIFE_DAYS = 45;
/** An hour counts as heated above this mean power. */
export const HEATED_KW = 0.05;
/** A delay must cut the heated-step error by this factor to replace "immediate". */
const LAG_IMPROVEMENT = 0.95;
/** The sun is modelled when irradiance is known for this share of the room's usable hours. */
export const SOLAR_SHARE = 0.8;
/** Until heating is measured across outdoor temperatures, a heat pump's warming per kWh is the
 * same at every one. That default counts as this many hours of full-power heating at the warm
 * end of the outdoor temperatures the heater has run in. A heat pump mostly runs far below its
 * largest draw, so one such hour outweighs many ordinary ones. Found on the owner's history,
 * 2 December 2026, over fourteen rolling held-out weeks: with no default the line was steepest and
 * best overall but overshot the newest, coldest week in one room; 3 and 24 gave up most of the gain. */
export const DEFAULT_OUTDOOR_WEIGHT_H = 1;
/** The outdoor temperatures a heater "has run in": this share of its heated hours is left out
 * at each end, so one freak hour does not set the range. */
const HEATED_RANGE_TAIL = 0.05;
const ROBUST_ROUNDS = 3;
const ROBUST_SCALES = 2.5;

export interface RoomRestOptions {
  /** Heater's running power in kW. Default: its largest measured hourly mean. */
  rated_kw?: number | null;
  default_rate_c_per_h?: number;
  default_weight_h?: number;
  /** True for a heat pump: its warming per kWh is learned as a line in the outdoor
   * temperature. False or absent for any other heater, whose kWh is a kWh of heat in any weather. */
  heater_follows_outdoor?: boolean;
  default_outdoor_weight_h?: number;
  /** False leaves out the loss to a place at a steady temperature (the fixed
   * 0 °C term, which with the constant stands for any steady temperature).
   * Default true; for repeating the season check once more rooms are measured. */
  fixed_sink?: boolean;
  /** False keeps the unmeasured surroundings at one temperature all year, as the
   * model did before 1 December 2026; for comparing the two. Default true. */
  surroundings_follow_outdoor?: boolean;
  lags_h?: readonly number[];
  /** An hour counts half as much for every this many days of age, measured
   * from the newest hour. Default: every hour counts equally. */
  recency_half_life_days?: number | null;
  /** Where the home is, for the sun's position. Without it the sun is not modelled. */
  location?: SunLocation | null;
  /** Connections whose exchange depends on their door: each hour's state (1 open, 0 shut, NaN
   * unknown) and the share of hours it is open (door.ts). Absent or empty fits the model as it
   * was before doors: one exchange figure per connection. */
  doors?: readonly { peer: string; state: Float64Array; open_share: number }[] | null;
  /** Connected rooms' heaters given to the fit as inputs, each read from the series' `peer_heater_kw`.
   * One that names no connected room of the series, or one with no electricity there, is left out.
   * Absent or empty fits the model as it was before them. */
  connected_heaters?: readonly ConnectedHeaterInput[] | null;
}

/**
 * A connected room's heater as an input to this room. "runs": it warms this room while it runs,
 * the same whatever it draws, which is how a heat pump's blown air behaves. "kwh": it warms this
 * room in proportion to its electricity, which is heat for any other heater.
 */
export interface ConnectedHeaterInput { peer: string; form: "runs" | "kwh" }
/** What the fit found for one: °C per hour while it runs, or °C per kWh. */
export interface ConnectedHeaterRate extends ConnectedHeaterInput { c_per_h_running?: number; c_per_kwh?: number }

/** A connected heater's input in one hour: 1 while it runs and 0 while it does not ("runs"), or its
 * mean kW ("kwh"). NaN when its electricity is not known: an unknown hour is not an hour off. */
export const connectedHeaterAt = (kw: Float64Array, form: ConnectedHeaterInput["form"], t: number): number =>
  Number.isNaN(kw[t]) ? NaN : form === "runs" ? (kw[t] > HEATED_KW ? 1 : 0) : kw[t];

/** A connection whose exchange depends on its door: the two figures that replace its one. */
export interface RoomRestDoorRates { peer: string; open_per_h: number; shut_per_h: number }

/** The door states in the series' connected-room order; null for a connection without one. */
const doorColumns = (series: HourlyRoomSeries, doors: RoomRestOptions["doors"]) =>
  series.peers.map(peer => doors?.find(door => door.peer === peer) ?? null);

export interface RoomRestHeater {
  /** Temperature rise per electrical kWh before losses. With `outdoor`, at its `from_c`. */
  c_per_kwh: number;
  /**
   * A heat pump's warming per kWh by outdoor temperature: `c_per_kwh` at `from_c`, the cold
   * end of the outdoor temperatures it has run in, and `c_per_kwh_per_c` more for every °C
   * above it up to `to_c`, the warm end. Outside that range it is held at the nearer end's
   * figure: nothing is extended beyond what was measured (forecast.ts, heaterCPerKwh).
   * Absent for a heater whose warming per kWh does not depend on the weather, and in a
   * model fitted before 2 December 2026.
   */
  outdoor?: { from_c: number; to_c: number; c_per_kwh_per_c: number };
  /** First-order delay before that heat reaches the room air; 0 is immediate. */
  lag_h: number;
  standard_error_c_per_kwh: number | null;
  /** Share of the estimate that rests on measured heating, 0 to 1; the rest is the default. */
  measured_share: number;
  heated_hours: number;
  measured_kwh: number;
  default_c_per_kwh: number;
  rated_kw: number;
}

export interface RoomRestModel {
  version: 2;
  peers: string[];
  constant_c_per_h: number;
  outdoor_per_h: number;
  peers_per_h: number[];
  unobserved_per_h: number;
  /** Warming per °C of the last day's mean outdoor temperature, °C per hour: how far the
   * unmeasured surroundings follow the weather. Absent in a model fitted before this term. */
  outdoor_day_per_h?: number;
  /** That warming's mean over the fitted hours, °C per hour, for when no outdoor forecast is available. */
  outdoor_day_mean_c_per_h?: number;
  /** Warming through each sunlit wall per W/m² on that wall, °C per hour; 0
   * for a wall the room shows no warming through. `mean_c_per_h` is the mean
   * warming over the fitted hours, for when no forecast is available. Null
   * when the home's location is unknown or irradiance is not known for enough
   * of the history; the sun is then not modelled at all. */
  sun: null | { south: number; east: number; west: number; mean_c_per_h: number };
  /** For each connection whose exchange depends on its door, the exchange with the door open and
   * with it shut. `peers_per_h` then holds that connection's figure for an hour whose door is not
   * known, and `return_per_h` is made with it; `roomRestAtDoor` (forecast.ts) gives the model for
   * a known door. Absent in a model fitted without doors. */
  doors?: RoomRestDoorRates[];
  /** What each connected heater given to the fit gives this room. Absent in a model fitted without any:
   * such a model is all that planning reads. */
  connected_heaters?: ConnectedHeaterRate[];
  /** Sum of the exchange rates: the fraction of the gap to rest closed per hour. */
  return_per_h: number;
  heater: RoomRestHeater | null;
  /** A heat pump's draw while it heats at its own setting, by the room's and the outdoor temperature
   * (heat-pump-draw.ts). Only on the model without doors or connected heaters, in a room heated only by
   * a heat pump; absent where none was learned. Subject to change: room-heat-pump-model.md, "Heat pump runs". */
  heat_pump_draw?: HeatPumpDrawResponse;
  fit: {
    from_hour: number;
    to_hour: number;
    /** Hourly steps that entered the fit. */
    hours: number;
    /** Heater-off steps given reduced weight as sporadic disturbances. */
    downweighted_hours: number;
    residual_c_per_h: number;
    r2: number;
  };
}

/** Mean delayed heater power per hour for a first-order delay. Unknown power
 * leaves the delayed state unknown until three delays of known power pass. */
export function delayedHeaterKw(kw: Float64Array, lagH: number): Float64Array {
  if (!(lagH > 0)) return kw;
  const out = new Float64Array(kw.length).fill(NaN);
  const carry = Math.exp(-1 / lagH), settle = Math.ceil(3 * lagH);
  let state = 0, known = 0;
  for (let t = 0; t < kw.length; t++) {
    const power = kw[t];
    if (Number.isNaN(power)) {
      state = 0;
      known = 0;
      continue;
    }
    const mean = power + (state - power) * lagH * (1 - carry);
    state = carry * state + (1 - carry) * power;
    if (++known > settle) out[t] = mean;
  }
  return out;
}

interface Steps { n: number; p: number; x: Float64Array; y: Float64Array; at: Int32Array }

/** Whether irradiance is known for enough of the room's usable hours to model the sun.
 * With the home's location, an unreported hour of night counts as known: it is dark. */
export function solarKnown(series: HourlyRoomSeries, location: SunLocation | null = null): boolean {
  let usable = 0, known = 0, lit = 0;
  // With the walls' irradiance already worked out, an unreported hour is a night hour exactly where it is zero there.
  const walls = location ? keptWallIrradiance(series, location) : null;
  for (let t = 0; t < series.room_c.length; t++) {
    if (Number.isNaN(series.room_c[t] + series.outdoor_c[t])) continue;
    usable++;
    const sun = series.solar_w_m2[t];
    if (Number.isNaN(sun)) {
      if (location && (walls ? walls[0][t] === 0 : sunDownThroughHour(series.start_hour + t, location))) known++;
      continue;
    }
    known++;
    if (sun > 0) lit++;
  }
  return lit > 0 && known >= SOLAR_SHARE * usable;
}

/** The outdoor temperatures the heater has run in: its heated hours with a tail left out at
 * each end. Null when it has not run across any range of them. */
export function heatedOutdoorRange(series: HourlyRoomSeries): { from_c: number; to_c: number } | null {
  const heated: number[] = [];
  for (let t = 0; t < series.heater_kw.length; t++) {
    if (series.heater_kw[t] > HEATED_KW && !Number.isNaN(series.outdoor_c[t])) heated.push(series.outdoor_c[t]);
  }
  if (heated.length < 2) return null;
  heated.sort((a, b) => a - b);
  const tail = Math.floor(HEATED_RANGE_TAIL * heated.length), from = heated[tail], to = heated[heated.length - 1 - tail];
  return to > from ? { from_c: from, to_c: to } : null;
}

/** One equation per pair of adjacent hours, written at their midpoint so
 * thermometer noise does not bias the return rate. */
function buildSteps(series: HourlyRoomSeries, delayed: Float64Array | null, allowed: Float64Array | null, walls: readonly Float64Array[] | null, fixedSink = true, day: Float64Array | null = null,
  range: { from_c: number; to_c: number } | null = null, doors: readonly ({ state: Float64Array } | null)[] | null = null,
  heaters: readonly { kw: Float64Array; form: ConnectedHeaterInput["form"] }[] = []): Steps {
  // Columns: constant, outdoor, connected rooms, fixed place, walls, heater, the heater by outdoor
  // temperature (a heat pump only), the day's mean outdoor temperature, and last one for each connected
  // heater given as an input. A connected room whose exchange depends on its door has three columns:
  // door open, door shut, door not known.
  const count = series.room_c.length, peers = series.peer_c.length, peerColumns = peers + 2 * (doors?.filter(Boolean).length ?? 0), p = 3 + peerColumns + (walls ? walls.length : 0) + (delayed ? 1 : 0) + (delayed && range ? 1 : 0) + (day ? 1 : 0) + heaters.length;
  // Written straight into arrays sized for every step; a step that is left out is written over by the next.
  const rows = Math.max(0, count - 1), x = new Float64Array(rows * p), y = new Float64Array(rows), at = new Int32Array(rows);
  let n = 0, k = 0;
  for (let t = 0; t + 1 < count; t++) {
    const a = series.room_c[t], b = series.room_c[t + 1];
    const outdoor = (series.outdoor_c[t] + series.outdoor_c[t + 1]) / 2;
    const heat = delayed ? (delayed[t] + delayed[t + 1]) / 2 : 0;
    // With the sun modelled, an hour of unknown irradiance is left out: it is not darkness.
    const sun = walls ? walls[0][t] + walls[0][t + 1] : 0;
    // An hour whose last day outdoors is unknown is left out, as one of unknown irradiance is.
    const slow = day ? (day[t] + day[t + 1]) / 2 : 0;
    if (Number.isNaN(a + b + outdoor + heat + sun + slow) || (allowed && Number.isNaN(allowed[t] + allowed[t + 1]))) continue;
    // An hour in which a connected heater's electricity is not known is left out, as one of the room's own would be.
    let known = true;
    for (let h = 0; h < heaters.length && known; h++) known = !Number.isNaN(heaters[h].kw[t] + heaters[h].kw[t + 1]);
    if (!known) continue;
    const mid = (a + b) / 2, from = k;
    x[k++] = 1; x[k++] = outdoor - mid;
    let complete = true;
    for (let j = 0; j < peers; j++) {
      const peer = (series.peer_c[j][t] + series.peer_c[j][t + 1]) / 2;
      if (Number.isNaN(peer)) { complete = false; break; }
      const door = doors?.[j];
      if (!door) { x[k++] = peer - mid; continue; }
      // Open only when open at both ends of the step. A step whose door is not known keeps a figure of its own.
      const seen = !Number.isNaN(door.state[t] + door.state[t + 1]), open = seen && door.state[t] === 1 && door.state[t + 1] === 1;
      x[k++] = seen && open ? peer - mid : 0; x[k++] = seen && !open ? peer - mid : 0; x[k++] = seen ? 0 : peer - mid;
    }
    if (!complete) { k = from; continue; }
    x[k++] = fixedSink ? REST_REFERENCE_C - mid : 0;
    if (walls) for (let w = 0; w < walls.length; w++) x[k++] = (walls[w][t] + walls[w][t + 1]) / 2;
    if (delayed) x[k++] = heat;
    if (delayed && range) x[k++] = heat * (Math.min(range.to_c, Math.max(range.from_c, outdoor)) - range.from_c);
    if (day) x[k++] = slow;
    for (let h = 0; h < heaters.length; h++) x[k++] = (connectedHeaterAt(heaters[h].kw, heaters[h].form, t) + connectedHeaterAt(heaters[h].kw, heaters[h].form, t + 1)) / 2;
    y[n] = b - a;
    at[n++] = t;
  }
  return { n, p, x: x.subarray(0, n * p), y: y.subarray(0, n), at: at.subarray(0, n) };
}

/** Solve the rows and columns in `free`; other coefficients stay zero. */
function solveFree(A: Float64Array, c: Float64Array, p: number, free: Uint8Array): Float64Array {
  const index: number[] = [];
  for (let i = 0; i < p; i++) if (free[i]) index.push(i);
  const m = index.length, M = new Float64Array(m * (m + 1));
  for (let r = 0; r < m; r++) {
    for (let k = 0; k < m; k++) M[r * (m + 1) + k] = A[index[r] * p + index[k]];
    M[r * (m + 1) + m] = c[index[r]];
  }
  const scale = index.map(i => Math.abs(A[i * p + i]) || 1);
  const singular = new Uint8Array(m);
  for (let col = 0; col < m; col++) {
    let pivot = col;
    for (let r = col + 1; r < m; r++) if (Math.abs(M[r * (m + 1) + col]) > Math.abs(M[pivot * (m + 1) + col])) pivot = r;
    if (Math.abs(M[pivot * (m + 1) + col]) <= 1e-12 * scale[col]) { singular[col] = 1; continue; }
    if (pivot !== col) for (let k = 0; k <= m; k++) {
      const swap = M[col * (m + 1) + k];
      M[col * (m + 1) + k] = M[pivot * (m + 1) + k];
      M[pivot * (m + 1) + k] = swap;
    }
    for (let r = 0; r < m; r++) {
      if (r === col) continue;
      const factor = M[r * (m + 1) + col] / M[col * (m + 1) + col];
      if (factor !== 0) for (let k = col; k <= m; k++) M[r * (m + 1) + k] -= factor * M[col * (m + 1) + k];
    }
  }
  const out = new Float64Array(p);
  for (let col = 0; col < m; col++) if (!singular[col]) out[index[col]] = M[col * (m + 1) + m] / M[col * (m + 1) + col];
  return out;
}

/** Least squares with every coefficient nonnegative (Lawson–Hanson on the
 * normal equations). */
function nonnegative(A: Float64Array, c: Float64Array, p: number): Float64Array {
  const free = new Uint8Array(p);
  let theta = new Float64Array(p);
  for (let guard = 0; guard < 6 * p + 12; guard++) {
    let enter = -1, best = 0;
    for (let i = 0; i < p; i++) {
      if (free[i] || !(A[i * p + i] > 0)) continue;
      let gradient = c[i];
      for (let j = 0; j < p; j++) gradient -= A[i * p + j] * theta[j];
      const score = gradient / Math.sqrt(A[i * p + i]);
      if (gradient > 1e-10 * (Math.abs(c[i]) + A[i * p + i]) && score > best) { best = score; enter = i; }
    }
    if (enter < 0) break;
    free[enter] = 1;
    for (let inner = 0; inner < 2 * p + 4; inner++) {
      const trial = solveFree(A, c, p, free);
      let alpha = 1;
      for (let i = 0; i < p; i++) {
        if (free[i] && trial[i] <= 0) alpha = Math.min(alpha, theta[i] / (theta[i] - trial[i]));
      }
      if (alpha === 1) { theta = trial; break; }
      for (let i = 0; i < p; i++) if (free[i]) theta[i] += alpha * (trial[i] - theta[i]);
      for (let i = 0; i < p; i++) if (free[i] && theta[i] <= 1e-14) { free[i] = 0; theta[i] = 0; }
    }
  }
  return theta;
}

/**
 * The value that sorting the first `count` of `values` would put at `rank`, found without sorting
 * the rest (Hoare's selection). It is the very figure a full sort gives; `values` is reordered.
 */
function valueAtRank(values: Float64Array, count: number, rank: number): number {
  let low = 0, high = count - 1;
  while (low < high) {
    const pivot = values[(low + high) >> 1];
    let i = low, j = high;
    while (i <= j) {
      while (values[i] < pivot) i++;
      while (values[j] > pivot) j--;
      if (i <= j) { const swap = values[i]; values[i] = values[j]; values[j] = swap; i++; j--; }
    }
    if (rank <= j) high = j; else if (rank >= i) low = i; else break;
  }
  return values[rank];
}

/** The sum of `a[i] * b[i]` over the first `n`, in order. Small on purpose: these two loops are where a fit spends its time. */
function sumProducts(a: Float64Array, b: Float64Array, n: number): number {
  let sum = 0;
  for (let i = 0; i < n; i++) sum += a[i] * b[i];
  return sum;
}
/** `out[i] = a[i] * b[i]` over the first `n`. */
function products(a: Float64Array, b: Float64Array, n: number, out: Float64Array): void {
  for (let i = 0; i < n; i++) out[i] = a[i] * b[i];
}
/** `out[i] += a[i] * scale` over the first `n`. */
function addScaled(a: Float64Array, scale: number, n: number, out: Float64Array): void {
  for (let i = 0; i < n; i++) out[i] += a[i] * scale;
}
/** Two such sums in one pass, written to `out[at]` and `out[to]`; each is the same figure `sumProducts` gives. */
function sumProductsTwice(a: Float64Array, first: Float64Array, second: Float64Array, n: number, out: Float64Array, at: number, to: number): void {
  let one = 0, two = 0;
  for (let i = 0; i < n; i++) { const value = a[i]; one += value * first[i]; two += value * second[i]; }
  out[at] = one; out[to] = two;
}

interface Prior { column: number; value: number; information: number }
interface Solved { steps: Steps; theta: Float64Array; weight: Float64Array; residual: Float64Array; A: Float64Array }
/** What the candidate delays of one search have in common: the same steps with the same weights, differing only in the
 * `varying` columns (the heater's). The first round's sums over every other column are made once and kept here. */
interface SharedSums { varying: readonly number[]; A: Float64Array | null; c: Float64Array | null; columns: Float64Array[] | null }

/** `base` is each step's weight before sporadic disturbances are down-weighted. `prior` is the
 * heater's default; `outdoorPrior`, when the heater follows the outdoor temperature, its default of not doing so. */
function solveSteps(steps: Steps, prior: Prior | null, base: Float64Array | null = null, outdoorPrior: Prior | null = null, shared: SharedSums | null = null): Solved {
  const { n, p, x, y } = steps, weight = new Float64Array(n).fill(1), residual = new Float64Array(n);
  const heater = prior?.column ?? -1, passive = new Float64Array(n);
  // Each column on its own, so that every sum below is one pass over two plain arrays. A sum is taken
  // over the steps in order, as it always was, so it comes to the same figure to the last bit; only
  // how fast it is reached changed (room-rest-model.md, "A refit that runs out of CPU").
  const column = (a: number) => { const out = new Float64Array(n); for (let i = 0, at = a; i < n; i++, at += p) out[i] = x[at]; return out; };
  const columns = Array.from({ length: p }, (_, a) => shared?.columns && !shared.varying.includes(a) ? shared.columns[a] : column(a));
  if (shared && !shared.columns) shared.columns = columns;
  const counted = new Float64Array(n), weighted = new Float64Array(n), fitted = new Float64Array(n), quiet = heater < 0 ? null : columns[heater];
  let theta = new Float64Array(p), A = new Float64Array(p * p);
  for (let round = 0; round <= ROBUST_ROUNDS; round++) {
    // In the first round every step has its starting weight, so candidates that share their steps share these sums.
    const kept = round === 0 && shared?.A && shared.c ? shared : null, c = kept ? Float64Array.from(kept.c!) : new Float64Array(p);
    A = kept ? Float64Array.from(kept.A!) : new Float64Array(p * p);
    for (let i = 0; i < n; i++) counted[i] = base ? weight[i] * base[i] : weight[i];
    for (let a = 0; a < p; a++) {
      const own = !kept || kept.varying.includes(a), others: number[] = [];
      for (let b = a; b < p; b++) if (own || kept!.varying.includes(b)) others.push(b);
      if (!others.length) continue;
      products(counted, columns[a], n, weighted);
      if (own) c[a] = sumProducts(weighted, y, n);
      let k = 0;
      for (; k + 1 < others.length; k += 2) sumProductsTwice(weighted, columns[others[k]], columns[others[k + 1]], n, A, a * p + others[k], a * p + others[k + 1]);
      if (k < others.length) A[a * p + others[k]] = sumProducts(weighted, columns[others[k]], n);
    }
    if (round === 0 && shared && !shared.A) { shared.A = Float64Array.from(A); shared.c = Float64Array.from(c); }
    for (let a = 0; a < p; a++) for (let b = 0; b < a; b++) A[a * p + b] = A[b * p + a];
    for (const stated of [prior, outdoorPrior]) {
      if (!stated) continue;
      A[stated.column * p + stated.column] += stated.information;
      c[stated.column] += stated.information * stated.value;
    }
    theta = nonnegative(A, c, p);
    fitted.fill(0);
    for (let a = 0; a < p; a++) addScaled(columns[a], theta[a], n, fitted);
    let off = 0;
    for (let i = 0; i < n; i++) {
      residual[i] = y[i] - fitted[i];
      if (!quiet || quiet[i] <= HEATED_KW / 5) passive[off++] = Math.abs(residual[i]);
    }
    if (round === ROBUST_ROUNDS || !off) break;
    const spread = 1.4826 * valueAtRank(passive, off, off >> 1);
    if (!(spread > 0)) break;
    // Sporadic unmetered heat or airing shows up as large heater-off residuals.
    // Heated steps keep full weight: they are the only evidence of the heater.
    for (let i = 0; i < n; i++) weight[i] = !quiet || quiet[i] <= HEATED_KW / 5 ? Math.min(1, ROBUST_SCALES * spread / Math.abs(residual[i] || spread)) : 1;
  }
  if (base) for (let i = 0; i < n; i++) weight[i] *= base[i];
  return { steps, theta, weight, residual, A };
}

/**
 * The same steps for another delay of the room's own heater: only the heater's columns are written
 * again, each exactly as `buildSteps` writes it. False, with nothing useful left in `steps`, when the
 * delayed power is unknown in one of the steps: the caller then builds the steps in full.
 */
function retargetSteps(steps: Steps, series: HourlyRoomSeries, delayed: Float64Array, column: number, range: { from_c: number; to_c: number } | null): boolean {
  const { n, p, x, at } = steps;
  for (let i = 0; i < n; i++) {
    const t = at[i], heat = (delayed[t] + delayed[t + 1]) / 2;
    if (Number.isNaN(heat)) return false;
    x[i * p + column] = heat;
    if (range) x[i * p + column + 1] = heat * (Math.min(range.to_c, Math.max(range.from_c, (series.outdoor_c[t] + series.outdoor_c[t + 1]) / 2)) - range.from_c);
  }
  return true;
}

export function fitRoomRest(series: HourlyRoomSeries, options: RoomRestOptions = {}): RoomRestModel | null {
  const lags = options.lags_h ?? REST_LAGS_H, kw = series.heater_kw;
  let largest = 0, heatedHours = 0, measuredKwh = 0;
  for (let t = 0; t < kw.length; t++) {
    if (Number.isNaN(kw[t])) continue;
    measuredKwh += kw[t];
    if (kw[t] > HEATED_KW) heatedHours++;
    if (kw[t] > largest) largest = kw[t];
  }
  const rated = options.rated_kw && options.rated_kw > 0 ? options.rated_kw : largest > HEATED_KW ? largest : null;
  const walls = options.location && solarKnown(series, options.location) ? hourlyWallIrradiance(series, options.location) : null;
  const peers = series.peer_c.length, doors = options.doors?.length ? doorColumns(series, options.doors) : null;
  const peerColumns = peers + 2 * (doors?.filter(Boolean).length ?? 0), sunColumn = 3 + peerColumns, column = sunColumn + (walls ? walls.length : 0);
  const defaultGain = rated ? (options.default_rate_c_per_h ?? DEFAULT_HEATING_RATE_C_PER_H) / rated : 0;
  const fixedSink = options.fixed_sink !== false;
  const day = options.surroundings_follow_outdoor === false ? null : dayMeanOutdoor(series.outdoor_c);
  const prior: Prior | null = rated ? { column, value: defaultGain,
    information: (options.default_weight_h ?? DEFAULT_HEATING_WEIGHT_H) * rated * rated } : null;
  // A heat pump's warming per kWh is a line over the outdoor temperatures it has run in.
  const range = options.heater_follows_outdoor && rated && heatedHours > 0 ? heatedOutdoorRange(series) : null;
  const outdoorPrior: Prior | null = range && rated ? { column: column + 1, value: 0,
    information: (options.default_outdoor_weight_h ?? DEFAULT_OUTDOOR_WEIGHT_H) * rated * rated * (range.to_c - range.from_c) ** 2 } : null;

  // Connected rooms' heaters given as inputs, with their electricity from the series.
  const heaters = (options.connected_heaters ?? []).flatMap(input => {
    const values = series.peer_heater_kw?.[series.peers.indexOf(input.peer)];
    return values ? [{ peer: input.peer, form: input.form, kw: values }] : [];
  });
  // Recent behaviour counts for more; old hours still pin down what recent ones cannot.
  const halfLife = options.recency_half_life_days, newest = kw.length - 1;
  const aged = halfLife && halfLife > 0 ? Float64Array.from(kw, (_, t) => Math.pow(0.5, (newest - t) / (halfLife * 24))) : null;
  const recency = (steps: Steps): Float64Array | null => aged ? Float64Array.from(steps.at, t => aged[t]) : null;
  let lag = lags.length === 1 ? lags[0] : 0;
  if (rated && heatedHours > 0 && lags.length > 1) {
    // Every candidate is judged on the same heater-influenced hours.
    const ordered = [...lags].sort((a, b) => a - b), allowed = delayedHeaterKw(kw, ordered[ordered.length - 1]);
    // The candidates' steps are the hours in which the longest delay is known, so they are the same
    // steps for every candidate and only the heater's columns differ. They are built once, for the
    // longest delay, and the heater's columns are written again for each candidate; the first
    // round's sums over the other columns are likewise made once. Should a candidate's delayed
    // power be unknown in one of those steps, its steps are built in full as before.
    const common = buildSteps(series, allowed, allowed, walls, fixedSink, day, range, doors, heaters), commonBase = recency(common);
    const sums: SharedSums = { varying: range ? [column, column + 1] : [column], A: null, c: null, columns: null };
    let intact = true;
    const heatedError = (candidate: number): number => {
      const delayed = delayedHeaterKw(kw, candidate), reused = intact && (intact = retargetSteps(common, series, delayed, column, range));
      const candidateSteps = reused ? common : buildSteps(series, delayed, allowed, walls, fixedSink, day, range, doors, heaters);
      const solved = reused ? solveSteps(common, prior, commonBase, outdoorPrior, sums) : solveSteps(candidateSteps, prior, recency(candidateSteps), outdoorPrior);
      let error = 0, influenced = 0;
      for (let i = 0; i < solved.steps.n; i++) {
        const t = solved.steps.at[i];
        if (Math.max(kw[t], kw[t + 1], allowed[t], allowed[t + 1]) <= rated / 100) continue;
        influenced++;
        error += solved.weight[i] * solved.residual[i] * solved.residual[i];
      }
      return influenced > solved.steps.p ? error : NaN;
    };
    const errors = ordered.map(heatedError);
    let best = 0;
    for (let i = 1; i < ordered.length; i++) if (errors[i] < errors[best]) best = i;
    if (!Number.isNaN(errors[0]) && errors[best] < LAG_IMPROVEMENT * errors[0]) {
      lag = ordered[best];
      // One parabolic step in log-delay between the neighbouring candidates.
      if (best > 0 && best + 1 < ordered.length && ordered[best - 1] > 0) {
        const x = [ordered[best - 1], ordered[best], ordered[best + 1]].map(Math.log), y = [errors[best - 1], errors[best], errors[best + 1]];
        const curve = (y[0] - y[1]) / ((x[0] - x[1]) * (x[0] - x[2])) - (y[1] - y[2]) / ((x[1] - x[2]) * (x[0] - x[2]));
        const slope = (y[0] - y[1]) / (x[0] - x[1]) - curve * (x[0] + x[1]);
        const refined = curve > 0 ? Math.exp(-slope / (2 * curve)) : NaN;
        if (refined > ordered[best - 1] && refined < ordered[best + 1] && heatedError(refined) < errors[best]) lag = Math.round(refined * 100) / 100;
      }
    }
  }

  const finalSteps = buildSteps(series, rated ? delayedHeaterKw(kw, lag) : null, null, walls, fixedSink, day, range, doors, heaters), finalBase = recency(finalSteps);
  const solved = solveSteps(finalSteps, prior, finalBase, outdoorPrior);
  const { steps, theta, weight, residual, A } = solved, { n, p } = steps;
  if (n < p + 2) return null;
  let weights = 0, squares = 0, meanY = 0, downweighted = 0, information = 0, sunlight = 0, surroundings = 0;
  const dayColumn = day ? p - 1 - heaters.length : -1;
  for (let i = 0; i < n; i++) {
    weights += weight[i];
    if (day) surroundings += weight[i] * theta[dayColumn] * steps.x[i * p + dayColumn];
    if (walls) for (let k = 0; k < walls.length; k++) sunlight += weight[i] * theta[sunColumn + k] * steps.x[i * p + sunColumn + k];
    squares += weight[i] * residual[i] * residual[i];
    meanY += weight[i] * steps.y[i];
    if (weight[i] < (finalBase ? finalBase[i] : 1) - 1e-12) downweighted++;
    if (rated) information += weight[i] * steps.x[i * p + column] * steps.x[i * p + column];
  }
  meanY /= weights;
  let total = 0;
  for (let i = 0; i < n; i++) total += weight[i] * (steps.y[i] - meanY) * (steps.y[i] - meanY);

  let standardError: number | null = null;
  if (rated && heatedHours > 0 && theta[column] > 0) {
    const free = new Uint8Array(p);
    let used = 0;
    for (let i = 0; i < p; i++) if (theta[i] > 0) { free[i] = 1; used++; }
    const unit = new Float64Array(p);
    unit[column] = 1;
    const variance = solveFree(A, unit, p, free)[column] * squares / Math.max(1, weights - used);
    standardError = variance > 0 ? Math.sqrt(variance) : null;
  }
  const peerRates: number[] = [], doorRates: RoomRestDoorRates[] = [];
  for (let j = 0, at = 2; j < peers; j++) {
    const door = doors?.[j];
    if (!door) { peerRates.push(theta[at++]); continue; }
    // Whether any step entered the fit with this door not known: only then is its own figure measured.
    let unknown = false;
    for (let i = 0; i < n && !unknown; i++) unknown = steps.x[i * p + at + 2] !== 0;
    doorRates.push({ peer: series.peers[j], open_per_h: theta[at], shut_per_h: theta[at + 1] });
    // Otherwise an hour whose door is not known is given the door's usual share of the two.
    peerRates.push(unknown ? theta[at + 2] : door.open_share * theta[at] + (1 - door.open_share) * theta[at + 1]);
    at += 3;
  }
  const unobserved = theta[2 + peerColumns];
  return {
    version: 2,
    peers: [...series.peers],
    constant_c_per_h: theta[0],
    outdoor_per_h: theta[1],
    peers_per_h: peerRates,
    ...(doorRates.length ? { doors: doorRates } : {}),
    ...(heaters.length ? { connected_heaters: heaters.map((heater, k): ConnectedHeaterRate => ({ peer: heater.peer, form: heater.form,
      ...(heater.form === "runs" ? { c_per_h_running: theta[p - heaters.length + k] } : { c_per_kwh: theta[p - heaters.length + k] }) })) } : {}),
    unobserved_per_h: unobserved,
    outdoor_day_per_h: day ? theta[dayColumn] : 0,
    outdoor_day_mean_c_per_h: day ? surroundings / weights : 0,
    sun: walls ? { south: theta[sunColumn], east: theta[sunColumn + 1], west: theta[sunColumn + 2], mean_c_per_h: sunlight / weights } : null,
    return_per_h: theta[1] + peerRates.reduce((sum, rate) => sum + rate, 0) + unobserved,
    heater: rated && prior ? {
      c_per_kwh: theta[column], lag_h: lag, standard_error_c_per_kwh: standardError,
      measured_share: information / (information + prior.information),
      heated_hours: heatedHours, measured_kwh: measuredKwh, default_c_per_kwh: defaultGain, rated_kw: rated,
      // A slope the history does not show is no slope: the model is then the one a resistive heater gets.
      ...(range && theta[column + 1] > 0 ? { outdoor: { ...range, c_per_kwh_per_c: theta[column + 1] } } : {}),
    } : null,
    fit: { from_hour: series.start_hour + steps.at[0], to_hour: series.start_hour + steps.at[n - 1] + 1, hours: n,
      downweighted_hours: downweighted, residual_c_per_h: Math.sqrt(squares / weights), r2: total > 0 ? 1 - squares / total : 0 },
  };
}
