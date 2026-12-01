// Independently synthetic owners and delivery responses; no household data.
import { assert, assertEquals } from "@std/assert";
import { learningDispatchFixture as fixture } from "./helpers/learning-dispatch-sql.ts";
import { home } from "./helpers/room-fit-sql.ts";

const MIGRATION = "supabase/migrations/20261201160000_switch_off_room_learner.sql";

// The owner switched the superseded room learner off for every home on
// 1 December 2026: no room fit is queued, claimed or continued, and pool and
// device learning go on as before.
Deno.test("a switched-off room learner fences running fits and never queues another room fit", async () => {
  const f = await fixture();
  try {
    await f.claimRun();
    const [delivery] = await f.take();
    const owner = await f.claim(delivery);
    assert(owner);
    await f.db.exec(`RESET ROLE; ${await Deno.readTextFile(MIGRATION)}`);
    const rooms = () => f.value<number>("(SELECT count(*)::integer FROM private.energy_learning_jobs WHERE owner_kind='room' AND pending)");
    assertEquals(await rooms(), 0);
    // The running fit is fenced: its admission is already released and it no longer owns its work.
    assertEquals(await f.value("release_energy_learning_work($1,$2,$3)", delivery.job_id, owner.generation, owner.fence), false);
    assertEquals(await f.value<number>("(SELECT count(*)::integer FROM private.energy_learning_tickets)"), 0);
    assertEquals(await f.value("private.owns_energy_room_fit($1,$2,$3,1)", delivery.job_id, owner.generation, owner.fence), false);
    // Every way of queueing a room fit leaves it finished.
    await f.db.query("UPDATE private.energy_learning_jobs SET pending=true,wake_after=now() WHERE owner_kind='room'");
    await f.db.query(`INSERT INTO private.energy_learning_jobs(home_id,customer_id,owner_kind,owner_key,input)
      VALUES($1,$1,'room','another',jsonb_build_object('learner_version','x'))`, [home]);
    assertEquals(await rooms(), 0);
    assertEquals(await f.value<string>("(SELECT last_error FROM private.energy_learning_jobs WHERE owner_key='another')"),
      "The room learner is switched off");
    assertEquals(await f.take(), []);
    // A pool owner is still queued.
    await f.db.query(`INSERT INTO private.energy_learning_jobs(home_id,customer_id,owner_kind,owner_key,input)
      VALUES($1,$1,'pool','pool','{}')`, [home]);
    assertEquals(await f.value<number>("(SELECT count(*)::integer FROM private.energy_learning_jobs WHERE owner_kind='pool' AND pending)"), 1);
  } finally { await f.db.close(); }
});
