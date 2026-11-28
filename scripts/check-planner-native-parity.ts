import { compileRoomSearchIntent } from "../supabase/functions/_shared/planner-wasm/core.ts";
import { syntheticBooleanRoomForecast } from "../supabase/functions/_shared/room-network-search.fixture.ts";
import { HOUSEHOLD } from '../src/lib/planner-bench/household.ts';
import { builderRecipe } from "../supabase/functions/_shared/planner-wasm/ready-problem.ts";
import { assert, assertEquals } from "@std/assert";
import { causalCase, command, forecastProblem, problem } from "../tests/planner-wasm.fixture.ts";
import { loadWasmCandidate, readyProblem } from "../bench/wasm-planner.ts";
import recipe from "../planner-core/recipe.json" with { type: "json" };
import roomVectors from "../tests/room-heating-native.fixture.json" with { type: "json" };
import { nativePlanner } from "../supabase/functions/_shared/planner-wasm/runtime.ts";
import type { RoomThermostat } from "../supabase/functions/_shared/planner/thermostat.ts";
import type { RoomQuarter } from "../supabase/functions/_shared/room-heating-schedule.ts";

const root = new URL("..", import.meta.url).pathname;
const planner = await loadWasmCandidate(root);
const base = problem();
const committed = problem();
committed.initial.ev_kwh = 75;
committed.accepted = committed.slots.filter((s) => s.start_seconds < 3600).map((
  _,
  i,
) => command(i % 2 === 0));
committed.locked_through_seconds = 3600;
committed.heater.response = {
  kind: "bergvarme",
  startup: [
    { elapsed_seconds: 0, electric_fraction: .5, heat_fraction: 0 },
    { elapsed_seconds: 1200, electric_fraction: 1, heat_fraction: 1 },
  ],
};
const reservoir = structuredClone(committed);
reservoir.pool_store.response_time_constant_h = .675;
reservoir.initial.pool_pending_heat_kwh = 1.5;
reservoir.initial.pool_c = 29.7;
reservoir.accepted = reservoir.slots.filter(s => s.start_seconds < 3600).map((_, i) => command(i === 0 || i === 3));
const recovering = structuredClone(reservoir);
recovering.heater.source = {recovery_rate_per_h:.15,heat_loss_per_kwh:.02};
recovering.initial.pool_source_depletion_kwh = 9;
for (const input of [base, committed, reservoir, recovering, forecastProblem(), readyProblem(causalCase(), HOUSEHOLD)]) {
  input.work_grant = recipe.work_grant;
  input.recipe = builderRecipe(recipe);
  const process = new Deno.Command(
    `${root}/planner-core/target/release/shs-planner-core`,
    {
      stdin: "piped",
      stdout: "piped",
      stderr: "inherit",
    },
  ).spawn();
  const writer = process.stdin.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify(input)));
  await writer.close();
  const result = await process.output();
  if (!result.success) throw new Error("Native reference planner failed.");
  assertEquals(
    planner.plan(input).outcome,
    JSON.parse(new TextDecoder().decode(result.stdout)),
  );
}
console.log(
  "Native and Wasm commands, physical trajectories, accounts and work usage match exactly.",
);
for (const { name, input } of roomVectors) {
  const process = new Deno.Command(`${root}/planner-core/target/release/shs-planner-core`, {
    args: ["--room"], stdin: "piped", stdout: "piped", stderr: "inherit",
  }).spawn();
  const writer = process.stdin.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify(input)));
  await writer.close();
  const result = await process.output();
  if (!result.success) throw new Error(`Native room reference failed: ${name}`);
  assertEquals(nativePlanner().room({ ...input, thermostats: input.thermostats as RoomThermostat[],
    quarters: input.quarters as RoomQuarter[] }), JSON.parse(new TextDecoder().decode(result.stdout)).plan);
}
console.log("Native and Wasm room commands and physical trajectories match exactly.");

