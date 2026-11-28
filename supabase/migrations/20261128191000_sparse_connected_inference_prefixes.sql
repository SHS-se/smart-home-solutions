-- Scheduling-only derived cache. Existing workers and admitted numerical state
-- remain valid during rollout; neither the learner nor inference identity changes.
ALTER TABLE private.energy_connected_inference_cache
 ADD COLUMN anchor boolean NOT NULL DEFAULT false,
 ADD COLUMN checkpoint_step integer CHECK(checkpoint_step>0);
UPDATE private.energy_connected_inference_cache SET anchor=block_boundary;

CREATE FUNCTION public.select_energy_connected_inference(p_home_id uuid,p_job_id uuid,p_fence bigint,
 p_room integer,p_identity text,p_after_row integer)
RETURNS json LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,private AS $$
DECLARE j private.energy_planning_jobs%ROWTYPE; n private.energy_planning_room_capture%ROWTYPE;
 room text; candidate record; checked integer:=0; selected json;
BEGIN
 SELECT * INTO j FROM private.energy_planning_jobs WHERE id=p_job_id AND home_id=p_home_id
  AND state='pending' AND fence=p_fence AND lease_until>clock_timestamp();
 IF NOT FOUND OR NOT private.energy_planning_is_current(j) THEN RETURN NULL; END IF;
 SELECT * INTO n FROM private.energy_planning_room_capture WHERE job_id=j.id;
 IF NOT FOUND OR n.state->>'room' IS DISTINCT FROM p_room::text OR n.state->>'phase'<>'reuse' THEN RETURN NULL; END IF;
 room:=j.input#>>ARRAY['snapshot','room_network_capture','rooms',p_room::text,'key'];
 FOR candidate IN SELECT c.through_at,c.row_count,c.numeric_sha256
  FROM private.energy_connected_inference_cache c WHERE c.home_id=j.home_id AND c.room_key=room
   AND c.identity=p_identity AND c.row_count>p_after_row AND c.row_count<=n.numeric_row_count
   AND c.through_at<=(n.state->>'next_from_at')::timestamptz ORDER BY c.through_at DESC LOOP
  checked:=checked+1;
  IF candidate.numeric_sha256=encode(sha256(substring(n.numeric_capture FROM 1
    FOR n.numeric_header_bytes+candidate.row_count*n.numeric_row_bytes)),'hex') THEN
   -- Rejected candidates never read or return their potentially large beliefs.
   SELECT json_build_object('through_at',c.through_at,'row_count',c.row_count,'belief',c.belief)
    INTO selected FROM private.energy_connected_inference_cache c
    WHERE c.home_id=j.home_id AND c.room_key=room AND c.through_at=candidate.through_at AND c.identity=p_identity;
   EXIT;
  END IF;
 END LOOP;
 RETURN json_build_object('prefix',selected,'candidates_checked',checked);
END; $$;

