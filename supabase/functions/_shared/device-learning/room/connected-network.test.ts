import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { syntheticConnectedNetwork, syntheticConnectedResponse } from "../../connected-exchange.fixture.ts";
import { advanceConnectedRoomFit, beginConnectedRoomFit } from "./connected-response.ts";

// This long simulation gets its own Deno worker so it can start alongside the shorter fits.
Deno.test("repeated independent heating and exchange regimes separate heater storage from learned persistence", () => {
  const { rows } = syntheticConnectedNetwork(30, 24), evidence = { fullRows: rows, trainingRows: rows.slice(0, 20 * 96) };
  let progress = beginConnectedRoomFit(evidence, { peers: ["peer"], observedOnly: false, ratedPowerW: 850,
    basis: { ...syntheticConnectedResponse().basis, history_to: new Date(30 * 86400_000).toISOString() } });
  while (progress.stage !== "complete") progress = advanceConnectedRoomFit(evidence, progress, 100);
  const model = progress.result?.response;
  assert(model && model.thermal.heater);
  assertAlmostEquals(model.thermal.outdoor_per_h, .04, .012);
  assertAlmostEquals(model.thermal.heater.gain_c_per_wh, .001, .0002);
  assertAlmostEquals(model.thermal.heater.lag_h, 1, .3);
  const edge = model.incoming[0]; assertEquals(edge.kind, "log_ou");
  if (edge.kind === "log_ou") assertAlmostEquals(1 / edge.reversion_per_h, 24, 12);
  assert(progress.validationAdaptive! < progress.validationStatic!);
  assertEquals(model.evidence.heater_identified, true);
});
