// Independently synthetic analysis windows and captures; no household data.
import { assert, assertEquals } from "@std/assert";
import { advancePlanningIrradianceRepair } from "./planning-irradiance-repair.ts";
import { advanceConnectedPlanningCapture } from "./connected-room-planning-capture.ts";
import { syntheticConnectedResponse } from "./connected-exchange.fixture.ts";
import { dispatchedEvSnapshot } from "../../../scripts/generate-ha-plan-fixture.ts";
import type { ModelDatabase } from "./device-model-store.ts";

const owner = { home_id: "synthetic-home", job_id: "synthetic-job", customer_id: "synthetic-customer", fence: 7 };
const from = "2001-01-01T00:00:00.000Z", to = "2001-01-01T01:00:00.000Z";
const work = { complete: false, room: 0, room_key: "receiver", binding: "synthetic-binding", from_at: from, to_at: to };
function analysisCache(points: Array<{t:number;v:number}>) {
  return { from(name: string) {
    assertEquals(name, "energy_outdoor_forecast_cache");
    const query = { eq(key: string,value: unknown) {
      if (key === "provider") assert(String(value).includes("_analysis_"), "mixed forecast cache must never supply source repair");
      return query;
    }, maybeSingle: () => Promise.resolve({ data: {points,expires_at:"2099-01-01T00:00:00Z"} }) };
    return {select:()=>query};
  } };
}
Deno.test("planning solar repair uses analysis-only points and preserves fenced native interval ownership", async () => {
  const points=[{t:Date.parse(to),v:37.5}], calls:string[]=[];
  const db={...analysisCache(points), rpc(name:string,args:Record<string,unknown>) {
    calls.push(name);
    assertEquals([args.p_home_id,args.p_job_id,args.p_fence,args.p_capture_cursor,args.p_runtime_cursor,args.p_slice_fence],
      [owner.home_id,owner.job_id,7,3,11,13]);
    if(name==="get_energy_planning_irradiance_work") return Promise.resolve({data:work,error:null});
    assertEquals(name,"repair_energy_planning_irradiance");
    assertEquals([args.p_room_key,args.p_binding,args.p_from,args.p_to,args.p_points],[work.room_key,work.binding,from,to,points]);
    return Promise.resolve({data:{patched:4,missing_from:null},error:null});
  }};
  const result=await advancePlanningIrradianceRepair(db,owner,{room:0,after:null,complete:false},3,to,
    {latitude:0,longitude:0},{cursor:11,fence:13});
  assertEquals(result,{cursor:{room:0,after:to,complete:false}});
  assertEquals(calls,["get_energy_planning_irradiance_work","repair_energy_planning_irradiance"]);
});
Deno.test("provider holes and failed reads advance the source pass without inventing solar", async () => {
  for(const unavailable of [false,true]) {
    let applied=0;
    const db={...analysisCache([]),rpc(name:string,args:Record<string,unknown>) {
      if(name==="get_energy_planning_irradiance_work") return Promise.resolve({data:work,error:null});
      assertEquals(name,"repair_energy_planning_irradiance"); applied++;
      assertEquals(args.p_points,[]);
      return Promise.resolve({data:{patched:0,missing_from:from},error:null});
    }};
    if(unavailable) db.from=()=>{throw new Error("synthetic provider cache unavailable");};
    const result=await advancePlanningIrradianceRepair(db,owner,{room:0,after:null,complete:false},0,to,{latitude:0,longitude:0});
    assertEquals(result?.cursor.after,to); assert(result?.missing);
    assertEquals(result.missing.late,false);
    assertEquals(applied,unavailable?0:1);
  }
});
Deno.test("twelve covered analysis hours and a two-hour unpublished tail are routine late data, while an internal hole is an estimate", async () => {
  const hour=3600_000, origin=Date.parse(from), end=new Date(origin+14*hour).toISOString();
  const points=Array.from({length:12},(_,i)=>({t:origin+(i+1)*hour,v:i*7}));
  for(const internal of [false,true]) {
    const missingFrom=new Date(origin+(internal?4:12)*hour).toISOString();
    const db={...analysisCache(points),rpc(name:string) {
      return Promise.resolve({data:name==="get_energy_planning_irradiance_work"?{...work,to_at:end}
        :{patched:48,missing_from:missingFrom},error:null});
    }};
    const result=await advancePlanningIrradianceRepair(db,owner,{room:0,after:null,complete:false},0,end,{latitude:0,longitude:0});
    assertEquals(result?.missing?.late,!internal);
    assertEquals(result?.cursor.after,end,"neither missing duration nor prefix holes hold planning");
  }
});
Deno.test("all-room solar pass finishes before any receiver freezes and optional errors retain room capture", async () => {
  for(const failure of [false,true]) {
    const snapshot=dispatchedEvSnapshot(); snapshot.location={latitude:0,longitude:0};
    snapshot.room_network_capture={rooms:["receiver","peer"].map(key=>({key,name:key,device_keys:[],model:null,
      connected_exchange:syntheticConnectedResponse(false),rated_power_w:0,maximum_power_w_by_slot:[]})),observations:[]};
    let state:Record<string,unknown>|null=null,cursor=0,windows=0,freezes=0;
    const db:ModelDatabase={...analysisCache([]),rpc(name,args) {
      if(name==="load_energy_planning_room_capture") return Promise.resolve({data:{cursor,state:structuredClone(state)},error:null});
      if(name==="get_energy_planning_irradiance_work") {
        assertEquals(freezes,0);
        if(failure) return Promise.resolve({data:null,error:{message:"synthetic optional read failure"}});
        const next=windows++;
        return Promise.resolve({data:next<2?{...work,room:next,room_key:next?"peer":"receiver"}:{complete:true},error:null});
      }
      if(name==="repair_energy_planning_irradiance") return Promise.resolve({data:{patched:0,missing_from:from},error:null});
      if(name==="freeze_energy_connected_planning_sources") {
        freezes++; assert(failure||windows===3);
        const model=snapshot.room_network_capture!.rooms[0].connected_exchange!;
        return Promise.resolve({data:{graph:{owner:model.basis.graph_owner,revision:model.basis.graph_revision,topology_hash:model.basis.topology_hash},
          binding:work.binding,policy:model.basis.source_policy,source_revision:1,next:null},error:null});
      }
      assertEquals(name,"checkpoint_energy_planning_room_capture"); assertEquals(args.p_expected_cursor,cursor++);
      state=structuredClone(args.p_state as Record<string,unknown>);
      return Promise.resolve({data:{pending:true},error:null});
    }};
    for(let i=0;i<(failure?2:4);i++) await advanceConnectedPlanningCapture(db,owner,snapshot);
    assertEquals(freezes,1);
    const final=state as unknown as {room:number;phase:string;warnings:Array<{code:string}>};
    assertEquals([final.room,final.phase],[0,"qualify"]);
    assert(!final.warnings.some(w=>w.code==="room_evidence_unavailable"));
  }
});
