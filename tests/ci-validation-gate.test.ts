import { assert, assertEquals } from "@std/assert";

const workflow = Deno.readTextFileSync(new URL("../.github/workflows/ci-deploy.yml", import.meta.url));
const gate = workflow.split("\n  ci:\n")[1].split("\n  migrate:\n")[0];
const script = gate.split("        run: |\n")[1]
  .split("\n").filter(line => line.trim()).map(line => line.slice(10)).join("\n");

Deno.test("CI deployment gate waits for quality, every unit shard, Rust and every browser shard", () => {
  assert(gate.includes("needs: [changes, quality, unit, planner-rust, frontend]"));
  assert(gate.includes("!cancelled()"));
  const quality = workflow.split("\n  quality:\n")[1].split("\n  unit:\n")[0];
  assert(quality.includes("deno task test:planner-contracts --base"));
  assert(quality.includes("scripts/qualify-planner-integration.ts"));
  assert(workflow.includes("fail-fast: false"));
  assert(workflow.includes("run: deno task test --shard ${{ matrix.shard }}/2"));
  assert(workflow.includes("shard: [1, 2]"));
  const browsers = workflow.split("\n  frontend:\n")[1].split("\n  ci:\n")[0];
  assert(browsers.includes("needs: [changes, frontend-build]"));
  assert(browsers.includes("shard: [1, 2, 3]"));
  assert(browsers.includes("uses: actions/download-artifact@"));
  assert(!browsers.includes("npm run build"));
  assert(workflow.includes("SHS_SHARD: ${{ matrix.shard }}"));
  assert(workflow.includes('node scripts/e2e-shard.mjs "$SHS_SHARD/3"'));
  assert(workflow.includes("npm run test:e2e:local -- --workers=1 --test-list"));
  assert(workflow.includes("needs: [changes, ci]"));
});

Deno.test("the actual CI gate rejects failed, cancelled or unexpectedly skipped checks", async () => {
  const success = { QUALITY_RESULT: "success", UNIT_RESULT: "success", PLANNER_RUST_RESULT: "success", FRONTEND_RESULT: "success", FRONTEND_CHANGED: "true" };
  const promotion = { ...success, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main",
    UNIT_RESULT: "skipped", UNIT_RUN: "123", PLANNER_RUST_RESULT: "skipped", RUST_RUN: "123" };
  const presentation = { ...success, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/dev",
    PLANNER_RUST_RESULT: "skipped", RUST_UNCHANGED: "true" };
  const scenarios = [
    { env: success, passes: true },
    { env: promotion, passes: true },
    { env: presentation, passes: true },
    { env: { ...promotion, RUST_RUN: "", PLANNER_RUST_RESULT: "success" }, passes: true },
    { env: { ...promotion, UNIT_RUN: "invalid" }, passes: false },
    { env: { ...promotion, GITHUB_REF: "refs/heads/dev" }, passes: false },
    { env: { ...promotion, GITHUB_EVENT_NAME: "workflow_dispatch" }, passes: false },
    { env: { ...presentation, GITHUB_EVENT_NAME: "pull_request" }, passes: false },
    { env: { ...presentation, PLANNER_RUST_RESULT: "failure" }, passes: false },
    ...["QUALITY_RESULT", "UNIT_RESULT", "PLANNER_RUST_RESULT", "FRONTEND_RESULT"].map(key =>
      ({ env: { ...promotion, [key]: "failure" }, passes: false })),
    { env: { ...success, FRONTEND_RESULT: "skipped", FRONTEND_CHANGED: "false" }, passes: true },
    ...["QUALITY_RESULT", "UNIT_RESULT", "PLANNER_RUST_RESULT", "FRONTEND_RESULT"].flatMap(key =>
      ["failure", "cancelled", "skipped"].map(result => ({ env: { ...success, [key]: result }, passes: false }))),
  ];
  for (const { env, passes } of scenarios) {
    const result = await new Deno.Command("bash", { args: ["-e", "-c", script], env, stdout: "null", stderr: "null" }).output();
    assertEquals(result.success, passes, JSON.stringify(env));
  }
});

