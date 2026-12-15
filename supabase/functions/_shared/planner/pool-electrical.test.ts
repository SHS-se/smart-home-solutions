// Independently generated synthetic equipment; no captured household inputs.
import { assert, assertEquals } from "@std/assert";
import { poolElectricalCeilingW, poolElectricalDemand, poolElectricalReservation, resolvePoolOperatingDraw } from "./models/pool/electrical.ts";
import { describePoolDrawFallback, RECENT_DRAW_MIN_STEADY_HOURS } from "./models/pool/operating-draw.ts";

const point = (settings: Record<string, number>, heater: number, pump: number, last: string, steady = 40) => ({
  settings, running_hours: steady + 4, steady_hours: steady, electric_w: { heater, pump },
  heat_sessions: 0, electric_kwh: 0, heat_kwh: null, cop: null, first_observed_at: "2026-10-01T00:00:00.000Z", last_observed_at: last });
const learned = (...points: unknown[]) => ({ method: "operating_points_v1", points });
const BOTH = learned(
  point({ heater: 12, pump: 100 }, 3000, 760, "2026-11-02T00:00:00.000Z"),
  point({ heater: 12, pump: 80 }, 3050, 410, "2026-11-10T00:00:00.000Z"),
  point({ heater: 8, pump: 100 }, 1650, 760, "2026-09-23T00:00:00.000Z"));
const members = (heater: unknown, pump: unknown) => [
  { key: "heater", ...(heater === undefined ? {} : { power_setting: heater }) },
  { key: "pump", ...(pump === undefined ? {} : { power_setting: pump }) },
] as { key: string; power_setting?: { value: number | null } | null }[];
const resolve = (heater: unknown, pump: unknown, from: unknown = BOTH) => resolvePoolOperatingDraw(from, members(heater, pump), ["heater"]);

Deno.test("the point for the settings the home reports is the expected draw", () => {
  assertEquals(resolve({ value: 12 }, { value: 80 }), { member_w: { heater: 3050, pump: 410 }, settings: { heater: 12, pump: 80 },
    steady_hours: 40, last_observed_at: "2026-11-10T00:00:00.000Z", basis: "reported_settings", figure: "window_mean",
    first_observed_at: "2026-10-01T00:00:00.000Z" });
  assertEquals(resolve({ value: 12 }, { value: 100 })!.member_w, { heater: 3000, pump: 760 });
  assertEquals(resolve({ value: 8 }, { value: 100 })!.member_w.heater, 1650);
});

Deno.test("settings never observed running take the point that ran most recently, not the bound", () => {
  // 10 kW has not run: the newest point of any settings stands for it.
  const assumed = resolve({ value: 10 }, { value: 100 })!;
  assertEquals([assumed.basis, assumed.settings, assumed.member_w, assumed.last_observed_at],
    ["last_run", { heater: 12, pump: 80 }, { heater: 3050, pump: 410 }, "2026-11-10T00:00:00.000Z"]);
  // An exact point is preferred to a newer point of other settings.
  assertEquals(resolve({ value: 8 }, { value: 100 })!.basis, "reported_settings");
  // Points keyed by other devices than those that report a setting: the same fallback.
  const unkeyed = learned(point({}, 2460, 704, "2026-11-15T00:00:00.000Z", 430));
  assertEquals([resolve({ value: 12 }, { value: 100 }, unkeyed)!.basis, resolve({ value: 12 }, { value: 100 }, unkeyed)!.member_w],
    ["last_run", { heater: 2460, pump: 704 }]);
  assertEquals(resolve({ value: 12 }, null)!.basis, "last_run");
  const heaterOnly = learned(point({ heater: 12 }, 3000, 760, "2026-11-10T00:00:00.000Z"));
  assertEquals([resolve({ value: 12 }, null, heaterOnly)!.basis, resolve({ value: 12 }, null, heaterOnly)!.member_w],
    ["reported_settings", { heater: 3000, pump: 760 }]);
  assertEquals(resolve({ value: 12 }, { value: 100 }, heaterOnly)!.basis, "last_run");
  // Fixed equipment with no settings at all is one unkeyed point, and it is exact.
  assertEquals([resolve(null, null, unkeyed)!.basis, resolve(null, null, unkeyed)!.member_w], ["reported_settings", { heater: 2460, pump: 704 }]);
});

