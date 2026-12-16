# Air-to-air heat pumps in the room model

Status: opened 1 December 2026 at the owner's request, as a proposal. On
2 December the owner asked for the heat pump planning to be fixed, in this
order: the planned draw follows the unit's runs (built, "The planned draw"
below); planned and metered electricity are compared hour by hour (done,
"Planned against metered" below); then the outdoor-temperature term in the
room fit (built, "Heat per kWh by outdoor temperature" below).
On 4 December the owner and two reviews agreed a different way of planning a
heat pump room: "Heat pump runs" below. It replaces the planned draw of
2 December for a heat pump whose draw response has been learned. **Every
decision in that section is subject to change:** it is built so the owner can
see what it does in a plan, and it will be revised from there.

## Heat pump runs (decided 4 December 2026; subject to change)

**Everything in this section is subject to change.** The owner asked for it to be
built so he can see how it looks in a plan, and to revise it from there
("I want to see how it looks in the plan, and then we revise", 4 December 2026).
None of it is a settled requirement yet, and none of it is a validity constraint.

### What the owner asked for

- A heat pump is not a resistive heater that can be switched every quarter at no
  cost. It draws more when the room is cold, its compressor wears with starts, and
  an inverter ramps down as the room comes up to temperature.
- Rooms should be allowed to cool after their Comfort requirement is met.
- The heat pump's own device model should state a preference for fewer, longer
  heating runs. The pool heat pump's set of scheduling rules is not to be copied.
- All of it while finding the cheapest schedule that meets comfort.
- "Startup" is the first heating quarter. More electricity in later quarters is
  the room being cold, not a continuing startup charge.

### Decisions

1. **The control is two states, and no thermostat setting is written.** For a heat
   pump, heat is Heat at the unit's own setting and no heat is Off. The planner
   chooses only which quarters are which; it never chooses or writes a thermostat
   temperature. (Owner, 4 December 2026.) This is also the only condition the
   owner's units' draw has been measured under: both have run at their own
   setting all season.
2. **The draw is learned from the room, not fixed.** A heating quarter draws what
   the unit's learned *draw response* gives for the room's temperature at the
   start of the quarter and the outdoor temperature: a straight line, falling as
   the room warms. It replaces the steady figure and the start-up figures of
   "The planned draw" for a heat pump that has one. The unit's own thermostat
   ramping down near its setting is what the line describes.
3. **The draw is worked out inside the search.** Each candidate quarter's draw
   follows from that candidate's own room temperature, and the search carries one
   more fact: whether the unit heated in the quarter before. There is no second
   search over a relabelled draw table and no run clock.
4. **A start counts as 1.5 kWh.** The heat pump's device model states how much
   electricity a start is to be counted as; the search treats a start as if it
   used that much at that quarter's import price, and so stops and restarts only
   where that saves more. It is a scheduling preference stated by the heat pump
   model, not measured wear, not a fee in SEK, not a planner rule and not a
   scoring rule. It never enters a plan's cost or a saving. (Raised by
   the owner from 0.75 to 1.5 kWh on 16 December 2026, because the units cycled too
   often in a cold house; 0.75 kWh was the starting value accepted on 4 December
   2026. Still subject to change. A private replay of the owner's two heat pump
   rooms at the vacation Off temperature, over four windows of real prices, gave
   about a quarter fewer starts in the more fragmented room and longer runs, for
   under a tenth more electricity. At normal Comfort temperatures, with the
   neighbouring rooms' warmth approximated, both units still stopped in every
   night's setback. A room whose setback saves less electricity than a start counts
   as is heated straight through it.) No minimum run or pause is imposed: the hour
   the start-up learner uses to define a start is not a property of the equipment.
