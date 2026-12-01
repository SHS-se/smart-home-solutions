-- The stored fit of the room resting-temperature model, which planning reads.
-- See docs/energy-optimisation/room-rest-model.md, "Switching planning to this
-- model" and "Fast and efficient by requirement".
--
-- One row per room: the model, and a reference table for each connected room
-- the model reads. A few kilobytes. Planning reads a home's rows in one
-- statement and never fits. The Model tab stores the fit it shows, and
-- energy-room-rest-refit keeps a room current that nobody views, one room per
-- request.
CREATE TABLE public.energy_room_rest_models (
  home_id uuid NOT NULL REFERENCES public.homes(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL,
  room_key text NOT NULL CHECK (length(room_key) > 0),
  -- NULL: not fitted yet, or the history is still too short to fit.
  model jsonb CHECK (model IS NULL OR jsonb_typeof(model) = 'object'),
  -- Reference temperatures of each connected room in the model, by room key.
  peer_references jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(peer_references) = 'object'),
  -- The newest hour of history behind the fit, in hours since the Unix epoch.
  through_hour integer,
  fitted_at timestamptz,
  fit_ms real,
  -- When the room's stored history was last brought up to date.
  checked_at timestamptz,
  -- Days of history still to be read when a refresh was left unfinished.
  backlog integer,
  -- A failed or stalled refresh is not tried again before this.
  retry_after timestamptz,
  -- A refresh in progress; released when it ends, and expiring on its own.
  claimed_until timestamptz,
  -- When planning last asked for the room. A room planning no longer asks for is no longer refreshed.
  wanted_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (home_id, room_key),
  CHECK (public.energy_home_matches_customer(home_id, customer_id))
);
ALTER TABLE public.energy_room_rest_models ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.energy_room_rest_models FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.energy_room_rest_models TO service_role;

-- A room is due when its history has not been checked for three hours, it is
-- not waiting out a failure, and planning asked for it in the last two days.
-- Checking is cheap: the archive lists what changed through an index and reads
-- only those days. The fit itself is made again once a day, and at once when
-- hours older than yesterday changed (stored.ts).
CREATE FUNCTION private.energy_room_rest_due(m public.energy_room_rest_models) RETURNS boolean
LANGUAGE sql STABLE SET search_path = public, private AS $$
  SELECT (m.checked_at IS NULL OR m.checked_at < statement_timestamp() - interval '3 hours')
    AND (m.retry_after IS NULL OR m.retry_after < statement_timestamp())
    AND m.wanted_at > statement_timestamp() - interval '2 days';
$$;
REVOKE ALL ON FUNCTION private.energy_room_rest_due(public.energy_room_rest_models) FROM PUBLIC, anon, authenticated, service_role;

-- What one planning capture reads, in one statement: the stored fits of the
-- rooms it plans, the names the owner gave the home's rooms (for notes about
-- connected rooms), the home's stored coordinates (for the sun) and whether a
-- room is due, so that the caller can wake the refit without waiting for it.
-- A room planning has not asked for before gets an empty row, which is how the
-- refit finds it. `wanted_at` is written at most once a day per room.
CREATE FUNCTION public.capture_energy_room_rest_models(p_home_id uuid, p_customer_id uuid, p_room_keys text[])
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
    -- While a refresh of the home is in progress it goes on to the next room by itself.
    'due', EXISTS (SELECT FROM public.energy_room_rest_models m
        WHERE m.home_id = p_home_id AND private.energy_room_rest_due(m))
      AND NOT EXISTS (SELECT FROM public.energy_room_rest_models m
        WHERE m.home_id = p_home_id AND m.claimed_until >= statement_timestamp()));
END; $$;
REVOKE ALL ON FUNCTION public.capture_energy_room_rest_models(uuid, uuid, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.capture_energy_room_rest_models(uuid, uuid, text[]) TO service_role;

-- Take the home's next due room, the one checked longest ago. One room of a
-- home is refreshed at a time: while a claim is held, nothing else is handed
-- out for that home, and the advisory lock makes two simultaneous calls take
-- turns. A claim expires by itself after three minutes if its holder died.
CREATE FUNCTION public.claim_energy_room_rest_refit(p_home_id uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, private AS $$
DECLARE target public.energy_room_rest_models%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('energy_room_rest_refit:' || p_home_id::text, 0));
  IF EXISTS (SELECT FROM public.energy_room_rest_models m
    WHERE m.home_id = p_home_id AND m.claimed_until >= statement_timestamp()) THEN RETURN NULL; END IF;
  SELECT m.* INTO target FROM public.energy_room_rest_models m
    WHERE m.home_id = p_home_id AND private.energy_room_rest_due(m)
    ORDER BY m.checked_at NULLS FIRST, m.room_key LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE public.energy_room_rest_models m SET claimed_until = statement_timestamp() + interval '3 minutes'
    WHERE m.home_id = target.home_id AND m.room_key = target.room_key;
  RETURN jsonb_build_object('room_key', target.room_key, 'customer_id', target.customer_id,
    'fitted_at', target.fitted_at, 'backlog', target.backlog,
    'more', EXISTS (SELECT FROM public.energy_room_rest_models m
      WHERE m.home_id = p_home_id AND m.room_key <> target.room_key AND private.energy_room_rest_due(m)));
END; $$;
REVOKE ALL ON FUNCTION public.claim_energy_room_rest_refit(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_energy_room_rest_refit(uuid) TO service_role;
