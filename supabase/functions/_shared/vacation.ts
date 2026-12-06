/**
 * Vacation mode as a plan reads it.
 *
 * The app sends the household's own record with every snapshot:
 * `{revision, enabled, start, end}`, the two moments as ISO strings or null.
 * Nothing here chooses a temperature; this only says which quarters of a plan
 * fall inside the vacation. See docs/energy-optimisation/vacation-mode.md.
 *
 * A record that cannot be read is no vacation, and says why. It never fails a
 * plan and never takes anything out of one.
 *
 * The app also sends `away`: the stretches the home was empty, as pairs of ISO
 * moments, the one in force ending at the capture. A day at home is forecast
 * from days at home, so the evidence of those days is read apart.
 */

import { localDay } from "./planner-wasm/calendar.ts";

export interface Vacation {
  /** Null: it has already started. */
  start_ms: number | null;
  /** Null: until it is switched off. */
  end_ms: number | null;
}

const moment = (value: unknown): number | null | undefined => {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : undefined;
};

/** The vacation in force, or null with nothing wrong when there is none. `problem` says what could not be read. */
export function readVacation(value: unknown): { vacation: Vacation | null; problem: string | null } {
  if (value === null || value === undefined) return { vacation: null, problem: null };
  if (typeof value !== "object" || Array.isArray(value)) return { vacation: null, problem: "the vacation record is not a record" };
  const record = value as Record<string, unknown>;
  if (record.enabled === false) return { vacation: null, problem: null };
  if (record.enabled !== true) return { vacation: null, problem: "the vacation switch is neither on nor off" };
  const start = moment(record.start), end = moment(record.end);
  if (start === undefined) return { vacation: null, problem: "the vacation start is not a moment" };
  if (end === undefined) return { vacation: null, problem: "the vacation end is not a moment" };
  if (start !== null && end !== null && end <= start) return { vacation: null, problem: "the vacation ends before it starts" };
  return { vacation: { start_ms: start, end_ms: end }, problem: null };
}

/** A moment as a planning note states it, in the home's own time. */
export function vacationStamp(ms: number, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en-GB", { timeZone: timezone, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

/**
 * Which quarters are inside the vacation, by their start. The quarter the end
 * falls in is still vacation, so the first quarter of ordinary comfort is the
 * first one that starts at or after the end. Null when no quarter is inside.
 */
export function vacationQuarters(starts: readonly string[], vacation: Vacation | null): boolean[] | null {
  if (!vacation) return null;
  const inside = starts.map(start => {
    const at = Date.parse(start);
    return Number.isFinite(at) && (vacation.start_ms === null || at >= vacation.start_ms) && (vacation.end_ms === null || at < vacation.end_ms);
  });
  return inside.some(Boolean) ? inside : null;
}

/**
 * Whether vacation mode was switched on, switched off early or moved since the
 * plan this backend last made. The app says so with the record it sends.
 */
export function vacationChanged(value: unknown): boolean {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    (value as Record<string, unknown>).changed === true;
}

/** The stretches the app says the home was empty, as [from, until) in ms. One that cannot be read is left out. */
export function readAway(value: unknown): Array<[number, number]> {
  const away = value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>).away : null;
  if (!Array.isArray(away)) return [];
  return away.flatMap((pair): Array<[number, number]> => {
    if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string" || typeof pair[1] !== "string") return [];
    const from = Date.parse(pair[0]), until = Date.parse(pair[1]);
    return Number.isFinite(from) && Number.isFinite(until) && from < until ? [[from, until]] : [];
  });
}

const STEP_MS = 6 * 3_600_000;
/** How far back a stretch can matter: a little more than the demand evidence reaches (planner/demand-outlook.ts). */
export const AWAY_EVIDENCE_WINDOW_MS = 30 * 86_400_000;

/**
 * The local days, YYYY-MM-DD, any part of which the home was empty, no earlier
 * than `sinceMs`. The day of leaving and the day of coming home are among them:
 * neither is a whole day at home. Empty when the days cannot be worked out.
 */
export function awayDays(away: ReadonlyArray<readonly [number, number]>, timezone: string, sinceMs: number): Set<string> {
  const days = new Set<string>();
  try {
    for (const [from, until] of away) {
      // The last moment inside the stretch, not the one it ends on: coming home at midnight leaves that day whole.
      for (let at = Math.max(from, sinceMs); at < until; at += STEP_MS) days.add(localDay(at, timezone));
      if (until - 1 >= sinceMs) days.add(localDay(until - 1, timezone));
    }
  } catch {
    return new Set();
  }
  return days;
}
