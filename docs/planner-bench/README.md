# Planner bench

Benchmark history starts at `4cc6718cecdcc6b06fbc48216c504e6022fd659d`
(`2026-10-07T16:37:53Z`). Earlier runs and their results are deleted from TEST.
The runner excludes earlier commits before inspecting or solving their planner,
including explicit selections and `all`; the TEST database rejects their reinsertion.
Cases, measured history and scoring rules are retained.

The bench decides whether a planner change is better by showing it, not by a
gate table. Every planner version plans the same set of test cases, for the
same household, and is scored the same way at what electricity really cost.
You can look at each plan beside the planner that is running now and score it with
points you control.

Page: **Planner bench** in the staff menu, on the test site
(`https://test.smarthomesolutions.se/portal/planner-bench`).

## The page's tabs

`/portal/planner-bench` has two tabs, kept in the URL (`?tab=prices`):

- **Planner bench**: the cases, scores and plans described below. Every planner
  is given the real prices of a case's 72 hours (the oracle lane), so the bench
  judges planning alone and its charts draw no price estimate.
- **Price estimate accuracy**: how well unpublished prices are estimated, from
  the live homes' kept estimates (`energy_price_estimate_days`,
  `get_price_estimate_series`). One estimate at a time: a chart of the estimate
  against the real prices, a table of the same days, and how it was produced;
  previous/next step through the days estimates were made on. The figures are
  worked out in `src/lib/planner-bench/price-estimates.ts` from the quarters
  the chart draws: level error is the gap between a day's estimated and real
  mean, quarter error the mean gap per quarter-hour.

## Pieces

| Piece | Where | What it does |
|---|---|---|
| Test cases, runs, results, verdicts | `bench_*` tables in the **TEST** Supabase project | Schema in `bench/schema.sql` (idempotent). Deliberately not a migration, so household data never reaches production. |
| TEST Edge runner | `bench/edge-runner.ts`, `bench/edge-schema.sql`, `planner-bench-edge`, `planner-bench-score` | Claims one durable work item at a time. Each solve uses the exact version’s archived executable and scoring gets its own request. |
| Independent reference | `bench/run.ts`, `.github/workflows/planner-bench.yml` | Checks each commit out and runs it in a fresh Deno process. The workflow is manual after the Edge cutover. |
| Shared logic | `src/lib/planner-bench/` | Test case format, replay conversion, household, referee, totals, scoring. Used by both the runner and the page. |
| CI | `.github/workflows/ci-deploy.yml` | Registers the exact deployed planner and enqueues the main/dev comparison in TEST. |
| Rerun button | `supabase/functions/planner-bench-dispatch` | Starts an authenticated TEST job and reports its status. |
| Page | `src/pages/portal/PlannerBench.tsx` | Run picker, totals, case chips, plan charts, rule list, upload. |

## Test cases

A test case is a 72-hour scenario in the bench's own format, not a replay:
what a planner is told at the start, plus what was recorded for the window
afterwards. The household, the adapter that builds each planner's input, and
the referee that scores every plan at real prices are described in
[test-cases.md](test-cases.md).

## Planner versions

Every requested commit keeps its own run and results. The planner is its own
folder, `supabase/functions/_shared/planner/`, which imports nothing from outside
itself (`tests/planner-boundary.test.ts`). A commit's planner version is a hash
of the code that folder's entry points reach, with types, comments and
formatting stripped by esbuild (`bench/planner-version.ts`). That hash describes
code equivalence; it never replaces a commit's SHA or moves its environment marks.

Commits selecting `rule-wasm` in `bench/planner-engine.json` run the Rust/Wasm
rule planner in the TEST bench. The production planning worker also uses the Rust/Wasm rules planner through
`supabase/functions/_shared/rules-planner.ts`. The Wasm version hashes the verified
binary, its source manifest and the explicit engine selection. Missing, stale or
unsupported configured artifacts fail the run. Historical commits without this
selection retain their original TypeScript entry point and version.

