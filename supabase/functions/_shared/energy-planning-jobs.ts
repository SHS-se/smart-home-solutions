import { OwnedPlanningArtifactError, unpackOwnedPlanningValue } from "./owned-planning-codec.ts";
import type { OptimisationResult } from "./planner/planning-contracts.ts";
import { classifyPlanningFailure, PlanningError } from "./planning-errors.ts";
import { recordPlanningActivity } from './planning-log.ts';
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.57.2";
import type { ExecutionReplan } from "./execution-replan.ts";
import type { OptimisationPlan } from "./planner/planning-contracts.ts";
import { RULES_MODEL_VERSION } from "./rules-planner-identity.ts";
import type { CapturedRulesInput } from "./rules-planning-capture.ts";
import { RULES_PLANNING_PROTOCOL, generateRemoteRulesPlan, advanceOwnedPlanning } from "./rules-planning-client.ts";
import { storedPlan, expandStoredPlan } from "./stored-plan.ts";
import { sha256Hex } from "./ha-device-auth.ts";
import { describeThrown } from "./ha-api-contract.ts";
import { priceEstimateRows } from "./price-estimate-record.ts";
import { actionablePlanningWarnings } from "./planner/planning-warnings.ts";
import { archiveAccuracyForecast } from "./forecast-accuracy-store.ts";

declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void };

export const PLANNING_EXCHANGE_VERSION = 3;
export type PlanningCompletionBasis = "publication" | "home_assistant_ack";

/** TEST observes plans without control authority, so it cannot acknowledge execution. */
export function planningCompletionBasis(supabaseUrl: string): PlanningCompletionBasis {
  return supabaseUrl === "https://vxqpgbzseckgceopitpm.supabase.co" ||
      supabaseUrl === "https://vxqpgbzseckgceopitpm.supabase.co/"
    ? "publication" : "home_assistant_ack";
}

type PublishedPlan = OptimisationPlan;

type ReceiptIdentity = {
  job_id: string;
  snapshot_id: string;
  source_hash?: string;
  exchange?: Record<string, unknown>;
};
export type PlanningReceipt = ReceiptIdentity & (
  | { state: "pending"; pending: true; retry_after_ms: number; last_error?: {code: string; detail: string} | null }
  | { state: "published"; pending: false; plan: PublishedPlan; plan_id: string }
  | { state: "superseded"; pending: false }
  | { state: "failed"; pending: false; code: string; detail: string; recapture?: { replaces_job_id: string } | null }
);
/** A receipt's state, which only the current read may state. */
const RECEIPT_STATE_FIELDS = ["state", "pending", "retry_after_ms", "last_error", "recapture",
  "plan", "plan_id", "code", "detail"] as const;

/** What an advanced receipt keeps from the one it was read as: its identity and,
 * for snapshot recovery, the original admission exchange HA needs to confirm
 * configuration (job-only SQL receipts do not repeat it). Never its state: a
 * retried job's `last_error` and `retry_after_ms` describe a pending job, and
 * carried into its published or failed receipt they made it unreadable to HA,
 * which then kept polling that job and captured nothing new. */
export function receiptIdentity(receipt: PlanningReceipt): Record<string, unknown> {
  const carried: Record<string, unknown> = { ...receipt };
  for (const field of RECEIPT_STATE_FIELDS) delete carried[field];
  return carried;
}
export interface PlanningContext {
  request_id: string;
  replaces_job_id?: string | null;
  integration_version: string | null;
  model_capture_status?: "captured" | "unavailable";
  model_revisions?: { rooms: Record<string, number>; pool: number | null };
  reference_plan_id: string | null;
  accepted_reference_revision?: number;
  fixed_revision: number;
  observed_replan_request_id: string | null;
  replan_request_id: string | null;
  execution_replan?: ExecutionReplan | null;
  planning_trigger?: Record<string, unknown>;
  completion_basis: PlanningCompletionBasis;
  exchange: Record<string, unknown>;
}
interface PreparedPlanningJob {
  homeId: string; customerId: string; snapshotId: string; sourceHash: string;
  input: CapturedRulesInput; context: PlanningContext;
}
interface ClaimedJob {
  id: string; home_id: string; customer_id: string; snapshot_id: string;
  protocol: number; fence: number;
}
interface LoadedJob {
  input: CapturedRulesInput;
  context: PlanningContext & { model_version: string };
}
type OperationalSnapshot = Omit<CapturedRulesInput["snapshot"], "room_network" | "room_network_capture">;
interface OwnedPlanningResult {
  snapshot: OperationalSnapshot;
  snapshot_hash: string;
  result: string;
  identity: string | null;
  context: LoadedJob["context"];
}
export class PlanningJobError extends PlanningError {
  constructor(code: string, message: string, status = 500) {
    super(message, code, status, status >= 500 ? "retry" : "terminal"); this.name = "PlanningJobError";
  }
}

