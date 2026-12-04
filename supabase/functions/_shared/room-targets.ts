/** Authoritative configured room requirements, independent of thermal fits and economic commands. */
import { comfortModesForStarts, isZoneComfortSchedule, temperatureForMode } from "./comfort-schedule.ts";
import type { RoomTargets } from "./planner/planning-contracts.ts";
export function compileRoomTargets(starts: string[], timezone: string,
  rooms: readonly { key: string; device_keys: string[] }[], schedules: ReadonlyMap<string, unknown>): RoomTargets {
  const result: RoomTargets = { members: {}, slots: starts.map(() => ({})) };
  for (const room of rooms) {
    const schedule = schedules.get(room.key);
    if (!isZoneComfortSchedule(schedule)) continue;
    result.members[room.key] = [...room.device_keys];
    comfortModesForStarts(starts, timezone, schedule).forEach((mode, i) => {
      result.slots[i][room.key] = { mode, target_c: temperatureForMode(schedule, mode) };
    });
  }
  return result;
}
