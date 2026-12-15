import type { ConnectedRoomPlanningNode } from "./planner/models/room/network.ts";
import { compileRoomTargets, type RoomTargetContext } from "./room-targets.ts";
import { readVacation, vacationQuarters, vacationStamp } from "./vacation.ts";
import { readRoomDewPoints } from "./room-dew-point.ts";
import { roomOutdoorSeries } from "./room-outdoor.ts";
import { connectedRoomForecastIdentity } from "./room-network-contract.ts";
import { connectedRoomHeaterSupported, roomResponseEvidenceLimited } from "./planner/room-response.ts";
import { estimateRoomState, roomPlanClock, type RoomStateReading } from "./planner/models/room/state.ts";
import { readDoorwayProbes, type DoorwayProbeRow } from "./room-doorway-probes.ts";
import { heatingWatts, isWeatherHeatingBinding, readWeatherHeating } from "./planner/weather-heating.ts";
import { HEAT_PUMP_STARTUP_METHOD, heatPumpRunAfter, readHeatPumpRunBands, RUNNING_HOUR } from "./planner/heat-pump-draw.ts";
import { isHeatPumpDrawResponse } from "./planner/models/room/heat-pump-draw.ts";
import { followsRun, roomHeater, roomHeaterRunDraw } from "./planner/room-heater.ts";
/** Joins current room evidence with the stored room models; never learns or schedules. */
import type { DeviceControlType, OptimisationSnapshot } from "./planner/planning-contracts.ts";
import type { DeviceModelBundle } from "./device-model-store.ts";
import type { PreparedRoom } from "./prepared-energy-forecasts.ts";
import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.57.2";
import { isEquilibrium, storedRoomHeat } from "./planner/models/room/thermal.ts";
import { ROOM_HISTORY_QUARTER_MS as SLOT_MS, roomHistoryWarning } from "./room-history-warnings.ts";
import { roomPlanningZones } from "./room-planning-zones.ts";
import { sharingOrder } from "./room-shared-heat.ts";
import { isZoneComfortSchedule, summerHeatingLockoutForStarts, type ZoneComfortSchedule } from "./comfort-schedule.ts";
import { classifyOutdoorSeries } from "./outdoor-forecast.ts";
import { mergePlanningWarnings, planningWarning } from "./planner/planning-warnings.ts";
import { plannerRoomModel } from "./room-rest-model/forecast.ts";
import { addConnectedHolding, roomRestConnectedPlan, roomRestDoorPlan, roomRestHeaterHolding, roomRestPlanForcing, roomRestPlanWeather, type RoomHumidityNow, type RoomRestPlanForcing, type RoomRestSharedHeater, type RoomRestPlanHeater, type StoredRoomConnected, type StoredRoomDoor, type StoredRoomRest } from "./room-rest-model/planning.ts";
import { EMPTY_ROOM_REST_CAPTURE, type RoomRestCapture } from "./room-rest-model/capture.ts";
import type { RoomRestModel } from "./room-rest-model/fit.ts";
import type { SunLocation } from "./room-rest-model/sun.ts";
import { houseCoolingAhead, type HouseRestModel, roomCoolingAhead } from "./room-rest-model/house.ts";

/** Mapping has already been parsed at the transport boundary. */
export interface RoomDeviceMapping {
  key: string;
  control_type_override: DeviceControlType | null;
  room: { key: string; name: string } | null;
}
type RoomEvidenceDatabase = Pick<SupabaseClient, "rpc" | "from">;
/** Kept in the snapshot for every quarter, so only as fine as it matters. */
const fine = (value: number) => Math.round(value * 1e5) / 1e5;
/** A day of recorded heat supplies the existing delayed-heat initial condition. */
const RECENT_HEAT_QUARTERS = 24 * 4;

/** A room and, when it has one, the stored fit of its resting-temperature model. */
type CapturedRoom = PreparedRoom & {
  rest?: { model: RoomRestModel; peer_references: StoredRoomRest["peer_references"]; door?: StoredRoomDoor | null; connected?: StoredRoomConnected | null };
};
/** What the capture needs beside the rooms: connected rooms' names for notes, and where the home is for the sun. */
export interface RoomRestContext { names: Record<string, string>; location: SunLocation | null;
  /** Each room's newest known humidity, when a planned room uses a door and it could be read. */
  humidity?: Map<string, RoomHumidityNow>;
  /** The home's stored fit of how the house as a whole cools; absent or null when it has none. */
  house?: HouseRestModel | null }

interface RoomPlanningHistory {
  room_key: string;
  temperature_starts: number[];
  heater_quarters: [start: number, watts: number][];
  outdoor_quarters?: [start: number, temperature_c: number][];
}

const recentQuarterStarts = (end: number): number[] => Array.from(
  { length: RECENT_HEAT_QUARTERS }, (_, index) => end - (RECENT_HEAT_QUARTERS - index) * SLOT_MS,
);

export interface PreparedThermalPlanning {
  snapshot: OptimisationSnapshot;
  rooms: CapturedRoom[];
  rest: RoomRestContext;
}


/**
 * Plan every load on its own recent history, with no room comfort forecast.
 * This is what the home did before comfort forecasting existed, and it is the
 * right answer whenever the forecast cannot be built: comfort is one term of
 * the plan, not a precondition for having one.
 */
const withoutComfortForecast = (
  snapshot: OptimisationSnapshot,
): PreparedThermalPlanning => ({
  snapshot: {
    ...snapshot,
    device_models: snapshot.device_models.map((model) => ({
      ...model,
      forecast_method: model.forecast_method ?? "empirical_recent_history",
    })),
    thermal_zones: [],
  },
  rooms: [],
  rest: { names: {}, location: null },
});


