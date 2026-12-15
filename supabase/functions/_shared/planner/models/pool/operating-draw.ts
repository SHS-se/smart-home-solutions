/** Which measured operating point stands for a pool's expected draw.
 *
 * Owner decision, 15 December 2026: the home's retained bound is the last
 * resort for the expected draw, never the first. In order:
 *
 * 1. the point for exactly the settings the home reports;
 * 2. with a setting that cannot be read, the point most recently observed that
 *    agrees with the settings that could be read;
 * 3. with no such point, the point whose settings ran most recently;
 * 4. with no usable point at all, none: the bound stands in.
 *
 * A point's figure is its recent median once that covers
 * `RECENT_DRAW_MIN_STEADY_HOURS`, otherwise its mean over the learner's whole
 * window. Too few recent hours never drops a point.
 *
 * Pure and free of imports: admission and the portal run this same function,
 * so the portal shows the figure a plan used.
 */

/** Steady running the recent figure must cover before it replaces the window
 * mean: 12 quarters, so one unusual quarter does not move the median. */
export const RECENT_DRAW_MIN_STEADY_HOURS = 3;

/** The measured operating point a pool's equipment is expected to run at. */
export interface PoolOperatingDraw {
  /** Expected draw of each pool device while running steadily at `settings`, W. */
  member_w: Record<string, number>;
  /** The power setting each device with one held while that was measured. */
  settings: Record<string, number>;
  /** Hours of steady running the figure in `member_w` is measured over. */
  steady_hours: number;
  last_observed_at: string;
  /** `reported_settings`: the point for the settings the home read at capture.
   * `last_observed`: a setting could not be read, so the point most recently
   * observed that agrees with the rest stands for it.
   * `last_run`: no point for the present settings, so the point whose settings
   * ran most recently stands for them. */
  basis: "reported_settings" | "last_observed" | "last_run";
  /** `recent`: the median over the last `window_days`. `window_mean`: the mean
   * over the learner's whole window. Absent from a capture made before the
   * recent figure existed, which is a window mean. */
  figure?: "recent" | "window_mean";
  /** Days the recent figure covers; absent for a window mean. */
  window_days?: number;
  first_observed_at?: string;
  /** Devices whose assumed figure was lowered to their bound. */
  capped?: string[];
}

export interface PoolDrawMember {
  key: string;
  name?: string;
  power_setting?: { value: number | null } | null;
  /** The home's retained bound, which an assumed figure never exceeds. */
  active_power_w?: number | null;
}

const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** Choose the learned operating point a pool's expected draw comes from.
 *
 * `learned` is the pool learner's stored `operating_points`, read as untrusted
 * JSON: anything malformed yields no point, never a throw. Each device says
 * what its own power setting holds now: `null` for a device with none, a value,
 * a `null` value when it cannot be read at the moment, or nothing at all from
 * a home that does not report settings.
 *
 * A point is the point for the present settings only when it is keyed by
 * exactly the devices that have a setting and agrees with every value that
 * could be read. Any other point is an assumption: it is used only when no
 * such point exists, the newest first, and never above a device's bound.
 */
export function resolvePoolOperatingDraw(learned: unknown, members: readonly PoolDrawMember[], heaterKeys: readonly string[]): PoolOperatingDraw | null {
  if (!record(learned) || learned.method !== "operating_points_v1" || !Array.isArray(learned.points)) return null;
  if (!members.length) return null;
  const reported = members.every(member => member.power_setting !== undefined);
  const keyed = new Set(members.filter(member => member.power_setting != null).map(member => member.key));
  let best: PoolOperatingDraw | null = null, bestRank = 0, bestObserved = -Infinity;
  for (const point of learned.points) {
    if (!record(point) || !record(point.settings) || !record(point.electric_w) || !positive(point.steady_hours)) continue;
    const settings = point.settings, electric = point.electric_w, observed = Date.parse(String(point.last_observed_at));
    if (!Number.isFinite(observed)) continue;
    const keys = Object.keys(settings);
    if (keys.some(key => typeof settings[key] !== "number" || !Number.isFinite(settings[key]))) continue;
    if (heaterKeys.some(key => !positive(electric[key]))) continue;
    let basis: PoolOperatingDraw["basis"] = "last_run";
    if (reported && keys.length === keyed.size && keys.every(key => keyed.has(key))) {
      let assumed = false, agrees = true;
      for (const member of members) {
        if (member.power_setting == null) continue;
        const value = member.power_setting.value;
        if (value === null) assumed = true;
        else if (settings[member.key] !== value) { agrees = false; break; }
      }
      if (agrees) basis = assumed ? "last_observed" : "reported_settings";
    }
    // Every setting read: at most one point agrees. Otherwise the newest.
    const rank = basis === "last_run" ? 1 : 2;
    if (rank < bestRank || rank === bestRank && observed <= bestObserved) continue;
    const recentW = record(point.recent_electric_w) ? point.recent_electric_w : {};
    const recent = positive(point.recent_steady_hours) && point.recent_steady_hours >= RECENT_DRAW_MIN_STEADY_HOURS &&
      heaterKeys.every(key => positive(recentW[key]));
    const member_w: Record<string, number> = {}, capped: string[] = [];
    for (const member of members) {
      // A device without a recent quarter of its own keeps its window mean.
      const measured = recent && positive(recentW[member.key]) ? recentW[member.key] : electric[member.key];
      if (!positive(measured)) continue;
      let watts = measured;
      const bound = member.active_power_w;
      if (basis !== "reported_settings" && positive(bound) && watts > bound) { watts = bound; capped.push(member.key); }
      member_w[member.key] = watts;
    }
    const first = Date.parse(String(point.first_observed_at));
    best = {
      member_w, settings: settings as Record<string, number>,
      steady_hours: recent ? point.recent_steady_hours as number : point.steady_hours,
      last_observed_at: new Date(observed).toISOString(), basis, figure: recent ? "recent" : "window_mean",
      ...(recent && positive(point.recent_window_days) ? { window_days: point.recent_window_days } : {}),
      ...(Number.isFinite(first) ? { first_observed_at: new Date(first).toISOString() } : {}),
      ...(capped.length ? { capped } : {}),
    };
    bestRank = rank; bestObserved = observed;
  }
  return best;
}

