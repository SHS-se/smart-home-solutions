// SYNTHETIC figures; no household data.
import { assertEquals } from '@std/assert';
import { readHouseRestView } from './house-rest-view.ts';
import { houseRestView } from '../../../supabase/functions/_shared/room-rest-model/house.ts';

Deno.test('the Model tab reads the house view a stored fit produces, and nothing else', () => {
  const stored = { version: 1, constant_c_per_h: 0.1, outdoor_per_h: 0.02, unobserved_per_h: 0, outdoor_day_per_h: 0, outdoor_day_mean_c_per_h: 0, return_per_h: 0.02, heater_c_per_kwh: 0.1,
    rooms: 5, heated_rooms: 3, room_curves: { store: { return_per_h: 0.001 } }, fit: { from_hour: 480_000, to_hour: 482_000, hours: 1_900, residual_c_per_h: 0.05, r2: 0.6 },
    latest: { hour: 482_000, house_c: 12, outdoor_c: 0, outdoor_day_c: 1 } };
  const view = readHouseRestView(JSON.parse(JSON.stringify({ house: houseRestView(stored, '2026-01-12T12:00:00.000Z') })));
  assertEquals([view?.kind, view?.rooms, view?.now?.rest_c, view?.now?.hold_kwh_per_day, view?.steady_rooms], ['house_rest_v1', 5, 5, 33.6, ['store']]);
  // A home with no fit yet, a reply of another shape, and figures that are not numbers: nothing to draw.
  for (const reply of [null, {}, { house: null }, { house: { kind: 'room_rest_v2' } }, { house: { ...view, now: { house_c: 12 } } }, { house: { ...view, return_per_h: 'fast' } }]) assertEquals(readHouseRestView(reply), null);
  assertEquals(readHouseRestView({ house: { ...view, steady_rooms: 'store' } })?.steady_rooms, []);
  assertEquals(readHouseRestView({ house: { ...view, now: null } })?.now, null);
});
