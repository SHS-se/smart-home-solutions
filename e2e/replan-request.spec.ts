import { TEST_DEVICE_COLOURS } from './helpers/device-colours';
import { runRulesPlanner } from "../supabase/functions/_shared/run-rules-planner.ts";
import { captureRulesPlanningInput } from '../supabase/functions/_shared/rules-planning-capture.ts';
import { resolveRulePolicy } from '../supabase/functions/_shared/planner-wasm/rule-policy.ts';
/**
 * "Planera om nu", fully local — no real backend.
 *
 * The button used to re-solve the snapshot stored beside the plan, and failed
 * with `captured_at must describe a fresh snapshot` whenever that snapshot had
 * aged past the planner's fifteen-minute limit — which is most of every
 * quarter. It now records a request the house answers with fresh measurements,
 * so what a person sees after pressing it is a wait rather than a result.
 *
 * The rules behind that wait have unit tests. What they cannot reach is the
 * part that failed before: pressing the button and being told something true.
 *
 * Run with a local dev server:
 *   E2E_BASE_URL=http://localhost:8080 npx playwright test e2e/replan-request.spec.ts
 */
import { test, expect, type BrowserContext, type Page } from '../playwright-fixture';
import { CAPTURED_AT, snapshot } from '../src/lib/energy-shift/optimisation-snapshot.fixture';

import { mixedModeSnapshot } from '../scripts/generate-ha-plan-fixture';
import { readFileSync } from 'node:fs';
const mixedModeFixture = JSON.parse(readFileSync(new URL('../contracts/ha-api/fixtures/schema-9-mixed-mode-plan.json', import.meta.url), 'utf8'));
import { baselineFixture } from '../src/lib/home-baseline/fixture';
import { mockRoiHistory, expectRoiMonths, readSek } from './helpers/roi-history';
import { portalDelta } from './helpers/portal-delta';
import { isTestWebsite } from './helpers/environment';

const CUSTOMER_ID = '11111111-2222-4333-8444-555555555555';
const CUSTOMER_USER_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const HOME_ID = 'cccccccc-dddd-4eee-8fff-111111111111';
const REQUEST_ID = '2f1c0c74-9d31-4f0e-9a45-9c6f2f5f0a11';

// Solved at the snapshot's own capture time, which is also the clock the browser
// is pinned to below: a plan the page considers current, as in service.
const PLAN = runRulesPlanner({ snapshot: snapshot(), now: (new Date(CAPTURED_AT)).toISOString(), price_archive: [] }).plan;

function withoutRulePoints(plan:typeof PLAN):typeof PLAN {
 const copy=structuredClone(plan);
 for(const scenario of Object.values(copy.plans)) for(const slot of scenario.slots) delete slot.rule_points;
 return copy;
}

async function expectTestPlanStatus(page: Page) {
  await expect(page.getByTestId('test-plan-status')).toContainText(/TEST styr inte Home Assistant|TEST does not control Home Assistant/);
  await expect(page.getByTestId('test-plan-status')).toContainText(/produktionsmiljöns plan|production plan/);
  await expect(page.getByTestId('ha-plan-identity')).toHaveCount(0);
  await expect(page.getByText(/Annan plan i HA|Different plan in HA|Senast rapporterad redo i HA|Last reported ready in HA/)).toHaveCount(0);
}

function fakeJwt(sub: string, email: string, expiresAt: number): string {
  const enc = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  return [
    enc({ alg: 'HS256', typ: 'JWT' }),
    enc({ sub, email, aud: 'authenticated', role: 'authenticated', exp: expiresAt, iat: now }),
    'x'.repeat(43),
  ].join('.');
}

interface ReplanColumns {
  replan_request_id: string | null;
  replan_requested_at: string | null;
  replan_completed_request_id: string | null;
  replan_error: string | null;
  replan_recommendations?: Array<{key: string; reason: string; occurred_at: string}>;
}

const idle: ReplanColumns = {
  replan_request_id: null,
  replan_requested_at: null,
  replan_completed_request_id: null,
  replan_error: null,
};

/**
 * The row as the portal reads it, with the replan columns under the test's
 * control. Held in a mutable cell so pressing the button can change what the
 * next read returns, which is the whole behaviour being checked.
 */
interface MockPlanState {
  accuracyReads?: Array<{known: string | null; state: string; bytes: number}>;
  log?: Array<Record<string, unknown>>;
  accuracy?: Record<string, unknown>;
  inputAccuracy?: Record<string, unknown>;
  client?: { integration_version: string | null; app_version: string | null };
  row: ReplanColumns;
  reportedPlanId?: string;
  reportedValidUntil?: string;
  acknowledgement?: { status: 'pending' | 'accepted' | 'rejected'; message: string | null; version: string | null };
  publishedPlan?: typeof PLAN;
  unsupportedPlan?: boolean;
  refreshing?: boolean;
  readError?: boolean;
  history?: Array<{ start_ts: string; total_load_kwh: number }>;
  deviceHistory?: Array<{ start_ts: string; device_energy_kwh: Record<string, number> }>;
  poolHistory?: Array<{ start_ts: string; water_temperature_c: number }>;
  roomHistory?: Array<{ start_ts: string; room_key: string; room_name: string; room_temperature_c: number }>;
  devices?: Array<Record<string, unknown>>;
}

async function mockBackend(context: BrowserContext, replan: MockPlanState, plan = PLAN, planSnapshot = snapshot()) {
  const savedColours = new Map<string, string>();
  let accuracyIdentity = '';
  let accuracyRevision: string | null = null;
  const nowIso = new Date().toISOString();
  // Reloading ROI uses the historical fixture's fixed clock, which can be ahead
  // of the test runner. Keep mocked sessions valid on both clocks.
  const expiresAt = Math.floor(Math.max(Date.now(), Date.parse(baselineFixture().end)) / 1000) + 3600;
  const email = 'ana@example.com';
  const user = {
    id: CUSTOMER_USER_ID,
    email,
    aud: 'authenticated',
    role: 'authenticated',
    email_confirmed_at: nowIso,
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: {},
    created_at: nowIso,
    updated_at: nowIso,
  };

  await context.route('**/auth/v1/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/token')) {
      await route.fulfill({
        json: {
          access_token: fakeJwt(CUSTOMER_USER_ID, email, expiresAt),
          token_type: 'bearer',
          expires_in: 3600,
          expires_at: expiresAt,
          refresh_token: 'fake-refresh-token',
          user,
        },
      });
    } else if (url.pathname.endsWith('/user')) {
      await route.fulfill({ json: user });
    } else {
      await route.fulfill({ json: {} });
    }
  });

  await context.route('**/functions/v1/**', async route => {
    // The customer has an active subscription: without one the page is not shown (EnergyModeling.tsx).
    if (route.request().url().includes('check-subscription')) {
      await route.fulfill({ json: { subscribed: true, subscription_end: null } });
      return;
    }
    if (!route.request().url().includes('energy-optimisation-replan')) {
      await route.fulfill({ json: {} });
      return;
    }
    // What the edge function does: record the request and acknowledge it. No
    // plan comes back, because no plan can be built from here.
    replan.row = {
      replan_request_id: REQUEST_ID,
      replan_requested_at: CAPTURED_AT,
      replan_completed_request_id: null,
      replan_error: null,
    };
    await route.fulfill({
      status: 202,
      json: { status: 'queued', replan_request_id: REQUEST_ID },
    });
  });
  await context.route('**/storage/v1/**', route => route.fulfill({ json: [] }));

  await context.route('**/rest/v1/**', async route => {
    const shown = replan.publishedPlan ?? plan;
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/rpc/read_energy_forecast_accuracy')) {
      const report = replan.accuracy ?? null;
      const identity = JSON.stringify(report);
      if (identity !== accuracyIdentity) {
        accuracyIdentity = identity;
        accuracyRevision = report ? crypto.randomUUID() : null;
      }
      const known = route.request().postDataJSON().p_known_revision;
      const reply = !report ? {state: 'missing', revision: null}
        : known === accuracyRevision ? {state: 'unchanged', revision: accuracyRevision}
        : {state: 'changed', revision: accuracyRevision, report};
      replan.accuracyReads?.push({known, state: reply.state, bytes: JSON.stringify(reply).length});
      await route.fulfill({json: reply});
      return;
    }
    if (url.pathname.endsWith('/rpc/get_energy_portal_delta')) {
      if (replan.readError) {
        await route.fulfill({ status: 503, json: { message: 'Database temporarily unavailable' } });
        return;
      }
      await route.fulfill({ json: { ...portalDelta(route.request().postDataJSON().p_known, {
        current: {
          home_id: HOME_ID,
          captured_at: CAPTURED_AT,
          updated_at: CAPTURED_AT,
          plan_id: shown.plan_id,
          generation_request_id: REQUEST_ID,
          plan_schema_version: shown.schema_version,
          ha_runtime: replan.reportedPlanId ? {
            plan_id: replan.reportedPlanId, observed_at: CAPTURED_AT, state: 'ready',
            reason: 'A validated plan is available', binding_until: shown.binding_until,
            valid_until: replan.reportedValidUntil ?? shown.valid_until, recovering: replan.refreshing ?? false, retry_at: null, last_error: null,
            ...(replan.inputAccuracy ? {input_accuracy: replan.inputAccuracy} : {}),
            ...(replan.client ? {client: replan.client} : {}),
          } : null,
          ha_runtime_received_at: replan.reportedPlanId ? CAPTURED_AT : null,
          ha_ack_status: replan.acknowledgement?.status ?? 'accepted',
          ha_acknowledged_at: CAPTURED_AT,
          ha_integration_version: replan.acknowledgement?.version ?? null,
          ha_ack_request_id: null,
          ha_ack_error: replan.acknowledgement?.message ? { message: replan.acknowledgement.message } : null,
          ...replan.row,
        },
        plan: replan.unsupportedPlan ? { ...shown, schema_version: 999 } : shown,
        devices: [...new Map([
          ...shown.device_models.map(device => ({ id: device.key, device_key: device.key, statistic_id: device.statistic_id, name: device.name,
            category: device.category, planning_role_override: device.planning_role, control_type_override: device.control_type,
            load_type_override: device.load_type, mapping_summary: {}, mapping_status: 'ready', mapped_control_type: device.control_type })),
          ...(replan.devices ?? []),
        ].map(device => [device.device_key, device])).values()].map(device => {
          const key = device.device_key as string;
          if (!savedColours.has(key)) savedColours.set(key, TEST_DEVICE_COLOURS[savedColours.size]);
          return { retired_at: null, ...device, colour: device.colour ?? savedColours.get(key) };
        }),
      }),
      device_actuals: {
        upserts: (replan.deviceHistory ?? []).map(row => ({ row, hash: JSON.stringify(row) })), removed: [],
      },
      actuals: {
        upserts: (replan.history ?? []).map(row => ({ row, hash: JSON.stringify(row) })), removed: [],
      } } });
      return;
    }
    if (url.pathname.endsWith('/rpc/get_energy_planning_replay')) {
      const args = route.request().postDataJSON();
      expect(args).toEqual({ p_home_id: HOME_ID, p_plan_id: shown.plan_id });
      const input = captureRulesPlanningInput({ snapshot: planSnapshot, now: shown.issued_at,
        price_archive: [], resolved_price_outlook: shown.price_outlook },
        { plan_id: 'synthetic-accepted-reference', slots: [] }, resolveRulePolicy(), { battery: null });
      await route.fulfill({ json: { input, snapshot_hash: 'synthetic-archive-hash',
        planner_version: input.model_version, runtime_version: 'synthetic-runtime' } });
      return;
    }
    if (url.pathname.includes('/rpc/')) {
      // The quarter-series readers return rows; access checks return a boolean.
      await route.fulfill({
        json: url.pathname.includes('get_energy_optimisation') ? [] : false,
      });
      return;
    }
    const table = url.pathname.split('/').pop() || '';
    const rows: Record<string, unknown>[] = table === 'staff_users'
      ? []
      : table === 'customers_with_identity'
      ? [{ id: CUSTOMER_ID, user_id: CUSTOMER_USER_ID, name: 'Ana', primary_home_id: HOME_ID }]
      : table === 'customers'
      ? [{ id: CUSTOMER_ID, primary_home_id: HOME_ID }]
      : table === 'energy_planning_log'
      ? (replan.log ?? []).filter(row =>
        (!url.searchParams.has('sequence') || Number(row.sequence) < Number(url.searchParams.get('sequence')!.slice(3))) &&
        Date.parse(String(row.occurred_at)) >= Date.parse(url.searchParams.get('occurred_at')!.slice(4)))
        .sort((a,b) => Number(b.sequence)-Number(a.sequence)).slice(0,Number(url.searchParams.get('limit') ?? 50))
      : table === 'energy_optimisation_pool_slots'
      ? replan.poolHistory ?? []
      : table === 'energy_optimisation_thermal_slots'
      ? (replan.roomHistory ?? []).filter(row => !url.searchParams.has('room_key') || url.searchParams.get('room_key')!.includes(row.room_key))
      : [];
    const single = (route.request().headers().accept || '').includes('vnd.pgrst.object');
    await route.fulfill({
      status: single && rows.length === 0 ? 406 : 200,
      contentType: 'application/json',
      body: JSON.stringify(single ? rows[0] ?? null : rows),
    });
  });
}

function logRow(sequence:number,patch:Record<string,unknown>={}) {
  const at=new Date(Date.parse(CAPTURED_AT)-(100-sequence)*30*60000).toISOString();
  return {id:'log-'+sequence,sequence,home_id:HOME_ID,customer_id:CUSTOMER_ID,event_key:'test-'+sequence,
    occurred_at:at,last_seen_at:at,kind:'planning',severity:'info',state:'accepted',occurrences:1,
    reason:{reason:'manual_replan_button'},details:{},...patch};
}

const replanButton = /Planera om nu|Replan now/;

