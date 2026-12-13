# Room sensor inputs: a room's thermometers and humidity

Owner requirements, 29 November 2026. Decided the same day (see "Decisions").
Built on 30 November: an exchanged thermometer is aligned when the website
reads a room's history (see "An exchanged thermometer"). Agreed on 30 November:
the app keeps the dated list of a room's thermometers (see "A moved or
replaced thermometer"). Both sides are built; the app's is not yet deployed to
the home, and the acceptance test there has not been run. Agreed on 30
November (evening): how a room's group of thermometers forms one temperature
(see "How the group forms one temperature"). Built in the app that evening
for the room's history, and not yet deployed to the home: see "The group as
built". Not built: the group in the live temperature that heating control
reads, and the humidity sensor. This spans the SHS app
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

### More than one thermometer in a room

The first form of this requirement, a primary sensor with one backup and a
failover between them, was scrapped by the owner (rejected 29 November,
confirmed 30 November). What replaced it:

1. An optional list of further thermometers per room in the SHS app, added
   through "Add a setting", with helper text under the field saying when to
   use it.
2. **The app resolves the group.** The backend receives one room temperature
   and never has to choose between sensors.
3. No single thermometer failing leaves the room without a temperature, and a
   failure is noticed in far less than 12 hours.
4. A source joining, leaving or failing must not move the room's temperature.

### Humidity sensor

Superseded on 3 December 2026 by [room humidity](room-humidity.md), which is
the design that was built: the wire, the storage and how the model may use
humidity. The numbered points below are the requirement as first stated.

1. An optional humidity sensor per room in the SHS app, added through "Add a
   setting", with helper text under the field.
2. It should be added only where heat and moisture arrive together, such as a
   bathroom or a pool room. The helper text must say so.
3. The app sends the room's humidity to the backend with its temperature.

### Model use (website repository)

- Superseded on 3 December 2026 ([room humidity](room-humidity.md)): a
  bathroom's humidity jumps are used only if that improves held-out results.
  As first written: hours in which a room's humidity jumps are left out of
  learning and of the held-out check, and the Model tab says how many were
  left out.
- An exchanged thermometer is a known discontinuity: the step across it is
  not evidence about the room (built, see "An exchanged thermometer"). A
  switch inside a room's group is resolved by the app and is not visible to
  the website.

## Decisions, 29 November 2026

Settled from the two repositories' code and the home's own data. Nothing here
is built. Each is a proposal the owner can change before the app work starts.

### What the model already does without the app

A thermometer that repeats one reading for 12 hours or more is treated as
missing ([room model](room-rest-model.md), "Thermometers that do not move").
That repaired the room whose thermometer had failed, and it protects a
neighbour from a dead reading. It does not give the room a temperature while
its thermometer is dead; a second source in the room's group does.

### When a source has a problem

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
live one. How sources of different coarseness are combined was settled on 30
November: see "How the group forms one temperature".

- *Superseded on 1 December (see "Stuck means stuck"):* a source is stuck
  when it has not changed while another source in the same room has moved
  by more than a tolerance since the stuck one last changed. The error a
  stuck source can cause is therefore bounded by the tolerance, not by a
  duration: detection is slow only while the room itself is still, when the
  stuck value is still nearly right.
- It applies to every source alike. A stuck source that only watches is
  reported at once, so the redundancy is restored before a measuring one
  fails too.
- With every source stuck or unavailable no reading is sent. The interval is
  missing, not carried forward. The model's 12-hour rule stays as the last
  resort for history and for rooms with one thermometer.
- The steady offset between sources is learned while both are healthy and
  applied on a switch, so the room's temperature does not jump. Nothing about
  the switch is sent (see "What the app sends").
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
   thermometer changed. Built. The app writing the dated assignment itself is
   designed in "A moved or replaced thermometer" below.
2. **An exchange needs no correction by the owner, only the marker.** Built,
   see "An exchanged thermometer" below.
3. **A sensor is accepted when it answers the room's heater.** A sensor in the
   room warms when the heater runs. One that does not, or that follows the
   outdoor temperature, is shown beside the room as a warning with one
   question, and its hours are left out while the room keeps the model it had.
   Not built. The owner wants it (30 November); it comes after the dated
   list and is to be tested on the home's history before any code, because
   rooms whose heater hardly runs give it little to judge by. Until it exists,
   a step of more than 5 °C at an exchange is not treated as a difference
   between two thermometers in one room and shifts nothing.
4. **A sensor moved without a change in settings** shows as a step against the
   room's neighbours and against its own heater response. The same warning
   asks; the model does not decide silently. Not built. A first form of the
   warning needs no statistics and is part of the design below: Home Assistant
   assigning the room's thermometer to another room.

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

### A moved or replaced thermometer: the app keeps the dated list (agreed and built 30 November; app not yet deployed)

**What happens today,** read from both repositories on 30 November. The room's
thermometer setting means "this is the room's thermometer and always was":

- The app stores the Home Assistant entity name as text and derives each
  reading's `source_key` from that name. Nothing records when the setting
  changed.
- A changed setting changes the identity of the app's history capture, for
  every room, because the capture's signature holds every room's thermometer.
  The app sends its retained history again, up to 400 days, reading the room's
  temperature from the new entity for all of it.
- The website qualifies a room's readings against the thermometer in the app's
  current room catalogue. Readings from the previous thermometer stop counting
  (they stay stored), and the new one's past, wherever it was, becomes the
  room's past. The change also moves the assignment clock, so every room's
  stored days are reduced again.
- The read-time alignment above does not run. It needs the history to pass
  from one `source_key` to another, and the history now holds one.
- The one exchange in the stored history came out right only because a dated
  assignment for it had been entered by hand in
  `energy_heating_history_sources`.
- A renamed entity is not followed. The saved name no longer exists: a
  heater's device setting reports the missing entity on that field, a room
  with only a thermometer stops sending readings (no warning for it was
  found), and choosing the sensor again under its new name counts as a
  different thermometer.

**Owner's decisions, 30 November.**

1. The app owns the dated list of which thermometer served a room and since
   when. The website keeps measuring the step and shifting. The rule that only
   a hand-reviewed row may state a room's past thermometer is obsolete: the
   app owns the configuration, not the website.
2. A thermometer is the Home Assistant device, not its entity name. A rename
   is expected at a move and must not count as a change of thermometer.
3. A physical move and the change in the app should happen close together. A
   gap between them leaves readings that are not the room's, and nothing
   repairs that afterwards.
