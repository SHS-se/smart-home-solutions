// Every home and room below is SYNTHETIC, generated here; none is a measured household.
import { assert, assertEquals, assertRejects } from "@std/assert";
import { allRoomsSeries, allRoomsView, readAllRoomsView } from "./all-rooms.ts";
import { type RoomRestDay, seriesFromArchiveDays } from "./archive.ts";
import { ROOM_REST_HALF_LIFE_DAYS } from "./fit.ts";
import type { HouseRoomDays } from "./house-fit.ts";
import { roomRestViewFromSeries } from "./view.ts";

const START_DAY = Math.floor(Date.UTC(2025, 9, 1) / 86_400_000), DAYS = 110, HOURS = DAYS * 24, TO_HOUR = (START_DAY + DAYS) * 24;
function stream(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
}

/**
 * A loft with its own heater. Its doorway leads to a landing that follows the weather alone, and it also exchanges heat through the floor
 * with a study nobody connected it to. All are heated until the last ten days, when nothing is and the house
 * cools. `gap` takes a room's readings away from the newest days.
 */
function syntheticHome(gap?: { room: string; days: number }): HouseRoomDays[] {
  const next = stream(7), series: Record<string, number[]> = { loft: [], landing: [], study: [], outdoor: [], loftKw: [], studyKw: [] };
  const now = { loft: 19, landing: 18, study: 20 };
  let spell = 0;
  for (let t = 0; t < HOURS; t++) {
    if (t % 70 === 0) spell = (next() - 0.5) * 10;
    const outdoor = 2 + spell + 3 * Math.sin(2 * Math.PI * (t % 24) / 24), heated = t < HOURS - 240, sum = { loft: 0, landing: 0, study: 0, loftKw: 0, studyKw: 0 };
    const wanted = 20 + 2 * Math.sin(2 * Math.PI * t / 31);
    for (let step = 0; step < 10; step++) {
      const loftKw = heated && now.loft < 18.5 ? 1 : 0, studyKw = heated && now.study < wanted ? 2 : 0;
      for (const room of ["loft", "landing", "study"] as const) sum[room] += now[room] / 10;
      sum.loftKw += loftKw / 10; sum.studyKw += studyKw / 10;
      const loft = 0.03 * (outdoor - now.loft) + 0.02 * (now.landing - now.loft) + 0.06 * (now.study - now.loft) + 0.8 * loftKw;
      const landing = 0.06 * (outdoor + 8 - now.landing), study = 0.03 * (outdoor - now.study) + 0.6 * studyKw;
      now.loft += loft / 10; now.landing += landing / 10; now.study += study / 10;
    }
    series.outdoor.push(outdoor); series.loftKw.push(sum.loftKw); series.studyKw.push(sum.studyKw);
    for (const room of ["loft", "landing", "study"] as const) series[room].push(sum[room] + (next() - 0.5) * 0.05);
  }
  const day = (room: string, d: number, peers: string[]): RoomRestDay => {
    const hours = (name: string, missing = false) => Array.from({ length: 24 }, (_, h) => missing ? null : series[name][d * 24 + h]);
    const gone = (name: string) => gap?.room === name && d >= DAYS - gap.days;
    return { day: START_DAY + d, room_c: hours(room, gone(room)), outdoor_c: hours("outdoor"), heater_kw: hours(`${room}Kw`), undirected_kw: hours(`${room}Kw`), solar_w_m2: [],
      peer_c: Object.fromEntries(peers.map(peer => [peer, hours(peer, gone(peer))])) };
  };
  // The landing has no heater and so no stored days of its own: it is only the loft's connected room.
  return [{ room_key: "loft", days: Array.from({ length: DAYS }, (_, d) => day("loft", d, ["landing"])) }, { room_key: "study", days: Array.from({ length: DAYS }, (_, d) => day("study", d, [])) }];
}
const options = { location: null, heat_pumps: new Set<string>(), connected_heaters: [], to_hour: TO_HOUR };

/** The loft's own model as the Model tab makes it: its doorway room, and surroundings nothing measures. */
const ownView = (home: HouseRoomDays[]) => roomRestViewFromSeries(seriesFromArchiveDays(home[0].days, ["landing"]), { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS });
const unexplained = (view: { check: null | { breakdown: { background_c: number }[] } }) => view.check!.breakdown.reduce((sum, day) => sum + Math.abs(day.background_c), 0) / view.check!.breakdown.length;

