import { assertEquals, assertAlmostEquals, assert } from '@std/assert';
import { scheduleHotWater, VACATION_COLD_AFTER_DAYS, VACATION_RECOVERY_HOURS, VACATION_RESUME_HOURS, WATER_MAX_GAP_MINUTES } from './hot-water-opportunities.ts';
const input = (start = '2026-10-14T00:00:00Z', count = 96) => {
  const starts = Array.from({ length: count }, (_, i) => new Date(Date.parse(start) + i * 900000).toISOString());
  return { starts, timezone: 'UTC', hours: starts.map(() => .25),
    services: [{ id: 'water', device: 'boiler' as const, priority: 1, required_kwh: 6, earliest_start: starts[0], deadline: new Date(Date.parse(starts.at(-1)!) + 900000).toISOString(),
      control: { type: 'duty_cycle' as const, rated_power_w: 3000, expected_power_w_by_slot: starts.map(() => 250) } }],
    other_house_w: starts.map(() => 500), import_price: starts.map((_s, i) => i / 100), export_price: starts.map(() => .1),
    solar_w: starts.map(() => 0), large_load_w: starts.map(() => 0), available_w: starts.map(() => 10000), locked: [], previous_permissions: [] as string[] };
};
const permittedAt = (w: { permitted: boolean[] }) => w.permitted.flatMap((p, i) => p ? [i] : []);
/** The longest stretch, in minutes, between the end of one permitted quarter and the start of the next. */
const longestGap = (w: { permitted: boolean[] }, from = 0) => {
  const at = [from - 1, ...permittedAt(w), w.permitted.length];
  return Math.max(...at.slice(1).map((i, j) => (i - at[j] - 1) * 15));
};
/** Heat never runs ahead of the water drawn (flat forecast, one full day per service). */
const heatsOnlyDrawn = (w: { expected_w: number[] }, drawW: number, owedAtStartWh = 0) => {
  let heat = 0;
  w.expected_w.forEach((watts, i) => { heat += watts / 4; assert(heat <= owedAtStartWh + drawW * (i + 1) / 4 + 1e-6, `quarter ${i}`); });
  return heat / 1000;
};
Deno.test('one run a day heats only the water already drawn', () => {
  const p = input();
  p.large_load_w[0] = 3000;
  p.import_price[24] = -10;
  const w = scheduleHotWater(p);
  // Prices rise through the day: the run is early, outside the large load and the 06:00 peak,
  // and heats what the night drew, not the day's 6 kWh. The evening's water stays owed.
  assertEquals(permittedAt(w), [15, 16, 17, 18, 19, 20, 21, 22, 23, 36, 47]);
  assertEquals(w.expected_w.slice(15, 17), [3000, 1250]);
  assertAlmostEquals(heatsOnlyDrawn(w, 250), 3);
  assertEquals(w.shortfall_minutes, { '2026-10-14': 0 });
});
Deno.test('when heat gets cheaper through the day the evening run heats the day', () => {
  const p = input(); p.import_price = p.starts.map((_s, i) => (96 - i) / 100);
  const w = scheduleHotWater(p);
  assertEquals(w.expected_w.slice(87, 90), [3000, 3000, 3000]);
  assert(w.permitted[49], 'the 12-hour rule still permits 12:15');
  assertAlmostEquals(heatsOnlyDrawn(w, 250), 6);
});
Deno.test('thermostat idle changes no permission and does not create tank debt', () => {
  const p = input(); p.services[0].control.expected_power_w_by_slot.fill(0); p.services[0].required_kwh = 0;
  const w = scheduleHotWater(p);
  assertEquals(w.permitted.filter(Boolean).length, 11);
  assertEquals(w.expected_w.reduce((s, w) => s + w, 0), 0);
});
Deno.test("today's requirement beyond the rest of its forecast is heat already owed", () => {
  const p = input('2026-10-14T12:00:00Z', 48);
  p.services[0].required_kwh = 4; // 3 kWh of forecast remains, so 1 kWh is owed now.
  const w = scheduleHotWater(p);
  assertEquals(w.expected_w.slice(0, 2), [3000, 1500]);
  heatsOnlyDrawn(w, 250, 1000);
});
Deno.test('midday replans retain elapsed opportunities without duplicate credit', () => {
  const p = input('2026-10-14T12:00:00Z', 48);
  p.services[0].required_kwh = 1; // Five of today's six kWh have already been delivered.
  p.previous_permissions = Array.from({ length: 8 }, (_, i) => new Date(Date.parse('2026-10-14T00:00:00Z') + i * 900000).toISOString());
  p.previous_permissions.push(p.previous_permissions[0]);
  const w = scheduleHotWater(p);
  // The last 30 quota minutes are a run at 14:45; 12:00 keeps 02:00 within 12 hours.
  assertEquals(permittedAt(w), [0, 11, 12]);
  assertEquals(w.permission_starts.length, 11);
});
Deno.test('several days each heat what they draw, and the tank carries across midnight', () => {
  const p = input('2026-10-14T00:00:00Z', 288);
  p.services = [3, 5, 7].map((kwh, day) => ({ ...p.services[0], id: `day:${day}`, required_kwh: kwh,
    earliest_start: p.starts[day * 96], deadline: new Date(Date.parse(p.starts[day * 96]) + 86400000).toISOString() }));
  const w = scheduleHotWater(p);
  let heat = 0, drawn = 0;
  w.expected_w.forEach((watts, i) => { heat += watts / 4; drawn += [3, 5, 7][Math.floor(i / 96)] * 1000 / 96; assert(heat <= drawn + 1e-6); });
  for (let day = 0; day < 3; day++) assert(w.permitted.slice(day * 96, (day + 1) * 96).filter(Boolean).length >= 10);
  assertEquals(longestGap(w) <= WATER_MAX_GAP_MINUTES, true);
});
Deno.test('a run is not started where it would have to finish through a headroom obstruction', () => {
  const p = input(); p.import_price = p.starts.map(() => 1); p.import_price[40] = .1;
  assertEquals(scheduleHotWater(p).expected_w.slice(40, 42), [3000, 3000]);
  p.available_w[41] = 0;
  const w = scheduleHotWater(p);
  // The run starts earlier so that it finishes inside the cheap quarter, before the obstruction.
  assertEquals(w.expected_w.slice(37, 42), [3000, 3000, 3000, 1250, 0]);
  assert(w.expected_w.every((watts, i) => watts <= p.available_w[i]));
});
Deno.test('equipment headroom shortfall is explicit, not fabricated permission', () => {
  const p = input(); p.available_w.fill(2000);
  const w = scheduleHotWater(p);
  assertEquals(w.permitted.filter(Boolean).length, 0);
  assertEquals(w.shortfall_minutes['2026-10-14'], 150);
});
Deno.test('DST local days still get 150 permission minutes', () => {
  for (const [start, count] of [['2026-03-28T23:00:00Z', 92], ['2026-10-24T22:00:00Z', 100]] as const) {
    const p = { ...input(start, count), timezone: 'Europe/Stockholm' };
    const w = scheduleHotWater(p);
    assert(w.permitted.filter(Boolean).length >= 10);
    assertEquals(Object.keys(w.shortfall_minutes).length, 1);
  }
});

