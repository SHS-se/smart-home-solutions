import { assert, assertEquals, assertThrows } from "@std/assert";
import { createWasmPlanner } from "./planner-wasm/core.ts";
import { SOLVER_BASE64 } from "./planner-wasm/solver-bytes.ts";
import { syntheticBooleanRoomForecast } from "./room-network-search.fixture.ts";
import type { NativeRoomNetworkSelectedHypothesis, NativeRoomSearchPage, NativeRoomSearchWork } from "./room-network-contract.ts";
const bytes = Uint8Array.from(atob(SOLVER_BASE64), character => character.charCodeAt(0));

function run(cold: boolean, corruptOnce = false) {
  const input = syntheticBooleanRoomForecast(), warm = createWasmPlanner(bytes, () => 0);
  const identity = "independent-synthetic-wrapper-cache";
  const hypotheses: NativeRoomNetworkSelectedHypothesis[] = input.beliefs.flatMap((belief, node) =>
    belief.hypotheses.map((h, index) => ({ node, index, json: JSON.stringify(h) })));
  const guide = warm.roomNetworkGuidance({ network: input.network,
    node_headers: input.beliefs.map(belief => warm.roomNetworkHeader({belief})),
    seed: input.seed, identity, selected_hypotheses: hypotheses, max_work: 1000000 });
  assert(guide.complete);
  const store = new Map(guide.put_pages.map(page => [page.key, page.value]));
  let work: NativeRoomSearchWork | undefined, keys: string[] = [], reads = 0;
  for (let call = 0; call < 10000; call++) {
    const planner = cold ? createWasmPlanner(bytes, () => 0) : warm;
    const pages: NativeRoomSearchPage[] = keys.map(key => { assert(store.has(key)); return {key, value: store.get(key)}; });
    reads += keys.filter(key => key.includes("/guidance/")).length;
    if (corruptOnce && work) {
      assertThrows(() => planner.roomNetworkSearch({ network: input.network, catalog: guide.catalog,
        work: {...work, identity: "different-capture"}, pages, max_work: 17 }));
      corruptOnce = false;
    }
    const next = planner.roomNetworkSearch({ network: input.network, catalog: guide.catalog, work, pages, max_work: 17 });
    for (const page of next.put_pages) {
      if (store.has(page.key)) assertEquals(store.get(page.key), page.value);
      store.set(page.key, page.value);
    }
    if (next.complete) return { candidates: next.candidates, witness: next.witness, cursor: next.work.cursor, reads };
    work = JSON.parse(JSON.stringify(next.work)); keys = next.requests;
  }
  throw new Error("Synthetic search did not finish");
}
Deno.test("warm search wrappers reuse immutable operators with exactly the cold-instance result", () => {
  const cold = run(true), warm = run(false);
  assertEquals(warm.candidates, cold.candidates);
  assertEquals(warm.witness, cold.witness);
  assertEquals(warm.cursor, cold.cursor);
  assert(warm.reads < cold.reads, `${warm.reads} operator reads should be fewer than ${cold.reads}`);
});
Deno.test("a rejected search continuation invalidates its cache without changing the resumed program", () => {
  const expected = run(false), resumed = run(false, true);
  assertEquals(resumed.candidates, expected.candidates);
  assertEquals(resumed.witness, expected.witness);
  assertEquals(resumed.cursor, expected.cursor);
});
