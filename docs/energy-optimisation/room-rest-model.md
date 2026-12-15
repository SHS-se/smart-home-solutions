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

## Owner principles for the room model (14 December 2026)

Stated by the owner on 14 December 2026, in his words. Where older prose in
this document differs, these stand; the passages they replace are marked
"Superseded on 14 December 2026" where they occur.

1. **General, never for one house.** "I don't want code for specific rooms to
   over-optimize for my house and then potentially not work for some
   customer's house. Fixes need be done in a general way that could apply to
   other homes." No rule, threshold or term may be written for a named room or
   for this home's layout. A fix is a rule every room of every home is given.
2. **Accurate, and independent of the plan.** "Room models should be done in a
   way to make them accurate to all seasons and all circumstances. They are
   independent from the plan. Room models should not know about vacation mode.
   They should try to figure out what is the most accurate thermal model
   possible." The model is fitted and checked against what was measured. What
   a plan assumes (how it forecasts connected rooms, Off mode, vacation mode)
   belongs to planning (`planning.ts`) and is never an input to a fit or to
   the Model tab's check of one.
3. **Unattributed heating is a question to answer, not a number to keep.**
   "Unattributed heating should be considered a problem for the model to
   figure out what is causing the heating, not simply added as a mysterious
   number that seems to show up by magic, and we just expect it to always be
   there." The fitted constant and the `unobserved · (0 °C − T)` sink act
   together as a hidden room at a fixed temperature, `constant ÷ unobserved`
   ("What the fixed term is"). That hidden room is the unattributed heating.
   How to attribute it is being researched separately; the model's form is
   unchanged until that research is reviewed.

What followed on the same day: the Model tab's check is given the connected
rooms' measured temperatures again ("The check measures the model, not the
plan"), and the daily refit is made at 20 hours ("As built").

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
          + surroundings · T_day           since 1 December 2026; see "The surroundings follow the weather"
          + Σ sun_w · G_w                  one term per wall: south, east, west
          + heater · S                     for a heat pump, heater is a line in T_outdoor; see the heat pump note
          + Σ heaters_j · H_j              since 3 December 2026; see "Connected rooms' heaters"

`S` is the heater's electrical kW, optionally passed through one first-order
delay (a floor slab). `T_day` is the outdoor temperature averaged over the
last 24 hours. `G_w` is the irradiance on a vertical wall facing south,
east or west, in W/m² (see "The sun"). **Every coefficient is nonnegative, the constant
included.** Warmth with no measured source can raise the resting temperature,
but the only way the room can cool is a difference to somewhere colder, so
cooling always slows as the gap closes. There is no term that cools without
limit.

Three numbers follow from the coefficients, and they are what the UI shows:

