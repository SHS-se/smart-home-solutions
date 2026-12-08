# Planning within Supabase CPU limits

The durable household execution path was introduced on 6 October 2026, commit
`0db98cc`. Current connected-room stages are described below; dated measurements
refer to the release they measured. See the
[measured improvements and scaling handoff](replanning-handoff-2026-10.md) for
earlier evidence and scaling investigation.

Household replanning uses two Edge Functions. `energy-optimisation-ingest`
authenticates the device, writes telemetry and prepares one frozen input. It
admits a snapshot-scoped durable job and returns a pending receipt. HA's existing
status polls then advance bounded batches through ingest and the secret-only
`energy-optimisation-plan-step` endpoint. No new hosting or HA-hosted solver was
introduced.

Each poll claims a home-scoped 60-second lease and fence. Connected jobs drain
at most 24 compact job-owned worker calls within a 25-second exchange budget;
the large immutable execution input and numerical artifacts stay with their
stage owners. Guidance and coupled search use cooperative 150 ms native slices;
forecast replicas use 125 ms to reserve decoding and checkpoint headroom when
four sibling actions share an isolate. Source inference has its own bounded continuation. The
worker checkpoints progress atomically and returns compact dispatch metadata.
The household solve and assembly each receive a separate invocation, and the
parent publishes only the completed, sealed result.

The job has no overall 120-second deadline or 512-call limit. Those former
household limits rejected valid work that was still advancing. Per-exchange
budgets and leases bound individual ownership periods; expiry permits takeover
rather than discarding progress. An unchanged fence can save valid progress
after lease expiry if no takeover has occurred. A new owner fences stale writes.
Real worker/protocol/input failures remain explicit failures.

Atomic publication writes the current plan, run summary and terminal job receipt.
It checks home ownership, received-order head revision, fence, successful step
count, fixed-plan revision and manual request identity. Device/source timestamps
do not order submissions or introduce measurement/forecast validity constraints.
A lost storage reply is recovered from the authoritative home-scoped receipt.

Cloud publication does not complete a website request. Only acknowledgement
that HA accepted the matching published plan completes it. The existing plan
and controls remain retained during pending or failed replanning. The website
polls content deltas every second while waiting. The user withdrew the earlier
10/12-second target for this remediation and required successful completion.

The existing cron sweep prunes bounded terminal history; it never solves a job
or expires healthy pending work. HA receipt polling currently drives progress,
so disconnecting HA pauses advancement. Automatic replanning on newly published
prices remains enabled; unchanged price refreshes do not trigger a full solve.

Fixed-plan activation retains its synchronous preflight through the same batch
transport/parser, with its separate 120-second and 512-call bounds. Those are
not household/manual job limits.

## Search continuation (8 December 2026)

A household search that ends `grant_exhausted` continues once: the worker
checkpoints the complete first selection in the `solve` phase and the next
request searches the same frozen problem again with a fresh grant and one
finalist. The better-scoring selection goes to assembly. The durable stage
machine gains only the `solve → solve` transition; the stateless stage path
gains a `continue` stage. A failed, killed or lost continuation is never
retried and never fails the job: the first selection is assembled. Every run
stores why its search stopped in `summary.search`, and the planning log shows
it. Design, evidence and bounds are in
[search budget, continuation and charging runs](search-continuation-2026-12.md).

## Validation and limitations

The final live test completed 282 worker calls and 22 auctions, published once,
received matching HA acceptance and appeared as the same plan in the portal.
Click to HA acceptance took about 6m58s; exact website render latency was not
captured. Full canonical output and contract tests passed. New lifecycle tests
cover ordered appends, duplicate/lost replies, lease takeover, stale writes,
home isolation, durable assembly and completion only after matching HA acceptance.

This fixes completion across bounded requests, not transport amplification.
Completed state is downloaded once per batch and resent/replayed on every
worker call. The successful live run sent approximately 997 MB of worker request
bodies and downloaded 133 MB through batch-load RPCs. These are uncompressed
application payload counts, not billed traffic or a fleet capacity guarantee.
Final assembly also remains a synchronous Edge CPU section; the measured live
assembly took 184ms, which does not guarantee the same margin for larger homes.

## Where a replan's seconds go

