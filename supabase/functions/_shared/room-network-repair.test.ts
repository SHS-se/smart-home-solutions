// Independently synthetic lifecycle evidence, never household histories.
import { assertEquals, assertThrows } from '@std/assert';
import { beginRoomRepair, completeRoomRepairCertificate, createRoomPlanningArtifacts, type RoomRepairResult } from './room-network-repair.ts';
function result(selection: 'proposal'|'literal'|'mandatory'): RoomRepairResult {
 return {output:{selection,plans:[],literal:[],temperature_c:[],mean_temperature_c:[]},counts:{trajectories:64,replayed_paths:64,replicates:Array.from({length:4},()=>({trajectories:16}))}};
}
Deno.test('frozen best-first candidates stop at the first qualified result and a later rejection cannot erase it',()=>{
 const initial={...beginRoomRepair('synthetic'),phase:'certify' as const,candidates:[
  {plans:[],objective:1,trajectory_prefix:'best'}, {plans:[],objective:2,trajectory_prefix:'second'},
 ]};
 const reference=result('literal');
 const second=completeRoomRepairCertificate(initial,reference);
 assertEquals(second.candidate,1); assertEquals(second.baseline,reference);
 const qualified=result('proposal'), complete=completeRoomRepairCertificate(second,qualified);
 assertEquals(complete.phase,'complete'); assertEquals(complete.result,qualified);
 assertEquals(completeRoomRepairCertificate(complete,result('mandatory')),complete);
});
Deno.test('all candidate rejections retain the original reference output without changing its program or counts',()=>{
 const initial={...beginRoomRepair('synthetic'),phase:'certify' as const,candidates:[
  {plans:[],objective:1,trajectory_prefix:'best'}, {plans:[],objective:2,trajectory_prefix:'second'},
 ]};
 const original=result('literal'), second=completeRoomRepairCertificate(initial,original);
 const complete=completeRoomRepairCertificate(second,result('mandatory'));
 assertEquals(complete.result,original);assertEquals(complete.candidate,1);
});
Deno.test('execution-local immutable pages survive opaque checkpoint serialization without entering the checkpoint',()=>{
 const artifacts=createRoomPlanningArtifacts(), work={...beginRoomRepair('synthetic'),requests:['operator/0']};
 const page={key:'operator/0',value:{matrix:[1,.125,0,1]}};
 artifacts.write([page]);artifacts.write([page]);
 assertEquals(artifacts.read(JSON.parse(JSON.stringify(work)).requests),[page]);
 assertEquals(JSON.stringify(work).includes('matrix'),false);
 assertThrows(()=>artifacts.write([{...page,value:{matrix:[2]}}]),Error,'Immutable room search page changed');
 assertThrows(()=>artifacts.read(['missing']),Error,'Missing derived room search page');
});
