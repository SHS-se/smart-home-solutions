import { assertEquals } from '@std/assert';
import { readRoomRestView, roomKeyLabel } from './room-rest-view.ts';
import { roomRestView } from '../../../supabase/functions/_shared/room-rest-model/view.ts';
import { SYNTHETIC_ROOM, syntheticRoomRows } from '../../../supabase/functions/_shared/room-rest-model/synthetic-room.fixture.ts';

Deno.test('the Model tab reads the resting view a synthetic room produces', () => {
  const rest = JSON.parse(JSON.stringify(roomRestView(syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 45 }), ['peer-a'])));
  const view = readRoomRestView({ rest });
  assertEquals(view?.kind, 'room_rest_v2');
  assertEquals(view?.peers, ['peer-a']);
  assertEquals(view!.check!.daily.length, 14);
  assertEquals(view!.check!.measured_c.length, 14 * 24);
  assertEquals(typeof view!.now?.heater_off_change_c_per_h, 'number');
});

Deno.test('other payloads are not a resting view', () => {
  for (const data of [null, {}, { subscribed: false }, { rest: null }, { rest: { kind: 'room_rest_v2' } }, { rest: { kind: 'room_rest_v1', hours: {} } },
    { room: { trained: true }, response: null, ledgers: [] }]) assertEquals(readRoomRestView(data), null);
});

Deno.test('a room without a label is shown by a readable form of its key', () => {
  assertEquals(roomKeyLabel('entrance_hall'), 'Entrance hall');
  assertEquals(roomKeyLabel('studio'), 'Studio');
});
