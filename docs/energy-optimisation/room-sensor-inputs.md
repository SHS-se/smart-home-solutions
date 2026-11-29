# Room sensor inputs: backup thermometer and humidity

Owner requirements, 29 November 2026. Decided the same day (see "Decisions"); not built. This spans the SHS app
(`shs-ha-integration`), the upload contract and the room model, and must be
planned against the app repository's own `AGENTS.md` before any change there.

## Why

- A room's thermometer can fail. A flat battery left one room's temperature
  mostly missing, and that room is the main influence on a neighbouring room, so
  both rooms' models suffered. The app already warns about long periods of
  unmoving temperature.
- Showering and bathing warm a bathroom without its heater. The model sees
  unexplained warmth and, when the heater is running, credits the heater. A
  humidity spike marks these periods clearly.

## Requirements

### Backup temperature sensor

1. An optional "backup temperature sensor" per room in the SHS app, added
   through "Add a setting", with helper text under the field saying when to use
   it.
2. **The app resolves primary against backup.** The backend receives one room
   temperature and never has to choose between sensors.
3. The app uses the primary sensor and fails over to the backup when it detects
   a problem with the primary.
4. The two sensors will differ in calibration, so a switch produces a
   temperature jump. The app tells the backend whether each reading came from
   the primary or the backup sensor, so that the model can handle a sudden
   shift at the switchover instead of treating it as heating or cooling.

### Humidity sensor

1. An optional humidity sensor per room in the SHS app, added through "Add a
   setting", with helper text under the field.
2. It should be added only where heat and moisture arrive together, such as a
   bathroom or a pool room. The helper text must say so.
3. The app sends the room's humidity to the backend with its temperature.

### Model use (website repository)

- Hours in which a room's humidity jumps are left out of learning and of the
  held-out check, and the Model tab says how many were left out.
- A change of temperature source is a known discontinuity: the step across it
  is not evidence about the room.

## Decisions, 29 November 2026

Settled from the two repositories' code and the home's own data. Nothing here
is built. Each is a proposal the owner can change before the app work starts.

### What the model already does without the app

A thermometer that repeats one reading for 12 hours or more is treated as
missing ([room model](room-rest-model.md), "Thermometers that do not move").
That repaired the room whose thermometer had failed, and it protects a
neighbour from a dead reading. It does not give the room a temperature while
its thermometer is dead; the backup sensor does.

### When the primary has a problem

**Rejected by the owner, 29 November 2026 (evening):** the first proposal here
switched to the backup when the primary had no reading or had not moved for 12
hours. Twelve hours is too slow, and a backup that has itself failed is not
noticed at all. Two thermometers in one room should move together, so a
failure should show in far less time.

**Agreed by the owner the same evening:** a room has a group of temperature
sources, any number of them, checked against each other all the time. No timer
is involved.

Owner's extension: the more sources the better. Several thermometers filter
out what is not the room, such as a candle, a sensor being moved or one held
in a hand while its battery is changed, and thermometers spread across a room
give a truer room temperature than one. So the group is not a primary with
spares. The room's temperature is formed from every healthy source, each with
its steady offset removed; with three or more, a source that departs from the
others is left out until it returns, whether it is stuck or disturbed. With
two, a disagreement can be seen but only a stuck source can be told from a
live one. How sources of different coarseness are combined is not settled: one
that reports in 1 °C steps would make a plain average jump.

- A source is stuck when it has not changed while another source in the same
  room has moved by more than a tolerance since the stuck one last changed.
  The error a stuck source can cause is therefore bounded by the tolerance,
  not by a duration: detection is slow only while the room itself is still,
  when the stuck value is still nearly right.
- It applies to every source alike. A stuck backup is reported at once, so the
  redundancy is restored before the primary fails too.
- With every source stuck or unavailable no reading is sent. The interval is
  missing, not carried forward. The model's 12-hour rule stays as the last
  resort for history and for rooms with one thermometer.
- The steady offset between sources is learned while both are healthy and
  applied on a switch, so the room's temperature does not jump. The origin is
  still sent.
- It is evaluated on Recorder statistics, so replaying retained history gives
  the same answer and rebuilds past dead periods where a second sensor
  recorded them.

