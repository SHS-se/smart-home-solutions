import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CartesianGrid, ComposedChart, Line, ReferenceLine, Scatter, XAxis, YAxis } from 'recharts';
import { ChartContainer } from '@/components/ui/chart';
import { useLanguage } from '@/contexts/LanguageContext';
import { supabase } from '@/integrations/supabase/client';
import { readRoomRestView, steppedDomain, type RoomRestView } from '@/lib/energy-shift/room-rest-view';

const ACCENT = 'hsl(var(--primary))';
const MUTED = 'hsl(var(--muted-foreground))';

interface Point { x: number; y: number }
interface Series { points: Point[]; open?: boolean }

/** Measured points with the model's line. The browser fits nothing. */
function PointsChart({ label, xLabel, yLabel, series, line, xStep, yStep, zero = false }: {
  label: string; xLabel: string; yLabel: string; series: Series[]; line: Point[] | null; xStep: number; yStep: number; zero?: boolean;
}) {
  const { language } = useLanguage();
  const format = (value: number) => value.toLocaleString(language, { maximumFractionDigits: 2 });
  const all = [...series.flatMap(group => group.points), ...(line ?? [])];
  const xDomain = steppedDomain(all.map(point => point.x), xStep), yDomain = steppedDomain(all.map(point => point.y), yStep);
  return <ChartContainer className="h-64 w-full min-w-0" config={{}} role="img" aria-label={label}>
    <ComposedChart margin={{ top: 10, right: 16, left: 0, bottom: 18 }}>
      <CartesianGrid className="stroke-border" />
      <XAxis dataKey="x" type="number" domain={xDomain} tickCount={8} tickFormatter={format}
        label={{ value: xLabel, position: 'insideBottom', offset: -10, fontSize: 12 }} />
      <YAxis dataKey="y" type="number" width={56} domain={yDomain} tickFormatter={format}
        label={{ value: yLabel, angle: -90, position: 'insideLeft', offset: 12, fontSize: 12 }} />
      {zero && <ReferenceLine y={0} stroke={MUTED} />}
      {zero && <ReferenceLine x={0} stroke={MUTED} />}
      {line && <Line data={line} dataKey="y" type="linear" stroke={ACCENT} strokeWidth={2.5} dot={false} isAnimationActive={false} />}
      {series.map((group, index) => <Scatter key={index} data={group.points} dataKey="y" isAnimationActive={false}
        shape={(props: { cx?: number; cy?: number }) => props.cx === undefined || props.cy === undefined ? <g />
          : <circle cx={props.cx} cy={props.cy} r={4} stroke={ACCENT} strokeWidth={1.5} fill={group.open ? 'hsl(var(--background))' : ACCENT} fillOpacity={group.open ? 1 : 0.75} />} />)}
    </ComposedChart>
  </ChartContainer>;
}

function Figure({ title, children }: { title: string; children: ReactNode }) {
  return <div className="rounded-md border p-3">
    <div className="text-xs text-muted-foreground">{title}</div>
    {children}
  </div>;
}

function Graph({ title, note, empty, children }: { title: string; note: string; empty: string | null; children: ReactNode }) {
  return <div className="space-y-1">
    <h4 className="font-medium">{title}</h4>
    <p className="text-xs text-muted-foreground">{note}</p>
    {empty ? <p className="text-xs text-muted-foreground">{empty}</p> : children}
  </div>;
}

