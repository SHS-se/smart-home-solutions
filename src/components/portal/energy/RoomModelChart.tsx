import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { Button } from '@/components/ui/button';
import { useLanguage } from '@/contexts/LanguageContext';
import { linearScale, niceTicks, spansOf } from '@/lib/energy-shift/plan-chart-geometry';
import { clampWindow, hourlyPath, pinchWindow, zoomWindow, type HourWindow } from '@/lib/energy-shift/room-model-chart';
import { midnightTicks } from '@/lib/energy-shift/room-rest-view';
import { useHomeTimeZone } from './HomeTimeZoneContext';

export interface RoomModelLine { key: string; label: string; colour: string; values: readonly (number | null)[]; strong?: boolean; /** A forecast that starts again every 24 hours. */ restarts?: boolean }
export interface RoomDoorStrip { label: string; open: readonly (boolean | null)[] }

const LEFT = 36, RIGHT = 8, TOP = 8, BOTTOM = 24, STRIP = 16;
const HOUR_MS = 3_600_000;

/**
 * Temperatures over the checked days. The value under the cursor is shown above the chart by the caller, so
 * a finger never covers it. One finger sideways reads along the chart and up or down scrolls the page; two
 * fingers zoom and move the days inside the chart, which keeps its size. A tap or click picks an hour.
 */
