import { assert } from "@std/assert";
import { dispatchedEvSnapshot, mixedModeSnapshot, rulesFixtureInput } from "../../../scripts/generate-ha-plan-fixture.ts";
import type { OptimisationSnapshot } from "./planner/planning-contracts.ts";
import type { PublishedCommandReference } from "./rules-planner.ts";
import { poolElectricalDemand } from "./planner/models/pool/electrical.ts";
import { runRulesPlanner } from "./run-rules-planner.ts";

// The replan rule through the whole planner: random synthetic homes, prices and
// weather, a previous plan with random switches, and a capture part-way through
// a quarter. A failure names the seed; `trial(owner, seed)` replays it.
const TRIALS = 200, QUARTER = 900_000, LEAD = 300_000, HOUR = 3_600_000;

function random(seed: number) { // mulberry32
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
type Owner = "$pool" | "$ev";
function home(owner: Owner, next: () => number): OptimisationSnapshot {
  let snapshot: OptimisationSnapshot;
  if (owner === "$pool") {
    const s = rulesFixtureInput(mixedModeSnapshot()).snapshot as ReturnType<typeof mixedModeSnapshot>;
    s.operating_scope.modes.$pool = "controlling";
    s.operating_scope.device_owners.pool_pump = "$pool";
    delete s.operating_scope.external_demands.pool_heater;
    delete s.operating_scope.external_demands.pool_pump;
    const running = next() < .5;
    s.pool = { ...s.pool!, water_temperature_c: 25 + next() * 6, heating_running: running, ...(running ? { heating_elapsed_seconds: 7200 } : {}) };
    snapshot = s;
  } else {
    snapshot = dispatchedEvSnapshot();
    snapshot.slots = snapshot.slots.slice(0, 16);
    snapshot.ev_battery!.soc = .2 + next() * .5;
  }
  snapshot.captured_at = new Date(Date.parse(snapshot.slots[0].start) + Math.floor(next() * QUARTER / 1000) * 1000).toISOString();
  // Prices move in blocks, as a new day's do, with an occasional spike or bargain.
  let price = 1;
  snapshot.slots = snapshot.slots.map(slot => {
    if (next() < .35) price = next() < .15 ? -20 + next() * 60 : next() * 4;
    return { ...slot, import_price_sek_per_kwh: price, export_price_sek_per_kwh: Math.max(0, price * .4),
      pv_forecast_w: next() < .3 ? next() * 6000 : 0, base_load_forecast_w: 300 + next() * 2000 };
  });
  return snapshot;
}
const plan = (snapshot: OptimisationSnapshot, reference: PublishedCommandReference | null) => runRulesPlanner({ snapshot, now: snapshot.captured_at, price_archive: [],
  resolved_price_outlook: { ...rulesFixtureInput(snapshot, .5).price_outlook, shadow_import_sek_per_kwh: snapshot.slots.map(slot => slot.import_price_sek_per_kwh!) } }, reference).plan;

function trial(owner: Owner, seed: number) {
  const next = random(seed), snapshot = home(owner, next);
  // What the old plan had booked. Every pattern of switches is possible.
  let on = next() < .5;
  const held = snapshot.slots.map((_slot, i) => i > 0 && next() < .4 ? on = !on : on);
  const first = plan(structuredClone(snapshot), null);
  const demand = owner === "$pool" ? poolElectricalDemand(snapshot) : null;
  const reference: PublishedCommandReference = { plan_id: first.plan_id, ...(demand ? { pool_planning_basis: "thermal" as const } : {}),
    slots: first.plans.priority.slots.map((slot, i) => demand
      ? { ...slot, pool_permitted: held[i], pool_command_w: held[i] ? demand.compressor_w + demand.auxiliary_w : 0,
        device_commands: { ...slot.device_commands, pool_pump: { type: "switch_schedule" as const, on_seconds: held[i] ? 900 : 0 } } }
      : { ...slot, ev_target_current_a: held[i] ? 16 : 0, device_commands: Object.fromEntries(Object.entries(slot.device_commands ?? {})
        .map(([key, command]) => [key, command.type === "variable_power" ? { ...command, value: held[i] ? 16 : 0 } : command])) }) };
  const result = plan(snapshot, reference);
  const capture = Date.parse(snapshot.captured_at);
  const hour = snapshot.slots.filter(slot => Date.parse(slot.start) < capture + HOUR).length;
  const states = result.plans.priority.slots.map(slot => owner === "$pool" ? slot.pool_permitted === true : (slot.ev_target_current_a ?? 0) > 0);
  const moved = !!result.planning_warnings?.some(warning => warning.code === "held_switch_moved");
  return { held: held.slice(0, hour), states: states.slice(0, hour), all: states, moved, starts: snapshot.slots.map(slot => Date.parse(slot.start) - capture) };
}
const switches = (states: boolean[], until: number) => states.filter((on, i) => i > 0 && i <= until && on !== states[i - 1]).length;

for (const owner of ["$pool", "$ev"] as const) {
  Deno.test(`a replan never adds a ${owner} switch to the held hour or brings one forward`, () => {
    let changed = 0;
    for (let seed = 1; seed <= TRIALS; seed++) {
      const t = trial(owner, seed);
      const show = `${owner} seed ${seed}: held ${t.held.map(Number).join("")}, planned ${t.states.map(Number).join("")}`;
      // The plan's own warning says that keeping the switch did not fit.
      if (t.moved) continue;
      for (let i = 0; i < t.held.length; i++) {
        assert(switches(t.states, i) <= switches(t.held, i), `${show}: more switches by quarter ${i}`);
        // A switch this close may already have happened when the plan arrives.
        if (t.starts[i] < LEAD) assert(t.states[i] === t.held[i], `${show}: quarter ${i} was about to happen`);
      }
      if (t.states.some((on, i) => on !== t.held[i])) changed++;
    }
    // The rule is only tested where the new plan wanted something else.
    assert(changed >= TRIALS / 10, `only ${changed} replans used the freedom`);
  });
}