Measured on TEST, 11 November 2026, from `energy_replan_events` and the stored
job and run rows. A manual replan took 11–16 s from the click to publication:

| Segment | Seconds | What it is |
|---|---|---|
| Click to capture | about 2 | The realtime wake of Home Assistant's long poll. |
| Capture to admitted | 6–7.5 | Home Assistant finishes its capture and uploads; ingest stores telemetry and prepares the frozen input. The split between the two is not recorded. |
| Admitted to solving | 1.5–2 | The poll that starts the solve. |
| Solving to published | 3–5.5 | Room preparation, search, assembly (`summary.calculation_ms`, 4–5 s) and publication. |

Two changes shorten this without changing any plan:

- A job that nobody has claimed is ready at once, so its receipt asks for the
  first poll after 100 ms instead of a full second
  (`20261111170000_start_admitted_planning_jobs_at_once.sql`). A leased or
  retried job keeps its paced wait of at least a second.
- The room search computes only the temperature rows a room can reach
  (`reachable_rows` in `planner-core/solver/src/room_heating.rs`): between its
  passive and its fully heated transition carried forward from the start. The
  plan is identical; a read outside those rows recomputes the whole table. On
  the TEST home's floor-heated room this took the preparation request from 843
  to 506 ms locally. Rooms that can reach their whole grid gain nothing.

Ingest reads the comfort targets, value settings, grid limit, device models and
replan state together instead of one after another.

## Room preparation within the hosted CPU limit

The hosted planner prepares one ordered room seed per request using the same
frozen capture. It reconstructs the remaining import headroom and solar surplus
by subtracting completed rooms' demand in the original planning order. Connected
rooms then enter separate catalog, coupled-search and independent-certification
actions before household problem assembly. The household solve and the final
refinement/assembly each receive a separate request.

The caller checks the snapshot identity and requires the room cursor to advance
by one during proposals. At the final connected-network barrier the room cursor
can remain fixed while the opaque native work cursor advances. Each remote
exchange has a 25-second deadline.
Partial preparation results stay inside the planning attempt. A failed attempt
can retry from the captured input while the accepted plan stays active.

## Minimal room-fit transport (27 November 2026)

A learning request owns one room and advances either its body optimizer, one
exchange-inference replica, or publication. The mathematical learner, four
replicas and 30-day fitting window are unchanged. Worker protocol 3 changes the
transport independently of the accepted learner identity.

Source acquisition reads only the receiving room's model and context. Immutable
qualified observations and publication context are stored once. Numerical claims
omit the previous accepted reference; publication reads that exact reference only
when an unidentified attempt must retain it, under the original model revision
and binding. A successful fit does not download the old posterior.

Each inference replica has its own scratch row. Numerical claims load only the
active replica and a bounded page of native observations. Checkpoints send only
its replacement, with generation, fence, model revision and the scalar cursor;
they do not echo the previous state or rewrite completed sibling replicas.
Lossless packets share repeated regime parameters and clock fields while keeping
all covariance entries, random state, hazards, weights and particle multiplicity.
Publication joins the replicas in their original order once. Reset, supersession
and publication delete the scratch through its existing owner.

Deployment activates this wire protocol only after checking the hosted worker's
capabilities. A compatible rollout preserves the captured observations, progress
and physical lease. In-flight older workers may finish their owned request; they
cannot acquire new work after activation. This does not schedule another fit.

Protocol 4 adds a thin dispatcher that directly awaits up to two learning
requests at a time, using the same two physical tickets and fair owner queue.
Slot one calls `energy-device-learning`; slot two calls
`energy-device-learning-peer`. Both entry points use the same handler, capabilities,
400 ms numerical budget and fenced ownership. Separate functions prevent the
two slots sharing a JavaScript isolate. Deployment verifies both executors before
installing the dispatcher that uses their routes; neither routing nor executor
identity changes numerical cache identities or optimizer progress.
A dispatcher starts at most 24 children during a 25-second start window; its
last group may take another 25 seconds. It imports no fitting kernel. One
`pg_net` wake starts each dispatcher rather than each numerical slice. Only an
observed terminal 546 response permits immediate delivery recovery. A timeout
retains the reservation because it does not prove that the worker stopped.
The one-second observer examines the bounded reservations and recorded request
IDs; root expiry never cancels an assigned child.

