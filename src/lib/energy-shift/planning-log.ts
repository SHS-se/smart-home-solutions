import type { Json, Tables } from '@/integrations/supabase/types';
import { replanAuditReason, replanAuditState } from './replan-audit';

export type PlanningLogEntry = Tables<'energy_planning_log'>;
type Translate = (sv: string, en: string) => string;
export const LOG_WINDOW_MS = 72 * 60 * 60 * 1000;
export const LOG_PAGE_SIZE = 50;
export const logObject = (value: Json): Record<string, Json | undefined> => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const short = (value: string) => value.length > 160 ? `${value.slice(0, 157).trimEnd()}…` : value;

/** Short default text; full reasons and error details stay available on demand. */
export function planningLogText(row: PlanningLogEntry, t: Translate): {title: string; text: string; detail: string} {
  const reason = logObject(row.reason);
  const details = logObject(row.details);
  if (row.kind === 'exchange') {
    const count = Object.values(logObject(details.counts ?? {})).reduce<number>((sum, n) => sum + Number(n), 0);
    return {title: t('Data från HA', 'Data from HA'),
      text: t(`${row.occurrences} överföringar · ${count.toLocaleString()} datarader`, `${row.occurrences} batches · ${count.toLocaleString()} data rows`),
      detail: t('Rutindata sammanfattas per timme.', 'Routine data is grouped by hour.')};
  }
  if (row.kind === 'warning') {
    const message = String(reason.message ?? '');
    return {title: row.severity === 'error' ? t('Fel', 'Error') : t('Varning', 'Warning'),
      text: short(message + (row.occurrences > 1 ? t(` · ${row.occurrences} gånger`, ` · ${row.occurrences} times`) : '')),
      detail: [message, reason.consequence, row.occurrences > 1 ? t(`Observerad ${row.occurrences} gånger.`, `Observed ${row.occurrences} times.`) : ''].filter(Boolean).join(' ')};
  }
  const basis = typeof details.completion_basis === 'string' ? details.completion_basis : undefined;
  const description = replanAuditReason(row.reason, t);
  const seconds = typeof details.calculation_ms === 'number' && details.calculation_ms >= 30000
    ? t(` Beräkning: ${Math.round(details.calculation_ms / 1000)} s.`, ` Calculation: ${Math.round(details.calculation_ms / 1000)} s.`) : '';
  const search = planningSearchText(details.search, t);
  const failure = typeof details.detail === 'string' ? details.detail : '';
  const rejection = logObject(details.error ?? {}).message;
  // Every planning row is one planning run; say so rather than only its state.
  return { title: `${t('Ny plan', 'New plan')} · ${replanAuditState(row.state, t, basis)}`,
    text: short([description + seconds, search.text].filter(Boolean).join(' ')),
    detail: [description + seconds, search.detail, failure, rejection].filter(Boolean).join(' ') };
}

/** Why the plan's search stopped. The short text is empty for a search that
 * simply finished; a search that never finished is said in the row itself. */
function planningSearchText(value: Json | undefined, t: Translate): {text: string; detail: string} {
  const search = logObject(value ?? null), first = logObject(search.first ?? null);
  const figures = (run: Record<string, Json | undefined>) => typeof run.work_used === 'number' && typeof run.work_grant === 'number' && run.work_grant > 0
    && typeof run.evaluations === 'number' && typeof run.score_sek === 'number'
    ? {used: Math.round(100 * run.work_used / run.work_grant), evaluations: run.evaluations.toLocaleString(), score: run.score_sek.toFixed(2), value: run.score_sek} : null;
  const one = figures(first);
  if (!one || (first.termination !== 'grant_exhausted' && first.termination !== 'bounded_complete')) return {text: '', detail: ''};
  const stopped = (termination: Json | undefined) => termination === 'grant_exhausted'
    ? t('stannade vid sin arbetsgräns', 'stopped at its work limit') : t('blev klar', 'finished');
  const line = (name: string, termination: Json | undefined, f: NonNullable<typeof one>) => t(
    `${name} ${stopped(termination)}: ${f.used} % av arbetsbudgeten, ${f.evaluations} utvärderingar, poäng ${f.score} kr.`,
    `${name} ${stopped(termination)}: ${f.used}% of the work budget, ${f.evaluations} evaluations, score ${f.score} kr.`);
  const firstLine = line(t('Sökningen', 'The search'), first.termination, one);
  if (first.termination === 'bounded_complete') return {text: '', detail: firstLine};
  const continuation = logObject(search.continuation ?? null), two = figures(continuation);
  if (two && (continuation.outcome === 'adopted' || continuation.outcome === 'kept_first')) {
    const secondLine = line(t('Fortsättningen', 'The continuation'), continuation.termination, two);
    const gain = (two.value - one.value).toFixed(2);
    const outcome = continuation.outcome === 'adopted'
      ? t(`Sökningen fortsattes och planen blev ${gain} kr bättre.`, `The search was continued and the plan improved by ${gain} kr.`)
      : t('Sökningen fortsattes utan att hitta en bättre plan.', 'The search was continued and found no better plan.');
    // Only a plan for which no search finished is still short of work.
    const unfinished = continuation.termination === 'grant_exhausted'
      ? t(' Sökningen stannade vid sin arbetsgräns.', ' Search stopped at its work limit.') : '';
    return {text: outcome + unfinished, detail: [outcome + unfinished, firstLine, secondLine].join(' ')};
  }
  const limit = t('Sökningen stannade vid sin arbetsgräns.', 'Search stopped at its work limit.');
  const reason = typeof continuation.detail === 'string' ? continuation.detail : '';
  const why = continuation.outcome === 'failed' || continuation.outcome === 'abandoned'
    ? t(`Fortsättningen slutfördes inte${reason ? ` (${reason})` : ''}; den första planen används.`,
      `The continuation did not complete${reason ? ` (${reason})` : ''}; the first plan is used.`) : '';
  return {text: limit, detail: [limit, why, firstLine].filter(Boolean).join(' ')};
}
