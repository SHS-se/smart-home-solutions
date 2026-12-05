import type { DutyCycleServiceInput } from "./planner/planning-contracts.ts";
import { localDay } from "./planner-wasm/calendar.ts";
import { FINISH_HEATING_W, projectBoilerTank } from "./boiler-consumption.ts";

export const WATER_MINUTES_PER_DAY = 150;
/** The longest the boiler may go without a permitted quarter, measured from
 * the end of one to the start of the next (user requirement, 21 October 2026). */
export const WATER_MAX_GAP_MINUTES = 720;
const QUARTER_MS = 900_000;
/**
 * Hot water in a vacation (owner, 5 December 2026; docs/energy-optimisation/vacation-mode.md).
 * The boiler gets no permission from the vacation's start until this long before its end.
 */
export const VACATION_RESUME_HOURS = 48;
/** A tank left off until it is as cold as the room takes about this long to reheat (owner's figure for his own tank). */
export const VACATION_RECOVERY_HOURS = 5;
/** A tank is taken to be that cold after this long without heating, and in proportion before. A starting value. */
export const VACATION_COLD_AFTER_DAYS = 7;
export interface WaterVacation {
  /** Quarters inside the vacation. */
  away: readonly boolean[];
  /** Null: it has already started, and how long ago is not known. */
  start_ms: number | null;
  /** Null: until it is switched off, so hot water stays off until then. */
  end_ms: number | null;
}
export interface WaterCommitment { start: string; boiler_permitted: boolean; boiler_expected_w: number }
export interface WaterOpportunities {
  permitted: boolean[];
  expected_w: number[];
  rated_w: number[];
  permission_starts: string[];
  shortfall_minutes: Record<string, number>;
  /** In a vacation: the quarters with no permission because of it, and the reheating run before its end. */
  vacation?: { suspended: boolean[]; recovery: { start: string; hours: number } | null };
}

/** Select one heating run a day against the tank's heat deficit, then
 * additional opportunities for the daily permission quota. Electricity and
 * permission remain separate. */
