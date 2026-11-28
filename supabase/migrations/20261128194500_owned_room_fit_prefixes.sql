-- Optional exact numerical prefixes, never another accepted model or source.
CREATE TABLE private.energy_room_fit_prefix_replicas (
 job_id uuid NOT NULL REFERENCES private.energy_room_fit_progress(job_id) ON DELETE CASCADE,
 generation bigint NOT NULL,base_revision bigint NOT NULL,process_epoch uuid,
 source_sha256 text NOT NULL,row_count integer NOT NULL CHECK(row_count>0),
 replica integer NOT NULL CHECK(replica BETWEEN 0 AND 3),through_at timestamptz NOT NULL,
 numeric_sha256 text NOT NULL,checkpoint bytea NOT NULL,
 PRIMARY KEY(job_id,row_count,replica)
);
CREATE TABLE private.energy_connected_fit_prefixes (
 home_id uuid NOT NULL REFERENCES public.homes(id) ON DELETE CASCADE,room_key text NOT NULL,
 reference_revision text NOT NULL,binding text NOT NULL,learner_version text NOT NULL,runtime text NOT NULL,
 row_count integer NOT NULL CHECK(row_count>0),through_at timestamptz NOT NULL,numeric_sha256 text NOT NULL,
 checkpoints bytea[] NOT NULL CHECK(cardinality(checkpoints)=4 AND array_position(checkpoints,NULL) IS NULL),
 PRIMARY KEY(home_id,room_key,reference_revision,row_count)
);
ALTER TABLE private.energy_room_fit_prefix_replicas ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.energy_connected_fit_prefixes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.energy_room_fit_prefix_replicas,private.energy_connected_fit_prefixes FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.claim_energy_learning_request_with_prefixes(p_job_id uuid,p_worker jsonb,p_token text,p_delivery_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,private,public AS $$
DECLARE result jsonb; p private.energy_room_fit_progress%ROWTYPE; first_row integer; total integer; last_row integer;
 next_seed integer; header integer; stride integer; bytes bytea;
BEGIN
 result:=public.claim_energy_learning_request(p_job_id,p_worker,p_token,p_delivery_id);
 IF result IS NULL OR result#>>'{room_fit_progress,process,kind}' IS DISTINCT FROM 'replica' THEN RETURN result; END IF;
 SELECT * INTO STRICT p FROM private.energy_room_fit_progress WHERE job_id=p_job_id;
 IF p.adaptive_product#>'{shared,seed_rows}' IS NULL THEN RETURN result; END IF;
 first_row:=(result#>>'{room_fit_progress,process,replica,row}')::integer;
 total:=(p.metadata->>'row_count')::integer;
 SELECT min(value::integer) INTO next_seed FROM jsonb_array_elements_text(p.adaptive_product#>'{shared,seed_rows}')
  WHERE value::integer>first_row AND value::integer<total;
 last_row:=private.room_fit_page_end(first_row,total);
 IF next_seed IS NULL OR next_seed>=last_row THEN RETURN result; END IF;
 header:=(p.metadata->>'header_bytes')::integer;stride:=(p.metadata->>'row_bytes')::integer;
 bytes:=substring(p.capture FROM 1 FOR header)||substring(p.capture FROM 1+header+first_row*stride FOR (next_seed-first_row)*stride);
 RETURN jsonb_set(result,'{room_fit_progress,process,window}',
  (result#>'{room_fit_progress,process,window}')||jsonb_build_object('base64',replace(encode(bytes,'base64'),E'\n',''),'sha256',encode(sha256(bytes),'hex')));
END; $$;

CREATE FUNCTION private.capture_completed_room_fit_prefix(p_job_id uuid,p_turn jsonb) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,private,public AS $$
DECLARE p private.energy_room_fit_progress%ROWTYPE; lane private.energy_room_fit_replicas%ROWTYPE;
 completed_rows integer; header integer; stride integer; through_at timestamptz; digest text;
BEGIN
 IF p_turn->>'kind' IS DISTINCT FROM 'replica' OR p_turn->'completed_prefix' IS NULL THEN RETURN; END IF;
 SELECT * INTO STRICT p FROM private.energy_room_fit_progress WHERE job_id=p_job_id;
 completed_rows:=(p_turn#>>'{replica,row}')::integer;
 IF completed_rows<1 OR completed_rows>=(p.metadata->>'row_count')::integer
  OR NOT coalesce(p.adaptive_product#>'{shared,seed_rows}' @> jsonb_build_array(completed_rows),false) THEN RETURN; END IF;
 SELECT * INTO STRICT lane FROM private.energy_room_fit_replicas
  WHERE job_id=p_job_id AND replica=(p_turn#>>'{replica,index}')::integer AND row_cursor=completed_rows;
 through_at:=to_timestamp((p_turn#>>'{completed_prefix,through_ms}')::double precision/1000);
 IF through_at IS NULL OR NOT isfinite(through_at)
 THEN RAISE EXCEPTION 'Invalid completed fit prefix'; END IF;
 header:=(p.metadata->>'header_bytes')::integer;stride:=(p.metadata->>'row_bytes')::integer;
 digest:=encode(sha256(substring(p.capture FROM 1 FOR header+completed_rows*stride)),'hex');
 INSERT INTO private.energy_room_fit_prefix_replicas
  (job_id,generation,base_revision,process_epoch,source_sha256,row_count,replica,through_at,numeric_sha256,checkpoint)
 VALUES(p_job_id,p.generation,p.base_revision,p.process_epoch,p.metadata->>'sha256',completed_rows,lane.replica,through_at,digest,lane.checkpoint)
 ON CONFLICT(job_id,row_count,replica) DO UPDATE SET generation=EXCLUDED.generation,base_revision=EXCLUDED.base_revision,
  process_epoch=EXCLUDED.process_epoch,source_sha256=EXCLUDED.source_sha256,through_at=EXCLUDED.through_at,
  numeric_sha256=EXCLUDED.numeric_sha256,checkpoint=EXCLUDED.checkpoint;
END; $$;

CREATE FUNCTION public.checkpoint_energy_room_fit_turn_with_prefixes(p_job_id uuid,p_generation bigint,p_fence bigint,p_revision bigint,p_expected_cursor integer,p_turn jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,private,public AS $$
BEGIN
 IF NOT public.checkpoint_energy_room_fit_turn(p_job_id,p_generation,p_fence,p_revision,p_expected_cursor,p_turn) THEN RETURN false; END IF;
 PERFORM private.capture_completed_room_fit_prefix(p_job_id,p_turn);RETURN true;
END; $$;
CREATE FUNCTION public.checkpoint_energy_room_fit_replica_with_prefixes(p_job_id uuid,p_generation bigint,p_fence bigint,p_revision bigint,
 p_delivery_id uuid,p_process_epoch uuid,p_expected_sequence bigint,p_turn jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,private,public AS $$
BEGIN
 IF NOT public.checkpoint_energy_room_fit_replica(p_job_id,p_generation,p_fence,p_revision,p_delivery_id,p_process_epoch,p_expected_sequence,p_turn) THEN RETURN false; END IF;
 PERFORM private.capture_completed_room_fit_prefix(p_job_id,p_turn);RETURN true;
END; $$;

CREATE FUNCTION public.complete_energy_room_fit_with_prefixes(p_job_id uuid,p_generation bigint,p_fence bigint,p_revision bigint,
 p_expected_cursor integer,p_model jsonb,p_run_ledger jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,private,public AS $$
DECLARE owner private.energy_learning_jobs%ROWTYPE;p private.energy_room_fit_progress%ROWTYPE;
 reference text:=p_model#>>'{heating_bands,reference_revision}';binding text:=p_model#>>'{heating_bands,binding}';
 prior text;prepared boolean:=false;published boolean;accepted text;
BEGIN
 IF private.owns_energy_room_fit(p_job_id,p_generation,p_fence,p_revision) THEN
  SELECT * INTO STRICT owner FROM private.energy_learning_jobs WHERE id=p_job_id;
  SELECT * INTO p FROM private.energy_room_fit_progress WHERE job_id=p_job_id AND generation=p_generation AND base_revision=p_revision
   AND CASE WHEN metadata ? 'heat_state' THEN adaptive_cursor ELSE jsonb_array_length(cells) END=p_expected_cursor;
  SELECT heating_bands->>'reference_revision' INTO prior FROM public.energy_optimisation_zone_models WHERE home_id=owner.home_id AND room_key=owner.owner_key;
  IF p.job_id IS NOT NULL AND reference IS NOT NULL AND reference IS DISTINCT FROM prior AND binding=p.metadata#>>'{capture,binding}'
   AND p.metadata->>'learner_version' IS NOT NULL AND p.metadata->>'runtime' IS NOT NULL THEN
   -- Stage before the original publisher deletes numerical scratch. Both
   -- staging and the unchanged acceptance transaction commit or roll back together.
   INSERT INTO private.energy_connected_fit_prefixes(home_id,room_key,reference_revision,binding,learner_version,runtime,
    row_count,through_at,numeric_sha256,checkpoints)
   SELECT owner.home_id,owner.owner_key,reference,binding,p.metadata->>'learner_version',p.metadata->>'runtime',
    s.row_count,min(s.through_at),min(s.numeric_sha256),array_agg(s.checkpoint ORDER BY s.replica)
   FROM private.energy_room_fit_prefix_replicas s WHERE s.job_id=p_job_id AND s.generation=p_generation AND s.base_revision=p_revision
    AND s.process_epoch IS NOT DISTINCT FROM p.process_epoch AND s.source_sha256=p.metadata->>'sha256'
   GROUP BY s.row_count HAVING count(*)=4 AND min(s.through_at)=max(s.through_at) AND min(s.numeric_sha256)=max(s.numeric_sha256)
   ON CONFLICT(home_id,room_key,reference_revision,row_count) DO UPDATE SET binding=EXCLUDED.binding,learner_version=EXCLUDED.learner_version,
    runtime=EXCLUDED.runtime,through_at=EXCLUDED.through_at,numeric_sha256=EXCLUDED.numeric_sha256,checkpoints=EXCLUDED.checkpoints;
   prepared:=true;
  END IF;
 END IF;
 published:=public.complete_energy_room_fit(p_job_id,p_generation,p_fence,p_revision,p_expected_cursor,p_model,p_run_ledger);
 IF prepared THEN
  SELECT heating_bands->>'reference_revision' INTO accepted FROM public.energy_optimisation_zone_models WHERE home_id=owner.home_id AND room_key=owner.owner_key;
  IF published AND accepted=reference THEN
   DELETE FROM private.energy_connected_fit_prefixes WHERE home_id=owner.home_id AND room_key=owner.owner_key AND reference_revision<>reference;
  ELSE
   DELETE FROM private.energy_connected_fit_prefixes WHERE home_id=owner.home_id AND room_key=owner.owner_key AND reference_revision=reference;
  END IF;
 END IF;
 RETURN published;
END; $$;

CREATE FUNCTION public.select_energy_connected_prefix(p_home_id uuid,p_job_id uuid,p_fence bigint,p_room integer,
 p_identity text,p_after_row integer,p_learner_version text,p_runtime text)
RETURNS json LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,private,public AS $$
DECLARE j private.energy_planning_jobs%ROWTYPE;n private.energy_planning_room_capture%ROWTYPE;
 room text;reference json;candidate record;checked integer:=0;selected json;
BEGIN
 SELECT * INTO j FROM private.energy_planning_jobs WHERE id=p_job_id AND home_id=p_home_id
  AND state='pending' AND fence=p_fence AND lease_until>clock_timestamp();
 IF NOT FOUND OR NOT private.energy_planning_is_current(j) THEN RETURN NULL; END IF;
 SELECT * INTO n FROM private.energy_planning_room_capture WHERE job_id=j.id;
 IF NOT FOUND OR n.state->>'room' IS DISTINCT FROM p_room::text OR n.state->>'phase'<>'reuse' THEN RETURN NULL; END IF;
 room:=j.input#>>ARRAY['snapshot','room_network_capture','rooms',p_room::text,'key'];
 reference:=j.input#>ARRAY['snapshot','room_network_capture','rooms',p_room::text,'connected_reference'];
 FOR candidate IN
  SELECT source,through_at,row_count,numeric_sha256 FROM (
   SELECT 'plan'::text AS source,c.through_at,c.row_count,c.numeric_sha256 FROM private.energy_connected_inference_cache c
    WHERE c.home_id=j.home_id AND c.room_key=room AND c.identity=p_identity
   UNION ALL
   SELECT 'fit',f.through_at,f.row_count,f.numeric_sha256 FROM private.energy_connected_fit_prefixes f
    WHERE f.home_id=j.home_id AND f.room_key=room AND f.reference_revision=reference->>'revision' AND f.binding=reference->>'binding'
     AND f.learner_version=p_learner_version AND f.runtime=p_runtime
  ) candidates WHERE row_count>p_after_row AND row_count<=n.numeric_row_count
    AND through_at<=(n.state->>'next_from_at')::timestamptz ORDER BY row_count DESC,source DESC LOOP
  checked:=checked+1;
  IF candidate.numeric_sha256 IS DISTINCT FROM encode(sha256(substring(n.numeric_capture FROM 1
   FOR n.numeric_header_bytes+candidate.row_count*n.numeric_row_bytes)),'hex') THEN CONTINUE; END IF;
  IF candidate.source='plan' THEN
   SELECT json_build_object('source','plan','through_at',c.through_at,'row_count',c.row_count,'belief',c.belief)
    INTO selected FROM private.energy_connected_inference_cache c WHERE c.home_id=j.home_id AND c.room_key=room
     AND c.identity=p_identity AND c.through_at=candidate.through_at;
  ELSE
   SELECT json_build_object('source','fit','through_at',f.through_at,'row_count',f.row_count,
    'replicas',(SELECT json_agg(replace(encode(packet,'base64'),E'\n','') ORDER BY ordinal)
      FROM unnest(f.checkpoints) WITH ORDINALITY AS parts(packet,ordinal))) INTO selected
    FROM private.energy_connected_fit_prefixes f WHERE f.home_id=j.home_id AND f.room_key=room
     AND f.reference_revision=reference->>'revision' AND f.row_count=candidate.row_count;
  END IF;
  EXIT;
 END LOOP;
 RETURN json_build_object('prefix',selected,'candidates_checked',checked);
END; $$;

REVOKE ALL ON FUNCTION private.capture_completed_room_fit_prefix(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.claim_energy_learning_request_with_prefixes(uuid,jsonb,text,uuid),
 public.checkpoint_energy_room_fit_turn_with_prefixes(uuid,bigint,bigint,bigint,integer,jsonb),
 public.checkpoint_energy_room_fit_replica_with_prefixes(uuid,bigint,bigint,bigint,uuid,uuid,bigint,jsonb),
 public.complete_energy_room_fit_with_prefixes(uuid,bigint,bigint,bigint,integer,jsonb,jsonb),
 public.select_energy_connected_prefix(uuid,uuid,bigint,integer,text,integer,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.claim_energy_learning_request_with_prefixes(uuid,jsonb,text,uuid),
 public.checkpoint_energy_room_fit_turn_with_prefixes(uuid,bigint,bigint,bigint,integer,jsonb),
 public.checkpoint_energy_room_fit_replica_with_prefixes(uuid,bigint,bigint,bigint,uuid,uuid,bigint,jsonb),
 public.complete_energy_room_fit_with_prefixes(uuid,bigint,bigint,bigint,integer,jsonb,jsonb),
 public.select_energy_connected_prefix(uuid,uuid,bigint,integer,text,integer,text,text) TO service_role;
