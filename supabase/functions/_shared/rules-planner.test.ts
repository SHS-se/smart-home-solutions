import { syntheticIdentityConversion } from './planner/battery-physics.fixture.ts';
import { assert, assertAlmostEquals, assertEquals, assertThrows } from "@std/assert";
import { dispatchedEvSnapshot } from "../../../scripts/generate-ha-plan-fixture.ts";
import type { OptimisationSnapshot, PlannedSlot } from "./planner/planning-contracts.ts";
import { generateRulesPlan, prepareRulesPlanningInput } from "./rules-planner.ts";
import { resolveRulePolicy } from "./planner-wasm/rule-policy.ts";
import { actionablePlanningWarnings, planningWarning } from "./planner/planning-warnings.ts";

function snapshot(): OptimisationSnapshot {
  const s = dispatchedEvSnapshot();
  const start = Date.parse(s.slots[0].start);
  s.captured_at = new Date(start).toISOString();
  s.slots = s.slots.slice(0, 8).map(slot => ({ ...slot, pv_forecast_w: 0 }));
  s.comfort = { ev: { target_km: 300 } };
  return s;
}
function prepare(s: OptimisationSnapshot, reference: {plan_id:string;slots:PlannedSlot[]} | null = null, now = s.captured_at,
  evReplacementSekPerKwh?: number) {
  return prepareRulesPlanningInput({ snapshot: s, now, price_archive: [], resolved_price_outlook: {
    shaped: true, observed_days: 1, effective_days: 1, level_sek_per_kwh: 1.5,
    ...(evReplacementSekPerKwh !== undefined ? { ev_replacement_sek_per_kwh: evReplacementSekPerKwh } : {}),
    shadow_import_sek_per_kwh: s.slots.map(slot => slot.import_price_sek_per_kwh!),
  } }, reference, resolveRulePolicy());
}
Deno.test("rules preparation preserves absent equipment and disconnected EV state", () => {
  const s = snapshot();
  s.ev_battery!.connected = false;
  const p = prepare(s).problem;
  assertEquals(p.ev_battery_supply_allowed, false);
  assertEquals(p.battery, null);
  assertEquals(p.pool_store, null);
  assert(p.car);
  assert(p.slots.some(slot => slot.ev_available), "a disconnected cable must not erase future charging opportunities");
  assertEquals(p.initial.ev_kwh, s.ev_battery!.soc * s.ev_battery!.capacity_kwh);
});
Deno.test("rules preparation counts a supplied passive device exactly once and never mutates input", () => {
  const s = snapshot();
  s.device_models.push({ key: "fridge", name: "Fridge", statistic_id: "fridge", category: "other", suggested_load_type: "duty_cycle",
    load_type: "duty_cycle", planning_role: "controllable", control_type: "permit_inhibit", active_power_w: 300,
    profile_sample_count: 12, forecast_w_by_slot: s.slots.map(() => 120) });
  const before = JSON.stringify(s);
  const prepared = prepare(s);
  assertEquals(prepared.problem.slots[0].base_w, s.slots[0].base_load_forecast_w + 120);
  assertEquals(prepared.passive_w.fridge[0], 120);
  assertEquals(JSON.stringify(s), before);
});
Deno.test("rules preparation requires supplied price outlook and explicit EV model facts", () => {
  const s = snapshot();
  assertThrows(() => prepareRulesPlanningInput({ snapshot: s, now: s.captured_at, price_archive: [] }, null, resolveRulePolicy()), Error, "already resolved");
  s.ev_battery!.kwh_per_km = null;
  const prepared=prepare(s);
  assertEquals(prepared.problem.car,null);
  assert(prepared.snapshot.planning_warnings!.some(w=>w.code==="ev_service_evidence"));
});
Deno.test("rules native solve materializes missing devices and exact physical balance", () => {
  const result = generateRulesPlan(prepare(snapshot()));
  assertEquals(result.plan.battery, null);
  assertEquals(result.plan.pool, null);
  for (const slot of result.plan.plans.priority.slots) {
    assertEquals(slot.rule_points?.pool_shortfall, undefined, "an absent pool has no comfort account");
    assertAlmostEquals(slot.pv_w + slot.grid_import_w + slot.battery_discharge_w,
      slot.load_w + slot.battery_charge_w + slot.grid_export_w + slot.curtailed_w, 1e-8);
    assertEquals(slot.ev_target_current_a, slot.ev_w / 230 / 3);
  }
  assertEquals(result.plan.plans.cost.label, "Rule-based plan (same selected schedule)");
});
Deno.test("rules plan publishes the points each deduction took, on the selected schedule only", () => {
  const s = snapshot();
  s.slots = s.slots.map((slot, i) => ({ ...slot, import_price_sek_per_kwh: i < 2 ? 0.4 : 1.5 }));
  const prepared = prepare(s, null, s.captured_at, 0.9);
  const { plans } = generateRulesPlan(prepared).plan;
  // The planner is sent the deduction rules only: a cheap quarter is on the bill, not a reward.
  const sent = new Set<string>(prepared.problem.rules.map(rule => rule.key));
  assert(!sent.has("cheapest_buy") && !sent.has("cheap_buy") && sent.has("car_floor"));
  assert(plans.priority.slots.every(slot => slot.rule_points && Object.keys(slot.rule_points).every(key => sent.has(key))));
  // The car still charges in the two cheap quarters, because the bill is in the score.
  const charged = plans.priority.slots.flatMap((slot, i) => slot.ev_w > 0 ? [i] : []);
  assertEquals(charged.filter(i => i < 2), [0, 1]);
  assert(plans.baseline.slots.every(slot => slot.rule_points === undefined));
  // The current forecast supplies the common median. The EV uses only its historical replacement value.
  assertEquals(prepared.problem.end_credit.reference_sek_per_kwh, 1.5);
  assertEquals(prepared.problem.end_credit.ev?.tiers, [{up_to: prepared.problem.car_policy!.limit_kwh, sek_per_kwh: 0.9}]);
  assertEquals(prepared.problem.end_credit.battery, null);
  assertEquals(prepare(s).problem.end_credit.ev, null);
});
Deno.test("historical EV value uses sunny surplus before a dearer published grid opportunity", () => {
  const s = dispatchedEvSnapshot();
  s.ev_battery!.soc = 0.7;
  s.ev_battery!.plugged_in_at = s.captured_at;
  s.slots = s.slots.map((slot, index) => ({
    ...slot, base_load_forecast_w: 600, pv_forecast_w: index >= 24 && index < 40 ? 12_000 : 0,
    import_price_sek_per_kwh: index < 16 ? 0.71 : 4.5, export_price_sek_per_kwh: 0.12,
  }));
  const slots = generateRulesPlan(prepare(s, null, s.captured_at, 0.84)).plan.plans.priority.slots;
  assert(slots.slice(0, 24).every(slot => slot.ev_w === 0));
  assert(slots.slice(24, 40).some(slot => slot.ev_w > 0));
  assert(slots.at(-1)!.ev_soc > 0.78);
});
Deno.test("rules partial-quarter commitment locks five exact intervals without a fabricated suffix", () => {
  const s = snapshot();
  const first = generateRulesPlan(prepare(s)).plan;
  const now = new Date(Date.parse(s.captured_at) + 7 * 60_000).toISOString();
  s.captured_at = now;
  const prepared = prepare(s, { plan_id: first.plan_id, slots: first.plans.priority.slots }, now);
  assertEquals(prepared.problem.accepted?.length, 5);
  assertEquals(prepared.problem.slots[0].hours, .25);
  assertEquals(prepared.problem.slots[0].start_seconds, -420);
  const replanned = generateRulesPlan(prepared).plan;
  assertAlmostEquals(replanned.plans.priority.slots[0].duration_hours!, 8 / 60, 1e-10);
  for (let i = 0; i < 5; i++) {
    assertEquals(replanned.plans.priority.slots[i].ev_target_current_a, first.plans.priority.slots[i].ev_target_current_a);
    assertEquals(replanned.plans.priority.slots[i].device_commands, first.plans.priority.slots[i].device_commands);
  }
  const partial=prepare(s,{plan_id:first.plan_id,slots:first.plans.priority.slots.slice(0,4)},now);
  assertEquals(partial.problem.accepted?.length,4);
  assertEquals(generateRulesPlan(partial).plan.status,"ready");
});
// User requirement, 23 September 2026: a device's mode decides who writes its
// requests, never what the household is planned to do. Home Assistant refuses a
// plan whose execution schedule differs from the displayed one.
Deno.test("the execution plan is the displayed schedule whatever each device's mode", () => {
  const s = snapshot();
  s.schema_version = 9;
  s.capabilities.battery = true;
  s.value_settings = {battery_degradation_sek_per_kwh:.05,vehicle_fallback_sek_per_km:null};
  s.battery = { capacity_kwh: 10, soc: .5, min_soc: .1, max_soc: .9, charge_max_w: 3000, discharge_max_w: 3000, charge_efficiency: .95, discharge_efficiency: .95 , conversion: syntheticIdentityConversion()};
  s.operating_scope = { modes: { $battery: "controlling", $pool: "monitoring", $ev: "control_verification" }, device_owners: {}, external_demands: {} };
  s.device_models = [{ key: "ev", name: "EV", statistic_id: "ev", category: "ev_charging", suggested_load_type: "variable_full_load",
    load_type: "variable_full_load", planning_role: "controllable", control_type: "variable_power", active_power_w: 11040,
    profile_sample_count: 12, forecast_w_by_slot: s.slots.map(() => 200) }];
  s.operating_scope.device_owners.ev = "$ev";
  s.operating_scope.external_demands.ev = { forecast_w_by_slot: s.slots.map(() => 200), recent_observation: null };
  s.battery_execution_feedback = { generation: 1, source_receipt: 0, previous_contract_id: null, scope_revision: "scope1", objectives: [] };
  s.ev_battery!.soc = .1;
  const prepared = prepare(s);
  assertEquals(prepared.problem.ev_battery_supply_allowed, false);
  const previous = generateRulesPlan(prepared).plan;
  const commitment = previous.plans.priority.slots.map(slot => ({ ...slot, ev_target_current_a: 16, ev_min_current_a: 0, ev_max_current_a: 16,
    device_commands: { ...slot.device_commands, ev: {type: "variable_power" as const, value: 16, unit: "A" as const} } }));
  const plan = generateRulesPlan(prepare(s, {plan_id: previous.plan_id, slots: commitment})).plan;
  assertEquals(plan.battery_supply_scope, { kind: "selected", include_base: true, planned_device_keys: [] });
  assert(plan.battery_execution);
  assert(plan.execution_plan);
  // The car is only being verified, and its planned charging is still the plan.
  assert(plan.plans.priority.slots.some(slot => slot.ev_w > 200));
  assertEquals(plan.execution_plan.schema_version, 8);
  for (const key of ["device_models", "capabilities", "battery", "pool", "ev_battery", "plans"] as const) {
    assertEquals(plan.execution_plan[key], plan[key]);
  }
  for (const [i, slot] of plan.plans.priority.slots.entries()) {
    assertEquals(plan.battery_execution.intervals[i].load_mwh, Math.round(slot.load_w * slot.duration_hours! * 1000));
  }
});
Deno.test("rules pool preparation uses measured heat/loss and separate compressor/pump members", () => {
  const s = snapshot();
  s.capabilities.pool = true;
  s.pool = { water_temperature_c: 30, volume_m3: 50, heating_running: false };
  s.comfort!.pool = { target_c: 29 };
  s.pool_model = { loss_kw_per_k: null, rated_cop: null, cop_per_air_c: null,
    heater_response: { kind: "steady" }, hardware: { start_c: 28, stop_c: 34, control: "external_enable", source_entity_ids: { start: "number.start", stop: "number.stop" } },
    response: [{ at_c: 28, idle_c_per_h: -.1, heat_c_per_kwh: .1, heated_kwh: 1 }, { at_c: 30, idle_c_per_h: -.2, heat_c_per_kwh: .2, heated_kwh: 3 }] };
  for (const [key, watts, role] of [["heater", 3000, "heater"], ["pump", 700, "circulation"]] as const) {
    s.device_models.push({ key, name: key, statistic_id: key, category: "pool_heating", planning_service: "pool", pool_role: role,
      suggested_load_type: "fixed_full_load", load_type: "fixed_full_load", control_type: "switch_schedule", planning_role: "controllable",
      active_power_w: watts, profile_sample_count: 12, forecast_w_by_slot: s.slots.map(() => watts) });
  }
  const ready = prepare(s);
  assertEquals(ready.problem.pool_stop_c, 34);
  assertEquals(ready.snapshot.pool_model!.hardware!.stop_c, 34);
  assertEquals(ready.problem.targets.pool_c, 29);
  assertEquals(ready.problem.heater!.compressor_w, 3000);
  assertEquals(ready.problem.heater!.auxiliary_w, 700);
  assertAlmostEquals(ready.problem.heater!.heat_w, .175 * 50 * 1.163 * 3000, 1e-8);
  assertEquals(ready.problem.pool_store!.loss, { kind: "measured", points: [{at_c:28,c_per_h:-.1},{at_c:30,c_per_h:-.2}] });
  assertEquals(ready.problem.slots[0].base_w, s.slots[0].base_load_forecast_w);
  assertEquals(generateRulesPlan(ready).plan.plans.priority.slots[0].rule_points?.pool_shortfall, 0,
    "publish the active pool rule even when there is no deduction, so its free band can be explained");
  s.operating_scope = { modes: { $pool: "controlling", pump: "controlling" },
    device_owners: { heater: "$pool", pump: "pump" }, external_demands: {} };
  s.pool_model.hardware = undefined;
  const empirical = prepare(s);
  assertEquals(empirical.pool_service.empirical, true);
  const result = generateRulesPlan(empirical).plan;
  assertEquals(result.status, "ready");
  assertEquals(result.pool?.planning_basis, "empirical");
  assertEquals(result.plans.priority.slots[0].pool_permitted, null);
  assertEquals(result.plans.priority.slots[0].device_loads_w.heater, 3000);
  const notes = actionablePlanningWarnings(result.planning_warnings ?? []);
  assertEquals(notes.filter(w => w.scope === "pool").map(w => w.code), ["pool_reschedule_failed"]);
  assert(!notes.some(w => w.code === "service_estimate" && ["heater", "pump"].includes(w.scope)),
    "pool service owns its members even when temperature projection fails");
  s.planning_warnings = [planningWarning("pool_response_evidence", "pool", "Synthetic missing measured quarter",
    "Temperature memory could not be reconstructed")];
  const capturedNotes = actionablePlanningWarnings(generateRulesPlan(prepare(s)).plan.planning_warnings ?? []);
  assertEquals(capturedNotes.filter(w => w.scope === "pool").length, 1);
  assert(capturedNotes.find(w => w.scope === "pool")!.message.includes("Synthetic missing measured quarter"));
  s.planning_warnings = [];
  s.pool_model = undefined;
  assertEquals(actionablePlanningWarnings(generateRulesPlan(prepare(s)).plan.planning_warnings ?? [])
    .filter(w => w.scope === "pool").map(w => w.code), ["pool_reschedule_failed"],
    "inability to issue a pool schedule is distinct from routine fit-quality diagnostics");
});
Deno.test("rules commitment keeps charger commands while fresh above-target state changes physical draw", () => {
  const s = snapshot();
  const prior = generateRulesPlan(prepare(s)).plan;
  const locked = prior.plans.priority.slots.map(slot => ({ ...slot, ev_target_current_a: 16, ev_min_current_a: 0, ev_max_current_a: 16 }));
  s.ev_battery!.soc = .9;
  s.captured_at = new Date(Date.parse(s.captured_at) + 60_000).toISOString();
  const ready = prepare(s, {plan_id: prior.plan_id, slots: locked});
  const revised = generateRulesPlan(ready).plan;
  for (const slot of revised.plans.priority.slots.slice(0, 5)) {
    assertEquals(slot.ev_target_current_a, 16);
    assertEquals(slot.ev_w, 0);
    assertEquals(slot.ev_soc, .9);
  }
});
Deno.test("rules immutable capture anchors duration and commitment despite later preparation", () => {
  const s = snapshot();
  const ready = prepare(s, null, new Date(Date.parse(s.captured_at) + 7 * 60_000).toISOString());
  assertEquals(ready.problem.slots[0].start_seconds, 0);
  assertEquals(ready.snapshot.captured_at, s.captured_at);
  assertEquals(ready.now, new Date(Date.parse(s.captured_at) + 7 * 60_000).toISOString());
});
Deno.test("an unguaranteed battery target warns while household planning continues", () => {
  const s = snapshot();
  s.policy.battery_target_is_hard = true;
  const plan = generateRulesPlan(prepare(s)).plan;
  assertEquals(plan.status, "ready");
  assertEquals(plan.policy.battery_target_is_hard, false);
  assertEquals(plan.planning_warnings?.some(w => w.code === "battery_target_not_guaranteed"), true);
});
Deno.test("rules prepares household without unlocked water before allocating daily opportunities", () => {
  const s = snapshot();
  s.capabilities.boiler = true;
  const boundary = s.slots[4].start;
  for (const [id, start, end] of [["first", s.slots[0].start, boundary], ["second", boundary, new Date(Date.parse(s.slots.at(-1)!.start) + 900000).toISOString()]]) {
    s.services.push({ id, device:"boiler", earliest_start:start, deadline:end, priority:1, required_kwh:1,
      control:{type:"duty_cycle",rated_power_w:1000,expected_power_w_by_slot:s.slots.map(() => 400)} });
  }
  const prepared = prepare(s);
  assertEquals(prepared.boiler_w, s.slots.map(() => 0));
  assertEquals(prepared.problem.slots.map(slot => slot.base_w), s.slots.map(slot => slot.base_load_forecast_w));
});
Deno.test("rules plans an electrical-only home without fabricated controllable equipment", () => {
  const s = snapshot();
  s.capabilities.ev = false;
  s.ev_battery = null;
  s.services = [];
  s.comfort = null;
  const result = generateRulesPlan(prepare(s)).plan;
  assertEquals(result.plans.priority.dispatched_devices, []);
  assertEquals(result.battery, null);
  assertEquals(result.ev_battery, null);
  assertEquals(result.pool, null);
  assert(result.plans.priority.slots.every(slot => slot.battery_command === null && slot.ev_target_current_a === 0 && slot.pool_command_w === 0));
  assertEquals(result.plans.priority.slots[0].grid_import_w, s.slots[0].base_load_forecast_w);
});

