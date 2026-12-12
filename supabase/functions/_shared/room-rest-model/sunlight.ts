/**
 * Room resting-temperature model: sunlight for the stored days.
 *
 * A stored day takes its irradiance from the native observations it is reduced
 * from, and only the switched-off room learner ever filled that in. From
 * 1 December 2026 every new day was stored without sunlight, and the fit leaves
 * out a daylight hour whose sunlight is unknown, so the fits of every room with
 * a sun term stopped learning (owner, 13 December 2026: the fit must not throw
 * the data away). Irradiance belongs to the home, not to a room, so the
 * archive fills the unknown hours itself after each sync, from the same
 * provider the learner used: the last three weeks from the forecast cache the
 * upload already keeps, older hours from the analysis archive in fixed 30-day
 * windows, each cached once for the home.
 *
 * A failed provider read is never a failure of the history: the hours stay
 * unknown and are tried again at the next sync. An hour the provider has no
 * value for stays unknown; in the fit an unknown hour of night is dark
 * (sun.ts, `sunDownThroughHour`).
 * See docs/energy-optimisation/room-rest-model.md, "Sunlight in the stored days".
 */
import { historicalIrradiancePoints, irradiancePoints } from "../solar-irradiance.ts";
import type { WeatherPoint } from "../weather-cache.ts";
import type { SunLocation } from "./sun.ts";

const HOUR_MS = 3_600_000, DAY_MS = 24 * HOUR_MS;
/** Hours back the forecast cache's analysis covers (solar-irradiance.ts reads 22 days); a day is left as margin. */
export const RECENT_SUNLIGHT_HOURS = 21 * 24;
/** Older hours are read in windows of this many days, aligned to the Unix epoch, so every room of a home
 * asks for the same windows and each is fetched once (the provider's limit is 31 days with padding). */
export const SUNLIGHT_WINDOW_DAYS = 30;

/** Where sunlight is read from; `service` is the client the provider's cache is kept through. */
export interface SunlightSources {
  /** The provider's points for the recent weeks, or null when it cannot be read. */
  // deno-lint-ignore no-explicit-any
  recent: (service: any, location: SunLocation, now: Date) => Promise<WeatherPoint[] | null>;
  /** The provider's analysis for [fromMs, toMs), or null when it cannot be read. */
  // deno-lint-ignore no-explicit-any
  archive: (service: any, location: SunLocation, fromMs: number, toMs: number, now: Date) => Promise<WeatherPoint[] | null>;
}

export interface SunlightFill {
  /** Stored days given at least one hour of sunlight. */
  patched_days: number;
  /** The oldest of them, in days since the Unix epoch; null when none. */
  oldest_day: number | null;
  /** Completed hours still without sunlight after the fill. */
  unknown_hours: number;
}

/** Completed hours of the stored days with no sunlight, in hours since the Unix epoch, oldest first. */
export function unknownSunlightHours(days: readonly { day: number; solar_w_m2: readonly (number | null)[] | null }[], nowMs: number): number[] {
  const complete = Math.floor(nowMs / HOUR_MS), out: number[] = [];
  for (const row of [...days].sort((a, b) => a.day - b.day)) {
    for (let hour = 0; hour < 24; hour++) {
      const at = row.day * 24 + hour, value = row.solar_w_m2?.[hour];
      if (at + 1 > complete) break;
      if (!(typeof value === "number" && Number.isFinite(value))) out.push(at);
    }
  }
  return out;
}

/** The provider's value for each hour asked: a point stamps the mean of the hour before it. */
export function sunlightForHours(points: readonly WeatherPoint[], hours: readonly number[]): Map<number, number> {
  const byEnd = new Map<number, number>();
  for (const point of points) if (Number.isFinite(point.t) && Number.isFinite(point.v) && point.v >= 0) byEnd.set(point.t, point.v);
  const out = new Map<number, number>();
  for (const hour of hours) {
    const value = byEnd.get((hour + 1) * HOUR_MS);
    if (value !== undefined) out.set(hour, value);
  }
  return out;
}

/** The epoch-aligned windows the hours older than the recent weeks fall in, newest first, each [from, to) in ms. */
export function sunlightWindows(hours: readonly number[], nowMs: number): [number, number][] {
  const span = SUNLIGHT_WINDOW_DAYS * DAY_MS, today = Math.floor(nowMs / DAY_MS) * DAY_MS, blocks = new Set<number>();
  for (const hour of hours) blocks.add(Math.floor(hour * HOUR_MS / span));
  return [...blocks].sort((a, b) => b - a).map(block => [block * span, Math.min((block + 1) * span, today)] as [number, number])
    .filter(([from, to]) => to > from);
}

