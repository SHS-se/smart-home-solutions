import { readdirSync } from "node:fs";
import { join } from "node:path";

export const TEST_DIRECTORIES = ["tests", "src/lib", "supabase/functions"];
const TEST_OPTIONS = [
  "test", "--parallel", "--no-check", "--sloppy-imports",
  "--allow-read", "--allow-write", "--allow-run", "--allow-env",
];

// Seconds per file from the CI run 49978509040. Keep the expensive planner
// modules apart; distribute every other (including newly added) test as well.
// A shard takes as long as its slowest file, so split a file before it
// approaches the others' combined share. These are scheduling weights, never
// a filter on which tests run.
const COSTS: Record<string, number> = {
  "supabase/functions/_shared/device-learning/room/connected-network.test.ts": 161,
  "supabase/functions/_shared/device-learning/room/native-mean-observations.test.ts": 133,
  "supabase/functions/_shared/device-learning/room/response-learning.test.ts": 88,
  "supabase/functions/_shared/device-learning/room/connected-response.test.ts": 87,
  "tests/bench-rule-engine.test.ts": 74,
  "supabase/functions/_shared/device-learning/room/external-heat-fit.test.ts": 67,
  "tests/energy-planning-jobs.test.ts": 62,
  "supabase/functions/_shared/device-learning/room/seasonal-response.test.ts": 51,
  "tests/bench-continuation.test.ts": 28,
  "supabase/functions/_shared/connected-room-planning-capture.test.ts": 26,
  "tests/room-fit-progress-sql.test.ts": 23,
  "src/lib/home-baseline/model.test.ts": 20,
  "src/lib/home-baseline/pool-carry.test.ts": 18,
  "tests/forecast-accuracy-evidence.test.ts": 17,
  "tests/room-chronological-evidence-sql.test.ts": 16,
  "tests/device-learning-lifecycle.test.ts": 15,
  "supabase/functions/_shared/device-learning-probe.test.ts": 13,
  "supabase/functions/_shared/rules-search-continuation.test.ts": 10,
  "tests/device-colour-migration.test.ts": 10,
  "supabase/functions/_shared/device-learning/room/connected-process.test.ts": 10,
  "supabase/functions/_shared/device-model-learning/room-response-run.test.ts": 9,
  "src/lib/home-baseline/scheduler-replay.test.ts": 9,
  "tests/measured-room-response-sql.test.ts": 9,
  "supabase/functions/_shared/rules-planning-client.test.ts": 8,
  "tests/bench-commit-identity.test.ts": 8,
  "tests/room-fit-replica-ownership.test.ts": 8,
  "tests/bench-evaluation-storage.test.ts": 8,
  "tests/learning-dispatch-sql.test.ts": 8,
};

export function testFiles(root: string): string[] {
  const files: string[] = [];
  const script = /\.(?:[cm]?[jt]s|[jt]sx)$/;
  const test = /(?:^|[_.])test\.(?:[cm]?[jt]s|[jt]sx)$/;
  const walk = (directory: string, inTests = false) => {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      const path = `${directory}/${entry.name}`;
      if (entry.isDirectory()) walk(path, inTests || entry.name === "__tests__");
      else if (entry.isFile() && (test.test(entry.name) || inTests && script.test(entry.name))) files.push(path);
    }
  };
  for (const directory of TEST_DIRECTORIES) walk(directory);
  return files.sort();
}

export function shardFiles(files: readonly string[], count: number): string[][] {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error("Shard count must be a positive integer");
  const shards = Array.from({ length: count }, () => ({ cost: 0, files: [] as string[] }));
  const cost = (file: string) => COSTS[file] ?? 1;
  const ordered = [...files].sort((a, b) => cost(b) - cost(a) || (a < b ? -1 : a > b ? 1 : 0));
  for (const file of ordered) {
    const next = shards.reduce((best, shard) => shard.cost < best.cost ? shard : best);
    next.files.push(file);
    next.cost += cost(file);
  }
  return shards.map(shard => shard.files.sort());
}

export function testArguments(args: string[], root: string): string[] {
  if (!args.length) return [...TEST_OPTIONS, ...TEST_DIRECTORIES.map(directory => `${directory}/`)];
  const match = args.length === 2 && args[0] === "--shard" && /^(\d+)\/(\d+)$/.exec(args[1]);
  if (!match) throw new Error("Usage: deno task test [--shard INDEX/COUNT]");
  const index = Number(match[1]), count = Number(match[2]);
  if (!Number.isSafeInteger(index) || index < 1 || index > count) throw new Error("Shard index must be between 1 and COUNT");
  const files = testFiles(root);
  const selected = shardFiles(files, count)[index - 1];
  if (!selected.length) throw new Error("Test shard is empty");
  console.log(`Unit test shard ${index}/${count}: ${selected.length} of ${files.length} files`);
  return [...TEST_OPTIONS, ...selected];
}

if (import.meta.main) {
  const result = await new Deno.Command(Deno.execPath(), {
    args: testArguments(Deno.args, Deno.cwd()),
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  }).spawn().status;
  Deno.exit(result.code);
}
