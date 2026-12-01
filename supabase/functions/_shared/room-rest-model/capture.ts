/**
 * Room resting-temperature model: the one read a planning capture makes, and
 * the wake it sends when a room is due for a refresh.
 *
 * Planning reads stored fits and never makes one. This module therefore
 * imports nothing that reads a room's history or fits it; that is stored.ts,
 * which only the Model tab's view and energy-room-rest-refit use
 * (tests/planner-component-boundaries.test.ts keeps it so).
 */
import { readStoredRoomRest, type StoredRoomRest } from "./planning.ts";
import type { SunLocation } from "./sun.ts";

/** What one planning capture reads: every stored fit of the home's planned rooms, in one statement. */
export interface RoomRestCapture {
  rooms: Map<string, StoredRoomRest>;
  /** Room names by key, as the owner gave them in the app, for notes about connected rooms. */
  names: Record<string, string>;
  location: SunLocation | null;
  /** A room of the home is due for a refresh; the caller wakes the refit and does not wait for it. */
  due: boolean;
  /** True when the stored fits could not be read; rooms are then planned on their measured electricity. */
  unavailable: boolean;
}

export const EMPTY_ROOM_REST_CAPTURE: RoomRestCapture = { rooms: new Map(), names: {}, location: null, due: false, unavailable: false };

/** Never throws: a failed read is an ordinary input to planning, reported by `unavailable`. */
export async function captureStoredRoomRest(db: { rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message: string } | null }> },
  homeId: string, customerId: string, roomKeys: readonly string[]): Promise<RoomRestCapture> {
  if (!roomKeys.length) return EMPTY_ROOM_REST_CAPTURE;
  try {
    const { data, error } = await db.rpc("capture_energy_room_rest_models", { p_home_id: homeId, p_customer_id: customerId, p_room_keys: [...new Set(roomKeys)].sort() });
    if (error) throw new Error(error.message);
    const value = data as { rooms?: unknown; names?: unknown; location?: { latitude?: unknown; longitude?: unknown } | null; due?: unknown } | null;
    const rooms = new Map<string, StoredRoomRest>();
    for (const row of Array.isArray(value?.rooms) ? value!.rooms : []) {
      const stored = readStoredRoomRest(row);
      if (stored) rooms.set(stored.room_key, stored);
    }
    const names: Record<string, string> = {};
    if (value?.names && typeof value.names === "object") {
      for (const [key, name] of Object.entries(value.names as Record<string, unknown>)) if (typeof name === "string" && name.trim()) names[key] = name;
    }
    const place = value?.location;
    const location = place && typeof place.latitude === "number" && Number.isFinite(place.latitude) && typeof place.longitude === "number" && Number.isFinite(place.longitude)
      ? { latitude: place.latitude, longitude: place.longitude } : null;
    return { rooms, names, location, due: value?.due === true, unavailable: false };
  } catch (failure) {
    console.error("[ROOM-REST] stored fits unavailable", failure instanceof Error ? failure.message : String(failure));
    return { ...EMPTY_ROOM_REST_CAPTURE, unavailable: true };
  }
}

/** Ask for the home's due rooms to be refreshed. The reply is immediate; the work is not waited for. */
export async function wakeRoomRestRefit(projectUrl: string, secret: string, homeId: string, fetcher: typeof fetch = fetch, hops = 0): Promise<void> {
  if (!projectUrl || !secret) return;
  try {
    const response = await fetcher(`${projectUrl}/functions/v1/energy-room-rest-refit`, { method: "POST",
      headers: { "content-type": "application/json", "x-shs-planning-secret": secret }, body: JSON.stringify({ home_id: homeId, hops }),
      signal: AbortSignal.timeout(10_000) });
    await response.body?.cancel();
  } catch (failure) {
    console.error("[ROOM-REST] refit not woken", failure instanceof Error ? failure.message : String(failure));
  }
}
