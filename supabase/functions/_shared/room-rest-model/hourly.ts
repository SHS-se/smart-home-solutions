/**
 * Room resting-temperature model: hourly observations.
 *
 * The model's time constants are hours, so it learns from hourly means. Native
 * quarter-hour and hourly recorder rows are reduced here once; the result is a
 * few bytes per hour and is the only history the learner needs. No fitting.
 * See docs/energy-optimisation/room-rest-model.md.
 */
export interface RoomRestRow {
  start_ms: number;
  /** Native interval length; 900 when absent. */
  duration_s?: number;
  room_c: number | null;
  outdoor_c: number | null;
  /** Mean electrical heating watts. Null when the meter reading or the
   * heating direction is unknown: unknown electricity stays unknown. */
  heat_w: number | null;
  /** The heater's electrical power whenever it was not recorded as cooling:
   * recorded heating, and a reversible unit whose direction was not recorded.
   * Null when the meter is unknown or the unit was recorded as cooling. */
  undirected_w?: number | null;
  /** Mean global irradiance on the horizontal, W/m². Absent or null when unknown. */
  solar_w_m2?: number | null;
  peer_c?: Record<string, number | null>;
  /** The thermometer `room_c` was read from, as its source key. Absent or null when not known. */
  source?: string | null;
}

/** NaN marks a missing hour in every array. */
export interface HourlyRoomSeries {
  /** Hours since the Unix epoch of the first bucket. */
  start_hour: number;
  /** Connected rooms, in the column order used by the model. */
  peers: string[];
  room_c: Float64Array;
  outdoor_c: Float64Array;
  /** Mean heater kW over the hour, numerically its kWh. */
  heater_kw: Float64Array;
  /** Mean electrical kW over the hour that was not recorded as cooling
   * (RoomRestRow.undirected_w); `heater_kw` is the part recorded as heating. */
  undirected_kw: Float64Array;
  /** Mean global irradiance on the horizontal over the hour, W/m². */
  solar_w_m2: Float64Array;
  peer_c: Float64Array[];
  /** Mean relative humidity over the hour, %, from the humidity sensor the room names in the app.
   * Absent when the room names none or nothing is stored for it. It is not part of the native
   * reduction: it is stored and read beside the hours (humidity.ts). */
  humidity_pct?: Float64Array;
  /** The hour's highest relative humidity reading, %. */
  humidity_max_pct?: Float64Array;
  /** Each connected room's mean relative humidity, in `peers` order; null for one with none stored. */
  peer_humidity_pct?: (Float64Array | null)[];
  /**
   * Each connected room's heater electricity, in `peers` order, as `heater_kw` and `undirected_kw`
   * are the room's own; null for a connected room with no heater or none stored. Read beside the
   * stored hours for the Model tab's view (archive.ts) and absent everywhere else. In a history made
   * ready for the fit, `peer_heater_kw` is the electricity that counts as heating (connected-heaters.ts).
   */
  peer_heater_kw?: (Float64Array | null)[];
  peer_undirected_kw?: (Float64Array | null)[];
  /** Whether each connected room's heater is a heat pump, in `peers` order. */
  peer_heat_pump?: boolean[];
  /**
   * The irradiance on the south, east and west walls in each of these hours, worked out once from
   * `solar_w_m2` for the place named (sun.ts, `withWallIrradiance`) so that the many fits of one
   * refit do not each work out where the sun stood. It is exactly what `hourlyWallIrradiance`
   * computes and is only ever a saving: absent, or for another place, it is computed. Whoever
   * changes `solar_w_m2` must leave it out.
   */
  wall_w_m2?: { latitude: number; longitude: number; walls: [Float64Array, Float64Array, Float64Array] };
}

