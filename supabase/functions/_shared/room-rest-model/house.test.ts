// Every home and room below is SYNTHETIC, generated here; none is a measured household.
import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import type { RoomRestDay } from "./archive.ts";
import { type ConnectedRoomCooling, connectedRoomReference, forecastConnectedRoom } from "./connected.ts";
import type { RoomRestModel } from "./fit.ts";
import { type HouseRestModel, houseCoolingAhead, houseRestC, houseRestView, readStoredHouseRest, roomCoolingAhead } from "./house.ts";
import { fitHouseRest, houseHourlySeries, type HouseRoomDays } from "./house-fit.ts";
import { roomRestPlanForcing, roomRestPlanWeather } from "./planning.ts";

const START_DAY = Math.floor(Date.UTC(2025, 9, 1) / 86_400_000), DAYS = 100, HOURS = DAYS * 24;
function stream(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
}

/**
 * A synthetic home. Three rooms with metered heaters and an unheated hall share one mass of air that closes
 * 3 % of its gap to the outdoors per hour and is warmed 0.2 °C per kWh; each sits a fixed step from it. A
 * store room is kept near 24 °C by something that is not a room heater, whatever the weather and the
 * heating do. For the last ten days nothing is heated and the house cools.
 */
function syntheticHome(options: { drop?: { room: string; from: number; to: number }; unmetered?: { room: string; from: number; to: number } } = {}): { rooms: HouseRoomDays[]; pace: number; perKwh: number } {
  const next = stream(11), pace = 0.03, perKwh = 0.2;
  const outdoor = new Float64Array(HOURS), air = new Float64Array(HOURS), kw = new Float64Array(HOURS), steady = new Float64Array(HOURS);
  let temperature = 18, spell = 0;
  for (let t = 0; t < HOURS; t++) {
    if (t % 60 === 0) spell = (next() - 0.5) * 10;
    outdoor[t] = 3 + spell + 3 * Math.sin(2 * Math.PI * (t % 24) / 24) + (next() - 0.5);
    // Thermostats until the last ten days, switching every six minutes; what is stored is each hour's mean.
    for (let step = 0; step < 10; step++) {
      const power = t < HOURS - 240 && temperature < 20 ? 4 + 4 * next() : 0;
      air[t] += temperature / 10; kw[t] += power / 10;
      temperature += (pace * (outdoor[t] - temperature) + perKwh * power) / 10;
    }
    steady[t] = 24 + 0.4 * Math.sin(t / 50) + (next() - 0.5) * 0.1;
  }
  const steps: Record<string, number> = { bedroom: 1, study: -0.5, lounge: 0.5, hall: -1 };
  const heated = ["bedroom", "study", "lounge"], missing = (room: string, t: number, gap?: { room: string; from: number; to: number }) => !!gap && gap.room === room && t >= gap.from && t < gap.to;
  const reading = (room: string, t: number): number | null => missing(room, t, options.drop) ? null : room === "store" ? steady[t] : air[t] + steps[room] + (next() - 0.5) * 0.05;
  const days = (room: string, peers: string[]): RoomRestDay[] => Array.from({ length: DAYS }, (_, d) => {
    const hours = <T>(value: (t: number) => T) => Array.from({ length: 24 }, (_, h) => value(d * 24 + h));
    return { day: START_DAY + d, room_c: hours(t => reading(room, t)), outdoor_c: hours(t => outdoor[t]),
      heater_kw: hours(t => missing(room, t, options.unmetered) ? null : kw[t] / heated.length), undirected_kw: hours(() => null), solar_w_m2: [],
      peer_c: Object.fromEntries(peers.map(peer => [peer, hours(t => reading(peer, t))])) };
  });
  // The hall and the store have no stored days of their own: they are only other rooms' connected rooms.
  return { rooms: [{ room_key: "bedroom", days: days("bedroom", ["hall"]) }, { room_key: "study", days: days("study", ["hall", "store"]) }, { room_key: "lounge", days: days("lounge", []) }], pace, perKwh };
}