Deno.test("a home that does not report settings plans on the point that ran most recently", () => {
  for (const draw of [resolve(undefined, undefined)!, resolve({ value: 12 }, undefined)!]) {
    assertEquals([draw.basis, draw.settings], ["last_run", { heater: 12, pump: 80 }]);
  }
  assertEquals(resolve(undefined, undefined, learned(point({}, 2460, 704, "2026-11-15T00:00:00.000Z")))!.member_w, { heater: 2460, pump: 704 });
});

Deno.test("a setting that cannot be read takes the point most recently observed for the rest", () => {
  const draw = resolve({ value: 12 }, { value: null })!;
  assertEquals([draw.member_w, draw.basis], [{ heater: 3050, pump: 410 }, "last_observed"]);
  assertEquals(resolve({ value: null }, { value: 100 })!.settings, { heater: 12, pump: 100 });
  // A point that agrees with what was read is preferred to a newer one that does not.
  assertEquals(resolve({ value: 8 }, { value: null })!.settings, { heater: 8, pump: 100 });
});

const recent = (heater: number, pump: number | null, hours: number, base = point({ heater: 12, pump: 80 }, 3050, 410, "2026-11-10T00:00:00.000Z")) =>
  ({ ...base, recent_electric_w: { heater, ...(pump === null ? {} : { pump }) }, recent_steady_hours: hours, recent_window_days: 14 });

Deno.test("the recent figure is used once it covers enough steady running, the window mean until then", () => {
  assertEquals(RECENT_DRAW_MIN_STEADY_HOURS, 3);
  const enough = resolve({ value: 12 }, { value: 80 }, learned(recent(2700, 380, 3)))!;
  assertEquals([enough.member_w, enough.figure, enough.steady_hours, enough.window_days], [{ heater: 2700, pump: 380 }, "recent", 3, 14]);
  const few = resolve({ value: 12 }, { value: 80 }, learned(recent(2700, 380, 2.75)))!;
  assertEquals([few.member_w, few.figure, few.steady_hours, few.window_days], [{ heater: 3050, pump: 410 }, "window_mean", 40, undefined]);
  // No recent running at all, as the learner writes it.
  const idle = resolve({ value: 12 }, { value: 80 }, learned({ ...recent(0, null, 0), recent_electric_w: {} }))!;
  assertEquals([idle.member_w, idle.figure], [{ heater: 3050, pump: 410 }, "window_mean"]);
  // A pump with no recent quarter of its own keeps its window mean beside the heater's recent figure.
  assertEquals(resolve({ value: 12 }, { value: 80 }, learned(recent(2700, null, 6)))!.member_w, { heater: 2700, pump: 410 });
  // Malformed recent fields are no recent figure, never a failure or a dropped point.
  for (const bad of [{ recent_electric_w: "x", recent_steady_hours: 9 }, { recent_electric_w: { heater: -1 }, recent_steady_hours: 9 },
    { recent_electric_w: { heater: 2700 }, recent_steady_hours: "9" }, { recent_electric_w: null, recent_steady_hours: null }]) {
    const draw = resolve({ value: 12 }, { value: 80 }, learned({ ...recent(2700, 380, 9), ...bad }))!;
    assertEquals([draw.member_w.heater, draw.figure], [3050, "window_mean"]);
  }
  // The fallback point prefers its recent figure too.
  const fallback = resolve({ value: 10 }, { value: 80 }, learned(recent(2700, 380, 5)))!;
  assertEquals([fallback.basis, fallback.figure, fallback.member_w], ["last_run", "recent", { heater: 2700, pump: 380 }]);
});

Deno.test("a point stored before the recent figure was learned plans on its mean", () => {
  const stored = point({ heater: 12, pump: 80 }, 3050, 410, "2026-11-10T00:00:00.000Z");
  assertEquals(["recent_electric_w", "recent_steady_hours", "recent_window_days"].filter(field => field in stored), []);
  const draw = resolve({ value: 12 }, { value: 80 }, learned(stored))!;
  assertEquals([draw.member_w, draw.figure, draw.steady_hours], [{ heater: 3050, pump: 410 }, "window_mean", 40]);
});