| Shown | Meaning | From |
|---|---|---|
| Resting temperature | Where the room settles with its heater off, for a given outdoor temperature and connected-room temperatures | (constant + outdoor·T_outdoor + surroundings·T_day + Σ peer_j·T_peer_j) ÷ return rate |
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
- Heater lift is constant for every heater but a heat pump. Since 2 December
  2026 a heat pump room's warming per kWh is a line over the outdoor
  temperatures the heat pump has run in, held at the nearer end outside them;
  see [heat per kWh by outdoor temperature](room-heat-pump-model.md#heat-per-kwh-by-outdoor-temperature-built-2-december-2026).
- The sun reaches the room at once. Sun that first warms a floor or wall and
  the air later is not represented.
- One delay per room.

## Planner use

`forecast.ts` `plannerRoomModel` expresses the same coefficients in the
planner's existing room form (`DynamicThermalZoneModel`). All non-outdoor
exchange is folded into one boundary temperature per interval, with zero
background, so no later step has a term to drop. A test steps the planner's own
`roomTransition`/`stepRoom` against the model and requires agreement to 1e-9,
with and without a delay. No Rust change is needed. The warming a room is
given (the sun, its surroundings) is not part of this form: it travels in the
room's own series; see "Switching planning to this model".

**Connected-room temperatures over the plan (owner, 1 December 2026).** "The
outdoor temperature forecast should have more bearing on the predicted
temperature rather than just taking the past 7 days. We should be looking for
reference indoor temperatures that were there in the past during similar
times to the outdoor temperature in the forecast."

Checked the same day on the owner's home, October and November, a forecast
every 6 hours for the next 24 hours, each made only from the hours before it,
with the measured outdoor temperature standing in for its forecast. Mean
error in °C for each connected room:

| Method | Heated rooms (6) | Two rooms beside the heated pool |
|---|---|---|
| Hold the present temperature | 0.59 to 1.07 | 0.28 and 0.37 |
| The last 7 days' mean for the hour | 0.43 to 0.79 | 0.43 and 0.79 |
| Past hours at the same time of day (±1 hour) and a similar outdoor temperature (within 1.5 °C, widened to 3 and 6 when fewer than five), last 30 days, their median | 0.40 to 0.79 | 0.52 and 0.88 |
| The same, plus the room's present difference from it, fading with a 6-hour half-life | 0.35 to 0.70, best in every heated room | 0.43 and 0.67 |

So the reference hours matched on outdoor temperature beat the 7-day profile,
and carrying today's difference forward for a few hours improves them in
every heated room. Rooms whose temperature follows something other than the
weather and the clock, here the heated pool, are best held. Proposed, for the
owner to confirm: the matched reference with the fading difference, and for
each connected room whichever of that and holding forecast its own last 14
days better, chosen when its model is refitted. No room is singled out by
configuration.

*Colder than the history (owner's question, same day).* The coldest hour in
the home's whole history is −13.4 °C, on 14 February 2026, and only 34 hours
are below −10 °C; the last 30 days have nothing near that. As proposed, a
forecast hour of −15 or −18 °C would find no reference within 6 °C and have no
value. Revised proposal: look in the whole history, the most recent matches
counting most, so last winter's cold days are found; and where the forecast is
colder than any hour seen, take the coldest reference and continue it along
the room's own measured change with outdoor temperature at that time of day,
never warmer than the coldest reference. A neighbour forecast too warm would
understate the planned room's heating, so the estimate leans cold, and the
plan carries a note naming the room and the coldest temperature its history
has. In the owner's heated rooms that change is small, about 0.1 to 0.2 °C
per °C outdoors (the kitchen's mean is 19.9 °C at 0 to 5 °C outdoors and 18.0
below −10 °C).

**Built, not yet read by planning (1 December 2026, late evening).**
`connected.ts`, with `connected.test.ts` on synthetic rooms. Planning calls it
since 2 December 2026 (stage 3). As built, the same for every room:

- *The table* (`connectedRoomReference`). For each hour of the day (UTC) and
  each 1.5 °C of outdoor temperature in the range the history covers: the
  median room temperature of the past hours within one hour of that time of
  day and 1.5 °C of that outdoor temperature, widened to 3 and then 6 °C when
  fewer than five hours match, a past hour counting half as much for every 45
  days of age (the room model's own half-life). Stored in tenths of a degree.
- *Over a plan* (`forecastConnectedRoom`). The table is read between its two
  nearest outdoor steps and its two nearest hours of the day, and the room's
  present difference from it is added, halving every 6 hours. Nothing is
  searched or fitted at planning time.
- *Reference or hold.* When the table is made, a second table is made without
  the room's last 14 days, and over those days a forecast is made every 6
  hours for the next 24, with the measured outdoor temperature standing in for
  its forecast. The room is forecast from its reference where that was closer
  than holding the present temperature, and held otherwise. A room with less
  than 28 days of history is compared over half of what it has; a room with
  under two days is held, because nothing has tested its table.
- *Colder than the history.* Below the coldest step that has a reference, the
  forecast continues along the room's change per °C outdoors, measured as a
  weighted straight line through its hours within 6 °C of its coldest at that
  time of day, and never taken as negative, so it is never warmer than the
  coldest reference. The forecast reports that it did so and the coldest
  outdoor temperature in the room's history, for the plan's note; the note's
  wording, naming the room, belongs to stage 3.
- *The cold end of the table.* Found by the synthetic test, not planned: a
  step at the cold end is matched mostly by hours milder than it, so its
  median was too warm. Within 6 °C of the coldest hour the median is therefore
  moved to its step along the same change per °C. Warmer than the history the
  warmest reference is used as it is.
- *Missing readings* never fail a forecast: without the room's present
  temperature the reference stands alone; without a table, or with no outdoor
  temperature at all, the present temperature is held; an interval without an
  outdoor forecast takes the nearest one before it; a room about which
  nothing is known returns no value, for the caller to handle as it does a
  room without a thermometer.
- *A connected room in Off mode* (since 13 December 2026) is never forecast
  warmer than it is now; see "Connected rooms in Off mode". Since 15 December
  2026 it also cools from there along the house's own cooling curve; see "The
  house as a whole".

Checked on the owner's home the same evening, on every heated room and the
connected rooms without a heater; the figures stay outside this repository.
The reference was closer than holding in every room whose temperature follows
the weather and the clock, by a clear margin in winter and a smaller one in
autumn, and holding was chosen for the heated pool's room and the rooms that
draw their heat from it, as the first check expected. The half-life made
almost no difference from 15 days to none, so it stays at the model's 45.

**Benchmarked the same evening (owner's question: how much more accurate
does this make the models?).** From the owner's export; the figures were
reported to him and stay outside this repository.

- *It does not change the accuracy figures of the Model tab or of "Checked on
  rolling weeks".* Those forecasts are handed the connected rooms' measured
  temperatures, which is the best any forecast of them could do, and the
  electricity comparison uses measured temperatures only. What this forecast
  decides is how much of that accuracy survives in a plan, where the
  connected rooms' temperatures are not yet known.
- *The connected room's own temperature,* a forecast every 6 hours for the
  next 24, tables made only from earlier hours, two autumn months and two
  winter months. In the rooms that follow the weather and the clock the
  built forecast equals the earlier check's best method (matching in the
  last 30 days plus the present difference) and is clearly better than
  holding and than the last 7 days' mean for the hour in autumn, and level
  with the 7-day mean in winter. With holding chosen for the rooms beside the
  pool it is the best of the methods over all rooms in both seasons.
- *Each heated room's own day-ahead forecast,* given its connected rooms
  measured, held, as the last 7 days' mean for the hour, or forecast as
  built. Averaged over the rooms, forecasting the connected rooms costs
  little against measuring them and recovers most of what holding them
  loses. The gain is concentrated in the few rooms whose model leans on a
  connected room; several rooms' fits give their connected room no share at
  all and are indifferent. Against the 7-day mean the built forecast is level:
  slightly better in winter, slightly worse in autumn.
- *Two weaknesses seen.* The choice between reference and hold, made on 14
  days, sometimes holds a room whose reference was the better over the
  following weeks; and in one room in winter the 30-day matching and the 7-day
  mean were both clearly better than the table. A shorter half-life did not
  repair either. Neither is changed here.

So the forecast is worth having for planning, for the cold days no recent
week covers and for the rooms beside the pool, but it is not where the
models' remaining error is.

Cost, on the synthetic 410-day room of the test: the table is under 3 kB as
JSON, it is made in about 14 ms with its comparison (two tables and 52
forecasts) on a development VM, and a 72-hour plan of quarters is 288 look-ups
in about a hundredth of a millisecond. It reads no
pages of its own: its input is the stored hourly history the room's fit
already reads. Hosted CPU is not measured, because nothing hosted calls it
yet; that belongs with stage 3's first build.

Limits, for the owner to know:

- Time of day is UTC, so the household's routine moves by an hour against the
  table when daylight saving changes; the window of one hour either side
  covers it.
- A room that is held has a table too, used only when the room has no present
  reading. Where a room's surroundings have changed since its cold hours were
  recorded, that table is poor and its change per °C at the cold end can come
  out far above anything a room does. No bound has been put on it: a bound
  would be a rule of ours, and the owner has not asked for one. Open: whether
  a held room with no present reading should keep its last reading instead.
- In a season that is turning the reference is weaker than in settled
  weather; the choice between it and holding is made again at every refit.

## What the UI shows

Owner, 29 November 2026: plain figures such as "0.89 °C per kWh" are
understandable; the scatter graphs with model lines and the term "return time"
were not. A cooling rate in °C per hour is wanted. Explanations must be simple,
and how something is explained must never change the model's behaviour.

`view.ts` computes every figure from the same `RoomRestModel` that planning
will use, and the browser draws them as given (`RoomRestModel.tsx`); it fits
nothing.

**The tab from top to bottom (owner, 15 December 2026: on a phone the tab was
"basically unusable, and adding more content to it will make it even
worse").** The phone is the first layout; a wider screen gets the same parts
with more room.

1. Two cards: the model plans use, and the one on trial (see "The all-rooms
   model, on trial"). Each gives its average error in °C and its match from
   0.00 to 1.00, over the hours both forecast. The chosen card decides whose
   heat sources, boxes and electricity are shown below, and stays chosen when
   another room is opened. Choosing a card changes the view and nothing else.
2. One chart (`RoomModelChart.tsx`): the measured temperature and both
   forecasts. The values of the hour being read stand above it, where a finger
   does not cover them.
3. "What warmed or cooled the room" (`RoomHeatSources.tsx`): one bar per
   source, for an average day or the day read in the chart. It replaces the
   stacked chart per day, whose segments could not be read on a phone. The
   three rooms that matter most have rows of their own and the rest share one
   that opens. What no measured source explains has its own hatched bar,
   "Unexplained" (owner principle 3). A day with no forecast is said to be
   missing and is never shown as zero.
4. "Right now": the four boxes below.
5. Everything else is one line each until it is opened: the rooms used, how the
   models are checked, electricity for heating, the readings left out, the
   house as a whole, and the history with its download.

On a phone the room and the view (schedule or model) are chosen in one bar that
stays under the page's header; the frames, the introduction and the pool card
are not shown around a model. Another room opens in the view already chosen.
One finger sideways reads the chart, up or down scrolls the page, and two
fingers zoom the days inside the chart while the page keeps its size. With a
keyboard the arrow keys read it. Dates and hours are the home's own, wherever
the page is read.

**Four boxes at most (owner, 4 December 2026: "horribly noisy … too much text
and overexplaining … 4 boxes is more than enough").** Each box is a title, one
rounded figure and at most one short line. Figures are rounded for reading:
whole degrees, and a rate to one significant figure below 1 (0.42 → 0.4; a
small rate such as 0.04 stays visible as 0.04). The heat pump's draw box was
removed; the draw is still learned and planned with, just not shown here. The
"not used for planning yet" subtitle was removed, since planning now reads this
model. Rounding is display only and never changes the model.

1. **Heater off:** "Cools 0.4 °C per hour" (or warms, or holds steady), then
   "Room 22 °C, outdoors 7 °C. Levels off at 19 °C."
2. **The heater:** "1.8 °C per kWh". For a heat pump the figure is at the
   warmer of its two outdoor temperatures, with "At 12 °C outdoors. 1 at
   −6 °C." "Still learning." only while under half of it is measured.
3. **Keeping 22 °C today:** "6.6 kWh per day", with "More than the heater can
   give." only when it is.
4. **The sun:** "Warms 0.3 °C per hour", "In strong sun. Now 0."

Then which connected rooms the model uses, and any it does not with the share
of time their thermometer is present.

**Does the model match what happened?** `heldOutRoomRestCheck` fits without the
last 14 days and then, for each of those 24-hour periods:

- forecasts the temperature from the period's first reading, using the
  electricity and weather that occurred, never the temperatures inside the
  period. The connected rooms' temperatures are the measured ones (from
  3 to 14 December 2026 they were forecast as a plan forecasts them; see "The
  check measures the model, not the plan" below). The tab states one figure
  from 0.00 to 1.00 for how closely the two lines agree; see "The check after
  3 December 2026" below;
- works out the electricity the measured temperatures needed and compares it
  with the meter, in total and per day. The model never sees that meter data.
  A day counts only when the heater heated; standby draw is not heating.

### The check after 3 December 2026

Owner, 3 December 2026: fix the two flaws found in the check that day, and
replace the sentence about the average error with "a number between 0.00-1.00
where 1.00 is exactly the same model and measured temperature lines so that I
have a simple number across all graphs. The number should only measure the
data being displayed."

*Superseded on 14 December 2026: the paragraph below describes the check from
3 to 14 December. The view now asks for `connected: "measured"`; see "The
check measures the model, not the plan". The figure from 0.00 to 1.00 and the
heated-day rule of this section stand.*

**Connected rooms are forecast, not measured** (`heldOutRoomRestCheck`,
`connected: "forecast"`, which the view asked for). The check used to give each
forecast the connected rooms' measured temperatures for the day ahead. Nothing
knows those in advance, and a room that follows a connected room was handed
most of its own answer: on the synthetic room of the tests the day-ahead error
is 0.04 °C given them and 0.18 °C without. Each connected room is now forecast
with `forecastConnectedRoom` (`connected.ts`), exactly as planning does it: a
reference table from the room's own hours before the 14 days, its reading in
the hour the forecast starts, and the measured outdoor temperature standing in
for the weather forecast. A connected room with no reading at that hour is
forecast from its table and no longer ends the day's forecast. The heater's
electricity inside a period is still the recorded one, and the door of a
connection is still read from the humidity hour by hour.

Not changed, and to be revisited: the two choices made with this check, which
connected rooms a model uses (`choosePeers`) and which doors (`chooseDoors`),
still give it the connected rooms as measured (`connected: "measured"`, the
default). Changing what they are judged on changes which models are fitted,
and that needs its own measurement first.

**Standby is not heating** (`HEATER_RAN_KWH`). A day's electricity was compared
whenever the meter read 0.1 kWh or more. A heat pump idling at a few watts
passes that every day without heating for an hour, and the check then priced
temperature noise against it. A day now counts when the electricity in its
heated hours, those above the power at which the fit counts an hour as heated
(`HEATED_KW`), reaches 0.1 kWh. The meter's bar is still drawn for every
observed day.

**One figure for the temperature chart** (`forecast_match`). 1 less the mean
distance between the forecast line and the measured line in °C, over the hours
in which both are drawn, and never below 0: 1.00 is the same line, each 0.01
less is 0.01 °C between them on average, and 0.00 is 1 °C or more. The scale is
fixed, so the figure means the same in every room. It is made only from the two
lines of the chart. It does not say whether the model beats assuming no change;
`unchanged_error_c` is still computed and tested, and no longer shown.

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

### The check measures the model, not the plan (owner, 14 December 2026)

Owner principle 2: a room model is independent of the plan. From 3 to
14 December the tab's check fed each day-ahead forecast with the connected
rooms' temperatures as a plan would forecast them, from each room's reference
table. That measured two things at once: this room's model, and how well a
reference table predicts another room. In a week when a whole house cools,
the tables keep the connected rooms near their usual temperatures while the
rooms themselves fall well below, and the difference appears in this room's
chart as warming that never happened. The model was blamed for a forecast it
did not make.

The view (`roomRestViewFromFit`, `view.ts`) now calls `heldOutRoomRestCheck`
with `connected: "measured"`: each forecast is given the connected rooms'
temperatures as they turned out, with the electricity, weather and door
states that occurred, as it always was for those. The check's `connected`
field says `"measured"`, and the tab says so beside the chart. This is the
same input the choices of connected rooms and doors (`choosePeers`,
`chooseDoors`) and every backtest in this document already use, so the tab
and those figures now describe the same thing.

What this gives up, knowingly: a room that follows a connected room is handed
that room's temperature for the day ahead, which no plan knows. The figure on
the tab is therefore the model's accuracy given its inputs, not a plan's
accuracy. How well a plan forecasts connected rooms is a planning question
and is measured where plans are judged ("Planner use", forecast accuracy).
`heldOutRoomRestCheck` still accepts `"forecast"` for that purpose; nothing
on the Model tab asks for it. Planning is unchanged: `planning.ts` still
forecasts connected rooms for a plan.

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
- The Model tab view fits on each request from the stored hourly history and,
  since 2 December 2026, stores that fit for planning (see "Switching planning
  to this model"). The function logs usable hours, the sync result and wall
  time per request as `[ROOM-REST]`.

### Fast and efficient by requirement (owner, 1 December 2026)

"The only concern I have is performance. I'm still on a micro instance and
I've already hit 9 hour refits multiple times." The test database is the
Micro size (see "Database instance limits" in `AGENTS.md`). The superseded
learner's refit of one home took 9 h 8 min for 14 rooms, about 13,800 worker
requests, 2 h 10 min of CPU and 47 GB of decoded intermediate data for about
2.8 MB of finished models, and overloaded the instance. Nothing built for
planning with this model may go that way. Specifically:

- **A room's fit is one bounded piece of work.** It reads the room's stored
  hourly history, already reduced, never raw observations, and fits in one
  request with no checkpoints, no intermediate rows and no fan-out. Measured
  on 1 December in a laptop browser on the owner's home (about 9,800 hours per
  room): a room's Model tab view including its held-out check, about 40
  solves, took 260 to 320 ms, so one fit with its delay search is on the order
  of 100 ms. Hosted CPU is to be measured when it is built; one room must stay
  well inside the 2-second limit of one request.
- **Refit only what changed.** A room is refitted when its stored history
  gains or corrects days, and at most once a day otherwise. A changed
  thermometer refits that room and the rooms that read it as a connected
  room, nothing else. One room per request, run one after another, never all
  rooms of all homes at once.
- **Planning reads stored results only.** A plan never fits, never searches
  the history and never waits for either. A room without a stored fit is
  planned on its measured electricity, with a note naming the room.
- **The connected-room search is precomputed.** The reference temperatures
  are not searched for at planning time. When a connected room is refitted,
  its history is reduced once into a small table: for each hour of the day
  and each outdoor temperature step, the recency-weighted median, its count,
  and the room's change per °C at the cold end; with the choice between that
  and holding the present temperature, from its own last 14 days. A plan then
  looks up one row per quarter: work in proportion to the plan's length, not
  the history's. The table is a few kilobytes per room.
- **Every read is designed for a cold cache.** Count the pages a read touches
  before shipping it, read one room per statement, and check the read on the
  test database's size, not a development machine.
- **Measure before calling it done.** Report the CPU per room fit, the size of
  what is stored and the pages read per refit, on the owner's home, with the
  first build.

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

## The sun

Implemented 29 November 2026, after the stored history gave every hour its
irradiance.

**One coefficient on the weather service's horizontal irradiance was tried
first and rejected.** On the owner's home it moved the spring electricity
estimate only a little and made the late-November estimate worse (whole home,
model ÷ meter: 0.93 without a sun term, 0.86 with it). The reason is geometry:
a room is warmed through glass in its walls, and the same horizontal figure
puts several times as much on a south wall under a low winter sun as under a
high summer one, and reaches east glass only in the morning. Measured on the
home's heater-off hours, irradiance on the walls explained clearly more of the
hourly temperature change than the horizontal figure in most rooms, each with
one dominant wall, and rooms on the same side of the house agreed.

**What is fitted** (`sun.ts`): the horizontal irradiance is split into direct
and diffuse light (Erbs' correlation with the clearness of the sky) and put
onto three vertical walls, facing south, east and west, using the sun's
position for the home's coordinates. The model learns one nonnegative
coefficient per wall, °C per hour per W/m² on that wall. A north wall receives
only diffuse light, which the other three already carry. No orientation is
entered by anyone; a room with no glass to the sun gets coefficients of zero.

- The sun is modelled when the home's stored coordinates exist and irradiance
  is known for 80 % of the room's usable hours. Otherwise `sun` is null and the
  room is fitted without it. An hour of unknown irradiance in daylight is left
  out when the sun is modelled: unknown is not darkness. Since 13 December 2026
  an unreported hour with the sun below the horizon throughout is dark, not
  unknown, and counts as known; see "Sunlight in the stored days".
- A view never geocodes. It reads the coordinates the planner already stored.
- The planner form uses the planner's own solar term with a gain of one: the
  series it is given is this room's warming in °C per hour, and the fitted mean
  warming stands in for intervals with no forecast. A test steps both and
  requires agreement to 1e-9.
- The Model tab shows a fourth figure, "The sun": warming in strong sun
  (500 W/m² on the wall) and the wall it comes through, and the warming right
  now. "Keeping the present temperature today" uses the last 24 hours' mean
  sun, not this hour's.

**Checked across seasons** with `--days-ago` and the 45-day half-life, each
time fitted only on the history before the 14 held-out days. Whole home, model
electricity ÷ metered:

| Held-out days end | No sun term | Horizontal | Walls |
|---|---|---|---|
| late November | 0.93 | 0.86 | 0.92 |
| late October | 1.65 | 1.63 | 1.66 |
| late September | 2.80 | 2.77 | 2.81 |
| early May | 2.53 | 2.23 | 2.01 |
| early April | 1.36 | 1.26 | 1.20 |
| early March | 1.23 | 1.16 | 1.17 |
| early February | 1.15 | 1.12 | 1.11 |
| early January | 1.22 | 1.22 | 1.23 |

The wall term removes the late-November regression and about a third of the
spring over-allocation. **It does not solve the season problem.** Spring is
still 20 % over in April and double in May, and the autumn windows, where
almost no heating was used, do not move at all. The remaining error is not the
sun. In mild weather a room needs little, so a resting temperature that is a
few tenths of a degree low turns into a large share of a small total; the fit
deliberately down-weights warm heater-off hours as sporadic heat (requirement
3), and the estimate then counts the heat that did arrive as electricity
needed. That is the next thing to examine, with the split between the outdoor
term and the fixed 0 °C term, which a winter cannot tell apart.

On temperature the sun term is close to neutral: averaged over the rooms, the
day-ahead error is a few hundredths of a degree better in the spring windows
and the same or slightly worse in the autumn ones. Per room at the end of
November it is mixed: the forecast improved clearly in two rooms and got worse
in six, most in a kitchen and a bedroom (by about 0.1 °C), so two fewer rooms
beat assuming no change than without it. The same rule is kept for every room;
whether a room's sun term should have to earn its place, as a sparse connected
room does, is open, and a dark held-out fortnight cannot judge it.

### What the mild-weather error is (experiment, 29 November 2026, evening)

Owner's view: the change in outdoor temperature through spring and autumn
should matter more than the sun. Tested on the stored history without changing
the committed model. Whole home, model electricity ÷ metered:

| Held-out days end | Committed model | Without the fixed 0 °C term | With outdoor temperature averaged over 3 days as well |
|---|---|---|---|
| late November | 0.97 | 1.12 | 0.98 |
| late October | 1.83 | 1.87 | 1.88 |
| late September | 2.89 | 2.92 | 2.89 |
| early May | 1.93 | 1.06 | 1.57 |
| early April | 1.25 | 0.98 | 1.13 |
| early March | 1.20 | 1.09 | 1.24 |
| early February | 1.13 | 1.19 | 1.13 |
| early January | 1.21 | 1.22 | 1.26 |

- **Spring: confirmed.** The `unobserved · (0 °C − T)` term lets the fit put
  heat loss on a place whose temperature does not change through the year (see
  "What the fixed term is"; it was first described here as a sink at 0 °C,
  which is not exact). In spring the model then gives the warmer surroundings
  too little credit. Without the term the spring over-allocation is gone. The
  cost is in winter: late November goes from 3 % under to 12 % over, and the
  day-ahead error rises by 0.05–0.08 °C in the winter windows. A slower
  outdoor temperature, standing for the building's mass, helps less. Not
  committed; what replaces the fixed term needs deciding.
- **Autumn: neither.** The excess sits in four rooms that stayed at 21–22 °C
  with their own heaters off while it was 9–13 °C outside. In the same weeks
  the two rooms with air-to-air heat pumps had none of their electricity
  counted as heating in late September, and about 60 % in late October,
  because the heating direction was not known. If those heat pumps were
  warming the house, the model is missing that heat and credits the
  neighbouring rooms too little for it.

**The heat pumps' electricity is missing for a year** (owner confirmed the
same evening that both were heating in September and October). In the stored
history the two heat pump rooms have no electricity counted as heating before
19 October 2026, last winter included. The meters are not the problem: Home
Assistant has their power for the whole period. The cause is the heating
direction. A reversible unit's electricity counts as heating only when the
direction is known (`roomHeatingDirectionKnown`), and the app reads the
direction from the climate entity's recorded states (`_mode` in
`heating_history.py`). That home's recorder keeps states for 30 days; older
history exists only as statistics, which do not hold the mode. Native capture
began on 18 November, so the direction is known from 19 October and unknown
before it. In late October the two units drew about as much electricity as
every other room's heater together, and as heat pumps they delivered several
times that as heat.

What this means:

- The two rooms' own models have had almost no heated hours to learn from.
- Every winter window in the tables above was fitted without the home's two
  largest heat sources. The winter cost of removing the fixed 0 °C term cannot
  be judged until this is repaired, so this comes first.
- The website already has a place for it: a reviewed operating fact
  (`energy_room_operation_facts`, kind `heating_off_fan`, basis
  `customer_assertion`) makes the direction known for a dated period. Nothing
  writes one yet. The owner stating the periods in which a unit only heated is
  the direct repair; inferring it from outdoor temperature is the alternative
  and would be a new rule.

## Heat pumps whose direction was not recorded

Owner's decision, 29 November 2026 (evening): where no recorded mode says
otherwise, a reversible heat pump is heating in every month that is not summer.
Cooling is rare in this home and happens only in summer.

Rule, the same for every home (`withDefaultHeatingDirection`): electricity of a
unit whose direction was not recorded counts as heating outside June to August
north of the equator, and outside December to February south of it. A recorded
mode always wins, electricity recorded as cooling is never counted, and in the
summer months an unrecorded direction stays unknown. Without the home's
latitude nothing is assumed. The Model tab says how many hours the default
filled.

The archive keeps that electricity apart (`undirected_kw`, beside the
`heater_kw` that was recorded as heating), and the rule is applied when the
model reads the history. Days stored before this lack the field, so the
archive now records which reduction made it (`ARCHIVE_REDUCTION`) and a room
with an older one has every day reduced again, in the same bounded pieces.

Owner's caution: in winter the fireplace is sometimes lit with a heat pump in
fan mode. The unit then draws well under 50 W while the room rises to 24–25 °C.
The model does not need to know about the fire: warmth the heater's power
cannot explain is down-weighted as sporadic heat in heater-off hours
(requirement 3). A fan draws a little more than standby, so those hours are not
"off" by the present test (10 W). Treating an hour under 5 % of the heater's
largest power as off was tried on the season table and changed nothing
measurable, so it was not kept.

**Result on the owner's home**, whole home, model electricity ÷ metered, 45-day
half-life, sun on the walls, each window fitted only on earlier history. With
the default the two heat pump rooms join the totals, so the columns do not
cover exactly the same rooms:

| Held-out days end | Recorded direction only | With the default | And without the fixed term |
|---|---|---|---|
| late November | 1.01 | 0.98 | 1.10 |
| late October | 1.59 | 1.40 | 1.41 |
| late September | 2.72 | 2.49 | 2.48 |
| early May | 2.15 | 1.77 | 0.98 |
| early April | 1.24 | 1.17 | 0.95 |
| early March | 1.21 | 1.14 | 1.06 |
| early February | 1.13 | 1.08 | 1.14 |
| early January | 1.23 | 1.25 | 1.26 |

One heat pump room went from 567 heated hours to 4,106. Both now have their
electricity in the held-out check: 57 kWh modelled against 72 metered in one,
89 against 82 in the other, each with a day-ahead error well under that of
assuming no change. The default improves every window but one and does not
close the autumn gap.

### What the fixed term is, and why it stays for now

*Superseded in part on 14 December 2026 (owner principle 3): the term is the
unattributed heating, and it is no longer accepted as a number that is simply
expected to be there. The description below of what the term is stands. The
decision "the term stays" stands only until the separate research into what
causes it is reviewed; the model's form was not changed on 14 December.*

Asked by the owner. The model gives a room three places to lose heat to: the
outdoor air and the connected rooms, both measured, and everything nobody
measures. That third place needs a temperature, and the code writes it as
`unobserved · (0 °C − T)`. Together with the nonnegative constant this is not
0 °C at all: `constant + unobserved · (0 − T)` equals
`unobserved · (T_place − T)` with `T_place = constant ÷ unobserved`. The fit
therefore chooses a temperature for the unmeasured place, and the only thing
it assumes is that this temperature is **the same all year**.

How much it matters on the owner's home: the share of a room's heat loss on
this path is 9–40 % in most rooms and 67 %, 93 % and 100 % in three. The room
at 93 % rests at 15.6 °C whatever the weather. The owner's own figure for the
home's unheated rooms in winter is 12–15 °C, so the fit has found a real
place. It is steady in winter and is not steady across the year, which is the
spring error: an unheated room warms up in April and the model keeps it at its
winter temperature.

Decision: the term stays. Leaving it out repairs spring and costs winter (table
above, last column; the day-ahead error also rises by about 0.1 °C in the
January and February windows), because in winter the steady place is real, and
winter is the season ahead. The repair is to measure the place. Every room in
the home has a thermometer; only the heated ones are in the room map. Once the
owner adds the unheated rooms and their connections in the SHS app, their
temperatures enter as connected rooms, the archive reduces every day again for
the affected rooms on its own, and the season check is repeated with and
without the term (`--no-fixed-term`).

The ground is not part of this problem. It is warmed by the pool and steady, so
it belongs in the constant, which is where a steady warmth already goes.

## Where the model stands (29 November 2026, late evening)

Asked by the owner: where, in general, is the model wrong? From the stored
history with every change above, each fortnight fitted only on earlier history.

**The whole home's electricity is over-estimated by about the same amount all
year, not by a share.** Model minus meter per fortnight:

| Fortnight ending | Meter kWh | Model kWh | Over by | As steady power |
|---|---|---|---|---|
| 29 Nov | 423 | 415 | −8 | −24 W |
| 14 Nov | 259 | 278 | +18 | 55 W |
| 30 Oct | 153 | 214 | +62 | 183 W |
| 15 Oct | 118 | 210 | +92 | 274 W |
| 30 Sep | 50 | 125 | +75 | 222 W |
| 15 Sep | 43 | 89 | +46 | 137 W |
| 18 May | 75 | 162 | +87 | 258 W |
| 3 May | 117 | 208 | +91 | 270 W |
| 18 Apr | 265 | 291 | +26 | 76 W |
| 3 Apr | 319 | 373 | +54 | 160 W |
| 19 Mar | 379 | 440 | +61 | 182 W |
| 4 Mar | 590 | 673 | +83 | 247 W |
| 17 Feb | 864 | 917 | +53 | 157 W |
| 2 Feb | 725 | 783 | +58 | 173 W |
| 18 Jan | 689 | 762 | +73 | 218 W |
| 3 Jan | 591 | 736 | +145 | 431 W |

Fifteen of sixteen fortnights are over, by 40–90 kWh in most. That is 6–15 %
in winter and 50–150 % in spring and autumn, when the heaters use little.

**This whole-home reading was wrong, and the owner said so: a total hides which
device is off.** Per room and fortnight (`model − meter`), the same data says
something else:

- **One room made most of the "constant" excess, and it is heated by another
  room's heat pump.** A bedroom whose own heater used 0–12 kWh a fortnight is
  charged 38–73 kWh in each winter fortnight. All of it falls between 04 and
  08 local time. Averaged by hour over six winter weeks, the heat pump in the
  room next door starts at about 04:00 at 1.25 kW; that room rises from 15.5
  to 20.1 °C in three hours and the bedroom rises from 15.9 to 18.7 °C in the
  same three hours with its own heater off. The two thermometers rise
  together, so the exchange term, which needs a temperature difference, cannot
  carry that heat, and the check prices it as the bedroom's own electricity.
  The kitchen shows the same in autumn beside the other heat pump: 12–33 kWh
  over with its own heater off. **A heater can warm more than one room; the
  model gives each heater one room.** Without the bedroom the home is within
  −20 to +22 kWh a fortnight from mid-January to mid-April, on 265–864 kWh.
- **The same bedroom from May to early July is a different error.** It is
  charged 22–122 kWh spread evenly over the day, then 20 kWh *under* in each
  of the next three fortnights. That is the fixed term: a place learned as
  steady in winter that in fact warms with the season.
- **The check could only err upward for a room whose heater is off.** It
  floors each room's fortnight at zero before adding the rooms, so a room
  using no electricity counts when it is warmer than expected and not when it
  is cooler. Summed without the floor the home is 6 kWh under in the fortnight
  to 18 April and 36 and 13 under in two summer fortnights, where the table
  above shows it over. A kitchen is 22–44 kWh under through spring, which the
  floor showed as 9–18.
- **What is left is specific.** The first fortnight, when the model had ten
  weeks of history. One room with single fortnights 27–41 kWh over, at the
  turn of the year, around the start of May and at the start of June. One room
  42 kWh over in the fortnight to 4 March. A kitchen 9–22 kWh under from March
  to May and 12–33 over in autumn. And September and October 2026, when six or
  seven rooms are over at once.

**Autumn 2026 is the house changing, as the owner said.** In September a
ground-source heat pump took over the pool and hot water; the pool can now be
heated in the cold season, which it could not be before. The same six weeks a
year apart (20 October to 29 November, outdoors 5.6 °C then and 4.9 °C now):

- The pool room was at 15 °C then and is at 25.5 °C now. The two basement
  rooms beside it were at 14 °C and are at 19–22 °C.
- Three rooms use 46 %, 60 % and 68 % less electricity at the same or a higher
  room temperature. The home's room heaters together used a quarter less
  (about 1,320 kWh then, 990 now), in slightly colder weather, with most rooms
  half a degree to a degree and a half warmer.
- The pool heating was off for the first half of September: the pool room's
  fortnightly mean dips from 26–27 °C to 23 °C, and the basement room beside it
  ran its own heater that fortnight and no other.

In early autumn everything the model knows about cold weather comes from last
winter and spring, when the basement was at 10 °C. The summer between teaches
it nothing about cold. It therefore expected last year's house, and caught up
by mid-November as cold days with the new house accumulated.

The change is measured, so it can be corrected without a date or a special
case: the pool room has a thermometer but is connected only to the two
basement rooms. Tested by letting every room's fit see the pool room's
temperature as a connected room (the fit gives it a share only where it
helps): it takes 10–26 % of the heat exchange in five rooms and none in four,
and the home's excess falls from 75, 92, 62 and 18 kWh in the four fortnights
from mid-September to 41, 53, 19 and 3. About half. In the latest fortnight,
when the model had already caught up, it changes each room by 2–4 kWh and
gains nothing. So the connection matters when the pool room's temperature
changes, and not while it is steady: a steady warm basement is what the fixed
term already describes, and the fixed term relearns its level within about six
weeks. The connections belong to the owner and the SHS app. The app's wording
calls a connection a doorway, which is why only the rooms with a door to the
pool room are connected; for heat, a shared floor or wall is a connection too.
That recommendation was withdrawn the next day. The owner's objection stands:
a connection names a pair of rooms for the fit to relate, every room exchanges
heat with its neighbours through walls and floors, and the pool room is not
special. Measured in the review of 30 November below, offering the pool room to
every room above it does not improve the rooms that heat.

**Why a connection cannot carry a neighbour's heat pump.** Asked by the owner,
29 November. The connection term is a fixed rate times the difference between
the two thermometers. Measured over the winter fortnights with the bedroom's
own heater off, the fitted rate to the room with the heat pump is 0.22 per
hour, the largest term that bedroom has:

| Neighbour's heat pump | Hours | Neighbour minus bedroom | Left over after every modelled term |
|---|---|---|---|
| Above 0.5 kW | 365 | 1.26 °C | +0.50 °C per hour |
| 0.1–0.5 kW | 298 | 0.96 °C | +0.04 °C per hour |
| Off | 868 | 0.18 °C | −0.06 °C per hour |

About the same difference delivers three times the heat when the heat pump is
blowing. No single rate fits both rows; the fit takes the one for the many
quiet hours. What is left over follows the heat pump's power: 0.66 °C per kWh
(correlation 0.68), more than the bedroom's own heater gives it (0.47 °C per
kWh). The kitchen is the other form of the same thing: the room beside it is
0.7–0.9 °C warmer whether its heat pump runs or not, so the difference holds
no information, the fitted rate is 0.009 per hour, and what is left over is
+0.16 to +0.23 °C per hour with the heat pump on and −0.15 with it off
(1.05 °C per kWh, correlation 0.60). A connected room's heater as a second heat input was proposed here and
is not being built: the two rooms concerned use 4 % of the home's heating, see
the review of 30 November below.

**One room's thermometer was exchanged, and the model saw the room cool.** On
about 9 November a bedroom's source changed from one indoor sensor to another
that reads about 0.9 °C lower in the same room; Home Assistant's statistics
for both show the offset on every day since. The stored history steps down by
that much with no cause the model can see, and the room is 18 kWh under in the
fortnight that follows. A third sensor in the same room reads about 4 °C
higher than the lowest. The stored history before the change is sound: it
matches the earlier sensor to 0.14–0.27 °C in the three months checked. See
"A room's temperature is anchored, not averaged" in
[room sensor inputs](room-sensor-inputs.md).

The owner also changed the heating controls in May, after solar panels, to
draw nothing from the grid. Between the two autumns the share of heater
electricity used between 09 and 15 rose in several rooms (10 % to 25 % in one).
That is a different schedule, which the model takes as given; no error has
been traced to it.

**Causes found, in one table (29 November).**

| Cause | Size in the check | What it does to the model | Status |
|---|---|---|---|
| A heat pump warming the room beside it | 38–73 kWh a winter fortnight in one room, 12–33 in another in autumn | Those rooms' forecasts miss the warm-up, and a plan cannot know that running the heat pump warms the neighbour | Not built: these rooms are 4 % of the heating |
| The check floored each room at zero | Turned three fortnights from under to over | None. Only the scoreboard | To fix in the check |
| The pool heated in the cold season from September | 46–92 kWh a fortnight over, September and October | The model expected last winter's house; caught up by mid-November on its own | Nothing to do: no connection improves it |
| A room's thermometer exchanged for one reading 0.9 °C lower | 18 kWh under in one fortnight | The room appears to have cooled; fades over about six weeks | Done 30 November: earlier readings are shifted by the measured step, see room sensor inputs |
| Thermometers that stopped moving | A room with no usable fit | None now: the readings are left out | Done |
| Heat pump direction not recorded before 19 October 2026 | Most of two rooms' heated hours missing | None now: counted as heating outside summer | Done |
| A fixed place that in fact warms with the season | 22–122 kWh in one room, May to early July, when the meters read near zero | Mild-season forecasts in rooms beside unmeasured spaces | Waits for the unheated rooms to be connected |
| Weather turning within a fortnight | Single fortnights of 27–42 kWh in one room | None lasting | Accepted by the owner |

Not explained: the first fortnight, fitted on ten weeks of history, and a
kitchen 22–44 kWh under from March to mid-May. The control change after the
solar panels moved heating toward midday and no error has been traced to it.

The paragraphs below were written before this breakdown. The tests they report
stand; their reading of the whole-home table as one constant cause does not.


Cause: **not established.** Ruled out by test:

- The sun: it accounts for part of spring only.
- The heat pumps' direction: it improved most windows by a few points.
- The down-weighting of unexplained warmth in heater-off hours. With it
  switched off the table is the same within a few kWh, except the coldest
  fortnight, which comes right. So the model is not over because it leaves
  sporadic heat out.
- A fan-mode heat pump beside a lit fire.

What is known about it: in the autumn fortnights the rooms sit 1–3.5 °C above
the model's resting temperature with their heaters off, and the warmth the
model cannot explain is positive in nearly every room. In bedrooms it comes at
night, at about 0.1 °C per hour, which is about 100 W; in a kitchen and a
bathroom it comes by day. That is the pattern of ordinary household heat, from
people and equipment. It has not been shown that this is the cause. Next: the
unexplained warmth by hour of day for each room over the whole year. A stable
daily shape per room would be household heat, which can be learned as a
profile; no shape would mean the model's structure.

**By room** (12 rooms; labels are kept out of this repository):

- Four are in good shape: electricity within about a tenth and a day-ahead
  error half or less of assuming no change.
- One almost never uses its heater. Its heater response is 22–42 % measured,
  62–94 % of its heat loss is on the steady-place term, and in late October it
  was charged 1–3 kWh every day while it used none. Its forecast barely beats
  assuming no change.
- One is wrong in both directions: charged 10–13 kWh in autumn fortnights when
  it used none, and credited 12 kWh in late November when it used 30. Its
  forecast is worse than assuming no change. A second sensor in that room read
  5 °C above its thermometer on 29 November, where the one other pair checked
  agreed within 0.1 °C; the thermometer may not be measuring the room.
- One uses half of what the model says; its heater is 40 % measured.
- Two are heated by the pool room and hardly run their own heaters, so their
  heater response is under 20 % measured and their electricity comparison
  carries no information. One has its heater delay at the 12-hour limit; the
  other's model is the steady-place term alone.
- The two heat pump rooms are now in the check and within about a fifth. A
  heat pump's output per kWh changes with the outdoor temperature and the
  model uses one number. One of them has a sun coefficient that looks too
  large and seven weeks without a thermometer.
- One good room has single days that are not: on one October day it averaged
  25.5 °C and was charged 7.4 kWh against 1.6 used. That is the bathing case
  the humidity sensor is for.

**By season:** what the model learns over a summer serves September badly.
Windows are open, so the outdoor share is inflated (75 % in one room in
mid-September against 41 % now); every room is at the same temperature, so
connected rooms cannot be told apart; and no heater runs, so its response
fades toward the starting value. Fitted with hindsight, the late September
excess halves. The first fortnight of January 2026 is the worst of all: the
model then had ten weeks of history.

## Review of the whole model (30 November 2026)

Asked by the owner before anything further is added: where, precisely, does the
model still fail to predict the heating that happened? The model has been made
worse twice before by additions that did not make it more accurate, so every
part and every proposal is scored the same way here.

**Method.** Every room, 23 fortnights from 20 December 2025, each fitted only
on the history before it: 236 room-fortnights, 3,150 room-days, 5,698 kWh on
the meters. Two scores: the electricity the model says the measured
temperatures needed against the meter, and the day-ahead temperature forecast
given the electricity that was used. Two naive methods are scored on the same
days: a straight line of a room's daily kWh against its indoor-minus-outdoor
difference, with the same weighting of recent days, and "the same shape as
yesterday" for temperature. The records stay outside the repository.

**1. In the rooms that heat, the fortnight's electricity is right to 4–10 %,
and a straight line does as well.** Fortnights with 20 kWh or more on the
meter, first fortnight and the autumn of the house change set aside:

| Room | Meter, kWh | Error per fortnight | Typical |
|---|---|---|---|
| Ground-floor bathroom | 515 | 3.5 % | 3 % |
| Upstairs bathroom | 705 | 7.1 % | 9 % |
| Living room | 1,013 | 8.2 % | 8 % |
| Room with a heat pump upstairs | 587 | 8.6 % | 10 % |
| Bedroom, the largest of the small heaters | 835 | 10.0 % | 7 % |
| Guest room | 352 | 15 % | 15 % |
| Second bedroom | 190 | 20 % | 17 % |
| Basement bathroom | 103 | 21 % | 17 % |
| Kitchen | 64 | 77 % | 79 % |

Over every such fortnight the model is 11.9 % off and the straight line
12.7 %. Per day the line is better (0.55 against 1.08 kWh a day). The model
does not explain the fortnight's heating better than two numbers per room do.
What it adds is the hour-by-hour course, which the line cannot give.

**2. Where the error is.** Of 2,296 kWh of absolute error over the
room-fortnights:

| Where | Meter, kWh | Share of the error |
|---|---|---|
| One bedroom whose heater hardly runs | 43 | 33 % |
| Fortnights with under 5 kWh on the meter, other rooms | 53 | 15 % |
| Fortnights with 5–20 kWh | 296 | 14 % |
| September and October 2026, the house change | 364 | 13 % |
| The first fortnight, 63 days of history | 579 | 6 % |
| Fortnights with 20 kWh or more | 4,364 | 19 % |

Almost half of the error is in rooms and fortnights where a heater is
essentially off. There the check prices any warmth the model did not expect as
electricity. That is a fault of the check as a score more than of the model.
The largest single misses outside that bedroom are in the kitchen, six
fortnights of 22–44 kWh on a meter of 0–35, in both directions.

**3. The hour-by-hour course is where the model is weak.**

- *After a heater run every directly heated room shows the same signature.*
  In the second hour of heating the room warms 0.2–0.6 °C more than the model
  says, in the first hour after the heater stops it cools 0.06–0.18 °C more,
  and for the nine hours after that it cools 0.05–0.16 °C an hour less. Over a
  run the model gives 70–84 % of the measured rise in five rooms. The two
  rooms whose fit has a heater delay do not show it. A room has air that answers within
  the hour and a structure that answers over a day; the model has one store.
- *The cooling rate is not pinned down.* Within one heating season, seven fits
  three weeks apart: the time for a room to lose most of its gap ranges 34–59
  hours in one room, 23–60 in another, 16–111 in a third, 5–14 in a fourth.
  The guest room's is 2–4 hours with 71–82 % of the loss going to the fixed
  place: there the fit has taken the air giving its heat to the room's own
  walls for the room losing heat. The share of loss assigned to outdoors
  ranges from 0.15 to 0.88 in one room across the same fits.
- *Day-ahead forecasts.* Over all rooms the model is at 0.46 °C against 0.71
  for "unchanged" and 0.62 for "yesterday's shape". In the heating season it
  clearly beats yesterday's shape in three heated rooms (0.94 against 1.40,
  0.52 against 0.72, 0.59 against 1.05), ties in two, and loses in the
  second-largest consumer (0.67 against 0.42, forecasting half a degree cold),
  in a second bedroom (0.56 against 0.52) and in the basement bathroom (0.34
  against 0.19 for "unchanged"). Two rooms win only because the forecast is
  handed the measured temperature of the open room beside them: without it
  they are at 1.17 and 0.88 against 0.69 and 0.72.

**4. What was ruled out.** The model's loss to outdoors per degree agrees with
the measured line within about 20 % in the rooms that heat (0.48 against 0.59
kWh a day per °C, 0.28 against 0.31, 0.58 against 0.64, 0.30 against 0.37),
and the error does not follow the weather turning (slope 0.01 kWh a day per °C
over 94 room-fortnights).

**5. Does each part earn its place?** Removing one part at a time, same days.
Electricity error in fortnights of 20 kWh or more, and forecast error:

| Model | Electricity | Forecast, °C | Verdict |
|---|---|---|---|
| As it is | 11.9 % | 0.457 | |
| Without the sun | 14.3 % | 0.501 | Earns its place |
| Every hour counted equally | 14.6 % | 0.513 | Recency earns its place |
| Half-life 20 days in place of 45 | 11.1 % | 0.437 | Shorter scores better; 10 days 10.7 % |
| Without the heater delay | 13.0 % | 0.459 | Small gain |
| Without the fixed term | 12.8 % | 0.487 | Small gain per room; the whole-home excess of 1,017 kWh becomes 55 |
| Without down-weighting | 11.6 % | 0.466 | Does not earn its place on electricity |
| Without connected rooms | 12.0 % | 0.537 | Nothing for electricity; the forecast gain is from being given the neighbours' measured temperatures |
| Keeping unmoving readings | 12.2 % | | Small gain, and one room has no fit without it |

That a shorter memory scores better says the model follows the house more than
it explains it.

**6. The proposals, scored before building.**

| Proposal | Electricity, now → with it | Verdict |
|---|---|---|
| Pool room offered to every room on the floor above | 11.8 % → 12.6 % | No gain |
| Every room on the same floor offered | 12.1 % → 11.8 % | No gain |
| Every room on the same and adjacent floors offered | 12.0 % → 11.0 % | One point, for a full map of the house and a fifth of the days lost to a neighbour's missing hour |
| A neighbour's heat pump as a second heat input | Not properly tested | The rooms concerned are 4 % of the heating |

None is being built. A map of which rooms adjoin is not worth the owner's
configuration.

**Consequences.** The energy the model assigns to a room with its heater off is
not evidence about the model and is to leave the score. Nothing is to be added
on the strength of the whole-home table again. What stands between this model
and controlling heating is item 3, and no remedy is proposed here: a second
heat store is the kind of addition that failed before, so it has to be shown
to win on these same scores, offline, before it is written.

**Scoring the check without the days a heater was off (30 November).** Asked
by the owner before the check is changed: what does it do to the numbers? The
electricity figures are shown on the Model tab and nowhere else; the fit and
the planner do not read them, so the model is the same either way. Counting
only the days on which the room's heater used 0.1 kWh or more keeps 5,690 of
the 5,698 kWh on the meters and half of the room-days:

| Days scored | Absolute error, kWh | Signed, kWh | Fortnights with the home over |
|---|---|---|---|
| Every day, as now | 2,296 | +1,017 | 19 of 23 |
| Days the heater ran | 1,005 | +140 | 7 of 23 |

The 1,561 days left out hold 8 kWh of metered electricity, which the check
prices at 885 kWh, 603 of it in one bedroom. Those days are not hidden by the
change: the day-ahead forecast error scores them in degrees, which is what
they are.

Changed on 30 November, on the owner's word (`heldOutRoomRestCheck`,
`HEATER_RAN_KWH`). It is a change to what the Model tab and the evaluation
script show; the fit, the forecast and the planner are as before.

- Electricity is compared over the 24-hour periods in which the heater used
  0.1 kWh or more. Standby draw (about 0.05 kWh a day here) is not heating.
- The Model tab says how many days that was when it is not all of them ("On
  the 4 of 13 days the heater ran"), and when it is none it says the heater did
  not run instead of printing a comparison.
- A day's bar for the model keeps its sign and is absent on a day the heater
  did not run, so the bars add up to the sentence above them. Before, each bar
  was floored at zero while the total netted the days, and the two disagreed
  (bars summing to about 12.7 kWh under a sentence saying 7.7). A note beside
  the chart says what a missing bar and a bar below zero mean, only when the
  chart has one.
- The room's total is still floored at zero.

What it does not do, by room, on the fortnight to 29 November: seven rooms were
heated every day and are unchanged. A basement room heated on 4 days of 13 goes
from 2.1 metered against 9.0 to 1.7 against 2.0; the 9.0 was a warm spell of
three days that began with temperature and humidity rising together within an
hour and 0.2 kWh on the heater's meter, so not the heater. A bedroom heated on
5 days of 13 goes from 9.1 against 17.7 to 9.1 against 1.4: still wrong, in the
other direction, and now showing the days its own heater ran rather than the
days a neighbour's heat pump warmed it. Over the year no room's total error
rises; 9 of 236 room-fortnights get worse, by at most 2.7 kWh.

The temperature chart's date marks were at even steps from where the fortnight
begins (every 50 hours), so a mark read "22 Nov" at 16:00 on the 22nd and
"26 Nov" at 20:00 on the 26th. They are now at the viewer's midnights.

The two charts also disagreed with each other, which the owner saw the same
day: the bars stood in evenly spaced slots labelled with the date each 24-hour
period begins, thirteen slots under fourteen days of temperatures. The bars are
now on the temperatures' time axis, each across its own 24 hours, with the same
date marks, so a date is at the same place in both. The periods still begin at
the hour the fortnight is counted back from, not at midnight, and a bar
therefore straddles a date mark; that is where its 24 hours are.

## Thermometers that do not move

Finding, 29 November 2026: the stored history contains hours that are not
measurements. Twice a room thermometer stopped (one for 23 days, one for 45)
and its last value was recorded hour after hour; three times the whole home's
readings were carried through an outage of 12 to 15 hours. The read-time source
qualification did not remove them. Outside those, a reading repeated to the
last digit for more than seven hours was rare.

Rule, the same for every room (`withoutUnmovingReadings`): a room or connected
room temperature that repeats exactly for 12 hours or more is not a
measurement. The first reading of the run is kept and the rest are treated as
missing. Outdoor temperature and electricity are untouched. It is applied when
the model reads the history, not when the history is stored, so the number can
change without rebuilding the archive. The Model tab says how many hours were
left out.

Effect on the owner's home: the room whose thermometer had been dead for 45
days went from no usable fit, with the heater delay at its 12-hour limit and a
heater that was 3 % measured, to a day-ahead error well under that of assuming
no change and a heater 86 % measured with no delay. That was half of handover
item 4. Other rooms did not change. Whole home at the end of November with
both changes: model 321 kWh against 324 metered.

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
winter behind it. The sun was the first suspect; see "The sun" for what the
wall term did and did not fix. Those figures were repeated from the stored
history on 29 November 2026 and differ from the first ones above: the autumn
windows, where the home used almost no heating, are far over as well.

Still wrong after this on the owner's home: one room with an unusable fit (its
thermometer had stopped and a 12-hour heater delay was chosen; repaired by the
unmoving-reading rule the same day), one room whose electricity is still
underestimated, and two rooms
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

## Checked on 1 December 2026

Asked by the owner: how the model does now that the flat-battery room has a
second thermometer, and against the meters since heating went back to his
own control with SHS verifying (23 November, 19:17). Each room fitted only
on the history before 24 November and scored on 24 to 29 November, from an
export of that morning; the figures per room stay outside this repository.

- **The stopped stretch was still there.** 51 of the 58 days on which the
  room's thermometer showed one value were still that value in the stored
  history, and about 29 hours were formed with a wrong offset. See room
  sensor inputs, "Stuck means stuck", for the cause and the fix. The
  unmoving rule had been leaving those days out, so the room's fit hardly
  depended on them: putting the whole stopped stretch back changed its
  electricity since the switch by 4 % and its forecast by 0.01 °C.
- **Electricity since the switch.** Over the rooms whose heaters ran, the
  model was within 3 % of the meters in total, but the per-room errors add
  up to 16 % of the metered electricity. Four rooms were under on almost
  every day, by 11 to 25 %, the room with a heat pump among them: the
  late-autumn under-estimate of "Season changes". The day-ahead forecast beat
  "unchanged" in every room but one.
- **Two fits have broken down.** A bedroom whose fit has no loss to outdoors
  or to the room beside it: with its heater off it would settle at 0 °C, and
  full power would lift it 130 °C. It was a third over. And a room whose
  heater has run six hours in all, also settling at 0 °C, whose forecast is
  worse than "unchanged". No thermometer exchange was in the export for any
  room.
- **Days that could not be scored.** The newest day lacked seven hours of
  irradiance, and a heat pump's electricity was missing for 8 and 13 hours
  on two days.

**Again after the stuck rule was changed (1 December, afternoon).** The app
with "stuck means stuck" re-sent the history and the room is repaired: its
hours left out as unmoving went from 1,248 to 21, which are one stretch of 22
hours on 31 October that still holds the stopped value; that stretch ends
where Home Assistant's 30 days of raw states begin, and why it was not
rewritten is not known. Scored on 24 to 30 November:

- The repaired room's day-ahead forecast is unchanged (0.56 °C against 1.40
  for "unchanged"), but its electricity went from right (with the stopped
  stretch left out) to 11 % under, and on the 14-day check from 10 % to 23 %
  under. The new hours are September and October, mild weather with the heat
  pump heating, and they raise the learned lift per kWh and slow the cooling.
  The other room with a heat pump is 18 % under. Both point at the known
  approximation that a heat pump's heat per kWh does not depend on the
  outdoor temperature.
