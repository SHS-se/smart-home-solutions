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

Owner, 29 November 2026: plain figures such as "0.89 °C per kWh" are
understandable; the scatter graphs with model lines and the term "return time"
were not. A cooling rate in °C per hour is wanted. Explanations must be simple,
and how something is explained must never change the model's behaviour.

`view.ts` computes every figure from the same `RoomRestModel` that planning
will use, and the browser draws them as given (`RoomRestModel.tsx`); it fits
nothing. The section "How this room behaves" sits at the top of the room's
Model tab, above the earlier run charts, which stay until the superseded
learner is removed. It says that the model is being tested and is not yet used
for planning.

Three figures, each for the newest hour with every reading:

1. **With the heater off, right now:** "Cools 0.31 °C per hour" (or warms, or
   holds steady), with the room and outdoor temperature it applies to and the
   temperature at which the cooling stops. This is the return rate times the
   distance to the resting temperature, worded as a rate.
2. **The heater:** °C per kWh, the share of it that is measured and the heated
   hours behind that share, and any delay.
3. **Keeping the present temperature today:** kWh per day, the average kW, and
   a note when that exceeds the heater.

Then which connected rooms the model uses, and any it does not with the share
of time their thermometer is present.

**Does the model match what happened?** `heldOutRoomRestCheck` fits without the
last 14 days and then, for each of those 24-hour periods:

- forecasts the temperature from the period's first reading, using the
  electricity and surroundings that occurred, never the temperatures inside
  the period. The tab draws measured and forecast temperature over time and
  states the average error beside the error of assuming no change, including
  when the model is no better;
- works out the electricity the measured temperatures needed and compares it
  with the meter, in total and per day. The model never sees that meter data.

The earlier day, return and run scatter points remain in `evidence.ts` with
their tests but are no longer shown.

`read.ts` serves the view as `view: "rest"` of the existing
`energy-room-diagnostics` function: a separate request, so neither view can
delay or fail the other. It authorizes through the same caller RPC as the Model
tab, takes connected rooms from the app-owned connection map, adds any new or
corrected days to the room's stored hourly history (see "Stored hourly
history") and fits the whole stored history on the spot. It writes only that
archive and creates no learning job. Electricity counts as heating only when
the meter reading and the heating direction are both known. Tests cover late
newest quarters, a hole in the middle and an unavailable meter, in the view and
in the archive. The tab says since when the history runs and that recent hours
count for more, and, while older history is still being read, how many days
remain. `view: "rest-hours"` returns the stored hourly history to the same
authorized caller, for analysis of the model against the home's own data
outside this repository; the section's "Download every room's hourly history"
link brings each room's archive up to date and saves one file for all rooms
(owner, 29 November 2026: one link for all rooms, since this will be needed
again).

The tab states where the temperature settles only when the fitted return
half-life is within 72 hours. Beyond that it says the readings do not yet show
it. This is wording only; the model and the other figures are unchanged.

### Connected rooms with missing readings

Finding, 29 November 2026: a room's dominant neighbour was left out by the
first rule (a neighbour needed readings in 80 % of hours), and that room's
held-out forecast was worse than assuming no change. Two rules replace it, the
same for every room:

- Gaps of up to three hours in a connected room's temperature are estimated by
  a straight line between the readings on either side. Only neighbours are
  bridged; the room's own temperature, the outdoor temperature and heater
  electricity are never estimated.
- A neighbour still present in under 80 % of hours is added when it improves
  the held-out forecast by at least 5 %. Using it costs the hours in which it
  is missing, so it has to earn its place.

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
- The Model tab view fits on each request from the stored hourly history; no
  model is stored yet. The function logs usable hours, the sync result and wall
  time per request as `[ROOM-REST]`.

## Stored hourly history (stage 2b)

Decided 29 November 2026, before implementation. Measured the same day on the
TEST site: a Model tab view that reads 90 days of native observations took 4–9
seconds and failed once with a 503. The whole history is about 400 days, so the
view cannot read it on demand.

- **What is stored.** `energy_room_rest_days`: one row per room and UTC day
  holding 24 hourly means of room temperature, outdoor temperature, heater kW
  and irradiance, and the connected rooms' temperatures by room key. It is the
  output of `hourlyRoomSeries` over the same source-qualified reader the view
  already used, so the archive and a fresh reduction are the same numbers.
  About 100 bytes per room-hour including connected rooms.
- **Only new or corrected observations are processed.** The observation tables
  already carry a clock that advances only when a measured field changes
  (`learning_updated_at`). `get_energy_room_rest_changes` lists the days in
  which a room's native observations or the home's thermometer readings changed
  after the archive's clock, through an index on that clock. Those days, and
  every day since the previous sync, are re-reduced; nothing else is read. A
  first run, a change of the room's connections and a change of the home's
  reviewed meter and thermometer assignments take every day from the earliest
  native reading, through the same path.

  The first deployment listed a first run's days by reading every row,
  including the older quarter table, which has no index by room. On the TEST
  home that request ran for 11.6 seconds and failed, so nothing was stored.
  Corrected the same day: a first run reads no rows at all, the change clock is
  indexed, and the older quarter table is not read by the listing. Its days are
  inside the first run's range, and a home with no native readings starts from
  the last 90 days, as the view did before. A failed sync now also reports
  whether it stopped listing, reading or storing.
- **Bounded work per request.** Days wait in the archive's `pending_days` and
  are reduced newest first: at most 10 days of raw history inside a Model tab
  view and 90 days in a `rest-sync` request, which the browser repeats while
  days remain and reports as "N days of older history still to read". Nothing
  is scheduled in the background and nothing is added to ingest.
