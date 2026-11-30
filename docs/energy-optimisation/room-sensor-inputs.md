# Room sensor inputs: backup thermometer and humidity

Owner requirements, 29 November 2026. Decided the same day (see "Decisions").
Built on 30 November: an exchanged thermometer is aligned when the website
reads a room's history (see "An exchanged thermometer"). Not built: the group
of sources and the humidity sensor, which are app work. This spans the SHS app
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

### Knowing which instrument a reading came from

Raised by the owner on 29 November: the app could remember what was entered so
an exchange is known, but then a wrong entry is recorded as faithfully as a
right one, and nothing says which is which. The owner accepted the four points
below on 30 November, with one condition: keep the data compact, no new
identifier on every reading, and fill in the past.

What already existed, found on 30 November when the two repositories were read
for this work:

- **Every native reading already names its thermometer.** The app sends
  `source_key`, a digest of the Home Assistant entity, with each observation,
  and the website stores it. Nothing new is needed per reading.
- **Dated assignments already exist.** The website keeps, per room, which
  entity served it between which dates (`energy_heating_history_sources`), and
  the app replays those dates from the right entity. That is why a room whose
  thermometer was exchanged in November still has its earlier history from the
  earlier thermometer. The rows are entered by hand in the database; nothing
  creates one when a setting changes.

The four points and where each stands:

1. **Readings carry their instrument.** Already true on the wire and in the raw
   observations. The room's stored hourly history now keeps it too: eight
   characters per room and day, and an hour of the day only on a day when the
   thermometer changed. Built. Still to do: the app writing the dated
   assignment itself when the room's thermometer is changed in its settings,
   so no row is entered by hand.
2. **An exchange needs no correction by the owner, only the marker.** Built,
   see "An exchanged thermometer" below.
3. **A sensor is accepted when it answers the room's heater.** A sensor in the
   room warms when the heater runs. One that does not, or that follows the
   outdoor temperature, is shown beside the room as a warning with one
   question, and its hours are left out while the room keeps the model it had.
   Not built. Until it is, a step of more than 5 °C at an exchange is not
   treated as a difference between two thermometers in one room and shifts
   nothing.
4. **A sensor moved without a change in settings** shows as a step against the
   room's neighbours and against its own heater response. The same warning
   asks; the model does not decide silently. Not built.

### An exchanged thermometer (built, website, 30 November)

Decision: the history is shifted, the model is not changed. The first design
gave the fit one constant per instrument. Both were tried on the stored history
of the bedroom whose thermometer was exchanged on 9 November, for the fortnight
that followed:

| | Electricity, model minus meter | Day-ahead forecast |
|---|---|---|
| As stored | −18 kWh on 30 | 0.51 °C, worse than "unchanged" (0.44) |
| One constant per instrument | −8 kWh | 0.31 °C |
| Earlier readings shifted by the step | −5 kWh | 0.29 °C |

The shift is at least as good, adds nothing to the model, and leaves a new
thermometer usable from its first hour, where a new constant would start with
no readings behind it.

How: a room cannot move far in an hour, so the step from the old thermometer's
last hour to the new one's first, less what the room itself did over that
hour, is the difference between the two. What the room itself did is taken by
whichever of four rules was closest for the same hours on the seven days
before: the same hours on earlier days, the hour before carried forward, the
hour after carried back, or the mean of those two. Checked by adding a known
0.9 °C at 17,935 random hours of the home's stored history: read back to
within 0.07 °C at the median, 0.31 °C nine times in ten and 0.93 °C in the
worst hundredth. Comparing several hours each side was tried and is worse (two
hours each side: 0.49 °C nine times in ten; six hours: 0.80). On the real
exchange it reads −0.89 °C; Home Assistant's statistics for the two sensors
show about 0.9 °C on every day since.

Rules:

- The shift is applied when the history is read, to every earlier hour. The
  stored hours stay as measured, so a better rule later needs no migration.
- An hour read partly by each thermometer is a reading of neither and is not
  stored.
