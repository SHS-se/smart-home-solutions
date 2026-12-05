# Vacation mode

Status: **design decided by the owner on 5 December 2026, and built in part
the same day** ("yes go ahead and build it now"). "What is built" below says
which parts; the rest is designed here and not yet built. One point is still
open and is listed at the end.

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

Not built yet: the floors that outlive the plan (the owner asked on 5 December
what they are; to be confirmed with him before it is built), a mark on the
charts, the same control in the app, and labelling away days for the forecasts.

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
  dew point over the last day + 5 °C. The Off temperature is kept but not
  used, and its field shows the figure in force and cannot be changed.
- **Cleared**: Off mode holds the Off temperature, which the household sets as
  low or as high as it likes. The dew point is not used.
- **A room that has never measured humidity** is held at its Off temperature
  whatever the box says, and the box cannot be ticked there; its title says a
  humidity sensor is needed in the SHS app.

The box is ticked for every room from the start (decision 9), so a room gains
the protection when it is given a humidity sensor and the household need do
nothing.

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
- **Never below 5 °C**, the editor's own lowest figure, so a dry house in hard
  frost, whose dew point is far below zero, is still frost protected.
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
- The Comfort editor shows the figure a ticked room is held at and, in the
  box's title, the dew point it came from. The plan carries the figure in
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

### Floors that outlive the plan (decision 8)

Today an expired or missing plan holds the last setting SHS sent and the app
stops holding room floors
([control continuity](https://github.com/SHS-se/shs-ha-integration/blob/main/docs/control-continuity.md)).
On a long absence, a website or connection outage longer than the plan's 72
hours would leave the house without frost protection. So, for vacation only:

- Each plan made under a vacation gives the app every room's vacation
  temperature. The app keeps them durably with its vacation record.
- While the app's own record says the vacation is active and there is no
  current plan, the app goes on holding each room at that temperature from the
  room's thermometers, for devices in Controlling, with the usual import
  admission. Nothing else is written: the boiler, the pool, the battery and the
  car hold their last setting as today.
- A room whose thermometers cannot form a temperature holds its settings, as
  today.
- When the vacation ends with no plan, the floors stop and the ordinary rule
  applies again.

This is written into the app's control-continuity document, with its History
entry and tests, in the same change that builds it.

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

### Learning (not built; the owner's question, 5 December 2026)

The owner asked why learning should be disabled during a vacation, since there
might be interesting things to learn, and whether the reason is the recency
weighting. It is, and nothing needs disabling.

- The app's base-load forecast, and the daily totals it sizes services from,
  are recency-weighted with a half-life of 14 days
  (`BASE_LOAD_RECENCY_HALFLIFE_DAYS` in `shs_core/optimisation.py`). After four
  weeks away about three quarters of the weight is on empty-house days, so the
  first plans after coming home expect an empty house: too little base load and
  almost no hot water.
- The problem is only that away days stand in for home days. The proposal is to
  label them, not to drop them: a forecast for a day at home is learned from
  days at home, and a forecast for a day away from days away. The second is new
  knowledge, of the kind the owner means: what the house draws when empty, how
  fast each room cools to its floor, how far the dew point falls.
- Physics is learned from every day as it is. The room models, the heat pumps'
  draw and the pool do not depend on anyone being home.
- The vacation record already says which days were which. Not yet decided or
  built.

## Order of work

1. Contract and controls: app record, the entities, the snapshot field, the
   website's stored copy, replan on change. No behaviour change yet.
2. Rooms at their Off temperature, coming home, and the plan and both charts
   marking the vacation.
3. Hot water: suspension, the 48-hour resumption and the recovery run.
4. Floors that outlive the plan, in the app.
5. Learning exclusions.

Website first on `dev`, then the integration and app (manifest bump; the app
bundles `shs_core`, so its version is bumped too).

## Known approximations

- The app holds a heat pump room's floor by switching the unit on the room
  thermometer with a 0.25 °C deadband and no minimum run
  ([heat pump runs](room-heat-pump-model.md)). A plan heats ahead of the floor
  in cheap quarters, but a room that does rest on its floor can be switched
  often. To be watched on the first vacation.
- The household's base load is forecast as if the house were occupied until the
  learning step is built.

## Still open

1. **The floors that outlive the plan** are decided (decision 8) and not built.
   The owner asked what they are; build after he has confirmed it is what he
   meant.
2. **Learning from away days**: the proposal under "Learning" above.
3. **The week** after which a tank is taken to be fully cold is our starting
   value, not the owner's.

## Superseded

The first proposal of 5 December gave each room a vacation role (Frost
protection, Heat source, Normal) and gave Heat source rooms a daily run
allowance chosen from the day's cheapest quarters. The owner chose one rule for
every room instead (decision 4). Neither the roles nor the allowance is built.
