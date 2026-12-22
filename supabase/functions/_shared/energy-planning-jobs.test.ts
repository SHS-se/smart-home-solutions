import { executeRulesPlanning } from "./rules-planning-execution.ts";
import { assertEquals, assertRejects, assert } from "jsr:@std/assert@1";
import { createClient } from "npm:@supabase/supabase-js@2.120.0";
import { PlanningJobs, PlanningJobError, planningCompletionBasis, type PlanningReceipt } from "./energy-planning-jobs.ts";
import { RULES_PLANNING_PROTOCOL } from "./rules-planning-client.ts";
import { RULES_MODEL_VERSION } from "./rules-planner-identity.ts";
import { captureRulesPlanningInput } from "./rules-planning-capture.ts";
import { resolveRulePolicy } from "./planner-wasm/rule-policy.ts";
import { dispatchedEvSnapshot, mixedModeSnapshot, rulesFixtureInput, rulesFixturePlan } from "../../../scripts/generate-ha-plan-fixture.ts";
import { handleEnergyPlanningStep } from "./energy-planning-worker.ts";
import { expandStoredPlan, storedPlan } from "./stored-plan.ts";

const jobId = "11111111-1111-4111-8111-111111111111";
const snapshot = dispatchedEvSnapshot();
snapshot.captured_at = snapshot.slots[0].start;
snapshot.slots = snapshot.slots.slice(0, 8).map(s => ({ ...s, pv_forecast_w: 0 }));

const input = captureRulesPlanningInput({ snapshot, now: snapshot.captured_at, price_archive: [], resolved_price_outlook: {
  shaped: true, observed_days: 1, effective_days: 1, level_sek_per_kwh: 1.5,
  shadow_import_sek_per_kwh: snapshot.slots.map(() => 1.5),
} }, null, resolveRulePolicy());
const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value));
const connection = { url: "https://planner.test", planningSecret: "test-secret" };
const context = { model_version: RULES_MODEL_VERSION, request_id: "request-1", integration_version: "test",
  reference_plan_id: null, fixed_revision: 0, observed_replan_request_id: null, replan_request_id: null,
  planning_trigger: { source: "portal", forced: true, reason: { code: "manual_replan_button" } },
  completion_basis: "home_assistant_ack" as const, exchange: {} };

Deno.test("only the exact TEST server origin completes on publication", () => {
  assertEquals(planningCompletionBasis("https://vxqpgbzseckgceopitpm.supabase.co"), "publication");
  assertEquals(planningCompletionBasis("https://vxqpgbzseckgceopitpm.supabase.co/"), "publication");
  for (const url of ["", "http://localhost:54321", "http://vxqpgbzseckgceopitpm.supabase.co",
    "https://production.supabase.co", "https://vxqpgbzseckgceopitpm.supabase.co.attacker.example",
    "https://vxqpgbzseckgceopitpm.supabase.co/path"]) {
    assertEquals(planningCompletionBasis(url), "home_assistant_ack");
  }
});

