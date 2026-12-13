// Independently generated synthetic room schedules, never household data.
import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { compileRoomTargets, DEW_POINT_FLOOR_C, DEW_POINT_SPREAD_C, dewPointProtectionC, resolveRoomTargets } from './room-targets.ts';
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

const routineOf = (modes: ComfortMode[], extra: Record<string, unknown> = {}) => ({ weekday_modes: modes, weekend_modes: modes,
  off_temperature_c: 12, low_temperature_c: 18, high_temperature_c: 21, ...extra });
// Friday 4 December 2026, 05:45 to 06:30 in Stockholm: Setback, Comfort, Off, Setback.
const FOUR = ['2026-12-04T04:45:00Z', '2026-12-04T05:00:00Z', '2026-12-04T05:15:00Z', '2026-12-04T05:30:00Z'];
const fourModes = () => { const modes = Array<ComfortMode>(96).fill('low-temp'); modes[24] = 'high-temp'; modes[25] = 'off'; return modes; };

Deno.test('inside a vacation every quarter is Off at the Off temperature, and the routine returns with the first quarter after it', () => {
  const resolved = resolveRoomTargets(FOUR, 'Europe/Stockholm', routineOf(fourModes()), { vacation: [true, true, true, false] });
  assertEquals(resolved.modes, ['off', 'off', 'off', 'low-temp']);
  assertEquals(resolved.target_c, [12, 12, 12, 18]);
  // No vacation, and a vacation that covers none of the plan, are the routine alone.
  for (const context of [{}, { vacation: null }, { vacation: [false, false, false, false] }]) {
    assertEquals(resolveRoomTargets(FOUR, 'Europe/Stockholm', routineOf(fourModes()), context),
      { modes: ['low-temp', 'high-temp', 'off', 'low-temp'], target_c: [18, 21, 12, 18] });
  }
});

Deno.test('a ticked room is held above its dew point in Off, and its Setback and Comfort stay the household\'s own figures', () => {
  const ticked = routineOf(fourModes(), { off_above_dew_point: true });
  assertEquals(DEW_POINT_SPREAD_C, 5);
  // Dew point 9.4 °C: held at 14.4 °C in Off in place of the 12 °C Off temperature.
  assertEquals(dewPointProtectionC(ticked, 9.4), 14.4);
  assertEquals(resolveRoomTargets(FOUR, 'Europe/Stockholm', ticked, { dew_point_c: 9.4 }).target_c, [18, 21, 14.4, 18]);
  // To a tenth of a degree, like every other room target.
  assertEquals(dewPointProtectionC(ticked, 12.0349), 17);
  assertEquals(dewPointProtectionC(ticked, 8.26), 13.3);
  // Dew point 14 °C: 19 °C in Off. Setback stays at its own 18 °C: only Off was asked to follow the dew point.
  assertEquals(resolveRoomTargets(FOUR, 'Europe/Stockholm', ticked, { dew_point_c: 14 }).target_c, [18, 21, 19, 18]);
  // A dew point that would ask for more than Comfort asks for Comfort.
  assertEquals(resolveRoomTargets(FOUR, 'Europe/Stockholm', ticked, { dew_point_c: 20 }).target_c, [18, 21, 21, 18]);
  // A dry house in hard frost: the dew point is far below zero, and the Off temperature is the least the room is held at
  // (owner, 13 December 2026). Whichever is higher holds, to the tenth of a degree.
  assertEquals(dewPointProtectionC(ticked, -12), 12);
  assertEquals(resolveRoomTargets(FOUR, 'Europe/Stockholm', ticked, { dew_point_c: -12 }).target_c, [18, 21, 12, 18]);
  assertEquals(dewPointProtectionC(ticked, 6.9), 12);
  assertEquals(dewPointProtectionC(ticked, 7.1), 12.1);
  assertEquals(dewPointProtectionC(routineOf(fourModes(), { off_above_dew_point: true, off_temperature_c: 8.5 }), 0), 8.5);
  assertEquals(dewPointProtectionC(routineOf(fourModes(), { off_above_dew_point: true, off_temperature_c: 5 }), 3.2), 8.2);
  // Never above Comfort, even where the Off temperature itself were stored above it; never below the editor's lowest figure;
  // and an Off temperature that is not a number fails nothing.
  assertEquals(dewPointProtectionC(routineOf(fourModes(), { off_above_dew_point: true, off_temperature_c: 25 }), 0), 21);
  assertEquals(dewPointProtectionC(routineOf(fourModes(), { off_above_dew_point: true, off_temperature_c: 2 }), -12), DEW_POINT_FLOOR_C);
  assertEquals(dewPointProtectionC(routineOf(fourModes(), { off_above_dew_point: true, off_temperature_c: NaN }), -12), DEW_POINT_FLOOR_C);
  // In a vacation the same figure is what every quarter is held at.
  assertEquals(resolveRoomTargets(FOUR, 'Europe/Stockholm', ticked, { dew_point_c: 9.4, vacation: [true, true, true, true] }),
    { modes: ['off', 'off', 'off', 'off'], target_c: [14.4, 14.4, 14.4, 14.4] });
});

Deno.test('the dew point is not used when the box is cleared, when the room has none, or in the summer lockout', () => {
  const expected = [18, 21, 12, 18];
  assertEquals(resolveRoomTargets(FOUR, 'Europe/Stockholm', routineOf(fourModes(), { off_above_dew_point: false }), { dew_point_c: 14 }).target_c, expected);
  assertEquals(resolveRoomTargets(FOUR, 'Europe/Stockholm', routineOf(fourModes()), { dew_point_c: 14 }).target_c, expected);
  const ticked = routineOf(fourModes(), { off_above_dew_point: true });
  for (const dew of [null, undefined, NaN, Infinity]) {
    assertEquals(dewPointProtectionC(ticked, dew), null);
    assertEquals(resolveRoomTargets(FOUR, 'Europe/Stockholm', ticked, { dew_point_c: dew }).target_c, expected);
  }
  // Warm damp summer air would otherwise ask for heating in July: locked-out quarters keep the Off temperature.
  assertEquals(resolveRoomTargets(FOUR, 'Europe/Stockholm', ticked, { dew_point_c: 14, lockout: [true, true, true, false] }).target_c, [18, 21, 12, 18]);
  assertEquals(resolveRoomTargets(FOUR, 'Europe/Stockholm', ticked, { dew_point_c: 14, lockout: [false, false, false, false] }).target_c, [18, 21, 19, 18]);
});

Deno.test('the floor the app is sent and the targets a room is planned to are the same resolution', () => {
  const ticked = routineOf(fourModes(), { off_above_dew_point: true });
  const context = { dew_point_c: 9.4, vacation: [false, true, true, true] };
  const sent = compileRoomTargets(FOUR, 'Europe/Stockholm', [{ key: 'room-a', device_keys: ['relay'] }],
    new Map([['room-a', ticked]]), new Map([['room-a', context]]));
  const planned = resolveRoomTargets(FOUR, 'Europe/Stockholm', ticked, context);
  assertEquals(sent.slots.map(slot => slot['room-a']), planned.modes.map((mode, i) => ({ mode, target_c: planned.target_c[i] })));
  assertEquals(planned, { modes: ['low-temp', 'off', 'off', 'off'], target_c: [18, 14.4, 14.4, 14.4] });
});
