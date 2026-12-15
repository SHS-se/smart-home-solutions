-- The house as a whole: one stored fit per home of how the mean of its rooms cools.
-- See docs/energy-optimisation/room-rest-model.md, "The house as a whole".
--
-- A plan forecasts a connected room in Off mode along this curve instead of
-- keeping it at its present reading. The fit is made once a day by
-- energy-room-rest-refit in a request of its own, after the home's rooms, from
-- the rooms' stored hourly history. Planning reads the row in the statement
-- that reads the rooms' fits and never makes it. A few hundred bytes per home.
-- Row-level security and grants are those of energy_room_rest_models.
CREATE TABLE public.energy_home_rest_models (
  home_id uuid PRIMARY KEY REFERENCES public.homes(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL,
  -- NULL: not fitted yet, or the history does not give a fit.
  model jsonb CHECK (model IS NULL OR jsonb_typeof(model) = 'object'),
  -- The newest hour of history behind the fit, in hours since the Unix epoch.
  through_hour integer,
  fitted_at timestamptz,
  fit_ms real,
  -- A request that failed or never came back is not repeated before this.
  retry_after timestamptz,
  -- A fit in progress; released when it ends, and expiring on its own.
  claimed_until timestamptz,
  CHECK (public.energy_home_matches_customer(home_id, customer_id))
);
ALTER TABLE public.energy_home_rest_models ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.energy_home_rest_models FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.energy_home_rest_models TO service_role;

-- Take the home's fit when it is due: it has none, or its fit is
-- `p_refit_hours` old (ROOM_REST_REFIT_HOURS in stored.ts, the rooms' own daily
-- age). It shares the rooms' advisory lock and is not handed out while a room
-- of the home is being refreshed, so a home does one piece of work at a time.
-- Only a home with a room planning asked for in the last two days is taken,
-- and the rooms returned are those: their stored days are what is read.
-- The attempt is recorded with the claim, as a room's is: not due again for 30
-- minutes unless the request ends normally and clears it.
CREATE FUNCTION public.claim_energy_home_rest_refit(p_home_id uuid, p_refit_hours integer)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, private AS $$
DECLARE owner uuid; keys text[];
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('energy_room_rest_refit:' || p_home_id::text, 0));
  IF EXISTS (SELECT FROM public.energy_room_rest_models m
    WHERE m.home_id = p_home_id AND m.claimed_until >= statement_timestamp()) THEN RETURN NULL; END IF;
  SELECT array_agg(m.room_key ORDER BY m.room_key), min(m.customer_id::text)::uuid INTO keys, owner
    FROM public.energy_room_rest_models m
    WHERE m.home_id = p_home_id AND m.wanted_at > statement_timestamp() - interval '2 days';
  IF keys IS NULL THEN RETURN NULL; END IF;
  INSERT INTO public.energy_home_rest_models (home_id, customer_id) VALUES (p_home_id, owner)
    ON CONFLICT (home_id) DO NOTHING;
  UPDATE public.energy_home_rest_models h
    SET claimed_until = statement_timestamp() + interval '3 minutes',
        retry_after = statement_timestamp() + interval '30 minutes'
    WHERE h.home_id = p_home_id
      AND (h.fitted_at IS NULL OR h.fitted_at <= statement_timestamp() - make_interval(hours => greatest(p_refit_hours, 1)))
      AND (h.retry_after IS NULL OR h.retry_after < statement_timestamp())
      AND (h.claimed_until IS NULL OR h.claimed_until < statement_timestamp());
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('room_keys', to_jsonb(keys));
END; $$;
REVOKE ALL ON FUNCTION public.claim_energy_home_rest_refit(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_energy_home_rest_refit(uuid, integer) TO service_role;

-- What one planning capture reads, in one statement, now with the home's fit:
-- one more row by primary key. Everything else is as it was
-- (20261201233000_room_rest_models.sql).
CREATE OR REPLACE FUNCTION public.capture_energy_room_rest_models(p_home_id uuid, p_customer_id uuid, p_room_keys text[])
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, private AS $$
BEGIN
  IF NOT public.energy_home_matches_customer(p_home_id, p_customer_id) THEN RAISE EXCEPTION 'Home mismatch'; END IF;
  INSERT INTO public.energy_room_rest_models (home_id, customer_id, room_key)
    SELECT p_home_id, p_customer_id, wanted.room_key
    FROM (SELECT DISTINCT unnest(p_room_keys) AS room_key) wanted
    WHERE length(wanted.room_key) > 0
    ON CONFLICT (home_id, room_key) DO NOTHING;
  UPDATE public.energy_room_rest_models m SET wanted_at = statement_timestamp()
    WHERE m.home_id = p_home_id AND m.room_key = ANY(p_room_keys)
      AND m.wanted_at < statement_timestamp() - interval '1 day';
  RETURN jsonb_build_object(
    'rooms', coalesce((SELECT jsonb_agg(jsonb_build_object('room_key', m.room_key, 'model', m.model,
        'peer_references', m.peer_references, 'fitted_at', m.fitted_at) ORDER BY m.room_key)
      FROM public.energy_room_rest_models m
      WHERE m.home_id = p_home_id AND m.room_key = ANY(p_room_keys) AND m.fitted_at IS NOT NULL), '[]'::jsonb),
    'names', coalesce((SELECT jsonb_object_agg(room.key, room.value->>'name')
      FROM public.energy_room_profiles profile CROSS JOIN LATERAL jsonb_each(profile.rooms) AS room
      WHERE profile.home_id = p_home_id AND jsonb_typeof(profile.rooms) = 'object'
        AND jsonb_typeof(room.value->'name') = 'string'), '{}'::jsonb),
    'location', (SELECT jsonb_build_object('latitude', place.latitude, 'longitude', place.longitude)
      FROM public.energy_home_locations place WHERE place.home_id = p_home_id),
    'house', (SELECT h.model FROM public.energy_home_rest_models h WHERE h.home_id = p_home_id),
    -- While a refresh of the home is in progress it goes on to the next room by itself.
    'due', EXISTS (SELECT FROM public.energy_room_rest_models m
        WHERE m.home_id = p_home_id AND private.energy_room_rest_due(m))
      AND NOT EXISTS (SELECT FROM public.energy_room_rest_models m
        WHERE m.home_id = p_home_id AND m.claimed_until >= statement_timestamp()));
END; $$;
REVOKE ALL ON FUNCTION public.capture_energy_room_rest_models(uuid, uuid, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.capture_energy_room_rest_models(uuid, uuid, text[]) TO service_role;
