-- Stored hourly history for the room resting-temperature model.
-- See docs/energy-optimisation/room-rest-model.md, "Stored hourly history".
--
-- One row per room and UTC day: 24 hourly means, NULL where an hour is
-- missing. It is the reduction of the same source-qualified native reader the
-- Model tab used, kept so that a view does not re-read raw history and so that
-- the model keeps winters older than the raw observations' retention.
CREATE TABLE public.energy_room_rest_days (
  home_id uuid NOT NULL REFERENCES public.homes(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL,
  room_key text NOT NULL CHECK (length(room_key) > 0),
  day date NOT NULL,
  room_c real[] NOT NULL CHECK (array_length(room_c, 1) = 24),
  outdoor_c real[] NOT NULL CHECK (array_length(outdoor_c, 1) = 24),
  heater_kw real[] NOT NULL CHECK (array_length(heater_kw, 1) = 24),
  solar_w_m2 real[] NOT NULL CHECK (array_length(solar_w_m2, 1) = 24),
  -- Connected rooms' hourly temperatures by room key, each an array of 24.
  peer_c jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(peer_c) = 'object'),
  reduced_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (home_id, room_key, day),
  CHECK (public.energy_home_matches_customer(home_id, customer_id))
);
ALTER TABLE public.energy_room_rest_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.energy_room_rest_days FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.energy_room_rest_days TO service_role;

-- What each room's archive has processed. `evidence_at` is the observation
-- change clock already listed; `pending_days` are UTC days (days since the
-- Unix epoch) listed as changed and not yet reduced.
CREATE TABLE public.energy_room_rest_archives (
  home_id uuid NOT NULL REFERENCES public.homes(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL,
  room_key text NOT NULL CHECK (length(room_key) > 0),
  peers text[] NOT NULL DEFAULT '{}',
  evidence_at timestamptz,
  policy_at timestamptz,
  pending_days integer[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (home_id, room_key),
  CHECK (public.energy_home_matches_customer(home_id, customer_id))
);
ALTER TABLE public.energy_room_rest_archives ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.energy_room_rest_archives FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.energy_room_rest_archives TO service_role;

-- The UTC days in which this room's evidence changed after `p_since`; every
-- day with evidence when `p_since` is NULL. `learning_updated_at` advances only
-- when a measured field changes, so identical overlap uploads list nothing.
-- `policy_at` is the home's reviewed meter and thermometer assignment clock: a
-- change there can alter any day, and the caller then lists every day again.
CREATE FUNCTION public.get_energy_room_rest_changes(
  p_home_id uuid, p_customer_id uuid, p_room_key text, p_since timestamptz
) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, private SET jit = off AS $$
  SELECT jsonb_build_object(
    'clock', statement_timestamp(),
    'policy_at', (SELECT r.learning_updated_at FROM private.energy_heating_source_revisions r WHERE r.home_id = p_home_id),
    'days', coalesce((SELECT jsonb_agg(changed.day ORDER BY changed.day) FROM (
      SELECT floor(extract(epoch FROM n.start_ts) / 86400)::integer AS day
      FROM energy_heating_observations n
      WHERE n.home_id = p_home_id AND n.customer_id = p_customer_id AND n.room_key = p_room_key
        AND (p_since IS NULL OR n.learning_updated_at > p_since)
      UNION
      SELECT floor(extract(epoch FROM p.start_ts) / 86400)::integer
      FROM energy_heating_probe_observations p
      WHERE p.home_id = p_home_id AND p.customer_id = p_customer_id
        AND (p_since IS NULL OR p.learning_updated_at > p_since)
      UNION
      SELECT floor(extract(epoch FROM s.start_ts) / 86400)::integer
      FROM energy_optimisation_thermal_slots s
      WHERE s.home_id = p_home_id AND s.customer_id = p_customer_id AND s.room_key = p_room_key
        AND (p_since IS NULL OR s.learning_updated_at > p_since)
    ) changed), '[]'::jsonb))
  WHERE public.energy_home_matches_customer(p_home_id, p_customer_id);
$$;
REVOKE ALL ON FUNCTION public.get_energy_room_rest_changes(uuid, uuid, text, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_energy_room_rest_changes(uuid, uuid, text, timestamptz) TO service_role;