/** Today's quota is already met and the thermostat idle, so only the 12-hour rule permits. */
const gapOnly = (start: string, count: number) => {
  const p = input(start, count);
  p.services[0].required_kwh = 0; p.services[0].control.expected_power_w_by_slot.fill(0);
  p.previous_permissions = Array.from({ length: 10 }, (_, i) => new Date(Date.parse('2026-10-14T00:00:00Z') + i * 900000).toISOString());
  return p;
};
Deno.test('no more than 12 hours without a permitted quarter, at the cheapest quarter that closes the gap', () => {
  const p = gapOnly('2026-10-14T06:00:00Z', 72);
  p.import_price[26] = -1; p.import_price[40] = -2;
  const w = scheduleHotWater(p);
  // 16:00 is cheaper, but from there the 02:30 to 16:00 gap would be over 12 hours.
  assertEquals(permittedAt(w), [26]);
  assertEquals(longestGap(w) <= WATER_MAX_GAP_MINUTES, true);
});

Deno.test('a gap over a whole day gets the fewest extra quarters', () => {
  const p = input('2026-10-14T00:00:00Z', 192);
  p.services = [0, 1].map(day => ({ ...p.services[0], id: `day:${day}`, required_kwh: 0,
    control: { ...p.services[0].control, expected_power_w_by_slot: p.starts.map(() => 0) },
    earliest_start: p.starts[day * 96], deadline: new Date(Date.parse(p.starts[day * 96]) + 86400000).toISOString() }));
  p.available_w.fill(0, 96);
  for (const i of [120, 132, ...Array.from({ length: 12 }, (_, j) => 180 + j)]) p.available_w[i] = 10000;
  const w = scheduleHotWater(p);
  // 02:30 to 06:00 the next day takes two: 05:30 (06–09 is busy) and 17:45.
  assertEquals(permittedAt(w).filter(i => i >= 10 && i < 120), [22, 71]);
  assertEquals(longestGap(w) <= WATER_MAX_GAP_MINUTES, true);
});