function memoryJobs(options: { lostPublication?: boolean; claimed?: boolean; supersededPublication?: boolean; obsolete?:boolean; retried?: boolean; planningInput?: typeof input; connectedState?: unknown; now?: () => number } = {}) {
  const job = options.planningInput ?? input;
  let fence = 0;
  let owned = options.claimed ?? false;
  let receipt: PlanningReceipt = { job_id: jobId, snapshot_id: job.snapshot.snapshot_id,
    state: "pending", pending: true, retry_after_ms: 1,
    ...(options.retried ? { last_error: { code: "planning_failed", detail: "Hot-water opportunities exceed equipment limits: shared_grid_limit" } } : {}) };
  const calls: { name: string; body: Record<string, unknown> }[] = [];
  let publication: Record<string, unknown> | undefined;
  const db = createClient("http://localhost:54321", "test-service", {
    auth: { persistSession: false }, global: { fetch: async (url, init) => {
      const name = String(url).split("/").at(-1)!;
      const body = JSON.parse(String(init?.body ?? "{}"));
      calls.push({ name, body });
      if (name === "read_energy_planning_job") return Response.json(body.p_home_id === jobId
        ? { ...receipt, ...(body.p_snapshot_id ? { exchange: {
          device_configuration: [{ key: "ev", control_type: "amps" }],
          home_configuration: { battery: { included: true } },
        } } : {}) } : null);
      if (name === "claim_energy_planning_attempt") {
        assertEquals(body.p_home_id, jobId);
        if (owned || receipt.state !== "pending") return Response.json(null);
        owned = true; fence++;
        return Response.json({ id: jobId, home_id: jobId, customer_id: jobId, snapshot_id: job.snapshot.snapshot_id,
          fence, protocol: options.obsolete ? 8 : RULES_PLANNING_PROTOCOL });
      }
      if (name === "load_energy_planning_metadata") return Response.json({ connected: Boolean(job.snapshot.room_network_capture || job.snapshot.room_network?.nodes.length),
        horizon_end: new Date(Date.parse(job.snapshot.slots.at(-1)!.start) + job.snapshot.slot_minutes * 60_000).toISOString(), context });
      if (name === "load_energy_planning_attempt") {
        assertEquals(body.p_fence, fence);
        return Response.json({ input: job, context });
      }
      if (name === "load_energy_planning_room_capture") return Response.json({ cursor: 42, state: options.connectedState });
      if (name === "load_energy_planning_execution") {
        const checkpoints = calls.filter(call => call.name === "checkpoint_energy_planning_execution");
        const last = checkpoints.at(-1)?.body;
        return Response.json({ cursor: checkpoints.length, input: last?.p_input ?? null, state: last?.p_state ?? null });
      }
      if (name === "checkpoint_energy_planning_execution") {
        owned = false;
        return Response.json(receipt);
      }
      if (name === "publish_energy_planning_job") {
        assertEquals(body.fence, fence);
        assertEquals(body.home_id, jobId);
        assertEquals(body.steps, undefined);
        if (options.supersededPublication) {
          receipt = {job_id:jobId,snapshot_id:snapshot.snapshot_id,state:"superseded",pending:false};
          return Response.json(receipt);
        }
        publication = body; owned = false;
        receipt = { job_id: jobId, snapshot_id: job.snapshot.snapshot_id, state: "published", pending: false,
          plan_id: body.current.plan_id, plan: body.current.plan };
        if (options.lostPublication) return Response.json({ message: "reply lost", code: "XX000" }, {status: 500});
        const { plan: _plan, ...publicationReceipt } = receipt;
        return Response.json(publicationReceipt);
      }
      if (name === "retry_energy_planning_attempt") {
        assertEquals(body.fence, fence);
        owned = false;
        receipt = {job_id: jobId, snapshot_id: job.snapshot.snapshot_id, state: "pending", pending: true, retry_after_ms: 5000};
        return Response.json(receipt);
      }
      if (name === "fail_energy_planning_job") {
        assertEquals(body.fence, fence);
        owned = false;
        receipt = { job_id: jobId, snapshot_id: job.snapshot.snapshot_id,
          state: "failed", pending: false, code: body.code, detail: body.detail };
        return Response.json(receipt);
      }
      assert(!name.includes("batch"), "The live job must never touch an auction batch");
      return Response.json([]);
    } },
  });
  return { db, jobs: new PlanningJobs(db, options.now ?? (() => Date.parse(job.snapshot.captured_at))), calls, publication: () => publication };
}
const realWorker: typeof fetch = (url, init) => handleEnergyPlanningStep(new Request(url, init), connection.planningSecret);

Deno.test("durable owner solves and atomically publishes in one fenced exchange without a ledger", async () => {
  const state = memoryJobs();
  const workerStages: string[] = [];
  const receipt = await state.jobs.advanceForHome(jobId, { jobId }, connection, (url, init) => {
    workerStages.push(JSON.parse(String(init?.body)).stage);
    return realWorker(url, init);
  });
  assert(receipt?.state === "published");
  assertEquals(workerStages, ["prepare", "solve", "assemble"]);
  const expected = executeRulesPlanning(input);
  assertEquals(wire(receipt.plan), wire(expected.plan));
  const current = state.publication()!.current as { plan: Parameters<typeof expandStoredPlan>[0]; ha_ack_status:string; generation_request_id:string };
  assertEquals(wire(expandStoredPlan(current.plan)), wire(expected.plan));
  assertEquals(current.ha_ack_status, "pending", "Cloud publication is not HA completion");
  assertEquals(current.generation_request_id, context.request_id);
  // A snapshot without an operating scope (schema 8) records no control modes.
  assertEquals((state.publication()!.run as { summary: { operating_modes: unknown } }).summary.operating_modes, null);
  assertEquals((state.publication()!.run as { summary: { planning_trigger: unknown } }).summary.planning_trigger, context.planning_trigger);
  assertEquals(state.calls.filter(call => call.name === "read_energy_planning_job").length, 1,
    "Verified omitted-plan publication returns the locally computed exact plan");
  assert(!state.calls.some(call => call.name.includes("batch")));
});