/** What was read beside the series' hours, its humidity and its connected rooms' heaters, with `change` applied to each array; nothing when it carries none. */
function humidityOf(series: HourlyRoomSeries, change: (values: Float64Array) => Float64Array): Partial<HourlyRoomSeries> {
  return { ...(series.humidity_pct ? { humidity_pct: change(series.humidity_pct) } : {}),
    ...(series.humidity_max_pct ? { humidity_max_pct: change(series.humidity_max_pct) } : {}),
    ...(series.peer_humidity_pct ? { peer_humidity_pct: series.peer_humidity_pct.map(values => values ? change(values) : null) } : {}),
    ...(series.peer_heater_kw ? { peer_heater_kw: series.peer_heater_kw.map(values => values ? change(values) : null) } : {}),
    ...(series.peer_undirected_kw ? { peer_undirected_kw: series.peer_undirected_kw.map(values => values ? change(values) : null) } : {}),
    ...(series.peer_heat_pump ? { peer_heat_pump: [...series.peer_heat_pump] } : {}),
    ...(series.wall_w_m2 ? { wall_w_m2: { ...series.wall_w_m2, walls: [change(series.wall_w_m2.walls[0]), change(series.wall_w_m2.walls[1]), change(series.wall_w_m2.walls[2])] } } : {}) };
}

const HOUR_MS = 3_600_000;
/** A temperature mean needs three quarters of its hour. */
const TEMPERATURE_COVERAGE_H = 0.75;
/** Electricity must be known for the whole hour; a missing quarter may hide a run. */
const HEATER_COVERAGE_H = 1 - 1e-6;

const finite = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value);

export function emptyHourlySeries(peers: readonly string[] = []): HourlyRoomSeries {
  return { start_hour: 0, peers: [...peers], room_c: new Float64Array(0), outdoor_c: new Float64Array(0),
    heater_kw: new Float64Array(0), undirected_kw: new Float64Array(0), solar_w_m2: new Float64Array(0), peer_c: peers.map(() => new Float64Array(0)) };
}

/** Reduce native rows to hourly means. Rows may arrive in any order and may
 * leave gaps; an interval is attributed to the hour containing its start. */
export function hourlyRoomSeries(rows: readonly RoomRestRow[], peers: readonly string[] = []): HourlyRoomSeries {
  let first = Infinity, last = -Infinity;
  for (const row of rows) {
    if (!finite(row.start_ms)) continue;
    const hour = Math.floor(row.start_ms / HOUR_MS);
    if (hour < first) first = hour;
    if (hour > last) last = hour;
  }
  if (!(last >= first)) return emptyHourlySeries(peers);
  const n = last - first + 1, fields = 5 + peers.length;
  const sum = new Float64Array(n * fields), cover = new Float64Array(n * fields);
  const add = (at: number, field: number, value: number | null | undefined, hours: number) => {
    if (!finite(value)) return;
    sum[at * fields + field] += value * hours;
    cover[at * fields + field] += hours;
  };
  for (const row of rows) {
    if (!finite(row.start_ms)) continue;
    const hours = Math.min(1, (row.duration_s ?? 900) / 3600);
    if (!(hours > 0)) continue;
    const at = Math.floor(row.start_ms / HOUR_MS) - first;
    add(at, 0, row.room_c, hours);
    add(at, 1, row.outdoor_c, hours);
    add(at, 2, finite(row.heat_w) && row.heat_w >= 0 ? row.heat_w / 1000 : null, hours);
    add(at, 3, finite(row.solar_w_m2) && row.solar_w_m2 >= 0 ? row.solar_w_m2 : null, hours);
    add(at, 4, finite(row.undirected_w) && row.undirected_w >= 0 ? row.undirected_w / 1000 : null, hours);
    for (let j = 0; j < peers.length; j++) add(at, 5 + j, row.peer_c?.[peers[j]], hours);
  }
  const column = (field: number, needed: number) => {
    const out = new Float64Array(n);
    for (let at = 0; at < n; at++) {
      const hours = cover[at * fields + field];
      out[at] = hours >= needed ? sum[at * fields + field] / hours : NaN;
    }
    return out;
  };
  return { start_hour: first, peers: [...peers], room_c: column(0, TEMPERATURE_COVERAGE_H),
    outdoor_c: column(1, TEMPERATURE_COVERAGE_H), heater_kw: column(2, HEATER_COVERAGE_H),
    solar_w_m2: column(3, TEMPERATURE_COVERAGE_H), undirected_kw: column(4, HEATER_COVERAGE_H),
    peer_c: peers.map((_, j) => column(5 + j, TEMPERATURE_COVERAGE_H)) };
}

/** Replace the hours covered by `update` and extend the range as needed.
 * New or corrected quarters therefore cost only their own hours. `update`
 * must be built from every native row of each hour it covers. Humidity is not
 * in native rows and is not carried: it is read beside the merged hours. */
