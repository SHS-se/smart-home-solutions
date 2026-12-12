// Every irradiance below is SYNTHETIC; none is a measured household or a provider's answer.
import { assert, assertEquals } from "@std/assert";
import type { WeatherPoint } from "../weather-cache.ts";
import { fillRoomRestSunlight, RECENT_SUNLIGHT_HOURS, SUNLIGHT_WINDOW_DAYS, sunlightForHours, sunlightWindows, unknownSunlightHours, type SunlightSources } from "./sunlight.ts";

const HOUR = 3_600_000, DAY = 24 * HOUR, HOME = "home", ROOM = "studio";
const LOCATION = { latitude: 59, longitude: 18 };
/** A synthetic provider value for the hour ending at `t`: never the same twice, so a misplaced hour shows. */
const value = (t: number) => (t / HOUR) % 997;

/** An in-memory home: its location, one room's stored days (solar only) and the patch statement. */
function home(storedDays: { day: number; solar_w_m2: (number | null)[] }[], location: typeof LOCATION | null = LOCATION) {
  const days = new Map(storedDays.map(row => [row.day, [...row.solar_w_m2]]));
  const patches: unknown[] = [];
  const iso = (day: number) => new Date(day * DAY).toISOString().slice(0, 10);
  const service = {
    from: (name: string) => {
      const query = {
        select: () => query, eq: () => query, order: () => query,
        maybeSingle: () => Promise.resolve({ data: name === "energy_home_locations" ? location : null, error: null }),
        range: (from: number, to: number) => Promise.resolve({ data: [...days].sort((a, b) => a[0] - b[0]).slice(from, to + 1)
          .map(([day, solar_w_m2]) => ({ day: iso(day), solar_w_m2 })), error: null }),
      };
      return query;
    },
    rpc: (name: string, args: { p_days: { day: string; solar: (number | null)[] }[] }) => {
      assertEquals(name, "patch_energy_room_rest_sunlight");
      patches.push(args.p_days);
      let patched = 0;
      // As the statement does: only unknown hours are written.
      for (const patch of args.p_days) {
        const row = days.get(Math.floor(Date.parse(`${patch.day}T00:00:00Z`) / DAY));
        if (!row) continue;
        patch.solar.forEach((solar, hour) => { if (row[hour] === null && solar !== null) row[hour] = solar; });
        patched++;
      }
      return Promise.resolve({ data: patched, error: null });
    },
  };
  return { service, days, patches };
}

/** A provider that answers every hour in what it is asked for, and records the asks. */
function provider(options: { fails?: "recent" | "archive" | "both" } = {}) {
  const asks: string[] = [];
  const points = (from: number, to: number): WeatherPoint[] => {
    const out: WeatherPoint[] = [];
    for (let t = Math.floor(from / HOUR) * HOUR + HOUR; t <= to; t += HOUR) out.push({ t, v: value(t) });
    return out;
  };
  const sources: SunlightSources = {
    recent: (_service, _location, now) => {
      asks.push("recent");
      if (options.fails === "recent" || options.fails === "both") return Promise.reject(new Error("synthetic outage"));
      return Promise.resolve(points(now.getTime() - 22 * DAY, now.getTime()));
    },
    archive: (_service, _location, from, to) => {
      asks.push(`archive ${from / DAY}-${to / DAY}`);
      if (options.fails === "archive" || options.fails === "both") return Promise.resolve(null);
      return Promise.resolve(points(from, to));
    },
  };
  return { sources, asks };
}

const blank = () => new Array<number | null>(24).fill(null);

Deno.test("a provider point stamps the mean of the hour before it, as the observations' irradiance does", () => {
  const hour = 490_000;
  const found = sunlightForHours([{ t: (hour + 1) * HOUR, v: 120 }, { t: (hour + 3) * HOUR, v: -4 }, { t: (hour + 2) * HOUR, v: NaN }], [hour, hour + 1, hour + 2]);
  assertEquals([...found], [[hour, 120]]);
});

Deno.test("only completed hours with no sunlight are unknown; a stored figure is never asked for again", () => {
  const day = 20_000, now = (day + 1) * DAY + 5 * HOUR + 20 * 60_000;
  const first = blank(); first[10] = 0; first[11] = 250;
  const unknown = unknownSunlightHours([{ day: day + 1, solar_w_m2: blank() }, { day, solar_w_m2: first }], now);
  assertEquals(unknown.length, 22 + 5, "the current hour is not complete");
  assertEquals(unknown[0], day * 24);
  assert(!unknown.includes(day * 24 + 10) && !unknown.includes(day * 24 + 11));
});

