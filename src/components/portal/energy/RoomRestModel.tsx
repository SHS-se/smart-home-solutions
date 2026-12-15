import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Bar, CartesianGrid, ComposedChart, ReferenceLine, XAxis, YAxis } from 'recharts';
import { ChartContainer } from '@/components/ui/chart';
import { useLanguage } from '@/contexts/LanguageContext';
import { supabase } from '@/integrations/supabase/client';
import { cn } from '@/lib/utils';
import { alignedForecast, scoreForecasts, type ModelScore } from '@/lib/energy-shift/room-model-chart';
import { catchUpRoomRestHistory, midnightTicks, readAllRoomsView, readRoomRestView, roomKeyLabel, type RoomRestView } from '@/lib/energy-shift/room-rest-view';
import { useHomeTimeZone } from './HomeTimeZoneContext';
import HouseRestModel from './HouseRestModel';
import { ModelFold } from './ModelFold';
import { RoomChartKey as Key } from './RoomChartKey';
import { RoomHeatSources } from './RoomHeatSources';
import { RoomModelChart } from './RoomModelChart';

const ACCENT = 'hsl(var(--primary))';
const MUTED = 'hsl(var(--muted-foreground))';
const MEASURED = 'hsl(var(--foreground))';
/** The model plans use, and the one on trial beside it. */
const CURRENT = '#c2571f';
const TRIAL = ACCENT;
const HOUR_MS = 3_600_000;

type Which = 'current' | 'trial';
type Trial = { view: RoomRestView | null; state: 'waiting' | 'failed' | 'none' | 'ready' };

function Figure({ title, value, children }: { title: string; value: string | null; children?: ReactNode }) {
  return <div className="min-w-0 border-b py-3 pr-3 even:border-l even:pl-4 even:pr-0">
    <div className="text-xs text-muted-foreground">{title}</div>
    {value && <div className="text-lg font-semibold leading-snug">{value}</div>}
    {children && <p className="text-xs text-muted-foreground">{children}</p>}
  </div>;
}

/** The room as it is now, by one model: four boxes at most (owner, 4 December 2026). */
function RightNow({ view }: { view: RoomRestView }) {
  const { t, language } = useLanguage();
  const { model, numbers, now } = view;
  if (!model || !numbers || !now) return null;
  const heater = model.heater, change = now.heater_off_change_c_per_h, steady = Math.abs(change) < 0.005;
  // Beyond a few days the readings do not show where the room settles; say so instead of extrapolating.
  const settles = now.rest_c !== null && numbers.return_half_life_h !== null && numbers.return_half_life_h <= 72;
  // Null or absent: the sun is not modelled for this room. Zero: modelled, and the room shows no warming from it.
  const sun = numbers.sun_c_per_h ?? null, sunNow = now.sun_c_per_h ?? null, byOutdoor = numbers.heater_by_outdoor ?? null;
  // Rounded for reading at a glance: whole degrees, and a rate to one significant figure below 1 (0.42 → 0.4, 0.04 stays 0.04).
  const number = (value: number, digits = 1) => value.toLocaleString(language, { maximumFractionDigits: digits });
  const degrees = (value: number) => number(Math.round(value) || 0, 0), kwh = (value: number) => number(value, value < 10 ? 1 : 0);
  const rate = (value: number) => value.toLocaleString(language, value >= 1 ? { maximumFractionDigits: 1 } : { maximumSignificantDigits: 1 });
  const learning = heater !== null && heater.measured_share < 0.5;
  const title = t('Just nu', 'Right now');
  return <section aria-label={title}>
    <h4 className="text-base font-semibold">{title}</h4>
    <div className="mt-1 grid grid-cols-2 border-t">
      <Figure title={t('Värmaren av', 'Heater off')}
        value={steady ? t('Håller sig stilla', 'Holds steady')
          : change < 0 ? t(`Svalnar ${rate(-change)} °C per timme`, `Cools ${rate(-change)} °C per hour`)
            : t(`Värms ${rate(change)} °C per timme`, `Warms ${rate(change)} °C per hour`)}>
        <span data-testid="room-rest-now">{t(`Rummet ${degrees(now.room_c)} °C, ute ${degrees(now.outdoor_c)} °C.`, `Room ${degrees(now.room_c)} °C, outdoors ${degrees(now.outdoor_c)} °C.`)}
          {settles && now.rest_c !== null && !steady && <>{' '}{t(`Stannar vid ${degrees(now.rest_c)} °C.`, `Levels off at ${degrees(now.rest_c)} °C.`)}</>}</span>
      </Figure>
      {heater && numbers.heater_c_per_kwh !== null
        ? <Figure title={t('Värmaren', 'The heater')}
          value={t(`${rate(byOutdoor ? byOutdoor.warm_c_per_kwh : numbers.heater_c_per_kwh)} °C per kWh`, `${rate(byOutdoor ? byOutdoor.warm_c_per_kwh : numbers.heater_c_per_kwh)} °C per kWh`)}>
          {(byOutdoor || learning) && <>
            {byOutdoor && t(`Vid ${degrees(byOutdoor.warm_c)} °C ute. ${rate(byOutdoor.cold_c_per_kwh)} vid ${degrees(byOutdoor.cold_c)} °C.`,
              `At ${degrees(byOutdoor.warm_c)} °C outdoors. ${rate(byOutdoor.cold_c_per_kwh)} at ${degrees(byOutdoor.cold_c)} °C.`)}
            {byOutdoor && learning && ' '}
            {learning && t('Lär sig fortfarande.', 'Still learning.')}
          </>}
        </Figure>
        : <Figure title={t('Värmaren', 'The heater')} value={null}>{t('Ingen värmare med känd elförbrukning.', 'No heater with known electricity.')}</Figure>}
      {heater && now.hold_kw !== null && now.hold_kwh_per_day !== null && <Figure title={t(`Hålla ${degrees(now.room_c)} °C i dag`, `Keeping ${degrees(now.room_c)} °C today`)}
        value={now.hold_kw === 0 ? t('Ingen uppvärmning', 'No heating needed') : t(`${kwh(now.hold_kwh_per_day)} kWh per dygn`, `${kwh(now.hold_kwh_per_day)} kWh per day`)}>
        {now.hold_kw > heater.rated_kw && t('Mer än värmaren klarar.', 'More than the heater can give.')}
      </Figure>}
      {sun !== null && <Figure title={t('Solen', 'The sun')}
        value={sun >= 0.005 ? t(`Värmer ${rate(sun)} °C per timme`, `Warms ${rate(sun)} °C per hour`) : t('Ingen mätbar effekt', 'No measurable effect')}>
        {sun >= 0.005 && <span data-testid="room-rest-sun">{t('I stark sol.', 'In strong sun.')}
          {sunNow !== null && <>{' '}{t(`Just nu ${rate(sunNow < 0.005 ? 0 : sunNow)}.`, `Now ${rate(sunNow < 0.005 ? 0 : sunNow)}.`)}</>}</span>}
      </Figure>}
    </div>
  </section>;
}

