import { assert, assertEquals, assertRejects } from "@std/assert";
import { syntheticConnectedPlant, syntheticConnectedResponse, syntheticConnectedNetwork } from "../connected-exchange.fixture.ts";
import { advanceConnectedProcessInference, beginConnectedProcessInference, connectedProcessResponse } from "../device-learning/room/connected-process.ts";
import { beginConnectedRoomFit } from "../device-learning/room/connected-response.ts";
import { advanceRoomFitReplica, checkpointConnectedFit, finishConnectedFit, restoreConnectedFitPrefix, connectedFitPrefixRows } from "./room-fit-replicas.ts";

Deno.test("a split mid-copy resumes each replica through native pages and publishes the original ordered uncertainty", async () => {
  const model = syntheticConnectedResponse(false);
  const rows = syntheticConnectedPlant(true).slice(0, 12).map((row, i) => i === 6 || i === 11
    ? { ...row, room_c: null, peer_c: {} } : row);
  const result = { response: model, model: null, learning: {}, issues: [] };
  const fit = beginConnectedRoomFit({ fullRows: rows, trainingRows: rows },
    { peers: ["peer"], observedOnly: true, ratedPowerW: null, basis: model.basis });
  const through = rows.at(-1)!.start_ms + 900_000;
  const initial = beginConnectedProcessInference(model, rows, undefined, 24);
  let interrupted = initial;
  // Take exactly one conceptual particle per call until the kernel has
  // retained a continuation and an earlier replica has advanced to the next row.
  const realNow = performance.now;
  let ticks = 0;
  try {
    performance.now = () => ++ticks;
    while (!(interrupted.work && interrupted.work.replica > 0 && interrupted.work.copy > 0 &&
      interrupted.work.continuation?.retained !== undefined)) {
      interrupted = advanceConnectedProcessInference(rows, interrupted, through, 1);
      assert(!interrupted.complete);
    }
  } finally { performance.now = realNow; }
  const remains = await checkpointConnectedFit({ ...fit, stage: "process_posterior", result, processPosterior: interrupted }, rows);
  assert(remains.kind === "start_process");
  assert(!remains.shared.result.response.process_belief);
  const { shared, replicas } = remains;
  const interleaved = structuredClone(replicas);
  assert(replicas.some(r => r.row > interrupted.cursor));
  assert(replicas.some(r => r.row === interrupted.cursor));
  for (const index of [2, 3, 1, 0]) {
    let previous = replicas[index];
    while (!previous.done) {
      const page = rows.slice(previous.row, previous.row + 3);
      const next = await advanceRoomFitReplica({ kind: "replica", model: shared.result.response, priors: shared.priors, replica: previous,
        window: { base64: "", sha256: "", from_at: model.basis.history_from, row_from: previous.row, total_rows: rows.length } }, page, 2);
      previous = JSON.parse(JSON.stringify(next.replica));
    }
    replicas[index] = previous;
  }
  // Different page sizes, alternating pair order and simultaneous packet
  // packing must retain the exact same random streams and ordered result.
  let turn = 0;
  while (interleaved.some(replica => !replica.done)) {
    const active = (turn++ % 2 ? [3, 1, 2, 0] : [0, 2, 1, 3]).filter(index => !interleaved[index].done).slice(0, 2);
    const updates = await Promise.all(active.map(async index => {
      const previous = interleaved[index], page = rows.slice(previous.row, previous.row + 1 + turn % 4);
      return await advanceRoomFitReplica({ kind: "replica", model: shared.result.response, priors: shared.priors, replica: previous,
        window: { base64: "", sha256: "", from_at: model.basis.history_from, row_from: previous.row, total_rows: rows.length } }, page, 1 + turn % 3);
    }));
    for (let i = 0; i < active.length; i++) interleaved[active[i]] = updates[i].replica;
  }
  const parallelResult = await finishConnectedFit({ kind: "finish", shared, replicas: interleaved }, rows.length);
  const finished = await finishConnectedFit({ kind: "finish", shared, replicas }, rows.length);
  let reference = initial;
  while (!reference.complete) reference = advanceConnectedProcessInference(rows, reference, through, 60);
  assertEquals(finished.response, connectedProcessResponse(reference));
  assertEquals(parallelResult, finished);
  await assertRejects(() => finishConnectedFit({ kind: "finish", shared, replicas: replicas.slice(1) }, rows.length), Error, "Incomplete");
});