5. **The Comfort ceiling does not stop a heat pump.** A resistive heater may not
   lift a room above Comfort + 0.5 °C. A heat pump at its own setting settles where
   it settles (in one of the owner's rooms, above that ceiling), and refusing it
   there would switch it off and on about once an hour for as long as it runs.
   (Owner, 4 December 2026, choosing to keep that room's Comfort as it was.)
6. **Comfort stays first.** A room's Comfort deadlines are met before anything is
   saved, exactly as for every other room. The owner's Comfort schedule is not
   loosened: moving or shortening Comfort periods when prices are high was
   discussed and deliberately left out of this first build.

7. **A planned Heat quarter is a run, not a room thermostat opportunity.**
   The app must leave the unit in Heat throughout that quarter so it can ramp
   down at its own setting, even when the room exceeds a compiled target.
   This applies to retained runs and to heat pumps without a learned draw.
   Economic OFF maintains the room floor; explicit overrides and capacity
   pauses retain their existing control. Inverter-only rooms publish the
   configured floor as their numeric room target. (Owner, 5 December 2026.)
8. **A vacation change releases the held hour of an air conditioner.** Every
   plan keeps the previous plan's commands for its first hour. Because a held
   Heat run heats at the unit's own setting whatever the room's setpoint, the
   TV room unit kept heating a 23 °C room for an hour after vacation mode was
   switched on. When the app's vacation record says `changed` (switched on,
   off early or moved since that backend's last plan), `compileCommitments`
   releases every inverter heat-pump room heater from the held hour, so it
   follows the new plan at once. Resistive heaters keep their hold: they stop
   at the new setpoint whatever their held command. Pool, battery, car and hot
   water are unchanged. (Owner, 6 December 2026: "Just do 1 for the aircons.")

### What is built

- *Learning* (`room-rest-model/heat-pump-draw.ts`). In the room's daily refit, for
  a room heated only by a heat pump (`roomHeatedByHeatPump`), from the same stored
  hours as the room model: the hours in the middle of a run (the unit heated in
  the hour before, the hour itself and the hour after), the hour's metered kW
  against the room's temperature the hour before and the hour's outdoor
  temperature, weighted by recency as the room model is. Stored with the room's
  model as `heat_pump_draw`; the line itself and how it is read are physics
  (`planner/models/room/heat-pump-draw.ts`). Outside the room and outdoor temperatures it was
  measured over, the line is held at the nearer end; nothing is extended beyond
  what was measured. A fit that does not find the draw falling as the room warms,
  or has too few such hours to draw a line through (24) or too narrow a spread of
  room temperatures (1 °C), stores none, and the room is planned as before. That
  is a choice of fallback, not a gate: nothing is left out of a plan.
- *Planning* (`planner/heat-pump-room.ts`, called from `rules-room-services.ts`).
  A room whose only heater is a heat pump with a stored draw response, and whose
  heater reaches the room without delay, is planned by an exact search over
  heat/off per quarter, on a 0.05 °C grid of room temperature and the unit's
  heating state in the quarter before. Comfort shortfall is weighed far above any
  price, as in every room; then the electricity at the quarter's price (forecast
  surplus solar at the export price); then 1.5 kWh at the quarter's import price
  for each start. The forward pass works each quarter out again at the room's
  exact temperature. Retained and committed quarters keep their instruction. The
  room's power ceiling admits the most the line ever draws; the household's
  remaining headroom still applies. Any other heat pump room is planned as before.
- *The unit's state at capture* comes from the room's last day of metered quarters
  (the run already read for "The planned draw"). Where nothing is known the unit
  is taken to be heating, so the plan's first quarter is never charged a start it
  may not make.
- *The comparison with the room left to its thermostat* follows the same draw
  response, heating whenever the room is under the quarter's target.
- *The plan records* `heating_model_use` source `heat_pump_response` for the
  heater, with the stored fit's revision.

### Evidence it was decided on (private; figures kept outside this repository)

A private replay of the owner's 4 December plan and three weeks of the units'
history at their own setting, written up beside the replay:

- Both units draw clearly less as the room warms, at a given outdoor temperature.
  A line in the room's temperature predicts held-out quarters better than the
  hour of the run does, and rolled forward over held-out runs with the stored room
  model it gave one room's run electricity to within a few per cent and the
  other's within about a tenth, that room's model warming too slowly in the first hour.
- The first quarter of a run adds only some tens of Wh. Electricity gives almost no
  reason to avoid a start; the preference has to stand on its own.
- With the Comfort ceiling kept, no start figure stopped one of the rooms being
  switched off and on many times a day; without it, a start counted at 0.5 to
  1.0 kWh gave one run per Comfort period, the room cooling in every setback, for a
  little more electricity than the most fragmented plan.

### Known approximations, not yet addressed

- The line is learned from hourly means, with the room's previous hour standing in
  for its temperature at the start of the quarter. In a fast recovery the plan
  then reads the draw slightly low.
- It is learned at one setting of the unit. If the owner changes the unit's own
  setting, the line describes the old one until enough new hours are measured.
- No first-quarter term: the first quarter draws what the room's temperature says.
- One warming per kWh whatever the load; a unit working hard has a lower COP.
- A room beside a heat pump room is still credited with the heat pump's usual
  hours, not this plan's.
- The Home Assistant app carries out decision 1 from integration 0.9.0-beta.282
  and app 0.1.0-beta.248 (5 December 2026): a room heating device whose load type
  is Inverter is switched between Heat and Off, and its temperature setting is
  never written. Before that the app set every thermostat, heat pumps included,
  1 to 2 °C above or below its own reading (the 27 November contract), which is
  what it did to both units in the night of 5 December. Floor and other
  resistive thermostats still follow that contract.
- The app's room floor and room override switch a heat pump by the room
  thermometer with a 0.25 °C deadband and no minimum run. The plan's own runs
  are not affected, but a room resting at its floor can be switched often.
- The search is in TypeScript, beside the native room kernel, so the shape can be
  revised without a kernel build. If it stays, it belongs in the kernel.
- The planner bench has no rooms, so it neither scores nor needs the start figure.

## The planned draw (built 2 December 2026)

User requirement, 2 December 2026: "The aircons are currently being planned as
a fixed energy consumption, and nothing could be further from the truth." A
heat pump draws more while it recovers from standing idle than once it runs
steadily.

What was wrong. Since 27 November room heating is a whole-quarter heat/no-heat
programme, and every heating quarter of a heat pump drew one figure: its
weather draw for the quarter's outdoor temperature (the median over days of
all its heating hours, starts and steady running mixed), or its single
running-power figure where no weather draw was attached. The start-up model
learned since 24 November (start hour, two recovery hours and steady running
per 5 °C outdoor band) was shown on the Model tab and read by nothing.