function RestBody({ view, roomNames }: { view: RoomRestView; roomNames: Record<string, string> }) {
  const { t, language } = useLanguage();
  const number = (value: number, digits = 1) => value.toLocaleString(language, { maximumFractionDigits: digits });
  const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString(language, { day: 'numeric', month: 'short' }) : '';
  const name = (key: string) => roomNames[key] ?? key;
  const period = <p className="text-xs text-muted-foreground">
    {t(`Mätt ${day(view.from_at)}–${day(view.to_at)}: ${view.hours.usable} användbara timmar av ${view.hours.total}.`,
      `Measured ${day(view.from_at)}–${day(view.to_at)}: ${view.hours.usable} usable hours of ${view.hours.total}.`)}
  </p>;
  const model = view.model, numbers = view.numbers;
  if (!model || !numbers) return <>
    {period}
    <p role="status" className="text-muted-foreground">{t('För få användbara timmar för att beskriva rummet ännu.', 'Too few usable hours to describe this room yet.')}</p>
  </>;
  const heater = model.heater, latest = view.latest;
  const off = view.days.filter(point => point.kind === 'off'), heated = view.days.filter(point => point.kind === 'heated');
  const returnLine = view.returns.length ? [view.returns[0], view.returns[view.returns.length - 1]]
    .map(bin => ({ x: bin.above_rest_c, y: -model.return_per_h * bin.above_rest_c })) : null;
  const rises = view.runs.flatMap(run => [run.expected_rise_c, run.measured_rise_c]);
  const diagonal = rises.length ? [Math.min(...rises), Math.max(...rises)].map(value => ({ x: value, y: value })) : null;
  return <>
    {period}
    <div className="grid gap-3 md:grid-cols-3">
      <Figure title={t('Vilotemperatur just nu', 'Resting temperature now')}>
        {latest && latest.rest_c !== null ? <>
          <div className="text-2xl font-semibold" data-testid="room-rest-now">{number(latest.rest_c)} °C</div>
          <p className="text-xs text-muted-foreground">
            {t(`Dit rummet går med värmaren av, vid ${number(latest.outdoor_c)} °C ute`, `Where the room settles with its heater off, at ${number(latest.outdoor_c)} °C outdoors`)}
            {view.peers.map((key, index) => `, ${name(key)} ${number(latest.peer_c[index])} °C`).join('')}.
            {' '}{t(`Rummet är ${number(latest.room_c)} °C.`, `The room is at ${number(latest.room_c)} °C.`)}
            {' '}{t('Uppvärmning behövs bara över vilotemperaturen.', 'Heating is needed only above the resting temperature.')}
          </p>
        </> : <p className="text-xs text-muted-foreground">{t('Rummet visar ingen mätbar återgång, så det finns ingen vilotemperatur.', 'The room shows no measurable return, so it has no resting temperature.')}</p>}
      </Figure>
      <Figure title={t('Återgångstid', 'Return time')}>
        {numbers.return_half_life_h !== null ? <>
          <div className="text-2xl font-semibold">{number(numbers.return_half_life_h)} h</div>
          <p className="text-xs text-muted-foreground">{t('Halva avståndet till vilotemperaturen försvinner på den här tiden, åt båda håll.', 'Half of any gap to the resting temperature closes in this time, in either direction.')}</p>
        </> : <p className="text-xs text-muted-foreground">{t('Ingen mätbar återgång.', 'No measurable return.')}</p>}
      </Figure>
      <Figure title={t('Värmarens lyft', 'Heater lift')}>
        {heater && numbers.heater_c_per_kwh !== null ? <>
          <div className="text-2xl font-semibold">{number(numbers.heater_c_per_kwh, 2)} {t('°C per kWh', '°C per kWh')}</div>
          <p className="text-xs text-muted-foreground">
            {t(`${Math.round(heater.measured_share * 100)} % mätt, från ${heater.heated_hours} värmda timmar (${number(heater.measured_kwh)} kWh). Resten är startvärdet ${number(heater.default_c_per_kwh, 2)} °C per kWh.`,
              `${Math.round(heater.measured_share * 100)}% measured, from ${heater.heated_hours} heated hours (${number(heater.measured_kwh)} kWh). The rest is the starting value of ${number(heater.default_c_per_kwh, 2)} °C per kWh.`)}
            {numbers.steady_lift_c_per_kw !== null && numbers.full_power_lift_c !== null && <>{' '}
              {t(`Hållen kontinuerligt ger varje kW ${number(numbers.steady_lift_c_per_kw)} °C över vila; full effekt (${number(heater.rated_kw, 2)} kW) ger ${number(numbers.full_power_lift_c)} °C.`,
                `Held continuously, each kW keeps the room ${number(numbers.steady_lift_c_per_kw)} °C above rest; full power (${number(heater.rated_kw, 2)} kW) gives ${number(numbers.full_power_lift_c)} °C.`)}</>}
            {heater.lag_h > 0 && <>{' '}{t(`Värmen når rummet över cirka ${number(heater.lag_h)} h.`, `The heat reaches the room over about ${number(heater.lag_h)} h.`)}</>}
          </p>
        </> : <p className="text-xs text-muted-foreground">{t('Ingen värmare med känd elförbrukning i det här rummet.', 'No heater with known electricity in this room.')}</p>}
      </Figure>
    </div>
    {(view.peers.length > 0 || view.omitted_peers.length > 0) && <p className="text-xs text-muted-foreground">
      {view.peers.length > 0 && t(`Anslutna rum i modellen: ${view.peers.map(name).join(', ')}.`, `Connected rooms in the model: ${view.peers.map(name).join(', ')}.`)}
      {view.omitted_peers.length > 0 && <>{' '}{t(`Utelämnade eftersom termometern mest saknas: ${view.omitted_peers.map(name).join(', ')}.`, `Left out because their thermometer is mostly missing: ${view.omitted_peers.map(name).join(', ')}.`)}</>}
    </p>}
    <Graph title={t('Dit rummet går', 'Where the room settles')}
      note={t('En punkt per dygn mot dygnets utetemperatur. Fylld: värmaren av hela dygnet, direkt mätt. Öppen: värmt dygn där modellen har dragit bort värmarens del. Linjen är modellens vilotemperatur med anslutna rum vid sin vanliga temperatur.',
        'One point per day against that day\'s outdoor temperature. Filled: heater off all day, measured directly. Open: a heated day with the heater\'s share removed by the model. The line is the model\'s resting temperature with connected rooms at their usual temperature.')}
      empty={view.days.length ? null : t('Inga hela dygn med alla mätvärden i perioden.', 'No complete days with every reading in this period.')}>
      <PointsChart label={t('Vilotemperatur mot utetemperatur', 'Resting temperature against outdoor temperature')}
        xLabel={t('Ute (°C)', 'Outdoors (°C)')} yLabel="°C" xStep={2} yStep={1}
        series={[{ points: off.map(point => ({ x: point.outdoor_c, y: point.rest_c })) }, { points: heated.map(point => ({ x: point.outdoor_c, y: point.rest_c })), open: true }]}
        line={view.rest_line ? view.rest_line.points.map(point => ({ x: point.outdoor_c, y: point.rest_c })) : null} />
    </Graph>
    <Graph title={t('Hur fort det går tillbaka', 'How fast it returns')}
      note={t('Timmar med värmaren av, grupperade efter hur långt rummet var från vila. Över vila svalnar det, under vila värms det. Linjen är modellens återgångstakt; den går genom noll eftersom ett rum i vila inte ändras.',
        'Heater-off hours grouped by how far the room was from rest. Above rest it cools, below rest it warms. The line is the model\'s return rate; it passes through zero because a room at rest does not change.')}
      empty={view.returns.length ? null : t('Inga timmar med värmaren av i perioden.', 'No heater-off hours in this period.')}>
      <PointsChart label={t('Temperaturändring mot avstånd från vila', 'Temperature change against distance from rest')}
        xLabel={t('°C över vila', '°C above rest')} yLabel={t('°C/h', '°C/h')} xStep={1} yStep={0.2} zero
        series={[{ points: view.returns.map(bin => ({ x: bin.above_rest_c, y: bin.change_c_per_h })) }]} line={returnLine} />
    </Graph>
    <Graph title={t('Vad värmaren tillför', 'What the heater adds')}
      note={t('Varje värmekörning: uppmätt temperaturändring mot modellens svar för samma el och omgivning. Punkter på linjen är körningar som modellen förklarar.',
        'Each heating run: the measured temperature change against the model\'s answer for the same electricity and surroundings. Points on the line are runs the model explains.')}
      empty={view.runs.length ? null : t('Inga uppmätta värmekörningar i perioden.', 'No measured heating runs in this period.')}>
      <PointsChart label={t('Uppmätt mot modellerad temperaturändring per körning', 'Measured against modelled temperature change per run')}
        xLabel={t('Modellen (°C)', 'Model (°C)')} yLabel={t('Uppmätt (°C)', 'Measured (°C)')} xStep={0.5} yStep={0.5} zero
        series={[{ points: view.runs.map(run => ({ x: run.expected_rise_c, y: run.measured_rise_c })) }]} line={diagonal} />
    </Graph>
    <div className="space-y-1">
      <h4 className="font-medium">{t('Prognoskontroll', 'Forecast check')}</h4>
      <p className="text-xs text-muted-foreground" data-testid="room-rest-backtest">
        {view.backtest ? t(`Modellen anpassades utan periodens sista fjärdedel och fick sedan förutsäga den ${view.backtest.horizon_h} timmar framåt, ${view.backtest.forecasts} gånger, med den el och omgivning som faktiskt blev. Medelfel ${number(view.backtest.model_error_c, 2)} °C. Att anta oförändrad temperatur hade gett ${number(view.backtest.unchanged_error_c, 2)} °C.`,
          `The model was fitted without the last quarter of this period, then asked to forecast it ${view.backtest.horizon_h} hours ahead, ${view.backtest.forecasts} times, with the electricity and surroundings that actually occurred. Average error ${number(view.backtest.model_error_c, 2)} °C. Assuming no change would have been ${number(view.backtest.unchanged_error_c, 2)} °C off.`)
          : t('För lite sammanhängande historik för en prognoskontroll.', 'Too little continuous history for a forecast check.')}
      </p>
    </div>
  </>;
}