Deno.test("schema9 without optional execution feedback publishes native authority without a fabricated contract", () => {
  const s = snapshot();
  s.schema_version = 9;
  s.capabilities.battery = true;
  s.value_settings = {battery_degradation_sek_per_kwh:.05,vehicle_fallback_sek_per_km:null};
  s.battery = { capacity_kwh: 10, soc: .5, min_soc: .1, max_soc: .9, charge_max_w: 3000, discharge_max_w: 3000, charge_efficiency: .95, discharge_efficiency: .95 , conversion: syntheticIdentityConversion()};
  s.operating_scope = { modes: { $battery: "controlling", $pool: "monitoring", $ev: "control_verification" }, device_owners: {}, external_demands: {} };
  const result = generateRulesPlan(prepare(s));
  assertEquals(result.plan.status, "ready");
  assertEquals(result.plan.battery_execution, undefined);
  assert(result.plan.execution_plan);
  assert(result.plan.plans.priority.slots.every(slot => slot.battery_command?.schema_version === 3));
  assertEquals(result.battery_projection, {status:"unsupported",reasons:["rules_objective_has_no_conditional_money_projection"]});
  assertEquals(result.plan.battery_value_curve, null);
  assertEquals(result.plan.resolved_value_stores, []);
});

Deno.test("rules preparation levels only base load from matured evidence at local capture", () => {
  const s = snapshot();
  // UTC is still yesterday, but local Stockholm capture is already August 10.
  s.timezone = "Europe/Stockholm";
  s.captured_at = "2026-08-09T22:30:00Z";
  s.slots = s.slots.map((slot, i) => ({ ...slot, start: new Date(Date.parse(s.captured_at) + i * 900000).toISOString() }));
  const days = Array.from({ length: 5 }, (_, i) => ({
    day: `2026-08-0${9-i}`, forecast_kwh: 20, actual_kwh: 24,
  }));
  s.demand_outlook = { days };
  s.device_models.push({ key: "fridge", name: "Fridge", statistic_id: "fridge", category: "other",
    suggested_load_type: "duty_cycle", load_type: "duty_cycle", planning_role: "controllable", control_type: "permit_inhibit",
    active_power_w: 300, profile_sample_count: 12, forecast_w_by_slot: s.slots.map(() => 120) });
  const before = JSON.stringify(s);
  const p = prepare(s, null, "2026-08-12T00:00:00Z");
  assert(p.base_w[0] > s.slots[0].base_load_forecast_w * 1.15);
  assert(p.base_w[0] < s.slots[0].base_load_forecast_w * 1.2);
  assertEquals(p.problem.slots[0].base_w, p.base_w[0] + 120);
  assertEquals(JSON.stringify(s), before);
  s.demand_outlook.days.push({ day: "2026-08-10", forecast_kwh: 20, actual_kwh: 1000 },
    { day: "2026-08-11", forecast_kwh: 20, actual_kwh: 1000 });
  assertEquals(prepare(s).base_w, p.base_w);
});