Protocol 5 lets the same two slots advance different replicas of one room when
no other eligible room needs the second slot. Source, body fitting and publication
remain exclusive. A replica owns its exact delivery UUID, process epoch and
sequence; the sequence also protects work that advances within the same source
row. It never acquires or releases the room's shared lease. Each retry and its
diagnostic belong to that replica, while the visible job error is their aggregate.
The final checkpoint joins only after all four replicas finish, and publication
waits until every physical delivery has released its slot. Completion order
does not change the original ordered numerical assembly.

The protocol-4 owner drains before the first parallel admission advances the
job fence once. Captures, generations and replica bytes remain unchanged; a late
old checkpoint, failure or release cannot affect its siblings. A proven 546
recovers only its delivery, and ambiguous timeouts retain their reservations.
Replica claims wait for the brief shared job-row update: skipping a contended
row would strand an assigned sibling until its lease expired. Reverse paths
take ticket locks nonblockingly. A separate-connection PostgreSQL test with
synthetic owners verified simultaneous claims and both final checkpoints,
including the single completion-barrier increment. Unreadable derived fit state
keeps the existing restart policy, fencing siblings before clearing scratch.
This transport change does not alter the learner identity or request another fit.

Body fitting receives a losslessly compressed immutable numerical descriptor
and original capture bytes. Publication retains its full original database
metadata. A damaged derived packet is discarded and rebuilt from that capture,
without discarding the optimizer checkpoint. Replica pages remain independent.
Each numerical request budgets 400 ms, including replica unpacking, with unpack
and pack timings reported separately. Parent populations are indexed once per
replica advance rather than scanned for every particle; floating-point order
and random draws are unchanged. This pure-code optimization follows the normal
generated learner-identity transition and therefore causes one initial refit.
Both executors and dispatcher capabilities must match before activation.

At the completed capture handoff, SQL validates the compact execution metadata
before attaching the already authenticated ordered receiver populations. Both
writes commit in the same transaction; attachment failure preserves the complete
capture for retry. Large populations never pass through the generic metadata
validator, and the stored execution JSON retains its exact prior representation.

Planning source capture also reuses a certified fitted block that overlaps the
start of the model's history. It retains the original envelope and digest; the
existing qualifier clips native intervals to the requested population. Binding,
policy, graph and correction checks still apply. Heated receivers select their
own source reader before the passive reader scans household evidence.

Planning capture also stores its complete ordered process continuation as an
opaque lossless packet. Its scalar phase, room and source-row cursor remain
readable to SQL. The admitted input is compressed once per owned runtime and
reused while the original admission JSON remains authoritative for publication
and hashing. Capture and runtime cursors advance in one transaction under both
writer fences, removing the extra runtime-checkpoint round trip per slice.
The numerical prefix-cache identity is independent of the wire revision.
Capture protocol v6 adds a bounded analysis-only irradiance repair pass before
any household source block freezes. Incompatible derived preparation restarts
inside the admitted attempt without changing accepted instructions or physical
fitting mathematics. The accepted learner identity is unchanged.

Room numerical data follows the stage that consumes it:

| Stage | Data crossing into the worker |
| --- | --- |
| Admission | Model headers and their revision/binding identities. The admission transaction freezes the corresponding accepted populations under the new job. |
| Receiving-room qualification | The active room's frozen population and observations. Completed rooms remain in database scratch. |
| Capture completion | Room keys, dependency lists and initial temperatures. SQL restores the selected full nodes into the frozen execution input. |
| Ordered room proposals | Current node geometry, state and exact ordered peer dependencies. |
| Native catalog compilation | One receiving population at a time. The existing catalog pages retain its exact numerical records. |
| Coupled search guidance | Bounded selected hypothesis records and active sampled state; completed interval operators become immutable job pages. |
| Coupled command search | Compact command intent, active states/adjoints, complete programs and requested immutable operator/trajectory windows. |
| Independent candidate certification | One frozen complete program, the immutable network/catalog and fresh replica checkpoints for that candidate's identity and round. |
| Household solve | The qualified complete room program and matching forecasts/demand. |
| Snapshot sealing | Small snapshot fields and one original node at a time for the same JSON snapshot hash. |

