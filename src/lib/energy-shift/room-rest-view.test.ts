import { assertEquals } from '@std/assert';
import { readRoomRestView, steppedDomain } from './room-rest-view.ts';
import { roomRestView } from '../../../supabase/functions/_shared/room-rest-model/view.ts';
import { SYNTHETIC_ROOM, syntheticRoomRows } from '../../../supabase/functions/_shared/room-rest-model/synthetic-room.fixture.ts';

Deno.test('the Model tab reads the resting view a synthetic room produces', () => {
  const rest = JSON.parse(JSON.stringify(roomRestView(syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 30 }), ['peer-a'])));
  const view = readRoomRestView({ rest });
  assertEquals(view?.kind, 'room_rest_v1');
  assertEquals(view?.peers, ['peer-a']);
  assertEquals(view!.days.length > 20 && view!.runs.length > 10 && view!.returns.length > 3, true);
  assertEquals(typeof view!.latest?.rest_c, 'number');
});

Deno.test('other payloads are not a resting view', () => {
  for (const data of [null, {}, { subscribed: false }, { rest: null }, { rest: { kind: 'room_rest_v1' } },
    { room: { trained: true }, response: null, ledgers: [] }]) assertEquals(readRoomRestView(data), null);
});

Deno.test('axis limits enclose their values on whole steps', () => {
  assertEquals(steppedDomain([0.2, 1.7], 1), [0, 2]);
  assertEquals(steppedDomain([3], 1), [3, 4]);
  assertEquals(steppedDomain([], 0.5), [0, 0.5]);
});
