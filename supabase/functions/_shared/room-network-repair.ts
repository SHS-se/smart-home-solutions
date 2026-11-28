/** One coupled search and frozen-candidate certification lifecycle. Native owns
 * physics, search priorities and candidate order; the caller owns artifact I/O. */
import { sha256 } from "@noble/hashes/sha2.js";
import { nativePlanner } from "./planner-wasm/runtime.ts";
import type { NativeRoomNetworkSelectedHypothesis, NativeRoomNetworkNodeHeader } from "./room-network-contract.ts";
import { ROOM_REPAIR_REVISION, type RoomRepairHeader, type RoomSearchPage, type RoomPlanningArtifacts,
  type RoomRepairWork, type RoomRepairResult, type RoomRepairSummary } from "./room-network-repair-contract.ts";
export { ROOM_REPAIR_REVISION } from "./room-network-repair-contract.ts";
export type { RoomRepairHeader, RoomSearchPage, RoomPlanningArtifacts, RoomRepairWork, RoomRepairResult,
  RoomRepairSummary, RoomSearchWitness } from "./room-network-repair-contract.ts";
import type { PlanningTrace } from "./planning-trace.ts";
import { OwnedPlanningArtifactError } from "./owned-planning-codec.ts";

/** Explicit execution-local owner. Its immutable pages never enter a numerical
 * checkpoint or remote response. Hosted execution provides its fenced SQL store. */
export function createRoomPlanningArtifacts(): RoomPlanningArtifacts {
  const pages = new Map<string, unknown>();
  const headers = new Map<string, NativeRoomNetworkNodeHeader[]>();
  return {
    getNodeHeaders: identity => headers.get(identity),
    writeNodeHeaders: (identity, value) => {
      if (headers.has(identity) && JSON.stringify(headers.get(identity)) !== JSON.stringify(value)) {
        throw new Error("Immutable room probability headers changed");
      }
      headers.set(identity, value);
    },
    read: keys => keys.map(key => {
      if (!pages.has(key)) throw new OwnedPlanningArtifactError("Missing derived room search page");
      return { key, value: pages.get(key) };
    }),
    write: records => {
      for (const { key, value } of records) {
        if (pages.has(key) && JSON.stringify(pages.get(key)) !== JSON.stringify(value)) {
          throw new Error("Immutable room search page changed");
        }
        pages.set(key, value);
      }
    },
  };
}
export function beginRoomRepair(identity: string): RoomRepairWork {
  return { revision: ROOM_REPAIR_REVISION, identity, cursor: 0, phase: "guidance", requests: [],
    hypotheses: [], candidates: [], candidate: 0 };
}
export function advanceRoomRepair(header: RoomRepairHeader, identity: string, previous: RoomRepairWork | undefined,
  pages: RoomSearchPage[], hypotheses: NativeRoomNetworkSelectedHypothesis[], trace?: PlanningTrace) {
  const work = previous ?? beginRoomRepair(identity);
  if (work.revision !== ROOM_REPAIR_REVISION || work.identity !== identity) throw new Error("Room repair identity changed");
  const planner = nativePlanner(trace);
  if (work.phase === "guidance") {
    const next = planner.roomNetworkGuidance({ network: header.network, node_headers: header.node_headers,
      seed: header.seed, identity, work: work.guidance, selected_hypotheses: hypotheses,
      max_work: 131072, max_elapsed_ms: 150 }, trace);
    return { work: { ...work, cursor: work.cursor + 1, guidance: next.complete ? undefined : next.work,
      hypotheses: next.requests_hypotheses, ...(next.complete ? { phase: "search" as const, catalog: next.catalog } : {}) },
      put_pages: next.put_pages };
  }
  if (work.phase === "search") {
    if (!work.catalog) throw new Error("Room search is missing its frozen guidance catalog");
    const next = planner.roomNetworkSearch({ network: header.network, catalog: work.catalog, work: work.search,
      pages, max_work: 131072, max_elapsed_ms: 150 }, trace);
    if (next.complete && next.candidates.length === 0) {
      throw new OwnedPlanningArtifactError("Missing frozen complete room candidates");
    }
    const candidates = next.candidates;
    return { work: { ...work, cursor: work.cursor + 1, search: next.complete ? undefined : next.work, requests: next.requests,
      witness: next.witness, ...(next.complete ? { phase: "certify" as const, candidates } : {}) }, put_pages: next.put_pages };
  }
  return { work, put_pages: [] };
}
/** Freeze a whole program before independent certification. The posterior
 * catalog and literal references retain their original identity and bytes. */
export function roomRepairCertificate(header: RoomRepairHeader, work: RoomRepairWork) {
  if (work.phase !== "certify") throw new Error("Room repair has no candidate to certify");
  const candidate = work.candidates[work.candidate];
  if (!candidate) throw new Error("Missing frozen complete room candidate");
  const identity = Array.from(sha256(new TextEncoder().encode(JSON.stringify({ catalog: work.identity,
    repair: ROOM_REPAIR_REVISION, candidate: work.candidate, plans: candidate.plans }))), b => b.toString(16).padStart(2, "0")).join("");
  return { ...header, network: { ...header.network, accepted: candidate.plans }, identity };
}
/** Candidates were frozen best-first before any certification draw. The first
 * qualified candidate outranks every remaining one, so no lower-priority replay
 * can change the choice. A failed candidate never erases the reference result. */
export function completeRoomRepairCertificate(work: RoomRepairWork, result: RoomRepairResult): RoomRepairWork {
  if (work.phase === "complete") return work;
  if (work.phase !== "certify") throw new Error("Unexpected room candidate certificate");
  if (result.output.selection === "proposal") return { ...work, cursor: work.cursor + 1, phase: "complete", result };
  const baseline = work.baseline ?? result;
  if (work.candidate + 1 === work.candidates.length) {
    return { ...work, cursor: work.cursor + 1, phase: "complete", baseline, result: baseline };
  }
  return { ...work, cursor: work.cursor + 1, baseline, candidate: work.candidate + 1 };
}

export function roomRepairSummary(work: RoomRepairWork): RoomRepairSummary {
  if (work.phase !== "complete" || !work.result || !work.witness) throw new Error("Room repair has no completed diagnostics");
  return { revision: ROOM_REPAIR_REVISION, attempted: work.witness.attempted,
    accepted_improvements: work.witness.accepted_improvements,
    remaining_cold_degree_hours: work.witness.remaining_cold_degree_hours,
    allowance_exhausted: work.witness.allowance_exhausted,
    certified_candidates: work.candidate + 1, frozen_candidates: work.candidates.length, selection: work.result.output.selection };
}
