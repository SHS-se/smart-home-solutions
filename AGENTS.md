# Highest priority: planning and execution keep running

Planning on the website and execution in the Home Assistant app are the highest
priority features of this system. Neither may stop unless a critical error makes it
impossible to perform its function, such as the database being unavailable.

- **Planning** must be durable, recover from errors automatically, and tolerate data
  gaps and unavailable sensors. Leaving an individual device out of a plan is
  acceptable if the user is shown a warning. Stopping the whole planner is not.
- **Execution** must be durable, recover from errors automatically, and tolerate data
  gaps and unavailable sensors. Not executing an individual device is acceptable if
  the user is shown a warning. Stopping all execution is not.

A general preference for failing fast does not apply to these two paths.

## A rule of ours never fails a plan

User requirement, restated 1 December 2026 after a learned pool model failed a
consistency check and the pool was left out of every quarter of the plan:
**planning must not fail because of an arbitrary logical error.** This applies
to every change, not only planner changes.

Leaving a device out is the last resort, for a device that cannot be planned at
all: its rows cannot be read, or nothing has ever been measured for it. It is
never the response to a check of our own failing.

- A value that breaks a rule we wrote (a learned model used outside the range it
  was fitted on, a figure that fails a consistency or validity test, a threshold,
  an ordering) must not throw on the planning or execution path, and must not
  take a device, room or service out of the plan. Plan from the nearest value
  the rule allows, bounded so the device is not overstated, and show a warning
  that names the device and says what was assumed.
- Before adding or keeping a `throw`, a rejection or a schema refinement that
  planning can reach, name what the planner does instead when it trips. "The
  device is left out" is not an answer for a device that has usable data.
- Do not invent or restore validity constraints, including prediction bounds,
  statistical-confidence gates and source-timestamp event ordering, unless the
  user explicitly requires them. Every validity constraint must name the user
  requirement it implements; see
  [the constraint requirements](docs/energy-optimisation/constraint-requirements.md).

## Late and missing data

Late data is normal, not an error. The Home Assistant integration uploads on its
own timer, so the newest completed quarters often reach the database after a plan
is captured, and a sensor or meter can be unavailable at any moment. Planning and
execution must treat both as ordinary input.

- Never throw, and never drop a device or service, because an observation is late
  or missing. Estimate from what is known and keep going. An estimate must be
  bounded in the direction that cannot overstate the device: never assume the
  missing time was idle, free or at its best state. Zero is not a neutral fill.
- A service may be left out, retaining its accepted instructions, only when no
  bounded estimate can be formed at all, such as a malformed model or an unreadable
  database. The size of a gap alone never justifies it. Do not add thresholds on
  gap length or missing fraction that reject a service.
- Estimates are recomputed from the observed data on every capture, so a later
  complete capture repairs them with no relearning and no manual step. Do not
  persist an estimate as if it were measured.
- Say what was estimated. Use a visible warning for data that will not arrive on
  its own, and a routine note (the routine warning codes) for the newest quarters
  that are only late. Late data is never reported as a failure.
- Judge every new history read for this: a read of recent history that needs every
  quarter present is a defect. Check the newest completed quarter, a hole in the
  middle, and an unavailable counter, and test each.

# Default branch

Make all changes on `dev` unless the user explicitly requests another branch.
Check the current branch before editing files and switch to `dev` if needed.

# Environments and deploys

All changes go to `dev` first so they can be tested before reaching production.
Never commit feature work directly to `main`. Promote tested work once it has
been verified on the test deploy by fast-forwarding `main` to `dev`: on `main`,
run `git merge --ff-only dev`, then push. Never create a merge commit on `main`
(no `--no-ff`, no merge-commit button on a pull request). A merge commit on
`main` that `dev` lacks stops every later promotion from fast-forwarding. If
`--ff-only` refuses, `main` has a commit `dev` lacks: merge `main` into `dev`,
push `dev`, and fast-forward again.

- `dev` → test: TEST Supabase (`vxqpgbzseckgceopitpm`), Cloudflare Pages project
  `test-smart-home-solutions`, https://test-smart-home-solutions.pages.dev