/** One model's result, and the way to see the room through it. */
function ModelChoice({ which, title, use, colour, score, pending, chosen, onChoose }: {
  which: Which; title: string; use: string; colour: string; score: ModelScore | null; pending: string | null; chosen: boolean; onChoose: () => void;
}) {
  const { t, language } = useLanguage();
  const error = score?.error_c.toLocaleString(language, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const match = score?.match.toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return <button type="button" aria-pressed={chosen} disabled={pending !== null} onClick={onChoose} data-testid={`room-model-${which}`}
    className={cn('flex min-h-24 min-w-0 flex-col items-start rounded-xl border-2 px-3 py-2.5 text-left transition-colors disabled:cursor-default', chosen ? 'bg-muted/60' : 'border-border bg-background')}
    style={chosen ? { borderColor: colour } : undefined}>
    <span className="text-sm font-semibold" style={{ color: colour }}>{title}</span>
    {pending !== null ? <span className="mt-1 text-sm text-muted-foreground">{pending}</span> : <>
      <span className="text-2xl font-semibold leading-tight">{t(`${error} °C fel`, `${error} °C off`)}</span>
      <span className="text-xs text-muted-foreground">{t(`Överensstämmelse ${match}`, `Match ${match}`)}</span>
    </>}
    <span className="text-xs text-muted-foreground">{use}</span>
  </button>;
}

function RestBody({ view, trial, chosen, setChosen, roomNames, homeId, roomId, history }: { view: RoomRestView; trial: Trial; chosen: Which; setChosen: (which: Which) => void;
  roomNames: Record<string, string>; homeId: string; roomId: string; history: ReactNode }) {
  const { t, language } = useLanguage(), timeZone = useHomeTimeZone();
  const [picked, setPicked] = useState<number | null>(null), [single, setSingle] = useState(false);
  const number = (value: number, digits = 1) => value.toLocaleString(language, { maximumFractionDigits: digits });
  const day = (ms: number) => new Date(ms).toLocaleDateString(language, { day: 'numeric', month: 'short', timeZone });
  const percent = (share: number) => share.toLocaleString(language, { style: 'percent', maximumFractionDigits: 0 });
  const name = (key: string) => roomNames[key] ?? roomKeyLabel(key);
  const check = view.check && view.check.forecast_error_c !== null ? view.check : null, other = trial.view;
  const beside = useMemo(() => check ? alignedForecast(check, other?.check) : null, [check, other]);
  const [score, trialScore] = useMemo(() => check ? scoreForecasts(check.measured_c, beside ? [check.model_c, beside] : [check.model_c]) : [null], [check, beside]);
  if (!view.model || !view.numbers || !view.now) return <>
    <p role="status" className="text-muted-foreground">{t('För lite mätdata för att beskriva rummet ännu.', 'Too few readings to describe this room yet.')}</p>
    {history}
  </>;
  const which: Which = chosen === 'trial' && beside ? 'trial' : 'current', shown = which === 'trial' ? other! : view;
  const count = check?.measured_c.length ?? 0, at = Math.min(Math.max(0, picked ?? lastMeasured(check)), Math.max(0, count - 1));
  const dayIndex = Math.floor(at / 24) * 24, dayHour = (check?.start_hour ?? 0) + dayIndex;
  const when = (index: number) => new Date(((check?.start_hour ?? 0) + index) * HOUR_MS).toLocaleString(language, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone });
  const reading = (value: number | null | undefined) => typeof value === 'number' ? `${value.toLocaleString(language, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}°` : '–';
  const currentLabel = t('Nuvarande', 'Current'), trialLabel = t('Ny', 'New'), measuredLabel = t('Uppmätt', 'Measured');
  const readings = check ? [{ label: measuredLabel, colour: undefined, value: check.measured_c[at] }, { label: currentLabel, colour: CURRENT, value: check.model_c[at] },
    ...(beside ? [{ label: trialLabel, colour: TRIAL, value: beside[at] }] : [])] : [];
  // A day here is 24 hours from the hour the forecast starts, so it usually spans two dates.
  const dayLabel = (() => { const from = day(dayHour * HOUR_MS), to = day((dayHour + 23) * HOUR_MS); return from === to ? from : `${from} – ${to}`; })();
  const omitted = view.omitted_peers.map(key => {
    const share = Math.round((view.peer_coverage.find(peer => peer.key === key)?.share ?? 0) * 100);
    return t(`${name(key)} (termometern finns ${share} % av tiden)`, `${name(key)} (thermometer present ${share}% of the time)`);
  });
  const usedHeaters = (view.connected_heaters ?? []).filter(heater => heater.used), unusedHeaters = (view.connected_heaters ?? []).filter(heater => !heater.used);
  const trialRooms = other?.model ? other.model.peers.filter((key, j) => other.model!.peers_per_h[j] > 0 || other.model!.connected_heaters?.some(heater => heater.peer === key)) : [];
  // Every 24 hours as a bar at the middle of its own hours. A day the heater did not run has none for the model.
  const priced = check ? shown.check ?? check : null;
  const days = priced ? priced.daily.filter(row => row.metered_kwh !== null).map(row => ({ x: row.hour + 12, metered: row.metered_kwh, model: row.model_kwh })) : [];
  const span: [number, number] = check ? [check.start_hour, check.start_hour + count] : [0, 0], ticks = midnightTicks(span[0], span[1], timeZone, 3);
  // Absent from a reply written before the comparison was limited to days the heater ran.
  const heated = typeof priced?.heated_days === 'number' ? priced.heated_days : null, compared = typeof priced?.energy_days === 'number' ? priced.energy_days : null;
  const below = days.some(row => row.model !== null && row.model < 0), electricity = priced !== null && (heated === 0 || (priced.metered_kwh !== null && priced.model_kwh !== null));
  const hasNotes = Boolean(view.humidity_unread) || (view.hours.assumed_heating ?? 0) > 0 || (view.hours.unmoving ?? 0) > 0 || (view.thermometers ?? []).length > 0;
  const waiting = t('Räknar…', 'Working it out…');
  return <div className="space-y-6">
    {!check ? <p className="text-muted-foreground">{t('För lite historik för att kontrollera modellen ännu.', 'Too little history to check the model yet.')}</p> : <div className="space-y-3">
      <div className="grid grid-cols-2 gap-2 md:max-w-xl" role="group" aria-label={t('Modell som visas', 'Model shown')}>
        <ModelChoice which="current" title={t('Nuvarande modell', 'Current model')} use={t('Används av planen', 'Used by plans')} colour={CURRENT} score={score ?? null} pending={null}
          chosen={which === 'current'} onChoose={() => setChosen('current')} />
        <ModelChoice which="trial" title={t('Ny modell', 'New model')} use={t('Bara på prov', 'Testing only')} colour={TRIAL} score={trialScore ?? null}
          pending={beside ? null : trial.state === 'waiting' ? waiting : trial.state === 'failed' ? t('Inte tillgänglig just nu.', 'Not available right now.') : t('För lite historik än.', 'Too little history yet.')}
          chosen={which === 'trial'} onChoose={() => setChosen('trial')} />
      </div>
      <div>
        <div className="flex min-h-12 items-end justify-between gap-3 pb-1 tabular-nums" data-testid="room-model-reading">
          <div className="text-sm font-medium">{when(at)}</div>
          <div className="flex shrink-0 gap-3.5">{readings.map(item => <div key={item.label} className="text-xs text-muted-foreground" style={{ color: item.colour }}>{item.label}
            <div className={cn('text-base font-semibold leading-tight', !item.colour && 'text-foreground')}>{reading(item.value)}</div></div>)}</div>
        </div>
        <RoomModelChart startHour={check.start_hour} selected={at} selectedDay={single ? dayIndex : null} onSelect={setPicked}
          label={t('Uppmätt temperatur och modellernas prognoser', 'Measured temperature and the models\' forecasts')}
          describe={index => `${when(index)}. ${[[measuredLabel, check.measured_c[index]], [currentLabel, check.model_c[index]], ...(beside ? [[trialLabel, beside[index]]] : [])].map(([label, value]) => `${label} ${reading(value as number | null)}`).join(', ')}`}
          lines={[{ key: 'current', label: currentLabel, colour: CURRENT, values: check.model_c, strong: which === 'current', restarts: true },
            ...(beside ? [{ key: 'trial', label: trialLabel, colour: TRIAL, values: beside, strong: which === 'trial', restarts: true }] : []),
            { key: 'measured', label: measuredLabel, colour: MEASURED, values: check.measured_c, strong: true }]}
          doors={(check.doors ?? []).map(door => ({ open: door.open, label: t(`Dörren till ${name(door.peer)} — uppskattning från luftfuktighet`, `Door to ${name(door.peer)} — estimate from humidity`) }))} />
        {(check.doors ?? []).map(door => <div key={door.peer} className="space-y-1 pt-1" data-testid="room-rest-door-strip">
          <Key items={[{ colour: ACCENT, label: t(`Dörren till ${name(door.peer)} öppen`, `Door to ${name(door.peer)} open`), marker: 'circle' },
            { colour: 'hsl(var(--foreground) / 0.25)', label: t('Stängd, uppskattat från luftfuktighet', 'Shut, estimated from humidity'), marker: 'circle' }]} />
        </div>)}
        <p className="pt-1 text-xs text-muted-foreground">{t(`Prognosen börjar om varje dygn. Modellerna fick inte lära sig av de här ${check.days} dygnen.`, `Forecasts start again each day. The models were not allowed to learn from these ${check.days} days.`)}</p>
      </div>
    </div>}
    <div className="grid gap-6 lg:grid-cols-2 lg:gap-10">
      {check && <RoomHeatSources view={shown} day={single ? dayHour : null} pickedHour={dayHour} dayLabel={dayLabel} onDay={hour => setSingle(hour !== null)} name={name} />}
      <RightNow view={shown} />
    </div>
    <div className="border-t" data-testid="room-model-details">
      <ModelFold title={t('Rum som används', 'Rooms it uses')}>
        {view.peers.length > 0 && <p><span className="font-medium text-foreground">{t('Nuvarande modell:', 'Current model:')}</span> {view.peers.map(name).join(', ')}.</p>}
        {omitted.length > 0 && <p>{t(`Används inte: ${omitted.join(', ')}.`, `Not used: ${omitted.join(', ')}.`)}</p>}
        {trialRooms.length > 0 && <p data-testid="room-model-trial-rooms"><span className="font-medium text-foreground">{t('Ny modell:', 'New model:')}</span> {trialRooms.map(name).join(', ')}.{' '}
          {t('Den får pröva alla uppmätta rum, eftersom värme också går genom väggar och golv. Den har inget påhittat rum med fast temperatur; värme den inte kan förklara visas som oförklarad.',
            'It may try every measured room, because heat also passes walls and floors. It has no made-up place at a fixed temperature; warmth it cannot explain is shown as unexplained.')}</p>}
        {(view.doors ?? []).map(door => <p key={door.peer} data-testid="room-rest-door">
          {door.used
            ? <>{door.open_now === null || door.open_now === undefined
                ? t(`Dörren till ${name(door.peer)}: okänd just nu, eftersom luftfuktigheten saknas.`, `Door to ${name(door.peer)}: not known right now, because the humidity is missing.`)
                : door.open_now
                  ? t(`Dörren till ${name(door.peer)}: öppen just nu.`, `Door to ${name(door.peer)}: open right now.`)
                  : t(`Dörren till ${name(door.peer)}: stängd just nu.`, `Door to ${name(door.peer)}: shut right now.`)}{' '}
              {t(`Uppskattning från de två rummens luftfuktighet. Siffrorna ovan gäller dörren som den är nu. Den har varit öppen ${percent(door.open_share ?? 0)} av den senaste tiden`,
                `Estimate from the two rooms' humidity. The figures above are for the door as it is now. It has been open ${percent(door.open_share ?? 0)} of recent hours`)}
              {door.plan_open_share === null || door.plan_open_share === undefined
                ? t(', och utan luftfuktighet planeras rummet som innan dörren användes.', ', and without humidity the room is planned as before the door was used.')
                : t(`, och en plan som görs nu räknar med att den är öppen ${percent(door.plan_open_share)} av det kommande dygnet.`,
                  `, and a plan made now takes it to be open ${percent(door.plan_open_share)} of the coming day.`)}</>
            : door.reason === 'no_gain'
              ? t(`Dörren till ${name(door.peer)} används inte: de två rummens luftfuktighet visar ingen dörr som ändrar hur rummet värms eller kyls.`,
                `Door to ${name(door.peer)}: not used. The two rooms' humidity shows no door that changes how the room warms or cools.`)
              : t(`Dörren till ${name(door.peer)} används inte än: de två rummens luftfuktighet är för kort för att visa den.`,
                `Door to ${name(door.peer)}: not used yet. The two rooms' humidity is too short to show it.`)}
        </p>)}
        {usedHeaters.map(heater => <p key={heater.peer} data-testid="room-rest-connected-heater">
          {heater.heat_pump
            ? t(`Värms också av värmepumpen i ${name(heater.peer)}: ${number(heater.c_per_h_running ?? 0, 2)} °C per timme medan den går.`,
              `Also warmed by the heat pump in ${name(heater.peer)}: ${number(heater.c_per_h_running ?? 0, 2)} °C per hour while it runs.`)
            : t(`Värms också av värmaren i ${name(heater.peer)}: ${number(heater.c_per_kwh ?? 0, 2)} °C per kWh den använder.`,
              `Also warmed by the heater in ${name(heater.peer)}: ${number(heater.c_per_kwh ?? 0, 2)} °C per kWh it uses.`)}
        </p>)}
        {usedHeaters.length > 0 && <p data-testid="room-rest-connected-planning">
          {t('Siffrorna och diagrammen här gäller modellen med detta. En plan räknar med att varje sådan värmare går som den brukar vid den tiden på dygnet och den utetemperaturen, och, medan dess rum är i Av-läge eller hemmet är i semesterläge, bara så mycket som den behöver för att hålla sitt eget rum vid dess lägsta temperatur.',
            'The figures and charts here are for the model with this. A plan counts on each such heater running as it usually does at that time of day and outdoor temperature, and, while its room is in Off mode or the home is in vacation mode, only as much as it needs to keep its own room at that room\'s minimum temperature.')}
        </p>}
        {unusedHeaters.length > 0 && <p data-testid="room-rest-connected-unused">
          {t(`Anslutna rums värmare som inte används: ${unusedHeaters.map(heater => `${name(heater.peer)} (${heater.reason === 'colder' ? 'det rummet är kallare än det här medan värmaren går'
            : heater.reason === 'no_gain' ? 'gjorde inte modellen bättre' : 'för lite historik än'})`).join(', ')}.`,
            `Connected rooms' heaters not used: ${unusedHeaters.map(heater => `${name(heater.peer)} (${heater.reason === 'colder' ? 'that room is colder than this one while its heater runs'
              : heater.reason === 'no_gain' ? 'it did not make the model better' : 'too little history yet'})`).join(', ')}.`)}
        </p>}
      </ModelFold>
      {check && <ModelFold title={t('Så kontrolleras modellerna', 'How the models are checked')}>
        <p>{t(`Kontrollerat mot de senaste ${check.days} dygnen. Prognosen börjar om vart 24:e timme från den uppmätta temperaturen och använder den uppvärmning och det väder som faktiskt var.`,
          `Checked against the last ${check.days} days. The forecast starts again every 24 hours from the measured temperature and uses the heating and weather that actually happened.`)}</p>
        <p data-testid="room-rest-check">{t('Felet är hur långt prognosen ligger från den uppmätta temperaturen i genomsnitt. Överensstämmelse 1,00 betyder att linjerna är identiska. Varje 0,01 lägre är 0,01 °C mellan dem, och 0,00 är 1 °C eller mer.',
          'The error is how far the forecast is from the measured temperature on average. A match of 1.00 means the lines are identical. Every 0.01 less is 0.01 °C between them, and 0.00 is 1 °C or more.')}</p>
        {check.connected === 'measured' && view.peers.length > 0 && <p data-testid="room-rest-check-connected">{t('De andra rummens temperaturer är de uppmätta, så jämförelsen prövar det här rummets modell och inte en plans prognos för de andra rummen.',
          'The other rooms\' temperatures are the measured ones, so the comparison tests this room\'s model and not a plan\'s forecast of the other rooms.')}</p>}
      </ModelFold>}
      {electricity && priced && <ModelFold title={t('El till uppvärmning', 'Electricity for heating')}>
        {heated === 0 && <p className="text-sm" data-testid="room-rest-electricity">
          {t(`Värmaren gick inte under de här ${priced.days} dygnen, så det finns ingen el att jämföra.`,
            `The heater did not run in these ${priced.days} days, so there is no electricity to compare.`)}
        </p>}
        {priced.metered_kwh !== null && priced.model_kwh !== null && <>
          <p className="text-sm" data-testid="room-rest-electricity">
              {heated !== null && compared !== null && heated < compared
              ? t(`De ${heated} av ${compared} dygn då värmaren gick: uppmätt ${number(priced.metered_kwh)} kWh.`,
                `On the ${heated} of ${compared} days the heater ran: measured ${number(priced.metered_kwh)} kWh.`)
              : t(`Uppmätt: ${number(priced.metered_kwh)} kWh.`, `Measured: ${number(priced.metered_kwh)} kWh.`)}{' '}
            {t(`Modellen säger att de uppmätta temperaturerna krävde ${number(priced.model_kwh)} kWh.`,
              `The model says the measured temperatures needed ${number(priced.model_kwh)} kWh.`)}
          </p>
          <ChartContainer className="h-48 w-full min-w-0" config={{}} role="img" aria-label={t('Uppmätt el och modellens el per dygn', 'Measured electricity and the model\'s electricity per day')}>
            <ComposedChart data={days} margin={{ top: 10, right: 16, left: 0, bottom: 4 }}>
              <CartesianGrid className="stroke-border" vertical={false} />
              <XAxis dataKey="x" type="number" domain={span} ticks={ticks} tickFormatter={(hour: number) => day(hour * HOUR_MS)} />
              <YAxis type="number" width={64} tickFormatter={(value: number) => number(value)}
                label={{ value: 'kWh', angle: -90, position: 'insideLeft', offset: 12, fontSize: 12 }} />
              {below && <ReferenceLine y={0} stroke={MUTED} />}
              <Bar dataKey="metered" fill={MUTED} isAnimationActive={false} />
              <Bar dataKey="model" fill={ACCENT} isAnimationActive={false} />
            </ComposedChart>
          </ChartContainer>
          <Key items={[{ colour: MUTED, label: t('Uppmätt, kWh per dygn', 'Measured, kWh per day'), marker: 'circle' }, { colour: ACCENT, label: t('Modellen, kWh per dygn', 'The model, kWh per day'), marker: 'circle' }]} />
          {heated !== null && compared !== null && heated < compared && <p className="text-xs text-muted-foreground" data-testid="room-rest-heater-off">
            {t(`Dygn utan stapel för modellen: värmaren värmde för mindre än ${number(priced.heater_ran_kwh)} kWh, och då jämförs inte elen. Förbrukning i viloläge räknas inte som uppvärmning.`,
              `Days with no bar for the model: the heater heated for less than ${number(priced.heater_ran_kwh)} kWh, and electricity is not compared then. Standby draw does not count as heating.`)}
          </p>}
          {below && <p className="text-xs text-muted-foreground" data-testid="room-rest-below-zero">
            {t('En stapel under noll: det dygnet blev rummet kallare än modellen väntar sig med värmaren av.',
              'A bar below zero: that day the room got colder than the model expects with the heater off.')}
          </p>}
        </>}
      </ModelFold>}
      {hasNotes && <ModelFold title={t('Om mätvärdena', 'About the readings')}>
        {view.humidity_unread && <p data-testid="room-rest-humidity-unread">
          {t('Rummets luftfuktighet kunde inte läsas. Modellen är den utan luftfuktighet.', 'The room\'s humidity could not be read. The model is the one without humidity.')}
        </p>}
        {(view.hours.assumed_heating ?? 0) > 0 && <p data-testid="room-rest-assumed-heating">
          {t(`${view.hours.assumed_heating} timmars el räknas som uppvärmning: värmepumpens läge var inte registrerat, och utanför sommarmånaderna antas den värma.`,
            `${view.hours.assumed_heating} hours of electricity are counted as heating: the heat pump's mode was not recorded, and outside the summer months it is taken to be heating.`)}
        </p>}
        {(view.hours.unmoving ?? 0) > 0 && <p data-testid="room-rest-unmoving">
          {t(`${view.hours.unmoving} timmar används inte: termometern visade exakt samma värde i minst 12 timmar i rad, så den mätte inte rummet.`,
            `${view.hours.unmoving} hours are not used: the thermometer showed exactly the same value for at least 12 hours in a row, so it was not measuring the room.`)}
        </p>}
        {(view.thermometers ?? []).map(change => {
          const on = new Date(change.at).toLocaleDateString(language, { day: 'numeric', month: 'short', year: 'numeric', timeZone });
          return <p key={change.at} data-testid="room-rest-thermometer">
            {change.offset_c === null
              ? t(`Rummets termometer byttes ${on}. Skillnaden mot den gamla kunde inte mätas, så äldre mätvärden är oförändrade.`,
                `The room's thermometer was exchanged on ${on}. Its difference from the old one could not be measured, so earlier readings are unchanged.`)
              : t(`Rummets termometer byttes ${on}. Den nya visar ${number(Math.abs(change.offset_c), 1)} °C ${change.offset_c < 0 ? 'lägre' : 'högre'} än den gamla, så äldre mätvärden har flyttats lika mycket.`,
                `The room's thermometer was exchanged on ${on}. The new one reads ${number(Math.abs(change.offset_c), 1)} °C ${change.offset_c < 0 ? 'lower' : 'higher'} than the old one, so earlier readings are shifted by the same amount.`)}
            {(change.settling_hours ?? 0) > 0 && <> {t('Dess första timme i rummet används inte: den hade ännu inte nått rummets temperatur.',
              'Its first hour in the room is not used: it had not yet reached the room\'s temperature.')}</>}
          </p>;
        })}
      </ModelFold>}
      <HouseRestModel homeId={homeId} roomId={roomId} roomNames={roomNames} />
      {history}
    </div>
  </div>;
}