Deno.test('the gap is counted from the latest permission before midnight', () => {
  const p = input('2026-10-14T06:00:00Z', 72);
  p.import_price = p.starts.map((_s, i) => (72 - i) / 100); // The daily run lands in the evening.
  p.previous_permissions = ['2026-10-13T21:45:00Z', '2026-10-13T22:00:00Z', '2026-10-13T08:00:00Z'];
  const w = scheduleHotWater(p);
  const extra = permittedAt(w).filter(i => p.starts[i] < '2026-10-14T18:00:00Z');
  assertEquals(extra.length, 1);
  assert(p.starts[extra[0]] <= '2026-10-14T10:15:00Z', p.starts[extra[0]]);
  // Yesterday's last 12 hours and the latest permission stay in the ledger; older ones go.
  assert(w.permission_starts.includes('2026-10-13T22:00:00Z') && w.permission_starts.includes('2026-10-13T21:45:00Z'));
  assert(!w.permission_starts.includes('2026-10-13T08:00:00Z'));
});

Deno.test('an overdue gap is closed at the first eligible quarter', () => {
  const p = input('2026-10-14T06:00:00Z', 72);
  p.import_price = p.starts.map((_s, i) => (72 - i) / 100);
  p.previous_permissions = ['2026-10-13T12:00:00Z'];
  p.available_w[0] = 1000;
  const w = scheduleHotWater(p);
  assert(!w.permitted[0] && w.permitted[1]);
  assert(w.permission_starts.includes('2026-10-13T12:00:00Z'));
});

Deno.test('a gap quarter is skipped where the run it starts could not finish within headroom', () => {
  const p = gapOnly('2026-10-14T06:00:00Z', 72);
  p.services[0].required_kwh = 4.5; p.services[0].control.expected_power_w_by_slot.fill(250);
  p.import_price = p.starts.map((_s, i) => (72 - i) / 100); // The daily run is late; the gap quarter is wanted at 14:30.
  assertEquals(permittedAt(scheduleHotWater(p)).filter(i => i < 60), [34]);
  p.available_w[35] = 1000;
  const w = scheduleHotWater(p);
  assertEquals(permittedAt(w).filter(i => i < 60), [32]);
  assert(w.expected_w[35] <= 1000);
});

Deno.test('a gap closes only where the heater heats, not at a cheap quarter on a satisfied tank', () => {
  const p = gapOnly('2026-10-14T02:30:00Z', 86); // Quota met by 02:30; the gap runs from there.
  const draws = p.starts.map((_s, i) => i < 47 ? 0 : 250); // Nothing drawn before 14:15.
  p.services[0].control.expected_power_w_by_slot = draws;
  p.services[0].required_kwh = draws.reduce((sum, w) => sum + w / 4000, 0);
  p.import_price = p.starts.map((_s, i) => (86 - i) / 100); // The daily run is late in the evening.
  p.import_price[38] = -1; // 12:00 is cheapest, but the tank has nothing to heat then.
  const w = scheduleHotWater(p);
  assert(!w.permitted[38]);
  assert(w.permitted[48] && w.expected_w[48] >= 50, 'closed at 14:30, the first quarter that heats');
  const heated = w.expected_w.flatMap((watts, i) => watts >= 50 ? [i] : []);
  assertEquals(heated[0] * 15 <= WATER_MAX_GAP_MINUTES, true);
});

// Hot water in a vacation (docs/energy-optimisation/vacation-mode.md). Three synthetic days from
// midnight UTC, a 3 kW boiler and a flat price unless a test sets one.
const DAY = 96, HOUR_MS = 3_600_000;
const away = (from: number, until: number, count = 3 * DAY) => Array.from({ length: count }, (_, i) => i >= from && i < until);
const vacationInput = (endIndex: number | null, offDays: number | null = 30, fromIndex = 0) => {
  const p = input('2026-12-20T00:00:00Z', 3 * DAY);
  p.import_price = p.starts.map(() => 1);
  const end_ms = endIndex === null ? null : Date.parse(p.starts[0]) + endIndex * 900_000;
  const resume = end_ms === null ? null : end_ms - VACATION_RESUME_HOURS * HOUR_MS;
  return { ...p, vacation: { away: away(fromIndex, endIndex ?? 3 * DAY), end_ms,
    start_ms: offDays === null || resume === null ? null : resume - offDays * 24 * HOUR_MS } };
};
const run = (from: number, quarters: number) => Array.from({ length: quarters }, (_, i) => from + i);

