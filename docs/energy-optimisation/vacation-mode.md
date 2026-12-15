# Vacation mode

Status: **design decided by the owner on 5 December 2026, and built in part
the same day** ("yes go ahead and build it now"). "What is built" below says
which parts; the rest is designed here and not yet built. What is still open
is listed at the end.

## What is built (5 December 2026)

- *The controls.* The vacation switch, start, end and "Vacation active" in Home
  Assistant, the app's durable record, the record in every planning snapshot,
  and a new plan asked for when it changes. In the app repository:
  [vacation mode: the controls](https://github.com/SHS-se/shs-ha-integration/blob/main/docs/vacation-mode.md).
- *Rooms.* `vacation.ts` reads the record; `resolveRoomTargets` in
  `room-targets.ts` gives every room its mode and target per quarter from its
  Comfort routine, the vacation and its dew point; `compileRoomTargets` (the
  floor the app holds) and `roomPlanningZones` (what the room search plans to)
  both use it. The plan's `room_targets` carry the mode and the figure for
  every quarter.
- *Dew point protection.* The box on the Comfort editor's Off card, its stored
  setting, the last day's dew point per room (`room-dew-point.ts`, read by
  `capture_energy_room_dew_points`) and its use in the targets.

- *Hot water.* No permission from the vacation's start until 48 hours before
  its end, one reheating run in the best five hours of those 48, then the
  ordinary schedule (`scheduleHotWater`).
- *Saying so.* Two routine notes and one quiet control in the Plan tab's status
  row.
- *Days at home.* A day at home is forecast from days at home (decision 15):
  the app labels the quarters measured while the home was empty and remembers
  the last days at home before it, and the demand level here is read the same
  way. See "Learning" below.

Not built: a mark on the charts and the same control in the app. The floors
that outlive the plan are not being built (decision 14).

## What the owner asked for (5 December 2026)

A low-power mode for an empty house that still protects it from frost and damp:

1. The whole house does not need to stay warm.
2. Pool heating, the home battery and car charging continue as normal.
3. Hot water and the room heaters are turned down to frost protection.
4. Vacation mode has a date range, a start and an end.
5. The planner makes the schedule. The controls (the dates and a vacation
   switch) are entities in Home Assistant.

His first idea also gave the air-to-air heat pumps in the living areas a fixed
run time of about 12 hours a day in the cheapest periods, with the other rooms
at frost protection. He replaced it the same day (decision 4).

## Decisions (owner, 5 December 2026)

1. **Start and end are dates with times.**
2. **Changing vacation mode asks for a new plan itself.** Switching it on or
   off, or changing either date, is as explicit an act as pressing Replan. This
   adds one trigger to those in the
   [authoritative plan contract](authoritative-plan-contract.md); other settings
   changes still only recommend a replan.
3. **The heat pumps are not touched.** No preset and no setting is written to a
   unit; heat is still Heat at the unit's own setting and no heat is Off
   (the 4 December contract).
4. **Every room is held at a lower temperature by its own heater, at the lowest
   cost, and the Comfort routine is ignored.** There is no fixed run time and no
   special role for the heat pump rooms: "each room gets their individual
   heating as specified in the comfort config".
5. **That lower temperature is each room's own "Off / frost protection"
   (Av / frostskydd) temperature** from the Comfort editor, or its dew point
   protection (decisions 9 and 10). No house-wide figure and no separate
   vacation temperature.
6. **Hot water is suspended during a vacation, the 12-hour rule included, and
   resumes 48 hours before the end.** A large tank left off for weeks is near
   room temperature and takes hours to reheat; the planner is to choose the best
   time for that run inside the 48 hours.
7. **The heat pump's own hot water is left alone.** SHS does not control it.
8. **While vacation mode is on, the frost floors outlive the plan.** "As long as
   it's vacation mode then that should override the normal planning." This is an
   explicit change to control continuity for vacation only (below).
9. **Off mode protects against the dew point, by default, in every room set up
   with a temperature and a relative humidity sensor** (17:05). Keeping rooms
   above the dew point is one of the owner's main worries about being away in
   winter: "The off/frost protection temperature should change to a dew point
   protection temperature."
