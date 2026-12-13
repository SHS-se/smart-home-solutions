-- A room whose refit dies must not hold up the home's other rooms.
-- See docs/energy-optimisation/room-rest-model.md, "A refit that runs out of CPU".
--
-- A request that is killed (out of CPU, out of time) runs no code on its way
-- out, so it could record nothing. The room kept its place at the head of the
-- queue, was taken first at the next planning capture, died again, and the
-- rooms behind it were never reached.
--
-- The attempt is now recorded when the room is handed out, in the statement
-- that takes the claim: the room is not due again for 30 minutes
-- (ROOM_REST_RETRY_MINUTES in stored.ts, the delay a failed refresh already
-- waits). A refresh that ends normally clears it, whatever its outcome, so a
-- room is held back only by a request that never came back. And a room whose
-- last request did not come back, or failed, is handed out after the rooms
-- that have none: it is still retried, behind the others.
--
-- Signature, grants, the one-room-per-home rule and the advisory lock are as
-- they were (20261201233000_room_rest_models.sql).
CREATE OR REPLACE FUNCTION public.claim_energy_room_rest_refit(p_home_id uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, private AS $$
DECLARE target public.energy_room_rest_models%ROWTYPE;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('energy_room_rest_refit:' || p_home_id::text, 0));
  IF EXISTS (SELECT FROM public.energy_room_rest_models m
    WHERE m.home_id = p_home_id AND m.claimed_until >= statement_timestamp()) THEN RETURN NULL; END IF;
  SELECT m.* INTO target FROM public.energy_room_rest_models m
    WHERE m.home_id = p_home_id AND private.energy_room_rest_due(m)
    ORDER BY (m.retry_after IS NOT NULL), m.checked_at NULLS FIRST, m.room_key LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE public.energy_room_rest_models m
    SET claimed_until = statement_timestamp() + interval '3 minutes',
        retry_after = statement_timestamp() + interval '30 minutes'
    WHERE m.home_id = target.home_id AND m.room_key = target.room_key;
  RETURN jsonb_build_object('room_key', target.room_key, 'customer_id', target.customer_id,
    'fitted_at', target.fitted_at, 'backlog', target.backlog,
    'more', EXISTS (SELECT FROM public.energy_room_rest_models m
      WHERE m.home_id = p_home_id AND m.room_key <> target.room_key AND private.energy_room_rest_due(m)));
END; $$;
REVOKE ALL ON FUNCTION public.claim_energy_room_rest_refit(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_energy_room_rest_refit(uuid) TO service_role;
