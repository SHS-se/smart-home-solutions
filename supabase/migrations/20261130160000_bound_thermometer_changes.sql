-- A change to a room's dated thermometers says from which time readings count
-- differently, and the app's list replaces a hand-entered thermometer assignment.
-- See docs/energy-optimisation/room-sensor-inputs.md, "A moved or replaced thermometer".
--
-- 1. Until now any change of assignments moved one clock, and every room's
--    stored days were reduced again. Each move of the clock is now recorded
--    with the earliest reading time it can affect, where that is known, so only
--    the days from that time are read again.
-- 2. The first version left a hand-entered assignment in charge of the stretch
--    it covered. The owner decided the app's list is the only statement of a
--    room's thermometers: a room that has a list loses its hand-entered rows
--    that only change the thermometer. Rows that change a meter stay.

-- Each stretch of each sound list, the present one included.
CREATE FUNCTION private.room_thermometer_spans(p_home_id uuid)
RETURNS TABLE(room_key text,target_source_key text,target_device_statistics jsonb,
  id text,valid_from timestamptz,valid_to timestamptz,present boolean)
LANGUAGE sql STABLE SET search_path=public,private AS $$
 WITH entries AS (
  SELECT t.room_key,t.source_key,t.device_statistics,e.ord,
    count(*) OVER (PARTITION BY t.room_key) AS total,
    CASE WHEN jsonb_typeof(e.value->'id')='string' THEN e.value->>'id' END AS id,
    jsonb_typeof(e.value)='object' AND (jsonb_typeof(e.value->'id')='null'
      OR (jsonb_typeof(e.value->'id')='string' AND length(e.value->>'id') BETWEEN 1 AND 200 AND e.value->>'id'<>'none')) AS id_ok,
    CASE WHEN jsonb_typeof(e.value->'from')='string'
      AND e.value->>'from' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
      THEN (e.value->>'from')::timestamptz END AS since,
    coalesce(jsonb_typeof(e.value->'from'),'null')='null' AS since_absent
  FROM energy_room_profiles p
  CROSS JOIN LATERAL jsonb_each(p.rooms) r
  JOIN private.energy_heating_history_targets(p_home_id) t ON t.room_key=r.key
  CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.value->'thermometers')='array'
    THEN r.value->'thermometers' ELSE '[]'::jsonb END) WITH ORDINALITY e(value,ord)
  WHERE p.home_id=p_home_id
 ), ordered AS (
  SELECT *,lag(since) OVER (PARTITION BY room_key ORDER BY ord) AS earlier,
    lead(since) OVER (PARTITION BY room_key ORDER BY ord) AS later
  FROM entries
 ), sound AS (
  SELECT room_key FROM ordered GROUP BY room_key
  HAVING bool_and(coalesce(id_ok,false)
     -- Only the first entry may be undated, and each entry starts after the one before it.
     AND CASE WHEN ord=1 THEN since IS NOT NULL OR since_absent
              ELSE since IS NOT NULL AND (earlier IS NULL OR since>earlier) END
     AND (since IS NULL OR (since>='0001-01-02 00:00:00+00' AND since<'9999-01-01 00:00:00+00'))
     -- The last entry is the thermometer the catalogue names for the room now.
     AND (ord<total OR (id IS NOT NULL AND encode(sha256(convert_to(id,'UTF8')),'hex')=source_key)))
 )
 SELECT o.room_key,o.source_key,o.device_statistics,coalesce(o.id,'none'),
   coalesce(o.since,'0001-01-01 00:00:00+00'::timestamptz),o.later,o.ord=o.total
 FROM ordered o JOIN sound USING(room_key)
 UNION ALL
 -- A first entry with a date: before it the room had no thermometer.
 SELECT o.room_key,o.source_key,o.device_statistics,'none','0001-01-01 00:00:00+00'::timestamptz,o.since,false
 FROM ordered o JOIN sound USING(room_key) WHERE o.ord=1 AND o.since IS NOT NULL;
$$;
REVOKE ALL ON FUNCTION private.room_thermometer_spans(uuid) FROM PUBLIC,anon,authenticated;

-- The assignments the lists ask for: every stretch but the present one. A
-- stretch that a hand-entered change of meter already covers is left to it.
DROP FUNCTION private.room_thermometer_assignments(uuid);
CREATE FUNCTION private.room_thermometer_assignments(p_home_id uuid)
RETURNS TABLE(room_key text,target_source_key text,target_device_statistics jsonb,
  observed_source_key text,observed_temperature_entity_id text,valid_from timestamptz,valid_to timestamptz)