export function prepareRoomModels(
  snapshot: OptimisationSnapshot,
  storedDevices: readonly RoomDeviceMapping[],
  bundle: DeviceModelBundle | null,
  stored: RoomRestCapture = EMPTY_ROOM_REST_CAPTURE,
): PreparedThermalPlanning {
  // Both the response network and its durable evidence work are server-owned.
  const {room_network:_suppliedNetwork,room_network_capture:_suppliedCapture,room_targets:_suppliedTargets,...inventory}=snapshot;
  snapshot=inventory;
  const storedByKey = new Map(
    storedDevices.map((device) => [device.key, device]),
  );
  const scope = snapshot.operating_scope;
  const weatherByDevice = new Map((bundle?.devices ?? []).map(row => [row.device_key, row]));
  snapshot = { ...snapshot, device_models: snapshot.device_models.map(model => {
    // Only server-owned, versioned calibration can enter the planner.
    const { weather_heating: _supplied, heat_pump_run: _suppliedRun, ...unlearned } = model;
    const binding = unlearned.weather_heating_binding;
    if (unlearned.control_type !== "setpoint" || unlearned.load_type !== "inverter" || unlearned.planning_service === "pool" || !isWeatherHeatingBinding(binding)) return unlearned;
    const mode = scope?.modes[scope.device_owners[unlearned.key]];
    const row = weatherByDevice.get(unlearned.key);
    // A heat pump's draw by the hour of its run sits beside its weather draw in the same stored
    // model, learned from the same meter: it is used only while that meter and actuator are the device's.
    const stored = row?.operating_points as { binding?: unknown; heat_pump?: unknown } | null | undefined;
    const runBands = unlearned.category === "heating" && stored && typeof stored === "object" && stored.binding === binding
      ? readHeatPumpRunBands(stored.heat_pump) : null;
    const device = runBands && row
      ? { ...unlearned, heat_pump_run: { method: HEAT_PUMP_STARTUP_METHOD, revision: row.model_revision, bands: runBands } } : unlearned;
    const profile = row && readWeatherHeating(row.operating_points, binding);
    if (profile?.versioned && device.category !== "heating") return device;
    const useBand = device.category === "heating" && profile?.versioned && mode === "controlling";
    return profile && row && (useBand || mode === "control_verification")
      ? { ...device, weather_heating: { method: profile.method, binding: profile.binding, points: profile.points,
        ...(profile.reference ? { reference: profile.reference } : {}),
        ...(profile.versioned ? { banded: true } : {}), revision: row.model_revision } } : device;
  }) };
  const roomModels = snapshot.device_models.filter((model) => {
    if (model.planning_role !== "controllable" || model.planning_service === "pool") return false;
    if (model.control_type === "setpoint") return true;
    if (model.control_type !== "switch_schedule") return false;
    const stored = storedByKey.get(model.key);
    return stored?.control_type_override === model.control_type &&
      stored.room !== null;
  });
  if (roomModels.length === 0) {
    return withoutComfortForecast(snapshot);
  }

  const rooms = new Map<string, {
    key: string;
    name: string;
    models: typeof roomModels;
  }>();
  for (const model of roomModels) {
    const stored = storedByKey.get(model.key);
    const room = stored?.room ?? null;
    if (!stored || !room) {
      // Commissioning is not finished for this control. Its own profile still
      // plans; only its comfort forecast is unavailable.
      continue;
    }
    const grouped = rooms.get(room.key) ?? {
      key: room.key,
      name: room.name,
      models: [],
    };
    if (grouped.name !== room.name) {
      // Two names for one key is a mapping inconsistency to surface in the
      // portal, not a reason to leave the house unplanned.
      continue;
    }
    grouped.models.push(model);
    rooms.set(room.key, grouped);
  }

  const starts = snapshot.slots.map((slot) => slot.start);
  const summerLockout = summerHeatingLockoutForStarts(
    starts,
    snapshot.timezone,
  );

  const classified = classifyOutdoorSeries(
    snapshot.outdoor_temperature_c,
    snapshot.slots.length,
  );
  const outdoor = classified.status === "complete" ? classified.series : null;
  if (!outdoor) snapshot.planning_warnings = mergePlanningWarnings(snapshot.planning_warnings, [planningWarning(
    "outdoor_estimate", "rooms", "Outdoor forecast coverage is incomplete.",
    "Room comfort commands remain active; electrical demand uses observed history where thermal projection is unavailable.")]);

  if (stored.unavailable) snapshot.planning_warnings = mergePlanningWarnings(snapshot.planning_warnings, [planningWarning(
    "room_models_unavailable", "rooms", "The stored room models could not be read.",
    "Rooms are planned on their measured electricity for this plan; their comfort instructions remain active.")]);

  // Current equipment joins each room's stored resting-temperature model. No
  // device capability or calibration is selected by the weather/price cache.
  const prepared: CapturedRoom[] = [];
  for (const room of rooms.values()) {
    const ratedPowerW = room.models.reduce((sum, model) => sum + Number(model.active_power_w ?? 0), 0);
    const historical = starts.map((_start, i) => room.models.reduce((sum, m) => sum + m.forecast_w_by_slot[i], 0));
    const baselineCapW = Math.max(ratedPowerW, ...historical);
    const weather = outdoor && room.models.some(model => model.weather_heating)
      ? outdoor.map(temperature => room.models.reduce((sum, model) => sum + (
        (model.weather_heating ? heatingWatts(model.weather_heating, temperature) : null) ?? model.active_power_w ?? 0
      ), 0))
      : null;
    // A heat pump that follows its runs draws most in the hour it starts in. The room's ceiling
    // admits that draw, or a start could never be planned. Without a complete outdoor forecast
    // the ceiling admits the largest start the unit has shown at any temperature.
    const heaters = room.models.map(model => roomHeater(model));
    const startDraws = heaters.some(heater => heater && followsRun(heater))
      ? starts.map((_start, i) => heaters.reduce((sum, heater, j) => {
        if (!heater) return sum + (room.models[j].active_power_w ?? 0);
        const learned = heater.power.kind === "inverter" ? heater.power.run : undefined;
        const hours = Array.from({ length: RUNNING_HOUR + 1 }, (_, hour) => hour);
        return sum + Math.max(...(outdoor
          ? hours.map(hour => roomHeaterRunDraw(heater, outdoor[i], hour).watts)
          : [heater.power.on_w, ...(learned?.bands.flatMap(band => band.hours_w.map(watts => watts ?? 0)) ?? [])]));
      }, 0))
      : null;
    for (const member of room.models) {
      const profile = member.weather_heating;
      if (!profile && isWeatherHeatingBinding(member.weather_heating_binding) &&
        scope?.modes[scope.device_owners[member.key]] === "control_verification") {
        snapshot.planning_warnings = mergePlanningWarnings(snapshot.planning_warnings, [planningWarning(
          "weather_heating_draw_learning", member.key, `${member.name}: heating draw across outdoor temperatures is still being learned.`,
          "Verification uses the existing running-power estimate until a weather profile is available.")]);
      }
      if (profile && outdoor?.some(temperature => heatingWatts(profile, temperature) === null)) {
        snapshot.planning_warnings = mergePlanningWarnings(snapshot.planning_warnings, [planningWarning(
          "weather_heating_draw_estimated", member.key, `${member.name}: forecast temperatures extend beyond observed heating draw.`,
        "The plan uses the running-power estimate for quarters outside the learned temperature range.")]);
      }
    }
    // The fit is used as it was stored: no coefficient is edited between the
    // fit and the plan. A heater the fit says nothing about cannot be planned from it.
    const fit = stored.rooms.get(room.key), model = fit?.model?.heater && fit.model.heater.c_per_kwh > 0 ? fit.model : null;
    if (!model && !stored.unavailable) snapshot.planning_warnings = mergePlanningWarnings(snapshot.planning_warnings, [planningWarning(
      "room_model_pending", room.key, fit?.fitted_at ? `${room.name}: its history is still too short for a room model.`
        : `${room.name}: its room model has not been fitted yet.`,
      `${room.name} is planned on its measured electricity until its model is stored; its comfort instructions remain active.`)]);
    prepared.push({ key: room.key, name: room.name, device_keys: room.models.map(m => m.key),
      model: model ? plannerRoomModel(model).model : null, rated_power_w: ratedPowerW,
      ...(model ? { rest: { model, peer_references: fit!.peer_references, door: fit!.door ?? null, connected: fit!.connected ?? null }, model_source: { kind: "general" as const, revision: fit!.fitted_at } } : {}),
      // A heat pump's draw is planned from only where the unit is the room's one heater.
      ...(model && room.models.length === 1 && isHeatPumpDrawResponse(model.heat_pump_draw) ? { heat_pump_draw: model.heat_pump_draw } : {}),
      maximum_power_w_by_slot: summerLockout.map((locked, i) => locked ? 0 : Math.max(baselineCapW, weather?.[i] ?? 0, startDraws?.[i] ?? 0)) });
  }
  return { snapshot, rooms: prepared, rest: { names: stored.names, location: stored.location, ...(stored.humidity ? { humidity: stored.humidity } : {}), ...(stored.house ? { house: stored.house } : {}) } };
}

