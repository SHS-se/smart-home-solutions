// Independently synthetic native-source and job-fencing contract.
import { assert, assertEquals } from "@std/assert";
import { connectedDatabase } from "./helpers/connected-room-sql.ts";
import { home,other } from "./helpers/room-fit-sql.ts";

Deno.test("planning analysis repair is null-only, interval-aligned and fenced before every source freeze",async()=>{
  const db=await connectedDatabase(),job="55555555-5555-4555-8555-555555555555";
  try {
    await db.exec(`CREATE TABLE private.energy_planning_jobs(id uuid PRIMARY KEY,home_id uuid,customer_id uuid,state text,fence bigint,lease_until timestamptz,input json);
      CREATE FUNCTION private.energy_planning_is_current(private.energy_planning_jobs) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$;
      CREATE FUNCTION private.lock_energy_planning_job(uuid) RETURNS private.energy_planning_jobs LANGUAGE sql AS $$ SELECT j FROM private.energy_planning_jobs j WHERE id=$1 FOR UPDATE $$;
      CREATE TABLE private.energy_planning_room_capture(job_id uuid,cursor integer,state jsonb,completed_nodes jsonb DEFAULT '[]');
      CREATE TABLE private.energy_planning_room_source_blocks(job_id uuid);
      CREATE TABLE private.energy_planning_runtime(job_id uuid,phase text,cursor bigint,worker_fence bigint,worker_parent bigint,worker_until timestamptz);`);
    const native=await Deno.readTextFile("supabase/migrations/20261118190000_native_heating_observations.sql");
    const begin=native.indexOf("CREATE FUNCTION public.repair_energy_heating_irradiance(");
    await db.exec(native.slice(begin,native.indexOf("$$;",begin)+3));
    await db.exec(await Deno.readTextFile("supabase/migrations/20261119103000_seek_missing_heating_irradiance.sql"));
    await db.exec(await Deno.readTextFile("supabase/migrations/20261128143000_planning_irradiance_source_repair.sql"));
    const graph=(await db.query<{value:unknown}>("SELECT private.room_connection_graph($1) AS value",[home])).rows[0].value as {owner:string;revision:number;topology_hash:string};
    const basis={graph_owner:graph.owner,graph_revision:graph.revision,topology_hash:graph.topology_hash,history_from:"2001-01-01T00:00:00Z"};
    const input={snapshot:{room_network_capture:{rooms:[{key:"room",connected_exchange:{basis}},{key:"observed",connected_exchange:{basis}}]}}};
    await db.query("INSERT INTO private.energy_planning_jobs VALUES($1,$2,$2,'pending',7,now()+interval '1 hour',$3)",[job,home,JSON.stringify(input)]);
    await db.query("INSERT INTO private.energy_planning_runtime VALUES($1,'capture',11,13,7,now()+interval '1 hour')",[job]);
    await db.query(`INSERT INTO energy_heating_observations(home_id,customer_id,room_key,start_ts,duration_s,source_key,device_statistics,solar_w_per_m2)
      SELECT $1,$1,'room','2001-01-01'::timestamptz+q*interval '15 minutes',900,$2,'{"heater":"synthetic.energy"}',CASE WHEN q=0 THEN 12 ELSE NULL END
      FROM generate_series(0,7)q`,[home,"a".repeat(64)]);
    const get=async(h=home,fence=7,after:string|null=null)=> (await db.query<{value:Record<string,unknown>|null}>(
      "SELECT get_energy_planning_irradiance_work($1,$2,$3,0,11,13,0,$4,'2001-01-01T02:00Z') AS value",[h,job,fence,after])).rows[0].value;
    const window=await get();assert(window);assertEquals(window.room_key,"room");
    const points=[{t:Date.parse("2001-01-01T01:00Z"),v:40}];
    const apply=async(fence=7,slice=13)=> (await db.query<{value:Record<string,unknown>|null}>(
      "SELECT repair_energy_planning_irradiance($1,$2,$3,0,11,$4,'room',$5,'2001-01-01','2001-01-01T02:00Z',$6) AS value",
      [home,job,fence,slice,window.binding,JSON.stringify(points)])).rows[0].value;
    assertEquals(await get(other),null);assertEquals(await get(home,6),null);assertEquals(await apply(6),null);assertEquals(await apply(7,12),null);
    const result=await apply();assertEquals(result?.patched,3);assert(result?.missing_from);
    assertEquals((await db.query<{v:number}>("SELECT solar_w_per_m2::float8 AS v FROM energy_heating_observations ORDER BY start_ts")).rows.map(r=>r.v),[12,40,40,40,null,null,null,null]);
    assertEquals((await get(home,7,"2001-01-01T02:00Z"))?.complete,true,"provider holes do not wrap within this capture");
    await db.query("INSERT INTO private.energy_planning_room_source_blocks VALUES($1)",[job]);
    assertEquals(await get(),null);assertEquals(await apply(),null,"no later-room repair can change already-frozen peer evidence");
  } finally {await db.close();}
});
