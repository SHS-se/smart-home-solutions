// Every unit, room and reading below is SYNTHETIC; none is a measured household.
import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { roomHome } from "../../../tests/planner-contracts/synthetic.ts";
import { learnHeatPumpStartup, type HeatPumpInterval } from "./device-learning/heat-pump-startup.ts";
import { advanceRun, HEAT_PUMP_STARTUP_METHOD, heatPumpRunAfter, heatPumpRunDrawAt, plannedRunHoursW, readHeatPumpRunBands, runHours, RUNNING_HOUR, STEADY_RUN,
  type HeatPumpRunDraw } from "./planner/heat-pump-draw.ts";
import { roomHeater, roomHeaterRunDraw } from "./planner/room-heater.ts";
import { compileRoomSchedule, followRunDraws, programmeDraws } from "./room-scheduling-inputs.ts";
import { prepareRoomServices } from "./rules-room-services.ts";

const HOUR = 3_600_000;
const hour = (index: number, watts: number, outdoor: number): HeatPumpInterval =>
  ({ start_ms: index * HOUR, duration_s: 3600, energy_kwh: watts / 1000, peak_w: null, outdoor_c: outdoor });

Deno.test("the planner reads the learner's model: a start is never planned below the hour after it", () => {
  // Three runs at 2 °C. Each starts part-way through its hour, so the start hour's mean (600 W) is below
  // the hour after it (1,200 W); then 900 W, then steady at 500 W.
  const intervals: HeatPumpInterval[] = [];
  for (let run = 0; run < 3; run++) {
    const at = run * 24;
    intervals.push(hour(at, 20, 2), hour(at + 1, 600, 2), hour(at + 2, 1200, 2), hour(at + 3, 900, 2),
      hour(at + 4, 500, 2), hour(at + 5, 500, 2), hour(at + 6, 20, 2));
  }
  const model = learnHeatPumpStartup(intervals, 80 * HOUR);
  assertEquals(readHeatPumpRunBands(model), [{ band_c: 0, outdoor_c: 2, hours_w: [1200, 1200, 900, 500] }]);
  // A model that does not say where in its band it was measured takes the band's middle; a figure outside its band is held to it.
  const band = { band_c: 0, first_hour_w: 900, recovery_w: [null, null], running_w: null };
  assertEquals(readHeatPumpRunBands({ method: HEAT_PUMP_STARTUP_METHOD, bands: [band] })![0].outdoor_c, 2.5);
  assertEquals(readHeatPumpRunBands({ method: HEAT_PUMP_STARTUP_METHOD, bands: [{ ...band, outdoor_c: 7 }] })![0].outdoor_c, 5);
  // What is not a start-up model, or states nothing, is no profile at all.
  assertEquals(readHeatPumpRunBands({ ...model, method: "another_method" }), null);
  assertEquals(readHeatPumpRunBands({ method: HEAT_PUMP_STARTUP_METHOD, bands: [{ band_c: 0, first_hour_w: null, recovery_w: [null, null], running_w: null }] }), null);
  assertEquals(readHeatPumpRunBands(null), null);
});

Deno.test("a run starts after a whole idle hour; a shorter pause belongs to the run it interrupts", () => {
  const idle = heatPumpRunAfter([0, 0, 0, 0]);
  assertEquals(idle, { age_quarters: null, idle_quarters: 4 });
  const on = true, off = false;
  // Start hour, a three-quarter pause inside the run, then the hours after: 0 0 . . . 1 1 1 2 …
  assertEquals(runHours([on, on, off, off, off, on, on, on, on, on, on, on, on], idle),
    [0, 0, null, null, null, 1, 1, 1, 2, 2, 2, 2, 3]);
  // A whole idle hour ends the run: the next heating quarter is a start again.
  assertEquals(runHours([on, off, off, off, off, on], idle), [0, null, null, null, null, 0]);
  // A unit about which nothing is known is running steadily, never about to start.
  assertEquals(runHours([on, on], STEADY_RUN), [RUNNING_HOUR, RUNNING_HOUR]);
  assertEquals(advanceRun(STEADY_RUN, true), STEADY_RUN);
});

