import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useLanguage } from '@/contexts/LanguageContext';
import { supabase } from '@/integrations/supabase/client';
import { readHouseRestView } from '@/lib/energy-shift/house-rest-view';
import { roomKeyLabel } from '@/lib/energy-shift/room-rest-view';

function Figure({ title, value, children }: { title: string; value: string; children?: ReactNode }) {
  return <div className="rounded-md border p-3">
    <div className="text-xs text-muted-foreground">{title}</div>
    <div className="text-2xl font-semibold">{value}</div>
    {children && <p className="text-xs text-muted-foreground">{children}</p>}
  </div>;
}

/**
 * How the house as a whole cools, in plain figures from the home's stored fit. A plan uses it for connected
 * rooms in Off mode. The browser draws the figures as given and fits nothing.
 */
export default function HouseRestModel({ homeId, roomId, roomNames = {} }: { homeId: string; roomId: string; roomNames?: Record<string, string> }) {
  const { t, language } = useLanguage();
  const query = useQuery({
    queryKey: ['house-rest-model', homeId],
    queryFn: async ({ signal }) => {
      const { data, error } = await supabase.functions.invoke('energy-room-diagnostics', { body: { home_id: homeId, room_key: roomId, view: 'house' }, signal });
      if (error) throw error;
      return readHouseRestView(data);
    },
  });
  const view = query.data ?? null, now = view?.now ?? null;
  const degrees = (value: number) => value.toLocaleString(language, { maximumFractionDigits: 0 });
  const rate = (value: number) => value.toLocaleString(language, value >= 1 ? { maximumFractionDigits: 1 } : { maximumSignificantDigits: 1 });
  const kwh = (value: number) => value.toLocaleString(language, { maximumFractionDigits: value < 10 ? 1 : 0 });
  const name = (key: string) => roomNames[key] ?? roomKeyLabel(key);
  const change = now?.unheated_change_c_per_h ?? 0, steady = Math.abs(change) < 0.005;
  const since = view ? new Date(view.from_at).toLocaleDateString(language, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
  return <section aria-label={t('Huset som helhet', 'The house as a whole')} className="min-w-0 space-y-3 rounded-md border p-4 text-sm" data-testid="house-rest">
    <h3 className="font-semibold">{t('Huset som helhet', 'The house as a whole')}</h3>
    {query.isPending ? <p role="status" className="text-muted-foreground">{t('Läser husets modell…', 'Reading the house\'s model…')}</p>
      : query.isError ? <p role="alert" className="text-muted-foreground">{t('Husets modell är inte tillgänglig just nu.', 'The house\'s model is not available right now.')}</p>
        : !view || !now ? <p role="status" className="text-muted-foreground" data-testid="house-rest-pending">
          {t('Hur huset svalnar har inte lärts in ännu. Det görs en gång per dygn från rummens sparade timhistorik. Tills dess räknar en plan med att ett anslutet rum i Av-läge står kvar vid sin nuvarande temperatur.',
            'How the house cools has not been learned yet. It is learned once a day from the rooms\' stored hourly history. Until then a plan takes a connected room in Off mode to stay at its present temperature.')}
        </p>
          : <>
            <div className={now.hold_kwh_per_day !== null ? 'grid gap-3 md:grid-cols-3' : 'grid gap-3 sm:grid-cols-2'}>
              <Figure title={t('Utan uppvärmning', 'With no heating')}
                value={steady ? t('Håller sig stilla', 'Holds steady')
                  : change < 0 ? t(`Svalnar ${rate(-change)} °C per timme`, `Cools ${rate(-change)} °C per hour`)
                    : t(`Värms ${rate(change)} °C per timme`, `Warms ${rate(change)} °C per hour`)}>
                <span data-testid="house-rest-now">{t(`Huset ${degrees(now.house_c)} °C, ute ${degrees(now.outdoor_c)} °C. Stannar vid ${degrees(now.rest_c)} °C.`,
                  `House ${degrees(now.house_c)} °C, outdoors ${degrees(now.outdoor_c)} °C. Levels off at ${degrees(now.rest_c)} °C.`)}</span>
              </Figure>
              <Figure title={t('Efter tre dygn utan uppvärmning', 'After three days with no heating')} value={`${degrees(now.after_three_days_c)} °C`}>
                <span data-testid="house-rest-after">{t(`${degrees(now.after_day_c)} °C efter ett dygn, med ${degrees(now.outdoor_c)} °C ute.`,
                  `${degrees(now.after_day_c)} °C after one day, at ${degrees(now.outdoor_c)} °C outdoors.`)}</span>
              </Figure>
              {now.hold_kwh_per_day !== null && <Figure title={t(`Hålla ${degrees(now.house_c)} °C vid ${degrees(now.outdoor_c)} °C ute`, `Keeping ${degrees(now.house_c)} °C at ${degrees(now.outdoor_c)} °C outdoors`)}
                value={now.hold_kwh_per_day === 0 ? t('Ingen uppvärmning', 'No heating needed') : t(`${kwh(now.hold_kwh_per_day)} kWh per dygn`, `${kwh(now.hold_kwh_per_day)} kWh per day`)}>
                <span data-testid="house-rest-hold">{t('All uppmätt rumsvärme tillsammans.', 'All metered room heating together.')}</span>
              </Figure>}
            </div>
            <p className="text-xs text-muted-foreground" data-testid="house-rest-basis">
              {t(`Huset är medelvärdet av ${view.rooms} rums termometrar. Lärt en gång per dygn från rummens sparade timhistorik sedan ${since}, mot utetemperaturen och all uppmätt rumsvärme. Nyare timmar väger tyngre.`,
                `The house is the mean of ${view.rooms} rooms' thermometers. Learned once a day from the rooms' stored hourly history since ${since}, against the outdoor temperature and all metered room heating. Recent hours count for more.`)}
            </p>
            <p className="text-xs text-muted-foreground" data-testid="house-rest-planning">
              {t('En plan använder detta för anslutna rum i Av-läge eller under semesterläge: rummet antas svalna så här från sin nuvarande temperatur, som om inget värmde det, i stället för att stå kvar där det är. Det antas aldrig vara varmare än planen räknade med förut.',
                'A plan uses this for connected rooms in Off mode or during vacation mode: the room is taken to cool like this from its present temperature, as if nothing heated it, instead of staying where it is. It is never taken to be warmer than the plan took it before.')}
              {view.steady_rooms.length > 0 && <>{' '}<span data-testid="house-rest-steady">{t(`Rum som enligt sin egen historik håller temperaturen bättre än huset antas svalna långsammare eller mindre: ${view.steady_rooms.map(name).join(', ')}.`,
                `Rooms whose own history shows them keeping their temperature better than the house are taken to cool more slowly or less far: ${view.steady_rooms.map(name).join(', ')}.`)}</span></>}
            </p>
          </>}
  </section>;
}
