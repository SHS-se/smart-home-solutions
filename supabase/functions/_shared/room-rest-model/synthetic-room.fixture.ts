/**
 * SYNTHETIC rooms for the resting-temperature model tests.
 *
 * Independently generated from a simulated plant with a seeded random stream.
 * No measured household data, room names or sensor identifiers appear here.
 */
import type { RoomRestRow } from "./hourly.ts";
import { SUN_WALLS, sunPosition, wallIrradianceAt, type SunWall } from "./sun.ts";

export interface SyntheticPeer { key: string; per_h: number; mean_c: number; swing_c: number }
export type SyntheticControl =
  | { kind: "off" }
  | { kind: "thermostat"; day_c: number; night_c: number }
  /** Full power for `hours` starting at each listed hour of the simulation. */
  | { kind: "runs"; starts_h: readonly number[]; hours: number };

export interface SyntheticRoom {
  days: number;
  seed: number;
  outdoor_per_h: number;
  peers: readonly SyntheticPeer[];
  unobserved_per_h: number;
  unobserved_c: number;
  /** The unmeasured place follows the weather: its temperature is `unobserved_c` plus this
   * many °C per °C of the outdoor temperature's mean over the last 24 hours. Absent: steady. */
  unobserved_follows_c_per_c?: number;
  heater_c_per_kwh: number;
  /** A heat pump: `heater_c_per_kwh` is its warming per kWh at 0 °C outdoors, and this much more
   * for every °C above (less below, never under a tenth of it). Absent: a kWh is a kWh in any weather. */
  heater_c_per_kwh_per_outdoor_c?: number;
  rated_kw: number;
  lag_h: number;
  control: SyntheticControl;
  /** Unmetered heat such as a fireplace: every N days, for some evening hours. */
  sporadic?: { every_days: number; hours: number; c_per_h: number };
  noise_c?: number;
  /** Warming through one sunlit wall per W/m² on it, °C per hour. The irradiance
   * is always generated and reported; a room without this gains nothing from it. */
  sun?: { wall: SunWall; c_per_h_per_wm2: number };
  /** A heater in a connected room that warms this room directly while it runs, by `c_per_h`, drawing
   * `kw`. It is off between `off_from_h` and `off_to_h` each day (the range may pass midnight) and
   * all of every `rest_every_days`th day, so that its running does not simply follow the clock. */
  connected_heater?: { peer: string; c_per_h: number; kw: number; off_from_h: number; off_to_h: number; rest_every_days: number };
}

/** Whether the synthetic room's connected heater runs in the hour of the simulation that contains `hour`. */
export function syntheticConnectedHeaterRuns(room: SyntheticRoom, hour: number): boolean {
  const heater = room.connected_heater;
  if (!heater) return false;
  const clock = Math.floor(hour) % 24, off = heater.off_from_h <= heater.off_to_h ? clock >= heater.off_from_h && clock < heater.off_to_h : clock >= heater.off_from_h || clock < heater.off_to_h;
  return !off && Math.floor(hour / 24) % heater.rest_every_days !== heater.rest_every_days - 1;
}

/** The connected heater's mean kW in each hour of the synthetic room's history. */
export function syntheticConnectedHeaterKw(room: SyntheticRoom): Float64Array {
  return Float64Array.from({ length: room.days * 24 }, (_, hour) => syntheticConnectedHeaterRuns(room, hour) ? room.connected_heater!.kw : 0);
}

export const SYNTHETIC_ROOM: SyntheticRoom = {
  days: 120, seed: 7, outdoor_per_h: 0.02,
  peers: [{ key: "peer-a", per_h: 0.1, mean_c: 21, swing_c: 0.8 }],
  unobserved_per_h: 0.03, unobserved_c: 18, heater_c_per_kwh: 0.6, rated_kw: 1.5, lag_h: 0,
  control: { kind: "thermostat", day_c: 20.5, night_c: 17.5 },
};

export const syntheticHeaterCPerKwh = (room: SyntheticRoom, outdoorC: number): number =>
  Math.max(0.1 * room.heater_c_per_kwh, room.heater_c_per_kwh + (room.heater_c_per_kwh_per_outdoor_c ?? 0) * outdoorC);

export const syntheticReturnPerH = (room: SyntheticRoom): number =>
  room.outdoor_per_h + room.unobserved_per_h + room.peers.reduce((sum, peer) => sum + peer.per_h, 0);

export function syntheticRestC(room: SyntheticRoom, outdoorC: number, peerC: readonly number[]): number {
  let forcing = room.outdoor_per_h * outdoorC + room.unobserved_per_h * room.unobserved_c;
  room.peers.forEach((peer, j) => forcing += peer.per_h * peerC[j]);
  return forcing / syntheticReturnPerH(room);
}

function stream(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = state + 0x6D2B79F5 | 0;
    let t = Math.imul(state ^ state >>> 15, 1 | state);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}

/** A made-up northern location for the synthetic sun; no home is there. */
export const SYNTHETIC_LOCATION = { latitude: 59, longitude: 18 };

/** Irradiance on the horizontal at the synthetic location: short dim days in
 * winter, long bright ones in summer. `cloud` is the day's clearness, 0 to 1. */