Deno.test("a day at home is levelled from days at home, and a quarter inside a vacation as it always was", () => {
  // Synthetic: a house whose forecast ran a fifth short while lived in, then stood empty for six days
  // drawing well under what was forecast for it.
  const s = snapshot();
  s.timezone = "UTC";
  s.captured_at = "2026-08-20T12:00:00Z";
  s.slots = s.slots.map((slot, i) => ({ ...slot, start: new Date(Date.parse(s.captured_at) + i * 900000).toISOString() }));
  const home = Array.from({ length: 6 }, (_, i) => ({ day: `2026-08-${String(8 + i).padStart(2, "0")}`, forecast_kwh: 20, actual_kwh: 24 }));
  const empty = Array.from({ length: 6 }, (_, i) => ({ day: `2026-08-${String(14 + i).padStart(2, "0")}`, forecast_kwh: 20, actual_kwh: 8 }));
  s.demand_outlook = { days: [...home, ...empty] };
  const forecast = s.slots[0].base_load_forecast_w;
  // Read as it always was, the empty days pull the level to its floor.
  const unlabelled = prepare(s).base_w;
  assert(unlabelled.every(w => Math.abs(w - forecast * 0.75) < 1e-6));
  // Home again since the morning: the six days at home before the vacation speak for a day at home.
  const away = [["2026-08-14T07:00:00Z", "2026-08-20T07:00:00Z"]];
  s.vacation = { revision: 6, enabled: false, start: "2026-08-14T07:00:00Z", end: "2026-08-20T07:00:00Z", away };
  const back = prepare(s).base_w;
  assert(back.every(w => w > forecast * 1.1 && w < forecast * 1.2));
  // Still away, home in two hours: the quarters before the end are an empty house's, the rest a day at home.
  s.vacation = { revision: 5, enabled: true, start: "2026-08-14T07:00:00Z", end: "2026-08-20T14:00:00Z",
    away: [["2026-08-14T07:00:00Z", s.captured_at]] };
  const returning = prepare(s).base_w;
  assert(returning.slice(0, 8).every(w => Math.abs(w - forecast * 0.75) < 1e-6));
  assert(returning.slice(8).every(w => w > forecast * 1.1 && w < forecast * 1.2));
  // Too few days at home to say anything: the forecast for a day at home is planned as given.
  s.demand_outlook = { days: [...home.slice(0, 3), ...empty] };
  s.vacation = { revision: 6, enabled: false, start: null, end: null, away };
  assert(prepare(s).base_w.every(w => w === forecast));
  // A record whose stretches cannot be read is planned exactly as a home that never left.
  s.demand_outlook = { days: [...home, ...empty] };
  s.vacation = { revision: 6, enabled: false, start: null, end: null, away: [["then", "now"]] };
  assertEquals(prepare(s).base_w, unlabelled);
});

