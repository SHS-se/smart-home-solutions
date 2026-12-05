// Independent synthetic rooms and prices; no household replay data.
import { assert, assertAlmostEquals, assertEquals } from '@std/assert';
import { roomHome } from '../../../tests/planner-contracts/synthetic.ts';
import { prepareRoomServices } from './rules-room-services.ts';
import { compileRoomSchedule } from './room-scheduling-inputs.ts';
import { projectHeatPumpControl } from './planner/heat-pump-room.ts';

const model = {gain_c_per_wh:.001, cooling_constant_per_h:.03, background_gain_c_per_h:0,
  thermal_capacity_wh_per_c:1000, heat_loss_w_per_c:30, time_constant_h:1/.03,
  heating_rate_c_per_h:1, r2:1, sample_count:1000, residual_std_c:0};
function home() {
  const s = roomHome(model); s.schema_version = 12;
  const zone = s.thermal_zones![0];
  zone.start_temperature_c = 18;
  zone.target_c = s.slots.map((_,i)=>i>=16?21:18);
  zone.comfort_min_c = [...zone.target_c]; zone.comfort_max_c.fill(21.5);
  s.room_targets = {members:{[zone.key]:zone.device_keys},slots:zone.target_c.map(target_c=>({[zone.key]:{mode:target_c===18?'low-temp':'high-temp',target_c}}))};
  return s;
}
Deno.test('finite preheat goals vary and independently replay the selected room control', () => {
  const s=home(), z=s.thermal_zones![0];
  const prices={import_sek_per_kwh:s.slots.map((_,i)=>i<8?.1:3),export_sek_per_kwh:s.slots.map(()=>0),surplus_w:s.slots.map(()=>0)};
  const found=prepareRoomServices(s,[],undefined,prices);
  const goals=found.control_targets![z.key];
  assert(goals.some((g,i)=>i<16&&g>18&&g!==21), JSON.stringify(goals));
  assert(new Set(goals).size>3);
  const compiled=compileRoomSchedule(s,z,s.device_models,[],s.slots.map(()=>Infinity),s.slots.map(()=>0),prices,found);
  let temperature=18, stored=0, on=false;
  for(let i=0;i<s.slots.length;i++) {
    const q=compiled.quarters[i], c=found.commands.synthetic_relay[i];
    assert(c.type==='switch_schedule');
    const target=c.on_seconds?goals[i]:z.target_c[i];
    let energy=0;
    for(let k=0;k<q.steps;k++) {
      on=temperature<target+(on?.25:0);
      const watts=on?1000:0;
      energy+=watts*q.hours/q.steps;
      const next=q.step.decay*temperature+q.step.offset_c+q.step.stored_heat_release*stored+q.step.gain_c_per_w*watts;
      stored=q.step.carry*stored+q.step.stored_heat_gain_c_per_w*watts; temperature=next;
    }
    assertAlmostEquals(temperature,found.temperature[z.key][i]!,1e-9);
    assertAlmostEquals(energy/q.hours,found.power.synthetic_relay[i],1e-9);
  }
});
Deno.test('retained economic OFF still prices floor heat, with the floor as the controller goal',()=>{
  const s=home(), z=s.thermal_zones![0]; z.start_temperature_c=17;
  const retained=[{device_commands:{synthetic_relay:{type:'switch_schedule' as const,on_seconds:0}},room_control_targets:{[z.key]:23}}];
  const found=prepareRoomServices(s,retained);
  assertEquals(found.commands.synthetic_relay[0],retained[0].device_commands.synthetic_relay);
  assert(found.power.synthetic_relay[0]>0);
  assertEquals(found.control_targets![z.key][0],18);
});
Deno.test('heat pump compiler handles strict boundaries, retained OFF and real floor starts',()=>{
  const q={hours:.25,decay:1,offset_c:0,gain_c_per_w:.001,outdoor_c:5,required_c:18,
    room_floor_c:18,maximum_w:1000,fixed:null,import_sek_per_kwh:1,export_sek_per_kwh:0,surplus_w:0};
  for(const start of [17,18,18.05,19.1,21.2]) for(const before of [false,true]) {
    const on=projectHeatPumpControl(q,start,before,true,500);
    assert(on.goal_c>=18); assertEquals(on.power_w,500);
    assertAlmostEquals(on.temperature,start+.5,1e-9);
  }
  const off=projectHeatPumpControl({...q,fixed:false,fixed_goal_c:24},20,false,false,500);
  assertEquals(off.goal_c,18); assertEquals(off.power_w,0);
  const floor=projectHeatPumpControl(q,17,false,false,500);
  assertEquals(floor.goal_c,18); assert(floor.power_w>0); assertEquals(floor.starts,1);
});
Deno.test('summer disables economic opportunities while a cold room still receives priced floor heat',()=>{
  const s=home(), z=s.thermal_zones![0]; z.start_temperature_c=17; z.maximum_power_w_by_slot.fill(0);
  const found=prepareRoomServices(s);
  assert(found.commands.synthetic_relay.every(c=>c.type==='switch_schedule'&&c.on_seconds===0));
  assert(found.power.synthetic_relay[0]>0);
  assertEquals(found.control_targets![z.key],z.target_c);
  const q={hours:.25,decay:1,offset_c:0,gain_c_per_w:.001,outdoor_c:5,required_c:18,
    room_floor_c:18,room_floor_maximum_w:1000,maximum_w:0,fixed:false,import_sek_per_kwh:1,export_sek_per_kwh:0,surplus_w:0};
  const floor=projectHeatPumpControl(q,17,false,false,500);
  assertEquals(floor.goal_c,18); assert(floor.power_w>0);
});