export function RoomModelChart({ startHour, lines, doors = [], selected, selectedDay, onSelect, label, describe }: {
  startHour: number; lines: RoomModelLine[]; doors?: RoomDoorStrip[]; selected: number; selectedDay: number | null;
  onSelect: (index: number) => void; label: string; describe: (index: number) => string;
}) {
  const { t, language } = useLanguage(), timeZone = useHomeTimeZone();
  const box = useRef<HTMLDivElement>(null), svg = useRef<SVGSVGElement>(null);
  const count = lines[0]?.values.length ?? 0;
  const [width, setWidth] = useState(0), [wanted, setWanted] = useState<HourWindow>({ from: 0, to: Math.max(1, count - 1) });
  useEffect(() => setWanted({ from: 0, to: Math.max(1, count - 1) }), [count, startHour]);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    const measure = () => setWidth(node.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const plot = Math.max(1, width - LEFT - RIGHT), base = width >= 640 ? 300 : 236, height = base + doors.length * (STRIP + 6);
  const view = clampWindow(wanted, count), zoomed = view.to - view.from < count - 1.5;
  const x = linearScale([view.from, view.to], [LEFT, LEFT + plot]);
  // The axis covers what is shown, so a zoomed chart uses its whole height.
  const shown = lines.flatMap(line => line.values.slice(Math.floor(view.from), Math.ceil(view.to) + 1)).filter((value): value is number => value !== null);
  const low = shown.length ? Math.min(...shown) : 0, high = shown.length ? Math.max(...shown) : 1, room = Math.max(0.5, (high - low) * 0.06);
  const y = linearScale([low - room, high + room], [base - BOTTOM, TOP]);
  const days = (view.to - view.from) / 24, every = Math.max(1, Math.ceil(days / Math.max(2, Math.floor(plot / 64))));
  const ticks = midnightTicks(startHour + Math.ceil(view.from), startHour + Math.floor(view.to), timeZone, every);

  // Read by the touch handlers, which are attached once and must not see the values of an earlier render.
  const state = useRef({ view, plot, count, onSelect });
  state.current = { view, plot, count, onSelect };
  const pick = (clientX: number) => {
    const bounds = svg.current?.getBoundingClientRect(), now = state.current;
    if (!bounds) return;
    const index = now.view.from + (clientX - bounds.left - LEFT) / now.plot * (now.view.to - now.view.from);
    now.onSelect(Math.round(Math.min(now.view.to, Math.max(now.view.from, index))));
  };
  const picker = useRef(pick), drawn = width > 0;
  picker.current = pick;

  useEffect(() => {
    const node = svg.current;
    if (!node) return;
    let one: { x: number; y: number; mode: 'undecided' | 'read' | 'scroll' } | null = null;
    let two: { began: [number, number]; window: HourWindow } | null = null, pinched = false;
    const pair = (touches: TouchList): [number, number] => { const left = node.getBoundingClientRect().left; return [touches[0].clientX - left, touches[1].clientX - left]; };
    const start = (event: TouchEvent) => {
      if (event.touches.length === 2) { event.preventDefault(); one = null; pinched = true; two = { began: pair(event.touches), window: state.current.view }; }
      else if (event.touches.length === 1 && !pinched) one = { x: event.touches[0].clientX, y: event.touches[0].clientY, mode: 'undecided' };
    };
    const move = (event: TouchEvent) => {
      if (two && event.touches.length >= 2) {
        event.preventDefault();
        setWanted(pinchWindow(two.window, state.current.count, two.began, pair(event.touches), LEFT, state.current.plot));
      } else if (one) {
        const touch = event.touches[0], across = Math.abs(touch.clientX - one.x), along = Math.abs(touch.clientY - one.y);
        if (one.mode === 'undecided' && Math.max(across, along) > 6) one.mode = across > along ? 'read' : 'scroll';
        if (one.mode === 'read') { event.preventDefault(); picker.current(touch.clientX); }
      }
    };
    // The finger left after a pinch does not become a reading finger until every finger has been lifted.
    const end = (event: TouchEvent) => {
      if (one?.mode === 'undecided' && event.type === 'touchend') picker.current(one.x);
      one = null;
      if (event.touches.length < 2) two = null;
      if (event.touches.length === 0) pinched = false;
    };
    node.addEventListener('touchstart', start, { passive: false });
    node.addEventListener('touchmove', move, { passive: false });
    node.addEventListener('touchend', end);
    node.addEventListener('touchcancel', end);
    return () => {
      node.removeEventListener('touchstart', start); node.removeEventListener('touchmove', move);
      node.removeEventListener('touchend', end); node.removeEventListener('touchcancel', end);
    };
    // The drawing exists once its width is known.
  }, [drawn]);

  const pointer = (event: PointerEvent) => { if (event.pointerType !== 'touch') pick(event.clientX); };
  const keys = (event: KeyboardEvent) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : event.key === 'PageUp' ? 24 : event.key === 'PageDown' ? -24 : 0;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : step ? Math.min(count - 1, Math.max(0, selected + step)) : null;
    if (next === null) return;
    event.preventDefault();
    onSelect(next);
    if (next < view.from || next > view.to) setWanted(clampWindow({ from: next - (view.to - view.from) / 2, to: next + (view.to - view.from) / 2 }, count));
  };
  const zoom = (factor: number) => setWanted(zoomWindow(view, count, factor, selected >= view.from && selected <= view.to ? selected : (view.from + view.to) / 2));
  const inside = selected >= view.from - 0.01 && selected <= view.to + 0.01;
  return <div className="relative min-w-0" data-testid="room-model-chart">
    <div ref={box} className="min-w-0 rounded-sm focus-within:ring-2 focus-within:ring-ring" style={{ height }}>
      {width > 0 && <svg ref={svg} width={width} height={height} className="block touch-pan-y select-none outline-none"
        role="slider" tabIndex={0} aria-label={label} aria-valuemin={0} aria-valuemax={count - 1} aria-valuenow={selected} aria-valuetext={describe(selected)}
        onPointerMove={pointer} onPointerDown={pointer} onKeyDown={keys}>
        <defs><clipPath id="room-model-plot"><rect x={LEFT - 5} y={0} width={plot + 10} height={height} /></clipPath></defs>
        {niceTicks(low - room, high + room, 5).map(tick => <g key={tick}>
          <line x1={LEFT} x2={LEFT + plot} y1={y(tick)} y2={y(tick)} className="stroke-border" />
          <text x={LEFT - 6} y={y(tick) + 4} textAnchor="end" className="fill-muted-foreground text-xs tabular-nums">{tick.toLocaleString(language)}°</text>
        </g>)}
        {ticks.map(tick => { const at = x(tick - startHour); return <g key={tick}>
          <line x1={at} x2={at} y1={TOP} y2={base - BOTTOM} className="stroke-border" />
          <text x={Math.min(LEFT + plot - 18, Math.max(LEFT + 4, at))} y={base - 8} textAnchor="middle" className="fill-muted-foreground text-xs">
            {new Date(tick * HOUR_MS).toLocaleDateString(language, { day: 'numeric', month: 'short', timeZone })}</text>
        </g>; })}
        <g clipPath="url(#room-model-plot)">
          {selectedDay !== null && <rect x={x(selectedDay)} y={TOP} width={Math.max(0, x(selectedDay + 23) - x(selectedDay))} height={base - BOTTOM - TOP} className="fill-primary/10" data-testid="room-model-day" />}
          {[...lines].sort((a, b) => Number(!!a.strong) - Number(!!b.strong)).map(line => <path key={line.key} data-line={line.key} d={hourlyPath(line.values, x, y, line.restarts ? 24 : 0)} fill="none" stroke={line.colour}
            strokeWidth={line.strong ? 3.25 : 2.5} strokeOpacity={line.strong ? 1 : 0.7} strokeLinejoin="round" />)}
          {doors.map((door, k) => <g key={door.label} aria-label={door.label}>
            {spansOf(door.open).filter(span => span.value !== null).map(span => <rect key={span.from} x={x(span.from)} width={Math.max(0.5, x(span.to) - x(span.from))}
              y={base + k * (STRIP + 6)} height={STRIP} className={span.value ? 'fill-primary' : 'fill-foreground/25'} />)}
          </g>)}
          {inside && <g pointerEvents="none">
            <line x1={x(selected)} x2={x(selected)} y1={TOP} y2={height - (doors.length ? 6 : BOTTOM)} className="stroke-foreground" />
            {lines.map(line => { const value = line.values[selected]; return typeof value === 'number' &&
              <circle key={line.key} cx={x(selected)} cy={y(value)} r={4} fill={line.colour} className="stroke-background" strokeWidth={1.5} />; })}
          </g>}
        </g>
      </svg>}
    </div>
    {/* With a mouse there is no pinch. On a phone the way back to every day is enough. */}
    <div className={zoomed ? 'flex justify-end gap-1 pt-1' : 'hidden justify-end gap-1 pt-1 md:flex'}>
      <Button type="button" variant="outline" size="sm" className="hidden md:inline-flex" onClick={() => zoom(2)} aria-label={t('Zooma in', 'Zoom in')}>+</Button>
      <Button type="button" variant="outline" size="sm" className="hidden md:inline-flex" disabled={!zoomed} onClick={() => zoom(0.5)} aria-label={t('Zooma ut', 'Zoom out')}>−</Button>
      {zoomed && <Button type="button" variant="outline" size="sm" className="min-h-11 md:min-h-9" onClick={() => setWanted({ from: 0, to: count - 1 })}>{t('Visa alla dygn', 'Show every day')}</Button>}
    </div>
  </div>;
}