Deno.test("passive external EV forecast remains an excluded part of native base consumption", () => {
  const s = snapshot();
  s.schema_version = 9;
  s.capabilities.ev = false;
  s.ev_battery = null;
  s.services = [];
  s.comfort = null;
  s.operating_scope = { modes: { $battery: "monitoring", $pool: "monitoring", $ev: "monitoring", fridge: "monitoring" },
    device_owners: { external_ev: "$ev", fridge: "fridge" }, external_demands: {
      external_ev: { forecast_w_by_slot: s.slots.map(() => 3450), recent_observation: null },
      fridge: { forecast_w_by_slot: s.slots.map(() => 120), recent_observation: null },
    } };
  s.device_models = [{ key: "external_ev", name: "External EV", statistic_id: "external_ev", category: "ev_charging",
    suggested_load_type: "variable_full_load", load_type: "variable_full_load", planning_role: "controllable", control_type: "variable_power",
    active_power_w: 11040, profile_sample_count: 12, forecast_w_by_slot: s.slots.map(() => 3450) },
    { key: "fridge", name: "Fridge", statistic_id: "fridge", category: "other", suggested_load_type: "duty_cycle",
      load_type: "duty_cycle", planning_role: "controllable", control_type: "permit_inhibit", active_power_w: 300,
      profile_sample_count: 12, forecast_w_by_slot: s.slots.map(() => 120) }];
  const prepared = prepare(s);
  assertEquals(prepared.problem.ev_battery_supply_allowed, false);
  assertEquals(prepared.problem.car, null);
  assertEquals(prepared.problem.slots.map(slot => slot.base_ev_w), s.slots.map(() => 3450));
  assertEquals(prepared.problem.slots.map(slot => slot.base_w), s.slots.map(slot => slot.base_load_forecast_w + 3570));
  const plan = generateRulesPlan(prepared).plan;
  assertEquals(plan.battery_supply_scope, { kind: "selected", include_base: true, planned_device_keys: ["fridge"] });
});

