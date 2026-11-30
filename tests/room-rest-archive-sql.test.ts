import { PGlite } from "npm:@electric-sql/pglite@0.3.14";
import { assertEquals, assertRejects } from "jsr:@std/assert@1";

// Synthetic rows only; no household data.
Deno.test("the room history archive lists only days whose evidence changed, per home and room, for the service role", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA private;
      CREATE TABLE public.homes(id uuid PRIMARY KEY, customer_id uuid);
      CREATE FUNCTION public.energy_home_matches_customer(uuid, uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
        AS $$ SELECT EXISTS(SELECT FROM public.homes WHERE id = $1 AND customer_id = $2) $$;
      CREATE TABLE public.energy_heating_observations(home_id uuid, customer_id uuid, room_key text, start_ts timestamptz, learning_updated_at timestamptz);
      CREATE TABLE public.energy_heating_probe_observations(home_id uuid, customer_id uuid, start_ts timestamptz, learning_updated_at timestamptz);
      CREATE TABLE public.energy_optimisation_thermal_slots(home_id uuid, customer_id uuid, room_key text, start_ts timestamptz, learning_updated_at timestamptz);
      CREATE TABLE private.energy_heating_source_revisions(home_id uuid PRIMARY KEY, fingerprint text, learning_updated_at timestamptz);
    `);
    await db.exec(await Deno.readTextFile(new URL("../supabase/migrations/20261129150000_room_rest_hourly_archive.sql", import.meta.url)));
    await db.exec(await Deno.readTextFile(new URL("../supabase/migrations/20261129160000_room_rest_change_listing.sql", import.meta.url)));
    await db.exec(await Deno.readTextFile(new URL("../supabase/migrations/20261129200000_room_rest_undirected_power.sql", import.meta.url)));
    await db.exec(await Deno.readTextFile(new URL("../supabase/migrations/20261130100000_room_rest_thermometer.sql", import.meta.url)));
    const home = "00000000-0000-4000-8000-000000000001", customer = "00000000-0000-4000-8000-000000000002";
    const other = "00000000-0000-4000-8000-000000000003", otherCustomer = "00000000-0000-4000-8000-000000000004";
    await db.query("INSERT INTO homes VALUES ($1,$2),($3,$4)", [home, customer, other, otherCustomer]);
    await db.exec(`
      INSERT INTO energy_heating_observations VALUES
        ('${home}','${customer}','studio','2026-11-01T10:00Z','2026-11-02T00:00Z'),
        ('${home}','${customer}','studio','2026-11-03T23:45Z','2026-11-04T00:10Z'),
        ('${home}','${customer}','attic','2026-11-05T10:00Z','2026-11-20T00:00Z'),
        ('${other}','${otherCustomer}','studio','2026-11-06T10:00Z','2026-11-20T00:00Z');
      INSERT INTO energy_heating_probe_observations VALUES ('${home}','${customer}','2026-11-07T00:00Z','2026-11-07T00:20Z');
      INSERT INTO energy_optimisation_thermal_slots VALUES ('${home}','${customer}','studio','2026-10-01T12:00Z','2026-10-01T12:20Z');
      INSERT INTO private.energy_heating_source_revisions VALUES ('${home}','a','2026-11-01T00:00Z');
    `);
    const day = (iso: string) => Math.floor(Date.parse(iso) / 86_400_000);
    const changes = async (homeId: string, customerId: string, since: string | null, room = "studio") => (await db.query<{ result: { clock: string; policy_at: string | null; first_day: number | null; days: number[] } | null }>(
      "SELECT get_energy_room_rest_changes($1,$2,$3,$4) AS result", [homeId, customerId, room, since])).rows[0]?.result ?? null;
    await db.exec("SET ROLE service_role");
    // A first run lists no rows: the caller takes every day from the earliest native reading.
    const first = await changes(home, customer, null);
    assertEquals([first!.first_day, first!.days], [day("2026-11-01"), []]);
    assertEquals(Date.parse(first!.policy_at!), Date.parse("2026-11-01T00:00Z"));
    assertEquals(Number.isFinite(Date.parse(first!.clock)), true);
    // Afterwards: the room's own observations and the home's thermometer readings that changed; never another room or home.
    assertEquals((await changes(home, customer, "2026-11-01T00:00Z"))!.days, [day("2026-11-01"), day("2026-11-03"), day("2026-11-07")]);
    assertEquals((await changes(home, customer, "2026-11-04T00:00Z"))!.days, [day("2026-11-03"), day("2026-11-07")]);
    assertEquals((await changes(home, customer, "2026-11-08T00:00Z"))!.days, []);
    // A room with thermometer readings only starts from the home's earliest one; a home without any has no first day.
    assertEquals((await changes(home, customer, null, "hall"))!.first_day, day("2026-11-07"));
    assertEquals((await changes(other, otherCustomer, null, "hall"))!.first_day, null);
    // A home that does not belong to the customer lists nothing at all.
    assertEquals(await changes(home, otherCustomer, null), null);

    // A stored day holds 24 hours with missing hours as NULL, and belongs to its home's customer.
    const hours = `ARRAY[${Array.from({ length: 24 }, (_, i) => i === 3 ? "NULL" : "20.5").join(",")}]::real[]`;
    await db.exec(`INSERT INTO energy_room_rest_days(home_id,customer_id,room_key,day,room_c,outdoor_c,heater_kw,solar_w_m2,peer_c)
      VALUES ('${home}','${customer}','studio','2026-11-01',${hours},${hours},${hours},${hours},'{"hall":[21]}')`);
    const stored = await db.query<{ hours: number; missing: boolean; present: number; peers: unknown }>(
      "SELECT array_length(room_c,1) AS hours, room_c[4] IS NULL AS missing, room_c[5]::float8 AS present, peer_c AS peers FROM energy_room_rest_days");
    assertEquals(stored.rows, [{ hours: 24, missing: true, present: 20.5, peers: { hall: [21] } }]);
    await assertRejects(() => db.exec(`INSERT INTO energy_room_rest_days(home_id,customer_id,room_key,day,room_c,outdoor_c,heater_kw,solar_w_m2)
      VALUES ('${home}','${customer}','studio','2026-11-02',ARRAY[20]::real[],${hours},${hours},${hours})`), Error, "check");
    await assertRejects(() => db.exec(`INSERT INTO energy_room_rest_archives(home_id,customer_id,room_key) VALUES ('${home}','${otherCustomer}','studio')`), Error, "check");
    await db.exec(`INSERT INTO energy_room_rest_archives(home_id,customer_id,room_key,peers,pending_days) VALUES ('${home}','${customer}','studio','{hall}','{20000,20001}')`);
    // Days and archives stored before the heat pump direction default: no undirected electricity, and the first reduction.
    const older = await db.query<{ undirected: unknown; reduction: number }>(
      "SELECT d.undirected_kw AS undirected, a.reduction FROM energy_room_rest_days d JOIN energy_room_rest_archives a USING (home_id, room_key)");
    assertEquals(older.rows, [{ undirected: null, reduction: 1 }]);
    await db.exec(`UPDATE energy_room_rest_days SET undirected_kw = ${hours}`);
    // The thermometer of a day: stored days predate it and say nothing; it is a short digest prefix and an hour after midnight.
    assertEquals((await db.query("SELECT source, source_hour FROM energy_room_rest_days")).rows, [{ source: null, source_hour: null }]);
    await db.exec("UPDATE energy_room_rest_days SET source = 'a1b2c3d4', source_hour = 11");
    await assertRejects(() => db.exec("UPDATE energy_room_rest_days SET source = 'Living room'"), Error, "check");
    await assertRejects(() => db.exec("UPDATE energy_room_rest_days SET source_hour = 0"), Error, "check");
    await assertRejects(() => db.exec("UPDATE energy_room_rest_days SET undirected_kw = ARRAY[1]::real[]"), Error, "check");

    for (const role of ["authenticated", "anon"]) {
      await db.exec(`SET ROLE ${role}`);
      await assertRejects(() => db.query("SELECT * FROM energy_room_rest_days"), Error, "permission denied");
      await assertRejects(() => db.query("SELECT * FROM energy_room_rest_archives"), Error, "permission denied");
      await assertRejects(() => changes(home, customer, null), Error, "permission denied");
    }
  } finally {
    await db.close();
  }
});
