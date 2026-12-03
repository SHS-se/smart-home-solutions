/**
 * Room resting-temperature model: a room's stored hourly humidity.
 *
 * Humidity is stored by room and UTC day in `energy_room_humidity_days`, beside
 * the stored hourly history and not inside it, so that it can arrive late or
 * not at all without any stored day being reduced again. This reads one room's
 * rows for the hours of a series: about 400 small rows for a year, by primary
 * key range. See docs/energy-optimisation/room-humidity.md.
 */
const DAY_MS = 86_400_000;

export interface RoomHumidityHours {
  /** Mean relative humidity per hour, %; NaN where unknown. */
  mean_pct: Float64Array;
  /** Highest reading per hour, %; NaN where unknown. */
  max_pct: Float64Array;
}

export interface RoomHumidityDayRow { day: string; mean_pct: readonly (number | null)[] | null; max_pct: readonly (number | null)[] | null }

/** Stored days laid onto `hours` hours from `startHour`; null when no hour in that range has a reading. */
export function humidityFromDays(rows: readonly RoomHumidityDayRow[], startHour: number, hours: number): RoomHumidityHours | null {
  const mean = new Float64Array(Math.max(0, hours)).fill(NaN), max = new Float64Array(mean.length).fill(NaN);
  let known = 0;
  for (const row of rows) {
    const day = Date.parse(`${row?.day}T00:00:00Z`);
    if (!Number.isFinite(day)) continue;
    const at = Math.round(day / 3_600_000) - startHour;
    for (let hour = 0; hour < 24; hour++) {
      const index = at + hour, value = row.mean_pct?.[hour];
      if (index < 0 || index >= mean.length || typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) continue;
      mean[index] = value;
      known++;
      const highest = row.max_pct?.[hour];
      if (typeof highest === "number" && Number.isFinite(highest) && highest >= value && highest <= 100) max[index] = highest;
    }
  }
  return known ? { mean_pct: mean, max_pct: max } : null;
}

/** One room's stored humidity for the hours of a series. Throws when the rows cannot be read; the caller decides what that means. */
export async function readRoomHumidity(
  // deno-lint-ignore no-explicit-any
  service: any, homeId: string, roomKey: string, startHour: number, hours: number,
): Promise<RoomHumidityHours | null> {
  if (!(hours > 0)) return null;
  const iso = (hour: number) => new Date(Math.floor(hour / 24) * DAY_MS).toISOString().slice(0, 10);
  const rows: RoomHumidityDayRow[] = [];
  for (let from = 0;; from += 1000) {
    const { data, error } = await service.from("energy_room_humidity_days").select("day,mean_pct,max_pct")
      .eq("home_id", homeId).eq("room_key", roomKey).gte("day", iso(startHour)).lte("day", iso(startHour + hours - 1))
      .order("day").range(from, from + 999);
    if (error) throw new Error(`energy_room_humidity_days: ${error.message}`);
    rows.push(...(data ?? []));
    if ((data?.length ?? 0) < 1000) break;
  }
  return humidityFromDays(rows, startHour, hours);
}