Deno.test("a published run records which devices SHS was controlling, for the savings track record", async () => {
  const mixed = mixedModeSnapshot();
  const planningInput = captureRulesPlanningInput({ snapshot: mixed, now: mixed.captured_at,
    resolved_price_outlook: rulesFixtureInput(mixed).price_outlook }, null, resolveRulePolicy());
  const state = memoryJobs({ planningInput });
  const receipt = await state.jobs.advanceForHome(jobId, { jobId }, connection, realWorker);
  assert(receipt?.state === "published");
  const run = state.publication()!.run as { summary: { operating_modes: Record<string, string> } };
  assertEquals(run.summary.operating_modes, mixed.operating_scope.modes);
  assert(Object.values(run.summary.operating_modes).includes("controlling"));
});

Deno.test("lost atomic publication reply recovers exact receipt and does not recompute terminal job", async () => {
  const state = memoryJobs({ lostPublication: true });
  let workers = 0;
  const fetcher:typeof fetch = (url,init) => { workers++; return realWorker(url,init); };
  const receipt = await state.jobs.advanceForHome(jobId, { snapshotId: input.snapshot.snapshot_id }, connection, fetcher);
  assert(receipt?.state === "published");
  assertEquals((receipt as Record<string, unknown>).device_configuration, [{ key: "ev", control_type: "amps" }]);
  assertEquals((receipt as Record<string, unknown>).home_configuration, { battery: { included: true } });
  assert(!state.calls.some(call => call.name === "fail_energy_planning_job"));
  const delivered = await state.jobs.advanceForHome(jobId, { jobId }, connection, fetcher);
  assert(delivered?.state === "published");
  assertEquals(workers, 3);
  assertEquals(state.calls.filter(call => call.name === "publish_energy_planning_job").length, 1);
  assertEquals(wire(delivered.plan), wire(executeRulesPlanning(input).plan));
});

Deno.test("an existing claimant and a different home never load or compute the job", async () => {
  const state = memoryJobs({ claimed: true });
  const noWorker: typeof fetch = () => { throw new Error("another owner holds the job"); };
  const receipt = await state.jobs.advanceForHome(jobId, { jobId }, connection, noWorker);
  assert(receipt?.pending);
  assertEquals(await state.jobs.advanceForHome("other-home", { jobId }, connection, noWorker), null);
  assert(!state.calls.some(call => call.name === "load_energy_planning_attempt"));
});

Deno.test("a transient complete-worker failure retains the same capture and later publishes once", async () => {
  const state = memoryJobs();
  const receipt = await state.jobs.advanceForHome(jobId, { jobId }, connection,
    () => Promise.resolve(Response.json({ error: "cpu_limit" }, { status: 546 })));
  assert(receipt?.state === "pending");
  assert(!state.calls.some(call => call.name === "publish_energy_planning_job"));
  assert(!state.calls.some(call => call.name === "fail_energy_planning_job"));
  const recovered = await state.jobs.advanceForHome(jobId, { jobId }, connection, realWorker);
  assertEquals(recovered?.state, "published");
  assertEquals(state.calls.filter(call => call.name === "publish_energy_planning_job").length, 1);
});

Deno.test("a superseded fence returns storage authority instead of the locally computed plan", async () => {
  const state = memoryJobs({supersededPublication:true});
  const receipt = await state.jobs.advanceForHome(jobId, {jobId}, connection, realWorker);
  assertEquals(receipt?.state, "superseded");
  assertEquals(state.publication(), undefined);
  assert(!state.calls.some(call => call.name === "fail_energy_planning_job"));
});

Deno.test("an old protocol job fails explicitly before invoking the rules worker", async () => {
  const state = memoryJobs({obsolete:true});
  const receipt = await state.jobs.advanceForHome(jobId, {jobId}, connection, () => {throw new Error("must not compute obsolete input");});
  assert(receipt?.state === "failed");
  assertEquals(receipt.code,"planner_upgraded");
});

