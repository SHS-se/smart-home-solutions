/**
 * Room resting-temperature model: the sun on the home's walls.
 *
 * Weather services report irradiance on the horizontal. A room is warmed
 * through windows in its walls, and what reaches a wall depends on where the
 * sun stands: a low winter sun puts several times its horizontal figure on a
 * south wall, a high summer sun much less, and a morning sun reaches only
 * east-facing glass. One coefficient on the horizontal figure therefore cannot
 * hold across seasons. The horizontal irradiance is split into direct and
 * diffuse light and put onto three vertical walls, facing south, east and
 * west; the model learns one nonnegative coefficient for each. A north wall
 * receives only diffuse light, which the other three already carry.
 * See docs/energy-optimisation/room-rest-model.md, "The sun".
 */
import type { HourlyRoomSeries } from "./hourly.ts";

export interface SunLocation { latitude: number; longitude: number }
export const SUN_WALLS = ["south", "east", "west"] as const;
export type SunWall = typeof SUN_WALLS[number];

const RAD = Math.PI / 180, DAY_MS = 86_400_000, HOUR_MS = 3_600_000;
/** Compass bearing each wall faces, radians clockwise from north. */
const FACING = [180 * RAD, 90 * RAD, 270 * RAD];
/** Below this sun height the direct beam on the horizontal is too small to divide by. */
const MIN_COS_ZENITH = 0.05;
/** Light reflected from the ground onto a wall, as a share of the horizontal irradiance. */
const GROUND_REFLECTION = 0.1;
/** No direct beam is stronger than this at the ground, W/m². */
const MAX_BEAM_W_M2 = 1100;

/** The sun's height and bearing at an instant (Spencer's series; within a degree, ample for hourly means). */
export function sunPosition(ms: number, at: SunLocation): { cos_zenith: number; azimuth: number; extraterrestrial_w_m2: number } {
  const date = new Date(ms), day = (ms - Date.UTC(date.getUTCFullYear(), 0, 1)) / DAY_MS, year = 2 * Math.PI * day / 365;
  const declination = 0.006918 - 0.399912 * Math.cos(year) + 0.070257 * Math.sin(year) - 0.006758 * Math.cos(2 * year) + 0.000907 * Math.sin(2 * year);
  const equationMin = 229.18 * (0.000075 + 0.001868 * Math.cos(year) - 0.032077 * Math.sin(year) - 0.014615 * Math.cos(2 * year) - 0.040849 * Math.sin(2 * year));
  const solarMin = (((ms % DAY_MS) / 60_000 + equationMin + 4 * at.longitude) % 1440 + 1440) % 1440;
  const hourAngle = (solarMin / 4 - 180) * RAD, latitude = at.latitude * RAD;
  const cosZenith = Math.sin(latitude) * Math.sin(declination) + Math.cos(latitude) * Math.cos(declination) * Math.cos(hourAngle);
  // Clockwise from north: east in the morning, south at solar noon, west in the evening.
  const azimuth = Math.atan2(Math.sin(hourAngle), Math.cos(hourAngle) * Math.sin(latitude) - Math.tan(declination) * Math.cos(latitude)) + Math.PI;
  return { cos_zenith: cosZenith, azimuth, extraterrestrial_w_m2: 1361 * (1 + 0.033 * Math.cos(year)) };
}

/**
 * Irradiance on the south, east and west walls, W/m², from the horizontal
 * irradiance with the sun where it stands at `ms`. The diffuse share follows
 * Erbs' correlation with the clearness of the sky; diffuse light is taken as
 * even over the sky, so each wall sees half of it.
 */
