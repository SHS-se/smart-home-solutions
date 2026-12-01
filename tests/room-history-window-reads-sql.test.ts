// Independently generated synthetic installation; no private household inputs.
import { assert, assertEquals } from "@std/assert";
import { connectedDatabase } from "./helpers/connected-room-sql.ts";
import { home } from "./helpers/room-fit-sql.ts";

const MIGRATION = "supabase/migrations/20261201130000_bound_room_history_window_reads.sql";
const quarter = (i: number) => new Date(Date.parse("2001-01-01T00:00:00Z") + i * 900_000).toISOString();

// A room's history is read in windows. Each read used to walk from the start of
// its window to the newest row stored for the home, because its only upper
// bound was on the interval's end, which no index can use. The first uncached
// read of one window then ran into the API statement limit while a plan was
// captured, and the room lost its forecast.
Deno.test("room history reads stop at the end of their window and return the same rows as before", async () => {
  const db = await connectedDatabase();
  try {
    // Three days of quarters for the observed room, the heated room's weather beside
    // them, and one hourly row that starts inside the first day but ends after it.
    for (let i = 0; i < 3 * 96; i++) {
      await db.query("INSERT INTO energy_heating_probe_observations(home_id,customer_id,start_ts,duration_s,probes) VALUES($1,$1,$2,900,$3)",
        [home, quarter(i), JSON.stringify([{ source_key: "b".repeat(64), area_key: "observed", mean: 20 + (i % 7) / 10, unavailable: false, cohort_key: null },
          { source_key: "a".repeat(64), area_key: "room", mean: 21, unavailable: false, cohort_key: null }])]);
      await db.query(`INSERT INTO energy_heating_observations(home_id,customer_id,room_key,source_revision,source_key,device_statistics,
          start_ts,duration_s,source,room_temperature_c,outdoor_temperature_c,solar_w_per_m2,device_energy_kwh,heater_energy_limits_w)
        VALUES($1,$1,'room','synthetic',$2,'{}',$3,900,'recorder_5minute_mean',21,$4,$5,'{}','{}')`,
        [home, "a".repeat(64), quarter(i), -5 + (i % 11) / 10, i % 5]);
    }
    await db.query("INSERT INTO energy_heating_probe_observations(home_id,customer_id,start_ts,duration_s,probes) VALUES($1,$1,$2,3600,$3)",
      [home, quarter(95), JSON.stringify([{ source_key: "b".repeat(64), area_key: "observed", mean: 30, unavailable: false, cohort_key: null }])]);
    const windows = [["2001-01-01", "2001-01-02"], ["2001-01-01T06:00Z", "2001-01-02T18:45Z"], ["2001-01-02", "2001-01-04"], ["2001-01-03T23:45Z", "2001-01-04"]];
    const read = async () => {
      const result: unknown[] = [];
      for (const [from, to] of windows) {
        result.push((await db.query(
          `SELECT start_ts,duration_s,room_temperature_c,outdoor_temperature_c,solar_w_per_m2,temperature_source_key,probe_evidence
           FROM get_energy_room_thermal_intervals($1,$1,'observed',$2,$3) ORDER BY start_ts,duration_s`, [home, from, to])).rows);
        result.push((await db.query(
          `SELECT start_ts,duration_s,source_valid,probes FROM private.energy_qualified_room_probe_vectors($1,$1,$2,$3,true) ORDER BY start_ts,duration_s`,
          [home, from, to])).rows);
        result.push((await db.query(
          `SELECT start_ts,duration_s,room_temperature_c,outdoor_temperature_c FROM private.energy_room_thermal_intervals($1,$1,'room',$2,$3,true) ORDER BY start_ts,duration_s`,
          [home, from, to])).rows);
      }
      return result;
    };
    const before = await read();
    // The first window ends where the long hourly row is still running, and holds a full day of weather.
    assertEquals((before[0] as unknown[]).length, 96);
    assert((before[0] as { outdoor_temperature_c: number | null }[]).every(row => row.outdoor_temperature_c !== null));

    await db.exec(`RESET ROLE;
      DO $$ BEGIN IF to_regprocedure('public.get_energy_room_thermal_interval_capture(uuid,uuid,text,timestamptz,timestamptz)') IS NULL THEN
        CREATE FUNCTION public.get_energy_room_thermal_interval_capture(uuid,uuid,text,timestamptz,timestamptz)
          RETURNS jsonb LANGUAGE sql STABLE SET work_mem='32MB' SET jit='off' AS 'SELECT ''{}''::jsonb'; END IF; END $$;`);
    await db.exec(await Deno.readTextFile(MIGRATION));
    assertEquals(await read(), before, "the added bound is implied by the interval-end bound, so no row changes");

    const sources = (await db.query<{ name: string; src: string }>(`SELECT proname AS name,prosrc AS src FROM pg_proc
      WHERE proname IN ('energy_qualified_room_probe_vectors','energy_room_thermal_intervals','energy_observed_room_thermal_intervals')`)).rows;
    assertEquals(sources.length, 3);
    for (const { name, src } of sources) {
      assert(/\b[np]\.start_ts<p_to AND [np]\.start_ts\+make_interval\(secs=>[np]\.duration_s\)<=p_to/.test(src), `${name} has an indexable end`);
    }
    // The household weather read is answered from the index; uploads keep one index on this key, not two.
    const indexes = (await db.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname,indexdef FROM pg_indexes WHERE tablename='energy_heating_observations'")).rows;
    const weather = indexes.find(index => index.indexname === "energy_heating_observations_home_time");
    assert(weather?.indexdef.includes("(home_id, start_ts) INCLUDE (customer_id, duration_s, outdoor_temperature_c, solar_w_per_m2)"), weather?.indexdef);
    assert(!indexes.some(index => index.indexname === "energy_heating_observations_retention"));
    // Settled pages are marked by vacuum; only then can the index answer without the table.
    await db.query("VACUUM energy_heating_observations");
    await db.exec("SET enable_seqscan=off; SET enable_bitmapscan=off;");
    const plan = (await db.query<{ "QUERY PLAN": string }>(`EXPLAIN SELECT n.start_ts,n.duration_s,n.outdoor_temperature_c,n.solar_w_per_m2
      FROM energy_heating_observations n WHERE n.home_id=$1 AND n.customer_id=$1 AND n.start_ts>='2001-01-01'
        AND n.start_ts<'2001-01-02' AND n.start_ts+make_interval(secs=>n.duration_s)<='2001-01-02'`, [home])).rows.map(row => row["QUERY PLAN"]).join("\n");
    assert(/Index Only Scan using energy_heating_observations_home_time/.test(plan), plan);
    assert(/Index Cond: .*start_ts >= .*start_ts < /.test(plan), plan);

    const settings = (await db.query<{ proconfig: string[] }>(
      "SELECT proconfig FROM pg_proc WHERE proname='get_energy_room_thermal_interval_capture'")).rows[0].proconfig;
    assert(settings.includes("statement_timeout=20s") && settings.includes("work_mem=32MB") && settings.includes("jit=off"), settings.join(","));
    assertEquals((await db.query<{ reloptions: string[] }>(
      "SELECT reloptions FROM pg_class WHERE relname='energy_heating_observations'")).rows[0].reloptions, ["autovacuum_vacuum_scale_factor=0.02", "autovacuum_vacuum_insert_scale_factor=0.01"]);
  } finally { await db.close(); }
});
