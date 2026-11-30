-- A room's thermometers over time, as the app records them.
-- See docs/energy-optimisation/room-sensor-inputs.md, "A moved or replaced thermometer".
--
-- Until now the room's thermometer in the app's catalogue was taken to have
-- served the room always, unless a dated assignment had been entered by hand.
-- The app now sends, with each room, the dated list of its thermometers:
--   "thermometers": [{ "id": text or null, "from": timestamp or null }, ...]
-- oldest first. `id` is the text whose SHA-256 is the key the entry's readings
-- carry, and null for a stretch with no thermometer. `from` null means from the
-- beginning. The last entry is the room's present thermometer.
--
-- The dated assignments are derived from that list, so the matching rule and
-- every reader of the assignments stay as they are. A catalogue without lists,
-- from an older app, derives nothing and behaves as before.

-- The assignments the lists ask for. One row per earlier entry, for the room's
-- present thermometer and meters. A list that is not well formed, or whose last
-- entry is not the room's present thermometer, asks for nothing. A stretch a
-- hand-entered assignment already covers is left to that assignment.
CREATE FUNCTION private.room_thermometer_assignments(p_home_id uuid)
RETURNS TABLE(room_key text,target_source_key text,target_device_statistics jsonb,
  observed_source_key text,observed_temperature_entity_id text,valid_from timestamptz,valid_to timestamptz)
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
 ), spans AS (
  SELECT o.room_key,o.source_key,o.device_statistics,coalesce(o.id,'none') AS id,
    coalesce(o.since,'0001-01-01 00:00:00+00'::timestamptz) AS valid_from,o.later AS valid_to
  FROM ordered o JOIN sound USING(room_key) WHERE o.ord<o.total
  UNION ALL
  -- A first entry with a date: before it the room had no thermometer.
  SELECT o.room_key,o.source_key,o.device_statistics,'none','0001-01-01 00:00:00+00'::timestamptz,o.since
  FROM ordered o JOIN sound USING(room_key) WHERE o.ord=1 AND o.since IS NOT NULL
 )
 SELECT s.room_key,s.source_key,s.device_statistics,encode(sha256(convert_to(s.id,'UTF8')),'hex'),s.id,s.valid_from,s.valid_to
 FROM spans s
 WHERE s.valid_to>s.valid_from AND NOT EXISTS(SELECT FROM private.energy_heating_history_sources h
   WHERE h.home_id=p_home_id AND h.room_key=s.room_key AND h.basis<>'app'
     AND h.target_source_key=s.source_key AND h.target_device_statistics=s.device_statistics
     AND h.valid_from<s.valid_to AND h.valid_to>s.valid_from);
$$;
REVOKE ALL ON FUNCTION private.room_thermometer_assignments(uuid) FROM PUBLIC,anon,authenticated;