/** Owns the complete household job lifecycle; callers never coordinate phases. */
export class PlanningJobs {
  constructor(private readonly db: SupabaseClient, private readonly now: () => number = Date.now) {}

  private async rpc<T>(name: string, body: Record<string, unknown>): Promise<T> {
    const { data, error } = await this.db.rpc(name, body);
    if (error) {
      if (error.code === "P4091") throw new PlanningError(error.message, "accepted_reference_changed", 409, "recapture");
      const conflict = error.code === "22023";
      throw new PlanningJobError(conflict ? "planning_submission_conflict" : "planning_storage_failed", error.message, conflict ? 409 : 500);
    }
    return data as T;
  }

  private delivery(receipt: PlanningReceipt | null, generated?: PublishedPlan): PlanningReceipt | null {
    if (!receipt) return null;
    if (receipt.state === "published") receipt = { ...receipt, plan: generated ?? expandStoredPlan(receipt.plan) };
    const { exchange, source_hash: _hash, ...delivery } = receipt;
    return { ...exchange, ...delivery };
  }

  async accept(prepared: PreparedPlanningJob): Promise<PlanningReceipt> {
    const receipt = await this.rpc<PlanningReceipt>("accept_energy_planning_job", {
      home_id: prepared.homeId, customer_id: prepared.customerId,
      snapshot_id: prepared.snapshotId, source_hash: prepared.sourceHash,
      input: prepared.input, context: { ...prepared.context, model_version: RULES_MODEL_VERSION },
      protocol: RULES_PLANNING_PROTOCOL,
    });
    return this.delivery(receipt)!;
  }

  async findSnapshot(homeId: string, snapshotId: string, sourceHash: string): Promise<PlanningReceipt | null> {
    const receipt = await this.rpc<PlanningReceipt | null>("read_energy_planning_job", {
      p_home_id: homeId, p_snapshot_id: snapshotId,
    });
    if (receipt && receipt.source_hash !== sourceHash) {
      throw new PlanningJobError("planning_snapshot_conflict", "Snapshot identity was reused with different input", 409);
    }
    return this.delivery(receipt);
  }

  async findExecutionRequest(homeId: string, requestId: string, sourceHash: string): Promise<PlanningReceipt | null> {
    const receipt = await this.rpc<PlanningReceipt | null>("read_execution_planning_job", {
      p_home_id: homeId, p_request_id: requestId,
    });
    if (receipt && receipt.source_hash !== sourceHash) {
      throw new PlanningJobError("planning_execution_conflict", "Execution request identity was reused with different input", 409);
    }
    return this.delivery(receipt);
  }

  /** An obsolete current capture grants only its original planning purpose. */
  async recaptureForHome(homeId: string, jobId: string, replanRequestId: string | null,
    executionReplan: ExecutionReplan | null): Promise<PlanningContext> {
    return await this.rpc<PlanningContext>("read_energy_planning_recapture", {
      p_home_id: homeId, p_job_id: jobId, p_replan_request_id: replanRequestId,
      p_execution_replan: executionReplan,
    });
  }

  async readSubmissionForHome(homeId: string, snapshotId: string): Promise<PlanningReceipt | null> {
    return this.delivery(await this.rpc<PlanningReceipt | null>("read_energy_planning_job", {
      p_home_id: homeId, p_snapshot_id: snapshotId,
    }));
  }

  async readForHome(homeId: string, jobId: string): Promise<PlanningReceipt | null> {
    return this.delivery(await this.rpc<PlanningReceipt | null>("read_energy_planning_job", {
      p_home_id: homeId, p_job_id: jobId,
    }));
  }