Checked against a day of two sensors in one room, a thermometer and a smoke
alarm's own: they differed by a steady 0.1 °C; on 15-minute and hourly means
they stayed within about 0.55 °C of each other nine times in ten and within
1.0 °C at worst, during fast heating, because the coarser one reports only on
a 1 °C change or once an hour. With the tolerance at 0.8 °C on 15-minute
means, a thermometer frozen at 40 different moments of that day was noticed
after 1.8 hours at the median and 4.4 at worst, and within half an hour when
heating was running. The tolerance has to be about the coarser sensor's
reporting step.

Limits found the same day: only a third of the home's modelled rooms have a
second thermometer today, and of the two dead periods in the stored history
one can be rebuilt from a second sensor's statistics and the other cannot.

### A room's temperature is anchored, not averaged

Measured on 29 November: three sensors in one bedroom read 20.0, 20.9 and
24.4 °C at the same time, and exchanging one for another moved that room's
stored temperature by 0.9 °C overnight, which the resting-temperature model
took for the room cooling.

So the group's value is not the mean of whatever sources are present. Each
source has a learned steady offset to the room's reference, and the value is
the agreement of the offset-corrected sources. Adding, removing or losing a
source must not move the value. A source that replaces another with no overlap
has no offset to learn from, so the app keeps the old source in the group for
as long as it still reports, and a replacement with no overlap at all is sent
as a new reference so the model can treat the step as a change of instrument
and not of the room.

### Knowing which instrument a reading came from (proposed, not decided)

Raised by the owner on 29 November: the app could remember what was entered so
an exchange is known, but then a wrong entry is recorded as faithfully as a
right one, and nothing says which is which.

Proposed answer: do not judge an entry against another entry. Judge each
sensor against the room's own heater, whose meter is the one thing known to be
in the room.

1. **Readings carry their instrument.** The app records which Home Assistant
   entity and device a room's reading came from and since when, and sends a
   change of instrument with the history. Nothing is overwritten, so a wrong
   entry can be withdrawn later with the hours it produced.
2. **An exchange needs no correction, only a marker.** A steady offset `b` in
   a room's thermometer adds `b` times the room's return rate to the constant
   term and changes nothing else. One constant per instrument absorbs an
   exchange exactly without knowing the offset or which sensor is right.
3. **A sensor is accepted when it answers the room's heater.** A sensor in the
   room warms when the heater runs. One that does not, or that follows the
   outdoor temperature, is shown beside the room as a warning with one
   question, and its hours are left out while the room keeps the model it had.
4. **A sensor moved without a change in settings** shows as a step against the
   room's neighbours and against its own heater response. The same warning
   asks; the model does not decide silently.

### What the app sends

The room keeps one identity. Readings resolved from the backup are sent as the
room's temperature under the room's existing source key, so the website's
source rules need no change and never see two sensors. Two optional fields per
observation:

- `room_temperature_origin`: `"backup"` when the interval came from the backup
  sensor; absent otherwise.
- `room_humidity_pct`: the interval's mean relative humidity; absent when the
  room has no humidity sensor.

The room's entry in the home's thermometer readings, which is what a
neighbouring room sees, carries the resolved value in the same way.

The website's parser ignores fields it does not know, so the app can send them
before the website stores them, and history and app versions without them read
as primary and no humidity. Following the heat pump peaks, the website stores
them in their own table, apart from the room evidence, so they never advance
the existing learner's clock; the room archive's change listing reads that
table's own clock.

### What counts as a humidity jump

Checked against ten days of a heated bathroom's humidity: showers show as a
rise of 10 to 20 percentage points in the hourly mean within the hour, falling
back over two to three hours; ordinary drift stayed under 3 points an hour and
about 5 over three hours.

Rule, the same for every room: an hour is left out when its humidity is 8
percentage points or more above the lowest of the three hours before it. The
hour's humidity is its highest native-interval mean, so a shower late in the
hour is not averaged away. The rule is relative, so a pool room that is always
humid is not excluded wholesale.

### Model use

- The hourly history gains the hour's humidity and the share of the hour that
  came from the backup sensor.
- A step between two hours is left out of the fit and the held-out check when
  either hour is a humidity jump, or when the temperature source changed
  between them.
- The Model tab says how many hours each rule left out.

### App work, in order

1. Two optional room settings under "Add a setting", each with helper text:
   backup temperature sensor, and humidity sensor ("only where heat and
   moisture arrive together, such as a bathroom or a pool room").
2. Resolve primary against backup in the heating history capture and in the
   live room temperature, by the rule above.
3. Send the two fields. Bump the manifest and, since the core changes, the app
   version.

This publishes to the running home on push, so it is the owner's to start.