for (const [adaptive, duration] of [[false, 900], [true, 900], [true, 3600]] as const) Deno.test(`interior ${adaptive ? "adaptive heated" : "constant observed"} ${duration}s fit packets resume with exactly the cold planning belief`,async()=>{
  const rows=(adaptive ? syntheticConnectedNetwork(1,24).rows : syntheticConnectedPlant(true)).slice(0,49)
    .map((row,i)=>({...row,start_ms:i*duration*1000,duration_s:duration,
      ...(i===12?{room_c:null}:{}),...(i===20?{heat_w:null,peer_c:{}}:{})})).filter((_,i)=>i!==7);
  const model=syntheticConnectedResponse(adaptive),cut=32;
  if(adaptive)model.thermal.heater={gain_c_per_wh:.001,lag_h:1,gain_reference_outdoor_c:2,gain_outdoor_slope_per_c:0};
  const result={response:model,model:null,learning:{},issues:[]};
  const fit=beginConnectedRoomFit({fullRows:rows,trainingRows:rows},{peers:["peer"],observedOnly:true,ratedPowerW:null,basis:model.basis});
  const initial=beginConnectedProcessInference(model,rows,undefined,24);
  const turn=await checkpointConnectedFit({...fit,stage:"process_posterior",result,processPosterior:initial},rows);
  assert(turn.kind==="start_process");
  const replicas=structuredClone(turn.replicas),prefixes:string[]=[];
  for(const index of [3,1,0,2]){
    let replica=replicas[index];
    while(replica.row<cut){
      const page=rows.slice(replica.row,cut);
      const next=await advanceRoomFitReplica({kind:"replica",model:turn.shared.result.response,priors:turn.shared.priors,replica,
        window:{base64:"",sha256:"",from_at:model.basis.history_from,row_from:replica.row,total_rows:rows.length}},page,5);
      replica=JSON.parse(JSON.stringify(next.replica));
    }
    prefixes[index]=replica.blob;
    while(!replica.done){
      const next=await advanceRoomFitReplica({kind:"replica",model:turn.shared.result.response,priors:turn.shared.priors,replica,
        window:{base64:"",sha256:"",from_at:model.basis.history_from,row_from:replica.row,total_rows:rows.length}},rows.slice(replica.row),5);
      replica=JSON.parse(JSON.stringify(next.replica));
    }
    replicas[index]=replica;
  }
  const accepted=(await finishConnectedFit({kind:"finish",shared:turn.shared,replicas},rows.length)).response!;
  const cold=beginConnectedProcessInference(accepted,rows,undefined,24);
  const prefix=await restoreConnectedFitPrefix(cold.belief,prefixes,rows[cut-1].start_ms+duration*1000);
  const finish=(p:ReturnType<typeof beginConnectedProcessInference>)=>{
    while(!p.complete)p=advanceConnectedProcessInference(rows,p,rows.at(-1)!.start_ms+duration*1000,10);return p;
  };
  const resumed=finish(beginConnectedProcessInference(accepted,rows,prefix,24)),reference=finish(cold);
  assertEquals(resumed.belief,reference.belief);
  assertEquals(connectedProcessResponse(resumed),connectedProcessResponse(reference));
  await assertRejects(()=>restoreConnectedFitPrefix(cold.belief,prefixes.slice(1),0),Error,"Incomplete");
  await assertRejects(()=>restoreConnectedFitPrefix(cold.belief,prefixes,0),Error,"Unsettled");
  await assertRejects(()=>restoreConnectedFitPrefix(cold.belief,["invalid",...prefixes.slice(1)],0),Error);
  const unsettled=await checkpointConnectedFit({...fit,stage:"process_posterior",result,processPosterior:initial},rows);
  assert(unsettled.kind==="start_process");
  await assertRejects(()=>restoreConnectedFitPrefix(cold.belief,unsettled.replicas.map(r=>r.blob),rows[cut-1].start_ms+duration*1000),Error,"Unsettled");
});

Deno.test("fit seed cuts form a geometric native-row ladder independent of cadence", () => {
  assertEquals(connectedFitPrefixRows(0), []);
  assertEquals(connectedFitPrefixRows(1), []);
  assertEquals(connectedFitPrefixRows(2), [1]);
  assertEquals(connectedFitPrefixRows(9), [1, 5, 7, 8]);
  assertEquals(connectedFitPrefixRows(32), [16, 24, 28, 30, 31]);
});