const kw = (watts: number) => `${(watts / 1000).toFixed(2)} kW`;
const hours = (value: number) => `${Math.round(value * 10) / 10} h`;

/** The day a point last ran, in the home's time zone. */
export function drawObservedDay(at: string, timeZone: string | undefined, locale = "en-GB"): string {
  const options = { day: "numeric", month: "long", year: "numeric" } as const;
  try { return new Intl.DateTimeFormat(locale, { ...options, timeZone }).format(new Date(at)); }
  catch { return new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(new Date(at)); }
}

/** The note for an expected draw that is not the point for the present
 * settings: which devices, and exactly which figure was assumed. Null when the
 * plan uses the point for the settings the home reports. */
export function describePoolDrawFallback(draw: PoolOperatingDraw | null, members: readonly PoolDrawMember[], timeZone?: string):
  { message: string; consequence: string; evidence: Record<string, string | number | null> } | null {
  if (draw?.basis === "reported_settings" || !members.length) return null;
  const name = (member: PoolDrawMember) => member.name?.trim() || member.key;
  const names = members.map(name).join(", ");
  const bound = (member: PoolDrawMember) => positive(member.active_power_w) ? member.active_power_w : null;
  const reserved = members.reduce((sum, member) => sum + (bound(member) ?? 0), 0);
  if (!draw) {
    const bounds = members.flatMap(member => bound(member) === null ? [] : [`${name(member)} ${kw(bound(member)!)}`]);
    return { message: `${names}: no draw has been measured for the pool equipment yet.`,
      consequence: `The plan assumes the greatest draw recorded for it${bounds.length ? ` (${bounds.join(", ")})` : ""}, ` +
        "so its electricity and heating rate may be overstated until it has run and the next daily refit has measured it.",
      evidence: { basis: "bound", expected_w: Math.round(reserved), reserved_w: Math.round(reserved) } };
  }
  const settings = members.flatMap(member => typeof draw.settings[member.key] === "number"
    ? [`${name(member)} at setting ${draw.settings[member.key]}`] : []);
  const figures = members.flatMap(member => positive(draw.member_w[member.key])
    ? [`${name(member)} ${kw(draw.member_w[member.key])}`]
    : bound(member) === null ? [] : [`${name(member)} at its reserved maximum, ${kw(bound(member)!)}`]);
  const measured = draw.figure === "recent"
    ? `the median of ${hours(draw.steady_hours)} of steady running in the last ${draw.window_days ?? 14} days`
    : `the mean of ${hours(draw.steady_hours)} of steady running`;
  const capped = members.filter(member => draw.capped?.includes(member.key)).map(name);
  const expected = members.reduce((sum, member) => sum + (draw.member_w[member.key] ?? bound(member) ?? 0), 0);
  return {
    message: draw.basis === "last_observed" ? `${names}: a power setting could not be read.`
      : members.every(member => member.power_setting !== undefined)
        ? `${names}: no draw has been measured at the present power settings yet.`
        : `${names}: the home does not report the present power settings.`,
    consequence: `The plan assumes the draw measured at the settings that ran most recently (${
      settings.length ? settings.join(", ") : "no settings recorded"}, last run ${drawObservedDay(draw.last_observed_at, timeZone)}): ${
      figures.join(", ")}, ${measured}.` +
      (capped.length ? ` ${capped.join(", ")}: lowered to the reserved maximum.` : "") +
      " A setting higher than any that has run draws more than planned until it has run and the next daily refit has measured it. The reserved maximum is unchanged.",
    evidence: { basis: draw.basis, figure: draw.figure ?? "window_mean", steady_hours: draw.steady_hours,
      last_observed_at: draw.last_observed_at, expected_w: Math.round(expected), reserved_w: Math.round(reserved) },
  };
}
