# Search budget, continuation and charging runs (8 December 2026)

Owner decisions, 8 December 2026, after a published plan split the pool heat
pump into two runs in one night and the car into four charging runs:

1. Record why every household search stopped, and show it in the planning log.
2. Let a search that ran out of its work budget continue in a second worker
   request, instead of being limited to one request.
3. Make the car prefer fewer charging runs, through the objective.

No departure concept, cable gating, minimum dwell, timer or schedule
postprocessing is added. Nothing here can fail a plan or leave a device out.

## Evidence

A recorded production case was replayed outside this repository with the
production planner, input and work grant. No household data is kept here; only
the aggregate figures below.

| Search | Stopped because | Score (kr) | Pool starts in 72 h |
| --- | --- | --- | --- |
| As published (grant 1.52e9) | work budget ran out | −400.98 | 4 |
| 1.1 × grant | work budget ran out | −384.05 | fewer |
| ≥ 1.75 × grant | search finished | −384.22 | 2 |

The replay reproduced the published plan exactly. With more work the pool ran
once that night instead of twice and skipped a later run: about 10.5 kr less
electricity and 6 kr less start wear over the 72 hours. Nothing recorded that
the published search had been cut off: the native result reports
`termination`, `work_used` and `evaluations`, and none of them was stored.

The grant cannot simply be raised. Locally the first solve used about 1.07 s of
CPU in Wasm and a 2 × grant about 1.33 s, against the hosted two-second request
ceiling and this repository's 1.5 s gate on a baseline machine.

The car stayed in four runs at every grant up to 100 ×. That is the objective,
not the budget: a setting change cost 0.125 kr, so quarter-hour price
differences of a few öre were worth a stop and a start.

## 1. Search termination is recorded and shown

`solveRulesPlan` returns the native search record beside the selection, and
`assembleRulesPlan` carries it out as `OptimisationResult.search`. It is not
part of the plan sent to Home Assistant. Publication stores it in
`energy_optimisation_plan_runs.summary.search`:

```json
{
  "first": { "termination": "grant_exhausted", "work_used": 0, "work_grant": 0,
             "evaluations": 0, "score_sek": 0 },
  "continuation": { "outcome": "adopted", "termination": "bounded_complete",
                    "work_used": 0, "work_grant": 0, "evaluations": 0, "score_sek": 0 }
}
```

`continuation` is `null` when none was due. Its `outcome` is `adopted`,
`kept_first`, `failed` or `abandoned`; the last two carry a `detail` and no
search figures.

The planning log copies `summary.search` into the run's row, where
`calculation_ms` already travels (`project_energy_planning_event`). The row's
text says, beside the run it describes:

- nothing extra when the first search finished within its budget;
- that the search was continued and what it gained, when a continuation was
  adopted or found nothing better;
- **"Search stopped at its work limit."** when no search for the plan
  finished, which is the case to look for.

The expanded row gives the work used against the grant, the evaluations and
both scores. Rows written before this change have no `search` and read as
before. There is no banner.

## 2. A cut-off search continues in a second request

### What was chosen

When the first search ends `grant_exhausted`, a second search of the same
frozen problem runs in its own worker request with a fresh grant, and the plan
with the better score is published. The second search differs in one recipe
field: `finalists` is 1 instead of 4.

The first search spends half of what is left after construction on refining
each of four constructed finalists, then climbs from the best with the rest.
When that climb is the part that ran out, the second search gives it the
finalists' half as well: same construction, one finalist, the whole remaining
grant on one climb. On the recorded case it finished (`bounded_complete`) at
the unchanged grant with the same plan and score as the ≥ 1.75 × search.

Both searches score the same problem with the same objective, so their scores
compare directly. The continuation replaces the first selection only when its
score is better by more than the solver's own `minimum_gain_sek`; otherwise the
first selection is published unchanged. The result is therefore never worse
than today's.

### What was considered and not chosen

- **Seeding the second search with the first selection.** This is the more
  direct continuation: skip construction and climb on from the incumbent. The
  native ABI has no incumbent input, so it needs a Rust change, ABI 19 and a
  rebuilt Wasm artifact. It remains the natural next step if the second search
  proves too weak on the bench; the orchestration below would not change.
- **Raising the grant.** Rejected by the CPU measurements above.
- **Changing the recipe for every plan.** One finalist was better on the
  recorded case but not uniformly on synthetic cases; as a second opinion it
  cannot make a plan worse, as a replacement it can.

### Bounds and failure behaviour

- At most one continuation per plan. Its request has the same size as the
  first solve: one native solve of the same problem at the same grant.
- It is deterministic: no clock, no randomness, the same frozen input. Local
  execution (`generateRulesPlan`, `executeRulesPlanning`, the downloadable
  replay) runs the same continuation in-process, so a replay reproduces the
  published plan.
- A continuation that fails natively, throws, or cannot be checkpointed keeps
  the first selection and records `failed`. Planning proceeds to assembly.
- In the durable job the first selection is checkpointed in the `solve` phase
  together with the worker fence of that request. If a later request finds
  that packet under a fence more than one step on, an earlier continuation
  request did not finish (killed, timed out or lost): it is not retried. The
  first selection goes to assembly and the record says `abandoned`. A
  continuation can therefore cost one extra request, never a loop.
- The stateless stage path (`generateRemoteRulesPlan`) calls a `continue`
  stage after `solve`; any error from that call keeps the first selection.
- `checkpoint_energy_owned_planning_stage` now accepts `solve → solve`. Nothing
  else about the stage machine, leases, fences or publication changes.