const stored = (overrides: Partial<HouseRestModel> = {}): HouseRestModel => ({ version: 1, constant_c_per_h: 0.1, outdoor_per_h: 0.02, unobserved_per_h: 0, outdoor_day_per_h: 0,
  outdoor_day_mean_c_per_h: 0, return_per_h: 0.02, heater_c_per_kwh: 0.1, rooms: 5, heated_rooms: 3,
  fit: { from_hour: 480_000, to_hour: 482_000, hours: 1_900, residual_c_per_h: 0.05, r2: 0.6 }, latest: { hour: 482_000, house_c: 12, outdoor_c: 0, outdoor_day_c: 1 }, ...overrides });

Deno.test("the house's fit is made from the rooms' stored days: the mean of every thermometer against the outdoors and all metered heating", () => {
  const home = syntheticHome(), hourly = houseHourlySeries(home.rooms, 59), house = fitHouseRest(hourly);
  assert(house, "the home has a fit");
  // Every room counts once, the two that are only stored as connected rooms included.
  assertEquals([hourly.rooms, hourly.heated_rooms], [["bedroom", "hall", "lounge", "store", "study"], ["bedroom", "lounge", "study"]]);
  // Four of the five rooms follow the shared air, so the mean returns at about four fifths of its pace or a little more.
  assert(house.return_per_h > 0.6 * home.pace && house.return_per_h < 1.2 * home.pace, `the pace is found: ${house.return_per_h}`);
  assert(house.heater_c_per_kwh! > 0.5 * 0.8 * home.perKwh && house.heater_c_per_kwh! < 1.2 * home.perKwh, `heating warms the mean: ${house.heater_c_per_kwh}`);
  // Unheated, the mean settles well below a heated house and above the outdoors (the steady room holds a fifth of it up).
  const rest = houseRestC(house, 0, 0);
  assert(rest > 0 && rest < 12, `where it settles at 0 °C outdoors: ${rest}`);
  // Each room's own curve. The rooms in the shared air have about the house's pace or more. Only the rooms with no
  // metered heater of their own carry where they settle by themselves: the hall, which is warm because the house is
  // heated, settles about where the house does; the store, kept warm by something that is not metered, hardly moves.
  const curves = house.room_curves!, settles = (room: string) => (curves[room].constant_c_per_h! + (curves[room].outdoor_per_h! + curves[room].outdoor_day_per_h!) * 0) / curves[room].return_per_h;
  for (const room of ["bedroom", "study", "lounge", "hall"]) assert(curves[room].return_per_h > 0.6 * home.pace, `${room} follows: ${curves[room].return_per_h}`);
  for (const room of ["bedroom", "study", "lounge"]) assertEquals(Object.keys(curves[room]), ["return_per_h"]);
  assert(settles("hall") < 8, `the hall settles with the house: ${settles("hall")}`);
  assert(curves.store.return_per_h < house.return_per_h / 4 || settles("store") > 20, `the store keeps its temperature: ${JSON.stringify(curves.store)}`);
  // A plan made in 0 °C weather takes the hall along the house's curve and leaves the store within two degrees of 24 °C.
  const weather = { outdoor_c: Array(288).fill(0), outdoor_now_c: 0 }, cooling = houseCoolingAhead(house, weather)!;
  const after = (room: string, from: number) => forecastConnectedRoom(null, { hour: 0, room_c: from, outdoor_c: 0 }, Array.from({ length: 288 }, (_, i) => ({ hour: 0.125 + i / 4, outdoor_c: 0 })),
    Array(288).fill(true), roomCoolingAhead(cooling, house, room, weather)).temperature_c[287]!;
  assert(after("hall", 18) < 9 && after("store", 24) > 22 && after("store", 24) <= 24, `three days on: hall ${after("hall", 18)}, store ${after("store", 24)}`);
  assertEquals(house.latest?.hour, START_DAY * 24 + HOURS - 1);
  // What is stored is small and survives being stored.
  assert(JSON.stringify(house).length < 1_500);
  assertEquals(readStoredHouseRest(JSON.parse(JSON.stringify(house))), house);
});

