// All sources, clocks, opaque packets and references are independently synthetic.
import {assert,assertEquals,assertRejects} from "@std/assert";
import {fitPrefixFixture} from "./helpers/room-fit-prefix-sql.ts";
import {home} from "./helpers/room-fit-sql.ts";
import {decodeRoomResponseFitCapture} from "../supabase/functions/_shared/device-model-learning/room-band-fit-capture.ts";

Deno.test("fit prefix windows stop at targets and only completed fenced replica replies become seeds",async()=>{
  const f=await fitPrefixFixture();
  try{
    assertEquals(f.claims.length,2);
    const c=f.claims[0],delivery=c.replica_delivery!;
    const process=c.room_fit_progress.process as unknown as {window:{base64:string;sha256:string;from_at:string}};
    assertEquals((await decodeRoomResponseFitCapture(process.window.base64,process.window.from_at,process.window.sha256)).length,4);
    const turn=(row:number,complete:boolean)=>({kind:"replica",replica:{index:c.room_fit_progress.process!.replica.index,row,done:false,blob:"AwQ="},
      ...(complete?{completed_prefix:{through_ms:Date.parse(f.from)+row*900_000}}:{})});
    const save=(sequence:number,row:number,complete:boolean,fence=c.fence)=>f.value<boolean>(
      "checkpoint_energy_room_fit_replica_with_prefixes($1,$2,$3,$4,$5,$6,$7,$8)",f.id,c.generation,fence,delivery.revision,
      delivery.delivery_id,delivery.process_epoch,sequence,turn(row,complete));
    assertEquals(await save(delivery.sequence,4,false),true);
    assertEquals(await f.value("(SELECT count(*)::integer FROM private.energy_room_fit_prefix_replicas)"),0,"row R can carry partial work for its following observation");
    assertEquals(await save(delivery.sequence,5,true),false,"a lost reply cannot write another seed");
    assertEquals(await save(delivery.sequence+1,5,true,c.fence+1),false);
    assertEquals(await save(delivery.sequence+1,5,true),true,"old in-flight pages retain the original 128-row admission bound");
    assertEquals((await f.db.query<{row_count:number;replica:number}>("SELECT row_count,replica FROM private.energy_room_fit_prefix_replicas")).rows,
      [{row_count:5,replica:c.room_fit_progress.process!.replica.index}]);
    const source=(await f.db.query<{same:boolean}>(`SELECT numeric_sha256=encode(sha256(substring(p.capture FROM 1 FOR
      (p.metadata->>'header_bytes')::integer+5*(p.metadata->>'row_bytes')::integer)),'hex') AS same
      FROM private.energy_room_fit_prefix_replicas s JOIN private.energy_room_fit_progress p USING(job_id)`)).rows[0];
    assertEquals(source.same,true);
  }finally{await f.db.close();}
});

Deno.test("an old fit without seed targets retains its original numerical page and creates no seeds",async()=>{
  const f=await fitPrefixFixture(5,null);
  try{
    const c=f.claims[0],process=c.room_fit_progress.process as unknown as {window:{base64:string;sha256:string;from_at:string}};
    assertEquals((await decodeRoomResponseFitCapture(process.window.base64,process.window.from_at,process.window.sha256)).length,8);
  }finally{await f.db.close();}
});