Deno.test("a changed grid limit reports a retained-command conflict without releasing the hour", () => {
  const s = snapshot();
  s.schema_version = 8;
  s.device_models = [{ key: "ev", name: "EV", statistic_id: "ev", category: "ev_charging", suggested_load_type: "variable_full_load",
    load_type: "variable_full_load", planning_role: "controllable", control_type: "variable_power", active_power_w: 11040,
    profile_sample_count: 12, forecast_w_by_slot: s.slots.map(() => 0) }];
  const prior = generateRulesPlan(prepare(s)).plan;
  const locked = prior.plans.priority.slots.map(slot => ({ ...slot, ev_target_current_a: 16, ev_min_current_a: 0, ev_max_current_a: 16,
    device_commands: { ev: { type: "variable_power" as const, value: 16, unit: "A" as const } } }));
  s.ev_battery!.soc = .4;
  s.grid.import_limit_w = 8000;
  s.captured_at = new Date(Date.parse(s.captured_at) + 17_000).toISOString();
  const reference = { plan_id: prior.plan_id, slots: locked };
  const prepared = prepare(s, reference);
  const before = JSON.stringify(prepared);
  assertThrows(() => generateRulesPlan(prepared), Error, "Previously accepted commands");
  assertEquals(JSON.stringify(prepared), before);
});
Deno.test("a malformed retained command is refused without releasing the hour", () => {
  const s = snapshot();
  const prior = generateRulesPlan(prepare(s)).plan;
  const prepared = prepare(s, { plan_id: prior.plan_id, slots: prior.plans.priority.slots });
  prepared.problem.accepted![0].charge_limit_w = -1;
  assertThrows(() => generateRulesPlan(prepared), Error, "negative_native_power_limit");
});

