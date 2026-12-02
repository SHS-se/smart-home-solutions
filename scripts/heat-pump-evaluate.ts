/**
 * A heat pump's planned electricity against its meter, hour by hour.
 *
 *   deno run --no-check --allow-read scripts/heat-pump-evaluate.ts <export.json> --rooms KEY[,KEY…] [--weeks N] [--location LAT,LON] [--outdoor-weight H]
 *
 * <export.json> is the file saved by "Download every room's hourly history" on a
 * room's Model tab. It is PRIVATE household data: keep it outside this
 * repository and never commit it or this script's output.
 *
 * --rooms names the rooms heated by a heat pump, by the room keys in the export.
 * The export carries one meter per room, so a room with a second heater beside
 * its heat pump is not a clean reading of the unit. --weeks is how many rolling
 * held-out weeks to score (default 8); each is predicted from the history
 * before it. --location gives the home's coordinates, which the export does not
 * carry: with them a heat pump's electricity of unrecorded direction counts as
 * heating outside summer, as in the room model, and the sun is modelled.
 *
 * First table, per heat pump room: over the hours the unit ran, the meter
 * against the draw as planned until 2 December 2026 (one figure per outdoor
 * temperature) and since (by the hour of the run), by the hour of the run and
 * by outdoor band. The start hour usually begins part-way through its clock
 * hour while the plan counts a whole hour of starting, so the run-following
 * draw reads high in that row; a plan starts on a quarter and counts only the
 * quarters it heats.
 *
 * Second table, every room with a heater: the electricity the room model says
 * the measured temperatures needed against the meter, by the day's mean outdoor
 * temperature, with the heater's warming per kWh as one figure and as a line in
 * the outdoor temperature. The line is fitted here for every room, though the
 * stored fits learn it only for a heat pump: the rooms not named in --rooms are
 * the control, and a line that is not level there is not a heat pump's
 * efficiency. Each room's line from its whole history is printed, then its
 * error per heated day and its day-ahead temperature forecast, before and
 * after. --outdoor-weight sets how many hours of full-power heating the default
 * of "no line" counts as (fit.ts, DEFAULT_OUTDOOR_WEIGHT_H), to repeat the
 * comparison that chose it.
 */
import { compareDraw, reviewRoomElectricity, type DrawTally } from "./lib/heat-pump-evaluation.ts";
import { ROOM_REST_HALF_LIFE_DAYS } from "../supabase/functions/_shared/room-rest-model/fit.ts";
import { heaterCPerKwh } from "../supabase/functions/_shared/room-rest-model/forecast.ts";
import { withDefaultHeatingDirection } from "../supabase/functions/_shared/room-rest-model/hourly.ts";
import { fitRoomRestHistory, hourlySeriesFromHours, type RoomRestHours } from "../supabase/functions/_shared/room-rest-model/view.ts";

const [file, ...flags] = Deno.args;
const value = (name: string) => flags.includes(name) ? flags[flags.indexOf(name) + 1] ?? "" : "";
const heatPumps = value("--rooms").split(",").filter(Boolean);
if (!file || !heatPumps.length) throw new Error("Usage: heat-pump-evaluate.ts <export.json> --rooms KEY[,KEY…] [--weeks N] [--location LAT,LON] [--outdoor-weight H]");
const weeks = Number(value("--weeks")) > 0 ? Math.floor(Number(value("--weeks"))) : 8;
const place = value("--location").split(",").map(Number);
const location = place.length === 2 && place.every(Number.isFinite) ? { latitude: place[0], longitude: place[1] } : null;

const exported = JSON.parse(await Deno.readTextFile(file)) as { rooms: Record<string, { name?: string; segments: RoomRestHours[] }> };
for (const key of heatPumps) if (!exported.rooms[key]) throw new Error(`No room "${key}" in the export; its rooms are ${Object.keys(exported.rooms).sort().join(", ")}`);
const pad = (text: string | number, width: number) => String(text).padStart(width);
const percent = (part: number, whole: number) => whole > 0 ? `${part >= whole ? "+" : "−"}${Math.abs((part / whole - 1) * 100).toFixed(0)} %` : "–";
const drawRow = (label: string, part: DrawTally) => `${label.padEnd(22)}${pad(part.hours, 7)}${pad(part.metered_kwh.toFixed(1), 11)}` +
  `${pad(part.flat_kwh.toFixed(1), 10)}${pad(percent(part.flat_kwh, part.metered_kwh), 8)}${pad(part.run_kwh.toFixed(1), 10)}${pad(percent(part.run_kwh, part.metered_kwh), 8)}` +
  `${pad(part.hours ? (part.flat_error_kwh / part.hours * 1000).toFixed(0) : "–", 10)}${pad(part.hours ? (part.run_error_kwh / part.hours * 1000).toFixed(0) : "–", 10)}`;
const drawHead = `${"".padEnd(22)}${pad("hours", 7)}${pad("meter kWh", 11)}${pad("flat kWh", 10)}${pad("", 8)}${pad("run kWh", 10)}${pad("", 8)}${pad("flat ±W", 10)}${pad("run ±W", 10)}`;
const RUN_HOURS = ["hour it starts in", "hour after", "third hour", "after that"];
const band = (band_c: number) => `${band_c} to ${band_c + 5} °C`;
const day = (hour: number) => new Date(hour * 3_600_000).toISOString().slice(0, 10);

