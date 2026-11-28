import { assertAlmostEquals, assertEquals } from "@std/assert";
import { nativePlanner } from "./planner-wasm/runtime.ts";
import { syntheticJointRoomForecast } from "./room-network-forecast.fixture.ts";

/** Independently synthetic uncertain plant, not a household replay. */
function uncertainBooleanRoom() {
  const input = syntheticJointRoomForecast(2, 0, 1);
  const { network } = input;
  network.nodes = network.nodes.slice(0, 1);
  network.rooms = network.rooms.slice(0, 1);
  network.stage = 0;
  network.headroom_w.fill(1000);
  network.surplus_w.fill(0);
  const node = network.nodes[0];
  Object.assign(node, { start_c: 20, start_stored_heat_c: 0, outdoor_per_h: 0,
    gain_c_per_wh: [0.001, 0.001, 0.001, 0.001], lag_h: 0,
    forcing_c_per_h: [0, 0, 0, 0], incoming: [] });
  const room = network.rooms[0];
  room.input.thermostats = [];
  room.input.interval_heaters = [{ kind: "fixed", on_w: 1000 }];
  for (const q of room.input.quarters) {
    q.relay_w = [1000]; q.fixed_relays = [null]; q.fixed_targets_c = [];
    q.required_c = 21; q.maximum_c = 21.5; q.maximum_w = 1000;
  }
  const program = (on: boolean) => ({ power_w: [], thermostat_w: [],
    targets_c: [[], [], [], []], relays_on: [[on], [on], [on], [on]],
    temperature_c: [], shortfall_c: [], room_targets_c: [21, 21, 21, 21] });
  network.accepted = [program(true)];
  network.literal = [program(false)];
  input.beliefs = [{ bounded_thermal: false, thermal_noise_c2_per_h: 0,
    hypotheses: [[0.9, 19.8], [0.1, 22.2]].map(([weight, temperature]) => ({
      log_weight: Math.log(weight), incoming: [], posterior: {
        through_ms: 0, temperature_c: temperature, stored_heat_c: 0, observations: 1, log_rates: [], covariance: [[0, 0], [0, 0]],
      },
    })),
  }];
  input.target_trajectories = 64;
  input.max_minute_steps = 100000;
  return input;
}

Deno.test("expected upper policy permits useful recovery despite an individually warm uncertainty path", () => {
  const input = uncertainBooleanRoom(), planner = nativePlanner();
  const advanced = planner.roomNetworkAdvance(input);
  assertEquals(advanced.reached_target, true);
  const output = planner.roomNetworkFinalize({ network: input.network, work: advanced.work });
  assertEquals(output.selection, "proposal");
  assertEquals(output.plans[0].relays_on, [[true], [true], [true], [true]]);
  assertEquals(output.plans[0].temperature_c.every(t => t <= 21.5), true);
  assertEquals(output.plans[0].shortfall_c.reduce((a, b) => a + b, 0) <
    output.literal[0].shortfall_c.reduce((a, b) => a + b, 0), true);
  // Every complete ON hour adds exactly 1 C, including to the 22.2 C path.
  assertAlmostEquals(output.temperature_c[0][3] - output.literal[0].temperature_c[3], 1, 1e-10);
  assertEquals(advanced.work.statistics.infeasible, [0, 0, 0]);
});

Deno.test("expected overheating still rejects the entire added-heat proposal", () => {
  const input = uncertainBooleanRoom(), planner = nativePlanner();
  input.network.nodes[0].gain_c_per_wh.fill(0.004);
  const advanced = planner.roomNetworkAdvance(input);
  const output = planner.roomNetworkFinalize({ network: input.network, work: advanced.work });
  assertEquals(output.selection, "literal");
  assertEquals(output.plans[0].relays_on, [[false], [false], [false], [false]]);
  assertEquals(advanced.assessment.proposal_rejection?.kind, "upper_temperature");
});

Deno.test("an electrically impossible literal cannot raise the expected overheating allowance", () => {
  for (const literalFits of [false, true]) {
    const input = uncertainBooleanRoom(), planner = nativePlanner();
    // A deliberately invalid comparison program must never justify otherwise
    // avoidable heat. The control changes only its available electrical capacity.
    input.beliefs[0].hypotheses.forEach(h => { h.posterior.temperature_c = 22; });
    input.network.headroom_w.fill(literalFits ? 2000 : 1000);
    const room = input.network.rooms[0];
    room.input.interval_heaters = [{kind:"fixed",on_w:1000},{kind:"fixed",on_w:1000}];
    for (const q of room.input.quarters) {
      q.relay_w = [1000,1000]; q.fixed_relays = [null,null]; q.maximum_w = 2000;
    }
    input.network.literal![0].relays_on = [[true,true],[true,true],[true,true],[true,true]];
    input.network.accepted![0].relays_on = [[true,false],[true,false],[true,false],[true,false]];
    const advanced = planner.roomNetworkAdvance(input);
    const output = planner.roomNetworkFinalize({network:input.network,work:advanced.work});
    assertEquals(output.selection, literalFits ? "proposal" : "mandatory");
    assertEquals(output.plans[0].relays_on, Array.from({length:4},()=>literalFits ? [true,false] : [false,false]));
    assertEquals(advanced.work.statistics.infeasible[1] > 0, !literalFits);
  }
});
