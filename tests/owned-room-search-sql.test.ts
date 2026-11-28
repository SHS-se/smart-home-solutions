// Independently synthetic job ownership and opaque derived artifacts.
import { PGlite } from 'npm:@electric-sql/pglite@0.3.14';
import { assertEquals, assertRejects } from '@std/assert';
const home='11111111-1111-4111-8111-111111111111', job='22222222-2222-4222-8222-222222222222';
async function database() {
 const db=new PGlite();
 await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA private;
 CREATE TABLE private.energy_planning_jobs(id uuid PRIMARY KEY,home_id uuid,customer_id uuid,state text,fence bigint,lease_until timestamptz,input json,context json);
 CREATE TABLE private.energy_planning_runtime(job_id uuid PRIMARY KEY REFERENCES private.energy_planning_jobs(id),
 revision text,runtime text,phase text CONSTRAINT energy_planning_runtime_phase_check CHECK(phase IN('capture','prepare','catalog','integrate','qualify','solve','assemble','ready')),
 cursor bigint DEFAULT 0,worker_fence bigint DEFAULT 0,worker_parent bigint,worker_until timestamptz,identity text,round integer DEFAULT 0,target integer DEFAULT 8,
 replica_count integer DEFAULT 4,catalog_next integer DEFAULT 0,node_count integer DEFAULT 0,context bytea,header bytea,payload bytea,
 proposal_input json,proposal_network json,catalog_identity_prefix text,qualified bytea,capture_input_packet bytea);
 CREATE TABLE private.energy_planning_execution(job_id uuid,cursor bigint,input json,state json);
 CREATE TABLE private.energy_forecast_catalog_nodes(job_id uuid,node integer,payload bytea,room_key text,source_room integer,before_records text,after_records text);
 CREATE TABLE private.energy_forecast_catalog_pages(job_id uuid,node integer,first_record integer,count integer,offsets integer[],payload bytea);
 CREATE TABLE private.energy_forecast_replicas(job_id uuid,replica integer,cursor bigint DEFAULT 0,slice_fence bigint DEFAULT 0,parent_fence bigint,lease_until timestamptz,
 round integer DEFAULT 0,completed integer DEFAULT 0,work bytea,PRIMARY KEY(job_id,replica));
 CREATE TABLE private.energy_planning_room_capture(job_id uuid,state jsonb,completed_nodes jsonb);
 CREATE FUNCTION private.lock_energy_planning_job(uuid) RETURNS private.energy_planning_jobs LANGUAGE sql AS $$ SELECT * FROM private.energy_planning_jobs WHERE id=$1 FOR UPDATE $$;
 CREATE FUNCTION private.share_owned_planning_job(uuid,uuid,bigint) RETURNS private.energy_planning_jobs LANGUAGE sql AS $$
 SELECT * FROM private.energy_planning_jobs WHERE home_id=$1 AND id=$2 AND fence=$3 AND state='pending' AND lease_until>clock_timestamp() FOR SHARE $$;
 CREATE FUNCTION private.owned_planning_dispatch(uuid) RETURNS json LANGUAGE sql AS $$ SELECT json_build_object('phase',phase,'cursor',cursor,'round',round,'target',target,'replicas','[]'::json) FROM private.energy_planning_runtime WHERE job_id=$1 $$;
 INSERT INTO private.energy_planning_jobs VALUES('${job}','${home}','${home}','pending',1,now()+interval '1 hour','{}','{}');
 INSERT INTO private.energy_planning_runtime(job_id,revision,runtime,phase,proposal_input) VALUES('${job}','synthetic','runtime','prepare','{}');`);
 await db.exec(await Deno.readTextFile('supabase/migrations/20261128144000_owned_room_search.sql'));
 const forecast=await Deno.readTextFile('supabase/migrations/20261126154000_owned_planning_forecast_replicas.sql');
 const start=forecast.indexOf('CREATE FUNCTION public.checkpoint_energy_forecast_replica(');
 await db.exec(forecast.slice(start,forecast.indexOf('CREATE FUNCTION public.advance_energy_forecast_barrier',start)));
 await db.exec(`UPDATE private.energy_planning_runtime SET phase='search',identity='catalog',catalog_identity='catalog',search_header='synthetic',header='synthetic'`);
 return db;
}
interface Slice {dispatch:{cursor:number;phase:string;round:number};slice_fence:number}
async function value<T>(db:PGlite,expression:string,args:unknown[]):Promise<T>{return(await db.query<{v:T}>(`SELECT ${expression} v`,args)).rows[0].v;}
const load=(db:PGlite)=>value<Slice>(db,'load_energy_owned_planning_stage($1,$2,1,\'synthetic\',\'runtime\',true)',[home,job]);
const save=(db:PGlite,s:Slice,update:unknown)=>value<{phase:string;cursor:number;round:number}|null>(db,'checkpoint_energy_owned_planning_stage($1,$2,1,$3,$4,$5)',[home,job,s.dispatch.cursor,s.slice_fence,JSON.stringify(update)]);
Deno.test('room search pages are immutable, job-owned and slice-fenced',async()=>{
 const db=await database();try{
  let s=await load(db);
  await save(db,s,{phase:'search',search_pages:[{key:'operator/0',packet:'eA=='}],repair_work:'eA=='});
  s=await load(db);
  const read=(fence:number,cursor:number,key='operator/0')=>value(db,'read_energy_room_search_pages($1,$2,1,$3,$4,\'catalog\',$5)',[home,job,cursor,fence,JSON.stringify([key])]);
  assertEquals(await read(s.slice_fence,s.dispatch.cursor),[{key:'operator/0',packet:'eA=='}]);
  assertEquals(await read(s.slice_fence-1,s.dispatch.cursor),null);
  await assertRejects(()=>read(s.slice_fence,s.dispatch.cursor,'missing'),Error,'Missing derived room search page');
  await assertRejects(()=>save(db,s,{phase:'search',search_pages:[{key:'operator/0',packet:'eQ=='}]}),Error,'Immutable room search page changed');
  await save(db,s,{phase:'search',search_pages:[{key:'operator/0',packet:'eA=='}]});
  assertEquals((await db.query('SELECT count(*)::int n FROM private.energy_room_search_pages')).rows,[{n:1}]);
 }finally{await db.close();}
});
Deno.test('a new whole-candidate round resets all replica continuations without rewriting immutable pages',async()=>{
 const db=await database();try{
  let s=await load(db);
  await save(db,s,{phase:'integrate',identity:'candidate-a',header:'eA==',replica_count:4,target:8,repair_work:'eA==',search_pages:[{key:'operator/0',packet:'eA=='}]});
  await db.exec(`UPDATE private.energy_forecast_replicas SET cursor=17,completed=2,work='old',round=1,parent_fence=1,slice_fence=9,lease_until=now()+interval '1 hour';
   UPDATE private.energy_planning_runtime SET phase='qualify',worker_until=NULL`);
  s=await load(db);await save(db,s,{phase:'search',repair_work:'eQ=='});
  s=await load(db);await save(db,s,{phase:'integrate',identity:'candidate-b',header:'eQ==',replica_count:4,target:8,repair_work:'eQ=='});
  assertEquals((await db.query('SELECT identity,round FROM private.energy_planning_runtime')).rows,[{identity:'candidate-b',round:2}]);
  assertEquals((await db.query('SELECT replica,cursor,completed,work FROM private.energy_forecast_replicas ORDER BY replica')).rows,
   Array.from({length:4},(_,replica)=>({replica,cursor:0,completed:0,work:null})));
  assertEquals((await db.query('SELECT count(*)::int n FROM private.energy_room_search_pages')).rows,[{n:1}]);
  assertEquals(await value(db,'checkpoint_energy_forecast_replica($1,$2,1,0,9,17,\'candidate-a\',1,18,2,\'eA==\')',[home,job]),null);
 }finally{await db.close();}
});