console.log(`Planned draw against the meter over the hours the unit ran, ${weeks} rolling held-out weeks.`);
console.log(`"flat": one figure per outdoor temperature, as planned until 2 December 2026. "run": by the hour of the run, as planned since. ±W: mean hourly error.\n`);
for (const key of heatPumps) {
  const room = exported.rooms[key], series = withDefaultHeatingDirection(hourlySeriesFromHours(room.segments), location?.latitude).series;
  const result = compareDraw(series.heater_kw, series.outdoor_c, series.start_hour, weeks);
  console.log(`${room.name ?? key}\n${drawHead}`);
  console.log(drawRow("all running hours", result.total));
  result.by_run_hour.forEach((part, hour) => console.log(drawRow(`  ${RUN_HOURS[hour]}`, part)));
  for (const item of result.by_band) console.log(drawRow(`  ${band(item.band_c)}`, item.total));
  for (const week of result.weeks) console.log(drawRow(`  week from ${day(week.from_hour)}`, week.total));
  if (result.skipped_hours) console.log(`  ${result.skipped_hours} running hours left out: outdoor temperature unknown`);
  console.log("");
}

console.log(`The room model's electricity against the meter by the day's mean outdoor temperature, ${weeks} rolling held-out weeks, days on which the heater ran.`);
console.log(`"one figure": the heater warms the room by one figure per kWh. "by outdoor": its warming per kWh is a line in the outdoor temperature,`);
console.log(`fitted here for EVERY room: for a room without a heat pump that is the control, and its line should be level.\n`);
const options = { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS, location };
const weight = flags.includes("--outdoor-weight") && Number(value("--outdoor-weight")) >= 0 ? Number(value("--outdoor-weight")) : undefined;
const followed = { ...options, heater_follows_outdoor: true, ...(weight === undefined ? {} : { default_outdoor_weight_h: weight }) };
const keys = [...heatPumps, ...Object.keys(exported.rooms).filter(key => !heatPumps.includes(key)).sort()];
const summary: string[] = [];
for (const key of keys) {
  const room = exported.rooms[key], recorded = hourlySeriesFromHours(room.segments);
  const before = reviewRoomElectricity(recorded, options, weeks), after = reviewRoomElectricity(recorded, followed, weeks);
  if (!before.bands.length) continue;
  const name = `${room.name ?? key}${heatPumps.includes(key) ? " (heat pump)" : ""}`;
  // The line the whole history gives, as the stored fit would state it.
  const model = fitRoomRestHistory(recorded, followed).model, line = model?.heater?.outdoor;
  const learned = !model?.heater ? "no heater in the model" : !line ? `${model.heater.c_per_kwh.toFixed(2)} °C per kWh at every outdoor temperature`
    : `${heaterCPerKwh(model, line.from_c).toFixed(2)} °C per kWh at ${line.from_c.toFixed(0)} °C, ${heaterCPerKwh(model, line.to_c).toFixed(2)} at ${line.to_c.toFixed(0)} °C ` +
      `(${(line.c_per_kwh_per_c / heaterCPerKwh(model, line.to_c) * 100).toFixed(1)} % of the warm figure per °C)`;
  console.log(`${name}: ${learned}`);
  console.log(`${"".padEnd(26)}${pad("days", 6)}${pad("meter kWh", 11)}${pad("one figure", 12)}${pad("", 8)}${pad("by outdoor", 12)}${pad("", 8)}`);
  const row = (label: string, days: number, metered: number, a: number, b: number) =>
    console.log(`${label.padEnd(26)}${pad(days, 6)}${pad(metered.toFixed(1), 11)}${pad(a.toFixed(1), 12)}${pad(percent(a, metered), 8)}${pad(b.toFixed(1), 12)}${pad(percent(b, metered), 8)}`);
  for (const item of before.bands) row(`  ${band(item.band_c)}`, item.days, item.metered_kwh, item.model_kwh, after.bands.find(other => other.band_c === item.band_c)?.model_kwh ?? NaN);
  row("  all", before.days, before.metered_kwh, before.model_kwh, after.model_kwh);
  const perDay = (review: typeof before) => review.days ? (review.error_kwh / review.days).toFixed(2) : "–";
  const degrees = (review: typeof before) => review.forecast_error_c === null ? "–" : review.forecast_error_c.toFixed(2);
  console.log(`  error per heated day ${perDay(before)} → ${perDay(after)} kWh; day-ahead forecast ${degrees(before)} → ${degrees(after)} °C (unchanged ${before.unchanged_error_c?.toFixed(2) ?? "–"})\n`);
  summary.push(`${name.padEnd(34)}${pad(before.metered_kwh.toFixed(0), 8)}${pad(perDay(before), 10)}${pad(perDay(after), 10)}${pad(degrees(before), 9)}${pad(degrees(after), 9)}  ${learned}`);
}
console.log(`${"".padEnd(34)}${pad("meter", 8)}${pad("kWh/day", 10)}${pad("→", 10)}${pad("°C", 9)}${pad("→", 9)}`);
for (const line of summary) console.log(line);
