# Room resting-temperature model

Started 29 November 2026 at the owner's direction. This is a separate,
self-contained room model built beside the existing room learner. It replaces
nothing yet. Each stage below says what is implemented and what is not.

## Requirements (owner, 21–29 November 2026)

1. **Explainable through the UI.** The owner and customers do not read code. The
   UI must show measured behaviour and the model beside it, and what it shows
   must be the model that drives the heating plan.
2. **Sensible with sparse data.** Rarely heated rooms and new installations are
   normal. The same rules apply to every room; no per-room exceptions.
   Limitations must be visible, never expressed as a wildly unreasonable plan.
3. **Learn the assigned heater's response** without assuming that unpredictable
   extra heat (fireplace, cooking, sun, dryer) will recur.
4. **Learn connected rooms from recent behaviour,** including changes when doors
   open and close, without tracking door states.
5. **Performance, operating cost and scalability shape the design from the
   start.**
   - Ordinary replanning reuses an accepted model. A substantial refit is never
     part of a replan, and a replan never waits for background fitting.
   - Model updates are available promptly; a correction must not wait for the
     next daily refresh.
   - A daily update processes only new or corrected observations.
     "Resumable after interruption" is not the same thing.
   - A refit of one house that takes hours means the approach is wrong.
   - Faster processing is not evidence that plans are correct.

## Why a separate model

Findings in the code on 28 November 2026:

- The planner did not plan with the fitted model. After fitting, positive
  unexplained warmth was set to zero while unexplained cooling was kept
  (`planner/models/room/thermal.ts` `excludeUncontrolledRoomHeat`;
  `room-network-capture.ts` `Math.min(0, t.background_per_h)`). Both edits make
  the planned room colder than the measured one. Steady warmth from the rest of
  the house was treated like a fireplace.
- Cooling could be a constant rate. A constant never slows as the room
  approaches its surroundings, so it grows without limit over a 72-hour plan.
- Missing heater evidence was handled by gates that disable or cap preheating.
  A gate moves a room between too much and too little heat; it does not improve
  the estimate.
- The Model tab's run charts are computed for display only and feed neither
  fitting nor planning.
- Regression fixtures are synthetic rooms, so tests could pass while plans for
  the real house were implausible.

## The model

One equation per room, in °C per hour:

    dT/dt = constant
          + outdoor · (T_outdoor − T)
          + Σ peer_j · (T_peer_j − T)      one term per connected room
          + unobserved · (0 °C − T)
          + heater · S

`S` is the heater's electrical kW, optionally passed through one first-order
delay (a floor slab). **Every coefficient is nonnegative, the constant
included.** Warmth with no measured source can raise the resting temperature,
but the only way the room can cool is a difference to somewhere colder, so
cooling always slows as the gap closes. There is no term that cools without
limit.

Three numbers follow from the coefficients, and they are what the UI shows:

| Shown | Meaning | From |
|---|---|---|
| Resting temperature | Where the room settles with its heater off, for a given outdoor temperature and connected-room temperatures | (constant + outdoor·T_outdoor + Σ peer_j·T_peer_j) ÷ return rate |
| Return time | How fast a gap to rest closes (half-life in hours) | return rate = outdoor + Σ peer_j + unobserved |
| Heater lift | °C per kWh, and the steady °C above rest per kW | heater; heater ÷ return rate |

Consequences:

- Steady warmth from neighbouring rooms is inside the resting temperature. It
  is measured, not attributed, and nothing removes it before planning.
- Holding a target costs (target − rest) × return rate ÷ heater. A target at or
  below rest costs nothing.
- The power to hold a temperature depends on the ratio return rate ÷ heater,
  which a thermostat-held room identifies well. The heater default below mainly
  affects how early preheating starts.

### Fitting

`supabase/functions/_shared/room-rest-model/`:

- `hourly.ts` reduces native quarter-hour or hourly rows to hourly means. An
  hour needs 45 minutes of thermometer coverage; heater electricity must be
  known for the whole hour, otherwise it stays unknown.
- `fit.ts` writes one equation per pair of adjacent hours at their midpoint and
  solves nonnegative least squares. The delay is chosen from a fixed candidate
  list by error on heater-influenced hours, and replaces "immediate" only for a
  5 % improvement.
- Heater-off hours with large residuals are down-weighted (Huber, 2.5 robust
  scales). This is how sporadic unmetered heat and airing are kept out of the
  room's numbers. Heated hours keep full weight. Unmetered heat that coincides
  with heating cannot be separated without a measurement.
- A connected room whose thermometer covers under 80 % of the room's usable
  hours is left out instead of discarding those hours.
- Missing readings remove only their own hours. Nothing throws on gaps.

### Sparse heating: a stated default, not a gate

A room's heater starts from a default: full power warms the room 1 °C per hour
before losses. The default counts as 3 hours of measured full-power heating, so
measured heating outweighs it hour by hour. The model reports the share of the
estimate that is measured (`measured_share`), the heated hours and the kWh
behind it. A heater that has never run uses the default exactly. A room with no
heater has no heater term. The rule is the same for every room.

