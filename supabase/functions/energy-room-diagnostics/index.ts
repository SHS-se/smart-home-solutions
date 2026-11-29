import { createClient } from "https://esm.sh/@supabase/supabase-js@2.57.2";
import { readRoomDiagnostics, RoomDiagnosticRevisionChanged } from "../_shared/room-diagnostics.ts";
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
  let body: {home_id?: unknown; room_key?: unknown; view?: unknown; back_days?: unknown};
  try { body = await request.json(); } catch { return json({error: "invalid_body"}, 400); }
  if (!body || typeof body.home_id !== "string" || typeof body.room_key !== "string") return json({error: "invalid_body"}, 400);
  try {
    const service = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    // The resting-temperature model is its own request so that neither view
    // can delay or fail the other.
    if (body.view === "rest" || body.view === "rest-hours") {
      const started = performance.now();
      const back = body.view === "rest-hours" && Number.isSafeInteger(body.back_days) && (body.back_days as number) > 0
        ? Math.min(body.back_days as number, 1080) : 0;
      const result = await readRoomRestView(caller, service, body.home_id, body.room_key, body.view === "rest-hours", back);
      console.log("[ROOM-REST]", JSON.stringify({view: body.view, wall_ms: Math.round(performance.now() - started),
        ..."rest" in result ? {hours: result.rest.hours, peers: result.rest.peers.length, fitted: result.rest.model !== null} : {}}));
      return json(result);
    }
    return json(await readRoomDiagnostics(caller, service, body.home_id, body.room_key));
  } catch (error) {
    if (error instanceof RoomDiagnosticRevisionChanged) return json({error: "response_changed"}, 409);
    const message = error instanceof Error ? error.message : String(error);
    console.error("[ROOM-DIAGNOSTICS]", message);
    return json({error: message.startsWith("Room access:") ? "access_denied" : "diagnostics_unavailable"}, message.startsWith("Room access:") ? 403 : 503);
  }
});