- Over the rooms whose heaters ran the model is 6 % under in total, with
  per-room errors adding up to 17 %. The bedroom with the broken-down fit is
  still a third over and the guest room a quarter under.

**Why that bedroom's fit has broken down (owner's question, 1 December).** It
is the thermometer exchange. The room's stored history is the present
thermometer's own history from the beginning, and until 10:00 local time on
9 November that thermometer was outdoors: the room "measured" −13 °C in
February and 2 to 10 °C through October. This is step 1 of the acceptance test
under "A moved or replaced thermometer" in room sensor inputs: the app's first
list for the room starts the present thermometer from the beginning, and
steps 2 and 3, giving the room its earlier thermometer until the move, have
not been done yet. Fitted on that history the room cools toward 0 °C with a
half-life of 135 hours, its heater would lift it 130 °C at full power, and the
fit explains 2 % of the hourly changes with a residual of 0.58 °C per hour,
three times other rooms'. Fitted on the 22 days since the move alone it is an
ordinary room: rest 19 °C, half-life 9 hours, 0.87 °C per kWh, 9 °C at full
power, day-ahead error 0.28 against 0.54, and 13 % under the meter over 24 to
30 November.

## Checked on rolling weeks (1 December 2026, late evening)

Asked by the owner: why the rooms with resistive heaters come out under the
meter in the latest week, judged on several held-out weeks and not on one,
with the evidence for each suspect shown before the model's shape is changed.
The suspects named: the recency weighting across the season change, the heater
delay, the unobserved loss, the sun terms and the down-weighting. The figures,
per room and in total, were reported to the owner and stay outside this
repository; this section records the method and what was decided.