Deno.test('finite controller goals survive full plan assembly and retained time slicing',async()=>{
  const s=home();
  s.operating_scope={modes:{'$battery':'monitoring','$pool':'monitoring','$ev':'monitoring','device:synthetic_relay':'controlling'},device_owners:{synthetic_relay:'device:synthetic_relay'},external_demands:{}};
  s.slots=s.slots.map((slot,i)=>({...slot,import_price_sek_per_kwh:i<8?.1:3}));
  const {generateRulesPlan,prepareRulesPlanningInput}=await import('./rules-planner.ts');
  const {resolveRulePolicy}=await import('./planner-wasm/rule-policy.ts');
  const input=(snapshot:typeof s)=>({snapshot,now:snapshot.captured_at,price_archive:[],resolved_price_outlook:{
    shaped:true,observed_days:1,effective_days:1,level_sek_per_kwh:1,shadow_import_sek_per_kwh:snapshot.slots.map(()=>1)}});
  const first=generateRulesPlan(prepareRulesPlanningInput(input(s),null,resolveRulePolicy())).plan;
  const slots=first.plans.priority.slots,key=s.thermal_zones![0].key;
  assert(slots.some((slot,i)=>i<16&&slot.room_control_targets![key]>slot.room_targets![key].target_c));
  assertEquals(first.room_members,s.room_targets!.members);
  const shifted={...s,captured_at:s.slots[1].start};
  const next=generateRulesPlan(prepareRulesPlanningInput(input(shifted),{plan_id:first.plan_id,slots},resolveRulePolicy())).plan;
  assertEquals(next.plans.priority.slots[0].start,slots[1].start);
  assertEquals(next.plans.priority.slots[0].room_control_targets,slots[1].room_control_targets);
});

Deno.test('mandatory floor hysteresis remains plannable at the comfort ceiling',async()=>{
  const {planRoomHeating}=await import('./room-heating-schedule.ts');
  // Synthetic heater: one minute can overshoot the floor; every permitted
  // programme must keep the existing floor latch rather than reject the room.
  const step={decay:1,offset_c:0,stored_heat_release:0,gain_c_per_w:.0002,stored_heat_gain_c_per_w:0,carry:0};
  const quarter={hours:.25,steps:15,step,transition:{...step,gain_c_per_w:.003},required_c:21,maximum_c:21,
    room_floor_c:21,room_floor_maximum_w:1000,room_target:{preferred_c:21,fixed_c:null,fixed_switches:[]},
    maximum_w:1000,relay_w:[1000],fixed_relays:[null],fixed_targets_c:[],import_sek_per_kwh:1,export_sek_per_kwh:0,surplus_w:0};
  for(const start of [20.9,21.1]) for(const before of [false,true]) for(const budget of [500,1000]) {
    const q={...quarter,room_floor_maximum_w:budget};
    const plan=planRoomHeating(start,[],[q,q],0,undefined,[{kind:'fixed',on_w:1000}],[before]);
    assertEquals(plan.relays_on,[[false],[false]]);
    assertEquals(plan.room_targets_c,[21,21]);
    assert(plan.temperature_c[0]>=start);
    assert(plan.temperature_c[0]<=21.5);
    assert(plan.power_w.every(w=>w<=budget));
  }
  const retained={...quarter,fixed_relays:[true],room_target:{...quarter.room_target,fixed_c:23}};
  const held=planRoomHeating(22.9,[],[retained],0,undefined,[{kind:'fixed',on_w:1000}],[true]);
  assertEquals(held.room_targets_c,[23]);
  assertEquals(held.relays_on,[[true]]);
  assert(held.temperature_c[0]>23 && held.temperature_c[0]<23.5);
  const s=home(),zone=s.thermal_zones![0];
  zone.comfort_max_c.fill(21);
  const room=prepareRoomServices(s);
  assertEquals(room.control_targets![zone.key].length,s.slots.length);
  assert(room.control_targets![zone.key].every((goal,i)=>goal>=zone.target_c[i]));
  assertEquals(room.commands.synthetic_relay.length,s.slots.length);
});
