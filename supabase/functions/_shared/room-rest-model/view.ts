/**
 * Room resting-temperature model: everything the Model tab shows for one room.
 *
 * Pure. The browser draws these numbers, points and lines as given and fits
 * nothing itself; each line is computed from the same RoomRestModel as the
 * numbers beside it.
 */
import { coveredPeers, hourlyRoomSeries, selectPeers, type HourlyRoomSeries, type RoomRestRow } from "./hourly.ts";
import { fitRoomRest, type RoomRestModel, type RoomRestOptions } from "./fit.ts";
import { restTemperature, returnHalfLifeH, steadyLiftCPerKw } from "./forecast.ts";
import { backtestRoomRest, heatingRunPoints, restDayPoints, returnBins,
  type HeatingRunPoint, type RestDayPoint, type ReturnBin, type RoomRestBacktest } from "./evidence.ts";

export interface RoomRestView {
  kind: "room_rest_v1";
  from_at: string | null;
  to_at: string | null;
  hours: { total: number; usable: number };
  /** Connected rooms in the model, in its peer order. */
  peers: string[];
  /** Connected rooms left out because their thermometer is mostly missing. */
  omitted_peers: string[];
  /** Null when the history has fewer usable hours than the model has numbers. */
  model: RoomRestModel | null;
  numbers: null | {
    return_half_life_h: number | null;
    heater_c_per_kwh: number | null;
    steady_lift_c_per_kw: number | null;
    /** Steady temperature above rest at the heater's full power. */
    full_power_lift_c: number | null;
  };
  /** The newest hour with every reading, and where the room rests under it. */
  latest: null | { at: string; room_c: number; outdoor_c: number; peer_c: number[]; rest_c: number | null };
  /** Resting temperature against outdoor temperature with connected rooms at their median. */
  rest_line: null | { peer_c: number[]; points: { outdoor_c: number; rest_c: number }[] };
  days: RestDayPoint[];
  returns: ReturnBin[];
  runs: HeatingRunPoint[];
  backtest: RoomRestBacktest | null;
}

const HOUR_MS = 3_600_000;
const round = (value: number, digits = 3) => { const scale = 10 ** digits; return Math.round(value * scale) / scale; };
const optional = (value: number | null, digits = 3) => value === null || !Number.isFinite(value) ? null : round(value, digits);
const at = (hour: number) => new Date(hour * HOUR_MS).toISOString();

function median(values: Float64Array): number | null {
  const present = Array.from(values).filter(value => !Number.isNaN(value)).sort((a, b) => a - b);
  return present.length ? present[present.length >> 1] : null;
}

export function roomRestViewFromSeries(all: HourlyRoomSeries, options: RoomRestOptions = {}): RoomRestView {
  const peers = coveredPeers(all), series = selectPeers(all, peers), count = series.room_c.length;
  let usable = 0, last = -1;
  for (let t = 0; t < count; t++) {
    if (Number.isNaN(series.room_c[t] + series.outdoor_c[t]) || series.peer_c.some(values => Number.isNaN(values[t]))) continue;
    usable++;
    last = t;
  }
  const view: RoomRestView = { kind: "room_rest_v1", from_at: count ? at(series.start_hour) : null,
    to_at: count ? at(series.start_hour + count) : null, hours: { total: count, usable }, peers,
    omitted_peers: all.peers.filter(key => !peers.includes(key)), model: null, numbers: null, latest: null, rest_line: null,
    days: [], returns: [], runs: [], backtest: null };
  const model = fitRoomRest(series, options);
  if (!model) return view;
  const lift = steadyLiftCPerKw(model);
  view.model = model;
  view.numbers = { return_half_life_h: optional(returnHalfLifeH(model), 2), heater_c_per_kwh: optional(model.heater?.c_per_kwh ?? null),
    steady_lift_c_per_kw: optional(lift, 2), full_power_lift_c: optional(lift === null || !model.heater ? null : lift * model.heater.rated_kw, 1) };
  if (last >= 0) {
    const peerC = series.peer_c.map(values => values[last]);
    view.latest = { at: at(series.start_hour + last), room_c: round(series.room_c[last], 2), outdoor_c: round(series.outdoor_c[last], 2),
      peer_c: peerC.map(value => round(value, 2)), rest_c: optional(restTemperature(model, series.outdoor_c[last], peerC), 2) };
  }
  view.days = restDayPoints(series, model).map(day => ({ ...day, outdoor_c: round(day.outdoor_c, 2), rest_c: round(day.rest_c, 2),
    expected_c: optional(day.expected_c, 2), heater_kwh: round(day.heater_kwh, 2) }));
  view.returns = returnBins(series, model).map(bin => ({ above_rest_c: round(bin.above_rest_c), change_c_per_h: round(bin.change_c_per_h), hours: bin.hours }));
  view.runs = heatingRunPoints(series, model).map(run => ({ ...run, heater_kwh: round(run.heater_kwh, 2), outdoor_c: round(run.outdoor_c, 1),
    measured_rise_c: round(run.measured_rise_c, 2), expected_rise_c: round(run.expected_rise_c, 2) }));
  const medians = series.peer_c.map(median), low = Math.min(...view.days.map(day => day.outdoor_c)), high = Math.max(...view.days.map(day => day.outdoor_c));
  if (view.days.length && medians.every((value): value is number => value !== null)) {
    const points = [low, high].map(outdoor => ({ outdoor_c: outdoor, rest_c: restTemperature(model, outdoor, medians) }));
    if (points.every((point): point is { outdoor_c: number; rest_c: number } => point.rest_c !== null)) {
      view.rest_line = { peer_c: medians.map(value => round(value, 1)), points: points.map(point => ({ outdoor_c: point.outdoor_c, rest_c: round(point.rest_c, 2) })) };
    }
  }
  const check = backtestRoomRest(series, options);
  view.backtest = check && { ...check, model_error_c: round(check.model_error_c, 2), unchanged_error_c: round(check.unchanged_error_c, 2) };
  return view;
}

export const roomRestView = (rows: readonly RoomRestRow[], peers: readonly string[], options: RoomRestOptions = {}): RoomRestView =>
  roomRestViewFromSeries(hourlyRoomSeries(rows, peers), options);