Deno.test("an assumed figure never exceeds a device's bound; the measured point for the reported settings is kept", () => {
  const bounded = (heater: unknown, pump: unknown) => resolvePoolOperatingDraw(BOTH,
    members(heater, pump).map(member => ({ ...member, active_power_w: member.key === "heater" ? 2800 : 500 })), ["heater"])!;
  const assumed = bounded({ value: 10 }, { value: 100 });
  assertEquals([assumed.member_w, assumed.capped], [{ heater: 2800, pump: 410 }, ["heater"]]);
  const unread = bounded({ value: 12 }, { value: null });
  assertEquals([unread.basis, unread.member_w.heater], ["last_observed", 2800]);
  const exact = bounded({ value: 12 }, { value: 100 });
  assertEquals([exact.member_w, exact.capped], [{ heater: 3000, pump: 760 }, undefined]);
});

Deno.test("malformed or evidence-free learner output is no point, never a failure", () => {
  assertEquals(resolvePoolOperatingDraw(undefined, members({ value: 12 }, { value: 100 }), ["heater"]), null);
  assertEquals(resolvePoolOperatingDraw(BOTH, [], ["heater"]), null);
  for (const bad of [null, "points", [], {}, { method: "other", points: [] }, { method: "operating_points_v1", points: "x" },
    learned(null, 3, { settings: { heater: 12, pump: 100 } }, point({ heater: 12, pump: 100 }, 3000, 760, "not a time")),
    learned(point({ heater: 12, pump: 100 }, 3000, 760, "2026-11-02T00:00:00.000Z", 0)),
    learned(point({ heater: 12, pump: 100 }, 0, 760, "2026-11-02T00:00:00.000Z")),
    learned({ ...point({ heater: 12, pump: 100 }, 3000, 760, "2026-11-02T00:00:00.000Z"), settings: { heater: "12", pump: 100 } })]) {
    assertEquals(resolve({ value: 12 }, { value: 100 }, bad), null);
    assertEquals(resolve(undefined, undefined, bad), null);
  }
  // A pump whose draw was not measured keeps its own bound; the heater's is used.
  const noPump = learned({ ...point({ heater: 12, pump: 100 }, 3000, 760, "2026-11-02T00:00:00.000Z"), electric_w: { heater: 3000 } });
  assertEquals(resolve({ value: 12 }, { value: 100 }, noPump)!.member_w, { heater: 3000 });
});

Deno.test("every assumed draw is described by device name, settings, figure and the day it last ran", () => {
  const named = (heater: unknown, pump: unknown) => members(heater, pump).map(member => ({ ...member,
    name: member.key === "heater" ? "Synthetic heat pump" : "Synthetic pump", active_power_w: member.key === "heater" ? 3450 : 780 }));
  const describe = (heater: unknown, pump: unknown, from: unknown = BOTH) => {
    const devices = named(heater, pump);
    return describePoolDrawFallback(resolvePoolOperatingDraw(from, devices, ["heater"]), devices, "Europe/Stockholm");
  };
  // The point for the reported settings needs no note.
  assertEquals(describe({ value: 12 }, { value: 80 }), null);
  const unrun = describe({ value: 10 }, { value: 100 })!;
  assertEquals(unrun.message, "Synthetic heat pump, Synthetic pump: no draw has been measured at the present power settings yet.");
  assertEquals(unrun.consequence, "The plan assumes the draw measured at the settings that ran most recently " +
    "(Synthetic heat pump at setting 12, Synthetic pump at setting 80, last run 10 November 2026): " +
    "Synthetic heat pump 3.05 kW, Synthetic pump 0.41 kW, the mean of 40 h of steady running. " +
    "A setting higher than any that has run draws more than planned until it has run and the next daily refit has measured it. " +
    "The reserved maximum is unchanged.");
  assertEquals(unrun.evidence, { basis: "last_run", figure: "window_mean", steady_hours: 40,
    last_observed_at: "2026-11-10T00:00:00.000Z", expected_w: 3460, reserved_w: 4230 });
  const unread = describe({ value: 12 }, { value: null })!;
  assertEquals(unread.message, "Synthetic heat pump, Synthetic pump: a power setting could not be read.");
  assertEquals(describe(undefined, undefined)!.message, "Synthetic heat pump, Synthetic pump: the home does not report the present power settings.");
  const median = describe({ value: 10 }, { value: 80 }, learned(recent(2700, 380, 5)))!;
  assert(median.consequence.includes("Synthetic heat pump 2.70 kW, Synthetic pump 0.38 kW, the median of 5 h of steady running in the last 14 days."));
  // Nothing measured at all: the bound, by name and figure.
  const bound = describe({ value: 12 }, { value: 100 }, learned())!;
  assertEquals(bound.message, "Synthetic heat pump, Synthetic pump: no draw has been measured for the pool equipment yet.");
  assertEquals(bound.consequence, "The plan assumes the greatest draw recorded for it (Synthetic heat pump 3.45 kW, Synthetic pump 0.78 kW), " +
    "so its electricity and heating rate may be overstated until it has run and the next daily refit has measured it.");
  assertEquals(bound.evidence, { basis: "bound", expected_w: 4230, reserved_w: 4230 });
  // A figure lowered to the bound says so; a device with no name is named by its key; a bad time zone is not a failure.
  const low = named({ value: 10 }, { value: 100 }).map(member => ({ ...member, name: undefined, active_power_w: 2800 }));
  const lowered = describePoolDrawFallback(resolvePoolOperatingDraw(BOTH, low, ["heater"]), low, "Not/AZone")!;
  assert(lowered.consequence.includes("heater 2.80 kW, pump 0.41 kW") && lowered.consequence.includes(" heater: lowered to the reserved maximum."));
  assert(lowered.consequence.includes("last run 10 November 2026"));
});

