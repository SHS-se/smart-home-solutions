-- The newest humidity of a home's rooms, for a plan whose room model uses a door.
-- See docs/energy-optimisation/room-humidity.md, "What planning assumes about the door".
--
-- A planning capture calls this only for a home where a planned room uses a
-- door, and apart from the read of the stored fits, so that humidity can never
-- cost a plan its fits. It returns the rows of today and yesterday (UTC), at
-- most two per room that measures humidity; the caller takes each room's last
-- known hour. Read through the primary key by home: the home's index entries,
-- about ten pages for a year of five rooms, and the few rows that match.
CREATE FUNCTION public.capture_energy_room_humidity(p_home_id uuid, p_customer_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('room_key', d.room_key, 'day', d.day, 'mean_pct', to_jsonb(d.mean_pct))
    ORDER BY d.room_key, d.day), '[]'::jsonb)
  FROM public.energy_room_humidity_days d
  WHERE d.home_id = p_home_id AND d.customer_id = p_customer_id
    AND d.day >= (statement_timestamp() AT TIME ZONE 'UTC')::date - 1;
$$;
REVOKE ALL ON FUNCTION public.capture_energy_room_humidity(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.capture_energy_room_humidity(uuid, uuid) TO service_role;
