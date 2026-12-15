import type { HouseRestView } from '../../../supabase/functions/_shared/room-rest-model/house';

export type { HouseRestView };

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** Accept the house's payload only in the shape the Model tab's card draws; null when the home has no fit yet. */
export function readHouseRestView(data: unknown): HouseRestView | null {
  const house = record(data) ? data.house : null;
  if (!record(house) || house.kind !== 'house_rest_v1' || !finite(house.return_per_h) || !finite(house.rooms)) return null;
  const now = house.now;
  if (now !== null && !(record(now) && [now.house_c, now.outdoor_c, now.rest_c, now.unheated_change_c_per_h, now.after_day_c, now.after_three_days_c].every(finite))) return null;
  return { ...(house as unknown as HouseRestView), steady_rooms: Array.isArray(house.steady_rooms) ? house.steady_rooms.filter((key): key is string => typeof key === 'string') : [] };
}