Evidence, from the owner's two heat pump rooms over the heating season so far
(measured figures are kept outside this repository): one unit runs in long
stretches and draws only a little more after a start; the other runs in short
stretches, draws far more in the hours after a start than in steady running,
and uses most of its electricity in those hours. In both, the start hour's metered
mean is often below the hour after it, because the start falls part-way
through the clock hour.

What planning does now (`planner/heat-pump-draw.ts`,
`followRunDraws` in `room-scheduling-inputs.ts`):

- A heat pump with a stored start-up model is captured with that model's
  figures per outdoor band: the hour a run starts in, the two hours after it,
  and steady running. The start hour is taken at no less than the hour after
  it. The model must have been learned on the device's present meter and
  actuator.
- A run starts with the first heating quarter after the unit has stood idle
  for a whole hour, the learner's standby hour. A shorter pause belongs to the
  run it interrupts. A heating quarter draws the figure of the hour of the run
  it falls in at the quarter's outdoor temperature, and never less than steady
  running. Each band's figures belong to the mean outdoor temperature they
  were measured at; between two bands the figure follows a straight line, and
  colder or warmer than every band that states the hour the nearest band's
  figure stands in, extended no further (changed from the nearest band's
  figure on 2 December, after the comparison below). Steady running is the model's own
  figure; where it states none, the weather draw or running power as before.
- Where the unit stood in a run at capture comes from the room's last day of
  metered quarters (under 100 W is idle), where the unit is the room's only
  heater. A quarter with no reading is unknown, never idle, so late or missing
  data cannot turn the next quarter into a start. A unit about which nothing
  is known is taken to be running steadily.
- The search chooses whole quarters and must be given each quarter's draw
  beforehand, but the draw depends on the programme. So the programme is
  searched once at steady draws; every quarter is then given the draw its
  place in that programme's runs implies (an idle quarter: what it would draw
  if turned on) and the search is repeated once. If the second programme moved
  a run, it is carried through the room at the draws its own runs imply. The
  published power, temperature and comfort therefore always belong to the
  published programme. A second search that cannot be made keeps the first
  programme; nothing here takes a room out of a plan. The solver is unchanged.
- The room's power ceiling admits a start. The plan records, per quarter,
  which hour of the run and which band its draw came from
  (`heating_model_use`, source `heat_pump_run`). The device's Model tab shows
  the figures under "Draw the plan counts on", from the function planning
  reads them with.
