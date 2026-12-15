/**
 * Room resting-temperature model: the one read a planning capture makes, and
 * the wake it sends when a room is due for a refresh.
 *
 * Planning reads stored fits and never makes one. This module therefore
 * imports nothing that reads a room's history or fits it; that is stored.ts,
 * which only the Model tab's view and energy-room-rest-refit use
 * (tests/planner-component-boundaries.test.ts keeps it so).
 */
import { type HouseRestModel, readStoredHouseRest } from "./house.ts";
import { readStoredRoomRest, type RoomHumidityNow, type StoredRoomRest } from "./planning.ts";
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
  /** Each room's newest known humidity, read only when a planned room uses a door. Absent or empty when
   * none does or it could not be read; a room that uses a door is then planned from its model without doors. */
  humidity?: Map<string, RoomHumidityNow>;
  /** The home's stored fit of how the house as a whole cools (house.ts), read in the same statement. Absent or
   * null when the home has none yet or it is not sound: connected rooms are then forecast as they were without it. */
  house?: HouseRestModel | null;
}

export const EMPTY_ROOM_REST_CAPTURE: RoomRestCapture = { rooms: new Map(), names: {}, location: null, due: false, unavailable: false };

/** The newest hour with a reading in the last two days' stored humidity, by room. */
export function newestRoomHumidity(rows: unknown): Map<string, RoomHumidityNow> {
  const newest = new Map<string, RoomHumidityNow>();
  for (const row of Array.isArray(rows) ? rows : []) {
    const value = row as { room_key?: unknown; day?: unknown; mean_pct?: unknown } | null, day = typeof value?.day === "string" ? Date.parse(`${value.day}T00:00:00Z`) : NaN;
    if (!value || typeof value.room_key !== "string" || !Number.isFinite(day) || !Array.isArray(value.mean_pct)) continue;
    value.mean_pct.forEach((pct, hour) => {
      const at = Math.round(day / 3_600_000) + hour;
      if (hour < 24 && typeof pct === "number" && Number.isFinite(pct) && pct > 0 && pct <= 100 && at >= (newest.get(value.room_key as string)?.hour ?? -Infinity)) newest.set(value.room_key as string, { hour: at, pct });
    });
  }
  return newest;
}

/** Never throws: a failed read is an ordinary input to planning, reported by `unavailable`. */
export async function captureStoredRoomRest(db: { rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message: string } | null }> },
  homeId: string, customerId: string, roomKeys: readonly string[]): Promise<RoomRestCapture> {
  if (!roomKeys.length) return EMPTY_ROOM_REST_CAPTURE;
  try {
    const { data, error } = await db.rpc("capture_energy_room_rest_models", { p_home_id: homeId, p_customer_id: customerId, p_room_keys: [...new Set(roomKeys)].sort() });
    if (error) throw new Error(error.message);
    const value = data as { rooms?: unknown; names?: unknown; location?: { latitude?: unknown; longitude?: unknown } | null; due?: unknown; house?: unknown } | null;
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
    // One more small read, and only for a home where a planned room uses a door. It is kept apart from
    // the read above so that humidity can never cost a plan its stored fits: when it fails, the room
    // is planned from its model without doors and the plan says so.
    let humidity: Map<string, RoomHumidityNow> | undefined;
    if ([...rooms.values()].some(room => room.door)) {
      try {
        const latest = await db.rpc("capture_energy_room_humidity", { p_home_id: homeId, p_customer_id: customerId });
        if (latest.error) throw new Error(latest.error.message);
        humidity = newestRoomHumidity(latest.data);
      } catch (failure) {
        console.error("[ROOM-REST] newest humidity unavailable", failure instanceof Error ? failure.message : String(failure));
      }
    }
    return { rooms, names, location, due: value?.due === true, unavailable: false, ...(humidity ? { humidity } : {}), house: readStoredHouseRest(value?.house) };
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