Deno.test("delivery scopes the job, expands schema9 and rejects conflicting snapshot identity", async () => {
  const full = rulesFixturePlan(mixedModeSnapshot());
  assertEquals(full.schema_version, 9);
  assertEquals(storedPlan(full).execution_plan, undefined);
  const requests: Record<string, unknown>[] = [];
  const receipt: PlanningReceipt = { job_id: jobId, snapshot_id: full.snapshot_id,
    state: "published", pending: false, plan: storedPlan(full), plan_id: full.plan_id,
    source_hash: "source", exchange: { actual_slots_accepted: 4 } };
  const db = createClient("http://localhost:54321", "test-service", {
    auth: { persistSession: false }, global: { fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)); requests.push(body);
      return Response.json(body.p_home_id === jobId ? receipt : null);
    } },
  });
  const jobs = new PlanningJobs(db);
  const result = await jobs.findSnapshot(jobId, full.snapshot_id, "source");
  assert(result?.state === "published");
  assertEquals(result.plan, full);
  assertEquals(result?.source_hash, undefined);
  assertEquals((result as Record<string, unknown>).actual_slots_accepted, 4);
  await assertRejects(() => jobs.findSnapshot(jobId, full.snapshot_id, "changed"), PlanningJobError, "reused");
  assertEquals(await jobs.readForHome("other-home", jobId), null);
  assertEquals(requests.at(-1), { p_home_id: "other-home", p_job_id: jobId });
});

Deno.test("execution request lookup reuses its durable receipt and refuses changed evidence", async () => {
  const calls: Record<string, unknown>[] = [];
  const db = createClient("http://localhost:54321", "test-service", {
    auth: { persistSession: false }, global: { fetch: async (url, init) => {
      assert(String(url).endsWith("/read_execution_planning_job"));
      const body = JSON.parse(String(init?.body)); calls.push(body);
      return Response.json(body.p_home_id === jobId ? { job_id: jobId, snapshot_id: snapshot.snapshot_id,
        source_hash: "immutable-evidence", state: "pending", pending: true, retry_after_ms: 100,
        exchange: { actual_slots_accepted: 2 } } : null);
    } },
  });
  const jobs = new PlanningJobs(db);
  const receipt = await jobs.findExecutionRequest(jobId, snapshot.snapshot_id, "immutable-evidence");
  assertEquals(receipt?.job_id, jobId);
  assertEquals((receipt as Record<string, unknown>).actual_slots_accepted, 2);
  assertEquals(receipt?.source_hash, undefined);
  assertEquals(calls[0], { p_home_id: jobId, p_request_id: snapshot.snapshot_id });
  await assertRejects(() => jobs.findExecutionRequest(jobId, snapshot.snapshot_id, "changed-evidence"), PlanningJobError, "reused with different input");
  assertEquals(await jobs.findExecutionRequest("other-home", snapshot.snapshot_id, "immutable-evidence"), null);
});

Deno.test("terminal worker input and configuration failures retain their exact code", async () => {
  for (const [status, code] of [[400, "invalid_snapshot"], [401, "unauthorized"], [503, "planner_not_configured"]] as const) {
    const state = memoryJobs();
    const receipt = await state.jobs.advanceForHome(jobId, { jobId }, connection,
      () => Promise.resolve(Response.json({error: code, detail: "Synthetic terminal failure"}, {status})));
    assert(receipt?.state === "failed");
    assertEquals(receipt.code, code);
    assert(!state.calls.some(call => call.name === "retry_energy_planning_attempt"));
  }
});

Deno.test("bad worker replies are rejected while the same authorized capture retries to a complete plan", async () => {
  for (const corruption of ["stage", "request_id", "protocol", "prepared", "solved", "result"] as const) {
    const state = memoryJobs();
    let corrupted = false;
    const badOnce: typeof fetch = async (url, init) => {
      const response = await realWorker(url, init);
      const body = await response.json();
      const targetStage = corruption === "result" ? "assemble" : corruption === "solved" ? "solve" : "prepare";
      if (!corrupted && body.stage === targetStage) {
        corrupted = true;
        if (corruption === "prepared" || corruption === "solved" || corruption === "result") body[corruption] = {};
        else body[corruption] = "synthetic-crossed-reply";
      }
      return Response.json(body);
    };
    const pending = await state.jobs.advanceForHome(jobId, {jobId}, connection, badOnce);
    assertEquals(pending?.state, "pending", corruption);
    assertEquals(state.publication(), undefined);
    assert(!state.calls.some(call => call.name === "fail_energy_planning_job"));
    const retry = state.calls.find(call => call.name === "retry_energy_planning_attempt")!;
    assertEquals(retry.body.code, "invalid_planning_response");
    const recovered = await state.jobs.advanceForHome(jobId, {jobId}, connection, badOnce);
    assertEquals(recovered?.state, "published");
    assertEquals(state.calls.filter(call => call.name === "publish_energy_planning_job").length, 1);
  }
});

