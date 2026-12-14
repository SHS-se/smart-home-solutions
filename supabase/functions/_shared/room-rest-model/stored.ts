/**
 * Room resting-temperature model: the stored fit that planning reads.
 *
 * One row per room in `energy_room_rest_models`. It is written by the Model
 * tab's view, which stores the fit it shows, and by `energy-room-rest-refit`,
 * which keeps a room current that nobody views: one room per request, reading
 * only the room's stored hourly history. Planning reads the rows through
 * capture.ts and never fits; it may not import this module. See docs/energy-optimisation/room-rest-model.md, "Fast and efficient
 * by requirement" and "Switching planning to this model".
 */
import { readRoomRestHistory, SYNC_DAYS, syncRoomRestArchive, VIEW_SYNC_DAYS } from "./archive.ts";
import { ROOM_REST_HALF_LIFE_DAYS } from "./fit.ts";
import { connectedRoomReference, type ConnectedRoomReference } from "./connected.ts";
import { connectedHeaterReference } from "./connected-heater-plan.ts";
import { connectedHeaterAt } from "./fit.ts";
import { readRoomHeaters } from "./heaters.ts";
import type { RoomRestModel } from "./fit.ts";
import type { StoredRoomConnected, StoredRoomDoor } from "./planning.ts";
import type { SunLocation } from "./sun.ts";
import { fitRoomRestHistory, type RoomRestFit } from "./view.ts";

const HOUR_MS = 3_600_000, DAY_MS = 24 * HOUR_MS;
/** A room's fit is made again when it is this old. It is the daily refit, and deliberately short of 24 hours:
 * a refit ends a minute or more after the capture that woke it, so a home planned once a day, at the same
 * time each day, found every fit a few minutes short of a full day and refitted nothing. Owner, 14 December
 * 2026: about 20 hours. See docs/energy-optimisation/room-rest-model.md, "As built". */
export const ROOM_REST_REFIT_HOURS = 20;
/** After a failed or stalled refresh a room is left alone for this long. So is a room whose request never
 * came back: the claim itself records the attempt with this delay (`claim_energy_room_rest_refit`, which
 * states the same figure), and every refresh that ends normally clears it. */
export const ROOM_REST_RETRY_MINUTES = 30;

// deno-lint-ignore no-explicit-any
type Database = any;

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

/** The home's stored coordinates, for the sun's position. Never geocodes. */
export async function storedHomeLocation(service: Database, homeId: string): Promise<SunLocation | null> {
  const place = await service.from("energy_home_locations").select("latitude,longitude").eq("home_id", homeId).maybeSingle();
  return place?.data && Number.isFinite(place.data.latitude) && Number.isFinite(place.data.longitude)
    ? { latitude: place.data.latitude as number, longitude: place.data.longitude as number } : null;
}

/**
 * Whether the room's heater is a heat pump: every heater set up in the room is an inverter
 * load, the same definition the start-up model uses. Its warming per kWh is then learned by
 * outdoor temperature (fit.ts, `heater_follows_outdoor`). A room that also has another kind of
 * heater on its meter is not: its electricity is a mix. Never throws: a room whose heaters
 * cannot be read is fitted with one figure per kWh, as every room was before.
 */
export async function roomHeatedByHeatPump(service: Database, homeId: string, roomKey: string): Promise<boolean> {
  try {
    return (await readRoomHeaters(service, homeId)).get(roomKey)?.heat_pump === true;
  } catch (failure) {
    console.error("[ROOM-REST] heaters not read", failure instanceof Error ? failure.message : String(failure));
    return false;
  }
}

/** What is stored from a fit: the model and a reference table for each connected room it reads,
 * made from that room's temperatures in this room's own history. */