export function mergeHourlySeries(base: HourlyRoomSeries, update: HourlyRoomSeries): HourlyRoomSeries {
  if (!update.room_c.length) return base;
  if (!base.room_c.length) return update;
  if (base.peers.join("\u0000") !== update.peers.join("\u0000")) throw new Error("Hourly room series have different connected rooms");
  const start = Math.min(base.start_hour, update.start_hour);
  const end = Math.max(base.start_hour + base.room_c.length, update.start_hour + update.room_c.length);
  const merge = (a: Float64Array, b: Float64Array) => {
    const out = new Float64Array(end - start).fill(NaN);
    out.set(a, base.start_hour - start);
    out.set(b, update.start_hour - start);
    return out;
  };
  return { start_hour: start, peers: [...base.peers], room_c: merge(base.room_c, update.room_c),
    outdoor_c: merge(base.outdoor_c, update.outdoor_c), heater_kw: merge(base.heater_kw, update.heater_kw),
    solar_w_m2: merge(base.solar_w_m2, update.solar_w_m2), undirected_kw: merge(base.undirected_kw, update.undirected_kw), peer_c: base.peer_c.map((values, j) => merge(values, update.peer_c[j])) };
}

/** The hours `from` (inclusive) to `to` (exclusive), counted from the first hour, sharing the arrays. */
export function sliceHourly(series: HourlyRoomSeries, from: number, to: number = series.room_c.length): HourlyRoomSeries {
  const cut = (values: Float64Array) => values.subarray(from, to);
  return { start_hour: series.start_hour + Math.max(0, from), peers: [...series.peers], room_c: cut(series.room_c), outdoor_c: cut(series.outdoor_c),
    heater_kw: cut(series.heater_kw), undirected_kw: cut(series.undirected_kw), solar_w_m2: cut(series.solar_w_m2), peer_c: series.peer_c.map(cut),
    ...humidityOf(series, cut) };
}

/** June to August north of the equator, December to February south of it. */
export function summerHour(epochHour: number, latitude: number): boolean {
  const month = new Date(epochHour * 3_600_000).getUTCMonth();
  return latitude >= 0 ? month >= 5 && month <= 7 : month === 11 || month <= 1;
}

/**
 * A stated default for a reversible heat pump whose direction was not
 * recorded: outside the summer months its electricity is heating. Recorded
 * modes always win, a unit recorded as cooling is never counted, and in summer
 * an unrecorded direction stays unknown. Without the home's latitude the
 * summer months cannot be told and nothing is assumed. `assumed` counts the
 * hours the default filled.
 */
export function withDefaultHeatingDirection(series: HourlyRoomSeries, latitude: number | null | undefined): { series: HourlyRoomSeries; assumed: number } {
  if (typeof latitude !== "number" || !Number.isFinite(latitude)) return { series, assumed: 0 };
  const heater = Float64Array.from(series.heater_kw);
  let assumed = 0;
  for (let t = 0; t < heater.length; t++) {
    if (!Number.isNaN(heater[t]) || Number.isNaN(series.undirected_kw[t]) || summerHour(series.start_hour + t, latitude)) continue;
    heater[t] = series.undirected_kw[t];
    assumed++;
  }
  return assumed ? { series: { ...series, heater_kw: heater }, assumed } : { series, assumed: 0 };
}

/** Hours of outdoor temperature averaged for the room's unmeasured surroundings: the last day. */
export const OUTDOOR_DAY_HOURS = 24;

/**
 * Each hour's mean outdoor temperature over the day up to and including it.
 * The walls and unmeasured spaces around a room follow the weather at about
 * this pace, where the room's air meets the hour's own temperature. An hour
 * is unknown (NaN) when under three quarters of its day is known, the same
 * share an hourly mean needs of its hour.
 */
export function dayMeanOutdoor(outdoor: Float64Array, hours = OUTDOOR_DAY_HOURS): Float64Array {
  const out = new Float64Array(outdoor.length).fill(NaN);
  let sum = 0, known = 0;
  for (let t = 0; t < outdoor.length; t++) {
    if (!Number.isNaN(outdoor[t])) { sum += outdoor[t]; known++; }
    const leaving = t - hours;
    if (leaving >= 0 && !Number.isNaN(outdoor[leaving])) { sum -= outdoor[leaving]; known--; }
    if (known >= TEMPERATURE_COVERAGE_H * hours) out[t] = sum / known;
  }
  return out;
}

