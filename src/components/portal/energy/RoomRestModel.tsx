import { useEffect, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Area, Bar, CartesianGrid, ComposedChart, Line, ReferenceLine, XAxis, YAxis } from 'recharts';
import { ChartContainer } from '@/components/ui/chart';
import { useLanguage } from '@/contexts/LanguageContext';
import { supabase } from '@/integrations/supabase/client';
import { catchUpRoomRestHistory, midnightTicks, readRoomRestView, roomKeyLabel, type RoomRestView } from '@/lib/energy-shift/room-rest-view';
import { RoomChartKey as Key } from './RoomChartKey';
import { RoomHeatBreakdown } from './RoomHeatBreakdown';

const ACCENT = 'hsl(var(--primary))';
const MUTED = 'hsl(var(--muted-foreground))';
const MEASURED = 'hsl(var(--foreground))';
const HOUR_MS = 3_600_000;

function Figure({ title, value, children }: { title: string; value: string | null; children: ReactNode }) {
  return <div className="rounded-md border p-3">
    <div className="text-xs text-muted-foreground">{title}</div>
    {value && <div className="text-2xl font-semibold">{value}</div>}
    <p className="text-xs text-muted-foreground">{children}</p>
  </div>;
}

function RestBody({ view, roomNames }: { view: RoomRestView; roomNames: Record<string, string> }) {
  const { t, language } = useLanguage();
  const number = (value: number, digits = 1) => value.toLocaleString(language, { maximumFractionDigits: digits });
  const day = (ms: number) => new Date(ms).toLocaleDateString(language, { day: 'numeric', month: 'short' });
  const percent = (share: number) => share.toLocaleString(language, { style: 'percent', maximumFractionDigits: 0 });
  const name = (key: string) => roomNames[key] ?? roomKeyLabel(key);
  const model = view.model, numbers = view.numbers, now = view.now, check = view.check;
  if (!model || !numbers || !now) return <p role="status" className="text-muted-foreground">
    {t('För lite mätdata för att beskriva rummet ännu.', 'Too few readings to describe this room yet.')}
  </p>;
  const heater = model.heater, change = now.heater_off_change_c_per_h, steady = Math.abs(change) < 0.005;
  // Beyond a few days the readings do not show where the room settles; say so instead of extrapolating.
  const settles = now.rest_c !== null && numbers.return_half_life_h !== null && numbers.return_half_life_h <= 72;
  // Null or absent: the sun is not modelled for this room. Zero: modelled, and the room shows no warming from it.
  const sun = numbers.sun_c_per_h ?? null, sunNow = now.sun_c_per_h ?? null;
  const byOutdoor = numbers.heater_by_outdoor ?? null;
  const draw = numbers.heat_pump_draw ?? null;
  const wall = numbers.sun_wall === 'south' ? t('söder', 'south') : numbers.sun_wall === 'east' ? t('öster', 'east') : numbers.sun_wall === 'west' ? t('väster', 'west') : null;
  const surroundings = t(`Rummet är ${number(now.room_c)} °C och det är ${number(now.outdoor_c)} °C ute.`, `The room is ${number(now.room_c)} °C and it is ${number(now.outdoor_c)} °C outdoors.`);
  const omitted = view.omitted_peers.map(key => {
    const share = Math.round((view.peer_coverage.find(peer => peer.key === key)?.share ?? 0) * 100);
    return t(`${name(key)} (termometern finns ${share} % av tiden)`, `${name(key)} (thermometer present ${share}% of the time)`);
  });
  const hours = check ? check.measured_c.map((measured, index) => ({ x: check.start_hour + index, measured, model: check.model_c[index] })) : [];
  // A day the heater did not run has a metered bar and none for the model: electricity is not compared then.
  // Each bar is placed at the middle of its own 24 hours, on the same time axis as the temperatures above it.
  const days = check ? check.daily.filter(row => row.metered_kwh !== null)
    .map(row => ({ x: row.hour + 12, metered: row.metered_kwh, model: row.model_kwh })) : [];
  // Both charts span the same hours and mark the same midnights, so a date is at the same place in each.
  const span: [number, number] = check ? [check.start_hour, check.start_hour + check.measured_c.length] : [0, 0];
  const ticks = midnightTicks(span[0], span[1]);
  // Absent from a reply written before the comparison was limited to days the heater ran.
  const usedHeaters = (view.connected_heaters ?? []).filter(heater => heater.used), unusedHeaters = (view.connected_heaters ?? []).filter(heater => !heater.used);
  const heated = typeof check?.heated_days === 'number' ? check.heated_days : null;
  // How closely the two lines of the temperature chart agree, always with two decimals. A view
  // computed before this figure existed carries only the error it is made from.
  const matched = check && typeof check.forecast_error_c === 'number' ? check.forecast_match ?? Math.max(0, 1 - check.forecast_error_c) : null;
  const match = matched === null ? '' : matched.toLocaleString(language, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const compared = typeof check?.energy_days === 'number' ? check.energy_days : null;
  const below = days.some(row => row.model !== null && row.model < 0);
  return <>
    <div className={sun === null ? 'grid gap-3 md:grid-cols-3' : 'grid gap-3 sm:grid-cols-2 xl:grid-cols-4'}>
      <Figure title={t('Med värmaren av, just nu', 'With the heater off, right now')}
        value={steady ? t('Håller sig stilla', 'Holds steady')
          : change < 0 ? t(`Svalnar ${number(-change, 2)} °C per timme`, `Cools ${number(-change, 2)} °C per hour`)
            : t(`Värms ${number(change, 2)} °C per timme`, `Warms ${number(change, 2)} °C per hour`)}>
        <span data-testid="room-rest-now">{surroundings}</span>
        {!settles && !steady && <>{' '}{t('Mätningarna visar ännu inte var temperaturen stannar.', 'The readings do not yet show where the temperature settles.')}</>}
        {settles && now.rest_c !== null && !steady && <>{' '}{change < 0
          ? t(`Avsvalningen saktar in när rummet blir kallare och stannar vid ungefär ${number(now.rest_c)} °C.`, `The cooling slows as the room gets colder and stops at about ${number(now.rest_c)} °C.`)
          : t(`Rummet värms mot ungefär ${number(now.rest_c)} °C.`, `The room warms towards about ${number(now.rest_c)} °C.`)}</>}
        {settles && typeof numbers.rest_c_per_outdoor_c === 'number' && numbers.rest_c_per_outdoor_c >= 0.005 && <>{' '}<span data-testid="room-rest-outdoor">
          {t(`Blir det 1 °C kallare ute och förblir så, stannar rummet ${number(numbers.rest_c_per_outdoor_c, 2)} °C lägre.`,
            `If it turns 1 °C colder outdoors and stays so, the room settles ${number(numbers.rest_c_per_outdoor_c, 2)} °C lower.`)}</span></>}
      </Figure>
      {heater && numbers.heater_c_per_kwh !== null
        ? <Figure title={t('Värmaren', 'The heater')} value={byOutdoor
          ? t(`${number(byOutdoor.warm_c_per_kwh, 2)} °C per kWh vid ${number(byOutdoor.warm_c, 0)} °C ute, ${number(byOutdoor.cold_c_per_kwh, 2)} vid ${number(byOutdoor.cold_c, 0)} °C`,
            `${number(byOutdoor.warm_c_per_kwh, 2)} °C per kWh at ${number(byOutdoor.warm_c, 0)} °C outdoors, ${number(byOutdoor.cold_c_per_kwh, 2)} at ${number(byOutdoor.cold_c, 0)} °C`)
          : t(`${number(numbers.heater_c_per_kwh, 2)} °C per kWh`, `${number(numbers.heater_c_per_kwh, 2)} °C per kWh`)}>
          {byOutdoor && <><span data-testid="room-rest-heat-pump">{t('En värmepump ger mindre värme per kWh när det är kallt ute. Mellan de två temperaturerna följer värdet en rät linje; kallare eller varmare än så gäller det närmaste värdet.',
            'A heat pump gives less heat per kWh when it is cold outdoors. Between the two temperatures the figure follows a straight line; colder or warmer than that the nearer figure applies.')}</span>{' '}</>}
          {t(`${Math.round(heater.measured_share * 100)} % mätt från ${heater.heated_hours} timmars uppvärmning. Resten är ett startvärde som används tills mer uppvärmning har mätts.`,
            `${Math.round(heater.measured_share * 100)}% measured from ${heater.heated_hours} hours of heating. The rest is a starting value used until more heating is measured.`)}
          {heater.lag_h > 0 && <>{' '}{t(`Värmen når rummet efter ungefär ${number(heater.lag_h)} h.`, `The heat takes about ${number(heater.lag_h)} h to reach the room.`)}</>}
        </Figure>
        : <Figure title={t('Värmaren', 'The heater')} value={null}>{t('Ingen värmare med känd elförbrukning i det här rummet.', 'No heater with known electricity in this room.')}</Figure>}
      {draw && <Figure title={t('Värmepumpens effekt', "The heat pump's draw")}
        value={t(`${draw.cold_room_w} W vid ${number(draw.cold_room_c)} °C i rummet, ${draw.warm_room_w} W vid ${number(draw.warm_room_c)} °C`,
          `${draw.cold_room_w} W with the room at ${number(draw.cold_room_c)} °C, ${draw.warm_room_w} W at ${number(draw.warm_room_c)} °C`)}>
        <span data-testid="room-rest-heat-pump-draw">{t(`Vad den drar när den värmer på sin egen inställning, vid ${number(draw.outdoor_c, 0)} °C ute: mindre ju varmare rummet är. Planer räknar med den här linjen.`,
          `What it draws while it heats at its own setting, at ${number(draw.outdoor_c, 0)} °C outdoors: less the warmer the room. Plans count on this line.`)}</span>{' '}
        {draw.less_w_per_5c_milder > 0 && <>{t(`${draw.less_w_per_5c_milder} W mindre för varje 5 °C mildare ute.`, `${draw.less_w_per_5c_milder} W less for every 5 °C milder outdoors.`)}{' '}</>}
        {t(`Lärd från ${draw.hours} timmar mitt i dess körningar, oftast inom ${draw.error_w} W.`, `Learned from ${draw.hours} hours in the middle of its runs, typically within ${draw.error_w} W.`)}
      </Figure>}
      {heater && now.hold_kw !== null && now.hold_kwh_per_day !== null && <Figure title={t(`Hålla ${number(now.room_c)} °C i dag`, `Keeping ${number(now.room_c)} °C today`)}
        value={now.hold_kw === 0 ? t('Ingen uppvärmning behövs', 'No heating needed') : t(`${number(now.hold_kwh_per_day)} kWh per dygn`, `${number(now.hold_kwh_per_day)} kWh per day`)}>
        {now.hold_kw === 0 ? t('Rummet håller sig över detta utan sin värmare.', 'The room stays above this without its heater.')
          : <>{t(`Ungefär ${number(now.hold_kw, 2)} kW i genomsnitt.`, `About ${number(now.hold_kw, 2)} kW on average.`)}
            {now.hold_kw > heater.rated_kw && <>{' '}{t(`Det är mer än värmarens ${number(heater.rated_kw, 2)} kW.`, `That is more than the heater's ${number(heater.rated_kw, 2)} kW.`)}</>}</>}
        {sun !== null && sun >= 0.005 && <>{' '}{t('Räknat med det senaste dygnets sol.', 'Counted with the last 24 hours of sun.')}</>}
      </Figure>}
      {sun !== null && <Figure title={t('Solen', 'The sun')}
        value={sun >= 0.005 ? t(`Värmer ${number(sun, 2)} °C per timme`, `Warms ${number(sun, 2)} °C per hour`) : t('Ingen mätbar uppvärmning', 'No measurable warming')}>
        <span data-testid="room-rest-sun">{sun >= 0.005 && wall
          ? t(`I stark sol från ${wall} (500 W/m² mot väggen).`, `In strong sun from the ${wall} (500 W/m² on the wall).`)
          : t('Rummets temperatur följer inte solinstrålningen.', 'The room\'s temperature does not follow the sunshine.')}
          {sun >= 0.005 && sunNow !== null && <>{' '}{t(`Just nu ${number(sunNow, 2)} °C per timme.`, `Right now ${number(sunNow, 2)} °C per hour.`)}</>}</span>
      </Figure>}
    </div>
    {(view.peers.length > 0 || omitted.length > 0) && <p className="text-xs text-muted-foreground">
      {view.peers.length > 0 && t(`Använder temperaturen i: ${view.peers.map(name).join(', ')}.`, `Uses the temperature in: ${view.peers.map(name).join(', ')}.`)}
      {omitted.length > 0 && <>{' '}{t(`Används inte: ${omitted.join(', ')}.`, `Not used: ${omitted.join(', ')}.`)}</>}
    </p>}
    {(view.doors ?? []).map(door => <p key={door.peer} className="text-xs text-muted-foreground" data-testid="room-rest-door">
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
    {usedHeaters.map(heater => <p key={heater.peer} className="text-xs text-muted-foreground" data-testid="room-rest-connected-heater">
      {heater.heat_pump
        ? t(`Värms också av värmepumpen i ${name(heater.peer)}: ${number(heater.c_per_h_running ?? 0, 2)} °C per timme medan den går.`,
          `Also warmed by the heat pump in ${name(heater.peer)}: ${number(heater.c_per_h_running ?? 0, 2)} °C per hour while it runs.`)
        : t(`Värms också av värmaren i ${name(heater.peer)}: ${number(heater.c_per_kwh ?? 0, 2)} °C per kWh den använder.`,
          `Also warmed by the heater in ${name(heater.peer)}: ${number(heater.c_per_kwh ?? 0, 2)} °C per kWh it uses.`)}
    </p>)}
    {usedHeaters.length > 0 && <p className="text-xs text-muted-foreground" data-testid="room-rest-connected-planning">
      {t('Siffrorna och diagrammen här gäller modellen med detta. En plan räknar med att varje sådan värmare går som den brukar vid den tiden på dygnet och den utetemperaturen.',
        'The figures and charts here are for the model with this. A plan counts on each such heater running as it usually does at that time of day and outdoor temperature.')}
    </p>}
    {unusedHeaters.length > 0 && <p className="text-xs text-muted-foreground" data-testid="room-rest-connected-unused">
      {t(`Anslutna rums värmare som inte används: ${unusedHeaters.map(heater => `${name(heater.peer)} (${heater.reason === 'colder' ? 'det rummet är kallare än det här medan värmaren går'
        : heater.reason === 'no_gain' ? 'gjorde inte modellen bättre' : 'för lite historik än'})`).join(', ')}.`,
        `Connected rooms' heaters not used: ${unusedHeaters.map(heater => `${name(heater.peer)} (${heater.reason === 'colder' ? 'that room is colder than this one while its heater runs'
          : heater.reason === 'no_gain' ? 'it did not make the model better' : 'too little history yet'})`).join(', ')}.`)}
    </p>}
    {view.humidity_unread && <p className="text-xs text-muted-foreground" data-testid="room-rest-humidity-unread">
      {t('Rummets luftfuktighet kunde inte läsas. Modellen är den utan luftfuktighet.', 'The room\'s humidity could not be read. The model is the one without humidity.')}
    </p>}
    {(view.hours.assumed_heating ?? 0) > 0 && <p className="text-xs text-muted-foreground" data-testid="room-rest-assumed-heating">
      {t(`${view.hours.assumed_heating} timmars el räknas som uppvärmning: värmepumpens läge var inte registrerat, och utanför sommarmånaderna antas den värma.`,
        `${view.hours.assumed_heating} hours of electricity are counted as heating: the heat pump's mode was not recorded, and outside the summer months it is taken to be heating.`)}
    </p>}
    {(view.hours.unmoving ?? 0) > 0 && <p className="text-xs text-muted-foreground" data-testid="room-rest-unmoving">
      {t(`${view.hours.unmoving} timmar används inte: termometern visade exakt samma värde i minst 12 timmar i rad, så den mätte inte rummet.`,
        `${view.hours.unmoving} hours are not used: the thermometer showed exactly the same value for at least 12 hours in a row, so it was not measuring the room.`)}
    </p>}
    {(view.thermometers ?? []).map(change => {
      const on = new Date(change.at).toLocaleDateString(language, { day: 'numeric', month: 'short', year: 'numeric' });
      return <p key={change.at} className="text-xs text-muted-foreground" data-testid="room-rest-thermometer">
        {change.offset_c === null
          ? t(`Rummets termometer byttes ${on}. Skillnaden mot den gamla kunde inte mätas, så äldre mätvärden är oförändrade.`,
            `The room's thermometer was exchanged on ${on}. Its difference from the old one could not be measured, so earlier readings are unchanged.`)
          : t(`Rummets termometer byttes ${on}. Den nya visar ${number(Math.abs(change.offset_c), 1)} °C ${change.offset_c < 0 ? 'lägre' : 'högre'} än den gamla, så äldre mätvärden har flyttats lika mycket.`,
            `The room's thermometer was exchanged on ${on}. The new one reads ${number(Math.abs(change.offset_c), 1)} °C ${change.offset_c < 0 ? 'lower' : 'higher'} than the old one, so earlier readings are shifted by the same amount.`)}
        {(change.settling_hours ?? 0) > 0 && <> {t('Dess första timme i rummet används inte: den hade ännu inte nått rummets temperatur.',
          'Its first hour in the room is not used: it had not yet reached the room\'s temperature.')}</>}
      </p>;
    })}
    <div className="space-y-2">
      <h4 className="font-medium">{t('Stämmer modellen med vad som hände?', 'Does the model match what happened?')}</h4>
      {!check || check.forecast_error_c === null
        ? <p className="text-xs text-muted-foreground">{t('För lite historik för att kontrollera ännu.', 'Too little history to check yet.')}</p>
        : <>
          <p className="text-xs text-muted-foreground">{t(`Kontrollerat mot de senaste ${check.days} dygnen, som modellen inte fick lära sig av.`, `Checked against the last ${check.days} days, which the model was not allowed to learn from.`)}</p>
          <p data-testid="room-rest-check">
            <span className="font-medium">{t(`Överensstämmelse: ${match}.`, `Match: ${match}.`)}</span>{' '}
            {t('1,00 betyder att prognoslinjen och den uppmätta linjen är identiska. Varje 0,01 lägre är 0,01 °C mellan dem i genomsnitt, och 0,00 är 1 °C eller mer.',
              '1.00 means the forecast line and the measured line are identical. Every 0.01 less is 0.01 °C between them on average, and 0.00 is 1 °C or more.')}
          </p>
          <ChartContainer className="h-64 w-full min-w-0" config={{}} role="img" aria-label={t('Uppmätt temperatur och modellens prognos', 'Measured temperature and the model\'s forecast')}>
            <ComposedChart data={hours} margin={{ top: 10, right: 16, left: 0, bottom: 4 }}>
              <CartesianGrid className="stroke-border" />
              <XAxis dataKey="x" type="number" domain={span} ticks={ticks} tickFormatter={(hour: number) => day(hour * HOUR_MS)} />
              <YAxis type="number" width={64} domain={['auto', 'auto']} tickFormatter={(value: number) => number(value)} unit="°" />
              <Line dataKey="measured" type="linear" stroke={MEASURED} strokeWidth={1.25} dot={false} isAnimationActive={false} connectNulls={false} />
              <Line dataKey="model" type="linear" stroke={ACCENT} strokeWidth={2} dot={false} isAnimationActive={false} connectNulls={false} />
            </ComposedChart>
          </ChartContainer>
          <Key items={[{ colour: MEASURED, label: t('Uppmätt', 'Measured'), marker: 'line' }, { colour: ACCENT, label: t('Modellens prognos', 'The model\'s forecast'), marker: 'line' }]} />
          {(check.doors ?? []).map(door => {
            const label = t(`Dörren till ${name(door.peer)} — uppskattning från luftfuktighet`, `Door to ${name(door.peer)} — estimate from humidity`);
            // One point per hour and one more at the end, so that the last hour is drawn to its full width.
            const strip = [...door.open, door.open[door.open.length - 1] ?? null].map((open, index) => ({ x: check.start_hour + index,
              open: open === true ? 1 : null, shut: open === false ? 1 : null }));
            return <div key={door.peer} className="space-y-1" data-testid="room-rest-door-strip">
              <p className="text-xs font-medium">{label}</p>
              <ChartContainer className="h-8 w-full min-w-0" config={{}} role="img" aria-label={label}>
                <ComposedChart data={strip} margin={{ top: 0, right: 16, left: 0, bottom: 0 }}>
                  <XAxis dataKey="x" type="number" domain={span} ticks={ticks} hide />
                  <YAxis type="number" width={64} domain={[0, 1]} tick={false} axisLine={false} />
                  <Area dataKey="open" type="stepAfter" stroke="none" fill={ACCENT} fillOpacity={0.85} isAnimationActive={false} connectNulls={false} />
                  <Area dataKey="shut" type="stepAfter" stroke="none" fill={MEASURED} fillOpacity={0.25} isAnimationActive={false} connectNulls={false} />
                </ComposedChart>
              </ChartContainer>
              <Key items={[{ colour: ACCENT, label: t('Modellen räknade med öppen dörr', 'The model took the door to be open'), marker: 'circle' },
                { colour: 'hsl(var(--foreground) / 0.25)', label: t('Stängd', 'Shut'), marker: 'circle' }]} />
              <p className="text-xs text-muted-foreground">{t('Tomt där luftfuktigheten saknas. Prognosen ovan använder dörren som den var, timme för timme.',
                'Blank where the humidity is missing. The forecast above uses the door as it was, hour by hour.')}</p>
            </div>;
          })}
          <p className="text-xs text-muted-foreground">{t('Prognosen börjar om vart 24:e timme från den uppmätta temperaturen och använder den uppvärmning som faktiskt skedde.',
            'The forecast starts again every 24 hours from the measured temperature and uses the heating that actually happened.')}
            {check.connected === 'forecast' && <> {t('De anslutna rummens temperaturer tas inte från vad som uppmättes: de prognostiseras från rummens egen historik, som i en plan.',
              'The connected rooms\' temperatures are not taken from what was measured: they are forecast from the rooms\' own history, as in a plan.')}</>}</p>
          <RoomHeatBreakdown check={check} peers={view.peers} roomNames={roomNames} span={span} ticks={ticks} />
          {heated === 0 && <p data-testid="room-rest-electricity">
            <span className="font-medium">{t('El till uppvärmning.', 'Electricity for heating.')}</span>{' '}
            {t(`Värmaren gick inte under de här ${check.days} dygnen, så det finns ingen el att jämföra.`,
              `The heater did not run in these ${check.days} days, so there is no electricity to compare.`)}
          </p>}
          {check.metered_kwh !== null && check.model_kwh !== null && <>
            <p data-testid="room-rest-electricity">
              <span className="font-medium">{t('El till uppvärmning.', 'Electricity for heating.')}</span>{' '}
              {heated !== null && compared !== null && heated < compared
                ? t(`De ${heated} av ${compared} dygn då värmaren gick: uppmätt ${number(check.metered_kwh)} kWh.`,
                  `On the ${heated} of ${compared} days the heater ran: measured ${number(check.metered_kwh)} kWh.`)
                : t(`Uppmätt: ${number(check.metered_kwh)} kWh.`, `Measured: ${number(check.metered_kwh)} kWh.`)}{' '}
              {t(`Modellen säger att de uppmätta temperaturerna krävde ${number(check.model_kwh)} kWh.`,
                `The model says the measured temperatures needed ${number(check.model_kwh)} kWh.`)}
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
              {t(`Dygn utan stapel för modellen: värmaren värmde för mindre än ${number(check.heater_ran_kwh)} kWh, och då jämförs inte elen. Förbrukning i viloläge räknas inte som uppvärmning.`,
                `Days with no bar for the model: the heater heated for less than ${number(check.heater_ran_kwh)} kWh, and electricity is not compared then. Standby draw does not count as heating.`)}
            </p>}
            {below && <p className="text-xs text-muted-foreground" data-testid="room-rest-below-zero">
              {t('En stapel under noll: det dygnet blev rummet kallare än modellen väntar sig med värmaren av.',
                'A bar below zero: that day the room got colder than the model expects with the heater off.')}
            </p>}
          </>}
        </>}
    </div>
  </>;
}

/** The room's resting-temperature model in plain figures, with a check against what happened. */
export default function RoomRestModel({ homeId, roomId, roomNames = {} }: { homeId: string; roomId: string; roomNames?: Record<string, string> }) {
  const { t, language } = useLanguage();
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
  const [daysLeft, setDaysLeft] = useState<number | null>(null);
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
      if (complete) void refetch();
    });
    return () => { stop = true; };
  }, [waiting, homeId, roomId, refetch]);
  const since = query.data?.from_at ? new Date(query.data.from_at).toLocaleDateString(language, { day: 'numeric', month: 'short', year: 'numeric' }) : null;
  return <section aria-label={t('Rummets vilomodell', 'Room resting model')} className="min-w-0 space-y-3 rounded-md border p-4 text-sm">
    <div>
      <h3 className="font-semibold">{t('Så beter sig rummet', 'How this room behaves')}</h3>
      <p className="text-xs text-muted-foreground">{t('En ny modell som testas. Den används inte för planering ännu.', 'A new model being tested. It is not used for planning yet.')}</p>
    </div>
    {query.data ? <>
      <RestBody view={query.data} roomNames={roomNames} />
      {query.data.history && since && <p className="text-xs text-muted-foreground" data-testid="room-rest-history">
        {t(`Bygger på rummets sparade timhistorik sedan ${since}. Nyare timmar väger tyngre.`, `Built from the room's stored hourly history since ${since}. Recent hours count for more.`)}
        {daysLeft !== null && daysLeft > 0 && <span role="status">{' '}{t(`Läser in äldre historik: ${daysLeft} dygn kvar.`, `Reading older history: ${daysLeft} days to go.`)}</span>}
        {query.data.history.failed && <span role="status">{' '}{t('De senaste mätningarna kunde inte läggas till just nu.', 'The newest readings could not be added right now.')}</span>}
      </p>}
      <p className="text-xs text-muted-foreground">
        <button type="button" className="font-medium text-primary underline-offset-2 hover:underline disabled:opacity-60"
          disabled={exporting !== null && exporting !== 'failed'} onClick={download}>
          {t('Ladda ner alla rums timhistorik', 'Download every room\'s hourly history')}
        </button>
        {exporting === 'failed' ? <span role="alert">{' '}{t('Historiken kunde inte hämtas.', 'The history could not be fetched.')}</span>
          : exporting && <span role="status">{' '}{t(`Hämtar rum ${exporting.done} av ${exporting.total}…`, `Fetching room ${exporting.done} of ${exporting.total}…`)}</span>}
      </p>
    </>
      : <p role={query.isError ? 'alert' : 'status'} className="text-muted-foreground">
        {query.isPending ? t('Läser rummets historik…', 'Reading the room\'s history…')
          : t('Modellen är inte tillgänglig för det här rummet just nu.', 'The model is not available for this room right now.')}
      </p>}
  </section>;
}