- `main` → production: prod Supabase (`oosxndduqzhvrorgogaw`), Cloudflare Pages
  project `prod-smart-home-solutions`, https://prod-smart-home-solutions.pages.dev

CI (`.github/workflows/ci-deploy.yml`) runs on push to `main` or `dev` on `origin`
(`SHS-se/smart-home-solutions`). It runs lint, tests and build, applies migrations,
deploys edge functions, deploys the frontend, then prunes old Pages deployments,
keeping a short rollback window. Each job runs only for what changed since the
branch's last successful deploy. No manual edge-function deploy is needed;
`scripts/dev.sh deploy [test|live]` is only for ad-hoc testing.

# Other repository

The Home Assistant code is in the separate `shs-ha-integration` repository,
checked out beside this one. Before changing anything there, read its `AGENTS.md`
and follow it.

# Working in this checkout

Other sessions and the user work in this tree too. Before editing or committing,
check the branch and `git status --porcelain`. If not on `dev` with a clean tree,
switch to `dev`. If not on `dev` with staged or uncommitted changes, stop and tell
the user instead of switching, stashing or committing; they may be mid-merge.

Stage files by name, never with `git add -A` or `git add .`. Account for every
line of `git status` before committing; an untracked file you did not write is not
yours to add. Check `git diff --cached --stat` for changes larger than you made.

Never use `git stash` to compare against `HEAD`; an interrupted command leaves the
work stranded. Read the test, inspect the history or use a temporary worktree.

# Answering questions about the setup

For what a home has, what is configured or whether prerequisites are met, query
the Home Assistant connector and search earlier sessions when those tools are
available. Do not answer from source or vendor documentation alone. Verify entity
IDs, units and current values before recommending anything built on them.

# Lint validation

Before committing code changes, run `npm run lint` from the repository root and
fix all errors. Run the full repository command, including for test-only or
backend changes; focused tests and typechecks do not replace ESLint. Do not
disable rules or exclude files to make the check pass. Report the lint result
and any remaining warnings in the final response.

# End-to-end validation

Before committing code changes, build the frontend (`npm run build:test` on
`dev`, `npm run build` otherwise) and run `npm run test:e2e:local`. This runs all
four mocked-backend Playwright suites against the freshly built bundle and
starts/stops its own preview server on port 4173. Install Chromium with
`npx playwright install chromium` if needed. Fix failures and report the result;
lint, typechecks, unit tests, and a successful build do not replace E2E tests.
Keep this command aligned with `.github/workflows/ci-deploy.yml`. The separate
`test:e2e:migration` suite requires configured live services and test accounts.

# Planner changes

The planner runs in a Supabase Edge Function with a strict CPU limit (2 seconds per
request), and going over it kills the worker. Be careful of the performance impact
of every planner change, and read
[planning within Supabase CPU limits](docs/energy-optimisation/supabase-planning-stages.md)
first. Run `deno task test:planner-handler-cpu` and report the result. Do not raise
its budget to make a change pass. The check is scaled to a baseline machine, so
passing it does not prove the change fits the hosted limit.

Follow [the constraint requirements](docs/energy-optimisation/constraint-requirements.md).
Read [component ownership and behavioral contracts](docs/energy-optimisation/planner-component-boundaries.md)
before changing planner, model, transport or execution code. EV departure concepts
are deliberately absent; cable connection must never gate future EV planning.
Do not add either as part of a fix or refactor.

Behavioral contracts in `tests/planner-contracts` are independent requirements,
not generated snapshots. Run `deno task test:planner-contracts` for planner work.
A failing accepted contract is not permission to rewrite its expectation,
widen its tolerance, alter the historical-contract runner or skip its CI gate.
Identify the explicit user-authorized requirement change before changing one.