  /** Advances one home-scoped job without giving the job a lifetime deadline. */
  async advanceForHome(homeId: string, identity: { jobId: string } | { snapshotId: string },
    connection: { url: string; planningSecret: string }, fetcher: typeof fetch = fetch): Promise<PlanningReceipt | null> {
    const started = performance.now();
    const receipt = "jobId" in identity
      ? await this.readForHome(homeId, identity.jobId)
      : await this.readSubmissionForHome(homeId, identity.snapshotId);
    const readAt = performance.now();
    if (!receipt || !receipt.pending) return receipt;
    const deliver = (current: PlanningReceipt | null): PlanningReceipt | null =>
      current ? { ...receiptIdentity(receipt), ...current } as PlanningReceipt : null;
    const job = await this.rpc<ClaimedJob | null>("claim_energy_planning_attempt", {
      p_home_id: homeId, p_job_id: receipt.job_id,
    });
    const claimAt = performance.now();
    if (!job) return deliver(await this.readForHome(homeId, receipt.job_id) ?? receipt);
    const metadata = await this.rpc<{ connected: boolean; horizon_end: string | null; context: LoadedJob["context"] } | null>("load_energy_planning_metadata", {
      p_home_id: homeId, p_job_id: job.id, p_fence: job.fence,
    });
    const loadAt = performance.now();
    if (!metadata) return deliver(await this.readForHome(homeId, job.id) ?? receipt);
    const owner = { job_id: job.id, home_id: homeId, fence: job.fence };
    if (job.protocol !== RULES_PLANNING_PROTOCOL || metadata.context.model_version !== RULES_MODEL_VERSION) {
      return deliver(await this.writeRecovering("fail_energy_planning_job", { ...owner,
        code: "planner_upgraded", detail: "Planner version changed. A fresh capture is required." }, homeId, job.id));
    }
    let generated: PublishedPlan;
    let publication: { current: Record<string, unknown>; run: Record<string, unknown> };
    let context: LoadedJob["context"];
    let snapshot: OperationalSnapshot;
    let ordinaryInput: CapturedRulesInput | undefined;
    const horizonEnd = Date.parse(metadata.horizon_end ?? "");
    const requireRemainingHorizon = () => {
      if (horizonEnd <= this.now()) throw new PlanningError(
        "The captured plan horizon has ended. A fresh capture is required.", "capture_horizon_ended", 409, "recapture");
    };
    try {
      requireRemainingHorizon();
      let planned: OptimisationResult;
      let inputHash: string;
      if (metadata.connected) {
        const advanced = await advanceOwnedPlanning(owner, { ...connection, requestId: metadata.context.request_id,
          deadline: started + 25_000 }, fetcher);
        if (advanced.dispatch?.phase !== "ready") {
          const released = await this.rpc<PlanningReceipt | null>("release_energy_owned_planning_attempt", {
            p_home_id: homeId, p_job_id: job.id, p_fence: job.fence,
          });
          return deliver(this.delivery(released) ?? await this.readForHome(homeId, job.id) ?? receipt);
        }
        const complete = await this.rpc<OwnedPlanningResult | null>("load_energy_owned_planning_result", {
          p_home_id: homeId, p_job_id: job.id, p_fence: job.fence,
        });
        if (!complete) return deliver(await this.readForHome(homeId, job.id) ?? receipt);
        snapshot = complete.snapshot;
        context = complete.context;
        inputHash = complete.snapshot_hash;
        try { planned = await unpackOwnedPlanningValue<OptimisationResult>(complete.result); }
        catch (error) {
          if (!(error instanceof OwnedPlanningArtifactError)) throw error;
          await this.rpc("reset_energy_owned_planning_runtime", { p_home_id:homeId,p_job_id:job.id,p_fence:job.fence,
            p_cursor:advanced.dispatch.cursor,p_identity:complete.identity,p_phase:"ready" });
          const released = await this.rpc<PlanningReceipt | null>("release_energy_owned_planning_attempt", {
            p_home_id:homeId,p_job_id:job.id,p_fence:job.fence });
          return deliver(this.delivery(released) ?? await this.readForHome(homeId,job.id) ?? receipt);
        }
      } else {
        const ordinary = await this.rpc<LoadedJob | null>("load_energy_planning_attempt", {
          p_home_id: homeId, p_job_id: job.id, p_fence: job.fence,
        });
        if (!ordinary) return deliver(await this.readForHome(homeId, job.id) ?? receipt);
        ordinaryInput = ordinary.input;
        snapshot = ordinaryInput.snapshot;
        context = ordinary.context;
        inputHash = await sha256Hex(JSON.stringify(snapshot));
        planned = await generateRemoteRulesPlan(ordinaryInput, { ...connection, requestId: context.request_id,
          deadline: started + 25_000 }, fetcher);
      }
      generated = planned.plan;
      const ack = { generation_request_id: context.request_id,
        plan_schema_version: generated.schema_version, ha_ack_status: "pending",
        ha_acknowledged_at: null, ha_integration_version: context.integration_version,
        ha_ack_request_id: null, ha_ack_error: null };
      const current = {
        ...ack, fixed_plan_generation_revision: context.fixed_revision, replan_error: null,
        home_id: job.home_id, customer_id: job.customer_id, snapshot_id: snapshot.snapshot_id,
        plan_id: generated.plan_id, input_hash: inputHash, captured_at: snapshot.captured_at,
        issued_at: generated.issued_at, valid_until: generated.valid_until, binding_until: generated.binding_until,
        status: generated.status, model_version: generated.model_version, ...(metadata.connected ? {} : { snapshot }),
        plan: storedPlan(generated), battery_projection: planned.battery_projection,
        updated_at: new Date().toISOString(),
      };
      const run = { ...ack, id: generated.plan_id, customer_id: job.customer_id,
        home_id: job.home_id, snapshot_id: snapshot.snapshot_id, input_hash: inputHash,
        issued_at: generated.issued_at, status: generated.status, model_version: generated.model_version,
        // Which devices SHS was actually controlling when this plan was made. The
        // savings track record counts only months under control; nothing else records it.
        summary: { ...compactPlanSummary(generated), calculation_ms: Math.round(performance.now() - loadAt), planning_trigger: context.planning_trigger, planning_job_id: job.id, model_revisions: context.model_revisions, model_capture_status: context.model_capture_status, operating_modes: snapshot.operating_scope?.modes ?? null,
          ...(planned.heating_model_use ? { heating_model_use: planned.heating_model_use } : {}),
          // Why the household search stopped; the planning log shows it beside this run.
          ...(planned.search ? { search: planned.search } : {}) },
        validation_errors: generated.validation_errors };
      for (const warning of generated.planning_warnings ?? []) {
        const evidence = {job_id:job.id,plan_id:generated.plan_id,...warning};
        if (actionablePlanningWarnings([warning]).length) console.warn("[ENERGY-PLANNING-JOB] planning needs attention", evidence);
        else console.info("[ENERGY-PLANNING-JOB] learning evidence", evidence);
      }
      requireRemainingHorizon();
      publication = { current, run };
    } catch (error) {
      return deliver(await this.computeFailure(owner, error, metadata.context.planning_trigger));
    }
    const assembledAt = performance.now();
    const published = await this.writeRecovering("publish_energy_planning_job", { ...owner, ...publication,
      ...(metadata.connected ? { use_frozen_execution: true } : { execution_input: ordinaryInput }), runtime_version: Deno.version.v8 }, homeId, job.id, generated);
    console.info("[ENERGY-PLANNING-JOB] rules publication response", { ...owner, state: published?.state, planning_trigger: context.planning_trigger,
      read_ms: Math.round(readAt - started), claim_ms: Math.round(claimAt - readAt),
      load_ms: Math.round(loadAt - claimAt), solve_ms: Math.round(assembledAt - loadAt),
      publication_ms: Math.round(performance.now() - assembledAt),
      elapsed_ms: Math.round(performance.now() - started) });
    if (published?.state === "published") {
      const archive = this.archive(job, snapshot, generated).catch(error => {
        console.error("[ENERGY-PLANNING-JOB] archive failed", { job_id: job.id, detail: describeThrown(error) });
      });
      if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(archive);
      else await archive;
    }
    return deliver(published);
  }

