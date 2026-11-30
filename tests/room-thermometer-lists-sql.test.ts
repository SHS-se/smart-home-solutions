// Independently generated synthetic installation; no private household inputs.
import { PGlite } from "npm:@electric-sql/pglite@0.3.14";
import { assertEquals } from "@std/assert";

const home = "11111111-1111-4111-8111-111111111111", customer = "22222222-2222-4222-8222-222222222222";
const hash = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
  .map(byte => byte.toString(16).padStart(2, "0")).join("");

async function database() {
  const db = new PGlite();
  await db.exec(`
    CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
    CREATE SCHEMA private;
    CREATE TABLE homes(id uuid PRIMARY KEY, customer_id uuid);
    CREATE FUNCTION energy_home_matches_customer(uuid,uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT EXISTS(SELECT FROM homes WHERE id=$1 AND customer_id=$2) $$;
    INSERT INTO homes VALUES('${home}','${customer}');
    CREATE TABLE energy_room_profiles(home_id uuid PRIMARY KEY,rooms jsonb NOT NULL DEFAULT '{}',connections jsonb NOT NULL DEFAULT '[]');
    CREATE TABLE energy_room_probe_slots(home_id uuid,room_key text,source_key text,start_ts timestamptz,temperature_c double precision,
      PRIMARY KEY(home_id,room_key,source_key,start_ts));
    CREATE TABLE energy_optimisation_devices(id uuid PRIMARY KEY,home_id uuid,customer_id uuid,
      device_key text,statistic_id text,category text,mapping_summary jsonb,active_power_w numeric,
      retired_at timestamptz,planning_role_override text,control_type_override text,mapping_status text,mapped_control_type text);
    INSERT INTO energy_optimisation_devices VALUES('33333333-3333-4333-8333-333333333333','${home}','${customer}','heater','synthetic.energy','heating',
      '{"room_key":"room","room_name":"Synthetic room"}',800,null,'controllable','switch_schedule','ready','switch_schedule');
    CREATE TABLE private.energy_learning_jobs(id uuid DEFAULT gen_random_uuid(),home_id uuid,owner_kind text,owner_key text,
      pending boolean DEFAULT true,generation int DEFAULT 1,fence int DEFAULT 1,lease_until timestamptz,wake_after timestamptz,
      attempts int,last_error text,finished_at timestamptz);
    CREATE FUNCTION private.wake_energy_learning_job(uuid) RETURNS void LANGUAGE sql AS $$ SELECT $$;
    CREATE FUNCTION private.energy_room_heating_contexts(uuid) RETURNS TABLE(room_key text,binding text) LANGUAGE sql AS $$ SELECT 'room','synthetic' $$;
    SET check_function_bodies=false;`);
  const native = await Deno.readTextFile("supabase/migrations/20261118190000_native_heating_observations.sql");
  const slice = (from: string, to: string) => native.slice(native.indexOf(from), native.indexOf(to, native.indexOf(from)));
  await db.exec(slice("CREATE FUNCTION private.energy_heating_observation_sources(", "-- Explicit historical source assignments"));
  await db.exec(slice("CREATE TABLE private.energy_heating_history_sources", "CREATE FUNCTION public.get_energy_heating_history_sources"));
  await db.exec(slice("CREATE FUNCTION private.energy_heating_source_matches(", "REVOKE ALL ON FUNCTION private.energy_heating_source_matches"));
  await db.exec(await Deno.readTextFile("supabase/migrations/20261119053000_historical_heating_power_statistics.sql"));
  await db.exec("SET check_function_bodies=true");
  await db.exec(await Deno.readTextFile("supabase/migrations/20261130140000_room_thermometer_lists.sql"));
  await db.exec(await Deno.readTextFile("supabase/migrations/20261130160000_bound_thermometer_changes.sql"));
  // The catalogue is stored by a role that cannot reach the private schema.
  await db.exec(`CREATE ROLE synthetic_app; GRANT service_role TO synthetic_app;
    GRANT SELECT,INSERT,UPDATE ON energy_room_profiles,energy_room_probe_slots TO service_role;
    GRANT EXECUTE ON FUNCTION record_energy_room_observations(uuid,jsonb,jsonb) TO service_role;`);
  return db;
}