Deno.test("a quarter with no reading is unknown, never idle", () => {
  // Idle for a day, then the two newest quarters have not been uploaded yet: the next quarter is still in the start hour.
  assertEquals(runHours([true], heatPumpRunAfter([...Array(94).fill(0), null, undefined])), [0]);
  // Nothing read at all: steady running.
  assertEquals(heatPumpRunAfter(Array(96).fill(null)), STEADY_RUN);
  // 99 W is the fan; 100 W is the compressor.
  assertEquals(heatPumpRunAfter([99, 99, 99, 99]).age_quarters, null);
  assertEquals(heatPumpRunAfter([0, 0, 0, 0, 100]).age_quarters, 1);
});

const bands = [{ band_c: -5, outdoor_c: -3, hours_w: [1500, 1300, 1000, 700] }, { band_c: 5, outdoor_c: 7, hours_w: [800, null, 450, 400] }];

Deno.test("an hour's draw is a line between the bands on either side, and the nearest band's beyond them", () => {
  assertEquals(heatPumpRunDrawAt(bands, 0, -3), { watts: 1500, band_c: -5 });
  assertEquals(heatPumpRunDrawAt(bands, 0, 7), { watts: 800, band_c: 5 });
  // Half-way between where the two bands were measured: half-way between their figures.
  assertEquals(heatPumpRunDrawAt(bands, 0, 2), { watts: 1150, band_c: -5 });
  assertEquals(heatPumpRunDrawAt(bands, RUNNING_HOUR, 5), { watts: 460, band_c: 5 });
  // The warm band never showed a second hour: the only band that did stands in at every temperature.
  assertEquals(heatPumpRunDrawAt(bands, 1, 7), { watts: 1300, band_c: -5 });
  // Colder or warmer than anything measured: the end band's figure, extended no further.
  assertEquals(heatPumpRunDrawAt(bands, RUNNING_HOUR, -22), { watts: 700, band_c: -5 });
  assertEquals(heatPumpRunDrawAt(bands, 0, 19), { watts: 800, band_c: 5 });
  assertEquals(heatPumpRunDrawAt(bands, 0, null), null);
});

function heatPumpHome(run?: HeatPumpRunDraw["run"], learned = true) {
  // The room loses 30 W per °C and stores 1 kWh per °C; 10 °C outdoors, 18 °C now, 20 °C wanted.
  const s = roomHome({ gain_c_per_wh: .001, cooling_constant_per_h: .03, background_gain_c_per_h: 0, thermal_capacity_wh_per_c: 1000,
    heat_loss_w_per_c: 30, time_constant_h: 1 / .03, heating_rate_c_per_h: 1, r2: 1, sample_count: 1000, residual_std_c: 0 });
  s.schema_version = 12;
  const d = s.device_models[0];
  d.control_type = "setpoint"; d.load_type = "inverter"; d.active_power_w = 600;
  d.thermostat = { entity_id: "climate.synthetic", minimum_c: 5, maximum_c: 35, step_c: .5, current_temperature_c: 18, target_temperature_c: 18, hvac_action: "idle" };
  if (learned) d.heat_pump_run = { method: HEAT_PUMP_STARTUP_METHOD, revision: 7, bands: [{ band_c: 10, outdoor_c: 12, hours_w: [2000, 1400, 900, 500] }], ...(run ? { run } : {}) };
  s.thermal_zones![0].maximum_power_w_by_slot = s.slots.map(() => 2000);
  s.thermal_zones![0].model_source = { kind: "general", revision: "synthetic" };
  return s;
}
const heating = (s: ReturnType<typeof heatPumpHome>, result: ReturnType<typeof prepareRoomServices>) =>
  result.commands[s.device_models[0].key].map(command => command.type === "heating_schedule" && command.heating === true);

