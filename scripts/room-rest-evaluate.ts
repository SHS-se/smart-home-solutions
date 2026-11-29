/**
 * Evaluate the room resting-temperature model against a home's own history.
 *
 *   deno run --no-check --allow-read scripts/room-rest-evaluate.ts <export.json> [--days N] [--half-life D] [--days-ago A]
 *
 * <export.json> is the file saved by "Download every room's hourly history" on a
 * room's Model tab. It is PRIVATE household data: keep it outside this
 * repository and never commit it or this script's output.
 *
 * For every room it fits without the last 14 days and prints the day-ahead
 * forecast error against the error of assuming no change, and the metered
 * heating electricity against what the model says the temperatures needed.
 * --days keeps only the newest N days; --half-life sets recency weighting.
 * --days-ago A evaluates as if today were A days earlier, hiding everything
 * after that, so the same check can be repeated in another season.
 */
import type { HourlyRoomSeries } from "../supabase/functions/_shared/room-rest-model/hourly.ts";
import { roomRestViewFromSeries, type RoomRestHours } from "../supabase/functions/_shared/room-rest-model/view.ts";

const [file, ...flags] = Deno.args;
if (!file) throw new Error("Usage: room-rest-evaluate.ts <export.json> [--days N] [--half-life D] [--days-ago A]");
const flag = (name: string): number | null => {
  const at = flags.indexOf(name), value = at >= 0 ? Number(flags[at + 1]) : NaN;
  return Number.isFinite(value) && value > 0 ? value : null;
};
const days = flag("--days"), halfLife = flag("--half-life"), daysAgo = flag("--days-ago");
const values = (list: (number | null)[]) => Float64Array.from(list, value => value === null ? NaN : value);

/** Join a room's 90-day pieces into one series; hours no piece covers stay missing. */
function joined(pieces: RoomRestHours[]): HourlyRoomSeries {
  const parts = [...pieces].sort((a, b) => a.start_hour - b.start_hour), peers = parts[parts.length - 1].peers;
  const start = parts[0].start_hour, end = Math.max(...parts.map(part => part.start_hour + part.room_c.length));
  const blank = () => new Float64Array(end - start).fill(NaN);
  const out: HourlyRoomSeries = { start_hour: start, peers, room_c: blank(), outdoor_c: blank(), heater_kw: blank(), peer_c: peers.map(blank) };
  for (const part of parts) {
    const at = part.start_hour - start;
    out.room_c.set(values(part.room_c), at);
    out.outdoor_c.set(values(part.outdoor_c), at);
    out.heater_kw.set(values(part.heater_kw), at);
    peers.forEach((key, j) => { const from = part.peers.indexOf(key); if (from >= 0) out.peer_c[j].set(values(part.peer_c[from]), at); });
  }
  return out;
}

function newest(series: HourlyRoomSeries, keepDays: number): HourlyRoomSeries {
  const from = Math.max(0, series.room_c.length - keepDays * 24), cut = (list: Float64Array) => list.subarray(from);
  return { ...series, start_hour: series.start_hour + from, room_c: cut(series.room_c), outdoor_c: cut(series.outdoor_c),
    heater_kw: cut(series.heater_kw), peer_c: series.peer_c.map(cut) };
}

function before(series: HourlyRoomSeries, ago: number): HourlyRoomSeries {
  const to = Math.max(0, series.room_c.length - ago * 24), cut = (list: Float64Array) => list.subarray(0, to);
  return { ...series, room_c: cut(series.room_c), outdoor_c: cut(series.outdoor_c), heater_kw: cut(series.heater_kw), peer_c: series.peer_c.map(cut) };
}

const exported = JSON.parse(await Deno.readTextFile(file)) as { rooms: Record<string, { name?: string; segments: RoomRestHours[] }> };
const show = (value: number | null | undefined, digits = 2) => value === null || value === undefined ? "–" : value.toFixed(digits);
let metered = 0, modelled = 0;
console.log(`${"room".padEnd(24)}${"error °C".padStart(10)}${"no change".padStart(11)}${"meter kWh".padStart(11)}${"model kWh".padStart(11)}  heater °C/kWh, measured share, connected rooms used`);
for (const [key, room] of Object.entries(exported.rooms).sort()) {
  const whole = joined(room.segments), all = daysAgo ? before(whole, daysAgo) : whole, series = days ? newest(all, days) : all;
  const view = roomRestViewFromSeries(series, { recency_half_life_days: halfLife }), check = view.check, heater = view.model?.heater;
  metered += check?.metered_kwh ?? 0;
  modelled += check?.metered_kwh !== null && check?.metered_kwh !== undefined ? check.model_kwh ?? 0 : 0;
  console.log(`${(room.name ?? key).slice(0, 23).padEnd(24)}${show(check?.forecast_error_c).padStart(10)}${show(check?.unchanged_error_c).padStart(11)}` +
    `${show(check?.metered_kwh, 1).padStart(11)}${show(check?.model_kwh, 1).padStart(11)}  ${show(heater?.c_per_kwh)}, ${show(heater?.measured_share)}, [${view.peers.join(", ")}]`);
}
console.log(`${"all rooms".padEnd(24)}${"".padStart(21)}${metered.toFixed(1).padStart(11)}${modelled.toFixed(1).padStart(11)}`);