The full execution input remains database-owned for replay and publication.
Catalog identity hashes use the exact JavaScript-encoded prefixes and numerical
record bytes in their original order. Transport projections leave the public
snapshot contract, physical model, uncertainty populations and source ownership
unchanged. Compatible deployment readers let already-owned requests finish
under their existing fences.

## Connected-room state capture (26 November 2026)

Hosted room capture freezes the accepted receiving-room models, the app-owned
connection map identity and the current observations under the admitted planning
job. Headers travel in the input; the admission transaction pins the matching
numerical populations alongside it. Connected-state inference uses scratch owned by that same durable
planning job. This preparation finishes before native room scheduling starts;
it does not create a separate actor or a second learning-job kind. Existing
accepted instructions remain active while preparation advances.

Each receipt poll claims the existing home/job lease and drains compact owned
worker actions within the existing 25-second exchange deadline. The authenticated
request contains only job/home/fence and an action; ingestion reads persisted
metadata and imports no inference or fitting kernels. The worker loads and
checkpoints one bounded stage directly. Source completion freezes execution
arguments before native preparation. No source snapshot or posterior population
is returned through ingestion on each action.

Before source actions freeze anything, a serialized repair cursor visits
received native irradiance gaps. Each bounded window gets one opportunity to use
`historicalIrradiancePoints`, the analysis-only archive. A source-qualified,
null-only repair RPC checks the home/job/parent fence, capture cursor, optional
runtime/slice fence and absence of frozen blocks or completed nodes. It cannot
copy forecast irradiance into observations. Missing or unavailable analysis
advances the cursor and records a diagnostic; planning never waits for coverage.
Newer unpublished analysis hours are reported as ordinary late data. A later
capture retries and the existing prefix proof incorporates any source correction
without refitting the thermal body. The source actions then are:

1. Freeze valid source blocks from the fitted archive or a prior capture inside
   PostgreSQL. Source policy, graph, binding and correction clocks must match.
   Only missing or dirty extents require a bounded native history read. Existing
   blocks remain immutable for this attempt. The scope runs from the accepted
   model's `basis.history_from` to the frozen planning clock; it has no arbitrary
   recent-history window.
2. Decode and independently qualify the receiving room's complete population.
   Receiver and named peers retain physical source identity and dated assignments.
   Later reporting evidence may reclassify an earlier freeze, even if no old raw
   row changed. Unknown values and native interval boundaries remain explicit.
3. Verify a reusable inference prefix by its exact qualified numeric bytes. The
   accepted fit contains a trained process belief and prefix proof. Later global
   checkpoints retain each ten-day prefix and the latest prefix; a correction
   selects the latest earlier matching checkpoint, or starts from the proper
   prior when none matches. Raw dirt alone never certifies numerical reuse.
4. Advance the accepted learner's per-edge regime belief while holding the
   thermal body, heater and noise parameters fixed. Each particle carries the
   correlated receiving temperature, stored heater heat, incoming log rates and
   unknown regime centers. An edge reset redraws only that edge; the other
   edges' learned state and covariance remain intact. Four independent numerical
   replicas initially contain 256 conceptual particles each. Local continuation
   and reset proposals update each replica's marginal log evidence; that evidence
   weights replicas together. Resampling occurs at effective sample size below
   half the replica population. Exact duplicate states share storage and retain
   their multiplicity. There is no parameter jitter, process floor or recency
   window. Initial edge tags, reset priors, initial hazard prior, random state
   and likelihood weights persist with the belief, including across correction
   replay. Native observation updates are canonical across request partitions.
   Cached beliefs stop at the received prefix; propagation over a late tail,
   including possible resets, is a separate copy, so newly arriving observations
   are not skipped on the next capture.
5. Assemble receiving nodes and check dependencies once after all nodes finish.
   Native proposals and joint trajectory replay then advance under their own
   monotone work cursor in the same planning job. The room index can stay at the
   final proposal barrier while trajectory work advances. Completed trajectory
   counts resolve once; seed, algorithm, model and source inputs stay immutable.

