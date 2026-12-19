import { assert, assertEquals } from "@std/assert";
import { dispatchedEvSnapshot, mixedModeSnapshot, rulesFixtureInput } from "../../../scripts/generate-ha-plan-fixture.ts";
import type { NativeCommand } from "./planner-wasm/ready-problem.ts";
import type { OptimisationSnapshot } from "./planner/planning-contracts.ts";
import type { PublishedCommandReference } from "./rules-planner.ts";
import { poolElectricalDemand } from "./planner/models/pool/electrical.ts";
import { compileCommitments, keepHeldSwitches, relaxHeldSwitches } from "./rules-commitments.ts";
import { runRulesPlanner } from "./run-rules-planner.ts";

// Synthetic household and commands; no home's records.
const QUARTER = 900_000;
function house({ running = true, separate_pump = false } = {}) {
  const snapshot = rulesFixtureInput(mixedModeSnapshot()).snapshot as ReturnType<typeof mixedModeSnapshot>;
  snapshot.operating_scope.modes.$pool = "controlling";
  if (!separate_pump) snapshot.operating_scope.device_owners.pool_pump = "$pool";
  delete snapshot.operating_scope.external_demands.pool_heater;
  if (!separate_pump) delete snapshot.operating_scope.external_demands.pool_pump;
  snapshot.pool = { ...snapshot.pool!, heating_running: running, ...(running ? { heating_elapsed_seconds: 7200 } : {}) };
  return snapshot;
}
type House = ReturnType<typeof house>;
const price = (snapshot: House, sek: (i: number) => number) => {
  snapshot.slots = snapshot.slots.map((slot, i) => ({ ...slot, import_price_sek_per_kwh: sek(i), export_price_sek_per_kwh: 0, pv_forecast_w: 0 }));
};
const input = (snapshot: OptimisationSnapshot) => ({ snapshot, now: snapshot.captured_at, price_archive: [],
  resolved_price_outlook: { ...rulesFixtureInput(snapshot, .5).price_outlook, shadow_import_sek_per_kwh: snapshot.slots.map(slot => slot.import_price_sek_per_kwh!) } });
function accepted(snapshot: House, on: (i: number) => boolean): PublishedCommandReference {
  const demand = poolElectricalDemand(snapshot), watts = demand.compressor_w + demand.auxiliary_w;
  const plan = runRulesPlanner(input(structuredClone(snapshot))).plan;
  assertEquals(plan.pool!.planning_basis, "thermal");
  return { plan_id: plan.plan_id, pool_planning_basis: "thermal", slots: plan.plans.priority.slots.map((slot, i) => ({ ...slot,
    pool_permitted: on(i), pool_command_w: on(i) ? watts : 0,
    device_commands: { ...slot.device_commands, pool_pump: { type: "switch_schedule" as const, on_seconds: on(i) ? 900 : 0 } } })) };
}
const replan = (snapshot: House, reference: PublishedCommandReference) => runRulesPlanner(input(snapshot), reference).plan;
const pool = (plan: ReturnType<typeof replan>, quarters: number) => plan.plans.priority.slots.slice(0, quarters).map(slot => Number(slot.pool_permitted)).join("");
const relaxed = (snapshot: House, reference: PublishedCommandReference) =>
  relaxHeldSwitches(snapshot, compileCommitments(snapshot, reference, null), ["$pool"]).switch_owners_by_slot.map(owners => owners.length).join("");

Deno.test("no on/off choice gains a switch or brings one forward in the held hour", () => {
  const bits = (n: number) => [...Array(5)].map((_, i) => Boolean(n >> i & 1));
  const count = (states: boolean[], until: number) => states.filter((on, i) => i > 0 && i <= until && on !== states[i - 1]).length;
  for (const owner of ["$pool", "$ev"] as const) for (let h = 0; h < 32; h++) for (let p = 0; p < 32; p++) {
    const held = bits(h), first = held.findIndex((on, i) => i > 0 && on !== held[i - 1]);
    // Quarters before the first held switch are exact, so the solver cannot have changed them.
    const proposed = bits(p).map((on, i) => first < 0 || i < first ? held[i] : on);
    const command = (on: boolean): NativeCommand => ({ pool_on: owner === "$pool" && on, ev_amps: owner === "$ev" && on ? 9 : 0,
      battery: "idle", charge_limit_w: 0, discharge_limit_w: 0 });
    const commands = proposed.map(command);
    const kept = keepHeldSwitches({ fixed_slots: {},
      held_reference: held.map((on, i) => ({ start: String(i), pool_permitted: on, pool_command_w: on ? 3000 : 0, ev_target_current_a: on ? 16 : 0 })),
      switch_owners_by_slot: held.map((_on, i) => first > 0 && i >= first ? [owner] : []) }, commands);
    const states = kept.map(c => owner === "$pool" ? c.pool_on : c.ev_amps > 0);
    for (let i = 0; i < 5; i++) assert(count(states, i) <= count(held, i), `${owner} held ${held} proposed ${proposed} kept ${states}`);
    // Holding on through, or staying off through, is always the planner's to choose.
    if (proposed.every(on => on === proposed[0])) assertEquals(kept, commands);
    // A settled choice is final: the same array comes back.
    assert(keepHeldSwitches({ fixed_slots: {}, held_reference: held.map((on, i) => ({ start: String(i), pool_command_w: on ? 3000 : 0, ev_target_current_a: on ? 16 : 0 })),
      switch_owners_by_slot: held.map((_on, i) => first > 0 && i >= first ? [owner] : []) }, kept) === kept);
  }
});