export function wallIrradianceAt(ms: number, horizontalWm2: number, at: SunLocation): [number, number, number] {
  if (!(horizontalWm2 > 0)) return [0, 0, 0];
  const sun = sunPosition(ms, at), ground = GROUND_REFLECTION * horizontalWm2;
  // With the sun at or below the horizon for most of the hour, all of the light is diffuse.
  if (sun.cos_zenith <= MIN_COS_ZENITH) return [0.5 * horizontalWm2 + ground, 0.5 * horizontalWm2 + ground, 0.5 * horizontalWm2 + ground];
  const clearness = Math.min(1, horizontalWm2 / (sun.extraterrestrial_w_m2 * sun.cos_zenith));
  const diffuseShare = clearness <= 0.22 ? 1 - 0.09 * clearness
    : clearness <= 0.8 ? 0.9511 - 0.1604 * clearness + 4.388 * clearness ** 2 - 16.638 * clearness ** 3 + 12.336 * clearness ** 4 : 0.165;
  const diffuse = diffuseShare * horizontalWm2, beam = Math.min(MAX_BEAM_W_M2, (horizontalWm2 - diffuse) / sun.cos_zenith);
  const sinZenith = Math.sqrt(Math.max(0, 1 - sun.cos_zenith * sun.cos_zenith));
  return FACING.map(facing => beam * Math.max(0, sinZenith * Math.cos(sun.azimuth - facing)) + 0.5 * diffuse + ground) as [number, number, number];
}

/** The same for the mean horizontal irradiance of the hour starting at `epochHour`, with the sun at mid-hour. */
export const wallIrradiance = (epochHour: number, horizontalWm2: number, at: SunLocation): [number, number, number] =>
  wallIrradianceAt((epochHour + 0.5) * HOUR_MS, horizontalWm2, at);

/**
 * Whether the sun stays below the horizon for the whole hour starting at
 * `epochHour`: at its start, middle and end. Such an hour has no sunlight to
 * learn or plan from whether or not a weather service reported it, so an
 * unreported night hour is dark, not unknown (owner, 13 December 2026: the fit
 * must not throw the history away because irradiance is missing).
 */
export function sunDownThroughHour(epochHour: number, at: SunLocation): boolean {
  for (const fraction of [0, 0.5, 1]) if (sunPosition((epochHour + fraction) * HOUR_MS, at).cos_zenith > 0) return false;
  return true;
}

/** Each hour's irradiance on the three walls; NaN where the horizontal irradiance is
 * unknown while the sun is up, and nothing on any wall in an unreported hour of night. */
export function hourlyWallIrradiance(series: HourlyRoomSeries, at: SunLocation): [Float64Array, Float64Array, Float64Array] {
  const kept = keptWallIrradiance(series, at);
  if (kept) return kept;
  const count = series.solar_w_m2.length, walls: [Float64Array, Float64Array, Float64Array] = [new Float64Array(count), new Float64Array(count), new Float64Array(count)];
  for (let t = 0; t < count; t++) {
    const horizontal = series.solar_w_m2[t];
    const hour = !Number.isNaN(horizontal) ? wallIrradiance(series.start_hour + t, horizontal, at)
      : sunDownThroughHour(series.start_hour + t, at) ? [0, 0, 0] : [NaN, NaN, NaN];
    for (let k = 0; k < 3; k++) walls[k][t] = hour[k];
  }
  return walls;
}

/** The walls' irradiance carried with the series, when it was worked out for these hours at this place. */
export function keptWallIrradiance(series: HourlyRoomSeries, at: SunLocation): [Float64Array, Float64Array, Float64Array] | null {
  const kept = series.wall_w_m2;
  return kept && kept.latitude === at.latitude && kept.longitude === at.longitude && kept.walls[0].length === series.solar_w_m2.length ? kept.walls : null;
}

/**
 * The same history carrying its walls' irradiance, so that it is worked out once however many
 * times the history, or a run of its hours, is fitted or forecast (hourly.ts, `wall_w_m2`).
 * Nothing is changed by it: every reader gets the figures it would have computed.
 */
export function withWallIrradiance(series: HourlyRoomSeries, at: SunLocation): HourlyRoomSeries {
  if (keptWallIrradiance(series, at)) return series;
  const { wall_w_m2: _stale, ...bare } = series;
  return { ...bare, wall_w_m2: { latitude: at.latitude, longitude: at.longitude, walls: hourlyWallIrradiance(bare, at) } };
}
