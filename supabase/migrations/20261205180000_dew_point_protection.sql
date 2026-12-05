-- Dew point protection for a room's Off mode.
-- See docs/energy-optimisation/vacation-mode.md, "Dew point protection".
--
-- Owner decision, 5 December 2026: a room set up with a temperature and a
-- relative humidity sensor is held above its dew point in Off mode by default,
-- and the household chooses per room with one box on the Comfort editor's Off
-- card. With the box ticked the Off temperature is kept but not used; cleared,
-- the Off temperature applies and the dew point is not used.
--
-- The box is ticked for every room from the start. It has an effect only in a
-- room that measures humidity: a room that never has is held at its Off
-- temperature exactly as before.
ALTER TABLE public.energy_optimisation_comfort_schedules
  ADD COLUMN off_above_dew_point boolean NOT NULL DEFAULT true;

-- The last day's hours of a home's rooms that measure humidity: each hour's
-- mean room temperature beside its mean relative humidity. One row per room
-- asked for, with `measured` true when the room has had a humidity reading at
-- any time, so a caller can tell a room without a sensor from one whose
-- readings have stopped.
--
-- `hours` is a list of [hour since the epoch, °C, %], oldest first, of the
-- hours that began in the last 25 hours and have both figures. The caller
-- works out the dew points (supabase/functions/_shared/room-dew-point.ts).
--
-- Designed for a cold cache: per room that measures humidity, at most three
-- rows of energy_room_humidity_days by primary key and, for each of at most
-- 25 hours, the four quarters of energy_optimisation_thermal_slots that
-- idx_energy_optimisation_thermal_room_start keeps side by side. They are the
-- newest rows of the home, the same ones a planning capture already reads. A
-- room that measures no humidity costs one index probe.
CREATE FUNCTION private.energy_room_dew_point_hours(p_home_id uuid, p_customer_id uuid, p_room_keys text[])
RETURNS jsonb LANGUAGE sql STABLE SET search_path = public AS $$
  WITH rooms AS (
    SELECT k.room_key, EXISTS (
      SELECT FROM public.energy_room_humidity_days d
      WHERE d.home_id = p_home_id AND d.room_key = k.room_key AND d.customer_id = p_customer_id
    ) AS measured
    FROM (SELECT DISTINCT unnest(p_room_keys) AS room_key) k
  ), humidity AS (
    SELECT d.room_key,
      (d.day::timestamp AT TIME ZONE 'UTC') + make_interval(hours => h.position::integer - 1) AS hour_ts,
      h.pct
    FROM public.energy_room_humidity_days d
    JOIN rooms ON rooms.room_key = d.room_key AND rooms.measured
    CROSS JOIN LATERAL unnest(d.mean_pct) WITH ORDINALITY AS h(pct, position)
    WHERE d.home_id = p_home_id AND d.customer_id = p_customer_id
      AND d.day >= ((statement_timestamp() - interval '25 hours') AT TIME ZONE 'UTC')::date
      AND h.pct IS NOT NULL
  ), hours AS (
    SELECT u.room_key, u.hour_ts, u.pct, (
      SELECT avg(s.room_temperature_c)::double precision
      FROM public.energy_optimisation_thermal_slots s
      WHERE s.home_id = p_home_id AND s.room_key = u.room_key
        AND s.start_ts >= u.hour_ts AND s.start_ts < u.hour_ts + interval '1 hour'
    ) AS temperature_c
    FROM humidity u
    WHERE u.hour_ts >= statement_timestamp() - interval '25 hours'
      AND u.hour_ts <= statement_timestamp()
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'room_key', r.room_key,
    'measured', r.measured,
    'hours', coalesce((
      SELECT jsonb_agg(jsonb_build_array(
        (extract(epoch FROM x.hour_ts)::bigint / 3600), round(x.temperature_c::numeric, 2), round(x.pct::numeric, 1)
      ) ORDER BY x.hour_ts)
      FROM hours x WHERE x.room_key = r.room_key AND x.temperature_c IS NOT NULL
    ), '[]'::jsonb)
  ) ORDER BY r.room_key), '[]'::jsonb)
  FROM rooms r;
$$;
REVOKE ALL ON FUNCTION private.energy_room_dew_point_hours(uuid, uuid, text[]) FROM PUBLIC, anon, authenticated;

