import type { RoomRestView } from '../../../supabase/functions/_shared/room-rest-model/view';

export type { RoomRestView };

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

/** A readable name for a room the page has no label for. */
export const roomKeyLabel = (key: string): string => {
  const words = key.replace(/[_-]+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : key;
};
