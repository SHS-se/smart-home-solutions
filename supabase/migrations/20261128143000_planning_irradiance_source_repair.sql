-- Optional analysis-only native-source repair belongs to the admitted planning
-- job, before any receiver freezes its source population. Fitting equations
-- and learning ownership are unchanged; ordinary evidence revisions advance
-- learning_updated_at and invalidate derived capture reuse.
CREATE FUNCTION private.planning_irradiance_owner(p_home_id uuid,p_job_id uuid,p_fence bigint,
 p_capture_cursor integer,p_runtime_cursor bigint,p_slice_fence bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,private AS $$
DECLARE j private.energy_planning_jobs%ROWTYPE; c private.energy_planning_room_capture%ROWTYPE;
 r private.energy_planning_runtime%ROWTYPE;
BEGIN
 IF NOT EXISTS(SELECT FROM private.energy_planning_jobs WHERE id=p_job_id AND home_id=p_home_id) THEN RETURN false; END IF;
 j:=private.lock_energy_planning_job(p_job_id);
 IF j.id IS NULL OR j.state<>'pending' OR j.fence IS DISTINCT FROM p_fence
   OR j.lease_until IS NULL OR j.lease_until<=clock_timestamp() OR NOT private.energy_planning_is_current(j) THEN RETURN false; END IF;
 SELECT * INTO c FROM private.energy_planning_room_capture WHERE job_id=j.id FOR UPDATE;
 IF coalesce(c.cursor,0) IS DISTINCT FROM p_capture_cursor
   OR (c.job_id IS NOT NULL AND (c.state->>'room' IS DISTINCT FROM '0' OR c.state->>'phase' IS DISTINCT FROM 'source'))
   OR EXISTS(SELECT FROM private.energy_planning_room_source_blocks WHERE job_id=j.id)
   OR coalesce(jsonb_array_length(c.completed_nodes),0)>0 THEN RETURN false; END IF;
 IF p_runtime_cursor IS NOT NULL OR p_slice_fence IS NOT NULL THEN
   SELECT * INTO r FROM private.energy_planning_runtime WHERE job_id=j.id FOR UPDATE;
   IF r.job_id IS NULL OR r.phase<>'capture' OR r.cursor IS DISTINCT FROM p_runtime_cursor
     OR r.worker_fence IS DISTINCT FROM p_slice_fence OR r.worker_parent IS DISTINCT FROM p_fence
     OR r.worker_until IS NULL OR r.worker_until<=clock_timestamp() THEN RETURN false; END IF;
 END IF;
 RETURN true;
END; $$;

CREATE FUNCTION public.get_energy_planning_irradiance_work(p_home_id uuid,p_job_id uuid,p_fence bigint,
 p_capture_cursor integer,p_runtime_cursor bigint,p_slice_fence bigint,p_room integer,p_after timestamptz,p_to timestamptz)
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,private AS $$
DECLARE j private.energy_planning_jobs%ROWTYPE; candidate record; first_at timestamptz; history_from timestamptz; gap jsonb; graph jsonb;
BEGIN
 IF NOT private.planning_irradiance_owner(p_home_id,p_job_id,p_fence,p_capture_cursor,p_runtime_cursor,p_slice_fence) THEN RETURN NULL; END IF;
 SELECT * INTO STRICT j FROM private.energy_planning_jobs WHERE id=p_job_id;
 IF p_room<0 OR p_to IS NULL OR NOT isfinite(p_to) OR (p_after IS NOT NULL AND NOT isfinite(p_after))
 THEN RAISE EXCEPTION 'Invalid planning irradiance cursor' USING ERRCODE='22023'; END IF;
 graph:=private.room_connection_graph(j.home_id);
 FOR candidate IN SELECT value::jsonb AS room FROM json_array_elements(j.input#>'{snapshot,room_network_capture,rooms}') LOOP
   IF graph->'owner' IS DISTINCT FROM candidate.room#>'{connected_exchange,basis,graph_owner}'
     OR graph->'revision' IS DISTINCT FROM candidate.room#>'{connected_exchange,basis,graph_revision}'
     OR graph->'topology_hash' IS DISTINCT FROM candidate.room#>'{connected_exchange,basis,topology_hash}'
   THEN RAISE EXCEPTION 'Room connections changed before solar repair' USING ERRCODE='40001'; END IF;
 END LOOP;
 SELECT min((value#>>'{connected_exchange,basis,history_from}')::timestamptz) INTO history_from
   FROM json_array_elements(j.input#>'{snapshot,room_network_capture,rooms}');
 -- Include native weather suppliers without an identified room response:
 -- observed-only nodes read contemporaneous weather across all native rooms.
 FOR candidate IN SELECT * FROM (
   SELECT c.room_key,c.binding,(row_number() OVER (ORDER BY c.room_key)-1)::integer AS index,
     coalesce((SELECT (value#>>'{connected_exchange,basis,history_from}')::timestamptz
       FROM json_array_elements(j.input#>'{snapshot,room_network_capture,rooms}') WHERE value->>'key'=c.room_key),history_from) AS history_from
   FROM private.energy_room_heating_contexts(j.home_id,false) c
   WHERE EXISTS(SELECT FROM private.energy_heating_observation_sources(j.home_id) s WHERE s.room_key=c.room_key)
 ) rooms WHERE index>=p_room ORDER BY index LOOP
   first_at:=candidate.history_from;
   IF candidate.index=p_room AND p_after IS NOT NULL THEN first_at:=greatest(first_at,p_after); END IF;
   IF first_at>=p_to THEN CONTINUE; END IF;
   -- Do not use the wrapping cursor: provider holes get one turn in this job.
   gap:=public.get_energy_room_missing_irradiance_window(j.home_id,j.customer_id,candidate.room_key,candidate.binding,first_at,p_to,NULL);
   IF gap IS NOT NULL THEN RETURN json_build_object('complete',false,'room',candidate.index,
     'room_key',candidate.room_key,'binding',candidate.binding,'from_at',gap->>'from_at','to_at',gap->>'to_at'); END IF;
 END LOOP;
 RETURN json_build_object('complete',true);
END; $$;

CREATE FUNCTION public.repair_energy_planning_irradiance(p_home_id uuid,p_job_id uuid,p_fence bigint,
 p_capture_cursor integer,p_runtime_cursor bigint,p_slice_fence bigint,p_room_key text,p_binding text,
 p_from timestamptz,p_to timestamptz,p_points jsonb)
RETURNS json LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,private AS $$
DECLARE j private.energy_planning_jobs%ROWTYPE; room text; patched integer; remaining jsonb;
BEGIN
 IF NOT private.planning_irradiance_owner(p_home_id,p_job_id,p_fence,p_capture_cursor,p_runtime_cursor,p_slice_fence) THEN RETURN NULL; END IF;
 SELECT * INTO STRICT j FROM private.energy_planning_jobs WHERE id=p_job_id;
 SELECT c.room_key INTO room FROM private.energy_room_heating_contexts(j.home_id,false) c
   WHERE c.room_key=p_room_key AND c.binding=p_binding;
 IF room IS NULL THEN RAISE EXCEPTION 'Solar repair source changed' USING ERRCODE='40001'; END IF;
 patched:=public.repair_energy_heating_irradiance(j.home_id,j.customer_id,room,p_binding,p_from,p_to,p_points);
 remaining:=public.get_energy_room_missing_irradiance_window(j.home_id,j.customer_id,room,p_binding,p_from,p_to,NULL);
 RETURN json_build_object('patched',patched,'missing_from',remaining->>'from_at');
END; $$;

REVOKE ALL ON FUNCTION private.planning_irradiance_owner(uuid,uuid,bigint,integer,bigint,bigint) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.get_energy_planning_irradiance_work(uuid,uuid,bigint,integer,bigint,bigint,integer,timestamptz,timestamptz),
 public.repair_energy_planning_irradiance(uuid,uuid,bigint,integer,bigint,bigint,text,text,timestamptz,timestamptz,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.get_energy_planning_irradiance_work(uuid,uuid,bigint,integer,bigint,bigint,integer,timestamptz,timestamptz),
 public.repair_energy_planning_irradiance(uuid,uuid,bigint,integer,bigint,bigint,text,text,timestamptz,timestamptz,jsonb) TO service_role;