Deno.test("planning selects the newest exact plan or accepted-fit prefix and isolates reference, binding, runtime and learner",async()=>{
  const f=await fitPrefixFixture();
  try{
    const job="55555555-5555-4555-8555-555555555555",reference={revision:"synthetic-reference",binding:"synthetic-binding"};
    await f.db.query("INSERT INTO private.energy_planning_jobs VALUES($1,$2,$2,'pending',7,now()+interval '1 hour',$3)",
      [job,home,JSON.stringify({snapshot:{room_network_capture:{rooms:[{key:"room",connected_reference:reference}]}}})]);
    await f.db.query(`INSERT INTO private.energy_planning_room_capture VALUES($1,$2,decode($3,'base64'),$4,$5,8,$6,$7)`,
      [job,JSON.stringify({room:0,phase:"reuse",next_from_at:new Date(Date.parse(f.from)+8*900_000).toISOString()}),f.capture.base64,
        f.capture.header_bytes,f.capture.row_bytes,f.from,f.capture.sha256]);
    const prefixSha=(rows:number)=>f.value<string>("encode(sha256(substring(decode($1,'base64') FROM 1 FOR $2::integer+$3::integer*$4::integer)),'hex')",f.capture.base64,f.capture.header_bytes,rows,f.capture.row_bytes);
    const at=(rows:number)=>new Date(Date.parse(f.from)+rows*900_000).toISOString();
    await f.db.query(`INSERT INTO private.energy_connected_fit_prefixes VALUES($1,'room',$2,$3,$4,$5,4,$6,$7,ARRAY[decode('00','hex'),decode('01','hex'),decode('02','hex'),decode('03','hex')])`,
      [home,reference.revision,reference.binding,f.worker.learner_version,f.worker.runtime,at(4),await prefixSha(4)]);
    const plan=async(row:number)=>f.db.query("INSERT INTO private.energy_connected_inference_cache(home_id,room_key,identity,through_at,row_count,numeric_sha256,block_boundary,belief) VALUES($1,'room','identity',$2,$3,$4,false,$5)",
      [home,at(row),row,await prefixSha(row),JSON.stringify({synthetic_marker:row})]);
    await plan(3);
    const select=(runtime=f.worker.runtime,learner=f.worker.learner_version)=>f.value<{prefix:{source:string;through_at:string;row_count:number;replicas?:string[]}|null}>(
      "select_energy_connected_prefix($1,$2,7,0,'identity',0,$3,$4)",home,job,learner,runtime);
    assertEquals((await select()).prefix,{source:"fit",through_at:"2001-01-01T01:00:00+00:00",row_count:4,replicas:["AA==","AQ==","Ag==","Aw=="]});
    await plan(6);assertEquals((await select()).prefix?.source,"plan");assertEquals((await select()).prefix?.row_count,6);
    await f.db.query("UPDATE private.energy_planning_room_capture SET numeric_capture=set_byte(numeric_capture,$2,99) WHERE job_id=$1",[job,f.capture.header_bytes+4*f.capture.row_bytes]);
    assertEquals((await select()).prefix?.source,"fit","the later plan prefix changed while the fit prefix still matches");
    assertEquals((await select("different-runtime")).prefix?.row_count,3);
    assertEquals((await select(f.worker.runtime,"different-learner")).prefix?.row_count,3);
    for(const [key,value] of [["revision","different-reference"],["binding","different-binding"]]){
      await f.db.query("UPDATE private.energy_planning_jobs SET input=jsonb_set(input::jsonb,$2,$3::jsonb)::json WHERE id=$1",[job,["snapshot","room_network_capture","rooms","0","connected_reference",key],JSON.stringify(value)]);
      assertEquals((await select()).prefix?.row_count,3);
    }
  }finally{await f.db.close();}
});