Deno.test("a thermometer that drops out does not move the mean, unknown electricity is not zero, and a home with nothing stored has no fit", () => {
  const whole = houseHourlySeries(syntheticHome().rooms, 59);
  // The warmest room's thermometer is missing for five days: the mean is still known there and is where it was.
  const from = 60 * 24, gap = houseHourlySeries(syntheticHome({ drop: { room: "store", from, to: from + 120 } }).rooms, 59);
  assertEquals(gap.rooms, whole.rooms);
  for (let t = from + 4; t < from + 116; t += 7) {
    assert(!Number.isNaN(gap.series.room_c[t]), "the hour is known");
    assert(Math.abs(gap.series.room_c[t] - whole.series.room_c[t]) < 0.4, `the mean does not jump: ${gap.series.room_c[t]} against ${whole.series.room_c[t]}`);
  }
  assert(Math.abs(gap.series.room_c[from] - whole.series.room_c[from]) < 0.1, "least of all in the hour the thermometer goes");
  // Without that rule the mean of the four rooms left would be about 1 °C lower: the store is some 5 °C above it.
  assert(fitHouseRest(gap), "and the home still has a fit");
  // A room whose meter is unknown for a day leaves the home's heating unknown for those hours, never smaller.
  const unmetered = houseHourlySeries(syntheticHome({ unmetered: { room: "study", from, to: from + 24 } }).rooms, 59);
  for (let t = from; t < from + 24; t++) assert(Number.isNaN(unmetered.series.heater_kw[t]));
  assert(!Number.isNaN(unmetered.series.heater_kw[from + 24]) && fitHouseRest(unmetered));
  // Nothing stored, or days with no reading at all: no series, no fit, nothing thrown.
  assertEquals(fitHouseRest(houseHourlySeries([])), null);
  const empty: RoomRestDay = { day: START_DAY, room_c: Array(24).fill(null), outdoor_c: Array(24).fill(null), heater_kw: Array(24).fill(null), solar_w_m2: [], peer_c: {} };
  assertEquals(fitHouseRest(houseHourlySeries([{ room_key: "bedroom", days: [empty] }])), null);
});