10. **The household chooses per room, with a box on the Off card** (17:49). "Off
    should remain the default lowest temperature for the room. Users should be
    able to choose to make it lower or higher if they want, then the dew point
    would not be used." A checkbox in the "Off / frost protection" card says
    "above dew point"; while it is ticked the field cannot be changed; the three
    temperature cards keep the same size. This applies wherever a room is in
    Off mode, not only in a vacation. See "Dew point protection" below; its
    figures are starting values and subject to change.
11. **Setback and the dew point are independent** (21:06). Only Off follows the
    dew point; Setback is left as the household set it even where the
    protection figure is above it.
12. **The reheating run** (21:06): "assuming the tank gets all the way down to
    16C it will take about 5 hours to heat it back up to 60C. So the planner
    should look for the best time to do that within the 48hr window. Once that
    is done then it should return to the normal schedule."
13. **Vacation markings are kept discreet** (21:06).
14. **Planning continues through a vacation** (22:08): "Planning needs to
    continue in vacation mode so the plan should not expire." Asked what the
    floors that outlive an expired plan were, this was his answer. It is how
    the system already behaves: a vacation changes what a plan asks for, never
    whether or how often one is made, so the plan is renewed on the ordinary
    timer for as long as the house and the website can reach each other. The
    app-side floors of decision 8 are therefore **not built**. What is left is
    an outage longer than a plan's 72 hours, where every device holds the last
    setting it was sent, as at any other time. To be raised again only if he
    asks for it.
15. **Away days are labelled** (22:08): "labelling the days away is a good idea
    so that we can avoid undercasting after returning from vacation." Built the
    same evening; see "Learning".
16. **The air conditioners follow a vacation change at once** (6 December 2026).
    After switching on, the TV room aircon kept heating for the held first hour
    of the previous plan. The app now marks the vacation record `changed` when
    it was switched on, off early or moved since that backend's last plan, and
    the planner releases only the air conditioners from the held hour; see
    decision 8 in [the heat pump model](room-heat-pump-model.md). The quarter a
    vacation starts in still counts as before the vacation; the owner did not
    want that changed ("2 is not necessary").
17. **The Off temperature is a minimum under dew point protection**
    (13 December 2026). With the box ticked a room is held at whichever is
    higher, its dew point + 5 °C or its Off temperature. This replaces the
    part of decision 10 that locked the field. See "Dew point protection".
18. **A connected room in Off mode is not assumed warm** (13 December 2026).
    A plan no longer takes an unheated neighbour back to the temperature it
    had while the house was heated, nor counts on a neighbour's heater that
    is off. See "Cold neighbours" below.

## What already exists and is reused

- Every room has a Comfort routine with three temperatures; the lowest is the
  Off / frost protection temperature (5 to 30 °C).
- Since 5 December 2026 every plan publishes each room's configured mode and
  temperature per quarter (`room_targets`), and the app holds that temperature
  as a floor from the room's own thermometers even when the plan's economic
  heating request is OFF, in summer too
  ([constraint requirements](constraint-requirements.md), "Room target floors").
- The room search already finds the cheapest whole-quarter heating that keeps a
  room at or above its target, and works backwards from a Comfort deadline.
- Hot water is a daily permission allowance for the resistive boiler, with a
  tank modelled as a heat deficit, and the app finishes a heating run that has
  started before it applies a block
  ([daily hot-water allowances](hot-water-demand-control-2026-10.md)).
- A room's Comfort routine is read when a plan is made, in one place
  (`captureRoomPlanningState` in `room-model-capture.ts`), never from the
  prepared forecast.
- The energy history has an `absence` period event whose days are left out of
  what fits a model (`src/lib/energy-events.ts`).

Nothing named "vacation", "away" or "holiday" exists in the planner, the plan
contract or the app today.

## Design

### Ownership