// Independent synthetic connected plants. Deterministic physics and stochastic
// cross-platform sampling have separate numerical validation contracts below.
const numerical = nativePlanner();
async function nativeCoupled(input: unknown, action: string) {
  const process = new Deno.Command(`${root}/planner-core/target/release/shs-planner-core`, {
    args: [action], stdin: "piped", stdout: "piped", stderr: "inherit",
  }).spawn();
  const writer = process.stdin.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify(input))); await writer.close();
  const result = await process.output();
  if (!result.success) throw new Error(`Native coupled reference failed: ${action}`);
  return JSON.parse(new TextDecoder().decode(result.stdout));
}
function guidanceRequest(coupled: ReturnType<typeof syntheticBooleanRoomForecast>, identity: string) {
  return { network: coupled.network,
    node_headers: coupled.beliefs.map(belief => numerical.roomNetworkHeader({belief})), seed: coupled.seed,
    identity, selected_hypotheses: coupled.beliefs.flatMap((belief, node) =>
      belief.hypotheses.map((hypothesis, index) => ({node,index,json:JSON.stringify(hypothesis)}))), max_work: 1000000 };
}
async function exactCoupledSearch(network: ReturnType<typeof syntheticBooleanRoomForecast>["network"],
  guidance: ReturnType<typeof numerical.roomNetworkGuidance>) {
  // Both engines consume the exact same immutable physical operators. This
  // checks binary choices, physical replay, lossless pages and integer work
  // independently of platform rounding in the preceding stochastic sampler.
  const searchInput = { network, catalog: guidance.catalog, pages: guidance.put_pages, max_work: 1000000 };
  const {network: fullNetwork,...windowInput} = searchInput;
  assertEquals(await nativeCoupled({...windowInput,intent:compileRoomSearchIntent(fullNetwork)},"--room-network-search"),
    {kind:"advanced",result:numerical.roomNetworkSearch(searchInput)});
}
const deterministic = syntheticBooleanRoomForecast(4);
for (const belief of deterministic.beliefs) {
  belief.thermal_noise_c2_per_h = 0;
  for (const hypothesis of belief.hypotheses) {
    hypothesis.incoming = hypothesis.incoming.map(edge => edge.kind === "constant" ? edge :
      {kind:"constant",from:edge.from,per_h:Math.exp(edge.mean_log_per_h)});
    hypothesis.posterior.log_rates = [];
    hypothesis.posterior.covariance = [[0,0],[0,0]];
  }
}
const deterministicInput = guidanceRequest(deterministic,"independent-synthetic-native-wasm-constant");
const deterministicGuidance = numerical.roomNetworkGuidance(deterministicInput);
assertEquals(await nativeCoupled(deterministicInput,"--room-network-guidance"),{kind:"advanced",result:deterministicGuidance});
await exactCoupledSearch(deterministic.network,deterministicGuidance);
console.log("Native and Wasm deterministic coupled operators, commands, pages and search work match exactly.");

const stochastic = syntheticBooleanRoomForecast(4);
const stochasticInput = guidanceRequest(stochastic,"independent-synthetic-native-wasm-stochastic");
const stochasticGuidance = numerical.roomNetworkGuidance(stochasticInput);
const nativeStochastic = await nativeCoupled(stochasticInput,"--room-network-guidance") as {
  kind: string; result: typeof stochasticGuidance;
};
assertEquals(nativeStochastic.kind,"advanced");
const {put_pages: nativePages,...nativeMetadata} = nativeStochastic.result;
const {put_pages: wasmPages,...wasmMetadata} = stochasticGuidance;
assertEquals(nativeMetadata,wasmMetadata);
assertEquals(nativePages.length,wasmPages.length);
function unpackCoefficientVector(value: unknown): number[] {
  assert(typeof value === "string","Expected a lossless packed coefficient vector");
  const bytes = Uint8Array.from(atob(value), character => character.charCodeAt(0));
  assertEquals(bytes.byteLength % 8,0);
  const view = new DataView(bytes.buffer);
  return Array.from({length:bytes.byteLength / 8},(_,i) => view.getFloat64(i * 8,true));
}
const coefficientFields = ["temperature","heat_carry","heat_gain","offset"] as const;
let maximumCoefficientDifference = 0;
for (let page = 0; page < nativePages.length; page++) {
  assertEquals(nativePages[page].key,wasmPages[page].key);
  const nativeValue = {...nativePages[page].value as Record<string,unknown>};
  const wasmValue = {...wasmPages[page].value as Record<string,unknown>};
  for (const field of coefficientFields) {
    const a = unpackCoefficientVector(nativeValue[field]), b = unpackCoefficientVector(wasmValue[field]);
    assertEquals(a.length,b.length);
    for (let i = 0; i < a.length; i++) {
      assert(Number.isFinite(a[i]) && Number.isFinite(b[i]));
      const difference = Math.abs(a[i] - b[i]);
      // Philox addresses are exact. Box–Muller's ln/sqrt/sin/cos can round
      // differently across native libm and Wasm. This bound is only for the
      // new cross-platform stochastic test, never a planner policy tolerance.
      const tolerance = 32 * Number.EPSILON * Math.max(Math.abs(a[i]),Math.abs(b[i]),Number.MIN_VALUE);
      assert(difference <= tolerance,`Stochastic operator ${nativePages[page].key}/${field}[${i}]: ${a[i]} versus ${b[i]}`);
      maximumCoefficientDifference = Math.max(maximumCoefficientDifference,difference);
    }
    delete nativeValue[field]; delete wasmValue[field];
  }
  assertEquals(nativeValue,wasmValue);
}
await exactCoupledSearch(stochastic.network,stochasticGuidance);
console.log(`Native and Wasm stochastic guidance coefficients agree within 32 machine epsilons (max absolute difference ${maximumCoefficientDifference}); shared-operator search matches exactly.`);