**Method.** 54 weeks ending at local midnight. For each week every room is
fitted on all its hours before the week and scored on the week's seven days
exactly as the Model tab's check does: electricity on the days the heater ran,
and the day-ahead forecast against "unchanged". The rooms with resistive
heaters that heat regularly are also taken together, by season. Every variant
below was run over the same weeks.

**What was found.**

1. *There is no standing under-estimate.* Over the heating weeks the regularly
   heated resistive rooms are slightly over in total, not under. The latest
   week is inside the ordinary week-to-week spread, for the rooms together and
   for each room: the room furthest under that week was as far over the week
   before. A room's error in one week is not a property of the room.
2. *The sign follows the weather turning.* A week colder than the weeks before
   it comes out under and a milder one over. The latest week was the coldest
   of the autumn. This is the spring over-estimate of "Season changes" seen
   from the other side, and the review's "follows the house more than it
   explains it".
3. *None of the named suspects is the cause.* A shorter or longer half-life,
   every hour counted equally, no heater delay, no fixed term, no sun, no
   down-weighting, and fitting on sums of the hourly equations over 6 and 24
   hours were each scored. A longer memory removes the latest week's error and
   puts the whole autumn well over. Nothing else moves the latest week by
   more than a few points, and each part the review of 30 November kept still
   earns its place.
4. *The latest week was heated differently.* It followed the return of
   heating to the owner's own control: longer runs from deeper setbacks, at
   about the same daily mean temperatures. Hour by hour the model's miss has
   the signature of the review's item 3, larger with long runs: the room warms
   less than the model says in the first hour of a run, more in the second,
   cools faster for a few hours after the heater stops and a little slower
   through the night.

**Three shapes tested offline; none is kept.**

- *Surroundings that follow the weather slowly:* the unmeasured place takes a
  share of the outdoor temperature averaged over the last day. It removes
  about half of the spring over-estimate and improves the spring forecast; in
  winter, autumn and the latest week it changes little. It is the only variant
  that improves a season and harms none of the rooms taken together.
  **Decided and built the same night;** see "The surroundings follow the
  weather", which also corrects "harms none" room by room. It does not explain
  the latest week.
- *A second heat store* that follows the room's own temperature over hours to
  days. The fit gives it nothing in all but one room.
- *A quick part of the heater's effect* that fades when the heater stops. It
  improves the day-ahead forecast, but the fit gives it to two rooms only and
  the electricity gets worse in winter. It does not win on both scores.

**The three rooms singled out.**

- *The room furthest under.* Its weekly error over the year is about twice the
  other regularly heated rooms'. Across its weekly refits its heater figure
  and above all its return rate vary several-fold. What the electricity
  depends on is the ratio of the two, and this room's hours do not pin it
  down. Nothing tested narrows it.
- *The bathroom that was over.* Inside its ordinary spread. Its hours left out
  as unmoving are the known stop outside the heating season.
- *The barely heated room far over.* A few kWh on a few kWh. About half of it
  is the sparse-heating default: the hours this heater ran are mostly last
  winter's and have faded with the 45-day half-life, while the default's three
  hours have not, so the default holds the heater figure well below what its
  measured hours alone say. The rest is warmth the model cannot see, from the
  room beside it and from cooking, priced as electricity. Letting the default
  fade as the measured hours do was tried: it helps this room and one other
  and makes two other barely heated rooms far worse, because their measured
  heater figures are implausibly low (a neighbour's heat pump warms them while
  their own heater runs) and the default is what keeps them sensible. The
  default stays as it is.

**Decision.** Nothing in the model's shape or its fitting was changed by this
check itself; the first shape below was built afterwards on the owner's word. The latest week's under-estimate is one cold week under a new way of
heating, not a fault that one of the model's parts explains, and the changes
that would hide it cost more elsewhere.

## The surroundings follow the weather (owner, 1 December 2026, late)

Until now the place nobody measures (walls, floor, unmeasured spaces) had one
temperature all year: `constant + unobserved · (0 − T)`. That is what "What
the fixed term is" describes, and it is the spring over-estimate: the place
warms with the season and the model kept it at its winter temperature.

The owner asked whether the proposed repair was one more hardcoded number and
why the real outdoor temperature was not simply used. It is the real outdoor
temperature. The room's air meets this hour's; the walls meet the last day's.
His decision after that: "ok now i understand. 2% better is worth doing."

**As built.** One more term, `surroundings · T_day`, where `T_day` is the mean
of the measured outdoor temperature over the 24 hours up to and including the
hour (`dayMeanOutdoor`, `OUTDOOR_DAY_HOURS`). With the terms already there the
unmeasured place is at `(constant + surroundings · T_day) ÷ unobserved`: a
steady part and a part that follows the weather a day behind, each learned per
room, the coefficient never negative. A room whose surroundings are steady is
given none. The one fixed number is the 24 hours; averaging over 1 to 14 days
scored nearly alike, so nothing hangs on it.

- An hour whose last day outdoors is known for under three quarters is left
  out of the fit, as an hour of unknown irradiance is. The first 17 hours of a
  history are therefore not used.
- `surroundings_follow_outdoor: false` gives the model as it was, for
  comparing; `scripts/room-rest-evaluate.ts --steady-surroundings`.
- The check, the Model tab's figures and "keeping the present temperature
  today" all read the term through `hourlyGivenWarming`: the warming a room is
  given whatever its own temperature, the sun's and the surroundings'.
- Planner form: the term travels with the sun in the room's own warming
  series, in °C per hour; the fitted mean stands in where there is no
  forecast. A test steps the planner's `roomTransition` against the model to
  1e-9 with it. (Written here first as "the planner's own solar series";
  corrected on 2 December 2026: that series is one for the whole plan. See
  "Switching planning to this model".) Planning forms `T_day` over the plan
  from the measured day before it and the outdoor forecast.
- Model tab: one sentence in the first figure, "If it turns 1 °C colder
  outdoors and stays so, the room settles 0.44 °C lower" (the figure is the
  outdoor share and the surroundings' share of the return rate together),
  shown where the tab states where the room settles.

**Scored before it was kept,** the real code on the owner's export over the
same 54 rolling weeks as "Checked on rolling weeks"; the figures were reported
to him and stay outside this repository.

- The regularly heated resistive rooms together: the spring over-estimate
  falls by more than a third and the spring forecast improves; the winter
  forecast improves slightly; winter and autumn electricity are within a
  point or two; the latest week is a little less under.
- By room it is not a gain everywhere, and the earlier "harms none" was true
  of the rooms together only. Most rooms that heat regularly improve or do
  not move. One barely heated room's weekly electricity error in winter gets
  clearly worse, one heat-pump room is further under in spring, and the other
  heat-pump room's autumn forecast is slightly worse.
