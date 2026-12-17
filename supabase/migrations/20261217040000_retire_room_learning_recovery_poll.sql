-- The old dispatcher allocates only owner_kind='room' (20261128020000).
-- 20261201160000 fenced those jobs and removed their tickets. Avoid 86,400
-- idle allocations/day, including dispatch row locks and pg_net lookups.
-- Device and pool jobs still have advance-energy-learning-jobs. Leave
-- recovery alone on installations that re-enabled the old learner.
SELECT cron.unschedule(jobid) FROM cron.job
WHERE jobname='recover-energy-learning-dispatch'
  AND EXISTS (
    SELECT FROM pg_trigger
    WHERE tgrelid='private.energy_learning_jobs'::regclass
      AND tgname='energy_room_learner_switched_off'
      AND tgenabled IN ('O','A')
  )
  AND NOT EXISTS (SELECT FROM private.energy_learning_tickets)
  AND NOT EXISTS (SELECT FROM private.energy_learning_jobs WHERE owner_kind='room' AND pending);

-- If re-enabling the old learner, restore recovery before dropping its trigger:
-- SELECT cron.schedule('recover-energy-learning-dispatch','1 second',$job$SELECT private.refill_energy_learning_work()$job$);