/**
 * What each room's targets are resolved with beside its Comfort routine: the
 * vacation the snapshot carries and the room's dew point over the last day.
 * See docs/energy-optimisation/vacation-mode.md.
 *
 * Never throws and never leaves a room out. An unreadable vacation is no
 * vacation; a room whose humidity is missing is held at its Off temperature;
 * each is said in a note that names what it is about.
 *
 * A vacation in force is said in one routine note that names the rooms. A room
 * held above its dew point is not said per plan: the Comfort editor shows the
 * figure, and the plan's `room_targets` carry it for every quarter.
 */
export function roomTargetContexts(snapshot: OptimisationSnapshot, rooms: readonly { key: string; name: string }[],
  schedules: ReadonlyMap<string, unknown>, dew: { data: unknown; error: unknown }, capturedMs: number,
  notes: ReturnType<typeof planningWarning>[]): Map<string, RoomTargetContext> {
  const starts = snapshot.slots.map(slot => slot.start);
  const lockout = summerHeatingLockoutForStarts(starts, snapshot.timezone);
  const { vacation, problem } = readVacation(snapshot.vacation);
  const quarters = vacationQuarters(starts, vacation);
  const scheduled = rooms.filter(room => isZoneComfortSchedule(schedules.get(room.key)));
  if (problem) {
    notes.push(planningWarning("vacation_unreadable", "home", `Vacation mode could not be read: ${problem}.`,
      "The home is planned as if no vacation were set. Set the vacation again in Home Assistant."));
  } else if (vacation && quarters && scheduled.length) {
    // A routine note, not a warning: it is what the household asked for (planning-warnings.ts).
    const until = vacation.end_ms !== null ? `until ${vacationStamp(vacation.end_ms, snapshot.timezone)}` : "until it is switched off";
    const from = vacation.start_ms !== null && vacation.start_ms > capturedMs ? `from ${vacationStamp(vacation.start_ms, snapshot.timezone)} ` : "";
    notes.push(planningWarning("vacation_mode", "home",
      `Vacation mode ${from}${until}: ${scheduled.map(room => room.name).join(", ")} ${scheduled.length === 1 ? "is" : "are"} held in Off mode whatever the Comfort routine says.`,
      vacation.end_ms !== null ? "Each room is warmed again in time for its first Comfort period after the vacation ends."
        : "The Comfort routine applies again when vacation mode is switched off."));
  }
  const protectedRooms = scheduled.filter(room => (schedules.get(room.key) as ZoneComfortSchedule).off_above_dew_point === true);
  const dewPoints = readRoomDewPoints(dew.data, capturedMs);
  if (dew.error && protectedRooms.length) {
    console.error("[ENERGY-OPTIMISATION] room dew points unavailable", dew.error);
    notes.push(planningWarning("room_dew_point_unavailable", "rooms", "The rooms' dew points could not be read.",
      `${protectedRooms.map(room => room.name).join(", ")}: held at the Off temperature in Off mode for this plan, without dew point protection.`));
  }
  const contexts = new Map<string, RoomTargetContext>();
  for (const room of rooms) {
    const reading = dewPoints.get(room.key), wanted = protectedRooms.includes(room);
    // A room that has never measured humidity has nothing missing: it is simply held at its Off temperature.
    if (wanted && !dew.error && reading?.measured && reading.dew_point_c === null) {
      notes.push(planningWarning("room_dew_point_missing", room.key, `${room.name}: its humidity over the last day is missing.`,
        `${room.name} is held at its Off temperature in Off mode, without dew point protection, until its humidity is known again.`));
    }
    contexts.set(room.key, { lockout, ...(quarters ? { vacation: quarters } : {}),
      ...(wanted && typeof reading?.dew_point_c === "number" ? { dew_point_c: reading.dew_point_c } : {}) });
  }
  return contexts;
}