Deno.test("a long outage recaptures only after the actual final command interval ends", async () => {
  const end = Date.parse(input.snapshot.slots.at(-1)!.start) + input.snapshot.slot_minutes * 60_000;
  let now = Date.parse(input.snapshot.captured_at) + 60 * 60_000;
  const state = memoryJobs({now: () => now});
  let workers = 0;
  const unavailable: typeof fetch = () => { workers++; return Promise.reject(new Error("synthetic outage")); };
  assertEquals((await state.jobs.advanceForHome(jobId, {jobId}, connection, unavailable))?.state, "pending",
    "A capture older than one quarter remains usable while its command horizon is future");
  now = end;
  const expired = await state.jobs.advanceForHome(jobId, {jobId}, connection, unavailable);
  assert(expired?.state === "failed");
  assertEquals(expired.code, "capture_horizon_ended");
  assertEquals(workers, 1, "Ended capture cannot waste another worker attempt");
  assertEquals(state.publication(), undefined);
});

Deno.test("a solve crossing its actual final interval cannot publish an already expired replacement", async () => {
  const end = Date.parse(input.snapshot.slots.at(-1)!.start) + input.snapshot.slot_minutes * 60_000;
  let now = end - 1;
  const state = memoryJobs({now: () => now});
  const crossesEnd: typeof fetch = async (url, init) => {
    const response = await realWorker(url, init);
    if (JSON.parse(String(init?.body)).stage === "solve") now = end;
    return response;
  };
  const result = await state.jobs.advanceForHome(jobId, {jobId}, connection, crossesEnd);
  assert(result?.state === "failed");
  assertEquals(result.code, "capture_horizon_ended");
  assertEquals(state.publication(), undefined);
});

Deno.test('definite acceptance ownership race requests fresh capture instead of retrying immutable admission',async()=>{
  const db=createClient('http://localhost:54321','synthetic',{auth:{persistSession:false},global:{fetch:()=>Promise.resolve(
    Response.json({code:'P4091',message:'Accepted command ownership changed during preparation'},{status:400}))}});
  const error=await assertRejects(()=>new PlanningJobs(db).accept({homeId:jobId,customerId:jobId,snapshotId:snapshot.snapshot_id,
    sourceHash:'synthetic',input,context:{...context,accepted_reference_revision:0}}));
  assertEquals((error as {code:string}).code,'accepted_reference_changed');
  assertEquals((error as {status:number}).status,409);
  assertEquals((error as {disposition:string}).disposition,'recapture');
});

Deno.test("a retried job's error never travels into its later receipt", async () => {
  // 8 Nov: a job retried after a hot-water failure was then refused as
  // planner_upgraded. Its receipt kept the pending job's last_error, so HA
  // rejected it as unreadable and planned nothing new.
  const retried = { job_id: jobId, snapshot_id: input.snapshot.snapshot_id, state: "pending" as const, pending: true as const,
    retry_after_ms: 5000, last_error: { code: "planning_failed", detail: "Hot-water opportunities exceed equipment limits: shared_grid_limit" },
    device_configuration: [{ key: "ev", control_type: "amps" }] };
  const { receiptIdentity } = await import("./energy-planning-jobs.ts");
  const kept = receiptIdentity(retried as unknown as PlanningReceipt);
  assertEquals(kept, { job_id: jobId, snapshot_id: input.snapshot.snapshot_id, device_configuration: [{ key: "ev", control_type: "amps" }] });
  const failed = await memoryJobs({ obsolete: true, retried: true }).jobs.advanceForHome(jobId, { jobId }, connection,
    () => { throw new Error("never solved"); });
  assert(failed?.state === "failed");
  assertEquals(failed.code, "planner_upgraded");
  assert(!("last_error" in failed) && !("retry_after_ms" in failed));
  // The same job solved after a retry publishes a receipt HA can read.
  const published = await memoryJobs({ retried: true }).jobs.advanceForHome(jobId, { jobId }, connection, realWorker);
  assert(published?.state === "published");
  assert(!("last_error" in published) && !("retry_after_ms" in published));
});

// The connected publication/download regression lives in tests/energy-planning-jobs.test.ts
// so the actual owned worker exercises real SQL fences and catalog storage.