Deno.test("a heat pump's planned draw follows its runs, and the published room is the one that draw heats", () => {
  for (const run of [{ age_quarters: null, idle_quarters: 4 }, undefined]) {
    const s = heatPumpHome(run), key = s.device_models[0].key;
    const result = prepareRoomServices(s);
    const on = heating(s, result), hours = runHours(on, run ?? STEADY_RUN);
    const draw = [2000, 1400, 900, 500];
    let temperature = 18;
    on.forEach((heats, i) => {
      // Every heating quarter draws what its place in the published programme's runs implies …
      const watts = heats ? draw[hours[i]!] : 0;
      assertEquals(result.power[key][i], watts, `quarter ${i}`);
      assertEquals(result.room_power.synthetic_room[i], watts);
      // … and the published temperature is the room heated by exactly that.
      const equilibrium = 10 + .001 * watts / .03;
      temperature = equilibrium + (temperature - equilibrium) * Math.exp(-.03 * .25);
      assertAlmostEquals(result.temperature.synthetic_room[i]!, temperature, 1e-6);
    });
    assert(on.some(Boolean), "an 18 °C room wanted at 20 °C is heated");
    // The idle unit's first heating quarter is a start; the unit nothing is known about runs steadily.
    assertEquals(result.power[key][on.indexOf(true)], run ? 2000 : 500);
    // The plan records which hour of the run each quarter's draw came from.
    const sources = result.heating_model_use!.synthetic_room.electrical[key];
    for (const [i, heats] of on.entries()) {
      if (!heats) continue;
      const used = sources.find(span => span.from <= i && i <= span.through)!.source;
      assertEquals(used, { kind: "heat_pump_run", hour: hours[i]!, band_c: 10, revision: 7 });
    }
  }
});

Deno.test("an idle heat pump is planned to heat for less time than its steady draw alone would need", () => {
  const followed = heatPumpHome({ age_quarters: null, idle_quarters: 4 }), flat = heatPumpHome(undefined, false);
  flat.device_models[0].active_power_w = 500;
  const quarters = (s: ReturnType<typeof heatPumpHome>) => heating(s, prepareRoomServices(s)).filter(Boolean).length;
  assert(quarters(followed) < quarters(flat), "a start delivers its heat sooner");
});

Deno.test("a heat pump with no learned run is planned exactly as before", () => {
  const s = heatPumpHome(undefined, false), key = s.device_models[0].key;
  const result = prepareRoomServices(s);
  heating(s, result).forEach((heats, i) => assertEquals(result.power[key][i], heats ? 600 : 0));
  assert(result.heating_model_use!.synthetic_room.electrical[key].every(span => span.source.kind === "running_power"));
});

Deno.test("a recovering unit is never planned below its steady draw, and a missing steady figure falls back to the measured one", () => {
  const s = heatPumpHome();
  s.device_models[0].heat_pump_run!.bands = [{ band_c: 10, outdoor_c: 12, hours_w: [2000, 300, null, null] }];
  const heater = roomHeater(s.device_models[0])!;
  assertEquals(roomHeaterRunDraw(heater, 10, 0).watts, 2000);
  // 300 W in the second hour is below the 600 W the unit is measured to run at: 600 W.
  assertEquals(roomHeaterRunDraw(heater, 10, 1), { watts: 600, weather: null });
  assertEquals(roomHeaterRunDraw(heater, 10, RUNNING_HOUR), { watts: 600, weather: null });
  // A malformed captured profile is no profile: the unit is planned as before.
  s.device_models[0].heat_pump_run = { method: HEAT_PUMP_STARTUP_METHOD, revision: 7, bands: [] };
  assertEquals(roomHeaterRunDraw(roomHeater(s.device_models[0])!, 10, 0), { watts: 600, weather: null });
});