- When the old thermometer's last reading and the new one's first are more than
  three hours apart, or the step is more than 5 °C, nothing is shifted and the
  Model tab says the difference could not be measured.
- The Model tab says when the thermometer was exchanged and by how much the
  earlier readings were shifted.
- Limit: a connected room's thermometer being exchanged is not aligned in its
  neighbours' histories. No such case is in the stored history.

The past is filled in by the stored days being reduced again, which every room
does once on its next view.

On the test site, 30 November: all twelve modelled rooms have been reduced
again with nothing pending and none failed. One exchange is in the stored
history, the bedroom's on 9 November, read as −0.89 °C; no other room reports
one. That room's check for the fortnight to 29 November went from 0.51 °C
(worse than "unchanged") to 0.29 °C (better than "unchanged", 0.38), and its
electricity from 18 kWh under on 30 to 7 under.

Across the whole walk-forward review the change is small, as one exchange in
one room must be: 2,296 to 2,291 kWh of absolute error, 11.9 to 11.7 % in the
rooms that heat. In that bedroom the fortnight after the exchange goes from
−18 to −5 kWh and the fortnight containing it from +3 to +10: the step had
been hiding part of that fortnight's error. The repair matters for the
forecast the room gets now, not for the year's score.

### What the app sends

Superseded on 30 November. The text that stood here described a primary sensor
with one backup and a `room_temperature_origin` field; the owner rejected that
design the evening it was written.

For the group of sources the wire does not change. The app resolves the group
and sends one room temperature under the room's existing `source_key`, which
stays the digest of the room's own "Room temperature" sensor. The website
never sees the other sources. The room's entry in the home's thermometer
readings, which is what a neighbouring room sees, carries the resolved value
in the same way. Adding or removing a source changes the capture's identity,
so the app sends its retained history again once by the mechanism it already
has, and a dead stretch that another source recorded is rebuilt.

Humidity, when it is built: `room_humidity_pct`, the interval's mean relative
humidity, absent when the room has no humidity sensor. The website's parser
ignores fields it does not know, so the app can send it before the website
stores it.

### The group of sources: what is settled and what is not

Settled on 30 November from what the two repositories already do. Each can be
changed by the owner before the app work starts.

- **Setting.** The room keeps its "Room temperature" sensor. One new optional
  setting, a list: "More thermometers in this room".
- **A source counts from when it was added.** A thermometer added to a room
  today may have been somewhere else last month, as one was in this home. So
  its readings are used from the time it was added, unless the owner gives an
  earlier "in this room since" date. The wrong default the other way would
  bring another place's temperatures into the room's past.
- **Coarse sources watch, fine sources measure.** Most second thermometers in
  the home are smoke alarms that report once an hour or on a 1 °C change. On a
  measured day one stayed within 0.55 °C of the room's thermometer nine times
  in ten and 1.0 °C at worst, during heating. Averaged in, it would add that to
  the room's temperature exactly when the heater's effect is being measured.
  So a source that reports coarsely checks the others and stands in when no
  fine one is healthy, and does not enter the value while a fine one is.
  Fine sources are combined: the mean of two, the median of three or more,
  each with its steady offset removed.
- **Offsets.** The median difference over the trailing seven days of hours in
  which both sources were healthy, recomputed from Recorder statistics in each
  capture so that replaying history gives the same answer. Fewer than 24 such
  hours: the source only watches.

Not settled, and needing a measurement before any code: the tolerance at which
a fine source is called stuck or disturbed, on more than the one day and one
pair checked so far. The home's second sensors have a year of hourly
statistics; an export of them decides it.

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

1. The list setting "More thermometers in this room" with its "in this room
   since" date, and the humidity sensor setting, each with helper text.
2. Resolve the group in the heating history capture and in the live room
   temperature, by the rules above.
3. Write the dated assignment when a room's own thermometer is changed.
4. Bump the manifest and, since the core changes, the app version.

This publishes to the running home on push, so it is the owner's to start.