A version whose household search runs out of work continues it once in
production, in a second request, and publishes the better plan. The bench does
the same for every version that has this continuation: its worker's first
response offers the continuation, the runner sends the offer back to the same
pinned worker, and the result is scored once. Earlier versions are planned in
one request as before. See
[search budget, continuation and charging runs](../energy-optimisation/search-continuation-2026-12.md#the-planner-bench-runs-the-same-continuation).

The rule planner receives the bench's saved rules when it builds each plan.
Changing rules and running the bench regenerates these plans because the rules
are part of their input identity. **Recompute scores** still only rescores stored
decisions; use **Rerun** to build new decisions under the updated rules. The
independent referee continues to judge every plan on the original case.
The low/nominal/high valuation lanes remain available for comparison, but their
decisions are identical for this planner because it has no cost-value curves;
its valuation metadata reports `none`. Told and oracle price lanes still differ
in the price information supplied; the page shows and scores the oracle lane,
where the planner is given the real prices.

The dropdown keeps the newest commit in each consecutive group with equal,
complete scores. Unscored, running and failed commits stay visible, as do the
main head, dev head and currently selected historical commit. Stored runs,
results and verdicts remain attached to their original commits.
When a run is no longer eligible for today's comparison, the picker still
shows its stored points, with the scorer version and number of saved cases.
Selecting it also shows that saved total beside the current coverage message.
Saved totals describe the executed cases and do not enter a current comparison.
The picker uses a bounded scrolling viewport with a scrollbar instead of
hover-triggered scroll arrows.

### History: the ten best earlier planners

Beside the main and dev heads the bench keeps the ten best earlier planners
(`bench/retention.ts`). Every bench run over all cases ends by settling this:

- A commit whose planner code is the same as a head's, or as a newer commit's,
  holds no score of its own and is removed at once. A push that changes only
  the page therefore never takes a place in history.
- When more than ten remain (dev has moved on, so its previous head has joined
  them), the one with the lowest score is dropped, the older of two equal ones
  first.
- Scores are compared only when every earlier planner has one over every ready
  case, by today's referee, scorer and rules. When one does not (a case was
  added or edited, the rules changed), all of them are refreshed first: what
  can be recomputed from stored decisions is, and the planners are run again
  for the rest. A planner that still has no score after that is dropped before
  any that has one. If none can be scored the run fails and nothing is dropped.

A dropped run goes with its results and verdicts. Its commit stays in git, so
running the bench with that SHA brings it back, to compete again. A run of a
single case, a rescore (`--shas none`) and a local run (`--local`, unless
`--history <n>` is given) leave history alone.

Commits from before the planner existed retain their SHA and environment marks
but are labelled **no planner** (`unavailable`). The runner checks for the planner
entry point before hashing code or launching a worker. These commits have no
score and do not count toward executable benchmark coverage. Missing imports
or runtime errors in an existing planner still fail the benchmark normally.

## The two planners compared

- **main:** the exact `main` branch-head commit, in production, marked `is_current` by CI.
- **dev:** the exact `dev` branch-head commit, on the test site, marked `is_test` by CI. It is the default to compare with main; the dropdown also offers earlier commits.

The page names a planner by its branch where the commit is a branch head, and
by its short hash otherwise. A picker row is that name, the commit time and the
points, nothing else. Points are shown only when the commit has a result for
every measured case from today's scorer; any other commit reads **needs a
rerun**, because points from another scorer or another set of cases cannot be
compared with these.

Both marks belong to the same run only when main and dev point to the same SHA.
The workflow fetches and marks both branch heads before each planning run.
Routine refreshes run dev first, then main, once per measured case. Explicit
historical selections run only those commits. `--shas none` only
rescores and does not change these marks. Environment marks cannot be changed
from the page.

The totals table compares only the cases both runs have results for.

Under the bench chart, **Economic findings** replaces the rule-points strip.
Pool, car and battery lanes mark each finding's source (upper half) and
destination (lower half). Filled marks use known prices; outlined marks need
hindsight. Selecting a quarter shows the audit family, the saving for the
whole finding once, and buttons for both endpoints. Arrow keys browse quarters;
Enter or Space selects one. An empty lane means no demonstrated opportunity,
not a proof of optimality. Service deductions remain in the selected detail
and rule list. The live plan page retains its comfort-points strip.

**Download chart data (JSON)** saves both planners' prices, flows, stores,
account, service deductions and economic findings for the selected period.
It is debugging evidence, not a test case.

## Scoring

The score combines comfort deductions with the net bill. Demonstrated economic
opportunities are actionable audit findings, without adding the same cost again. Physical
violations fail the automatic verdict independently. The rule list shows one row per
rule that fired in the period the chart shows (72 h or one day), with its points per
quarter and the quarters it fired in for each planner; a row opens its explanation,
replayed alternatives and, for quarter rules, its settings. Rules are saved once for
the whole bench, not per case. See the [complete scoring rules](scoring.md) and
[architecture decision](scoring-design.md). Costs remain visible in SEK at real
prices; six optional diagnostic lanes separate price information from valuation
strength. Normal refreshes use only the nominal lane with prices known at start.
Saving rules refreshes every commit on the bench, including new solves when rules
affect planner decisions. **Recompute scores** re-evaluates stored decisions without
running planners; this does not make old rule-driven decisions newly optimized.
Refreshes after a deployment cover the branch heads only, so they stay bounded.
Everything started from the page covers every commit on the bench: **Run missing
results**, a new case, an edited start state and saved rules. A result that is
already current is skipped, so this costs one solve per stale case and commit.

The benchmark store serializes its requests and leaves idle time of at least
250 ms, or the preceding request's duration if longer, between them. This limits
benchmark pressure on the TEST database shared with the household portal and
planning workers. Coverage reads use artifact-presence metadata; current results
do not download their source decisions. Scorer changes write only the score when
the audit and criteria are unchanged; audit changes update audit and score
together, and referee changes replace the complete evaluation. Each write checks
the observed source identity and score, and fails if another run replaced them.
Updating an audit inside JSONB still rewrites that series, so pacing remains
necessary. Missing JSON artifacts use SQL NULL and stored artifacts must be objects.
The storage constraint validates existing artifacts on row updates, so smaller
writes reduce rewrites and network traffic without eliminating all JSON reads.