- On the synthetic rooms: a room whose unmeasured place follows the weather
  has that share recovered and its resting temperature placed better across
  the weather than with a steady place. In the room with heavy unmetered
  heat the fit gives the term a small share it does not have, which moves
  that room's resting temperature by 0.07 °C; its test's tolerance went from
  0.5 to 0.6 °C for that reason and says so.

**Connections between the unheated rooms** were completed in the app the same
night (owner). They change which rooms a model reads, so the affected rooms'
stored histories are reduced again when next viewed or exported, and the
check above has to be repeated on a new export before anything is concluded
about them. Not done here.

## Switching planning to this model (stage 3, approved 1 December 2026)

The owner approved the switch on 1 December, to be built in a new session,
with the performance requirements above ("Fast and efficient by
requirement"). The plan as agreed:

1. **Stored fits.** Each room's model is fitted on the website from its stored
   hourly history and stored. It is refitted when that history changes and
   at most daily otherwise. Planning reads the stored fit only.
2. **Planner form.** `plannerRoomModel` in `forecast.ts`, already tested to
   step exactly like the model. Each room's connected-room exchange becomes
   its own boundary temperature per quarter (`doorway_boundary_c` is the
   per-room boundary series the planner already accepts), and the sun becomes
   the room's own warming per quarter from the forecast irradiance.
3. **Connected rooms' temperatures over the plan.** The rule under "Planner
   use", approved in principle with its revision for days colder than the
   history: matched reference hours from the whole history with the present
   difference fading over 6 hours, or holding the present temperature where
   that forecast the room's own last 14 days better; colder than the history,
   continued along the room's own change with the cold, never warmer than the
   coldest reference, with a note. Precomputed as above.
4. **Taken out of planning:** the old learner's heating bands, doorway and
   connected-exchange models and appliance heat.
5. **Heat pump rooms** use the model as it is, with its known under-estimate
   in cold weather ([heat pumps in the room model](room-heat-pump-model.md)).
   Heating is in Verification, so it changes what the plan says, not what
   runs.
6. **Checks:** the planner contracts, the CPU check, the generated fixture and
   the bench as `AGENTS.md` requires, and a replan on the test site.

### Go-ahead and what is being built (owner, 1 December 2026, 23:18 and 23:36)

"I'm ready to switch over to the new models and have them run with the
planner." This replaces "accuracy comes before stage 3" of the same evening:
stage 3 is built now. And, with a picture of the earlier learner's section of
the Model tab (measured runs by outdoor temperature, net rise and cooling per
run, measurement notes, the planner's model parameters, the saved check of
sensor reporting, the link to the temperature history): "remove all of this
old stuff too."

Recorded before the build, so that a lost session loses nothing:

- **One stored fit per room** (`energy_room_rest_models`): the model, a
  reference table for each connected room it reads, and when it was fitted.
  The Model tab stores the fit it shows, so what is shown is what planning
  reads.
- **Kept current without a view.** A capture that finds a room's history not
  checked for three hours wakes `energy-room-rest-refit`, which takes one room
  per request: it brings the stored hours up to date and refits the room when
  it has no fit, when its fit is a day old (*superseded on 14 December 2026:
  20 hours old, see "As built"*), or when hours older than yesterday changed.
  Planning never waits for it.
- **A connected room's reference table is made with the room that reads it,**
  from the connected room's temperatures already in that room's stored hours.
  A room with no heater therefore needs no stored history of its own.
- **Planning** reads the stored fits in one statement, the connected rooms'
  latest readings in one more, and builds for each room and quarter the
  temperature it exchanges heat with and the warming it is given (the sun on
  its walls from the forecast irradiance, and the surroundings' share of the
  last day's outdoor temperature from the measured day and the forecast).
- **The warming travels in the room's own series, not the plan's solar
  series.** "As built" above said the term travels in the planner's solar
  series; that series is one for the whole plan (irradiance in W/m²), so a
  room's own warming in °C per hour cannot be put there. The planner already
  accepts a per-room warming series (`passive_heat_c_per_h`, until now the
  earlier learner's appliance heat), and that is what carries it. The planner
  form has no solar term of its own.
- **A room without a stored fit, or whose connected room has no temperature
  at all,** is planned on its measured electricity with a note naming it.
- **Removed:** the earlier learner's section of the Model tab, its request
  and its tests. Its database tables and functions go with the learner itself
  (stage 5).

### As built (2 December 2026)

**Stored fit.** `energy_room_rest_models`, one row per room: the model, a
reference table for each connected room the model gives a share, the newest
hour behind the fit and when it was made. `fitRoomRestHistory` (`view.ts`) is
the one path from stored hours to a model; the Model tab's view and the stored
fit are both made from it, and a test requires them to be equal. The view
stores the fit it shows, so opening a room's Model tab after a correction puts
the corrected model in the next plan.

**Kept current** (`stored.ts`, `energy-room-rest-refit`). A room is due when
its stored hours have not been checked for three hours. A planning capture
that finds one due wakes the function and does not wait. One room per
request, one room of a home at a time, each request with its own CPU
allowance:

- It brings the room's stored hours up to date through the archive's own
  sync, which lists what changed through an index and reads only those days.
- A request that had to read more than ten days does not also fit; the room
  stays due and the next request takes it again. A history that is not
  getting shorter, or a failure, leaves the room alone for 30 minutes.
- It fits when the room has no fit, when its fit is 20 hours old
  (`ROOM_REST_REFIT_HOURS`), or when a day older than yesterday was read again
  (a correction). Otherwise it only records that the room was checked.
  *Until 14 December 2026 the age was 24 hours, and a home planned once a day
  missed it:* a refit ends a minute or more after the capture that woke it, so
  at the next day's capture, at the same time of day, every fit was a few
  minutes short of 24 hours, every room was reported current, and nothing was
  refitted until some later capture happened to come. Owner, 14 December
  2026: "about 20 hours". With 20, a capture at the same time each day always
  finds yesterday's fit due, whatever the minutes; a home planned more often
  refits a little more often than daily, at most once per 20 hours per room.
  The three-hour check (`private.energy_room_rest_due`) is unchanged and has
  no fit age in it: the age is decided in `refreshStoredRoomRest` only.
- A room planning has not asked for in two days is no longer refreshed.

**Planning** (`capture.ts`, `planning.ts`, `room-model-capture.ts`). Three
reads at capture, none of them of history: the home's stored fits with the
rooms' names and the home's coordinates (`capture_energy_room_rest_models`,
one statement), each connected room's latest reading (one indexed row per
connection), and the last day's heater and outdoor quarters that capture read
before. Then, without fitting or searching:

- `plannerRoomModel` gives the planner the stored coefficients unchanged.
- The temperature the room exchanges heat with, per quarter, from each
  connected room's forecast (`forecastConnectedRoom`) in the model's own
  proportions (`doorway_boundary_c`).
- The warming the room is given, per quarter: the sun on its walls from the
  forecast irradiance and the home's coordinates, and its surroundings' share
  of the mean outdoor temperature over the day up to that quarter, from the
  measured day and the forecast (`passive_heat_c_per_h`).
- The room's temperature at the capture instant, carried from its latest
  reading with the same model and the measured heater electricity.

A test plans a synthetic room this way and requires the plan's temperatures to
equal the model stepped with the planned power, to 1e-6 °C.

**What planning does when something is missing.** Each is a note naming the
room; none takes a device out of the plan.

| Missing | Planned from |
|---|---|
| The room has no stored fit yet, or its history is too short | Its measured electricity, with its comfort instructions |
| The stored fits cannot be read | Every room's measured electricity; one note for the home |
| A connected room has no reading now | Its reference temperatures alone |
| Nothing at all is known about a connected room the model reads | The room's measured electricity; the note names both rooms |
| The forecast is colder than a connected room's history | Its reference continued along its change with the cold; the note names both rooms and the coldest outdoor temperature in that history |
| The home's fit of how the house cools, or any outdoor temperature (since 15 December 2026) | A connected room in Off mode stays at its present reading, as before that fit existed; one note for the home names those rooms |
| The irradiance forecast or the home's coordinates | The room's mean warming from the sun over its history |
| Most of the last day's outdoor temperature | The room's mean warming from its surroundings |

**Taken out of planning:** the old learner's room models, heating bands,
doorway and connected-exchange models and appliance heat, and the connected
network handed to the durable observation stage. Ingest no longer asks the
switched-off learner to fit rooms. The earlier capture is kept only as a test
fixture (`tests/superseded-room-capture.fixture.ts`) for the connected-network
stages' own checks, until those stages are removed with the learner (stage 5).
The heat pump's electrical draw across outdoor temperatures is device
learning, not room learning, and is unchanged.

**The boundary is tested.** Ingest and the capture cannot reach the modules
that read a room's history or fit it (`archive`, `stored`, `read`, `view`,
`evidence`, and since 15 December 2026 `house-fit`, which makes the home's
own fit): `tests/planner-component-boundaries.test.ts`.

**Measured** on synthetic rooms by `deno task test:planner-handler-cpu`, the
median of three cold processes on the development machine of the day, and
scaled to the check's baseline machine:

| Work | CPU measured | Baseline CPU | Size |
|---|---|---|---|
| One room's whole refit: 400 days of hours, three connected rooms, the sun; choosing the connected rooms, the fit, three reference tables | 342 ms | 252 ms | 9 kB stored |
| One plan's admission: 13 rooms' stored fits parsed, 43 connected-room forecasts and 72 hours of forcing per room, the admission request serialised | 83 ms | 61 ms | 99 kB read, 343 kB admitted |

Both samples are new in that check and are held to its 1,000 ms preparation
budget (`tests/room-rest-cpu.fixture.ts`); the whole check passed with them.
(Since 13 December 2026 the refit sample is a heavier room, with doors and
connected heaters to try: see "A refit that runs out of CPU".) Hosted CPU,
the pages read per refit and the figures on the owner's home are to be read
from the `[ROOM-REST-REFIT]` log lines after the first deployment; they are
not measured yet.

**Limits, for the owner to know.**

- A correction reaches planning within about three hours without a view, and
  at once when the room's Model tab is opened.
- The reference table for a connected room is stored with each room that
  reads it, so a connected room read by three rooms is stored three times
  (about 2.5 kB each). It keeps a room's fit self-contained.
- Heat pump rooms are planned with the model as it is, with its known
  under-estimate in cold weather. Heating is in Verification.
- Not run here: the end-to-end plan on the test site, the bench score and the
  hosted CPU. See the handover.

## The superseded room learner is switched off (1 December 2026)

Owner, 1 December: "Switch the old learner off in dev for all houses. I want
to completely switch to the new models on the dev branch. Then we can make
the thermometer change."

Built (`20261201160000_switch_off_room_learner.sql`): no room fit is queued,
claimed or continued for any home. Every way of queueing one (a capture's
request, a stale refit, a changed thermometer or room assignment) sets a job
pending, and a trigger on the job table turns that into a finished job with
"The room learner is switched off", so the dispatcher and the claims never see
it. Fits that were running are fenced and their admission tickets released.
Pool and device learning share the table and are untouched. To switch it on
again, drop the trigger.

What it means now:

- Until 2 December 2026 planning kept the last room models the old learner
  published, frozen. Since then planning reads the room resting-temperature
  model and nothing of the old learner's ("Switching planning to this model").
- The thermometer exchange in the bedroom (room sensor inputs, "Acceptance
  test") can be entered now: it no longer wakes a refit of every room.
- The migration runs wherever `dev` is promoted, so promoting it to `main`
  switches the old learner off on production as well.

## Connected rooms in Off mode (owner, 13 December 2026)

**What happened.** In a home on vacation, with every room in Off mode, the
plan projected unheated rooms to warm by several degrees over three days while
the measured rooms cooled about 1 °C a day. Two things in the forcing a plan
is given (`roomRestPlanForcing`) assumed a heated house:

1. A connected room's temperature came from its reference table, the room as
   it was at that hour and outdoor temperature, with its present difference
   fading by half every 6 hours. The table is of a heated house, so a cold
   connected room was back near its heated temperature within a day. Rooms
   exchange far more with their connected rooms than with outdoors, so each
   was pulled warm.
2. A connected room's heater was taken to run as it usually runs at that hour
   and outdoor temperature, although the plan had it off.

**As built (option (a), approved by the owner).** `captureRoomPlanningState`
already resolves every room's mode per quarter for its targets. From the same
resolution it gives `roomRestPlanForcing` one row of flags per connected room:
the quarters in which that room is in Off mode. Those are every quarter inside
a vacation for every room of the home, a connected room without a controlled
heater included, and every quarter in which a planned connected room's own
mode is Off. In a flagged quarter:

- the connected room is taken at its present reading, or at its ordinary
  forecast where that is colder: never warmer than it is now
  (`forecastConnectedRoom`, its `off` argument).
  *Superseded on 15 December 2026:* that figure is now where the room starts
  and the most it is ever taken at. Through each Off stretch it cools from
  there along the house's cooling curve; see "The house as a whole". Where the
  home has no such curve, this is still exactly what is done;
- a connected room's heater gives nothing (`roomRestPlanForcing` multiplies
  its drive by zero there). A heater the plan does run in such a quarter is
  not counted, which cannot overstate the planned room's warmth.
  *Superseded on 14 December 2026:* the heater now counts for what its own
  room needs to hold its own minimum; see "A connected heater in Off mode
  counts for what holds its own room" below. The zero remains what a heater
  falls back to when that cannot be worked out;
- the note that a forecast is colder than a connected room's history
  (`room_connected_colder`) is raised only by quarters that are read from the
  reference, so it is not said of a room that was held throughout;
- a connected room with no present reading is forecast from its reference as
  before, and the plan carries `room_connected_off_unread`, naming the planned
  room and the connected one. Nothing is left out.

Without flags, or with none set, the forcing is the same numbers as before; a
test compares them exactly. The flags are boolean arrays the capture already
has, so planning reads nothing new and the cost is one comparison per
connected room and quarter. Nothing is fitted or stored: the Model tab's check
and the fit do not pass flags and are unchanged.

**What this leaves approximate.** A held connected room does not cool over the
plan, although an unheated one does (*superseded on 15 December 2026: it now
cools along the house's curve, "The house as a whole"*); a room in Off mode that the plan heats up
to its Off target is taken at its present, colder, reading; and the fading
difference restarts from the reference in the first quarter after the Off
stretch. Each new plan starts again from the present readings.

**Recorded follow-up, not built (option (b)).** *Superseded on 14 December
2026: the owner rejected planning the rooms together; see the decision below.
Kept as the record of what was considered.* Plan the rooms together, so
that a connected room's temperature over the plan is that room's own
projection and its heater counts exactly in the quarters the plan runs it.
That removes all three approximations above. The concern is CPU: the planner
has 2 seconds per request
([planning within Supabase CPU limits](supabase-planning-stages.md)), each
room is searched on its own today, and a joint or iterated solution multiplies
that work by the number of passes. It needs its own design and bench runs
before it is proposed.

### The diagnosis of 13 December, corrected

The first account of the vacation plans blamed the connected rooms'
reference tables. Checked afterwards on the home it was reported from, two
things were different:

- Every stored connected-room reference there was already of the method
  "hold". A held room is returned at its present reading before the Off flags
  are read (`forecastConnectedRoom`), so holding a connected room in Off mode
  at the colder of its reading and its forecast changed nothing in that home.
  It still matters for a home whose connected rooms are forecast from their
  reference, and is left as built.
  *Superseded on 15 December 2026:* the method no longer decides this. A held
  room in Off mode is read after the Off flags and cools along the house's
  curve like any other; see "The house as a whole".
- The production fits had stopped at 2 December. Daylight hours without
  sunlight were dropped from the stored days ("Sunlight in the stored days",
  fixed the same day in commit 1e00b52), so no later hour could be fitted, and the rooms' fitted
  constant warmth was that of a heated house: it had not seen the vacation
  week. That, and the connected heaters taken to run as usual, is what
  projected unheated rooms warm. The refits since then read the cold week.

### A connected heater in Off mode counts for what holds its own room (owner, 14 December 2026)

**What the zero cost.** With a connected heater's drive at zero in every Off
quarter, a room warmed mostly by the heat pump in the room next to it was
planned as if that heat pump never ran, although the same plan runs it to
hold its own room at its Off temperature. The room's own resistive heater
was then planned for all of its floor, at several times the electricity the
heat pump needs for the same warmth.

**Decision (owner, 14 December 2026).** In the quarters in which a connected
heater's room is in Off mode or inside a vacation, that heater counts for the
share its own room needs to hold its own minimum, worked out from that room's
own stored fit and its own targets, one room at a time. This replaces the
zero of 13 December. Planning the whole house together (option (b) above) is
not the direction: the owner rejected a joint simulation as too risky to the
planner that works. The rooms are still planned one after another; nothing is
iterated and the room search is unchanged.

**As built** (`planning.ts`, `roomRestHeaterHolding`;
`room-model-capture.ts`). One fixed pass after every room's forcing has been
built as before:

1. For each planned room whose heater another room's model uses, the capture
   works out what its heater needs over the plan to keep the room at its own
   target for each quarter (in Off mode its Off temperature, or its dew point
   protection figure). It starts from the room's present reading and uses the
   room's own stored fit with the forcing already built for it: its connected
   rooms as they are forecast or held, the weather, and no warmth from a
   connected heater whose room is itself in Off mode. Each quarter is the
   model's exact step (`stepRoomRest`): while the room is above its target
   and stays there with the heater off, nothing; otherwise the power that
   ends the quarter at the target.
2. *Never more than holding.* A room below its target runs its heater flat
   out until it is there. That surge is not counted: a quarter counts for the
   lesser of what the step needs and the continuous power that holds the
   target in that quarter's conditions (`holdingPowerKw`), and never for more
   than the heater's rated power, nor for anything in a quarter in which the
   room may not be heated (the summer lockout). The delay of a floor slab is
   left out of this figure: holding is a steady quantity.
3. That power is the connected heater's input to the room next to it in the
   quarters its own room is in Off mode: for a heater counted while it runs,
   the power as a share of its rated power, between 0 and 1; for a heater
   counted per kWh, the power itself. A heat pump that holds its room at part
   load runs for longer than that share, so the share understates it. The
   rated power is stated by the room's devices and by its fit; where they
   differ the heater gives no more than the smaller and its share is of the
   larger.
4. Outside those quarters nothing changes: the heater runs as it usually
   does, number for number. A test compares the two exactly.

**When it cannot be worked out.** The heater's room has no stored fit, is not
planned from it in this plan, has no present reading, has no target, or its
figures do not give a number: the heater counts for nothing in those
quarters, as on 13 December. The room next to it is still planned, and the
plan carries a warning naming both rooms (`room_connected_heater_off_unknown`).
The code is not in the routine list of `planner/planning-warnings.ts`, so it
shows as a warning and no planner artifact changes.

**Since 16 December 2026** the share is what is counted only until the
heater's own room has been planned: its plan then takes the share's place (next
section). What follows describes the share itself.

**Why it cannot overstate.** The share is what the heater's own room needs
with no help from this plan's other decisions. If the plan heats that room
more (to warm it up, or because electricity is cheap), the neighbour gets
more warmth than counted; it is never counted on for more than holding
needs. A neighbour that is credited too little has its own heater planned
for the rest, as before.

**What this leaves approximate.** The heater's room is taken to be held at
its target, not at whatever the plan decides for it; the connected rooms'
temperatures are still held or forecast as above; and a room that is itself
warmed by a third room's heater in Off mode has its own need worked out
without that warmth, so its share is, if anything, too large by that amount.
That last case is the one direction in which the figure can exceed what the
plan does; it is bounded by the holding power and the rated power, and is
recorded here for the owner.

**Cost.** Closed form: two steps of the room's equation per quarter for each
room whose heater another room uses. Nothing is read, fitted or stored.

### A room's planned heat is passed on to the next room (owner, 16 December 2026)

**What the holding share cost.** The share above credits the room next to a
heat pump only with what holds the heat pump's own room, spread evenly over
the time. The plan then runs the heat pump in runs of its own, for more than
that share, and the room beside it was still planned with its own resistive
heater for warmth the plan had already bought.

**Decision (owner, 16 December 2026).** "If one room is planned at a time and
the rooms need to share the planned heat, then the rooms with the most
efficient heaters and share the most heat to other rooms should be planned
first." The rooms whose heaters warm other rooms are planned first, and their
planned running and planned temperature are passed on to the rooms they warm.
This is still not the joint simulation rejected on 14 December: one pass, no
room is planned twice, nothing is iterated.

**As built** (`room-shared-heat.ts`).

1. *Order* (`sharingOrder`, at capture). A room comes after every room whose
   heater warms it. Among the rooms that are ready, the one whose heater gives
   other rooms the most warmth per kWh goes first: the learned °C per kWh, or
   the learned °C per running hour over the rated power, summed over the rooms
   it warms. Rooms that share nothing keep the order they had. Where rooms
   warm each other, the one that shares most goes first and is itself planned
   with what the capture counted.
2. *What is passed on* (`withPlannedNeighbours`, when the warmed room is
   planned). The capture keeps, for each connected heater, what it counted for
   it and the temperature it took its room to have. Both give way to the plan
   just made: the learned warming times the planned running, and the planned
   mean temperature of each quarter. The sun, the weather and every other
   connected room stay as captured.
3. *Running.* A heater learned as warming the room while it runs counts for
   the whole of each quarter it is planned to run; a quarter in which a run
   starts or ends counts for its share of the run's highest draw. A heater
   learned per kWh gives its planned energy.

It applies in every mode and to every home: a heater's planned running is a
better figure than how it usually runs as well as than its holding share.

**When there is nothing to pass on.** The connected room is planned on its
measured electricity, has no temperature for some quarter, is planned later
(rooms that warm each other), or its figures are not numbers: the room is
planned exactly as the capture counted it. It is never left out for this and
nothing throws.

**What can overstate it.** The plan now counts on its own runs. If a heat pump
does not run as planned, the room beside it is short of that warmth until the
next plan, which starts from measured temperatures. The learned warming per
running hour is a mean over all its runs, at part load too.

**What was checked.** On one home's measured aircon runs, counting the actual
running gave a clearly better forecast for one of the two rooms concerned than
the holding share; for the other the result depended on the history learned
from. That is evidence from one home and a few days.

**Not part of it.** No heater is chosen because it is cheaper: a heat pump is
not run longer to spare its neighbour's heater. That is a separate change and
needs the owner's decision.

**Cost.** Arithmetic once per quarter for each such heater, in the request
that plans the room. The snapshot grows by two series per such heater.

## The house as a whole (owner, 15 December 2026)

Approved by the owner on 15 December 2026 as "Step 1, the whole-house cooling
curve". It is on the planning side. The rooms' own models are unchanged: the
same equation, the same fits, the same fixed term. Shifting a room's fixed
surroundings with the house ("Step 2") is not part of it and is being
researched separately.

**What happened.** A home on vacation has every room in Off mode. In Off
quarters a plan took each connected room at its present reading for all 72
hours ("Connected rooms in Off mode"). On 15 December a plan was captured
while a heat pump had briefly warmed a connected room, a room with no heater
of its own that most of the home's other rooms read, to a peak several
degrees above where it settles between runs. That peak was carried through
the whole plan: unheated rooms were projected to warm over three days, no
heating was planned, and the measured rooms cooled. No room was in danger,
because the app holds each room's minimum from its own thermometer; the plan
was wrong, not the house cold. The figures stay outside this repository.

**Decision.** Learn once a day how the house as a whole cools, and in the
quarters in which a connected room is in Off mode, or inside a vacation, take
that room to relax from its present reading along the house's cooling curve,
as if nothing heated it, instead of keeping it flat. It is never taken warmer
than the plan took it before for the same quarter. That applies to a
connected room of either method, "hold" included. In every quarter outside
Off mode and vacation the forcing is number for number what it was, and a
test compares them exactly. The room search, the heater-share rule and the
solver do not change, and the rooms are still planned one by one: this is not
the joint simulation the owner rejected on 14 December.

### The fit

`house-fit.ts`. One fit per home, of the room model's own equation and solver
(`fitRoomRest`) with no connected rooms:

    dT/dt = constant + outdoor · (T_outdoor − T) + unobserved · (0 °C − T)
          + surroundings · T_day + heater · S

`T` is the mean of the home's room thermometers and `S` all its metered room
heating. The fit knows nothing of vacation or Off mode: it is given what was
measured, like a room's.

- *The mean* (`houseHourlySeries`). Every room with a thermometer counts once,
  whether it has stored days of its own or is only stored as another room's
  connected room. Readings that do not move for half a day are left out and
  gaps of up to three hours are bridged, as for a room's fit. A room is part
  of the mean when it has a reading in 80 % of the hours, the share a
  connected room needs to be part of a room's model. A thermometer that drops
  out must not move the mean by being absent, so each room counts by its
  difference from the mean of all of them in the newest hour every one had a
  reading; an hour with under half of the rooms is unknown.
- *The heating.* The sum of the electricity each room's own meter recorded as
  heating, a heat pump whose direction was not recorded counted as it is in
  its own room's fit. An hour is unknown when it is unknown for any room that
  has a meter: unknown electricity is not zero.
- *The window.* The last 120 stored days (`HOUSE_REST_DAYS`), recent hours
  counting for more by the rooms' own 45-day half-life. An hour older than
  that counts for under a sixth of a new one, and the read stays the same
  size however long the history grows.
- *The sun* is not a term of its own, so its mean warming is in the constant.
  The curve a plan follows is for an unheated house in ordinary daylight.
- *No fit.* A history with fewer usable hours than the equation has numbers,
  or one that shows no return to anywhere, stores no model. A plan then does
  exactly what it did before the curve existed.

### Each room's own curve

Found while backtesting, before anything was deployed. A connected room that
is kept warm by something other than metered room heating does not follow the
house. On the owner's home one such room, with no heater of its own, stayed
where it was throughout the vacation; the plain house curve took it far
down in three days, and the one room that reads it was then planned
colder than it was and would have been heated for nothing. Any rule for that
has to be the same for every room and every home (owner principle 1), and
must not be a choice between "hold" and "curve" made on recent heated weeks:
in a heated house holding looks best for every room, including those that do
cool when the heating stops.

**As built.** In the same piece of work the same equation is fitted once more
for each room's thermometer alone, against the outdoors and the same metered
heating (`room_curves` in the stored fit). From it a plan takes two bounds on
the house's curve for that room (`roomCoolingAhead`, `house.ts`), with no
threshold:

- *No faster than the room itself.* The room closes its gap at the house's
  pace, or at its own where that is slower. A room that has never been seen
  to change quickly is not taken to cool quickly.
- *No further than the room itself,* for a room with no metered heater of its
  own: it cools towards the warmer of where the house settles and where the
  room settles by itself with no room heating. A room kept warm by something
  that is not metered settles, by its own history, near where that keeps it.

A room with a metered heater of its own is given the first bound only. Its
history is of a thermostat holding it, which says where the thermostat was
set and nothing of where the room settles unheated; and its heater is the
one thing that is known to stop in Off mode.

So every connected room is taken somewhere between the house's curve and
where it was taken before the curve existed, never outside them. A room with
no curve of its own cools as the house does.

**What was tried and not built.** Measured on the owner's home on the
vacation days, each as a three-day forecast of the connected rooms themselves
from fits made before the vacation; the figures stay outside this
repository.

- *Each room's own curve alone* (its own pace and its own resting
  temperature): right for the room that keeps its temperature, and badly cold
  for several rooms with heaters of their own, whose fit against the house's
  total heating put far too much of their warmth down to heating.
- *The room with the house's mean as its one connected room:* good for some
  rooms and worse than holding for others; in a heated house the fit gives
  the house little or no share for a room that is warmed some other way.
- *A share of the house's curve from how far the room's day-to-day changes
  follow the house's:* it separates the rooms once a week of unheated days is
  in the history, and not before. This is the trap named above.
- *The room's own pace alone:* best on that home, but a synthetic room held
  steady by an unmetered thermostat showed why it is not enough. Its
  thermometer's small noise makes it look quick, so its pace bounds nothing;
  what keeps it is that it settles where the thermostat holds it. That is why
  the second bound exists.

**What this leaves approximate, for the owner to know.**

- It does not separate the rooms cleanly. On the owner's home the room that
  kept its temperature is still taken to drift down a little over three
  days, where holding it was closer. The room
  that reads it is forecast about as well as before the change, not better.
- A room with no metered heater that follows the house a little less than
  the others is taken to cool a little less far than the plain curve would
  take it. On the owner's home that made one such room slightly worse than
  the plain curve and still better than holding.
- A connected room with a heater of its own is in fact held at its own Off
  minimum by the app. The approved version assumes no heating, so such a room
  is taken below its minimum late in a plan. See "Open, for the owner".

### Its use in planning

`connected.ts` (`forecastConnectedRoom`, its `cooling` argument), `house.ts`,
`planning.ts`, `room-model-capture.ts`.

- The capture reads the home's stored fit in the statement that reads the
  rooms' fits (`capture_energy_room_rest_models`, one more row by primary
  key). It fits nothing and reads no history.
