import { assertEquals, assertThrows } from "@std/assert";
import { shardFiles, testArguments, testFiles } from "../scripts/run-unit-tests.ts";

const root = new URL("..", import.meta.url).pathname;

Deno.test("CI shards run every repository test file exactly once, including new files", () => {
  const files = [...testFiles(root), "src/lib/a-new-test.test.ts"];
  const shards = shardFiles(files, 4);
  assertEquals(shards.flat().sort(), files.sort());
  assertEquals(new Set(shards.flat()).size, files.length);
  assertEquals(shardFiles([...files].reverse(), 4), shards);
  // The three slowest modules must not serialize behind one another.
  const slowest = [
    "supabase/functions/_shared/device-learning/room/connected-network.test.ts",
    "supabase/functions/_shared/device-learning/room/native-mean-observations.test.ts",
    "supabase/functions/_shared/device-learning/room/response-learning.test.ts",
  ];
  const ci = shardFiles(files, 2);
  assertEquals(ci.flat().sort(), files);
  assertEquals(ci.filter(shard => shard.includes(slowest[0]) || shard.includes(slowest[1])).length, 2);
  assertEquals(shards.filter(shard => slowest.some(file => shard.includes(file))).length, 3);
});

Deno.test("local and CI unit tests use the same runner options and discovery roots", () => {
  const local = testArguments([], root);
  for (let index = 1; index <= 4; index++) {
    const shard = testArguments(["--shard", `${index}/4`], root);
    assertEquals(shard.slice(0, 8), local.slice(0, 8));
    assertEquals(shard.slice(8), shardFiles(testFiles(root), 4)[index - 1]);
  }
  assertEquals(local.slice(8), ["tests/", "src/lib/", "supabase/functions/"]);
});

Deno.test("invalid unit test shard arguments fail instead of silently omitting tests", () => {
  for (const args of [["--shard", "0/4"], ["--shard", "5/4"], ["--shard", "1/0"], ["--shard"], ["--filter", "planner"]]) {
    assertThrows(() => testArguments(args, root));
  }
});