-- For a planning capture.
CREATE FUNCTION public.capture_energy_room_dew_points(p_home_id uuid, p_customer_id uuid, p_room_keys text[])
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT private.energy_room_dew_point_hours(p_home_id, p_customer_id, p_room_keys);
$$;
REVOKE ALL ON FUNCTION public.capture_energy_room_dew_points(uuid, uuid, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.capture_energy_room_dew_points(uuid, uuid, text[]) TO service_role;

-- For the Comfort editor, which shows the figure a ticked room is held at:
-- the same hours, for the rooms of a home the signed-in person may see.
CREATE FUNCTION public.get_energy_room_dew_points(p_home_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT coalesce((
    SELECT private.energy_room_dew_point_hours(p_home_id, home.customer_id, coalesce((
      SELECT array_agg(schedule.room_key)
      FROM public.energy_optimisation_comfort_schedules schedule
      WHERE schedule.home_id = home.id AND schedule.customer_id = home.customer_id
    ), '{}'::text[]))
    FROM public.homes home
    WHERE home.id = p_home_id AND auth.uid() IS NOT NULL
      AND public.can_access_energy_billing_customer(home.customer_id)
  ), '[]'::jsonb);
$$;
REVOKE ALL ON FUNCTION public.get_energy_room_dew_points(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_energy_room_dew_points(uuid) TO authenticated;

-- Saving a room's Comfort routine also saves its box. A caller that does not
-- send the box (an older page still open in a browser) leaves it as it is.
DROP FUNCTION public.set_energy_room_comfort_schedule(uuid, text, jsonb, jsonb, numeric, numeric, numeric);
CREATE FUNCTION public.set_energy_room_comfort_schedule(
  p_home_id uuid,
  p_room_key text,
  p_weekday_modes jsonb,
  p_weekend_modes jsonb,
  p_off_temperature_c numeric,
  p_low_temperature_c numeric,
  p_high_temperature_c numeric,
  p_off_above_dew_point boolean DEFAULT NULL
)
RETURNS public.energy_optimisation_comfort_schedules
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  result public.energy_optimisation_comfort_schedules;
BEGIN
  IF public.energy_comfort_modes_valid(p_weekday_modes) IS NOT TRUE
    OR public.energy_comfort_modes_valid(p_weekend_modes) IS NOT TRUE
  THEN
    RAISE EXCEPTION 'A comfort day must contain 96 valid quarter-hour modes';
  END IF;
  IF p_off_temperature_c NOT BETWEEN 5 AND 30
    OR p_low_temperature_c NOT BETWEEN 5 AND 30
    OR p_high_temperature_c NOT BETWEEN 5 AND 30
    OR p_off_temperature_c > p_low_temperature_c
    OR p_low_temperature_c > p_high_temperature_c
  THEN
    RAISE EXCEPTION 'Comfort temperatures must be ordered values from 5 to 30 C';
  END IF;

  UPDATE public.energy_optimisation_comfort_schedules AS schedule
  SET
    weekday_modes = p_weekday_modes,
    weekend_modes = p_weekend_modes,
    off_temperature_c = p_off_temperature_c,
    low_temperature_c = p_low_temperature_c,
    high_temperature_c = p_high_temperature_c,
    off_above_dew_point = coalesce(p_off_above_dew_point, schedule.off_above_dew_point),
    source = 'portal',
    updated_at = now()
  WHERE schedule.home_id = p_home_id
    AND schedule.room_key = p_room_key
    AND auth.uid() IS NOT NULL
    AND public.can_access_energy_billing_customer(schedule.customer_id)
    AND EXISTS (
      SELECT 1
      FROM public.energy_optimisation_devices AS device
      WHERE device.home_id = schedule.home_id
        AND device.retired_at IS NULL
        AND device.planning_role_override = 'controllable'
        AND device.control_type_override IN ('setpoint', 'switch_schedule')
        AND device.mapping_status = 'ready'
        AND device.mapped_control_type = device.control_type_override
        AND device.mapping_summary ->> 'room_key' = schedule.room_key
    )
  RETURNING schedule.* INTO result;

  IF result.id IS NULL THEN
    RAISE EXCEPTION 'Room not found or access denied';
  END IF;
  RETURN result;
END;
$$;

REVOKE ALL ON FUNCTION public.set_energy_room_comfort_schedule(
  uuid, text, jsonb, jsonb, numeric, numeric, numeric, boolean
) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_energy_room_comfort_schedule(
  uuid, text, jsonb, jsonb, numeric, numeric, numeric, boolean
) TO authenticated;