Deno.test("a stored fit that is not sound is no fit, and without any outdoor temperature there is no curve", () => {
  const house = stored();
  assertEquals(readStoredHouseRest(house)?.return_per_h, 0.02);
  for (const broken of [null, undefined, "x", [], {}, { ...house, version: 2 }, { ...house, return_per_h: 0 }, { ...house, return_per_h: Number.NaN }, { ...house, outdoor_per_h: -0.1 },
    { ...house, constant_c_per_h: "1" }, { ...house, heater_c_per_kwh: -1 }, { ...house, fit: null }]) assertEquals(readStoredHouseRest(broken), null);
  // A room's curve that is not numbers is left out, and the room then cools as the house does; one whose own
  // resting figures are not sound keeps its pace alone.
  assertEquals(readStoredHouseRest({ ...house, room_curves: { store: { return_per_h: 0.001 }, hall: { return_per_h: -1 }, den: "fast", loft: { return_per_h: 0.01, constant_c_per_h: "1", outdoor_per_h: 0.01 },
    cellar: { return_per_h: 0.01, constant_c_per_h: 0.1, outdoor_per_h: 0.005, outdoor_day_per_h: 0, outdoor_day_mean_c_per_h: 0 } } })?.room_curves,
    { store: { return_per_h: 0.001 }, loft: { return_per_h: 0.01 }, cellar: { return_per_h: 0.01, constant_c_per_h: 0.1, outdoor_per_h: 0.005, outdoor_day_per_h: 0, outdoor_day_mean_c_per_h: 0 } });
  assertEquals(readStoredHouseRest({ ...house, latest: { hour: 1 } })?.latest, null);
  // 0.1 °C per hour of warmth and 2 % of the gap per hour: 5 °C above the outdoors.
  assertAlmostEquals(houseRestC(house, 0), 5, 1e-12);
  assertEquals(houseCoolingAhead(null, { outdoor_c: [0], outdoor_now_c: 0 }), null);
  assertEquals(houseCoolingAhead(house, { outdoor_c: [null, undefined], outdoor_now_c: null }), null);
  // An interval with no forecast takes the nearest one before it; before any, the reading now, else the first forecast.
  assertEquals(houseCoolingAhead(house, { outdoor_c: [null, -4, null, 2], outdoor_now_c: 1 })!.rest_c.map(value => Math.round(value! * 1e9) / 1e9), [6, 1, 1, 7]);
  assertEquals(houseCoolingAhead(house, { outdoor_c: [null, -4], outdoor_now_c: null })!.rest_c.map(value => Math.round(value! * 1e9) / 1e9), [1, 1]);
  // A room is never taken to cool faster than its own pace, and never faster than the house.
  const weather = { outdoor_c: [0, null, -10], outdoor_now_c: 0 }, cooling = houseCoolingAhead(house, weather)!;
  // "warm": no metered heater, settles by itself at 20 °C whatever the weather. "cold": settles by itself at 2 °C.
  const paced = { ...house, room_curves: { store: { return_per_h: 0.001 }, den: { return_per_h: 0.2 }, warm: { return_per_h: 0.1, constant_c_per_h: 2, outdoor_per_h: 0, outdoor_day_per_h: 0, outdoor_day_mean_c_per_h: 0 },
    cold: { return_per_h: 0.01, constant_c_per_h: 0.02, outdoor_per_h: 0, outdoor_day_per_h: 0, outdoor_day_mean_c_per_h: 0 }, still: { return_per_h: 0, constant_c_per_h: 0, outdoor_per_h: 0, outdoor_day_per_h: 0, outdoor_day_mean_c_per_h: 0 } } };
  const of = (room: string) => roomCoolingAhead(cooling, paced, room, weather)!;
  assertEquals([of("store").return_per_h, of("den").return_per_h, of("hall").return_per_h, of("warm").return_per_h, of("cold").return_per_h, of("still").return_per_h], [0.001, 0.02, 0.02, 0.02, 0.01, 0]);
  // And never further than it settles by itself: the warmer of that and where the house settles (5, 5 and −5 °C here).
  const rounded = (values: readonly (number | null | undefined)[]) => values.map(value => Math.round(value! * 1e9) / 1e9);
  assertEquals([rounded(of("warm").rest_c), rounded(of("cold").rest_c), rounded(of("store").rest_c), rounded(of("still").rest_c)], [[20, 20, 20], [5, 5, 2], [5, 5, -5], [5, 5, -5]]);
  assertEquals([of("hall"), roomCoolingAhead(null, paced, "store", weather)], [cooling, null]);
});

const HOUR = 482_000.5, AHEAD = Array.from({ length: 288 }, (_, i) => ({ hour: HOUR + 0.125 + i / 4, outdoor_c: 0 }));
const COOLING: ConnectedRoomCooling = { return_per_h: 0.02, rest_c: AHEAD.map(() => 5) }, ALL_OFF = AHEAD.map(() => true);

