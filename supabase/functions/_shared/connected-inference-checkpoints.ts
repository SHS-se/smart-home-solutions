/** Derived checkpoint retention, independent of the numerical learner and raw
 * source blocks. Every retained belief still needs an exact source-prefix proof. */
const DAY_MS = 86_400_000;
const ANCHOR_DAYS = 10;

export interface ConnectedInferenceCheckpoint {
  at_ms: number;
  anchor: boolean;
  step: number | null;
}

export function retainConnectedInferenceStep(step: number, latest: number): boolean {
  return step > 0 && step <= latest && latest - step <= 2 * (step & -step);
}

/** Completed native means own the clock. An unobserved planning tail cannot
 * age or populate this ladder. Older in-flight captures retain their anchors. */
export function nextConnectedInferenceCheckpoint(fromMs: number, afterMs: number,
  observedThroughMs?: number): ConnectedInferenceCheckpoint {
  const first = Math.floor((afterMs - fromMs) / DAY_MS) + 1;
  if (observedThroughMs === undefined) {
    return { at_ms: fromMs + Math.ceil(first / ANCHOR_DAYS) * ANCHOR_DAYS * DAY_MS,
      anchor: true, step: null };
  }
  const latest = Math.max(0, Math.floor((observedThroughMs - fromMs) / DAY_MS));
  for (let step = first; step <= latest; step++) {
    const anchor = step % ANCHOR_DAYS === 0;
    if (anchor || retainConnectedInferenceStep(step, latest)) {
      return { at_ms: fromMs + step * DAY_MS, anchor, step };
    }
  }
  return { at_ms: fromMs + Math.max(first, latest + 1) * DAY_MS, anchor: false, step: null };
}