## Running it

**Add a case:** upload a replay file on the page. It is converted to a test case,
and once its 72 hours are recorded every commit on the bench runs for it. From
the command line:

```bash
deno run -A --sloppy-imports --config deno.json bench/seed.ts NAME=path/to/plan-replay.json
```

C-1005 preserves the converted 5 October replay in the TEST database, starting
at 10:15 UTC with 47 published-price quarters, pool water at 30.01 °C, battery
at 13.9 % and EV at 66 %. Its former synthetic outcome has been removed. Like
all replay cases, it waits for complete measured prices, temperature, load and
solar over its 72 hours (ending 8 October at 10:15 UTC). Re-running the bench
completes it once those observations exist. Household case data belongs in the
TEST database, not a bespoke repository fixture.

A window from before the home's quarter tables (12 August 2026) is made into a
case from Home Assistant's hourly statistics, then added the same way
([where test cases come from](test-cases.md#where-test-cases-come-from)):

```bash
deno run -A --sloppy-imports --config deno.json bench/seed-history.ts --market market.json --out cases NAME=path/to/history.json
deno run -A --sloppy-imports --config deno.json bench/seed.ts NAME=cases/NAME.json
```

**Run commits by hand:** use the workflow's *Run workflow* button in GitHub
Actions (`shas`: `heads`, `all`, comma-separated SHAs, or `none` to only rescore;
`scope`: `base` by default or `diagnostics` for all six lanes), or
locally:

After the home's quarter tables have been corrected, run it with `rerecord`
(`--rerecord`, together with `shas` `all`): every case not made from an hourly
history file reads its complete measured prices, weather, load, solar and
pre-case history again, replacing what is stored. An incomplete window becomes
pending; its previous outcome is not reused. Only cases whose input changed are planned again.

```bash
deno run -A --no-check --sloppy-imports --config deno.json bench/run.ts --shas heads --current origin/main --test origin/dev
# Explicit history and diagnostic expansion:
deno run -A --no-check --sloppy-imports --config deno.json bench/run.ts --shas all --scope diagnostics
```

Database mode needs `BENCH_SUPABASE_URL` and `BENCH_SERVICE_ROLE_KEY`. Without
a database, `--local <dir-of-case-files> --out <file.json>` (each file `{ dataset, recorded }`) writes the same
records to a file. Local cases must supply `comfort.pool_c`, `comfort.ev_km` and `grid_import_limit_w`;
there are no internal bench defaults. Database planning runs capture the history
home’s current saved comfort preferences and home-profile grid import limit into each selected case before planning,
and changed preferences or limits invalidate the input hash. `--shas none` keeps those
captured settings while rescoring existing decisions.

CI can only run commits that are pushed. A local-only branch has to be run
locally.

## State-value experiments

The [shared state-value design](state-values/design.md) and
[replan reuse results](state-values/replan-report.md) investigate one Bellman
engine for battery, EV and pool, with device-specific physics and shared energy
coordination. The executable prototypes live in `bench/experiments/` and do not
replace the live planner. Tests are part of `deno task test`. Reproduction
commands and measured limitations are in the report; eight to ten rounds have
not yet demonstrated sufficient search quality.

## TEST Edge setup and historical executables

Apply `bench/schema.sql` then `bench/edge-schema.sql` to TEST. Set the TEST Edge
secret `PLANNER_BENCH_EDGE_TOKEN` to the generated `wake_token` from
`bench_edge_settings`. The same credential authenticates Cron wakeups.

Run these commands from a checkout with the normal project dependencies and
TEST deployment credentials. Set `BENCH_SERVICE_ROLE_KEY` from TEST.

```bash
deno run -A --no-check --sloppy-imports bench/edge-release.ts coordinator
deno run -A --no-check --sloppy-imports bench/edge-release.ts register <sha>...
deno run -A --no-check --sloppy-imports bench/edge-release.ts restore <sha>...
```

The registration tool verifies the committed historical loader before embedding
its exact Wasm and matching input adapter in a static worker. The executable is
archived in private TEST Storage. Restore redeploys those bytes after checking
the digest. Register an older SHA from its Git commit if it has no archived
executable. Removing a score from history leaves its executable available.
Ranking removes old entries when the retained scores are comparable. Run all
versions after a case or rule change to refresh stale history.

Before enabling Edge dispatch, run `bench/verify-edge.ts` for the exact main,
dev and older reference SHAs with both TEST credentials. It compares all 24
ready cases to stored Actions results without rewriting them. The activation
RPC checks the saved per-case proofs against the current references and rules.
After activation, disable the legacy automatic GitHub workflow on the default
branch. The CLI remains available for independent reference runs.

Result lists use paginated, deterministic reads. Suite scores require every
ready case; pending cases are excluded on both sides. A database-generated
case revision marks changed inputs stale, separately from the planner-specific
input hash. Existing results can acquire a revision only after the runner
reproduces their full input hash. Rescoring never applies old decisions to a
changed case. A full bench run fails if any ready planner/case/lane is missing,
stale or failed; rescore-only reports such gaps without recreating decisions.