/** The room's resting-temperature model with its measured evidence. */
export default function RoomRestModel({ homeId, roomId, roomNames = {} }: { homeId: string; roomId: string; roomNames?: Record<string, string> }) {
  const { t } = useLanguage();
  const query = useQuery({
    queryKey: ['room-rest-model', homeId, roomId],
    queryFn: async ({ signal }) => {
      const { data, error } = await supabase.functions.invoke('energy-room-diagnostics', {
        body: { home_id: homeId, room_key: roomId, view: 'rest' }, signal,
      });
      if (error) throw error;
      return readRoomRestView(data);
    },
  });
  return <section aria-label={t('Rummets vilomodell', 'Room resting model')} className="min-w-0 space-y-3 rounded-md border p-4 text-sm">
    <div>
      <h3 className="font-semibold">{t('Så beter sig rummet', 'How this room behaves')}</h3>
      <p className="text-xs text-muted-foreground">{t('Ny modell under utvärdering. Den används inte för planering ännu.', 'New model under evaluation. It is not used for planning yet.')}</p>
    </div>
    {query.data ? <RestBody view={query.data} roomNames={roomNames} />
      : <p role={query.isError ? 'alert' : 'status'} className="text-muted-foreground">
        {query.isPending ? t('Läser rummets historik…', 'Reading the room\'s history…')
          : t('Vilomodellen är inte tillgänglig för det här rummet just nu.', 'The resting model is not available for this room right now.')}
      </p>}
  </section>;
}
