import { advanceOwnedPlanningWorker } from "./owned-planning-worker.ts";
import type { OwnedPlanningOwner, OwnedPlanningAction } from "./owned-planning-contract.ts";
import { classifyPlanningFailure, PlanningInputError, PlanningError } from "./planning-errors.ts";
import { assembleRulesPlan, continueRulesSearch, solveRulesPlan, type PreparedRulesInput, type SolvedRulesInput } from "./rules-planner.ts";
import { RULES_MODEL_VERSION, RULES_PLANNING_PROTOCOL } from "./rules-planner-identity.ts";
import { prepareCapturedRoomBatch } from "./rules-planning-execution.ts";
import type { CapturedRulesInput } from "./rules-planning-capture.ts";
import type { RoomPreparationProgress } from "./rules-room-services.ts";
import { describeThrown } from "./ha-api-contract.ts";
import { PlanningTrace } from "./planning-trace.ts";

import type { ModelDatabase } from "./device-model-store.ts";

import { MAX_PLANNING_BODY_BYTES } from "./planning-transport-limits.ts";
/** Internal endpoint: each explicit stage receives a fresh hosted CPU budget. */
export async function handleEnergyPlanningStep(request: Request, planningSecret: string, captureDatabase?: () => ModelDatabase): Promise<Response> {
  const requestId = request.headers.get("x-request-id");
  const json = (body: object, status = 200) => Response.json({protocol:RULES_PLANNING_PROTOCOL,request_id:requestId,...body},{status});
  if (request.method !== "POST") return json({error:"method_not_allowed"},405);
  if (!planningSecret) return json({error:"planner_not_configured"},503);
  if (request.headers.get("x-shs-planning-secret") !== planningSecret) return json({error:"unauthorized"},401);
  if (Number(request.headers.get("content-length")) > MAX_PLANNING_BODY_BYTES) return json({error:"request_too_large"},413);
  const trace = new PlanningTrace(requestId ?? crypto.randomUUID());
  try {
    const read = trace.start("request_read");
    const raw = await request.text();
    read();
    if (new TextEncoder().encode(raw).byteLength > MAX_PLANNING_BODY_BYTES) return json({error:"request_too_large"},413);
    const body = trace.run("request_parse", () => {
      try { return JSON.parse(raw) as {protocol:number} & ({stage:"owned";owner:OwnedPlanningOwner;action:OwnedPlanningAction} | {stage:"prepare";input:CapturedRulesInput;room_progress?:RoomPreparationProgress} | {stage:"solve";input:PreparedRulesInput} | {stage:"continue";input:SolvedRulesInput} | {stage:"assemble";input:SolvedRulesInput}); }
      catch (error) { if (error instanceof SyntaxError) throw new PlanningInputError(error.message); throw error; }
    });
    if (!body || typeof body !== "object") throw new PlanningInputError("Planning request must be an object");
    if (body.protocol !== RULES_PLANNING_PROTOCOL) return json({error:"planning_protocol_mismatch"},409);
    if (body.stage !== "owned" && body.stage !== "prepare" && body.stage !== "solve" && body.stage !== "continue" && body.stage !== "assemble") {
      return json({error:"planning_stage_required"},400);
    }
    if (body.stage === "owned") {
      const owner = body.owner, action = body.action;
      if (!owner || ![owner.job_id, owner.home_id].every(value => typeof value === "string" && value.length > 0) ||
        !Number.isSafeInteger(owner.fence) || owner.fence < 1 || !action ||
        !(action.kind === "advance" || action.kind === "replica" && Number.isInteger(action.replica) && action.replica >= 0 && action.replica < 4)) {
        throw new PlanningInputError("Owned planning requires its fenced owner and action");
      }
      if (!captureDatabase) throw new PlanningError("Planning source worker is not configured", "planner_not_configured", 503, "retry");
      return json({stage:"owned", ...await advanceOwnedPlanningWorker(captureDatabase(), owner, action, trace)});
    }
    const model = body.stage === "assemble" || body.stage === "continue" ? body.input?.input : body.input;
    const slots = body.stage === "prepare" ? body.input?.snapshot?.slots
      : body.stage === "solve" ? body.input?.problem?.slots : body.input?.input?.problem?.slots;
    if (!model || typeof model.model_version !== "string" || !Array.isArray(slots)) {
      throw new PlanningInputError("Planning stage requires its captured input and slots");
    }
    if (model.model_version !== RULES_MODEL_VERSION) {
      throw new PlanningError(body.stage === "prepare" ? "Captured rules planner version changed" : "Prepared rules planner version changed", "planner_upgraded", 409, "recapture");
    }
    if (body.stage === "prepare") {
      if (body.input.snapshot.room_network?.nodes.length || body.input.snapshot.room_network_capture) {
        throw new PlanningInputError("Connected room planning requires its fenced job-owned artifact store");
      }
      const result = trace.run("plan_preparation", () => prepareCapturedRoomBatch(body.input, body.room_progress ?? null, trace), {
        model_version: body.input.model_version, slots: body.input.snapshot.slots.length,
      });
      return trace.run("response_encode", () => json({stage:"prepare",...result}));
    }
    if (body.stage === "solve") {
      const solved = trace.run("plan_search", () => solveRulesPlan(body.input, trace), {
        model_version: model.model_version, slots: slots.length,
      });
      return trace.run("response_encode", () => json({stage:"solve",solved}));
    }
    const selection = body.input.selection;
    if (!Array.isArray(selection?.commands) || selection.commands.length !== slots.length
        || !Array.isArray(selection.quarters) || selection.quarters.length !== slots.length) {
      throw new PlanningInputError("Plan assembly requires the native selection for every captured slot");
    }
    if (body.stage === "continue") {
      // One further search of the same frozen problem, in its own CPU budget.
      // It returns the first selection unchanged when it finds nothing better.
      const solved = trace.run("plan_search_continuation", () => continueRulesSearch(body.input, trace), {
        model_version: model.model_version, slots: slots.length,
      });
      return trace.run("response_encode", () => json({stage:"continue",solved}));
    }
    const started = performance.now();
    const result = trace.run("plan_generation", () => assembleRulesPlan(body.input, trace), {
      model_version: model.model_version, slots: slots.length,
    });
    console.info("[ENERGY-PLANNING-STEP] rules plan completed", {
      request_id:requestId, model_version:result.plan.model_version,
      elapsed_ms:Math.round(performance.now()-started), slots:result.plan.plans.priority.slots.length,
    });
    return trace.run("response_encode", () => json({stage:"assemble",result}));
  } catch (error) {
    const detail = describeThrown(error);
    trace.failed(detail);
    const failure = classifyPlanningFailure(error);
    return json({error:failure.code,detail},failure.status);
  }
}
