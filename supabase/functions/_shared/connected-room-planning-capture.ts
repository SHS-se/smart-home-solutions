import { OwnedPlanningArtifactError, packOwnedPlanningValue, unpackOwnedPlanningValue } from "./owned-planning-codec.ts";
import { ROOM_LEARNER_VERSION } from "./room-learner-version.ts";
import type { ModelDatabase, RoomConnectionGraph } from "./device-model-store.ts";
import type { OptimisationSnapshot } from "./planner/planning-contracts.ts";
import { connectedRoomDependencies, type ConnectedRoomPlanningNode } from "./planner/models/room/network.ts";
import { roomPlanClock } from "./planner/models/room/state.ts";
import { filterConnectedRoomExchange, readConnectedRoomResponse, type ConnectedFilterDiagnostics, type ConnectedRoomResponse, type ConnectedProcessBelief, type ExchangePosterior } from "./planner/models/room/connected-exchange.ts";
import { beginConnectedProcessInference, advanceConnectedProcessInference, connectedProcessResponse, type ConnectedProcessProgress } from "./device-learning/room/connected-process.ts";
import { readRoomQuarters, ROOM_RESPONSE_IMPLEMENTATION, ROOM_SOURCE_IMPLEMENTATION } from "./device-model-learning/room.ts";
import { sha256Hex } from "./ha-device-auth.ts";
import { encodeRoomEvidenceCapture, decodeRoomEvidenceCapture, qualifyRoomEvidenceBlocks, type DecodedRoomEvidenceBlock } from "./device-model-learning/room-evidence-capture.ts";
import { encodeRoomResponseFitCapture, decodeRoomResponseFitCapture, ROOM_RESPONSE_CAPTURE_REVISION } from "./device-model-learning/room-band-fit-capture.ts";
import { thermalQuarter } from "./thermal-training.ts";
import { assembleConnectedRoomNodes, finalizeConnectedRoomNodes } from "./room-network-capture.ts";
import { applyConnectedRoomCapture, completeOwnedRoomCapture, type CompletedRoomHeader } from "./room-model-capture.ts";
import { planningWarning, type PlanningWarning } from "./planner/planning-warnings.ts";
import { homeLocation } from "./outdoor-forecast.ts";
import { advancePlanningIrradianceRepair, type PlanningIrradianceCursor } from "./planning-irradiance-repair.ts";
import { nextConnectedInferenceCheckpoint, type ConnectedInferenceCheckpoint } from "./connected-inference-checkpoints.ts";
import { restoreConnectedFitPrefix } from "./device-model-learning/room-fit-replicas.ts";

import type { OwnedPlanningDispatch, OwnedPlanningOwner } from "./owned-planning-contract.ts";
export interface ConnectedPlanningOwner extends OwnedPlanningOwner { customer_id: string }
interface CaptureState {
  version: 1;
  implementation: string;
  runtime: string;
  room: number;
  phase: "source" | "qualify" | "reuse" | "process" | "filter" | "assemble" | "complete";
  from_at: string;
  next_from_at: string;
  policy: string | null;
  row: number;
  posterior?: ExchangePosterior;
  diagnostics?: ConnectedFilterDiagnostics;
  process?: ConnectedProcessProgress;
  process_tail?: boolean;
  cache_identity?: string;
  observed_through_ms?: number;
  process_response?: ConnectedRoomResponse;
  nodes?: ConnectedRoomPlanningNode[];
  warnings: PlanningWarning[];
  irradiance_repair?: PlanningIrradianceCursor;
}
type StoredCaptureState = Omit<CaptureState, "process"> & { process_packet?: string };
interface EncodedBlock { from_at: string; to_at: string; capture: string; sha256: string }
interface StoredCapture {
  cursor: number;
  state: StoredCaptureState | null;
  frozen_model?: unknown;
  completed_headers?: CompletedRoomHeader[];
  blocks?: EncodedBlock[];
  numeric?: { capture: string | null; sha256: string; full_sha256: string; from_at: string; row_from: number; total_rows: number } | null;
}
interface SourceContext { graph: RoomConnectionGraph; binding: string; policy: string; source_revision: number;
  next: { from_at: string; to_at: string } | null }