4. A warning that a thermometer appears to be in the wrong room is wanted.
5. Changes to the app repository may be pushed to `main`; the owner runs the
   deploy.

**In the app.**

- Each room has a short list, oldest first: the thermometer and the time from
  which it served the room. An entry holds Home Assistant's permanent registry
  ID for the entity, the entity name last seen, the fixed key its readings are
  sent under, and the time. One entry per change of thermometer; nothing is
  added per reading.
- The key is fixed when the entry is made. For entries made from existing
  settings it is the digest of the entity name, as sent until now, so stored
  readings keep their identity. For new entries it is the digest of the
  registry ID. A rename therefore changes nothing on the wire.
- The app follows a rename: when the entity behind a registry ID has another
  name, the saved settings that hold the old name are rewritten (the room's
  thermometer and the room's heater settings that repeat it). No entry is
  added.
- The list is written in the one place every settings save passes through, so
  a change made through the room's setting and one made through a heater's
  device setting are both recorded.
- "In this room since" is shown when the room's thermometer is changed.
  Default: now, or the time at which the app saw Home Assistant assign that
  sensor to this room, when that is earlier. A room's first thermometer counts
  for all retained history unless a date is given, as it does today, so a new
  installation starts with its history.
- The list is shown under the field. An entry can be given another date or
  removed; when one is removed the entry before it runs on to the next.
  Nothing is overwritten on the website, so a correction only changes which
  stored readings count.
- Wrong room: when Home Assistant assigns a room's thermometer to another
  room, the app shows a warning beside the room and notes the time. It keeps
  using the sensor until the setting is changed, as control continuity
  requires. The noted time is the default end of that entry.

**On the wire.** The room catalogue the app already uploads gains, per room,
`thermometers`: `[{ "id": string or null, "from": timestamp or null }]`,
oldest first. `id` is the string whose SHA-256 is the entry's key, and null for
a stretch with no thermometer; `from` null means from the beginning and is
allowed on the first entry only. The room's `source_key` stays and equals the
key of the last entry. A catalogue without `thermometers`, from an older app,
is handled as today. A list that is not sound is left out for that room, which
is then handled as today; the reply counts them as
`thermometer_lists_ignored`. It never fails the upload, which also carries the
home's readings.

**On the website.** Built on 30 November
(`20261130140000_room_thermometer_lists.sql`, the catalogue parser in
`energy-room-observations`). It changes nothing until an app sends a list.

- The list is stored with the room in `energy_room_profiles.rooms`.
- The dated assignments in `energy_heating_history_sources` are derived from
  it (`derive_room_thermometer_assignments`): one row per earlier entry, for
  the room's present thermometer and meters, with basis `app`. They are brought
  in line when the catalogue differs from the stored one and when a room's
  meter changes. Rows that already say the same are not touched, so a repeated
  catalogue moves no clock. `energy_heating_source_matches` and every reader of
  that table are unchanged, so the rule that also feeds planning's existing
  learner keeps its form: a reading counts when it comes from the thermometer
  assigned for its time.
- A list asks for nothing when it is not well formed or when its last entry is
  not the thermometer the catalogue names for the room.
- A stretch with no thermometer, and the time before a first entry that has a
  date, is a row whose observed source is the reserved name `none`, which no
  reading carries.
- The app's list is the only statement of a room's thermometers (owner, 30
  November, on seeing the first version, which left a hand-entered assignment
  in charge of the stretch it covered). A room that has a sound list loses its
  hand-entered rows that change nothing but the thermometer. Rows that change
  a meter are still entered by hand and keep the stretch they cover.
- Deriving runs inside the catalogue upload and on a meter change. A failure
  there is logged and loses neither the catalogue nor the readings.
- The rows derived from a list are not sent back to the app
  (`get_energy_heating_history_sources`). The app replays its history from its
  own list, so a change takes effect at once. The first version sent them back
  and had the app wait one exchange for its own change; with the list in sole
  charge there is no precedence left to decide in one place, and the app needs
  its own timeline anyway to know what to send again.

**Only what changed is read again.** Built on the website on 30 November
(`20261130160000_bound_thermometer_changes.sql`), on the owner's word that a
change must not have everything read and sent again.

- Every move of the assignment clock is now noted with the earliest reading
  time it can affect (`energy_heating_source_changes`). A changed catalogue
  compares the state before and after (`energy_heating_change_from`): for each
  room, the first time at which another thermometer counts. An exchange noted
  at a time T affects no reading before T. Giving an entry another date affects
  the readings between the two dates.
- The time is not known, and every reading is taken to be affected, when a
  room or a meter came, went or changed, when an assignment that changes a
  meter is involved, and for every move made by anything but a changed
  catalogue. Moves from before this existed have no note, which reads as the
  same.
- The stored hourly history asks for that time when it finds the clock moved
  (`get_energy_heating_change_from`) and reduces again only the days from it.
  Without an answer it takes every day, as before.
- Not bounded: the existing learner is still woken for every room when the
  assignments change. It has no way to refit part of a history, and it is to
  be removed (stage 5 of the room model).

**Only what changed is sent again.** Built in the app on 30 November.
Appending an entry leaves every reading before its time as it was. Each room's
upload cursor keeps the capture's identity with every thermometer left out
(`steady_signature`) and the rooms' timeline. When only the timeline differs,
the history already sent stands and sending resumes from the earliest time at
which the two timelines differ; anything else that differs sends the retained
history again, as before. The repair of the home's sensor evidence is bounded
the same way when every other sensor's facts are unchanged.

**Neighbours.** Built on 30 November. A connected room's exchange is shifted
in its neighbours' histories as well: when a room's history is read, each
connected room's own stored days say whether its thermometer was exchanged,
and its temperatures are then shifted by what those days measured
(`connectedRoomThermometers`, `shiftForThermometerChanges`). This closes the
limit stated under "An exchanged thermometer". Two limits remain: the
connected room's own stored days must be current, which today happens when
that room is viewed or exported, and the Model tab does not yet say that a
connected room was shifted.

**Filling in the past.** On upgrade the app makes each room's list from its
present setting, "from the beginning". It does not copy the hand-entered
assignment (owner, 30 November): the one exchange in the history is to be
entered again through the app, as the acceptance test of the whole path.

**Not run on this room (owner, 1 December 2026, late).** The room's earlier
thermometer is still in it and stays its probe; the thermometer that was moved
in was added as a further thermometer from the time of the move. There was
therefore no exchange of the probe to enter, and the steps below have not been
exercised on the home. They remain the test for the first real exchange.

**Acceptance test: the bedroom's exchange, entered again.** To be run after
the existing room learner is paused, not before (owner, 30 November). The
first list the app sends removes the hand-entered row, which changes the
assignments and wakes that learner for every room; its refit of one home has
taken hours and is not what this test is about. Order:

- Pause the existing learner's room refits. Done on 1 December for every home
  (owner): the old learner's room fits are switched off; see "The superseded
  room learner is switched off" in the [room model](room-rest-model.md).
- Then deploy the app and run the steps below.

Once the app's side is deployed:

1. The room's list starts as its present thermometer from the beginning. That
   list reaches the website, the hand-entered row is removed, and for a moment
   the room's past is its present thermometer's own past, which is wrong and is
   what the next steps repair.
2. In the app the room is given its earlier thermometer, the first entry is
   removed so that the earlier thermometer runs from the beginning, and the
   present thermometer is chosen again with "In this room since" set to the
   time of the physical move.
3. Expected: the readings before that time come from the earlier thermometer
   again, the Model tab reports one exchange of about −0.9 °C, only the days
   from the changes are sent and read again, and the room's check returns to
   what it was (0.29 °C day-ahead for the fortnight to 29 November).

The time of the physical move, from Home Assistant's hourly statistics: the
present thermometer read about 4 °C, outdoors, until the hour from 09:00 to
10:00 local time on 9 November and 19.8 °C in the hour from 10:00.

**A thermometer that has just been moved is still settling.** Found while
preparing that test; built on the website on 30 November (`stillSettling` in
`room-rest-model/thermometers.ts`). In its first hour indoors the present
thermometer averaged 19.8 °C and in the next 20.2 °C, while the earlier one in
the same room moved by 0.02 °C: it had come in from 4 °C and was still warming.
Entered at the true time of the move, the step at the exchange would be about
−1.3 °C, where the steady difference in the hours after is 0.8 to 0.9 °C. The
hand-entered row evidently ended later than the move.

The owner agreed on 30 November to leave the first hour out, once checked on
the stored history. The check, the same as for the alignment (a known 0.9 °C
added at 17,908 random hours of the home's stored history; error in °C at the
median, nine times in ten, and in the worst hundredth):

| First hour of the new thermometer | As it was | Always left out | Left out when it shows |
|---|---|---|---|
| Already at the room's temperature | 0.07 / 0.31 / 0.96 | 0.12 / 0.54 / 1.53 | 0.07 / 0.42 / 1.41 |
| 0.2 °C short | about 0.2 | 0.12 / 0.54 / 1.53 | 0.27 / 0.53 / 1.37 |
| 0.4 °C short | 0.55 / 0.83 / 1.24 | 0.12 / 0.54 / 1.53 | 0.15 / 0.67 / 1.44 |
| 1.0 °C short | about 1.0 | 0.12 / 0.54 / 1.53 | 0.12 / 0.55 / 1.57 |

Always leaving the hour out costs accuracy every time a thermometer was
already at the room's temperature, which is the usual case for one moved
between two heated rooms. So the rule that was built leaves the hour out only
when the readings show it, which differs from what the owner was asked: the
new thermometer's change from its first hour to its second is compared with
what the room does over those hours (the same hours on the seven days before;
without three of those, the thermometer's own next hour), and when it is more
than 0.3 °C away (`SETTLING_C`) the first hour is not a reading of the room.
It is left out and the step is measured to the hour after. 0.2 and 0.4 °C were
tried; 0.3 was the best at the median in both the settled and the unsettled
case. When an hour is already missing between the two thermometers nothing
more is left out. The Model tab says when an exchange's first hour is not
used.

The cost is in the tail: with a thermometer already at the room's temperature
the error nine times in ten goes from 0.31 to 0.42 °C, because the rule
sometimes takes a fast-changing room for a settling thermometer.

**Limits.**

- A move that the app is told about late leaves the hours in between wrong
  (decision 3). The time Home Assistant reassigned the sensor narrows that only
  when Home Assistant was updated at the move.
- The registry ID survives a rename. A device removed from Home Assistant and
  added again as a new entity is a new thermometer.
- Only thermometers are followed through a rename. A heater's actuator and
  meter entities are still saved by name.
- A wrong sensor chosen from the right room is not detected until the check
  against the room's heater exists.

**Order of work.**

1. Website, on `dev`: accept and store the list, derive the assignments, the
   neighbours' shift, and reading again only the days from a change. Done on
   30 November.
2. App, on `main`: registry IDs from the gateway, the list and rename
   following, the list in the room's settings, the warning, the upload, the
   timeline comparison. Done on 30 November; to be deployed by the owner.
3. The check against the room's heater, offline on the home's history first.

**The app's side as built (30 November).** In `shs-ha-integration`:

- `shs_core/room_thermometers.py` holds the rules, all pure: seeding, recording
  a changed setting, following a rename, another date, removal, the catalogue's
  form, the dated assignments and the timeline comparison.
- The app keeps the lists in its own record beside the settings
  (`app/shs_app/room_thermometers.py`). They are not part of the settings, so
  nothing is projected to Home Assistant and execution reads none of it. The
  record is told of every committed settings document before it is applied
  (`on_commit` of the settings writer) and can never stop a save. An unreadable
  record is set aside and rooms begin again from their present thermometers.
- On first start every room with a thermometer gets one entry, from the
  beginning, keyed by the entity name. Every identity is then what it was, so
  the upgrade sends nothing again.
- The gateway reports each temperature sensor's registry ID
  (`entity_registry_ids` in its context). New entries are keyed by it. The app
  follows a rename on each projection: the setting is rewritten to the new name
  and no entry is added.
- "In this room since" is not a field at the moment of the change. The room's
  settings list its thermometers over time under the temperature probe, and
  each entry's date can be set there, the present one included. That works for
  both ways a room's thermometer is changed, since a heated room's is edited
  through its heater's settings. An earlier entry can be removed.
- When Home Assistant has a room's thermometer in another room, the room's
  settings say so and the time is noted. It is the default end of that entry
  and the default start in the room the sensor now reads.
- Each backend is given the lists only once its reply to the room catalogue
  shows that it reads them (`thermometer_lists_ignored`). A backend that does
  not, such as production until this is promoted, goes on reading every room
  as it did before.
- A stretch of the app's own list is replayed from the right entity with the
  right key and leaves the room's meters, their power statistics and counter
  epochs alone.
- Not verified: the app's browser tests could not be built in the session's
  workspace and are left to CI, and nothing has run on the home yet.

**App work: where it went.** The places read on 30 November before the work:

- The thermometer is saved by entity name in two places: the room's setting
  (`_save_room_probe` in `app/shs_app/configuration_editor.py`, which only
  accepts a sensor Home Assistant has in that room) and the room's heater
  settings, which repeat it (`shs_core/configuration_schema.py`). Every save
  passes `commit` in `app/shs_app/configuration.py`; that is where the list is
  to be written.
- The key is computed from the name in three places, which must all take the
  entry's fixed key instead: the room catalogue (`async_room_observations` in
  `shs_core/household.py`), the capture's room binding
  (`heating_history_sources` in `shs_core/heating_history.py`) and the home's
  thermometer readings (`probe_interval_facts` in `shs_core/probe_evidence.py`).
- The catalogue upload is where `thermometers` is added, beside `source_key`.
- Replaying a dated stretch from another entity already exists
  (`heating_source_segments` in `shs_core/heating_lineage.py`), fed by the
  assignments in the exchange reply. The app is to add the stretches of its
  own list to those in the same form, with the entity's present name; a
  stretch with no thermometer reads nothing. Where a hand-entered change of
  meter covers a stretch, that row wins, as on the website.
- The capture's identity is `HeatingHistorySources.signature`, which holds
  every room's thermometer; `heating_history_window` restarts the 400 days when
  it changes. The timeline comparison replaces that restart.
- Home Assistant's registry reaches the app through the gateway's context
  (`custom_components/shs_energy/gateway.py`), which today carries room names
  and each entity's room. The registry ID of each entity has to be added
  there. The gateway already hears registry changes (`metadata_changed`) and
  only refreshes; nothing follows a rename.
- Every commit to `main` needs the manifest bump, and the app version as well
  when `shs_core` changes.

### What the app sends

Superseded on 30 November. The text that stood here described a primary sensor
with one backup and a `room_temperature_origin` field; the owner rejected that
design the evening it was written.

For the group of sources the wire does not change. The app resolves the group
and sends one room temperature under the room's existing `source_key`, which
is the key of the last entry in the room's dated list (see "A moved or
replaced thermometer"). The website
never sees the other sources. The room's entry in the home's thermometer
readings, which is what a neighbouring room sees, carries the resolved value
in the same way. Adding or removing a source changes what the room's past
resolves to from the time that source counts, and a dead stretch that another
source recorded is rebuilt. Only that stretch is to be sent again (owner, 30
November: only what changed is sent again). How the group's members enter the
timeline comparison of "A moved or replaced thermometer" is not designed yet.

Humidity was built on 3 December 2026 as its own hourly list beside the
heating history, not as a field of the room's row: see
[room humidity](room-humidity.md). As first proposed here:
`room_humidity_pct`, the interval's mean relative humidity, absent when the
room has no humidity sensor.

### The group of sources: what is settled and what is not

Settled on 30 November from what the two repositories already do. The owner
agreed the blend below that evening, on the condition that it works, and then
asked for it to be built (see "The group as built").

- **Setting.** The room keeps its "Room temperature" sensor. One new optional
  setting, a list: "More thermometers in this room".
- **A source counts from when it was added.** A thermometer added to a room
  today may have been somewhere else last month, as one was in this home. So
  its readings are used from the time it was added, unless the owner gives an
  earlier "in this room since" date. The wrong default the other way would
  bring another place's temperatures into the room's past. Not yet confirmed
  by the owner.
- **Coarse sources watch, fine sources measure.** Agreed by the owner on 30
  November (evening). The rule and the measurement behind it are in "How the
  group forms one temperature"; the figures it was built with are in "The
  group as built".
- **Offsets.** The median difference over the most recent seven days' worth of
  hours in which both sources were healthy, recomputed from Recorder
  statistics in each capture so that replaying history gives the same answer.
  The offset is kept from the last time both were healthy: a source whose
  reference has been dead for a month still stands in with the offset it had.
  As built, for up to 90 days.
  The first wording here, "the trailing seven days", could be read as dropping
  the stand-in once the reference had been dead for a week, which is the case
  the group exists for. Fewer than 24 such hours ever: the source only
  watches.

### How the group forms one temperature (agreed 30 November, evening)

The sources are not averaged.

1. **One scale.** Each further source has its steady offset to the room's
   "Room temperature" sensor removed. The room's level is therefore that
   sensor's. Further thermometers even out the room's movements; they do not
   move its level.
2. **Each source has a step.** The size of its reports while the room is
   moving, measured from its own reports. No setting says which source is
   coarse.
3. **The finest healthy sources form the value.** One: its own reading. Two:
   their mean. Three or more: their median, so that one disturbed source
   moves nothing and needs no threshold to be left out.
4. **Coarser sources watch.** They are how a stuck or disturbed fine source is
   noticed, and they stand in, offset removed, when no fine source is healthy.
5. **Nothing healthy: no reading is sent.** As above.
6. **Two sources disagree and neither is stuck.** No reading is sent for those
   intervals, so the model has a gap and not a temperature that may be wrong.
   Heating control goes on using the finer source, and a warning is shown.

Measured on 30 November on almost eight days (184 hours) of one room's raw
reports from a thermometer and a smoke alarm, which the owner exported as an
example of a fine and a coarse source:

- The thermometer reports on a change of about 0.5 °C (its larger steps have
  a median of 0.51) and otherwise irregularly, typically every 15 minutes and
  79 at the longest. The smoke alarm reports on a change of exactly 1.0 °C
  and otherwise once an hour.
- Home Assistant holds a report until the next one, so a mean runs behind a
  moving room. Against each sensor's own reports joined by straight lines,
  the hourly mean was behind by 0.13 °C while heating and 0.15 while cooling
  for the thermometer, and by 0.33 and 0.36 for the smoke alarm: between a
  quarter and a third of the step. That lag, and not the sensor's accuracy,
  is what a coarse source would add to the room's temperature, in exactly
  the hours in which the heater's effect is measured.
- The smoke alarm read 0.07 °C lower. Day by day that was between 0.00 and
  0.12.
- With the offset removed the two hourly means were within 0.10 °C of each
  other at the median, 0.36 nine times in ten and 0.71 at worst. On
  15-minute means: 0.12, 0.47 and 0.97. In the hours when the room was still
  (113 of the 184): 0.19 nine times in ten.
- A plain average of the two would have differed from the thermometer alone
  by 0.18 °C nine times in ten and 0.36 at worst, all of it in heating and
  cooling hours and in the direction of more lag. With two sources nothing
  can show that the average is the more accurate.
- Seven times both sources became unavailable in the same second and came
  back within three minutes. Six times in seven each came back showing the
  value it had before, which is Home Assistant restoring a state and not a
  report.

What a switch looks like in that room: when the thermometer fails the value
becomes the smoke alarm's with 0.07 °C added. The hourly value changes by
0.10 °C at the median, 0.36 nine times in ten and 0.71 at worst, and runs
about 0.2 °C further behind while the room heats or cools. When the smoke
alarm fails nothing changes but the warning.

Tried and not adopted: joining each source's reports by straight lines
instead of holding each until the next. The two sources then agree within
0.34 °C nine times in ten on hourly means (0.36 held) and 0.49 at worst (0.71
held). It needs the raw reports, which Home Assistant keeps for ten days by
default, so retained history could not be replayed to the same answer.

### The group as built (app, 30 November, evening)

Built in `shs-ha-integration` on the owner's word to implement it, pushed to
`main` and not yet deployed. Nothing has run on the home. A room without
further thermometers is captured exactly as before, and nothing more is read
for it, so deploying changes nothing until a thermometer is added to a room.

**What changed from the rules agreed above, and why.** Two things were found
when the rules were run on recorded sensors before the code was written.

1. *Not every sensor in a room follows the room.* Five days of hourly
   statistics of a bedroom with three sensors: the smoke alarm, on the
   ceiling, rose to 24.8 °C when the room's thermometer read 20.9, at every
   heating, and sat within 0.3 °C of it overnight. The third sensor stayed
   within about 0.9 °C of its offset. A fixed tolerance would have called
   that smoke alarm wrong at every heating and left the room without a
   reading, and standing in it would have credited the heater with twice
   the rise. So each source is tested for whether it follows the room, from
   its own history, and one that does not never forms the value.
2. *A coarse source is unchanged most of the time.* A smoke alarm that
   reports once an hour shows one value for an hour at a time. Taking "has
   not changed" as "has stopped" blamed it whenever the room's thermometer
   jumped. So a source can be called stuck only after it has shown one value
   for three hours, which neither sensor of the measured pair did while
   healthy (79 and 120 minutes at the longest). *Superseded on 13 December
   (see "Stuck time scales with the source's step"): the three hours are for
   a source that reports to 0.01 °C, and a coarser one is given longer.*

**The rules as built.**

- **Offset and spread.** For each further source, from the hours before the
  day an interval falls on, so that any capture of that interval resolves the
  same way: the median difference of its hourly mean to the room's own
  sensor, and the spread, the distance from that offset it stays within 19
  hours in 20. From the most recent 168 hours in which both had a reading,
  neither was stuck and the source counted for the room; at least 24. When
  the last 7 days do not hold 24, the 90 days before are read. Beyond 90 days
  nothing is kept: the source cannot form the value until both have run
  together for a day again. It was 60 days at first; the home's own case, a
  thermometer that showed one value for 60 days, sat exactly on that limit.
- **Follows the room:** spread of 0.75 °C or less. The measured smoke alarm
  that follows had 0.43; the one on the ceiling strays by more than three
  degrees.
- **Step:** the size of a source's changes between reports, nine times in
  ten, from a week of its raw reports, measured at most once a day and kept.
  The measured pair: 0.52 and 1.00 °C. A value Home Assistant shows again
  after an outage is no change and counts for nothing.
- **Measures:** the room's own sensor, and a further source that follows the
  room and whose step is at most 1.25 times the room's own. Others that
  follow the room stand by.
- **Stuck:** one value for longer than a source of its step is given: three
  hours for one that reports to 0.01 °C, proportionally longer for a coarser
  one (owner, 13 December; see "Stuck time scales with the source's step").
  It stays stuck until it changes. Time is the only test (owner, 1 December;
  see "Stuck means stuck"). *Superseded on 13 December: from 1 December the
  time was three hours for every source.* As first built a source was stuck only once another had also
  ranged by more than a tolerance since it last changed: its step plus twice
  the larger spread of the two, at least 1.0 °C.
- **Lagging:** a healthy source that follows the room and shows one value
  while the others say the room has moved on by more than its steps allow is
  left out while that lasts (owner, 13 December; see "A source that does not
  follow the room is left out").
- **Agreement:** two sources that follow the room agree when their
  offset-corrected readings are within three times the spread, and at least
  1.0 °C. Of three or more, one outside that of their median is left out.
  Two that disagree give no reading. (A source that has shown one value for
  its stuck time is already stuck and not among them.)
- **The value:** from the sources that measure, one alone, the mean of two,
  the median of three or more. With none healthy, from the sources standing
  by, the same way. With no healthy source that follows the room, no reading.
- **A source counts from when it was added**, unless an earlier time is
  given. One taken out keeps the time it counted for.

**Replayed on the owner's eight days** (a thermometer and a smoke alarm in
one room, the group's rules run on statistics rebuilt from the raw reports):

- Both healthy: the room's value was the thermometer's own in all 544
  quarter-hours and all 136 hours. No source was called stuck and no interval
  lost its reading.
- The thermometer stopped at 60 random moments: noticed after 3.1 hours at
  the median, 5.7 nine times in ten and 9.7 at worst, the slow ones in a
  room that was still. Until then the stopped value was wrong by 1.2 °C at
  the median and 1.9 at worst. Afterwards the smoke alarm, standing in, was
  within 0.11 °C of what the thermometer really read at the median, 0.42
  nine times in ten and 0.96 at worst.
- The smoke alarm stopped at 60 random moments: noticed every time, after
  3.9 hours at the median. The room's value stayed the thermometer's, except
  that 121 quarter-hours of some 5,700 replayed had no reading: the two
  disagreed before the three hours were up.
- The thermometer made to read as if held in a hand for most of an hour:
  those quarter-hours have no reading, and the readings before and after are
  the thermometer's.

**In the app.**

- The setting is in the room's settings, in the temperature probe's panel
  under "More thermometers in this room": it belongs to the room. The first
  build had it only there, and the owner looked for it on the heater's page,
  where a heated room's probe is edited, and found nothing. A heater with a
  room temperature now also offers "Add another room thermometer" under "Add
  a setting", which opens the room's list (built later the same evening).
  Only another temperature sensor that Home Assistant has in that
  room can be added. Each one shows what it is doing, how far it reads from
  the probe and its step, and has its own "In this room since".
- Further thermometers are a record beside the settings, like the dated
  list, in the same file. Nothing is projected to Home Assistant and
  execution reads none of it. A rename is followed. One that is made the
  room's own probe stops being a further one.
- A stopped source, two that disagree, and a room with no usable thermometer
  are each raised as a warning.
- The wire is unchanged. The resolved value is sent under the room's own key
  in the room's own row, the house temperature and the home's thermometer
  readings. Whether the room's own sensor moved is not stated for an
  interval it did not form alone.
- Adding a source sends again only from the time it counts, for the rooms'
  rows and for the home's thermometer readings, by the timeline comparison
  of "A moved or replaced thermometer". Taking one out sends nothing again.
- When the group's earlier hours cannot be read, the capture goes on from
  the room's own sensor alone and counts the failure.
- Code: `shs_core/room_thermometer_group.py` holds the rules, all pure.
  `shs_core/room_thermometers.py` holds the further sources and their
  timeline. The capture resolves them in `capture_heating_history`.

**Corrected after the first deploy (30 November, late evening).** Found once
the owner had added thermometers to several rooms:

- The room's own probe was offered as its second thermometer. A thermometer
  that also reports its internal chip temperature has two temperature
  entities under one name in Home Assistant. The gateway now says which
  device each temperature sensor is part of and which are diagnostic, and a
  sensor on the probe's own device, or a device's internal temperature, is
  neither offered nor accepted. Every sensor is shown with its entity. The
  room's own probe picker, used by a room without a heater, was missed in
  that fix and corrected on 1 December: it names each sensor with its entity
  and does not offer or accept a device's internal temperature, except to
  show one that is already the probe.
- The app captures history through a shallow copy of the household. The
  group's status was assigned to that copy, so the room's settings stayed at
  "Waiting for its next readings" and no warning was raised. Each source's
  step was written to a record the copy does not save, so a week of raw
  reports was read again at every capture. The status is now changed in
  place, steps are measured in the background at most once a day, and the
  hours before a window are read once while that window is captured again.
  The tests had driven the household directly and not through the copy; two
  now do.

**How long a source takes to be used.** What is learned is taken from the
hours before the UTC day an interval falls on, and 24 are needed. A source
added one evening is therefore used from 00:00 UTC two days later, a little
over a day. Given an earlier "In this room since", it is used at once, and
that room's readings from that time are sent again (see "Only the changed
room sends again").

**Only the changed room sends again (owner, 1 December).** As first built, a
change to one room's thermometers, its own probe or a further one, moved
every room's sending back to the time of the change: each room's cursor
compared every room's thermometers. The home then caught up at about three
hours of history a minute, and every room's newest readings waited. The owner
asked for the concerns to be separated and the catching up to be faster.

- Each room compares only its own thermometers. A room whose own changed
  sends its history again from the change. Every other room goes on from
  where it was.
- The room that sends again carries the home's thermometer readings for that
  time, which is what its neighbours see of it, so those are no longer read
  again for every room as well. A room with a thermometer and no heater sends
  no history of its own, so a change there still has them read again for the
  home, from the time of the change.
- A room that is behind is sent at the pace of the older history, a step a
  second and not one a minute, and shares each upload only with the other
  rooms that are behind: one room alone moves twelve hours a step.
- Consequence, accepted with the request: the house temperature that the
  other rooms sent for that time is not sent again, so it still holds the
  changed room's earlier reading as one of its votes. The house temperature
  is a median over the rooms.
- This also changes "Only what changed is sent again" under "A moved or
  replaced thermometer": an exchanged probe now sends only its own room's
  history again.

**Checked.** 22 new tests of the rules, the capture and the exchange on
synthetic rooms, with the app's 1,926 core tests, 218 app tests and 94
browser tests passing.

**Not built, and limits.**

- **Heating control still reads the room's own sensor alone.** A stopped
  probe still holds a relay heater's control as it does today. What control
  should do when sources drop out is not designed, and it changes what
  execution does, so it needs the owner's word first.
- The room observation slots the app uploads with the room catalogue, and
  the thermal rows of the existing room learner, still carry the room's own
  sensor alone.
- Not verified: that the website reduces a room's stored days again when
  readings it already has are sent again with another value. The assignment
  clock does not move for a group.
- With two sources, a disturbed probe cannot be told from a live one when
  the other has shown one value for three hours, which happens in a room
  that is still. The disturbed readings then pass, as they do today.
- The limits are from one pair and one bedroom in one home: the 0.75 °C for
  following the room, the 1.25 for measuring, the three hours.
- A source learns nothing in its first day beside the probe, unless an
  earlier "In this room since" is given.

**Next.** The owner deploys the app and adds a second thermometer to a room.
After a day it should read "Checks the probe, and takes over if the probe
stops", and the room's readings should be what they were. Then the room
whose thermometer had a flat battery: with its second sensor given its real
"in this room since", the dead stretch that sensor recorded should be
rebuilt.

### Stuck means stuck (owner, 1 December 2026)

*Amended on 13 December 2026 (see "Stuck time scales with the source's
step", below). The decision stands: time is the only test. The single three
hours for every source is superseded; the time now depends on how finely the
source reports. The rest of this section is kept as written.*

**Found.** A check of the room model on 1 December, after the group was
deployed and the home's flat-battery room had its second sensor given an
"in this room since" from before the battery went flat. The room's
thermometer showed one value for 58 days, from 13 September to 11 November.
The room's stored history then held:

- one day, 14 September, formed from the second sensor with the offset it
  had before (+0.31 °C to the probe), correct;
- 15 September to 4 November still the stopped value, 51 days;
- about 29 hours on 5 November from the second sensor with an offset of
  +2.03 °C, about 1.7 °C too warm: an offset learned from hours in which the
  probe had already stopped;
- 6 to 10 November no reading; the probe itself from 11 November.

The cause was rule 1 as first built. After 14 September the second sensor
rarely ranged more than the tolerance in a day, so the stopped probe was not
called stuck while learning, and the hours it spent stopped went into the
second sensor's offset and spread. Replayed on the two sensors' Recorder
statistics from 7 to 16 September with the rules as first built, the
second sensor's spread came out at 1.26 °C on 15 September and 1.48 on the
16th, so it no longer counted as following the room, and those days had no
reading at all once sent again. So the 51 days still holding the stopped
value had evidently not been sent again yet when this was checked; the older
history is sent again from the newest day back.

**Owner's decision.** "Stuck means stuck. The only threshold should be the
amount of time that passes before declaring it stuck." A source that has
shown one value for three hours is stuck until it changes, whatever the
other sources did. Three hours, as before: the healthy pair measured went
79 and 120 minutes without a change at the longest. A coarse source that
legitimately holds one value for longer in a still room is left out until
it changes; that costs nothing while another source is healthy, and with no
other source the room has no reading rather than a wrong one. *(Superseded
on 13 December: a coarse source is no longer left out for holding one value
as long as its step makes ordinary.)*

**Built** (app 0.1.0-beta.237, integration 0.9.0-beta.270):

- `room_thermometer_group._stuck` takes no tolerance. The tolerance remains
  only for agreement. Two sources that disagree give no reading, since one
  that has shown one value for three hours is already stuck.
- Hours in which either source is stuck teach no offset, so a stopped probe
  no longer drags a stand-in's offset after it. The capture's look back of
  up to 90 days finds the hours before the probe stopped.
- `RULES_REVISION` (now 2) is kept with each room's cursor and with the
  home's thermometer readings. A room with further thermometers whose
  history was sent under other rules sends it again once, from when its
  first further thermometer counts; rooms without a group are untouched.
  Without it, the days already sent again under the first rules would have
  stayed as they were.

**Checked.** The same replay with the new rule: 15 and 16 September formed
from the second sensor with offset −0.30 and −0.31 and spread 0.32 and
0.36, the stopped probe stuck from 23:00 on 13 September, three hours after
its last change. With the week before a window wholly stopped, nothing is
learned from it and the look back finds −0.31. Two new tests on synthetic
rooms: a stopped probe in a room that varies by about a degree a day (which
the first rules never called stuck, checked against them), and a room sent
again once when the rules change. The app's 1,952 core tests and 228 app
tests pass. The replay inputs stay outside this repository.

**The battery change (checked on the owner's question, same day).** The
battery was changed on 12 November at 20:56 UTC; the first readings were
24.5 to 25.1 °C, warm from a hand, and fell to the room's 19 °C within 40
minutes. Home Assistant restarted several times while the probe was dead and
showed the same value again each time, which does not end a run. Replayed on
the hourly statistics, with the offset learned from before 13 September:
the hour of the change (mostly the stopped value, then four warm minutes)
gave no reading, because the two disagreed by 2.6 °C; from the next hour the
room's value was the probe's own again, 0.4 °C above the smoke alarm in that
first hour while it settled and within 0.15 after. A synthetic test of the
same now runs with the app's tests.

**To check after the owner deploys.** The room's history from 13 September
is sent again; the room's Model tab should then show no unmoving hours for
that stretch, and 5 to 10 November should be the second sensor with an
offset near +0.3 °C.

### Stuck time scales with the source's step (owner, 13 December 2026)

This amends "Stuck means stuck" of 1 December. Stuck is still "the reading
does not move at all for a time", and what the other sources did still does
not matter. What changes is the time: it is no longer three hours for every
source, but three hours for the finest source and proportionally longer for
a coarser one.

**Found.** With the home unheated and its rooms drifting slowly, sources
that report in coarse steps were called stuck although nothing was wrong
with them. A source that reports in steps of 0.5 °C cannot show a new value
until the room has moved by about that much, and in a steady room that takes
many hours. The warning also said that the room's other thermometers had
moved since the source last changed. Nothing checks that since 1 December,
so the sentence was false.

**Owner's decision.** A coarser source is allowed proportionally longer
before it counts as stuck:

    stuck after = 3 hours × max(1, step / base step)

**Measured** on the temperature sources in one home's rooms over 14 days,
half of them with the heating at its vacation setting: 39 healthy sources
of four kinds, not all of them in a room's group. The figures
are the longest stretch one value was shown, as the rule counts it (whole
quarter-hours between two changes), by the smallest change the source
reports:

| Smallest change | Sources | Longest unchanged stretch |
| --- | --- | --- |
| 0.01 °C | 19 | 2.0 h |
| 0.06 °C | 9 | 10.5 h (the others 2.5 to 5.5 h) |
| 0.5 °C | 3 | 9, 12 and 36 h |
| 1 °C | 8 | 10 to 41 h |

One further source of the 1 °C kind showed a single value for all 14 days in
a room that moved by several degrees. It is stuck, and is not among the
healthy ones above.

**Which step.** The step the group already measures for "measures or stands
by" is how *large* a source's changes are, nine times in ten. That is how
far a source lets the room move before it reports, and it grows when the
room moves quickly: the 0.01 °C sources above measured 0.06 to 0.36 °C by
it, the 0.06 °C ones 0.12 to 1.0 °C and the 0.5 °C ones 0.5 to 1.5 °C. The
kinds overlap, so no base step on that figure keeps a stopped room
thermometer noticed in about three hours and also leaves the healthy
coarse sources alone: the base step that spares them all (0.03 °C) would
give the room thermometers 6 to 36 hours. How long a healthy source can
show one value depends on the *smallest* change it can report. So the stuck
time uses that: the smallest change between a source's reports, from the
same week of raw reports and with the same fewest number of changes. It
came out at 0.01, 0.06, 0.5 and 1 °C for the four kinds, the same on every
day it was measured. *This differs from the decision as first worded ("the
source's measured step"); the owner accepted it the same day.*

**Constants.** Base time 3 hours, as before. Base step 0.0125 °C: the
tightest case is the 0.06 °C source that went 10.5 hours, which needs a base
step below 0.017 °C, and 0.0125 leaves it 14.4 hours. A source that reports
to 0.01 °C is stuck after three hours, as it has been since 1 December. One
of 0.5 °C is given 120 hours and one of 1 °C 240 hours: the proportion the
decision asks for is generous to the coarsest sources, whose longest
stretches were 36 and 41 hours.

**A source whose smallest change is not known** is held to the base time,
three hours, as before this change. The figure is measured in the
background and is not known at the first capture after the app starts, nor
for a source with fewer than 20 changes in a week. The longer time of an
assumed coarse step would let a stopped room thermometer form the room's
value again at every start, which is what "Stuck means stuck" repaired; the
shorter time at worst leaves a healthy coarse source out for one capture.
*The decision as first worded gave such a source the default step of
0.5 °C; the owner accepted this too the same day.*

**What it costs.** A coarse source that has really stopped is noticed that
much later. Until then it counts as healthy. One that does not follow the
room only watches, and nothing depends on it. One that follows the room, in
a room with two such sources, gives the room no reading once the room has
moved from its stopped value by more than the two agree to (at least
1.0 °C), for up to its stuck time; with three or more it is left out against
their median. The capture reads the week
before the window it forms, so a stuck time longer than about a week is
never reached: a source in 1 °C steps (240 hours) is not called stuck at
all unless the longer look back of 90 days was read. The next section is
the owner's complement to this.

**Built** (app 0.1.0-beta.260, integration 0.9.0-beta.295):

- `room_thermometer_group.stuck_after` gives the time for a smallest change,
  and `_stuck` applies it per source. `finest_step` measures the smallest
  change beside `report_step`, from the same read.
- `RULES_REVISION` is 3, so a room with further thermometers sends its
  history again once. The part of it sent at the first capture after the
  update, before the smallest changes are measured, is formed with three
  hours for every source, as it was before.
- The warning for a stuck source says what is true: it has shown one value
  for longer than a thermometer that reports as finely as it does normally
  goes without a change, with the step and the hours when they are known,
  and its readings are left out until it reports a new temperature.

**Checked.** New tests on synthetic rooms: a source reporting to 0.01 °C is
stuck three hours after its last change; one reporting to 0.5 °C is not
stuck after three, seven or 119 hours without a change and is after 120; a source whose smallest change is unknown is stuck after three hours.
The measured histories stay outside this repository.

### A source that does not follow the room is left out (owner, 13 December 2026)

Agreed by the owner the same day as a complement to "Stuck means stuck" and
to the scaled stuck time, which both stay as they are: stuck is still time
alone. This is a second rule beside it (1b), for the days a coarse source
that has stopped is otherwise counted healthy.

**The rule.** A source is lagging in an interval when it still shows the
value it showed when it last changed, and the room has since moved by more
than its limit. It is left out while that lasts: until it changes, or the
room is back within the limit of where it was.

- *The room's movement* is read from the other sources: how far each has
  moved, by its own readings, since the interval in which the source last
  changed (or its first reading after). A source's offset drops out of its
  own movement, so nothing learned is needed and a run that began before
  the window is judged like one inside it. It is net movement, not the
  furthest the room has been. Of several other sources, the median.
- *Each source's allowance* is three times the larger of its step and its
  finest step; 1.5 °C while neither is known. The step belongs here: it is
  how far the source lets the room move before it reports.
- *The limit* of the source judged is its allowance, and at least 0.75 °C,
  the spread up to which a source counts as following the room at all.
- *The other source's own allowance is taken off what it says.* It may have
  jumped a whole step while the room barely moved.

**Who is judged, and against whom.** Only healthy sources that follow the
room: not one that is stuck, learning, absent or only watching. A source is
never judged against itself, so with no other such source there is no check.
Where the others, without the lagging source, give no value (none left, or
two that disagree), the check does not apply and the interval is formed as
if the rule were not there. It never takes away the last source forming the
value, and it cannot make an interval fail.

**Why not twice the step, as first proposed.** Run on the same 14 days, a
limit of twice the larger step with nothing taken off for the other source
called 11 of the healthy sources not following, in 115 quarter-hours. Two
causes: a fine source beside a coarse one was blamed whenever the coarse one
jumped a whole step, and a source that reports about hourly was blamed
within a single hour of heating. With the other source's allowance taken
off, the 0.75 °C floor, and three times rather than twice, no healthy
source was called in those days. Three rather than twice is for a sensor in
a floor beside air that moves quickly: its nearest approach was 1.35 °C
against a limit of 1.5 °C, on the step such a sensor is expected to settle
at; on the steps measured the margin was more than 30 %.

**What it catches, on those days.** Healthy sources were stopped at 30
random times each, in the hours the home was heated:

- Sources reporting to 0.01 °C: the three hours came first in all but one
  case. The rule adds nothing for them.
- Sources reporting to 0.06 °C (14.4 hours): the rule came first in a tenth
  to a third of cases; in the rest the 14.4 hours did.
- Sources in 0.5 °C steps (120 hours): two of three were left out by the
  rule in 28 and 30 of 30 cases, after a median of about two days, which is
  when the rooms began to move by more than their limits. The third sat in a room
  that stays warm and was caught by it in 5 of 30.
- A stopped source is harmless while the room stays where it was, and is
  not caught then. The rule answers to movement, not to time.

**What is left.** Two sources that follow the room disagree at 1.0 °C (or
three times the spread). A stopped coarse source is lagging only from
1.5 °C and the other source's allowance. Between the two the room has no
reading, as before this rule: in the simulation up to 4 hours for one
0.5 °C source and up to 42 hours for the one in the warm room.

**Live readings.** Where the app forms a room's temperature from current
readings, a source last found lagging is set aside until its value changes,
unless it is the only one left.

**Built** in the same versions as the scaled stuck time (app 0.1.0-beta.260,
integration 0.9.0-beta.295), under the same `RULES_REVISION` 3: status
"lagging" with how far the room moved, and a warning of its own, "temperature
is not following the room", that gives the movement and the limit.

**Checked.** Tests on synthetic rooms: a fine source that shows one value
while the room moves 1 °C is lagging from 0.9 °C on; a 0.5 °C source is not
while the room moves 0.4 or 1.0 °C; a source alone, beside a watcher, or
beside another stopped source is not judged; where the others disagree
without it the interval is formed as before; the live reading never drops
its last source.

### What counts as a humidity jump

Not built. Since 3 December 2026 a shower term is added only if it improves
held-out results ([room humidity](room-humidity.md)); the rule below is the
candidate that the backtest tries.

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

- The hourly history gains the hour's humidity.
- A step between two hours is left out of the fit and the held-out check when
  either hour is a humidity jump.
- The Model tab says how many hours the rule left out.
- A switch inside a room's group needs no rule on the website, which never
  sees it. An exchanged thermometer is handled by the shift in "An exchanged
  thermometer". The text that stood here spoke of "the share of the hour that
  came from the backup sensor"; that design was scrapped.

### App work, in order

1. The list setting "More thermometers in this room" with its "in this room
   since" date and helper text. Done on 30 November.
2. Resolve the group in the heating history capture. Done on 30 November.
3. Resolve the group in the live room temperature. Not designed; see "The
   group as built".
4. The humidity sensor setting, with helper text. Done on 3 December, and
   its hourly readings are sent ([room humidity](room-humidity.md)).
5. Each change bumps the manifest and, when the core changes, the app
   version.

The dated list of a room's thermometers comes before all of this; see "A moved
or replaced thermometer". The owner allowed pushes to the app's `main` on 30
November and runs the deploy himself.