Deno.test("a clipped retained grid purchase reschedules only its proven battery conflict", () => {
  const s = snapshot();
  s.schema_version = 8;
  s.capabilities.battery = true;
  s.value_settings = { battery_degradation_sek_per_kwh: .05, vehicle_fallback_sek_per_km: null };
  s.battery = { capacity_kwh: 10, soc: .5, min_soc: .1, max_soc: .9, charge_max_w: 3000, discharge_max_w: 3000,
    charge_efficiency: .95, discharge_efficiency: .95 , conversion: syntheticIdentityConversion()};
  s.ev_battery!.connected = false;
  const prior = generateRulesPlan(prepare(s)).plan;
  const locked = prior.plans.priority.slots.map(slot => ({ ...slot, ev_target_current_a: 0,
    battery_command: { schema_version: 3 as const, operation: "grid_charge" as const, charge_limit_w: 3000,
      discharge_limit_w: 0, allow_grid_charge: true, allow_battery_export: false } }));
  s.grid.import_limit_w = 2000;
  const prepared = prepare(s, { plan_id: prior.plan_id, slots: locked });
  const before = JSON.stringify(prepared);
  // User continuity requirement: a proved battery-only conflict cannot stop the home.
  const revised = generateRulesPlan(prepared).plan;
  assertEquals(revised.status, "ready");
  assert(revised.planning_warnings!.some(w => w.code === "battery_commitment_rescheduled"));
  for (let i = 0; i < 4; i++) {
    assertEquals(revised.plans.priority.slots[i].ev_target_current_a, locked[i].ev_target_current_a);
    assertEquals(revised.plans.priority.slots[i].pool_permitted, locked[i].pool_permitted);
    assertEquals(revised.plans.priority.slots[i].device_commands, locked[i].device_commands);
    assert(revised.plans.priority.slots[i].grid_import_w <= s.grid.import_limit_w + 1e-6);
  }
  assertEquals(JSON.stringify(prepared), before);
});