The only case where a hosted plan and its local replay can differ is an
`abandoned` or `failed` continuation; the run summary says so.

### The planner bench runs the same continuation

Owner decision, 8 December 2026: bench scores must be those of the plans a
version publishes. The decision to continue, the continuation's recipe and the
adoption margin live in one module,
`planner-wasm/search-continuation.ts`, used by production and by the bench's
planner entry point (`bench/wasm-planner.ts`).

- A version's bench worker runs one native search per request, as production
  does. When the first search ran out of work its response carries an offer
  (the score to beat and the margin); the Edge runner sends that offer back to
  the same pinned worker in a second request, which searches again and returns
  the better plan or nothing. Each request is one solve and its hot-water
  completion, the size a bench request already was.
- The in-process reference (`bench/run.ts`) runs both searches in one process
  and publishes the same record; a test holds the two paths equal.
- A second request that fails fails the bench task, which is retried. Unlike
  production the bench does not fall back to the first plan, because a score
  must not depend on a transport error.
- Versions from before the continuation never offer one and are planned in
  one request exactly as before. The case, household, adapter inputs, referee
  and scoring are untouched, so the planner version is still the only variable.
  Commit `8d82fc8`, the first with the continuation in production, was packaged
  for the bench before this and shows its first search only.

## 3. Fewer charging runs for the car

The approved policy of 5 November stands: a preference per requested EV setting
change, counted in `continuity_sek`, separate from the electricity bill and from
wear ([charging continuity](charging-continuity.md)). Its value for the car
rises from **0.125 kr to 0.5 kr per change**, so an extra run (a stop and a
start) costs 1 kr, a third of a pool start. The home battery's 0.125 kr is
unchanged.

Synthetic evidence: twelve three-day variants of the repository's invented
CPU-gate household, with generated prices, driving, grid limits and starting
charge (nothing measured), each planned with the continuation above:

| kr per change | Charging starts | Setting changes | Cost at the old preference (kr) | Energy in the car at the end (kWh) |
| --- | --- | --- | --- | --- |
| 0.125 | 29 | 80 | −623.0 | 492.4 |
| 0.25 | 22 | 64 | −623.7 | 488.8 |
| 0.5 | 16 | 41 | −628.0 | 484.9 |
| 1.0 | 16 | 32 | −640.4 | 478.1 |

"Cost at the old preference" is each plan's score recomputed with 0.125 kr per
change, so the column compares plans and not prices of preference. At 0.5 kr
the starts fall by almost half for 5 kr across 36 plan-days; 1 kr buys no
further starts and costs 12 kr more. 0.5 kr is the value where the gain stops.

The preference still counts current changes inside a run, as approved on
5 November. A separate cost per start alone would need a native change.

## Results on the recorded case

Replayed outside this repository through the changed TypeScript entry points
and the unchanged production Wasm. Scores are in kr over the 72-hour horizon.

| | First search | Continuation | Published score | Pool runs that night | Car runs that night |
| --- | --- | --- | --- | --- | --- |
| Before | ran out, −400.98 | none | −400.98 | 2 | 4 |
| With the continuation | ran out, −400.98 | finished, −384.22, adopted | −384.22 | 1 | 4 |
| With the continuation and 0.5 kr | ran out, −385.70 | finished, −387.55, first kept | −385.70 | 1 | 1 |

The continuation alone reproduces the ≥ 1.75 × result exactly: 10.5 kr less
electricity and 6 kr less start wear, two pool starts in 72 hours instead of
four. With 0.5 kr per change the car charges in one run at one current where
it had four runs and twelve setting changes. That plan costs 2.1 kr less
electricity because slightly less is charged within the horizon, and scores
0.7 kr below the continued plan when both are priced at the old 0.125 kr. In
that last row the first search already found the single pool run; the
continuation finished and found nothing better, which is the "kept first"
case.

CPU of each request, cold, through `handleEnergyPlanningStep` on the
development machine (not scaled to the gate's baseline): first solve about
1.10–1.14 s, continuation about 1.10–1.17 s, assembly about 0.28 s. The
continuation is the same size as the solve request that already exists; it
does not make any request larger. `scripts/check-planner-handler-cpu.ts` now
runs the continuation request for both of its plan fixtures, whose first
searches run out of work, and takes the worst of the three requests against the
unchanged 1,500 ms budget.

## Verification

CI on `dev` ran the unit suites, the accepted planner contracts, the handler
CPU gate, the Rust and Wasm reproducibility checks and the browser suites.
The first push failed four unit tests, all repaired without touching an
accepted contract:

- Two boundary tests and the deploy classifier: the transport modules had
  begun importing `rules-planner.ts` for the two continuation helpers, which
  pulled the search kernel into ingest. The helpers moved to the kernel-free
  `planner-wasm/search-continuation.ts`.
- "EV charging has no planner minimum runtime": its car sat 2 % under its
  limit and no longer charged at all. See the consequence below. The test now
  makes its one cheap quarter pay to be used, and still requires that a run
  shorter than an hour is planned.

### A consequence of 0.5 kr: small top-ups wait

An extra charging run costs 1 kr of preference, so a top-up whose worth (the
value of the energy in the car less what it costs to buy) is under 1 kr is not
planned. A car a kilowatt-hour or two under its charge limit stays there until
the gap is worth a run, or until a quarter is cheap enough. A car below its
readiness floor still charges, because the readiness rule outweighs the
preference. This is the same effect that leaves slightly less in the car at the
end of the recorded case.