const model = (key: string, role: "heater" | "circulation", watts: number | null) => ({ key, name: key, statistic_id: "sensor." + key,
  category: "pool_heating", planning_service: "pool" as const, pool_role: role, planning_role: "controllable" as const,
  suggested_load_type: "fixed_full_load" as const, load_type: "fixed_full_load" as const, control_type: "switch_schedule" as const,
  active_power_w: watts, profile_sample_count: 100, forecast_w_by_slot: [0] });
const snapshot = (draw: Record<string, number> | null, heater: number | null = 3450, pump: number | null = 780) => ({
  device_models: [model("heater", "heater", heater), model("pump", "circulation", pump)],
  pool_model: draw ? { operating_draw: { member_w: draw, settings: {}, steady_hours: 40,
    last_observed_at: "2026-11-10T00:00:00.000Z", basis: "reported_settings" as "reported_settings" | "last_observed" | "last_run" } } : null });

Deno.test("expected draw is the measured point; the reservation stays the home's bound", () => {
  const measured = snapshot({ heater: 3050, pump: 410 });
  assertEquals(poolElectricalDemand(measured), { compressor_w: 3050, auxiliary_w: 410, member_w: { heater: 3050, pump: 410 } });
  assertEquals(poolElectricalReservation(measured), { compressor_w: 3450, auxiliary_w: 780 });
  // Unmetered time is bounded by what ON may draw, not by what it usually draws.
  assertEquals(poolElectricalCeilingW(measured), 3450);
  // Without a point the bound stands in for the expected draw, as before.
  const unmeasured = snapshot(null);
  assertEquals(poolElectricalDemand(unmeasured), { compressor_w: 3450, auxiliary_w: 780, member_w: { heater: 3450, pump: 780 } });
  assertEquals(poolElectricalReservation(unmeasured), { compressor_w: 3450, auxiliary_w: 780 });
});

Deno.test("a measured draw above a stale bound raises the reservation with it", () => {
  const stale = snapshot({ heater: 3050, pump: 410 }, 2800, null);
  assertEquals(poolElectricalDemand(stale).compressor_w, 3050);
  assertEquals(poolElectricalReservation(stale), { compressor_w: 3050, auxiliary_w: 410 });
  // Only the heater was measured: the pump is expected at its own bound.
  const partial = snapshot({ heater: 3050 });
  assertEquals(poolElectricalDemand(partial), { compressor_w: 3050, auxiliary_w: 780, member_w: { heater: 3050, pump: 780 } });
});

Deno.test("a point assumed for unmeasured settings is drawn no higher than the bound, and reserves the bound", () => {
  for (const basis of ["last_run", "last_observed"] as const) {
    const assumed = snapshot({ heater: 3050, pump: 410 }, 2800, 780);
    assumed.pool_model!.operating_draw.basis = basis;
    assertEquals(poolElectricalDemand(assumed), { compressor_w: 2800, auxiliary_w: 410, member_w: { heater: 2800, pump: 410 } });
    assertEquals(poolElectricalReservation(assumed), { compressor_w: 2800, auxiliary_w: 780 });
  }
  // Below the bound it is used as it is, and the reservation is untouched.
  const below = snapshot({ heater: 1650, pump: 410 });
  below.pool_model!.operating_draw.basis = "last_run";
  assertEquals(poolElectricalDemand(below).member_w, { heater: 1650, pump: 410 });
  assertEquals(poolElectricalReservation(below), { compressor_w: 3450, auxiliary_w: 780 });
});
