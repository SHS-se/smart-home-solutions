import { assert, assertEquals } from '@std/assert';
import { hotWaterSnapshot } from '../../../scripts/generate-ha-plan-fixture.ts';
import { prepareRulesPlanningInput, generateRulesPlan } from './rules-planner.ts';
import { createWasmPlanner } from './planner-wasm/core.ts';
import { SOLVER_BASE64 } from './planner-wasm/solver-bytes.ts';
import { resolveRulePolicy } from './planner-wasm/rule-policy.ts';
import { addHotWater, completeRulesCandidates } from './rules-hot-water.ts';
import { cpuPlanningInput } from '../../../tests/planner-handler-cpu.fixture.ts';
import { actionablePlanningWarnings } from './planner/planning-warnings.ts';
const core = createWasmPlanner(Uint8Array.from(atob(SOLVER_BASE64), c => c.charCodeAt(0)));
Deno.test('water adds one projection and no further solves on the 72-hour household', () => {
  const p = cpuPlanningInput(); const native = core.solve(p.problem).outcome; assert(native.kind === 'selected');
  let projections = 0;
  const selected = addHotWater({ ...core, complete(problem, commands) { projections++; return core.complete(problem, commands); }, solve() { throw new Error('Water must not solve again'); } }, p, native.selection);
  assertEquals(projections, 1);
  const replay = core.project(selected.input.problem, selected.selection.commands).outcome;
  assert(replay.kind === 'projected'); assertEquals(replay.quarters, selected.selection.quarters);
});
Deno.test('an unexecutable charging challenger leaves the completed ordinary plan available', () => {
  const input = cpuPlanningInput();
  const outcome = core.solve(input.problem).outcome;
  assert(outcome.kind === 'selected');
  const ordinary = addHotWater(core, input, outcome.selection);
  let attempts = 0;
  const result = completeRulesCandidates({ complete(problem, commands) {
    const completed = core.complete(problem, commands);
    if (++attempts === 2) return { ...completed, outcome: { kind: 'failed', issue: 'synthetic rated reservation conflict' } };
    return completed;
  } }, input, { ...outcome.selection, charging_role: 'block', charging_alternatives: [{
    role: 'ordinary', commands: outcome.selection.commands, quarters: outcome.selection.quarters, account: outcome.selection.account,
  }] });
  assertEquals(attempts, 2);
  assertEquals(result.selection.commands, ordinary.selection.commands);
  assertEquals(result.selection.account, ordinary.selection.account);
  assert(result.input.snapshot.planning_warnings?.some(w => w.code === 'charging_alternative_unavailable'));
});
Deno.test('the original charging block can beat its refinement after water completion', () => {
  const input = cpuPlanningInput();
  const outcome = core.solve(input.problem).outcome;
  assert(outcome.kind === 'selected');
  const { commands, quarters, account } = outcome.selection;
  const completedScores = [0, 2, 1];
  let calls = 0;
  const result = completeRulesCandidates({ complete(problem, candidate) {
    const completed = core.complete(problem, candidate);
    assert(completed.outcome.kind === 'projected');
    return { ...completed, outcome: { ...completed.outcome,
      account: { ...completed.outcome.account, score_sek: completedScores[calls++] } } };
  } }, input, { ...outcome.selection, charging_role: 'refinement', charging_alternatives: [
    { role: 'ordinary', commands, quarters, account },
    { role: 'block', commands, quarters, account },
  ] });
  assertEquals(calls, 3);
  assertEquals(result.selection.charging_role, 'block');
  assertEquals(result.selection.account.score_sek, 2);
});
Deno.test('published binary commands and watts use the same selected water schedule', () => {
  const s = hotWaterSnapshot(); s.captured_at = s.slots[0].start;
  const p = prepareRulesPlanningInput({ snapshot: s, now: s.captured_at, resolved_price_outlook: { shaped: true, observed_days: 1, effective_days: 1, level_sek_per_kwh: 1,
    shadow_import_sek_per_kwh: s.slots.map(s => s.import_price_sek_per_kwh!) } }, null, resolveRulePolicy());
  const plan = generateRulesPlan(p).plan;
  const slots = plan.plans.priority.slots;
  assertEquals(slots.filter(s => s.boiler_permitted).length, 10);
  for (const slot of slots) {
    assertEquals(slot.device_commands!.water, { type: 'permit_inhibit', permitted: slot.boiler_permitted });
    assertEquals(slot.load_w, slot.base_w + slot.boiler_expected_w);
    assertEquals(slot.boiler_battery_allowed, false);
  }
});

