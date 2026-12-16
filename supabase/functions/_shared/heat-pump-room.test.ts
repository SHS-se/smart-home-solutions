// Every unit, room and reading below is SYNTHETIC; none is a measured household.
import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { roomHome } from "../../../tests/planner-contracts/synthetic.ts";
import { HEAT_PUMP_STARTUP_METHOD } from "./planner/heat-pump-draw.ts";
import { HEAT_PUMP_START_KWH, planHeatPumpRoom, type HeatPumpRoomQuarter } from "./planner/heat-pump-room.ts";
import { HEAT_PUMP_DRAW_METHOD, heatPumpDrawMaxW, heatPumpDrawW, isHeatPumpDrawResponse, type HeatPumpDrawResponse } from "./planner/models/room/heat-pump-draw.ts";
import { DRAW_MIN_HOURS, fitHeatPumpDraw } from "./room-rest-model/heat-pump-draw.ts";
import { prepareRoomServices } from "./rules-room-services.ts";

// 900 W with the room at 18 °C and 5 °C outdoors; 150 W less per °C warmer room, 20 W less per °C milder.
const response: HeatPumpDrawResponse = { method: HEAT_PUMP_DRAW_METHOD, w: 900, reference_room_c: 18, reference_outdoor_c: 5,
  w_per_room_c: -150, w_per_outdoor_c: -20, room_range_c: [17, 22], outdoor_range_c: [-5, 10], hours: 500, error_w: 60 };

Deno.test("a heat pump's draw falls as the room warms, and is held at the ends of what was measured", () => {
  assertEquals(heatPumpDrawW(response, 18, 5), 900);
  assertEquals(heatPumpDrawW(response, 20, 5), 600);
  assertEquals(heatPumpDrawW(response, 18, 0), 1000);
  // Warmer or colder than anything measured: the nearer end's figure.
  assertEquals(heatPumpDrawW(response, 25, 5), heatPumpDrawW(response, 22, 5));
  assertEquals(heatPumpDrawW(response, 18, -20), heatPumpDrawW(response, 18, -5));
  // An unknown outdoor temperature is taken at the cold end, where the unit draws most.
  assertEquals(heatPumpDrawW(response, 18, null), heatPumpDrawW(response, 18, -5));
  assertEquals(heatPumpDrawMaxW(response), heatPumpDrawW(response, 17, -5));
  // Never below zero.
  assertEquals(heatPumpDrawW({ ...response, w_per_room_c: -1000 }, 22, 10), 0);
});

Deno.test("a stored draw that is malformed, or does not fall as the room warms, is none", () => {
  assert(isHeatPumpDrawResponse(response));
  for (const broken of [null, {}, { ...response, method: "another" }, { ...response, w_per_room_c: 10 }, { ...response, w_per_outdoor_c: 5 },
    { ...response, room_range_c: [22, 17] }, { ...response, w: Number.NaN }, { ...response, w: 0 }]) {
    assert(!isHeatPumpDrawResponse(broken), JSON.stringify(broken));
  }
});

// A room that loses 30 W per °C to 5 °C outdoors and stores 1 kWh per °C: an exact quarter step.
const k = .03, gainPerW = .001 / k;
const quarter = (required_c: number, price: number, extra: Partial<HeatPumpRoomQuarter> = {}): HeatPumpRoomQuarter => ({
  hours: .25, decay: Math.exp(-k * .25), offset_c: 5 * (1 - Math.exp(-k * .25)), gain_c_per_w: gainPerW * (1 - Math.exp(-k * .25)),
  outdoor_c: 5, required_c, maximum_w: 5000, fixed: null, import_sek_per_kwh: price, export_sek_per_kwh: 0, surplus_w: 0, ...extra });
// Two days: Comfort 21 °C from 06:00 to 10:00 and from 15:00 to 21:00, otherwise a setback of 17 °C.
const day = (price: (i: number) => number) => Array.from({ length: 192 }, (_, i) => {
  const q = i % 96, comfort = (q >= 24 && q < 40) || (q >= 60 && q < 84);
  return quarter(comfort ? 21 : 17, price(i));
});
const steps = (plan: { heating: boolean[] }, before: boolean) =>
  plan.heating.reduce((sum, on, i) => sum + (on && !(i ? plan.heating[i - 1] : before) ? 1 : 0), 0);