- The comparison with the room left to its thermostat follows that
  thermostat's own runs, so a plan is not credited for starts it also makes.
- Cost: one more search for each room with such a heat pump, nothing for any
  other room. Measured on the synthetic nine-room, three-day CPU fixture with
  every room given a heat pump: about 20 ms more per room on the baseline
  machine. `deno task test:planner-handler-cpu` passes unchanged.

Known approximations, not yet addressed:

- The room model credits a start's electricity with the same warming per kWh
  as any other. A unit working hard has a lower COP.
- The figures are hourly, learned while the unit held a setpoint under its own
  thermostat. Under whole-quarter commands the unit may be asked for heat in a
  different pattern; the hour of the run is the nearest thing measured. How
  hard an inverter works really follows from how far the room is below its
  setpoint, which is the room model's side of the problem.
- A start's peak power (also in the start-up model) is not reserved against
  the house limit; only the hour's mean draw is planned.
- A room planned on its measured electricity (no stored room model), and a
  heating quarter retained from an accepted plan in such a room, still use
  the weather draw.
- The earlier connected-network stages, which planning no longer reaches,
  take every heating quarter at the steady figure.

## Planned against metered, hour by hour (2 December 2026)

The owner's second step: before anything else is changed, see how much of the
heat pumps' error is the start and how much is the outdoor temperature.

`scripts/heat-pump-evaluate.ts` reads a home's "Download every room's hourly
history" export (private; it and the script's output stay outside this
repository) and answers two questions separately, each on rolling held-out
weeks predicted from the history before them:

1. Given the hours a unit ran, is the planned draw right? The meter against
   the draw as planned until 2 December (one figure per outdoor temperature)
   and since (by the hour of the run), by the hour of the run, by outdoor band
   and by week, with the planner's own functions.
2. Given the temperatures a room reached, does the room model ask for the
   electricity the meter shows, and does that change with the day's outdoor
   temperature? Every room with a heater is listed; the rooms without a heat
   pump are the control.

        deno run --no-check --allow-read scripts/heat-pump-evaluate.ts <export.json> --rooms KEY[,KEY…] [--weeks N] [--location LAT,LON]

What it showed on the owner's home over ten weeks (the figures are with the
owner, not here):

- **The start is the smaller part.** Over the hours the units ran, one figure
  per outdoor temperature was already close to the meter in total. Its error
  is in the shape. For the unit that runs in short stretches it is far too low
  in the hour after a start and far too high in steady running; following the
  run removes most of both and lowers the hourly error. For the unit that runs
  most of the day there is little shape to gain.
- **Figures that step at band edges cost what the run gains.** For the
  long-running unit the run-following draw was slightly worse hour by hour
  than the flat one, which is a line between points: a unit's draw changes a
  great deal across one 5 °C band. The figures are now read as a line between
  the bands. On the same weeks the run-following draw is then as good as the
  flat one hour by hour for the long-running unit and clearly better for the
  short-running one, and better than the flat one in steady running for both.
- **The start hour reads high by construction.** A metered start hour begins
  part-way through; the plan counts a whole hour of starting, but only for the
  quarters it heats. Hourly data cannot settle which is right.
- **Both draws read high in the mild weeks and low in the newest, coldest
  ones.** Every draw figure weighs last winter equally with this autumn, and
  the house changed in between. Not addressed.
- **The outdoor temperature is the larger part, and it is on the room model's
  side.** In both heat pump rooms the room model asks for clearly more
  electricity than the meter on mild days and less on cold days, band by band
  in order. The rooms with resistive heaters show no such order: the one with
  the most heating is level across the bands and the smaller ones scatter in
  both directions. That is what a heat per kWh that falls in the cold looks
  like, and it is the evidence the proposal below was waiting for.

## The problem

The [room model](room-rest-model.md) gives each heater one learned number,
the room's warming in °C per kWh of electricity. For a resistive heater that
is right: one kWh is one kWh of heat in any weather. For an air-to-air heat
pump it is not. Its heat per kWh (the COP) falls as the outdoor temperature
falls, so one number learned over mild and cold weather is too high on cold
days, and the model then expects too little electricity when it is cold.
"Heater lift is constant" is listed under the model's known approximations.