export function storedRoomRestFit(fit: RoomRestFit): { model: (RoomRestModel & { door?: StoredRoomDoor; connected?: StoredRoomConnected }) | null; peer_references: Record<string, ConnectedRoomReference | null>; through_hour: number | null } {
  const { series } = fit, references: Record<string, ConnectedRoomReference | null> = {};
  // The model without doors is always stored, and the door model beside it when a door is used: a plan
  // takes the door model while the doors' humidity is known and the other when it is not (planning.ts).
  const door: StoredRoomDoor | null = fit.door_model ? { model: fit.door_model, connections: fit.doors.map(entry => ({ peer: entry.peer, ...entry.split })) } : null;
  // The model given connected rooms' heaters is stored beside them too, with how each heater usually runs:
  // a plan takes it while that is known, and the model without them when it is not (planning.ts).
  const connected: StoredRoomConnected | null = fit.connected_model?.connected_heaters?.length ? { model: fit.connected_model,
    heaters: fit.connected_model.connected_heaters.map(({ peer, form }) => {
      const kw = series.peer_heater_kw?.[series.peers.indexOf(peer)];
      return { peer, form, running: kw ? connectedHeaterReference({ start_hour: series.start_hour, outdoor_c: series.outdoor_c,
        drive: Float64Array.from(kw, (_, t) => connectedHeaterAt(kw, form, t)) }) : null };
    }) } : null;
  const model = fit.model && (door || connected) ? { ...fit.model, ...(door ? { door } : {}), ...(connected ? { connected } : {}) } : fit.model;
  if (model) {
    model.peers.forEach((key, j) => {
      const column = series.peers.indexOf(key), shared = (other: RoomRestModel | undefined) => {
        const at = other ? other.peers.indexOf(key) : -1, rates = other?.doors?.find(entry => entry.peer === key);
        return at >= 0 && (other!.peers_per_h[at] > 0 || (!!rates && rates.open_per_h + rates.shut_per_h > 0));
      };
      // A connected room no stored model gives a share, with its door open or shut, changes nothing in a plan and needs no table.
      references[key] = column < 0 || !(model.peers_per_h[j] > 0 || shared(door?.model) || shared(connected?.model)) ? null
        : connectedRoomReference({ start_hour: series.start_hour, room_c: series.peer_c[column], outdoor_c: series.outdoor_c });
    });
  }
  return { model, peer_references: references, through_hour: series.room_c.length ? series.start_hour + series.room_c.length - 1 : null };
}

/** Store a fit for planning. `checked` also records that the room's history was current when it was made. */
export async function storeRoomRestFit(service: Database, homeId: string, customerId: string, roomKey: string, fit: RoomRestFit,
  options: { now_ms?: number; fit_ms?: number | null; checked?: boolean } = {}): Promise<{ bytes: number }> {
  const stored = storedRoomRestFit(fit), at = new Date(options.now_ms ?? Date.now()).toISOString();
  const row = { home_id: homeId, customer_id: customerId, room_key: roomKey, model: stored.model, peer_references: stored.peer_references,
    through_hour: stored.through_hour, fitted_at: at, fit_ms: options.fit_ms ?? null,
    ...(options.checked ? { checked_at: at, backlog: null, retry_after: null } : {}) };
  const { error } = await service.from("energy_room_rest_models").upsert(row, { onConflict: "home_id,room_key" });
  if (error) throw new Error(`energy_room_rest_models: ${error.message}`);
  return { bytes: JSON.stringify(stored.model).length + JSON.stringify(stored.peer_references).length };
}

export interface RoomRestRefitClaim {
  room_key: string;
  customer_id: string;
  fitted_at: string | null;
  /** Days of history still to be read when the room was last left unfinished; null when it was finished. */
  backlog: number | null;
  /** Another room of the home is also due. */
  more: boolean;
}

export interface RoomRestRefitReport {
  room_key: string;
  /** `reading`: a large piece of history was read and the room is taken again; `current`: nothing to do;
   * `fitted`: a new fit was stored; `stalled`: the history is not getting shorter and the room is left for a while. */
  outcome: "reading" | "current" | "fitted" | "stalled";
  reduced_days: number;
  pending_days: number;
  hours?: number;
  fitted?: boolean;
  peers?: number;
  fit_ms?: number;
  stored_bytes?: number;
}

