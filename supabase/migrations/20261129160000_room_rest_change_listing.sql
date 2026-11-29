-- The first deployment of the room history archive listed changed days by
-- reading every row of the room's history, including the older quarter table,
-- and did not finish on the TEST home. The listing must cost what changed.
--
-- The change clock gets an index on each native table, so "changed since" is a
-- range read. A first run no longer lists days from the rows at all: the caller
-- takes every day from the earliest native reading, found through the existing
-- start-time indexes. The older quarter table is not read here; its days are
-- inside that range, and the caller always re-reduces the days since its last
-- sync.
CREATE INDEX energy_heating_observations_changed
  ON public.energy_heating_observations (home_id, room_key, learning_updated_at);
CREATE INDEX energy_heating_probe_observations_changed
  ON public.energy_heating_probe_observations (home_id, learning_updated_at);

CREATE OR REPLACE FUNCTION public.get_energy_room_rest_changes(
  p_home_id uuid, p_customer_id uuid, p_room_key text, p_since timestamptz
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, private SET jit = off AS $$
  SELECT jsonb_build_object(
    'clock', statement_timestamp(),
    'policy_at', (SELECT r.learning_updated_at FROM private.energy_heating_source_revisions r WHERE r.home_id = p_home_id),
    -- The UTC day of the earliest native reading for this room or this home's thermometers.
    'first_day', (SELECT floor(extract(epoch FROM min(earliest.at)) / 86400)::integer FROM (
      SELECT (SELECT n.start_ts FROM energy_heating_observations n
        WHERE n.home_id = p_home_id AND n.room_key = p_room_key ORDER BY n.start_ts LIMIT 1) AS at
      UNION ALL
      SELECT (SELECT p.start_ts FROM energy_heating_probe_observations p
        WHERE p.home_id = p_home_id ORDER BY p.start_ts LIMIT 1)
    ) earliest),
    -- The UTC days whose native evidence changed after p_since; none when p_since is NULL.
    'days', coalesce((SELECT jsonb_agg(changed.day ORDER BY changed.day) FROM (
      SELECT floor(extract(epoch FROM n.start_ts) / 86400)::integer AS day
      FROM energy_heating_observations n
      WHERE n.home_id = p_home_id AND n.room_key = p_room_key AND n.learning_updated_at > p_since
      UNION
      SELECT floor(extract(epoch FROM p.start_ts) / 86400)::integer
      FROM energy_heating_probe_observations p
      WHERE p.home_id = p_home_id AND p.learning_updated_at > p_since
    ) changed), '[]'::jsonb))
  WHERE public.energy_home_matches_customer(p_home_id, p_customer_id);
$$;
REVOKE ALL ON FUNCTION public.get_energy_room_rest_changes(uuid, uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_energy_room_rest_changes(uuid, uuid, text, timestamptz) TO service_role;
