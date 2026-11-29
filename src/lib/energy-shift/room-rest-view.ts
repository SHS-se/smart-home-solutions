import type { RoomRestView } from '../../../supabase/functions/_shared/room-rest-model/view';

export type { RoomRestView };

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Accept the resting-model payload only in the shape the Model tab draws. */
export function readRoomRestView(data: unknown): RoomRestView | null {
  const rest = record(data) ? data.rest : null;
  if (!record(rest) || rest.kind !== 'room_rest_v1' || !record(rest.hours)) return null;
  if (![rest.peers, rest.omitted_peers, rest.days, rest.returns, rest.runs].every(Array.isArray)) return null;
  if (rest.model !== null && (!record(rest.model) || !record(rest.numbers))) return null;
  return rest as unknown as RoomRestView;
}

/** Axis limits on whole steps that contain every value. */
export function steppedDomain(values: readonly number[], step: number): [number, number] {
  const finite = values.filter(Number.isFinite);
  if (!finite.length) return [0, step];
  const low = Math.floor(Math.min(...finite) / step) * step, high = Math.ceil(Math.max(...finite) / step) * step;
  return [low, high === low ? high + step : high];
}
