-- A room's native history is read in windows of up to ten days. Three reads
-- stopped at the end of the window only through start_ts + duration <= p_to,
-- which no index can use, so each one walked from the start of its window to
-- the newest row stored for the home. Measured on the test database on
-- 1 December 2026 for a room that only observes (no heater of its own): one
-- ten-day window touched about 50,000 buffers to return 960 rows, nine in ten
-- of them in the household weather read, and its first uncached run took 7.5 s
-- against the 8 s API statement limit. That is the read that was cancelled
-- while a plan was captured, which left the room and the rooms connected to it
-- without a forecast.
--
-- 1. Give all three reads the plain upper bound. Results are unchanged: both
--    tables only hold 900 s and 3600 s intervals (CHECK constraints). Buffers
--    touched by the weather read alone, before and after, same windows:
--    two months back 69,141 -> 3,275; one month back 43,557 -> 13,964; the
--    newest window 15,787 -> 12,465.
-- 2. The weather read needs two numbers per stored row but fetched every
--    room's whole row, and re-sent history has left the rows of one window
--    spread over more than half of the table's pages. Carry what it needs in
--    the (home_id,start_ts) index so settled history is answered from the
--    index. The index replaces energy_heating_observations_retention, which
--    has the same key, so uploads maintain no additional index.
-- 3. An index answers alone only for pages the visibility map marks settled,
--    and the default vacuum threshold (a fifth of the table rewritten) leaves
--    the map stale for long after a burst of re-sent history. Vacuum this
--    table after about one row in fifty has been rewritten instead.
-- 4. Let the capture finish on a cold cache rather than lose the room: 20 s
--    instead of the 8 s role default, inside the 30 s edge network deadline
--    and the 60 s step lease. PostgREST hoists the function setting. The
--    existing work_mem and jit settings are kept.
--
-- Function bodies below are the deployed ones (md5 checked against the test
-- database) with only the bound added.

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

CREATE INDEX energy_heating_observations_home_time ON public.energy_heating_observations
 USING btree (home_id,start_ts) INCLUDE (customer_id,duration_s,outdoor_temperature_c,solar_w_per_m2);
DROP INDEX IF EXISTS public.energy_heating_observations_retention;

ALTER TABLE public.energy_heating_observations SET (autovacuum_vacuum_scale_factor=0.02);

ALTER FUNCTION public.get_energy_room_thermal_interval_capture(uuid,uuid,text,timestamptz,timestamptz)
 SET statement_timeout='20s';