Deno.test("promotion requires a successful same-repo dev push and checks each job for this SHA", async () => {
  const sha = "a".repeat(40);
  const repo = "synthetic/repository";
  const run = { id: 123, head_repository: { full_name: repo }, head_sha: sha, head_branch: "dev",
    event: "push", status: "completed", conclusion: "success" };
  const jobs = ["Unit tests (1/2)", "Unit tests (2/2)", "Rust planner & Wasm parity"].map(name =>
    ({ name, run_id: run.id, head_sha: sha, status: "completed", conclusion: "success" }));
  const output = await Deno.makeTempFile();
  const lookup = async (candidate = run, results = jobs, env: Record<string, string> = {}) => {
    await Deno.writeTextFile(output, "");
    const mock = `gh() {
      case "$2" in
        */workflows/ci-deploy.yml/runs*) echo "$RUNS" ;;
        */runs/123/jobs*) echo "$JOBS" ;;
        *) return 1 ;;
      esac
    }
    source scripts/ci-promotion.sh`;
    const result = await new Deno.Command("bash", { args: ["-c", mock], env: {
      GITHUB_REPOSITORY: repo, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main",
      GITHUB_SHA: sha, GITHUB_OUTPUT: output, RUNS: JSON.stringify({ workflow_runs: [candidate] }),
      JOBS: JSON.stringify({ jobs: results }), ...env,
    }, stdout: "null", stderr: "piped" }).output();
    assert(result.success, new TextDecoder().decode(result.stderr));
    return await Deno.readTextFile(output);
  };
  try {
    assertEquals(await lookup(), "unit_run=123\nrust_run=123\n");
    for (const change of [{ event: "pull_request" }, { head_sha: "other" }, { head_branch: "main" },
      { head_repository: { full_name: "fork/repository" } }, { conclusion: "failure" }]) {
      assertEquals(await lookup({ ...run, ...change }), "");
    }
    assertEquals(await lookup(run, jobs.slice(0, 2)), "unit_run=123\n");
    assertEquals(await lookup(run, [{ ...jobs[0], conclusion: "skipped" }, ...jobs.slice(1)]), "rust_run=123\n");
    assertEquals(await lookup(run, jobs.map(job => ({ ...job, head_sha: "wrong" }))), "");
    for (const env of [{ RUNS: "bad response" }, { JOBS: "bad response" },
      { GITHUB_EVENT_NAME: "workflow_dispatch" }, { GITHUB_REF: "refs/heads/dev" }]) {
      assertEquals(await lookup(run, jobs, env), "");
    }
  } finally { await Deno.remove(output); }
});

Deno.test("manual deployment retains accepted contracts while deploying all files", async () => {
  const base = workflow.split("        id: base\n")[1].split("\n      - name:")[0];
  const baseScript = base.split("        run: |\n")[1].split("\n").map(line => line.slice(10)).join("\n");
  const directory = await Deno.makeTempDir({ prefix: "synthetic-ci-base-" });
  const accepted = "1234567890abcdef1234567890abcdef12345678";
  try {
    for (const event of ["push", "workflow_dispatch", "pull_request"]) {
      const output = `${directory}/${event}`;
      const result = await new Deno.Command("bash", { args: ["-e", "-c", `gh() { echo '${accepted}'; }\n${baseScript}`],
        env: { EVENT: event, BRANCH: "dev", PR_BASE: accepted, GITHUB_REPOSITORY: "synthetic/repository", GITHUB_OUTPUT: output },
        stdout: "null", stderr: "piped" }).output();
      assert(result.success, new TextDecoder().decode(result.stderr));
      const values = Object.fromEntries((await Deno.readTextFile(output)).trim().split("\n").map(line => line.split("=")));
      assertEquals(values.contract_base, accepted);
      assertEquals(values.deploy, String(event !== "pull_request"));
      assertEquals(values.sha, event === "workflow_dispatch" ? "" : accepted);
    }
    const check = workflow.split("      - name: Run current and previously accepted contracts against this planner")[1]
      .split("        run: ")[1].split("\n")[0].trim();
    assert(!check.includes(":-HEAD"));
    const missing = await new Deno.Command("bash", { args: ["-e", "-c", check], env: { CONTRACT_BASE: "" },
      stdout: "null", stderr: "piped" }).output();
    assert(!missing.success);
    assert(new TextDecoder().decode(missing.stderr).includes("Cannot find an accepted revision"));
  } finally { await Deno.remove(directory, { recursive: true }); }
});
