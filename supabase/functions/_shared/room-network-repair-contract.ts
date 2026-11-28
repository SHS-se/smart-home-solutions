/** Pure coupled-search continuation and artifact contracts. No executable kernels. */
import type { NativeRoomNetworkInput, NativeRoomNetworkNodeHeader, NativeRoomNetworkOutput,
  NativeRoomSearchPage, NativeRoomSearchWitness, NativeRoomSearchCatalog, NativeRoomSearchCandidate, NativeRoomSearchWork } from "./room-network-contract.ts";

export const ROOM_REPAIR_REVISION = "coupled_room_repair_v1" as const;
export interface RoomRepairHeader {
  network: NativeRoomNetworkInput; node_headers: NativeRoomNetworkNodeHeader[];
  seed: [number, number]; target: number;
}
export type RoomSearchPage = NativeRoomSearchPage;
export interface RoomPlanningArtifacts {
  /** Execution-local native-validated probability headers, keyed by the full
   * immutable forecast identity. Absent is a cache miss, not an artifact error. */
  getNodeHeaders(identity: string): NativeRoomNetworkNodeHeader[] | undefined;
  writeNodeHeaders(identity: string, headers: NativeRoomNetworkNodeHeader[]): void;
  read(keys: readonly string[]): RoomSearchPage[];
  write(pages: readonly RoomSearchPage[]): void;
}

export interface RoomRepairResult {
  output: NativeRoomNetworkOutput;
  counts: { trajectories: number; replayed_paths: number; replicates: Array<{ trajectories: number }> };
}
export type RoomSearchWitness = NativeRoomSearchWitness;
/** Only active numerical state, programs and page references are mutable here.
 * Operator matrices and historical traces remain independently addressed. */
export interface RoomRepairWork {
  revision: typeof ROOM_REPAIR_REVISION; identity: string; cursor: number;
  phase: "guidance" | "search" | "certify" | "complete";
  guidance?: NativeRoomSearchWork;
  search?: NativeRoomSearchWork;
  catalog?: NativeRoomSearchCatalog;
  requests: string[];
  hypotheses: Array<{ node: number; index: number }>;
  candidates: NativeRoomSearchCandidate[];
  candidate: number;
  witness?: RoomSearchWitness;
  baseline?: RoomRepairResult;
  result?: RoomRepairResult;
}

export type RoomRepairSummary = Pick<RoomSearchWitness, "attempted" | "accepted_improvements" | "remaining_cold_degree_hours" | "allowance_exhausted"> & {
  revision: typeof ROOM_REPAIR_REVISION; certified_candidates: number; frozen_candidates: number;
  selection: NativeRoomNetworkOutput["selection"];
};
