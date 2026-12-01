-- Why plans lose the pool room. The Postgres log shows the same cancelled
-- statement at the same point of the daily plan on 29 and 30 November 2026
-- (12:20:00 and 12:20:06 UTC): get_energy_room_thermal_interval_capture for the
-- pool room, inside energy_observed_room_thermal_intervals, stopped by the 8 s
-- limit API calls inherit from the authenticator role. The plan's own log puts
-- it in the pool room's first source read (started 12:19:57.8). The pool room
-- has no heater of its own, and the other rooms connected to it lose their
-- forecast with it. Because the read never finished, nothing was cached for the
-- next plan, so every plan started the same cold read again.
--
-- Measured on the test database on 1 December 2026 (read only):
-- * One ten-day window for that room touched about 50,000 buffers to return
--   960 rows. Warm it took 0.45 s; its first uncached run took 7.5 s.
-- * Nine in ten of those buffers were the household weather read. Its only
--   end bound was start_ts + duration <= p_to, which no index can use, so it
--   read every row from the start of the window to the newest one stored. The
--   heated-room read and the shared probe read have the same open end, and the
--   heated-room read is also in the log as cancelled during room learning.
-- * Re-sent history is rewritten even when nothing changed: 1.15 million
--   updates against 9,000 inserted rows. The rows of one ten-day window sit on
--   6,042 of the table's 10,275 pages, and only 82 pages were marked settled,
--   so no read could be answered from an index alone.
--
-- Changes:
-- 1. All three history reads also stop on start_ts < p_to. Rows are unchanged:
--    both tables hold only 900 s and 3600 s intervals (CHECK constraints). The
--    weather read alone, same windows: two months back 69,141 -> 3,275
--    buffers; one month back 43,557 -> 13,964; the newest 15,787 -> 12,465.
-- 2. The upload leaves a re-sent row alone when its values do not change. It
--    still reports it as accepted, because the app compares the accepted count
--    with what it sent.
-- 3. The (home_id,start_ts) index carries the four columns the weather read
--    uses, so settled history is answered from the index. It replaces the
--    retention index with the same key, so uploads maintain no extra index.
-- 4. Vacuum this table after one row in fifty changes, and after new rows
--    reach one in a hundred, so settled pages are marked soon. The current
--    backlog of dead rows starts one throttled autovacuum after this runs.
-- 5. The capture RPC may take 20 s instead of 8 s (hoisted by PostgREST), so a
--    first read on a cold cache finishes and is cached instead of failing at
--    the same point every day. That stays inside the 30 s edge network deadline
--    and the 60 s step lease.
--
-- Function bodies are the deployed ones (md5 checked against the test database
-- on 1 December 2026) with only the changes above.

CREATE OR REPLACE FUNCTION private.energy_qualified_room_probe_vectors(
 p_customer_id uuid,p_home_id uuid,p_from timestamptz,p_to timestamptz,p_include_probe_evidence boolean)
