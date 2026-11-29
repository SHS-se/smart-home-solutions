/**
 * Room resting-temperature model: read one room's history and describe it.
 *
 * Read-only. It writes nothing, creates no learning job and does not touch the
 * accepted room models or planning. Missing readings are ordinary input.
 */
import { readConnectedRoomPlanningRows } from "../device-model-learning/room.ts";
import { roomHeatingDirectionKnown } from "../planner/models/room/observation.ts";
import type { RoomRestRow } from "./hourly.ts";
import { roomRestHours, roomRestView, type RoomRestHours, type RoomRestView } from "./view.ts";

/** History read per request. The hourly archive that lifts this to the whole
 * retained history is the next stage; see docs/energy-optimisation/room-rest-model.md. */
export const ROOM_REST_HISTORY_DAYS = 90;
const HOUR_MS = 3_600_000;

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

/** Electricity counts as heating only when the meter and the heating direction are both known. */
export const roomRestRow = (row: { start_ms: number; duration_s?: number; room_c: number | null; outdoor_c: number | null;
  heat_w: number | null; cooling: boolean | null; operation_fact?: string; peer_c?: Record<string, number | null> }): RoomRestRow => ({
  start_ms: row.start_ms, duration_s: row.duration_s ?? 900, room_c: row.room_c, outdoor_c: row.outdoor_c,
  heat_w: typeof row.heat_w === "number" && Number.isFinite(row.heat_w) && row.heat_w >= 0 && roomHeatingDirectionKnown(row) ? row.heat_w : null,
  ...(row.peer_c ? { peer_c: row.peer_c } : {}),
});

/** The caller RPC performs the same customer/staff authorization as the Model
 * tab. Service-only history is read only after it succeeds. */
export async function readRoomRestView(
  // deno-lint-ignore no-explicit-any
  caller: any,
  // deno-lint-ignore no-explicit-any
  service: any,
  homeId: string, roomKey: string, hoursOnly = false, backDays = 0, nowMs = Date.now(),
): Promise<{ rest: RoomRestView } | { hours: RoomRestHours }> {
  const access = await caller.rpc("get_energy_room_response_evidence", { p_home_id: homeId, p_room_key: roomKey });
  if (access.error) throw new Error(`Room access: ${access.error.message}`);
  const { data: home, error } = await service.from("homes").select("customer_id").eq("id", homeId).single();
  if (error || !home) throw new Error("Room home unavailable");
  const graph = await service.rpc("read_energy_room_connections", { p_home_id: homeId });
  if (graph.error) throw new Error(`read_energy_room_connections: ${graph.error.message}`);
  const peers = connectedRoomKeys(graph.data?.connections, roomKey);
  // `backDays` moves the same-sized window into the past, so a whole history is
  // exported as several bounded requests instead of one unbounded read.
  const to = Math.floor(nowMs / HOUR_MS) * HOUR_MS - backDays * 24 * HOUR_MS, from = to - ROOM_REST_HISTORY_DAYS * 24 * HOUR_MS;
  const rows = await readConnectedRoomPlanningRows(service, homeId, home.customer_id, roomKey,
    new Date(from).toISOString(), new Date(to).toISOString(), peers);
  // The hourly history itself, for the owner's own analysis of the same data.
  if (hoursOnly) return { hours: roomRestHours(rows.map(roomRestRow), peers) };
  return { rest: roomRestView(rows.map(roomRestRow), peers) };
}
