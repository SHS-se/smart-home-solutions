-- The superseded room learner is switched off for every home (owner,
-- 1 December 2026): "switch the old learner off in dev for all houses. I want to
-- completely switch to the new models on the dev branch."
--
-- No room fit is queued, claimed or continued any more. Every path that queues
-- one (a capture's request, a stale refit, a changed thermometer or room
-- assignment) sets a job pending; the trigger turns that into a finished job,
-- so the dispatcher and the claims, which all require a pending job, never see
-- it. Fits already running are fenced, so their next checkpoint or
-- publication is refused. The last published room models stay where they are:
-- planning keeps using them until it reads the room resting-temperature model.
--
-- Pool and device learning share the job table and are untouched.
-- To switch the room learner on again, drop the trigger.

CREATE FUNCTION private.energy_room_learner_switched_off() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,private,public AS $$
BEGIN
  IF NEW.owner_kind='room' AND NEW.pending THEN
    NEW.pending:=false;
    NEW.lease_until:=NULL;
    NEW.finished_at:=now();
    NEW.last_error:='The room learner is switched off';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER energy_room_learner_switched_off
  BEFORE INSERT OR UPDATE ON private.energy_learning_jobs
  FOR EACH ROW EXECUTE FUNCTION private.energy_room_learner_switched_off();

UPDATE private.energy_learning_jobs
  SET pending=false,generation=generation+1,fence=fence+1,lease_until=NULL,finished_at=now(),
    last_error='The room learner is switched off'
  WHERE owner_kind='room';

-- Their admission tickets go too, so the slots they held are free for pool and
-- device learning at once instead of when the leases run out.
DELETE FROM private.energy_learning_tickets t USING private.energy_learning_jobs j
  WHERE t.job_id=j.id AND j.owner_kind='room';
SELECT private.refill_energy_learning_work();

REVOKE ALL ON FUNCTION private.energy_room_learner_switched_off() FROM PUBLIC,anon,authenticated;
