import { useState } from 'react';
import { Bar, CartesianGrid, ComposedChart, Line, ReferenceLine, Tooltip, XAxis, YAxis } from 'recharts';
import { ChartContainer } from '@/components/ui/chart';
import { useLanguage } from '@/contexts/LanguageContext';
import { CHART_COLOURS, DEVICE_COLOURS } from '@/lib/energy-shift/chart-palette';
import { roomKeyLabel, type RoomRestView } from '@/lib/energy-shift/room-rest-view';
import { RoomChartKey } from './RoomChartKey';

const FOREGROUND = 'hsl(var(--foreground))';
const ACCENT = 'hsl(var(--primary))';

export function RoomHeatBreakdown({ check, peers, roomNames, span, ticks }: {
  check: NonNullable<RoomRestView['check']>; peers: string[]; roomNames: Record<string, string>;
  span: [number, number]; ticks: number[];
}) {
  const { t, language } = useLanguage();
  const [selectedHour, setSelectedHour] = useState<number | null>(null);
  const number = (value: number) => value.toLocaleString(language, { maximumFractionDigits: 2, signDisplay: 'exceptZero' });
  const date = (hour: number) => new Date(hour * 3_600_000).toLocaleDateString(language, { day: 'numeric', month: 'short' });
  const parts = [
    { key: 'heater_c', label: t('Värmaren', 'Heater'), colour: CHART_COLOURS.red },
    ...peers.map((key, j) => ({ key: `peer_${j}`, label: roomNames[key] ?? roomKeyLabel(key), colour: DEVICE_COLOURS[(j + 4) % DEVICE_COLOURS.length] })),
    { key: 'outdoor_c', label: t('Utomhus', 'Outdoors'), colour: CHART_COLOURS.grid },
    { key: 'solar_c', label: t('Solinstrålning', 'Sunlight'), colour: CHART_COLOURS.solar },
    { key: 'background_c', label: t('Övrig omgivning', 'Other surroundings'), colour: CHART_COLOURS.base },
  ];
  const data = check.daily.map(day => {
    const balance = check.breakdown.find(row => row.hour === day.hour);
    return { x: day.hour + 12, hour: day.hour, hours: balance?.hours ?? 0,
      heater_c: balance?.heater_c ?? null, outdoor_c: balance?.outdoor_c ?? null,
      solar_c: balance?.solar_c ?? null, background_c: balance?.background_c ?? null,
      ...Object.fromEntries(peers.map((_, j) => [`peer_${j}`, balance ? balance.peers_c[j] : null])),
      measured: balance?.measured_c ?? null, modeled: balance?.modeled_c ?? null };
  });
  const selected = data.find(row => row.hour === selectedHour) ?? data[data.length - 1];
  const measuredLabel = t('Uppmätt temperaturändring', 'Measured temperature change');
  const modeledLabel = t('Modellens summa', 'Modeled total');
  const title = t('Vad värmde eller kylde rummet — uppskattning', 'What warmed or cooled the room — estimate');
  return <section className="space-y-2" aria-label={title}>
    <h4 className="font-medium">{title}</h4>
    <p className="text-xs text-muted-foreground">{t('Över noll värmer, under noll kyler. Delarna summeras till modellens temperaturändring i prognosen ovan. Uppmätt ändring gäller samma timmar.',
      'Above zero warms; below zero cools. The parts add up to the temperature change in the forecast above. The measured change covers the same hours.')}</p>
    <ChartContainer className="h-72 w-full min-w-0" config={{}} role="img" aria-label={title}>
      <ComposedChart data={data} stackOffset="sign" margin={{ top: 10, right: 16, left: 0, bottom: 4 }}>
        <CartesianGrid className="stroke-border" vertical={false} />
        <XAxis dataKey="x" type="number" domain={span} ticks={ticks} tickFormatter={date} />
        <YAxis width={64} tickFormatter={value => value.toLocaleString(language, { maximumFractionDigits: 1 })}
          label={{ value: '°C', angle: -90, position: 'insideLeft', offset: 12, fontSize: 12 }} />
        <ReferenceLine y={0} stroke="hsl(var(--muted-foreground))" />
        <Tooltip labelFormatter={value => date(Number(value))} formatter={(value: number, label: string) => [`${number(value)} °C`, label]}
          contentStyle={{ background: 'hsl(var(--popover))', color: 'hsl(var(--popover-foreground))', borderColor: 'hsl(var(--border))', borderRadius: 6 }} />
        {parts.map(part => <Bar key={part.key} dataKey={part.key} name={part.label} stackId="contributions" fill={part.colour} isAnimationActive={false} />)}
        <Line dataKey="modeled" name={modeledLabel} stroke={ACCENT} strokeDasharray="5 3" strokeWidth={2}
          dot={{ r: 4, fill: 'hsl(var(--background))' }} connectNulls={false} isAnimationActive={false} />
        <Line dataKey="measured" name={measuredLabel} stroke={FOREGROUND} strokeWidth={2}
          dot={{ r: 3, fill: FOREGROUND }} connectNulls={false} isAnimationActive={false} />
      </ComposedChart>
    </ChartContainer>
    <RoomChartKey items={[...parts.map(part => ({ ...part, marker: 'circle' as const })),
      { colour: ACCENT, label: modeledLabel, marker: 'line', dashed: true }, { colour: FOREGROUND, label: measuredLabel, marker: 'line' }]} />
    <details className="text-xs">
      <summary className="cursor-pointer py-2">{t('Visa dygnets värden och täckning', 'Show daily values and coverage')}</summary>
      <label className="flex flex-wrap items-center gap-2 py-2">{t('Period', 'Period')}
        <select className="min-h-11 rounded-md border bg-background px-2" value={selected?.hour ?? ''} onChange={event => setSelectedHour(Number(event.target.value))}>
          {data.map(row => <option key={row.hour} value={row.hour}>{date(row.x)}</option>)}
        </select>
      </label>
      {selected && selected.modeled !== null && selected.measured !== null ? <>
        <p className="text-muted-foreground">{t(`${selected.hours} timmars prognos och mätningar. En ofullständig period räknas inte upp till ett helt dygn.`,
          `${selected.hours} hours of forecast and measurements. A partial period is not scaled to a full day.`)}</p>
        <table className="w-full text-left tabular-nums"><tbody>
          {[...parts.map(part => ({ label: part.label, value: selected[part.key as keyof typeof selected] as number })),
            { label: modeledLabel, value: selected.modeled }, { label: measuredLabel, value: selected.measured },
            { label: t('Uppmätt minus modellen', 'Measured minus modeled'), value: selected.measured - selected.modeled }].map(row =>
            <tr key={row.label} className="border-b"><th scope="row" className="py-2 font-normal">{row.label}</th><td className="text-right">{number(row.value)} °C</td></tr>)}
        </tbody></table>
      </> : <p>{t('Ingen jämförbar prognos och temperaturmätning för perioden. Saknade värden visas inte som noll.',
        'No matching forecast and temperature measurements for this period. Missing values are not shown as zero.')}</p>}
    </details>
  </section>;
}
