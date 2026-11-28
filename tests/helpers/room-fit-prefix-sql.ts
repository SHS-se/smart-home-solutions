// Independent synthetic source bytes, fit owners and planning receipts.
import type { PGlite } from "npm:@electric-sql/pglite@0.3.14";
import { learningDispatchFixture } from "./learning-dispatch-sql.ts";
import { home } from "./room-fit-sql.ts";
import { encodeRoomResponseFitCapture } from "../../supabase/functions/_shared/device-model-learning/room-band-fit-capture.ts";

export async function installFitPrefixes(db:PGlite){
  await db.exec(`CREATE TABLE private.energy_planning_jobs(id uuid PRIMARY KEY,home_id uuid,customer_id uuid,state text,fence bigint,lease_until timestamptz,input json);
    CREATE TABLE private.energy_planning_room_capture(job_id uuid PRIMARY KEY,state jsonb,numeric_capture bytea,numeric_header_bytes integer,numeric_row_bytes integer,numeric_row_count integer,numeric_from_at timestamptz,numeric_sha256 text);
    CREATE FUNCTION private.energy_planning_is_current(private.energy_planning_jobs) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
    CREATE FUNCTION private.lock_energy_planning_job(uuid) RETURNS private.energy_planning_jobs LANGUAGE sql AS $$ SELECT j FROM private.energy_planning_jobs j WHERE id=$1 FOR UPDATE $$;
    CREATE TABLE private.energy_connected_inference_cache(home_id uuid,room_key text,identity text,through_at timestamptz,row_count integer,numeric_sha256 text,block_boundary boolean,belief json,PRIMARY KEY(home_id,room_key,through_at));`);
  await db.exec(await Deno.readTextFile("supabase/migrations/20261128191000_sparse_connected_inference_prefixes.sql"));
  await db.exec(await Deno.readTextFile("supabase/migrations/20261128194500_owned_room_fit_prefixes.sql"));
}

export async function fitPrefixFixture(protocol=5,seedRows:number[]|null=[4,5]){
  const f=await learningDispatchFixture(protocol);
  await installFitPrefixes(f.db);
  await f.db.query("DELETE FROM private.energy_learning_tickets");
  await f.db.query("DELETE FROM private.energy_learning_jobs WHERE owner_key<>'room'");
  const id=await f.value<string>("(SELECT id FROM private.energy_learning_jobs WHERE home_id=$1 AND owner_key='room')",home);
  const from="2001-01-01T00:00:00Z";
  const capture=await encodeRoomResponseFitCapture(Array.from({length:8},(_,i)=>({start_ms:Date.parse(from)+i*900_000,
    room_c:20+i/10,outdoor_c:3,house_c:19,solar_w_per_m2:0,heat_w:null,cooling:null})),from);
  await f.db.query(`UPDATE private.energy_room_fit_progress SET capture=decode($2,'base64'),metadata=jsonb_set(metadata||$3::jsonb,'{capture,fromAt}',to_jsonb($4::text)),adaptive_product=$5 WHERE job_id=$1`,
    [id,capture.base64,JSON.stringify({header_bytes:capture.header_bytes,row_bytes:capture.row_bytes,row_count:8,sha256:capture.sha256,heat_state:{stage:"process_posterior"}}),from,
      JSON.stringify({kind:"start_process",shared:{result:{response:{}},priors:{},...(seedRows?{seed_rows:seedRows}:{})}})]);
  await f.db.query(`INSERT INTO private.energy_room_fit_replicas(job_id,replica,row_cursor,done,checkpoint)
    SELECT $1,n,0,false,decode('0102','hex') FROM generate_series(0,3)n`,[id]);
  await f.db.query("SELECT private.refill_energy_learning_work()");
  await f.claimRun();
  const deliveries=await f.take();
  const claim=(d:typeof deliveries[number])=>f.value<NonNullable<Awaited<ReturnType<typeof f.claim>>>>("claim_energy_learning_request_with_prefixes($1,$2,$3,$4)",d.job_id,f.worker,f.token,d.delivery_id);
  const claims=await Promise.all(deliveries.map(claim));
  return {...f,id,from,capture,deliveries,claims,claim};
}