- **Each day is reduced with two days of raw history either side** so that the
  read-time source qualification sees the same neighbours whatever the size of
  the piece. Only the listed days are written.
- **The view fits from the archive**: the whole stored history with a 45-day
  half-life (`ROOM_REST_HALF_LIFE_DAYS`). If the sync fails, the view is still
  built from what is stored and says the newest readings could not be added.
- **Retention.** Raw observations are deleted after 400 days. Archive rows are
  not, so the model keeps earlier winters.
- **The export** (`rest-hours`) returns the archived series in one piece per
  room, now with irradiance.

Not done here: a scheduled sync for rooms nobody is viewing. Planning does not
read this model yet; stage 3 needs the archive and a stored model kept current
without a view, and that is where the trigger belongs.

## How much history, and how it is weighted

Finding on the owner's home, 29 November 2026, from the exported hourly history
and `scripts/room-rest-evaluate.ts` (the figures stay outside this repository):

- No fixed window works for every room. Heavily heated rooms were forecast best
  from the newest 45–60 days. Rooms heated little this season needed last
  winter: from 90 days their electricity was underestimated by half or more.
- Every hour of the whole history counted equally was the worst choice: no
  better than assuming no change, with electricity overestimated in several
  rooms. A room does not behave the same in summer and in the heating season.
- The whole history with recent hours counting for more was best on both
  measures, at a half-life of about 45 days. Old hours still pin down what the
  recent ones cannot, such as heating in cold weather. Recency weighting inside
  a 90- or 180-day window gained little; the gain needs the older history.

`fitRoomRest` therefore takes `recency_half_life_days`, and since the stored
hourly history (29 November 2026) the Model tab fits the whole history with
`ROOM_REST_HALF_LIFE_DAYS` = 45.

### Season changes

Owner concern, 29 November 2026: a model that learns from the past will
over-allocate in spring and under-allocate in autumn. Checked the same day by
repeating the held-out check as of earlier dates (`--days-ago`), each time with
only the history before that date and the 45-day half-life:

- In deep winter and through autumn the model's electricity for the whole home
  was within about a tenth of the meter, slightly under at the end of November.
- In March and April it was 15–20 % over, and in mid-May, when little heating
  remained, more than double.

So the concern is confirmed for spring and, mildly, in direction for late
autumn. This is one year of one home, and each spring check had only its first
winter behind it. The likely cause is sun: at the same outdoor temperature a
room gains more from the sun in spring than in the winter the model learned
from, and the model has no solar term. The observations already carry
irradiance; the hourly history and its export do not yet. Next step for this:
add irradiance to the hourly history and a nonnegative solar term to the
model, and repeat this check across the seasons before accepting it.

Still wrong after this on the owner's home: one room with an unusable fit (its
thermometer was missing for a long period and a 12-hour heater delay was
chosen), one room whose electricity is still underestimated, and two rooms
where the forecast is no better than assuming no change. The electricity
comparison floored each day at zero until 29 November 2026, which overstated
the model for rooms that use almost no heating; it now sums the days first.
Two rooms beside the pool room draw most of their heat from it, as the owner
intends, so their own heaters barely run and their electricity comparison
carries little information.

## Acceptance before this model controls heating

On real captured days, held outside this public repository:

1. Forecast temperature against actual, using the electricity the heaters
   actually consumed.
2. Planned kWh per room against what that room has used in similar weather.
3. Comfort targets met.

## Handover, 29 November 2026

State: stages 1 and 2 are on `dev` and deployed to TEST. The Model tab reads 90
days per view with every hour counted equally. Recency weighting is in
`fitRoomRest` but not used by the view. Nothing in planning uses this model.

Next, in the owner's order of importance (a working model first):

1. Stored hourly history (stage 2b), with irradiance, so the view fits the whole
   history with the 45-day half-life and loads at once.
2. Solar term, checked across seasons with `--days-ago`.
3. The SHS app's backup thermometer and humidity sensor (stage 2c), which also
   repairs the room whose thermometer failed.
4. The room whose electricity is still underestimated, and the heater delay
   that was chosen at its 12-hour limit for a room with missing readings.
5. The download link saves long after the click and a browser can block that;
   make it prepare first and save on a second click.

To repeat the evaluation: on a room's Model tab on the TEST site, "Download
every room's hourly history", keep the file outside this repository, and run
`scripts/room-rest-evaluate.ts <file> --half-life 45`, with `--days-ago` for
other seasons.

## Stages

| Stage | Status |
|---|---|
| 1. Learner, forecast, planner form, evidence points, synthetic tests | Implemented 29 November 2026 |
| 2. Fit from room history and show plain figures and the held-out temperature and electricity check on the Model tab | Implemented 29 November 2026 over the last 90 days; the whole-history hourly archive and the heater's configured running power are not yet used. Not accepted: on the first deployment's check the model was clearly better than assuming no change in only a minority of the owner's rooms, so the model itself needs work before stage 3 |
| 2b. Stored hourly archive with irradiance, so the model reads the whole history with a 45-day half-life and the Model tab and export stop re-reading raw history | Implemented 29 November 2026. New or corrected days are added when a room is viewed or exported; nothing keeps a room current that nobody views, which stage 3 needs |
| 2c. [Backup thermometer and humidity](room-sensor-inputs.md) in the SHS app and their use by the model | Not started |
| 3. Planner reads this model in Verification beside the existing path | Not started |
| 4. Acceptance on real days; owner decides on Controlling | Not started |
| 5. Remove the superseded learner and search | Not started |

The existing learner, its stored models and its learner version are unchanged
by stages 1 and 2. Nothing in planning or execution imports this module yet.