RETURNS TABLE(start_ts timestamptz,duration_s integer,learning_updated_at timestamptz,
 raw_probes jsonb,source_valid boolean,probes jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,private AS $$
 WITH targets AS MATERIALIZED (SELECT * FROM private.energy_heating_history_targets(p_home_id)),
 peers AS MATERIALIZED (
   -- House contributors are all configured room probes, independently of
   -- whether their heaters can currently participate in thermal learning.
   SELECT r.key AS room_key,r.value->>'source_key' AS source_key
   FROM energy_room_profiles p CROSS JOIN LATERAL jsonb_each(p.rooms) r
   WHERE p.home_id=p_home_id
 ),
 assignments AS MATERIALIZED (
   SELECT h.* FROM private.energy_heating_history_sources h
   JOIN targets t ON t.room_key=h.room_key
     AND t.source_key=h.target_source_key AND t.device_statistics=h.target_device_statistics
   WHERE h.home_id=p_home_id AND h.valid_from<p_to AND h.valid_to>p_from
 )

   -- Discovery needs the same source-validity decision, but not a reconstructed
   -- JSON vector: every raw fact is already covered by the full-span digest.
   SELECT p.start_ts,p.duration_s,p.learning_updated_at,p.probes AS raw_probes,
     qualified.source_valid,qualified.probes
   FROM energy_heating_probe_observations p
   CROSS JOIN LATERAL (
     SELECT coalesce(bool_and(coalesce(valid,false)),true) AS source_valid,
       CASE WHEN p_include_probe_evidence THEN coalesce(jsonb_agg(v ORDER BY position)
         FILTER(WHERE p_include_probe_evidence AND valid),'[]'::jsonb) END AS probes
     FROM jsonb_array_elements(p.probes) WITH ORDINALITY facts(v,position)
     LEFT JOIN peers t ON t.room_key=v->>'area_key'
     CROSS JOIN LATERAL (SELECT t.room_key IS NOT NULL AND ((
       NOT EXISTS(SELECT FROM assignments h WHERE h.room_key=t.room_key
         AND h.valid_from<p.start_ts+make_interval(secs=>p.duration_s) AND h.valid_to>p.start_ts)
       AND (t.source_key IS NULL OR v->>'source_key'=t.source_key)
      ) OR (
       EXISTS(SELECT FROM assignments h WHERE h.room_key=t.room_key AND h.observed_source_key=v->>'source_key'
         AND h.valid_from<=p.start_ts AND h.valid_to>=p.start_ts+make_interval(secs=>p.duration_s))
       AND NOT EXISTS(SELECT FROM assignments h WHERE h.room_key=t.room_key
         AND h.valid_from<p.start_ts+make_interval(secs=>p.duration_s) AND h.valid_to>p.start_ts
         AND (h.valid_from>p.start_ts OR h.valid_to<p.start_ts+make_interval(secs=>p.duration_s)))
      )) AS valid) validity
   ) qualified
   WHERE p.home_id=p_home_id AND p.customer_id=p_customer_id AND p.start_ts>=p_from
     -- Every interval has a positive length, so the plain bound below is implied by
     -- the interval-end bound. It is the one an index can stop on.
     AND p.start_ts<p_to AND p.start_ts+make_interval(secs=>p.duration_s)<=p_to
;
$$;

CREATE OR REPLACE FUNCTION private.energy_room_thermal_intervals(
 p_customer_id uuid,p_home_id uuid,p_room_key text,p_from timestamptz,p_to timestamptz,p_include_probe_evidence boolean)
RETURNS TABLE(room_key text,room_name text,active_power_w double precision,start_ts timestamptz,
 room_temperature_c double precision,cooling boolean,outdoor_temperature_c double precision,
 solar_w_per_m2 double precision,house_temperature_c double precision,heat_w double precision,
 duration_s integer,source text,heat_attributed boolean,temperature_source_key text,probe_evidence jsonb,native_updated_at timestamptz,probe_updated_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,private AS $$
 WITH sources AS MATERIALIZED (SELECT * FROM private.energy_heating_observation_sources(p_home_id)
   WHERE room_key=p_room_key),
 exclusions AS MATERIALIZED (
   SELECT x.* FROM private.energy_heating_meter_exclusions x WHERE x.home_id=p_home_id
     AND x.valid_from<p_to AND x.valid_to>p_from
     AND EXISTS(SELECT FROM sources s WHERE s.device_statistics ? x.device_key)
 ),
 targets AS MATERIALIZED (SELECT * FROM private.energy_heating_history_targets(p_home_id)),
 assignments AS MATERIALIZED (
   SELECT h.* FROM private.energy_heating_history_sources h
   JOIN targets t ON t.room_key=h.room_key
     AND t.source_key=h.target_source_key AND t.device_statistics=h.target_device_statistics
   WHERE h.home_id=p_home_id AND h.valid_from<p_to AND h.valid_to>p_from
 ), probe_vectors AS NOT MATERIALIZED (
   SELECT * FROM private.energy_qualified_room_probe_vectors(p_customer_id,p_home_id,p_from,p_to,p_include_probe_evidence)
 ), legacy_since AS (
   -- Legacy rows have no meter/probe lineage. Extending the context with
   -- explicitly attributed native history must not re-admit ambiguous legacy
   -- rows from before the current meter or thermometer binding.
   SELECT greatest(max(d.first_seen_at), (SELECT max(p.start_ts)+interval '15 minutes'
     FROM energy_room_probe_slots p JOIN energy_room_profiles r ON r.home_id=p.home_id
     WHERE p.home_id=p_home_id AND p.room_key=p_room_key
       AND p.source_key IS DISTINCT FROM r.rooms->p_room_key->>'source_key')) AS at
   FROM energy_optimisation_devices d WHERE d.home_id=p_home_id AND d.customer_id=p_customer_id
     AND d.mapping_summary->>'room_key'=p_room_key AND d.retired_at IS NULL
     AND d.planning_role_override='controllable' AND d.control_type_override IN ('setpoint','switch_schedule')
 ),
 native AS MATERIALIZED (
   SELECT n.room_key,s.room_name,s.active_power_w,n.start_ts,n.room_temperature_c,n.cooling,
     n.outdoor_temperature_c,n.solar_w_per_m2,
     CASE WHEN p.source_valid=false OR EXISTS(
       SELECT FROM assignments h WHERE h.observed_source_key<>h.target_source_key
         AND h.valid_from<n.start_ts+make_interval(secs=>n.duration_s) AND h.valid_to>n.start_ts
         AND NOT EXISTS(SELECT FROM jsonb_array_elements(p.raw_probes) v
           WHERE v->>'area_key'=h.room_key AND v->>'source_key'=h.observed_source_key
             AND h.valid_from<=n.start_ts AND h.valid_to>=n.start_ts+make_interval(secs=>n.duration_s)))
       THEN NULL::double precision ELSE n.house_temperature_c END AS house_temperature_c,
     CASE WHEN NOT EXISTS(SELECT FROM exclusions x
       WHERE n.device_statistics->>x.device_key=x.statistic_id
         AND x.valid_from<n.start_ts+make_interval(secs=>n.duration_s) AND x.valid_to>n.start_ts)
       AND n.device_energy_kwh ?& ARRAY(SELECT jsonb_object_keys(s.device_statistics))
       AND NOT EXISTS (SELECT FROM jsonb_each(n.device_energy_kwh) e(k,v)
         WHERE s.device_statistics ? k AND jsonb_typeof(v) IS DISTINCT FROM 'number') THEN
       (SELECT sum(least(v::double precision,
           (attribution.limits->>k)::double precision*n.duration_s/3600000))
         FROM jsonb_each_text(n.device_energy_kwh) e(k,v)
         WHERE s.device_statistics ? k)*3600000/n.duration_s ELSE NULL END AS heat_w,
     n.duration_s,n.source,attribution.limits<>'{}'::jsonb AS heat_attributed,
     n.source_key AS temperature_source_key,CASE WHEN p_include_probe_evidence THEN p.probes END AS probe_evidence,
     max(n.learning_updated_at) OVER (PARTITION BY n.room_key,n.start_ts,n.duration_s) AS native_updated_at,
     p.learning_updated_at AS probe_updated_at
   FROM energy_heating_observations n JOIN sources s ON s.room_key=n.room_key
   LEFT JOIN LATERAL (
     SELECT h.heater_energy_limits_w,h.valid_from FROM assignments h
     WHERE h.room_key=n.room_key
       AND h.target_source_key=s.source_key AND h.target_device_statistics=s.device_statistics
       AND h.observed_source_key=n.source_key AND h.observed_device_statistics=n.device_statistics
       AND n.start_ts>=h.valid_from AND n.start_ts+make_interval(secs=>n.duration_s)<=h.valid_to
     ORDER BY h.valid_from DESC LIMIT 1
   ) reviewed ON true
   CROSS JOIN LATERAL (SELECT coalesce(reviewed.heater_energy_limits_w,n.heater_energy_limits_w) AS limits) attribution
   LEFT JOIN probe_vectors p ON p.start_ts=n.start_ts AND p.duration_s=n.duration_s
   WHERE public.energy_home_matches_customer(p_home_id,p_customer_id)
     AND n.home_id=p_home_id AND n.customer_id=p_customer_id AND n.room_key=p_room_key AND n.start_ts>=p_from
     -- Every interval has a positive length, so the plain bound below is implied by
     -- the interval-end bound. It is the one an index can stop on.
     AND n.start_ts<p_to AND n.start_ts+make_interval(secs=>n.duration_s)<=p_to
     -- Same authoritative source rule as energy_heating_source_matches, applied
     -- to the range's already-captured assignments rather than issuing a new
     -- source-history query for each of 38,400 native intervals.
     AND (reviewed.valid_from IS NOT NULL OR (
       n.source_key=s.source_key AND n.device_statistics=s.device_statistics
       AND NOT EXISTS(SELECT FROM assignments h WHERE h.room_key=n.room_key
         AND h.target_source_key=s.source_key AND h.target_device_statistics=s.device_statistics
         AND n.start_ts<h.valid_to AND n.start_ts+make_interval(secs=>n.duration_s)>h.valid_from)))
 ), native_coverage AS MATERIALIZED (
   -- Native intervals are exact epoch-aligned quarters/hours. Keep only their
   -- narrow covered-quarter keys for the legacy overlap anti-join. Legacy
   -- timestamps can carry fractional seconds, so floor their lookup key below.
   SELECT start_ts+quarter*interval '15 minutes' AS start_ts FROM native
   CROSS JOIN LATERAL generate_series(0,duration_s/900-1) quarter
 ), fine AS MATERIALIZED (
   SELECT * FROM native WHERE duration_s=900
   UNION ALL
   SELECT q.room_key,q.room_name,q.active_power_w,q.start_ts,q.room_temperature_c,q.cooling,
     q.outdoor_temperature_c,q.solar_w_per_m2,
     CASE WHEN p.source_valid=false OR EXISTS(SELECT FROM assignments h WHERE h.observed_source_key<>h.target_source_key
       AND h.valid_from<q.start_ts+interval '15 minutes' AND h.valid_to>q.start_ts)
       THEN NULL::double precision ELSE q.house_temperature_c END,
     CASE WHEN EXISTS(SELECT FROM exclusions x WHERE s.device_statistics->>x.device_key=x.statistic_id
       AND x.valid_from<q.start_ts+interval '15 minutes' AND x.valid_to>q.start_ts)
       THEN NULL::double precision ELSE q.heat_w END,900,'recorder_5minute_mean'::text,false,s.source_key,CASE WHEN p_include_probe_evidence THEN p.probes END,NULL::timestamptz,p.learning_updated_at
   FROM legacy_since l
   CROSS JOIN LATERAL private.energy_room_training_quarters(
     p_customer_id,p_home_id,p_room_key,greatest(p_from,l.at),p_to) q
   JOIN sources s USING(room_key)
   LEFT JOIN probe_vectors p ON p.start_ts=q.start_ts AND p.duration_s=900
   WHERE public.energy_home_matches_customer(p_home_id,p_customer_id)
     AND (l.at IS NULL OR q.start_ts>=l.at)
     AND NOT EXISTS(SELECT FROM assignments h WHERE h.room_key=q.room_key
       AND h.valid_from<q.start_ts+interval '15 minutes' AND h.valid_to>q.start_ts)
     AND NOT EXISTS (SELECT FROM native_coverage n WHERE n.start_ts=
       date_bin(interval '15 minutes',q.start_ts,timestamptz '1970-01-01 00:00:00+00'))
 ), complete_fine AS (
   SELECT room_key,date_trunc('hour',start_ts) AS hour FROM fine
   WHERE room_temperature_c IS NOT NULL AND outdoor_temperature_c IS NOT NULL
     AND house_temperature_c IS NOT NULL AND heat_w IS NOT NULL AND cooling IS NOT NULL
   GROUP BY 1,2 HAVING count(*)=4
 ), coarse AS MATERIALIZED (
   SELECT n.* FROM native n WHERE duration_s=3600
     -- Known heating in an otherwise incomplete hour still carries stored heat.
     -- The learner decides which temperature transitions are identifiable.
     AND NOT EXISTS (SELECT FROM complete_fine f WHERE f.room_key=n.room_key AND f.hour=n.start_ts)
 )
 SELECT * FROM coarse UNION ALL
 SELECT f.* FROM fine f WHERE NOT EXISTS (SELECT FROM coarse c WHERE c.room_key=f.room_key
   AND c.start_ts=date_trunc('hour',f.start_ts))
 ORDER BY room_key,start_ts;
$$;

CREATE OR REPLACE FUNCTION private.energy_observed_room_thermal_intervals(
 p_customer_id uuid,p_home_id uuid,p_room_key text,p_from timestamptz,p_to timestamptz)
RETURNS TABLE(room_key text,room_name text,active_power_w double precision,start_ts timestamptz,
 room_temperature_c double precision,cooling boolean,outdoor_temperature_c double precision,
 solar_w_per_m2 double precision,house_temperature_c double precision,heat_w double precision,
 duration_s integer,source text,heat_attributed boolean,temperature_source_key text,probe_evidence jsonb)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,private AS $$
 WITH context AS MATERIALIZED (
   SELECT c.room_key,coalesce(p.rooms->c.room_key->>'name',c.room_key) AS room_name
   FROM private.energy_room_observed_contexts(p_home_id,false) c JOIN energy_room_profiles p ON p.home_id=p_home_id
   WHERE c.room_key=p_room_key AND public.energy_home_matches_customer(p_home_id,p_customer_id)
 ), weather AS MATERIALIZED (
   -- These are contemporaneous measured native weather means, not resampled
   -- endpoints or a forecast. Missing weather remains an unknown covariate.
   SELECT n.start_ts,n.duration_s,percentile_cont(.5) WITHIN GROUP(ORDER BY n.outdoor_temperature_c) AS outdoor_c,
     percentile_cont(.5) WITHIN GROUP(ORDER BY n.solar_w_per_m2) AS solar
   FROM energy_heating_observations n WHERE n.home_id=p_home_id AND n.customer_id=p_customer_id
     AND n.start_ts>=p_from
     -- Every interval has a positive length, so the plain bound below is implied by
     -- the interval-end bound. It is the one an index can stop on.
     AND n.start_ts<p_to AND n.start_ts+make_interval(secs=>n.duration_s)<=p_to
   GROUP BY n.start_ts,n.duration_s
 ), raw AS MATERIALIZED (
   SELECT c.room_key,c.room_name,NULL::double precision AS active_power_w,v.start_ts,
     (probe->>'mean')::double precision AS room_temperature_c,NULL::boolean AS cooling,w.outdoor_c AS outdoor_temperature_c,
     w.solar AS solar_w_per_m2,NULL::double precision AS house_temperature_c,NULL::double precision AS heat_w,
     v.duration_s,CASE WHEN v.duration_s=900 THEN 'recorder_5minute_mean' ELSE 'recorder_hour_mean' END AS source,
     false AS heat_attributed,probe->>'source_key' AS temperature_source_key,v.probes AS probe_evidence
   FROM context c CROSS JOIN LATERAL private.energy_qualified_room_probe_vectors(p_customer_id,p_home_id,p_from,p_to,true) v
   CROSS JOIN LATERAL jsonb_array_elements(v.probes) probe
   LEFT JOIN weather w ON w.start_ts=v.start_ts AND w.duration_s=v.duration_s
   WHERE probe->>'area_key'=c.room_key
 ), complete_fine AS (
   SELECT date_trunc('hour',start_ts) AS hour FROM raw WHERE duration_s=900
     AND room_temperature_c IS NOT NULL AND outdoor_temperature_c IS NOT NULL
   GROUP BY 1 HAVING count(*)=4
 ), coarse AS MATERIALIZED (
   SELECT * FROM raw r WHERE duration_s=3600 AND NOT EXISTS(SELECT FROM complete_fine f WHERE f.hour=r.start_ts)
 ) SELECT * FROM coarse UNION ALL SELECT r.* FROM raw r WHERE duration_s=900
   AND NOT EXISTS(SELECT FROM coarse c WHERE c.start_ts=date_trunc('hour',r.start_ts)) ORDER BY start_ts;
$$;

CREATE OR REPLACE FUNCTION public.record_energy_heating_observations(p_home_id uuid,p_customer_id uuid,p_rows jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,private SET jit='off' AS $$
DECLARE accepted jsonb;
BEGIN
 -- Qualify and gate before either the thermal or electrical retraction path.
 p_rows:=private.gate_heating_counter_processing(p_home_id,p_customer_id,p_rows);
 IF EXISTS (SELECT FROM jsonb_array_elements(p_rows) r
   WHERE jsonb_array_length(r->'invalidated_device_keys')>0) THEN
 PERFORM private.retract_weather_heating_meter(p_home_id,p_customer_id,p_rows);
 -- An explicit counter retraction invalidates overlapping finer/coarser records
 -- from that same physical source. Missing raw history alone never retracts data.
 WITH incoming AS MATERIALIZED (
   SELECT * FROM jsonb_to_recordset(p_rows) AS r(room_key text,source_key text,device_statistics jsonb,
     start timestamptz,duration_s integer,invalidated_device_keys text[],device_energy_kwh jsonb)
 ), retractions AS (
   SELECT n.home_id,n.room_key,n.source_revision,n.start_ts,n.duration_s,
     array_agg(DISTINCT k.device_key) AS invalidated_device_keys
   FROM energy_heating_observations n
   JOIN incoming r
     ON n.room_key=r.room_key AND n.source_key=r.source_key AND n.device_statistics=r.device_statistics
       -- Stored native intervals are at most one hour. Seek only possible
       -- overlaps instead of scanning this room's entire retained history.
       AND n.start_ts>r.start-interval '1 hour'
       AND n.start_ts<r.start+make_interval(secs=>r.duration_s)
       AND n.start_ts+make_interval(secs=>n.duration_s)>r.start
   CROSS JOIN LATERAL unnest(r.invalidated_device_keys) k(device_key)
   WHERE n.home_id=p_home_id AND n.customer_id=p_customer_id
     -- A valid replacement at this exact native interval survives. Let its
     -- UPSERT compare the final value once; clearing then restoring it would
     -- falsely advance the evidence clock on every identical replay.
     AND NOT EXISTS (
       SELECT FROM incoming measured WHERE measured.room_key=n.room_key
         AND measured.source_key=n.source_key AND measured.device_statistics=n.device_statistics
         AND measured.start=n.start_ts AND measured.duration_s=n.duration_s
         AND jsonb_typeof(measured.device_energy_kwh->k.device_key)='number'
     )
   GROUP BY n.home_id,n.room_key,n.source_revision,n.start_ts,n.duration_s
 )
 UPDATE energy_heating_observations n SET device_energy_kwh=n.device_energy_kwh-r.invalidated_device_keys
 FROM retractions r WHERE (n.home_id,n.room_key,n.source_revision,n.start_ts,n.duration_s)
   =(r.home_id,r.room_key,r.source_revision,r.start_ts,r.duration_s);
 END IF;
 -- Home Assistant re-sends recent history on every upload. Rewriting a row whose
 -- values do not change leaves a dead row version behind each time: about 1.15
 -- million rewrites against 9,000 new rows on the test home by 1 December 2026.
 -- That scattered each window's rows over most of the table and kept vacuum
 -- from ever marking pages settled, so history reads could not use an index
 -- alone. An unchanged row is now left as it is. It still counts as accepted:
 -- the app compares the accepted count with what it sent.
 WITH eligible AS MATERIALIZED (
  SELECT r.room_key,md5(jsonb_build_array(r.source_key,r.device_statistics)::text) AS source_revision,
   r.source_key,r.device_statistics,r.start,r.duration_s,r.source,r.room_temperature_c,
   r.outdoor_temperature_c,r.house_temperature_c,r.solar_w_per_m2,
   -- The producer has already cleaned this resolution. A retraction may
   -- refer to a different resolution, whose older overlaps were removed
   -- above. Null still supplies no replacement for a withdrawn measurement.
   jsonb_strip_nulls(r.device_energy_kwh) AS device_energy_kwh,
   -- Preserve old attribution only for the blocked counter keys; an admitted
   -- counter's complete attribution map can legitimately remove its limit.
   coalesce((SELECT jsonb_object_agg(e.key,e.value) FROM jsonb_each(coalesce(existing.heater_energy_limits_w,'{}'::jsonb)) e
     WHERE e.key=ANY(coalesce(r.protected_device_keys,ARRAY[]::text[]))),'{}'::jsonb)
     ||coalesce(r.heater_energy_limits_w,'{}'::jsonb) AS heater_energy_limits_w,r.cooling
 FROM jsonb_to_recordset(p_rows) AS r(room_key text,source_key text,device_statistics jsonb,
   start timestamptz,duration_s integer,source text,room_temperature_c double precision,
   outdoor_temperature_c double precision,house_temperature_c double precision,solar_w_per_m2 double precision,
   device_energy_kwh jsonb,heater_energy_limits_w jsonb,cooling boolean,invalidated_device_keys text[],protected_device_keys text[])
 LEFT JOIN energy_heating_observations existing ON existing.home_id=p_home_id AND existing.room_key=r.room_key
   AND existing.source_revision=md5(jsonb_build_array(r.source_key,r.device_statistics)::text)
   AND existing.start_ts=r.start AND existing.duration_s=r.duration_s
 JOIN private.energy_heating_observation_sources(p_home_id) s ON s.room_key=r.room_key
   -- Accept current-source raw captures even where a reviewed historic source
   -- owns learning. Their source identity stays intact and the learning read
   -- excludes them; ordinary historical backfill must not retry them forever.
   AND ((r.source_key=s.source_key AND r.device_statistics=s.device_statistics) OR
     private.energy_heating_source_matches(p_home_id,r.room_key,r.source_key,r.device_statistics,
       s.source_key,s.device_statistics,r.start,r.duration_s))
 ), written AS (INSERT INTO energy_heating_observations AS prior (home_id,customer_id,room_key,source_revision,source_key,
   device_statistics,start_ts,duration_s,source,room_temperature_c,outdoor_temperature_c,house_temperature_c,
   solar_w_per_m2,device_energy_kwh,heater_energy_limits_w,cooling)
 SELECT p_home_id,p_customer_id,room_key,source_revision,source_key,device_statistics,start,duration_s,source,
   room_temperature_c,outdoor_temperature_c,house_temperature_c,solar_w_per_m2,device_energy_kwh,heater_energy_limits_w,cooling
 FROM eligible
 ON CONFLICT (home_id,room_key,source_revision,start_ts,duration_s) DO UPDATE SET
   room_temperature_c=coalesce(EXCLUDED.room_temperature_c,prior.room_temperature_c),
   outdoor_temperature_c=coalesce(EXCLUDED.outdoor_temperature_c,prior.outdoor_temperature_c),
   house_temperature_c=coalesce(EXCLUDED.house_temperature_c,prior.house_temperature_c),
   solar_w_per_m2=coalesce(EXCLUDED.solar_w_per_m2,prior.solar_w_per_m2),
   -- Unavailable rereads preserve known measurements. Explicit cleaner
   -- retractions above remove untrusted keys, including overlapping resolutions.
   device_energy_kwh=prior.device_energy_kwh||EXCLUDED.device_energy_kwh,
   -- This is the complete selected-source attribution map, not additive facts.
   heater_energy_limits_w=EXCLUDED.heater_energy_limits_w,
   cooling=coalesce(EXCLUDED.cooling,prior.cooling)
 WHERE (coalesce(EXCLUDED.room_temperature_c,prior.room_temperature_c),coalesce(EXCLUDED.outdoor_temperature_c,prior.outdoor_temperature_c),
     coalesce(EXCLUDED.house_temperature_c,prior.house_temperature_c),coalesce(EXCLUDED.solar_w_per_m2,prior.solar_w_per_m2),
     prior.device_energy_kwh||EXCLUDED.device_energy_kwh,EXCLUDED.heater_energy_limits_w,coalesce(EXCLUDED.cooling,prior.cooling))
   IS DISTINCT FROM (prior.room_temperature_c,prior.outdoor_temperature_c,prior.house_temperature_c,prior.solar_w_per_m2,
     prior.device_energy_kwh,prior.heater_energy_limits_w,prior.cooling))
 SELECT jsonb_build_object('accepted',coalesce(sum(n),0),'accepted_by_source',
   coalesce(jsonb_agg(jsonb_build_object('room_key',room_key,'source_key',source_key,'accepted',n)),'[]'::jsonb))
 INTO accepted FROM (SELECT room_key,source_key,count(*) AS n FROM eligible GROUP BY room_key,source_key) counts;
 PERFORM private.prune_native_room_fit_history(p_home_id,now()-interval '400 days',false);
 DELETE FROM private.energy_weather_heating_withdrawals WHERE ctid IN (
   SELECT ctid FROM private.energy_weather_heating_withdrawals WHERE home_id=p_home_id
     AND start_ts<now()-interval '400 days' ORDER BY start_ts LIMIT 1000 FOR UPDATE SKIP LOCKED);
 RETURN accepted;
END;
$$;

CREATE INDEX energy_heating_observations_home_time ON public.energy_heating_observations
 USING btree (home_id,start_ts) INCLUDE (customer_id,duration_s,outdoor_temperature_c,solar_w_per_m2);
DROP INDEX IF EXISTS public.energy_heating_observations_retention;

ALTER TABLE public.energy_heating_observations SET (autovacuum_vacuum_scale_factor=0.02,
 autovacuum_vacuum_insert_scale_factor=0.01);

ALTER FUNCTION public.get_energy_room_thermal_interval_capture(uuid,uuid,text,timestamptz,timestamptz)
 SET statement_timeout='20s';
