/** Authoritative configured room requirements, independent of thermal fits and economic commands. */
import { comfortModesForStarts, isZoneComfortSchedule, temperatureForMode, type ComfortMode, type ZoneComfortSchedule } from "./comfort-schedule.ts";
import type { RoomTargets } from "./planner/planning-contracts.ts";

/**
 * Dew point protection holds a room this far above its dew point, °C: about
 * 70 % relative humidity at the sensor, which leaves a margin for windows and
 * corners colder than the air. A starting value (owner, 5 December 2026).
 */
export const DEW_POINT_SPREAD_C = 5;
/** The Comfort editor's own lowest figure, °C: the least any room is held at, whatever its stored Off temperature. */
export const DEW_POINT_FLOOR_C = 5;

/** What is true of one room for one plan, beside its Comfort routine. */
export interface RoomTargetContext {
  /** Quarters inside a vacation: the room is in Off mode whatever its routine says. */
  vacation?: readonly boolean[] | null;
  /** The room's dew point over the last day, °C; null or absent when it has none. */
  dew_point_c?: number | null;
  /** Quarters of the summer lockout, in which no room is heated. */
  lockout?: readonly boolean[] | null;
}

/**
 * The temperature dew point protection holds a room at, or null when the room
 * is not protected that way: its box is not ticked, or it has no dew point.
 * Whichever is higher of the room's dew point + the spread and its Off
 * temperature (owner, 13 December 2026: the Off temperature is the minimum),
 * so a dry house in hard frost is held at the Off temperature the household
 * set. Never below the editor's lowest figure, and never above the room's
 * Comfort temperature, so that protection cannot ask for more than the room is
 * ever heated to. To a tenth of a degree, as every other room target is. An
 * Off temperature that is not a number is not a reason to fail a plan: the
 * dew point and the editor's lowest figure then decide alone.
 */
export function dewPointProtectionC(schedule: ZoneComfortSchedule, dewPointC: number | null | undefined): number | null {
  if (schedule.off_above_dew_point !== true || typeof dewPointC !== "number" || !Number.isFinite(dewPointC)) return null;
  const least = Number.isFinite(schedule.off_temperature_c) ? Math.max(DEW_POINT_FLOOR_C, schedule.off_temperature_c) : DEW_POINT_FLOOR_C;
  return Math.round(Math.min(schedule.high_temperature_c, Math.max(least, dewPointC + DEW_POINT_SPREAD_C)) * 10) / 10;
}

/**
 * A room's mode and target for every quarter of a plan. The one place a
 * Comfort routine, a vacation and dew point protection are combined: what the
 * app holds as the room's floor and what the room search plans to both come
 * from here, so they cannot differ.
 *
 * - Inside a vacation every quarter is Off (owner, 5 December 2026).
 * - With dew point protection, Off is the protection figure: the room's dew
 *   point + the spread, never below its Off temperature (owner, 5 and 13
 *   December 2026). Setback and Comfort are the
 *   household's own figures and are left as they are, even where the
 *   protection figure is above Setback.
 * - In the summer lockout the Off temperature alone applies, as before.
 */
export function resolveRoomTargets(starts: string[], timezone: string, schedule: ZoneComfortSchedule,
  context: RoomTargetContext = {}): { modes: ComfortMode[]; target_c: number[] } {
  const routine = comfortModesForStarts(starts, timezone, schedule);
  const protection = dewPointProtectionC(schedule, context.dew_point_c);
  const modes = routine.map((mode, i): ComfortMode => context.vacation?.[i] ? "off" : mode);
  return { modes, target_c: modes.map((mode, i) => {
    return mode === "off" && protection !== null && !context.lockout?.[i] ? protection : temperatureForMode(schedule, mode);
  }) };
}

export function compileRoomTargets(starts: string[], timezone: string,
  rooms: readonly { key: string; device_keys: string[] }[], schedules: ReadonlyMap<string, unknown>,
  contexts?: ReadonlyMap<string, RoomTargetContext>): RoomTargets {
  const result: RoomTargets = { members: {}, slots: starts.map(() => ({})) };
  for (const room of rooms) {
    const schedule = schedules.get(room.key);
    if (!isZoneComfortSchedule(schedule)) continue;
    result.members[room.key] = [...room.device_keys];
    const resolved = resolveRoomTargets(starts, timezone, schedule, contexts?.get(room.key));
    resolved.modes.forEach((mode, i) => {
      result.slots[i][room.key] = { mode, target_c: resolved.target_c[i] };
    });
  }
  return result;
}
