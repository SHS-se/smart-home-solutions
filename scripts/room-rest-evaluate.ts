/**
 * Evaluate the room resting-temperature model against a home's own history.
 *
 *   deno run --no-check --allow-read scripts/room-rest-evaluate.ts <export.json> [--days N] [--half-life D] [--days-ago A] [--location LAT,LON] [--keep-unmoving] [--recorded-direction-only] [--no-fixed-term] [--steady-surroundings] [--connected]
 *
 * <export.json> is the file saved by "Download every room's hourly history" on a
 * room's Model tab. It is PRIVATE household data: keep it outside this
 * repository and never commit it or this script's output.
 *
 * For every room it fits without the last 14 days and prints the day-ahead
 * forecast error against the error of assuming no change, and the metered
 * heating electricity against what the model says the temperatures needed,
 * over the days on which the heater ran.
 * --days keeps only the newest N days; --half-life sets recency weighting.
 * --days-ago A evaluates as if today were A days earlier, hiding everything
 * after that, so the same check can be repeated in another season. --location
 * gives the home's coordinates, which the export does not carry; without them
 * the sun is not modelled, which shows what the sun term changes. --keep-unmoving
 * keeps thermometer readings that do not move, to see what leaving them out changes.
 * --recorded-direction-only counts a heat pump's electricity only where heating
 * was recorded. --no-fixed-term leaves out the loss to a fixed 0 °C.
 * --steady-surroundings keeps the unmeasured surroundings at one temperature all
 * year, as before 1 December 2026, to show what following the weather changes.
 * --connected also prints, for every room and every connected room in the
 * export, how its temperature would be forecast over another room's plan: from
 * its reference hours or by holding its present temperature, with the error of
 * each over its own last 14 days (connected.ts).
 */
import { sliceHourly, withoutUnmovingReadings, type HourlyRoomSeries } from "../supabase/functions/_shared/room-rest-model/hourly.ts";
import { connectedRoomReference, type ConnectedRoomHistory } from "../supabase/functions/_shared/room-rest-model/connected.ts";
import { roomRestViewFromSeries, type RoomRestHours } from "../supabase/functions/_shared/room-rest-model/view.ts";

const [file, ...flags] = Deno.args;
if (!file) throw new Error("Usage: room-rest-evaluate.ts <export.json> [--days N] [--half-life D] [--days-ago A] [--location LAT,LON] [--keep-unmoving] [--recorded-direction-only] [--no-fixed-term]");
const flag = (name: string): number | null => {
  const at = flags.indexOf(name), value = at >= 0 ? Number(flags[at + 1]) : NaN;
  return Number.isFinite(value) && value > 0 ? value : null;
};
const days = flag("--days"), halfLife = flag("--half-life"), daysAgo = flag("--days-ago"), keepUnmoving = flags.includes("--keep-unmoving");
const recordedOnly = flags.includes("--recorded-direction-only"), noFixedTerm = flags.includes("--no-fixed-term"), steady = flags.includes("--steady-surroundings");
const place = (flags[flags.indexOf("--location") + 1] ?? "").split(",").map(Number);
const location = flags.includes("--location") && place.length === 2 && place.every(Number.isFinite) ? { latitude: place[0], longitude: place[1] } : null;
const values = (list: (number | null)[]) => Float64Array.from(list, value => value === null ? NaN : value);

/** Join a room's 90-day pieces into one series; hours no piece covers stay missing. */
function joined(pieces: RoomRestHours[]): HourlyRoomSeries {
  const parts = [...pieces].sort((a, b) => a.start_hour - b.start_hour), peers = parts[parts.length - 1].peers;
  const start = parts[0].start_hour, end = Math.max(...parts.map(part => part.start_hour + part.room_c.length));
  const blank = () => new Float64Array(end - start).fill(NaN);
  const out: HourlyRoomSeries = { start_hour: start, peers, room_c: blank(), outdoor_c: blank(), heater_kw: blank(), undirected_kw: blank(), solar_w_m2: blank(), peer_c: peers.map(blank) };
  for (const part of parts) {
    const at = part.start_hour - start;
    out.room_c.set(values(part.room_c), at);
    out.outdoor_c.set(values(part.outdoor_c), at);
    out.heater_kw.set(values(part.heater_kw), at);
    // Exports made before 29 November 2026 carry no irradiance.
    if (part.solar_w_m2) out.solar_w_m2.set(values(part.solar_w_m2), at);
    // Exports made before the heat pump direction default carry only recorded heating.
    out.undirected_kw.set(values(part.undirected_kw ?? part.heater_kw), at);
    peers.forEach((key, j) => { const from = part.peers.indexOf(key); if (from >= 0) out.peer_c[j].set(values(part.peer_c[from]), at); });
  }
  return out;
}

