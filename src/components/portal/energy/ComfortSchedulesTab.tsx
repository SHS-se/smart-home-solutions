import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Check, ChevronDown,
  Clock3,
  Copy,
  Loader2,
  Save,
  ThermometerSun,
} from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { useLanguage } from '@/contexts/LanguageContext';
import { useToast } from '@/hooks/use-toast';
import { supabase } from '@/integrations/supabase/client';
import { cn } from '@/lib/utils';
import { useHomeTimeZone } from './HomeTimeZoneContext';
import { useShellTop } from '@/hooks/use-shell-top';
import ComfortTargetsCard from './ComfortTargetsCard';
import RoomRestModel from './RoomRestModel';
import { formatHomeStamp } from '@/lib/energy-shift/home-time';
import {
  COMFORT_MODES,
  comfortIntervals,
  isZoneComfortSchedule,
  quarterLabel,
  type ComfortDayType,
  type ComfortMode,
  type ZoneComfortSchedule,
} from '../../../../supabase/functions/_shared/comfort-schedule';
import { readRoomDewPoints, type RoomDewPoint } from '../../../../supabase/functions/_shared/room-dew-point';
import { DEW_POINT_SPREAD_C, dewPointProtectionC } from '../../../../supabase/functions/_shared/room-targets';

interface ComfortZone {
  id: string;
  name: string;
  controlledDevices: string[];
}

interface StoredComfortSchedule extends ZoneComfortSchedule {
  id: string;
  room_key: string;
  room_name: string;
  source: 'node_red_seed' | 'portal';
  updated_at: string;
}

const cloneSchedule = (schedule: ZoneComfortSchedule): ZoneComfortSchedule => ({
  weekday_modes: [...schedule.weekday_modes],
  weekend_modes: [...schedule.weekend_modes],
  off_temperature_c: schedule.off_temperature_c,
  low_temperature_c: schedule.low_temperature_c,
  high_temperature_c: schedule.high_temperature_c,
  off_above_dew_point: schedule.off_above_dew_point === true,
});

const sameSchedule = (
  left: ZoneComfortSchedule | undefined,
  right: ZoneComfortSchedule | undefined,
): boolean => {
  if (!left && !right) return true;
  return Boolean(
    left && right && JSON.stringify(cloneSchedule(left)) === JSON.stringify(cloneSchedule(right)),
  );
};

const modeClasses: Record<ComfortMode, string> = {
  off: 'bg-slate-200 hover:bg-slate-300 dark:bg-slate-800 dark:hover:bg-slate-700',
  'low-temp': 'bg-sky-300 hover:bg-sky-400 dark:bg-sky-800 dark:hover:bg-sky-700',
  'high-temp': 'bg-amber-400 hover:bg-amber-500 dark:bg-amber-500 dark:hover:bg-amber-400',
};