-- Bring the stored assignments with basis 'app' in line with the lists. Rows
-- that already say the same are not touched, so a repeated catalogue moves no
-- clock and wakes no learning.
CREATE FUNCTION private.derive_room_thermometer_assignments(p_home_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,private AS $$
BEGIN
 IF NOT EXISTS(SELECT FROM private.energy_heating_history_sources WHERE home_id=p_home_id AND basis='app')
   AND NOT EXISTS(SELECT FROM energy_room_profiles p CROSS JOIN LATERAL jsonb_each(p.rooms) r
     WHERE p.home_id=p_home_id AND jsonb_typeof(r.value)='object' AND r.value ? 'thermometers')
 THEN RETURN; END IF;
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
 -- The same thermometer from the same time can only be an assignment for a
 -- thermometer the room no longer has; the list now speaks for that stretch.
 ON CONFLICT(home_id,room_key,observed_source_key,valid_from) DO UPDATE SET
   target_source_key=EXCLUDED.target_source_key,target_device_statistics=EXCLUDED.target_device_statistics,
   observed_device_statistics=EXCLUDED.observed_device_statistics,valid_to=EXCLUDED.valid_to,basis='app',
   heater_energy_limits_w='{}'::jsonb,observed_device_power_statistics='{}'::jsonb
 WHERE (h.target_source_key,h.target_device_statistics,h.observed_device_statistics,h.valid_to,h.basis)
   IS DISTINCT FROM (EXCLUDED.target_source_key,EXCLUDED.target_device_statistics,EXCLUDED.observed_device_statistics,EXCLUDED.valid_to,'app');
END; $$;
REVOKE ALL ON FUNCTION private.derive_room_thermometer_assignments(uuid) FROM PUBLIC,anon,authenticated;

-- The catalogue is stored by the app's own role, which cannot reach the private
-- schema. This is its one way in, and it takes nothing but the home.
CREATE FUNCTION public.derive_energy_room_thermometer_assignments(p_home_id uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path=public,private AS $$
 SELECT private.derive_room_thermometer_assignments(p_home_id);
$$;
REVOKE ALL ON FUNCTION public.derive_energy_room_thermometer_assignments(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.derive_energy_room_thermometer_assignments(uuid) TO service_role;

-- The catalogue arrives on every upload. Assignments are derived only when it
-- differs from the stored one, and a failure there never loses the catalogue
-- or the readings sent with it.
CREATE OR REPLACE FUNCTION public.record_energy_room_observations(p_home_id uuid, p_rooms jsonb, p_slots jsonb)
RETURNS jsonb LANGUAGE plpgsql SET search_path = public AS $$
DECLARE
  saved_connections jsonb;
  accepted integer;
  previous jsonb;
BEGIN
  SELECT rooms INTO previous FROM public.energy_room_profiles WHERE home_id = p_home_id;
  INSERT INTO public.energy_room_profiles AS profile (home_id, rooms)
    VALUES (p_home_id, p_rooms)
    ON CONFLICT (home_id) DO UPDATE SET rooms = EXCLUDED.rooms
    RETURNING profile.connections INTO saved_connections;

  IF previous IS DISTINCT FROM p_rooms THEN
    BEGIN
      PERFORM public.derive_energy_room_thermometer_assignments(p_home_id);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'Room thermometer assignments not derived for home %: %', p_home_id, SQLERRM;
    END;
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

-- An assignment names the room's meters, so a changed meter needs the rows
-- derived again. Only the columns the room's meters are read from count.
CREATE FUNCTION private.rederive_room_thermometer_assignments() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,private AS $$
DECLARE home uuid;
BEGIN
 -- Nothing here may stop a device from being saved.
 BEGIN
  IF TG_OP='UPDATE' AND (OLD.home_id,OLD.device_key,OLD.statistic_id,OLD.category,OLD.mapping_summary,OLD.control_type_override,
      OLD.mapping_status,OLD.mapped_control_type,OLD.planning_role_override,OLD.retired_at)
    IS NOT DISTINCT FROM (NEW.home_id,NEW.device_key,NEW.statistic_id,NEW.category,NEW.mapping_summary,NEW.control_type_override,
      NEW.mapping_status,NEW.mapped_control_type,NEW.planning_role_override,NEW.retired_at)
  THEN RETURN NULL; END IF;
  FOR home IN SELECT DISTINCT id FROM unnest(ARRAY[
    CASE WHEN TG_OP<>'INSERT' THEN OLD.home_id END,CASE WHEN TG_OP<>'DELETE' THEN NEW.home_id END]) id
    WHERE id IS NOT NULL LOOP
   PERFORM private.derive_room_thermometer_assignments(home);
  END LOOP;
 EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Room thermometer assignments not derived after a device change: %', SQLERRM;
 END;
 RETURN NULL;
END; $$;
REVOKE ALL ON FUNCTION private.rederive_room_thermometer_assignments() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER room_thermometer_assignments AFTER INSERT OR UPDATE OR DELETE ON public.energy_optimisation_devices
 FOR EACH ROW EXECUTE FUNCTION private.rederive_room_thermometer_assignments();
