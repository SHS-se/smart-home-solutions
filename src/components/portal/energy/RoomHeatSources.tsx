import { useId, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useLanguage } from '@/contexts/LanguageContext';
import { cn } from '@/lib/utils';
import { CHART_COLOURS } from '@/lib/energy-shift/chart-palette';
import { heatSources, type HeatSources } from '@/lib/energy-shift/room-model-chart';
import type { RoomRestView } from '@/lib/energy-shift/room-rest-view';
import { hatchBackground } from './charts/palette';

/** Rooms with a row of their own; the rest share one that opens. */
const OWN_ROWS = 3;
const SEEN_C = 0.05;

/** What warmed and cooled the room, as one bar each: on an average day, or on the day picked in the chart above. */
export function RoomHeatSources({ view, day, onDay, dayLabel, pickedHour, name }: {
  view: RoomRestView; /** The shown day's first hour, or null for an average day. */ day: number | null; onDay: (hour: number | null) => void;
  dayLabel: string; pickedHour: number; name: (key: string) => string;
}) {
  const { t, language } = useLanguage();
  const [open, setOpen] = useState(false), more = useId();
  const title = t('Vad värmde eller kylde rummet', 'What warmed or cooled the room');
  const parts = heatSources(view, day);
  const signed = (value: number) => (Math.abs(value) < SEEN_C ? 0 : value).toLocaleString(language, { minimumFractionDigits: 1, maximumFractionDigits: 1, signDisplay: 'exceptZero' });
  const seen = (parts?.rooms ?? []).filter(room => Math.abs(room.c) >= SEEN_C), first = seen.length > OWN_ROWS + 1 ? seen.slice(0, OWN_ROWS) : seen, rest = seen.slice(first.length);
  const restC = rest.reduce((sum, room) => sum + room.c, 0);
  // Single days share one scale, so that a bar's length means the same when the day changes. An average day has its own: its parts are much smaller than a cold day's.
  const every = (day === null ? [parts] : (view.check?.breakdown ?? []).map(row => heatSources(view, row.hour))).filter((row): row is HeatSources => row !== null);
  const all = every.flatMap(row => [row.heater_c, row.sun_c, row.unexplained_c, row.outdoor_c, ...row.rooms.map(room => room.c)]);
  const low = Math.min(0, ...all), high = Math.max(0, ...all), span = high - low || 1, zero = -low / span * 100;
  const row = (key: string, label: string, value: number, kind: 'room' | 'more' | 'unexplained' | 'other' = 'other') => {
    const size = Math.abs(value) / span * 100;
    return <div key={key} role="row" className={cn('grid grid-cols-[minmax(0,9.25rem)_minmax(0,1fr)_3rem] items-center gap-2', kind === 'more' ? 'min-h-7 text-xs text-muted-foreground' : 'min-h-8')} data-source={key}>
      <div role="rowheader" className={cn('min-w-0 truncate', kind === 'more' && 'pl-4', kind === 'unexplained' && 'font-medium')} title={label}>{label}</div>
      <div role="presentation" className={cn('relative', kind === 'more' ? 'h-2' : 'h-3.5')}>
        <span className="absolute -inset-y-2.5 w-px bg-border" style={{ left: `${zero}%` }} />
        <span className="absolute inset-y-0 rounded-sm" style={{ left: `${value < 0 ? zero - size : zero}%`, width: `${size}%`,
          background: kind === 'unexplained' ? hatchBackground(CHART_COLOURS.base) : value < 0 ? CHART_COLOURS.grid : CHART_COLOURS.solar }} />
      </div>
      <div role="cell" className="text-right tabular-nums">{signed(value)}</div>
    </div>;
  };
  return <section className="space-y-2" aria-label={title}>
    <h4 className="text-base font-semibold">{title}</h4>
    <div className="inline-flex rounded-lg bg-muted p-1" role="group" aria-label={t('Period', 'Period')}>
      {([[t('Ett medeldygn', 'An average day'), day === null, () => onDay(null)], [dayLabel, day !== null, () => onDay(pickedHour)]] as const).map(([label, on, pick], index) =>
        <button key={index} type="button" aria-pressed={on} onClick={pick}
          className={cn('min-h-9 rounded-md px-3 text-sm', on ? 'bg-background font-medium shadow-sm' : 'text-muted-foreground')}>{label}</button>)}
    </div>
    {!parts ? <p className="py-2 text-sm text-muted-foreground">{t('Ingen prognos med mätningar att jämföra med för de här timmarna. Saknade värden visas inte som noll.',
      'No forecast with measurements to compare for these hours. Missing values are not shown as zero.')}</p> : <>
      <div role="table" aria-label={title} className="text-sm">
        {first.map(room => row(room.key, name(room.key), room.c, 'room'))}
        {rest.length > 0 && <>
          <div role="row" className="grid grid-cols-[minmax(0,9.25rem)_minmax(0,1fr)_3rem] items-center gap-2">
            <div role="rowheader"><button type="button" aria-expanded={open} aria-controls={more} onClick={() => setOpen(value => !value)}
              className="inline-flex min-h-11 items-center gap-1 font-medium text-primary">{t(`${rest.length} rum till`, `${rest.length} more rooms`)}<ChevronDown className={cn('h-4 w-4', open && 'rotate-180')} /></button></div>
            <div className="relative h-3.5"><span className="absolute -inset-y-3.5 w-px bg-border" style={{ left: `${zero}%` }} />
              <span className="absolute inset-y-0 rounded-sm" style={{ left: `${restC < 0 ? zero - Math.abs(restC) / span * 100 : zero}%`, width: `${Math.abs(restC) / span * 100}%`, background: restC < 0 ? CHART_COLOURS.grid : CHART_COLOURS.solar }} /></div>
            <div role="cell" className="text-right tabular-nums">{signed(restC)}</div>
          </div>
          <div id={more} role="rowgroup">{open && rest.map(room => row(room.key, name(room.key), room.c, 'more'))}</div>
        </>}
        {view.model?.heater && row('heater', t('Rummets värmare', 'The room\'s heater'), parts.heater_c)}
        {view.numbers?.sun_c_per_h !== null && view.numbers?.sun_c_per_h !== undefined && row('sun', t('Solen', 'The sun'), parts.sun_c)}
        {row('unexplained', t('Oförklarat', 'Unexplained'), parts.unexplained_c, 'unexplained')}
        {row('outdoor', t('Utomhus', 'Outdoors'), parts.outdoor_c)}
      </div>
      <p className="text-xs text-muted-foreground" data-testid="room-heat-total">
        {t(`°C över ${parts.hours.toLocaleString(language, { maximumFractionDigits: 0 })} timmar. Höger värmer, vänster kyler. Summa ${signed(parts.modeled_c)}, uppmätt ${signed(parts.measured_c)}.`,
          `°C over ${parts.hours.toLocaleString(language, { maximumFractionDigits: 0 })} hours. Right warms, left cools. Total ${signed(parts.modeled_c)}, measured ${signed(parts.measured_c)}.`)}
      </p>
    </>}
  </section>;
}