## Evidence (1 December 2026)

- The owner's home has two rooms heated by air-to-air heat pumps. Over 24 to
  30 November, each room fitted only on the history before, both were under
  the meter: by 11 % and 18 %, the second by about 2 kWh on every day.
- In the first of them the stopped-thermometer stretch of September and
  October had been left out of the fit (see "Stuck means stuck" in
  [room sensor inputs](room-sensor-inputs.md)). With those hours back, its
  electricity went from about right to 11 % under, and on the 14-day check
  from 10 % to 23 % under, while its day-ahead temperature forecast did not
  change. The hours added are mild weather with the heat pump heating. They
  raised the learned °C per kWh and slowed the room's cooling, which is what
  a constant term does when part of its data has a higher COP.
- The resistive rooms did not change in the same way.

## The owner's question, and the answer

"We have empirical measurements of the energy consumption at different
temperatures. Why is the model only using a single consumption figure?"

Because the model was built on 29 November with one heater number per room,
to stay simple and explainable, and the outdoor dependence was set aside as
an approximation. The measurements at different outdoor temperatures are
used, but only through the room's losses: a colder day needs more heat. What
one kWh buys does not depend on the weather in the model. The data can learn
it: each heat pump room has over 4,000 heated hours across a wide range of
outdoor temperatures.

## Proposal

The heater term becomes the heater's electricity times a heat per kWh that
depends on the outdoor temperature, learned from the room's own history:

    heater · S   →   (a + b · T_outdoor) · S

- `a` and `b` are learned like every other coefficient. The heat per kWh must
  stay positive over the outdoor temperatures the room has seen; outside them
  it is held at the nearest end, and the planner is told (a rule of ours never
  fails a plan).
- Shown in plain figures: the room's warming per kWh at a mild and at a cold
  outdoor temperature, for example "1.9 °C per kWh at +5 °C, 1.3 at −10 °C".
- In planning, the cost of holding a temperature then depends on the forecast
  outdoor temperature, so a plan can prefer the milder hours for a heat pump.

## The risk, and how it is to be judged

The model has been made worse twice before by additions that did not make it
more accurate. A term that grows with the cold can take up errors in the
room's loss to outdoors instead of the heat pump's efficiency, since both
change with the outdoor temperature.

Before it is built, on the same walk-forward review as "Review of the whole
model" in the room model:

- electricity error per room, with the heat pump rooms and the latest week
  shown separately, and the day-ahead forecast error;
- the learned `b` for every heater. Resistive heaters are the control: their
  `b` must come out near zero. If they show a slope too, the term is absorbing
  something else and is not kept;
- whether the learned curve has the shape of the manufacturer's (below).

## Heat per kWh by outdoor temperature (built 2 December 2026)

The proposal above, built as the owner's third step and judged as the section
before this one requires.

**What the fit does** (`room-rest-model/fit.ts`, `heater_follows_outdoor`).
For a heat pump room the heater term is a line over the outdoor temperatures
the heater has run in:

    heater · S   →   (a + b · (T_outdoor − T_cold)) · S

- `T_cold` and `T_warm` are the ends of the outdoor temperatures of the
  heater's heated hours, with a twentieth of those hours left out at each end
  so one freak hour does not set them. `a` is the warming per kWh at `T_cold`;
  `b` is how much more for every °C above it, up to `T_warm`. Both are
  nonnegative like every other coefficient, so the warming per kWh is never
  negative and never rises with the cold.
- Outside that range the figure is held at the nearer end, in the fit, in
  every figure shown and in planning. A plan whose forecast is colder than
  `T_cold` carries a note naming the room and both temperatures
  (`room_heater_outdoor_range`): it then counts on more heat per kWh than a
  colder day gives. Nothing is left out of the plan for it.
- Until heating is measured across outdoor temperatures the default is no
  line: one figure, as before. The default counts as one hour of full-power
  heating at the warm end (`DEFAULT_OUTDOOR_WEIGHT_H`). A heat pump mostly
  draws far below its largest hour, so that one hour outweighs many ordinary
  ones. A heater that never ran, or ran at one outdoor temperature only, has
  no line. A fit that finds no slope stores none, and is then the model a
  resistive heater gets.
