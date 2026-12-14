/**
 * SYNTHETIC rooms whose fits are pinned (room-rest-fit-unchanged.fixture.json). No household data.
 *
 * The room resting-temperature model's fit was made faster on 13 December 2026 without changing
 * what it computes (docs/energy-optimisation/room-rest-model.md, "A refit that runs out of CPU").
 * The pinned figures were written by the code before that change, commit 07b8918, and the test
 * beside this file holds the present code to them. They cover every path the change touched: the
 * delay search with one and with two heater columns, steps with doors, connected heaters, the sun
 * with unreported hours, weights by age and without, and the connected rooms' reference tables.
 *
 * Rewritten once since, on 14 December 2026, for a change to the Model tab's check and none to the
 * model: the check is given the connected rooms' measured temperatures (owner: a room model is
 * independent of the plan). Only heavy_view.check's `connected`, `model_c`, `forecast_error_c` and
 * `forecast_match` changed; every stored model and every other figure is as 07b8918 wrote it.
 *
 * Only a deliberate change to the model may rewrite them:
 *   deno run --no-check --sloppy-imports --allow-read --allow-write tests/room-rest-fit-unchanged.fixture.ts
 */
import { roomDoors } from "../supabase/functions/_shared/room-rest-model/door.ts";
import { fitRoomRest, ROOM_REST_HALF_LIFE_DAYS } from "../supabase/functions/_shared/room-rest-model/fit.ts";
import { hourlyRoomSeries } from "../supabase/functions/_shared/room-rest-model/hourly.ts";
import { storedRoomRestFit } from "../supabase/functions/_shared/room-rest-model/stored.ts";
import { SYNTHETIC_LOCATION, SYNTHETIC_ROOM, syntheticRoomRows } from "../supabase/functions/_shared/room-rest-model/synthetic-room.fixture.ts";
import { fitRoomRestHistory, roomRestViewFromFit } from "../supabase/functions/_shared/room-rest-model/view.ts";
import { syntheticHeavyRoomSeries } from "./room-rest-cpu.fixture.ts";

export const ROOM_REST_FIT_UNCHANGED_PATH = new URL("./room-rest-fit-unchanged.fixture.json", import.meta.url);

/** Each case's result, by name, as plain JSON. */
export function roomRestFitUnchangedCases(): Record<string, unknown> {
  const aged = { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS, location: SYNTHETIC_LOCATION, thermometers: [] };
  const heavy = syntheticHeavyRoomSeries(), heavyFit = fitRoomRestHistory(heavy, aged), view = roomRestViewFromFit(heavyFit, aged);
  // A room with a heat pump of its own, whose warming per kWh follows the outdoor temperature, and sun through its south wall.
  const heatPump = { ...SYNTHETIC_ROOM, days: 200, seed: 11, heater_c_per_kwh_per_outdoor_c: 0.03, sun: { wall: "south" as const, c_per_h_per_wm2: 0.002 } };
  // A slab-heated room: its heater runs in blocks and reaches the air through a delay; no location, every hour counting equally.
  const slab = { ...SYNTHETIC_ROOM, days: 150, seed: 5, lag_h: 3, heater_c_per_kwh: 0.5, control: { kind: "runs" as const, starts_h: Array.from({ length: 70 }, (_, i) => 20 + i * 50), hours: 7 } };
  const series = (room: typeof SYNTHETIC_ROOM) => hourlyRoomSeries(syntheticRoomRows(room), room.peers.map(peer => peer.key));
  const doors = roomDoors(heavyFit.series, heavyFit.series.peers, heavyFit.series.room_c.length, ROOM_REST_HALF_LIFE_DAYS * 24);
  return JSON.parse(JSON.stringify({
    heavy_stored: storedRoomRestFit(heavyFit),
    heavy_notes: { peers: heavyFit.peers, doors: heavyFit.door_notes, connected_heaters: heavyFit.connected_heaters, unmoving: heavyFit.unmoving, assumed_heating: heavyFit.assumed_heating },
    heavy_view: { hours: view.hours, numbers: view.numbers, now: view.now, check: view.check && { ...view.check, measured_c: undefined, heater_kw: undefined, breakdown: view.check.breakdown.length } },
    // The same history with every door that can be read given to the fit, and both connected heaters.
    heavy_with_doors: fitRoomRest(heavyFit.series, { ...aged, doors: doors.map(door => ({ peer: door.peer, state: door.state, open_share: door.split.open_share })),
      connected_heaters: [{ peer: heavyFit.series.peers[0], form: "runs" }, { peer: heavyFit.series.peers[1], form: "kwh" }] }),
    heat_pump_stored: storedRoomRestFit(fitRoomRestHistory(series(heatPump), { ...aged, heater_follows_outdoor: true })),
    slab_stored: storedRoomRestFit(fitRoomRestHistory(series(slab), { thermometers: [] })),
  }));
}

if (import.meta.main) {
  await Deno.writeTextFile(ROOM_REST_FIT_UNCHANGED_PATH, JSON.stringify({ about: "SYNTHETIC rooms; see room-rest-fit-unchanged.fixture.ts", cases: roomRestFitUnchangedCases() }) + "\n");
}