- From the fit and the plan's outdoor forecast it works out once where the
  house settles in each quarter (`houseCoolingAhead`), and for each connected
  room the two bounds above.
- In `forecastConnectedRoom`, a quarter in which the room is in Off mode is
  first given exactly what it was given before: the present reading, or the
  reference where that is colder. That figure is where the first quarter of
  an Off stretch starts. Through the stretch the room closes its gap to the
  resting temperature at its pace, quarter by quarter (the exact step of the
  equation), and each quarter is the lesser of that and the figure it was
  given before. It can therefore never be warmer than before, and a room
  already colder than where the house settles is not warmed.
- A held room is read after the Off flags now, so "hold" is no longer a way
  round them.
- Each Off stretch starts again from what the room is taken at in its first
  quarter. A room in Off mode by its own routine for some hours a day is not
  taken to have been cooling since the plan was made.
- The first quarter after an Off stretch is exactly what it was before: the
  room's ordinary forecast (its reference with the fading difference, or its
  present reading when it is held). The room is taken back there in one step.
  This is the approximation "Connected rooms in Off mode" already records,
  and it is larger now that the room has been taken colder inside the stretch.
- A connected heater's share while its own room is in Off mode ("A connected
  heater in Off mode counts for what holds its own room") is worked out as
  before, from the forcing that now holds the cooled connected rooms.

**When it cannot be worked out.** No stored fit for the home, one that is not
a sound set of numbers (`readStoredHouseRest`: every rate a number and not
negative, a return above zero), or no outdoor temperature at all: the
connected room stays at its present reading through its Off quarters, exactly
as before, and the plan carries one note for the home that names the rooms
kept (`room_connected_off_held`). A connected room with no present reading is
forecast from its reference as before, with the note it already had
(`room_connected_off_unread`). A quarter with no outdoor forecast takes the
nearest one before it. Nothing throws, and no room or device is left out.
The check on the stored fit is only that it is numbers a curve can be made
of; no bound on how fast or how far a house may cool was added.

The new note's code is not in the routine list of
`planner/planning-warnings.ts`, which is part of the planner artifact's
sources, so it shows as a warning. It appears for a home's first day, until
its first fit is stored, and for a home whose history gives no fit.

### What the UI shows

A part "The house as a whole" of the Model tab, one line with the cooling rate
until it is opened (`HouseRestModel.tsx`), from the stored fit (`view: "house"` of
`energy-room-diagnostics`: one row by primary key, nothing fitted). Three
boxes, rounded as the room's are:

1. **With no heating:** "Cools 0.2 °C per hour", then "House 18 °C, outdoors
   4 °C. Levels off at 9 °C."
2. **After three days with no heating:** "11 °C", then "14 °C after one day,
   at 4 °C outdoors."
3. **Keeping 18 °C at 4 °C outdoors:** "32 kWh per day", "All metered room
   heating together." Left out for a home with no metered room heating.

Then how many rooms the mean is of and since when, and what a plan does with
it. Rooms that a plan takes to stay at least 2 °C above the house three days
into an unheated spell are named ("keeping their temperature better than the
house"); the 2 °C is for that list only. A home with no fit yet is told that
it is learned once a day and what a plan does until then. Swedish and
English.

### Performance

- **Its own piece of work.** `energy-room-rest-refit` takes one room per
  request. When a request finds no room left to take, that request makes the
  home's fit if it is due (`refreshStoredHouseRest`); it has fitted no room,
  so the house never shares a heavy room's CPU. After a home's last room one
  more request is asked for, which is the one that finds none.
- **Once a day.** Due when the home has no fit or its fit is 20 hours old,
  the rooms' own age (`ROOM_REST_REFIT_HOURS`, passed to
  `claim_energy_home_rest_refit`). The claim shares the rooms' advisory lock
  and is not handed out while a room of the home is claimed. It records the
  attempt as a room's claim does: a request that never comes back is not
  repeated for 30 minutes, and never holds up a room.
- **The read, for a cold cache.** The last 120 days of each room's
  `energy_room_rest_days`, one room per statement by primary key range, one
  after another: 121 rows per room, five of the row's arrays. Raw
  observations are never read.
- **Stored:** `energy_home_rest_models`, one row per home (migration
  `20261215233000_house_rest_model.sql`), with the row-level security and
  grants of `energy_room_rest_models`.

Measured on a SYNTHETIC home of fifteen rooms (twelve with stored days, each
naming two connected rooms) by `deno task test:planner-handler-cpu`, a cold
process with its input parsed (`tests/house-rest-cpu.fixture.ts`):

| Work | CPU measured | Baseline CPU | Size |
|---|---|---|---|
| A home's fit: 121 stored days of each room parsed, the mean and its fit, and each of fifteen rooms' own curves | 222 ms | 115 ms | 1.3 MB read, 1.5 kB stored |

