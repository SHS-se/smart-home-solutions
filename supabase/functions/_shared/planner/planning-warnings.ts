/** Data quality affects estimates and visibility, never household admission. */
export interface PlanningWarning {
  code: string;
  scope: string;
  severity: "warning" | "error";
  message: string;
  consequence: string;
  evidence?: Record<string, string | number | null>;
  entity_id?: string;
}

const ROUTINE_LEARNING_CODES = new Set([
  "profile_estimated", "device_history_estimated", "running_power_unknown",
  "pool_model_quality", "room_model_quality", "room_passive_heat_learning", "room_estimate", "room_forecast_estimate", "room_heating_band_estimated", "room_heating_response_learning",
  "limited_idle_observations", "limited_response_observations",
  "pool_empirical_service", "pool_history_late", "pool_draw_estimated", "room_heat_history_late", "room_state_boundary_late", "boiler_power_estimated", "baseline_ev_load_balanced",
  "ev_replacement_price_history", "ev_usage_history_late",
  // The room resting-temperature model: a room not fitted yet, and what stood in for a missing forecast.
  "room_model_pending", "room_connected_colder", "room_sun_estimate", "room_surroundings_estimate",
  // A heat pump room's forecast is outside the outdoor temperatures its warming per kWh was measured in.
  "room_heater_outdoor_range",
  // A vacation the household set: what the plan does for it, said so that the plan explains itself. Nothing to act on.
  "vacation_mode", "vacation_hot_water",
  // From the app: a day at home is forecast from days at home, and which days those were.
  "home_days_forecast",
]);

export function actionablePlanningWarnings(warnings: readonly PlanningWarning[]): PlanningWarning[] {
  return warnings.filter(warning => !ROUTINE_LEARNING_CODES.has(warning.code));
}

export function mergePlanningWarnings(...groups: Array<readonly PlanningWarning[] | null | undefined>): PlanningWarning[] {
  const warnings = new Map<string, PlanningWarning>();
  for (const group of groups) for (const warning of Array.isArray(group) ? group : []) {
    if (!warning || typeof warning !== "object" ||
      ![warning.code, warning.scope, warning.message, warning.consequence].every(value => typeof value === "string") ||
      !["warning", "error"].includes(warning.severity)) continue;
    warnings.set(`${warning.scope}:${warning.code}`, warning);
  }
  return [...warnings.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, warning]) => warning);
}

export function planningWarning(code: string, scope: string, message: string, consequence: string,
  evidence?: PlanningWarning["evidence"], severity: PlanningWarning["severity"] = "warning"): PlanningWarning {
  return { code, scope, severity, message, consequence, ...(evidence ? { evidence } : {}) };
}
