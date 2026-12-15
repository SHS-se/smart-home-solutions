import { homeDayBounds } from './home-time.ts';
import type { RoomRestSync, RoomRestView } from '../../../supabase/functions/_shared/room-rest-model/view';

export type { RoomRestSync, RoomRestView };

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Accept the resting-model payload only in the shape the Model tab draws. */
export function readRoomRestView(data: unknown): RoomRestView | null {
  const rest = record(data) ? data.rest : null;
  if (!record(rest) || rest.kind !== 'room_rest_v2' || !record(rest.hours)) return null;
  if (![rest.peers, rest.omitted_peers, rest.peer_coverage].every(Array.isArray)) return null;
  if (rest.model !== null && (!record(rest.model) || !record(rest.numbers))) return null;
  if (rest.check !== null && (!record(rest.check) || ![rest.check.daily, rest.check.measured_c, rest.check.model_c].every(Array.isArray))) return null;
  return rest as unknown as RoomRestView;
}

/** The all-rooms model on trial, in the same shape; null when the home's history does not give one yet. */
export const readAllRoomsView = (data: unknown): RoomRestView | null => readRoomRestView({ rest: record(data) ? data.all_rooms : null });

/**
 * Chart ticks at the home's midnights within a span given in hours since the epoch, every `every` days. A
 * date label then marks where that date begins in the house, wherever the page is read from.
 */
export function midnightTicks(fromHour: number, toHour: number, timeZone: string, every = 2): number[] {
  const ticks: number[] = [], hourMs = 3_600_000;
  if (!Number.isFinite(fromHour) || !Number.isFinite(toHour) || toHour < fromHour || toHour - fromHour > 24 * 400) return ticks;
  let at = homeDayBounds(fromHour * hourMs, 0, timeZone).startMs;
  if (at < fromHour * hourMs) at = homeDayBounds(fromHour * hourMs, 1, timeZone).startMs;
  const first = at;
  // Stepping the home's calendar date keeps the tick on midnight across a clock change.
  for (let step = Math.max(1, Math.round(every)), days = 0; at <= toHour * hourMs; days += step, at = homeDayBounds(first, days, timeZone).startMs) ticks.push(at / hourMs);
  return ticks;
}

/** How current the stored history is, as a sync or history request reports it. */
export function readRoomRestSync(data: unknown): RoomRestSync | null {
  const sync = record(data) ? data.sync : null;
  if (!record(sync) || typeof sync.pending_days !== 'number' || !Number.isFinite(sync.pending_days) || sync.pending_days < 0) return null;
  return { reduced_days: typeof sync.reduced_days === 'number' ? sync.reduced_days : 0, pending_days: sync.pending_days, failed: sync.failed === true,
    ...(sync.step === 'list' || sync.step === 'read' || sync.step === 'store' ? { step: sync.step } : {}) };
}

/**
 * Ask the server to read older history, one bounded piece per request, until
 * none is waiting. Resolves true when the stored history is complete. It stops
 * on a failed or unreadable reply, when a request makes no progress, and after
 * `maxRequests`, so a server that cannot finish is never asked forever.
 */
export async function catchUpRoomRestHistory(
  request: () => Promise<unknown>, progress: (daysLeft: number) => void = () => undefined,
  stopped: () => boolean = () => false, maxRequests = 40,
): Promise<boolean> {
  let left = Infinity;
  for (let count = 0; count < maxRequests && !stopped(); count++) {
    let sync: RoomRestSync | null = null;
    try { sync = readRoomRestSync(await request()); } catch { return false; }
    if (!sync || sync.failed || stopped()) return false;
    if (sync.pending_days === 0) return true;
    if (sync.pending_days >= left) return false;
    left = sync.pending_days;
    progress(left);
  }
  return false;
}

/** A readable name for a room the page has no label for. */
export const roomKeyLabel = (key: string): string => {
  const words = key.replace(/[_-]+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : key;
};
