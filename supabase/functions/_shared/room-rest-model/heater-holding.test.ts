/** What a connected heater counts for while its own room is in Off mode. Synthetic rooms only. */
import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { connectedHeaterReference } from "./connected-heater-plan.ts";
import type { RoomRestModel } from "./fit.ts";
import { holdingPowerKw, simulateRoomRest } from "./forecast.ts";
import { addConnectedHolding, roomRestHeaterHolding, roomRestPlanForcing, roomRestPlanWeather, type RoomRestPlanHeater } from "./planning.ts";

const QUARTER = 900_000, START = Date.UTC(2026, 0, 12), COUNT = 288;
const STARTS = Array.from({ length: COUNT }, (_, i) => START + i * QUARTER);

/** A living room with a 1.5 kW heat pump: it rests at 10 °C in 0 °C weather and loses a tenth of its gap to rest per hour. */
const living = (overrides: Partial<RoomRestModel> = {}, lagH = 0): RoomRestModel => {
  const model: RoomRestModel = { version: 2, peers: [], constant_c_per_h: 1, outdoor_per_h: 0.06, peers_per_h: [], unobserved_per_h: 0.04, sun: null, return_per_h: 0,
    heater: { c_per_kwh: 1.6, lag_h: lagH, standard_error_c_per_kwh: null, measured_share: 1, heated_hours: 400, measured_kwh: 300, default_c_per_kwh: 1, rated_kw: 1.5 },
    fit: { from_hour: 480_000, to_hour: 489_000, hours: 8_800, downweighted_hours: 0, residual_c_per_h: 0.1, r2: 0.6 }, ...overrides };
  return { ...model, return_per_h: model.outdoor_per_h + model.unobserved_per_h + model.peers_per_h.reduce((sum, share) => sum + share, 0) };
};
/** The kitchen beside it: warmed 0.5 °C per hour while that heat pump runs, and by a bathroom's heater per kWh. */
const kitchen = (): RoomRestModel => ({ ...living({ peers: ["living", "bath"], peers_per_h: [0.05, 0] }),
  connected_heaters: [{ peer: "living", form: "runs", c_per_h_running: 0.5 }, { peer: "bath", form: "kwh", c_per_kwh: 0.3 }] });

const weatherAt = (outdoor: number | ((i: number) => number | null)) => roomRestPlanWeather({ starts_ms: STARTS, now_ms: START,
  outdoor_c: STARTS.map((_, i) => typeof outdoor === "number" ? outdoor : outdoor(i)) });
const holding = (model: RoomRestModel, outdoorC: number, roomC: number | null, targetC: number | ((i: number) => number | null), ratedKw = 1.5) => {
  const weather = weatherAt(outdoorC), forcing = roomRestPlanForcing({ model, peer_references: {} }, weather, {});
  return roomRestHeaterHolding(model, forcing, weather, { room_c: roomC, target_c: STARTS.map((_, i) => typeof targetC === "number" ? targetC : targetC(i)), capability_kw: STARTS.map(() => ratedKw) });
};

Deno.test("a heater's room at its minimum needs the power that holds it there, and one above it needs nothing until it has cooled to it", () => {
  const model = living(), hold = holdingPowerKw(model, 12, 0, [])!;
  // Rest is 10 °C, so holding 12 °C takes (12 − 10) × 0.10 ÷ 1.6 kW: a part of the heat pump's 1.5 kW.
  assertAlmostEquals(hold, 0.125, 1e-12);
  const at = holding(model, 0, 12, 12)!;
  assertEquals(at.length, COUNT);
  for (const kw of at) assertAlmostEquals(kw, hold, 1e-9);
  // Stepping the room's own equation with that power keeps it at 12 °C.
  const kept = simulateRoomRest(model, { temperature_c: 12, delayed_kw: 0 }, at.map(kw => ({ outdoor_c: 0, peer_c: [], heater_kw: kw })), 0.25);
  for (const value of kept) assertAlmostEquals(value, 12, 1e-9);

  // From 18 °C the room cools towards its rest: nothing while it is above 12 °C, then never more than holding.
  const above = holding(model, 0, 18, 12)!, first = above.findIndex(kw => kw > 0);
  // (18 − 10) e^{−0.1 t} = 2 at t = ln 4 ÷ 0.1 = 13.9 hours: the 56th quarter.
  assertEquals(first, 55);
  assert(above.slice(0, first).every(kw => kw === 0));
  assert(above.slice(first).every(kw => kw > 0 && kw <= hold + 1e-12));
  assertAlmostEquals(above[COUNT - 1], hold, 1e-9);
  // A room that rests above its minimum never needs its heater.
  assertEquals(holding(model, 0, 18, 9), Array(COUNT).fill(0));
  assertEquals(holding(model, 0, 9.5, 9), Array(COUNT).fill(0));
});

