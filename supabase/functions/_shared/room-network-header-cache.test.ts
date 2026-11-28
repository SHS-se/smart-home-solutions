// Independently synthetic execution-local catalog reuse; no household data.
import { assert, assertEquals } from '@std/assert';
import { connectedRoomSnapshot } from './room-network.fixture.ts';
import { createRoomPlanningArtifacts } from './room-network-repair.ts';
import { advanceConnectedRoomBarrier } from './rules-connected-room-services.ts';
import { prepareRoomProposals, prepareRoomServices } from './rules-room-services.ts';
import { PlanningTrace } from './planning-trace.ts';
import type { OptimisationSnapshot } from './planner/planning-contracts.ts';
import type { RoomNetworkWork } from './room-network-contract.ts';
Deno.test('local slices compile immutable node headers once per complete input identity and preserve partitioned results',()=>{
 const base=connectedRoomSnapshot(true);
 for(const node of base.room_network!.nodes){
  node.model.thermal_noise_c2_per_h=0;
  for(const row of node.posterior.covariance)row.fill(0);
  for(const hypothesis of node.process_belief.hypotheses){
   for(const row of hypothesis.posterior.covariance)row.fill(0);
   for(const edge of hypothesis.incoming)if(edge.kind==='log_ou'){
    edge.reversion_per_h=0;edge.stationary_variance=0;
   }
  }
 }
 const artifacts=createRoomPlanningArtifacts();
 let headerCalls=0;
 const trace=new PlanningTrace('synthetic-header-reuse',line=>{
  const event=JSON.parse(line);
  if(event.stage==='wasm_execute'&&event.phase==='start'&&event.export==='planner_room_network_header')headerCalls++;
 });
 const run=(source:OptimisationSnapshot)=>{
  const snapshot=structuredClone(source),retained:Parameters<typeof prepareRoomServices>[1]=[];
  const headroom=snapshot.slots.map(()=>4000),prices={import_sek_per_kwh:snapshot.slots.map(()=>1),
   export_sek_per_kwh:snapshot.slots.map(()=>0),surplus_w:snapshot.slots.map(()=>0)};
  const inputs={snapshot,retained,headroom,prices,artifact_store:artifacts};
  const {progress,forecast}=prepareRoomProposals(inputs,undefined,null,Infinity);
  assert(forecast);
  let work:RoomNetworkWork|undefined,calls=0;
  do{
   work=advanceConnectedRoomBarrier(inputs,progress.services,progress.network_plans,new Set(),work,trace,true);
   calls++;
   assert(calls<1000,'the independent deterministic fixture completes its bounded slices');
  }while(work);
  assert(calls>2,'several actual continuation calls exercise reuse');
  const fullSnapshot=structuredClone(source);
  const full=prepareRoomServices(fullSnapshot,retained,headroom,prices);
  assertEquals(progress.services,full,'catalog reuse and request partitioning leave complete results unchanged');
  assertEquals(snapshot.room_network!.forecast,fullSnapshot.room_network!.forecast);
  return {services:progress.services,calls};
 };
 const first=run(base);
 assertEquals(headerCalls,base.room_network!.nodes.length,'each native CDF is compiled exactly once');
 assertEquals(run(base).services,first.services,'a second execution with the same explicit artifact owner reuses only identical inputs');
 assertEquals(headerCalls,base.room_network!.nodes.length);
 const changed=structuredClone(base);changed.outdoor_temperature_c![0]=changed.outdoor_temperature_c![0]!-2;
 run(changed);
 assertEquals(headerCalls,2*base.room_network!.nodes.length,'a changed physical forcing receives new validated headers');
});
