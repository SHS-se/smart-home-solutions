const quarterMs = 15 * 60_000;
const historyMs = 8 * 24 * 60 * 60_000;
/** One thermometer of a room and the time from which it served the room. `id` is the text whose
 * SHA-256 is the key its readings carry, and null for a stretch with no thermometer. */
export type RoomThermometer = { id: string | null; from: string | null };
type Room = { name: string; source_key: string | null; thermometers?: RoomThermometer[] };

type Reading = { room_key: string; start_ts: string; temperature_c: number };

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/**
 * The room's dated list of thermometers, oldest first, or null when it is
 * absent or unusable. An unusable list is left out and the room is handled as
 * it was before lists existed; it never fails the upload, which also carries
 * the home's readings.
 */
export function parseRoomThermometers(value: unknown, now: number): RoomThermometer[] | null {
  if (!Array.isArray(value) || !value.length || value.length > 32) return null;
  const list: RoomThermometer[] = [];
  let earlier = -Infinity;
  for (const [index, entry] of value.entries()) {
    if (!object(entry)) return null;
    const id = entry.id ?? null, since = entry.from ?? null;
    if (!(id === null || typeof id === "string" && id.length >= 1 && id.length <= 200 && id !== "none")) return null;
    if (since === null) {
      if (index) return null;
      list.push({ id, from: null });
      continue;
    }
    const at = typeof since === "string" ? Date.parse(since) : NaN;
    // A day's allowance for a clock that runs ahead; a list cannot start in the future.
    if (!Number.isFinite(at) || at <= earlier || at > now + 24 * 60 * 60_000) return null;
    earlier = at;
    list.push({ id, from: new Date(at).toISOString() });
  }
  return list;
}

/** Scope comes from the device token. The body contains only local room identities. */
export function parseRoomUpload(body: unknown, now: number) {
  if (!object(body) || !object(body.rooms) || !Array.isArray(body.slots)) return null;
  const rooms = new Map<string, Room>();
  let thermometerListsIgnored = 0;
  for (const [key, value] of Object.entries(body.rooms)) {
    if (!key.trim() || !object(value) || typeof value.name !== "string" || !value.name.trim() ||
      !(value.source_key === null || typeof value.source_key === "string" && /^[0-9a-f]{64}$/.test(value.source_key))) return null;
    const room: Room = { name: value.name, source_key: value.source_key };
    if (value.thermometers !== undefined) {
      const list = parseRoomThermometers(value.thermometers, now);
      // The last entry is the room's present thermometer, or says that it has none.
      if (list && (list[list.length - 1].id === null) === (room.source_key === null)) room.thermometers = list;
      else thermometerListsIgnored++;
    }
    rooms.set(key, room);
  }
  const readings = new Map<string, Reading>();
  let ignored = 0;
  const completedThrough = Math.floor(now / quarterMs) * quarterMs - quarterMs;
  for (const row of body.slots) {
    const start = object(row) && typeof row.start === "string" ? Date.parse(row.start) : NaN;
    if (!object(row) || typeof row.room_key !== "string" || !rooms.get(row.room_key)?.source_key ||
      !Number.isFinite(start) || start % quarterMs !== 0 || start > completedThrough || start < completedThrough - historyMs ||
      typeof row.temperature_c !== "number" || !Number.isFinite(row.temperature_c) ||
      row.temperature_c < -50 || row.temperature_c > 80) {
      ignored++;
      continue;
    }
    const key = JSON.stringify([row.room_key, start]);
    if (readings.has(key)) { ignored++; continue; }
    readings.set(key, { room_key: row.room_key, start_ts: new Date(start).toISOString(), temperature_c: row.temperature_c });
  }
  return { rooms: Object.fromEntries(rooms), slots: [...readings.values()], ignored, thermometerListsIgnored };
}