Deno.test("a held room in Off mode cools along the house's curve, never warmer than it was taken before, and exactly as before everywhere else", () => {
  // A connected room caught at 16 °C, just after a heat pump warmed it, in a house that settles at 5 °C.
  const now = { hour: HOUR, room_c: 16, outdoor_c: 0 };
  const before = forecastConnectedRoom(null, now, AHEAD, ALL_OFF).temperature_c as number[];
  assertEquals(before, AHEAD.map(() => 16));
  const cooled = forecastConnectedRoom(null, now, AHEAD, ALL_OFF, COOLING).temperature_c as number[];
  // The peak at capture is not carried through the plan: after three days the room has closed three quarters of its gap.
  cooled.forEach((value, i) => {
    assertAlmostEquals(value, 5 + 11 * Math.exp(-0.02 * (AHEAD[i].hour - HOUR)), 1e-9);
    assert(value <= before[i] && (i === 0 || value < cooled[i - 1]));
  });
  assert(cooled[95] < 12 && cooled[287] < 8, `a day ahead ${cooled[95]}, three days ahead ${cooled[287]}`);
  // The same for a room whose stored method is "hold": the method is no longer a way round the Off flags.
  const table = { ...connectedRoomReference({ start_hour: 480_000, room_c: Float64Array.from({ length: 1_000 }, (_, t) => 20 + (t % 7) * 0.01), outdoor_c: new Float64Array(1_000) })!, method: "hold" as const };
  assertEquals(forecastConnectedRoom(table, now, AHEAD, ALL_OFF, COOLING).temperature_c, cooled);
  // Outside Off quarters the curve is not read: no flags, none set, or a curve with no flags all give the forecast as it was.
  for (const off of [undefined, null, [], AHEAD.map(() => false)]) assertEquals(forecastConnectedRoom(table, now, AHEAD, off, COOLING), forecastConnectedRoom(table, now, AHEAD, off));
  // Without a curve, without a reading, or with a curve that is not a number, Off quarters are what they were.
  for (const none of [null, undefined, { return_per_h: Number.NaN, rest_c: COOLING.rest_c }, { return_per_h: 0.02, rest_c: [] }, { return_per_h: 0.02, rest_c: AHEAD.map(() => Number.NaN) }]) {
    assertEquals(forecastConnectedRoom(null, now, AHEAD, ALL_OFF, none).temperature_c, before);
  }
  assertEquals(forecastConnectedRoom(null, { ...now, room_c: null }, AHEAD, ALL_OFF, COOLING), forecastConnectedRoom(null, { ...now, room_c: null }, AHEAD, ALL_OFF));
  // A room already colder than where the house settles is not warmed by the curve, and a room with no pace stays where it is.
  assertEquals(forecastConnectedRoom(null, { ...now, room_c: 3 }, AHEAD, ALL_OFF, COOLING).temperature_c, AHEAD.map(() => 3));
  assertEquals(forecastConnectedRoom(null, now, AHEAD, ALL_OFF, { ...COOLING, return_per_h: 0 }).temperature_c, before);
  // An interval whose resting temperature is unknown keeps the room where the curve has brought it.
  const holed = forecastConnectedRoom(null, now, AHEAD, ALL_OFF, { return_per_h: 0.02, rest_c: AHEAD.map((_, i) => i >= 40 && i < 48 ? null : 5) }).temperature_c as number[];
  assertEquals(holed.slice(40, 48), Array(8).fill(holed[39]));
  assert(holed[48] < holed[47]);
});

Deno.test("each Off stretch starts from what the room was taken at, and the quarters between stretches are untouched", () => {
  const now = { hour: HOUR, room_c: 16, outdoor_c: 0 };
  // Off for the first six hours and again from the second day: a room in Off mode by its own routine.
  const off = AHEAD.map((_, i) => i < 24 || (i >= 96 && i < 144)), usual = forecastConnectedRoom(null, now, AHEAD).temperature_c as number[];
  const cooled = forecastConnectedRoom(null, now, AHEAD, off, COOLING).temperature_c as number[];
  cooled.forEach((value, i) => { if (!off[i]) assertEquals(value, usual[i]); else assert(value <= usual[i]); });
  // The second stretch does not carry on from the first: it starts at what the room is taken at there.
  assertEquals(cooled[96], 16);
  assertAlmostEquals(cooled[97], 5 + 11 * Math.exp(-0.02 * 0.25), 1e-9);
  assertEquals(cooled[24], 16);
});

