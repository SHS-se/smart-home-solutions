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

The app uses the backup for an interval when the primary has no recorded mean
for it, or when the primary's recorded minimum and maximum have been one and
the same value for 12 hours up to and including it. It returns to the primary
at the first interval in which the primary reports a different value. The rule
is evaluated on Recorder statistics at capture, so a replay of old history
gives the same answer. Twelve hours is the model's own number; the app's
existing 24-hour flat-reading warning stays as it is.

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
