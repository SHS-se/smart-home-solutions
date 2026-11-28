// Independent synthetic native clocks; no household histories.
import {assert,assertEquals} from "@std/assert";
import {nextConnectedInferenceCheckpoint,retainConnectedInferenceStep} from "./connected-inference-checkpoints.ts";
import {syntheticConnectedPlant,syntheticConnectedResponse} from "./connected-exchange.fixture.ts";
import {advanceConnectedProcessInference,beginConnectedProcessInference,connectedProcessResponse} from "./device-learning/room/connected-process.ts";
const DAY=86400_000;

Deno.test("sparse inference checkpoints retain recent correction coverage and historical anchors",()=>{
  for(let latest=1;latest<=2048;latest++){
    const retained:number[]=[];
    for(let step=1;step<=latest;step++)if(step%10===0||retainConnectedInferenceStep(step,latest))retained.push(step);
    const fine=retained.filter(step=>step%10!==0);
    assert(fine.length<=2*Math.ceil(Math.log2(latest))+2);
    for(const age of [.25,.75,1.25,2.25,4.25,8.25,16.25,32.25,64.25]){
      const correction=latest-age;
      if(correction<0)continue;
      const start=retained.findLast(step=>step<=correction)??0;
      assert(latest-start<=Math.max(1,4*age),JSON.stringify({latest,age,start}));
    }
  }
});

Deno.test("checkpoint cuts use observed native time and skip obsolete daily steps",()=>{
  const origin=123_095,observed=origin+21*DAY;
  const selected:Array<number|null>=[];let at=origin;
  for(;;){const next=nextConnectedInferenceCheckpoint(origin,at,observed);if(next.at_ms>observed)break;selected.push(next.step);at=next.at_ms;}
  assertEquals(selected,[8,10,16,18,19,20,21]);
  assertEquals(nextConnectedInferenceCheckpoint(origin,origin+19.5*DAY,observed),{at_ms:origin+20*DAY,anchor:true,step:20});
  assertEquals(nextConnectedInferenceCheckpoint(origin,observed,observed),{at_ms:origin+22*DAY,anchor:false,step:null});
  assertEquals(nextConnectedInferenceCheckpoint(origin,origin+19.5*DAY),{at_ms:origin+20*DAY,anchor:true,step:null},"an old in-flight room keeps anchor-only scheduling");
  assertEquals(nextConnectedInferenceCheckpoint(origin,origin,origin),{at_ms:origin+DAY,anchor:false,step:null},"empty observations never become a measured prefix");
});

Deno.test("sparse checkpoint partitions preserve full stochastic beliefs and responses through gaps and unavailable observations",()=>{
  for(const duration of [900,3600] as const){
    const rows=syntheticConnectedPlant(true,duration).filter((_,i)=>i!==11).map((row,i)=>i===23?{...row,heat_w:null}:row);
    rows[rows.length-1]={...rows.at(-1)!,room_c:null};
    const model=syntheticConnectedResponse(false),from=rows[0].start_ms,through=rows.at(-1)!.start_ms+duration*1000;
    const finish=(progress:ReturnType<typeof beginConnectedProcessInference>,prefix:typeof rows,end:number)=>{
      while(!progress.complete)progress=advanceConnectedProcessInference(prefix,progress,end,10);
      return progress;
    };
    const cold=finish(beginConnectedProcessInference(model,rows,undefined,16),rows,through);
    let progress=beginConnectedProcessInference(model,rows,undefined,16),cursor=0;
    while(cursor<rows.length){
      const boundary=nextConnectedInferenceCheckpoint(from,progress.belief.hypotheses[0].posterior.through_ms,through);
      const beyond=rows.findIndex(row=>row.start_ms+duration*1000>boundary.at_ms),end=beyond<0?rows.length:beyond;
      if(end<=cursor)throw Error("Synthetic checkpoint made no progress");
      const prefix=rows.slice(0,end),prefixThrough=prefix.at(-1)!.start_ms+duration*1000;
      progress=finish(progress,prefix,prefixThrough);cursor=end;
      if(cursor<rows.length)progress=beginConnectedProcessInference(model,rows,JSON.parse(JSON.stringify(progress.belief)),16);
    }
    assertEquals(progress.belief,cold.belief);
    const resumed=connectedProcessResponse(progress),reference=connectedProcessResponse(cold);
    assertEquals(resumed.incoming,reference.incoming);assertEquals(resumed.reference_state,reference.reference_state);
    assertEquals(resumed.thermal,reference.thermal);
  }
});