Deno.test("a room read from its reference is taken at the colder of its reference and the curve in Off quarters, and at its reference elsewhere", () => {
  // SYNTHETIC: a room that is about 20 °C in its history, at 12 °C now in a house that settles at 5 °C.
  const history = { start_hour: 480_000, room_c: Float64Array.from({ length: 2_000 }, (_, t) => 20 + Math.sin(t / 4) * 0.3), outdoor_c: Float64Array.from({ length: 2_000 }, (_, t) => Math.sin(t / 30) * 4) };
  const made = { ...connectedRoomReference(history)!, method: "reference" as const }, now = { hour: HOUR, room_c: 12, outdoor_c: 0 };
  const usual = forecastConnectedRoom(made, now, AHEAD).temperature_c as number[], flat = forecastConnectedRoom(made, now, AHEAD, ALL_OFF).temperature_c as number[];
  const cooled = forecastConnectedRoom(made, now, AHEAD, ALL_OFF, COOLING).temperature_c as number[];
  assertEquals(flat, AHEAD.map(() => 12));
  cooled.forEach((value, i) => assert(value <= flat[i] && value <= usual[i]));
  assertAlmostEquals(cooled[287], 5 + 7 * Math.exp(-0.02 * 71.875), 1e-9);
  // Off for the first day only: the usual forecast, number for number, in every quarter after it.
  const first = AHEAD.map((_, i) => i < 96);
  assertEquals((forecastConnectedRoom(made, now, AHEAD, first, COOLING).temperature_c as number[]).slice(96), usual.slice(96));
});

const QUARTER = 900_000, T0 = Date.UTC(2026, 0, 12), STARTS = Array.from({ length: 288 }, (_, i) => T0 + i * QUARTER);
const room = (): RoomRestModel => ({ version: 2, peers: ["hall", "store"], constant_c_per_h: 0.4, outdoor_per_h: 0.03, peers_per_h: [0.08, 0.02], unobserved_per_h: 0.01, sun: null, return_per_h: 0.14,
  heater: { c_per_kwh: 1.2, lag_h: 0, standard_error_c_per_kwh: null, measured_share: 1, heated_hours: 400, measured_kwh: 300, default_c_per_kwh: 1, rated_kw: 1 },
  fit: { from_hour: 480_000, to_hour: 489_000, hours: 8_800, downweighted_hours: 0, residual_c_per_h: 0.1, r2: 0.6 } });