Deno.test('a high battery alone grants no water supply; solar refill allowance is finite and loss adjusted', async () => {
  const { hotWaterSurplusPermissions } = await import('./rules-hot-water.ts');
  const p = cpuPlanningInput();
  const solved = core.solve(p.problem).outcome; assert(solved.kind === 'selected');
  const battery = p.problem.battery!;
  p.problem.slots = p.problem.slots.map((s, i) => ({ ...s, solar_w: 0, start_seconds: i * 900 }));
  const baseline = solved.selection.quarters.map(q => ({ ...q, battery_kwh: battery.max_soc * battery.capacity_kwh, discharge_w: 0, net_w: 1000 }));
  const water = p.problem.slots.map((_s, i) => i < 10 ? 3000 : 0);
  p.locked_slots = [];
  assertEquals(hotWaterSurplusPermissions(p, baseline, water).filter(Boolean).length, 0);
  baseline[20].net_w = -8000;
  const allowed = hotWaterSurplusPermissions(p, baseline, water);
  const spentWh = allowed.reduce((sum, yes, i) => sum + (yes ? water[i] * p.problem.slots[i].hours : 0), 0);
  assert(spentWh > 0);
  assert(spentWh <= 8000 * .25 * battery.charge_efficiency * battery.discharge_efficiency);
  baseline[20].discharge_w = 8000;
  assertEquals(hotWaterSurplusPermissions(p, baseline, water).filter(Boolean).length, 0, 'battery export cannot masquerade as solar refill');
});

Deno.test('grid charging reserves the full allowed heater draw even when the thermostat forecast is idle', async () => {
  const { waterBatteryCommands } = await import('./rules-hot-water.ts');
  const p = cpuPlanningInput();
  const solved = core.solve(p.problem).outcome; assert(solved.kind === 'selected');
  p.locked_slots = [];
  p.problem.limits.import_w = 5000;
  p.boiler_permitted[0] = true;
  p.boiler_rated_w[0] = 3000;
  p.boiler_battery_allowed[0] = false;
  const q = solved.selection.quarters.map(q => ({ ...q, pool_w: 0, ev_w: 0 }));
  const commands = solved.selection.commands.map(c => ({ ...c, battery: 'grid_charge' as const, charge_limit_w: 5000, discharge_limit_w: 0 }));
  for (const expected of [0, 500]) {
    p.boiler_w[0] = expected;
    p.problem.slots[0] = { ...p.problem.slots[0], base_w: 1000 + expected, solar_w: 0 };
    assertEquals(waterBatteryCommands(p, commands, q)[0].charge_limit_w, 1000);
  }
});

Deno.test('water headroom charges the pool start-up and the car at their full draw', async () => {
  const { hotWaterHeadroomW } = await import('./rules-hot-water.ts');
  const p = cpuPlanningInput();
  const solved = core.solve(p.problem).outcome; assert(solved.kind === 'selected');
  const selection = structuredClone(solved.selection);
  const start = selection.quarters.findIndex(q => q.pool_command_w - q.pool_w > 400);
  const q = selection.quarters[start], limit = p.problem.limits.import_w;
  // A pool start's quarter average is below the full ON draw the grid check reserves.
  assert(q.pool_command_w - q.pool_w > 400);
  assertEquals(hotWaterHeadroomW(p, selection, start),
    limit - q.net_w + q.charge_w + p.boiler_w[start] - (q.pool_command_w - q.pool_w));
  // A car limited by its charge level draws less than its commanded current is admitted at.
  const car = selection.quarters[151], charger = p.problem.charger!;
  selection.commands[151].ev_amps = 10;
  const admitted = selection.commands[151].ev_amps * charger.voltage_v * charger.phase_count;
  car.ev_w = admitted - 2000;
  assertEquals(hotWaterHeadroomW(p, selection, 151),
    limit - car.net_w + car.charge_w + p.boiler_w[151] - Math.max(0, car.pool_command_w - car.pool_w) - 2000);
});