/** A connected room's missing hours are estimated across gaps up to this long. */
export const PEER_GAP_HOURS = 3;

/**
 * Estimate short gaps in connected-room temperatures by a straight line
 * between the readings on either side. A neighbour's air changes slowly, and
 * without this a thermometer that skips single hours would be unusable. Only
 * gaps with a reading on both sides are filled; the room's own temperature,
 * the outdoor temperature and the heater's electricity are never estimated.
 */
export function bridgePeerGaps(series: HourlyRoomSeries, maxHours = PEER_GAP_HOURS): HourlyRoomSeries {
  return { ...series, peer_c: series.peer_c.map(values => {
    const out = Float64Array.from(values);
    let before = -1;
    for (let t = 0; t < out.length; t++) {
      if (Number.isNaN(values[t])) continue;
      const gap = t - before - 1;
      if (before >= 0 && gap > 0 && gap <= maxHours) {
        for (let i = 1; i <= gap; i++) out[before + i] = values[before] + (values[t] - values[before]) * i / (gap + 1);
      }
      before = t;
    }
    return out;
  }) };
}

/** Keep connected rooms whose thermometer covers most of this room's own
 * usable hours; a mostly missing neighbour would otherwise discard them. */
export function coveredPeers(series: HourlyRoomSeries, share = 0.8): string[] {
  let usable = 0;
  const seen = series.peers.map(() => 0);
  for (let t = 0; t < series.room_c.length; t++) {
    if (Number.isNaN(series.room_c[t]) || Number.isNaN(series.outdoor_c[t])) continue;
    usable++;
    for (let j = 0; j < seen.length; j++) if (!Number.isNaN(series.peer_c[j][t])) seen[j]++;
  }
  return series.peers.filter((_, j) => usable > 0 && seen[j] >= share * usable);
}

export function selectPeers(series: HourlyRoomSeries, peers: readonly string[]): HourlyRoomSeries {
  const index = peers.map(key => {
    const at = series.peers.indexOf(key);
    if (at < 0) throw new Error(`Hourly room series has no connected room ${key}`);
    return at;
  });
  return { ...series, peers: [...peers], peer_c: index.map(at => series.peer_c[at]),
    ...(series.peer_humidity_pct ? { peer_humidity_pct: index.map(at => series.peer_humidity_pct![at] ?? null) } : {}),
    ...(series.peer_heater_kw ? { peer_heater_kw: index.map(at => series.peer_heater_kw![at] ?? null) } : {}),
    ...(series.peer_undirected_kw ? { peer_undirected_kw: index.map(at => series.peer_undirected_kw![at] ?? null) } : {}),
    ...(series.peer_heat_pump ? { peer_heat_pump: index.map(at => series.peer_heat_pump![at] === true) } : {}) };
}

/** A room thermometer whose hourly reading repeats exactly for this many hours is not measuring. */
export const UNMOVING_HOURS = 12;

/**
 * Leave out thermometer readings that do not move at all. A reading repeated
 * to the last digit for `hours` or more in a row is a dead thermometer or a
 * recorder carrying its last value through an outage, not a room that held
 * still: the first reading of the run is kept and the rest become missing.
 * Applies to the room and to each connected room; outdoor temperature and
 * electricity are untouched. `removed` counts the room's own hours.
 */
export function withoutUnmovingReadings(series: HourlyRoomSeries, hours = UNMOVING_HOURS): { series: HourlyRoomSeries; removed: number } {
  let removed = 0;
  const clean = (values: Float64Array, count: boolean) => {
    const out = Float64Array.from(values);
    let start = 0;
    for (let t = 1; t <= values.length; t++) {
      if (t < values.length && values[t] === values[start]) continue;
      // values[start..t) are identical; NaN never equals itself, so missing hours end a run.
      if (t - start >= hours) {
        out.fill(NaN, start + 1, t);
        if (count) removed += t - start - 1;
      }
      start = t;
    }
    return out;
  };
  if (!(hours >= 2)) return { series, removed: 0 };
  return { series: { ...series, room_c: clean(series.room_c, true), peer_c: series.peer_c.map(values => clean(values, false)) }, removed };
}