const newest = (series: HourlyRoomSeries, keepDays: number) => sliceHourly(series, Math.max(0, series.room_c.length - keepDays * 24));
const before = (series: HourlyRoomSeries, ago: number) => sliceHourly(series, 0, Math.max(0, series.room_c.length - ago * 24));

const exported = JSON.parse(await Deno.readTextFile(file)) as { rooms: Record<string, { name?: string; segments: RoomRestHours[] }> };
const show = (value: number | null | undefined, digits = 2) => value === null || value === undefined ? "–" : value.toFixed(digits);
let metered = 0, modelled = 0;
// Each room's own temperature as the model reads it, and each connected room's as the rooms beside it carry it.
const temperatures = new Map<string, { name: string; history: ConnectedRoomHistory }>();
console.log(`${"room".padEnd(24)}${"error °C".padStart(10)}${"no change".padStart(11)}${"meter kWh".padStart(11)}${"model kWh".padStart(11)}${"heated days".padStart(13)}  heater °C/kWh, measured share, sun °C/h in strong sun and its wall, heater delay h, unmoving hours left out, hours assumed heating, connected rooms used`);
for (const [key, room] of Object.entries(exported.rooms).sort()) {
  const whole = joined(room.segments), all = daysAgo ? before(whole, daysAgo) : whole, series = days ? newest(all, days) : all;
  const clean = withoutUnmovingReadings(series).series;
  temperatures.set(key, { name: room.name ?? key, history: clean });
  clean.peers.forEach((peer, j) => { if (!exported.rooms[peer] && !temperatures.has(peer)) temperatures.set(peer, { name: peer, history: { ...clean, room_c: clean.peer_c[j] } }); });
  const view = roomRestViewFromSeries(series, { recency_half_life_days: halfLife, location, ...(keepUnmoving ? { unmoving_hours: 0 } : {}),
    ...(recordedOnly ? { default_heating: false } : {}), ...(noFixedTerm ? { fixed_sink: false } : {}), ...(steady ? { surroundings_follow_outdoor: false } : {}) }), check = view.check, heater = view.model?.heater;
  metered += check?.metered_kwh ?? 0;
  modelled += check?.metered_kwh !== null && check?.metered_kwh !== undefined ? check.model_kwh ?? 0 : 0;
  console.log(`${(room.name ?? key).slice(0, 23).padEnd(24)}${show(check?.forecast_error_c).padStart(10)}${show(check?.unchanged_error_c).padStart(11)}` +
    `${show(check?.metered_kwh, 1).padStart(11)}${show(check?.model_kwh, 1).padStart(11)}${(check ? `${check.heated_days} of ${check.energy_days}` : "–").padStart(13)}  ${show(heater?.c_per_kwh)}, ${show(heater?.measured_share)}, ${show(view.numbers?.sun_c_per_h)} ${view.numbers?.sun_wall ?? ""}, ${show(heater?.lag_h, 1)}, ${view.hours.unmoving ?? 0}, ${view.hours.assumed_heating ?? 0}, [${view.peers.join(", ")}]`);
}
console.log(`${"all rooms".padEnd(24)}${"".padStart(21)}${metered.toFixed(1).padStart(11)}${modelled.toFixed(1).padStart(11)}`);
if (flags.includes("--connected")) {
  console.log(`\n${"as a connected room".padEnd(24)}${"method".padStart(11)}${"reference °C".padStart(14)}${"holding °C".padStart(12)}${"forecasts".padStart(11)}${"table bytes".padStart(13)}`);
  for (const [, { name, history }] of [...temperatures].sort()) {
    const reference = connectedRoomReference(history);
    console.log(`${name.slice(0, 23).padEnd(24)}${(reference?.method ?? "–").padStart(11)}${show(reference?.check?.reference_error_c).padStart(14)}${show(reference?.check?.hold_error_c).padStart(12)}` +
      `${String(reference?.check?.forecasts ?? "–").padStart(11)}${String(reference ? JSON.stringify(reference).length : "–").padStart(13)}`);
  }
}
