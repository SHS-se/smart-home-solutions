import { assertEquals } from '@std/assert';
import { catchUpRoomRestHistory, midnightTicks, readRoomRestSync, readRoomRestView, roomKeyLabel } from './room-rest-view.ts';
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

Deno.test("chart date ticks sit on the home's midnights inside the span, wherever the page is read", () => {
  const clock = (hour: number, timeZone: string) => new Date(hour * 3_600_000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone });
  // A fortnight that begins mid-afternoon, as the held-out check's does.
  const from = Date.UTC(2026, 10, 16, 15) / 3_600_000, to = from + 14 * 24 - 1;
  for (const zone of ['Europe/Stockholm', 'Australia/Perth', 'America/New_York']) {
    const ticks = midnightTicks(from, to, zone);
    assertEquals(ticks.length, 7);
    for (const tick of ticks) assertEquals([clock(tick, zone), tick >= from && tick <= to], ['00:00', true]);
    // Two calendar days apart, and the first is the first midnight after the span begins.
    ticks.slice(1).forEach((tick, index) => assertEquals(tick - ticks[index], 48));
    assertEquals(ticks[0] - from < 24, true);
    assertEquals(midnightTicks(from, to, zone, 1).length, 14);
  }
  // A day with a clock change is 25 hours long, and the ticks stay on midnight.
  const autumn = Date.UTC(2026, 9, 23, 22) / 3_600_000, changed = midnightTicks(autumn, autumn + 72, 'Europe/Stockholm', 1);
  assertEquals(changed.map(tick => tick - autumn), [0, 24, 49]);
  assertEquals(changed.map(tick => clock(tick, 'Europe/Stockholm')), ['00:00', '00:00', '00:00']);
  for (const [a, b] of [[to, from], [NaN, to], [from, Infinity], [0, from]]) assertEquals(midnightTicks(a, b, 'Europe/Stockholm'), []);
});

Deno.test('other payloads are not a resting view', () => {
  for (const data of [null, {}, { subscribed: false }, { rest: null }, { rest: { kind: 'room_rest_v2' } }, { rest: { kind: 'room_rest_v1', hours: {} } },
    { room: { trained: true }, response: null, ledgers: [] }]) assertEquals(readRoomRestView(data), null);
});

Deno.test('a room without a label is shown by a readable form of its key', () => {
  assertEquals(roomKeyLabel('entrance_hall'), 'Entrance hall');
  assertEquals(roomKeyLabel('studio'), 'Studio');
});

Deno.test('older history is requested until none is waiting, and a server that cannot finish is not asked forever', async () => {
  assertEquals(readRoomRestSync({ sync: { reduced_days: 90, pending_days: 12, failed: false } }), { reduced_days: 90, pending_days: 12, failed: false });
  for (const data of [null, {}, { sync: null }, { sync: { pending_days: -1 } }, { sync: { pending_days: 'many' } }]) assertEquals(readRoomRestSync(data), null);
  const replies = (list: unknown[]) => { let at = 0; const seen: number[] = []; return { request: () => Promise.resolve(list[Math.min(at++, list.length - 1)]), seen, asked: () => at }; };
  const sync = (pending_days: number, failed = false) => ({ sync: { reduced_days: 90, pending_days, failed } });
  const done = replies([sync(200), sync(110), sync(20), sync(0)]);
  assertEquals(await catchUpRoomRestHistory(done.request, left => done.seen.push(left)), true);
  assertEquals([done.seen, done.asked()], [[200, 110, 20], 4]);
  // No progress, a failed sync, an unreadable reply and a thrown request all stop at once.
  for (const list of [[sync(50), sync(50)], [sync(50), sync(10, true)], [sync(50), { error: 'unavailable' }]]) {
    const stuck = replies(list);
    assertEquals([await catchUpRoomRestHistory(stuck.request), stuck.asked()], [false, 2]);
  }
  assertEquals(await catchUpRoomRestHistory(() => Promise.reject(new Error('offline'))), false);
  // The request count is bounded even when every reply makes a little progress.
  let left = 1000, asked = 0;
  assertEquals(await catchUpRoomRestHistory(() => { asked++; return Promise.resolve(sync(--left)); }, undefined, undefined, 5), false);
  assertEquals(asked, 5);
  // Leaving the tab stops the requests.
  let stop = false, calls = 0;
  assertEquals(await catchUpRoomRestHistory(() => { calls++; stop = true; return Promise.resolve(sync(40)); }, undefined, () => stop), false);
  assertEquals(calls, 1);
});
