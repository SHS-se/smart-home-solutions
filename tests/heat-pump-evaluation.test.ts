// Every unit, room and reading below is SYNTHETIC; none is a measured household.
import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { compareDraw, electricityByOutdoor } from "../scripts/lib/heat-pump-evaluation.ts";
import { hourlyRoomSeries } from "../supabase/functions/_shared/room-rest-model/hourly.ts";
import { SYNTHETIC_ROOM, syntheticRoomRows } from "../supabase/functions/_shared/room-rest-model/synthetic-room.fixture.ts";
import { hourlySeriesFromHours, roomRestHoursFromSeries } from "../supabase/functions/_shared/room-rest-model/view.ts";

/** A unit that runs six hours every day from 06:00 and draws by the hour of its run: 2,000 W, 1,500 W,
 * 1,200 W, then 800 W, each a third more at 0 °C than at 10 °C. Outdoors swings between the two over ten days. */
function syntheticUnit(weeks: number) {
  const count = weeks * 168, kw = new Float64Array(count), outdoor = new Float64Array(count);
  for (let t = 0; t < count; t++) {
    outdoor[t] = 5 + 5 * Math.sin(2 * Math.PI * t / 240);
    const hour = t % 24 - 6, scale = 1 + (10 - outdoor[t]) / 30;
    kw[t] = hour < 0 || hour >= 6 ? 0.02 : [2, 1.5, 1.2, 0.8, 0.8, 0.8][hour] * scale;
  }
  return { kw, outdoor };
}

Deno.test("the draw by the hour of the run meets the meter where one figure per outdoor temperature cannot", () => {
  const { kw, outdoor } = syntheticUnit(12);
  const result = compareDraw(kw, outdoor, 480_000, 4);
  assertEquals(result.weeks.length, 4);
  assertEquals(result.total.hours, 4 * 7 * 6);
  assertEquals(result.by_run_hour.map(part => part.hours), [28, 28, 28, 84]);
  // One figure per outdoor temperature is the mean of a run: too low in the hour it starts in, too high once steady.
  const [start, , , steady] = result.by_run_hour;
  assert(start.flat_kwh < 0.7 * start.metered_kwh, "the flat draw understates the start");
  assert(steady.flat_kwh > 1.3 * steady.metered_kwh, "the flat draw overstates steady running");
  // Following the run is within the width of an outdoor band of the meter in every hour of the run.
  for (const part of result.by_run_hour) assert(Math.abs(part.run_kwh / part.metered_kwh - 1) < 0.1, `run draw ${part.run_kwh} against ${part.metered_kwh}`);
  assert(result.total.run_error_kwh < 0.3 * result.total.flat_error_kwh);
  // The bands and the weeks each add up to the whole.
  for (const parts of [result.by_band.map(item => item.total), result.weeks.map(item => item.total), result.by_run_hour]) {
    assertAlmostEquals(parts.reduce((sum, part) => sum + part.metered_kwh, 0), result.total.metered_kwh, 1e-9);
  }
});

Deno.test("a week is never predicted from itself, an unknown hour is not scored, and too little history scores nothing", () => {
  const { kw, outdoor } = syntheticUnit(12);
  // The last week draws three times as much. Nothing learned before it can know that.
  const changed = Float64Array.from(kw, (value, t) => t >= 11 * 168 ? value * 3 : value);
  const last = compareDraw(changed, outdoor, 480_000, 1);
  assert(last.total.run_kwh < 0.4 * last.total.metered_kwh);
  // An hour with no meter reading or no outdoor temperature is left out, and never taken to be idle.
  const gaps = Float64Array.from(kw), cold = Float64Array.from(outdoor);
  gaps[11 * 168 + 7] = NaN; cold[11 * 168 + 8] = NaN;
  const partial = compareDraw(gaps, cold, 480_000, 1);
  assertEquals([partial.total.hours, partial.skipped_hours], [7 * 6 - 2, 1]);
  assertEquals(partial.by_run_hour[0].hours, 7);
  assertEquals(compareDraw(kw.subarray(0, 4 * 168), outdoor.subarray(0, 4 * 168), 480_000, 2).weeks.length, 0);
});

Deno.test("the room model's electricity is set beside the meter by the day's outdoor temperature", () => {
  const series = hourlyRoomSeries(syntheticRoomRows(SYNTHETIC_ROOM), SYNTHETIC_ROOM.peers.map(peer => peer.key));
  const rows = electricityByOutdoor(series, {}, 4);
  assert(rows.length >= 2 && rows.every((row, i) => i === 0 || row.band_c > rows[i - 1].band_c));
  const metered = rows.reduce((sum, row) => sum + row.metered_kwh, 0), model = rows.reduce((sum, row) => sum + row.model_kwh, 0);
  // A resistive heater simulated with one figure per kWh: the model asks for what the meter shows.
  assert(Math.abs(model / metered - 1) < 0.1, `${model} against ${metered}`);
  assert(rows.reduce((sum, row) => sum + row.days, 0) <= 28);
});

Deno.test("an export's pieces join into the series they were cut from", () => {
  const series = hourlyRoomSeries(syntheticRoomRows({ ...SYNTHETIC_ROOM, days: 12 }), ["peer-a"]);
  const whole = roomRestHoursFromSeries(series), half = Math.floor(series.room_c.length / 2);
  const cut = (from: number, to: number) => ({ ...whole, start_hour: whole.start_hour + from, room_c: whole.room_c.slice(from, to), outdoor_c: whole.outdoor_c.slice(from, to),
    heater_kw: whole.heater_kw.slice(from, to), undirected_kw: whole.undirected_kw.slice(from, to), solar_w_m2: whole.solar_w_m2.slice(from, to), peer_c: whole.peer_c.map(values => values.slice(from, to)) });
  // Two pieces with a six-hour hole between them, handed over newest first.
  const joined = hourlySeriesFromHours([cut(half + 6, series.room_c.length), cut(0, half)]);
  assertEquals([joined.start_hour, joined.room_c.length], [series.start_hour, series.room_c.length]);
  assertAlmostEquals(joined.room_c[3], series.room_c[3], 0.006);
  assert(Number.isNaN(joined.room_c[half + 2]) && !Number.isNaN(joined.room_c[half + 6]));
  assertAlmostEquals(joined.peer_c[0][half + 9], series.peer_c[0][half + 9], 0.006);
});
