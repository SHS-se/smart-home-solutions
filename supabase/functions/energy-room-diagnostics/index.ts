import { createClient } from "https://esm.sh/@supabase/supabase-js@2.57.2";
import { readAllRoomsView } from "../_shared/room-rest-model/all-rooms.ts";
import { readHouseRestView } from "../_shared/room-rest-model/house-fit.ts";
import { readRoomRestView } from "../_shared/room-rest-model/read.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};
Deno.serve(async request => {
  const json = (value: unknown, status = 200) => Response.json(value, {status, headers: cors});
  if (request.method === "OPTIONS") return new Response(null, {headers: cors});
  if (request.method !== "POST") return json({error: "method_not_allowed"}, 405);
  const authorization = request.headers.get("authorization");
  if (!authorization) return json({error: "unauthorized"}, 401);
  const url = Deno.env.get("SUPABASE_URL")!;
  const caller = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {global: {headers: {Authorization: authorization}}});
  const {data: auth, error: authError} = await caller.auth.getUser();
  if (authError || !auth.user) return json({error: "unauthorized"}, 401);
  let body: {home_id?: unknown; room_key?: unknown; view?: unknown; to_hour?: unknown};
  try { body = await request.json(); } catch { return json({error: "invalid_body"}, 400); }
  if (!body || typeof body.home_id !== "string" || typeof body.room_key !== "string") return json({error: "invalid_body"}, 400);
  try {
    const service = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    // The room resting-temperature model is the only room model; the earlier
    // learner's run charts and their request were removed on 1 December 2026.
    // The home's stored fit of how the house as a whole cools: one row, nothing fitted and no history read.
    if (body.view === "house") return json(await readHouseRestView(caller, service, body.home_id, body.room_key));
    // The all-rooms model on trial, judged on the days before `to_hour` as the room's own view is. Nothing is stored and no plan reads it.
    if (body.view === "all-rooms") {
      if (typeof body.to_hour !== "number" || !Number.isSafeInteger(body.to_hour) || body.to_hour <= 0) return json({error: "invalid_body"}, 400);
      const started = performance.now(), result = await readAllRoomsView(caller, service, body.home_id, body.room_key, body.to_hour);
      console.log("[ROOM-REST]", JSON.stringify({view: body.view, wall_ms: Math.round(performance.now() - started), peers: result.all_rooms?.peers.length ?? 0, fitted: result.all_rooms !== null}));
      return json(result);
    }
    if (body.view !== "rest" && body.view !== "rest-hours" && body.view !== "rest-sync") return json({error: "invalid_body"}, 400);
    const started = performance.now();
    const result = await readRoomRestView(caller, service, body.home_id, body.room_key, body.view);
    console.log("[ROOM-REST]", JSON.stringify({view: body.view, wall_ms: Math.round(performance.now() - started),
      ..."rest" in result ? {hours: result.rest.hours, peers: result.rest.peers.length, fitted: result.rest.model !== null, history: result.rest.history}
        : {history: result.sync}}));
    return json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[ROOM-DIAGNOSTICS]", message);
    return json({error: message.startsWith("Room access:") ? "access_denied" : "diagnostics_unavailable"}, message.startsWith("Room access:") ? 403 : 503);
  }
});