/**
 * Each room's planning input, from its stored model and what is true now: the
 * owner's current Comfort routine, the room's latest temperature, the heat its
 * last day of heating still has on the way, its connected rooms' latest
 * readings and the weather of the plan. Nothing is fitted or searched here.
 */
export async function captureRoomPlanningState(
  supabase: RoomEvidenceDatabase, customerId: string, homeId: string,
  snapshot: OptimisationSnapshot, rooms: CapturedRoom[], rest: RoomRestContext = { names: {}, location: null },
): Promise<OptimisationSnapshot> {
  if (rooms.length === 0) return { ...snapshot, thermal_zones: [] };
  delete snapshot.room_outdoor_estimate_c;
  const recentEnd = Math.floor(Date.parse(snapshot.captured_at) / SLOT_MS) * SLOT_MS;
  const quarters = recentQuarterStarts(recentEnd);
  const delayedRooms = rooms.filter(room => (room.model?.heat_lag_h ?? 0) > 0);
  const modelledRooms = rooms.filter(room => room.rest);
  // A connected room is read only where a model gives it a share: the room's model, or its model with connected rooms' heaters.
  const connectedRooms = modelledRooms.filter(room => [room.rest!.model, room.rest!.connected?.model].some(model => model?.peers_per_h.some(share => share > 0)));
  const captured = Date.parse(snapshot.captured_at);
  const missingWeather = snapshot.slots.some((_, i) =>
    typeof snapshot.outdoor_temperature_c?.[i] !== "number" || !Number.isFinite(snapshot.outdoor_temperature_c[i]));
  const [latestResult, scheduleResult, recentResult, connectedReadings, outdoorResult, dewResult] = await Promise.all([
    // Available observations remain evidence independently of their report age.
    supabase.rpc("get_energy_latest_room_temperatures", {
      p_customer_id: customerId, p_home_id: homeId, p_from: "1970-01-01T00:00:00.000Z",
    }),
    supabase
      .from("energy_optimisation_comfort_schedules")
      .select("room_key, weekday_modes, weekend_modes, off_temperature_c, low_temperature_c, high_temperature_c, off_above_dew_point")
      .eq("home_id", homeId),
    // Every modelled room needs the observation interval and elapsed inputs,
    // and the last day's outdoor temperature for its surroundings.
    modelledRooms.length
      ? supabase.rpc("get_energy_room_planning_history", {
        p_customer_id: customerId, p_home_id: homeId,
        p_room_keys: modelledRooms.map(room => room.key),
        p_from: new Date(quarters[0]).toISOString(), p_to: new Date(recentEnd).toISOString(),
      })
      : Promise.resolve({ data: [], error: null }),
    // The latest reading of each connected room: one indexed row per connection.
    connectedRooms.length
      ? readDoorwayProbes(supabase, homeId, connectedRooms.map(room => room.key), null, new Date(captured).toISOString()).catch(error => {
          console.error("[ENERGY-OPTIMISATION] connected room readings unavailable", error);
          return null;
        })
      : Promise.resolve<DoorwayProbeRow[]>([]),
    // A stale weather observation is still an anchor. No age or gap threshold
    // may erase it when the provider is unavailable.
    missingWeather ? supabase.from("energy_optimisation_outdoor_slots")
      .select("start_ts,temperature_c").eq("home_id", homeId).lte("start_ts", snapshot.captured_at)
      .not("temperature_c", "is", null).order("start_ts", {ascending: false}).limit(1)
      : Promise.resolve({data: [], error: null}),
    // The last day's hourly temperature and humidity of the rooms that measure humidity, for dew point
    // protection: one small read of the newest hours, which can never cost a plan anything else.
    Promise.resolve(supabase.rpc("capture_energy_room_dew_points", {
      p_home_id: homeId, p_customer_id: customerId, p_room_keys: rooms.map(room => room.key),
    })).then(result => result.error ? { data: null, error: result.error } : result, error => ({ data: null, error })),
  ]);
  for (const result of [latestResult, scheduleResult, recentResult]) {
    if (result.error) {
      console.error("[ENERGY-OPTIMISATION] room evidence unavailable", result.error);
      snapshot.planning_warnings = mergePlanningWarnings(snapshot.planning_warnings, [planningWarning(
        "room_evidence_unavailable", "rooms", "Some room evidence could not be read.",
        "Planning continues using the available room evidence and measured demand profiles.")]);
    }
  }
  const temperature = new Map<string, number>();
  const observations = new Map<string, RoomStateReading>();
  for (const row of latestResult.data ?? []) {
    const value = Number(row.room_temperature_c);
    if (!temperature.has(row.room_key) && row.room_temperature_c !== null && Number.isFinite(value)) {
      temperature.set(row.room_key, value);
      const start = Date.parse(row.start_ts);
      if (Number.isFinite(start)) observations.set(row.room_key, { start_ms: start, end_ms: start + SLOT_MS, mean_c: value });
    }
  }
  const schedules = new Map<string, unknown>((scheduleResult.data ?? []).map((row: Record<string, unknown>) => [row.room_key as string, {
    weekday_modes: row.weekday_modes, weekend_modes: row.weekend_modes,
    off_temperature_c: Number(row.off_temperature_c), low_temperature_c: Number(row.low_temperature_c),
    high_temperature_c: Number(row.high_temperature_c), off_above_dew_point: row.off_above_dew_point === true,
  }]));
  const targetNotes: ReturnType<typeof planningWarning>[] = [];
  const targetContexts = roomTargetContexts(snapshot, rooms, schedules, dewResult, captured, targetNotes);
  snapshot = { ...snapshot, room_targets: compileRoomTargets(snapshot.slots.map(slot => slot.start), snapshot.timezone, rooms, schedules, targetContexts) };
  let history = (recentResult.data ?? []) as RoomPlanningHistory[];
  // A stale thermometer is still evidence. Extend only when its observation is
  // outside the normal read; age never disqualifies a room or means idle time.
  const oldest = Math.min(quarters[0], ...modelledRooms.flatMap(room => {
    const reading = observations.get(room.key);
    return reading && reading.start_ms < quarters[0] ? [reading.start_ms - RECENT_HEAT_QUARTERS * SLOT_MS] : [];
  }));
  if (oldest < quarters[0]) {
    const extended = await supabase.rpc("get_energy_room_planning_history", {
      p_customer_id: customerId, p_home_id: homeId, p_room_keys: modelledRooms.map(room => room.key),
      p_from: new Date(oldest).toISOString(), p_to: new Date(recentEnd).toISOString(),
    });
    if (!extended.error) history = extended.data ?? [];
    else snapshot.planning_warnings = mergePlanningWarnings(snapshot.planning_warnings, [planningWarning(
      "room_evidence_unavailable", "rooms", "Some elapsed room inputs could not be read.",
      "Room state estimates retain received inputs and exclude unobserved heater warmth.")]);
  }
  const historyByRoom = new Map(history.map(row => [row.room_key, row]));
  const observedWeather = history.flatMap(row => row.outdoor_quarters ?? []);
  for (const row of outdoorResult.data ?? []) {
    if (row.temperature_c != null && Number.isFinite(Number(row.temperature_c))) {
      observedWeather.push([Date.parse(row.start_ts), Number(row.temperature_c)]);
    }
  }
  const observedOutdoor = observedWeather.filter(([at, value]) => at <= captured && Number.isFinite(value))
    .sort((a, b) => b[0] - a[0])[0]?.[1];
  if (missingWeather) {
    const observed = observedWeather.map(([, value]) => value)
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    // Only observed weather can add a capture anchor. Provider values are
    // combined by roomOutdoorSeries; no estimate is written to observation tables.
    if (observed.length) snapshot.room_outdoor_estimate_c = Math.min(...observed);
    const resolved = roomOutdoorSeries(snapshot);
    snapshot.planning_warnings = mergePlanningWarnings(snapshot.planning_warnings?.filter(w => w.code !== "outdoor_estimate"), [planningWarning(
      "outdoor_estimate", "rooms", "Outdoor forecast coverage is incomplete.",
      resolved ? "Missing room-weather quarters use the coldest available observed or forecast temperature; known forecast quarters are retained."
        : "No outdoor observation or forecast supports a room-temperature projection. Compatible comfort instructions and measured demand remain active.",
      { estimated_quarters: snapshot.slots.filter((_, i) => !Number.isFinite(snapshot.outdoor_temperature_c?.[i])).length,
        ...(resolved ? { estimate_c: Math.min(...resolved) } : {}) })]);
  }
  const clock = roomPlanClock(snapshot);
  const historyWarnings: ReturnType<typeof planningWarning>[] = [];

  // What each room is given over the plan besides its own heater: the
  // temperature it exchanges heat with, from its connected rooms' forecasts,
  // and its warming from the sun and its surroundings. One weather for the home.
  const weather = roomRestPlanWeather({ starts_ms: snapshot.slots.map(slot => Date.parse(slot.start)), now_ms: clock.start_ms,
    outdoor_c: roomOutdoorSeries(snapshot) ?? snapshot.outdoor_temperature_c, observed_outdoor: observedWeather,
    irradiance_w_m2: snapshot.solar_irradiance_w_per_m2, location: rest.location ?? snapshot.location ?? null });
  const roomName = (key: string) => rest.names[key] ?? rooms.find(room => room.key === key)?.name ?? key;
  // How the house as a whole cools over this plan, from the home's stored fit: what a connected room in Off mode
  // is taken to follow from its present reading (owner, 15 December 2026). Null without a fit or any outdoor
  // temperature; connected rooms in Off mode then stay at their present reading, and the plan says which.
  let cooling: ReturnType<typeof houseCoolingAhead> = null;
  try { cooling = houseCoolingAhead(rest.house, weather); } catch (error) { console.error("[ENERGY-OPTIMISATION] house cooling unavailable", error); }
  // Each connected room's own bounds on that curve, worked out once per room however many rooms read it.
  const roomCurves = new Map<string, ReturnType<typeof houseCoolingAhead>>();
  const roomCooling = (peer: string) => {
    if (!roomCurves.has(peer)) {
      let curve = cooling;
      try { curve = roomCoolingAhead(cooling, rest.house, peer, weather); } catch (error) { console.error("[ENERGY-OPTIMISATION] room cooling unavailable", peer, error); }
      roomCurves.set(peer, curve);
    }
    return roomCurves.get(peer)!;
  };
  const heldInOff = new Set<string>();
  const boundaries = new Map<string, number[]>(), given = new Map<string, number[]>();
  let meanSun = false, meanSurroundings = false;
  // The quarters in which each connected room is in Off mode, from the resolution its own targets came from:
  // inside a vacation every room of the home, a connected room with no heater of ours included; otherwise a
  // planned room whose own mode is Off. A room in Off mode is not taken warmer than it is, and its heater
  // does not run as it usually does: it counts for what holds its own room, added below once every room's
  // forcing is built (docs/energy-optimisation/room-rest-model.md, "Connected rooms in Off mode").
  const vacationOff = targetContexts.values().next().value?.vacation ?? null;
  const offQuarters = new Map<string, readonly boolean[] | null>();
  const roomOff = (key: string): readonly boolean[] | null => {
    if (!offQuarters.has(key)) {
      const planned = snapshot.room_targets?.members[key] ? snapshot.room_targets.slots.map(slot => slot[key]?.mode === "off") : null;
      const off = planned ?? vacationOff;
      offQuarters.set(key, off?.some(Boolean) ? off : null);
    }
    return offQuarters.get(key)!;
  };
  // Each room's forcing as it was built, and the rooms given a connected heater whose own room is in Off mode.
  const built = new Map<string, { model: RoomRestModel; forcing: RoomRestPlanForcing }>();
  const warmedByOff: { room: CapturedRoom; heaters: RoomRestPlanHeater[]; off: Record<string, readonly boolean[]>; given: number[]; shared: RoomRestSharedHeater[] }[] = [];
  const forcedRooms = rooms.map(room => {
    if (!room.rest) return room;
    const now: Record<string, number> = {}, peerOff: Record<string, readonly boolean[]> = {};
    for (const key of new Set([...room.rest.model.peers, ...(room.rest.connected?.model.peers ?? []), ...(room.rest.connected?.heaters.map(heater => heater.peer) ?? [])])) {
      const off = roomOff(key);
      if (off) peerOff[key] = off;
      // The connected room's own thermometer, as the model's history read it; else its room temperature.
      const reading = connectedReadings?.find(row => row.room_key === room.key && row.other_key === key)?.quarters.at(-1)?.[1];
      const value = typeof reading === "number" && Number.isFinite(reading) ? reading : temperature.get(key);
      if (value !== undefined) now[key] = value;
    }
    // A room whose model uses a door is planned with the door as the two rooms' newest humidity shows
    // it, as one figure for the coming day. Without that humidity it is planned exactly as before
    // humidity was used, and the plan names the room and the door.
    const door = roomRestDoorPlan(room.rest, { room_key: room.key, hour: clock.start_ms / 3_600_000, room_c: temperature.get(room.key), peer_c: now, humidity: rest.humidity });
    if (door.unknown.length) {
      const peers = door.unknown.map(roomName).join(", ");
      historyWarnings.push(planningWarning("room_door_unknown", room.key,
        `${room.name}: the humidity that shows whether the door to ${peers} is open is missing.`,
        `${room.name} is planned as it was before humidity was used, with one figure for its exchange with ${peers}.`));
    }
    // A room whose model is given connected rooms' heaters is planned with each of them running as it
    // usually does. Where that is not known for one, it is planned exactly as before they were used.
    const connected = roomRestConnectedPlan(room.rest, door);
    if (connected.unknown.length) {
      const peers = connected.unknown.map(roomName).join(", ");
      historyWarnings.push(planningWarning("room_connected_heater_unknown", room.key,
        `${room.name}: how the heater in ${peers} usually runs is not known yet.`,
        `${room.name} is planned as it was before connected rooms' heaters were used, without the warmth it gets from ${peers}.`));
    }
    const forcing = roomRestPlanForcing({ model: connected.model, peer_references: room.rest.peer_references, heaters: connected.heaters }, weather, now, peerOff, cooling ? roomCooling : null);
    if (forcing.unknown_peers.length) {
      const peers = forcing.unknown_peers.map(roomName).join(", ");
      historyWarnings.push(planningWarning("room_connected_unknown", room.key,
        `${room.name}: nothing is known about the temperature of ${peers}.`,
        `${room.name} is planned on its measured electricity until ${peers} has a reading; its comfort instructions remain active.`));
      return { ...room, model: null };
    }
    if (forcing.off_unread_peers.length) {
      const peers = forcing.off_unread_peers.map(roomName).join(", ");
      historyWarnings.push(planningWarning("room_connected_off_unread", room.key,
        `${room.name}: there is no temperature reading for ${peers}, in Off mode during this plan.`,
        `${peers} could not be followed from its present temperature as it cools, so ${room.name} is planned with ${peers} at the temperature it usually has at each time of day and outdoor temperature. That may be warmer than it is, and ${room.name} may then need more heating than planned.`));
    }
    for (const peer of forcing.off_held_peers) heldInOff.add(peer);
    if (forcing.colder.length) {
      const coldest = Math.min(...forcing.colder.map(peer => peer.coldest_outdoor_c ?? Infinity));
      const peers = forcing.colder.map(peer => roomName(peer.peer)).join(", ");
      historyWarnings.push(planningWarning("room_connected_colder", room.key,
        `${room.name}: the forecast is colder than any day in the history of ${peers}${Number.isFinite(coldest) ? ` (coldest ${coldest.toFixed(1)} °C outdoors)` : ""}.`,
        `The temperature of ${peers} is continued along its measured change with the cold, never warmer than its coldest reference.`,
        Number.isFinite(coldest) ? { coldest_outdoor_c: coldest } : undefined));
    }
    // A heat pump's warming per kWh is known over the outdoor temperatures it has run in. A forecast
    // colder than those is planned at the coldest one's figure, and says so: the plan then counts on
    // more heat per kWh than a colder day gives.
    const line = room.rest.model.heater?.outdoor, coldest = Math.min(...weather.outdoor_c.filter((value): value is number => value !== null));
    if (line && coldest < line.from_c) historyWarnings.push(planningWarning("room_heater_outdoor_range", room.key,
      `${room.name}: the forecast is colder than the weather its heat pump's heat per kWh was measured in (${coldest.toFixed(1)} °C against ${line.from_c.toFixed(1)} °C outdoors).`,
      `${room.name} is planned with its heat pump's heat per kWh at ${line.from_c.toFixed(1)} °C. Colder than that it gives less, so the room may need more electricity than planned.`,
      { coldest_outdoor_c: coldest, measured_from_c: line.from_c }));
    meanSun ||= forcing.mean_sun; meanSurroundings ||= forcing.mean_surroundings;
    if (forcing.boundary_c) boundaries.set(room.key, forcing.boundary_c);
    given.set(room.key, forcing.given_c_per_h);
    built.set(room.key, { model: connected.model, forcing });
    if (connected.heaters.some(heater => peerOff[heater.peer])) warmedByOff.push({ room, heaters: connected.heaters, off: peerOff, given: forcing.given_c_per_h, shared: forcing.shared });
    // The planner's form of the model the forcing was made with: the door model at its figure for this plan,
    // or the model with connected rooms' heaters.
    return connected.model !== room.rest.model ? { ...room, model: forcing.model, rest: { ...room.rest, model: connected.model } } : room;
  });
  // A connected heater whose own room is in Off mode counts for what it needs to hold that room at its own
  // target, from that room's own stored fit, its present reading and the forcing built for it above (owner,
  // 14 December 2026). One fixed pass: every need is worked out before any room is given one, so no room's
  // need depends on another's, and nothing is iterated. A need that cannot be worked out leaves the heater
  // counting for nothing, as it did before; the room it warms is still planned, and the plan names both.
  if (warmedByOff.length) {
    const holding = new Map<string, { holding_kw: number[] | null; rated_kw: number | null } | null>();
    for (const key of new Set(warmedByOff.flatMap(entry => entry.heaters.map(heater => heater.peer)))) {
      const own = rooms.find(room => room.key === key), made = built.get(key);
      if (!own || !made || !snapshot.room_targets?.members[key]) { holding.set(key, null); continue; }
      // The heater's rated power as the room's devices state it and as its fit saw it. Where the two differ, the
      // heater is taken to give no more than the smaller and to run for the power's share of the larger:
      // neither can count the heater for more than it does.
      const stated = [own.rated_power_w / 1000, made.model.heater?.rated_kw].filter((kw): kw is number => typeof kw === "number" && Number.isFinite(kw) && kw > 0);
      const least = stated.length ? Math.min(...stated) : null, most = stated.length ? Math.max(...stated) : null;
      let kw: number[] | null = null;
      try {
        kw = least !== null ? roomRestHeaterHolding(made.model, made.forcing, weather, { room_c: temperature.get(key),
          target_c: snapshot.room_targets.slots.map(slot => slot[key]?.target_c),
          capability_kw: own.maximum_power_w_by_slot.map(watts => Math.min(least, watts / 1000)) }) : null;
      } catch (error) {
        console.error("[ENERGY-OPTIMISATION] connected heater holding unavailable", key, error);
      }
      holding.set(key, { holding_kw: kw, rated_kw: most });
    }
    for (const entry of warmedByOff) {
      const unknown = addConnectedHolding(entry.given, entry.heaters, entry.off, key => holding.get(key) ?? null, entry.shared);
      if (!unknown.length) continue;
      const peers = unknown.map(roomName).join(", ");
      historyWarnings.push(planningWarning("room_connected_heater_off_unknown", entry.room.key,
        `${entry.room.name}: what the heater in ${peers} needs to keep ${peers} at its own minimum temperature, in Off mode during this plan, could not be worked out.`,
        `${entry.room.name} is planned without warmth from the heater in ${peers} while ${peers} is in Off mode. If that heater runs, ${entry.room.name} may be heated more than it needs.`));
    }
  }
  // Without the home's fit of how the house cools, a connected room in Off mode is kept at its present reading
  // for the whole of each Off stretch, as it was before that fit existed. An unheated room cools, so the rooms
  // beside it can be planned too warm: one note for the home, naming the rooms that were kept.
  if (heldInOff.size) {
    const peers = [...heldInOff].sort().map(roomName).join(", ");
    historyWarnings.push(planningWarning("room_connected_off_held", "rooms",
      `${peers}: how the house as a whole cools is not known for this plan, so ${heldInOff.size === 1 ? "this room is" : "these rooms are"} taken to stay at ${heldInOff.size === 1 ? "its" : "their"} present temperature while in Off mode.`,
      `An unheated room cools, so the rooms connected to ${peers} may need more heating than planned. The house's cooling is learned once a day from the rooms' stored history and needs an outdoor forecast.`));
  }
  if (meanSun) historyWarnings.push(planningWarning("room_sun_estimate", "rooms", "The irradiance forecast or the home's location is incomplete.",
    "Rooms warmed by the sun use their mean warming from the sun over their history for the quarters without a forecast."));
  if (meanSurroundings) historyWarnings.push(planningWarning("room_surroundings_estimate", "rooms", "The last day's outdoor temperature is incomplete.",
    "Rooms whose surroundings follow the weather use their mean warming from their surroundings for the quarters it is missing."));

  const recent = new Map<string, number[]>();
  const stored = new Map<string, number>();
  for (const room of delayedRooms) {
    const readings = historyByRoom.get(room.key);
    // A failed read already has its database warning; an empty successful read
    // is missing observation coverage and still needs the room-specific note.
    if (!readings && recentResult.error) continue;
    const temperatureStarts = new Set(readings?.temperature_starts ?? []);
    const heaterWatts = new Map(readings?.heater_quarters ?? []);
    const outdoor = new Map(readings?.outdoor_quarters ?? []);
    recent.set(room.key, quarters.map(start => heaterWatts.get(start) ?? 0));
    const heat = room.model ? storedRoomHeat(room.model, quarters.map(start => ({
      watts: heaterWatts.get(start) ?? null, outdoor_c: outdoor.get(start) ?? null,
    }))) : 0;
    stored.set(room.key, heat);

    const warning = roomHistoryWarning(room, "room_heat_history_missing", quarters, [
      { label: "Room temperature", observed: temperatureStarts },
      { label: "Heater energy", observed: heaterWatts },
    ], "The forecast counts measured heater energy and bounds remaining warmth where room or weather readings are missing.", snapshot.timezone);
    if (warning) historyWarnings.push(warning);
  }
  const initializedRooms = forcedRooms.map(room => {
    if (!room.model || !room.rest || isEquilibrium(room.model)) return room;
    const reading = observations.get(room.key);
    // Initial state uses the nowcast or observed weather, never tomorrow's
    // colder estimate. The resolved cold-side series belongs to future planning.
    const nowcast = snapshot.outdoor_temperature_c?.[0];
    const outdoor = typeof nowcast === "number" && Number.isFinite(nowcast) ? nowcast : observedOutdoor;
    if (!reading || outdoor === undefined) return { ...room, model: null };
    try {
      const source = historyByRoom.get(room.key);
      const power = new Map(source?.heater_quarters ?? []);
      const elapsedWeather = new Map(source?.outdoor_quarters ?? []);
      const starts = [...new Set([...power.keys(), ...elapsedWeather.keys()])].sort((a, b) => a - b);
      // Between its latest reading and the capture the room is given what it is given in the plan's first quarter.
      const model = { ...room.model, background_gain_c_per_h: room.model.background_gain_c_per_h + (given.get(room.key)?.[0] ?? 0) };
      const state = estimateRoomState(model, { reading,
        intervals: starts.map(start => ({ start_ms: start, end_ms: start + SLOT_MS,
          heater_w: power.get(start) ?? null, outdoor_c: elapsedWeather.get(start) ?? null })),
        fallback: { outdoor_c: outdoor, house_c: boundaries.get(room.key)?.[0] ?? 0, solar_w_per_m2: 0 },
      }, clock.start_ms);
      temperature.set(room.key, state.temperature_c);
      stored.set(room.key, state.stored_heat_c);
      if (state.missing_power.length && !historyWarnings.some(w => w.scope === room.key && (w.code === "room_heat_history_missing" || w.code === "room_heat_history_late"))) {
        const older = state.missing_power.some(span => span.start_ms < recentEnd - 2 * SLOT_MS);
        historyWarnings.push(planningWarning(older ? "room_heat_history_missing" : "room_heat_history_late", room.key,
          `${room.name}: the capture temperature is estimated from its latest measured interval.`,
          "Received heater energy is retained; unreceived energy contributes no assumed warmth.",
          { observed_through: new Date(state.observed_through).toISOString(), intervals: JSON.stringify(state.missing_power) }));
      }
      // The exchange temperature and the warming of the elapsed time are this plan's first quarter's,
      // by construction; only a missing outdoor reading is reported as an estimate.
      const estimated = state.estimated_boundary.map(span => ({ ...span, fields: span.fields.filter(field => field === "outdoor_c") })).filter(span => span.fields.length);
      if (estimated.length) historyWarnings.push(planningWarning(estimated.some(span => span.start_ms < recentEnd - 2 * SLOT_MS) ? "room_state_boundary_estimate" : "room_state_boundary_late", room.key,
        `${room.name}: elapsed room conditions are estimated.`,
        "The capture state uses received outdoor history and the plan's first quarter for what the room is given.",
        { observed_through: new Date(state.observed_through).toISOString(), intervals: JSON.stringify(estimated) }));
      return room;
    } catch (error) {
      historyWarnings.push(planningWarning("room_evidence_unavailable", room.key,
        `${room.name}: the capture state could not be estimated from its room evidence.`,
        "Comfort commands and measured electrical demand remain active.",
        { reason: error instanceof Error ? error.message : String(error) }));
      return { ...room, model: null };
    }
  });
  // Where each heat pump stood in a run at capture, from the last day's metered quarters. The
  // meter read here is the room's: it tells one unit's runs only where that unit is the room's
  // only heater. Any other heat pump is taken to be running steadily, never to be about to start.
  const runs = new Map<string, ReturnType<typeof heatPumpRunAfter>>();
  for (const room of initializedRooms) {
    if (!room.rest || room.device_keys.length !== 1) continue;
    const watts = new Map(historyByRoom.get(room.key)?.heater_quarters ?? []);
    runs.set(room.device_keys[0], heatPumpRunAfter(quarters.map(start => watts.get(start))));
  }
  if (runs.size) snapshot = { ...snapshot, device_models: snapshot.device_models.map(model =>
    model.heat_pump_run && runs.has(model.key) ? { ...model, heat_pump_run: { ...model.heat_pump_run, run: runs.get(model.key)! } } : model) };
  // A room is planned after the rooms whose heaters warm it, and their plans then take the place of what was
  // counted for those heaters above (room-shared-heat.ts; owner, 16 December 2026).
  const sharedHeat = new Map([...built].map(([key, { forcing }]) => [key, forcing.shared.filter(heater => heater.peer !== key && built.has(heater.peer)).map(({ peer, ...heater }) =>
    ({ room_key: peer, ...heater, counted_c_per_h: heater.counted_c_per_h.map(fine), taken_c: heater.taken_c.map(fine) }))]));
  const { zones, warnings } = roomPlanningZones(snapshot, initializedRooms, {
    schedules, temperature_c: temperature, temperature_observation: observations, recent_heat_w: recent, stored_heat_c: stored,
    passive_heat_c_per_h: given, doorway_boundary_c: boundaries, shared_heat: sharedHeat, targets: targetContexts,
  });
  // Silent degradation is worse than none, so what was skipped is said out loud.
  if (warnings.length > 0) {
    console.info(`[ENERGY-OPTIMISATION] ${warnings.length} of ${rooms.length} rooms not comfort-forecast: ` +
      warnings.map(warning => warning.message).join("; "));
  }
  return { ...snapshot, thermal_zones: sharingOrder(zones), planning_warnings: mergePlanningWarnings(snapshot.planning_warnings, historyWarnings, targetNotes, warnings) };
}

