import type { EmpiricalDeviceModelInput } from "./planning-contracts.ts";
import type { DeviceCommand } from "./device-commands.ts";
import { heatingDraw } from "./weather-heating.ts";
import { heatPumpRunDrawAt, isHeatPumpRunDraw, RUNNING_HOUR, STEADY_RUN, type HeatPumpRun, type HeatPumpRunDraw } from "./heat-pump-draw.ts";

/** Electrical behavior and the writable control surface are independent facts.
 * The scheduler chooses a whole-interval Boolean, never watts or a native target. */
export type RoomHeater =
  | { actuator: "switch"; power: { kind: "fixed"; on_w: number } }
  | { actuator: "setpoint"; power: { kind: "fixed"; on_w: number } | { kind: "inverter"; on_w: number; profile: EmpiricalDeviceModelInput["weather_heating"];
    /** The unit's learned draw by the hour of its run; absent until one is learned. */
    run?: HeatPumpRunDraw } };

export function roomHeater(model: EmpiricalDeviceModelInput): RoomHeater | null {
  const watts = model.active_power_w;
  if (model.category !== "heating" || typeof watts !== "number" || !Number.isFinite(watts) || watts <= 0) return null;
  if (model.control_type === "switch_schedule" && model.load_type === "fixed_full_load") {
    return { actuator: "switch", power: { kind: "fixed", on_w: watts } };
  }
  if (model.control_type !== "setpoint") return null;
  if (model.load_type === "fixed_full_load" || model.load_type === "duty_cycle") {
    return { actuator: "setpoint", power: { kind: "fixed", on_w: watts } };
  }
  return model.load_type === "inverter"
    ? { actuator: "setpoint", power: { kind: "inverter", on_w: watts, profile: model.weather_heating,
      ...(isHeatPumpRunDraw(model.heat_pump_run) ? { run: model.heat_pump_run } : {}) } }
    : null;
}

export function roomHeaterDraw(heater: RoomHeater, outdoorC: number | null) {
  return heater.power.kind === "inverter" && heater.power.profile
    ? heatingDraw(heater.power.profile, outdoorC)
    : null;
}

/** Where a heater stood in a run at capture. Only a heat pump with a learned run has one to follow. */
export function roomHeaterRun(heater: RoomHeater): HeatPumpRun {
  return heater.power.kind === "inverter" && heater.power.run?.run || STEADY_RUN;
}

export const followsRun = (heater: RoomHeater): boolean => heater.power.kind === "inverter" && !!heater.power.run;

/**
 * What a heating quarter is expected to draw in the given hour of the heater's
 * run. A heat pump with a learned run draws that hour's figure for the outdoor
 * temperature, and never less than its steady running draw: a recovering unit does
 * not draw less than a running one. Where the run states no steady figure, and
 * for every other heater, the draw is what it was before runs were followed:
 * the weather draw, else the measured running power.
 */
export function roomHeaterRunDraw(heater: RoomHeater, outdoorC: number | null, hour: number):
  { watts: number; weather: ReturnType<typeof heatingDraw>; run?: { hour: number; band_c: number; revision: number } } {
  const weather = roomHeaterDraw(heater, outdoorC);
  const learned = heater.power.kind === "inverter" ? heater.power.run : undefined;
  const steady = learned ? heatPumpRunDrawAt(learned.bands, RUNNING_HOUR, outdoorC) : null;
  const running = steady
    ? { watts: steady.watts, weather: null, run: { hour: RUNNING_HOUR, band_c: steady.band_c, revision: learned!.revision } }
    : { watts: weather?.watts ?? heater.power.on_w, weather };
  if (!learned || hour >= RUNNING_HOUR) return running;
  const started = heatPumpRunDrawAt(learned.bands, hour, outdoorC);
  return started && started.watts > running.watts
    ? { watts: started.watts, weather: null, run: { hour, band_c: started.band_c, revision: learned.revision } }
    : running;
}

/** Undefined is an incompatible/absent instruction, never an OFF request. */
export function roomHeaterState(heater: RoomHeater, command?: DeviceCommand): boolean | undefined {
  if (heater.actuator === "switch" && command?.type === "switch_schedule" &&
    (command.on_seconds === 0 || command.on_seconds === 900)) return command.on_seconds === 900;
  if (heater.actuator === "setpoint" && command?.type === "heating_schedule" && typeof command.heating === "boolean") return command.heating;
  return undefined;
}

export function roomHeaterCommand(heater: RoomHeater, heating: boolean): DeviceCommand {
  return heater.actuator === "switch"
    ? { type: "switch_schedule", on_seconds: heating ? 900 : 0 }
    : { type: "heating_schedule", heating };
}