Owner, 29 November 2026: the earlier eligibility limits, such as 24 hours of
actual heating before a room could be modelled, are too long. This model has no
such limit. "Measured" is not a threshold a room passes: every heated hour
counts from the first one, weighted by its power squared, against the default's
fixed weight of 3 full-power hours. One full-power hour makes the estimate
25 % measured, three hours 50 %, nine hours 75 %. The Model tab states the
share, the heated hours and the kWh.

**Open for owner review:** the 1 °C/h default and its 3-hour weight are
proposals. A house-wide default taken from the home's well-measured rooms is a
candidate replacement once several rooms have fits.

### Known approximations

- Hourly midpoint equations instead of exact interval-mean kernels. On the
  synthetic plants this biases the return rate and lift by up to about 10–15 %.
- Heater lift is constant. Heat pumps whose output per kWh varies with outdoor
  temperature are not yet represented.
- No solar term. Sun is treated as sporadic heat.
- One delay per room.

## Planner use

`forecast.ts` `plannerRoomModel` expresses the same coefficients in the
planner's existing room form (`DynamicThermalZoneModel`). All non-outdoor
exchange is folded into one boundary temperature per interval, with zero
background, so no later step has a term to drop. A test steps the planner's own
`roomTransition`/`stepRoom` against the model and requires agreement to 1e-9,
with and without a delay. No Rust change is needed.

Not yet decided: the forecast of connected-room temperatures over the planning
horizon. The first candidate is each neighbour's recent time-of-day profile.

## What the UI shows

`evidence.ts` supplies measured points; the lines come from the model.
`view.ts` assembles the numbers, points and lines for one room, and the browser
draws them as given (`RoomRestModel.tsx`); it fits nothing. The section "How
this room behaves" sits at the top of the room's Model tab, above the earlier
run charts, which stay until the superseded learner is removed. It says that
the model is under evaluation and not yet used for planning.

`read.ts` serves it as `view: "rest"` of the existing `energy-room-diagnostics`
function: a separate request, so neither view can delay or fail the other. It
authorizes through the same caller RPC as the Model tab, takes connected rooms
from the app-owned connection map, reads the last 90 days of source-qualified
native observations and fits on the spot. It writes nothing and creates no
learning job. Electricity counts as heating only when the meter reading and the
heating direction are both known. A test covers late newest hours, a hole in
the middle and an unavailable meter.

The headline figures are the resting temperature under the newest complete
hour's conditions, the return half-life, and the heater lift with its measured
share. Then:

1. **Where the room settles:** one point per day (heater-off days measured
   directly; heated days with the heater's contribution removed, marked as
   such) against outdoor temperature, beside the model's resting temperature.
2. **How fast it returns:** measured hourly change against °C above or below
   rest. The model's line has slope −return rate through the origin. This
   replaces "cooling rate against outdoor temperature", whose axis hid the fact
   that cooling slows as the room settles.
3. **What the heater adds:** each measured heating run beside the model's
   answer for the same electricity and surroundings.
4. **Forecast check:** fit on the earlier history, forecast the rest with the
   electricity and surroundings that occurred, and report the 12-hour error
   beside the error of assuming no change.

## Performance design

- The stored history is hourly means: a few bytes per room-hour.
- New or corrected quarters re-reduce only their own hours
  (`mergeHourlySeries`). A test requires the merged history to give the same
  model as a fresh reduction.
- A fit is one small solve. Measured in the unit test on a development VM:
  38,400 quarter-hour rows (400 days, three connected rooms) reduce in about
  10 ms and fit in about 30 ms, with no checkpoint, no intermediate state and
  one result of a few hundred bytes. Hosted CPU has not been measured yet.
- Because a fit is this small, it can run on demand after a correction, and
  planning reads the stored result without waiting.
- Stage 2 fits on each Model tab view instead of storing anything. Its cost is
  the history read (nine ten-day reads for 90 days), not the fit. The function
  logs usable hours and wall time per request as `[ROOM-REST]`. The stored
  hourly archive that extends this to the whole retained history, and removes
  the repeated read, is not built yet.

## Acceptance before this model controls heating

On real captured days, held outside this public repository:

1. Forecast temperature against actual, using the electricity the heaters
   actually consumed.
2. Planned kWh per room against what that room has used in similar weather.
3. Comfort targets met.

## Stages

| Stage | Status |
|---|---|
| 1. Learner, forecast, planner form, evidence points, synthetic tests | Implemented 29 November 2026 |
| 2. Fit from room history and show the three numbers, three graphs and the forecast check on the Model tab | Implemented 29 November 2026 over the last 90 days; the whole-history hourly archive and the heater's configured running power are not yet used |
| 3. Planner reads this model in Verification beside the existing path | Not started |
| 4. Acceptance on real days; owner decides on Controlling | Not started |
| 5. Remove the superseded learner and search | Not started |

The existing learner, its stored models and its learner version are unchanged
by stages 1 and 2. Nothing in planning or execution imports this module yet.
