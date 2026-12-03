# Room humidity and the door between connected rooms

Started 3 December 2026 at the owner's instruction: make the room
resting-temperature model use room humidity, starting with the door state
between connected rooms, without regressions, and keep it explainable in the
room's "What warmed or cooled the room — estimate" chart.

This is the design. It was written before any code, and each section says
what is built. It extends [the room resting-temperature model](room-rest-model.md)
and replaces the humidity parts of
[room sensor inputs](room-sensor-inputs.md) ("Humidity sensor", "What counts
as a humidity jump" and the humidity lines of "Model use").

Measured figures, room names and sensor names are not in this repository
([public repository privacy](../../AGENTS.md#public-repository-privacy)). The
evidence behind each decision is kept with the owner's private analysis.

## Why

A thermometer cannot see two things that humidity can:

- **A door.** When a room is connected to a warmer, damper room, an open door
  lets that air in and a shut door keeps it out. The dew point of the two
  rooms' air then tells the door's state: close together while the door is
  open, apart while it is shut. The room model today has one exchange figure
  per connection, an average over both states, so it is too cold-blooded with
  the door open and too warm-blooded with it shut.
- **A shower.** It warms a bathroom and wets its air at the same time. The
  model sees warmth with no source.

The owner's analysis of 3 December found the first effect clearly in one
connection of his home and not in another, and has not tested the second.
So nothing below is assumed to help a room: every use of humidity has to earn
its place on that room's own held-out history.

## Requirements

Each rule further down names the requirement it implements by these letters.

| | Requirement | Source |
|---|---|---|
| A | The room model uses room humidity, starting with the door state between connected rooms | Owner, 3 December 2026 |
| B | No regressions: a room with no humidity sensor, or whose humidity is missing, is fitted and planned exactly as today, with a note naming the room. No room is dropped and no plan fails because of humidity | Owner, 3 December 2026; `AGENTS.md`, "A rule of ours never fails a plan" |
| C | Late or missing humidity is normal input, never an error | Owner, 3 December 2026; `AGENTS.md`, "Late and missing data" |
| D | The split between door open and door shut is learned from each pair's own data. No threshold is hard-coded | Owner, 3 December 2026 |
| E | A model change is accepted on out-of-sample results per room, against measured temperatures and the electricity meters, compared with today's model, on several rolling held-out weeks; the owner sees them before the model changes. A bathroom (shower) term is added only if it improves held-out results | Owner, 1 and 3 December 2026 |
| F | What the model does is visible in the room's chart: the owner can see when the model thought the door was open | Owner, 21 November to 3 December 2026 ([requirement 1](room-rest-model.md#requirements-owner-2129-november-2026)) |
| G | The app owns which sensor belongs to a room; the website only receives readings. The same rule for every room, no per-room exceptions | Owner, 29 and 30 November 2026 |
| H | Fast and efficient on the Micro instance: every read designed for a cold cache, a refit one bounded piece of work, planning reads stored results only | Owner, 1 December 2026; `AGENTS.md`, "Database instance limits" and "Room models" |
| I | Only what changed is sent again | Owner, 30 November and 1 December 2026 |
| J | Heat moves only from the warmer room to the colder one, and is not counted twice | Owner, 3 December 2026 |
| K | A planning note names the room it is about and any room it blames | `AGENTS.md`, "Interface copy" |
| L | No measured data, room names or sensor names in this repository | Owner, 1 December 2026; `AGENTS.md`, "Public repository privacy" |

Requirement 4 of the room model ("learn connected rooms from recent
behaviour, including changes when doors open and close, without tracking door
states") still stands in what it asked for: nobody enters a door's state and
no door sensor is needed. Since 3 December the owner allows the state to be
read from the two rooms' humidity where both are measured.

## How readings travel

Built 3 December 2026: the app's part is `shs_core/room_humidity.py` in
`shs-ha-integration`, the website's `_shared/room-humidity.ts`.

**Which sensor.** The one the room names in the app
(`rooms[room].humidity_entity_id`; app docs, `docs/room-humidity.md`). The
website never chooses or names a sensor (G).

**What is read.** Home Assistant's hourly statistics for that sensor: the
hour's mean and its highest reading, in % relative humidity. Hourly, because
the model learns from hourly means and Home Assistant keeps hourly statistics
for good, where its five-minute ones last about ten days. The highest reading
is sent so that a short shower late in an hour is not averaged away; whether
the model uses it is decided under E.

**What is sent.** With the upload that already carries the rooms' heating
history, one more optional list, `room_humidity`. Each entry is one room's run
of consecutive hours:

```json
{"room_key": "study", "start": "2026-12-03T00:00:00+00:00",
 "mean_pct": [41.2, null, 40.7], "max_pct": [43.0, null, 41.1]}
```

`start` is a whole hour in UTC. An hour Home Assistant has no statistic for
is `null`. A room with no humidity sensor has no entry.

**Late and missing readings (C).**

- An hour without a statistic is sent as `null` and stays unknown on the
  website. It is never filled in, and nothing is raised for it.
- If the humidity cannot be read at all (the recorder is busy, the read takes
  too long), the upload goes without it and the next upload reads the same
  hours again. Heating history, planning and execution do not wait for it and
  cannot fail because of it; the read has its own short time limit.
- A room's newest hours are read from the last hour the website confirmed,
  on every upload, so an hourly statistic that Home Assistant writes late is
  picked up without any special case, and so are hours recorded while SHS
  itself was not running. A sensor that has stopped reporting costs one
  small empty read per upload, of at most 30 days.
- A reading the website will never store (not a relative humidity, or older
  than the history it keeps) is confirmed like any other, so the app does not
  send it again for ever. Only a failed write leaves hours unconfirmed.

**Older history, and only what changed (I).** The app keeps, per room, which
sensor it sent and how far. A room's first upload carries its last 48 hours.
With each upload it also sends older hours, 30 days of a room at a time,
back to 400 days, the same reach as the heating history. A room whose humidity sensor is changed or removed starts again for
that room only; other rooms are not sent again. At one upload every quarter
of an hour, a new room's 400 days arrive in about three and a half hours.

**An older website.** The website's reply carries
`room_humidity_supported: true`. Until the app has seen it, it reads and sends
no humidity, so an older website is never sent hours it would drop. The reply
also carries `room_humidity_accepted`, the number of hours with a reading
that the website took in, or `null` when they could not be stored; the app
moves a room's mark forward only when that matches what it sent. Humidity is
not read on an upload that answers a replan request, which stays as light as
it was.

## Where it is stored

Built 3 December 2026 (`20261203120000_room_humidity_days.sql`).

`energy_room_humidity_days`: one row per room and UTC day with two arrays of
24 values, the hours' means and highest readings, `NULL` for an unknown hour.
The same shape as the room model's stored hourly history, and for the same
reason: a few bytes per room-hour and whole days per row.

- **Written** by `record_energy_room_humidity`, one statement per upload. An
  hour that arrives replaces the stored hour; a `null` never erases a stored
  reading, so a partly known day sent twice loses nothing (C).
- **Kept apart from the temperature history.** Humidity is not added to the
  raw observation tables or to `energy_room_rest_days`. Adding it there would
  mark every stored day of every room as changed and have the whole history
  reduced again, which is the work the Micro instance cannot afford (H). A
  refit reads humidity beside the stored hours instead.
- **Size.** About 250 bytes per room-day: under 100 kB per room-year.
- **Cold cache (H).** A refit reads the room's rows and those of its connected
  rooms by primary key range, one room per statement: about 400 rows and 15
  to 30 pages for a room-year, so under 150 pages for a room with three
  connected rooms that all measure humidity. At 4 ms a page that is 0.6 s
  with nothing cached, inside one request.
- **Kept** as long as the stored hourly history, and deleted with the home.
- **Read** by the service role only, like the stored hourly history.

## How the refit gets it

Built 3 December 2026 (`room-rest-model/humidity.ts`, `archive.ts`).

`readRoomRestHistory` returns the room's stored hours as before and, beside
them, the humidity of the room and of each connected room for the same hours
(`humidity_pct`, `humidity_max_pct` and `peer_humidity_pct` on the hourly
series; a connected room with no sensor has none). The Model tab's view and
`energy-room-rest-refit` both go through it, so they see the same thing. A
connected room's humidity is read only when the room has its own: a door
needs both, and a room with no sensor costs one read that finds nothing. The
"Download every room's hourly history" export carries the same arrays.

If the humidity cannot be read, the history is returned without it and the
room is fitted as today (B). Until the model change below is accepted, the
fit does not look at humidity at all: a test requires the fit with humidity
present to equal the fit without it.

Humidity arriving for old days does not wake a refit by itself. A room is
refitted daily anyway and whenever its Model tab is opened, which is soon
enough for readings that change no measured temperature.

## How the model uses it

Points 1 to 5 were built on 3 December 2026, after the owner saw the backtest
and said to proceed (`room-rest-model/door.ts`, `fit.ts`, `view.ts`). Point 6,
the shower term, was tried in the backtest and not built.

1. **Dew point.** For each hour, from the hour's mean relative humidity and
   the room's own stored temperature for that hour (the Magnus formula). The
   dew point says how much water the air holds whatever its temperature, so
   two rooms at different temperatures can be compared.
2. **The pair's difference.** For a connection whose two rooms both measure
   humidity: this room's dew point less the connected room's, hour by hour.
3. **The split is learned (D).** The pair's own hours are divided into two
   groups by the one value that leaves the least spread inside each group
   (the least-squares split of one series into two levels), with the same
   45-day recency weighting as the fit. The group whose dew points are closer
   together is "door open": shared air evens out the water in it. No figure
   about the difference is written into the code, and the split moves with
   the seasons as the pair's hours do.
4. **The connection's exchange depends on it (A, J).** The connection's one
   exchange figure becomes two, one for hours with the door open and one for
   hours with it shut, both nonnegative and both multiplied by the
   temperature difference between the rooms as today. Heat therefore still
   only flows from the warmer room to the colder one, and still slows as the
   two approach each other. Nothing else in the room's equation changes.
5. **It has to earn its place (B, E).** A connection gets the two figures
   only when that improves the room's own held-out forecast, by the same
   rule a sparsely measured connected room already has to pass. Two levels
   can be found in any series, so the split alone proves nothing; the
   held-out forecast is the test. A pair that fails it keeps one figure, as
   today, and the tab says so.
6. **A shower term (E).** Tried in the backtest as hours marked by a jump in
   a bathroom's humidity. It is added only if the held-out results improve.

## What planning assumes about the door

A plan runs three days ahead and nobody can measure a door in the future.

**First proposal, replaced after the backtest below:** a
door stays as it was last seen. The stored fit carries the pair's split; the
plan reads each room's newest humidity hour with the newest temperatures it
already reads (one indexed row per room) and holds that state for the whole
plan. Doors in a home mostly stay put for many hours at a time, and a state
that is hours old is still the best single guess.

The backtest reports the day-ahead error three ways so that the cost of the
assumption is visible: the door known hour by hour (not available to a plan;
the limit of what the term can give), the door held as last seen, and the
door at its usual share of open and shut hours.

When the door's present state is not known, because the newest humidity of
either room is missing or old, the room is planned from its fit without the
door, which is today's model, with a note naming the room and the connected
room (B, C, K). The stored fit therefore always carries today's model beside
the door figures. Planning still reads stored results only (H).

### Backtested on 3 December 2026

Run on the owner's home with the repository's own fitter over 22 rolling
held-out weeks, each fit from earlier hours only; the figures are with the
owner's private analysis. What it showed:

- The split was learned at nearly the same value in every week for the one
  connection where a door matters, and the room's day-ahead forecast was
  better than today's model in all but one week when the door was known.
- **Held as last seen is not safe.** In the weeks where the door changed
  inside a day it was worse than today's model. The door at its usual share
  was worse in more weeks, and badly in one.
- **Proposed instead:** as last seen, drifting to the door's usual state at
  the pace its own changes show. Both figures, how often an open door shuts
  and a shut one opens, are counted from the pair's own hours with the same
  recency weighting; nothing is hard-coded (D). It kept about half of what
  knowing the door gives and was not meaningfully worse than today's model
  in any week.
- A second connection whose rooms both measure humidity showed two levels
  that change every few hours and carry the same exchange. The held-out
  test keeps it as today, as designed.
- The shower mark improved no bathroom's held-out forecast or meter
  comparison. It is not added (E).

The owner said to proceed on 3 December without choosing between the options
put to him, so the recommended ones were built and are his to change: the
drifting assumption, and the held-out test on the last 14 days, as a sparse
connected room's is today. Several weeks would be steadier and cost more fits
per refit.

### As built (3 December 2026)

- **The fit.** A connection that uses its door has three figures where it had
  one: door open, door shut, and door not known for the hours with no
  humidity. A step between two hours counts as open only when the door was
  open at both. Every figure stays nonnegative and multiplies the temperature
  difference between the rooms, so heat still only flows from warm to cold
  (J). `roomRestAtDoor` gives the model for a door state as an ordinary model
  with one figure per connection; every step, every figure of the Model tab
  and every plan is computed from that.
- **The held-out test (B, E).** One connection after another, the door is used
  when the room's 14-day held-out forecast, made with the door as the
  humidity showed it, is at least 5 % better than without it. That is the
  rule a sparse connected room already passes, with the same figure. The
  forecast uses the door as it was because it tests the model, in the same
  way it uses the connected rooms' temperatures as they were; what a plan
  can know is the next point.
- **Two rules of ours, and what happens when they trip.** A pair needs 48
  hours of both rooms' humidity before two levels are looked for, and the
  5 % above. Neither can fail a fit or a plan: a connection that does not
  pass keeps its one figure, exactly as today, and the tab says why (B).
- **One door figure per plan.** The planner's room form has one exchange
  figure per room for a whole plan, so a door cannot change inside a plan
  without changing the planner. A plan therefore takes each door at one
  figure: the share of the coming 24 hours it is expected to be open, from
  the door as the newest humidity shows it, drifting to its usual state
  (`doorPlanShare`). On the owner's history this was as good as the
  hour-by-hour drift. The plan's temperatures still equal the model stepped
  with the planned power; a test requires it.
- **What a plan reads (H).** The stored fit, as before, which now carries the
  door model beside the model without doors. Only for a home where a planned
  room uses a door, one more small read: the humidity rows of today and
  yesterday (`capture_energy_room_humidity`), from which each room's newest
  known hour is taken. It is a read of its own so that humidity can never
  cost a plan its stored fits. A door seen hours ago simply counts for less;
  nothing is refused for its age.
- **Stored.** `energy_room_rest_models.model` is the model without doors, as
  before, with the door model and each door's split and change rates inside
  it as `door`. A stored door model that is malformed is no door model.
- **Cost.** A room with no humidity, or whose connected rooms have none, is
  fitted with the same work as before. A room with a door to test costs one
  held-out fit without the door, one with it, and the door fit: about three
  more fits per refit of that room.

## Missing humidity or no sensor

One rule for every room (B, G):

| Situation | Fit | Plan | Shown |
|---|---|---|---|
| The room, or the connected room, names no humidity sensor | As today | As today | Nothing: the tab only offers what the room has |
| Both have a sensor, too little shared history to find or test a split | As today | As today | The Model tab says the door between the two named rooms is not used yet |
| The split does not improve the held-out forecast | As today | As today | The Model tab says humidity does not show the door between the two named rooms |
| The door is used, and neither today's nor yesterday's humidity of one of the two rooms is known at planning time, or it could not be read | Unchanged | From the fit without the door, exactly as before humidity was used | A planning note naming the room and the connected room (`room_door_unknown`); the Model tab says the door is not known right now |
| Humidity cannot be read at a refit | As today | As today | The Model tab says the humidity could not be read |

Hours with no humidity inside the history only lose the door for those
hours: they are fitted with the connection's single figure and never
discarded.

## What the room's chart shows

Built 3 December 2026 (F). Under the room's temperature chart and on the same
days: one strip per connection that uses the door, coloured for the hours the
model took the door to be open, paler for shut, and left blank where it did
not know. Beside the connected rooms the tab says whether each door is open
right now, how much of recent time it has been open and what a plan made now
assumes, or why a door is not used. Its legend names the connected room and marks it as an estimate from
humidity. The connected room keeps its single bar in the daily chart: the
bar is the heat it gave over the day, door open or shut.

## Stages

1. Design: this page. Done 3 December 2026.
2. The app sends hourly humidity. Built 3 December 2026; it sends once the
   owner has deployed the app and the website has answered that it stores
   humidity.
3. The website stores it and hands it to the refit. Built 3 December 2026.
   The fit does not use it yet.
4. The door in the model: backtested 3 December 2026, shown to the owner and
   built the same day at his word. Planning uses it.
5. Fallbacks and notes as in the table above. Built 3 December 2026.
6. The door in the room's chart. Built 3 December 2026.

Not done: the bench score and the hosted CPU of a refit with a door have not
been read; the door has not yet been seen on the owner's own Model tab, which
needs his rooms' humidity history to have arrived first.
