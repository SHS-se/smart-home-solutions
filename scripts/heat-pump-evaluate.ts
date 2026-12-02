/**
 * A heat pump's planned electricity against its meter, hour by hour.
 *
 *   deno run --no-check --allow-read scripts/heat-pump-evaluate.ts <export.json> --rooms KEY[,KEY…] [--weeks N] [--location LAT,LON]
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
 * temperature. The rooms not named in --rooms are the control: a slope there
 * is not a heat pump's efficiency.
 */
import { compareDraw, electricityByOutdoor, type DrawTally } from "./lib/heat-pump-evaluation.ts";
import { ROOM_REST_HALF_LIFE_DAYS } from "../supabase/functions/_shared/room-rest-model/fit.ts";
import { withDefaultHeatingDirection } from "../supabase/functions/_shared/room-rest-model/hourly.ts";
import { hourlySeriesFromHours, type RoomRestHours } from "../supabase/functions/_shared/room-rest-model/view.ts";

const [file, ...flags] = Deno.args;
const value = (name: string) => flags.includes(name) ? flags[flags.indexOf(name) + 1] ?? "" : "";
const heatPumps = value("--rooms").split(",").filter(Boolean);
if (!file || !heatPumps.length) throw new Error("Usage: heat-pump-evaluate.ts <export.json> --rooms KEY[,KEY…] [--weeks N] [--location LAT,LON]");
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
console.log(`${"".padEnd(26)}${pad("days", 6)}${pad("meter kWh", 11)}${pad("model kWh", 11)}${pad("", 8)}`);
const options = { recency_half_life_days: ROOM_REST_HALF_LIFE_DAYS, location };
const keys = [...heatPumps, ...Object.keys(exported.rooms).filter(key => !heatPumps.includes(key)).sort()];
for (const key of keys) {
  const room = exported.rooms[key], rows = electricityByOutdoor(hourlySeriesFromHours(room.segments), options, weeks);
  if (!rows.length) continue;
  console.log(`${room.name ?? key}${heatPumps.includes(key) ? " (heat pump)" : ""}`);
  const all = rows.reduce((sum, row) => ({ days: sum.days + row.days, metered_kwh: sum.metered_kwh + row.metered_kwh, model_kwh: sum.model_kwh + row.model_kwh }), { days: 0, metered_kwh: 0, model_kwh: 0 });
  for (const row of [...rows.map(item => ({ label: `  ${band(item.band_c)}`, ...item })), { label: "  all", ...all }]) {
    console.log(`${row.label.padEnd(26)}${pad(row.days, 6)}${pad(row.metered_kwh.toFixed(1), 11)}${pad(row.model_kwh.toFixed(1), 11)}${pad(percent(row.model_kwh, row.metered_kwh), 8)}`);
  }
}
