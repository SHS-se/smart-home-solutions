# Air-to-air heat pumps in the room model

Status: opened 1 December 2026 at the owner's request, as a proposal. On
2 December the owner asked for the heat pump planning to be fixed, in this
order: the planned draw follows the unit's runs (built, "The planned draw"
below); planned and metered electricity are compared hour by hour (done,
"Planned against metered" below); then the outdoor-temperature term in the
room fit (built, "Heat per kWh by outdoor temperature" below).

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
  warm and at the cold end, with one sentence saying why.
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