// A unit strong enough for the room: it settles at 22.5 °C with 5 °C outdoors.
const strong: HeatPumpDrawResponse = { ...response, w: 1200 };

Deno.test("comfort is met first, the room cools in the setbacks, and a start counts as its stated electricity", () => {
  // Quarter-hourly prices that wobble: with starts free, the unit chases every cheap quarter.
  const quarters = day(i => 2 + (i % 2 ? .4 : 0));
  const free = planHeatPumpRoom(19, false, quarters, strong, 0);
  const counted = planHeatPumpRoom(19, false, quarters, strong, .75);
  for (const plan of [free, counted]) assertEquals(plan.shortfall_c.filter(s => s > 1e-6).length, 0, "every Comfort quarter is met");
  // With a start counted the unit stands idle for hours between the evening and the next morning, and the room cools.
  const night = counted.heating.slice(84, 96 + 24), idle = night.indexOf(false), resumes = night.indexOf(true, idle);
  assert(idle >= 0 && resumes - idle >= 16, `idle from quarter ${84 + idle} to ${84 + resumes}`);
  assert(counted.temperature_c[84 + resumes - 1] < counted.temperature_c[83] - .5);
  assertEquals(counted.starts, steps(counted, false));
  assert(counted.starts <= free.starts, `${counted.starts} starts with a start counted, ${free.starts} without`);
  // One run for each Comfort period at most.
  assert(counted.starts <= 4, `${counted.starts} starts`);
  // The plan's electricity never includes the start figure.
  const cost = (plan: typeof counted) => plan.power_w.reduce((sum, w, i) => sum + w * quarters[i].hours / 1000 * quarters[i].import_sek_per_kwh, 0);
  assert(cost(counted) + counted.starts * .75 * 2.4 >= cost(free) - 1e-9);
});

Deno.test("at the stated figure the unit stops for a setback that saves more than a start, and runs on through one that does not", () => {
  // Cooling through this room's short nights saves less than a start counts as: one run, dearer by less than a second start.
  const short = day(() => 2), through = planHeatPumpRoom(19, false, short, strong), paused = planHeatPumpRoom(19, false, short, strong, .75);
  const cost = (plan: typeof through) => plan.power_w.reduce((sum, w) => sum + w * .25 / 1000 * 2, 0);
  assertEquals([through.starts, paused.starts], [1, 2]);
  assert(cost(through) > cost(paused) && cost(through) - cost(paused) < HEAT_PUMP_START_KWH * 2);
  // With Comfort in the evening only, the long setback saves more than that: the unit stops and the room cools in it.
  const long = Array.from({ length: 192 }, (_, i) => quarter(i % 96 >= 60 && i % 96 < 84 ? 21 : 17, 2));
  const evening = planHeatPumpRoom(21, true, long, strong);
  assertEquals(evening.shortfall_c.filter(s => s > 1e-6).length, 0);
  const stopped = evening.heating.indexOf(false, 84), resumed = evening.heating.indexOf(true, stopped);
  assert(stopped >= 84 && resumed - stopped >= 16, `idle from quarter ${stopped} to ${resumed}`);
  assert(evening.temperature_c[resumed - 1] < evening.temperature_c[83] - .5);
});

Deno.test("each quarter's draw follows the room's planned temperature, and the published room is the one that draw heats", () => {
  const quarters = day(() => 2);
  const plan = planHeatPumpRoom(19, true, quarters, response);
  let temperature = 19;
  plan.heating.forEach((on, i) => {
    const draw = heatPumpDrawW(response, temperature, 5);
    assertAlmostEquals(plan.draw_w[i], draw, 1e-9);
    assertAlmostEquals(plan.power_w[i], on ? draw : 0, 1e-9);
    temperature = quarters[i].decay * temperature + quarters[i].offset_c + quarters[i].gain_c_per_w * plan.power_w[i];
    assertAlmostEquals(plan.temperature_c[i], temperature, 1e-9);
  });
});

Deno.test("retained instructions, the summer lockout and the unit's state at capture are respected", () => {
  const quarters = day(() => 2);
  quarters[0] = { ...quarters[0], fixed: true };
  quarters[1] = { ...quarters[1], fixed: false };
  for (let i = 30; i < 34; i++) quarters[i] = { ...quarters[i], maximum_w: 0 };
  const plan = planHeatPumpRoom(19, false, quarters, response);
  assertEquals(plan.heating[0], true);
  assertEquals(plan.heating[1], false);
  assert(plan.heating.slice(30, 34).every(on => !on), "no heat where the room may draw nothing");
  // A unit heating at capture is not charged a start for carrying on.
  const running = planHeatPumpRoom(21, true, [quarter(21, 2), quarter(21, 2)], response);
  assertEquals(running.heating, [true, true]);
  assertEquals(running.starts, 0);
});

