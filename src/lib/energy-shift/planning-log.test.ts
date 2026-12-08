import {assertEquals,assertStringIncludes} from 'jsr:@std/assert@1';
import {planningLogText,type PlanningLogEntry} from './planning-log.ts';
const en=(_sv:string,s:string)=>s;
const entry=(patch:Partial<PlanningLogEntry>):PlanningLogEntry=>({id:'x',sequence:1,home_id:'home',customer_id:'customer',
  event_key:'x',occurred_at:'2026-10-24T10:00:00Z',last_seen_at:'2026-10-24T10:00:00Z',kind:'planning',severity:'info',
  state:'accepted',reason:{reason:'manual_replan_button'},details:{},occurrences:1,...patch});
Deno.test('log shows concise batches, warnings and large calculations while retaining full details',()=>{
  const batch=planningLogText(entry({kind:'exchange',occurrences:4,details:{counts:{actuals:48,thermal:384}}}),en);
  assertEquals(batch.text,'4 batches · 432 data rows');
  const warning='Pool sensor unavailable. '.repeat(40);
  const text=planningLogText(entry({kind:'warning',severity:'error',reason:{message:warning},occurrences:9}),en);
  assertEquals(text.title,'Error');
  assertEquals(text.text.length<=160,true);
  assertStringIncludes(text.detail,warning);
  assertStringIncludes(text.detail,'9 times');
  const plan=planningLogText(entry({details:{calculation_ms:42000}}),en);
  assertStringIncludes(plan.text,'Calculation: 42 s.');
  assertEquals(planningLogText(entry({reason:{code:'new_published_prices'}}),en).text,'New electricity prices.');
});
Deno.test('a planning run is recorded as a new plan, including an execution replan',()=>{
  const replan=planningLogText(entry({reason:{changes:[{owner:'$battery',status:'temporarily_absent',
    cause:'observed_state_cannot_meet_target',blocked_intervals:[]}]}}),en);
  assertEquals(replan.title,'New plan · Accepted by home');
  assertStringIncludes(replan.text,'home battery can no longer reach the planned target');
});
Deno.test('a planning run says why its search stopped, and marks a search that never finished',()=>{
  const run=(termination:string,score_sek:number)=>({termination,work_used:1400000000,work_grant:1520000000,evaluations:2500,score_sek});
  const text=(search:unknown)=>planningLogText(entry({details:{search:search as never}}),en);
  const finished=text({first:run('bounded_complete',-40),continuation:null});
  assertEquals(finished.text,text(undefined).text);
  assertStringIncludes(finished.detail,'The search finished: 92% of the work budget');
  const adopted=text({first:run('grant_exhausted',-40),continuation:{...run('bounded_complete',-23.5),outcome:'adopted'}});
  assertStringIncludes(adopted.text,'The search was continued and the plan improved by 16.50 kr.');
  assertEquals(adopted.text.includes('work limit'),false);
  assertStringIncludes(adopted.detail,'The search stopped at its work limit');
  assertStringIncludes(adopted.detail,'The continuation finished');
  const kept=text({first:run('grant_exhausted',-40),continuation:{...run('bounded_complete',-41),outcome:'kept_first'}});
  assertStringIncludes(kept.text,'found no better plan.');
  const unfinished=text({first:run('grant_exhausted',-40),continuation:{...run('grant_exhausted',-41),outcome:'kept_first'}});
  assertStringIncludes(unfinished.text,'Search stopped at its work limit.');
  const abandoned=text({first:run('grant_exhausted',-40),continuation:{outcome:'abandoned',detail:'an earlier continuation request did not finish'}});
  assertStringIncludes(abandoned.text,'Search stopped at its work limit.');
  assertStringIncludes(abandoned.detail,'the first plan is used');
  assertEquals(text({first:{termination:'grant_exhausted'}}).text,text(undefined).text);
});