Deno.test("fit prefix publication is atomic, reference-scoped and preserves the original publisher's decision",async()=>{
  const f=await fitPrefixFixture(4);
  try{
    const c=f.claims[0];
    let revision=c.room_fit_progress.base_revision;
    await f.db.query(`UPDATE private.energy_learning_jobs SET lease_until=now()+interval '1 hour' WHERE id=$1`,[f.id]);
    await f.db.query(`UPDATE private.energy_room_fit_progress SET metadata=jsonb_set(metadata,'{heat_state,stage}','"complete"') WHERE job_id=$1`,[f.id]);
    await f.db.exec(`CREATE TABLE private.synthetic_publication_mode(mode text);
      INSERT INTO private.synthetic_publication_mode VALUES('false');
      CREATE OR REPLACE FUNCTION public.complete_energy_room_fit(p_job_id uuid,p_generation bigint,p_fence bigint,p_revision bigint,
       p_expected_cursor integer,p_model jsonb,p_run_ledger jsonb) RETURNS boolean LANGUAGE plpgsql AS $$
      DECLARE mode text;
      BEGIN
       IF NOT private.owns_energy_room_fit(p_job_id,p_generation,p_fence,p_revision) THEN RETURN false; END IF;
       SELECT m.mode INTO mode FROM private.synthetic_publication_mode m;
       IF mode='raise' THEN RAISE EXCEPTION 'Synthetic publisher rejected model'; END IF;
       IF mode='false' THEN RETURN false; END IF;
       UPDATE public.energy_optimisation_zone_models SET heating_bands=p_model->'heating_bands'
        WHERE home_id=(SELECT home_id FROM private.energy_learning_jobs WHERE id=p_job_id) AND room_key='room';
       DELETE FROM private.energy_room_fit_progress WHERE job_id=p_job_id;
       RETURN true;
      END; $$;`);
    assertEquals(await f.value("private.owns_energy_room_fit($1,$2,$3,$4)",f.id,c.generation,c.fence,revision),true,
      JSON.stringify((await f.db.query("SELECT j.generation,j.fence,j.lease_until,p.base_revision,p.process_epoch,p.metadata FROM private.energy_learning_jobs j JOIN private.energy_room_fit_progress p ON p.job_id=j.id WHERE j.id=$1",[f.id])).rows));
    const binding=await f.value<string>("(SELECT metadata#>>'{capture,binding}' FROM private.energy_room_fit_progress WHERE job_id=$1)",f.id);
    const old={reference_revision:"old-reference",binding};
    await f.db.query("UPDATE public.energy_optimisation_zone_models SET heating_bands=$1 WHERE home_id=$2",[JSON.stringify(old),home]);
    revision=await f.value<number>("(SELECT model_revision FROM public.energy_optimisation_zone_models WHERE home_id=$1 AND room_key='room')",home);
    await f.db.query("UPDATE private.energy_room_fit_progress SET base_revision=$2 WHERE job_id=$1",[f.id,revision]);
    await f.db.query(`INSERT INTO private.energy_connected_fit_prefixes VALUES($1,'room','old-reference',$5,$2,$3,4,$4,'old-hash',ARRAY[decode('00','hex'),decode('01','hex'),decode('02','hex'),decode('03','hex')])`,[home,f.worker.learner_version,f.worker.runtime,f.from,binding]);
    // One complete set, one incomplete set, and sets from obsolete owners/sources.
    await f.db.query(`INSERT INTO private.energy_room_fit_prefix_replicas
      SELECT p.job_id,p.generation,p.base_revision,p.process_epoch,p.metadata->>'sha256',r,n,$2::timestamptz,'prefix-hash',decode(lpad(to_hex(n),2,'0'),'hex')
      FROM private.energy_room_fit_progress p CROSS JOIN generate_series(2,7)r CROSS JOIN generate_series(0,3)n
      WHERE p.job_id=$1 AND (r<>3 OR n<>3)`,[f.id,f.from]);
    await f.db.query("UPDATE private.energy_room_fit_prefix_replicas SET generation=generation+1 WHERE row_count=5");
    await f.db.query("UPDATE private.energy_room_fit_prefix_replicas SET process_epoch=gen_random_uuid() WHERE row_count=6");
    await f.db.query("UPDATE private.energy_room_fit_prefix_replicas SET source_sha256='obsolete-source' WHERE row_count=7");
    await f.db.query("UPDATE private.energy_room_fit_prefix_replicas SET through_at=through_at+interval '1 hour' WHERE row_count=2 AND replica=3");
    const model={heating_bands:{reference_revision:"new-reference",binding}};
    const publish=(candidate=model,fence=c.fence)=>f.value<boolean>("complete_energy_room_fit_with_prefixes($1,$2,$3,$4,$5,$6,NULL)",f.id,c.generation,fence,revision,c.room_fit_progress.cursor,candidate);
    const references=()=>f.value<string[]>("(SELECT array_agg(DISTINCT reference_revision ORDER BY reference_revision) FROM private.energy_connected_fit_prefixes)");
    assertEquals(await publish(),false);assertEquals(await references(),["old-reference"]);
    await f.db.query("UPDATE private.synthetic_publication_mode SET mode='raise'");
    assertEquals(await f.value("private.owns_energy_room_fit($1,$2,$3,$4)",f.id,c.generation,c.fence,revision),true,"ownership after refused publication");
    assertEquals(await f.value("(SELECT mode FROM private.synthetic_publication_mode)"),"raise");
    await assertRejects(()=>publish(),Error,"Synthetic publisher rejected model");
    assertEquals(await references(),["old-reference"]);
    await f.db.query("UPDATE private.synthetic_publication_mode SET mode='true'");
    assertEquals(await publish(model,c.fence+1),false);assertEquals(await references(),["old-reference"]);
    // A failed identification retains the accepted reference and its original seeds.
    await f.db.exec("BEGIN");
    assertEquals(await publish({heating_bands:old}),true);assertEquals(await references(),["old-reference"]);
    assertEquals(await f.value("(SELECT numeric_sha256 FROM private.energy_connected_fit_prefixes)"),"old-hash");
    await f.db.exec("ROLLBACK");
    assertEquals((await f.db.query<{ok:boolean}>(`SELECT adaptive_cursor=$2 AND metadata#>>'{capture,binding}'=$3 AND metadata->>'learner_version' IS NOT NULL AND metadata->>'runtime' IS NOT NULL AS ok FROM private.energy_room_fit_progress WHERE job_id=$1`,[f.id,c.room_fit_progress.cursor,binding])).rows[0]?.ok,true,JSON.stringify((await f.db.query("SELECT adaptive_cursor,metadata FROM private.energy_room_fit_progress WHERE job_id=$1",[f.id])).rows));
    assertEquals(await publish(),true);
    assertEquals(await references(),["new-reference"]);
    const saved=(await f.db.query<{row_count:number;packets:string[]}>(`SELECT row_count,ARRAY(SELECT encode(b,'hex') FROM unnest(checkpoints)b) AS packets FROM private.energy_connected_fit_prefixes`)).rows;
    assertEquals(saved,[{row_count:4,packets:["00","01","02","03"]}]);
    assertEquals(await f.value("(SELECT count(*)::integer FROM private.energy_room_fit_prefix_replicas)"),0,"scratch deletion must not remove accepted seeds");
  }finally{await f.db.close();}
});
