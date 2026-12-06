import { assertEquals } from 'jsr:@std/assert@1';
import { planRefreshError, readPlanRefresh } from './plan-refresh.ts';
import { haRuntimeStatus, type HaRuntime } from './ha-runtime.ts';
import { storedPlan } from '../../../supabase/functions/_shared/stored-plan.ts';
import type { OptimisationPlan } from './contracts.ts';
import { replayPlanSelection } from './plan-replay.ts';

const now = Date.parse('2026-09-11T13:15:00Z');
const runtime: HaRuntime = {
  observed_at: new Date(now).toISOString(), plan_id: 'latest-plan', state: 'ready',
  reason: 'A validated plan is available', binding_until: new Date(now + 3600000).toISOString(),
  valid_until: new Date(now + 3600000).toISOString(), recovering: false, retry_at: null, last_error: null,
};
const metadata = { plan_id: 'latest-plan', ha_runtime: runtime, ha_runtime_received_at: new Date(now).toISOString() };

Deno.test('the portal reads real producer plans including the battery schema upgrade', async () => {
  for (const name of ['schema-6-dispatched-ev-plan', 'schema-8-battery-plan']) {
    const fixture = JSON.parse(await Deno.readTextFile(new URL(`../../../contracts/ha-api/fixtures/${name}.json`, import.meta.url)));
    const result = readPlanRefresh({ ...metadata, plan: fixture.plan });
    assertEquals(result.unsupported, false);
    assertEquals(result.current?.plan, fixture.plan);
  }
});

Deno.test('the portal reads format 12 and checks its mixed-mode structure', async () => {
  const fixture = JSON.parse(await Deno.readTextFile(new URL(
    '../../../contracts/ha-api/fixtures/schema-10-mixed-mode-plan.json', import.meta.url,
  )));
  const plan = { ...fixture.plan, schema_version: 12 };
  assertEquals(readPlanRefresh({ ...metadata, plan }).unsupported, false);
  assertEquals(readPlanRefresh({ ...metadata, plan }).current?.plan, plan);
  assertEquals(readPlanRefresh({ ...metadata, plan: { ...plan, operating_scope: undefined } }).unsupported, true);
  assertEquals(readPlanRefresh({ ...metadata, plan: { ...plan, execution_plan: null } }).unsupported, true);
});

Deno.test('the portal restores persisted execution copies before chart and replay consumers read the plan', async () => {
  const fixture = JSON.parse(await Deno.readTextFile(new URL(
    '../../../contracts/ha-api/fixtures/schema-10-mixed-mode-plan.json', import.meta.url,
  ))).plan as OptimisationPlan;
  const projection: NonNullable<OptimisationPlan['thermal_projection']> = {
    source: 'synthetic_season_fixture', season: 'winter', slot_minutes: 15,
    starts: [], outdoor_temperature_c: [], planned_total_power_w: [], unplanned_total_power_w: [], zones: [],
  };
  for (const sharedProjection of [true, false]) {
    // Current plans share the projection; existing stored plans can have it only at the top level.
    const generated: OptimisationPlan = { ...fixture, schema_version: 12, thermal_projection: projection,
      execution_plan: { ...fixture.execution_plan!, ...(sharedProjection ? { thermal_projection: projection } : {}) } };
    const persisted = JSON.parse(JSON.stringify(storedPlan(generated)));
    assertEquals(persisted.execution_plan, undefined);
    const refreshed = readPlanRefresh({ ...metadata, plan: persisted });
    assertEquals(refreshed.current?.plan, generated, 'Storage encoding must not reach portal consumers');
    assertEquals(refreshed.runtime, metadata);
    const slot = generated.plans.priority.slots[1];
    const replay = replayPlanSelection(refreshed.current!.plan, 'priority', slot.start);
    const { thermal_projection: expectedProjection, ...expectedOutput } = generated;
    assertEquals(replay.expected.planner_output, expectedOutput);
    assertEquals(replay.expected.thermal_projection, expectedProjection);
    assertEquals(replay.expected.selected_quarter, slot);
    assertEquals(persisted.execution_plan, undefined, 'Reading does not mutate the cached database row');
  }
});

Deno.test('an unreadable replacement is rejected while preserving fresh HA readiness', () => {
  const result = readPlanRefresh({ ...metadata, plan: { schema_version: 99 } });
  assertEquals(result.current, null);
  assertEquals(result.unsupported, true);
  assertEquals(haRuntimeStatus(result.runtime!, now).state, 'ready');
  assertEquals(result.runtime?.plan_id, 'latest-plan');
});

Deno.test('a malformed payload cannot masquerade as a readable schema-8 plan', () => {
  assertEquals(readPlanRefresh({ ...metadata, plan: {schema_version: 8} }).unsupported, true);
});

Deno.test('a deleted plan clears both the chart and its readiness report', () => {
  assertEquals(readPlanRefresh(null), { current: null, runtime: null, unsupported: false });
});

Deno.test('plain API errors have readable messages', () => {
  assertEquals(planRefreshError({ message: 'Database temporarily unavailable', code: '503' }), 'Database temporarily unavailable');
  assertEquals(planRefreshError(new Error('Disconnected')), 'Disconnected');
  assertEquals(planRefreshError({}), 'The energy plan could not be refreshed. Please try again.');
});