/** Complete the durable observation stage before native room preparation. */
export function applyConnectedRoomCapture(snapshot: OptimisationSnapshot,
  nodes: ConnectedRoomPlanningNode[], warnings: import("./planner/planning-warnings.ts").PlanningWarning[]): OptimisationSnapshot {
  return applyRoomCaptureFields(snapshot, nodes, warnings, nodes);
}

export type CompletedRoomHeader = Pick<ConnectedRoomPlanningNode, "key" | "start_temperature_c" | "start_stored_heat_c"> & { required_peers: string[] };

export function completeOwnedRoomCapture(snapshot: OptimisationSnapshot, nodes: CompletedRoomHeader[], warnings: import("./planner/planning-warnings.ts").PlanningWarning[]) {
  return { snapshot: applyRoomCaptureFields(snapshot, nodes, warnings, []), completed_node_keys: nodes.map(node => node.key) };
}

function applyRoomCaptureFields(snapshot: OptimisationSnapshot, states: Pick<ConnectedRoomPlanningNode, "key" | "start_temperature_c" | "start_stored_heat_c">[],
  warnings: import("./planner/planning-warnings.ts").PlanningWarning[], nodes: ConnectedRoomPlanningNode[]): OptimisationSnapshot {
  const pending=snapshot.room_network_capture;
  if(!pending)throw new Error("No pending connected room capture");
  const outdoorKnown=roomOutdoorSeries(snapshot)!==null;
  const models=new Map(pending.rooms.map(room=>[room.key,outdoorKnown&&room.connected_exchange&&connectedRoomHeaterSupported(room.connected_exchange)&&!roomResponseEvidenceLimited(room.model_warnings)?room.model:null]));
  const captured=new Map(states.map(node=>[node.key,node]));
  const {room_network_capture:_pending,room_network:_previous,...complete}=snapshot;
  return {...complete,room_network:{nodes,forecast:connectedRoomForecastIdentity()},thermal_zones:snapshot.thermal_zones?.map(zone=>{
    if(!models.has(zone.key))return zone;
    const node=captured.get(zone.key);
    return {...zone,model:node?models.get(zone.key)!:null,start_temperature_c:node?.start_temperature_c??zone.start_temperature_c,
      start_stored_heat_c:node?.start_stored_heat_c??zone.start_stored_heat_c};
  }),planning_warnings:mergePlanningWarnings(snapshot.planning_warnings?.filter(w=>!(captured.has(w.scope)&&w.code==="room_forecast_estimate")),warnings)};
}
