-- Hourly room humidity for the room resting-temperature model.
-- See docs/energy-optimisation/room-humidity.md, "Where it is stored".
--
-- One row per room and UTC day: the 24 hours' mean relative humidity and
-- highest reading in %, NULL where an hour is unknown. It is kept apart from
-- the temperature history on purpose: adding humidity to the observation
-- tables or to energy_room_rest_days would mark every stored day as changed
-- and have the whole history reduced again. A room's year is about 400 small
-- rows read by primary key range, 15 to 30 pages with nothing cached.
CREATE TABLE public.energy_room_humidity_days (
  home_id uuid NOT NULL REFERENCES public.homes(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL,
  room_key text NOT NULL CHECK (length(room_key) > 0),
  day date NOT NULL,
  mean_pct real[] NOT NULL CHECK (array_length(mean_pct, 1) = 24),
  max_pct real[] NOT NULL CHECK (array_length(max_pct, 1) = 24),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (home_id, room_key, day),
  CHECK (public.energy_home_matches_customer(home_id, customer_id))
);
ALTER TABLE public.energy_room_humidity_days ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.energy_room_humidity_days FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.energy_room_humidity_days TO service_role;

-- Store the hours of one upload: `p_rows` is a list of
-- {room_key, day, mean_pct[24], max_pct[24]}, one entry per room and day.
-- An hour that arrives with a mean replaces the stored hour, its highest
-- reading included. A NULL never erases a stored reading, so a partly known
-- day sent twice loses nothing: late and missing humidity is ordinary input.
-- Returns the number of hours with a reading in what was sent.
CREATE FUNCTION public.record_energy_room_humidity(p_home_id uuid, p_customer_id uuid, p_rows jsonb)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE stored integer;
BEGIN
  IF NOT public.energy_home_matches_customer(p_home_id, p_customer_id) THEN RAISE EXCEPTION 'Home mismatch'; END IF;
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Room humidity rows must be a list'; END IF;
  INSERT INTO public.energy_room_humidity_days AS d (home_id, customer_id, room_key, day, mean_pct, max_pct)
    SELECT p_home_id, p_customer_id, r.room_key, r.day, r.mean_pct, r.max_pct
    FROM jsonb_to_recordset(p_rows) AS r(room_key text, day date, mean_pct real[], max_pct real[])
    ON CONFLICT (home_id, room_key, day) DO UPDATE SET (mean_pct, max_pct, updated_at) = (
      SELECT array_agg(coalesce(h.new_mean, h.old_mean) ORDER BY h.hour),
             array_agg(CASE WHEN h.new_mean IS NULL THEN h.old_max ELSE h.new_max END ORDER BY h.hour),
             statement_timestamp()
      FROM unnest(EXCLUDED.mean_pct, EXCLUDED.max_pct, d.mean_pct, d.max_pct)
        WITH ORDINALITY AS h(new_mean, new_max, old_mean, old_max, hour));
  SELECT coalesce(sum((SELECT count(*) FROM unnest(r.mean_pct) AS hour(value) WHERE hour.value IS NOT NULL)), 0)::integer
    INTO stored
    FROM jsonb_to_recordset(p_rows) AS r(room_key text, day date, mean_pct real[], max_pct real[]);
  RETURN stored;
END; $$;
REVOKE ALL ON FUNCTION public.record_energy_room_humidity(uuid, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_energy_room_humidity(uuid, uuid, jsonb) TO service_role;