export function scheduleHotWater(input: {
  services: DutyCycleServiceInput[];
  starts: string[];
  hours: number[];
  timezone: string;
  other_house_w: number[];
  import_price: number[];
  export_price: number[];
  solar_w: number[];
  large_load_w: number[];
  available_w: number[];
  locked: Array<WaterCommitment | undefined>;
  previous_permissions: string[];
  /** The household's vacation, when part of it is in the plan. */
  vacation?: WaterVacation | null;
}): WaterOpportunities {
  const { starts, hours, services, locked } = input;
  for (const { control } of services) {
    if ((control.rated_power_w !== null && (!Number.isFinite(control.rated_power_w) || control.rated_power_w <= 0)) ||
      control.expected_power_w_by_slot.length !== starts.length || control.expected_power_w_by_slot.some(w => !Number.isFinite(w) || w < 0)) {
      throw new Error("Hot water requires its electrical running power and complete consumption forecast");
    }
  }
  const active = starts.map(start => services.filter(s => Date.parse(start) + 900_000 > Date.parse(s.earliest_start) && Date.parse(start) < Date.parse(s.deadline)));
  const rated = active.map(ss => ss.reduce((sum, s) => sum + (s.control.rated_power_w ?? 0), 0));
  const permitted = starts.map((_s, i) => locked[i]?.boiler_permitted ?? false);
  const expected = starts.map((_s, i) => locked[i]?.boiler_expected_w ?? 0);
  const days = new Map<string, number[]>();
  starts.forEach((start, i) => {
    if (!active[i].length) return;
    const day = localDay(start, input.timezone);
    days.set(day, [...days.get(day) ?? [], i]);
  });
  const formatter = new Intl.DateTimeFormat("en-GB", { timeZone: input.timezone, hour: "numeric", hourCycle: "h23" });
  const peak = starts.map(start => { const h = Number(formatter.format(new Date(start))); return h >= 6 && h < 9 || h >= 18 && h < 21; });
  const horizonStart = Date.parse(starts[0]), gapMs = WATER_MAX_GAP_MINUTES * 60_000;
  const past = [...new Set(input.previous_permissions)].filter(start => Date.parse(start) + QUARTER_MS <= horizonStart);
  const previous = past.filter(start => localDay(start, input.timezone) >= localDay(starts[0], input.timezone));
  // The gap rule reaches back across midnight, so the ledger also keeps the
  // last 12 hours and the latest permission, however old.
  const latest = past.reduce<string | null>((a, b) => a === null || Date.parse(b) > Date.parse(a) ? b : a, null);
  const recent = past.filter(start => start === latest || Date.parse(start) + QUARTER_MS + gapMs >= horizonStart);
  const dayOf = starts.map(() => "");
  for (const [day, indices] of days) for (const i of indices) dayOf[i] = day;
  const medianLoad = new Map([...days].map(([day, indices]) =>
    [day, indices.map(i => input.other_house_w[i]).sort((a, b) => a - b)[Math.floor(indices.length / 2)]]));
  const price = (i: number) => input.solar_w[i] - input.other_house_w[i] >= rated[i] ? input.export_price[i] : input.import_price[i];
  // Busy hours and overlapping large loads are preferences, not prohibitions.
  // Prices choose among quiet quarters; other household watts break ties.
  const open = (i: number) => active[i].length > 0 && !locked[i] && rated[i] <= input.available_w[i] + 1e-6;
  // In a vacation the boiler is off for `suspended` quarters, and `reserved` ones are its reheating run.
  const suspended = starts.map(() => false), reserved = starts.map(() => false);
  const eligible = (i: number) => open(i) && !suspended[i] && !reserved[i];
  const busy = (i: number) => Number(input.other_house_w[i] > medianLoad.get(dayOf[i])!);
  const rank = (a: number, b: number) => Number(input.large_load_w[a] > 0) - Number(input.large_load_w[b] > 0) ||
    Number(peak[a]) - Number(peak[b]) || busy(a) - busy(b) ||
    price(a) - price(b) || input.other_house_w[a] - input.other_house_w[b] || a - b;
  const at = (i: number) => Date.parse(starts[i]);
  const dayAt = (ms: number) => localDay(new Date(ms).toISOString(), input.timezone);
  const recovery = planVacation();
  // Water use per quarter, as a free thermostat would draw to replace it. A
  // day the horizon covers in full is scaled to its daily requirement; a
  // partial day keeps the forecast's shape, and the current day's
  // requirement beyond the rest of its forecast is heat already owed.
  const raw = starts.map((_s, i) => active[i].reduce((sum, s) => sum + s.control.expected_power_w_by_slot[i], 0));
  const draw = [...raw];
  let owedAtStart = 0;
  const daily: { day: string; indices: number[]; elapsed: number; quota: number }[] = [];
  for (const [day, indices] of days) {
    // Services normally cover one local day. A service spanning multiple days
    // apportions its energy by its historical shape, not a fixed daily amount.
    const requiredWh = services.reduce((sum, service) => {
      const eligible = starts.map((_start, i) => active[i].includes(service));
      const weights = eligible.map((yes, i) => yes ? service.control.expected_power_w_by_slot[i] * hours[i] : 0);
      const total = weights.reduce((a, b) => a + b, 0);
      const denominator = total || hours.reduce((s, h, i) => s + (eligible[i] ? h : 0), 0);
      const numerator = indices.reduce((s, i) => s + (total ? weights[i] : eligible[i] ? hours[i] : 0), 0);
      return sum + (denominator > 0 ? service.required_kwh * 1000 * numerator / denominator : 0);
    }, 0);
    const profileWh = indices.reduce((sum, i) => sum + raw[i] * hours[i], 0);
    const first = indices[0], last = indices.at(-1)!;
    const full = dayAt(at(first) - 1) !== day && hours[first] >= .25 - 1e-9 && dayAt(at(last) + QUARTER_MS) !== day;
    if (full) {
      const dayHours = indices.reduce((sum, i) => sum + hours[i], 0);
      for (const i of indices) draw[i] = profileWh > 0 ? raw[i] * requiredWh / profileWh : requiredWh / dayHours;
    } else if (first === 0) owedAtStart = Math.max(0, requiredWh - profileWh);
    // A day with no quarter the boiler may heat in has no allowance to miss.
    daily.push({ day, indices, elapsed: previous.filter(start => localDay(start, input.timezone) === day).length * 15,
      quota: indices.some(i => !suspended[i]) ? WATER_MINUTES_PER_DAY : 0 });
  }
  if (input.vacation) {
    // Nobody is home to draw water. What the tank lost standing is owed where its reheating run starts.
    input.vacation.away.forEach((inside, i) => { if (inside) draw[i] = 0; });
    if (input.vacation.away[0]) owedAtStart = 0;
    if (recovery) {
      if (recovery.start === 0 || !(hours[recovery.start] > 0)) owedAtStart += recovery.wh;
      else draw[recovery.start] += recovery.wh / hours[recovery.start];
      for (const i of recovery.block) { reserved[i] = true; if (!locked[i]) permitted[i] = true; }
    }
  }
  const committed = starts.map((_s, i) => locked[i]?.boiler_expected_w);
  const project = () => projectBoilerTank({ draw_w: draw, initial_deficit_wh: owedAtStart, running_w: rated, hours,
    permitted, committed_w: committed });
  const withinHeadroom = (run: ReturnType<typeof project>) =>
    !run.expected_w.some((w, i) => !locked[i] && w > input.available_w[i] + 1e-6);
  const fits = () => withinHeadroom(project());
  // Heat the tank still owes at a day's end is bought later; it is valued at
  // the horizon's median import price so an early run is not free.
  const reference = [...input.import_price].sort((a, b) => a - b)[Math.floor(input.import_price.length / 2)];
  for (const { indices, elapsed, quota } of daily) {
    const fixed = indices.reduce((sum, i) => sum + (locked[i]?.boiler_permitted || reserved[i] && permitted[i] ? hours[i] * 60 : 0), 0);
    const remainingMinutes = Math.max(0, quota - elapsed - fixed);
    let prefix = 0;
    while (prefix < indices.length && locked[indices[prefix]]) prefix++;
    const continuing = prefix > 0 && prefix < indices.length && (locked[indices[prefix - 1]]?.boiler_expected_w ?? 0) >= FINISH_HEATING_W
      && project().deficit_wh[indices[prefix - 1]] > 1e-6;
    // Each candidate is one run, permitted for as long as the tank keeps it
    // heating, then the quota's other quarters after it. A run that would
    // finish through a headroom obstruction is not started.
    const evaluate = (block: number[]) => {
      for (const i of block) permitted[i] = true;
      const run = project();
      for (const i of block) permitted[i] = false;
      if (!withinHeadroom(run)) return null;
      const heated = indices.filter(i => run.expected_w[i] > 0);
      const minutes = block.reduce((sum, i) => sum + hours[i] * 60, 0);
      const heatHours = (flag: (i: number) => number) => heated.reduce((sum, i) => sum + flag(i) * hours[i], 0);
      return { indices: block, score: [
        Math.max(0, remainingMinutes - minutes),
        heatHours(i => Number(input.large_load_w[i] > 0)), heatHours(i => Number(peak[i])), heatHours(busy),
        heated.reduce((sum, i) => sum + run.expected_w[i] * hours[i] * price(i), 0) / 1000 + run.deficit_wh[indices.at(-1)!] * reference / 1000,
        block.length ? block.reduce((s, i) => s + input.other_house_w[i] * hours[i], 0) / (minutes / 60) : 0, block[0] ?? -1,
      ] };
    };
    const candidates = [evaluate([])].filter(c => c !== null && !continuing);
    for (let from = 0; from < indices.length; from++) {
      if (continuing && from !== prefix) continue;
      const start = indices[from];
      if (!eligible(start)) continue;
      permitted[start] = true;
      const run = project();
      permitted[start] = false;
      const block = [start];
      while (block.at(-1)! + 1 < starts.length && eligible(block.at(-1)! + 1) && run.expected_w[block.at(-1)! + 1] >= FINISH_HEATING_W
        && dayOf[block.at(-1)! + 1] === dayOf[start]) block.push(block.at(-1)! + 1);
      let minutes = block.reduce((sum, i) => sum + hours[i] * 60, 0);
      // Extra permission after the run need not be contiguous. It must not
      // start earlier and move the run through an obstruction it avoided.
      const runEnd = block.at(-1)!;
      for (const i of indices.filter(i => i > runEnd && eligible(i)).sort(rank)) {
        if (minutes + 1e-6 >= remainingMinutes) break;
        block.push(i); minutes += hours[i] * 60;
      }
      const candidate = evaluate(block);
      if (candidate) candidates.push(candidate);
    }
    candidates.sort((a, b) => {
      for (let i = 0; i < a!.score.length; i++) if (Math.abs(a!.score[i] - b!.score[i]) > 1e-6) return a!.score[i] - b!.score[i];
      return 0;
    });
    for (const i of candidates[0]?.indices ?? []) permitted[i] = true;
  }
  // No more than the maximum gap without heating (user requirement, 21
  // October 2026): a quarter where the tank model expects the heater to draw
  // at least FINISH_HEATING_W closes a gap; permission on a satisfied tank
  // heats nothing. A longer gap gets the fewest extra quarters that close it,
  // each the best-ranked one in the span that still leaves the rest closable,
  // that heats there and whose run fits the headroom; failing that, the latest
  // inside the gap that heats, then the earliest after it. Where nothing in a
  // gap can heat (no water drawn), permission alone closes it, chosen alike.
  // The horizon's end closes the last gap; the next replan continues it.
  const horizonEnd = at(starts.length - 1) + QUARTER_MS;
  const closer = (heats: boolean, window: { lastEnd: number; nextStart: number }) => {
    const needed = Math.ceil((window.nextStart - window.lastEnd - gapMs) / (gapMs + QUARTER_MS));
    const from = Math.max(window.lastEnd, window.nextStart - needed * (gapMs + QUARTER_MS)), until = window.lastEnd + gapMs;
    const open = starts.flatMap((_s, i) => at(i) >= window.lastEnd && at(i) < window.nextStart && eligible(i) && !permitted[i] ? [i] : []);
    const span = open.filter(i => at(i) >= from && at(i) <= until).sort(rank);
    const inside = open.filter(i => at(i) < from && at(i) <= until).reverse();
    return [...span, ...inside, ...open.filter(i => at(i) > until)].find(i => {
      permitted[i] = true;
      const run = project();
      if (withinHeadroom(run) && (!heats || run.expected_w[i] >= FINISH_HEATING_W)) return true;
      permitted[i] = false;
      return false;
    });
  };
  // History is known only as permission: the gap is counted from the latest
  // permitted quarter, an overdue one closed at the first that heats. Without
  // any record the gap is counted from the start of the horizon.
  let lastEnd = latest === null ? horizonStart : Date.parse(latest) + QUARTER_MS;
  // A plan that begins with the boiler suspended has no gap to close before it.
  if (suspended[0]) lastEnd = Math.max(lastEnd, horizonStart);
  for (;;) {
    const heat = project().expected_w;
    // The rule is suspended with the boiler: a suspended quarter ends a gap as heating would.
    const nextHeat = heat.findIndex((w, i) => (w >= FINISH_HEATING_W || suspended[i]) && at(i) >= lastEnd);
    const heatStart = nextHeat >= 0 ? at(nextHeat) : horizonEnd;
    if (heatStart - lastEnd <= gapMs) {
      if (nextHeat < 0) break;
      lastEnd = at(nextHeat) + QUARTER_MS;
      continue;
    }
    const heating = closer(true, { lastEnd, nextStart: heatStart });
    if (heating !== undefined) { lastEnd = at(heating) + QUARTER_MS; continue; }
    const nextPermit = permitted.findIndex((p, i) => (p || suspended[i]) && at(i) >= lastEnd);
    const permitStart = nextPermit >= 0 ? at(nextPermit) : horizonEnd;
    if (permitStart - lastEnd <= gapMs) {
      if (nextPermit < 0) break;
      lastEnd = at(nextPermit) + QUARTER_MS;
      continue;
    }
    const permission = closer(false, { lastEnd, nextStart: permitStart });
    if (permission === undefined) break;
    lastEnd = at(permission) + QUARTER_MS;
  }
  const run = project();
  if (!withinHeadroom(run)) throw new Error("Committed boiler completion exceeds electrical headroom");
  run.expected_w.forEach((w, i) => { expected[i] = w; });
  // A day falls short by missing permission minutes, and by heat it still
  // owes at its end beyond the water used after its last heating.
  const shortfall: Record<string, number> = {};
  for (const { day, indices, elapsed, quota } of daily) {
    const permissionMinutes = indices.reduce((sum, i) => sum + (permitted[i] ? hours[i] * 60 : 0), 0);
    const power = Math.max(...indices.map(i => rated[i]));
    const lastHeat = [...indices].reverse().find(i => run.expected_w[i] > 0 || permitted[i]);
    const after = indices.filter(i => lastHeat === undefined || i > lastHeat).reduce((sum, i) => sum + draw[i] * hours[i], 0);
    const unmetWh = Math.max(0, run.deficit_wh[indices.at(-1)!] - after);
    // A day the boiler is off for throughout is short of nothing: what the tank owes is left owed on purpose.
    shortfall[day] = quota === 0 ? 0 : Math.max(0, quota - elapsed - permissionMinutes, power > 0 ? unmetWh / power * 60 : 0);
  }
  return { permitted, expected_w: expected, rated_w: rated, shortfall_minutes: shortfall,
    permission_starts: [...new Set([...previous, ...recent, ...starts.filter((_s, i) => permitted[i])])].sort(),
    ...(input.vacation ? { vacation: { suspended, recovery: recovery ? { start: starts[recovery.start], hours: recovery.hours } : null } } : {}) };

  /**
   * Hot water in a vacation. The boiler is off from the vacation's start until 48 hours before its
   * end, the daily allowance and the 12-hour rule with it. Inside those 48 hours it stays off until
   * one reheating run, placed where the whole run is best by the preferences every run is chosen by
   * (clear of large loads, of the peak hours and of busy quarters, then cheapest), and the ordinary
   * rules apply from that run on. Marks the suspended quarters and returns the run, or null.
   *
   * It never throws and never leaves the boiler out. Where the run cannot be placed in one piece,
   * the boiler is simply back on its ordinary rules for the 48 hours with the heat owed.
   */
  function planVacation(): { start: number; block: number[]; wh: number; hours: number } | null {
    const vacation = input.vacation;
    if (!vacation || !vacation.away.some(Boolean)) return null;
    const away = (i: number) => vacation.away[i] === true;
    const resumeMs = vacation.end_ms === null ? Infinity : vacation.end_ms - VACATION_RESUME_HOURS * 3_600_000;
    // How long the boiler was off decides how cold the tank is taken to be.
    const offMs = vacation.start_ms === null ? Infinity : resumeMs - vacation.start_ms;
    const all = starts.map((_s, i) => i);
    const suspend = (until: (i: number) => boolean) => { for (const i of all) if (away(i) && until(i)) suspended[i] = true; };
    // A vacation no longer than the 48 hours suspends nothing: no water is drawn, and that is all.
    if (!(offMs > 0)) return null;
    const window = all.filter(i => away(i) && at(i) >= resumeMs);
    if (!window.length) { suspend(() => true); return null; }
    const power = rated[window[0]] || Math.max(0, ...rated);
    const needed = VACATION_RECOVERY_HOURS * Math.min(1, offMs / (VACATION_COLD_AFTER_DAYS * 86_400_000));
    // Permission already given inside the 48 hours is reheating already done.
    const done = past.filter(start => Date.parse(start) >= resumeMs && Date.parse(start) < (vacation.end_ms ?? Infinity)).length * .25;
    const remaining = needed - done;
    suspend(i => at(i) < resumeMs);
    if (!(remaining > 1e-9) || !(power > 0)) return null;
    const quarters = Math.max(1, Math.ceil(remaining / .25 - 1e-9));
    const run = (start: number) => window.filter(i => i >= start).slice(0, quarters);
    const result = (start: number) => {
      suspend(i => i < start);
      return { start, block: run(start), wh: remaining * power, hours: remaining };
    };
    // A run that has started, or whose start is committed, continues from there.
    const committed = window.find(i => locked[i]?.boiler_permitted);
    if (done > 0 || committed !== undefined) return result(committed ?? window[0]);
    const whole = (start: number) => { const block = run(start); return block.length === quarters && block.at(-1)! - start === quarters - 1 && block.every(open) ? block : null; };
    const score = (block: number[]) => [
      block.reduce((sum, i) => sum + Number(input.large_load_w[i] > 0) * hours[i], 0),
      block.reduce((sum, i) => sum + Number(peak[i]) * hours[i], 0),
      block.reduce((sum, i) => sum + busy(i) * hours[i], 0),
      block.reduce((sum, i) => sum + rated[i] * hours[i] * price(i), 0) / 1000,
    ];
    let best: { start: number; score: number[] } | null = null;
    for (const start of window) {
      const block = whole(start);
      if (!block) continue;
      const candidate = score(block);
      const better = best === null || (() => {
        for (let k = 0; k < candidate.length; k++) if (Math.abs(candidate[k] - best!.score[k]) > 1e-6) return candidate[k] < best!.score[k];
        return false;
      })();
      if (better) best = { start, score: candidate };
    }
    if (best) return result(best.start);
    // The plan does not reach the vacation's end yet: a later plan, which does, places the run.
    if (vacation.end_ms! > at(starts.length - 1) + QUARTER_MS) { suspend(() => true); return null; }
    // No stretch can hold the run in one piece: the heat is owed from the 48 hours' first quarter and
    // the ordinary rules, which place heating where it fits, bring the tank back.
    return { start: window[0], block: [], wh: remaining * power, hours: remaining };
  }
}