CREATE FUNCTION public.save_energy_connected_prefix(p_home_id uuid,p_job_id uuid,p_fence bigint,p_room integer,
 p_identity text,p_through_at timestamptz,p_row_count integer,p_belief json,p_anchor boolean,p_step integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,private AS $$
DECLARE j private.energy_planning_jobs%ROWTYPE; n private.energy_planning_room_capture%ROWTYPE;
 room text; expected_sha text; latest_step integer;
BEGIN
 IF NOT EXISTS(SELECT FROM private.energy_planning_jobs WHERE id=p_job_id AND home_id=p_home_id) THEN RETURN false; END IF;
 j:=private.lock_energy_planning_job(p_job_id);
 IF j.id IS NULL OR j.state<>'pending' OR j.fence IS DISTINCT FROM p_fence OR j.lease_until IS NULL
  OR j.lease_until<=clock_timestamp() OR NOT private.energy_planning_is_current(j) THEN RETURN false; END IF;
 room:=j.input#>>ARRAY['snapshot','room_network_capture','rooms',p_room::text,'key'];
 SELECT * INTO n FROM private.energy_planning_room_capture WHERE job_id=j.id;
 IF n.state->>'room' IS DISTINCT FROM p_room::text OR n.state->>'phase'<>'process' THEN RETURN false; END IF;
 IF p_row_count<=n.numeric_row_count THEN
  expected_sha:=encode(sha256(substring(n.numeric_capture FROM 1
    FOR n.numeric_header_bytes+p_row_count*n.numeric_row_bytes)),'hex');
 END IF;
 IF n.state->>'observed_through_ms' IS NOT NULL THEN
  latest_step:=greatest(0,floor(((n.state->>'observed_through_ms')::numeric/1000
    -extract(epoch FROM n.numeric_from_at))/86400)::integer);
 END IF;
 IF room IS NULL OR nullif(p_identity,'') IS NULL OR NOT isfinite(p_through_at) OR p_row_count<0
  OR expected_sha IS NULL OR json_typeof(p_belief) IS DISTINCT FROM 'object' OR p_anchor IS NULL
  OR (p_step IS NOT NULL AND (latest_step IS NULL OR p_step<1 OR p_step>latest_step OR p_anchor<>(p_step%10=0)))
 THEN RAISE EXCEPTION 'Invalid connected inference prefix' USING ERRCODE='22023'; END IF;
 -- A still-running old worker may have saved a coarse boundary after the
 -- migration's initial backfill. Preserve that anchor at the writer handoff.
 UPDATE private.energy_connected_inference_cache c SET anchor=true
  WHERE c.home_id=j.home_id AND c.room_key=room AND c.identity=p_identity
   AND NOT c.anchor AND c.checkpoint_step IS NULL AND c.block_boundary;
 DELETE FROM private.energy_connected_inference_cache c WHERE c.home_id=j.home_id AND c.room_key=room AND c.identity<>p_identity;
 INSERT INTO private.energy_connected_inference_cache AS prior
  (home_id,room_key,identity,through_at,row_count,numeric_sha256,block_boundary,belief,anchor,checkpoint_step)
 VALUES(j.home_id,room,p_identity,p_through_at,p_row_count,expected_sha,p_anchor OR p_step IS NOT NULL,p_belief,p_anchor,p_step)
 ON CONFLICT(home_id,room_key,through_at) DO UPDATE SET identity=EXCLUDED.identity,row_count=EXCLUDED.row_count,
  numeric_sha256=EXCLUDED.numeric_sha256,belief=EXCLUDED.belief,anchor=prior.anchor OR EXCLUDED.anchor,
  checkpoint_step=coalesce(EXCLUDED.checkpoint_step,prior.checkpoint_step),
  block_boundary=prior.anchor OR EXCLUDED.anchor OR coalesce(EXCLUDED.checkpoint_step,prior.checkpoint_step) IS NOT NULL;
 -- Keep old coarse anchors, one latest tail, and a logarithmic daily ladder.
 -- Eviction affects replay cost only: every future read proves the full prefix.
 DELETE FROM private.energy_connected_inference_cache c WHERE c.home_id=j.home_id AND c.room_key=room
  AND c.through_at<>p_through_at AND NOT c.anchor
  AND (c.checkpoint_step IS NULL OR (latest_step IS NOT NULL
   AND latest_step-c.checkpoint_step>2*(c.checkpoint_step & -c.checkpoint_step)));
 RETURN true;
END; $$;

REVOKE ALL ON FUNCTION public.select_energy_connected_inference(uuid,uuid,bigint,integer,text,integer),
 public.save_energy_connected_prefix(uuid,uuid,bigint,integer,text,timestamptz,integer,json,boolean,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.select_energy_connected_inference(uuid,uuid,bigint,integer,text,integer),
 public.save_energy_connected_prefix(uuid,uuid,bigint,integer,text,timestamptz,integer,json,boolean,integer) TO service_role;