| What | Owner |
|---|---|
| Vacation switch, start, end | Home Assistant entities made by the SHS integration, stored durably by the app |
| Each room's vacation temperature | Its existing Off / frost protection temperature, on the website |
| The schedule | Planner |
| Holding the floors | App |

Vacation mode adds no website setting for rooms.

### Home Assistant entities

On one SHS device for the home:

- `switch` **Vacation mode**. On means the vacation below is in force. Turning
  it off ends the vacation at once (home early). It turns itself off when the
  end passes.
- `datetime` **Vacation start** and **Vacation end**. With the switch on and a
  start in the future the vacation is scheduled; no start means "from now"; no
  end means "until switched off".
- `binary_sensor` **Vacation active**: on only between start and end with the
  switch on, for the owner's own automations.

They go through the gateway service to a durable app record
`{revision, enabled, start, end}`, in the same way as a room heating override
(`heating_overrides.py`), and survive restarts. The integration gains the
`switch`, `datetime` and `binary_sensor` platforms.

### From the app to the planner

- Every snapshot carries `vacation: {revision, enabled, start, end}`. The
  snapshot schema already allows extra fields, so an older website ignores it.
- The website keeps the latest value per home for the portal and the learners.
  The snapshot remains the value a plan is made from, so a plan and its
  vacation can never disagree.
- A change to the switch or either date requests a plan (decision 2).
- Vacation is by date, so nothing else triggers on it: each daily plan covers
  72 hours and applies the vacation to the quarters inside it.

### Rooms

For every quarter inside the vacation, every room's mode is Off and its target
is its Off mode target: the dew point protection figure below where the room's
box is ticked and it measures humidity, else its Off / frost protection
temperature. One function resolves a room's mode
and temperature per quarter from its Comfort routine and the vacation.
`compileRoomTargets` (what the app holds as the floor) and `roomPlanningZones`
(what the room search plans to) both read it, so the plan and the published
floor cannot differ.

No new planning code follows from that: a room on vacation is a room whose
target is its Off temperature in every quarter. The existing searches hold it
there at the lowest cost, heating in cheap quarters and coasting in dear ones,
the heat pump rooms through the heat pump search with its start figure.

What this means for the owner's first point, "rely on the most efficient
heaters": the planner holds each room at its own figure with its own heater. It
does not choose to warm a room from the heat pump next door. A heat pump room
carries its neighbours only as far as its own Off temperature is set above
theirs: it is then heated, its warmth reaches them as the connected-room model
describes, and their own heaters stay off until they would fall under their own
figure. That is set in the Comfort editor, per room.

### Dew point protection (decisions 9 and 10)

A room's dew point is the temperature its coldest surface must stay above. It
does not move when the room is heated or cooled, as relative humidity does, so
it turns a humidity reading into a temperature the room can be held at.

Each room has one setting, the box "above dew point" on the Off card of the
Comfort editor (`energy_optimisation_comfort_schedules.off_above_dew_point`).

- **Ticked**, in a room that measures humidity: Off mode holds the room at its
  dew point over the last day + 5 °C, and never below its Off temperature
  (decision 17, 13 December 2026). The Off field stays editable and is the
  room's minimum; the box's title shows the figure in force.
  - *Superseded on 13 December 2026:* "The Off temperature is kept but not
    used, and its field shows the figure in force and cannot be changed."
    That was the rule from 5 December (decision 10) until decision 17.
- **Cleared**: Off mode holds the Off temperature, which the household sets as
  low or as high as it likes. The dew point is not used.
- **A room that has never measured humidity** is held at its Off temperature
  whatever the box says, and the box cannot be ticked there; its title says a
  humidity sensor is needed in the SHS app.

The box is ticked for every room from the start (decision 9), so a room gains
the protection when it is given a humidity sensor and the household need do
nothing.

**The Off temperature is a minimum (owner, 13 December 2026).** In an empty
house in frost the air indoors dries, and the dew point + 5 °C can fall to the
editor's lowest figure. A ticked room was then held there whatever Off
temperature the household had set. The owner's decision:
with the box ticked, a room is held at whichever is higher, its dew point +
5 °C or its Off temperature, still never above its Comfort temperature and to
a tenth of a degree. The Off field can be changed again while the box is
ticked and is presented as the minimum. A room with the box cleared, or
without humidity, behaves exactly as before. The stored Off temperatures are
left as they are, for the household to set; no migration.

