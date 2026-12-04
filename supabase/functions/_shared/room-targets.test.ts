// Independently generated synthetic room schedules, never household data.
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { compileRoomTargets } from './room-targets.ts';
import type { ComfortMode } from './comfort-schedule.ts';

Deno.test('room targets follow timezone quarters, all configured modes and shared membership without a model', () => {
  const modes = Array<ComfortMode>(96).fill('low-temp');
  modes[24] = 'high-temp'; modes[25] = 'off';
  const schedules = new Map([['room-a', {weekday_modes:modes,weekend_modes:modes,
    off_temperature_c:11,low_temperature_c:17,high_temperature_c:21}]]);
  const result = compileRoomTargets(['2026-12-04T04:45:00Z','2026-12-04T05:00:00Z','2026-12-04T05:15:00Z'],
    'Europe/Stockholm', [{key:'room-a',device_keys:['relay','thermostat']}], schedules);
  assertEquals(result.members, {'room-a':['relay','thermostat']});
  assertEquals(result.slots.map(slot=>slot['room-a']), [
    {mode:'low-temp',target_c:17},{mode:'high-temp',target_c:21},{mode:'off',target_c:11}]);
  assertEquals(compileRoomTargets(['2026-07-04T12:00:00Z'], 'Europe/Stockholm',
    [{key:'room-a',device_keys:['relay']}], schedules).slots[0]['room-a'].target_c, 17);
});

Deno.test('missing schedule has no invented room target', () => {
  assertEquals(compileRoomTargets(['2026-12-04T00:00:00Z'], 'UTC', [{key:'room-a',device_keys:['relay']}], new Map()),
    {members:{},slots:[{}]});
});