/** The days' new sunlight as patches: each day's 24 hours, null where nothing was found. */
export function sunlightPatches(found: ReadonlyMap<number, number>): { day: number; solar: (number | null)[] }[] {
  const days = new Map<number, (number | null)[]>();
  for (const [hour, value] of found) {
    const day = Math.floor(hour / 24);
    let row = days.get(day);
    if (!row) days.set(day, row = new Array(24).fill(null));
    row[hour - day * 24] = value;
  }
  return [...days].sort((a, b) => a[0] - b[0]).map(([day, solar]) => ({ day, solar }));
}

export const providerSunlight: SunlightSources = {
  recent: (service, location, now) => irradiancePoints({ supabase: service, ...location, now }),
  archive: (service, location, from, to, now) => historicalIrradiancePoints({ supabase: service, ...location, from, to, now }),
};

/**
 * Fill the room's stored days' unknown sunlight. Reads the home's location and
 * the room's stored sunlight, asks the provider once for the recent weeks and
 * once per older 30-day window that has an unknown hour, and writes what it
 * found in one statement. Never throws.
 */
export async function fillRoomRestSunlight(
  // deno-lint-ignore no-explicit-any
  service: any, homeId: string, roomKey: string, nowMs = Date.now(), sources: SunlightSources = providerSunlight,
): Promise<SunlightFill> {
  const none: SunlightFill = { patched_days: 0, oldest_day: null, unknown_hours: 0 };
  try {
    const place = await service.from("energy_home_locations").select("latitude,longitude").eq("home_id", homeId).maybeSingle();
    if (place.error) throw new Error(`energy_home_locations: ${place.error.message}`);
    const location: SunLocation | null = place.data && Number.isFinite(place.data.latitude) && Number.isFinite(place.data.longitude)
      ? { latitude: place.data.latitude, longitude: place.data.longitude } : null;
    const days: { day: number; solar_w_m2: (number | null)[] | null }[] = [];
    for (let from = 0;; from += 1000) {
      const { data, error } = await service.from("energy_room_rest_days").select("day,solar_w_m2")
        .eq("home_id", homeId).eq("room_key", roomKey).order("day").range(from, from + 999);
      if (error) throw new Error(`energy_room_rest_days: ${error.message}`);
      for (const row of data ?? []) days.push({ day: Math.floor(Date.parse(`${row.day}T00:00:00Z`) / DAY_MS), solar_w_m2: row.solar_w_m2 });
      if ((data?.length ?? 0) < 1000) break;
    }
    const unknown = unknownSunlightHours(days, nowMs);
    // Without the home's coordinates there is nothing to ask the provider for.
    if (!unknown.length || !location) return { ...none, unknown_hours: unknown.length };
    const now = new Date(nowMs), recentFrom = Math.floor(nowMs / HOUR_MS) - RECENT_SUNLIGHT_HOURS;
    const recent = unknown.filter(hour => hour >= recentFrom), older = unknown.filter(hour => hour < recentFrom);
    const found = new Map<number, number>();
    const take = (points: WeatherPoint[] | null, hours: readonly number[]) => {
      if (points) for (const [hour, value] of sunlightForHours(points, hours)) found.set(hour, value);
    };
    if (recent.length) {
      try { take(await sources.recent(service, location, now), recent); } catch (failure) {
        console.warn("[ROOM-REST] recent sunlight unavailable", failure instanceof Error ? failure.message : String(failure));
      }
    }
    for (const [from, to] of sunlightWindows(older, nowMs)) {
      const inside = older.filter(hour => hour * HOUR_MS >= from && hour * HOUR_MS < to);
      if (!inside.length) continue;
      try { take(await sources.archive(service, location, from, to, now), inside); } catch (failure) {
        console.warn("[ROOM-REST] archived sunlight unavailable", failure instanceof Error ? failure.message : String(failure));
      }
    }
    const patches = sunlightPatches(found);
    if (!patches.length) return { ...none, unknown_hours: unknown.length };
    const { error } = await service.rpc("patch_energy_room_rest_sunlight", { p_home_id: homeId, p_room_key: roomKey,
      p_days: patches.map(patch => ({ day: new Date(patch.day * DAY_MS).toISOString().slice(0, 10), solar: patch.solar })) });
    if (error) throw new Error(`patch_energy_room_rest_sunlight: ${error.message}`);
    return { patched_days: patches.length, oldest_day: patches[0].day, unknown_hours: unknown.length - found.size };
  } catch (failure) {
    console.error("[ROOM-REST] sunlight not filled", failure instanceof Error ? failure.message : String(failure));
    return none;
  }
}