Details, all starting values:

- **5 °C** above the dew point is about 70 % relative humidity at the sensor,
  which leaves a margin for windows and corners colder than the air (about
  3.5 °C above the dew point a surface is at 80 %, where mould can start).
  Proposed to the owner on 5 December and not objected to.
- **The dew point is the room's over the last day, not the latest reading**:
  the median of the last 24 hours' hourly dew points, each from that hour's own
  mean temperature and mean humidity. A shower lifts a bathroom's dew point for
  an hour; what a room is held at follows what persists. Within a plan it is
  held at that figure; each new plan works it out again.
- **Never below the room's Off temperature** (decision 17), which is itself
  never below 5 °C, the editor's own lowest figure: a dry house in hard frost,
  whose dew point is far below zero, is held at the Off temperature the
  household set. Until 13 December 2026 the 5 °C alone was the least.
- **Never above the room's Comfort temperature**, so protection cannot ask for
  more than the room is ever heated to.
- **Only Off follows the dew point** (decision 11). Setback and Comfort are the
  household's own figures and are left as they are, even where the protection
  figure is above Setback.
- **To a tenth of a degree**, as every other room target is.
- **Not in the summer lockout.** June to August no room is heated and the Off
  temperature alone is held, as before: warm damp summer air would otherwise
  ask for heating in July.
- **Humidity that has stopped arriving** (a room that has measured it, with no
  usable hour in the last day) means the Off temperature and a planning note
  that names the room. Dew points that cannot be read at all mean the Off
  temperature for every ticked room and one note naming them. Neither leaves a
  room out of a plan.
- It is worked out when a plan is made and published in `room_targets` like any
  other target, so the app holds it with the floor it already has.
- The Comfort editor shows, in the box's title, the figure a ticked room is
  held at and the dew point it came from; the field is the room's Off
  temperature, marked as the least (until 13 December 2026 the field showed
  the figure in force). The plan carries the figure in
  `room_targets`. A planning note for it, and one for a vacation in force, are
  not written yet: a note is a warning to act on unless its code is listed as
  routine in `planner/planning-warnings.ts`, and that file is part of the
  planner artifact's sources, so listing them means rebuilding the artifact.
  They belong with the hot-water step, which rebuilds it anyway.

The read is one statement per capture (`capture_energy_room_dew_points`): for a
room that measures humidity, at most three rows of `energy_room_humidity_days`
by primary key and, per hour of the last 25, the four newest-day quarters of
`energy_optimisation_thermal_slots` that its room index keeps side by side;
for any other room, one index probe. The Comfort editor reads the same hours
through `get_energy_room_dew_points` for the signed-in person's own home.

On the owner's house on the day this was decided the dew-point figure was well
above any frost setting in every room measured (figures with the owner, not
here). It is expected to fall once the house is empty; how far is not known
until it is measured.

### Cold neighbours (decision 18, 13 December 2026)

**What happened.** In a home on vacation, with every room in Off mode, the
plan projected the unheated rooms to warm by several degrees over three days
with no heating, while the measured rooms were cooling about 1 °C a day in
frost. It therefore planned almost no heating. The figures stay outside this
repository.

**Why.** A room's plan needs the temperature of each room it is connected to.
That was taken from the connected room's own history at the same time of day
and outdoor temperature, with its present difference from that history fading
by half every 6 hours
([the room resting-temperature model](room-rest-model.md), "Planner use"). The
history is of a heated house, so a cold neighbour was taken to be back near
its heated temperature within a day. A room exchanges far more heat with its
neighbours than with outdoors, so every room drifted towards warm. The
neighbours' heaters were also counted as running "as they usually run" at
that hour and outdoor temperature, which in frost is nearly all the time,
although the same plan had them off.

