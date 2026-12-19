# Requirements for planner and controller constraints

User requirement, 1 December 2026: **planning must not fail because of an
arbitrary logical error.** This restates the 17 September and 15 October
requirements below after they were broken again, and it now leads `AGENTS.md`
as [A rule of ours never fails a plan](../../AGENTS.md#a-rule-of-ours-never-fails-a-plan).
Leaving a device out is for a device that cannot be planned at all. It is never
the response to one of our own checks failing: the planner plans from the
nearest value the check allows, bounded so the device is not overstated, and
says so in a note that names the device.

What broke it. A learned pool source is fitted so that steady heat stays
positive at the highest draw in its fitting window. Recovery speeds cannot be
told apart on ordinary data, so the fit takes the slowest one that rule allows,
which puts steady heat at zero exactly at that draw. The plan then used a
slightly higher draw (the heater's power setting had been raised and not yet
measured, so the greatest recorded draw stood in for it). Publication checked
the same rule at the planned draw, threw, and the pool was left out of all 288
quarters with "Pool rescheduling failed". The same throw blanked the savings
estimate, which publishes the pool the same way.

Decision, 1 December 2026: publication applies the fit's own rule at the planned
draw instead of rejecting the model. A source planned above the draw it covers
uses the slowest recovery that still leaves steady heat at that draw; the
measured loss per kWh is unchanged. This is the most cautious source the model
supports there, because any slower recovery has no steady heat to plan with. A
source within its range is published exactly as fitted, so no other home's plan
changes. The plan carries the visible note `pool_source_range` with both draws.
`plannedSource` in `planner/pool-physics.ts` owns this;
`pool-source-range.test.ts` holds it, including a plan through the native solver.
This is a publication rule, not a change to the fitted model or its shape. That
the fit cannot identify the recovery speed, and sits on its own limit, is a
separate model question and is not addressed here.

Also decided, 1 December 2026: a planning note names the room it is about and
the room it blames. "A connected room has no supported thermal response or
bounded initial state" became "<room>: no temperature forecast in this plan,
because <connected room>, which it is connected to, could not be modelled."

Measured, 1 December 2026: the room that could not be modelled in that plan
failed because `get_energy_room_thermal_interval_capture` was cancelled by the
8 s statement limit during capture, at the same point of the daily plan on 29 and
30 November. Where the time goes, and the change made, are in
[the replan timeout audit](replan-timeout-audit.md#room-history-window-reads--1-december-2026).

User requirement, 28 November 2026: repair the room diagnostic charts, command
qualification, forecast accuracy and missing-weather handling without changing
physical fitting mathematics. Descriptive run points and their existing robust
best-fit lines remain separate from fitted heater/exchange parameters. Current
observations may describe the accepted model's fixed training window; they are
not asserted to be the immutable original fit inputs. Diagnostic reads never
publish a fit or restart learning.

User requirement, 28 November 2026 (expected-temperature decision): apply the
upper-comfort comparison to probability-weighted expected interval-end room
temperatures. Compare with the configured upper band and the full expected
literal/mandatory reference trajectories under the same initial state, weather,
exchange and innovations, including delayed and neighbour-transferred heat.
An individual sampled thermal trajectory does not veto the complete schedule.
Electrical checks remain pathwise, and expected positive-part cold exposure,
deadline, cost and held-command protections remain unchanged. This supersedes
the earlier path-by-path upper-temperature veto; uncertainty remains diagnostic.
Ordinary whole-quarter literal heat remains the comfort baseline; an upper-band
check must not replace it with all-OFF and worsen total comfort. A cheaper or
equal-price proposal must preserve already-satisfied quarters just as a costlier
proposal does. Existing per-room total-exposure and electrical rules remain.

Temperature accuracy compares model-integrated means with measured means over
the same full quarter. Endpoint-only archives are not converted into invented
means. Verification charts remain counterfactual; temperature and actuator-energy
accuracy require recorded Controlling provenance. Missing room-weather quarters
use an explicitly labelled cold-side estimate from available observed weather
and known forecast values, recomputed at capture. Keep known forecast quarters,
retain old observed anchors without an age cutoff, and never store estimates as
measured weather. Planning and execution continue throughout.

User requirement, 28 November 2026: fix room scheduling that omits connected
heat loss and rejects useful recovery. Compile the literal whole-quarter heat
program under the same nominal connected-room physics as proposals, before
freezing its commands for joint stochastic replay. Higher electricity cost is
permitted when the proposal strictly reduces expected degree-hours below the
boundary comfort minimum, even if no quarter becomes completely satisfied.
Preserve already-satisfied quarters, each room's total comfort exposure,
accepted commands, sparse-evidence safeguards and electrical constraints.
This replaces the 24 November requirement that extra spending must completely
close at least one missed quarter. It does not change learned thermal models.

User requirement, 22 November 2026: missing observations must not turn historical
device demand into a new executable schedule. Both plan charts show individual
scheduled bands only where the interval has an instruction; other forecast demand
remains in the household total. When no bounded current store state can be formed,
retain compatible accepted instructions over their original intervals, reserve their
known full electrical draw, and preserve their hardware contract independently of
store projections. Uncovered intervals hold existing settings. Do not invent SOC,
water temperature, new OFF requests, or extend an accepted interval. Returning
observations restore ordinary planning and execution automatically. Explicit user
permissions and selective execution releases remain authoritative.

User requirement, 22 November 2026: an optional vehicle location entity in the
app selects readiness timing instead of cable connection. Arriving home starts
a new 60-hour clock; known away states freeze elapsed time. The app durably
captures location transitions and sends elapsed time, running state and the
observation time. Planning advances a running clock and holds a paused one,
independently of cable telemetry. Location never gates future EV charging.
Missing location evidence uses an explicit conservative estimate and warning,
never a switch to cable timing. With no location configured, cable timing is
unchanged. No departure concept or hard charging deadline is introduced.

User requirement, 21 November 2026: modeled changes to a shared room's literal
temperature schedule must preserve scheduled comfort and cost no more than
following that schedule through the same physical response. Replay the literal
targets with the same initial state, actuator latches, weather, native limits,
accepted commands and available electrical capacity. Compare degree-hours below
the scheduled targets and priced electricity separately. The large shortfall
weight used during search cannot justify extra spending in this comparison.
Keep the existing sparse-evidence safeguard during qualification of learned
response evidence.

User requirement, 24 November 2026: comfort is a deadline, so a modeled room
schedule may cost more than following the literal schedule when it meets
scheduled comfort that the literal schedule misses. It must never be short in a
quarter where the literal schedule is not, and it must fully meet at least one
quarter the literal schedule misses. Spending more to narrow a gap without
closing any quarter still yields to the literal schedule. This replaces the
21 November rule that every change must cost no more, which removed all
preheating for comfort deadlines.
Room projections contain interval-end temperatures. Both search and the literal
comparison must judge those endpoints against the boundary comfort minimum,
including the next quarter's starting minimum. Catching up during the first
comfort quarter does not meet its starting deadline.

User requirement, 21 November 2026: a room fit with too little measured heating
or too few observations must not drive modeled preheating. If a selected fit
lacks that evidence, plan the room with its existing comfort commands and
measured demand profile. Preserve accepted commands and continue planning the
household. The learner's existing evidence diagnostics determine when thermal
preheating is supported.

User requirement, 13 November 2026: once EV readiness calls for the configured
charge limit, the planner can finish a charge that needs less than one quarter
at the minimum supported current. Schedule the finishing charge when it fits,
even when a switching preference would otherwise leave that last fraction
unfinished. Account for the energy delivered up to the car's own stop, and
reserve the full commanded current while it charges. This supersedes EV-4's
assumption that a command must consume a full quarter of energy.

User requirement, 11 November 2026: EV readiness uses the car's configured
charge limit. Its soft target rises by one percentage point per elapsed hour
from 60 percentage points below that limit, bounded at zero and the limit.
With an 80% limit, the target starts at 20% and reaches 30% after 10 hours.
Shortfall has graded urgency, strongest at low charge. The target stays at
the limit after 60 hours and replanning retains the plug-in clock.
Replace EV forecast-percentile inventory tiers with a replacement value
learned from published household import history. Compare grid and solar
through joint physical dispatch, including forgone export and battery use.
This supersedes the former 30% floor and the grace-length expectation in EV-1.
The cable-telemetry and anchored-clock parts of EV-1 still apply.

User requirement, 5 November 2026: use a linear pool comfort deduction with
no penalty through 1°C below the desired temperature. Beyond that, each
additional 0.1°C costs 0.1 point per full quarter: 2°C below costs 1 point;
3°C below costs 2 points. Integrate `max(target − water − 1, 0)` with a
coefficient of 4 points per °C·hour. This replaces the earlier quadratic
proposals and linear-tail rule below. There is no cap: recovering from cold
water retains its incentive. Actual duration and temperature changes still
count; there is no recovery timer, renewed grace or change to equipment limits.

User requirement, 4 November 2026: bound the pool cold-exposure curve's slope
with a linear tail. For positive shortfall `d`, integrate `d²` up to 2°C and
`4d − 4` beyond 2°C, with the existing coefficient of 2 SEK per exposure unit.
The value and slope join continuously. This supersedes the unbounded quadratic
below, without changing near-target buffering incentives or renewing recovery grace.

User requirement, 4 November 2026: replace pool temperature-step penalties with
a smooth squared cold-exposure cost, allow economic above-target thermal storage
within independently configured equipment limits, and keep existing terminal
credit during the initial comparison. No warm-state bonus, target-plus-two hard
ceiling, persistent cold debt or new recovery clock is introduced. Current and
future cold exposure count continuously; ordinary replans cannot renew grace.
The BASIS-2 immutability assertion remains unchanged; its mutation probe now
changes an active rule field because the obsolete threshold service guard is
removed from the native policy transport.

User requirement, 25 October 2026: missing wireless observations are normal and
must be handled gracefully. A missing meter interval does not erase learned
thermal parameters or a usable measured water temperature. If missing state
evidence prevents pool rescheduling, retain the accepted pool schedule and its
accepted temperature target for the intervals it actually covers; report the
failed reschedule once. Never replace missing evidence with continuous heating.
Uncovered intervals carry no new pool instruction: retain existing device
settings and estimate electrical demand from the measured profile, without
inventing a temperature trajectory. Retained ON permissions still reserve full
equipment draw. Independently controlled circulation, existing execution-failure
releases, explicit bookings and other owners retain their separate authority.
When evidence returns, ordinary thermal planning resumes without requiring a
new fit. This explicitly replaces the former POOL-2 all-ON empirical behavior.

User requirement, 24 October 2026: EV range shortfall counts immediately on every plan; no renewed grace period. Automatic replans require the explicit magnitude, persistence and execution criteria in [the replan error policy](replan-error-policy.md).

User requirement, 24 October 2026: **EV departure time must not exist in the code.**
Do not configure, discover, infer, parse, validate, serialize or schedule against
an EV departure timestamp. There is no optional or null departure field and no
compatibility path for one. EV charging is ongoing household range readiness,
with the vehicle's `charge_limit_soc` as a physical cap. Plan the car as available
throughout the forecast horizon regardless of present cable state. The generic
service window ends at the forecast boundary; it is not a trip deadline. Only
actual inability to execute scheduled charging belongs to execution-failure
handling. Earlier optional, default, learned or future departure-time proposals
are superseded by this requirement.

User requirement, 17 September 2026. This decision supersedes earlier proposals
for invented validity bounds or timestamp-based event ordering.

Do not invent arbitrary validity constraints. Do not add or restore such a
constraint unless the user explicitly states it as a requirement. Statistical
confidence, forecast error, assumed timing or an implementation convenience is
not authority to introduce a rejection condition. Every new validity constraint
must identify the explicit requirement it implements.

Base-load forecasts estimate future quarter-hour energy demand for economic
planning. They do not specify what instantaneous house consumption is allowed
to be. Base-load confidence bounds have been removed from calculation, snapshot
and plan contracts, validation and forecast storage. Do not reintroduce them,
rename them as another admissibility range, or replace them with a different
prediction-based gate without an explicit user requirement.

The controller uses measured instantaneous consumption, solar production and
battery state to execute the planner's strategy under the
[plan-execution and deviation-accounting specification](https://github.com/SHS-se/shs-ha-integration/blob/main/docs/controller-plan-execution.md).
The planner owns economic decisions and recovery authority. Energy deviations
are accounted for; they are not new forecast-validity gates or grid-use caps.
An ordinary difference between forecast and measurement calls for a different
action when appropriate; it must not cause the controller to give up solely
because the prediction was wrong. Unmodelled appliances remain part of measured
house demand.

Process events in the order received. Our own locally generated revisions may
track that order and identify superseded work. Timestamps from devices or other
sources must not be used to infer event ordering or reject a later received
update as time going backwards.

User requirement, 23 September 2026: realistic measured state beyond a desired
target — a car above its charge limit, a pool warmer than its stop temperature,
a pack below a raised cut-off or an empty car — is
neither infeasibility nor invalid input. A reading no device can produce isolates
only its own device and is named for both interfaces; it never discards otherwise
valid household planning. See
[measured state and impossible readings](authoritative-plan-contract.md#measured-state-and-impossible-readings).

Configured equipment limits, user permissions and explicitly required data or
command checks retain their stated purpose. Do not turn them into a general
exception permitting invented checks, or confuse physical capability with
statistical prediction. Prefer removing unnecessary validation and state over
adding compensating mechanisms around it.

User requirement, 15 October 2026: available readings and forecasts are not
invalid merely because their source timestamps are old, future-dated, or differ
from other sources. Source provenance belongs in diagnostics, not configuration
errors or planning admission. Validate actual values and required forecast-slot
data; do not impose reporting cadences or source-age expiry. Plan expiry and
local snapshot/transport validity retain their existing purposes.

User requirement, 15 October 2026: imperfect observations and statistical model
quality must not stop household planning. Ignore unusable upload rows individually
and log counts; retain every usable row. The eight-day actuals window is a storage
window, not an exchange rejection. Sparse quarter profiles retain individual
observations and estimate empty quarters from observed neighbours, or the current
measured residual when no history exists. Label estimates explicitly. Five empty
profile quarters or five ignored items elevate the diagnostic to error severity;
neither severity prevents a best-effort plan.

A failed room or pool refit records its latest attempt independently of the last
usable parameters. Low confidence is a warning. Without identifiable thermal
parameters, retain known comfort intent using empirical electrical demand and
explicit device permissions; do not publish invented temperatures or remove the
household schedule. New room requests share the configured household headroom.
Meter disagreement is logged and displayed while measured battery-eligible demand
is reconciled within the existing supply permissions. No timestamp confirmation
gate or retired battery executor may take over from the durable native owner.

The planner home's installation address is the location authority. Coordinates
are a derived cache invalidated by an address edit. Server weather and irradiance
use that site; provider PV coordinates remain diagnostic source provenance and
cannot override it or reject a plan. An unavailable geocoder is a warning.

The native rules planner is the sole executable planner, including demos, replay,
fixtures and benchmark execution. Retained commands cover only real remaining
intervals; an expired or incomplete old horizon cannot prevent recovery. Current
inventory and control types govern regenerated device commands. Explicit reviewed
bookings use native command constraints throughout their absolute-time interval.
Configured hardware bounds and user permissions still apply.

User requirement, 16 October 2026: a comparison baseline must never block a
valid executable plan. Keep all native equipment and permission checks on the
selected commands. If baseline projection fails, publish that comparison as
infeasible with its reason, no forecast slots and no cost summary. Report the
unavailable comparison without fabricating savings or withholding the selected
schedule and its battery execution contract.

The comparison carries its own battery and EV states. It must load-balance EV
requests through supported charger settings under the same grid limit, rather
than relying on storage that only the selected strategy charged. Booked and
retained commands remain exact. Native projection certifies every resulting
flow; no grid limit is raised and no result is clipped or fabricated. A baseline
that still cannot run is unavailable. Disclose reduced charging and withhold
cost deltas when delivered EV energy differs instead of pricing missing energy.

User requirement, 17 October 2026: normal collection of history, model learning
and limited fit observations do not create warning banners. Keep their evidence
in diagnostics and informational logs. Operational failures, including an
unavailable savings comparison, remain visible. Forecast quality is separate
from device permissions and plan admission.

User requirement, 17 October 2026 (evening): the planner states each quarter's
battery mode — follow demand, cover demand above an import target, or a fixed
figure that also defends the house limit — from the candidate the optimiser
chose, never reconstructed from forecast flows. The plan lists every load it
separated from base load and which of them the battery may supply; HA executes
that law and the plan view describes the same instruction. See
[battery execution contract v2](battery-execution-contract-v2.md).

User requirement, 23 October 2026: an unplugged car retains future charging
planning and truthful cable telemetry. When a scheduled load cannot execute and
its work must move, forced household replanning is mandatory, including for pool
heating, battery charging and other devices. Release only the affected owner's
commitments needed to remove or reschedule the unexecutable work, including its
source and destination slots. All other executable loads retain the normal
next-hour hold (four quarters at a quarter boundary,
including intersecting slots for a partial current quarter). No household-wide
unlock or manual-click requirement is permitted for this case. Preserve actuals,
outstanding service, original deadlines, equipment limits and permissions. See
[execution-failure replanning and selective commitment release](authoritative-plan-contract.md#execution-failure-replanning-and-selective-commitment-release)
for trigger, retry, accounting and acceptance requirements. This is normative
design; implementation and deployment require separate verification.

User requirement, 20 December 2026. The next-hour hold exists to keep large loads
from flapping when a new plan arrives, so it must not cause a stop and restart
itself. The pool heater and the car charger may put off or drop a held switch;
they may not bring one forward or add one. See
[a held switch may be put off or dropped](authoritative-plan-contract.md#a-held-switch-may-be-put-off-or-dropped).

User requirement, 12 November 2026. A short loss of sensor or actuator readback
holds the accepted settings. Resume from usable readings when the work still
fits. A sustained gap may force a replan only when it meets the evidence and
blocked-work criteria in the [replan admission policy](replan-error-policy.md).
The planner resolves a small shared-grid forecast conflict by resizing only the
affected held battery charge, subject to native proof and the configured import
limit. The aggregate import target and per-phase electrical protection are
distinct constraints.

User requirement, 25 October 2026: an increase in physical pool power may release
only affected pool-ON commitments. An empirical permission that reserved average
draw must be compared with the corrected full demand, using the accepted plan's
explicit planning basis. Normal thermal startup draw is not a rating change.
Keep EV, battery, independently owned circulation, pool-OFF slots, other loads
and explicit bookings held. This grants no household-wide unlock, cross-owner
release or retry with relaxed holds. If the remaining commands are infeasible,
report the conflict without raising the grid limit.

User clarification, 25 October 2026: device learning and device physics are
separate responsibilities, specific to each device type. Thermal response and
electrical demand must be distinct. Refactoring does not authorize restoring
cable gating, EV departure concepts, or changing existing service priorities.
Behavioral checks must exercise the published commands and projections against
independent expectations. See [component boundaries and regression contracts](planner-component-boundaries.md).

User requirement, 27 November 2026: room heating is a whole-quarter heat/no-heat
program. The planner must not choose native device setpoints from predicted
room temperatures. The app resolves a scheduled heating state against live
ambient temperature and the thermostat's supported setting grid. Its target
crosses the heating-call deadband to sustain heat, or stays below ambient to
request no heat. Missing ambient holds the last setting. Native limits and live
import safety remain authoritative.

Fixed-full-load relays and Setpoint heaters with either fixed-full-load or
duty-cycle characteristics consume their measured operating watts throughout
an ON interval, and zero in an OFF interval. They cannot receive fractional
power, minute-level thermostat cycling, or weather-dependent fixed watts.
Inverter Setpoint heaters also receive Boolean interval instructions; only
their measured electrical model may vary their expected ON draw. Comfort
objectives and temperature forecasts remain planner inputs/outputs, separately
from native actuator settings. This supersedes earlier shared-room relay
controllers and numerical room-device setpoint scheduling.

User requirement, 2 December 2026: a heat pump must not be planned as one fixed
consumption. Its expected draw in a heating quarter follows its measured
electrical model: more in the hours after a start than in steady running, by
outdoor temperature. The instruction stays a whole-quarter Boolean. See
[the planned draw](room-heat-pump-model.md#the-planned-draw-built-2-december-2026).

User decisions, 4 December 2026, **subject to change** (built to be seen in a
plan and revised): for a heat pump, heat is Heat at the unit's own setting and no
heat is Off, and no thermostat setting is written. A heat pump with a learned
draw response is planned from it, with a start counted as 0.75 kWh as a
scheduling preference that never enters a cost. The Comfort + 0.5 °C ceiling
that refuses a heating quarter does not apply to such a heat pump: at its own
setting it settles where it settles. See
[heat pump runs](room-heat-pump-model.md#heat-pump-runs-decided-4-december-2026-subject-to-change).

### Room target floors — owner correction, 5 December 2026

A whole-quarter Boolean room command is an economic heating request. Publish
`room_members` and each slot's `room_targets` (configured mode and temperature)
separately, from the current Comfort routine, including empirical/model-missing
and summer paths. Retained economic commands do not retain stale comfort targets.
The app maintains the configured off/frost, setback or comfort floor from current
room observations even when the economic command is OFF. Economic ON can preheat
above that floor. Explicit timed room overrides replace both until expiry/cancel.
Native ambient-derived settings are actuator facts, never the displayed room target.

## Restored room controller targets — 5 December 2026

The owner requested restoration of the varying room setpoint, including
preheating, for every room. Each slot carries the configured mode and minimum
in `room_targets`, and a separate finite `room_control_targets` value. The latter
is the room controller's actual target, shown by its Number and used as the
initial value for +/- overrides. It is not the native thermostat setting or a
label attached to an unconstrained temperature forecast.

Economic interval opportunities remain Boolean. A member with an ON opportunity
maintains the compiled room target; an OFF member maintains the configured
frost/setback/comfort minimum. Both use the existing 0.25 °C heating latch. An
unexpectedly warm room therefore stops heating at its finite target. This
supersedes the earlier rule that an economic ON bypasses any room target.
Overrides replace both demands; cancellation and expiry restore the current
slot's target, not the target from when the override began.

The planner scores the actual floor-controlled thermal and electrical trace,
then compiles the smallest existing 0.1 °C grid target that reproduces the
selected economic opportunity trace. The proof includes the quarter's start,
minute boundaries, delayed-heat peaks, final boundary and member latch state;
the finite-target replay must have the same heat and electricity. Retained
opportunities and targets stay paired, with the current minimum still enforced.
All-OFF, summer, empirical and unmodelled room policies retain their configured
minimum; they do not invent a preheat target. Summer disables economic preheat,
not frost/setback protection. Physical import admission remains authoritative.

The target is shared by the room's members and evaluated against its configured
room thermometer/group. Equipment ambient temperature only translates a request
for a resistive thermostat. Inverter room climates still receive Heat/Off only:
their owner's native temperature setting is never written. Automatic room goals
are not clipped to the manual editor's domain or the equipment's target grid.
Missing or malformed room instructions/readings hold that room's last settings
and report the existing actionable notice; other rooms continue. Restarts and
source gaps do not change release or continuity behavior.

## Inverter heating runs — 5 December 2026

The owner subsequently required inverter air conditioners to follow planned
heating runs and ramp down naturally, without the app interrupting them with
the small room deadband. For a reviewed inverter climate control, economic ON
therefore requests Heat throughout the interval, even above the finite room
target. The unit regulates at its own setting; SHS writes neither temperature
nor fan speed. This supersedes finite-target regulation of economic ON for
these units only. Resistive members still maintain the finite room goal.

Economic OFF still maintains the configured room floor with the existing
0.25 °C latch. Explicit timed room overrides replace the schedule and keep
their target latch. Import relief and override capacity pauses still suspend
Heat, with normal admission on resumption. Missing policy/readings, release
and Verification retain the existing continuity contract.

Both learned and ordinary inverter projections follow this same demand.
Finite goal inference applies only to resistive members; inverter-only rooms
publish their configured floor as the numeric room target. Retained inverter
ON instructions remain runs even if their previous plan carried a higher goal.
When rolling out this change, update the app before publishing the planner's
floor-valued inverter targets; an old app would still thermostat those targets.

### Vacation mode and dew point protection — owner decisions, 5 December 2026

The household's vacation record (`snapshot.vacation`: a switch, a start and an
end, set in Home Assistant) puts every room in Off mode for the quarters inside
it, whatever its Comfort routine says. A room whose "above dew point" box is
ticked, and which measures humidity, is held in Off mode at its dew point over
the last day + 5 °C in place of its Off temperature: never below 5 °C, never
above its Comfort temperature, and not in the summer lockout. Setback and
Comfort are unchanged. One resolution (`resolveRoomTargets`) gives both the
published `room_targets` and what the room search plans to.

None of this is a validity constraint. A vacation record that cannot be read is
no vacation; a room whose humidity is missing, or dew points that cannot be
read, mean the Off temperature. Each is a planning note that names what it is
about, and none takes a room out of a plan or fails one. See
[vacation mode](vacation-mode.md).

Hot water in a vacation (owner, 5 December 2026): the boiler gets no permission
from the vacation's start until 48 hours before its end, and the 150-minute
daily allowance and the 12-hour rule (21 October 2026) are suspended with it.
Inside the 48 hours it stays off until one reheating run of about five hours,
placed where the whole run is best, and the ordinary rules apply from that run
on. A run that cannot be placed in one piece puts the boiler back on its
ordinary rules with the heat owed; nothing throws and the boiler is never left
out of a plan.

## Search continuation and charging runs — owner decisions, 8 December 2026

Record and show why each household search
stopped; let a search that ran out of work continue once in a second request,
publishing the first selection whenever that continuation fails or finds
nothing better; and raise the car's setting-change preference to 0.5 kr so it
charges in fewer runs. None of these adds a validity constraint, a departure
concept or cable gating, and none can fail a plan. See
[search budget, continuation and charging runs](search-continuation-2026-12.md).