// Two days of a run every afternoon: the room starts cold and the unit draws less as it warms.
function syntheticHours(perRoom: number) {
  const n = 24 * 40, room = new Float64Array(n), outdoor = new Float64Array(n), kw = new Float64Array(n).fill(0.02);
  let temperature = 17;
  for (let t = 0; t < n; t++) {
    outdoor[t] = 3 + 4 * Math.sin(t / 37);
    const running = t % 24 >= 12 && t % 24 < 20;
    if (running) kw[t] = Math.max(.15, (800 + perRoom * (temperature - 19) - 20 * (outdoor[t] - 3)) / 1000);
    temperature = running ? Math.min(22, temperature + .7) : Math.max(17, temperature - .4);
    room[t] = temperature;
  }
  return { room_c: room, outdoor_c: outdoor, heater_kw: kw };
}

Deno.test("the draw line is learned from the middle of the unit's runs", () => {
  const learned = fitHeatPumpDraw(syntheticHours(-120))!;
  assertEquals(learned.method, HEAT_PUMP_DRAW_METHOD);
  assertAlmostEquals(learned.w_per_room_c, -120, 1);
  assertAlmostEquals(learned.w_per_outdoor_c, -20, 1);
  assert(isHeatPumpDrawResponse(learned));
  // Only hours with the unit running in the hour before and after: six of each eight-hour run.
  assertEquals(learned.hours, 40 * 6);
});

Deno.test("no line is stored where the draw does not fall as the room warms, or there is too little to draw it through", () => {
  assertEquals(fitHeatPumpDraw(syntheticHours(50)), null);
  const short = syntheticHours(-120), cut = 24 * Math.ceil(DRAW_MIN_HOURS / 6 - 1);
  assertEquals(fitHeatPumpDraw({ room_c: short.room_c.slice(0, cut), outdoor_c: short.outdoor_c.slice(0, cut), heater_kw: short.heater_kw.slice(0, cut) }), null);
});

function heatPumpRoom(draw: HeatPumpDrawResponse | undefined) {
  const s = roomHome({ gain_c_per_wh: .001, cooling_constant_per_h: .03, background_gain_c_per_h: 0, thermal_capacity_wh_per_c: 1000,
    heat_loss_w_per_c: 30, time_constant_h: 1 / .03, heating_rate_c_per_h: 1, r2: 1, sample_count: 1000, residual_std_c: 0 });
  s.schema_version = 12;
  s.outdoor_temperature_c = s.slots.map(() => 5);
  const d = s.device_models[0];
  d.control_type = "setpoint"; d.load_type = "inverter"; d.active_power_w = 600;
  d.thermostat = { entity_id: "climate.synthetic", minimum_c: 5, maximum_c: 35, step_c: .5, current_temperature_c: 18, target_temperature_c: 18, hvac_action: "idle" };
  d.heat_pump_run = { method: HEAT_PUMP_STARTUP_METHOD, revision: 7, bands: [{ band_c: 5, outdoor_c: 6, hours_w: [2000, 1400, 900, 500] }],
    run: { age_quarters: null, idle_quarters: 4 } };
  const zone = s.thermal_zones![0];
  // Comfort 21 °C for the first eight hours from 21 °C now, a setback after, and a ceiling the unit will pass.
  zone.start_temperature_c = 21;
  zone.comfort_min_c = s.slots.map((_, i) => i < 32 ? 21 : 17);
  zone.target_c = zone.comfort_min_c;
  zone.comfort_max_c = s.slots.map(() => 21.5);
  zone.maximum_power_w_by_slot = s.slots.map(() => 500);
  zone.model_source = { kind: "general", revision: "synthetic" };
  if (draw) zone.heat_pump_draw = draw;
  return s;
}