const ComfortSchedulesTab: React.FC<{
  customerId: string;
  homeId: string | null;
}> = ({ customerId, homeId }) => {
  const { t } = useLanguage();
  const homeTimeZone = useHomeTimeZone();
  const { toast } = useToast();
  const [zones, setZones] = useState<ComfortZone[]>([]);
  const [stored, setStored] = useState<Record<string, StoredComfortSchedule>>({});
  const [drafts, setDrafts] = useState<Record<string, ZoneComfortSchedule>>({});
  // Each room's dew point over the last day, for the rooms that measure humidity.
  const [dewPoints, setDewPoints] = useState<Map<string, RoomDewPoint>>(new Map());
  const [params] = useSearchParams();
  const roomFromLink = params.get('room');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [view, setView] = useState<'schedule' | 'model'>('schedule');
  const [brush, setBrush] = useState<ComfortMode>('high-temp');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const painting = useRef(false);
  const stickyTop = useShellTop();

  const modeLabel: Record<ComfortMode, string> = {
    off: t('Av / frostskydd', 'Off / frost protection'),
    'low-temp': t('Sänkt temperatur', 'Setback'),
    'high-temp': t('Komfort', 'Comfort'),
  };

  const load = useCallback(async () => {
    if (!customerId || !homeId) {
      setZones([]);
      setStored({});
      setDrafts({});
      setDewPoints(new Map());
      setSelectedId(null);
      return;
    }
    setLoading(true);
    setError(null);
    const [deviceResult, scheduleResult, dewResult] = await Promise.all([
      supabase
        .from('energy_optimisation_devices')
        .select('mapping_summary')
        .eq('customer_id', customerId)
        .eq('home_id', homeId)
        .eq('planning_role_override', 'controllable')
        .in('control_type_override', ['setpoint', 'switch_schedule'])
        .eq('mapping_status', 'ready')
        .in('mapped_control_type', ['setpoint', 'switch_schedule'])
        .is('retired_at', null)
        .order('name'),
      supabase
        .from('energy_optimisation_comfort_schedules')
        .select('id, room_key, room_name, weekday_modes, weekend_modes, off_temperature_c, low_temperature_c, high_temperature_c, off_above_dew_point, source, updated_at')
        .eq('customer_id', customerId)
        .eq('home_id', homeId),
      supabase.rpc('get_energy_room_dew_points', { p_home_id: homeId }),
    ]);
    // A dew point that cannot be read leaves every room on its Off temperature here, as it does in a plan.
    setDewPoints(dewResult.error ? new Map() : readRoomDewPoints(dewResult.data, Date.now()));
    if (deviceResult.error || scheduleResult.error) {
      setError((deviceResult.error ?? scheduleResult.error)?.message ?? t(
        'Komfortschemat kunde inte läsas.',
        'The comfort schedule could not be loaded.',
      ));
      setLoading(false);
      return;
    }

    const grouped = new Map<string, ComfortZone>();
    for (const device of deviceResult.data ?? []) {
      const summary = device.mapping_summary && typeof device.mapping_summary === 'object' && !Array.isArray(device.mapping_summary)
        ? device.mapping_summary as Record<string, unknown>
        : {};
      const roomKey = typeof summary.room_key === 'string' ? summary.room_key : '';
      const roomName = typeof summary.room_name === 'string' ? summary.room_name : '';
      const controlled = Array.isArray(summary.controlled_devices)
        ? summary.controlled_devices.filter((value): value is string => typeof value === 'string')
        : [];
      if (!roomKey || !roomName || controlled.length === 0) continue;
      const room = grouped.get(roomKey) ?? {
        id: roomKey,
        name: roomName,
        controlledDevices: [],
      };
      room.controlledDevices = [...new Set([...room.controlledDevices, ...controlled])].sort();
      grouped.set(roomKey, room);
    }
    const rowsByRoom = new Map(
      (scheduleResult.data ?? []).map(row => [row.room_key, row]),
    );
    // Stored schedules survive equipment changes; only current planned controls
    // make a room available in the comfort editor.
    const nextZones = [...grouped.values()].sort((left, right) => left.name.localeCompare(right.name));
    const nextStored: Record<string, StoredComfortSchedule> = {};
    const nextDrafts: Record<string, ZoneComfortSchedule> = {};
    const missing: string[] = [];
    for (const zone of nextZones) {
      const row = rowsByRoom.get(zone.id);
      const candidate = row && {
        weekday_modes: row.weekday_modes,
        weekend_modes: row.weekend_modes,
        off_temperature_c: Number(row.off_temperature_c),
        low_temperature_c: Number(row.low_temperature_c),
        high_temperature_c: Number(row.high_temperature_c),
        off_above_dew_point: row.off_above_dew_point !== false,
      };
      if (!row || !isZoneComfortSchedule(candidate)) {
        missing.push(zone.name);
        continue;
      }
      const schedule: StoredComfortSchedule = {
        id: row.id,
        room_key: row.room_key,
        room_name: row.room_name,
        source: row.source as StoredComfortSchedule['source'],
        updated_at: row.updated_at,
        ...candidate,
      };
      nextStored[zone.id] = schedule;
      nextDrafts[zone.id] = cloneSchedule(schedule);
    }
    setZones(nextZones);
    setStored(nextStored);
    setDrafts(nextDrafts);
    setSelectedId(current => (
      roomFromLink ? nextZones.find(zone => zone.id === roomFromLink)?.id ?? null
        : current && nextDrafts[current] ? current : nextZones.find(zone => nextDrafts[zone.id])?.id ?? null
    ));
    if (missing.length > 0) {
      setError(t(
        `Komfortschema saknas för ${missing.join(', ')}. Kontrollera rumsinställningarna för värmaren under Enheter i SHS-appen.`,
        `A comfort schedule is missing for ${missing.join(', ')}. Review the heater’s room settings under Devices in the SHS app.`,
      ));
    }
    setLoading(false);
  }, [customerId, homeId, roomFromLink, t]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const stopPainting = () => { painting.current = false; };
    window.addEventListener('pointerup', stopPainting);
    window.addEventListener('pointercancel', stopPainting);
    return () => {
      window.removeEventListener('pointerup', stopPainting);
      window.removeEventListener('pointercancel', stopPainting);
    };
  }, []);

  const selectedZone = zones.find(zone => zone.id === selectedId) ?? null;
  const draft = selectedId ? drafts[selectedId] : undefined;
  const saved = selectedId ? stored[selectedId] : undefined;
  const canEdit = Boolean(selectedZone?.controlledDevices.length);
  // Dew point protection applies to a room that measures humidity; the box means nothing in any other.
  const dew = selectedId ? dewPoints.get(selectedId) : undefined;
  const aboveDewPoint = Boolean(draft?.off_above_dew_point && dew?.measured);
  const heldAt = draft && aboveDewPoint ? dewPointProtectionC(draft, dew?.dew_point_c) : null;
  const dirty = !sameSchedule(draft, saved);
  const dirtyCount = zones.filter(zone => !sameSchedule(drafts[zone.id], stored[zone.id])).length;
  const temperaturesValid = Boolean(
    draft &&
    [draft.off_temperature_c, draft.low_temperature_c, draft.high_temperature_c]
      .every(value => Number.isFinite(value) && value >= 5 && value <= 30) &&
    draft.off_temperature_c <= draft.low_temperature_c &&
    draft.low_temperature_c <= draft.high_temperature_c,
  );

  const updateDraft = (updater: (current: ZoneComfortSchedule) => ZoneComfortSchedule) => {
    if (!selectedId || !canEdit) return;
    setDrafts(current => ({
      ...current,
      [selectedId]: updater(current[selectedId]),
    }));
  };

  const paint = (dayType: ComfortDayType, quarter: number) => updateDraft(current => {
    const field = `${dayType}_modes` as const;
    if (current[field][quarter] === brush) return current;
    const modes = [...current[field]];
    modes[quarter] = brush;
    return { ...current, [field]: modes };
  });

  const copyDay = (from: ComfortDayType, to: ComfortDayType) => updateDraft(current => ({
    ...current,
    [`${to}_modes`]: [...current[`${from}_modes`]],
  }));

  const save = async () => {
    if (!canEdit || !selectedId || !draft || !temperaturesValid) return;
    setSaving(true);
    const { data, error: saveError } = await supabase.rpc(
      'set_energy_room_comfort_schedule',
      {
        p_home_id: homeId,
        p_room_key: selectedId,
        p_weekday_modes: draft.weekday_modes,
        p_weekend_modes: draft.weekend_modes,
        p_off_temperature_c: draft.off_temperature_c,
        p_low_temperature_c: draft.low_temperature_c,
        p_high_temperature_c: draft.high_temperature_c,
        p_off_above_dew_point: draft.off_above_dew_point === true,
      },
    );
    if (saveError) {
      toast({
        title: t('Kunde inte spara komfortschemat', 'Could not save the comfort schedule'),
        description: saveError.message,
        variant: 'destructive',
      });
    } else {
      const row = data as unknown as StoredComfortSchedule;
      setStored(current => ({
        ...current,
        [selectedId]: {
          ...current[selectedId],
          ...cloneSchedule(draft),
          source: 'portal',
          updated_at: row?.updated_at ?? new Date().toISOString(),
        },
      }));
      toast({
        title: t('Komfortschemat sparades', 'Comfort schedule saved'),
        description: t(
          'Nästa energiplan använder den nya rutinen.',
          'The next energy plan will use the new routine.',
        ),
      });
    }
    setSaving(false);
  };

  if (!homeId) {
    return <p className="py-12 text-sm text-muted-foreground">{t(
      'Välj ett hem för att redigera komfortschemat.',
      'Select a home to edit its comfort schedule.',
    )}</p>;
  }
  if (loading) {
    return <div className="flex items-center gap-2 py-12 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{t('Laddar komfortschema…', 'Loading comfort schedule…')}</div>;
  }

  // On a phone the room and the view are chosen in one bar that stays at the top, and a room's model is read
  // without the page's frames and introduction around it. From `md` up the page is laid out as before.
  const modelView = view === 'model' && Boolean(selectedZone);

  return (
    <div className="space-y-4">
      <div className={cn(modelView && 'hidden md:block')}><ComfortTargetsCard key={homeId} customerId={customerId} homeId={homeId} /></div>
      {error && (
        <Alert variant="destructive">
          <AlertTitle>{t('Komfortschemat behöver åtgärdas', 'The comfort schedule needs attention')}</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <Card className="max-md:border-0 max-md:bg-transparent max-md:shadow-none">
        <CardHeader className={cn('pb-3 max-md:px-0', modelView && 'hidden md:flex')}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <CardTitle className="flex items-center gap-2 text-lg">
                <Clock3 className="h-5 w-5" />
                {t('När ska rummen vara varma?', 'When should rooms be warm?')}
              </CardTitle>
              <p className="mt-1 max-w-3xl text-sm text-muted-foreground">
                {t(
                  'Måla den vanliga veckorytmen för varje rum. Komfort är en deadline: rummet ska ha nått temperaturen när den första gula kvarten börjar. Planeraren får förvärma under sänkt temperatur och fördelar uppvärmningen mellan rummen för att undvika onödiga effekttoppar.',
                  'Paint the usual weekly rhythm for each room. Comfort is a deadline: the room should have reached the temperature when the first yellow quarter begins. The planner may preheat during Setback and spreads heating across rooms to avoid unnecessary power peaks.',
                )}
              </p>
            </div>
            <div className="flex items-center gap-2">
              {dirtyCount > 0 && <Badge variant="outline">{dirtyCount} {t('osparade', 'unsaved')}</Badge>}
              <Badge variant="secondary">{zones.length} {t('rum', 'rooms')}</Badge>
            </div>
          </div>
        </CardHeader>
        <CardContent className="max-md:p-0">
          {roomFromLink && !selectedZone && (
            <p role="status" className="mb-4 text-sm text-muted-foreground">{t(
              'Rummet i länken har inget komfortschema här.',
              'The room in this link has no comfort schedule here.',
            )}</p>
          )}
          {zones.length === 0 ? (
            <div className="rounded-lg border border-dashed p-8 text-center">
              <ThermometerSun className="mx-auto h-8 w-8 text-muted-foreground" />
              <p className="mt-3 font-medium">{t('Inga komfortzoner ännu', 'No comfort zones yet')}</p>
              <p className="mt-1 text-sm text-muted-foreground">
                {t(
                  'Välj Styrbar · Börvärde för en eller flera värmeenheter på fliken Enheter och tilldela deras styrdon till ett Home Assistant-rum. Då skapas ett gemensamt rumsschema automatiskt.',
                  'Choose Controllable · Setpoint for one or more heating devices on the Devices tab, then assign their actuators to a Home Assistant room. One shared room schedule will be created automatically.',
                )}
              </p>
            </div>
          ) : (
            <div className="grid min-w-0 md:grid-cols-[minmax(10rem,13rem)_minmax(0,1fr)] md:overflow-hidden md:rounded-lg md:border">
              <div className="sticky z-20 -mx-4 flex items-center gap-2 border-b bg-background/95 px-4 py-2 backdrop-blur-sm md:hidden" style={{ top: stickyTop }} data-testid="room-bar">
                <div className="relative min-w-0 flex-1">
                  <select aria-label={t('Rum', 'Room')} value={selectedId ?? ''} onChange={event => setSelectedId(event.target.value)}
                    className="min-h-11 w-full appearance-none truncate rounded-md bg-transparent pr-7 text-lg font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    {!selectedZone && <option value="">{t('Välj rum', 'Choose a room')}</option>}
                    {zones.map(zone => <option key={zone.id} value={zone.id}>{zone.name}{sameSchedule(drafts[zone.id], stored[zone.id]) ? '' : ` • ${t('osparat', 'unsaved')}`}</option>)}
                  </select>
                  <ChevronDown aria-hidden className="pointer-events-none absolute right-1 top-1/2 h-5 w-5 -translate-y-1/2" />
                </div>
                {selectedZone && <div className="flex shrink-0 rounded-lg bg-muted p-1" role="group" aria-label={t('Rumsvyer', 'Room views')}>
                  {([['schedule', t('Schema', 'Schedule')], ['model', t('Modell', 'Model')]] as const).map(([key, label]) =>
                    <button key={key} type="button" aria-pressed={view === key} onClick={() => setView(key)}
                      className={cn('min-h-10 rounded-md px-3 text-sm', view === key ? 'bg-background font-medium shadow-sm' : 'text-muted-foreground')}>{label}</button>)}
                </div>}
              </div>
              <nav aria-label={t('Rum', 'Rooms')} className="hidden space-y-1 bg-muted/25 p-3 md:block md:border-r">
                <p className="mb-2 px-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('Rum', 'Rooms')}</p>
                <div className="space-y-1">
                  {zones.map(zone => (
                    <Button
                      key={zone.id}
                      type="button"
                      variant={selectedId === zone.id ? 'secondary' : 'ghost'}
                      className="h-auto min-h-11 w-full min-w-0 justify-start px-3 py-2"
                      aria-current={selectedId === zone.id ? 'true' : undefined}
                      onClick={() => setSelectedId(zone.id)}
                    >
                      <span className="truncate">{zone.name}</span>
                      {!sameSchedule(drafts[zone.id], stored[zone.id])
                        ? <span className="ml-auto h-2 w-2 rounded-full bg-amber-500" title={t('Osparade ändringar', 'Unsaved changes')} />
                        : <Check className="ml-auto h-3.5 w-3.5 text-emerald-600" />}
                    </Button>
                  ))}
                </div>
              </nav>
              <section className="min-w-0 space-y-4 py-4 md:p-6" aria-label={t('Valt rum', 'Selected room')}>
              {selectedZone && <>
                <h2 className="text-xl font-semibold max-md:sr-only">{selectedZone.name}</h2>
                <div className="hidden gap-2 border-b md:flex" aria-label={t('Rumsvyer', 'Room views')}>
                  <Button type="button" variant={view === 'schedule' ? 'secondary' : 'ghost'} aria-pressed={view === 'schedule'}
                    onClick={() => setView('schedule')}>{t('Komfortschema', 'Comfort schedule')}</Button>
                  <Button type="button" variant={view === 'model' ? 'secondary' : 'ghost'} aria-pressed={view === 'model'}
                    onClick={() => setView('model')}>{t('Modell', 'Model')}</Button>
                </div>
                {view === 'model' && homeId && <RoomRestModel homeId={homeId} roomId={selectedZone.id}
                  roomNames={Object.fromEntries(zones.map(zone => [zone.id, zone.name]))} />}
              </>}
              {view === 'schedule' && selectedZone && !canEdit && (
                <p className="mb-3 text-sm text-muted-foreground">
                  {t('Schemat är sparat. En planerad värmare behöver vara klar innan du kan ändra det.',
                    'This schedule is saved. A planned heater must be ready before you can edit it.')}
                </p>
              )}
              {view === 'schedule' && selectedZone && draft && saved && (
                <div className="min-w-0 space-y-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <p className="text-xs text-muted-foreground">
                        {saved.source === 'node_red_seed'
                          ? t('Startvärden från det befintliga Node-RED-schemat', 'Initial values from the existing Node-RED schedule')
                          : `${t('Senast ändrad', 'Last changed')} ${formatHomeStamp(saved.updated_at, homeTimeZone)}`}
                      </p>
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <span className="mr-1 text-xs text-muted-foreground">{t('Planerade styrenheter:', 'Planned controls:')}</span>
                        {selectedZone.controlledDevices.map(device => (
                          <Badge key={device} variant="secondary" className="font-normal">{device}</Badge>
                        ))}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      {dirty && <Badge variant="outline">{t('Osparat', 'Unsaved')}</Badge>}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!dirty || saving}
                        onClick={() => updateDraft(() => cloneSchedule(saved))}
                      >
                        {t('Ångra', 'Discard')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        disabled={!canEdit || !dirty || !temperaturesValid || saving}
                        onClick={() => void save()}
                      >
                        {saving ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                        {t('Spara', 'Save')}
                      </Button>
                    </div>
                  </div>

                  <div className="grid gap-3 sm:grid-cols-3">
                    {([
                      ['off_temperature_c', 'off'] as const,
                      ['low_temperature_c', 'low-temp'] as const,
                      ['high_temperature_c', 'high-temp'] as const,
                    ]).map(([field, mode]) => {
                      const off = field === 'off_temperature_c';
                      // While the box is ticked the room is held above its dew point, never below the Off temperature:
                      // the field stays the household's own figure and is then the least the room is held at.
                      const least = off && aboveDewPoint;
                      return (
                      <div key={field} className="flex flex-col rounded-lg border p-3">
                        {/* In a narrow card the box drops under the name; the cards stay one height and their fields one line. */}
                        <div className="flex min-h-5 flex-wrap items-center justify-between gap-x-2 gap-y-1">
                          <Label htmlFor={`${selectedId}-${field}`} className="flex items-center gap-2 text-xs">
                            <span className={cn('h-3 w-3 shrink-0 rounded-sm', modeClasses[mode])} />
                            {modeLabel[mode]}
                          </Label>
                          {off && (
                            <span
                              className="flex min-w-0 items-center gap-1.5"
                              title={!dew?.measured
                                ? t('Kräver en fuktgivare för rummet i SHS-appen.', 'Needs a humidity sensor for this room in the SHS app.')
                                : heldAt !== null
                                  ? t(`Rummet hålls ${DEW_POINT_SPREAD_C} °C över sin daggpunkt det senaste dygnet (${dew.dew_point_c!.toFixed(1)} °C), aldrig under Av-temperaturen: just nu ${heldAt.toFixed(1)} °C.`,
                                    `The room is held ${DEW_POINT_SPREAD_C} °C above its dew point over the last day (${dew.dew_point_c!.toFixed(1)} °C), never below the Off temperature: ${heldAt.toFixed(1)} °C now.`)
                                  : t('Rummets fuktvärden för det senaste dygnet saknas; Av-temperaturen gäller tills de finns igen.',
                                    'The room has no humidity readings for the last day; the Off temperature applies until it has.')}
                            >
                              <Checkbox
                                id={`${selectedId}-above-dew-point`}
                                className="h-3.5 w-3.5 shrink-0"
                                disabled={!canEdit || !dew?.measured}
                                checked={aboveDewPoint}
                                onCheckedChange={checked => updateDraft(current => ({ ...current, off_above_dew_point: checked === true }))}
                              />
                              <Label htmlFor={`${selectedId}-above-dew-point`} className="min-w-0 text-xs font-normal leading-tight text-muted-foreground">
                                {t('över daggpunkt', 'above dew point')}
                              </Label>
                            </span>
                          )}
                        </div>
                        <div className="mt-auto flex items-center gap-2 pt-2">
                          {least && <span className="text-sm text-muted-foreground">{t('lägst', 'min')}</span>}
                          <Input
                            id={`${selectedId}-${field}`}
                            disabled={!canEdit}
                            type="number"
                            min={5}
                            max={30}
                            step={0.5}
                            value={draft[field]}
                            title={least ? t('Lägsta temperatur rummet hålls vid i Av-läge.', 'The lowest temperature the room is held at in Off mode.') : undefined}
                            className="h-9 tabular-nums"
                            onChange={event => {
                              const value = Number(event.target.value);
                              if (Number.isFinite(value)) updateDraft(current => ({ ...current, [field]: value }));
                            }}
                          />
                          <span className="text-sm text-muted-foreground">°C</span>
                        </div>
                      </div>
                      );
                    })}
                  </div>
                  {!temperaturesValid && (
                    <p className="text-xs text-destructive">{t(
                      'Temperaturerna måste ligga mellan 5 och 30 °C i ordningen Av ≤ Sänkt ≤ Komfort.',
                      'Temperatures must be between 5 and 30 °C in the order Off ≤ Setback ≤ Comfort.',
                    )}</p>
                  )}

                  <div className="rounded-lg border bg-muted/20 p-3">
                    <p className="mb-2 text-xs font-medium">{t('Pensel', 'Brush')}</p>
                    <div className="flex flex-wrap gap-2" role="group" aria-label={t('Välj temperaturläge', 'Choose temperature mode')}>
                      {COMFORT_MODES.map(mode => (
                        <Button
                          key={mode}
                          type="button"
                          size="sm"
                          variant={brush === mode ? 'default' : 'outline'}
                          aria-pressed={brush === mode}
                          onClick={() => setBrush(mode)}
                        >
                          <span className={cn('mr-2 h-3 w-3 rounded-sm', modeClasses[mode])} />
                          {modeLabel[mode]}
                        </Button>
                      ))}
                    </div>
                    <p className="mt-2 text-xs text-muted-foreground">{t(
                      'Klicka eller dra över tidsbandet. En gul ruta sätter ett komfortmål när kvarten börjar; måla flera i rad för att hålla rummet varmt.',
                      'Click or drag across a time band. One yellow cell sets a comfort target when its quarter begins; paint several in a row to keep the room warm.',
                    )}</p>
                  </div>

                  {(['weekday', 'weekend'] as ComfortDayType[]).map(dayType => {
                    const modes = draft[`${dayType}_modes`];
                    const periods = comfortIntervals(modes)
                      .filter(interval => interval.mode === 'high-temp')
                      .map(interval => `${quarterLabel(interval.start_quarter)}–${quarterLabel(interval.end_quarter)}`);
                    return (
                      <div key={dayType} className="space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <p className="font-medium">{dayType === 'weekday' ? t('Vardagar', 'Weekdays') : t('Helg', 'Weekend')}</p>
                            <p className="text-xs text-muted-foreground">
                              {periods.length > 0 ? periods.join(', ') : t('Inget komfortmål', 'No comfort target')}
                            </p>
                          </div>
                          <Button
                            type="button"
                            disabled={!canEdit}
                            size="sm"
                            variant="ghost"
                            onClick={() => copyDay(dayType === 'weekday' ? 'weekend' : 'weekday', dayType)}
                          >
                            <Copy className="mr-2 h-3.5 w-3.5" />
                            {dayType === 'weekday' ? t('Kopiera från helg', 'Copy weekend') : t('Kopiera från vardag', 'Copy weekdays')}
                          </Button>
                        </div>
                        <div className="overflow-x-auto pb-1">
                          <div className="min-w-[720px]">
                            <div className="mb-1 grid grid-cols-8 text-[10px] tabular-nums text-muted-foreground" aria-hidden="true">
                              {[0, 3, 6, 9, 12, 15, 18, 21].map(hour => <span key={hour}>{String(hour).padStart(2, '0')}:00</span>)}
                            </div>
                            <div
                              className="grid overflow-hidden rounded-md border"
                              style={{ gridTemplateColumns: 'repeat(96, minmax(7px, 1fr))', touchAction: 'none' }}
                              role="grid"
                              aria-label={`${dayType === 'weekday' ? t('Vardagar', 'Weekdays') : t('Helg', 'Weekend')} · ${selectedZone.name}`}
                              onPointerLeave={() => { painting.current = false; }}
                            >
                              <TooltipProvider delayDuration={0} skipDelayDuration={0}>
                                {modes.map((mode, quarter) => (
                                  <Tooltip key={quarter}>
                                    <TooltipTrigger asChild>
                                      <button
                                        type="button"
                                        disabled={!canEdit}
                                        role="gridcell"
                                        aria-label={`${quarterLabel(quarter)}–${quarterLabel(quarter + 1)}: ${modeLabel[mode]}`}
                                        className={cn(
                                          'h-10 border-r border-background/50 outline-none focus-visible:relative focus-visible:z-10 focus-visible:ring-2 focus-visible:ring-ring',
                                          quarter % 4 === 3 && 'border-r-foreground/20',
                                          modeClasses[mode],
                                        )}
                                        onClick={() => paint(dayType, quarter)}
                                        onPointerDown={event => {
                                          event.preventDefault();
                                          painting.current = true;
                                          paint(dayType, quarter);
                                        }}
                                        onPointerEnter={() => {
                                          if (painting.current) paint(dayType, quarter);
                                        }}
                                      />
                                    </TooltipTrigger>
                                    <TooltipContent side="bottom" className="tabular-nums">
                                      {quarterLabel(quarter)}–{quarterLabel(quarter + 1)} · {modeLabel[mode]}
                                    </TooltipContent>
                                  </Tooltip>
                                ))}
                              </TooltipProvider>
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              </section>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
};

export default ComfortSchedulesTab;