Deno.test("a room warmed through the floor by a room nobody connected it to is explained by that room", () => {
  const home = syntheticHome(), trial = allRoomsView(home, "loft", options), own = ownView(home);
  assert(trial?.model && trial.check && own.check, "both models are made and checked");
  // Every measured room is a candidate, the one that is only stored as a connected room included; the room itself is not.
  assertEquals(trial.peers, ["landing", "study"]);
  const share = (room: string) => trial.model!.peers_per_h[trial.model!.peers.indexOf(room)];
  assert(Math.abs(share("study") - 0.06) < 0.015, `the study's exchange is found: ${share("study")}`);
  // Nothing is put down to a place at a steady temperature, and next to nothing is left unexplained.
  assertEquals(trial.model.unobserved_per_h, 0);
  assert(unexplained(trial) < 0.6, `little is left over: ${unexplained(trial)}`);
  assert(unexplained(own) > 2 * unexplained(trial), `the room's own model leaves more: ${unexplained(own)}`);
  // Judged on the same days, most of which no heating reaches; the room's own model learned a heated house.
  assertEquals([trial.check.start_hour, trial.check.measured_c.length], [own.check.start_hour, own.check.measured_c.length]);
  assert(trial.check.forecast_error_c! < 0.7 * own.check.forecast_error_c!, `${trial.check.forecast_error_c} against ${own.check.forecast_error_c}`);
});

Deno.test("the trial ends where it is asked to, and leaves out a room whose thermometer is missing on the days it is judged", () => {
  const home = syntheticHome(), earlier = allRoomsSeries(home, "loft", { ...options, to_hour: TO_HOUR - 30 });
  assertEquals(earlier!.start_hour + earlier!.room_c.length, TO_HOUR - 30);
  // Two of the fourteen days without the study: every forecast of those days would end for want of it.
  const gap = allRoomsView(syntheticHome({ room: "study", days: 2 }), "loft", options);
  assertEquals(gap?.peers, ["landing"]);
  assert(gap!.check!.forecast_hours > 300, "the days are still judged");
  // A heater the room's own model was given keeps its room.
  assertEquals(allRoomsSeries(syntheticHome({ room: "study", days: 2 }), "loft", { ...options, connected_heaters: [{ peer: "study", form: "kwh" }] })?.peers, ["landing", "study"]);
});

Deno.test("without enough history, or for a room with none, there is no trial and nothing throws", () => {
  const home = syntheticHome();
  assertEquals(allRoomsView(home, "cellar", options), null);
  assertEquals(allRoomsView([], "loft", options), null);
  assertEquals(allRoomsView(home.map(room => ({ ...room, days: room.days.slice(-10) })), "loft", options), null);
  assertEquals(allRoomsView(home, "loft", { ...options, to_hour: START_DAY * 24 }), null);
});

Deno.test("the request checks access first, reads stored days only and writes nothing", async () => {
  const home = syntheticHome(), calls: string[] = [];
  const iso = (day: number) => new Date(day * 86_400_000).toISOString().slice(0, 10);
  const service = { from: (table: string) => {
    const query: Record<string, unknown> = {}, filters: Record<string, unknown> = {};
    let columns = "";
    const rows = () => table === "energy_room_rest_models" ? home.map(room => ({ room_key: room.room_key, model: null })).filter(row => !filters.room_key || row.room_key === filters.room_key)
      : table === "energy_room_rest_days" ? home.find(room => room.room_key === filters.room_key)!.days.map(day => Object.fromEntries(columns.split(",").map(column => [column, column === "day" ? iso(day.day) : (day as unknown as Record<string, unknown>)[column] ?? null]))).reverse() : [];
    Object.assign(query, { select: (list: string) => { columns = list; calls.push(`${table}: ${list}`); return query; }, eq: (key: string, value: unknown) => { filters[key] = value; return query; },
      order: () => query, range: () => query, maybeSingle: () => Promise.resolve({ data: rows()[0] ?? null, error: null }),
      then: (done: (value: unknown) => unknown) => Promise.resolve({ data: rows(), error: null }).then(done) });
    return query;
  } };
  const allowed = { rpc: () => Promise.resolve({ error: null }) }, refused = { rpc: () => Promise.resolve({ error: { message: "no" } }) };
  await assertRejects(() => readAllRoomsView(refused, service, "home", "loft", TO_HOUR), Error, "Room access");
  assertEquals(calls, [], "nothing is read before access is known");
  const { all_rooms: view } = await readAllRoomsView(allowed, service, "home", "loft", TO_HOUR);
  assertEquals(view?.peers, ["landing", "study"]);
  // The stub has no way to write. Of another room only its thermometers are read.
  assert(calls.includes("energy_room_rest_days: day,room_c,peer_c,source,source_hour"));
  assertEquals(calls.filter(call => call.startsWith("energy_room_rest_days")).length, 2);
});