function waterSnapshot(): OptimisationSnapshot {
  const s = snapshot();
  s.capabilities.ev = false;
  s.ev_battery = null;
  s.capabilities.boiler = true;
  s.comfort = null;
  s.slots = s.slots.map((slot, i) => ({ ...slot, base_load_forecast_w: 500,
    import_price_sek_per_kwh: i < 4 ? 3 : .2, export_price_sek_per_kwh: i < 4 ? 2 : .1 }));
  s.services = [{ id: "water", device: "boiler", priority: 1, required_kwh: 1,
    earliest_start: s.slots[0].start, deadline: new Date(Date.parse(s.slots.at(-1)!.start) + 900000).toISOString(),
    control: { type: "duty_cycle", rated_power_w: 2000, expected_power_w_by_slot: s.slots.map(() => 500) } }];
  s.device_models = [{ key: "water", name: "Water", statistic_id: "water", category: "hot_water",
    load_type: "duty_cycle", suggested_load_type: "duty_cycle", planning_role: "controllable",
    control_type: "permit_inhibit", active_power_w: 2000, profile_sample_count: 100,
    forecast_w_by_slot: s.slots.map(() => 500) }];
  return s;
}

Deno.test("hot water chooses daily opportunities and preserves committed permission", () => {
  const s = waterSnapshot();
  const input = prepare(s);
  const before = JSON.stringify(input);
  const plan = generateRulesPlan(input).plan.plans.priority;
  assert(plan.slots.every(s => s.device_commands!.water.type === "permit_inhibit"));
  assertEquals(plan.slots.filter(s => s.boiler_permitted).length, Math.min(10, plan.slots.length));
  assertAlmostEquals(plan.slots.reduce((sum, s) => sum + s.boiler_expected_w / 4000, 0), 1);
  assertAlmostEquals(plan.summary.duty_cycle_deferred_kwh!, 0);
  // This two-hour horizon cannot provide the full 150-minute allowance.
  // Permission throughout means the thermostat replaces the water as it is
  // drawn: 0.5 kWh at 3 SEK, 0.5 kWh at 0.2 SEK, plus the 1.6 SEK household load.
  assertAlmostEquals(plan.summary.net_cost_sek!, 3.2);
  assertEquals(JSON.stringify(input), before);
  const previous = { plan_id: "water-prior", slots: plan.slots };
  s.slots = s.slots.map(slot => ({ ...slot, import_price_sek_per_kwh: .1 }));
  const next = generateRulesPlan(prepare(s, previous)).plan.plans.priority;
  for (let i = 0; i < 4; i++) {
    assertEquals(next.slots[i].device_commands, plan.slots[i].device_commands);
    assertEquals(next.slots[i].boiler_expected_w, plan.slots[i].boiler_expected_w);
  }
});