Deno.test("a heat pump room with a learned draw is planned from it, and the Comfort ceiling does not stop it", () => {
  const s = heatPumpRoom({ ...response, w: 1100 }), key = s.device_models[0].key;
  const result = prepareRoomServices(s);
  const on = result.commands[key].map(command => command.type === "heating_schedule" && command.heating === true);
  assert(on.some(Boolean));
  // Draws above the room's stored power ceiling are admitted, up to the most the line draws.
  assert(Math.max(...result.power[key]) > 500);
  // Each heating quarter draws what the line gives at the planned room temperature, and the room passes the ceiling.
  assert(Math.max(...result.temperature.synthetic_room.map(t => t!)) > 21.5);
  let temperature = 21;
  on.forEach((heats, i) => {
    const draw = heats ? heatPumpDrawW({ ...response, w: 1100 }, temperature, 5) : 0;
    assertAlmostEquals(result.power[key][i], draw, 1e-6);
    const equilibrium = 5 + .001 * draw / .03;
    temperature = equilibrium + (temperature - equilibrium) * Math.exp(-.03 * .25);
    assertAlmostEquals(result.temperature.synthetic_room[i]!, temperature, 1e-6);
  });
  assert(result.heating_model_use!.synthetic_room.electrical[key].every(span => span.source.kind === "heat_pump_response"));
  // Above the ceiling is not a missed comfort quarter for a heat pump at its own setting.
  assert(!result.warnings.some(warning => warning.code === "comfort_shortfall" && warning.scope === "synthetic_room"));
});

Deno.test("a heat pump room without a learned draw is planned exactly as before", () => {
  const without = prepareRoomServices(heatPumpRoom(undefined));
  const malformed = prepareRoomServices(heatPumpRoom({ ...response, w_per_room_c: 5 }));
  assertEquals(malformed.power, without.power);
  assert(without.heating_model_use!.synthetic_room.electrical.synthetic_relay.every(span => span.source.kind !== "heat_pump_response"));
});

Deno.test("heat-pump runs reproduce floor starts and ramping draw without a room-goal cutoff", () => {
  const quarters = day(i => i % 96 < 16 ? .1 : 3).map(q => ({...q, room_floor_c:q.required_c, room_floor_maximum_w:5000}));
  const plan = planHeatPumpRoom(16.8, false, quarters, strong);
  assertEquals(plan.room_targets_c, quarters.map(q => q.room_floor_c));
  let temperature = 16.8, before = false, starts = 0;
  for (let i=0;i<quarters.length;i++) {
    const q=quarters[i], draw=heatPumpDrawW(strong,temperature,q.outdoor_c);
    const floor=q.room_floor_c;
    assertAlmostEquals(plan.draw_w[i],draw,1e-9);
    const decay=Math.pow(q.decay,1/15),share=(1-decay)/(1-q.decay);
    let powered=0;
    for(let k=0;k<15;k++) {
      const on=plan.heating[i]||temperature<floor+(before?.25:0);
      if(on&&!before) starts++;
      powered+=Number(on); before=on;
      temperature=decay*temperature+share*(q.offset_c+q.gain_c_per_w*(on?draw:0));
    }
    assertAlmostEquals(plan.temperature_c[i],temperature,1e-9);
    assertAlmostEquals(plan.power_w[i],draw*powered/15,1e-9);
  }
  assertEquals(plan.starts,starts);
});

Deno.test("retained inverter Heat ignores an old finite goal and publishes the room floor", () => {
  // Synthetic warm room with a retained goal it has already exceeded.
  for (const draw of [strong, undefined]) {
    const s = heatPumpRoom(draw), zone = s.thermal_zones![0], key = s.device_models[0].key;
    zone.start_temperature_c = 23;
    zone.target_c = s.slots.map(() => 18);
    zone.comfort_min_c = [...zone.target_c];
    zone.comfort_max_c = s.slots.map(() => 25);
    s.room_targets = {members:{[zone.key]:[key]},slots:s.slots.map(() => ({[zone.key]:{mode:'low-temp',target_c:18}}))};
    const retained = s.slots.map(() => ({device_commands:{[key]:{type:'heating_schedule' as const,heating:true}},
      room_control_targets:{[zone.key]:18}}));
    const result = prepareRoomServices(s, retained);
    assert(result.commands[key].every(c => c.type === 'heating_schedule' && c.heating));
    assert(result.power[key].every(watts => watts > 0));
    assertEquals(result.control_targets![zone.key], zone.target_c);
    if (draw) assertAlmostEquals(result.power[key][0], heatPumpDrawW(draw,23,5), 1e-9);
  }
});