Deno.test("the figures the Model tab shows are the ones the planner draws", () => {
  const s = heatPumpHome();
  const shown = [{ band_c: -5, outdoor_c: -3, hours_w: [1500, 1300, 1000, 700] }, { band_c: 5, outdoor_c: 7, hours_w: [800, null, 300, 400] },
    { band_c: 15, outdoor_c: 16, hours_w: [500, 450, null, null] }];
  s.device_models[0].heat_pump_run!.bands = shown;
  const heater = roomHeater(s.device_models[0])!;
  for (const outdoor of [-8, -3, 2, 7, 11.5, 16, 21]) {
    const planned = plannedRunHoursW(shown, outdoor);
    planned.forEach((watts, hour) => assertEquals(watts, roomHeaterRunDraw(heater, outdoor, hour).watts, `${outdoor} °C, hour ${hour}`));
  }
  // At a band's own temperature: its figures, a missing hour from the line between its neighbours,
  // and a recovery hour below steady running planned at steady running.
  assertEquals(plannedRunHoursW(shown, 7), [800, (1300 * 9 + 450 * 10) / 19, 400, 400]);
  // With no steady figure anywhere the last column is empty: the unit's measured running power is used.
  assertEquals(plannedRunHoursW([{ band_c: 0, outdoor_c: 2, hours_w: [900, null, null, null] }], 0), [900, null, null, null]);
});

Deno.test("a second search that cannot be made keeps the first programme, carried through the room at the draws its runs imply", () => {
  const s = heatPumpHome({ age_quarters: null, idle_quarters: 4 }), zone = s.thermal_zones![0];
  const heaters = [roomHeater(s.device_models[0])!], outdoor = s.slots.map(() => 10);
  const step = (hours: number) => ({ decay: Math.exp(-.03 * hours), offset_c: 10 * (1 - Math.exp(-.03 * hours)), stored_heat_release: 0,
    gain_c_per_w: .001 / .03 * (1 - Math.exp(-.03 * hours)), stored_heat_gain_c_per_w: 0, carry: 0 });
  const quarters = Array.from({ length: 6 }, () => ({ hours: .25, steps: 15, step: step(.25 / 15), transition: step(.25), required_c: 20, maximum_c: 25,
    maximum_w: 2000, relay_w: [500], fixed_relays: [null], fixed_targets_c: [], import_sek_per_kwh: 1, export_sek_per_kwh: 0, surplus_w: 0 }));
  const relays_on = [[true], [true], [false], [true], [true], [true]];
  const first = { power_w: [], thermostat_w: [], targets_c: [], relays_on, temperature_c: [], shortfall_c: [] };
  const result = followRunDraws(zone, { quarters, heaters, outdoor }, first, () => { throw new Error("No native room command fits the configured electrical headroom"); });
  assertEquals(result.plan.relays_on, relays_on);
  // Start hour for four quarters of the run, pause included, then the hour after.
  assertEquals(result.plan.power_w, [2000, 2000, 0, 2000, 1400, 1400]);
  assertEquals(result.quarters.map(quarter => quarter.relay_w[0]), [2000, 2000, 2000, 2000, 1400, 1400]);
  let temperature = 18;
  result.plan.power_w.forEach((watts, i) => {
    const equilibrium = 10 + .001 * watts / .03;
    temperature = equilibrium + (temperature - equilibrium) * Math.exp(-.03 * .25);
    assertAlmostEquals(result.plan.temperature_c[i], temperature, 1e-9);
    assertAlmostEquals(result.plan.shortfall_c[i], Math.max(0, 20 - temperature), 1e-9);
  });
  // An idle quarter carries what it would draw if it were turned on.
  assertEquals(programmeDraws(heaters, outdoor, [[false], [false]]).map(draws => draws[0].watts), [2000, 2000]);
});