  private async computeFailure(owner: { job_id: string; home_id: string; fence: number },
    error: unknown, planningTrigger: Record<string, unknown> | undefined): Promise<PlanningReceipt | null> {
    const detail = describeThrown(error);
    const failure = classifyPlanningFailure(error);
    const code = failure.code;
    console.error("[ENERGY-PLANNING-JOB] failed", { ...owner, code, detail, planning_trigger: planningTrigger });
    return this.writeRecovering(failure.disposition === "retry" ? "retry_energy_planning_attempt" : "fail_energy_planning_job",
      { ...owner, code, detail, retry_after_ms: failure.retryAfterMs }, owner.home_id, owner.job_id);
  }

  private async writeRecovering(name: string, body: Record<string, unknown>, homeId: string,
    jobId: string, generated?: PublishedPlan): Promise<PlanningReceipt | null> {
    try {
      const stored = await this.rpc<PlanningReceipt | null>(name, body);
      const verified = stored?.state === "published" && stored.job_id === jobId && stored.plan_id === generated?.plan_id;
      const receipt = this.delivery(stored, verified ? generated : undefined);
      return receipt ?? await this.readForHome(homeId, jobId);
    } catch (error) {
      const receipt = await this.readForHome(homeId, jobId).catch(() => null);
      if (receipt) return receipt;
      throw error;
    }
  }

