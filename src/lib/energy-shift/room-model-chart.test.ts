// SYNTHETIC series; no household data.
import { assert, assertAlmostEquals, assertEquals } from '@std/assert';
import { alignedForecast, clampWindow, heatSources, hourlyPath, pinchWindow, scoreForecasts, zoomWindow } from './room-model-chart.ts';

const COUNT = 336, ALL = { from: 0, to: 335 };

Deno.test('a chart window never leaves its series and never shows less than a day', () => {
  assertEquals(clampWindow({ from: -10, to: 90 }, COUNT), { from: 0, to: 100 });
  assertEquals(clampWindow({ from: 300, to: 400 }, COUNT), { from: 235, to: 335 });
  assertEquals(clampWindow({ from: 50, to: 51 }, COUNT), { from: 50, to: 74 });
  assertEquals(clampWindow({ from: 0, to: 900 }, COUNT), ALL);
  // A series shorter than a day is shown whole.
  assertEquals(clampWindow({ from: 3, to: 5 }, 10), { from: 0, to: 9 });
  const near = zoomWindow(ALL, COUNT, 2, 100);
  assertAlmostEquals((100 - near.from) / (near.to - near.from), 100 / 335, 1e-9);
  assertEquals(zoomWindow(near, COUNT, 0.1, 100), ALL);
  assertEquals(zoomWindow(ALL, COUNT, NaN, 100), ALL);
});

Deno.test('two fingers keep the hours they were put on: together they pan, apart they zoom', () => {
  const start = { from: 100, to: 200 }, hourAt = (window: { from: number; to: number }, x: number) => window.from + (x - 40) / 300 * (window.to - window.from);
  const panned = pinchWindow(start, COUNT, [100, 200], [160, 260], 40, 300);
  assertAlmostEquals(panned.to - panned.from, 100, 1e-9);
  assertAlmostEquals(panned.from, 80, 1e-9);
  const zoomed = pinchWindow(start, COUNT, [140, 240], [90, 290], 40, 300);
  assertAlmostEquals(zoomed.to - zoomed.from, 50, 1e-9);
  for (const [before, after] of [[140, 90], [240, 290]]) assertAlmostEquals(hourAt(start, before), hourAt(zoomed, after), 1e-9);
  // Fingers put down crosswise or on top of each other never turn the chart round or blow it up.
  for (const [began, now] of [[[240, 140], [290, 90]], [[150, 150], [150, 300]], [[150, 155], [10, 300]]] as [[number, number], [number, number]][]) {
    const window = pinchWindow(start, COUNT, began, now, 40, 300);
    assert(window.from >= 0 && window.to <= 335 && window.to - window.from >= 24, JSON.stringify(window));
  }
});

Deno.test('a forecast line starts again each day, and a missing hour is a gap', () => {
  const at = (value: number) => value;
  assertEquals(hourlyPath([1, 2, null, 3, 4], at, at), 'M0 1L1 2M3 3L4 4');
  assertEquals(hourlyPath([1, 2, 3, 4], at, at, 2), 'M0 1L1 2M2 3L3 4');
});

const check = (start: number, model: (number | null)[]) => ({ start_hour: start, model_c: model, measured_c: Array.from({ length: 48 }, () => 10) }) as never;

Deno.test('two models are scored on the hours both forecast, on the scale where 1 °C or more is 0', () => {
  const own = Array.from({ length: 48 }, (_, i): number | null => i < 24 ? 10.5 : 13), trial = Array.from({ length: 48 }, (_, i): number | null => i < 24 ? 10.2 : null);
  const line = alignedForecast(check(480, own), check(480, trial))!, [a, b] = scoreForecasts(Array(48).fill(10), [own, line]);
  assertAlmostEquals(a!.error_c, 0.5, 1e-9); assertAlmostEquals(b!.error_c, 0.2, 1e-9); assertAlmostEquals(b!.match, 0.8, 1e-9);
  assertAlmostEquals(scoreForecasts(Array(48).fill(10), [own])[0]!.error_c, 1.75, 1e-9);
  assertEquals(scoreForecasts(Array(48).fill(10), [own])[0]!.match, 0);
  assertEquals(scoreForecasts([null, null], [[1, 2]]), [null]);
  // A trial over other days lines up by its hours; one whose days begin at another hour is not the same forecasts.
  assertEquals(alignedForecast(check(480, own), check(456, [...Array(24).fill(9), ...own.slice(0, 24)]))!.slice(0, 24), own.slice(0, 24));
  assertEquals(alignedForecast(check(480, own), check(481, trial)), null);
  assertEquals(alignedForecast(check(480, own), null), null);
});

Deno.test('what warmed the room adds up, for a day and for an average day', () => {
  const day = (hour: number, scale: number) => ({ hour, hours: 23, heater_c: 2 * scale, outdoor_c: -6 * scale, solar_c: 0.5 * scale, background_c: 1 * scale, peers_c: [0.2 * scale, -1.5 * scale, 3 * scale], measured_c: -1, modeled_c: -0.8 * scale });
  const view = { peers: ['attic', 'store', 'study'], check: { breakdown: [day(480, 1), day(504, 3)] } } as never;
  const average = heatSources(view, null)!, first = heatSources(view, 480)!;
  assertEquals(average.rooms.map(room => room.key), ['study', 'store', 'attic']);
  assertEquals([average.days, first.days], [2, 1]);
  for (const part of [average, first]) assertAlmostEquals(part.heater_c + part.sun_c + part.unexplained_c + part.outdoor_c + part.rooms.reduce((sum, room) => sum + room.c, 0), part.modeled_c, 1e-9);
  assertAlmostEquals(average.outdoor_c, -12, 1e-9);
  assertEquals(heatSources(view, 528), null);
  assertEquals(heatSources({ peers: [], check: null } as never, null), null);
});
