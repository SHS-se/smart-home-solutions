# Air-to-air heat pumps in the room model

Status: proposal, not built. Opened 1 December 2026 at the owner's request.
The owner's priority for now is the rooms with resistive heaters; this note
keeps what is known about the heat pump rooms so it is not lost.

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