Deno.test("a room's dated thermometers decide which readings count, and nothing moves when the list is repeated", async () => {
  const db = await database();
  try {
    const older = await hash("synthetic-older"), old = await hash("synthetic-old"), now = await hash("synthetic-now"), none = await hash("none");
    const meters = { heater: "synthetic.energy" }, t1 = "2026-03-01T00:00:00.000Z", t2 = "2026-06-01T00:00:00.000Z";
    const record = async (rooms: unknown) => {
      await db.exec("SET ROLE synthetic_app");
      try {
        return (await db.query<{ value: unknown }>(
          "SELECT record_energy_room_observations($1,$2::jsonb,'[]'::jsonb) AS value", [home, JSON.stringify(rooms)])).rows[0].value;
      } finally { await db.exec("RESET ROLE"); }
    };
    const rows = async () => (await db.query(`SELECT observed_source_key AS observed,target_source_key AS target,basis,
      to_char(valid_from AT TIME ZONE 'UTC','YYYY-MM-DD') AS "from",to_char(valid_to AT TIME ZONE 'UTC','YYYY-MM-DD') AS "to",
      target_device_statistics AS meters FROM private.energy_heating_history_sources ORDER BY valid_from,observed_source_key`)).rows;
    const clock = async () => (await db.query<{ at: string }>(
      "SELECT learning_updated_at::text AS at FROM private.energy_heating_source_revisions WHERE home_id=$1", [home])).rows[0]?.at;
    /** From which reading time a reader that last saw the clock at `since` must read again. */
    const changed = async (since: string | undefined) => (await db.query<{ value: { bounded: boolean; from?: string | null } }>(
      "SELECT get_energy_heating_change_from($1,$2,$3::timestamptz) AS value", [home, customer, since ?? null])).rows[0].value;
    const utc = (value: { bounded: boolean; from?: string | null }) => ({ ...value, ...(value.from ? { from: new Date(value.from).toISOString() } : {}) });
    const counts = async (key: string, at: string, target = now, m: unknown = meters) => (await db.query<{ ok: boolean }>(
      "SELECT private.energy_heating_source_matches($1,'room',$2,$3::jsonb,$4,$3::jsonb,$5,900) AS ok", [home, key, JSON.stringify(m), target, at])).rows[0].ok;

    // An older app: no list. The present thermometer counts for all time, as before.
    assertEquals(await record({ room: { name: "Synthetic room", source_key: old } }), { connections: [], readings_written: 0 });
    assertEquals(await rows(), []);
    assertEquals(await counts(old, "2025-12-01T00:00:00Z", old), true);

    // A room that is new to the home may alter any reading.
    assertEquals(await changed("2000-01-01T00:00:00Z"), { bounded: false });
    let seen = await clock();

    // The thermometer is exchanged at t2. The earlier one keeps the time before it.
    const exchanged = { room: { name: "Synthetic room", source_key: now,
      thermometers: [{ id: "synthetic-old", from: null }, { id: "synthetic-now", from: t2 }] } };
    await record(exchanged);
    assertEquals(await rows(), [{ observed: old, target: now, basis: "app", from: "0001-01-01", to: "2026-06-01", meters }]);
    assertEquals([await counts(old, "2026-05-31T23:45:00Z"), await counts(now, "2026-05-31T23:45:00Z"),
      await counts(now, t2), await counts(old, t2)], [true, false, true, false]);

    // The exchange alters no reading before t2, and a reader that saw nothing knows nothing.
    assertEquals(utc(await changed(seen)), { bounded: true, from: t2 });
    assertEquals(await changed(undefined), { bounded: false });

    // Repeating the catalogue changes no row and moves no clock.
    const settled = await clock();
    assertEquals(typeof settled, "string");
    await record(exchanged);
    await record({ room: { ...exchanged.room, name: "Synthetic room renamed" } });
    assertEquals(await clock(), settled);
    assertEquals(await changed(settled), { bounded: false }, "nothing has changed since, so nothing is known to have");
    seen = settled;

    // A second exchange. Every earlier stretch now belongs to the present thermometer's history.
    const twice = [{ id: "synthetic-older", from: null }, { id: "synthetic-old", from: t1 }, { id: "synthetic-now", from: t2 }];
    await record({ room: { name: "Synthetic room", source_key: now, thermometers: twice } });
    assertEquals((await rows()).map(row => [row.observed, row.from, row.to]),
      [[older, "0001-01-01", "2026-03-01"], [old, "2026-03-01", "2026-06-01"]]);
    assertEquals([await counts(older, "2026-02-01T00:00:00Z"), await counts(old, "2026-02-01T00:00:00Z"), await counts(old, "2026-04-01T00:00:00Z")],
      [true, false, true]);

    // Putting an earlier thermometer before the others alters readings from the beginning.
    assertEquals(utc(await changed(seen)), { bounded: true, from: "0001-01-01T00:00:00.000Z" });
    seen = await clock();

    // An entry is given another date, then removed: the one before it runs on.
    await record({ room: { name: "Synthetic room", source_key: now, thermometers: [twice[0], { ...twice[1], from: "2026-04-01T00:00:00.000Z" }, twice[2]] } });
    assertEquals((await rows()).map(row => [row.observed, row.from, row.to]),
      [[older, "0001-01-01", "2026-04-01"], [old, "2026-04-01", "2026-06-01"]]);
    // Only the readings between the old date and the new one count differently.
    assertEquals(utc(await changed(seen)), { bounded: true, from: t1 });
    await record({ room: { name: "Synthetic room", source_key: now, thermometers: [twice[0], twice[2]] } });
    assertEquals((await rows()).map(row => [row.observed, row.from, row.to]), [[older, "0001-01-01", "2026-06-01"]]);

    // A first thermometer with a date, and a stretch with none: nothing counts there.
    await record({ room: { name: "Synthetic room", source_key: now,
      thermometers: [{ id: "synthetic-old", from: t1 }, { id: null, from: "2026-05-01T00:00:00.000Z" }, { id: "synthetic-now", from: t2 }] } });
    assertEquals((await rows()).map(row => [row.observed, row.from, row.to]),
      [[none, "0001-01-01", "2026-03-01"], [old, "2026-03-01", "2026-05-01"], [none, "2026-05-01", "2026-06-01"]]);
    assertEquals([await counts(now, "2026-01-01T00:00:00Z"), await counts(old, "2026-01-01T00:00:00Z"), await counts(now, "2026-05-15T00:00:00Z"),
      await counts(old, "2026-05-15T00:00:00Z"), await counts(old, "2026-04-01T00:00:00Z")], [false, false, false, false, true]);

    // The room's meter changes: the rows follow it without a new catalogue, and any reading may count differently.
    seen = await clock();
    await db.exec("UPDATE energy_optimisation_devices SET statistic_id='synthetic.energy_replaced'");
    assertEquals(await changed(seen), { bounded: false });
    assertEquals((await rows()).every(row => JSON.stringify(row.meters) === '{"heater":"synthetic.energy_replaced"}'), true);
    await db.exec("UPDATE energy_optimisation_devices SET statistic_id='synthetic.energy'");

    // A list that is not sound asks for nothing and loses neither the catalogue nor the call.
    for (const thermometers of ["synthetic", [{ id: "synthetic-old", from: null }, { id: "synthetic-other", from: t2 }],
      [{ id: "synthetic-old", from: t2 }, { id: "synthetic-now", from: t1 }], [{ id: "synthetic-now", from: "2026-13-45T00:00:00Z" }]]) {
      assertEquals(await record({ room: { name: "Synthetic room", source_key: now, thermometers } }), { connections: [], readings_written: 0 });
      assertEquals(await rows(), [], JSON.stringify(thermometers));
      assertEquals(await counts(now, "2026-01-01T00:00:00Z"), true);
    }

    // An assignment entered by hand that only changes the thermometer gives way to the room's list.
    const reviewed = (observedMeters: unknown, from: string) => db.query(`INSERT INTO private.energy_heating_history_sources(home_id,room_key,
      target_source_key,target_device_statistics,observed_source_key,observed_device_statistics,valid_from,valid_to,basis,
      observed_temperature_entity_id,heater_energy_limits_w) VALUES($1,'room',$2,$3::jsonb,$4,$5::jsonb,$6,$7,'Synthetic review','synthetic-old','{"heater":800}')`,
      [home, now, JSON.stringify(meters), old, JSON.stringify(observedMeters), from, t2]);
    await record({ room: { name: "Synthetic room", source_key: now } });
    await reviewed(meters, "2026-01-01Z");
    assertEquals([await counts(now, "2025-06-01T00:00:00Z"), await counts(old, "2026-02-01T00:00:00Z")], [true, true]);
    await record(exchanged);
    assertEquals((await rows()).map(row => [row.observed, row.basis, row.from, row.to]), [[old, "app", "0001-01-01", "2026-06-01"]]);
    assertEquals([await counts(now, "2025-06-01T00:00:00Z"), await counts(old, "2025-06-01T00:00:00Z")], [false, true]);

    // One that changes the meter keeps the stretch it covers; the list fills the rest.
    await record({ room: { name: "Synthetic room", source_key: now } });
    await reviewed({ heater: "synthetic.energy_former" }, "2026-01-01Z");
    await record({ room: { name: "Synthetic room", source_key: now, thermometers: [{ id: "synthetic-older", from: null },
      { id: "synthetic-old", from: "2025-06-01T00:00:00.000Z" }, { id: "synthetic-now", from: t2 }] } });
    assertEquals((await rows()).map(row => [row.observed, row.basis, row.from, row.to]),
      [[older, "app", "0001-01-01", "2025-06-01"], [old, "Synthetic review", "2026-01-01", "2026-06-01"]]);
    // The app is sent the hand-entered assignment and not the rows derived from its own list.
    const sent = (await db.query<{ value: { assignments: { observed_source_key: string; valid_from: string }[] } }>(
      "SELECT get_energy_heating_history_sources($1,$2) AS value", [home, customer])).rows[0].value.assignments;
    assertEquals(sent.map(row => [row.observed_source_key, new Date(row.valid_from).toISOString().slice(0, 10)]), [[old, "2026-01-01"]]);
    await db.exec("DELETE FROM private.energy_heating_history_sources WHERE basis<>'app'");

    // A further exchange counts from its own time only.
    await record(exchanged);
    seen = await clock();
    const next = await hash("synthetic-next"), t3 = "2026-09-01T00:00:00.000Z";
    await record({ room: { name: "Synthetic room", source_key: next, thermometers: [
      { id: "synthetic-old", from: null }, { id: "synthetic-now", from: t2 }, { id: "synthetic-next", from: t3 }] } });
    assertEquals((await rows()).map(row => [row.observed, row.target, row.basis, row.from, row.to]), [
      [old, next, "app", "0001-01-01", "2026-06-01"], [now, next, "app", "2026-06-01", "2026-09-01"]]);
    assertEquals([await counts(old, "2026-02-01T00:00:00Z", next), await counts(now, "2026-07-01T00:00:00Z", next),
      await counts(next, "2026-07-01T00:00:00Z", next), await counts(next, t3, next)], [true, true, false, true]);
    assertEquals(utc(await changed(seen)), { bounded: true, from: t3 });

    // The app goes back to sending no list: the derived rows go, and hand-entered ones would stay.
    await record({ room: { name: "Synthetic room", source_key: next } });
    assertEquals(await rows(), []);
  } finally { await db.close(); }
});