Deno.test('run-following room control recompiles goals and prices floor-driven heat with its actual latches', async()=>{
  const {planRoomHeating}=await import('./room-heating-schedule.ts');
  const s=heatPumpHome({age_quarters:null,idle_quarters:4}),zone=s.thermal_zones![0];
  zone.start_temperature_c=17;
  s.room_targets={members:{[zone.key]:zone.device_keys},slots:s.slots.map(()=>({[zone.key]:{mode:'low-temp',target_c:18}}))};
  const compiled=compileRoomSchedule(s,zone,s.device_models,[],s.slots.map(()=>2500),s.slots.map(()=>0),undefined,{commands:{},power:{},room_power:{},temperature:{},unplanned_temperature:{},unplanned_power:{},warnings:[]});
  assertEquals(compiled.quarters[0].room_floor_maximum_w,2000,'floor admission includes learned startup draw, not only steady draw');
  const heaters=[roomHeater(s.device_models[0])!],outdoor=Array(8).fill(10);
  const step=(hours:number)=>({decay:Math.exp(-.03*hours),offset_c:10*(1-Math.exp(-.03*hours)),stored_heat_release:0,
    gain_c_per_w:.001/.03*(1-Math.exp(-.03*hours)),stored_heat_gain_c_per_w:0,carry:0});
  const opportunities=[false,true,true,false,true,true,true,true];
  const quarters=opportunities.map(on=>({hours:.25,steps:15,step:step(.25/15),transition:step(.25),required_c:18,maximum_c:25,
    room_floor_c:18,room_floor_maximum_w:2500,room_target:{preferred_c:18,fixed_c:null,fixed_switches:[]},
    maximum_w:2500,relay_w:[500],fixed_relays:[on],fixed_targets_c:[],import_sek_per_kwh:1,export_sek_per_kwh:0,surplus_w:0}));
  const interval_heaters=[{kind:'inverter' as const}],interval_initial_heating=[false];
  const first=planRoomHeating(17,[],quarters,0,undefined,interval_heaters,interval_initial_heating);
  assertEquals(first.relays_on[0],[false]); assertEquals(first.interval_heating![0],[true]);
  const result=followRunDraws(zone,{quarters,heaters,outdoor,interval_heaters,interval_initial_heating},first,q=>planRoomHeating(17,[],q,0,undefined,interval_heaters,interval_initial_heating));
  assertEquals(result.plan.relays_on,first.relays_on);
  assert(result.plan.interval_power_w![0][0]>0);
  assert(result.plan.room_targets_c!.some((goal,i)=>goal!==first.room_targets_c![i]),'changed draw needs newly compiled control goals');
  const ownDraws=programmeDraws(heaters,outdoor,result.plan.interval_heating!);
  assertEquals(result.quarters.map(q=>q.relay_w),ownDraws.map(row=>row.map(draw=>draw.watts)));
  let temperature=17,on=false;
  for(let i=0;i<quarters.length;i++) {
    const q=result.quarters[i],target=opportunities[i]?result.plan.room_targets_c![i]:18;
    let energy=0;
    for(let k=0;k<15;k++) {
      on=temperature<target+(on?.25:0); const watts=on?q.relay_w[0]:0;
      energy+=watts/60; temperature=q.step.decay*temperature+q.step.offset_c+q.step.gain_c_per_w*watts;
    }
    assertAlmostEquals(result.plan.temperature_c[i],temperature,1e-9);
    assertAlmostEquals(result.plan.interval_power_w![i][0],energy/.25,1e-9);
  }
});

Deno.test('a compiled mixed room admits learned startup floor heat above its initial steady draw',()=>{
  const s=heatPumpHome({age_quarters:null,idle_quarters:4}),zone=s.thermal_zones![0];
  zone.start_temperature_c=17;
  const pump=s.device_models[0];
  const relay={...pump,key:'synthetic_auxiliary',name:'Synthetic auxiliary',control_type:'switch_schedule' as const,
    load_type:'fixed_full_load' as const,active_power_w:100,heat_pump_run:undefined,thermostat:undefined,relay_on:false};
  s.device_models.push(relay);zone.device_keys.push(relay.key);zone.maximum_power_w_by_slot.fill(0);
  s.room_targets={members:{[zone.key]:zone.device_keys},slots:s.slots.map(()=>({[zone.key]:{mode:'low-temp',target_c:18}}))};
  const found=prepareRoomServices(s,[],s.slots.map(()=>5000));
  assertEquals(found.commands[pump.key][0],{type:'heating_schedule',heating:false});
  assertEquals(found.commands[relay.key][0],{type:'switch_schedule',on_seconds:0});
  assertAlmostEquals(found.power[pump.key][0],2000,1e-9);
  assertAlmostEquals(found.power[relay.key][0],100,1e-9);
  assertEquals(found.control_targets![zone.key][0],18);
});
