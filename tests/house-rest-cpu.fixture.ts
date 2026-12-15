/**
 * An independently SYNTHETIC home for the CPU check of the house's own fit
 * (supabase/functions/_shared/room-rest-model/house-fit.ts). No household data.
 *
 * One piece of hosted work, in its own cold process: the last 120 stored days of
 * fifteen rooms, as the database returns them (twelve rooms with a metered heater
 * and stored days of their own, each naming two connected rooms; three rooms that
 * are only stored as connected rooms), are parsed, reduced to the mean of the
 * rooms and all metered heating, and fitted; then each room's own pace is fitted.
 * Only the generation of the synthetic input is untimed.
 */
import { assert, assertEquals } from "@std/assert";
import type { RoomRestDay } from "../supabase/functions/_shared/room-rest-model/archive.ts";
import { readStoredHouseRest } from "../supabase/functions/_shared/room-rest-model/house.ts";
import { fitHouseRest, HOUSE_REST_DAYS, houseHourlySeries } from "../supabase/functions/_shared/room-rest-model/house-fit.ts";

const HEATED = 12, UNHEATED = 3, DAYS = HOUSE_REST_DAYS + 1, START_DAY = Math.floor(Date.UTC(2026, 7, 20) / 86_400_000);
const heatedKey = (i: number) => `heated-${String(i + 1).padStart(2, "0")}`, unheatedKey = (i: number) => `unheated-${i + 1}`;

/** The rows of `energy_room_rest_days` one statement per room returns, by room. */
export type HouseRestCpuFixture = { room_key: string; rows: (Omit<RoomRestDay, "day" | "solar_w_m2"> & { day: string })[] }[];

export function houseRestFitCpuInput(): Uint8Array<ArrayBuffer> {
  let state = 20261215;
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
  const hours = DAYS * 24, outdoor = new Float64Array(hours), air = new Float64Array(hours), kw = new Float64Array(hours), steady = new Float64Array(hours);
  let temperature = 19, spell = 0;
  for (let t = 0; t < hours; t++) {
    if (t % 72 === 0) spell = (next() - 0.5) * 10;
    outdoor[t] = 9 - 8 * t / hours + spell + 3 * Math.sin(2 * Math.PI * (t % 24) / 24) + (next() - 0.5);
    // Heated to about 20 °C until the last twelve days, in which nothing is heated and the house cools.
    for (let step = 0; step < 10; step++) {
      const power = t < hours - 288 && temperature < 20 ? 6 + 6 * next() : 0;
      air[t] += temperature / 10; kw[t] += power / 10;
      temperature += (0.025 * (outdoor[t] - temperature) + 0.15 * power) / 10;
    }
    steady[t] = 24 + 0.5 * Math.sin(t / 60) + (next() - 0.5) * 0.1;
  }
  const round = (value: number, digits: number) => Number(value.toFixed(digits));
  const reading = (room: string, offset: number, t: number): number | null => next() < 0.01 ? null : round((room === unheatedKey(2) ? steady[t] : air[t] + offset) + (next() - 0.5) * 0.1, 2);
  const fixture: HouseRestCpuFixture = Array.from({ length: HEATED }, (_, i) => {
    const peers = [unheatedKey(i % UNHEATED), heatedKey((i + 1) % HEATED)];
    return { room_key: heatedKey(i), rows: Array.from({ length: DAYS }, (_, d) => {
      const each = <T>(value: (t: number) => T) => Array.from({ length: 24 }, (_, h) => value(d * 24 + h));
      return { day: new Date((START_DAY + d) * 86_400_000).toISOString().slice(0, 10), room_c: each(t => reading(heatedKey(i), (i - 6) * 0.3, t)), outdoor_c: each(t => round(outdoor[t], 2)),
        heater_kw: each(t => next() < 0.005 ? null : round(kw[t] / HEATED * (0.5 + (i % 3) * 0.5), 3)), undirected_kw: each(() => null),
        peer_c: Object.fromEntries(peers.map((peer, j) => [peer, each(t => reading(peer, j ? (((i + 1) % HEATED) - 6) * 0.3 : -1.5, t))])) };
    }) };
  });
  return new TextEncoder().encode(JSON.stringify(fixture));
}

/** What the home's request computes once its rooms' days are read (house-fit.ts, `refreshStoredHouseRest`). */
export function runHouseRestFitCpu(fixture: HouseRestCpuFixture) {
  const rooms = fixture.map(room => ({ room_key: room.room_key, days: room.rows.map((row): RoomRestDay => ({ ...row, solar_w_m2: [], day: Math.floor(Date.parse(`${row.day}T00:00:00Z`) / 86_400_000) })) }));
  const hourly = houseHourlySeries(rooms, 59.3), model = fitHouseRest(hourly);
  return { rooms: hourly.rooms.length, heated_rooms: hourly.heated_rooms.length, days: rooms.reduce((sum, room) => sum + room.days.length, 0), model, stored_bytes: JSON.stringify(model).length };
}

export function checkHouseRestFitCpu(result: ReturnType<typeof runHouseRestFitCpu>, readBytes?: number) {
  assertEquals([result.rooms, result.heated_rooms, result.days], [HEATED + UNHEATED, HEATED, HEATED * DAYS]);
  const model = result.model;
  assert(model && readStoredHouseRest(model), "the home has a fit a plan can read");
  assert(model.return_per_h > 0.01 && model.return_per_h < 0.04, `the house's pace: ${model.return_per_h}`);
  const curves = model.room_curves ?? {}, steady = curves[unheatedKey(2)];
  assertEquals(Object.keys(curves).length, HEATED + UNHEATED, "every room has its own curve");
  // The room kept at about 24 °C by something that is not metered settles there by itself; its thermometer's
  // noise makes it look quick, which is why its pace alone would not have kept it.
  assert(steady.return_per_h > model.return_per_h && steady.constant_c_per_h! / steady.return_per_h > 18,
    `the room that holds its temperature settles far above the house: ${steady.constant_c_per_h! / steady.return_per_h}`);
  assert(result.stored_bytes < 2_000, `the stored fit stays under 2 kB: ${result.stored_bytes}`);
  return { rooms: result.rooms, room_days: result.days, hours: model.fit.hours, stored_bytes: result.stored_bytes, ...(readBytes === undefined ? {} : { read_bytes: readBytes }) };
}