Deno.test('deep in a vacation the boiler gets no permission and no day is short of anything', () => {
  for (const p of [vacationInput(null), vacationInput(100 * DAY)]) {
    p.previous_permissions = ['2026-11-25T03:00:00.000Z'];
    const w = scheduleHotWater(p);
    assertEquals(permittedAt(w), []);
    assert(w.expected_w.every(watts => watts === 0));
    assertEquals(Object.values(w.shortfall_minutes), [0, 0, 0]);
    assertEquals(w.vacation, { suspended: p.starts.map(() => true), recovery: null });
  }
});

Deno.test('the tank is reheated once in the last 48 hours, in the best five hours, and the ordinary rules follow it', () => {
  // The vacation ends 60 hours into the plan, so hot water may resume 12 hours in. Electricity is
  // cheapest from 10:00 to 16:00 on the second day, clear of the peak hours.
  const p = vacationInput(240);
  for (let i = DAY + 40; i < DAY + 64; i++) p.import_price[i] = .1;
  const w = scheduleHotWater(p);
  assertEquals(VACATION_RECOVERY_HOURS, 5);
  assertEquals(w.vacation!.recovery, { start: p.starts[DAY + 40], hours: 5 });
  // Off until the run, through the 36 hours of the window before it as well.
  assertEquals(permittedAt(w).filter(i => i < DAY + 40), []);
  assertEquals(w.vacation!.suspended.flatMap((yes, i) => yes ? [i] : []), run(0, DAY + 40));
  // One run of five hours at running power: the 15 kWh a tank at room temperature is taken to need.
  assertEquals(permittedAt(w).filter(i => i < DAY + 60), run(DAY + 40, 20));
  assertEquals(w.expected_w.slice(DAY + 40, DAY + 60), Array(20).fill(3000));
  assert(w.expected_w.slice(0, DAY + 40).every(watts => watts === 0));
  // Then the ordinary schedule: never 12 hours without permission, the daily allowance, and nothing short.
  assert(longestGap({ permitted: w.permitted.slice(DAY + 40) }) <= WATER_MAX_GAP_MINUTES);
  assert(permittedAt(w).filter(i => i >= 2 * DAY).length * 15 >= 150);
  assertEquals(Object.values(w.shortfall_minutes), [0, 0, 0]);
  // Nobody is home until the end: the only heat before it is the run. Water is drawn again after it.
  assertAlmostEquals(w.expected_w.slice(0, 240).reduce((sum, watts) => sum + watts / 4, 0), 15_000);
  assert(w.expected_w.slice(240).some(watts => watts > 0));
});

Deno.test('the reheating run keeps the preferences of every run: clear of large loads and the peak hours before price', () => {
  const p = vacationInput(240);
  // Cheapest of all across the evening peak of the first day inside the window, and while the car charges.
  for (let i = 72; i < 96; i++) p.import_price[i] = .01;
  for (let i = DAY + 8; i < DAY + 20; i++) { p.import_price[i] = .01; p.large_load_w[i] = 7000; }
  for (let i = DAY + 40; i < DAY + 64; i++) p.import_price[i] = .1;
  const w = scheduleHotWater(p);
  assertEquals(w.vacation!.recovery!.start, p.starts[DAY + 40]);
});

Deno.test('a tank off for half a week is taken to be half as cold, and a vacation within the 48 hours suspends nothing', () => {
  const half = scheduleHotWater(vacationInput(240, VACATION_COLD_AFTER_DAYS / 2));
  assertEquals(half.vacation!.recovery!.hours, 2.5);
  assertEquals(half.expected_w.filter(watts => watts === 3000).length, 10);
  // How long it has been off is not known when the vacation began "from now": taken to be fully cold.
  assertEquals(scheduleHotWater(vacationInput(240, null)).vacation!.recovery!.hours, 5);
  // A weekend away: 36 hours in all. No water is drawn, the allowance and the 12-hour rule go on.
  const p = vacationInput(160, null, 16);
  p.vacation.start_ms = Date.parse(p.starts[16]);
  const weekend = scheduleHotWater(p);
  assertEquals(weekend.vacation, { suspended: p.starts.map(() => false), recovery: null });
  assert(permittedAt(weekend).filter(i => i >= DAY && i < 160).length * 15 >= 150, 'the allowance of the day away');
  assert(weekend.expected_w.slice(48, 160).every(watts => watts === 0), 'no water is drawn, so nothing is heated');
  assertEquals(Object.values(weekend.shortfall_minutes), [0, 0, 0]);
});

