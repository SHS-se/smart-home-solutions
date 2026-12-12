-- Sunlight for the room resting-temperature model's stored days.
-- See docs/energy-optimisation/room-rest-model.md, "Sunlight in the stored days".
--
-- The stored days took their irradiance from the native observations, which
-- only the switched-off room learner filled. Since 1 December 2026 every new
-- day was stored without it, and the fit leaves out every daylight hour whose
-- sunlight is unknown. The archive now fills the unknown hours itself from the
-- irradiance provider; this writes them.
--
-- One statement per room. Only unknown hours are written: an hour the
-- observations already gave keeps its value, so a fill racing a reduction of
-- the same day can never replace what the reduction stored.
CREATE FUNCTION public.patch_energy_room_rest_sunlight(p_home_id uuid, p_room_key text, p_days jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public AS $$
DECLARE patched integer;
BEGIN
  IF jsonb_typeof(p_days) IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Invalid sunlight days' USING ERRCODE='22023'; END IF;
  UPDATE public.energy_room_rest_days d
  SET solar_w_m2 = ARRAY(
    SELECT coalesce(d.solar_w_m2[i],
      CASE WHEN jsonb_typeof(p.solar->(i-1))='number' AND (p.solar->>(i-1))::real >= 0 THEN (p.solar->>(i-1))::real END)
    FROM generate_series(1,24) AS i ORDER BY i)
  FROM jsonb_to_recordset(p_days) AS p(day date, solar jsonb)
  WHERE d.home_id=p_home_id AND d.room_key=p_room_key AND d.day=p.day
    AND jsonb_typeof(p.solar)='array' AND jsonb_array_length(p.solar)=24;
  GET DIAGNOSTICS patched=ROW_COUNT;
  RETURN patched;
END;
$$;
REVOKE ALL ON FUNCTION public.patch_energy_room_rest_sunlight(uuid,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.patch_energy_room_rest_sunlight(uuid,text,jsonb) TO service_role;
