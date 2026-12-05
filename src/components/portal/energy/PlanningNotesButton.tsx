import { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useLanguage } from '@/contexts/LanguageContext';
import { actionablePlanningWarnings, type PlanningWarning } from '../../../../supabase/functions/_shared/planner/planning-warnings';

/**
 * What the planner wants known about this plan, on request beside the
 * accuracy figures rather than in a banner over the page. A room's comfort
 * shortfall is left out when the chart already says it beside that room.
 */
export default function PlanningNotesButton({ warnings, charted, scopeNames }: {
  warnings: readonly PlanningWarning[];
  scopeNames: ReadonlyMap<string, string>;
  /** Rooms whose comfort note the chart's room temperature panel carries. */
  charted: readonly string[];
}) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const notes = actionablePlanningWarnings(warnings)
    .filter(warning => warning.code !== 'ev_usage_history_estimated')
    .filter(warning => !(warning.code === 'comfort_shortfall' && charted.includes(warning.scope)));
  if (!notes.length) return null;
  const error = notes.some(warning => warning.severity === 'error');
  const label = t('Planeringsnoteringar', 'Planning notes');
  return <>
    <Button ref={trigger} variant="ghost" size="sm" className="gap-2 text-xs text-muted-foreground"
      data-testid="planning-notes" onClick={() => setOpen(true)}>
      {label} <span className={`font-semibold tabular-nums ${error ? 'text-red-700 dark:text-red-400' : 'text-yellow-700 dark:text-yellow-400'}`}>{notes.length}</span>
    </Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-md overflow-y-auto" aria-describedby={undefined}
        onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus(); }}>
        <DialogHeader><DialogTitle>{label}</DialogTitle></DialogHeader>
        <ul className="divide-y" data-testid="planning-warnings">
          {notes.map(warning => {
            const peers = typeof warning.evidence?.peers === 'string'
              ? warning.evidence.peers.split(', ').map(key => scopeNames.get(key)).filter(Boolean) : [];
            return <li key={`${warning.scope}:${warning.code}`} className="py-2 text-sm">
              {scopeNames.has(warning.scope) && <p className="font-semibold">{scopeNames.get(warning.scope)}</p>}
              <span className={`font-medium ${warning.severity === 'error' ? 'text-red-700 dark:text-red-400' : ''}`}>{warning.message}</span>{' '}
              <span className="text-muted-foreground">{warning.consequence}</span>
              {peers.length > 0 && <p className="text-muted-foreground">{t('Anslutna rum', 'Connected rooms')}: {peers.join(', ')}</p>}
            </li>;
          })}
        </ul>
      </DialogContent>
    </Dialog>
  </>;
}

// What the plan does for a vacation, and (from the app) which days a day at home is forecast from after one.
const VACATION_CODES = new Set(['vacation_mode', 'vacation_hot_water', 'home_days_forecast']);

/**
 * A vacation the household set, kept discreet: one quiet control in the status
 * row, no count and no warning colour, with what the plan does for it behind
 * it. It is what they asked for, so it is not among the planning notes.
 */
export function VacationNotesButton({ warnings }: { warnings: readonly PlanningWarning[] }) {
  const { t } = useLanguage();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const notes = warnings.filter(warning => VACATION_CODES.has(warning.code));
  if (!notes.length) return null;
  const label = t('Semesterläge', 'Vacation mode');
  return <>
    <Button ref={trigger} variant="ghost" size="sm" className="text-xs text-muted-foreground"
      data-testid="vacation-notes" onClick={() => setOpen(true)}>{label}</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] max-w-md overflow-y-auto" aria-describedby={undefined}
        onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus(); }}>
        <DialogHeader><DialogTitle>{label}</DialogTitle></DialogHeader>
        <ul className="divide-y" data-testid="vacation-notes-list">
          {notes.map(warning => <li key={`${warning.scope}:${warning.code}`} className="py-2 text-sm">
            <span className="font-medium">{warning.message}</span>{' '}
            <span className="text-muted-foreground">{warning.consequence}</span>
          </li>)}
        </ul>
      </DialogContent>
    </Dialog>
  </>;
}