  private async archive(job: ClaimedJob, snapshot: OperationalSnapshot, plan: OptimisationPlan): Promise<void> {
    await recordPlanningActivity(this.db, job.home_id, job.customer_id, {
      receipt_id: plan.plan_id, source: 'planner', warnings: plan.planning_warnings,
    });
    await archiveAccuracyForecast(this.db, job.home_id, job.customer_id, plan).catch(error => {
      console.error('[FORECAST-ACCURACY] forecast archive failed', {home_id: job.home_id, plan_id: plan.plan_id, detail: describeThrown(error)});
    });
    const estimates = priceEstimateRows({ homeId: job.home_id, timezone: snapshot.timezone,
      issuedAt: plan.issued_at, slots: snapshot.slots,
      shadowImportSekPerKwh: plan.price_outlook?.shadow_import_sek_per_kwh, basis: plan.price_outlook?.level_basis,
      weatherPriceSources: plan.price_outlook?.weather_price_sources });
    if (estimates.length) {
      const { error } = await this.db.from("energy_price_estimate_days").upsert(estimates, { onConflict: "home_id,issued_on,target_day" });
      if (error) console.error("[ENERGY-PLANNING-JOB] price estimate archive failed", { job_id: job.id, code: error.code });
    }
    const issuedAt = new Date(snapshot.captured_at);
    const bucket = new Date(issuedAt);
    bucket.setUTCHours(Math.floor(bucket.getUTCHours() / 6) * 6, 0, 0, 0);
    const outdoor = snapshot.outdoor_temperature_c;
    const { error } = await this.db.from("energy_optimisation_forecast_runs").upsert({
      customer_id: job.customer_id, home_id: job.home_id, issued_at: issuedAt.toISOString(), issued_bucket: bucket.toISOString(),
      horizon_start: snapshot.slots[0]?.start ?? snapshot.captured_at, slot_minutes: snapshot.slot_minutes, slot_count: snapshot.slots.length,
      series: {
        pv_forecast_w: snapshot.slots.map(slot => slot.pv_forecast_w),
        base_load_forecast_w: snapshot.slots.map(slot => slot.base_load_forecast_w),
        outdoor_temperature_c: snapshot.slots.map((_, index) => outdoor?.[index] ?? null),
        import_price_sek_per_kwh: snapshot.slots.map(slot => slot.import_price_sek_per_kwh),
        export_price_sek_per_kwh: snapshot.slots.map(slot => slot.export_price_sek_per_kwh),
      }, sources: snapshot.sources,
    }, { onConflict: "home_id,issued_bucket", ignoreDuplicates: true });
    if (error) console.error("[ENERGY-PLANNING-JOB] forecast archive failed", { job_id: job.id, code: error.code });
  }
}

const compactPlanSummary = (
  plan: OptimisationPlan,
) => ({
  binding_until: plan.binding_until,
  valid_until: plan.valid_until,
  policy: plan.policy,
  sources: plan.sources,
  pv_calibration: plan.pv_calibration,
  battery: plan.battery,
  grid: plan.grid,
  services: plan.services,
  device_models: plan.device_models.map((model) => ({
    key: model.key,
    name: model.name,
    statistic_id: model.statistic_id,
    category: model.category,
    suggested_load_type: model.suggested_load_type,
    load_type: model.load_type,
    planning_role: model.planning_role,
    control_type: model.control_type,
    active_power_w: model.active_power_w,
    ...(model.running_power_model ? { running_power_model: model.running_power_model } : {}),
    profile_sample_count: model.profile_sample_count,
    forecast_method: model.forecast_method,
  })),
  service_requirement_sample_days: plan.service_requirement_sample_days,
  plans: Object.fromEntries(
    Object.entries(plan.plans).map(([key, value]) => [key, {
      status: value.status,
      validation_errors: value.validation_errors,
      summary: value.summary,
      service_slots: value.service_slots,
      service_currents_a: value.service_currents_a,
      service_inhibited_slots: value.service_inhibited_slots,
    }]),
  ),
});