- Which rooms: those in which every heater set up is an inverter load, the
  definition the start-up model already uses (`roomHeatedByHeatPump`). A room
  with another kind of heater on the same meter keeps one figure: its
  electricity is a mix. If the setup cannot be read the room is fitted with
  one figure, as before. A resistive heater is never offered the line: its
  kWh is a kWh of heat in any weather.
- The stored model carries the line (`heater.outdoor`); a fit stored before
  this has none and plans as before until its daily refit.
- Shown on the room's Model tab as two figures, the warming per kWh at the
  warm and at the cold end (since 4 December 2026 rounded, in one short line;
  the separate box for the unit's learned draw was removed from the tab at the
  owner's request, and the draw is still planned with).
- In planning the room form already had a heater gain that follows the outdoor
  temperature (`roomHeaterGain`); it gained the range it is held over. The
  planner's kernel reproduces the model to 1e-9 °C from far colder to far
  warmer than the range. The solver is unchanged. With a delayed heater the
  planner prices stored heat at the temperature it was delivered at and the
  room model at the present one; air-to-air heat pumps have no delay.

**How it was judged.** Fourteen rolling held-out weeks on the owner's home,
each fitted only on the history before it, with the line fitted for every
room as the control (`scripts/heat-pump-evaluate.ts`, second table). Two
scores, as in the review of the whole model: the electricity the model says
the measured temperatures needed against the meter, per day on which the
heater ran, and the day-ahead temperature forecast given the electricity that
was used. The figures are with the owner, not in this repository.

- *Both heat pump rooms improve on both scores.* The electricity error per
  heated day falls by about a third in each, and the day-ahead forecast error
  by about a tenth. The misfit by outdoor band, more than the meter on mild
  days and less on cold ones, mostly closes.
- *The lines have the shape of a heat pump's.* Each room's warming per kWh at
  the warm end is between one and a half times and twice its figure at the
  cold end, two to three per cent of the warm figure per °C. The line learned
  week by week is steady and grows a little as colder weeks arrive.
- *The control mostly holds, not entirely.* Of the eight rooms with resistive
  heaters, five are given no line at all and the one with the most heating a
  level one. Two bedrooms are given a line about half as steep as the heat
  pumps', with a small gain in electricity and none in the forecast, and the
  kitchen, which has the least heating and stands beside a heat pump room, a
  steep one. So part of what the line takes up in a heat pump room may also
  be something other than the heat pump's efficiency. Production does not
  offer the line to those rooms; what it is taking up in them is not known.
- *One room's coldest days get worse.* In the room whose heat pump runs in
  short stretches the model with one figure was right on the coldest days and
  far too high on mild ones; the line trades some of the first for most of
  the second.
- *The default's weight was chosen on these same weeks.* With no default the
  line was steepest and best overall but overshot the newest, coldest week in
  that room severalfold; with 3 or 24 hours most of the gain was lost. One
  parameter, four values tried. It should be looked at again when a winter of
  cold weeks has been measured.

**Not addressed.** The manufacturer's curve has not been found, so the learned
shape is checked against no datasheet. The run-following draw and this line
were judged apart; a plan now uses both, and how they do together is to be
read from the test site's plans against the meters.

## The manufacturer's data

The owner uploaded the heat pumps' performance tables (COP, heat output and
input power at a range of outdoor temperatures, heating and cooling) to the
first version of the website. They were stored in `device_profile_points`
(`temp_c`, `cop`, `capacity_w`, `input_power_w` per profile; created by the
migration of 22 February 2026). That table is empty on the test database. The
data may still be on the production database or on the original backend the
first site used; not yet looked for there (the owner's sign-in is needed).

Uses, once found:

- a check on the learned curve: its shape, not its level, since the room
  receives only part of the heat the unit delivers;
- a starting value for a heat pump with little measured heating, in the same
  way as the 1 °C per hour default for a new heater.

## Related, already recorded in the room model

- A heat pump warming the room beside it ("Why a connection cannot carry a
  neighbour's heat pump"); not built, those rooms are 4 % of the heating.
- Heat pumps whose heating direction was not recorded: counted as heating
  outside summer (done).
- A heat pump on fan beside a lit fire: no handling needed.
- Days lost from scoring when a heat pump's electricity is missing (8 and 13
  hours on two days in the week to 30 November).
