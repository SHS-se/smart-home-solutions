# Room sensor inputs: backup thermometer and humidity

Owner requirements, 29 November 2026. Not started. This spans the SHS app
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

## Open points to settle when planning

- How the app decides the primary has a problem (unavailable, unmoving for how
  long, and when it returns to the primary).
- The shape of the source flag and humidity in the upload contract, and how
  older app versions and stored history without them are read.
- What counts as a humidity jump, stated as a rule that is the same for every
  room.