type InferenceCache = { through_at: string; row_count: number } & (
  { source: "plan"; belief: ConnectedProcessBelief } | { source: "fit"; replicas: string[] });
interface InferenceSelection { prefix: InferenceCache | null; candidates_checked: number }
const HOUR = 3_600_000;
const FILTER_BUDGET_MS = 600;
const FILTER_ROWS = 128;
// Explicit protocol covers capture/qualification/assembly orchestration outside
// the model digest. Bump on any incompatible derived-state semantic change.
// Numerical cache identity is independent of opaque checkpoint transport.
const CONNECTED_INFERENCE_IMPLEMENTATION = `${ROOM_RESPONSE_IMPLEMENTATION}:${ROOM_LEARNER_VERSION}:planning_capture_v4`;
export const CONNECTED_CAPTURE_IMPLEMENTATION = `${ROOM_RESPONSE_IMPLEMENTATION}:${ROOM_LEARNER_VERSION}:planning_capture_v6`;

/** One bounded action in the existing planning attempt. Standalone checkpoints
 * release their lease; the owned worker retains it for the parent's bounded wave.
 * Source qualification sees the complete frozen population for one receiver.
 * Filtering carries its posterior across requests without refitting parameters. */
export async function advanceConnectedPlanningCapture(db: ModelDatabase, owner: ConnectedPlanningOwner,
  snapshot: OptimisationSnapshot, options: { ownedSlice?: { cursor: number; fence: number; inputPacket?: string } } = {}): Promise<{ pending: boolean; snapshot?: OptimisationSnapshot; completed_node_keys?: string[]; receipt?: unknown; dispatch?: OwnedPlanningDispatch | null }> {
  const pending = snapshot.room_network_capture;
  if (!pending?.rooms.length) return { pending: false, snapshot };
  const rpc = async <T>(name: string, body: Record<string, unknown>): Promise<T> => {
    const { data, error } = await db.rpc(name, body);
    if (error) throw new Error(`${name}: ${error.message}`);
    return data as T;
  };
  const identity = { p_home_id: owner.home_id, p_job_id: owner.job_id, p_fence: owner.fence };
  const saved = await rpc<StoredCapture | null>("load_energy_planning_room_capture", { ...identity, p_node_delta: true, ...(options.ownedSlice && {p_project_completed:true}) });
  if (!saved) return { pending: true };
  const through = roomPlanClock(snapshot).start_ms, toAt = new Date(through).toISOString();
  let irradianceRepair: PlanningIrradianceCursor | undefined;
  const startRoom = (index: number, warnings: PlanningWarning[]): CaptureState => {
    const model = pending.rooms[index]?.connected_exchange;
    const from_at = new Date(Math.min(Date.parse(model?.basis.history_from ?? toAt), through)).toISOString();
    return { version: 1, implementation: CONNECTED_CAPTURE_IMPLEMENTATION, runtime: Deno.version.v8, room: index, phase: index < pending.rooms.length ? "source" : "complete",
      from_at, next_from_at: from_at, policy: null, row: 0, warnings,
      ...(irradianceRepair ? { irradiance_repair: irradianceRepair } : {}) };
  };
  const checkpoint = async (next: CaptureState & { completed_nodes?: ConnectedRoomPlanningNode[] }, raw: unknown = null, numeric: unknown = null, proof: unknown = null) => {
    const packStarted = performance.now();
    const { process, ...header } = next;
    const stored = process ? { ...header, process_packet: await packOwnedPlanningValue(process) } : header;
    const packMs = performance.now() - packStarted, rpcStarted = performance.now();
    const result = await rpc<OwnedPlanningDispatch | null>(options.ownedSlice ? "checkpoint_energy_owned_room_capture_slice" : "checkpoint_energy_planning_room_capture", {
      ...identity, p_expected_cursor: saved.cursor,
      ...(options.ownedSlice ? { p_runtime_cursor: options.ownedSlice.cursor, p_slice_fence: options.ownedSlice.fence, p_input_packet: options.ownedSlice.inputPacket ?? null } : {}),
      p_state: stored, p_raw: raw, p_numeric: numeric, p_source_proof: proof });
    console.info(JSON.stringify({ event: "energy_planning_room_capture", job_id: owner.job_id,
      room: next.room, phase: next.phase, row: next.row, process_row: process?.cursor,
      process_packet_bytes: "process_packet" in stored ? stored.process_packet.length : 0,
      pack_ms: Math.round(packMs), checkpoint_ms: Math.round(performance.now() - rpcStarted) }));
    return { pending: true, ...(options.ownedSlice ? { dispatch: result } : { receipt: result }) };
  };
  let state: CaptureState, processPacket: string | undefined;
  if (saved.state) {
    const { process_packet, ...header } = saved.state;
    state = header; processPacket = process_packet;
  } else state = startRoom(0, []);
  irradianceRepair = state.irradiance_repair;
  // Optimizer coordinates and covariance are executable state. A deployment
  // restarts this derived preparation inside the same admitted attempt.
  if (state.version !== 1 || state.implementation !== CONNECTED_CAPTURE_IMPLEMENTATION || state.runtime !== Deno.version.v8 ||
    !Number.isSafeInteger(state.room) || state.room < 0 || state.room > pending.rooms.length) {
    irradianceRepair = undefined;
    return checkpoint({ ...startRoom(0, []), nodes: [] });
  }
  // Repair every native room before freezing the first receiver: peer/weather
  // evidence in an earlier receiver must not change during a later room's pass.
  if (state.room === 0 && state.phase === "source" && !irradianceRepair?.complete) {
    const location = homeLocation(snapshot);
    if (location) {
      try {
        const repaired = await advancePlanningIrradianceRepair(db, owner,
          irradianceRepair ?? { room: 0, after: null, complete: false }, saved.cursor, toAt, location, options.ownedSlice);
        if (!repaired) return { pending: true };
        irradianceRepair = repaired.cursor;
        const warnings = state.warnings.slice();
        if (repaired.missing) {
          const missing = repaired.missing;
          const code = missing.late ? "room_state_boundary_late" : "room_state_boundary_estimate";
          if (!warnings.some(w => w.code === code && w.scope === missing.room_key)) warnings.push(planningWarning(
            code, missing.room_key, "Historical solar input is incomplete; planning uses available observations.",
            "Unknown solar warmth receives no assumed credit. Later received analysis repairs the next capture.", { reason: missing.reason }));
        }
        return checkpoint({ ...state, irradiance_repair: irradianceRepair, warnings });
      } catch (error) {
        // Optional source acquisition never removes a room or holds the plan.
        irradianceRepair = { room: 0, after: null, complete: true };
        return checkpoint({ ...state, irradiance_repair: irradianceRepair, warnings: [...state.warnings,
          planningWarning("room_state_boundary_estimate", "rooms", "Historical solar input could not be refreshed; planning continues.",
            "Available room observations and conservative thermal-state estimates remain in use.",
            { reason: error instanceof Error ? error.message : String(error) })] });
      }
    }
    irradianceRepair = { room: 0, after: null, complete: true };
    state.irradiance_repair = irradianceRepair;
  }
  // SQL reads the scalar room/phase/row header only. Preserve the complete
  // ordered population and continuation in one lossless opaque packet.
  const unpackStarted = performance.now();
  if (processPacket !== undefined && (state.phase === "process" || state.phase === "reuse")) {
    try { state.process = await unpackOwnedPlanningValue<ConnectedProcessProgress>(processPacket); }
    catch (error) {
      if (!(error instanceof OwnedPlanningArtifactError)) throw error;
      // The capture owner must clear its own corrupt continuation; resetting
      // only the outer runtime would repeatedly reload this same packet.
      // Qualification already released its raw blocks, so reacquire source.
      return checkpoint({ ...startRoom(state.room, state.warnings), from_at: state.from_at,
        next_from_at: state.from_at, policy: state.policy });
    }
  }
  const unpackMs = performance.now() - unpackStarted;
  const roomName = (key: string) => pending.rooms.find(room => room.key === key)?.name ?? key;
  if (state.phase === "complete") {
    if (options.ownedSlice) {
      const network = finalizeConnectedRoomNodes(saved.completed_headers!, node => node.required_peers, roomName);
      return { pending: false, ...completeOwnedRoomCapture(snapshot, network.nodes, [...state.warnings, ...network.warnings]) };
    }
    const network = finalizeConnectedRoomNodes(state.nodes!, connectedRoomDependencies, roomName);
    return { pending: false, snapshot: applyConnectedRoomCapture(snapshot, network.nodes, [...state.warnings, ...network.warnings]) };
  }
  const room = pending.rooms[state.room];
  let model = state.process_response ?? room.connected_exchange;
  const skipRoom = (error: unknown) => checkpoint(startRoom(state.room + 1, [...state.warnings,
    planningWarning("room_evidence_unavailable", room.key, `${room.name}: connected-room evidence could not be captured.`,
      "Existing comfort instructions and measured electrical demand remain active.", { reason: error instanceof Error ? error.message : String(error) })]));
  // Only qualification and assembly without a newly inferred response consume
  // the accepted population. All other phases need its small physical body.
  if (room.connected_reference && (state.phase === "qualify" || state.phase === "assemble" && !state.process_response)) {
    const frozen = readConnectedRoomResponse(saved.frozen_model);
    if (!frozen?.process_belief) return await skipRoom(new Error("Missing or invalid frozen room exchange population"));
    model = frozen;
  }
  if (!model) return skipRoom(new Error("Missing captured receiving response"));

  if (state.phase === "source") {
    if (Date.parse(state.next_from_at) >= through) return checkpoint({ ...state, phase: "qualify" });
    let context: SourceContext | null;
    let encoded: Awaited<ReturnType<typeof encodeRoomEvidenceCapture>>;
    let blockFrom: string, blockTo: string;
    try {
      context = await rpc<SourceContext | null>("freeze_energy_connected_planning_sources", {
        ...identity, p_room: state.room, p_from: state.from_at, p_to: toAt,
        p_implementation: ROOM_SOURCE_IMPLEMENTATION, p_policy: state.policy,
      });
      if (!context) return { pending: true };
      if (context.graph.owner !== model.basis.graph_owner || context.graph.revision !== model.basis.graph_revision ||
        context.graph.topology_hash !== model.basis.topology_hash || state.policy !== null && state.policy !== context.policy) {
        throw new Error("Room source assignments or connection map changed during capture");
      }
      if (!context.next) return checkpoint({ ...state, policy: context.policy, phase: "qualify" });
      blockFrom = context.next.from_at; blockTo = context.next.to_at;
      const from = Date.parse(blockFrom), to = Date.parse(blockTo);
      const rows = (await readRoomQuarters(db, owner.home_id, owner.customer_id, room.key,
        new Date(from - HOUR).toISOString(), new Date(Math.min(through, to + HOUR)).toISOString(), true))
        .filter(row => Date.parse(row.start_ts) >= from && Date.parse(row.start_ts) < to);
      encoded = await encodeRoomEvidenceCapture(rows, blockFrom, blockTo);
    } catch (error) { return await skipRoom(error); }
    return checkpoint({ ...state, policy: context.policy, next_from_at: blockTo, phase: Date.parse(blockTo) === through ? "qualify" : "source" },
      { room: state.room, from_at: blockFrom, to_at: blockTo, ...encoded }, null,
      { room_key: room.key, from_at: state.from_at, to_at: toAt, binding: context.binding, policy: context.policy,
        source_revision: context.source_revision, implementation: ROOM_SOURCE_IMPLEMENTATION });
  }
  if (state.phase === "qualify") {
    let numeric, cacheIdentity: string | undefined, observedThrough: number | undefined;
    let process: ConnectedProcessProgress | undefined, row = 0;
    try {
      const blocks: DecodedRoomEvidenceBlock[] = [];
      for (const block of saved.blocks ?? []) blocks.push({ ...block,
        rows: await decodeRoomEvidenceCapture(block.capture, block.from_at, block.to_at, block.sha256) });
      const proof = model.evidence.process_source_prefix as { numeric_sha256: string; rows: number; through_ms: number;
        from_at: string; codec_revision: string; peer_keys?: string[] } | undefined;
      const peers = [...new Set([...model.incoming.map(edge => edge.from), ...(proof?.peer_keys ?? [])])].sort();
      const qualified = qualifyRoomEvidenceBlocks(blocks, room.key, state.from_at, toAt, peers);
      const rows = qualified.quarters.map(thermalQuarter);
      observedThrough = rows.length ? rows.at(-1)!.start_ms + (rows.at(-1)!.duration_s ?? 900) * 1000 : Date.parse(state.from_at);
      numeric = await encodeRoomResponseFitCapture(rows, state.from_at);
      if (model.incoming.length) {
        cacheIdentity = await sha256Hex(JSON.stringify({ model, implementation: CONNECTED_INFERENCE_IMPLEMENTATION, runtime: Deno.version.v8 }));
        if (proof?.codec_revision === ROOM_RESPONSE_CAPTURE_REVISION && proof.from_at === state.from_at &&
          Number.isSafeInteger(proof.rows) && proof.rows > 0 && proof.rows <= rows.length &&
          model.process_belief?.hypotheses.every(h => h.posterior.through_ms === proof.through_ms) &&
          rows[proof.rows - 1].start_ms + (rows[proof.rows - 1].duration_s ?? 900) * 1000 === proof.through_ms &&
          (await encodeRoomResponseFitCapture(rows.slice(0, proof.rows), state.from_at)).sha256 === proof.numeric_sha256) {
          process = beginConnectedProcessInference(model, [], model.process_belief); row = proof.rows;
        } else {
          // The proper cold prior uses the full native population's cadence.
          process = beginConnectedProcessInference(model, rows);
        }
        console.info(JSON.stringify({ event: "energy_planning_room_prefix", job_id: owner.job_id, room: state.room,
          source: row ? "fit" : "cold", observed_rows: rows.length, proven_rows: row }));
      }
    } catch (error) { return await skipRoom(error); }
    return checkpoint({ ...state, phase: cacheIdentity ? "reuse" : "process",
      observed_through_ms: observedThrough, cache_identity: cacheIdentity, process, row }, null, { ...numeric, from_at: state.from_at });
  }
  if (!saved.numeric) return await skipRoom(new Error("Missing immutable connected planning observations"));
  const started = performance.now() - unpackMs;
  if (state.phase === "reuse") {
    const selected = await rpc<InferenceSelection | null>("select_energy_connected_prefix", { ...identity,
      p_room: state.room, p_identity: state.cache_identity, p_after_row: state.row,
      p_learner_version: ROOM_LEARNER_VERSION, p_runtime: Deno.version.v8 });
    if (!selected) return { pending: true };
    let resumed: ConnectedProcessProgress | undefined;
    if (selected.prefix) {
      try {
        const prefix = selected.prefix;
        const belief = prefix.source === "fit"
          ? await restoreConnectedFitPrefix(state.process!.belief, prefix.replicas, Date.parse(prefix.through_at))
          : prefix.belief;
        resumed = beginConnectedProcessInference(model, [], belief);
      }
      catch { console.warn("[ROOM-CAPTURE] rebuilding unreadable derived inference prefix", { job_id: owner.job_id, room: state.room }); }
    }
    console.info(JSON.stringify({ event: "energy_planning_room_prefix", job_id: owner.job_id, room: state.room,
      source: resumed ? "cache" : "retained", candidates_checked: selected.candidates_checked,
      proven_rows: resumed ? selected.prefix!.row_count : state.row }));
    return checkpoint({ ...state, phase: "process",
      ...(resumed ? { process: resumed, row: selected.prefix!.row_count } : {}) });
  }
  let rows;
  try { rows = await decodeRoomResponseFitCapture(saved.numeric.capture!, saved.numeric.from_at, saved.numeric.sha256); }
  catch (error) { return await skipRoom(error); }
  if (state.phase === "process") {
    if (!model.incoming.length) return checkpoint({ ...state, phase: "filter" });
    const retainProcess = (reason: string) => {
      const { process: _process, ...retained } = state;
      return checkpoint({ ...retained, process_tail: undefined, row: 0, posterior: undefined, diagnostics: undefined, phase: "filter", warnings: [...state.warnings,
        planningWarning("room_state_boundary_estimate", room.key, `${room.name}: recent exchange parameters could not be identified.`,
          "The accepted exchange response is filtered through the captured observations.", { reason })] });
    };
    let progress: ConnectedProcessProgress;
    try { progress = state.process ?? beginConnectedProcessInference(model, rows); }
    catch (error) { return retainProcess(error instanceof Error ? error.message : String(error)); }
    let advanced: ConnectedProcessProgress = progress;
    const offset = saved.numeric.row_from, total = saved.numeric.total_rows;
    const finishProcess = (complete: ConnectedProcessProgress) => {
      const { process: _process, process_tail: _tail, ...retained } = state;
      const derived = connectedProcessResponse(complete);
      derived.evidence = { ...derived.evidence, planning_capture: { from_at: state.from_at, to_at: toAt,
        numeric_sha256: saved.numeric!.full_sha256, source_policy: state.policy } };
      const filtered = filterConnectedRoomExchange(derived, [], derived.reference_state.through_ms, derived.reference_state,
        derived.evidence.thermal_state_identified === true);
      filtered.diagnostics.observed_intervals = derived.reference_state.observations;
      filtered.diagnostics.unavailable_intervals = Math.max(0, total - derived.reference_state.observations);
      return checkpoint({ ...retained, phase: "assemble", process_response: derived,
        row: total, posterior: filtered.posterior, diagnostics: filtered.diagnostics });
    };
    if (state.process_tail) {
      try {
        advanced = advanceConnectedProcessInference([], progress, through,
          Math.max(1, FILTER_BUDGET_MS - (performance.now() - started)));
        return advanced.complete ? finishProcess(advanced) : checkpoint({ ...state, process: advanced });
      } catch (error) { return retainProcess(error instanceof Error ? error.message : String(error)); }
    }
    const continueProcess = (next: ConnectedProcessProgress) => checkpoint({ ...state, row: offset + next.cursor,
      process: { ...next, cursor: 0, complete: false } });
    for (let blocks = 0; blocks < 8; blocks++) {
      let prefixLength = rows.length;
      let prefixCheckpoint: ConnectedInferenceCheckpoint;
      try {
        // Prefix checkpoints retain every old observation. Empty spans do not
        // force one request per missing block or change the numerical clock.
        const at = progress.work ? rows[progress.cursor].start_ms : progress.belief.hypotheses[0].posterior.through_ms;
        prefixCheckpoint = nextConnectedInferenceCheckpoint(Date.parse(state.from_at), at, state.observed_through_ms);
        for (;;) {
          const beyond = rows.findIndex(row => row.start_ms + (row.duration_s ?? 900) * 1000 > prefixCheckpoint.at_ms);
          prefixLength = beyond < 0 ? rows.length : beyond;
          if (prefixLength > progress.cursor || prefixLength === rows.length) break;
          prefixCheckpoint = nextConnectedInferenceCheckpoint(Date.parse(state.from_at), prefixCheckpoint.at_ms, state.observed_through_ms);
        }
        const prefix = rows.slice(0, prefixLength);
        const observedThrough = prefix.length ? prefix.at(-1)!.start_ms + (prefix.at(-1)!.duration_s ?? 900) * 1000 : Date.parse(state.from_at);
        advanced = advanceConnectedProcessInference(prefix, progress, observedThrough,
          Math.max(1, FILTER_BUDGET_MS - (performance.now() - started)));
      } catch (error) { return retainProcess(error instanceof Error ? error.message : String(error)); }
      if (!advanced.complete) return continueProcess(advanced);
      const prefixThrough = advanced.belief.hypotheses[0].posterior.through_ms;
      const reachedBoundary = prefixLength < rows.length || prefixThrough === prefixCheckpoint.at_ms;
      if (state.cache_identity && (reachedBoundary || offset + prefixLength === total)) await rpc("save_energy_connected_prefix", { ...identity, p_room: state.room, p_identity: state.cache_identity,
        p_through_at: new Date(prefixThrough).toISOString(), p_row_count: offset + prefixLength,
        p_belief: advanced.belief, p_anchor: reachedBoundary && prefixCheckpoint.anchor,
        p_step: reachedBoundary ? prefixCheckpoint.step : null });
      if (prefixLength === rows.length) {
        if (offset + prefixLength < total) return continueProcess(advanced);
        break;
      }
      progress = { ...advanced, complete: false };
      if (blocks === 7 || performance.now() - started >= FILTER_BUDGET_MS) return continueProcess(progress);
    }
    // Only the observed prefix was cached above. Tail prediction gets its own
    // bounded receipt work and can never become a measured source checkpoint.
    if (advanced.belief.hypotheses[0].posterior.through_ms < through) {
      return checkpoint({ ...state, row: total, process_tail: true,
        process: beginConnectedProcessInference(connectedProcessResponse(advanced), [], advanced.belief) });
    }
    return finishProcess(advanced);
  }
  if (state.phase === "filter") {
    let row = state.row, posterior = state.posterior, diagnostics = state.diagnostics;
    do {
      const end = Math.min(rows.length, row + FILTER_ROWS), final = end === rows.length;
      const endMs = final ? through : rows[end - 1].start_ms + (rows[end - 1].duration_s ?? 900) * 1000;
      const filtered = filterConnectedRoomExchange(model, rows.slice(row, end), endMs, posterior, diagnostics?.thermal_state_identified ?? false);
      posterior = filtered.posterior;
      const previous = diagnostics;
      diagnostics = { ...filtered.diagnostics };
      if (previous) for (const key of ["observed_intervals", "unavailable_intervals", "reinitializations", "numerical_failures",
        "negative_log_likelihood", "squared_error_c2"] as const) diagnostics[key] += previous[key];
      row = end;
    } while (row < rows.length && performance.now() - started < FILTER_BUDGET_MS);
    return checkpoint({ ...state, row, posterior, diagnostics, phase: row === rows.length ? "assemble" : "filter" });
  }
  if (state.phase !== "assemble" || !state.posterior || !state.diagnostics) throw new Error("Invalid connected planning assembly");
  const assembled = assembleConnectedRoomNodes(snapshot, [{ room, model, rows, filtered: { posterior: state.posterior, diagnostics: state.diagnostics } }],
    new Map(pending.observations), pending.rooms.flatMap(room => room.connected_exchange ? [{ key: room.key, model: room.connected_exchange }] : []));
  return checkpoint({ ...startRoom(state.room + 1, [...state.warnings, ...assembled.warnings]), completed_nodes: assembled.nodes });
}
