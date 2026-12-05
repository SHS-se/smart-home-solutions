/**
 * A room's dew point over the last day, for dew point protection.
 *
 * The dew point is the temperature the room's coldest surface must stay above.
 * It does not move when the room is heated or cooled, as relative humidity
 * does, so it turns a humidity reading into a temperature a room can be held
 * at. See docs/energy-optimisation/vacation-mode.md, "Dew point protection".
 *
 * The figure is the median of the last day's hourly dew points, each from that
 * hour's own mean temperature and mean humidity. A shower lifts a bathroom's
 * dew point for an hour; what a room is held at follows what persists.
 *
 * Late or missing humidity is ordinary input. A room with no usable hour has
 * no figure, and whoever asks decides what stands in for it. Nothing here
 * throws.
 */
import { dewPointC } from "./room-rest-model/door.ts";

/** Hours the figure is taken over. */
export const DEW_POINT_WINDOW_HOURS = 24;
const HOUR_MS = 3_600_000;

export interface RoomDewPoint {
  /** The room has had a humidity reading at some time, so a missing figure is worth saying. */
  measured: boolean;
  /** Median dew point of the hours used, °C; null when none could be used. */
  dew_point_c: number | null;
  /** Hours the figure was taken from. */
  hours: number;
}

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/**
 * Rows as `capture_energy_room_dew_points` returns them: one per room, with
 * `hours` a list of [hour since the epoch, mean room temperature °C, mean
 * relative humidity %]. An hour is used when it began within the window before
 * `nowMs` and both figures are real.
 */
export function readRoomDewPoints(rows: unknown, nowMs: number): Map<string, RoomDewPoint> {
  const result = new Map<string, RoomDewPoint>();
  const from = (nowMs - DEW_POINT_WINDOW_HOURS * HOUR_MS) / HOUR_MS, to = nowMs / HOUR_MS;
  for (const row of Array.isArray(rows) ? rows : []) {
    const value = row as { room_key?: unknown; measured?: unknown; hours?: unknown } | null;
    if (!value || typeof value.room_key !== "string" || !value.room_key) continue;
    const points: number[] = [];
    for (const entry of Array.isArray(value.hours) ? value.hours : []) {
      if (!Array.isArray(entry)) continue;
      const [hour, temperature, humidity] = entry as unknown[];
      if (typeof hour !== "number" || typeof temperature !== "number" || typeof humidity !== "number" || !(hour >= from) || !(hour <= to)) continue;
      const point = dewPointC(temperature, humidity);
      if (Number.isFinite(point)) points.push(point);
    }
    result.set(value.room_key, { measured: value.measured === true || points.length > 0,
      dew_point_c: points.length ? median(points) : null, hours: points.length });
  }
  return result;
}