It is held to the check's 1,000 ms preparation budget. The same run measured
one room's refit at 515 baseline ms and one plan's admission from thirteen
stored fits at 72 baseline ms; admission now also reads the home's fit and
makes each connected room's curve only for rooms in Off mode. On that
machine, at about half the baseline's speed, the check's `connected-stiff`
stage of the superseded learner exceeded its budget by a few milliseconds
with and without this change; nothing here touches that stage.

Hosted CPU and the pages read are to be taken from the `[ROOM-REST-REFIT]`
log line with `house: true` after the first deployment.

### Open, for the owner

1. **Stop at the room's own Off minimum?** A connected room with a heater the
   app controls does not cool below its own minimum. The curve could stop
   there for such a room. The approved version assumes no heating. What the
   alternative would change, measured on the owner's home, was reported to
   him; it is not built.
2. **The note for a home with no fit** shows as a warning until the planner
   artifact is next rebuilt with its code in the routine list, if the owner
   wants it routine.
3. **The first quarter after an Off stretch** steps back to the ordinary
   forecast, as above.

## The all-rooms model, on trial (owner, 15 December 2026)

The owner approved showing a second model beside each room's own, with plans
unchanged. It answers owner principle 3: unattributed heating is a question to
answer, not a number to accept.

It is the same equation, solver, history, recency weights, sun and heater as
the room's own model, with two differences that are the same for every room
and home (`all-rooms.ts`):

- **Every measured room is a candidate**, not only those connected by a
  doorway, because heat also passes walls and floors. Rates stay at zero or
  above, so a room that explains nothing gets nothing. A room is a candidate
  when its thermometer has a reading in 95 % of the hours, both of the whole
  history and of the days the model is judged on.
- **No place that nothing measures** (`fixed_sink: false`). Warmth that is left
  is a steady figure, shown as "Unexplained".

A heater in another room is given to it only where the room's own model was
given that heater. Humidity doors are not used. It knows nothing about vacation
mode or any other mode (owner principles).

**Fair comparison.** Both models are kept from the last 14 days, forecast the
same 24-hour periods from the same readings with the measured temperatures of
the other rooms, and are scored on the hours both forecast. The history the
trial reads ends at the hour where the room's own check ends.

**What has been found so far.** On one home, with the day-ahead check at the
end of four different periods, the trial was clearly better in the days of a
long unheated cold spell and about level in the heated weeks before it. It was
not better in every room. It needs the whole stored history; on the
last 120 days alone it was worse. That is evidence from one home and one cold
spell, and not enough to plan with. The decision waits until heating has
resumed after the vacation and the two have been compared in normal winter
weeks.

**What it does not show.** The check gives the model the other rooms' measured
temperatures. A plan would have to forecast every room together, which is a
larger change than this and is not built.

**Limits.** `view: "all-rooms"` of `energy-room-diagnostics`, with the hour the
check ends. It authorises the caller as the room's own view does, reads the
stored days of each room by primary key, one room per statement, never raw
readings, and writes nothing. The browser asks for it once the room's own view
is complete, so it costs one request per room viewed and nothing when nobody
looks. Planning and ingest must not import it
(`tests/planner-component-boundaries.test.ts`).

## Sunlight in the stored days (13 December 2026)

**What happened.** The stored days take their irradiance from the native
observations they are reduced from (`roomRestRow`, `solar_w_per_m2`). Only the
superseded room learner ever filled that column, from the irradiance
provider's analysis (`repairNativeRoomSolar`, `repair_energy_heating_irradiance`).
When it was switched off on 1 December 2026, every observation from about
11:00 UTC that day on, and every observation re-sent after a thermometer
change, was stored without sunlight. The fit leaves out an hour of unknown
sunlight when the sun is modelled, so from then on every room with a sun term
learned nothing new: on 12 December almost every fit on the owner's house
still ended on 1 December, and none had seen the days of vacation mode that
began on 6 December, with the heat off and the rooms cooling freely.
The Model tab's check ends a forecast at the same unknown hours, so it could
not show it either. One bedroom had no sun term at all: its days had been
re-sent after its thermometer change, without sunlight, so less than 80 % of
its hours had any.

**Owner, 13 December 2026:** make sure that bedroom has a sunlight term, fix it
so that the fit is not throwing away the data, and replay the vacation data.

**What was built.**

- *Irradiance belongs to the home, and the archive fills it itself*
  (`sunlight.ts`, `fillRoomRestSunlight`, called at the end of every
  `syncRoomRestArchive`). After a sync, the room's stored days are read for
  their sunlight only, and every completed hour without it is asked of the
  same provider the learner used: hours of the last 21 days from the forecast
  cache the upload already keeps (`irradiancePoints`, whose analysis covers 22
  days), older hours from the provider's analysis archive in 30-day windows
  aligned to the Unix epoch (`historicalIrradiancePoints`), so every room of a
  home asks for the same windows and each is fetched once and cached. What is
  found is written in one statement (`patch_energy_room_rest_sunlight`), which
  writes unknown hours only: an hour the observations gave keeps its value,
  and a fill racing a reduction of the same day cannot replace it. A provider
  point stamps the mean of the hour before it, the convention the observations
  already used.
- *Sunlight given to days older than yesterday makes the stored fit due*, as a
  corrected observation does (`detail.oldest_day`), so the room is fitted
  again in the same request.
- *An unreported hour of night is dark* (`sun.ts`, `sunDownThroughHour`): when
  the sun is below the horizon at the start, middle and end of the hour, its
  sunlight is zero on every wall whether or not a value was stored, and it
  counts as known when deciding whether the sun is modelled. Unknown daylight
  is still unknown and still left out. In a Swedish December this alone keeps
  about two thirds of the hours a missing feed would otherwise cost.
- *Never a failure.* A provider that cannot be read, a home with no stored
  coordinates or a table that cannot be read leaves the hours unknown, logs
  it, and the sync and fit go on as before; the hours are asked for again at
  the next sync. Sunlight is never a reason to leave a room out of a plan.

**Replay.** Nothing in the archive has to be reduced again: the stored days
keep their temperatures and electricity, and only their unknown sunlight is
written. The first refresh of each room after the deploy fills its days
(the bedroom above back to the start of its history) and refits it. On the test
database the rooms' `checked_at` was cleared after the deploy so the refresh
ran at the next planning capture instead of three hours later.

## A refit that runs out of CPU (13 December 2026)

**What happened.** The first refits after the sunlight fix above ran at the
daily plan on 13 December. Eight rooms were refitted, one request after
another. The ninth, the home's heaviest room (three connected rooms, each
door tried, two connected rooms' heaters tried as inputs), was read in one
request and its fit started in the next; three seconds later the function log
shows `CPU Time exceeded` and the worker was shut down. No further request
was sent, and the three rooms behind it in the queue were not reached.

Two separate faults:

1. *The fit had grown past one request's CPU.* The day before, the same
   room's fit took 1.4 s (`fit_ms`) and the request finished. The sunlight
   fix made about 7 % more of its hours usable, which is what the fix was
   for, and that was enough. The next heaviest room finished at 1.3 s. The
   check that should have caught it (`deno task test:planner-handler-cpu`,
   one room's refit) measured a lighter room than the home has: three
   connected rooms, but no door and no connected heater to try.
2. *A killed request held up every room behind it.* A request that is killed
   runs no code on its way out, so it recorded nothing: the room kept its
   place at the head of the queue (`checked_at` oldest first), its claim
   expired after three minutes, and the next planning capture handed out the
   same room first, to die again. Only a failure the code could catch put a
   room off (`deferRoomRestRefit`).

**Owner, 13 December 2026:** fix both: a refit that dies must not block the
other rooms, and the heaviest room's refit is to come back under the limit
without changing the model.

### A room whose request never comes back goes to the back

`claim_energy_room_rest_refit` (migration
`20261213150000_room_rest_refit_attempt.sql`) now records the attempt in the
statement that takes the claim: `retry_after` is set 30 minutes ahead, the
delay a failed refresh already waits (`ROOM_REST_RETRY_MINUTES`; a test holds
the two figures together). Every refresh that ends normally writes
`retry_after` itself: null when it read a piece of history (`reading`), found
nothing to do (`current`) or stored a fit (`fitted`), and the delay when the
history is not getting shorter (`stalled`). So a room is put off only by a
request that never came back, and a room working through a long history is
still taken again at once.

The claim also hands out rooms whose `retry_after` is set, meaning the last
request for them failed or did not come back, after the rooms that have none.
A room that keeps dying is therefore still retried, every 30 minutes at the
earliest, but last: the home's other rooms are refreshed before it, and when
it dies there is nothing behind it to hold up. It keeps its last stored fit
meanwhile, which is what planning reads; nothing about planning changes.

Tested on the migrations themselves (`tests/room-rest-models-sql.test.ts`): a
claimed room whose request never finishes is not handed out again until the
others are done and its delay has passed, is then handed out after them
although it was checked longest ago, and takes its ordinary place again once
a request for it ends normally.

### The same fit in less than half the CPU

The model is unchanged: the same equation, the same steps, the same rounds of
down-weighting, the same delay search and the same trials. Only how the
figures are reached changed, and every sum is still taken over the same hours
in the same order, so each result is the same number to the last bit.

*Measured first.* The CPU check's room is now the heavy one
(`tests/room-rest-cpu.fixture.ts`, `syntheticHeavyRoomSeries`): SYNTHETIC, 420
days of hours, three connected rooms that all measure humidity so each door
is tried, heaters in two of them tried as inputs (one kept), the sun with
some unreported hours, and what a refit stores. On it, before any change, a
refit made about 70 solves of four rounds each, and a profile of one process
on the development machine gave:

| Part of one refit | Before |
|---|---|
| The solver: sums of the normal equations, and the median of the residuals for the down-weighting | about 580 ms |
| Building the steps, once per candidate delay | 110 ms |
| Where the sun stood, worked out again for every fit and forecast of the refit (about twenty times) | about 60 ms |
| Each step's weight by age, once per candidate delay | 50 ms |
| The connected rooms' reference tables | 120 ms |
| **The fit, and what is stored** | **900 ms + 120 ms** |

About three quarters of the fit is the delay search: twelve candidate delays, each a
whole solve, in the room's own fit and again in the held-out check of every
door trial.

*What was changed* (`fit.ts`, `sun.ts`, `connected.ts`), with the fit's time
on the same machine after each step:

| Change | Fit after |
|---|---|
| Steps written straight into sized arrays instead of grown lists | |
| The solver's sums taken column by column in small loops over plain arrays, two sums to a pass | |
| The residuals' median found by selection instead of sorting them all (once the sums were quick, the sort cost as much as they did) | 500 ms |
| The delay search builds its steps once: every candidate has the same steps, the hours in which the longest delay is known, and only the heater's columns differ. Those columns are rewritten per candidate; the first round's sums over all other columns, and each step's weight by age, are made once | 435 ms |
| The walls' irradiance is worked out once per refit and carried with the history (`HourlyRoomSeries.wall_w_m2`, `withWallIrradiance`); a run of hours takes the same run of it | 385 ms |
| Remaining inner loops moved into small functions | 350 ms |
| Reference tables: the weighted median orders its hours by a merge instead of a sort with a comparison callback (the same stable order, so the weights are added in the same order) | stored part 120 ms to 85 ms |

A candidate whose delayed power is unknown in one of the shared steps cannot
happen by construction, and is checked all the same: its steps are then built
in full as before.

*Result.* One room's whole refit as the CPU check runs it (a cold process,
its input parsed, the median of five):

| | CPU measured | Baseline CPU |
|---|---|---|
| Before | 1,434 ms | about 1,080 ms |
| After | 751 ms | about 565 ms |

The check's budget for this work is 1,000 baseline ms and is unchanged. With
the heavy room the code before this change fails it, as the hosted function
did; the lighter room it measured until now passed at 252 ms. Inside the
process the fit itself fell from about 900 ms to about 350 ms; the rest of a
cold request (loading the modules, parsing the hours) is the same as before.
Hosted CPU is not measured here: it is to be read from the heaviest room's
`fit_ms` and the function log after the deploy.

*The model is the same, and a test holds it.* Six results on SYNTHETIC rooms
were written by the code before the change (commit `07b8918`) into
`tests/room-rest-fit-unchanged.fixture.json`: what is stored for the heavy
room, its Model tab numbers and held-out check, the heavy room fitted with
all three doors and both connected heaters, a room with its own heat pump
(two heater columns in the delay search) and a slab-heated room whose delay
the search finds and refines, without location or weighting by age. The
present code writes the same file byte for byte on the development machine.
`tests/room-rest-fit-unchanged.test.ts` compares to twelve significant
figures, so that another machine's last digit of a sine or a power cannot
fail it.

*Rewritten once, on 14 December 2026,* when the Model tab's check was given
the connected rooms' measured temperatures ("The check measures the model,
not the plan"). Four entries of the heavy room's held-out check changed: its
`connected` field, its forecast line, and the error and match worked out from
that line. Every stored model, reference table, door, connected heater and
electricity figure in the file is as commit `07b8918` wrote it.

*Not done, on purpose.*

- No room, door or connected heater is left out because of its size, and no
  threshold on hours was added.
- The down-weighting rounds were not made incremental (adding only the
  down-weighted steps' share to the first round's sums). It would save
  roughly half of what remains, but sums in another order differ in their
  last digits, and a figure that close to a 5 % threshold could then choose
  another delay or door. It stays available if it is ever needed.
- The fit was not split across requests (the model first, the door and
  connected-heater trials in a later request). At under half the CPU it is
  not needed now.

**Limit, for the owner to know.** A fit's work is in proportion to the hours
of history, and the stored history has no end: about 420 days now. At the
present rate the heaviest room reaches today's failing size again when its
history is roughly twice as long. Before then one of three things is needed,
and each is the owner's choice: splitting the trials into a request of their
own, making the rounds incremental as above, or fitting on a limited span
(with a 45-day half-life an hour two years old counts about a
hundred-thousandth of a new one). Until then a room that does run out is
retried behind the others and planned from its last stored fit.

## Connected rooms' heaters (3 December 2026)

Owner, 3 December 2026: a room whose warmth comes mostly from the heat pump in
the connected room was fitted as hardly cooling at all, with no loss to
outdoors and no credit to that room. "Propose a way that the learner should
learn that it needs to add the connected room heater as an input to the model.
It's fine if it trials and does experiments like that to see what fits best. I
think that is part of the job of the learner to figure out how to best fit the
empirical data." And, the same day, on the proposal below: "Lets build it now
and investigate after."

**The fault.** A connected room reaches a room's model only through the
difference between the two thermometers. A heat pump blows air far warmer
than either reading, so what it gives the next room shows in neither. Such a
room holds steady while the heat pump runs and falls when it stops, at the
same temperature and the same difference to the connected room. With nothing
to tell those hours apart the fit averages them and concludes that the room
hardly loses heat. The synthetic room of `connected-heaters.test.ts` shows it:
a true return rate of 0.150 per hour is fitted as 0.013 without the input and
0.173 with it.

**The input** (`fit.ts`, `connected_heaters`). One more term per connected
heater given to the fit, with a nonnegative figure like every other:

- a heat pump warms the room **while it runs**, the same whatever it draws
  (`"runs"`: an hour counts as running above `HEATED_KW`);
- any other heater warms it **per kWh** (`"kwh"`), since its kWh is heat.

An hour in which a given heater's electricity is unknown is left out of the
fit; it is never read as an hour off. The warming is part of what the room is
given whatever its own temperature (`forecast.ts`, `hourlyGivenWarming`), so a
forecast ends where that electricity is unknown.

**How the learner decides** (`connected-heaters.ts`, `chooseConnectedHeaters`).
Nothing is set up in the app. For each connected room the model uses whose
heater has run, in turn:

1. *Heat does not go from a colder room to a warmer one* (owner, 3 December
   2026). A heater whose room was colder than this one, on average over the
   hours it ran, is not tried.
2. The room is fitted with and without the heater from the hours before the
   newest 28 days, and both fits are judged on those 28 days by their error
   **one hour ahead**, each hour from its own measured reading, over the hours
   in which every tried heater's electricity is known.
3. The heater is kept when that error is at least 5 % lower
   (`CONNECTED_HEATER_IMPROVEMENT`, the margin a sparse connected room and a
   door also have to earn), and the next one is tried on top of it.

One hour ahead is what the fit itself minimises, and a month of hours decides
it. On the owner's home, in private runs outside this repository, that
separated the rooms beside a running heat pump from every other room by a wide
margin and gave the same answer week after week through the cold months. The
day-ahead forecast, tried as the judge in several forms, switched the same
input on and off from week to week. Letting the trial also choose a heat
pump's form picked warming per kWh, which then failed in colder weather than
it was fitted in; the form is therefore fixed by the kind of heater.

The trial's fits keep the delay of the room's own heater as already fitted,
so each is a single solve.