[A rule of ours never fails a plan](#a-rule-of-ours-never-fails-a-plan), at the top
of this file, governs every planner change: no invented validity constraints, and
no check that takes a device out of a plan.

Whenever the planner model version or generated plan output changes, run
`deno task generate:ha-contract-fixture` and include any resulting changes to
`contracts/ha-api/fixtures/schema-6-dispatched-ev-plan.json` in the same commit.
Do not edit the generated fixture manually or weaken the contract assertion.

Run `deno task test` before committing planner changes. The full suite includes
`supabase/functions/_shared/ha-api-contract.test.ts`, which checks that the stored
consumer fixture exactly matches output from the real planner; the focused
planner tests alone do not cover this requirement.

Judge planner changes on the planner bench (`docs/planner-bench/README.md`, the
staff page `/portal/planner-bench` on the test site), not from gate tables. Push
to `dev` or run `bench/run.ts --shas <sha>`, and report the run score against the
current planner.

Keep user preferences and live measurements out of `energy_prepared_forecasts`;
read them at planning time. When a setting does not take effect, check whether it
travels through the prepared product before adding cache invalidation.

The pool model is learned from measured data by the daily refit, never by a
one-off retune, and has no air-temperature terms. Propose changes as learned terms
in `fitPoolDynamics`, backtested out-of-sample with a refit before each run, and
show the measured evidence before proposing a model shape.

# Planner bench

The planner version is the only variable between bench runs. Initial conditions,
forecast data and value curves belong to the test case, with curves derived from
the case's data. Before adding a case or changing the household, adapter or
referee, check what each planner version is given and say where versions get
different information.

In `src/lib/planner-bench/score.ts`, price penalties count only energy drawn from
the grid, never load carried by solar or the battery. Two rules must not take
points from the same quarter for the same mistake. When a scoring rule involves a
choice like these, state it with a recommendation before pushing.

# Room models

Planning reads each room's stored fit of the room resting-temperature model
(`energy_room_rest_models`) and nothing else about a room's thermal behaviour.
It never fits, never searches a room's history and never waits for either: the
Model tab's view and `energy-room-rest-refit` do that, one room per request.
Ingest and `room-model-capture.ts` must not import the modules that fit or
read history; a boundary test asserts it. The earlier room learner is switched
off and its models are not read. Do not wire either back into planning. See
[the room resting-temperature model](docs/energy-optimisation/room-rest-model.md).

# Room connections

Room connections are owned and edited in the SHS app. The website stores the
app’s revision-checked replica for room learning and forecasts; it must not own
the map or provide a competing editor.

# Interface copy

Do not put informational notes in banners at the top of a page. Put a note beside
what it describes, or behind a control in the status row.

A planning note names the room or device it is about, and any other room or
device it blames, by the name the user gave it. "A connected room" is not a name.

Savings copy says "estimate", never "up to" or a similar hedge. Mark a modelled
figure as an estimate once, such as in its section heading, and leave rows and
repeats unqualified. Measured figures are never labelled as estimates.

# Database instance limits

User requirement, 1 December 2026: keep the Supabase instance's performance
constraints in mind. The test database is the Micro size: 1 GB of memory, a
shared CPU and a slow disk (an uncached page costs about 2 to 4 ms, measured
that day). API calls are cancelled after 8 s unless the function sets its own
`statement_timeout`. The same instance serves the test site, so a query that
exhausts it takes the site down; one diagnostic statement did exactly that on
1 December, and only a full project restart brought it back. Do not assume production is larger without checking.

- Design every read for a cold cache. Count the pages it touches, not only its
  warm time: a few thousand uncached pages is already the 8 s limit.
- Run diagnostic queries one at a time: one function, one window, one room per
  statement. Never combine several large results in one statement, and never
  walk away from a statement that is still running.
- Before changing a history read, read the measurements in
  [the replan timeout audit](docs/energy-optimisation/replan-timeout-audit.md).

# Database migrations

Every SQL migration must have a unique timestamp prefix across the repository.
Supabase records that prefix as its migration-history primary key; different
descriptive filenames do not make a shared timestamp safe. Run
`deno test --allow-read tests/migration-versions.test.ts` when adding or renaming
migrations. Preserve applied migration identities when resolving collisions.

# Public repository privacy

Never commit or push private household replays, measured energy or temperature
histories, captured plans, personal room labels, sensor identifiers, or private
analysis reports. Keep private inputs and measured validation outside this
repository. Public regression inputs must be independently generated synthetic
data, clearly labelled as synthetic; removing names alone is insufficient.
Review staged files and their provenance for private data before every push.
