/** Modelled mechanical wear charged once per pool-heater start, SEK. */
export const POOL_START_COST_SEK = 3;

/** Preference per requested charging-setting change; separate from equipment wear.
 * The car's is 0.5 kr (owner decision, 8 December 2026): an extra charging run,
 * a stop and a start, costs 1 kr, so öre of price difference no longer split a session. */
export const EV_CHANGE_PREFERENCE_SEK = .5;
export const BATTERY_CHANGE_PREFERENCE_SEK = .125;