Deno.test("only quarters from the first held switch are relaxed, and never one about to happen", () => {
  const snapshot = house();
  assertEquals(relaxed(snapshot, accepted(snapshot, i => i < 2)), "00111");
  assertEquals(relaxed(snapshot, accepted(snapshot, i => i >= 2)), "00111");
  assertEquals(relaxed(snapshot, accepted(snapshot, () => true)), "00000");
  const reference = accepted(snapshot, i => i < 1);
  assertEquals(relaxed(snapshot, reference), "01111");
  // Two minutes before the stop it may already be done when the plan arrives.
  snapshot.captured_at = new Date(Date.parse(snapshot.slots[1].start) - 120_000).toISOString();
  assertEquals(relaxed(snapshot, reference), "00000");
});

Deno.test("a pool the new plan keeps heating runs through the stop the old plan had booked", () => {
  const snapshot = house();
  const reference = accepted(snapshot, i => i < 2);
  price(snapshot, i => i < 12 ? .1 : 6);
  const plan = replan(snapshot, reference);
  assertEquals(pool(plan, 8), "11111111");
  // Every other held command is still exact.
  for (let i = 0; i < 5; i++) {
    assertEquals(plan.plans.priority.slots[i].battery_command, reference.slots[i].battery_command);
    assertEquals(plan.plans.priority.slots[i].ev_target_current_a, reference.slots[i].ev_target_current_a);
  }
});

Deno.test("a start the new plan does not want is not made just because it was booked", () => {
  const snapshot = house({ running: false });
  snapshot.pool!.water_temperature_c = snapshot.comfort!.pool!.target_c;
  const reference = accepted(snapshot, i => i >= 2 && i < 8);
  price(snapshot, i => i < 12 ? 6 : .1);
  assertEquals(pool(replan(snapshot, reference), 8), "00000000");
});

Deno.test("a bargain inside the hour cannot restart a load the old plan holds off", () => {
  const snapshot = house();
  const reference = accepted(snapshot, i => i < 1);
  price(snapshot, i => i === 1 || i === 2 ? 90 : i === 3 || i === 4 ? -60 : 1);
  const plan = replan(snapshot, reference);
  assertEquals(pool(plan, 5), "10000");
  assert(!plan.planning_warnings?.some(warning => warning.code === "held_switch_moved"));
});

Deno.test("a pump with its own owner keeps its heater's held stop", () => {
  const snapshot = house({ separate_pump: true });
  const reference = accepted(snapshot, i => i < 2);
  price(snapshot, i => i < 12 ? .1 : 6);
  assertEquals(pool(replan(snapshot, reference), 5), "11000");
});

Deno.test("an execution failure elsewhere still leaves the pool's held commands exact", () => {
  const snapshot = house();
  const reference = accepted(snapshot, i => i < 2);
  price(snapshot, i => i < 12 ? .1 : 6);
  const interval = { start: snapshot.slots[0].start, end: new Date(Date.parse(snapshot.slots[0].start) + QUARTER).toISOString() };
  const change = { owner: "$battery", status: "faulted" as const, cause: "actuator_unavailable", blocked_intervals: [interval] };
  snapshot.execution_availability = [change];
  const plan = runRulesPlanner({ ...input(snapshot), execution_replan: { request_id: crypto.randomUUID(),
    accepted_plan_id: reference.plan_id, observed_at: snapshot.captured_at, changes: [change] } }, reference).plan;
  assertEquals(pool(plan, 5), "11000");
});

Deno.test("a car charges on through a held stop, and a bargain cannot restart it inside the hour", () => {
  const charging = (sek: (i: number) => number) => {
    const snapshot = dispatchedEvSnapshot();
    snapshot.slots = snapshot.slots.slice(0, 8).map((slot, i) => ({ ...slot, pv_forecast_w: 0, base_load_forecast_w: 500, import_price_sek_per_kwh: sek(i) }));
    snapshot.captured_at = snapshot.slots[0].start;
    snapshot.ev_battery!.soc = .3;
    const plan = runRulesPlanner(input(structuredClone(snapshot))).plan;
    const reference: PublishedCommandReference = { plan_id: plan.plan_id, slots: plan.plans.priority.slots.map((slot, i) => ({ ...slot,
      ev_target_current_a: i < 1 ? 16 : 0, device_commands: Object.fromEntries(Object.entries(slot.device_commands ?? {}).map(([key, command]) =>
        [key, command.type === "variable_power" ? { ...command, value: i < 1 ? 16 : 0 } : command])) })) };
    return runRulesPlanner(input(snapshot), reference).plan.plans.priority.slots.slice(0, 4).map(slot => Number(slot.ev_target_current_a > 0)).join("");
  };
  assertEquals(charging(i => i < 6 ? .1 : 9), "1111");
  assertEquals(charging(i => i === 1 ? 90 : i === 2 || i === 3 ? -20 : 9), "1000");
});
