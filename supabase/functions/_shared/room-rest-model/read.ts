/**
 * Room resting-temperature model: bring one room's stored history up to date
 * and describe the room from it.
 *
 * It writes only the room's own hourly archive. It creates no learning job and
 * does not touch the accepted room models or planning. Missing readings are
 * ordinary input, and a failed sync still serves the stored history.
 */
import { readRoomRestHistory, RoomRestSyncError, SYNC_DAYS, syncRoomRestArchive, VIEW_SYNC_DAYS } from "./archive.ts";
import { ROOM_REST_HALF_LIFE_DAYS } from "./fit.ts";
import { roomRestHoursFromSeries, roomRestViewFromSeries, type RoomRestHours, type RoomRestSync, type RoomRestView } from "./view.ts";

export { roomRestRow } from "./archive.ts";

/** The other end of every app-owned connection that names this room. */
export function connectedRoomKeys(connections: unknown, roomKey: string): string[] {
  const peers = new Set<string>();
  for (const entry of Array.isArray(connections) ? connections : []) {
    const rooms = Array.isArray(entry) ? entry : (entry as { rooms?: unknown } | null)?.rooms;
    if (!Array.isArray(rooms) || rooms.length !== 2 || typeof rooms[0] !== "string" || typeof rooms[1] !== "string") continue;
    if (rooms[0] === roomKey && rooms[1] !== roomKey) peers.add(rooms[1]);
    else if (rooms[1] === roomKey && rooms[0] !== roomKey) peers.add(rooms[0]);
  }
  return [...peers].sort();
}

export type RoomRestRequest = "rest" | "rest-hours" | "rest-sync";

/** The caller RPC performs the same customer/staff authorization as the Model
 * tab. Service-only history is read only after it succeeds. */
export async function readRoomRestView(
  // deno-lint-ignore no-explicit-any
  caller: any,
  // deno-lint-ignore no-explicit-any
  service: any,
  homeId: string, roomKey: string, request: RoomRestRequest = "rest", nowMs = Date.now(),
): Promise<{ rest: RoomRestView } | { hours: RoomRestHours; sync: RoomRestSync } | { sync: RoomRestSync }> {
  const access = await caller.rpc("get_energy_room_response_evidence", { p_home_id: homeId, p_room_key: roomKey });
  if (access.error) throw new Error(`Room access: ${access.error.message}`);
  const { data: home, error } = await service.from("homes").select("customer_id").eq("id", homeId).single();
  if (error || !home) throw new Error("Room home unavailable");
  const graph = await service.rpc("read_energy_room_connections", { p_home_id: homeId });
  if (graph.error) throw new Error(`read_energy_room_connections: ${graph.error.message}`);
  const peers = connectedRoomKeys(graph.data?.connections, roomKey);
  // New or corrected days are added first. A view adds a few days at most and
  // answers; the browser asks for the rest with "rest-sync" while days remain.
  let sync: RoomRestSync;
  try {
    sync = await syncRoomRestArchive(service, homeId, home.customer_id, roomKey, peers, request === "rest-sync" ? SYNC_DAYS : VIEW_SYNC_DAYS, nowMs);
  } catch (failure) {
    console.error("[ROOM-REST] sync", failure instanceof Error ? failure.message : String(failure));
    sync = { reduced_days: 0, pending_days: 0, failed: true, step: failure instanceof RoomRestSyncError ? failure.step : "read" };
  }
  if (request === "rest-sync") return { sync };
  const { series, thermometers } = await readRoomRestHistory(service, homeId, roomKey, peers);
  // The sun's position needs the home's coordinates. Only the stored ones are
  // read: a view never geocodes, and without them the sun is not modelled.
  const place = request === "rest" ? await service.from("energy_home_locations").select("latitude,longitude").eq("home_id", homeId).maybeSingle() : null;
  const location = place?.data && Number.isFinite(place.data.latitude) && Number.isFinite(place.data.longitude)
    ? { latitude: place.data.latitude as number, longitude: place.data.longitude as number } : null;
  // The hourly history itself, for the owner's own analysis of the same data.
  if (request === "rest-hours") return { hours: roomRestHoursFromSeries(series, thermometers), sync };
  return { rest: { ...roomRestViewFromSeries(series, { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS, location, thermometers }), history: sync } };
}
