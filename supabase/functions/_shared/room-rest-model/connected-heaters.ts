/**
 * Room resting-temperature model: a connected room's heater as an input to a room.
 *
 * A room is warmed by its connected rooms through the difference between the
 * two thermometers. A heater in the connected room can also warm this room
 * directly: a heat pump blows air far warmer than either reading, and that
 * heat shows in neither thermometer. A room warmed that way holds steady while
 * the heat pump runs and falls when it stops, at the same temperature, and a
 * fit that cannot tell the two apart concludes the room hardly loses heat.
 *
 * Whether a connected room's heater is given to a room's model is learned from
 * the room's own history, never set up: each connected room with a heater is
 * tried, one after another, and kept when the room's error one hour ahead, on
 * days the trial fits have not seen, is clearly lower with it. One hour ahead
 * is what the fit itself minimises, and thousands of hours decide it. A
 * heater whose room is colder than this one while it runs is not tried: heat
 * does not go from a colder room to a warmer one (owner, 3 December 2026).
 *
 * Pure: no database. The model with these inputs is shown on the Model tab and
 * stored beside the model without them (stored.ts); a plan uses it with each
 * heater running as it usually does (planning.ts, connected-heater-plan.ts).
 * See docs/energy-optimisation/room-rest-model.md, "Connected rooms' heaters".
 */
import { delayedHeaterKw, fitRoomRest, HEATED_KW, type ConnectedHeaterInput, type RoomRestOptions } from "./fit.ts";
import { hourlyGivenWarming, stepRoomRest } from "./forecast.ts";
import { sliceHourly, summerHour, type HourlyRoomSeries } from "./hourly.ts";

/** The newest days a trial judges on, which its fits do not see. */
export const CONNECTED_HEATER_TRIAL_DAYS = 28;
/** A connected heater is kept when the error one hour ahead falls by this factor: the same margin a
 * sparse connected room and a door have to earn (view.ts). */
export const CONNECTED_HEATER_IMPROVEMENT = 0.95;
/** Hours a trial needs to be judged on. */
const TRIAL_MIN_HOURS = 48;

/**
 * The same history with each connected heater's electricity that counts as
 * heating. Recorded heating always counts. Electricity whose direction was
 * not recorded counts outside the summer months, as the room's own does
 * (hourly.ts, `withDefaultHeatingDirection`); in summer it is taken as no
 * heating, so that a neighbour's heat pump idling or cooling through the
 * summer does not cost this room its summer hours. Without the home's
 * latitude the summer cannot be told and such hours stay unknown.
 */
export function withConnectedHeating(series: HourlyRoomSeries, latitude: number | null | undefined): HourlyRoomSeries {
  if (!series.peer_heater_kw?.some(Boolean)) return series;
  const known = typeof latitude === "number" && Number.isFinite(latitude);
  return { ...series, peer_heater_kw: series.peer_heater_kw.map((values, j) => {
    const undirected = series.peer_undirected_kw?.[j];
    if (!values || !undirected || !known) return values;
    const heating = Float64Array.from(values);
    for (let t = 0; t < heating.length; t++) {
      if (Number.isNaN(heating[t]) && !Number.isNaN(undirected[t])) heating[t] = summerHour(series.start_hour + t, latitude) ? 0 : undirected[t];
    }
    return heating;
  }) };
}

export interface ConnectedHeaterCandidate extends ConnectedHeaterInput {
  heat_pump: boolean;
  /** Hours in which it ran. */
  running_hours: number;
  /** Its room was at least as warm as this one, on average, in the hours it ran with both thermometers known. */
  warmer: boolean;
}

/** Every connected room of the series whose heater has run. A heat pump is tried as warming this room
 * while it runs, any other heater in proportion to its electricity. */
export function connectedHeaterCandidates(series: HourlyRoomSeries): ConnectedHeaterCandidate[] {
  const candidates: ConnectedHeaterCandidate[] = [];
  series.peers.forEach((peer, j) => {
    const kw = series.peer_heater_kw?.[j];
    if (!kw) return;
    let running = 0, compared = 0, difference = 0;
    for (let t = 0; t < kw.length; t++) {
      if (!(kw[t] > HEATED_KW)) continue;
      running++;
      const gap = series.peer_c[j][t] - series.room_c[t];
      if (!Number.isNaN(gap)) { compared++; difference += gap; }
    }
    if (running) candidates.push({ peer, form: series.peer_heat_pump?.[j] ? "runs" : "kwh", heat_pump: series.peer_heat_pump?.[j] === true,
      running_hours: running, warmer: compared > 0 && difference >= 0 });
  });
  return candidates;
}