test.describe('requesting a replan', () => {
  let replan: MockPlanState;

  test.beforeEach(async ({ context, page }) => {
    replan = { row: { ...idle } };
    // The fixture snapshot is dated, and a plan is only shown while it is
    // current. Pinning the clock to its capture time keeps the timers running
    // while making the plan on file the one this house is executing.
    await page.clock.setFixedTime(new Date(CAPTURED_AT));
    await mockBackend(context, replan);
    // Auth is intercepted, so the form is just how the app is told a session
    // exists — nothing here is a credential.
    await page.goto('/login');
    await page.fill('#email', 'whoever@example.com');
    await page.fill('#password', 'mock-password');
    await page.getByRole('button', { name: 'Logga in' }).click();
    await page.waitForURL(url => !url.pathname.endsWith('/login'));
  });

  test('Log tab explains a planning failure and supports keyboard navigation', async ({page}, testInfo) => {
    replan.log = [logRow(100,{state:'failed',severity:'error',
      reason:{changes:[{owner:'$battery',cause:'battery_energy_shortfall',magnitude:.225,persistence_ms:120000}]},
      details:{detail:'Solver could not complete'}}),logRow(99,{kind:'exchange',state:'received',occurrences:4,
      reason:{code:'ha_data_received'},details:{counts:{actuals:48,thermal:384}},
      last_seen_at:new Date(Date.parse(CAPTURED_AT)-15*60000).toISOString()}),
      logRow(98,{kind:'warning',state:'observed',severity:'warning',occurrences:3,
        reason:{message:'Pool temperature sensor unavailable',consequence:'Check the sensor connection.'}})];
    await page.goto('/portal/energy-modeling?tab=plan');
    const tab=page.getByRole('tab',{name:/^Logg$|^Log$/});
    await tab.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/tab=log/);
    const history=page.getByRole('list',{name:/Planeringslogg|Planning log/});
    await expect(history).toContainText('0.225 kWh (2 min)');
    await expect(history).toContainText(/Misslyckades|Failed/);
    await history.locator('summary').first().click();
    await expect(history).toContainText('Solver could not complete');
    await expect(history).toContainText(/4 överföringar|4 batches/);
    await expect(history).toContainText('432');
    await page.getByRole('button',{name:'Toggle language'}).click();
    await page.screenshot({path:testInfo.outputPath('planning-log-desktop.png')});
    await page.reload();
    await expect(page.getByRole('tab',{name:/^Logg$|^Log$/})).toHaveAttribute('data-state','active');
    await page.setViewportSize({width:375,height:812});
    await expect(page.getByRole('region',{name:/Planeringshändelser|Planning events/})).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
    const tabBounds=await page.getByRole('tab',{name:/^Logg$|^Log$/}).boundingBox();
    const stripBounds=await page.getByRole('tablist').boundingBox();
    expect(tabBounds!.x+tabBounds!.width).toBeLessThanOrEqual(stripBounds!.x+stripBounds!.width);
    await page.getByRole('button',{name:'Toggle language'}).click();
    await page.screenshot({path:testInfo.outputPath('planning-log-mobile.png')});
  });

  test('Log paginates the 72-hour window without losing older entries or showing expired activity', async ({page}) => {
    replan.log = Array.from({length:75},(_,i)=>logRow(100-i));
    replan.log.unshift(logRow(101,{occurred_at:new Date(Date.parse(CAPTURED_AT)-73*3600000).toISOString(),
      reason:{message:'Expired log entry'}}));
    await page.goto('/portal/energy-modeling?tab=log');
    const log=page.getByRole('list',{name:/Planeringslogg|Planning log/});
    await expect(log.locator('time')).toHaveCount(50);
    const region=page.getByRole('region',{name:/Planeringshändelser|Planning events/});
    await region.focus();
    await page.keyboard.press('End');
    await page.getByRole('button',{name:/Visa äldre händelser|Show older events/}).click();
    await expect(log.locator('time')).toHaveCount(75);
    await expect(page.getByText('Expired log entry')).toHaveCount(0);
    await expect(page.getByRole('button',{name:/Visa äldre händelser|Show older events/})).toHaveCount(0);
  });

  test('Log has a clear empty state', async ({page}) => {
    await page.goto('/portal/energy-modeling?tab=log');
    await expect(page.getByText(/Inga planeringshändelser under de senaste 72 timmarna|No planning activity in the last 72 hours/)).toBeVisible();
  });

  test('a full ROI month completes with bounded native projection memory', async ({ context, page }) => {
    test.setTimeout(300_000);
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID, { from: '2026-07', to: '2026-07' });
    history.fixture.snapshot.device_physics = baselineFixture().snapshot.device_physics;
    history.fixture.snapshot.device_physics!.pool!.store.response_time_constant_h = .675;
    // Model finite browser Wasm resources deterministically. A month formerly
    // created thousands of projection memories; daily optimizer solves stay private.
    await context.route('**/assets/worker-*.js', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, body: `let instances = 0;
        WebAssembly.Instance = new Proxy(WebAssembly.Instance, { construct(target, args) {
          if (++instances > 150) throw new Error('Monthly ROI exhausted native instance budget');
          return Reflect.construct(target, args);
        }});\n${await response.text()}` });
    });
    await page.clock.setFixedTime(new Date(Date.parse(history.fixture.end) + 900_000));
    await page.goto('/portal/energy-modeling?tab=savings');
    await expectRoiMonths(page, '(1/1)');
    const month = history.saved()!.months['2026-07'].ledger;
    expect(month.quarters).toBe(31 * 96);
    expect(month.replay.solves).toBeGreaterThan(30);
    expect(Number.isFinite(month.modeled.baselineBill.totalSek)).toBe(true);
    expect(Number.isFinite(month.modeled.schedulerBill.totalSek)).toBe(true);
  });

  test('equipment trials rerun solar, inverter and battery physics without replacing the saved home report', async ({ context, page }, testInfo) => {
    test.setTimeout(300_000);
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID, { from: '2026-09', to: '2026-09' });
    await page.clock.setFixedTime(new Date(Date.parse(history.fixture.end) + 900_000));
    await page.goto('/portal/energy-modeling?tab=savings');
    await expectRoiMonths(page, '(1/1)');
    const installedReport = JSON.stringify(history.saved());
    const currentTotal = await page.getByTestId('scheduler-totals').textContent();
    const reads = history.reads();
    await page.getByTestId('comparison-settings').locator('summary').click();
    await expect(page.getByTestId('roi-equipment')).toContainText(/nameplate sizes are missing|storlek saknas/);
    await expect(page.getByTestId('roi-equipment-apply')).toBeDisabled();
    await page.locator('#roi-currentArray').fill('4');
    await page.locator('#roi-currentInverter').fill('3');
    await page.locator('#roi-array').fill('8');
    await page.locator('#roi-inverter').fill('0.3');
    await page.locator('#roi-battery').fill('-1');
    await expect(page.getByTestId('roi-equipment-apply')).toBeDisabled();
    await page.locator('#roi-battery').fill('0.2');
    await page.getByTestId('roi-equipment-apply').click();
    await expect(page.getByTestId('savings-assumptions')).toContainText('8 kWp · 0.3 kW AC');
    await expectRoiMonths(page, '(1/1)');
    await expect(page.getByTestId('roi-equipment-saving-with-shs')).toContainText('SEK');
    await expect(page.getByTestId('roi-equipment-comparison')).toContainText(/1\/1/);
    await expect(page.getByTestId('roi-equipment-comparison')).toContainText(/history cannot quantify|inte går att beräkna/);
    expect(history.reads()).toBeGreaterThan(reads);
    expect(JSON.stringify(history.saved())).toBe(installedReport);
    await page.getByTestId('scheduler-month-2026-09').getByRole('button', { name: /View graph|Visa graf/ }).click();
    await expect(page.getByTestId('baseline-net-cost')).toContainText('SEK');
    const downloadReady = page.waitForEvent('download');
    await page.getByRole('button', { name: /Export model|Exportera modell/ }).click();
    const exported = JSON.parse(readFileSync((await (await downloadReady).path())!, 'utf8'));
    expect(exported.input.equipment).toEqual({ solar: { current: { arrayKwp: 4, inverterKw: 3 }, proposed: { arrayKwp: 8, inverterKw: .3 } }, batteryKwh: .2 });
    expect(exported.input.problem.battery.capacity_kwh).toBe(.2);
    expect(Math.max(...exported.result.series.solarW)).toBe(300);
    expect(exported.input.recorded.ledger).toEqual(history.saved()!.months['2026-09'].ledger.recorded);
    const equipmentCosts = page.getByTestId('roi-equipment-costs-with-shs').locator('td');
    const selectedCost = page.getByTestId('scheduler-totals').locator('td').nth(1);
    await expect(equipmentCosts.nth(1)).toHaveText((await selectedCost.textContent())!);
    const money = (amount: number) => `${amount.toLocaleString('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} SEK`;
    const differenceOfShown = (amounts: string[]) => {
      const values = amounts.map(text => Number(text.replace(/[^0-9,-]/g, '').replace(',', '.')));
      return money(values[0] - values[1]);
    };
    const installedBill = history.saved()!.months['2026-09'].ledger.modeled.schedulerBill;
    const installedCost = installedBill.totalSek - installedBill.gridPeakSek;
    await expect(equipmentCosts.nth(0)).toHaveText(money(installedCost));
    await expect(equipmentCosts.nth(1)).toHaveText(money(exported.modeled.schedulerBill.totalSek));
    await expect(page.getByTestId('roi-equipment-saving-with-shs')).toHaveText(differenceOfShown(await equipmentCosts.allTextContents()));

    const equipmentWithout = page.getByTestId('roi-equipment-costs-without-shs').locator('td');
    const selectedWithout = page.getByTestId('scheduler-totals').locator('td').nth(0);
    const installedWithoutBill = history.saved()!.months['2026-09'].ledger.modeled.baselineBill;
    const installedWithout = installedWithoutBill.totalSek - installedWithoutBill.gridPeakSek;
    await expect(equipmentWithout.nth(0)).toHaveText(money(installedWithout));
    await expect(equipmentWithout.nth(1)).toHaveText((await selectedWithout.textContent())!);
    await expect(equipmentWithout.nth(1)).toHaveText(money(exported.modeled.baselineBill.totalSek));
    await expect(page.getByTestId('roi-equipment-saving-without-shs')).toHaveText(differenceOfShown(await equipmentWithout.allTextContents()));

    await page.getByTestId('roi-equipment-comparison').screenshot({ path: testInfo.outputPath('equipment-costs-desktop.png') });
    // An unapplied draft never relabels the totals or their graphs.
    await page.locator('#roi-array').fill('20');
    await expect(page.getByTestId('savings-assumptions')).toContainText('8 kWp');
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByTestId('roi-equipment').screenshot({ path: testInfo.outputPath('equipment-assumptions-mobile.png') });
    await page.getByTestId('roi-equipment-comparison').screenshot({ path: testInfo.outputPath('equipment-costs-mobile.png') });
    await page.getByTestId('roi-equipment-reset').click();
    await expect(page.getByTestId('roi-equipment-comparison')).toHaveCount(0);
    await expect(page.getByTestId('scheduler-totals')).toHaveText(currentTotal!);
    expect(JSON.stringify(history.saved())).toBe(installedReport);
    // Explicit reset removes the saved selection, so reload shows the reference.
    await page.reload();
    await expectRoiMonths(page, '(1/1)');
    await expect(page.getByTestId('roi-equipment-comparison')).toHaveCount(0);
  });

  test('reloaded equipment trials never save reference months and retain sizes through calculation failure and reload', async ({ context, page }) => {
    test.setTimeout(300_000);
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID, { from: '2026-09', to: '2026-09' });
    await page.clock.setFixedTime(new Date(Date.parse(history.fixture.end) + 900_000));
    await page.goto('/portal/energy-modeling?tab=savings');
    await expectRoiMonths(page, '(1/1)');
    const installedReport = JSON.stringify(history.saved());
    // Reload hydrates saved totals without any in-memory reference captures.
    await page.reload();
    await expectRoiMonths(page, '(1/1)');
    let unexpectedSaves = 0;
    await context.route('**/rest/v1/rpc/save_energy_roi_month*', route => {
      unexpectedSaves++;
      return route.fulfill({ status: 409, json: { message: 'ROI month changed in another session; reload the report' } });
    });
    await page.getByTestId('comparison-settings').locator('summary').click();
    await page.locator('#roi-battery').fill('0.2');
    await page.getByTestId('roi-equipment-apply').click();
    await expectRoiMonths(page, '(1/1)');
    await expect(page.getByTestId('roi-equipment-saving-with-shs')).toContainText('SEK');
    expect(unexpectedSaves).toBe(0);
    expect(JSON.stringify(history.saved())).toBe(installedReport);
    // Recalculating the selected scenario must also be a read-only operation.
    await page.getByTestId('scheduler-calculate').click();
    await expectRoiMonths(page, '(1/1)');
    expect(unexpectedSaves).toBe(0);
    // A genuine worker failure must not discard the selected equipment.
    let failWorker = true;
    await context.route('**/assets/worker-*.js', route => failWorker
      ? route.fulfill({ status: 404, contentType: 'text/html', body: 'Unavailable' }) : route.fallback());
    await page.getByTestId('scheduler-calculate').click();
    await expect(page.getByTestId('scheduler-month-2026-09')).toContainText('Reload the page to load the current version.');
    await expect(page.locator('#roi-battery')).toHaveValue('0.2');
    failWorker = false;
    await page.reload();
    await expectRoiMonths(page, '(1/1)');
    await expect(page.getByTestId('roi-equipment-saving-with-shs')).toContainText('SEK');
    await expect(page.getByTestId('savings-assumptions')).toContainText(/Battery 0.2 kWh|Batteri 0.2 kWh/);
    await page.getByTestId('comparison-settings').locator('summary').click();
    await expect(page.locator('#roi-battery')).toHaveValue('0.2');
    expect(unexpectedSaves).toBe(0);
    expect(JSON.stringify(history.saved())).toBe(installedReport);
    await page.getByTestId('roi-equipment-reset').click();
    await page.reload();
    await expectRoiMonths(page, '(1/1)');
    await expect(page.getByTestId('roi-equipment-comparison')).toHaveCount(0);
  });

  test('equipment comparison keeps the in-progress month when newer readings arrive after the reference was saved', async ({ context, page }, testInfo) => {
    test.setTimeout(300_000);
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID, { from: '2026-09', to: '2026-10' });
    await page.clock.setFixedTime(new Date(Date.parse(history.fixture.end) + 900_000));
    await page.goto('/portal/energy-modeling?tab=savings');
    await expectRoiMonths(page, '(2/2)');
    const installedReport = JSON.stringify(history.saved());
    const currentCosts = await page.getByTestId('scheduler-totals').locator('td').allTextContents();
    const currentThrough = (await page.getByTestId('scheduler-month-2026-10').locator('th').textContent())!;
    expect(history.saved()!.months['2026-10'].ledger.continuation!.initial).toEqual(history.saved()!.checkpoints['2026-09'].final);
    // A new completed quarter exists, but the freshly saved report remains valid.
    // This reproduces the production 12:30 versus 12:45 cutoff mismatch.
    await context.route('**/rest/v1/energy_optimisation_actual_slots*', route => {
      const url = new URL(route.request().url());
      return url.searchParams.get('select') === 'start_ts' && url.searchParams.get('order')?.includes('desc')
        ? route.fulfill({ json: { start_ts: history.fixture.end } }) : route.fallback();
    });
    await page.reload();
    await expectRoiMonths(page, '(2/2)');
    await page.getByTestId('comparison-settings').locator('summary').click();
    await page.locator('#roi-battery').fill('0.2');
    await page.getByTestId('roi-equipment-apply').click();
    await expectRoiMonths(page, '(2/2)');
    const comparison = page.getByTestId('roi-equipment-comparison');
    await expect(comparison).toContainText(/2\/2 (months compared|månader jämförda)/);
    await expect(page.getByTestId('scheduler-month-2026-10').locator('th')).toHaveText(currentThrough);
    const selectedCosts = await page.getByTestId('scheduler-totals').locator('td').allTextContents();
    for (const [index, mode] of ['without-shs', 'with-shs'].entries()) {
      const costs = page.getByTestId(`roi-equipment-costs-${mode}`).locator('td');
      await expect(costs.nth(0)).toHaveText(currentCosts[index]);
      await expect(costs.nth(1)).toHaveText(selectedCosts[index]);
    }
    expect(JSON.stringify(history.saved())).toBe(installedReport);
    await comparison.screenshot({ path: testInfo.outputPath('equipment-matching-periods.png') });
    await page.getByTestId('scheduler-calculate').click();
    await expectRoiMonths(page, '(2/2)');
    await expect(comparison).toContainText(/2\/2 (months compared|månader jämförda)/);
    await expect(page.getByTestId('scheduler-month-2026-10').locator('th')).toHaveText(currentThrough);
    expect(JSON.stringify(history.saved())).toBe(installedReport);
  });

  test('equipment sizing reads published nameplates and supports zero solar and battery', async ({ context, page }) => {
    test.setTimeout(300_000);
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID, { from: '2026-09', to: '2026-09' });
    await context.route('**/rest/v1/energy_roi_solar_profiles*', route => route.fulfill({ json: {
      profile_hash: 'a'.repeat(64), peak_kw: 8, inverter_kw: 5,
      start_ts: '2026-04-01T00:00:00.000Z', end_ts: '2026-04-01T01:00:00.000Z',
    } }));
    await context.route('**/rest/v1/energy_roi_solar_hours*', route => route.fulfill({ json: [] }));
    await page.clock.setFixedTime(new Date(Date.parse(history.fixture.end) + 900_000));
    await page.goto('/portal/energy-modeling?tab=savings');
    await expectRoiMonths(page, '(1/1)');
    await page.getByTestId('comparison-settings').locator('summary').click();
    await expect(page.locator('#roi-currentArray')).toHaveCount(0);
    await expect(page.locator('#roi-array')).toHaveValue('8');
    await expect(page.locator('#roi-inverter')).toHaveValue('5');
    await page.locator('#roi-array').fill('0');
    await page.locator('#roi-inverter').fill('0');
    await page.locator('#roi-battery').fill('0');
    await page.getByTestId('roi-equipment-apply').click();
    await expectRoiMonths(page, '(1/1)');
    await expect(page.getByTestId('roi-equipment-saving-with-shs')).toContainText('SEK');
    await expect(page.getByTestId('savings-assumptions')).toContainText('0 kWp · 0 kW AC');
    await expect(page.getByTestId('savings-assumptions')).toContainText(/Battery 0 kWh|Batteri 0 kWh/);
    expect(history.saved()!.model.capabilities.battery).toBe(true);
    expect(history.saved()!.model.device_physics!.battery!.capacity_kwh).toBe(.1);
  });

  test('Savings displays a shared report failure only once', async ({ context, page }) => {
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID);
    let pinRequests = 0;
    await context.route('**/rest/v1/rpc/pin_energy_roi_report*', route => {
      pinRequests++;
      return route.fulfill({ status: 400, json: { message: 'Invalid compact ROI model' } });
    });
    await page.clock.setFixedTime(new Date(Date.parse(history.fixture.end) + 900_000));
    await page.goto('/portal/energy-modeling?tab=savings');
    await expect(page.getByRole('alert').filter({ hasText: 'Invalid compact ROI model' })).toHaveCount(1);
    await expect(page.getByTestId('scheduler-calculate')).toBeEnabled();
    expect(pinRequests).toBeGreaterThan(0);
    await expect(page.getByText('Invalid compact ROI model', { exact: true })).toHaveCount(1);
  });

  test('a missing deployed ROI worker gives reload guidance', async ({ context, page }) => {
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID, { from: '2026-07', to: '2026-07' });
    let requests = 0;
    await context.route('**/assets/worker-*.js', route => {
      requests++;
      return route.fulfill({ status: 404, contentType: 'text/html', body: '<html>Not found</html>' });
    });
    await page.clock.setFixedTime(new Date(Date.parse(history.fixture.end) + 900_000));
    await page.goto('/portal/energy-modeling?tab=savings');
    await expect(page.getByTestId('scheduler-month-2026-07')).toContainText('Reload the page to load the current version.');
    expect(requests).toBe(1);
    expect(Object.keys(history.saved()!.months)).toHaveLength(0);
  });

  test('customer ROI uses optimizer replay and original bills, with subscription only in ROI', async ({ context, page }) => {
    test.setTimeout(300_000);
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID);
    await page.clock.setFixedTime(new Date(Date.parse(history.fixture.end) + 900_000));
    await page.goto('/portal/energy-modeling?tab=savings');
    await expectRoiMonths(page, '(2/2)');
    await expect(page.getByTestId('roi-baseline')).toHaveCount(0);
    await expect(page.getByRole('group', { name: /power flows|effektflöden/i })).toHaveCount(0);
    const cells = page.getByTestId('scheduler-totals').locator('td');
    const totals = history.saved()!.months;
    const totalGross = Object.values(totals).reduce((n,m) => n + m.ledger.modeled.baselineBill.totalSek - m.ledger.modeled.schedulerBill.totalSek,0);
    await expect(page.getByTestId('roi-period-net')).toContainText('SEK');
    expect(Object.values(totals).every(m => m.ledger.replay.solves > 0)).toBe(true);
    const contract = page.getByTestId('roi-period-saving'), saving = await contract.textContent();
    const reads = history.reads();
    await page.getByTestId('comparison-settings').locator('summary').click();
    await expect(page.getByTestId('roi-supplier-basis')).toHaveCount(0);
    await expect(page.getByTestId('roi-supplier-terms')).toContainText(/7[.,]50 öre\/kWh/);
    await expect(page.getByTestId('roi-supplier-terms')).toContainText(/4[.,]40 öre\/kWh/);
    await expect(page.getByTestId('roi-supplier-terms')).toContainText('2026-09');
    expect(Object.values(history.saved()!.months).every(m => m.ledger.assumedPriceQuarters === 0)).toBe(true);
    await page.locator('#roi-subscription').fill('0');
    await expect(contract).toHaveText(saving!);
    const gross = await cells.nth(2).textContent();
    expect(totalGross).toBeCloseTo(Object.values(totals).reduce((n,m)=>n+m.ledger.modeled.baselineBill.totalSek-m.ledger.modeled.schedulerBill.totalSek,0));
    await expect(page.getByTestId('roi-period-net')).toHaveText(gross!);
    await expect(page.locator('#roi-rate')).toHaveCount(0);
    // The estimate never mixes in invoices or hardware payback; bills sit in their own section.
    for (const gone of ['#roi-basis', '#roi-equipment', '#roi-installation']) await expect(page.locator(gone)).toHaveCount(0);
    await expect(page.getByTestId('roi-payback')).toHaveCount(0);
    await expect(page.getByTestId('scheduler-month-2026-09').locator('td')).toHaveCount(4);
    await expect(page.getByTestId('savings-assumptions')).toContainText(/30[.,]5 °C/);
    // No planning run has recorded SHS control here, so there is no track record yet, only the promise of one.
    await expect(page.getByTestId('track-record')).toHaveCount(0);
    await expect(page.getByTestId('track-record-pending')).toBeVisible();
    await page.getByTestId('what-happened').locator('summary').first().click();
    await expect(page.getByTestId('billed-month-2026-09').getByTestId('roi-amount')).toHaveText('579,00 SEK');
    // Tall enough to hold the whole tab: a stitched full-page capture repeats the sticky header mid-page.
    await page.setViewportSize({ width: 1280, height: 1700 });
    await page.screenshot({ path: 'test-results/savings-tab.png' });
    expect(history.reads()).toBe(reads);
    await page.locator('#roi-from').fill('2025-10');
    await expect(page.getByRole('alert')).toContainText('at most 12 months');
    await expect(page.getByTestId('roi-period-net')).toHaveText('—');
    expect(history.reads()).toBe(reads);
  });

  test('ROI reloads durable monthly totals without fetching history or generating charts', async ({ context, page }) => {
    test.setTimeout(300_000);
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID);
    history.setActualPricesAvailable(false);
    let billsAvailable = false;
    await context.route('**/rest/v1/energy_billing_documents*', route => route.fulfill({ json: billsAvailable ? ['electricity', 'grid'].map(kind => ({
      id: `new:${kind}`, customer_id: CUSTOMER_ID, document_kind: kind,
      parser_id: kind === 'electricity' ? 'tibber_quarterly' : 'ellevio_flat_transfer',
      period_start: '2026-09-01', period_end: '2026-09-30', total_amount_sek: kind === 'electricity' ? -77 : 456,
      consumption_kwh: 100, exported_kwh: null, peak_demand_kw: null, file_path: null,
      // Synthetic: 123 SEK current charges minus a 200 SEK earlier credit.
      energy_billing_line_items: kind === 'electricity' ? [
        ['spot_energy', 90], ['markup', 4], ['variable_fee', 4.4], ['vat', 24.6], ['fixed_fee', 20], ['discount', -20],
      ].map(([category, amount_sek], sort_order) => ({ id: `charge-${sort_order}`, category, amount_sek, sort_order,
        period_start: '2026-09-01', period_end: '2026-09-30' })) : [],
    })) : [] }));
    await page.clock.setFixedTime(new Date(Date.parse(history.fixture.end) + 900_000));
    await page.goto('/portal/energy-modeling?tab=savings');
    await expectRoiMonths(page, '(2/2)');
    const net = await page.getByTestId('roi-period-net').textContent();
    expect(Object.keys(history.saved()!.months)).toHaveLength(2);
    expect(JSON.stringify(history.saved())).not.toContain('gridImportW');
    const evidence = history.saved()!.months['2026-09'].ledger;
    expect(evidence.modeled.baselineBill.gridPeakSek).toBeGreaterThan(0);
    expect(evidence.modeled.schedulerBill.gridPeakSek).toBeGreaterThan(0);
    const displayed = (n: number) => `${n.toLocaleString('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} SEK`;
    const expectedBaseline = evidence.baseline.costSek + evidence.modeled.baselineBill.supplierFixedSek + evidence.modeled.baselineBill.gridFixedSek;
    const expectedScheduler = evidence.scheduler.costSek + evidence.modeled.schedulerBill.supplierFixedSek + evidence.modeled.schedulerBill.gridFixedSek;
    await expect(page.getByTestId('scheduler-month-2026-09').locator('td').nth(0)).toHaveText(displayed(expectedBaseline));
    await expect(page.getByTestId('scheduler-month-2026-09').locator('td').nth(1)).toHaveText(displayed(expectedScheduler));
    const savedBeforeReload = JSON.stringify(history.saved());
    const before = history.windows.length;
    await page.reload();
    await expectRoiMonths(page, '(2/2)');
    await expect(page.getByTestId('roi-period-net')).toHaveText(net!);
    expect(history.windows.length).toBe(before);
    expect(JSON.stringify(history.saved())).toBe(savedBeforeReload);
    await expect(page.getByTestId('roi-baseline')).toHaveCount(0);
    const row = page.getByTestId('scheduler-month-2026-09'), billed = page.getByTestId('billed-month-2026-09');
    await expect(row.getByTestId('actual-installations')).toHaveCount(0);
    await page.getByTestId('what-happened').locator('summary').first().click();
    await expect(billed.locator('th').getByTestId('actual-installations')).toContainText('Bergvärme');
    await expect(billed.locator('td').getByTestId('actual-installations')).toHaveCount(0);
    await expect(page.getByTestId('scheduler-months').locator('thead th').first()).toHaveCSS('text-align','left');
    await billed.getByTestId('actual-installations').locator('summary').click();
    await expect(billed.getByTestId('actual-installations')).toContainText(/ground-source heat pump|Bergvärmen/);
    await expect(page.getByTestId('comparison-evidence')).toHaveCount(0);
    await expect(page.getByTestId('roi-assumption-impact')).toHaveCount(0);
    // A deployment adds missing invoices; polling updates Actual without repinning
    // the equipment or rerunning any completed baseline/scheduler projections.
    await expect(billed.getByTestId('roi-amount')).toHaveText('—');
    await row.getByRole('button', { name: /View graph|Visa graf/ }).click();
    // Opening a saved month regenerates its full graph rather than displaying stored totals.
    await expect(page.getByTestId('baseline-net-cost')).toContainText('SEK', { timeout: 60_000 });
    await page.getByTestId('comparison-graph-actual').click();
    await expect(page.getByTestId('actual-prices-incomplete')).toBeVisible();
    const energyReadsBeforeBills = history.windows.length;
    const savedBeforeBills = JSON.stringify(history.saved());
    const modelCells = await Promise.all([0, 1, 2].map(index => row.locator('td').nth(index).textContent()));
    const readsBeforeBills = history.reads();
    history.setActualPricesAvailable(true); billsAvailable = true;
    await expect(billed.getByTestId('roi-amount')).toHaveText('579,00 SEK', { timeout: 45_000 });
    expect(await Promise.all([0, 1, 2].map(index => row.locator('td').nth(index).textContent()))).toEqual(modelCells);
    expect(JSON.stringify(history.saved())).toBe(savedBeforeBills);
    await expect(page.getByTestId('actual-prices-incomplete')).toHaveCount(0);
    const chart = page.getByTestId('roi-baseline').getByRole('group', { name: /power flows|effektflöden/i }).first();
    await chart.focus(); await chart.press('ArrowRight'); await chart.press('Enter');
    await expect(page.getByTestId('baseline-quarter')).toContainText('2,00 SEK');
    expect(history.reads()).toBe(readsBeforeBills + 1);
    expect(history.windows.length).toBe(energyReadsBeforeBills);
    await page.getByTestId('scheduler-calculate').click();
    await expect.poll(() => history.saved()?.generation).toBe(2);
    await expect.poll(() => Object.keys(history.saved()!.months).length, { timeout: 240_000 }).toBe(2);
    await expectRoiMonths(page, '(2/2)');
    expect(history.saved()!.generation).toBe(2);
    expect(history.windows.length).toBeGreaterThan(before);
  });

  test('the model check prices metered use like an itemised invoice, both without the demand charge', async ({ context, page }) => {
    test.setTimeout(300_000);
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID);
    // September's grid invoice itemises its lines: 80 kr demand charge and 25 % VAT on 364.80 kr of lines.
    const line = (category: string, amount_sek: number, sort_order: number) => ({ category, amount_sek, sort_order, quantity: null, label: category, period_start: null, period_end: null });
    await context.route('**/rest/v1/energy_billing_documents*', route => route.fulfill({ json: ['electricity', 'grid'].map(kind => ({
      id: `09:${kind}`, customer_id: CUSTOMER_ID, document_kind: kind, period_start: '2026-09-01', period_end: '2026-09-30',
      total_amount_sek: kind === 'electricity' ? 123 : 456, consumption_kwh: 100, exported_kwh: null, peak_demand_kw: null, file_path: null,
      energy_billing_line_items: kind === 'grid' ? [line('fixed_fee', 100, 0), line('energy_transfer', 184.8, 1), line('peak_demand', 80, 2), line('vat', 91.2, 3)] : [],
    })) }));
    await page.clock.setFixedTime(new Date(Date.parse(history.fixture.end) + 900_000));
    await page.goto('/portal/energy-modeling?tab=savings');
    await expectRoiMonths(page, '(2/2)');
    const september = history.saved()!.months['2026-09'].ledger;
    const priced = september.recorded.costSek + september.modeled.baselineBill.supplierFixedSek + september.modeled.baselineBill.gridFixedSek;
    const display = (n: number) => `${n.toLocaleString('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} SEK`;
    // 579 kr billed, less the demand charge with its VAT (100 kr).
    await expect(page.getByTestId('model-check')).toContainText(/modellens priser för din uppmätta el låg .* (över|under) fakturorna \(1 månad\)/);
    await page.getByTestId('what-happened').locator('summary').first().click();
    const row = page.getByTestId('billed-month-2026-09');
    await expect(row.locator('td').nth(0)).toHaveText('579,00 SEK');
    await expect(row.locator('td').nth(1)).toHaveText('479,00 SEK');
    await expect(row.getByTestId('model-price')).toHaveText(display(priced));
    // October has no invoice yet, so it is not compared.
    await expect(page.getByTestId('billed-month-2026-10').getByTestId('model-price')).toHaveText('—');
  });

  test('the track record counts only full months SHS controlled, against the estimate for those months', async ({ context, page }) => {
    test.setTimeout(300_000);
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID);
    const requests: Record<string, unknown>[] = [];
    await context.route('**/rest/v1/rpc/get_energy_control_months*', route => {
      requests.push(route.request().postDataJSON());
      // September fully controlled; October is still in progress.
      return route.fulfill({ json: [
        { month_key: '2026-09', runs: 1000, controlling: { $battery: 1000, $pool: 990, $ev: 1000 } },
        { month_key: '2026-10', runs: 500, controlling: { $battery: 500, $pool: 500, $ev: 500 } },
      ] });
    });
    await page.clock.setFixedTime(new Date(Date.parse(history.fixture.end) + 900_000));
    await page.goto('/portal/energy-modeling?tab=savings');
    await expectRoiMonths(page, '(2/2)');
    const september = history.saved()!.months['2026-09'].ledger;
    const display = (n: number) => `${n.toLocaleString('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} SEK`;
    const record = page.getByTestId('track-record');
    await expect(record).toContainText('under de 1 månad SHS styrde huset');
    await expect(record).toContainText(display(september.baseline.costSek - september.recorded.costSek));
    await expect(record).toContainText(display(september.baseline.costSek - september.scheduler.costSek));
    expect(requests.at(-1)).toMatchObject({ p_customer_id: CUSTOMER_ID, p_home_id: HOME_ID, p_time_zone: 'Europe/Stockholm' });
  });

  test('the estimate holds one pool temperature in both columns, and changing it recalculates', async ({ context, page }) => {
    test.setTimeout(300_000);
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID);
    await page.clock.setFixedTime(new Date(Date.parse(history.fixture.end) + 900_000));
    await page.goto('/portal/energy-modeling?tab=savings');
    await expectRoiMonths(page, '(2/2)');
    await expect(page.getByTestId('savings-assumptions')).toContainText(/30[.,]5 °C/);
    await page.getByTestId('comparison-settings').locator('summary').click();
    // Nothing to apply until the temperature differs, is valid, and the home's comfort target is not already in use.
    await expect(page.locator('#roi-pool-target')).toHaveValue('30.5');
    await expect(page.getByTestId('roi-pool-apply')).toBeDisabled();
    await expect(page.getByTestId('roi-pool-comfort')).toHaveCount(0);
    await page.locator('#roi-pool-target').fill('45');
    await expect(page.getByTestId('roi-pool-apply')).toBeDisabled();
    await page.locator('#roi-pool-target').fill('27');
    await page.getByTestId('roi-pool-apply').click();
    await expect.poll(() => history.saved()?.generation).toBe(2);
    expect(history.saved()!.model.comfort!.pool!.target_c).toBe(27);
    await expect(page.getByTestId('savings-assumptions')).toContainText('27 °C');
    await expect.poll(() => Object.keys(history.saved()!.months).length, { timeout: 240_000 }).toBe(2);
    await expectRoiMonths(page, '(2/2)');
    await expect(page.getByTestId('roi-pool-comfort')).toContainText(/30[.,]5 °C/);
    // A plain recalculation repins the equipment but keeps the estimate's own pool temperature.
    await page.getByTestId('scheduler-calculate').click();
    await expect.poll(() => history.saved()?.generation).toBe(3);
    expect(history.saved()!.model.comfort!.pool!.target_c).toBe(27);
    await page.reload();
    await expect(page.getByTestId('savings-assumptions')).toContainText('27 °C');
  });

  test('ROI only mounts shared charts on request, auto-navigates 72-hour frames and caches them', async ({ context, page }, testInfo) => {
    test.setTimeout(300_000);
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID);
    await page.clock.setFixedTime(new Date(Date.parse(history.fixture.end) + 900_000));
    const writes: string[] = [];
    page.on('request', req => { if (req.url().includes('/rest/v1/energy_optimisation_') && !['GET', 'HEAD'].includes(req.method())) writes.push(req.url()); });
    await page.goto('/portal/energy-modeling?tab=savings');
    await expectRoiMonths(page, '(2/2)');
    await page.getByTestId('roi-view-graphs').click();
    const viewer = page.getByTestId('roi-baseline');
    await expect(page.getByTestId('baseline-net-cost')).toContainText('SEK');
    await expect(viewer.getByRole('group', { name: /Day|Dag/ })).toHaveCount(0);
    await expect(viewer.getByTestId('period-comparison').locator('tbody tr').last().locator('td').nth(1)).toHaveText('—');
    await expect(viewer.getByRole('button', { name: /Full 72 h|Hela 72 h/ })).toHaveCount(0);
    await expect(page.getByTestId('baseline-next')).toBeDisabled();
    await expect(page.getByTestId('baseline-details')).not.toHaveAttribute('open', '');
    await viewer.getByTestId('baseline-details').locator('summary').first().click();
    await expect(page.getByTestId('baseline-models')).toContainText(/80% from midnight|80% från midnatt/);
    await expect(page.getByTestId('baseline-models')).toContainText('60 W');
    const chart = viewer.getByRole('group', { name: /power flows|effektflöden/i }).first();
    await chart.focus(); await chart.press('ArrowRight'); await chart.press('Enter');
    await expect(page.getByTestId('baseline-quarter')).toContainText(/Driving demand|Körbehov/);
    const download = page.waitForEvent('download');
    await viewer.getByRole('button', { name: /Export model|Exportera modell/ }).click();
    const capture = JSON.parse(readFileSync((await (await download).path())!, 'utf8'));
    expect(capture.result.series.start).toHaveLength(288);
    expect(capture.engineHash).toMatch(/^[a-f0-9]{64}$/);
    expect(capture.result.projectionMs).toBeLessThan(1000);
    const initialReads = history.reads();
    await page.getByTestId('baseline-previous').click();
    await expect(page.getByTestId('baseline-net-cost')).toContainText('SEK');
    // Frames are views of the already computed monthly trajectory.
    expect(history.reads()).toBe(initialReads);
    const olderReads = history.reads();
    await page.getByTestId('baseline-next').click();
    await expect(page.getByTestId('baseline-net-cost')).toContainText('SEK');
    expect(history.reads()).toBe(olderReads);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await viewer.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await viewer.screenshot({ path: testInfo.outputPath('home-baseline-mobile.png') });
    await viewer.getByRole('button', { name: /Close graph|Stäng graf/ }).click();
    await expect(viewer).toHaveCount(0);
    await expectRoiMonths(page, '(2/2)');
    expect(writes).toEqual([]);
  });

  test('ROI May–August sensor gaps generate, and month graphs use the same ledgers as ROI', async ({ context, page }, testInfo) => {
    // Six full native replays plus uncached month graphs run more slowly on CI.
    test.setTimeout(20 * 60_000);
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID, { from: '2026-05', to: '2026-10' });
    await page.clock.setFixedTime(new Date(Date.parse(history.fixture.end) + 900_000));
    await page.goto('/portal/energy-modeling?tab=savings');
    await expectRoiMonths(page, '(6/6)', 12 * 60_000);
    await page.getByTestId('what-happened').locator('summary').first().click();
    for (const month of ['05', '06', '07', '08']) {
      const row = page.getByTestId(`scheduler-month-2026-${month}`);
      await expect(row.locator('td')).toHaveCount(4);
      await expect(row.locator('td').first()).toContainText('SEK');
      await expect(row).not.toContainText('initial battery SOC');
      await row.getByRole('button', { name: /View graph|Visa graf/ }).click();
      await expect(page.getByTestId('baseline-net-cost')).toHaveText((await row.locator('td').first().textContent())!);
      await page.getByTestId('baseline-details').locator('summary').first().click();
      await expect(page.getByTestId('baseline-models')).toContainText(/Battery|Batteri/);
      await expect(page.getByTestId('baseline-assumptions')).toHaveCount(0);
      const billed = page.getByTestId(`billed-month-2026-${month}`);
      await expect(row.getByTestId('actual-installations')).toHaveCount(0);
      if (month === '05') {
        const period = billed.locator('th');
        await expect(period.getByTestId('actual-installations')).toContainText(/Solar|Solceller/);
        await period.getByTestId('actual-installations').locator('summary').click();
        await expect(period.getByTestId('actual-installations')).toContainText(/battery was installed|Hembatteriet installerades/);
      } else await expect(billed.getByTestId('actual-installations')).toHaveCount(0);
      await page.getByTestId('baseline-details').locator('summary').first().click();
    }
    const september = page.getByTestId('scheduler-month-2026-09');
    await september.getByRole('button', { name: /View graph|Visa graf/ }).click();
    const viewer = page.getByTestId('roi-baseline');
    await expect(page.getByTestId('baseline-frame')).toContainText(/September|september/);
    const display = (n: number) => `${n.toLocaleString('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} SEK`;
    await expect(page.getByTestId('billed-month-2026-09').getByTestId('roi-amount')).toHaveText('579,00 SEK');
    const download = page.waitForEvent('download');
    await viewer.getByRole('button', { name: /Export model|Exportera modell/ }).click();
    const capture = JSON.parse(readFileSync((await (await download).path())!, 'utf8'));
    expect(capture.result.series.start).toHaveLength(2880);
    expect(capture.pricingPolicy).toBe('energy-and-fixed-fees-v1');
    expect(capture.tariffEvidence.baselineBill.gridPeakSek).toBeGreaterThan(0);
    expect(capture.tariffEvidence.schedulerBill.gridPeakSek).toBeGreaterThan(0);
    expect(capture.modeled.baselineBill).not.toHaveProperty('gridPeakSek');
    expect(capture.modeled.schedulerBill.totalSek).toBeCloseTo(capture.scheduler.ledger.costSek + capture.modeled.schedulerBill.supplierFixedSek + capture.modeled.schedulerBill.gridFixedSek);
    expect(capture.input.recorded.ledger.costSek).toBe(2879);
    await expect(september.locator('td').nth(0)).toHaveText(display(capture.modeled.baselineBill.totalSek));
    await expect(september.locator('td').nth(1)).toHaveText(display(capture.modeled.schedulerBill.totalSek));
    await expect(september.locator('td').nth(2)).toHaveText(display(readSek(display(capture.modeled.baselineBill.totalSek)) - readSek(display(capture.modeled.schedulerBill.totalSek))));
    const comparison = viewer.getByTestId('period-comparison');
    await expect(comparison.locator('thead th').nth(2)).toHaveText(/Actual consumption|Faktisk förbrukning/);
    const actualCells = comparison.locator('tbody tr');
    const kwh = (n: number) => `${n.toLocaleString('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} kWh`;
    await expect(actualCells.nth(0).locator('td').nth(1)).toHaveText(kwh(capture.input.recorded.ledger.importKwh));
    await expect(actualCells.nth(1).locator('td').nth(1)).toHaveText(kwh(Math.max(0, capture.input.recorded.rows.reduce((sum: number, row: { solarW: number | null }) => sum + (row.solarW ?? 0) / 4000, 0) - capture.input.recorded.ledger.exportKwh)));
    await expect(actualCells.nth(2).locator('td').nth(1)).toHaveText(kwh(capture.input.recorded.ledger.exportKwh));
    await expect(actualCells.last().locator('td').nth(1)).toHaveText('579,00 SEK');
    await expect(actualCells.last().locator('td').nth(2)).toHaveText('—');
    await expect(actualCells.nth(3).locator('td').nth(1)).toHaveText(display(capture.input.recorded.ledger.costSek + capture.modeled.baselineBill.supplierFixedSek + capture.modeled.baselineBill.gridFixedSek));
    await expect(actualCells.nth(3).locator('td').nth(2)).toHaveText(display(capture.modeled.schedulerBill.totalSek));
    const windows = history.windows.filter(w => w.start >= capture.input.start && w.end <= capture.input.end).sort((a,b) => a.start.localeCompare(b.start));
    expect(windows[0].start).toBe(capture.input.start); expect(windows.at(-1)!.end).toBe(capture.input.end);
    // Planning tails can overlap execution reads; their union must cover every execution quarter.
    let coveredThrough = capture.input.start;
    for (const window of windows) { expect(window.start <= coveredThrough).toBe(true); if (window.end > coveredThrough) coveredThrough = window.end; }
    expect(coveredThrough).toBe(capture.input.end);
    const reads = history.reads();
    await page.getByTestId('comparison-graph-scheduler').click();
    await expect(viewer.getByRole('group', { name: /power flows|effektflöden/i }).first()).toContainText(/SHS ENERGY SCHEDULER|SHS ENERGIS/);
    await expect(viewer.getByRole('group', { name: /power flows|effektflöden/i }).first()).toContainText(`${capture.modeled.schedulerBill.totalSek.toFixed(0)} kr`);
    await page.getByTestId('comparison-graph-actual').click();
    await expect(page.getByTestId('comparison-graph-actual')).toHaveText(/Actual consumption|Faktisk förbrukning/);
    const chart = viewer.getByRole('group', { name: /power flows|effektflöden/i }).first();
    await expect(chart).toContainText(/Actual consumption|Faktisk förbrukning/i);
    await chart.focus(); await chart.press('ArrowRight'); await chart.press('Enter');
    await expect(page.getByTestId('baseline-quarter')).not.toContainText(/Driving demand|Körbehov/);
    expect(capture.input.recorded.rows.at(-1).importPriceSekPerKwh).toBe(2);
    expect(capture.input.problem.slots.at(-1).import_price).toBe(1);
    await expect(page.getByTestId('baseline-quarter')).toContainText('2,00 SEK');
    await page.getByTestId('comparison-graph-default').click();
    await expect(chart).toContainText(/BASELINE MODEL|BASMODELL/);
    expect(history.reads()).toBe(reads + 1);
    await page.getByTestId('baseline-previous').click();
    await expect(page.getByTestId('baseline-frame')).toContainText(/August|augusti/);
    await page.getByTestId('baseline-next').click();
    await expect(page.getByTestId('baseline-net-cost')).toHaveText(display(capture.modeled.baselineBill.totalSek));
    expect(history.reads()).toBe(reads + 1);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.getByTestId('contract-roi').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await page.getByTestId('contract-roi').screenshot({ path: testInfo.outputPath('monthly-roi-mobile.png') });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.getByTestId('contract-roi').screenshot({ path: testInfo.outputPath('monthly-roi-desktop.png') });
  });

  test('ROI recovers an empty month from hourly history and uses the same costs in its graph', async ({ context, page }) => {
    test.setTimeout(300_000);
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID, { from: '2026-05', to: '2026-05' });
    await page.clock.setFixedTime(new Date(Date.parse(history.fixture.end) + 900_000));
    const start = '2026-04-30T22:00:00.000Z', end = '2026-05-31T22:00:00.000Z';
    const hours = Array.from({ length: 745 }, (_, i) => ({
      start_ts: new Date(Date.parse(start) + (i - 1) * 3_600_000).toISOString(),
      actual: { total_load_kwh: 1.06, grid_import_kwh: 1, grid_export_kwh: 0, solar_production_kwh: 0,
        battery_charge_kwh: 0, battery_discharge_kwh: 0, battery_soc: .5, ev_soc: .75 },
      device_energy_kwh: { 'heater-id': 0, 'pump-id': .06, 'car-id': 0 },
      pool_c: 31, outdoor_c: null, baseline_load_kwh: null,
      sources: { grid_import_kwh: 'test.hourly' }, invalid_readings: 0,
    }));
    await context.route('**/rest/v1/energy_roi_history_hours*', async route => {
      const url = new URL(route.request().url());
      expect(url.searchParams.get('home_id')).toBe(`eq.${HOME_ID}`);
      expect(url.searchParams.get('customer_id')).toBe(`eq.${CUSTOMER_ID}`);
      if (url.searchParams.get('select') === 'start_ts') { await route.fallback(); return; }
      const filters = url.searchParams.getAll('start_ts');
      const from = filters.find(v => v.startsWith('gte.'))!.slice(4), to = filters.find(v => v.startsWith('lt.'))!.slice(3);
      await route.fulfill({ json: hours.filter(h => h.start_ts >= from && h.start_ts < to) });
    });
    await context.route('**/rest/v1/energy_optimisation_actual_slots*', async route => {
      const url = new URL(route.request().url());
      const from = url.searchParams.getAll('start_ts').find(v => v.startsWith('gte.'))?.slice(4);
      if (from && from >= hours[0].start_ts && from < end) await route.fulfill({ json: [] });
      else await route.fallback();
    });
    await context.route('**/rest/v1/rpc/get_energy_optimisation_device_slots*', async route => {
      const body = route.request().postDataJSON();
      if (body.p_from >= start && body.p_from < end) await route.fulfill({ json: [] });
      else await route.fallback();
    });
    await page.goto('/portal/energy-modeling?tab=savings');
    await page.locator('#roi-to').fill('2026-05');
    await expectRoiMonths(page, '(1/1)');
    const row = page.getByTestId('scheduler-month-2026-05');
    const display = (n: number) => `${n.toLocaleString('sv-SE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} SEK`;
    await expect(page.getByTestId('billed-month-2026-05').getByTestId('roi-amount')).toHaveText(display(579));
    await expect(page.getByTestId('roi-baseline')).toHaveCount(0);
    await row.getByRole('button', { name: /View graph|Visa graf/ }).click();
    const viewer = page.getByTestId('roi-baseline');
    await expect(viewer.getByTestId('baseline-net-cost')).toHaveText((await row.locator('td').first().textContent())!);
    const download = page.waitForEvent('download');
    await viewer.getByRole('button', { name: /Export model|Exportera modell/ }).click();
    const capture = JSON.parse(readFileSync((await (await download).path())!, 'utf8'));
    expect(capture.input.recorded.ledger.importKwh).toBe(744);
    expect(capture.input.recorded.ledger.costSek).toBe(744);
    expect(capture.input.recovery.hours).toBe(744);
    expect(capture.input.problem.initial.ev_kwh).toBe(.75 * 75.6);
    await expect(row.locator('td').nth(1)).toHaveText(display(capture.modeled.schedulerBill.totalSek));
    await expect(row.locator('td').nth(2)).toHaveText(display(readSek(display(capture.modeled.baselineBill.totalSek))-readSek(display(capture.modeled.schedulerBill.totalSek))));
    await expect(page.getByTestId('roi-period-net')).toHaveText(display(readSek(display(capture.modeled.baselineBill.totalSek))-readSek(display(capture.modeled.schedulerBill.totalSek))-320));
  });

  test('ROI retains saved months when new prices are unavailable and keeps graph navigation usable', async ({ context, page }) => {
    test.setTimeout(300_000);
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID);
    await page.clock.setFixedTime(new Date(Date.parse(history.fixture.end) + 900_000));
    await page.goto('/portal/energy-modeling?tab=savings');
    await expectRoiMonths(page, '(2/2)');
    history.failPrices();
    await page.locator('#roi-from').fill('2026-04');
    await expectRoiMonths(page, '(2/7)');
    await expect(page.getByTestId('scheduler-month-2026-04')).toContainText('Simulation history starts in 2026-09');
    history.failPrices();
    await page.reload();
    await expectRoiMonths(page, '(2/7)');
    await page.getByTestId('roi-view-graphs').click();
    await expect(page.getByTestId('roi-baseline').getByRole('alert')).toContainText('historical market price');
    await expect(page.getByTestId('baseline-net-cost')).toHaveCount(0);
    await expect(page.getByTestId('baseline-generate')).toBeEnabled();
    await expect(page.getByTestId('baseline-previous')).toBeEnabled();
    await expectRoiMonths(page, '(2/7)');
  });

  test('delayed meter energy is disclosed as an estimated interval average in the actual chart', async ({ context, page }, testInfo) => {
    const history = await mockRoiHistory(context, CUSTOMER_ID, HOME_ID, { from: '2026-10', to: '2026-10' });
    const end = history.fixture.end, start = new Date(Date.parse(end) - 3_600_000).toISOString();
    history.correctIntervals([{ field: 'solar_production_kwh', start, end, kwh: 2, source: 'pv' }]);
    await page.clock.setFixedTime(new Date(Date.parse(end) + 900_000));
    await page.goto('/portal/energy-modeling?tab=savings');
    await expectRoiMonths(page, '(1/1)');
    await page.getByTestId('roi-view-graphs').click();
    await page.getByTestId('comparison-graph-actual').click();
    const chart = page.getByTestId('roi-baseline').getByRole('group', { name: /power flows|effektflöden/i }).first();
    await chart.focus(); await chart.press('ArrowRight');
    const tooltip = page.getByRole('tooltip');
    await expect(tooltip).toContainText(/estimated|uppskattat/);
    await expect(tooltip).toContainText(/reporting interval|rapporteringsintervallet/);
    await expect(tooltip).toContainText('2.00 kW');
    const box = (await tooltip.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    await expect(tooltip).not.toContainText(/NaN|Unavailable|Ej tillgänglig/);
    await page.screenshot({ path: testInfo.outputPath('estimated-counter-interval.png') });
  });

  test('device Model shows the learned outdoor bands and their heating evidence', async ({ page, context }) => {
    const key = 'synthetic-weather-aircon';
    replan.devices = [{
      id: key, device_key: key, statistic_id: key, name: 'Test air conditioner', category: 'heating',
      planning_role_override: 'controllable', control_type_override: 'setpoint', load_type_override: 'variable_power',
      mapping_status: 'ready', mapped_control_type: 'setpoint', mapping_summary: {}, profile_sample_count: 0,
    }];
    await context.route('**/rest/v1/energy_optimisation_device_operating_points*', async route => {
      const filters = new URL(route.request().url()).searchParams;
      expect(filters.get('home_id')).toBe(`eq.${HOME_ID}`);
      expect(filters.get('device_key')).toBe(`eq.${key}`);
      expect(filters.get('operating_points->>method')).toBe('eq.weather_heating_draw_v1');
      await route.fulfill({ json: [{ points: [
        { min_c: -5, max_c: -3, outdoor_c: -4, watts: 1100, spread_w: 120, days: 4, hours: 15.5,
          band_c: -5, revision: '11111111-1111-4111-8111-111111111111',
          training_from: '2025-01-02T00:00:00Z', training_to: '2025-01-14T00:00:00Z' },
        { min_c: 3, max_c: 4.8, outdoor_c: 4, watts: 640, spread_w: 95, days: 12, hours: 41.25,
          band_c: 0, revision: '22222222-2222-4222-8222-222222222222',
          training_from: '2026-10-02T00:00:00Z', training_to: '2026-10-21T00:00:00Z' },
      ], reference: null }] });
    });

    await page.goto(`/portal/energy-modeling?tab=devices&device=${key}`);
    await page.getByRole('tab', { name: /^(Modell|Model)$/ }).click();
    const model = page.getByRole('tabpanel', { name: /^(Modell|Model)$/ });
    const chart = model.getByRole('img', { name: /utomhustemperatur|outdoor temperature/i });
    await expect(chart).toBeVisible();
    await expect(chart.locator('.recharts-reference-area path')).toHaveCount(2);
    await expect(chart.locator('.recharts-reference-line line[stroke-dasharray="4 4"]')).toHaveCount(2);
    await expect(model.getByText(/^1[,.]1 kW$/)).toBeVisible();
    await expect(model.getByText(/^±0[,.]12 kW$/)).toBeVisible();
    await expect(model.getByText(/^15[,.]5$/)).toBeVisible();
    await model.getByRole('combobox', { name: /utomhustemperaturintervall|outdoor temperature band/i }).selectOption({ index: 1 });
    await expect(model.getByText(/^0[,.]64 kW$/)).toBeVisible();
    await expect(model.getByText(/^±0[,.]095 kW$/)).toBeVisible();
    await expect(model.getByText('12', { exact: true })).toBeVisible();
    await expect(model.getByText(/^41[,.]25$/)).toBeVisible();
    await expect(model.getByText(/2026-10-02.*2026-10-21/)).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await model.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  });

  test('device Model shows a heat pump\'s start-up peaks and checks the model against later hours', async ({ page, context }) => {
    const key = 'synthetic-heat-pump';
    replan.devices = [{
      id: key, device_key: key, statistic_id: key, name: 'Test heat pump', category: 'heating',
      planning_role_override: 'controllable', control_type_override: 'setpoint', load_type_override: 'inverter',
      mapping_status: 'ready', mapped_control_type: 'setpoint', mapping_summary: {}, profile_sample_count: 0,
    }];
    // Independently generated synthetic model, not a household capture.
    const band = (band_c: number, peak: number, first: number, running: number) => ({
      band_c, outdoor_c: band_c + 2.5, starts: 20, start_peak_w: peak - 100, start_peak_max_w: peak, first_hour_w: first,
      recovery_w: [first - 100, first - 300], recovery_peak_w: [1900, 1700], running_hours: 140, running_w: running,
      running_peak_w: 1600 });
    const from = Date.parse('2026-01-15T00:00:00Z');
    const hours = Array.from({ length: 48 }, (_, i) => ({ at: new Date(from + i * 3_600_000).toISOString(), outdoor_c: -8,
      measured_w: i % 24 === 6 ? 1450 : 1000, predicted_w: i % 24 === 6 ? 1500 : 1050,
      measured_peak_w: i % 24 === 6 ? 3050 : 1500, predicted_peak_w: i % 24 === 6 ? 2900 : 1600, start: i % 24 === 6 }));
    const heat_pump = {
      method: 'heat_pump_startup_v1', standby_w: 100, recovery_hours: 2,
      observed_from: '2025-11-01T00:00:00Z', observed_to: '2026-01-29T00:00:00Z',
      bands: [band(-10, 2900, 1500, 1000), band(-5, 2500, 1100, 700)],
      starts: [{ at: '2026-01-10T06:00:00Z', outdoor_c: -8, peak_w: 2850, first_hour_w: 1500 },
        { at: '2026-01-11T06:00:00Z', outdoor_c: -3, peak_w: 2400, first_hour_w: 1100 }],
      check: { available: true, from: new Date(from).toISOString(), to: new Date(from + 14 * 86_400_000).toISOString(), hours,
        draw_error_w: 50, draw_bias_w: 50, running_hours: 48, starts: 2, starts_within_peak: 0,
        running_peak_hours: 46, running_peaks_within: 46 },
    };
    await context.route('**/rest/v1/energy_optimisation_device_operating_points*', async route => {
      expect(new URL(route.request().url()).searchParams.get('select')).toContain('heat_pump:operating_points->heat_pump');
      await route.fulfill({ json: [{ points: [
        { min_c: -10, max_c: -5.5, outdoor_c: -8, watts: 1100, spread_w: 120, days: 4, hours: 15.5, band_c: -10,
          revision: '33333333-3333-4333-8333-333333333333',
          training_from: '2026-01-02T00:00:00Z', training_to: '2026-01-14T00:00:00Z' },
      ], reference: null, heat_pump }] });
    });

    await page.goto(`/portal/energy-modeling?tab=devices&device=${key}`);
    await page.getByRole('tab', { name: /^(Modell|Model)$/ }).click();
    const model = page.getByRole('tabpanel', { name: /^(Modell|Model)$/ });
    const peaks = model.getByRole('img', { name: /startspikar|start-up peaks/i });
    await expect(peaks).toBeVisible();
    await expect(peaks.locator('.recharts-scatter-symbol')).toHaveCount(2);
    await expect(peaks.locator('.recharts-reference-line line')).toHaveCount(4);
    await expect(model.getByText(/^2[,.]9 kW$/)).toBeVisible();
    await model.getByRole('combobox', { name: /utomhustemperaturintervall|outdoor temperature band/i }).last().selectOption({ index: 1 });
    await expect(model.getByText(/^2[,.]5 kW$/)).toBeVisible();
    await expect(model.getByRole('img', { name: /modellkontroll|model check/i })).toBeVisible();
    await expect(model.getByText('0 / 2', { exact: true })).toBeVisible();
    await expect(model.getByText('46 / 46', { exact: true })).toBeVisible();
    await expect(model.getByText(/^±0[,.]05 kW$/)).toBeVisible();
    // What planning reads from this model: a start is never counted lower than the hour after it,
    // and a recovery hour never lower than steady running.
    const planned = model.getByRole('table', { name: /effekt som planen räknar med|draw the plan counts on/i });
    await expect(planned.getByRole('row')).toHaveCount(3);
    await expect(planned.getByRole('row').nth(1).getByRole('cell')).toHaveText([/^1[,.]5 kW$/, /^1[,.]4 kW$/, /^1[,.]2 kW$/, /^1 kW$/]);
    await expect(planned.getByRole('row').nth(2).getByRole('cell')).toHaveText([/^1[,.]1 kW$/, /^1 kW$/, /^0[,.]8 kW$/, /^0[,.]7 kW$/]);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await model.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  });

  test('device Model shows fitted running-power evidence independently of the current plan', async ({ page, context }) => {
    const key = 'synthetic-floor-heater', meter = 'sensor.synthetic_floor_heater_energy';
    replan.devices = [{
      id: key, device_key: key, statistic_id: meter, name: 'Test floor heater', category: 'heating',
      planning_role_override: 'controllable', control_type_override: 'setpoint', load_type_override: 'duty_cycle',
      mapping_status: 'ready', mapped_control_type: 'setpoint', mapping_summary: {}, active_power_w: null, profile_sample_count: 0,
    }];
    replan.publishedPlan = { ...PLAN, device_models: [{
      ...mixedModeFixture.plan.device_models[0], key, statistic_id: meter, category: 'heating',
      control_type: 'setpoint', active_power_w: 503, profile_sample_count: 86,
    }] };
    let fitted: Record<string, unknown> | null = {
      model_method: 'room_running_power_constant_v1', revision: 'synthetic-running-power-revision',
      source: 'attributed_cycles', expected_w: 620, cycles: 7, intervals: 0, on_hours: 2.4,
      observed_from: '2026-10-01T00:00:00Z', observed_to: '2026-10-04T00:00:00Z', retained: true,
    };
    await context.route('**/rest/v1/energy_optimisation_device_operating_points*', route => route.fulfill({ json: [] }));
    await context.route('**/rest/v1/energy_optimisation_devices*', route => {
      const filters = new URL(route.request().url()).searchParams;
      expect(filters.get('home_id')).toBe(`eq.${HOME_ID}`);
      expect(filters.get('device_key')).toBe(`eq.${key}`);
      expect(filters.get('select')).toBe('model:inference->on_power');
      return route.fulfill({ json: { model: fitted } });
    });
    await page.goto(`/portal/energy-modeling?tab=devices&device=${key}`);
    const openModel = () => page.getByRole('tab', { name: /^(Modell|Model)$/ }).click();
    await openModel();
    const model = page.getByRole('tabpanel', { name: /^(Modell|Model)$/ });
    await expect(model.getByText(/^0[,.]62 kW$/)).toBeVisible();
    await expect(model.getByText(/^2[,.]4 h$/)).toBeVisible();
    await expect(model.getByText('7', { exact: true })).toBeVisible();
    await expect(model.getByText(/tidigare anpassningen behålls|previous fit is retained/i)).toBeVisible();
    await expect(model.getByText('86 × 15 min', { exact: true })).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await model.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);

    fitted = { ...fitted, source: 'recorded_on_intervals', intervals: 12, on_hours: 1, retained: false };
    delete fitted.cycles;
    await page.reload(); await openModel();
    await expect(model.getByText('12', { exact: true })).toBeVisible();
    await expect(model.getByText(/observationer under uppvärmning|heating observations/i)).toBeVisible();

    fitted = { source: 'configured', expected_w: 750 };
    await page.reload(); await openModel();
    await expect(model.getByText(/^0[,.]75 kW$/)).toBeVisible();
    await expect(model.getByText(/inställd effekt|configured power/i)).toBeVisible();
    await expect(model.getByText(/observerade uppvärmningstimmar|observed heating hours/i)).toHaveCount(0);

    fitted = null;
    await page.reload(); await openModel();
    await expect(model.getByText('—', { exact: true })).toBeVisible();
    await expect(model.getByText(/samlar in mätningar|collecting power readings/i)).toBeVisible();
    await expect(model.getByText(/0[,.]50 kW|86 × 15 min/)).toHaveCount(0);
  });

  test('pool device Model shows the expected draw the plan uses beside the reserved maximum', async ({ page, context }) => {
    // Independently generated synthetic equipment and figures; no household measurements.
    const heater = 'synthetic-pool-heat-pump', pump = 'synthetic-pool-pump';
    const member = (key: string, name: string, pool_role: string, active_power_w: number, setting: number) => ({
      ...mixedModeFixture.plan.device_models[0], key, name, statistic_id: `sensor.${key.replaceAll('-', '_')}_energy`,
      category: 'pool_heating', planning_service: 'pool', pool_role, control_type: 'switch_schedule',
      active_power_w, power_setting: { value: setting }, profile_sample_count: 120 });
    replan.publishedPlan = { ...PLAN, device_models: [
      member(heater, 'Synthetic pool heat pump', 'heater', 3450, 12), member(pump, 'Synthetic pool pump', 'circulation', 780, 80)] };
    const point = (heaterSetting: number, heaterW: number, last: string, recent: Record<string, unknown> = {}) => ({
      settings: { [heater]: heaterSetting, [pump]: 80 }, running_hours: 44, steady_hours: 40,
      electric_w: { [heater]: heaterW, [pump]: 410 }, heat_sessions: 0, electric_kwh: 0, heat_kwh: null, cop: null,
      first_observed_at: '2026-10-01T10:00:00Z', last_observed_at: last, ...recent });
    let points: unknown[] = [point(8, 1650, '2026-11-20T10:00:00Z'), point(12, 3050, '2026-11-10T10:00:00Z',
      { recent_electric_w: { [heater]: 2700, [pump]: 380 }, recent_steady_hours: 5.5, recent_window_days: 14 })];
    await context.route('**/rest/v1/energy_optimisation_device_operating_points*', route => route.fulfill({ json: [] }));
    await context.route('**/rest/v1/energy_optimisation_pool_model*', route => {
      const filters = new URL(route.request().url()).searchParams;
      expect(filters.get('home_id')).toBe(`eq.${HOME_ID}`);
      expect(filters.get('select')).toBe('operating_points');
      return route.fulfill({ json: { operating_points: { method: 'operating_points_v1', points } } });
    });
    await page.goto(`/portal/energy-modeling?tab=devices&device=${heater}`);
    const openModel = () => page.getByRole('tab', { name: /^(Modell|Model)$/ }).click();
    await openModel();
    const model = page.getByRole('tabpanel', { name: /^(Modell|Model)$/ });
    // The point for the reported settings, at its recent figure; the bound is a separate figure.
    await expect(model.getByText(/^(Förväntad effekt|Expected draw)$/)).toBeVisible();
    await expect(model.getByText(/^2[,.]70 kW$/)).toBeVisible();
    await expect(model.getByText(/Median (av|of) 5[,.]5 h .* 14 /)).toBeVisible();
    await expect(model.getByText(/(inställning|setting) 12/)).toBeVisible();
    await expect(model.getByText(/^(Reserverad maxeffekt|Reserved maximum)$/)).toBeVisible();
    await expect(model.getByText(/^3[,.]45 kW$/)).toBeVisible();
    await expect(model.getByText(/uppskattning|estimate/i)).toHaveCount(0);
    await expect(model.getByText(/^(Aktiv effekt|Active power)$/)).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await model.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);

    // Too few recent hours: the mean of the whole window.
    points = [point(12, 3050, '2026-11-10T10:00:00Z',
      { recent_electric_w: { [heater]: 2700, [pump]: 380 }, recent_steady_hours: 1.5, recent_window_days: 14 })];
    await page.reload(); await openModel();
    await expect(model.getByText(/^3[,.]05 kW$/)).toBeVisible();
    await expect(model.getByText(/(Medelvärde av|Mean of) 40 h/)).toBeVisible();

    // The present settings have never run: the settings that ran most recently, said so, not the bound.
    points = [point(8, 1650, '2026-11-20T10:00:00Z'), point(10, 2400, '2026-11-02T10:00:00Z')];
    await page.reload(); await openModel();
    await expect(model.getByText(/^1[,.]65 kW$/)).toBeVisible();
    await expect(model.getByText(/(inställning|setting) 8/)).toBeVisible();
    await expect(model.getByText(/har inte mätts än|have not been measured yet/)).toBeVisible();
    await expect(model.getByText(/^3[,.]45 kW$/)).toHaveCount(1);

    // Nothing measured at all: the reserved maximum, said so.
    points = [];
    await page.reload(); await openModel();
    await expect(model.getByText(/^3[,.]45 kW$/)).toHaveCount(2);
    await expect(model.getByText(/Ingen effekt har mätts|No draw has been measured/)).toBeVisible();

    // The pump has its own two figures from the same point.
    points = [point(12, 3050, '2026-11-10T10:00:00Z')];
    await page.goto(`/portal/energy-modeling?tab=devices&device=${pump}`);
    await openModel();
    await expect(model.getByText(/^0[,.]41 kW$/)).toBeVisible();
    await expect(model.getByText(/^0[,.]78 kW$/)).toBeVisible();
  });

  test('device colours match every reference and survive refresh, reorder, configuration changes and additions', async ({ page, context }, testInfo) => {
    const rgb = (colour: string) => `rgb(${[1, 3, 5].map(at => parseInt(colour.slice(at, at + 2), 16)).join(', ')})`;
    const guestColour = rgb(TEST_DEVICE_COLOURS[2]), poolColour = rgb(TEST_DEVICE_COLOURS[10]);
    const model = mixedModeFixture.plan.device_models[0];
    const models = Array.from({ length: 11 }, (_, index) => ({ ...model,
      key: `heater-${String(index).padStart(2, '0')}`,
      name: index === 2 ? 'Guest bedroom heater' : index === 10 ? 'Pool heater' : `Heater ${index}`,
      planning_service: undefined,
    }));
    replan.devices = models.map((device, index) => ({ id: device.key, device_key: device.key, statistic_id: device.key,
      name: device.name, colour: TEST_DEVICE_COLOURS[index], category: device.category, retired_at: null,
      planning_role_override: 'controllable', control_type_override: 'switch_schedule', load_type_override: 'fixed_full_load',
      mapping_status: 'ready', mapped_control_type: 'switch_schedule', mapping_summary: {}, profile_sample_count: 1000,
    }));
    replan.publishedPlan = { ...PLAN, device_models: models,
      plans: { ...PLAN.plans, priority: { ...PLAN.plans.priority, slots: PLAN.plans.priority.slots.map(slot => ({
        ...slot, load_w: 5990, device_loads_w: Object.fromEntries(models.map((device, i) => [device.key, i === 10 ? 2990 : 100])),
        device_commands: Object.fromEntries(models.map(device => [device.key, { type: 'switch_schedule' as const, on_seconds: 900 }])),
      })) } },
    };
    await context.route('**/rest/v1/rpc/set_energy_device_participation', async route => {
      const body = route.request().postDataJSON();
      const device = replan.devices!.find(device => device.id === body.p_device_id)!;
      device.planning_role_override = body.p_planning_role;
      await route.fulfill({ json: device });
    });
    const guest = models[2], pool = models[10];
    await page.goto('/portal/energy-modeling?tab=devices');
    const guestSwatch = page.locator(`[data-device-colour="${guest.key}"]`).first();
    await expect(guestSwatch).toHaveCSS('background-color', guestColour);
    await page.getByRole('navigation', { name: /^(Enheter|Devices)$/ }).getByRole('button', { name: guest.name, exact: true }).click();
    await expect(page.getByRole('heading', { name: /^(Ingår i planen|In the plan)$/ })).toBeVisible();
    await page.getByRole('switch', { name: new RegExp(`^(Plan|Planera) ${guest.name}$`) }).click();
    await expect(guestSwatch).toHaveCSS('background-color', guestColour);
    await page.getByRole('switch', { name: new RegExp(`^(Plan|Planera) ${guest.name}$`) }).click();
    await page.screenshot({ path: testInfo.outputPath('saved-device-colours-list.png'), fullPage: true });
    await page.goto('/portal/energy-modeling?tab=plan');
    const chart = page.getByRole('group', { name: /effektflöden|power flows/i }).first();
    const verify = async () => {
      await expect(chart.locator('[data-band="heater-10"]')).toBeVisible();
      const bands = await chart.locator('path[data-band][data-series^="load:"]').evaluateAll(elements =>
        elements.map(element => getComputedStyle(element).fill));
      expect(bands.length).toBe(11);
      expect(new Set(bands).size).toBe(11);
      await expect(chart.locator(`[data-band="${guest.key}"]`)).toHaveCSS('fill', guestColour);
      await expect(chart.locator(`[data-band="${pool.key}"]`)).toHaveCSS('fill', poolColour);
      await chart.focus(); await chart.press('ArrowRight');
      const tooltip = page.getByRole('tooltip');
      const swatch = tooltip.getByText(guest.name, { exact: true }).locator('..').locator('[aria-hidden]');
      await expect(swatch).toHaveCSS('background-color', guestColour);
      await page.keyboard.press('Escape');
    };
    await verify();
    replan.devices.reverse();
    replan.devices.push({ ...replan.devices[0], id: 'new-device', device_key: 'aaa-new-device', name: 'New earlier device', colour: TEST_DEVICE_COLOURS[11] });
    await page.reload();
    await verify();
    await page.screenshot({ path: testInfo.outputPath('saved-device-colours-chart.png'), fullPage: true });
  });

  test('consumption stacks base first, then steady loads, with intermittent loads on top', async ({ page }, testInfo) => {
    // Synthetic shapes deliberately oppose the old descending-energy order.
    const model = mixedModeFixture.plan.device_models[0];
    const loads = [
      { key: 'charging', values: [8000, 8000, 0, 0, 0, 0] },
      { key: 'pulses', values: [0, 100, 0, 0, 0, 100] },
      { key: 'smooth', values: [800, 900, 1000, 1100, 1000, 900] },
      { key: 'steady', values: [200, 200, 200, 200, 200, 200] },
    ];
    replan.publishedPlan = { ...PLAN,
      device_models: loads.map(load => ({ ...model, key: load.key, name: load.key, planning_service: undefined })),
      plans: { ...PLAN.plans, priority: { ...PLAN.plans.priority, slots: PLAN.plans.priority.slots.map((slot, i) => {
        // The first evening alone would rank the steady load above the smooth one.
        const deviceLoads = Object.fromEntries(loads.map(load => [
          load.key, load.key === 'steady' && i < 5 ? (i % 2 ? 290 : 110) : load.values[i % 6],
        ]));
        return { ...slot, boiler_consumption_w: 0, device_loads_w: deviceLoads,
          device_commands: Object.fromEntries(loads.map(load => [load.key, { type: 'switch_schedule' as const, on_seconds: 900 }])),
          load_w: 500 + Object.values(deviceLoads).reduce((sum, value) => sum + value, 0) };
      }) } },
    };
    await page.goto('/portal/energy-modeling?tab=plan');
    const chart = page.getByRole('group', { name: /effektflöden|power flows/i }).first();
    const drawnOrder = () => chart.locator('path[data-band][data-series]').evaluateAll(elements =>
      elements.filter(element => element.getAttribute('data-series') === 'base' || element.getAttribute('data-series')?.startsWith('load:'))
        .map(element => element.getAttribute('data-band')));
    await expect.poll(drawnOrder).toEqual(['base', 'steady', 'smooth', 'charging', 'pulses']);
    await chart.locator('[data-series-control="load:smooth"] button').click();
    await expect.poll(drawnOrder).toEqual(['base', 'steady', 'smooth', 'charging', 'pulses']);
    await chart.locator('[data-series-control="load:smooth"] button').click();
    await page.mouse.move(0, 0);
    await page.getByRole('button', { name: /^(Today|Idag)$/ }).click();
    await expect.poll(drawnOrder).toEqual(['base', 'steady', 'smooth', 'charging', 'pulses']);
    await chart.screenshot({ path: testInfo.outputPath('consumption-stack-order.png') });
  });

  test('estimated driving is a hatched band above the planned car, never on measured quarters', async ({ page }, testInfo) => {
    const start = Date.parse(CAPTURED_AT);
    const evBattery = JSON.parse(readFileSync(new URL('../contracts/ha-api/fixtures/schema-6-dispatched-ev-plan.json', import.meta.url), 'utf8')).plan.ev_battery;
    // Synthetic: no charging, and a steady estimated use of 1 percentage point per quarter.
    replan.publishedPlan = { ...PLAN, capabilities: { ...PLAN.capabilities, ev: true }, ev_battery: evBattery,
      plans: { ...PLAN.plans, priority: { ...PLAN.plans.priority, slots: PLAN.plans.priority.slots.map((slot, i) => ({ ...slot,
        ev_soc: Math.max(0.2, 0.8 - (i + 1) / 100), ev_soc_from_charging: 0.8, ev_usage_estimate_kwh: 0.6, ev_usage_unserved_kwh: 0,
      })) } },
    } as typeof PLAN;
    replan.history = [3, 2, 1].map(quartersAgo => ({ start_ts: new Date(start - quartersAgo * 900_000).toISOString(),
      total_load_kwh: 0.65, ev_soc: 0.82 }));
    await page.goto('/portal/energy-modeling?tab=plan');
    await page.getByRole('button', { name: /^(Today|Idag)$/ }).click();
    const storage = page.locator('#plan-storage');
    const band = storage.locator('[data-series="soc:car-usage"]');
    await expect(band.locator('path').first()).toHaveAttribute('fill', /^url\(#energy-car-usage-/);
    // The band starts on the plan side: measured quarters carry their real fall.
    const bandStart = await band.locator('path').first().evaluate(path => Number(/^M([\d.]+)/.exec(path.getAttribute('d')!)![1]));
    const divider = await storage.evaluate(element => {
      const svg = element.closest('svg')!;
      return Number(svg.getAttribute('data-divider-index'));
    });
    expect(divider).toBeGreaterThan(0);
    const carLine = await storage.locator('[data-series="soc:car"] path').last().getAttribute('d');
    expect(Number(/^M([\d.]+)/.exec(carLine!)![1])).toBeLessThan(bandStart);
    const control = storage.locator('[data-series-control="soc:car-usage"]');
    await expect(control).toContainText(/Uppskattad körning|Estimated driving/);
    await expect(control).toContainText(/−\d+%/);
    await storage.locator('[data-series-control="soc:car"] button').hover();
    await expect(band).toHaveAttribute('opacity', '1');
    await page.mouse.move(0, 0);
    const chart = page.getByRole('group', { name: /effektflöden|power flows/i }).first();
    await chart.focus();
    await chart.press('ArrowRight');
    await expect(page.getByRole('tooltip')).toContainText(/(Uppskattad körning|Estimated driving)−\d+ %/);
    await chart.press('ArrowLeft');
    await chart.press('ArrowLeft');
    await expect(page.getByRole('tooltip')).not.toContainText(/Uppskattad körning|Estimated driving/);
    await page.keyboard.press('Escape');
    await storage.screenshot({ path: testInfo.outputPath('estimated-driving.png'), animations: 'disabled' });
  });

  test('complete device readings preserve measured base load in the tooltip', async ({ page }, testInfo) => {
    replan.publishedPlan = { ...PLAN, device_models: mixedModeFixture.plan.device_models };
    replan.history = [{
      start_ts: new Date(Date.parse(CAPTURED_AT) - 900_000).toISOString(),
      total_load_kwh: 0.65,
    }];
    replan.devices = [
      { id: 'heater-id', device_key: 'pool_heater', name: 'Pool heater', planning_role_override: 'controllable' },
      { id: 'pump-id', device_key: 'pool_pump', name: 'Synthetic pump', planning_role_override: 'controllable' },
    ];
    replan.deviceHistory = [{ start_ts: replan.history[0].start_ts, device_energy_kwh: { 'heater-id': 0.45, 'pump-id': 0 } }];
    await page.goto('/portal/energy-modeling?tab=plan');
    await page.getByRole('button', { name: /^(Today|Idag)$/ }).click();
    const chart = page.getByRole('group', { name: /effektflöden|power flows/i }).first();
    await expect(chart).toBeVisible();
    await chart.focus();
    await chart.press('ArrowLeft');
    const tooltip = page.getByRole('tooltip');
    await expect(tooltip).not.toContainText(/Ej tillgänglig|Unavailable|Mätvärden saknas för|Missing readings for/);
    await expect(tooltip).toContainText(/Baslast|Base load/);
    await expect(tooltip).toContainText('0.80 kW');
    await expect(tooltip).toContainText('Pool heater');
    await expect(tooltip).toContainText('1.80 kW');
    await expect(tooltip).toContainText('2.60 kW');
    await expect(tooltip).not.toContainText('NaN');
    await page.screenshot({ path: testInfo.outputPath('partial-consumption.png') });
  });

  test('missing measured device energy leaves a base-load gap and names the device', async ({ page }) => {
    replan.publishedPlan = { ...PLAN, device_models: mixedModeFixture.plan.device_models };
    replan.history = [{
      start_ts: new Date(Date.parse(CAPTURED_AT) - 900_000).toISOString(),
      total_load_kwh: 2.5,
    }];
    replan.devices = [
      { id: 'heater-id', device_key: 'pool_heater', name: 'Synthetic heater', planning_role_override: 'controllable' },
      { id: 'pump-id', device_key: 'pool_pump', name: 'Synthetic pump', planning_role_override: 'controllable' },
    ];
    replan.deviceHistory = [{ start_ts: replan.history[0].start_ts, device_energy_kwh: { 'heater-id': 0.45 } }];
    await page.goto('/portal/energy-modeling?tab=plan');
    await page.getByRole('button', { name: /^(Today|Idag)$/ }).click();
    const chart = page.getByRole('group', { name: /effektflöden|power flows/i }).first();
    await chart.focus();
    await chart.press('ArrowLeft');
    const tooltip = page.getByRole('tooltip');
    await expect(tooltip).toContainText(/Ej tillgänglig|Unavailable/);
    await expect(tooltip).toContainText(/Mätvärden saknas för: Synthetic pump|Missing readings for: Synthetic pump/);
    await expect(tooltip).toContainText('1.80 kW');
    await expect(tooltip).toContainText('10.00 kW');
    await expect(tooltip).not.toContainText('8.20 kW');
    await expect(tooltip).not.toContainText('NaN');
    await expect(page.getByRole('status').filter({ hasText: /Synthetic pump/ })).toBeVisible();
  });

  test('boiler slot control appears without an economic audit or rule score', async ({ page }, testInfo) => {
    replan.publishedPlan = withoutRulePoints({ ...PLAN, capabilities: { ...PLAN.capabilities, boiler: true },
      plans: { ...PLAN.plans, priority: { ...PLAN.plans.priority, slots: PLAN.plans.priority.slots.map((slot, i) => ({
        ...slot, boiler_permitted: i < 10, boiler_expected_w: i < 10 ? 300 : 0,
      })) } } });
    await page.goto('/portal/energy-modeling?tab=plan');
    const control = page.locator('#plan-slot-control');
    await expect(control).toContainText(/Slot control|Kvartsstyrning/);
    await expect(control.locator('#plan-water-lane')).toBeVisible();
    await expect(page.locator('#plan-audit, #plan-score')).toHaveCount(0);
    await control.locator('[data-water=allowed]').first().click();
    await expect(page.locator('#plan-quarter-explanation [data-boiler-control]')).toContainText(/Water boiler|Varmvattenberedare/);
    await expect(page.locator('#plan-quarter-explanation [data-boiler-control]')).toContainText(/Modeled consumption|Modellerad förbrukning/);
    await expect(page.getByRole('tooltip')).not.toContainText(/Thermostat controlled|Termostaten styr/);
    await page.getByRole('group', { name: /power flows|effektflöden/i }).first().screenshot({ path: testInfo.outputPath('boiler-slot-control.png') });
  });

  test('a plan made by rules shows its score under the chart and explains the picked quarter', async ({ page }, testInfo) => {
    replan.publishedPlan=withoutRulePoints(PLAN);
    // A plan from a planner without rules has no score to show.
    await page.goto('/portal/energy-modeling?tab=plan');
    await expect(page.getByRole('group', { name: /effektflöden|power flows/i }).first()).toBeVisible();
    await expect(page.locator('#plan-score')).toHaveCount(0);
    // The replay download closes the chart's section either way, and says what it holds while there is no score.
    const download = page.getByRole('button', { name: /Ladda ned repris|Download replay/ });
    await expect(page.locator('#plan-quarter-explanation')).toContainText(/Hela planen med indata|The whole plan with its inputs/);
    await expect(download).toBeVisible();

    // The rules planner publishes which rules fired in each planned quarter.
    replan.publishedPlan = { ...PLAN, plan_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', plans: { ...PLAN.plans, priority: { ...PLAN.plans.priority,
      // Independent synthetic temperatures and fractional costs exercise dense
      // labels and nonzero values smaller than the display precision.
      slots: PLAN.plans.priority.slots.map((slot, i) => ({ ...slot, pool_temperature_c: 27 + i * .001,
        rule_points: i === 3 ? { pool_shortfall: -.000001 } : i === 5 ? { pool_shortfall: -1 / 3 } : i % 2 ? { pool_shortfall: -.375 } : { pool_shortfall: 0 } })) } } };
    await page.reload();
    const strip = page.locator('#plan-score');
    await expect(strip).toContainText(/poäng per kvart|points per quarter/);
    const explanation = page.locator('#plan-quarter-explanation');
    await expect(explanation).toContainText(/Klicka på en kvart|Click a quarter/);
    await strip.locator('[data-score="0"]').first().click();
    await expect(explanation).toContainText(/0.00 (poäng|points) (Poolkomfort|Pool comfort)/);
    await expect(explanation.locator('summary')).toBeVisible();
    // Only planned quarters are scored, and the strip sits between the chart and the explanation.
    await expect(strip.locator('[data-score="-0.375"]').first()).toBeVisible();
    await expect(strip.locator('[data-score="0"]').first()).toBeVisible();
    await expect(strip.locator('text[data-score]')).toHaveCount(0);
    await expect(strip.locator('[data-score="-0.375"] title').first()).toContainText(/−0.38 (poäng|points)/);
    await expect(strip.locator('[data-score="-0.3333333333333333"] title')).toContainText(/−0.33 (poäng|points)/);
    expect(await strip.locator('[data-score="-0.375"]').first().getAttribute('height')).toBe('10');
    await strip.locator('[data-score="-0.375"]').first().click();
    await expect(explanation).toContainText('−0.38');
    await expect(explanation).toContainText(/−0.38 (poäng|points) (Poolkomfort|Pool comfort)/);
    await expect(explanation).not.toContainText('pool_shortfall');
    await expect(explanation.locator('[data-pool-comfort-evidence]')).toContainText(/Planerat vatten|Predicted water/);
    await expect(explanation.locator('[data-pool-comfort-evidence]')).toContainText('15 min');
    await explanation.locator('summary').click();
    await expect(explanation).toContainText(/linjärt|linearly/);
    await expect(explanation).toContainText('1 °C');
    await expect(explanation).toContainText('2.5 °C');
    await expect(explanation).toContainText('1 SEK');
    await expect(explanation).toContainText('0.50');
    await expect(explanation).toContainText(/kr\/kWh (publicerat|uppskattat|published|estimated)/);
    const chart = (await page.getByRole('group', { name: /effektflöden|power flows/i }).first().boundingBox())!;
    const cell = (await strip.locator('[data-score="-0.375"]').first().boundingBox())!, why = (await explanation.boundingBox())!;
    expect(cell.y).toBeGreaterThan(chart.y + chart.height * 0.8);
    expect(why.y).toBeGreaterThan(cell.y);
    const button = (await download.boundingBox())!;
    expect(Math.abs(button.y - why.y)).toBeLessThan(8);
    expect(button.x).toBeGreaterThan(why.x + why.width - 1);
    await page.screenshot({ path: testInfo.outputPath('plan-score.png'), fullPage: true });
    await explanation.screenshot({ path: testInfo.outputPath('plan-score-detail.png') });
    await page.getByRole('button', { name: 'Toggle language' }).click();
    await expect(explanation).toContainText('Pool comfort');
    await expect(explanation).toContainText('Colder water always receives a larger deduction');
    await page.getByRole('button', { name: 'Toggle language' }).click();
    await strip.locator('[data-score="-0.000001"]').click();
    await expect(explanation).toContainText('>−0.01');
    await expect(explanation).not.toContainText('−0.00');
    await page.setViewportSize({ width: 375, height: 812 });
    await expect(explanation.locator('details')).toHaveAttribute('open', '');
    await explanation.scrollIntoViewIfNeeded();
    const mobile = (await explanation.boundingBox())!;
    expect(mobile.x).toBeGreaterThanOrEqual(0);
    expect(mobile.x + mobile.width).toBeLessThanOrEqual(375);
    await page.screenshot({ path: testInfo.outputPath('plan-score-mobile.png'), fullPage: true });
    await explanation.screenshot({ path: testInfo.outputPath('plan-score-mobile-detail.png') });
    await page.setViewportSize({ width: 812, height: 375 });
    await explanation.scrollIntoViewIfNeeded();
    await explanation.screenshot({ path: testInfo.outputPath('plan-score-landscape.png') });
    await page.setViewportSize({ width: 375, height: 812 });
    // The application retains its light theme under an OS dark preference.
    // Larger text and reduced motion must preserve the detail's layout.
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await page.addStyleTag({ content: ':root { font-size: 20px; }' });
    const enlarged = (await explanation.boundingBox())!;
    expect(enlarged.x + enlarged.width).toBeLessThanOrEqual(375);
    await page.screenshot({ path: testInfo.outputPath('plan-score-large-text.png'), fullPage: true });
    await page.setViewportSize({ width: 375, height: 1200 });
    await explanation.screenshot({ path: testInfo.outputPath('plan-score-large-text-detail.png') });
  });

  test('returning to a hidden tab refreshes measured pool temperature immediately', async ({ page }) => {
    const start = Date.parse(CAPTURED_AT);
    replan.history = [2, 1].map(quartersAgo => ({
      start_ts: new Date(start - quartersAgo * 900_000).toISOString(),
      total_load_kwh: 0.65,
    }));
    replan.poolHistory = [{ start_ts: replan.history[0].start_ts, water_temperature_c: 31.7 }];
    await page.goto('/portal/energy-modeling?tab=plan');
    await page.getByRole('button', { name: /^(Today|Idag)$/ }).click();
    const chart = page.getByRole('group', { name: /effektflöden|power flows/i }).first();
    await expect(chart).toBeVisible();
    await chart.focus();
    await chart.press('ArrowLeft');
    await expect(page.getByRole('tooltip')).not.toContainText('31.6 °C');
    await chart.press('ArrowLeft');
    await expect(page.getByRole('tooltip')).toContainText('31.7 °C');

    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    replan.poolHistory.push({ start_ts: replan.history[1].start_ts, water_temperature_c: 31.64 });
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await chart.press('ArrowRight');
    await expect(page.getByRole('tooltip')).toContainText('31.6 °C');
  });

  test('the default shows the upcoming horizon and history is an explicit view', async ({ page }) => {
    const start = Date.parse(CAPTURED_AT);
    replan.history = [3, 2, 1].map(quartersAgo => ({ start_ts: new Date(start - quartersAgo * 900_000).toISOString(), total_load_kwh: .65 }));
    await page.goto('/portal/energy-modeling?tab=plan');
    const upcoming = page.getByRole('button', { name: /^(Upcoming|Kommande)$/ });
    await expect(upcoming).toHaveAttribute('aria-pressed', 'true');
    const chart = page.getByRole('group', { name: /effektflöden|power flows/i }).first();
    await expect(chart).toHaveAttribute('data-divider-index', '0');
    await expect(chart).toHaveAttribute('data-window-start', String(start));
    await page.getByRole('button', { name: /^(History \+ plan|Historik \+ plan)$/ }).click();
    await expect(chart).toHaveAttribute('data-divider-index', '3');
    await expect(chart).toHaveAttribute('data-window-start', String(start - 3 * 900_000));
    await upcoming.click();
    await expect(chart).toHaveAttribute('data-divider-index', '0');
  });

  test('room measurements include monitored rooms while forecasts only show controlled rooms', async ({ page }, testInfo) => {
    const start = Date.parse(CAPTURED_AT);
    const starts = PLAN.plans.priority.slots.map(slot => slot.start);
    const zone = (key: string, name: string, device: string, base: number) => ({
      key, name, device_keys: [device], control_type: 'setpoint', load_type: 'duty_cycle', priority: 1, rated_power_w: 1000,
      comfort_min_c: starts.map((_s, i) => i % 96 < 24 ? base + 1 : base), target_c: starts.map(() => base),
      comfort_max_c: starts.map(() => base + 3), planned_temperature_c: starts.map((_s, i) => base + .5 + Math.sin(i / 12) / 2),
      unplanned_temperature_c: starts.map(() => base), planned_power_w: starts.map(() => 0), unplanned_power_w: starts.map(() => 0),
    });
    const evBattery = JSON.parse(readFileSync(new URL('../contracts/ha-api/fixtures/schema-6-dispatched-ev-plan.json', import.meta.url), 'utf8')).plan.ev_battery;
    const device = mixedModeFixture.plan.device_models[0];
    replan.publishedPlan = { ...PLAN,
      capabilities: { ...PLAN.capabilities, ev: true }, ev_battery: evBattery,
      device_models: [
        { ...device, key: 'pool_heater', name: 'Pool heater' },
        { ...device, key: 'floor', name: 'Bathroom heater', category: 'heating', control_type: 'setpoint', planning_service: undefined },
        { ...device, key: 'car', name: 'Car charging', category: 'ev_charging', control_type: 'variable_power', planning_service: undefined },
      ],
      plans: { ...PLAN.plans, priority: { ...PLAN.plans.priority, slots: PLAN.plans.priority.slots.map(slot => ({ ...slot,
        ev_soc: .6, load_w: slot.load_w + 1400,
        device_loads_w: { ...slot.device_loads_w, pool_heater: 500, floor: 300, car: 600 },
        device_commands: { ...slot.device_commands,
          pool_heater: { type: 'setpoint', target_c: 30, minimum_c: 5, maximum_c: 40 },
          floor: { type: 'setpoint', target_c: 22, minimum_c: 5, maximum_c: 30 },
          car: { type: 'variable_power', value: 5, unit: 'A' } },
      })) } },
      operating_scope: { ...PLAN.operating_scope, modes: { ...PLAN.operating_scope?.modes, floor: 'controlling', hall: 'monitoring' },
        device_owners: { ...PLAN.operating_scope?.device_owners, floor: 'floor', hall: 'hall' }, external_demands: {} },
      thermal_projection: { source: 'comfort_schedule_model', season: null, slot_minutes: 15, starts,
        outdoor_temperature_c: starts.map(() => 8), planned_total_power_w: starts.map(() => 0), unplanned_total_power_w: starts.map(() => 0),
        zones: [zone('bath', 'Master bathroom', 'floor', 22), zone('hall', 'Hall', 'hall', 19)] },
      planning_warnings: [{ code: 'comfort_shortfall', scope: 'bath', severity: 'warning',
        message: 'Master bathroom: 2 quarters may be outside the requested comfort band.',
        consequence: 'The best attainable room schedule is included and household planning continues.', evidence: { quarters: 2 } }],
    } as typeof PLAN;
    replan.devices = [{ id: 'hall', device_key: 'hall', statistic_id: 'hall', name: 'Hall heater',
      planning_role_override: 'base_load', mapping_summary: { room_key: 'hall' } }];
    replan.history = [3, 2, 1].map(quartersAgo => ({ start_ts: new Date(start - quartersAgo * 900_000).toISOString(), total_load_kwh: 0.65 }));
    replan.poolHistory = replan.history.map(row => ({ start_ts: row.start_ts, water_temperature_c: 31 }));
    const monitoredRooms = ['Basement bathroom', 'Ground floor bathroom', 'Guest Room', 'Kitchen', 'Laundry', 'Master Bedroom', 'Mark’s bedroom'];
    replan.roomHistory = replan.history.flatMap((row, i) => [
      { start_ts: row.start_ts, room_key: 'bath', room_name: 'Master bathroom', room_temperature_c: 21.2 + i / 10 },
      { start_ts: row.start_ts, room_key: 'hall', room_name: 'Hall', room_temperature_c: 18 },
      ...monitoredRooms.map((name, index) => ({ start_ts: row.start_ts, room_key: `monitored-${index}`,
        room_name: name, room_temperature_c: 20 + index / 10 })),
    ]);
    await page.goto('/portal/energy-modeling?tab=plan');
    await page.getByRole('button', { name: /^(Today|Idag)$/ }).click();
    const panel = page.locator('#plan-room-temperature');
    await expect(panel).toBeVisible();
    await expect(panel.locator('[data-room="bath"]')).toHaveCount(1);
    await expect(panel.locator('[data-room="hall"]')).toHaveCount(1);
    await expect(panel.locator('[data-room="hall"] path').first()).toHaveAttribute('d', '');
    await expect(panel.locator('[data-room-label="bath"]')).toContainText('Master bathroom');
    await expect(panel.locator('[data-room-label] title')).not.toContainText([/may be outside comfort|kan hamna utanför komfort/]);
    const bathName = panel.getByRole('button', { name: 'Master bathroom' });
    const hallName = panel.locator('[data-room-label="hall"] button');
    const bathCurve = panel.locator('[data-room="bath"]');
    const hallCurve = panel.locator('[data-room="hall"]');
    await bathName.hover();
    await expect(bathCurve).toHaveAttribute('opacity', '1');
    await expect(bathCurve.locator('path').last()).toHaveAttribute('stroke-width', '3');
    await expect(hallCurve).toHaveAttribute('opacity', '0.18');
    await expect(page.locator('[data-series="load:floor"]').first()).toHaveAttribute('opacity', '1');
    await expect(page.locator('[data-series="load:pool_heater"]').first()).toHaveAttribute('opacity', '0.18');
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await panel.screenshot({ path: testInfo.outputPath('room-highlight.png'), animations: 'disabled' });
    await page.mouse.move(0, 0);
    await expect(panel.locator('[data-room][opacity="1"]')).toHaveCount(9);
    await bathName.focus();
    await expect(hallCurve).toHaveAttribute('opacity', '0.18');
    await bathName.press('ArrowRight');
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await hallName.hover();
    await expect(hallCurve.locator('path').last()).toHaveAttribute('stroke-width', '3');
    await expect(bathCurve).toHaveAttribute('opacity', '0.18');
    await page.mouse.move(0, 0);
    await expect(bathCurve).toHaveAttribute('opacity', '1');
    await bathName.blur();
    await expect(panel.locator('[data-room][opacity="1"]')).toHaveCount(9);
    await expect(bathCurve.locator('path').last()).toHaveAttribute('stroke-width', '2');
    const poolControl = page.locator('[data-series-control="temperature:pool"] button');
    await poolControl.hover();
    await expect(page.locator('[data-series="temperature:pool"]')).toHaveAttribute('opacity', '1');
    await expect(page.locator('[data-series="load:pool_heater"]').first()).toHaveAttribute('opacity', '1');
    await expect(page.locator('[data-series="load:floor"]').first()).toHaveAttribute('opacity', '0.18');
    await poolControl.click();
    await expect(page.locator('[data-series="temperature:pool"]')).toHaveAttribute('opacity', '0');
    await expect(page.locator('[data-series="load:pool_heater"]').first()).toHaveAttribute('opacity', '1');
    await poolControl.click();
    await poolControl.blur();
    const carControl = page.locator('[data-series-control="soc:car"] button');
    await carControl.hover();
    await expect(page.locator('[data-series="load:car"]').first()).toHaveAttribute('opacity', '1');
    await expect(page.locator('[data-series="soc:home"]')).toHaveAttribute('opacity', '0.18');
    await page.locator('[data-series-control="soc:home"] button').hover();
    await expect(page.locator('[data-series="flow:battery-in"]')).toHaveAttribute('opacity', '1');
    await expect(page.locator('[data-series="flow:battery-out"]')).toHaveAttribute('opacity', '1');
    await expect(page.locator('[data-series="load:car"]').first()).toHaveAttribute('opacity', '0.18');
    await page.mouse.move(0, 0);

    // Comfort shortfalls do not add a banner, planning notes, or chart label text.
    await expect(page.getByText(/Planning needs attention|Planeringen behöver uppmärksamhet/)).toHaveCount(0);
    await expect(page.getByTestId('planning-notes')).toHaveCount(0);
    const chart = page.getByRole('group', { name: /effektflöden|power flows/i }).first();
    await chart.focus();
    await chart.press('ArrowLeft');
    await chart.press('ArrowLeft');
    await expect(page.getByRole('tooltip')).toContainText(/Master bathroom21\.3 °C/);
    await expect(page.getByRole('tooltip')).toContainText('Hall18.0 °C');
    await expect(page.getByRole('tooltip')).not.toContainText(/may be outside comfort|kan hamna utanför komfort/);
    // One temperature per room, keyed by the line it is drawn as: solid where
    // measured, dashed where planned. Comfort and forecast instants stay on the chart.
    const tooltip = page.getByRole('tooltip');
    const bathRow = tooltip.getByText('Master bathroom', { exact: true }).locator('../..');
    await expect(bathRow).toHaveText(/^Master bathroom\d+\.\d °C$/);
    await expect(bathRow.locator('[data-reading-mark]')).toHaveAttribute('data-reading-mark', 'line');
    await expect(tooltip).not.toContainText(/comfort|komfort|· plan/);
    for (let i = 0; i < 3; i++) await chart.press('ArrowRight');
    await expect(bathRow).toHaveText(/^Master bathroom\d+\.\d °C$/);
    await expect(bathRow.locator('[data-reading-mark]')).toHaveAttribute('data-reading-mark', 'dashed');
    expect(await tooltip.locator('[data-reading-mark="area"]').first().evaluate(element =>
      parseFloat(getComputedStyle(element).borderRadius) >= element.getBoundingClientRect().width / 2)).toBe(true);
    await tooltip.screenshot({ path: testInfo.outputPath('room-tooltip.png') });
    await page.keyboard.press('Escape');
    // Names belong beside the curves, without a legend block separating the plots.
    for (const width of [2560, 1440, 768, 375]) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(() => panel.evaluate(element => {
        const svg = element.closest('svg')!;
        const scale = svg.getBoundingClientRect().width / svg.viewBox.baseVal.width;
        const labels = [...element.querySelectorAll('[data-room-label] foreignObject')]
          .map(label => label.getBoundingClientRect());
        const heading = element.querySelector('text')!.getBoundingClientRect();
        const pool = svg.querySelector('#plan-temperature')!.getBoundingClientRect();
        const roomPath = element.querySelector('[data-room="bath"] path')!;
        const plotLeft = roomPath.getBoundingClientRect().left;
        const edges = [...svg.querySelectorAll('[data-chart-grid]')].map(line => Number(line.getAttribute('x2')));
        const gutter = (svg.viewBox.baseVal.width - edges[0]) * scale;
        return edges.length > 8 && new Set(edges).size === 1 && Math.abs(gutter - 260) < 1
          && labels.length === 9 && !element.querySelector('[data-room-legend-area]')
          && heading.top - pool.bottom <= 34 * scale
          && labels.every((box, i) => box.left > plotLeft && box.right < svg.getBoundingClientRect().right
            && labels.slice(i + 1).every(other => box.bottom <= other.top + 0.5 || other.bottom <= box.top + 0.5));
      })).toBe(true);
      await panel.scrollIntoViewIfNeeded();
      await page.mouse.move(0, 0);
      await page.screenshot({ path: testInfo.outputPath(`room-temperature-${width}.png`), fullPage: true });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await panel.scrollIntoViewIfNeeded();
    await panel.screenshot({ path: testInfo.outputPath('room-temperature.png') });
  });

  test('room forecast starts at captured time and ends at horizon independently of later readings', async ({ page }) => {
    // Independently generated synthetic room data, with a partial first quarter.
    const start = Date.parse(CAPTURED_AT), quarter = 900_000;
    const slots = PLAN.plans.priority.slots.slice(0, 2);
    replan.publishedPlan = { ...PLAN,
      plans: { ...PLAN.plans, priority: { ...PLAN.plans.priority, slots } },
      operating_scope: { ...PLAN.operating_scope, modes: { floor: 'controlling' }, device_owners: { floor: 'floor' }, external_demands: {} },
      thermal_projection: { source: 'comfort_schedule_model', season: null, slot_minutes: 15,
        initial_at: new Date(start + 7 * 60_000).toISOString(), starts: slots.map(slot => slot.start),
        outdoor_temperature_c: [8, 8], planned_total_power_w: [0, 0], unplanned_total_power_w: [0, 0],
        zones: [{ key: 'synthetic-room', name: 'Synthetic room', device_keys: ['floor'], control_type: 'setpoint',
          load_type: 'duty_cycle', priority: 1, rated_power_w: 1000, initial_temperature_c: 20.9,
          observed_through: CAPTURED_AT, comfort_min_c: [20, 20], target_c: [20, 20], comfort_max_c: [23, 23],
          planned_temperature_c: [21.5, 22], unplanned_temperature_c: [20, 20], planned_power_w: [0, 0], unplanned_power_w: [0, 0] }] },
    } as typeof PLAN;
    replan.devices = [{ id: 'synthetic-floor', device_key: 'floor', name: 'Synthetic floor',
      planning_role_override: 'controllable', mapping_summary: { room_key: 'synthetic-room' } }];
    replan.roomHistory = [3, 1].map(quartersAgo => ({ start_ts: new Date(start - quartersAgo * quarter).toISOString(),
      room_key: 'synthetic-room', room_name: 'Synthetic room', room_temperature_c: 20.8 }));
    await page.clock.setFixedTime(new Date(start + 8 * 60_000));
    await page.goto('/portal/energy-modeling?tab=plan');
    await page.getByRole('button', { name: /^(Today|Idag)$/ }).click();
    const panel = page.locator('#plan-room-temperature');
    const coordinates = () => panel.evaluate(element => {
      const grid = element.querySelector('[data-chart-grid]')!;
      const left = Number(grid.getAttribute('x1')), right = Number(grid.getAttribute('x2'));
      const positions = (source: string) => [...element.querySelector(`[data-room-source="${source}"]`)!
        .getAttribute('d')!.matchAll(/[ML]([\d.-]+),[\d.-]+/g)].map(match => (Number(match[1]) - left) / (right - left));
      return { forecast: positions('forecast'), measured: positions('measured'),
        measuredPath: element.querySelector('[data-room-source="measured"]')!.getAttribute('d'),
        marker: (Number(element.querySelector('[data-room-label] circle')!.getAttribute('cx')) - left) / (right - left) };
    });
    await expect(panel).toBeVisible();
    const first = await coordinates();
    expect(first.forecast).toHaveLength(3);
    expect(first.forecast[0]).toBeCloseTo((3 + 7 / 15) / 5, 4);
    expect(first.forecast[1]).toBeCloseTo(4 / 5, 4);
    expect(first.forecast[2]).toBeCloseTo(1, 4);
    expect(first.measured[0]).toBeCloseTo(.5 / 5, 4);
    expect(first.measured[1]).toBeCloseTo(2.5 / 5, 4);
    expect(first.measuredPath).not.toContain('L'); // The missing middle mean remains a gap.
    expect(first.marker).toBeCloseTo(1, 4);
    await expect(panel.locator('[data-room-source="forecast"]')).toHaveAttribute('stroke-dasharray', '6 3');
    replan.roomHistory.push({ start_ts: CAPTURED_AT, room_key: 'synthetic-room', room_name: 'Synthetic room', room_temperature_c: 21.3 });
    await page.clock.setFixedTime(new Date(start + quarter));
    await page.reload();
    await page.getByRole('button', { name: /^(Today|Idag)$/ }).click();
    await expect(panel).toBeVisible();
    const later = await coordinates();
    expect(later.forecast).toEqual(first.forecast);
    expect(later.measured).toHaveLength(3);
  });

  for (const electricityHistory of [true, false]) {
    test(`measured room temperatures remain visible without forecasts ${electricityHistory ? 'with' : 'without'} electricity history`, async ({ page }, testInfo) => {
      const start = Date.parse(CAPTURED_AT);
      replan.publishedPlan = { ...PLAN, thermal_projection: undefined };
      const history = [3, 2, 1].map(quartersAgo => ({
        start_ts: new Date(start - quartersAgo * 900_000).toISOString(), total_load_kwh: .65,
      }));
      replan.history = electricityHistory ? history : [];
      replan.roomHistory = history.map((row, i) => ({ start_ts: row.start_ts,
        room_key: 'bath', room_name: 'Master bathroom', room_temperature_c: 20.5 + i / 10 }));
      // A measured value on the future side must not turn into a forecast.
      replan.roomHistory.push({ start_ts: new Date(start + 900_000).toISOString(),
        room_key: 'bath', room_name: 'Master bathroom', room_temperature_c: 99 });
      await page.goto('/portal/energy-modeling?tab=plan');
    await page.getByRole('button', { name: /^(Today|Idag)$/ }).click();
      const panel = page.locator('#plan-room-temperature');
      await expect(panel).toBeVisible();
      await expect(panel.locator('[data-room-label="bath"]')).toContainText('Master bathroom');
      await expect(panel.locator('[data-room="bath"] path').first()).toHaveAttribute('d', '');
      await expect(panel.locator('[data-room="bath"] path').last()).not.toHaveAttribute('d', '');
      await expect(panel.locator('[data-room="bath"] [data-room-source="forecast"]')).toHaveAttribute('d', '');
      const historicalMarker = await panel.evaluate(element => {
        const path = element.querySelector('[data-room-source="measured"]')!.getAttribute('d')!;
        const points = [...path.matchAll(/[ML]([\d.-]+),([\d.-]+)/g)];
        const last = points.at(-1)!;
        const marker = element.querySelector('[data-room-label="bath"] circle')!;
        return { actualX: Number(last[1]), markerX: Number(marker.getAttribute('cx')),
          right: Number(element.querySelector('[data-chart-grid]')!.getAttribute('x2')) };
      });
      expect(historicalMarker.markerX).toBeCloseTo(historicalMarker.actualX, 3);
      expect(historicalMarker.markerX).toBeLessThan(historicalMarker.right);

      const chart = page.getByRole('group', { name: /effektflöden|power flows/i }).first();
      await chart.focus();
      await chart.press('ArrowLeft');
      await chart.press('ArrowLeft');
      await expect(page.getByRole('tooltip')).toContainText('Master bathroom20.6 °C');
      await chart.press('ArrowRight');
      await chart.press('ArrowRight');
      await chart.press('ArrowRight');
      await expect(page.getByRole('tooltip')).not.toContainText('Master bathroom');
      await page.keyboard.press('Escape');
      await panel.scrollIntoViewIfNeeded();
      await page.screenshot({ path: testInfo.outputPath('measured-room-without-forecast.png'), fullPage: true });
    });
  }

  test('hidden consumption series update totals across windows and restore original amounts', async ({ page }, testInfo) => {
    // Synthetic constant loads isolate the displayed exclusion from planning.
    const device = mixedModeFixture.plan.device_models[0];
    const loads = [{ key: 'synthetic-a', watts: 4000 }, { key: 'synthetic-b', watts: 2000 }];
    replan.publishedPlan = { ...PLAN,
      device_models: loads.map(load => ({ ...device, key: load.key, name: load.key, planning_service: undefined })),
      plans: { ...PLAN.plans, priority: { ...PLAN.plans.priority, slots: PLAN.plans.priority.slots.map(slot => ({
        ...slot, load_w: 8000, base_w: 2000, pv_w: 2000, grid_import_w: 6000, grid_export_w: 0,
        battery_charge_w: 0, battery_discharge_w: 0, boiler_consumption_w: 0,
        import_price_sek_per_kwh: 2, export_price_sek_per_kwh: 0.5,
        import_cost_sek: 3, export_revenue_sek: 0,
        device_loads_w: Object.fromEntries(loads.map(load => [load.key, load.watts])),
        device_commands: Object.fromEntries(loads.map(load => [load.key, { type: 'switch_schedule' as const, on_seconds: 900 }])),
      })) } },
    };
    await page.goto('/portal/energy-modeling?tab=plan');
    const cards = page.getByTestId('energy-totals').locator(':scope > div');
    const expectTotals = async (perQuarter: { consumption: number; imported: number; exported: number; cost: number }, today = false) => {
      const slots = replan.publishedPlan!.plans.priority.slots.filter(slot => !today
        || new Date(slot.start).toLocaleDateString('sv-SE', { timeZone: 'Europe/Stockholm' })
          === new Date(CAPTURED_AT).toLocaleDateString('sv-SE', { timeZone: 'Europe/Stockholm' }));
      const n = slots.length, priced = slots.filter(slot => slot.binding).length;
      const energy = (value: number) => `${(n * value).toFixed(1)} kWh`;
      for (const [index, value] of [0.5, perQuarter.consumption, perQuarter.imported, perQuarter.exported].entries()) {
        await expect(cards.nth(index)).toContainText(energy(value));
      }
      await expect(cards.nth(4)).toContainText(`${(priced * perQuarter.cost).toFixed(2)} SEK`);
    };
    const a = page.locator('[data-series-control="load:synthetic-a"] button');
    const b = page.locator('[data-series-control="load:synthetic-b"] button');
    const base = page.locator('[data-series-control="base"] button');
    const original = { consumption: 2, imported: 1.5, exported: 0, cost: 3 };
    await expectTotals(original);
    await a.click();
    await expectTotals({ consumption: 1, imported: 0.5, exported: 0, cost: 1 });
    await expect(page.getByTestId('visible-load-estimate')).toBeVisible();
    await b.focus();
    await b.press('Space');
    await expectTotals({ consumption: 0.5, imported: 0, exported: 0, cost: 0 });
    await base.click();
    await expectTotals({ consumption: 0, imported: 0, exported: 0.5, cost: -0.25 });
    await page.getByRole('button', { name: /^(Today|Idag)$/ }).click();
    await expectTotals({ consumption: 0, imported: 0, exported: 0.5, cost: -0.25 }, true);
    await expect(a).toHaveAttribute('aria-pressed', 'false');
    await a.click(); await b.click(); await base.click();
    await expectTotals(original, true);
    await expect(page.getByTestId('visible-load-estimate')).toHaveCount(0);
    const totals = await cards.allTextContents();
    await page.locator('[data-series-control="soc:home"] button').click();
    await expect(cards).toHaveText(totals);
    await a.click();
    await page.getByTestId('energy-totals').screenshot({ path: testInfo.outputPath('visible-load-totals.png') });
  });

  test('series controls hide and restore bands and storage independently', async ({ page }, testInfo) => {
    await page.goto('/portal/energy-modeling?tab=plan');
    const base = page.locator('[data-series-control="base"] button').first();
    const band = page.locator('svg path[data-band="base"]').first();
    await expect(base).toHaveAttribute('aria-pressed', 'true');
    expect((await band.boundingBox())!.height).toBeGreaterThan(5);
    await base.click();
    await expect(base).toHaveAttribute('aria-pressed', 'false');
    await expect.poll(async () => (await band.boundingBox())?.height ?? 0).toBeLessThan(1);
    await base.click();
    expect((await band.boundingBox())!.height).toBeGreaterThan(5);
    const car = page.locator('[data-series-control="soc:home"] button').first();
    await car.hover();
    await expect(page.locator('[data-series="flow:grid-in"]').first()).toHaveAttribute('opacity', '0.18');
    await car.click();
    await expect(car).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('[data-series="soc:home"]').first()).toHaveAttribute('opacity', '0');
    await car.click();
    await expect(car).toHaveAttribute('aria-pressed', 'true');
    await page.screenshot({ path: testInfo.outputPath('series-controls.png'), fullPage: true });
  });

  test('TEST ignores stale HA recovery and identity without locking replanning', async ({ page }) => {
    replan.reportedPlanId = REQUEST_ID;
    replan.refreshing = true;
    replan.row = { ...replan.row, ha_runtime_received_at: CAPTURED_AT, ha_runtime: {
      plan_id: REQUEST_ID, observed_at: '2026-08-04T12:00:00Z', state: 'ready', recovering: true,
      binding_until: PLAN.binding_until, valid_until: PLAN.valid_until,
    } };
    await page.goto('/portal/energy-modeling?tab=plan');
    await expect(page.locator(`code[title="${PLAN.plan_id}"]`).first()).toBeVisible();
    test.skip(!await isTestWebsite(page), 'TEST has no HA control authority.');
    await expectTestPlanStatus(page);
    await expect(page.getByTestId('plan-refresh-progress')).toHaveCount(0);
    await expect(page.getByRole('button', { name: replanButton })).toBeEnabled();
    await page.getByText(/Statusdetaljer|Status details/, { exact: true }).click();
    await expect(page.getByText(/Senaste status från HA|Last status from HA/)).toHaveCount(0);
  });

  for (const samePlan of [true, false]) {
    test(`shows the displayed and HA plan identities when they ${samePlan ? 'match' : 'differ'}`, async ({ page }) => {
      replan.reportedPlanId = samePlan ? PLAN.plan_id : REQUEST_ID;
      await page.goto('/portal/energy-modeling?tab=plan');
      await expect(page.locator(`code[title="${PLAN.plan_id}"]`).first()).toBeVisible();
      if (await isTestWebsite(page)) {
        await expectTestPlanStatus(page);
        await page.getByText(/Statusdetaljer|Status details/, { exact: true }).click();
        await expect(page.getByText(/Visat plan-ID|Displayed plan ID/)).toContainText(PLAN.plan_id);
        await expect(page.getByText(/Senast rapporterat plan-ID i HA|Last reported plan ID in HA/)).toHaveCount(0);
        return;
      }
      const identity = page.getByTestId('ha-plan-identity');
      await expect(identity).toContainText(replan.reportedPlanId.slice(0, 8));
      await expect(identity).toContainText(samePlan ? /Samma plan|Same plan/ : /Annan plan|Different plan/);
      // A different plan is coloured, not a banner; it returns to normal once HA matches.
      if (samePlan) await expect(identity).not.toHaveAttribute('data-different-plan');
      else await expect(identity).toHaveAttribute('data-different-plan', 'true');
      await expect(page.getByRole('alert').filter({ hasText: /Annan plan i HA|Different plan in HA/ })).toHaveCount(0);
      await expect(page.locator(`code[title="${PLAN.plan_id}"]`).first()).toHaveText(PLAN.plan_id.slice(0, 8));
      await page.getByText(/Statusdetaljer|Status details/, { exact: true }).click();
      await expect(page.getByText(/Visat plan-ID|Displayed plan ID/)).toContainText(PLAN.plan_id);
      await expect(page.getByText(/Senast rapporterat plan-ID i HA|Last reported plan ID in HA/)).toContainText(replan.reportedPlanId);
      await expect(page.getByText(/var 15:e minut|every 15 minutes/)).toBeVisible();
      await expect(page.getByText(/Nästa omplanering|Next replan/)).toHaveCount(0);
    });
  }

  test('a rejected delivery explains the mismatch without inventing stale live battery readings', async ({ page }) => {
    replan.reportedPlanId = REQUEST_ID;
    replan.acknowledgement = { status: 'rejected', message: 'optimisation plan was not issued recently', version: '0.9.0-beta.86' };
    // Frozen sources cover six hours; the actual plan covers seventy-two.
    await page.clock.setFixedTime(new Date(Date.parse(CAPTURED_AT) + 7 * 60 * 60_000));
    await page.goto('/portal/energy-modeling?tab=plan');
    await expect(page.locator(`code[title="${PLAN.plan_id}"]`).first()).toBeVisible();
    if (await isTestWebsite(page)) {
      await expectTestPlanStatus(page);
      await expect(page.getByRole('alert').filter({ hasText: /HA avvisade|HA rejected/ })).toHaveCount(0);
      await page.getByText(/Statusdetaljer|Status details/, { exact: true }).click();
      await expect(page.getByText(/Skapad från HA|Generated from HA/)).toContainText('0.9.0-beta.86');
      await expect(page.getByText(/Accepterad\/avvisad av HA|Acknowledged by HA/)).toHaveCount(0);
      await expect(page.getByRole('button', { name: replanButton })).toBeEnabled();
      return;
    }
    const rejection = page.getByRole('alert').filter({ hasText: /HA avvisade|HA rejected/ });
    await expect(rejection).toContainText('optimisation plan was not issued recently');
    await expect(rejection).toContainText(/tidigare planen fortfarande används|retained plan is still in use/);
    await expect(page.getByRole('button', { name: replanButton })).toBeEnabled();
    await rejection.getByText(/Vad det betyder|What this means/).click();
    await expect(rejection).toContainText('0.9.0-beta.86');
    await expect(rejection).toContainText(REQUEST_ID);
    await expect(rejection).not.toContainText(/batteriets mätvärden|battery readings/);
    // A historical ready report is not proof that an expired retained plan executes.
    replan.reportedValidUntil = CAPTURED_AT;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(rejection).not.toContainText(/tidigare planen fortfarande används|retained plan is still in use/);
  });

  test('the reported plan names the HA software that runs it', async ({ page }) => {
    replan.reportedPlanId = PLAN.plan_id;
    replan.client = { app_version: '0.1.0-beta.103', integration_version: '0.9.0-beta.146' };
    await page.goto('/portal/energy-modeling?tab=plan');
    await expect(page.locator(`code[title="${PLAN.plan_id}"]`).first()).toBeVisible();
    if (await isTestWebsite(page)) {
      await expectTestPlanStatus(page);
      await expect(page.getByTestId('ha-client-version')).toHaveCount(0);
      return;
    }
    await expect(page.getByTestId('ha-client-version'))
      .toHaveText(/(Rapporterad av SHS-app 0\.1\.0-beta\.103 · kärna|Reported by SHS app 0\.1\.0-beta\.103 · core) 0\.9\.0-beta\.146/);
    // An older client sends no versions, and the line is left out.
    replan.client = undefined;
    await page.reload();
    await expect(page.locator(`code[title="${PLAN.plan_id}"]`).first()).toBeVisible();
    await expect(page.getByTestId('ha-client-version')).toHaveCount(0);
  });

  test('aged frozen battery provenance does not invalidate a matching ready plan', async ({ page }) => {
    replan.reportedPlanId = PLAN.plan_id;
    await page.clock.setFixedTime(new Date(Date.parse(CAPTURED_AT) + 7 * 60 * 60_000));
    await page.goto('/portal/energy-modeling?tab=plan');
    await expect(page.locator(`code[title="${PLAN.plan_id}"]`).first()).toBeVisible();
    if (await isTestWebsite(page)) {
      await expectTestPlanStatus(page);
      await expect(page.getByRole('alert').filter({ hasText: /batteriets mätvärden|battery readings|avvisade|rejected/ })).toHaveCount(0);
      return;
    }
    await expect(page.getByText(/Senast rapporterad redo i HA|Last reported ready in HA/, { exact: true })).toBeVisible();
    await expect(page.getByRole('alert').filter({ hasText: /batteriets mätvärden|battery readings|avvisade|rejected/ })).toHaveCount(0);
  });

  test('a newer unreadable cloud plan cannot confirm the retained older chart', async ({ page }) => {
    replan.reportedPlanId = PLAN.plan_id;
    await page.goto('/portal/energy-modeling?tab=plan');
    await expect(page.locator(`code[title="${PLAN.plan_id}"]`).first()).toBeVisible();
    const testWebsite = await isTestWebsite(page);
    if (testWebsite) await expectTestPlanStatus(page);
    else await expect(page.getByTestId('ha-plan-identity')).toContainText(/Samma plan|Same plan/);
    replan.publishedPlan = { ...PLAN, plan_id: REQUEST_ID };
    replan.reportedPlanId = REQUEST_ID;
    replan.unsupportedPlan = true;
    replan.acknowledgement = { status: 'rejected', message: 'Rejection belongs to the newer unreadable plan', version: 'newer-version' };
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(page.getByRole('alert')).toContainText(/Webbplatsen kan inte visa det mottagna planformatet|The website cannot display the received plan format/);
    await expect(page.locator(`code[title="${PLAN.plan_id}"]`).first()).toBeVisible();
    if (testWebsite) await expectTestPlanStatus(page);
    else await expect(page.getByTestId('ha-plan-identity')).toContainText(/Annan plan|Different plan/);
    await expect(page.getByText(/Senast rapporterad redo i HA|Last reported ready in HA/, { exact: true })).toHaveCount(0);
    await expect(page.getByRole('alert')).not.toContainText('Rejection belongs to the newer unreadable plan');
  });

  test('configuration refresh retains the plan, locks saves and recovers automatically', async ({ page }) => {
    replan.reportedPlanId = PLAN.plan_id;
    await page.goto('/portal/energy-modeling?tab=thermal');
    const identity = page.locator(`code[title="${PLAN.plan_id}"]`).first();
    await expect(identity).toBeVisible();
    test.skip(await isTestWebsite(page), 'HA recovery status is only authoritative on the live website.');
    await expect(page.getByRole('button', { name: replanButton })).toHaveCount(0);
    replan.refreshing = true;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const banner = page.getByTestId('plan-refresh-progress');
    await expect(banner).toBeVisible();
    await expect(banner.locator('.animate-spin')).toBeVisible();
    await expect(identity).toBeVisible();
    for (const button of await page.getByRole('button', { name: /^(Spara|Save)$/ }).all()) {
      await expect(button).toBeDisabled();
    }
    await page.screenshot({ path: '/tmp/shs-website-refresh.png', fullPage: false });
    replan.refreshing = false;
    replan.publishedPlan = { ...PLAN, plan_id: REQUEST_ID };
    replan.reportedPlanId = REQUEST_ID;
    await expect(banner).toHaveCount(0);
    await expect(page.locator(`code[title="${REQUEST_ID}"]`).first()).toBeVisible();
    await page.goto('/portal/energy-modeling?tab=plan');
    await expect(page.getByRole('button', { name: replanButton })).toBeEnabled();
  });

  test('failed background reads retain the chart and display readable persistent errors', async ({ page }) => {
    replan.reportedPlanId = PLAN.plan_id;
    await page.goto('/portal/energy-modeling?tab=plan');
    const identity = page.locator(`code[title="${PLAN.plan_id}"]`).first();
    await expect(identity).toBeVisible();
    replan.readError = true;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(page.getByTestId('plan-refresh-progress')).toBeVisible();
    await expect(identity).toBeVisible();
    await expect(page.getByText(/Database temporarily unavailable/)).toBeVisible();
    await expect(page.getByText('[object Object]', { exact: true })).toHaveCount(0);
    await expect(identity).toBeVisible();
    replan.readError = false;
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(page.getByText(/Database temporarily unavailable/)).toHaveCount(0);
    await expect(identity).toBeVisible();
  });

  test('pool comfort target is saved from the comfort tab', async ({ context, page }) => {
    let stored: Record<string, unknown> | null = null;
    await context.route('**/rest/v1/energy_optimisation_comfort_targets*', async route => {
      if (route.request().method() === 'POST') {
        stored = route.request().postDataJSON();
        await route.fulfill({ status: 201, body: '' });
        return;
      }
      // A home that has never set its targets has no row.
      const single = (route.request().headers().accept || '').includes('vnd.pgrst.object');
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify(single ? stored : stored ? [stored] : []) });
    });
    await page.goto('/portal/energy-modeling?tab=comfort');
    const card = page.getByTestId('comfort-targets-card');
    const pool = card.locator('#comfort-target-pool');
    const save = card.getByRole('button', { name: /^(Spara|Save)$/ });
    // The defaults stand until the household says otherwise, and there is nothing to save.
    await expect(pool).toHaveValue('30');
    await expect(card.locator('#comfort-target-car')).toHaveCount(0);
    await expect(save).toBeDisabled();
    // An impossible value cannot be saved.
    await pool.fill('55');
    await expect(save).toBeDisabled();
    await expect(card.getByRole('alert')).toBeVisible();
    await pool.fill('29,5');
    await save.click();
    await expect.poll(() => stored).not.toBeNull();
    expect(stored).toMatchObject({ home_id: HOME_ID, customer_id: CUSTOMER_ID, pool_target_c: 29.5 });
    await expect(save).toBeDisabled();
    await page.reload();
    await expect(card.locator('#comfort-target-pool')).toHaveValue('29.5');
    // Planning comes from the live engine; manual schedule and value-curve editors are gone.
    await expect(page.getByRole('tab', { name: /^(Bygg plan|Build a plan)$/ })).toHaveCount(0);
    await expect(page.getByRole('tab', { name: /^(Ekonomi|Economics)$/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^(Ekonomi|Economics)$/ })).toHaveCount(0);
  });

  test('accuracy buttons open compact device lists with all five grades', async ({page}) => {
    const devices = [['baseline','Baseline',94,'green'],['ev','Car',84,'lime'],['pool','Pool',74,'yellow'],
      ['boiler','Water boiler',64,'orange'],['battery','House battery',54,'red'],
      ...Array.from({length:15},(_,i)=>[`device-${i}`,`Bedroom heater ${i+1}`,null,null])].map(([key,name,percentage,grade]) => ({key,name,percentage,grade,quarters:96,predicted_kwh:22,actual_kwh:20,
      bias_kwh:2,bias_percent:10,absolute_error_kwh:4,gaps:0,daily:[{key:'2026-10-24',percentage:75,grade:'yellow',quarters:96,
        predicted_kwh:22,actual_kwh:20,bias_kwh:2,bias_percent:10,absolute_error_kwh:4}],models:[],leads:[],
      ...(key==='battery'?{battery:{charge:{percentage:91,grade:'green',quarters:96,predicted_kwh:11,actual_kwh:10,bias_kwh:1,bias_percent:10,absolute_error_kwh:1},
        discharge:{percentage:47,grade:'red',quarters:96,predicted_kwh:11,actual_kwh:10,bias_kwh:1,bias_percent:10,absolute_error_kwh:1}}}:{})}));
    replan.accuracy = {version:3,calculated_at:CAPTURED_AT,scheduled_at:CAPTURED_AT,timezone:'Europe/Stockholm',historical_from:CAPTURED_AT,
      historical:{percentage:64,grade:'orange',devices},prices:{percentage:80,grade:'lime',quarters:96},
      room_temperature:{tolerance_c:.5,rooms:[{key:'bath',name:'Master bathroom',percentage:82,grade:'lime',quarters:180,
        mean_absolute_error_c:.31,bias_c:-.1},
        ...Array.from({length:6},(_,i)=>({key:`room-${i}`,name:`Bedroom ${i+1}`,percentage:82,grade:'lime',quarters:180,
          mean_absolute_error_c:.31,bias_c:-.1}))]}};
    replan.reportedPlanId = PLAN.plan_id;
    replan.inputAccuracy = {version:1,observed_at:CAPTURED_AT,percentage:88,grade:'lime',checks:[
      {key:'prices',percentage:80,grade:'lime',quarters:96,calculated_at:CAPTURED_AT,issues:[]},
      {key:'sensors',percentage:98,grade:'green',healthy:63,expected:64,issues:['sensor.kitchen_heater_power']},
      {key:'measurements',percentage:54,grade:'red',healthy:52,expected:96,issues:[]},
      {key:'room_models',percentage:50,grade:'red',healthy:1,expected:2,issues:['Master bathroom: insufficient_heating,poor_fit']}]};
    await page.goto('/portal/energy-modeling?tab=plan');
    await expect(page.getByRole('button',{name:/Forecast accuracy %|Prognosnoggrannhet %/})).toHaveCount(0);
    const input = page.getByRole('button',{name:/Input accuracy %|Indatanoggrannhet %/});
    await expect(input).toContainText('88');
    await input.click();
    const checks = page.getByRole('dialog');
    await expect(checks.getByText(/sensor\.kitchen_heater_power/)).toBeVisible();
    await expect(checks.getByText(/52 (of|av) 96/)).toBeVisible();
    await expect(checks.getByText(/(Estimates against published prices|Uppskattning mot publicerat pris), 96/)).toBeVisible();
    await expect(checks.getByText(/(1 of 2 rooms modelled|1 av 2 rum med värmemodell): Master bathroom: (too little heating, poor fit|för lite uppvärmning, dålig anpassning)/)).toBeVisible();
    await page.screenshot({path:test.info().outputPath('website-input-accuracy.png')});
    await page.keyboard.press('Escape');
    await expect(input).toBeFocused();
    const forecast = page.getByRole('button',{name:/Historical accuracy %|Historisk noggrannhet %/});
    await expect(forecast).toContainText('64');
    const status = page.getByTestId('plan-status-row').getByLabel(/Home Assistant connection|Home Assistant-anslutning/);
    await expect(status).toHaveText(/^(Connected|Disconnected|Ansluten|Frånkopplad)$/);
    await expect(status).not.toContainText(/connecting|disconnecting|\d+s/i);
    await forecast.click();
    const popup = page.getByRole('dialog');
    await expect(popup.getByText('Baseline',{exact:true})).toBeVisible();
    for (const n of [94,84,74,64,54]) await expect(popup.getByText(`${n}%`,{exact:true})).toBeVisible();
    const baseline=popup.getByTestId('accuracy-energy-baseline');
    await baseline.locator('summary').first().click();
    await expect(baseline).toContainText(/Overestimated|Överskattat/);
    await expect(baseline).toContainText('10%');
    await expect(baseline).toContainText(/96 (compared quarters|jämförda kvartar)/);
    await baseline.getByText(/^(By day|Per dag)$/).click();
    await expect(baseline.getByText('2026-10-24',{exact:true})).toBeVisible();
    const battery=popup.getByTestId('accuracy-energy-battery');
    await battery.locator('summary').first().click();
    await expect(battery.getByTestId('accuracy-battery-charge')).toContainText('91%');
    await expect(battery.getByTestId('accuracy-battery-discharge')).toContainText('47%');
    await expect(popup.getByTestId('accuracy-schedule')).toContainText(/Compared period|Jämförd period/);
    // Room temperature is its own section, never a row among the meters.
    const rooms = popup.getByTestId('room-temperature-accuracy');
    await expect(rooms).toContainText(/Room temperature|Rumstemperatur/);
    await expect(rooms).toContainText('Master bathroom');
    await expect(rooms).toContainText('82%');
    await expect(rooms).toContainText(/±0\.3 °C/);
    await expect(popup.getByTestId('accuracy-schedule')).toContainText(/Calculated|Beräknad/);
    await page.keyboard.press('Escape');
    await expect(forecast).toBeFocused();
    await forecast.click();
    await expect(page.getByRole('dialog').getByRole('heading',{name:/Historical accuracy %|Historisk noggrannhet %/})).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCSS('opacity','1');
    expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth)).toBe(false);
    for (const viewport of [{width:1280,height:720},{width:390,height:660}]) {
      await page.setViewportSize(viewport);
      const heading = popup.getByRole('heading',{name:/Historical accuracy %|Historisk noggrannhet %/});
      const close = popup.getByRole('button',{name:'Close',exact:true});
      await expect(heading).toBeInViewport();
      await expect(close).toBeInViewport();
      await expect.poll(async()=>{
        const bounds = await popup.boundingBox();
        return bounds !== null && bounds.y >= 16 && bounds.y + bounds.height <= viewport.height - 16
          && bounds.x >= 16 && bounds.x + bounds.width <= viewport.width - 16;
      }).toBe(true);
      const details = popup.getByTestId('accuracy-details');
      expect(await details.evaluate(el=>el.scrollHeight>el.clientHeight)).toBe(true);
      await details.evaluate(el=>{el.scrollTop=el.scrollHeight;});
      await expect(popup.getByTestId('accuracy-schedule')).toBeInViewport();
      await expect(heading).toBeInViewport();
      await expect(close).toBeInViewport();
      await page.screenshot({path:test.info().outputPath(`website-accuracy-${viewport.width}.png`)});
      await details.evaluate(el=>{el.scrollTop=0;});
    }
    await popup.getByRole('button',{name:'Close',exact:true}).click();
    await expect(forecast).toBeFocused();
  });

  test('accuracy refresh retains unchanged diagnostics and refetches after correction, absence and reload', async ({page}) => {
    await page.clock.install();
    const report = {version:3,calculated_at:CAPTURED_AT,scheduled_at:CAPTURED_AT,timezone:'Europe/Stockholm',
      historical:{percentage:84,grade:'lime',devices:[]},calculations:[{key:'synthetic',bias_kwh:1}]};
    replan.accuracy=report; replan.accuracyReads=[];
    await page.goto('/portal/energy-modeling?tab=plan');
    const accuracy=page.getByRole('button',{name:/Historical accuracy %|Historisk noggrannhet %/});
    await expect(accuracy).toContainText('84');
    expect(replan.accuracyReads[0].known).toBeNull();
    await page.clock.fastForward(31_000);
    await expect.poll(()=>replan.accuracyReads!.at(-1)?.state).toBe('unchanged');
    await expect(accuracy).toContainText('84');
    expect(replan.accuracyReads.at(-1)!.bytes).toBeLessThan(100);
    replan.accuracy={...report,historical:{...report.historical,percentage:74,grade:'yellow'}};
    await page.clock.fastForward(31_000);
    await expect(accuracy).toContainText('74');
    expect(replan.accuracyReads.at(-1)!.state).toBe('changed');
    replan.accuracy=undefined;
    await page.clock.fastForward(31_000);
    await expect(accuracy).toContainText('—');
    replan.accuracy=report;
    await page.clock.fastForward(31_000);
    await expect(accuracy).toContainText('84');
    expect(replan.accuracyReads.at(-1)!.known).toBeNull();
    await page.reload();
    await expect(accuracy).toContainText('84');
    expect(replan.accuracyReads.at(-1)!.known).toBeNull();
  });

  test('failed accuracy reporting leaves the plan and replanning available', async ({page}) => {
    await page.route('**/rest/v1/rpc/read_energy_forecast_accuracy', route => route.abort('failed'));
    await page.goto('/portal/energy-modeling?tab=plan');
    await expect(page.getByRole('button',{name:replanButton})).toBeEnabled();
    await page.getByRole('button',{name:/Historical accuracy %|Historisk noggrannhet %/}).click();
    await expect(page.getByRole('dialog')).toContainText(/Accuracy unavailable|Noggrannhet är inte tillgänglig/);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button',{name:replanButton})).toBeEnabled();
  });

  test('routine learning does not create a banner or block replanning', async ({page})=>{
    replan.publishedPlan={...PLAN,planning_warnings:[{code:'profile_estimated',scope:'base',severity:'error',
      message:'Five historical quarters lack observations.',consequence:'Planning continues using observed neighbouring quarters.'},
      {code:'pool_model_quality',scope:'pool',severity:'warning',message:'limited_idle_observations, limited_response_observations',
        consequence:'Learning continues.'}]};
    await page.goto('/portal/energy-modeling?tab=plan');
    const notes=page.getByTestId('planning-notes');
    await expect(notes).toHaveCount(0);
    await expect(page.getByRole('button',{name:replanButton})).toBeEnabled();
    replan.publishedPlan={...PLAN,planning_warnings:[]};await page.reload();
    await expect(notes).toHaveCount(0);
  });

  test('a vacation is one quiet control in the status row, not a planning note or a banner', async ({page})=>{
    // Synthetic notes, as the planner words them.
    replan.publishedPlan={...PLAN,planning_warnings:[
      {code:'vacation_mode',scope:'home',severity:'warning',
        message:'Vacation mode until 28 Dec, 18:00: Synthetic hall, Synthetic study are held in Off mode whatever the Comfort routine says.',
        consequence:'Each room is warmed again in time for its first Comfort period after the vacation ends.'},
      {code:'vacation_hot_water',scope:'boiler',severity:'warning',
        message:'Synthetic boiler: off for the vacation, then reheated from 27 Dec, 02:00 for about 5 hours.',
        consequence:'After that run the daily allowance and the 12-hour rule apply again.'}]};
    await page.goto('/portal/energy-modeling?tab=plan');
    const vacation=page.getByTestId('plan-status-row').getByTestId('vacation-notes');
    await expect(vacation).toHaveText(/Vacation mode|Semesterläge/);
    // It is what the household asked for: no count, no planning note, no replan recommendation.
    await expect(page.getByTestId('planning-notes')).toHaveCount(0);
    await expect(page.getByTestId('replan-recommendations')).toHaveCount(0);
    await vacation.click();
    const notes=page.getByTestId('vacation-notes-list').getByRole('listitem');
    await expect(notes).toHaveCount(2);
    await expect(notes.nth(0)).toContainText('Synthetic hall, Synthetic study are held in Off mode');
    await expect(notes.nth(1)).toContainText('reheated from 27 Dec, 02:00 for about 5 hours');
    await page.keyboard.press('Escape');
    await expect(vacation).toBeFocused();
    await expect(page.getByRole('button',{name:replanButton})).toBeEnabled();
    // Home again: the same quiet control says which days the first plans at home are forecast from.
    replan.publishedPlan={...PLAN,planning_warnings:[
      {code:'home_days_forecast',scope:'home',severity:'warning',
        message:'Base load, device profiles and hot water for the days at home are forecast from days at home, not from the empty house.',
        consequence:'7 days measured during the vacation are left out of them; 7 days at home from before it are remembered until new days at home replace them.'}]};
    await page.reload();
    await expect(page.getByTestId('planning-notes')).toHaveCount(0);
    await page.getByTestId('plan-status-row').getByTestId('vacation-notes').click();
    await expect(page.getByTestId('vacation-notes-list').getByRole('listitem')).toHaveText(/7 days at home from before it are remembered/);
    await page.keyboard.press('Escape');
    replan.publishedPlan={...PLAN,planning_warnings:[]};await page.reload();
    await expect(page.getByTestId('vacation-notes')).toHaveCount(0);
  });

  test('planning notes identify each affected room and its connected rooms without forecasts or measurements', async ({page}) => {
    // Independently generated synthetic room identities; no projection or history
    // exists for these rooms. The app's mappings still identify every note.
    const rooms = [
      { key: 'synthetic-hall', name: 'Synthetic hall' },
      { key: 'synthetic-study', name: 'Synthetic study' },
      { key: 'synthetic-cellar', name: 'Synthetic cellar' },
    ];
    replan.devices = rooms.map(room => ({
      id: `${room.key}-heater`, device_key: `${room.key}-heater`, name: `${room.name} heater`,
      category: 'heating', planning_role_override: 'controllable', control_type_override: 'setpoint',
      mapping_status: 'ready', mapped_control_type: 'setpoint',
      mapping_summary: { room_key: room.key, room_name: room.name },
    }));
    replan.publishedPlan = { ...PLAN, planning_warnings: rooms.slice(0, 2).map(room => ({
      code: 'room_evidence_unavailable', scope: room.key, severity: 'warning',
      message: 'A connected room has no supported thermal response or bounded initial state.',
      consequence: 'The affected room keeps comfort instructions and measured electrical demand.',
      evidence: { peers: 'synthetic-cellar' },
    })) };
    await page.goto('/portal/energy-modeling?tab=plan');
    await page.getByTestId('planning-notes').click();
    const notes = page.getByTestId('planning-warnings').getByRole('listitem');
    await expect(notes).toHaveCount(2);
    for (const [index, room] of rooms.slice(0, 2).entries()) {
      await expect(notes.nth(index)).toContainText(room.name);
      await expect(notes.nth(index)).toContainText(/(?:Connected rooms|Anslutna rum): Synthetic cellar/);
      await expect(notes.nth(index)).not.toContainText(room.key);
    }
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('planning-notes')).toBeFocused();
    await expect(page.getByRole('button', {name: replanButton})).toBeEnabled();
  });

  test('an unavailable comparison leaves the executable plan visible and replanning enabled', async ({page}) => {
    replan.publishedPlan = {...PLAN, plans: {...PLAN.plans,
      baseline: {...PLAN.plans.baseline, status: 'infeasible', validation_errors: ['shared_grid_limit'], slots: [], summary: null}},
      planning_warnings: [{code: 'baseline_unavailable', scope: 'comparison', severity: 'warning',
        message: 'The comparison baseline could not be projected: shared_grid_limit.',
        consequence: 'The selected control plan remains available. Baseline forecasts and cost comparisons are unavailable.'}]};
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.goto('/portal/energy-modeling?tab=plan');
    // A note, not a banner: the page opens on the plan, the note on request.
    await expect(page.getByTestId('planning-warnings')).toHaveCount(0);
    await page.getByTestId('planning-notes').click();
    await expect(page.getByTestId('planning-warnings')).toContainText('The selected control plan remains available.');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('group', {name: /effektflöden|power flows/i}).first()).toBeVisible();
    await expect(page.getByRole('button', {name: replanButton})).toBeEnabled();
    expect(pageErrors).toEqual([]);
    replan.publishedPlan = PLAN;
    await page.reload();
    await expect(page.getByTestId('planning-notes')).toHaveCount(0);
    await expect(page.getByRole('group', {name: /effektflöden|power flows/i}).first()).toBeVisible();
  });

  test('the planner installation address can be edited in its existing home',async({context,page})=>{
    const home={id:HOME_ID,name:'My home',address_text:'Old installation address'};
    let saved:Record<string,string>|null=null;
    await context.route('**/rest/v1/homes*',async route=>{
      if(route.request().method()==='PATCH') {saved=route.request().postDataJSON();Object.assign(home,saved);}
      const single=(route.request().headers().accept??'').includes('vnd.pgrst.object');
      await route.fulfill({json:single?home:[home]});
    });
    await page.goto('/portal/energy-modeling?tab=plan');
    await page.getByRole('button',{name:/Redigera installationsadress|Edit installation address/}).click();
    await expect(page.getByLabel(/Installationsadress|Installation address/)).toHaveValue('Old installation address');
    await page.getByLabel(/Installationsadress|Installation address/).fill('New installation address');
    await page.getByRole('button',{name:/^Spara$|^Save$/}).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(saved).toEqual({name:'My home',address_text:'New installation address'});
  });

  test('recommendations are shared, expandable, and clear when the published row clears them', async ({ page }) => {
    replan.row = {...replan.row, replan_recommendations: [{key: 'household_energy', reason: 'Rolling four-quarter difference exceeded 6 kWh.', occurred_at: CAPTURED_AT}]};
    await page.goto('/portal/energy-modeling?tab=plan');
    const banner = page.getByTestId('replan-recommendations');
    await expect(banner).toBeVisible();
    await banner.locator('summary').click();
    await expect(banner.getByText(/Rolling four-quarter/)).toBeVisible();
    replan.row = {...replan.row, replan_recommendations: []};
    await page.reload();
    await expect(banner).toHaveCount(0);
    await page.goto('/portal/energy-modeling?tab=thermal');
    await expect(page.getByRole('button', {name: replanButton})).toHaveCount(0);
  });

  test('a device left out for an impossible reading is named while the rest stays planned', async ({ page }) => {
    const input = snapshot();
    input.pool = { ...input.pool!, water_temperature_c: 500, source_entity_ids: { water_temperature: 'sensor.pool_water' } };
    const isolated = runRulesPlanner({ snapshot: input, now: (new Date(CAPTURED_AT)).toISOString(), price_archive: [] }).plan;
    expect(isolated.status).toBe('ready');
    expect(isolated.plans.priority.dispatched_devices).toContain('battery');
    replan.publishedPlan = { ...isolated, plan_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' };
    await page.goto('/portal/energy-modeling?tab=plan');
    const banner = page.getByTestId('measurement-issues');
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(/Poolen: vattentemperaturen visar 500 °C|Pool: the water temperature reads 500 °C/);
    // The reading is named by its device; the Home Assistant entity behind it is not shown.
    await expect(banner).not.toContainText('sensor.');
    await expect(banner).toContainText(/Resten av hemmet planeras som vanligt|The rest of the home is planned as usual/);
    replan.publishedPlan = undefined;
    await page.reload();
    await expect(banner).toHaveCount(0);
  });

  test('pressing it uses only the button for progress and clears redundant warnings', async ({ page }) => {
    replan.row.replan_recommendations = [{key: 'changed', reason: 'Measurements changed', occurred_at: CAPTURED_AT}];
    await page.goto('/portal/energy-modeling?tab=plan');

    const button = page.getByRole('button', { name: replanButton });
    await expect(button).toBeEnabled();
    await expect(page.getByTestId('replan-recommendations')).toBeVisible();
    await page.setViewportSize({ width: 375, height: 812 });
    const bounds = await button.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(375);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(page.getByRole('button', { name: /^(My home|Mitt hem|Example|Exempel)$/ })).toHaveCount(0);
    await button.click();
    await expect(page.getByTestId('replan-recommendations')).toHaveCount(0);
    await expect(page.getByTestId('plan-refresh-progress')).toHaveCount(0);
    await expect(page.getByText(/Omplanering beställd|Replan requested/)).toHaveCount(0);

    // The failure this replaces: a red toast saying the stored snapshot was
    // too old to plan against. Nothing may report the request as refused.
    await expect(page.getByText(/Kunde inte planera om|Could not replan/)).toHaveCount(0);
    await expect(page.getByText(/captured_at/)).toHaveCount(0);

    await expect(
      page.getByRole('button', { name: replanButton }),
    ).toHaveAttribute('aria-busy', 'true');
    // Asking twice cannot help: the house is already building the answer.
    await expect(button).toBeDisabled();
  });

  test('unavailable device forecasts stay in base demand and recover as scheduled bands', async ({ page }) => {
    const model = mixedModeFixture.plan.device_models[0];
    const models = [
      { ...model, key: 'synthetic-charger', name: 'Synthetic charger', category: 'ev_charging' as const, control_type: 'variable_power' as const, planning_service: undefined },
      { ...model, key: 'synthetic-heater', name: 'Synthetic heater', category: 'heating' as const, control_type: 'setpoint' as const, planning_service: undefined },
      { ...model, key: 'synthetic-pump', name: 'Synthetic pump', control_type: 'switch_schedule' as const, planning_service: undefined },
      { ...model, key: 'synthetic-water', name: 'Synthetic hot water', category: 'hot_water' as const, control_type: 'permit_inhibit' as const, planning_service: undefined },
    ];
    const loads = { 'synthetic-charger': 2200, 'synthetic-heater': 600, 'synthetic-pump': 400, 'synthetic-water': 800 };
    const publish = (available: boolean) => {
      replan.publishedPlan = { ...PLAN, capabilities: { ...PLAN.capabilities, boiler: true }, device_models: models,
        plans: { ...PLAN.plans, priority: { ...PLAN.plans.priority, slots: PLAN.plans.priority.slots.map(slot => ({
          ...slot, load_w: 5000, grid_import_w: 5000, device_loads_w: loads,
          boiler_expected_w: 800, boiler_permitted: available,
          device_commands: available ? {
            'synthetic-charger': { type: 'variable_power', value: 6, unit: 'A' },
            'synthetic-heater': { type: 'setpoint', target_c: 21, minimum_c: 5, maximum_c: 30 },
            'synthetic-pump': { type: 'switch_schedule', on_seconds: 900 },
            'synthetic-water': { type: 'permit_inhibit', permitted: true },
          } : Object.fromEntries(models.map(device => [device.key,
            { type: 'unavailable' as const, reason: 'Synthetic observation outage' }])),
        })) } },
      };
    };
    const chart = page.getByRole('group', { name: /effektflöden|power flows/i }).first();
    const baseReading = () => page.getByRole('tooltip').getByText(/^(Baslast|Base load)$/).locator('xpath=ancestor::div[1]');
    publish(false);
    await page.goto('/portal/energy-modeling?tab=plan');
    for (const model of models) await expect(chart.locator(`[data-band="${model.key}"]`)).toHaveCount(0);
    await chart.focus(); await chart.press('ArrowRight');
    await expect(baseReading()).toContainText('5.00 kW');

    publish(true);
    await page.reload();
    for (const model of models) await expect(chart.locator(`[data-band="${model.key}"]`)).toBeVisible();
    await chart.focus(); await chart.press('ArrowRight');
    await expect(baseReading()).toContainText('1.00 kW');
  });

  test('exports which plan and data sources the chart showed during a replan', async ({ page }) => {
    const replacementId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const model = mixedModeFixture.plan.device_models[0];
    const evBattery = JSON.parse(readFileSync(new URL('../contracts/ha-api/fixtures/schema-6-dispatched-ev-plan.json', import.meta.url), 'utf8')).plan.ev_battery;
    const historyStart = new Date(Date.parse(CAPTURED_AT) - 900_000).toISOString();
    replan.reportedPlanId = PLAN.plan_id;
    replan.history = [{ start_ts: historyStart, total_load_kwh: 0.8 }];
    replan.deviceHistory = [{ start_ts: historyStart, device_energy_kwh: { charger: 0.2 } }];
    await page.goto('/portal/energy-modeling?tab=plan');
    await page.getByRole('button', { name: /^(Today|Idag)$/ }).click();

    const button = page.getByRole('button', { name: replanButton });
    const requested = page.waitForResponse(response => response.url().includes('/energy-optimisation-replan'));
    await button.click();
    await requested;
    await expect(button).toHaveAttribute('aria-busy', 'true');
    replan.acknowledgement = { status: 'pending', message: null, version: null };
    replan.publishedPlan = {
      ...PLAN, plan_id: replacementId, capabilities: { ...PLAN.capabilities, ev: true }, ev_battery: evBattery,
      device_models: [
        { ...model, key: 'charger', name: 'Synthetic car charger', category: 'ev_charging', planning_service: undefined },
        { ...model, key: 'heater', name: 'Synthetic heater', planning_service: undefined },
      ],
      plans: { ...PLAN.plans, priority: { ...PLAN.plans.priority, slots: PLAN.plans.priority.slots.map(slot => ({
        ...slot, load_w: 2500, ev_soc: 0.7, ev_soc_from_charging: 0.75,
        device_loads_w: { charger: 1500, heater: 500 },
        device_commands: {
          charger: { type: 'variable_power', value: 5, unit: 'A' },
          heater: { type: 'unavailable', reason: 'Synthetic unavailable control' },
        },
      })) } },
    };
    await expect(page.locator(`code[title="${replacementId}"]`).first()).toBeVisible();
    replan.reportedPlanId = replacementId;
    replan.acknowledgement = { status: 'accepted', message: null, version: null };
    replan.row.replan_completed_request_id = REQUEST_ID;
    await expect(button).toBeEnabled();

    await expect(page.locator('path[data-band="heater"]')).toHaveCount(0);

    await page.locator('summary').filter({ hasText: /^(Diagnostik|Diagnostics)$/ }).click();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: /Ladda ned planens visningslogg|Download plan display trace/ }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe('shs-plan-display-trace.json');
    const { events } = JSON.parse(readFileSync((await file.path())!, 'utf8'));
    const rendered = {
      event: 'chart_rendered', plan_id: replacementId, replan_request_id: REQUEST_ID,
      ha_reported_plan_id: PLAN.plan_id, ha_ack_status: 'pending',
      chart: expect.objectContaining({
        window: 0,
        measured_quarters: 1,
        ev_soc: expect.objectContaining({ includes_estimated_driving: true, max_driving_difference_points: 5 }),
        power: expect.arrayContaining([
          expect.objectContaining({ device_key: 'charger', power_by_source: expect.objectContaining({
            measured: { quarters: 1, chart_kwh: 0.2, peak_w: 800 },
            scheduled: expect.objectContaining({ peak_w: 1500 }),
          }) }),
        ]),
        background_forecasts: expect.arrayContaining([
          expect.objectContaining({ device_key: 'heater', peak_w: 500 }),
        ]),
      }),
    };
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'replan_clicked', displayed_plan_id: PLAN.plan_id }),
      expect.objectContaining({ event: 'replan_response', replan_request_id: REQUEST_ID, queued: true }),
      expect.objectContaining({ event: 'replan_completed', replan_request_id: REQUEST_ID, displayed_plan_id: replacementId }),
      expect.objectContaining(rendered),
      expect.objectContaining({ event: 'chart_rendered', plan_id: replacementId,
        ha_reported_plan_id: replacementId, ha_ack_status: 'accepted' }),
    ]));
    const received = events.findIndex((event: { event: string; plan_id?: string }) =>
      event.event === 'portal_response' && event.plan_id === replacementId);
    const displayed = events.findIndex((event: { event: string; plan_id?: string }) =>
      event.event === 'chart_rendered' && event.plan_id === replacementId);
    expect(received).toBeGreaterThanOrEqual(0);
    expect(displayed).toBeGreaterThan(received);
  });

  test('a later completed request also releases this browser’s busy button', async ({ page }) => {
    await page.goto('/portal/energy-modeling?tab=plan');
    const button = page.getByRole('button', { name: replanButton });
    const requested = page.waitForResponse(response => response.url().includes('/energy-optimisation-replan'));
    await button.click();
    await requested; // The request handler must finish before simulating a later completion.
    await expect(button).toHaveAttribute('aria-busy', 'true');
    const laterRequest = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    replan.row = { ...idle, replan_request_id: laterRequest,
      replan_completed_request_id: laterRequest, replan_requested_at: CAPTURED_AT };
    await expect(button).toBeEnabled();
    await expect(button).toHaveAttribute('aria-busy', 'false');
  });

  test('a request already outstanding is shown to whoever opens the page', async ({ page }) => {
    // The wait belongs to the house, not to the browser that started it: a
    // reload, a second tab and a returning visitor all see the same thing.
    replan.row = {
      replan_request_id: REQUEST_ID,
      replan_requested_at: CAPTURED_AT,
      replan_completed_request_id: null,
      replan_error: null,
    };
    await page.goto('/portal/energy-modeling?tab=plan');

    await expect(
      page.getByRole('button', { name: replanButton }),
    ).toHaveAttribute('aria-busy', 'true');
    await expect(page.getByRole('button', { name: replanButton })).toBeDisabled();
  });

  test('the busy button names each stage of the replan in one word', async ({ page }) => {
    replan.row = {
      replan_request_id: REQUEST_ID,
      replan_requested_at: CAPTURED_AT,
      replan_completed_request_id: null,
      replan_error: null,
    };
    let stage = 'refitting';
    await page.route('**/rest/v1/rpc/get_energy_replan_progress', route => route.fulfill({
      json: { request_id: REQUEST_ID, stage, refitting_rooms: stage === 'refitting' ? 2 : 0 } }));
    await page.goto('/portal/energy-modeling?tab=plan');
    const button = page.getByRole('button', { name: replanButton });
    const word = page.getByTestId('replan-stage');
    await expect(word).toHaveText('Anpassar');
    await expect(button).toHaveAccessibleName('Planera om nu – Anpassar');
    await expect(button).toBeDisabled();
    stage = 'measuring';
    await expect(word).toHaveText('Mäter');
    stage = 'planning';
    await expect(word).toHaveText('Planerar');
    replan.row = { ...replan.row, replan_completed_request_id: REQUEST_ID };
    await expect(button).toBeEnabled();
    await expect(word).toHaveCount(0);
    await expect(button).toHaveText('Planera om nu');
  });

  test('a house that could not answer says why, and can be asked again', async ({ page }) => {
    replan.row = {
      replan_request_id: REQUEST_ID,
      replan_requested_at: CAPTURED_AT,
      replan_completed_request_id: null,
      replan_error: 'kitchen: no trained thermal model is available',
    };
    await page.goto('/portal/energy-modeling?tab=plan');

    await expect(
      page.getByText(/kitchen: no trained thermal model is available/),
    ).toBeVisible();
    // A failure is not a dead end — the next quarter may well succeed.
    await expect(page.getByRole('button', { name: replanButton })).toBeEnabled();
  });

  test('an answered request leaves the panel alone', async ({ page }) => {
    // The ids stay on the row as the record of the last request. Read as "a
    // request exists", every visit after the first replan would show a wait
    // that never ends.
    replan.row = {
      replan_request_id: REQUEST_ID,
      replan_requested_at: CAPTURED_AT,
      replan_completed_request_id: REQUEST_ID,
      replan_error: null,
    };
    await page.goto('/portal/energy-modeling?tab=plan');

    await expect(page.getByRole('button', { name: replanButton })).toBeEnabled();
    await expect(
      page.getByText(/Omplanering beställd|Replan requested/),
    ).toHaveCount(0);
  });
});