**Decision (owner, 13 December 2026).** In a quarter in which a connected room
is in Off mode, that room is not assumed warm:

- *Which quarters.* Every quarter inside a vacation, for every room of the
  home, including a connected room that has no heater SHS controls; and any
  quarter in which a planned connected room's own resolved mode is Off
  (`resolveRoomTargets`, the same resolution its targets come from).
- *Its temperature.* The connected room is taken at its present measured
  temperature in those quarters, never warmer. Where its ordinary forecast is
  colder than that, the colder figure stands, so the change can only lower
  what a neighbour is taken to give.
  *Superseded on 15 December 2026 (owner approved):* that figure is where the
  room starts and the most it is taken at. It is no longer kept there for the
  whole plan; see "A cold neighbour keeps cooling" below.
- *Its heater.* Since 14 December 2026 a connected room's heater counts in
  those quarters for what its own room needs to hold its own minimum, worked
  out from that room's own stored fit, one room at a time, and never for more
  (the 13 December build counted nothing). Where that cannot be worked out
  it counts for nothing and the plan says so, naming both rooms
  (`room_connected_heater_off_unknown`). See
  [the room model](room-rest-model.md#a-connected-heater-in-off-mode-counts-for-what-holds-its-own-room-owner-14-december-2026).
- *No present reading.* The connected room is forecast as before, and the plan
  says so in a note that names both rooms (`room_connected_off_unread`). No
  room is left out and nothing fails.
- *Everywhere else* nothing changes: a home with no vacation and no connected
  room in Off mode is given exactly what it was given before.

**A cold neighbour keeps cooling (owner, 15 December 2026).** Keeping a
connected room at its present reading for three days carried whatever that
reading happened to be through the whole plan. A plan captured just after a
heat pump had warmed a room with no heater of its own took that peak as the
room's temperature for 72 hours, projected the rooms beside it warm, and
planned no heating while the house cooled.

The website now learns once a day how the house as a whole cools: the mean of
the home's room thermometers against the outdoor temperature and all metered
room heating. In the quarters above, a connected room is taken to cool from
its present reading along that curve, as if nothing heated it, and never
warmer than it was taken before. A room whose own history shows it keeping
its temperature better than the house (one kept warm by something that is
not a room heater) is taken to cool more slowly or less far, by the same
rule for every room. A home with no such fit yet, or a plan with no outdoor
forecast, keeps the rooms at their present reading as before and says so in
a note that names them (`room_connected_off_held`). The fit itself knows
nothing of vacation mode. Design, limits and what was measured:
[the room resting-temperature model](room-rest-model.md), "The house as a
whole".

Not changed by this: a connected room that has a heater the app controls is
in fact held at its own Off temperature and does not cool below it. The curve
assumes no heating and can take such a room below that figure late in a plan,
which makes the rooms beside it plan a little more heating than they need.
Stopping the curve at the room's own Off temperature is open for the owner.

Counting a neighbour's heater exactly when the plan runs it, and a neighbour's
temperature as the plan's own projection of it, needs the rooms planned
together. The owner rejected that on 14 December 2026 as too risky to the
planner that works; it is recorded as superseded in
[the room resting-temperature model](room-rest-model.md), "Connected rooms in
Off mode", and is not the direction.

### Hot water (built 5 December 2026)

`scheduleHotWater` in `hot-water-opportunities.ts`, given the vacation by
`waterVacation` in `rules-hot-water.ts`.

- From the vacation's start until 48 hours before its end the boiler gets no
  permission. The 150-minute daily allowance and the 12-hour rule are both
  suspended for those quarters (decision 6; the 12-hour rule is the owner's
  requirement of 21 October 2026, suspended on his decision). A day the boiler
  is off for throughout is short of nothing.
- No water is drawn in an empty house, so the boiler's forecast draw is zero
  inside the vacation, the last 48 hours included.
- Inside the last 48 hours the boiler stays off until one reheating run
  (decision 12). The owner's figure: a tank that has fallen to about 16 °C
  takes about 5 hours to bring back to 60 °C. The run is 5 hours at the
  boiler's running power, placed where the whole run is best inside the 48
  hours by the preferences every hot-water run is chosen by: clear of large
  loads, of the peak hours and of busy quarters, then cheapest. It must fit the
  household's headroom and end before the vacation does.
- After that run the ordinary schedule applies again: the daily allowance and
  the 12-hour rule.
- The tank is taken to be that cold after a week without heating, and in
  proportion before: a tank off for half a week is planned 2.5 hours. A
  starting value of ours, not the owner's; a vacation that began "from now"
  has no known length and is taken as a full week. A vacation no longer than
  the 48 hours suspends nothing.
- The app finishes a run that has started whatever was planned, so the tank is
  heated through even if the figure is short; the figure decides where the run
  is put and what the household plan counts on.
- A new plan made during the run continues it for what is left of the five
  hours, counted from the permission already given inside the 48 hours; one
  made after it is on the ordinary schedule. A committed start is kept.
- A plan that does not yet reach the vacation's end leaves the run to a later
  plan that does. Where no stretch of the 48 hours can hold the run in one
  piece, the boiler is back on its ordinary rules for the 48 hours with the
  heat owed; those rules do not start a run that must finish through an
  obstruction either, so the days then say they are short. Nothing throws and
  the boiler is never left out of a plan.

### Coming home

Quarters after the end use the normal Comfort routine. The room search works
backwards from the first Comfort deadline, so recovery starts before the end,
as early as each room needs, at whatever the price is: comfort stays first.
"End" therefore means "the house is back to normal by then".

### The plan says so, discreetly (decision 13; built 5 December 2026)

The owner asked for vacation markings to be kept discreet. A vacation is what
the household asked for, so it is never a warning, a count or a banner.

- Two routine notes travel with the plan: `vacation_mode` names the rooms held
  in Off mode and when it ends; `vacation_hot_water` names the boiler and says
  when it is reheated. Both codes are routine in `planner/planning-warnings.ts`,
  so they are not among the planning notes and raise nothing to act on.
- On the website's Plan tab they sit behind one quiet control in the status
  row, "Vacation mode", with no count and no warning colour
  (`VacationNotesButton`).
- Not built: a mark on the charts themselves, and the same control in the app's
  Schedule view. The charts already show each room's Off-mode target.

### Floors that outlive the plan (decision 8; not built, see decision 14)

A plan covers 72 hours and is renewed on the ordinary timer throughout a
vacation, so it does not expire while the house and the website can reach each
other. If they cannot for longer than that, an expired or missing plan holds
the last setting SHS sent every device
([control continuity](https://github.com/SHS-se/shs-ha-integration/blob/main/docs/control-continuity.md)):
a heater last switched off stays off.

The design that was considered, and is not built: each plan made under a
vacation would give the app every room's vacation temperature, and the app
would go on holding it from the room's thermometers while its own record said
the vacation was active and there was no current plan. It changes when the app
writes without a plan, so it needs the owner's explicit requirement in those
terms, and his answer (decision 14) was about planning continuing.

### What must not go wrong

- A vacation that cannot be read (end before start, a missing or malformed
  value) is treated as no vacation, with a warning that says what was wrong.
  It never fails a plan and never takes a room or the boiler out of one.
- A room with no complete Comfort routine, no model or no thermometer is handled
  exactly as today.
- Summer lockout is unchanged: no room heating June to August, the frost floor
  still held.
- Planner CPU: rooms run the searches they run today with a flatter target; the
  resolver is arithmetic. `deno task test:planner-handler-cpu` is still run.

### Learning (decision 15; built 5 December 2026)

The owner asked why learning should be disabled during a vacation, since there
might be interesting things to learn, and whether the reason is the recency
weighting. It is, and nothing is disabled. Away days are labelled instead.

What goes wrong without the label:

- Home Assistant keeps quarter-resolution energy for about ten days, and that
  window is all the app learns the base load, each device's profile and the hot
  water's daily energy from, weighted towards the newest days
  (`BASE_LOAD_RECENCY_HALFLIFE_DAYS` in the app's `shs_core/optimisation.py`).
  After a vacation longer than ten days every quarter in it is an empty
  house's: the first plans at home expect an empty house and almost no hot
  water. A label alone cannot fix that, because by then Home Assistant no
  longer has a single day at home to learn from.
- The level this planner corrects the base-load forecast by
  (`planner/demand-outlook.ts`) is learned from what recent days drew against
  their forecast. Early in a vacation the house draws far less than forecast,
  and that ratio would be applied to the household when it is back.

What is built, in the app (`shs_core/home_days.py`):

- The vacation record remembers the stretches it was in force (`away`), so the
  app knows which quarters are an empty house's.
- **A quarter at home is forecast from quarters at home only.** The clock that
  ages them stands still while the home is empty, so the day before leaving
  counts as yesterday on the day of coming home.
- **The last ten days at home are remembered** when a vacation begins, in one
  small record for the house, because Home Assistant will have forgotten them.
  Each new day at home replaces the oldest remembered one; after ten days at
  home nothing is remembered any more.
- **A quarter inside the vacation is forecast as it always was**, from the last
  ten days as they were: the house as it has been, which after a few days is
  the empty house. So a plan made two days before the end forecasts an empty
  house until the end and a household at home after it.
- This covers the base load, every device's expected draw, and the hot water's
  daily energy. The hot water figure is always the day-at-home one: inside a
  vacation the hot water is switched off by the planner, not forecast away.
- A routine note, `home_days_forecast`, says how many days were left out and
  how many are remembered. It sits behind the same quiet "Vacation mode"
  control in the Plan tab.

And here:

- The record in a snapshot carries `away`. `awayDays` (`vacation.ts`) gives the
  local days any part of which the home was empty.
- A quarter at home is levelled from the days at home among the demand
  evidence; a quarter inside the vacation from all of it, as before
  (`rules-planner.ts`). With fewer than five days at home in the evidence the
  forecast for a day at home is planned as given.

Nothing changes for a home that has not been on vacation: with no stretch in
the record and nothing remembered, both sides read their evidence exactly as
before.

Physics is learned from every day as it is. The room models, the heat pumps'
draw and the pool do not depend on anyone being home, and cold rooms say how
each room loses heat.

## Order of work

1. Contract and controls: app record, the entities, the snapshot field, the
   website's stored copy, replan on change. No behaviour change yet.
2. Rooms at their Off temperature, coming home, and the plan and both charts
   marking the vacation.
3. Hot water: suspension, the 48-hour resumption and the recovery run.
4. Days at home: the labels, the remembered days and the demand level.

Website first on `dev`, then the integration and app (manifest bump; the app
bundles `shs_core`, so its version is bumped too).

## Known approximations

- The app holds a heat pump room's floor by switching the unit on the room
  thermometer with a 0.25 °C deadband and no minimum run
  ([heat pump runs](room-heat-pump-model.md)). A plan heats ahead of the floor
  in cheap quarters, but a room that does rest on its floor can be switched
  often. To be watched on the first vacation.
- The first days of a vacation are forecast from the house as it has been,
  which is still mostly the household at home: the base load is overstated
  until the empty days outweigh them. That is the direction that cannot leave
  the battery short.
- The day of leaving and the day of coming home are neither a day at home nor
  an empty day for the demand level, and are left out of the days at home.
- A vacation that begins while the app is stopped is remembered from the first
  plan after it starts again; days Home Assistant has already forgotten by then
  are not recovered.

## Still open

1. **The week** after which a tank is taken to be fully cold is our starting
   value, not the owner's.
2. **A mark on the charts** and the same quiet control in the app's Schedule
   view.
3. **An outage longer than 72 hours during a vacation** holds the last settings
   (decision 14). Not being built unless the owner asks for it.

## Superseded

The first proposal of 5 December gave each room a vacation role (Frost
protection, Heat source, Normal) and gave Heat source rooms a daily run
allowance chosen from the day's cheapest quarters. The owner chose one rule for
every room instead (decision 4). Neither the roles nor the allowance is built.
