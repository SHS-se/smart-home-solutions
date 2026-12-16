# Device models and forecasts

## Authoritative load partition — 15 September 2026

Gross base consumption is whole-house non-battery consumption minus all Planned device consumption. Verification and Controlling devices are planned identically: the mode decides only whether SHS writes the schedule, never what it contains ([authoritative plan contract](authoritative-plan-contract.md)). A Verification device's logged requests are not assumed delivered; execution accounts for its measured consumption. Monitoring/Excluded consumption stays in the aggregate. PV is separate and subtracted once to obtain signed net demand. Do not derive the partition from visible chart bands or treat missing subgroup measurements as zero. Future uncontrolled demand still requires forecasts even when current watts are measured.

See the [agreed participation and battery supply specification](device-participation-and-battery-supply.md).
Documentation only; replacement implementation and coordinated rollout remain pending.

[Architecture index](../../ENERGY_OPTIMISATION_ARCHITECTURE.md) · [Planner](planner.md) · [Model history](history/models-and-delivery.md)

Status: current modelling requirements and known limitations, reconciled 2026-09-13. Measured, fitted, assumed, and commissioned values must remain distinguishable.

Installation examples are kept separately: [Phil's house](reference-installations/phils-house.md)
records its shared pool/hot-water preheater, downstream electric water heater,
native service settings and metering helpers. Develop the general model first;
use that house as a concrete validation case without adopting its connections or
settings as defaults for other homes.

## Parameter ownership

| Class | Authority |
|---|---|
| Installation | Physical limits, usable capacity, wiring/phases, control modes, couplings, rated/minimum power; no commissioned minimum-runtime settings |
| Live state | Valid HA measurements for SOC, temperatures, presence, completion, overrides, availability. Realistic state beyond a target is planned as it is; a reading no device can produce, or none at all, leaves out only its device ([measured state](authoritative-plan-contract.md#measured-state-and-impossible-readings)) |
| Customer intent | Approved comfort preferences, readiness/deadlines, dated absences, reserve preferences, quiet hours |
| Device dynamics | Manufacturer evidence and validated fits for heat response, COP, efficiency, losses, modulation, starts |
| Forecast | Timestamped PV, outdoor temperature, irradiance, base load, prices, and their error models |
| Market/tariff | Effective-dated commercial terms and billing-state definition |
| Orchestration | Versioned horizon, timestep, refresh, expiry and source-validity rules |

Configuration should be low-maintenance, but changing trips, schedules, equipment, and vacations are legitimate inputs, not defects. An override is evidence to investigate, not proof that discomfort was priced too low. Learned policy changes remain suggestions until approved, as the original parameter-ownership table requires. Learning physical response is a separate process.

## Base load and electrical shape

Whole-home consumption and device meters must have reconciled boundaries. Subtract only separately modelled device series with adequate data, then add their planned load exactly once. Base-load devices remain in aggregate consumption. Meter category alone cannot select a service model or imply an actuator.

Electrical shape and control authority are orthogonal. Fixed full-load, variable/staged, duty-cycle, and inverter profiles describe draw. Run/stop, supported current, permit/inhibit, and bounded setpoint describe what may be requested. A probability-weighted duty profile is not a relay schedule.

The pooled weekday/quarter model is an empirical forecast, not a claim that season, occupancy, weather, and solar gain have been explained. Thin history and outliers remain uncertainty. Unexpected appliances belong in the observed residual. An 8 kW step needs timely balance/limit evaluation without waiting to identify a sauna or guessing duration. Known duration can improve forecasting only when supported by actual information. Smaller loads may be served economically by grid/battery without shedding. Raw electrical data governs physical balance; filtered discretionary surplus governs stable economic additions, including both PV underproduction and overproduction.

## Deferred thermal modelling workstream

Scope decision, 14 September 2026: thermal modelling is deferred until after the
initial battery controller work. This is a **significant area of engineering,
calibration and verification**, not a small configuration task or completed work
because the offline scorer accepts synthetic thermal inputs.

The deferred scope includes general room/pool/tank dynamics; electrical-to-thermal
conversion and COP; losses, withdrawals and service valuation; shared heat-source
routing, native priorities and transition/interlock response; model identification,
equipment epochs, uncertainty and out-of-sample validation. Keep manufacturer
capabilities, installation topology and household settings separate. Fit Phil's
house to that general model later.

This does not block starting step 3's battery policy compiler. Its initial scope
varies battery actions and reoptimises the future battery schedule against declared
PV and aggregate non-battery electrical demand. Thermal demand remains an external
forecast, counted once; no thermal action, achieved thermal service or economic
benefit from rescheduling heating is inferred. Scope and forecast assumptions must
be explicit in cases and coverage. Battery input resolution and its own policy,
reconciliation and commissioning gates still apply.

Revisit this workstream before enabling thermal optimisation or adding pool/shared
heat-pump actions to the compiler. Pool remains second and EV third in device
rollout; deferral does not remove the relevant thermal/service verification gates.

## Thermal state and identification

For the basic room model:

```text
T[k+1] = T[k] + a × P[k] × dt
                 + gamma × (T_out[k] − T[k]) × dt
                 + background_gain[k] × dt
```

If `P` is delivered thermal power, `C = 1/a` and `UA = gamma × C`. If `P` is electrical heat-pump input at a known constant COP, `a = COP/C`; `1/a` is an effective electrical-response parameter, not physical thermal capacity. With changing COP or mixed heaters, a fitted aggregate coefficient is valid only over the operating conditions and heater mix supported by its data.

Do not label effective fitted coefficients as physical envelope properties without that basis. Changes in the inferred `UA = gamma/a` depend on both coefficients: the earlier synthetic errors of −15.4% in gamma and −9.7% in a imply roughly −6.3% in their ratio, not −15.4%.

Train on aligned temperature and electrical observations. Time-weight actuator states; use `hvac_action` to distinguish cooling from heating. Exclude unrepresentative equipment epochs and invalid sensing. Require sufficient excited/heated samples, rank, physical plausibility, and predictive quality; sample count or R² alone is not identification proof.

### House boundary and heat delay (20 October 2026)

A room inside a heated house loses its heat into the house, not straight into outdoor air. When the app sends a house temperature (the median across Home Assistant areas of each area's median indoor sensor), the fit also tries:

```text
T[k+1] = T[k] + a × D̄[k] × dt
                 + k_house × (T_house[k] − T[k]) × dt
                 + background_gain[k] × dt
D[k+1] = carry × D[k] + (1 − carry) × P[k],   carry = exp(−dt / lag)
```

`D` is heater heat still on its way through a first-order delay (a floor slab) and `D̄` its quarter mean. The delay is chosen per room from a grid by 12-hour prediction error over the training window, not by regression; the house shape is published only when it predicts that window better than the outdoor shape, and the error is stored as `prediction_error_c`. The planner repeats the house's last-week routine by local quarter of day at its last day's level, and plans a delayed room over temperature and delivered heat ([thermostat rooms](room-heating-schedule-2026-10.md)). On the reference bathroom (12–20 October, each day fitted only on earlier days) this halved the 12-hour error, 0.66 → 0.36 °C: the room settled toward the house within hours, followed it down when the house's heating rested overnight, and kept warming for two to three hours after its floor stopped. The outdoor shape had fitted a 13-day time constant.

Solar gains may use separately sourced irradiance rather than PV AC output. Record fitted solar coefficients, coverage, and the irradiance source. The documented fitted-mean evaluation when irradiance is missing is an approximation; it can worsen comfort prediction and must not be described as losing accuracy but never correctness. Forecast error remains relevant even when a trajectory satisfies the fitted model.

An approved room schedule supplies versioned intent. The target design values ordinary temperature outcomes through editable curves, with a declared continuous utility rate; it does not convert every desired temperature into a hard boundary promise. Current hard-target/band scheduling remains an implementation limitation until the scorer migrates. Physical protections are separate. See [settled D1](../../ENERGY_OPTIMISATION_ARCHITECTURE_REVIEW.md#d1-comfort-and-service-promises) and [economic timing](controller-policy.md#one-objective-boundary-and-ownership).

Summer lockout describes an existing policy/implementation, not a physical law. It cannot override an agreed safety floor. Any future forecast-based replacement must honour versioned household intent and physical protections; this documentation changes no installed calendar setting.

## Battery and EV

Battery physics use measured SOC, usable capacity, physical floor/ceiling and power limits, explicit grid-charge/export permissions, efficiency at each flow, and a declared wear basis. Model economically valuable empty capacity as well as stored energy, using [intermittent-PV headroom evaluation](controller-policy.md#battery-headroom-for-intermittent-pv). It is not an added hard SOC target or a second reward atop the same future savings. Electrical and backup/island behaviour are installation contracts.

Rated cycle life does not prove marginal cycling wear is zero. Calendar life, capacity loss, temperature, SOC, and cycling can all affect useful performance. The historical parameter named degradation has also served as a forecast-risk margin; that ambiguity requires explicit accounting/calibration as recorded in [D3](../../ENERGY_OPTIMISATION_ARCHITECTURE_REVIEW.md#d3-preferences-risk-and-battery-economics), not a physical derivation adopted here.

An EV has a hardware/vehicle SOC cap and a household range/readiness preference. A car measured above its cap is planned as it is and needs no charge; a cap limits what a schedule adds, not where measured state may be. A car at 0% keeps the battery size last derived from its own readings. Clamp the feasible state domain to what the vehicle accepts; do not silently rescale household intent to make it fit. A desired range above the reachable band is a visible conflict. Changing kWh/km changes the range corresponding to an SOC, so range thresholds and SOC caps must be compared in the same current units. A range representation alone does not prove a particular change in marginal utility in winter.

EV charging is ongoing range readiness with the vehicle cap kept separate. No departure time may exist in configuration, planning inputs, serialized snapshots or scheduling code, including optional or null fields and inferred trip deadlines. Plan conditional charging throughout the forecast horizon irrespective of present cable/location; actual execution and achieved service remain separate. Present vehicle location must not imply a hard absence schedule. Readiness must not silently recede indefinitely across repeated replans. This supersedes all earlier dated-trip proposals in [D2](../../ENERGY_OPTIMISATION_ARCHITECTURE_REVIEW.md#d2-ev-readiness-without-a-trip-and-unreachable-preferences).

## Pool, hot water, and shared heat pumps

Pool water and a hot-water tank are lossy thermal stores. Thermal capacity (kWh per degree) and compressor electrical absorption rate (kW) are separate model inputs. Ground-source heating combines electrical work with ground heat, even when water is hotter than its surroundings. Sunny-today/cloudy-tomorrow preheat must value retained heat and avoided later purchases after losses and shared-compressor use. Phil's current zero marginal warmth value above 32 °C is editable, not a hard cap; future avoided cost must be scored once, separately from immediate warmth benefit. A boiler without a trusted tank-state model retains its limited permit/inhibit contract and local thermostat/hygiene control; learned daily energy is not measured usable hot water.

Pool loss and delivered heat must be separated. Air-source and ground-source heat pumps require distinct source-temperature models; loss to surrounding air is not the same as the heat pump's source temperature. Flat brine temperature does not remove intraday PV opportunity cost, changing sink temperature, modulation, or competition for the compressor. Delivered heating below current losses can still slow cooling; it is not automatically worthless.

An equipment change creates a training epoch boundary. Pool loss samples may cross it only if water measurements remain representative; a stationary circulation probe may not measure bulk water. Select electrical training inputs by actual heat-delivery route, not the whole pool category containing a pump or room heater.

The Nibe shared pool/hot-water installation requires confirmed operating-demand attribution, electrical input, sensor validity, modulation, available control levers, response times, and hard interlocks. A shared compressor cannot simultaneously promise full independent capacity to both sinks. Automatic retraining of the auxiliary boiler's energy profile does not solve that shared-resource constraint.

This commissioning scope remains [D6](../../ENERGY_OPTIMISATION_ARCHITECTURE_REVIEW.md#d6-device-control-scope-and-commissioning). The reference installation has since been surveyed and its source loop observed to be ground source (see [control surfaces](reactive-controls.md#surveyed-control-surfaces)); that is one installation's measured fact, and it still authorises no default for another home and no register write anywhere.

Native interlocks and observed transition availability remain physical evidence. Retire generic SHS minimum-on/off configuration and run-duration locks in the target; do not introduce equivalent commissioning settings through a model. If native equipment declines or delays a request, retain possible draw and update the model/observation rather than assuming instantaneous compliance.

## Expected pool draw and recency — 15 December 2026

Owner decision, 15 December 2026. The pool was planned at the greatest draw the
home has ever recorded whenever no learned operating point matched the present
power settings exactly. That figure is a safety bound, and using it as the
expected draw overstated the pool's electricity, its cost and its heating rate.

Evidence, as the code stood when this was decided:

- The home sends each pool device's `active_power_w` as its retained bound, not
  a running draw (`planning-contracts.ts:238-243`, and the electrical boundary
  in [component ownership](planner-component-boundaries.md)).
- `resolvePoolOperatingDraw` returned a point only for an exact match of every
  reported setting, otherwise none
  (`supabase/functions/_shared/planner/models/pool/electrical.ts:61-88`).
- `poolElectricalDemand` then took the bound as the expected draw
  (`electrical.ts:100-116`), and the pool's heat is scaled from that draw
  (`supabase/functions/_shared/planner/pool-physics.ts:57-72`).
- Retained pool instructions used the bound as the pool's load without asking
  for the expected draw (`supabase/functions/_shared/rules-service-continuity.ts:106-113`).
- Admission said so with `pool_draw_estimated`
  (`supabase/functions/energy-optimisation-ingest/index.ts:1235-1250`).
- The portal showed the bound as the device's "Active power"
  (`src/components/portal/energy/EmpiricalDeviceModelsCard.tsx:178`).
- A point was one mean over up to 90 days
  (`supabase/functions/_shared/device-learning/operating-points.ts:216-229`), so
  a change in how the equipment runs reached the plan slowly.

Decided:

1. **The bound is the last resort for the expected draw.** With no point for
   the present settings, the plan uses the point whose settings ran most
   recently; only with no usable point at all does the bound stand in. A figure
   standing in for unmeasured settings is capped at each device's bound. The
   reservation against the import limit is unchanged: it stays the bound.
   Retained pool instructions use the same expected draw as their load, and
   their command still carries the bound. Loads planned beside a retained
   instruction therefore count the expected draw, as they already did when a
   pool reschedule fails; the home's executor admits against the bound. Every
   fallback keeps a note that names the devices and says what was assumed.
   The point for the reported settings is still used as measured, including
   above a stale bound (contract POOL-5, unchanged).
   Known limit, accepted: a setting chosen for the first time that is higher
   than any that has run is understated until it has run and the next daily
   refit has measured it. The reservation still holds the import limit then.
2. **Each operating point also carries a recent figure**: the median draw of
   its steady quarters in the last 14 days, from the rows the daily refit
   already reads (no further database reads, no refit per replan). Stored as
   `recent_electric_w`, `recent_steady_hours` and `recent_window_days` beside
   the 90-day mean. The planner uses it once it covers 3 hours of steady
   running (12 quarters, so one unusual quarter does not move the median)
   and the 90-day mean otherwise. Too few recent hours never
   drops a point or a device. Points stored before this have no recent figure
   and plan on their mean until the next refit. The learner writes the same
   fields for every variable-power device; the planner still reads points only
   for the pool.
3. **The portal shows two labelled figures** for a pool device: the expected
   draw the plan uses, with the hours it was measured over and when those
   settings last ran, and the reserved maximum.

Not chosen for now:

- Making the home's bound recent or corroborated (changing what the
  integration sends as `active_power_w` for pool devices). The bound and the
  reservation stay as they are.
- A generic statistic in the integration, such as a share of the recorded
  maximum, as the expected draw.
- A fallback to the integration's recent on-state figure: for pool devices the
  integration replaces it with the bound before upload, so it does not reach
  the planner, and no transport was added for it.
- Automatic detection of an equipment change.
- A staff-set equipment-change date for devices outside the pool, like the
  pool's `heat_pump_epoch_start`. It needs a column on a table shared with
  another learner, a way to set it and a publication path that preserves it,
  and the planner does not read those devices' points yet. Follow-up, to be
  done when it does.

### A power setting that is no longer reported (owner, 16 December 2026)

The recent figure could not work for a home whose pump had stopped reporting
its capacity, because the owner had removed that setting from the device. The
learner keyed every combination by each device that had reported a setting
anywhere in its 90-day window, and left out a quarter in which one of them was
unknown. So every quarter since the setting was removed was discarded: there was
no recent figure and no new point, and the plan stood on the last combination
seen before the removal, at a capacity the pump no longer ran at.

Decided: this belongs to the device's electrical model, not to the planner.

- **A device keys the combination only while it reports a setting.** Once a
  day of its own quarters (96) has arrived since the last one with a setting,
  the setting is taken as gone from that quarter on. Later quarters are learned
  under the settings that remain, as a point of their own with its own recent
  figure. Nothing from before the removal enters it.
- **A shorter gap is still unknown, never a removal.** A quarter in which a
  setting changed, or could not be read, has no setting either, and is left out
  as before. Quarters that have not arrived are not counted towards the day.
- **The planner is unchanged.** It already asks for the point keyed by exactly
  the devices that have a setting now, and that point now exists.
- It applies to every variable-power device, since they share the learner.

Known limit, accepted: without the setting, a change in how the device runs is
only seen in its draw. The recent figure is a median, so it follows once most of
the last 14 days' steady running is at the new draw.

## Forecast sources and evidence

Every forecast identifies its origin, issue time, coverage, and whether it is published, modelled, calibrated, or assumed. A proposed intermittent-PV model needs correlated subquarter net-surplus trajectories or a validated equivalent, including gross battery throughput, clipping and source-routing response. Daily yield and quarter averages alone cannot establish profitable headroom creation. Preserve high-resolution evaluation evidence and as-issued information; empirical replay has not yet established accuracy or runtime. This modelling requirement does not change privacy/upload permissions or deploy new data collection. Preserve as-issued forecasts separately from later observations. Forecast error is evaluated by lead time and operating season.

Published import and export series use effective commercial terms, taxes, VAT treatment, and compensation appropriate to the home. Assumed historical terms remain labelled assumptions. Blanket statements about all exports, all homes, or a country's demand charges are not substitutes for the catalogue.

A price-shape estimator must not learn its own forecast as observed data. Normalisation must define finite behaviour under negative and near-zero prices without mislabelling clipped predictions as measured prices. Existing numerical guards require explicit negative-price regression coverage; this is engineering work, not a new customer setting.

Manufacturer ratings, forecast statistics, fitted models, and one-house replay results are evidence with limits. Validate hardware constraints and out-of-sample operation separately; a synthetic fit recovering its generating coefficients cannot establish real-home service guarantees.