Deno.test("older hours are asked for in the same epoch-aligned windows for every room, newest first, none reaching into today", () => {
  const span = SUNLIGHT_WINDOW_DAYS * DAY, now = 700 * span + 3 * DAY + 7 * HOUR;
  const hours = [600 * span / HOUR + 5, 650 * span / HOUR, 650 * span / HOUR + 40, (700 * span + DAY) / HOUR];
  assertEquals(sunlightWindows(hours, now), [[700 * span, 700 * span + 3 * DAY], [650 * span, 651 * span], [600 * span, 601 * span]]);
});

Deno.test("the vacation's unknown sunlight is filled: the recent weeks from the forecast cache, older days from the archive windows", async () => {
  const today = 20_440, now = today * DAY + 9 * HOUR + 30 * 60_000;
  // Ninety days stored, sunlight known until 1 December's 11:00 and unknown after, as the archive was left.
  const stored = Array.from({ length: 90 }, (_, i) => ({ day: today - 89 + i, solar_w_m2: Array.from({ length: 24 }, (_, hour) =>
    i < 50 || (i === 50 && hour < 11) ? 1 + hour : null) }));
  // And one older day with a hole of its own.
  stored[5].solar_w_m2[13] = null;
  const house = home(stored), source = provider();
  const fill = await fillRoomRestSunlight(house.service, HOME, ROOM, now, source.sources);
  const recentFrom = Math.floor(now / HOUR) - RECENT_SUNLIGHT_HOURS;
  // One ask for the recent weeks, one per older window with an unknown hour.
  assertEquals(source.asks.filter(ask => ask === "recent").length, 1);
  assert(source.asks.filter(ask => ask.startsWith("archive")).length <= 3);
  assertEquals(fill.unknown_hours, 0);
  assertEquals(fill.oldest_day, today - 89 + 5);
  for (const [day, solar] of house.days) {
    for (let hour = 0; hour < 24; hour++) {
      const at = day * 24 + hour;
      if (at + 1 > Math.floor(now / HOUR)) { assertEquals(solar[hour], null, "an hour not yet complete stays unknown"); continue; }
      // What was stored is kept; what was unknown is the provider's value for that very hour.
      const before = stored.find(row => row.day === day)!.solar_w_m2[hour];
      assertEquals(solar[hour], before ?? value((at + 1) * HOUR), `${day} ${hour} ${at >= recentFrom ? "recent" : "archive"}`);
    }
  }
  // Repeating finds nothing more to ask for.
  const again = provider();
  assertEquals(await fillRoomRestSunlight(house.service, HOME, ROOM, now, again.sources), { patched_days: 0, oldest_day: null, unknown_hours: 0 });
  assertEquals(again.asks, []);
});

Deno.test("sunlight that cannot be read is never a failure: the hours stay unknown and are asked for at the next sync", async () => {
  const today = 20_440, now = today * DAY + 12 * HOUR;
  const stored = Array.from({ length: 60 }, (_, i) => ({ day: today - 59 + i, solar_w_m2: blank() }));
  const outage = provider({ fails: "both" }), house = home(stored);
  const fill = await fillRoomRestSunlight(house.service, HOME, ROOM, now, outage.sources);
  assertEquals([fill.patched_days, fill.oldest_day], [0, null]);
  assert(fill.unknown_hours > 59 * 24);
  assertEquals(house.patches, []);
  // The recent weeks alone can be read: they are filled and the older days wait.
  const partly = provider({ fails: "archive" });
  const next = await fillRoomRestSunlight(house.service, HOME, ROOM, now, partly.sources);
  assert(next.patched_days >= 21 && next.unknown_hours > 0);
  // Without the home's coordinates nothing is asked for at all.
  const nowhere = provider();
  assertEquals((await fillRoomRestSunlight(home(stored, null).service, HOME, ROOM, now, nowhere.sources)).patched_days, 0);
  assertEquals(nowhere.asks, []);
  // A table that cannot be read is reported, not thrown.
  const broken = { from: () => { throw new Error("synthetic failure"); }, rpc: () => Promise.reject(new Error("unreachable")) };
  assertEquals(await fillRoomRestSunlight(broken, HOME, ROOM, now, nowhere.sources), { patched_days: 0, oldest_day: null, unknown_hours: 0 });
});