Deno.test('a replan during the run continues it, and one after it is back on the ordinary rules', () => {
  // The plan starts 14 hours into the window; the run began two hours ago.
  const during = vacationInput(136);
  during.previous_permissions = run(0, 8).map(i => new Date(Date.parse(during.starts[0]) - (8 - i) * 900_000).toISOString());
  const w = scheduleHotWater(during);
  assertEquals(w.vacation!.recovery, { start: during.starts[0], hours: 3 });
  assertEquals(w.expected_w.slice(0, 13), [...Array(12).fill(3000), 0]);
  assertEquals(w.vacation!.suspended.some(Boolean), false);
  // Five hours of permission inside the window: the tank is taken to be hot again.
  const after = vacationInput(136);
  after.previous_permissions = run(0, 20).map(i => new Date(Date.parse(after.starts[0]) - (30 - i) * 900_000).toISOString());
  const done = scheduleHotWater(after);
  assertEquals(done.vacation, { suspended: after.starts.map(() => false), recovery: null });
  assert(permittedAt(done).filter(i => i < DAY).length * 15 >= 150, 'the daily allowance again');
  assert(done.expected_w.slice(0, 136).every(watts => watts === 0), 'nobody is home to draw water');
  assertEquals(Object.values(done.shortfall_minutes), [0, 0, 0]);
});

Deno.test('a committed start of the run is kept, and the run goes on from it', () => {
  const p = vacationInput(240);
  for (let i = DAY + 40; i < DAY + 64; i++) p.import_price[i] = .1;
  const locked: typeof p.locked = [];
  for (const i of run(60, 4)) (locked as unknown[])[i] = { start: p.starts[i], boiler_permitted: true, boiler_expected_w: 3000 };
  const w = scheduleHotWater({ ...p, locked });
  assertEquals(w.vacation!.recovery!.start, p.starts[60]);
  assertEquals(w.expected_w.slice(60, 81), [...Array(20).fill(3000), 0]);
  assertEquals(permittedAt(w).filter(i => i < 60), []);
});

Deno.test('where no stretch can hold the run in one piece the boiler is back on its ordinary rules with the heat owed', () => {
  // The house can spare the boiler's 3 kW for four hours in every eight: never five together.
  const p = vacationInput(240);
  p.available_w = p.starts.map((_s, i) => Math.floor(i / 16) % 2 === 0 ? 10_000 : 1000);
  const w = scheduleHotWater(p);
  assertEquals(w.vacation!.recovery, { start: p.starts[48], hours: 5 });
  assertEquals(permittedAt(w).filter(i => i < 48), []);
  assertEquals(w.vacation!.suspended.flatMap((yes, i) => yes ? [i] : []), run(0, 48));
  // The ordinary rules do not start a run that must finish through an obstruction either, so nothing
  // is fabricated: no quarter is planned beyond what the house can spare, and the days say they are short.
  assert(w.expected_w.every((watts, i) => watts <= p.available_w[i] + 1e-6));
  assert(Object.values(w.shortfall_minutes).every(minutes => minutes > 0));
});

Deno.test('a plan that does not reach the end of the vacation leaves the run to a later plan that does', () => {
  // The window opens two hours before the plan ends: no five hours of it can be seen yet.
  const p = vacationInput(3 * DAY - 8 + 192);
  const w = scheduleHotWater(p);
  assertEquals(w.vacation, { suspended: p.starts.map(() => true), recovery: null });
  assertEquals(permittedAt(w), []);
  assertEquals(Object.values(w.shortfall_minutes), [0, 0, 0]);
});

Deno.test('the morning of the day of leaving is an ordinary morning', () => {
  // Leaving at 10:00 on the first day for a month.
  const p = vacationInput(100 * DAY, 30, 40);
  const w = scheduleHotWater(p);
  const morning = permittedAt(w).filter(i => i < 40);
  assert(morning.length * 15 >= 150, 'the daily allowance, before leaving');
  assertEquals(permittedAt(w).filter(i => i >= 40), []);
  assert(w.expected_w.slice(0, 40).some(watts => watts > 0), 'the night\'s water is heated');
  assert(w.expected_w.slice(40).every(watts => watts === 0));
  assertEquals(Object.values(w.shortfall_minutes), [0, 0, 0]);
});

Deno.test('with no vacation the schedule is what it was', () => {
  const p = input('2026-12-20T00:00:00Z', 3 * DAY);
  const plain = scheduleHotWater(p);
  for (const vacation of [undefined, null, { away: p.starts.map(() => false), start_ms: null, end_ms: null }]) {
    const { vacation: _said, ...same } = scheduleHotWater({ ...p, vacation });
    assertEquals(same, plain);
  }
});