Deno.test("a room below its minimum is not counted for the surge that warms it up, and never for more than its rated power", () => {
  const model = living(), hold = holdingPowerKw(model, 12, 0, [])!;
  // At 6 °C the heat pump runs flat out for hours to reach 12 °C. A neighbour is counted the holding power only, from the start.
  const cold = holding(model, 0, 6, 12)!;
  for (const kw of cold) assertAlmostEquals(kw, hold, 1e-9);
  // In −30 °C weather holding 12 °C takes more than the heat pump has: its rated power and no more.
  assert(holdingPowerKw(model, 12, -30, [])! > 0.7);
  const weak = holding(model, -30, 12, 12, 0.7)!;
  for (const kw of weak) assertAlmostEquals(kw, 0.7, 1e-12);
  // A room that may not be heated in some quarters (the summer lockout) counts for nothing there, and holds again after.
  const weather = weatherAt(0), forcing = roomRestPlanForcing({ model, peer_references: {} }, weather, {});
  const locked = roomRestHeaterHolding(model, forcing, weather, { room_c: 12, target_c: STARTS.map(() => 12), capability_kw: STARTS.map((_, i) => i < 96 ? 0 : 1.5) })!;
  assertEquals(locked.slice(0, 96), Array(96).fill(0));
  assert(locked.slice(96).every(kw => kw > 0 && kw <= hold + 1e-12));
  // The delay of a floor slab changes nothing: holding is a steady quantity.
  assertEquals(holding(living({}, 3), 0, 6, 12), cold);
  // The target of each quarter is the room's own: a day at 12 °C, then 14 °C, then no target at all.
  const stepped = holding(model, 0, 12, i => i < 96 ? 12 : i < 192 ? 14 : null)!;
  assertAlmostEquals(stepped[95], hold, 1e-9);
  assertAlmostEquals(stepped[191], holdingPowerKw(model, 14, 0, [])!, 1e-9);
  assert(stepped[96] <= holdingPowerKw(model, 14, 0, [])! + 1e-12);
  assertEquals(stepped.slice(192), Array(96).fill(0));
});

Deno.test("what cannot be worked out is null, never a guess and never a throw", () => {
  const model = living(), weather = weatherAt(0), forcing = roomRestPlanForcing({ model, peer_references: {} }, weather, {});
  const input = { room_c: 12 as number | null, target_c: STARTS.map(() => 12), capability_kw: STARTS.map(() => 1.5) };
  assert(roomRestHeaterHolding(model, forcing, weather, input));
  // No present reading; no heater; a connected room about which nothing is known; no outdoor temperature at all.
  assertEquals(roomRestHeaterHolding(model, forcing, weather, { ...input, room_c: null }), null);
  assertEquals(roomRestHeaterHolding({ ...model, heater: null }, forcing, weather, input), null);
  assertEquals(roomRestHeaterHolding(model, { ...forcing, unknown_peers: ["hall"] }, weather, input), null);
  const blind = weatherAt(() => null);
  assertEquals(roomRestHeaterHolding(model, roomRestPlanForcing({ model, peer_references: {} }, blind, {}), blind, input), null);
  // A room with no measurable return, or a heater with no effect, has no holding power.
  const sealed = living({ outdoor_per_h: 0, unobserved_per_h: 0, constant_c_per_h: 0 });
  assertEquals(roomRestHeaterHolding(sealed, roomRestPlanForcing({ model: sealed, peer_references: {} }, weather, {}), weather, { ...input, room_c: 6 }), null);
  const inert = { ...model, heater: { ...model.heater!, c_per_kwh: 0 } };
  assertEquals(roomRestHeaterHolding(inert, forcing, weather, { ...input, room_c: 6 }), null);
  // Figures that are not numbers.
  assertEquals(roomRestHeaterHolding(model, { ...forcing, given_c_per_h: forcing.given_c_per_h.map(() => NaN) }, weather, { ...input, room_c: 6 }), null);
  // A gap in the outdoor forecast is filled from the quarter before it and fails nothing.
  const gappy = weatherAt(i => i >= 40 && i < 60 ? null : 0);
  assertEquals(roomRestHeaterHolding(model, roomRestPlanForcing({ model, peer_references: {} }, gappy, {}), gappy, input), roomRestHeaterHolding(model, forcing, weather, input));
});