LANGUAGE sql STABLE SET search_path=public,private AS $$
 SELECT s.room_key,s.target_source_key,s.target_device_statistics,encode(sha256(convert_to(s.id,'UTF8')),'hex'),s.id,s.valid_from,s.valid_to
 FROM private.room_thermometer_spans(p_home_id) s
 WHERE NOT s.present AND s.valid_to>s.valid_from AND NOT EXISTS(SELECT FROM private.energy_heating_history_sources h
   WHERE h.home_id=p_home_id AND h.room_key=s.room_key AND h.basis<>'app'
     AND h.observed_device_statistics<>h.target_device_statistics
     AND h.target_source_key=s.target_source_key AND h.target_device_statistics=s.target_device_statistics
     AND h.valid_from<s.valid_to AND h.valid_to>s.valid_from);
$$;
REVOKE ALL ON FUNCTION private.room_thermometer_assignments(uuid) FROM PUBLIC,anon,authenticated;

CREATE OR REPLACE FUNCTION private.derive_room_thermometer_assignments(p_home_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,private AS $$
BEGIN
 IF NOT EXISTS(SELECT FROM private.energy_heating_history_sources WHERE home_id=p_home_id AND basis='app')
   AND NOT EXISTS(SELECT FROM energy_room_profiles p CROSS JOIN LATERAL jsonb_each(p.rooms) r
     WHERE p.home_id=p_home_id AND jsonb_typeof(r.value)='object' AND r.value ? 'thermometers')
 THEN RETURN; END IF;
 -- The list is the only statement of a room's thermometers: an assignment
 -- entered by hand that changes nothing but the thermometer gives way to it.
 DELETE FROM private.energy_heating_history_sources h WHERE h.home_id=p_home_id AND h.basis<>'app'
   AND h.observed_device_statistics=h.target_device_statistics
   AND h.room_key IN (SELECT s.room_key FROM private.room_thermometer_spans(p_home_id) s);
 DELETE FROM private.energy_heating_history_sources h WHERE h.home_id=p_home_id AND h.basis='app'
   AND NOT EXISTS(SELECT FROM private.room_thermometer_assignments(p_home_id) d
     WHERE d.room_key=h.room_key AND d.target_source_key=h.target_source_key
       AND d.target_device_statistics=h.target_device_statistics AND d.target_device_statistics=h.observed_device_statistics
       AND d.observed_source_key=h.observed_source_key AND d.valid_from=h.valid_from AND d.valid_to=h.valid_to);
 INSERT INTO private.energy_heating_history_sources AS h(home_id,room_key,target_source_key,target_device_statistics,
   observed_source_key,observed_temperature_entity_id,observed_device_statistics,valid_from,valid_to,basis)
 SELECT p_home_id,d.room_key,d.target_source_key,d.target_device_statistics,d.observed_source_key,
   d.observed_temperature_entity_id,d.target_device_statistics,d.valid_from,d.valid_to,'app'
 FROM private.room_thermometer_assignments(p_home_id) d
 ON CONFLICT(home_id,room_key,observed_source_key,valid_from) DO UPDATE SET
   target_source_key=EXCLUDED.target_source_key,target_device_statistics=EXCLUDED.target_device_statistics,
   observed_device_statistics=EXCLUDED.observed_device_statistics,valid_to=EXCLUDED.valid_to,basis='app',
   heater_energy_limits_w='{}'::jsonb,observed_device_power_statistics='{}'::jsonb
 WHERE (h.target_source_key,h.target_device_statistics,h.observed_device_statistics,h.valid_to,h.basis)
   IS DISTINCT FROM (EXCLUDED.target_source_key,EXCLUDED.target_device_statistics,EXCLUDED.observed_device_statistics,EXCLUDED.valid_to,'app');
END; $$;

-- What decides which readings count for a home: the same three parts the
-- fingerprint is taken over, kept readable so two states can be compared.
CREATE FUNCTION private.energy_heating_source_state(p_home_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SET search_path=public,private AS $$
 SELECT jsonb_build_array(
  (SELECT coalesce(jsonb_agg(jsonb_build_array(room_key,source_key,device_statistics) ORDER BY room_key),'[]'::jsonb)
    FROM private.energy_heating_history_targets(p_home_id)),
  (SELECT coalesce(jsonb_agg(to_jsonb(h)-ARRAY['home_id','basis'] ORDER BY room_key,valid_from,valid_to,observed_source_key),'[]'::jsonb)
    FROM private.energy_heating_history_sources h WHERE home_id=p_home_id),
  (SELECT coalesce(jsonb_agg(jsonb_build_array(r.key,r.value->>'source_key') ORDER BY r.key),'[]'::jsonb)
    FROM energy_room_profiles p CROSS JOIN LATERAL jsonb_each(p.rooms) r WHERE p.home_id=p_home_id)
 );
$$;
REVOKE ALL ON FUNCTION private.energy_heating_source_state(uuid) FROM PUBLIC,anon,authenticated;

-- The earliest reading time at which two states make a different thermometer
-- count for some room. 'infinity' when none does. NULL when it cannot be said
-- from the thermometers alone: a room or a meter came, went or changed, or an
-- assignment that changes a meter is involved. NULL always means "any time".
CREATE FUNCTION private.energy_heating_change_from(p_before jsonb,p_after jsonb)
RETURNS timestamptz LANGUAGE sql STABLE AS $$
 WITH side AS (SELECT 0 AS s,p_before AS doc UNION ALL SELECT 1,p_after),
 target AS (SELECT s,t->>0 AS room,t->>1 AS key,t->2 AS meters FROM side CROSS JOIN LATERAL jsonb_array_elements(doc->0) t),
 listed AS (SELECT s,r->>0 AS room,r->>1 AS key FROM side CROSS JOIN LATERAL jsonb_array_elements(doc->2) r),
 assigned AS (SELECT s,h->>'room_key' AS room,h->>'target_source_key' AS target,h->'target_device_statistics' AS meters,
    h->>'observed_source_key' AS key,(h->>'valid_from')::timestamptz AS valid_from,(h->>'valid_to')::timestamptz AS valid_to,
    (h->'observed_device_statistics' IS DISTINCT FROM h->'target_device_statistics'
      OR coalesce(h->'heater_energy_limits_w','{}'::jsonb)<>'{}'::jsonb
      OR coalesce(h->'observed_device_power_statistics','{}'::jsonb)<>'{}'::jsonb) AS more
  FROM side CROSS JOIN LATERAL jsonb_array_elements(doc->1) h),
 live AS (SELECT a.* FROM assigned a JOIN target t ON t.s=a.s AND t.room=a.room AND t.key=a.target AND t.meters=a.meters),
 unsaid AS (
  SELECT 1 WHERE p_before IS NULL OR p_after IS NULL
  UNION ALL SELECT 1 FROM assigned WHERE more
  UNION ALL SELECT 1 FROM (SELECT room,meters FROM target WHERE s=0) b
    FULL JOIN (SELECT room,meters FROM target WHERE s=1) a USING(room) WHERE b.meters IS DISTINCT FROM a.meters
  -- A room that is nobody's target: its thermometer changing is not covered by the timelines below.
  UNION ALL SELECT 1 FROM (SELECT room,b.key AS before_key,a.key AS after_key FROM (SELECT room,key FROM listed WHERE s=0) b
    FULL JOIN (SELECT room,key FROM listed WHERE s=1) a USING(room)) other
    WHERE other.before_key IS DISTINCT FROM other.after_key AND NOT EXISTS(SELECT FROM target t WHERE t.room=other.room)
 ), bound AS (
  SELECT DISTINCT room,at FROM (
   SELECT room,'0001-01-01 00:00:00+00'::timestamptz AS at FROM target
   UNION ALL SELECT room,valid_from FROM live
   UNION ALL SELECT room,valid_to FROM live) every
 ), keyed AS (
  SELECT b.at,
   coalesce((SELECT l.key FROM live l WHERE l.s=0 AND l.room=b.room AND l.valid_from<=b.at AND b.at<l.valid_to LIMIT 1),
     (SELECT t.key FROM target t WHERE t.s=0 AND t.room=b.room)) AS before_key,
   coalesce((SELECT l.key FROM live l WHERE l.s=1 AND l.room=b.room AND l.valid_from<=b.at AND b.at<l.valid_to LIMIT 1),
     (SELECT t.key FROM target t WHERE t.s=1 AND t.room=b.room)) AS after_key
  FROM bound b
 )
 SELECT CASE WHEN EXISTS(SELECT FROM unsaid) THEN NULL
   ELSE coalesce((SELECT min(at) FROM keyed WHERE before_key IS DISTINCT FROM after_key),'infinity'::timestamptz) END;
$$;
REVOKE ALL ON FUNCTION private.energy_heating_change_from(jsonb,jsonb) FROM PUBLIC,anon,authenticated;

-- One row per move of the assignment clock. readings_from NULL: any reading
-- may count differently. Moves made before this table existed have no row, and
-- a reader that finds none treats that as "any".
CREATE TABLE private.energy_heating_source_changes(
 home_id uuid NOT NULL REFERENCES public.homes(id) ON DELETE CASCADE,
 changed_at timestamptz NOT NULL,
 readings_from timestamptz,
 PRIMARY KEY(home_id,changed_at)
);
ALTER TABLE private.energy_heating_source_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.energy_heating_source_changes FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.note_heating_source_change(p_home_id uuid,p_readings_from timestamptz) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=public,private AS $$
 INSERT INTO private.energy_heating_source_changes AS noted(home_id,changed_at,readings_from)
 SELECT r.home_id,r.learning_updated_at,p_readings_from FROM private.energy_heating_source_revisions r WHERE r.home_id=p_home_id
 ON CONFLICT(home_id,changed_at) DO UPDATE SET readings_from=
   CASE WHEN noted.readings_from IS NULL OR EXCLUDED.readings_from IS NULL THEN NULL
        ELSE least(noted.readings_from,EXCLUDED.readings_from) END;
$$;
REVOKE ALL ON FUNCTION private.note_heating_source_change(uuid,timestamptz) FROM PUBLIC,anon,authenticated;

-- The clock's trigger notes each move as "any reading", unless the statement
-- that causes it has said it will note the move itself, with its time.
CREATE OR REPLACE FUNCTION private.track_heating_source_revision() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,private AS $$
DECLARE home uuid; signature text; owner_id uuid; moved boolean;
BEGIN
 FOR home IN SELECT DISTINCT id FROM unnest(ARRAY[
   CASE WHEN TG_OP<>'INSERT' THEN OLD.home_id END,CASE WHEN TG_OP<>'DELETE' THEN NEW.home_id END]) id
   WHERE id IS NOT NULL LOOP
  IF NOT EXISTS(SELECT FROM homes WHERE id=home) THEN CONTINUE; END IF;
  signature:=private.energy_heating_source_fingerprint(home);
  INSERT INTO private.energy_heating_source_revisions AS prior(home_id,fingerprint)
   VALUES(home,signature)
  ON CONFLICT(home_id) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,learning_updated_at=greatest(prior.learning_updated_at,statement_timestamp())
   WHERE prior.fingerprint IS DISTINCT FROM EXCLUDED.fingerprint;
  moved:=FOUND;
  IF moved AND coalesce(current_setting('shs.heating_change_noted',true),'')<>'1' THEN
    PERFORM private.note_heating_source_change(home,NULL);
  END IF;
  -- A household probe assignment can affect every room. Lock current jobs
  -- before the statement's evidence journal takes the home clock. A review
  -- racing publication either vetoes its capture or wakes the newly idle job.
  IF moved AND TG_TABLE_NAME='energy_heating_history_sources' THEN
    FOR owner_id IN SELECT j.id FROM private.energy_learning_jobs j
      JOIN private.energy_room_heating_contexts(home) c ON c.room_key=j.owner_key
      WHERE j.home_id=home AND j.owner_kind='room' ORDER BY j.id FOR UPDATE OF j LOOP
      UPDATE private.energy_learning_jobs SET pending=true,generation=generation+1,fence=fence+1,
        wake_after=now(),lease_until=NULL,attempts=0,last_error=NULL,finished_at=NULL
      WHERE id=owner_id AND NOT pending;
      IF FOUND THEN PERFORM private.wake_energy_learning_job(owner_id); END IF;
    END LOOP;
  END IF;
 END LOOP;
 RETURN NULL;
END; $$;

-- Store a changed catalogue, bring the assignments in line, and note from which
-- reading time the change counts. A failure while deriving is logged and loses
-- neither the catalogue nor the readings sent with it.
CREATE FUNCTION public.replace_energy_room_catalogue(p_home_id uuid,p_rooms jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,private AS $$
DECLARE before_state jsonb; after_state jsonb; saved_connections jsonb;
BEGIN
 before_state:=private.energy_heating_source_state(p_home_id);
 PERFORM set_config('shs.heating_change_noted','1',true);
 INSERT INTO public.energy_room_profiles AS profile(home_id,rooms)
   VALUES(p_home_id,p_rooms)
   ON CONFLICT(home_id) DO UPDATE SET rooms=EXCLUDED.rooms
   RETURNING profile.connections INTO saved_connections;
 BEGIN
  PERFORM private.derive_room_thermometer_assignments(p_home_id);
 EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Room thermometer assignments not derived for home %: %',p_home_id,SQLERRM;
 END;
 PERFORM set_config('shs.heating_change_noted','',true);
 after_state:=private.energy_heating_source_state(p_home_id);
 IF before_state IS DISTINCT FROM after_state THEN
   PERFORM private.note_heating_source_change(p_home_id,private.energy_heating_change_from(before_state,after_state));
 END IF;
 RETURN saved_connections;
END; $$;
REVOKE ALL ON FUNCTION public.replace_energy_room_catalogue(uuid,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.replace_energy_room_catalogue(uuid,jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.record_energy_room_observations(p_home_id uuid, p_rooms jsonb, p_slots jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  saved_connections jsonb;
  accepted integer;
  previous jsonb;
BEGIN
  SELECT rooms, connections INTO previous, saved_connections FROM public.energy_room_profiles WHERE home_id = p_home_id;
  -- The catalogue arrives on every upload; only a changed one is stored again.
  IF NOT FOUND OR previous IS DISTINCT FROM p_rooms THEN
    saved_connections := public.replace_energy_room_catalogue(p_home_id, p_rooms);
  END IF;

  INSERT INTO public.energy_room_probe_slots AS stored (home_id, room_key, source_key, start_ts, temperature_c)
    SELECT p_home_id, slot.room_key, p_rooms -> slot.room_key ->> 'source_key', slot.start_ts, slot.temperature_c
    FROM jsonb_to_recordset(p_slots) AS slot(room_key text, start_ts timestamptz, temperature_c double precision)
    ON CONFLICT (home_id, room_key, source_key, start_ts)
    DO UPDATE SET temperature_c = EXCLUDED.temperature_c
    WHERE stored.temperature_c IS DISTINCT FROM EXCLUDED.temperature_c;
  GET DIAGNOSTICS accepted = ROW_COUNT;

  RETURN jsonb_build_object('connections', saved_connections, 'readings_written', accepted);
END;
$$;
DROP FUNCTION public.derive_energy_room_thermometer_assignments(uuid);

-- For a reader that last saw the assignment clock at p_since: from which
-- reading time must it read again? {"bounded":false} when any reading may be
-- affected or nothing is known; otherwise {"bounded":true,"from":time or null},
-- null when no reading is affected.
CREATE FUNCTION public.get_energy_heating_change_from(p_home_id uuid,p_customer_id uuid,p_since timestamptz)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public,private AS $$
 SELECT CASE WHEN p_since IS NULL OR count(*)=0 OR bool_or(c.readings_from IS NULL) THEN jsonb_build_object('bounded',false)
   ELSE jsonb_build_object('bounded',true,'from',
     CASE WHEN min(c.readings_from)<'infinity'::timestamptz THEN min(c.readings_from) END) END
 FROM private.energy_heating_source_changes c
 WHERE c.home_id=p_home_id AND c.changed_at>p_since AND public.energy_home_matches_customer(p_home_id,p_customer_id);
$$;
REVOKE ALL ON FUNCTION public.get_energy_heating_change_from(uuid,uuid,timestamptz) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.get_energy_heating_change_from(uuid,uuid,timestamptz) TO service_role;

-- The app states a room's thermometers and replays its history from its own
-- list, so the rows derived from that list are not sent back to it. It still
-- receives the assignments entered by hand, which today are changes of meter.
CREATE OR REPLACE FUNCTION public.get_energy_heating_history_sources(p_home_id uuid,p_customer_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=public,private AS $$
DECLARE assignments jsonb;
BEGIN
 IF NOT coalesce(public.energy_home_matches_customer(p_home_id,p_customer_id),false) THEN RAISE EXCEPTION 'Home mismatch'; END IF;
 SELECT coalesce(jsonb_agg(jsonb_build_object(
   'room_key',h.room_key,'target_source_key',h.target_source_key,'target_device_statistics',h.target_device_statistics,
   'observed_source_key',h.observed_source_key,'observed_temperature_entity_id',h.observed_temperature_entity_id,
   'observed_device_statistics',h.observed_device_statistics,
   'observed_device_power_statistics',h.observed_device_power_statistics,
   'valid_from',h.valid_from,'valid_to',h.valid_to,
   'heater_energy_limits_w',h.heater_energy_limits_w
 ) ORDER BY h.room_key,h.valid_from,h.valid_to,h.observed_source_key),'[]'::jsonb) INTO assignments
 FROM private.energy_heating_history_sources h
 JOIN private.energy_heating_history_targets(p_home_id) s ON s.room_key=h.room_key
   AND s.source_key=h.target_source_key AND s.device_statistics=h.target_device_statistics
 WHERE h.home_id=p_home_id AND h.basis<>'app';
 RETURN jsonb_build_object('revision',md5(assignments::text),'assignments',assignments);
END; $$;