Inference approximates reset timing at the start of each native observation
interval. The finite particle population and conditional Gaussian state updates
are numerical approximations, not an exact Bayesian posterior. Replica effective
sample size, marginal log evidence, conceptual and distinct particle counts, and
numerical failures are retained as diagnostics. A zero edge can acquire a reset
prior only from eligible historical contrast and an identified receiving-rate
scale; topology alone never creates credited heat. Without that scale the edge
stays present with an unresolved-scale diagnostic until body learning supplies it.

Native forecasting replays the connected network jointly under common numerical
paths for competing commands. Conditional no-reset and reset strata represent
rare changes without relying on accidental event hits. The resulting expected
electrical demand enters the existing household capacity policy; the rate mean
alone does not form the final energy ledger. The completed capture freezes the
algorithm, accuracy policy, seed, artifact/runtime identity, outer trajectory
counts, replica counts and actual replayed-path count for exact downloaded replay.

The owned runtime advances through capture, ordered seed preparation, catalog,
coupled search, independent integration/qualification, solve, assembly and ready
stages. Native code compiles
probability headers and selects hypothesis indexes. Exact UTF-8 hypothesis records
are stored in independently compressed, approximately 64 KiB pages with explicit
byte offsets; an oversized record gets its own page. Selected reads decompress
only their pages, without pruning hypotheses or rebuilding probability weights
in SQL. Immutable network/context and opaque numerical checkpoints travel as gzip
payloads between the database and worker.

Coupled command repair keeps all rooms in one complete Boolean program. Native
code compiles exact affine operators from the authoritative simultaneous thermal
transition, including delayed heat and heater-to-neighbour-to-self feedback.
A separate native guidance domain supplies four outer draws with conditional
reset strata; the final certification domain is not used to tune candidates.
The search uses exact endpoint operators and reverse sensitivities for single,
paired and block edits. A full scalar-seed repair lane targets electrical and
expected upper-temperature excess while the literal lane continues. Heat additions
blocked by an upper limit enter that same repair lane from the latest retained
program, allowing a compensating heater reduction elsewhere. Ranked individual
quarters remain eligible even when a longer prefix shares a blocked first quarter.
All repair trials consume the same search allowance. Only complete
programs passing those guidance checks enter the frozen best-first candidate
set; rejected trials do not replace a retained program. Final independent
certification still applies the full comfort, cost and electrical requirements.

Operators and endpoint traces are stored once as opaque immutable records in
`private.energy_room_search_pages`, not as hypothesis indexes. Search checkpoints
carry active physical states, adjoints, gradients, edit cursors and program/page
references. Matrix and reference arrays are not echoed with every checkpoint.
The native API receives compact command intent and asks for bounded windows of
up to 64 quarters; cold operator reads have a roughly 1 MiB allowance. A retained
search-only Wasm instance caches at most 16 MiB of endpoint operators and 1 MiB of
auxiliary immutable records. The database remains authoritative. Cold misses,
eviction and isolate restarts retrieve the same pages and produce the same
program; cache state is neither an executable checkpoint nor a source of truth.
Local execution owns an explicit in-memory artifact store and drives the same
native search and frozen-candidate lifecycle. It separately retains validated
native probability headers by the full computed forecast identity, matching the
hosted catalog's one-time compilation. Bounded local continuations reuse those
headers; changed inputs compile a new set. Header cache entries are neither
serialized continuation state nor live values in prepared forecast products.

Guidance and search use a cooperative 150 ms native clock, with bounded work and
page requests. A search work unit advances one quarter batch over the active
scenario/edit population. Work allowances are computational limits, not model
validity thresholds or evidence of global optimality. Search reports attempted
changes, rejected constraints, remaining cold exposure and allowance exhaustion.
No warning describes a finite search result as the best attainable schedule.

Before certification, search freezes at most three complete programs in its own
best-first order. Starting another program changes the execution identity,
increments the certification round and atomically clears all replica checkpoints,
completed counts and leases while retaining the immutable catalog and search
pages. A failed candidate cannot erase the retained reference result. The first
qualified candidate outranks all remaining programs, so lower-priority
certification is unnecessary. This ordering is frozen before certification; it
is not adapted to those independent draws.

Each native replica invocation starts a 125 ms clock before decoding its input
and has a hard ceiling of 131,072 work units. It checks the clock after a
completed minute or a batch of up to 64 reset events has advanced the cursor.
The clock lives only in the request, so resumption uses the checkpointed physical
state and random sequence. The 1,000 ms CPU gate measures the two complete
concurrent handlers together, including checkpoint serialization.