Deno.test("the room beside it is given the heater's rate for that share in Off quarters, and exactly what it was given everywhere else", () => {
  const model = kitchen(), weather = weatherAt(0), now = { living: 12, bath: 12 };
  const hours = 60 * 24, start = START / 3_600_000 - hours, outdoor = Float64Array.from({ length: hours }, (_, t) => 3 * Math.sin(t / 97));
  // Both heaters as they ran while the house was heated: the heat pump most of the day, the bathroom's heater at 0.4 kW.
  const running = connectedHeaterReference({ start_hour: start, outdoor_c: outdoor, drive: Float64Array.from({ length: hours }, (_, t) => (start + t) % 24 < 4 ? 0 : 1) })!;
  const steady = connectedHeaterReference({ start_hour: start, outdoor_c: outdoor, drive: Float64Array.from({ length: hours }, () => 0.4) })!;
  const heaters: RoomRestPlanHeater[] = [{ peer: "living", form: "runs", rate: 0.5, running }, { peer: "bath", form: "kwh", rate: 0.3, running: steady }];
  const stored = { model, peer_references: { living: null, bath: null }, heaters };
  // Off through the first two days of three, for both heaters' rooms.
  const off = STARTS.map((_, i) => i < 192), peerOff = { living: off, bath: off };
  const usual = roomRestPlanForcing(stored, weather, now), zeroed = roomRestPlanForcing(stored, weather, now, peerOff), bare = roomRestPlanForcing({ ...stored, heaters: [] }, weather, now);
  assert(usual.given_c_per_h[48] > 0.55, "at home both heaters warm the kitchen as they usually run");
  assertEquals(zeroed.given_c_per_h.slice(0, 192), bare.given_c_per_h.slice(0, 192));

  // The living room needs a twelfth of its heat pump to hold 12 °C; the bathroom's heater needs 0.2 kW.
  const livingKw = holding(living(), 0, 12, 12)!, bathKw = STARTS.map(() => 0.2);
  const needs: Record<string, { holding_kw: number[] | null; rated_kw: number | null }> = { living: { holding_kw: livingKw, rated_kw: 1.5 }, bath: { holding_kw: bathKw, rated_kw: 0.6 } };
  const given = [...zeroed.given_c_per_h];
  assertEquals(addConnectedHolding(given, heaters, peerOff, key => needs[key]), []);
  for (let i = 0; i < 192; i++) assertAlmostEquals(given[i] - bare.given_c_per_h[i], 0.5 * 0.125 / 1.5 + 0.3 * 0.2, 1e-9);
  // Far less than counting on the heat pump as it usually runs, and more than nothing.
  assert(given[48] < 0.25 * usual.given_c_per_h[48] && given[48] > bare.given_c_per_h[48]);
  // Outside the Off quarters: the same numbers as a plan with no room in Off mode, exactly.
  assertEquals(given.slice(192), usual.given_c_per_h.slice(192));
  assertEquals([zeroed.boundary_c!.slice(192), zeroed.model], [usual.boundary_c!.slice(192), usual.model]);
  // With no room in Off mode nothing is added at all.
  const untouched = [...usual.given_c_per_h];
  assertEquals(addConnectedHolding(untouched, heaters, {}, key => needs[key]), []);
  assertEquals(untouched, usual.given_c_per_h);

  // A heater counted while it runs never counts for more than running all the time, whatever power is asked of it.
  const flat = [...zeroed.given_c_per_h];
  addConnectedHolding(flat, heaters.slice(0, 1), peerOff, () => ({ holding_kw: STARTS.map(() => 9), rated_kw: 1.5 }));
  for (let i = 0; i < 192; i++) assertAlmostEquals(flat[i] - bare.given_c_per_h[i], 0.5, 1e-12);

  // A need that is not known leaves that heater at nothing and names its room; the other heater still counts.
  const partly = [...zeroed.given_c_per_h];
  assertEquals(addConnectedHolding(partly, heaters, peerOff, key => key === "bath" ? needs.bath : null), ["living"]);
  for (let i = 0; i < 192; i++) assertAlmostEquals(partly[i] - bare.given_c_per_h[i], 0.3 * 0.2, 1e-12);
  const none = [...zeroed.given_c_per_h];
  assertEquals(addConnectedHolding(none, heaters, peerOff, key => key === "living" ? { holding_kw: null, rated_kw: 1.5 } : { holding_kw: bathKw, rated_kw: null }), ["living"]);
  // A share needs the rated power; a heater counted per kWh does not.
  assertEquals(addConnectedHolding([...zeroed.given_c_per_h], heaters, peerOff, key => ({ ...needs[key], rated_kw: null })), ["living"]);
  assertEquals(partly.slice(192), usual.given_c_per_h.slice(192));
});
