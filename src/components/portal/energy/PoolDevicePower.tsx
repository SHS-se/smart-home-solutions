import { useQuery } from '@tanstack/react-query';
import type { SupabaseClient } from '@supabase/supabase-js';
import { useLanguage } from '@/contexts/LanguageContext';
import { supabase } from '@/integrations/supabase/client';
import type { PortalOptimisationPlan } from '@/lib/energy-shift/contracts';
import { poolElectricalDemand } from '../../../../supabase/functions/_shared/planner/models/pool/electrical';
import { drawObservedDay, resolvePoolOperatingDraw } from '../../../../supabase/functions/_shared/planner/models/pool/operating-draw';
import { poolHeaters } from '../../../../supabase/functions/_shared/planner/pool-devices';
import { useHomeTimeZone } from './HomeTimeZoneContext';

type PoolMember = PortalOptimisationPlan['device_models'][number];

/**
 * A pool device's two electrical figures, never one doing both jobs: the draw
 * the plan expects while it runs, and the most the plan reserves for it.
 *
 * The expected draw is not read from the plan. It is worked out here by the
 * same functions admission and the planner use, from the stored operating
 * points and the settings the plan's devices reported, so the figure shown is
 * the figure planned with.
 */
export default function PoolDevicePower({ homeId, deviceKey, members, historyQuarters }: {
  homeId: string;
  deviceKey: string;
  /** The pool's devices as the plan captured them: settings and bounds. */
  members: PoolMember[];
  historyQuarters: number;
}) {
  const { t, language } = useLanguage();
  const timeZone = useHomeTimeZone();
  const learned = useQuery({
    queryKey: ['pool-operating-points', homeId],
    queryFn: async () => {
      // The pool model is not in the generated types.
      const { data, error } = await (supabase as unknown as SupabaseClient).from('energy_optimisation_pool_model')
        .select('operating_points').eq('home_id', homeId).maybeSingle();
      if (error) throw error;
      return (data as { operating_points?: unknown } | null)?.operating_points ?? null;
    },
  });
  const locale = language === 'sv' ? 'sv-SE' : 'en-GB';
  const kw = (watts: number) => `${(watts / 1_000).toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} kW`;
  const hours = (value: number) => `${value.toLocaleString(locale, { maximumFractionDigits: 1 })} h`;
  const device = members.find(member => member.key === deviceKey);
  const bound = device?.active_power_w ?? null;
  const reserved = <div>
    <dt className="text-muted-foreground">{t('Reserverad maxeffekt', 'Reserved maximum')}</dt>
    <dd>{bound == null ? '—' : kw(bound)}</dd>
    <dd className="text-xs text-muted-foreground">{t(
      'Den högsta effekt som registrerats för enheten. Planen håller så mycket utrymme under importgränsen när den körs.',
      'The greatest draw recorded for the device. The plan keeps this much room under the import limit while it runs.')}</dd>
  </div>;
  const history = <div>
    <dt className="text-muted-foreground">{t('Historik', 'History')}</dt>
    <dd>{historyQuarters > 0 ? `${historyQuarters} × 15 min` : t('Samlas in', 'Collecting')}</dd>
  </div>;
  const label = t('Förväntad effekt', 'Expected draw');
  if (learned.isPending || learned.isError) return <dl className="grid gap-4 rounded-md border p-4 text-sm sm:grid-cols-2">
    <div><dt className="text-muted-foreground">{label}</dt>
      {learned.isPending ? <dd className="text-muted-foreground">{t('Laddar…', 'Loading…')}</dd>
        : <dd className="text-destructive" role="alert">{t('Kunde inte läsa den uppmätta effekten.', 'Could not load the measured draw.')}</dd>}
    </div>
    {reserved}{history}
  </dl>;

  const draw = resolvePoolOperatingDraw(learned.data, members, poolHeaters(members).map(member => member.key));
  const expected = poolElectricalDemand({ device_models: members, pool_model: { operating_draw: draw } }).member_w[deviceKey];
  const measured = draw !== null && typeof draw.member_w[deviceKey] === 'number';
  const setting = draw?.settings[deviceKey];
  const lastRun = draw ? drawObservedDay(draw.last_observed_at, timeZone, locale) : null;
  const firstRun = draw?.first_observed_at ? drawObservedDay(draw.first_observed_at, timeZone, locale) : null;
  return <dl className="grid gap-4 rounded-md border p-4 text-sm sm:grid-cols-2">
    <div>
      <dt className="text-muted-foreground">{label}</dt>
      <dd>{typeof expected === 'number' && expected > 0 ? kw(expected) : '—'}</dd>
      {measured && draw ? <>
        <dd className="text-xs text-muted-foreground">
          {draw.figure === 'recent'
            ? t(`Median av ${hours(draw.steady_hours)} stadig drift de senaste ${draw.window_days ?? 14} dagarna`,
              `Median of ${hours(draw.steady_hours)} of steady running in the last ${draw.window_days ?? 14} days`)
            : t(`Medelvärde av ${hours(draw.steady_hours)} stadig drift${firstRun ? `, ${firstRun} – ${lastRun}` : ''}`,
              `Mean of ${hours(draw.steady_hours)} of steady running${firstRun ? `, ${firstRun} – ${lastRun}` : ''}`)}
          {typeof setting === 'number' && ` · ${t(`inställning ${setting}`, `setting ${setting}`)}`}
          {' · '}{t(`kördes senast ${lastRun}`, `last run ${lastRun}`)}
        </dd>
        {draw.basis !== 'reported_settings' && <dd className="text-xs text-muted-foreground">
          {draw.basis === 'last_observed'
            ? t('En effektinställning kunde inte läsas. Planen använder de inställningar som senast observerades.',
              'A power setting could not be read. The plan uses the settings most recently observed.')
            : t('De nuvarande inställningarna har inte mätts än. Planen använder de inställningar som kördes senast. En högre inställning drar mer än planerat tills den har körts och mätts.',
              'The present settings have not been measured yet. The plan uses the settings that ran most recently. A higher setting draws more than planned until it has run and been measured.')}
          {draw.capped?.includes(deviceKey) && ` ${t('Sänkt till den reserverade maxeffekten.', 'Lowered to the reserved maximum.')}`}
        </dd>}
      </> : <dd className="text-xs text-muted-foreground">{t(
        'Ingen effekt har mätts för enheten än. Planen använder den reserverade maxeffekten tills den har körts och mätts.',
        'No draw has been measured for the device yet. The plan uses the reserved maximum until it has run and been measured.')}</dd>}
    </div>
    {reserved}{history}
  </dl>;
}