/** The newest hour with both a reading and a forecast: where the chart starts. */
function lastMeasured(check: RoomRestView['check']): number {
  if (!check) return 0;
  for (let index = check.measured_c.length - 1; index >= 0; index--) if (check.measured_c[index] !== null && check.model_c[index] !== null) return index;
  return check.measured_c.length - 1;
}

/**
 * How the room behaves, in plain figures: what the model plans use makes of the last days, a model on trial
 * beside it, and what each says warmed and cooled the room. The browser draws what the server worked out and fits nothing.
 */
export default function RoomRestModel({ homeId, roomId, roomNames = {} }: { homeId: string; roomId: string; roomNames?: Record<string, string> }) {
  const { t, language } = useLanguage(), timeZone = useHomeTimeZone();
  // Kept while going from room to room, to compare the same model in each.
  const [chosen, setChosen] = useState<Which>('current');
  const [exporting, setExporting] = useState<{ done: number; total: number } | 'failed' | null>(null);
  const invoke = async (key: string, view: 'rest-sync' | 'rest-hours') => {
    const { data, error } = await supabase.functions.invoke('energy-room-diagnostics', { body: { home_id: homeId, room_key: key, view } });
    if (error) throw error;
    return data as unknown;
  };
  // The owner's own hourly readings for every room, exactly as the model reads
  // them, in one file. Each room's stored history is first brought up to date,
  // then fetched in one piece. A room that cannot be read is listed and left out.
  const download = async () => {
    const keys = Object.keys(roomNames).length ? Object.keys(roomNames) : [roomId];
    const rooms: Record<string, unknown> = {}, missing: string[] = [];
    setExporting({ done: 0, total: keys.length });
    for (const [index, key] of keys.entries()) {
      try {
        await catchUpRoomRestHistory(() => invoke(key, 'rest-sync'));
        const hours = (await invoke(key, 'rest-hours') as { hours?: { room_c?: unknown[] } } | null)?.hours;
        if (hours && Array.isArray(hours.room_c) && hours.room_c.some(value => value !== null)) rooms[key] = { name: roomNames[key] ?? key, segments: [hours] };
        else missing.push(key);
      } catch { missing.push(key); }
      setExporting({ done: index + 1, total: keys.length });
    }
    if (!Object.keys(rooms).length) { setExporting('failed'); return; }
    const url = URL.createObjectURL(new Blob([JSON.stringify({ kind: 'room_rest_hours_export_v2', exported_at: new Date().toISOString(), rooms, missing })], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `shs-room-hours-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(url);
    setExporting(null);
  };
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
  // Older history that the view did not have time to read is fetched in the
  // background, one bounded request at a time; the view is then read again.
  const [daysLeft, setDaysLeft] = useState<number | null>(null), [settled, setSettled] = useState<string | null>(null);
  const waiting = query.data?.history?.pending_days ?? 0, { refetch } = query;
  useEffect(() => {
    if (waiting <= 0) return;
    let stop = false;
    setDaysLeft(waiting);
    void catchUpRoomRestHistory(async () => {
      const { data, error } = await supabase.functions.invoke('energy-room-diagnostics', { body: { home_id: homeId, room_key: roomId, view: 'rest-sync' } });
      if (error) throw error;
      return data as unknown;
    }, left => { if (!stop) setDaysLeft(left); }, () => stop).then(complete => {
      if (stop) return;
      setDaysLeft(null);
      setSettled(roomId);
      if (complete) void refetch();
    });
    return () => { stop = true; };
  }, [waiting, homeId, roomId, refetch]);
  // The trial is judged on the same days: the history it may read ends where the room's own check does.
  const check = query.data?.check ?? null, toHour = check ? check.start_hour + check.measured_c.length : null;
  const trial = useQuery({
    queryKey: ['room-all-rooms-model', homeId, roomId, toHour],
    // Not before older history has been read, or given up on: the trial would be made twice.
    enabled: toHour !== null && (waiting <= 0 || settled === roomId),
    staleTime: 10 * 60_000,
    retry: 1,
    queryFn: async ({ signal }) => {
      const { data, error } = await supabase.functions.invoke('energy-room-diagnostics', { body: { home_id: homeId, room_key: roomId, view: 'all-rooms', to_hour: toHour }, signal });
      if (error) throw error;
      return readAllRoomsView(data);
    },
  });
  const since = query.data?.from_at ? new Date(query.data.from_at).toLocaleDateString(language, { day: 'numeric', month: 'short', year: 'numeric', timeZone }) : null;
  const history = <ModelFold title={t('Historik', 'History')} open={daysLeft !== null && daysLeft > 0}>
    {query.data?.history && since && <p data-testid="room-rest-history">
      {t(`Bygger på rummets sparade timhistorik sedan ${since}. Nyare timmar väger tyngre.`, `Built from the room's stored hourly history since ${since}. Recent hours count for more.`)}
      {daysLeft !== null && daysLeft > 0 && <span role="status">{' '}{t(`Läser in äldre historik: ${daysLeft} dygn kvar.`, `Reading older history: ${daysLeft} days to go.`)}</span>}
      {query.data?.history?.failed && <span role="status">{' '}{t('De senaste mätningarna kunde inte läggas till just nu.', 'The newest readings could not be added right now.')}</span>}
    </p>}
    <p>
      <button type="button" className="font-medium text-primary underline-offset-2 hover:underline disabled:opacity-60"
        disabled={exporting !== null && exporting !== 'failed'} onClick={download}>
        {t('Ladda ner alla rums timhistorik', 'Download every room\'s hourly history')}
      </button>
      {exporting === 'failed' ? <span role="alert">{' '}{t('Historiken kunde inte hämtas.', 'The history could not be fetched.')}</span>
        : exporting && <span role="status">{' '}{t(`Hämtar rum ${exporting.done} av ${exporting.total}…`, `Fetching room ${exporting.done} of ${exporting.total}…`)}</span>}
    </p>
  </ModelFold>;
  return <section aria-label={t('Rummets vilomodell', 'Room resting model')} className="min-w-0 text-sm">
    {query.data
      ? <RestBody key={roomId} view={query.data} chosen={chosen} setChosen={setChosen} roomNames={roomNames} homeId={homeId} roomId={roomId} history={history}
        trial={{ view: trial.data ?? null, state: trial.isError ? 'failed' : trial.data ? 'ready' : trial.data === null ? 'none' : 'waiting' }} />
      : <p role={query.isError ? 'alert' : 'status'} className="text-muted-foreground">
        {query.isPending ? t('Läser rummets historik…', 'Reading the room\'s history…')
          : t('Modellen är inte tillgänglig för det här rummet just nu.', 'The model is not available for this room right now.')}
      </p>}
  </section>;
}
