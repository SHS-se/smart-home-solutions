import type { PlanSearchSummary } from "../planner/planning-contracts.ts";
import type { ReadyProblem } from "./ready-problem.ts";

/** The one continuation of a household search that ran out of work. Production
 * and the planner bench both decide it here. This module loads no search
 * kernel, so transport and admission code may import it. */

/** The second search differs from the first in this alone: one constructed
 * finalist, so the whole remaining grant goes to one climb. */
export const CONTINUATION_FINALISTS = 1;

/** The same frozen problem with the continuation's recipe and a fresh grant. */
export function continuationProblem(problem: ReadyProblem): ReadyProblem {
  return { ...problem, recipe: { ...problem.recipe, finalists: CONTINUATION_FINALISTS } };
}

/** Whether a search that ended this way on this problem has a continuation to run. */
export function continuationOffered(termination: string, problem: ReadyProblem | null | undefined): boolean {
  return termination === "grant_exhausted" && problem?.recipe?.finalists !== CONTINUATION_FINALISTS;
}

/** The continuation replaces the first selection only for more than the solver's own minimum gain. */
export function continuationAdopted(firstScoreSek: number, minimumGainSek: number, continuedScoreSek: number): boolean {
  return continuedScoreSek - firstScoreSek > minimumGainSek;
}

type Searched = { input: { problem: ReadyProblem }; search?: PlanSearchSummary };

/** A search that ran out of work gets exactly one continuation. */
export function searchContinuationDue(solved: Searched): boolean {
  return solved.search?.continuation === null && continuationOffered(solved.search.first.termination, solved.input?.problem);
}

/** Keep the first selection and say why its continuation did not run to an end. */
export function withoutSearchContinuation<T extends Searched>(solved: T, outcome: "failed" | "abandoned", detail: string): T {
  return solved.search ? { ...solved, search: { first: solved.search.first, continuation: { outcome, detail: detail.slice(0, 300) } } } : solved;
}
