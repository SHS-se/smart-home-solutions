/**
 * Hourly room humidity sent by the app with the heating history upload.
 *
 * The app owns which humidity sensor belongs to a room; this only takes in
 * the hours it sends and stores them by room and UTC day. Late or missing
 * humidity is ordinary input: an unknown hour stays unknown, a failed write
 * is reported to the app as unconfirmed so that it sends the hours again, and
 * nothing here can fail the upload it travels with.
 * See docs/energy-optimisation/room-humidity.md.
 */
const HOUR_MS = 3_600_000, DAY_MS = 24 * HOUR_MS;
/** The longest run one entry may carry: a month of hours. */
export const ROOM_HUMIDITY_RUN_HOURS = 31 * 24;

export interface RoomHumidityDay {
  room_key: string;
  /** UTC day, YYYY-MM-DD. */
  day: string;
  /** Mean relative humidity of each hour of the day, %; null where the hour is unknown. */
  mean_pct: (number | null)[];
  /** Highest reading of each hour, %; null where unknown. */
  max_pct: (number | null)[];
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const percent = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100 ? value : null;

/**
 * Fold the app's runs of hours into one row per room and UTC day.
 *
 * `received` counts every hour the app sent with a reading, whatever became
 * of it. That is what the app is told was taken in: an hour this function
 * leaves out (a reading that is not a relative humidity, an hour outside the
 * history that is kept, a malformed entry) is left out for good, and sending
 * it again would change nothing. Only a failed write is worth a retry.
 */
export function parseRoomHumidity(input: unknown, fromMs: number, toMs: number): { days: RoomHumidityDay[]; received: number; hours: number; ignored: Record<string, number> } {
  const ignored: Record<string, number> = {};
  const skip = (reason: string, count = 1) => { if (count > 0) ignored[reason] = (ignored[reason] ?? 0) + count; };
  if (!Array.isArray(input)) return { days: [], received: 0, hours: 0, ignored: { invalid_room_humidity: 1 } };
  const days = new Map<string, RoomHumidityDay>();
  let received = 0, hours = 0;
  for (const run of input) {
    const means = object(run) && Array.isArray(run.mean_pct) ? run.mean_pct : null;
    if (means) for (const value of means) if (value !== null && value !== undefined) received++;
    const start = object(run) && typeof run.start === "string" ? Date.parse(run.start) : NaN;
    if (!object(run) || !means || typeof run.room_key !== "string" || !run.room_key || !Number.isFinite(start) || start % HOUR_MS !== 0 ||
      means.length > ROOM_HUMIDITY_RUN_HOURS) { skip("invalid_room_humidity_run"); continue; }
    const highest = Array.isArray(run.max_pct) ? run.max_pct : [];
    for (let offset = 0; offset < means.length; offset++) {
      const raw = means[offset];
      if (raw === null || raw === undefined) continue;
      const mean = percent(raw), at = start + offset * HOUR_MS;
      if (mean === null) { skip("invalid_room_humidity_reading"); continue; }
      if (at < fromMs || at + HOUR_MS > toMs) { skip("room_humidity_outside_history"); continue; }
      const dayStart = Math.floor(at / DAY_MS) * DAY_MS, iso = new Date(dayStart).toISOString().slice(0, 10), key = `${run.room_key}\u0000${iso}`;
      let row = days.get(key);
      if (!row) days.set(key, row = { room_key: run.room_key, day: iso, mean_pct: new Array(24).fill(null), max_pct: new Array(24).fill(null) });
      const hour = (at - dayStart) / HOUR_MS, max = percent(highest[offset]);
      if (row.mean_pct[hour] === null) hours++;
      row.mean_pct[hour] = mean;
      // A highest reading below the mean is not a highest reading.
      row.max_pct[hour] = max !== null && max >= mean ? max : null;
    }
  }
  return { days: [...days.values()].sort((a, b) => a.room_key.localeCompare(b.room_key) || a.day.localeCompare(b.day)), received, hours, ignored };
}

export interface RoomHumidityExchange {
  /** Tells the app that this website stores humidity; an older one would drop it. */
  room_humidity_supported: true;
  /** Hours with a reading that were taken in; null when they could not be stored and should be sent again. */
  room_humidity_accepted?: number | null;
}

/** Never throws: humidity cannot fail the upload it travels with. */
export async function ingestRoomHumidity(db: { rpc: (name: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }> },
  input: { homeId: string; customerId: string; fromMs: number; toMs: number; humidity: unknown }): Promise<{ exchange: RoomHumidityExchange; ignored: Record<string, number> }> {
  if (input.humidity === undefined) return { exchange: { room_humidity_supported: true }, ignored: {} };
  const parsed = parseRoomHumidity(input.humidity, input.fromMs, input.toMs);
  if (!parsed.days.length) return { exchange: { room_humidity_supported: true, room_humidity_accepted: parsed.received }, ignored: parsed.ignored };
  try {
    const { error } = await db.rpc("record_energy_room_humidity", { p_home_id: input.homeId, p_customer_id: input.customerId, p_rows: parsed.days });
    if (error) throw error;
    return { exchange: { room_humidity_supported: true, room_humidity_accepted: parsed.received }, ignored: parsed.ignored };
  } catch (error) {
    console.error("[ENERGY-OPTIMISATION] room humidity write needs retry", error);
    return { exchange: { room_humidity_supported: true, room_humidity_accepted: null }, ignored: parsed.ignored };
  }
}