/**
 * Bring one claimed room up to date. Reads the room's stored hours only; raw
 * observations are read by the archive's own bounded sync, and only for days
 * that are new or corrected. A request that had to read a large piece of
 * history does not also fit: the room stays due and the next request fits it.
 *
 * The claim has already put the room off for ROOM_REST_RETRY_MINUTES, in case
 * this request is killed and can say nothing. Every way out of here that is
 * not a failure therefore writes `retry_after`: null, or the delay of a stall.
 */
export async function refreshStoredRoomRest(service: Database, homeId: string, claim: RoomRestRefitClaim, nowMs = Date.now(),
  read?: Parameters<typeof syncRoomRestArchive>[7]): Promise<RoomRestRefitReport> {
  const roomKey = claim.room_key, customerId = claim.customer_id;
  const graph = await service.rpc("read_energy_room_connections", { p_home_id: homeId });
  if (graph.error) throw new Error(`read_energy_room_connections: ${graph.error.message}`);
  const peers = connectedRoomKeys(graph.data?.connections, roomKey);
  const detail: { oldest_day?: number } = {};
  const sync = await syncRoomRestArchive(service, homeId, customerId, roomKey, peers, SYNC_DAYS, nowMs, read, detail);
  const update = async (values: Record<string, unknown>) => {
    const { error } = await service.from("energy_room_rest_models").update({ ...values, claimed_until: null }).eq("home_id", homeId).eq("room_key", roomKey);
    if (error) throw new Error(`energy_room_rest_models: ${error.message}`);
  };
  const base = { room_key: roomKey, reduced_days: sync.reduced_days, pending_days: sync.pending_days };
  // After one unfinished request with nothing left to read, the fit is made whatever this request read.
  if (sync.pending_days > 0 || (sync.reduced_days > VIEW_SYNC_DAYS && claim.backlog !== 0)) {
    const stalled = claim.backlog !== null && sync.pending_days > 0 && sync.pending_days >= claim.backlog;
    // A room that is getting through its history is taken again at once: the delay its claim recorded is cleared.
    await update({ backlog: sync.pending_days, retry_after: stalled ? new Date(nowMs + ROOM_REST_RETRY_MINUTES * 60_000).toISOString() : null });
    return { ...base, outcome: stalled ? "stalled" : "reading" };
  }
  const fittedAt = claim.fitted_at ? Date.parse(claim.fitted_at) : NaN, today = Math.floor(nowMs / DAY_MS);
  const due = !Number.isFinite(fittedAt) || nowMs - fittedAt >= ROOM_REST_REFIT_HOURS * HOUR_MS || claim.backlog !== null ||
    (detail.oldest_day !== undefined && detail.oldest_day < today - 1);
  if (!due) {
    await update({ checked_at: new Date(nowMs).toISOString(), backlog: null, retry_after: null });
    return { ...base, outcome: "current" };
  }
  // With the connected rooms' heaters: the stored fit is the one planning reads, whoever made it.
  const [{ series, thermometers }, location, heatPump] = await Promise.all([readRoomRestHistory(service, homeId, roomKey, peers, { connected_heaters: true }), storedHomeLocation(service, homeId),
    roomHeatedByHeatPump(service, homeId, roomKey)]);
  const started = performance.now();
  const fit = fitRoomRestHistory(series, { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS, location, thermometers, heater_follows_outdoor: heatPump });
  const fitMs = Math.round(performance.now() - started);
  const { bytes } = await storeRoomRestFit(service, homeId, customerId, roomKey, fit, { now_ms: nowMs, fit_ms: fitMs, checked: true });
  await update({});
  return { ...base, outcome: "fitted", hours: fit.series.room_c.length, fitted: fit.model !== null, peers: fit.peers.length, fit_ms: fitMs, stored_bytes: bytes };
}

/** Leave a room alone for a while after its refresh failed; the lease is released so the home's other rooms continue. */
export async function deferRoomRestRefit(service: Database, homeId: string, roomKey: string, nowMs = Date.now()): Promise<void> {
  await service.from("energy_room_rest_models").update({ claimed_until: null, retry_after: new Date(nowMs + ROOM_REST_RETRY_MINUTES * 60_000).toISOString() })
    .eq("home_id", homeId).eq("room_key", roomKey);
}