Deno.test("a plan's forcing is the same numbers outside Off quarters, colder in them, and says which rooms had no curve to follow", () => {
  const weather = roomRestPlanWeather({ starts_ms: STARTS, now_ms: T0, outdoor_c: STARTS.map((_, i) => -3 + 4 * Math.sin(i / 40)) });
  const fit = { model: room(), peer_references: {} }, readings = { hall: 15, store: 24 };
  const house = stored({ room_curves: { store: { return_per_h: 0.0005 } } }), cooling = houseCoolingAhead(house, weather)!, curve = (peer: string) => roomCoolingAhead(cooling, house, peer, weather);
  // No room in Off mode: the forcing with the curve is the forcing without it, number for number.
  assertEquals(roomRestPlanForcing(fit, weather, readings, {}, curve), roomRestPlanForcing(fit, weather, readings));
  // The hall in Off mode for the second day: every other quarter is exactly what it was, and those are colder.
  const second = STARTS.map((_, i) => i >= 96 && i < 192), today = roomRestPlanForcing(fit, weather, readings, { hall: second });
  const made = roomRestPlanForcing(fit, weather, readings, { hall: second }, curve);
  made.boundary_c!.forEach((value, i) => { if (!second[i]) assertEquals(value, today.boundary_c![i]); else assert(value <= today.boundary_c![i]); });
  assert(made.boundary_c![191] < today.boundary_c![191] - 1);
  assertEquals([made.given_c_per_h, made.model, made.off_held_peers, today.off_held_peers], [today.given_c_per_h, today.model, [], ["hall"]]);
  // A vacation: both connected rooms in Off mode throughout. The hall cools with the house; the room that holds
  // its temperature whatever the house does is still within a degree of its reading three days on.
  const off = { hall: STARTS.map(() => true), store: STARTS.map(() => true) }, away = roomRestPlanForcing(fit, weather, readings, off, curve);
  assert(away.peers_c[0][287] < 9, `the hall after three days: ${away.peers_c[0][287]}`);
  assert(away.peers_c[1][287] > 23 && away.peers_c[1][287] < 24, `the steady room after three days: ${away.peers_c[1][287]}`);
  away.peers_c.forEach((values, j) => values.forEach(value => assert(value <= [15, 24][j])));
  // No fit for the home, or no outdoor temperature: exactly the plan as it was, with the rooms that stayed put named.
  const without = roomRestPlanForcing(fit, weather, readings, off, null), before = roomRestPlanForcing(fit, weather, readings, off);
  assertEquals(without, before);
  assertEquals(before.off_held_peers, ["hall", "store"]);
  // A connected room with no reading is not followed from anywhere; it is reported as unread, as before.
  const unread = roomRestPlanForcing({ model: { ...room(), peers: ["hall"], peers_per_h: [0.08], return_per_h: 0.12 }, peer_references: { hall: connectedRoomReference({ start_hour: 480_000, room_c: new Float64Array(500).fill(19), outdoor_c: new Float64Array(500) }) } },
    weather, {}, { hall: STARTS.map(() => true) }, curve);
  assertEquals([unread.off_unread_peers, unread.off_held_peers], [["hall"], []]);
});

Deno.test("the Model tab's card is plain figures from the stored fit", () => {
  // 12 °C in a house that settles at 5 °C in this weather, closing 2 % of the gap per hour: 0.14 °C per hour.
  const view = houseRestView(stored({ room_curves: { store: { return_per_h: 0.001 }, cellar: { return_per_h: 0.1, constant_c_per_h: 1.1, outdoor_per_h: 0, outdoor_day_per_h: 0, outdoor_day_mean_c_per_h: 0 },
    hall: { return_per_h: 0.015 }, den: { return_per_h: 0.03 } } }), "2026-01-12T12:00:00.000Z")!;
  assertEquals([view.kind, view.rooms, view.heated_rooms, view.return_per_h, view.fitted_at], ["house_rest_v1", 5, 3, 0.02, "2026-01-12T12:00:00.000Z"]);
  assertEquals(view.now, { at: new Date(482_000 * 3_600_000).toISOString(), house_c: 12, outdoor_c: 0, rest_c: 5, unheated_change_c_per_h: -0.14, hold_kwh_per_day: 33.6,
    after_day_c: Number((5 + 7 * Math.exp(-0.48)).toFixed(2)), after_three_days_c: Number((5 + 7 * Math.exp(-1.44)).toFixed(2)) });
  // The rooms a plan takes to stay well above the house three days into an unheated spell: one that hardly moves, and
  // one that settles by itself at 11 °C. A room a little slower than the house is not listed.
  assertEquals(view.steady_rooms, ["store", "cellar"]);
  // A house below where it settles needs no heating to stay there; no metered heating gives no kWh figure.
  assertEquals(houseRestView(stored({ latest: { hour: 482_000, house_c: 3, outdoor_c: 0, outdoor_day_c: null } }))!.now!.hold_kwh_per_day, 0);
  assertEquals(houseRestView(stored({ heater_c_per_kwh: null }))!.now!.hold_kwh_per_day, null);
  assertEquals([houseRestView(stored({ latest: null }))!.now, houseRestView(null), houseRestView({ version: 1 })], [null, null, null]);
});
