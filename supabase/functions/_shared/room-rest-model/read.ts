/**
 * Room resting-temperature model: bring one room's stored history up to date
 * and describe the room from it.
 *
 * It writes the room's own hourly archive and, with a view, the fit behind the
 * view, which is the fit planning reads (stored.ts). Missing readings are
 * ordinary input, and a failed sync still serves the stored history.
 */
import { readRoomRestHistory, RoomRestSyncError, SYNC_DAYS, syncRoomRestArchive, VIEW_SYNC_DAYS } from "./archive.ts";
import { ROOM_REST_HALF_LIFE_DAYS } from "./fit.ts";
import { connectedRoomKeys, roomHeatedByHeatPump, storedHomeLocation, storeRoomRestFit } from "./stored.ts";
import { fitRoomRestHistory, roomRestHoursFromSeries, roomRestViewFromFit, type RoomRestHours, type RoomRestSync, type RoomRestView } from "./view.ts";

export { roomRestRow } from "./archive.ts";
export { connectedRoomKeys } from "./stored.ts";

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
  // Only the view reads the connected rooms' heaters: it tries them as inputs to the room. The export
  // and the fit stored for planning are the room's own history, as before.
  const { series, thermometers, humidity_unread: humidityUnread } = await readRoomRestHistory(service, homeId, roomKey, peers, { connected_heaters: request === "rest" });
  // The hourly history itself, for the owner's own analysis of the same data.
  if (request === "rest-hours") return { hours: roomRestHoursFromSeries(series, thermometers), sync };
  // The sun's position needs the home's coordinates. Only the stored ones are
  // read: a view never geocodes, and without them the sun is not modelled.
  const [location, heatPump] = await Promise.all([storedHomeLocation(service, homeId), roomHeatedByHeatPump(service, homeId, roomKey)]);
  const options = { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS, location, thermometers, heater_follows_outdoor: heatPump };
  const started = performance.now(), fit = fitRoomRestHistory(series, options), fitMs = Math.round(performance.now() - started);
  // What the tab shows is what planning reads: the fit behind this view is stored
  // for planning. A view that cannot store it is still a view.
  try {
    await storeRoomRestFit(service, homeId, home.customer_id, roomKey, fit, { now_ms: nowMs, fit_ms: fitMs, checked: !sync.failed && sync.pending_days === 0 });
  } catch (failure) {
    console.error("[ROOM-REST] fit not stored", failure instanceof Error ? failure.message : String(failure));
  }
  return { rest: { ...roomRestViewFromFit(fit, options), history: sync, ...(humidityUnread ? { humidity_unread: true } : {}) } };
}