export function syntheticIrradiance(ms: number, cloud: number): number {
  const sun = sunPosition(ms, SYNTHETIC_LOCATION);
  return sun.cos_zenith <= 0 ? 0 : 0.75 * cloud * sun.extraterrestrial_w_m2 * Math.pow(sun.cos_zenith, 1.2);
}

/** Quarter-hour interval means from a five-minute simulation of the plant. */
export function syntheticRoomRows(room: SyntheticRoom, startMs = Date.UTC(2025, 10, 1)): RoomRestRow[] {
  const uniform = stream(room.seed), clearness = stream(room.seed + 1000);
  const sunGain = room.sun?.c_per_h_per_wm2 ?? 0, sunWall = room.sun ? SUN_WALLS.indexOf(room.sun.wall) : 0;
  let cloud = 0.6, cloudDay = -1;
  const normal = () => Math.sqrt(-2 * Math.log(1 - uniform())) * Math.cos(2 * Math.PI * uniform());
  const dt = 1 / 12, rows: RoomRestRow[] = [], noise = room.noise_c ?? 0.03;
  const starts = room.control.kind === "runs" ? room.control.starts_h : [];
  const runHours = room.control.kind === "runs" ? room.control.hours : 0;
  let weather = 0, on = false, delayed = 0;
  // The last 24 hours of outdoor temperature, for a place that follows the weather.
  const follows = room.unobserved_follows_c_per_c ?? 0, lastDay = new Float64Array(Math.round(24 / dt));
  let daySum = 0, dayCount = 0, dayAt = 0;
  const wander = room.peers.map(() => 0);
  let temperature = 19;
  for (let quarter = 0; quarter < room.days * 96; quarter++) {
    let sumRoom = 0, sumOutdoor = 0, sumPower = 0, sumSun = 0;
    const sumPeers = room.peers.map(() => 0);
    for (let sub = 0; sub < 3; sub++) {
      const hour = (quarter * 3 + sub) * dt, day = hour / 24, clock = hour % 24;
      if (Math.floor(day) !== cloudDay) { cloudDay = Math.floor(day); cloud = 0.15 + 0.85 * clearness(); }
      const now = startMs + hour * 3_600_000, sun = syntheticIrradiance(now, cloud);
      weather += -weather * dt / 36 + 1.2 * Math.sqrt(dt / 36) * normal();
      const outdoor = 2 - 8 * Math.cos(2 * Math.PI * (day + 40) / 365) + 3 * Math.sin(2 * Math.PI * (clock - 9) / 24) + 3 * weather;
      const peers = room.peers.map((peer, j) => {
        wander[j] += -wander[j] * dt / 18 + 0.7 * Math.sqrt(dt / 18) * normal();
        return peer.mean_c + peer.swing_c * Math.sin(2 * Math.PI * (clock - 14) / 24) + wander[j];
      });
      if (room.control.kind === "thermostat") {
        const target = clock >= 6 && clock < 22 ? room.control.day_c : room.control.night_c;
        if (temperature < target - 0.2) on = true;
        else if (temperature > target + 0.2) on = false;
      } else if (room.control.kind === "runs") {
        on = starts.some(start => hour >= start && hour < start + runHours);
      }
      const power = on ? room.rated_kw : 0;
      delayed = room.lag_h > 0 ? power + (delayed - power) * Math.exp(-dt / room.lag_h) : power;
      if (dayCount === lastDay.length) daySum -= lastDay[dayAt]; else dayCount++;
      lastDay[dayAt] = outdoor; daySum += outdoor; dayAt = (dayAt + 1) % lastDay.length;
      const place = room.unobserved_c + follows * daySum / dayCount;
      let rate = room.outdoor_per_h * (outdoor - temperature) + room.unobserved_per_h * (place - temperature) +
        syntheticHeaterCPerKwh(room, outdoor) * delayed + (sunGain ? sunGain * wallIrradianceAt(now, sun, SYNTHETIC_LOCATION)[sunWall] : 0);
      room.peers.forEach((peer, j) => rate += peer.per_h * (peers[j] - temperature));
      if (syntheticConnectedHeaterRuns(room, hour)) rate += room.connected_heater!.c_per_h;
      if (room.sporadic && Math.floor(day) % room.sporadic.every_days === 2 && clock >= 18 && clock < 18 + room.sporadic.hours) {
        rate += room.sporadic.c_per_h;
      }
      temperature += rate * dt;
      sumRoom += temperature;
      sumOutdoor += outdoor;
      sumPower += power;
      sumSun += sun;
      peers.forEach((value, j) => sumPeers[j] += value);
    }
    rows.push({ start_ms: startMs + quarter * 900_000, duration_s: 900, room_c: sumRoom / 3 + noise * normal(),
      outdoor_c: sumOutdoor / 3, heat_w: sumPower / 3 * 1000, solar_w_m2: sumSun / 3,
      peer_c: Object.fromEntries(room.peers.map((peer, j) => [peer.key, sumPeers[j] / 3 + noise * normal()])) });
  }
  return rows;
}