export interface ConnectedHeaterNote {
  peer: string;
  heat_pump: boolean;
  used: boolean;
  /** Why it is not used. `colder`: its room is colder than this one while it runs, so it is not tried.
   * `too_little`: the history is too short to judge it. `no_gain`: the room's error one hour ahead was not clearly lower with it. */
  reason?: "colder" | "too_little" | "no_gain";
}

/**
 * Which connected rooms' heaters the room's model is given. `lagH` is the
 * delay of the room's own heater, kept as fitted: the trial is about the
 * connected heaters, and each of its fits is then a single solve. Every fit
 * of a trial is made from the hours before the newest
 * CONNECTED_HEATER_TRIAL_DAYS and judged on those, over the hours in which
 * every tried heater's electricity is known, so that a fit with an input and
 * one without are judged on the same hours. Never throws on missing readings:
 * a heater that cannot be judged is not used, and the note says why.
 */
export function chooseConnectedHeaters(series: HourlyRoomSeries, options: RoomRestOptions, lagH: number): { inputs: ConnectedHeaterInput[]; notes: ConnectedHeaterNote[] } {
  const candidates = connectedHeaterCandidates(series), notes: ConnectedHeaterNote[] = [], inputs: ConnectedHeaterInput[] = [];
  if (!candidates.length) return { inputs, notes };
  const count = series.room_c.length, before = count - CONNECTED_HEATER_TRIAL_DAYS * 24, tried = candidates.filter(candidate => candidate.warmer);
  const electricity = tried.map(candidate => series.peer_heater_kw![series.peers.indexOf(candidate.peer)]!);
  const judged = (t: number) => electricity.every(kw => !Number.isNaN(kw[t]));
  const room = series.room_c, own = series.heater_kw;
  /** The mean squared error one hour ahead over the trial's days, each hour from its own reading; null when too few hours can be judged. */
  const error = (given: readonly ConnectedHeaterInput[]): number | null => {
    if (before < TRIAL_MIN_HOURS) return null;
    const model = fitRoomRest(sliceHourly(series, 0, before), { ...options, lags_h: [lagH], doors: null, connected_heaters: given });
    if (!model) return null;
    const warming = hourlyGivenWarming(series, model, options.location), delayed = model.heater ? delayedHeaterKw(own, model.heater.lag_h) : null;
    let sum = 0, hours = 0;
    for (let t = before; t + 1 < count; t++) {
      if (!judged(t) || !judged(t + 1)) continue;
      const conditions = { outdoor_c: (series.outdoor_c[t] + series.outdoor_c[t + 1]) / 2, peer_c: series.peer_c.map(values => (values[t] + values[t + 1]) / 2),
        heater_kw: delayed ? (own[t] + own[t + 1]) / 2 : 0, sun_c_per_h: (warming[t] + warming[t + 1]) / 2 };
      if (Number.isNaN(room[t] + room[t + 1] + conditions.outdoor_c + conditions.heater_kw + conditions.sun_c_per_h + (delayed ? delayed[t] : 0)) || conditions.peer_c.some(Number.isNaN)) continue;
      const next = stepRoomRest(model, { temperature_c: room[t], delayed_kw: delayed ? delayed[t] : 0 }, conditions, 1).temperature_c;
      sum += (next - room[t + 1]) ** 2;
      hours++;
    }
    return hours >= TRIAL_MIN_HOURS ? sum / hours : null;
  };
  let best = tried.length ? error([]) : null;
  for (const candidate of candidates) {
    const note = { peer: candidate.peer, heat_pump: candidate.heat_pump };
    if (!candidate.warmer) { notes.push({ ...note, used: false, reason: "colder" }); continue; }
    const input = { peer: candidate.peer, form: candidate.form }, trial = best === null ? null : error([...inputs, input]);
    if (best === null || trial === null) notes.push({ ...note, used: false, reason: "too_little" });
    else if (trial < CONNECTED_HEATER_IMPROVEMENT * best) { inputs.push(input); best = trial; notes.push({ ...note, used: true }); }
    else notes.push({ ...note, used: false, reason: "no_gain" });
  }
  return { inputs, notes };
}