Deno.test('water that does not fit keeps the household plan and says so', () => {
  const p = cpuPlanningInput();
  const solved = core.solve(p.problem).outcome; assert(solved.kind === 'selected');
  // New opportunities conflict; the committed water alone fits.
  let calls = 0;
  const committedOnly = addHotWater({ complete(problem, commands) {
    return ++calls === 1 ? { ...core.complete(problem, commands), outcome: { kind: 'failed', issue: 'shared_grid_limit' } } : core.complete(problem, commands);
  } }, p, solved.selection);
  assertEquals(calls, 2);
  assert(committedOnly.input.snapshot.planning_warnings?.some(w => w.code === 'hot_water_exceeds_equipment_limits'));
  // Nothing fits: the household plan is published as solved, never a failed job.
  const unchanged = addHotWater({ complete(problem, commands) {
    return { ...core.complete(problem, commands), outcome: { kind: 'failed', issue: 'shared_grid_limit' } };
  } }, p, solved.selection);
  assertEquals(unchanged.selection, solved.selection);
  assertEquals(unchanged.input.boiler_permitted, p.boiler_permitted);
  assert(unchanged.input.snapshot.planning_warnings?.some(w => w.code === 'hot_water_exceeds_equipment_limits' &&
    w.message.includes('shared_grid_limit')));
});
Deno.test('in a vacation the household plan carries the suspended boiler and its reheating run, and says so once', () => {
  const base = cpuPlanningInput();
  const native = core.solve(base.problem).outcome; assert(native.kind === 'selected');
  const starts = base.snapshot.slots.map(slot => slot.start), n = starts.length;
  // Away since last month, home 60 hours into the plan: hot water may resume 12 hours in.
  const end = new Date(Date.parse(starts[0]) + 60 * 3_600_000).toISOString();
  const away = { ...base, snapshot: { ...base.snapshot, vacation: { revision: 2, enabled: true, start: '2026-01-01T00:00:00Z', end } } };
  const planned = addHotWater(core, away, native.selection);
  const resume = starts.findIndex(start => Date.parse(start) >= Date.parse(end) - 48 * 3_600_000);
  const first = planned.input.boiler_permitted.indexOf(true);
  assert(first >= resume && Date.parse(starts[first]) < Date.parse(end), `the run starts inside the 48 hours, at quarter ${first}`);
  assert(planned.input.boiler_w.slice(0, first).every(watts => watts === 0), 'no heating before it');
  // One run of about five hours at the boiler's running power.
  const power = Math.max(...planned.input.boiler_rated_w);
  const heated = planned.input.boiler_w.slice(first, first + 20);
  assert(heated.every(watts => Math.abs(watts - power) < 1e-6), JSON.stringify(heated));
  assertEquals(Object.values(planned.input.boiler_shortfall_minutes).filter(minutes => minutes > 0), []);
  // The household plan is the one that was solved, replayed with this water.
  const replay = core.project(planned.input.problem, planned.selection.commands).outcome;
  assert(replay.kind === 'projected'); assertEquals(replay.quarters, planned.selection.quarters);
  // Said once, as a routine note that names nothing to act on.
  const notes = planned.input.snapshot.planning_warnings!.filter(warning => warning.code === 'vacation_hot_water');
  assertEquals(notes.length, 1);
  assert(/off for the vacation, then reheated from .+ for about 5 hours\.$/.test(notes[0].message), notes[0].message);
  assertEquals(actionablePlanningWarnings(notes), []);

  // Deep in a vacation with no end set: off throughout, nothing short, the same household plan.
  const open = addHotWater(core, { ...base, snapshot: { ...base.snapshot, vacation: { revision: 3, enabled: true, start: null, end: null } } }, native.selection);
  assertEquals(open.input.boiler_permitted, Array(n).fill(false));
  assert(open.input.boiler_w.every(watts => watts === 0));
  assert(open.input.snapshot.planning_warnings!.some(warning => warning.code === 'vacation_hot_water' && warning.message.endsWith('off for the vacation.')));

  // No vacation, one switched off and one that cannot be read: the schedule and the notes are what they were.
  const plain = addHotWater(core, base, native.selection);
  for (const vacation of [{ revision: 4, enabled: false, start: null, end }, { enabled: true, start: end, end: starts[0] }, 'on']) {
    const same = addHotWater(core, { ...base, snapshot: { ...base.snapshot, vacation } }, native.selection);
    assertEquals(same.input.boiler_permitted, plain.input.boiler_permitted);
    assertEquals(same.input.boiler_w, plain.input.boiler_w);
    assertEquals((same.input.snapshot.planning_warnings ?? []).filter(warning => warning.code.startsWith('vacation')), []);
  }
});