test('mixed modes show and export the published device plan', async ({ context, page }) => {
  const plan = mixedModeFixture.plan as typeof PLAN;
  await page.clock.setFixedTime(new Date(mixedModeFixture.validation_time));
  await mockBackend(context, { row: { ...idle } }, plan, mixedModeSnapshot());
  await page.goto('/login');
  await page.fill('#email', 'whoever@example.com');
  await page.fill('#password', 'mock-password');
  await page.getByRole('button', { name: 'Logga in' }).click();
  await page.waitForURL(url => !url.pathname.endsWith('/login'));
  await page.goto('/portal/energy-modeling?tab=plan');
  const live = page.getByRole('button', { name: /Faktisk drift|Live operation/ });
  const preview = page.getByRole('button', { name: /Planeringsförhandsvisning|Planning preview/ });
  await expect(live).toHaveCount(0);
  await expect(preview).toHaveCount(0);
  const downloadReplay = async (scenario: 'priority' | 'baseline') => {
    const downloaded = page.waitForEvent('download');
    await page.getByRole('button', { name: /replay|repris/i }).click();
    const file = await downloaded;
    const bundle = JSON.parse(readFileSync((await file.path())!, 'utf8'));
    expect(bundle.schema_version).toBe(3);
    expect(bundle.entrypoint.export).toBe('executeRulesPlanning');
    expect(bundle.entrypoint.arguments.reference.plan_id).toBe('synthetic-accepted-reference');
    expect(bundle.entrypoint.arguments.independent_references).toEqual({ battery: null });
    expect(bundle.entrypoint.arguments.model_version).toBe(bundle.planner_version);
    expect(bundle.runtime_version).toBe('synthetic-runtime');
    expect(bundle.input_hash).toBe('synthetic-archive-hash');
    expect(bundle.selection.scenario).toBe(scenario);
    expect(bundle.expected.planner_output).toEqual(plan);
    expect(bundle.expected.selected_quarter).toEqual(
      plan.plans[scenario].slots[bundle.selection.quarter_index],
    );
  };
  await downloadReplay('priority');
  await expect(page.getByRole('button', { name: /Utan plan|Without plan|Med plan|With plan/ })).toHaveCount(0);
});
