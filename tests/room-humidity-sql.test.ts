import { PGlite } from "npm:@electric-sql/pglite@0.3.14";
import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { parseRoomHumidity } from "../supabase/functions/_shared/room-humidity.ts";
import { humidityFromDays } from "../supabase/functions/_shared/room-rest-model/humidity.ts";
import { newestRoomHumidity } from "../supabase/functions/_shared/room-rest-model/capture.ts";

// Synthetic rooms and readings only; no household data.
Deno.test("room humidity is stored by room and day, an arriving hour replacing the stored one and an unknown hour erasing nothing", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE TABLE public.homes(id uuid PRIMARY KEY, customer_id uuid);
      CREATE FUNCTION public.energy_home_matches_customer(uuid, uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
        AS $$ SELECT EXISTS(SELECT FROM public.homes WHERE id = $1 AND customer_id = $2) $$;
    `);
    await db.exec(await Deno.readTextFile(new URL("../supabase/migrations/20261203120000_room_humidity_days.sql", import.meta.url)));
    const home = "00000000-0000-4000-8000-000000000001", customer = "00000000-0000-4000-8000-000000000002";
    const other = "00000000-0000-4000-8000-000000000003", otherCustomer = "00000000-0000-4000-8000-000000000004";
    await db.query("INSERT INTO homes VALUES ($1,$2),($3,$4)", [home, customer, other, otherCustomer]);
    const from = Date.parse("2026-01-01T00:00:00Z"), to = Date.parse("2026-12-04T00:00:00Z");
    const record = async (homeId: string, customerId: string, runs: unknown) => (await db.query<{ stored: number }>(
      "SELECT record_energy_room_humidity($1,$2,$3::jsonb) AS stored", [homeId, customerId, JSON.stringify(parseRoomHumidity(runs, from, to).days)])).rows[0].stored;
    const stored = async (homeId: string, room: string) => (await db.query<{ day: string; mean_pct: (number | null)[]; max_pct: (number | null)[] }>(
      "SELECT day::text, mean_pct, max_pct FROM energy_room_humidity_days WHERE home_id = $1 AND room_key = $2 ORDER BY day", [homeId, room])).rows
      // This driver reads a NULL array element as NaN; the hosted API returns null.
      .map(row => ({ ...row, mean_pct: row.mean_pct.map(unknown), max_pct: row.max_pct.map(unknown) }));
    const unknown = (value: number | null) => value === null || Number.isNaN(value) ? null : value;

    await db.exec("SET ROLE service_role");
    // A run across midnight with an unknown hour in it: two day rows, three hours.
    assertEquals(await record(home, customer, [{ room_key: "study", start: "2026-12-01T22:00:00Z", mean_pct: [41, null, 43.5, 44], max_pct: [42, null, 47, null] }]), 3);
    let rows = await stored(home, "study");
    assertEquals(rows.map(row => row.day), ["2026-12-01", "2026-12-02"]);
    assertEquals([rows[0].mean_pct.length, rows[0].mean_pct[22], rows[0].max_pct[22], rows[0].mean_pct[23], rows[1].mean_pct[0], rows[1].max_pct[0], rows[1].mean_pct[1], rows[1].max_pct[1]],
      [24, 41, 42, null, 43.5, 47, 44, null]);

    // The late hour arrives, one stored hour is corrected, and the hours not sent again are untouched.
    assertEquals(await record(home, customer, [{ room_key: "study", start: "2026-12-01T23:00:00Z", mean_pct: [42.5, 45], max_pct: [43, null] }]), 2);
    rows = await stored(home, "study");
    assertEquals([rows[0].mean_pct[22], rows[0].max_pct[22], rows[0].mean_pct[23], rows[0].max_pct[23]], [41, 42, 42.5, 43]);
    // A corrected hour takes its highest reading with it, even an unknown one; its neighbour keeps both.
    assertEquals([rows[1].mean_pct[0], rows[1].max_pct[0], rows[1].mean_pct[1], rows[1].max_pct[1]], [45, null, 44, null]);

    // What is stored reads back onto the hours of a series.
    const read = humidityFromDays(rows, Math.floor(Date.parse("2026-12-01T00:00:00Z") / 3_600_000), 48)!;
    assertEquals([read.mean_pct[22], read.mean_pct[23], read.mean_pct[24], read.mean_pct[25], read.max_pct[23]], [41, 42.5, 45, 44, 43]);

    // Rooms and homes are separate, and nothing is stored for a home that is not the customer's.
    assertEquals(await record(home, customer, [{ room_key: "bath", start: "2026-12-02T05:00:00Z", mean_pct: [70], max_pct: [95] }]), 1);
    assertEquals((await stored(home, "study")).length, 2);
    assertEquals((await stored(other, "study")).length, 0);
    await assertRejects(() => record(home, otherCustomer, [{ room_key: "study", start: "2026-12-02T05:00:00Z", mean_pct: [70] }]), Error, "Home mismatch");
    await assertRejects(() => db.query("SELECT record_energy_room_humidity($1,$2,$3::jsonb)", [home, customer, '{"rows":[]}']), Error, "must be a list");
    assertEquals(await record(home, customer, []), 0);

    // Only the service role may read or write it.
    for (const role of ["anon", "authenticated"]) {
      await db.exec(`SET ROLE ${role}`);
      await assertRejects(() => db.query("SELECT count(*) FROM energy_room_humidity_days"), Error, "permission denied");
      await assertRejects(() => db.query("SELECT record_energy_room_humidity($1,$2,'[]'::jsonb)", [home, customer]), Error, "permission denied");
    }
  } finally {
    await db.close();
  }
});

Deno.test("a plan is given a home's humidity of today and yesterday, from which each room's newest known hour is taken", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE TABLE public.homes(id uuid PRIMARY KEY, customer_id uuid);
      CREATE FUNCTION public.energy_home_matches_customer(uuid, uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
        AS $$ SELECT EXISTS(SELECT FROM public.homes WHERE id = $1 AND customer_id = $2) $$;
    `);
    for (const migration of ["20261203120000_room_humidity_days.sql", "20261203150000_capture_room_humidity.sql"]) {
      await db.exec(await Deno.readTextFile(new URL(`../supabase/migrations/${migration}`, import.meta.url)));
    }
    const home = "00000000-0000-4000-8000-000000000001", customer = "00000000-0000-4000-8000-000000000002";
    const other = "00000000-0000-4000-8000-000000000003", otherCustomer = "00000000-0000-4000-8000-000000000004";
    await db.query("INSERT INTO homes VALUES ($1,$2),($3,$4)", [home, customer, other, otherCustomer]);
    // Days relative to the database's own clock, as the function reads them.
    const day = async (ago: number) => (await db.query<{ day: string }>("SELECT ((statement_timestamp() AT TIME ZONE 'UTC')::date - $1::integer)::text AS day", [ago])).rows[0].day;
    const today = await day(0), yesterday = await day(1), older = await day(2);
    const hours = (known: Record<number, number>) => `ARRAY[${Array.from({ length: 24 }, (_, hour) => known[hour] ?? "NULL").join(",")}]::real[]`;
    const blank = hours({});
    await db.exec(`INSERT INTO energy_room_humidity_days(home_id, customer_id, room_key, day, mean_pct, max_pct) VALUES
      ('${home}','${customer}','study','${today}',${hours({ 0: 41, 3: 44 })},${blank}),
      ('${home}','${customer}','study','${yesterday}',${hours({ 23: 40 })},${blank}),
      ('${home}','${customer}','study','${older}',${hours({ 12: 39 })},${blank}),
      ('${home}','${customer}','bath','${yesterday}',${hours({ 7: 70 })},${blank}),
      ('${home}','${customer}','attic','${older}',${hours({ 7: 55 })},${blank}),
      ('${other}','${otherCustomer}','study','${today}',${hours({ 5: 90 })},${blank})`);
    await db.exec("SET ROLE service_role");
    const read = async (homeId: string, customerId: string) => (await db.query<{ rows: { room_key: string; day: string; mean_pct: (number | null)[] }[] }>(
      "SELECT capture_energy_room_humidity($1,$2) AS rows", [homeId, customerId])).rows[0].rows;
    const rows = await read(home, customer);
    // Only the last two days, only this home, and unknown hours as null.
    assertEquals(rows.map(row => [row.room_key, row.day]), [["bath", yesterday], ["study", yesterday], ["study", today]]);
    assertEquals([rows[2].mean_pct.length, rows[2].mean_pct[0], rows[2].mean_pct[1], rows[2].mean_pct[3]], [24, 41, null, 44]);
    const newest = newestRoomHumidity(rows), at = (iso: string, hour: number) => Math.round(Date.parse(`${iso}T00:00:00Z`) / 3_600_000) + hour;
    assertEquals([newest.get("study"), newest.get("bath"), newest.get("attic")], [{ hour: at(today, 3), pct: 44 }, { hour: at(yesterday, 7), pct: 70 }, undefined]);
    // A customer that is not the home's is given nothing, and only the service role may ask.
    assertEquals(await read(home, otherCustomer), []);
    await db.exec("SET ROLE authenticated");
    await assertRejects(() => db.query("SELECT capture_energy_room_humidity($1,$2)", [home, customer]), Error, "permission denied");
  } finally {
    await db.close();
  }
});