Deno.test("replanning a separated boiler meter keeps current commands without retaining the removed meter", () => {
  const s = waterSnapshot();
  s.capabilities.ev = true;
  s.ev_battery = snapshot().ev_battery;
  s.comfort = snapshot().comfort;
  s.services.push(...snapshot().services);
  const evModel = { ...s.device_models[0], key: "car", statistic_id: "car", category: "ev_charging" as const,
    control_type: "variable_power" as const, active_power_w: 11040 };
  s.device_models.push(evModel);
  const previous = generateRulesPlan(prepare(s)).plan;
  const reference = { plan_id: previous.plan_id, slots: previous.plans.priority.slots };
  const before = JSON.stringify(reference);
  s.device_models[0] = { ...s.device_models[0], key: "boiler-only", statistic_id: "boiler-only" };
  // HA leaves unplanned heat-pump preheating inside base load; only the
  // separately configured boiler and the car have command-bearing models.
  s.slots = s.slots.map(slot => ({ ...slot, base_load_forecast_w: slot.base_load_forecast_w + 100 }));
  const prepared = prepare(s, reference);
  const revised = generateRulesPlan(prepared).plan;
  assertEquals(JSON.stringify(reference), before);
  for (const [i, slot] of revised.plans.priority.slots.entries()) {
    assertEquals(Object.keys(slot.device_commands!).sort(), ["boiler-only", "car"]);
    assertEquals(slot.device_commands!["boiler-only"], { type: "permit_inhibit", permitted: slot.boiler_permitted });
    assertEquals(slot.base_w, s.slots[i].base_load_forecast_w);
    assertEquals(slot.device_loads_w!["boiler-only"], slot.boiler_expected_w);
    if (i < prepared.locked_slots.length) {
      assertEquals(slot.device_commands!.car, reference.slots[i].device_commands!.car);
      assertEquals(slot.ev_target_current_a, reference.slots[i].ev_target_current_a);
      assertEquals(slot.boiler_permitted, reference.slots[i].boiler_permitted);
    }
    assertAlmostEquals(slot.pv_w + slot.grid_import_w + slot.battery_discharge_w,
      slot.load_w + slot.battery_charge_w + slot.grid_export_w + slot.curtailed_w, 1e-8);
  }
});

Deno.test("hot-water policy uses selected pool and EV loads rather than their historical forecasts", () => {
  const s = waterSnapshot();
  s.capabilities.pool = true;
  s.outdoor_temperature_c = s.slots.map(() => 5);
  s.pool = { water_temperature_c: 32, volume_m3: 50, heating_running: false };
  s.comfort = { pool: { target_c: 29 }, ev: { target_km: 50 } };
  s.pool_model = { loss_kw_per_k: 0, rated_cop: 4, cop_per_air_c: null,
    heater_response: { kind: "steady" }, hardware: { start_c: 28, stop_c: 34, control: "external_enable",
      source_entity_ids: { start: "number.start", stop: "number.stop" } }, response: [] };
  s.capabilities.ev = true;
  s.ev_battery = snapshot().ev_battery;
  s.ev_battery!.soc = .95;
  s.services.push(...snapshot().services);
  for (const [key, category, watts, role] of [["heater", "pool_heating", 3000, "heater"],
    ["pump", "pool_heating", 700, "circulation"], ["car", "ev_charging", 11040, null]] as const) {
    s.device_models.push({ key, name: key, statistic_id: key, category,
      ...(role ? { planning_service: "pool", pool_role: role } : {}),
      suggested_load_type: "fixed_full_load", load_type: "fixed_full_load", control_type: role ? "switch_schedule" : "variable_power",
      planning_role: "controllable", active_power_w: watts, profile_sample_count: 100, forecast_w_by_slot: s.slots.map(() => watts) });
  }
  const withHistory = generateRulesPlan(prepare(s)).plan.plans.priority;
  assert(withHistory.slots.every(s => s.pool_w === 0 && s.ev_w === 0));
  s.device_models = s.device_models.map(m => m.key === "water" ? m : { ...m, forecast_w_by_slot: s.slots.map(() => 0) });
  const withoutHistory = generateRulesPlan(prepare(s)).plan.plans.priority;
  assertEquals(withHistory.slots, withoutHistory.slots);
});