**Where the electricity comes from** (`archive.ts`, `connectedHeaterFields`).
The Model tab's view and, since 4 December 2026, the daily refit read it: one
read of the home's heating devices, then each connected room's own stored
days, one room per statement. The hourly export does not. A
connected room's days are as current as that room's own history, which can be
a day behind; for the figures about "right now" a connected heater is then
taken as it was when last known. Electricity that cannot be read is not a
failure: the room is fitted without connected heaters. Electricity whose
direction was not recorded counts as heating outside the summer months, as the
room's own does, and as none in summer.

**What is shown.** The tab's figures, the check and the chart are the model
with the heaters that earned their place. It names each one with its figure,
lists the ones not used with the reason, and says what a plan counts on. In "What warmed or cooled the room" a connected heater's warming is
in that connected room's own bar, beside the exchange with its air (owner,
2 December 2026: credit the connected room, not a separate bar).

**Planning** (owner, 4 December 2026: "I expect the plan to change based on
this information", the rooms next to a running heater should have their own
heaters run less, and "Wire it up to the planner.").
From 3 December the model with connected heaters was shown on the tab and
stored nowhere, so plans were made from the model without them. Since
4 December:

- *Stored* (`stored.ts`, `storedRoomRestFit`). The model with connected heaters
  is stored inside the room's stored model as `connected`, beside the model
  without them and the door model, with a small table for each heater of how
  it usually runs (`connected-heater-plan.ts`): for each hour of the day and
  1.5 °C of outdoor temperature, the share of past hours it ran (or its mean
  kW, for a heater counted per kWh), recent hours counting most. No table or
  column was added to the database. The daily refit now reads the connected
  rooms' heaters and runs the trial, so that the stored fit is the same
  whoever made it.
- *A plan* (`planning.ts`, `roomRestConnectedPlan`; `room-model-capture.ts`).
  A room with a stored `connected` model is planned from it, and what the
  room is given over the plan (`passive_heat_c_per_h`) includes each connected
  heater's warming at its usual running for that interval's time of day and
  forecast outdoor temperature. The room's own heater is then planned for
  what that leaves. This ordinary case adds no planning note: a new routine
  note needs a new code in `planner/planning-warnings.ts`, which is a source
  of the planner artifact, so it waits for the next artifact build.
- *Never a failed plan.* When a heater's table is missing, the stored value
  is malformed, or the room's doors cannot be read, the room is planned from
  the model without connected heaters, exactly as before 4 December. For a
  missing table the plan carries a warning naming both rooms
  (`room_connected_heater_unknown`), as it does for a door that cannot be
  read. A rate that is not a number gives nothing. Colder or warmer than the
  heater's history, its running is the nearest it has; with no outdoor
  forecast at all, its mean over its history.

The heater is taken to run as it has been run, by whatever controls its own
room. A plan that moves that heater's hours is not yet seen by the room next
to it: the two rooms are planned one after the other from history, not
together. That is the next step if the planner is to trade one against the
other.

**Not resolved.** In mild weather the kept input made one room's day-ahead
forecast worse in some fortnights and better in the cold ones; the owner chose
to build first and investigate after. The choice is made on the newest 28
days, which include the 14 the check holds back, as the choices of connected
rooms and doors also are.

**What the first plans' inputs showed (4 December 2026).** The owner expected
rooms beside a running heater to have their own heaters planned for less.
Planning the last fortnight of the owner's history from these inputs did not
show that. The model given the connected heater also has the room losing heat
several times faster, which is what the room does with that heater off, and
the two do not cancel: in one room the electricity to hold its temperature
rose, most on the coldest days, to more than the room had used; in the other
two it hardly moved. A heat pump entered as running or not gives the same
warmth at every outdoor temperature, while the loss to outdoors grows with
the cold. Whether its warmth should grow with the cold too (by its
electricity while running, or by outdoor temperature) is the open question,
with the mild-weather one above. The figures are in the private record, not
here. Until it is answered, a plan for such a room in cold weather should be
read with this in mind.

## Room humidity (3 December 2026)

The owner asked for the model to use room humidity, starting with the door
between two connected rooms. The design, with the requirement behind each
rule, is [room humidity](room-humidity.md). Built so far: the app sends each
room's hourly humidity, the website stores it beside the stored hours
(`energy_room_humidity_days`) and a refit reads it with them. Since the same
day a connection whose two rooms measure humidity can have two exchange
figures, door open and door shut, when that makes the room's held-out
forecast better; planning then takes the door at one figure for the coming
day. A room without humidity, or whose humidity shows no door, is fitted and
planned exactly as before, and tests require it.

## Handover, 4 December 2026

State: on `dev`. Where this differs from the handovers below, this one stands.

- **The Model tab's check** forecasts connected rooms as planning does
  (*superseded on 14 December 2026: it is given their measured temperatures,
  "The check measures the model, not the plan"*), counts
  a day as heated only on electricity drawn while heating, and states one
  figure from 0.00 to 1.00 for the temperature chart ("The check after
  3 December 2026").
- **Connected rooms' heaters** can be inputs to a room's model, chosen by the
  learner's own trial ("Connected rooms' heaters"). Since 4 December a plan
  uses that model, with each such heater running as it usually does.
- **Open:** planning a room together with the connected heater's own plan,
  instead of its usual running; the hosted CPU of a refit with the trial,
  which has not been measured; why the input makes a
  room's day-ahead forecast worse in mild weather; the choices of connected
  rooms and doors, which are still judged with connected rooms' measured
  temperatures; the tab's opening line, which still says the model is not used
  for planning.

## Handover, 2 December 2026

State: built in a working copy on top of `dev`; see the session's own report
for whether it has been pushed. Where this differs from the handovers below,
this one stands.

- **Planning reads this model** ("Switching planning to this model", "As
  built"). The old learner's room models are no longer read by planning.
- **The earlier learner's section of the Model tab is removed** at the
  owner's word, with its request, its components and its tests. Its database
  tables and functions remain until stage 5.
- **To do after the first deployment:** watch `[ROOM-REST-REFIT]` in the
  function logs until every heated room has a stored fit (each line has the
  room, the outcome, the days read, the fit's milliseconds and the stored
  bytes); request a replan on the test site and read its planning notes;
  report the hosted CPU per room fit and the bench score against the previous
  planner. A room shows "its room model has not been fitted yet" in the
  planning notes only until its first fit is stored.
- **Open from before, unchanged:** the model's accuracy work ("Checked on
  rolling weeks"), the heat pump note, and whether a held connected room with
  no present reading should keep its last reading.

## Handover, 1 December 2026

State: on `dev` and deployed to TEST. Where this differs from the handover of
30 November below, this one stands.

- The superseded room learner is switched off for every home; planning reads
  its last published room models, frozen, until stage 3 is built.
- Stage 3, planning reading this model, is approved and next, in a new
  session: "Switching planning to this model", with "Fast and efficient by
  requirement" as a requirement and not an afterthought.
- The bedroom's thermometer exchange can now be entered in the app (room
  sensor inputs, "Acceptance test"); until it is, that room's fit has broken
  down ("Checked on 1 December 2026").
- A temperature source is stuck once it has shown one value for three hours,
  by time alone (room sensor inputs, "Stuck means stuck"; since 13 December the time
  is three hours for the finest source and longer for a coarser one, "Stuck
  time scales with the source's step"); the repaired room's
  history was sent again except one stretch of 22 hours whose cause is not
  known.
- Heat pumps: [their own note](room-heat-pump-model.md), for later.

**Evening, 1 December.** Owner: "We're still just focusing on getting the
models as accurate as possible." Accuracy of the room model comes before
building stage 3.

Re-checked from an export of 18:30 UTC, each room fitted before 24 November
and scored on 24 to 30 November:

- Every room is current to the newest completed hour except the bedroom
  whose thermometer was exchanged. Its history now holds the earlier indoor
  thermometer, not the outdoor one, so its fit is ordinary again (rest about
  21 °C, half-life about 9 hours, 0.8 °C per kWh, about 11 % under). But about
  eight months of 2026 are still being sent, and the change to the present
  thermometer on 9 November has not reached the website: the room is on the
  earlier thermometer right through November.
- The flat-battery room's 22-hour stretch on 31 October is gone; nothing
  unmoving is left there.
- Over the rooms whose heaters ran the model is 9 % under in total, and the
  per-room errors add up to 16 % of the metered electricity. Most rooms are
  about 11 % under. The guest room is a quarter under, the living room's heat
  pump 18 % under on every day scored, the ground-floor bathroom 14 % over,
  and the kitchen more than double on very little electricity. The day-ahead
  forecast beats "unchanged" in every room but the office, which is barely
  heated.

**Late evening, 1 December.** Where this differs from "Evening" above, this
stands.

- The model is unchanged. "Checked on rolling weeks" has what was found and
  decided. One question is open for the owner there: surroundings that follow
  the last day's outdoor temperature.
- The connected-room forecast of "Planner use" is built and tested
  (`connected.ts`); planning does not call it yet. Its limits are listed with
  it, one of them a question for the owner.
- The bedroom whose thermometer was exchanged. Its re-sent history had reached
  the website, but most of it was still waiting to be reduced into the stored
  hours, because that happens only when a room is viewed or exported; this
  evening's export did it, and the months that were missing are there. The
  change to the present thermometer has still not reached the website:
  compared hour by hour with Home Assistant's statistics for both
  thermometers, the stored history is the earlier thermometer throughout,
  today included, and no exchange is listed for the room.
  **Closed by the owner the same night:** the earlier thermometer is still in
  the room, so it stays the room's probe. The thermometer that was moved in
  is added as a further thermometer from the time of the move, with the
  room's smoke alarm, and the room's temperature stays on the probe's scale.
  The stored history being the earlier thermometer throughout is therefore
  right, and nothing remains to do for this room. The exchange of a room's
  probe through the app has consequently not been run on the home; see the
  acceptance test in [room sensor inputs](room-sensor-inputs.md).
- The unheated rooms are in the app (owner, same night): a room with a
  thermometer and no heater. A room's model reads one only where a connection
  names it. The 29 November item "repeat the season table with and without
  the fixed term" is the "No fixed term" row of "Checked on rolling weeks":
  with the unheated rooms that are connected in the history, leaving the term
  out still helps spring and costs the winter forecast, so the term stays.
- On the slow-outdoor surroundings the owner asked whether it is one more
  hardcoded number, and why the real outdoor temperature and its forecast are
  not simply used. They are: the outdoor term reads each hour's measured
  temperature, and the variant reads the same temperatures averaged over the
  day before. Its one fixed number is that averaging time, and 1 to 14 days
  scored nearly alike. Decided and built: "The surroundings follow the
  weather".
- Several rooms with further thermometers also had months waiting to be
  reduced. Until stage 3 gives the stored history its own trigger, a re-sent
  history is only as current as the last view or export of that room.
- To repeat the check: the browser session used here could not hand a
  download to the analysis, so the evaluation was run inside the signed-in
  page from a bundle of this code, as on 29 November.
  `scripts/room-rest-evaluate.ts --connected` prints the connected-room
  comparison from an export.

## Handover, 30 November 2026

State: on `dev` and deployed to TEST. Nothing in planning uses this model. The
fit is unchanged since 29 November.

Done:

1. A review of the whole model against naive methods ("Review of the whole
   model"). Nothing is to be added on the strength of the whole-home table.
2. A room's history is aligned when its thermometer is exchanged, on the
   website, at read time (see [room sensor inputs](room-sensor-inputs.md)).
   Every room's stored days are reduced again; one exchange is in the history.
3. The electricity check counts only days the heater ran, its bars add up to
   its sentence, and the temperature chart's dates sit at midnight ("Scoring
   the check without the days a heater was off").

Next, in the owner's order (settled later on 30 November):

1. The moved or replaced thermometer, before the group of sources. The owner
   agreed the design in [room sensor inputs](room-sensor-inputs.md), "A moved
   or replaced thermometer": the app keeps a dated list per room, identity
   follows Home Assistant's registry ID so a rename is not a change, and the
   website derives its dated assignments from the list and keeps the read-time
   alignment. The website's side is built and on `dev`: it changes nothing
   until an app sends a list, and a change then has only the days from it read
   again. The app's side is built and on `main`; the owner deploys it. The hand-entered assignment for the one exchange in
   the history is to be removed by the list and the exchange entered again
   through the app as the acceptance test; that section also records that a
   thermometer's first hour after a move is still settling, which is open.
   **Before the app is deployed and the exchange is tested: pause the existing
   room learner** (owner, 30 November). It is not replaced: planning's room
   heating still uses its models until stage 3, and it is woken for every room
   whenever the assignments change, which the first list from the app does.
   The pause stops its room refits and keeps its last published models, so
   planning goes on with them; pool and device learning share its job runner
   and stay on. No switch for this exists yet. Open with the owner: whether
   the pause covers this home only, every home on the test site, or every
   home. Its removal stays stage 5, after stages 3 and 4 are verified.
2. Then the group of temperature sources. Agreed by the owner on 30 November
   (evening): the finest healthy sources form the room's temperature and
   coarser ones watch and stand in, and no reading is sent while two sources
   disagree and neither is stuck. Built in the app that evening for the
   room's history and pushed to `main`; the owner deploys it. A room without
   further thermometers is read exactly as before. Not built: the group in
   the live temperature that heating control reads. Nothing has run on the
   home. See "The group as built" in room sensor inputs for the rules, what
   was measured and the limits.
3. Then measure the model again with the same walk-forward review, and only
   then consider the offline test of a second heat store.

Seen in passing on 30 November: one basement room's thermometer reports an
empty battery while still sending readings.

The older handover follows; where the two differ, this one stands.

## Handover, 29 November 2026 (evening)

State: on `dev` and deployed to TEST. The Model tab fits each room's whole
stored hourly history with the 45-day half-life, the sun on three walls and the
unmoving-reading rule; a view takes about 1.5 seconds where it took 4 to 9.
Nothing in planning uses this model.

Done today, in the owner's order:

1. Stored hourly history with irradiance (stage 2b).
2. Sun term, checked across seasons. It helps in spring and is not enough.
3. Backup thermometer and humidity (stage 2c): decided and written down in
   [room sensor inputs](room-sensor-inputs.md); **not built**. It spans the SHS
   app, whose changes publish to the running home, and that needs the owner.

Next, a working model first:

1. Owner: add the unheated rooms and their connections in the SHS app. Then
   repeat the season table with and without the fixed term (see "What the
   fixed term is, and why it stays for now"). The heat pumps' direction is
   done.
   The autumn windows are still 40 % and 150 % over and nothing tried has
   explained them.
2. The room whose electricity is still underestimated by two thirds, and the
   bathroom beside the pool room whose heater delay sits at the 12-hour limit.
3. Stage 2c in the app and the website. The owner rejected the 12-hour
   failover and agreed to a cross-checked group of temperature sources.
4. A trigger that keeps a room's archive and model current when nobody views
   it, with stage 3.

To repeat the evaluation: "Download every room's hourly history" on a room's
Model tab on the TEST site, keep the file outside this repository, and run
`scripts/room-rest-evaluate.ts <file> --half-life 45 --location LAT,LON`, with
`--days-ago` for other seasons. Without `--location` the sun is not modelled,
which gives the comparison. On 29 November the browser did not save a file
started by a script, so the same evaluation was run inside the signed-in page
from a bundle of this code; the download link still needs to prepare first and
save on a second click.

## Stages

| Stage | Status |
|---|---|
| 1. Learner, forecast, planner form, evidence points, synthetic tests | Implemented 29 November 2026 |
| 2. Fit from room history and show plain figures and the held-out temperature and electricity check on the Model tab | Implemented 29 November 2026 over the last 90 days; the whole-history hourly archive and the heater's configured running power are not yet used. Not accepted: on the first deployment's check the model was clearly better than assuming no change in only a minority of the owner's rooms, so the model itself needs work before stage 3 |
| 2b. Stored hourly archive with irradiance, so the model reads the whole history with a 45-day half-life and the Model tab and export stop re-reading raw history | Implemented 29 November 2026. New or corrected days are added when a room is viewed or exported; nothing keeps a room current that nobody views, which stage 3 needs |
| 2c. [Backup thermometer and humidity](room-sensor-inputs.md) in the SHS app and their use by the model | Decided 29 November 2026; not built |
| 3. Planning reads this model | Built 2 December 2026 at the owner's go-ahead of 1 December, 23:18; see "Switching planning to this model", "As built". Not yet verified on the test site |
| 3a. A connected room's temperature over a plan (`connected.ts`) | Built and tested 1 December 2026; read by planning since 2 December 2026 |
| 3b. The all-rooms model beside the room's own on the Model tab, read by no plan | On trial from December 2026 |
| 4. Acceptance on real days; owner decides on Controlling | Not started |
| 5. Remove the superseded learner and search | Not started. Its room fits are switched off for every home from 1 December 2026 (below) |

The existing learner, its stored models and its learner version are unchanged
by stages 1 and 2. Since stage 3 planning imports this module's `capture.ts`,
`planning.ts`, `forecast.ts` and `connected.ts`, and nothing of it that fits.
