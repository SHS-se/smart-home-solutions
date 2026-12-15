/**
 * Keeps the stored fits of the room resting-temperature model current for
 * rooms nobody views. Woken by a planning capture that found a room due; it
 * answers at once and works after the reply, so planning never waits for it.
 *
 * One room per request: bring the room's stored hours up to date, and fit it
 * when it has no fit, its fit is 20 hours old (the daily refit) or earlier history changed. If
 * another room of the home is due, the next request is asked for, so rooms
 * follow one another and each has its own CPU allowance. When no room is left
 * to take, the request that finds that makes the home's own fit of how the
 * house as a whole cools, if it is due (house-fit.ts): one small piece of
 * work a day, in a request that has fitted no room. Internal: requires
 * ENERGY_PLANNING_SECRET. See docs/energy-optimisation/room-rest-model.md,
 * "Fast and efficient by requirement".
 */
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.57.2";
import { wakeRoomRestRefit } from "../_shared/room-rest-model/capture.ts";
import { refreshStoredHouseRest, releaseHouseRestRefit } from "../_shared/room-rest-model/house-fit.ts";
import { deferRoomRestRefit, refreshStoredRoomRest, type RoomRestRefitClaim } from "../_shared/room-rest-model/stored.ts";

declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void };

/** Requests one wake may lead to, one after another; a home's rooms and their unread history fit well inside it. */
const MAX_HOPS = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

Deno.serve(async request => {
  const json = (value: unknown, status = 200) => Response.json(value, { status });
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const secret = Deno.env.get("ENERGY_PLANNING_SECRET") ?? "", url = Deno.env.get("SUPABASE_URL") ?? "";
  if (!secret) return json({ error: "planner_not_configured" }, 503);
  if (request.headers.get("x-shs-planning-secret") !== secret) return json({ error: "unauthorized" }, 401);
  let body: { home_id?: unknown; hops?: unknown };
  try { body = await request.json(); } catch { return json({ error: "invalid_body" }, 400); }
  if (!body || typeof body.home_id !== "string" || !UUID.test(body.home_id)) return json({ error: "invalid_body" }, 400);
  const homeId = body.home_id, hops = typeof body.hops === "number" && Number.isInteger(body.hops) && body.hops >= 0 ? body.hops : 0;
  const service = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  EdgeRuntime.waitUntil((async () => {
    const started = performance.now();
    let claim: RoomRestRefitClaim | null = null, again = false;
    try {
      const claimed = await service.rpc("claim_energy_room_rest_refit", { p_home_id: homeId });
      if (claimed.error) throw new Error(`claim_energy_room_rest_refit: ${claimed.error.message}`);
      claim = claimed.data as RoomRestRefitClaim | null;
      if (!claim) {
        // No room to take: the home's own fit, when it is a day old. It never holds up or fails a room.
        try {
          const house = await refreshStoredHouseRest(service, homeId);
          if (house) console.log("[ROOM-REST-REFIT]", JSON.stringify({ ...house, wall_ms: Math.round(performance.now() - started), hops }));
        } catch (failure) {
          console.error("[ROOM-REST-REFIT]", JSON.stringify({ house: true, error: failure instanceof Error ? failure.message : String(failure) }));
          await releaseHouseRestRefit(service, homeId).catch(() => {});
        }
        return;
      }
      const report = await refreshStoredRoomRest(service, homeId, claim);
      again = claim.more || report.outcome === "reading";
      console.log("[ROOM-REST-REFIT]", JSON.stringify({ ...report, wall_ms: Math.round(performance.now() - started), hops }));
    } catch (failure) {
      console.error("[ROOM-REST-REFIT]", JSON.stringify({ room_key: claim?.room_key ?? null, error: failure instanceof Error ? failure.message : String(failure) }));
      // One room's failure does not hold up the home's other rooms; it is tried again later.
      if (claim) { again = claim.more; await deferRoomRestRefit(service, homeId, claim.room_key).catch(() => {}); }
    }
    // After the home's last room one more request is asked for: it finds no room and makes the home's own fit.
    if ((again || claim) && hops < MAX_HOPS) await wakeRoomRestRefit(url, secret, homeId, fetch, hops + 1);
  })());
  return json({ accepted: true }, 202);
});