Integration schedules up to four forecast replicas in groups of at most two
concurrent worker requests. The caller awaits each group and checks the shared
deadline before launching the next. These are distinct from the inference replicas.
The ingest entry point uses native `Deno.serve`. Synthetic hosted comparisons
showed the legacy standard-library HTTP adapter exhausting the function-call
allowance across separate bounded exchanges; the native adapter completed those
same exchanges. Keep the native server boundary as well as the per-exchange cap.

An exchange shares a 24-call allowance across every worker stage and replica,
reserving six calls for upstream hops within Supabase's
[30-call per-trace limit](https://supabase.com/docs/guides/functions/recursive-functions).
A complete wave and its barrier must fit before launch. Exhausting the allowance
returns pending; the next external receipt continues the same numerical job.
The runtime also handles a thrown `RateLimitError` and persists its `retryAfterMs`
alongside the existing retry backoff. Trace propagation is not stripped or reset.
Each subordinate writer holds its own lease and cursor under the active parent
fence. Shared home/current/job authority locks avoid serializing sibling work;
no lock spans computation or HTTP. A late child after parent release or takeover
cannot checkpoint. The balanced barrier merges completed replicas in index order.
New forecasts freeze the v3 estimation policy at capture: 64 stochastic
trajectories across four independent replicas, or one exact trajectory for
deterministic physics with zero counts for the other replicas. The native
comfort, cost and electrical comparisons select the complete command vector from
those joint physical paths. Cold exposure remains the expectation of positive
pathwise shortfall. Upper comfort is checked on probability-weighted expected
interval-end temperatures against the configured band and the expected complete
literal/mandatory references, including delayed and neighbour-transferred heat.
An individual thermal path does not veto the schedule; electrical checks remain
pathwise. Publication does not wait for repeated doubling to
stabilize every future temperature or energy mean to a display tolerance.
These are finite-sample estimates; a borderline decision can differ from one
made with more samples. Actual trajectory, conditional-path and replica counts
are archived after evaluation. Completed historical captures retain their
recorded counts; unfinished v2 captures require a fresh capture. There is no
whole-job timeout.

The parent loads the completed execution input and result once for atomic
publication. Publication, supersession and terminal failure delete compiled
catalog, immutable search pages and replica scratch immediately. Successful publication moves exact
execution arguments into the existing single current-input record per home and
removes the execution scratch after validation. Historical run summaries do not
acquire full posterior archives. Local downloaded replay uses the same indexed
native engine, canonical merge and frozen completed trajectory counts.

Process and filter work have a cooperative 600 ms allowance. Inference can stop
between conceptual particles within a native row, retaining local proposals,
integer child references, replica progress and random state in attempt scratch.
Only a completed row can become a reusable source-prefix belief. Tail prediction
uses a separate bounded worker action and is never written to that evidence cache.
Prefix reuse selects the newest exact match inside PostgreSQL, returning only
that belief. Invalid newer candidates never download their posterior populations.
Raw acquisition keeps its ten-day blocks. Derived inference keeps ten-day anchors,
the latest observed prefix, and a sparse daily ladder: step `s` at observed step
`n` survives while `n-s <= 2*(s & -s)`. This adds recent correction recovery points
without retaining a posterior for every day. Obsolete daily cuts are skipped;
an unobserved planning tail cannot age the ladder. The source hash, chronological
updates, random streams and numerical learner remain unchanged.
In-flight captures without the observed-prefix clock continue with their existing
anchors. Old RPCs remain usable during deployment, and active numerical state is
not rewritten. Newly qualified rooms adopt the sparse ladder. This cannot
retroactively create an interior checkpoint inside an already accepted fit;
that first cold replay is still required if its end-only source proof fails.
The numeric loader
sends bounded row slices for process inference, metadata for prefix verification,
and complete rows only where qualification or a bounded initial-state estimate
needs them. Completed nodes are omitted from intermediate numerical payloads and
retained by the database. Consecutive prefix completions may use the same request's
remaining allowance; every checkpoint and native stage retains home, lease, fence
and cursor checks. This is bounded work in the existing receipt-poll path, not a
new actor or an unbounded loop within one Edge invocation.

Ordinary late observations and corrections repair the next capture automatically.
The same body model remains usable; corrected source evidence does not wait for a
daily thermal refit. A source-assignment or graph change fails its source fence.
Numeric scratch carries the learner digest, explicit capture/execution protocol
revision, native artifact identity where applicable, and V8 runtime. Incompatible
scratch restarts within the admitted attempt or uses the existing planner-upgrade
recapture path while accepted controls remain active. Incompatible orchestration
or assembly changes must bump their explicit protocol independently of model
fitting; UI edits do not force a thermal refit.
Recognized compressed-artifact or catalog-directory corruption resets only the
fenced derived runtime and rebuilds it from immutable admission/source state.
A stale repair cannot delete a newer cursor, identity or owner. Numerical/model
errors are not reclassified as storage corruption.

Missing or late quarters are ordinary inputs. They remain unknown, are estimated
conservatively by the room model, and never become measured zero heat or a
persisted sensor value. An unreadable or malformed receiving model/source is
isolated to that room with diagnostics; accepted comfort instructions and
empirical electrical demand remain available. An observed-only room, or a room
whose installed heater has no identified gain, can participate as a passive
thermal node without gaining actuator authority.

The handler CPU gate exercises cold staged source, qualification, process,
filter, guidance, coupled search, independent certification and assembly calls
using synthetic history, including widest/stiff resumed cases and artifact and
checkpoint serialization. Its existing budgets remain unchanged. Local scaled measurements
are a regression check, not proof that every hosted request fits Supabase's
strict two-second CPU limit; qualification population size and checkpoint
transport remain explicit scaling costs.

Completed execution arguments are stored atomically with their published run
in `private.energy_planning_current_input`. They contain the final derived network,
process parameters and posterior actually sent to native planning, plus the
planner/runtime identity and snapshot hash. The admitted descriptor remains
immutable. Exactly one completed input per home survives planning-job cleanup;
publication replaces it with the new plan ID. Historical runs remain summary-only.
The current input can be read through a service-only, home-scoped RPC. The portal's lazy replay download uses a
separate customer-authorized RPC pinned to the selected run, rather than
reconstructing arguments from the current snapshot. Its version-3 bundle names
`executeRulesPlanning`, preserves all captured arguments and planner/runtime
identities, and needs no current observations or fitted models to replay.

Per-request CPU is only one acceptance measure. Complete cold and subsequent
captures must also be measured for receipt count, total elapsed work and payload
volume on a long native history. Initial full-history optimization on every plan
was rejected by that measurement; accepted-fit beliefs, exact prefix reuse and
bounded numeric transport remove that repeated work. Hosted SQL/network latency
and receipt pacing still add to local benchmark time.

The current four-replica regime estimator was also measured on an independent
400-day, one-receiver/one-peer synthetic history (38,400 native quarters), with
256 conceptual particles per replica. Cold inference used 837 bounded numerical
calls and 501.8 seconds of local work. Appending four days (384 quarters) to that
trained belief took 4.0–6.2 seconds across stable, abrupt, gradual and frequently
varying histories. These are estimator measurements without database transport
or receipt pacing, not end-to-end plan latency. They confirm that a stable long
prefix need not be replayed to adapt; cold repair remains substantial work and
accepted controls must continue while it runs. The source-capture and complete
joint-forecast measurements must report their separate receipt and payload costs.

A separate synthetic 15-node, 72-hour forecast exercised the production owned
client and worker handlers with four Deno worker isolates, the 24-call exchange
allowance and one-second receipt pacing. It completed 2,048 outer trajectories
(4,096 conditional reset branches) in 64 receipts and 225.5 seconds locally,
using 650.3 seconds of total process CPU. Its 1,335 worker calls transferred
200,379 request bytes and 191,841 response bytes. Exact serialized catalog and
checkpoint RPC payloads totaled 655.3 MB read and 391.5 MB written. This test used
a fetch adapter and in-memory RPC storage, so those figures measure computation,
serialization and call volume; they exclude real network and PostgreSQL latency.
Separate SQL integration tests verify fencing, publication and downloaded replay.
Neither measurement replaces the unchanged per-request CPU gate or hosted
qualification.
