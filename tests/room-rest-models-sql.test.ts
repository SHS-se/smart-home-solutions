// SYNTHETIC homes and rooms; no household data.
import {PGlite} from 'npm:@electric-sql/pglite@0.3.14';
import {assert, assertEquals, assertRejects} from '@std/assert';
import {ROOM_REST_REFIT_HOURS, ROOM_REST_RETRY_MINUTES} from '../supabase/functions/_shared/room-rest-model/stored.ts';

const MODELS = 'supabase/migrations/20261201233000_room_rest_models.sql', ATTEMPT = 'supabase/migrations/20261213150000_room_rest_refit_attempt.sql';
const HOUSE = 'supabase/migrations/20261215233000_house_rest_model.sql';

Deno.test('stored room fits are read in one statement, and due rooms are handed out one at a time per home', async () => {
  const db = new PGlite(), home = '11111111-1111-4111-8111-111111111111', other = '22222222-2222-4222-8222-222222222222';
  try {
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA private;
      CREATE TABLE homes(id uuid PRIMARY KEY);
      CREATE FUNCTION energy_home_matches_customer(uuid,uuid) RETURNS bool LANGUAGE sql AS $$SELECT $1=$2$$;
      CREATE TABLE energy_room_profiles(home_id uuid PRIMARY KEY, rooms jsonb NOT NULL DEFAULT '{}', connections jsonb NOT NULL DEFAULT '[]', revision integer NOT NULL DEFAULT 0);
      CREATE TABLE energy_home_locations(home_id uuid PRIMARY KEY, latitude double precision NOT NULL, longitude double precision NOT NULL);
      INSERT INTO homes VALUES('${home}'),('${other}');
      INSERT INTO energy_room_profiles(home_id,rooms) VALUES('${home}','{"studio":{"name":"Studio","source_key":null},"store":{"name":"Unheated store","source_key":null},"odd":{"source_key":null}}');
      INSERT INTO energy_home_locations VALUES('${home}',59.3,18.1);`);
    await db.exec(await Deno.readTextFile(MODELS));
    await db.exec(await Deno.readTextFile(ATTEMPT));
    type Capture = {rooms: {room_key: string; model: unknown; fitted_at: string}[]; names: Record<string, string>; location: {latitude: number} | null; due: boolean};
    const capture = async (id: string, keys: string[]) => (await db.query<{c: Capture}>('SELECT capture_energy_room_rest_models($1,$1,$2) c', [id, keys])).rows[0].c;
    const claim = async (id: string) => (await db.query<{c: {room_key: string; backlog: number | null; more: boolean} | null}>('SELECT claim_energy_room_rest_refit($1) c', [id])).rows[0].c;

    // A room planning has not asked for before has no fit to read, is given a row, and is due.
    const first = await capture(home, ['studio', 'library', 'studio', '']);
    assertEquals([first.rooms, first.due, first.location?.latitude], [[], true, 59.3]);
    // Names are the owner's, for every room of the home; a room without one is left out.
    assertEquals(first.names, {studio: 'Studio', store: 'Unheated store'});
    assertEquals((await db.query<{n: number}>('SELECT count(*)::int n FROM energy_room_rest_models')).rows[0].n, 2);
    // A home with no location and no profile still answers.
    assertEquals(await capture(other, ['den']), {rooms: [], names: {}, location: null, due: true});

    // One room of a home at a time, the one checked longest ago; another home is not held up.
    const taken = await claim(home);
    assertEquals([taken?.room_key, taken?.backlog, taken?.more], ['library', null, true]);
    assertEquals(await claim(home), null);
    assertEquals((await claim(other))?.room_key, 'den');
    // While the claim is held the capture does not ask for a second wake.
    assertEquals((await capture(home, ['studio', 'library'])).due, false);

    // The refit stores the fit and releases the claim; the next room is then handed out.
    await db.exec(`UPDATE energy_room_rest_models SET model='{"version":2}', peer_references='{"store":null}', fitted_at=now(), checked_at=now(), claimed_until=NULL, retry_after=NULL
      WHERE home_id='${home}' AND room_key='library'`);
    const next = await claim(home);
    assertEquals([next?.room_key, next?.more], ['studio', false]);
    // A room left unfinished is released without being checked: it is taken again, with what was left to read.
    await db.exec(`UPDATE energy_room_rest_models SET backlog=120, claimed_until=NULL, retry_after=NULL WHERE home_id='${home}' AND room_key='studio'`);
    assertEquals((await claim(home))?.backlog, 120);
    // A failed room waits out its delay; a claim whose holder died expires by itself.
    await db.exec(`UPDATE energy_room_rest_models SET retry_after=now()+interval '30 minutes', claimed_until=now()-interval '1 second' WHERE home_id='${home}' AND room_key='studio'`);
    assertEquals(await claim(home), null);
    const read = await capture(home, ['studio', 'library']);
    assertEquals([read.rooms.map(room => room.room_key), read.rooms[0].model, read.due], [['library'], {version: 2}, false]);

    // Three hours later the fitted room's history is checked again.
    await db.exec(`UPDATE energy_room_rest_models SET checked_at=now()-interval '3 hours 1 minute' WHERE room_key='library'`);
    assertEquals((await capture(home, ['library'])).due, true);
    // A room planning stopped asking for two days ago is no longer refreshed; asking again revives it.
    await db.exec(`UPDATE energy_room_rest_models SET wanted_at=now()-interval '3 days' WHERE room_key='library'`);
    assertEquals(await claim(home), null);
    assertEquals((await capture(home, ['library'])).due, true);
    assertEquals((await claim(home))?.room_key, 'library');

    await assertRejects(() => db.query('SELECT capture_energy_room_rest_models($1,$2,$3)', [home, other, ['studio']]), Error, 'Home mismatch');
    await db.exec('SET ROLE authenticated;');
    await assertRejects(() => db.exec('SELECT * FROM energy_room_rest_models'), Error, 'permission denied');
    await assertRejects(() => db.query('SELECT claim_energy_room_rest_refit($1)', [home]), Error, 'permission denied');
  } finally { await db.close(); }
});

Deno.test('a room whose refit never comes back is put off by its own claim and retried only after the home\'s other rooms', async () => {
  const db = new PGlite(), home = '11111111-1111-4111-8111-111111111111';
  try {
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA private;
      CREATE TABLE homes(id uuid PRIMARY KEY);
      CREATE FUNCTION energy_home_matches_customer(uuid,uuid) RETURNS bool LANGUAGE sql AS $$SELECT $1=$2$$;
      CREATE TABLE energy_room_profiles(home_id uuid PRIMARY KEY, rooms jsonb NOT NULL DEFAULT '{}', connections jsonb NOT NULL DEFAULT '[]', revision integer NOT NULL DEFAULT 0);
      CREATE TABLE energy_home_locations(home_id uuid PRIMARY KEY, latitude double precision NOT NULL, longitude double precision NOT NULL);
      INSERT INTO homes VALUES('${home}');`);
    const attempt = await Deno.readTextFile(ATTEMPT);
    // The claim states the delay the refit uses for a failed room.
    assert(attempt.includes(`interval '${ROOM_REST_RETRY_MINUTES} minutes'`));
    await db.exec(await Deno.readTextFile(MODELS));
    await db.exec(attempt);
    const due = async () => (await db.query<{c: {due: boolean}}>('SELECT capture_energy_room_rest_models($1,$1,$2) c', [home, ['attic', 'hall', 'study']])).rows[0].c.due;
    const claim = async () => (await db.query<{c: {room_key: string; more: boolean} | null}>('SELECT claim_energy_room_rest_refit($1) c', [home])).rows[0].c;
    const row = async (key: string) => (await db.query<{waits: boolean; held: boolean}>(
      `SELECT retry_after > now() + interval '29 minutes' AND retry_after <= now() + interval '30 minutes' AS waits, claimed_until > now() AS held FROM energy_room_rest_models WHERE room_key=$1`, [key])).rows[0];
    /** The request ends normally: the refit releases the claim and clears the delay the claim recorded. */
    const finish = (key: string) => db.exec(`UPDATE energy_room_rest_models SET checked_at=now(), claimed_until=NULL, retry_after=NULL WHERE room_key='${key}'`);
    /** Time passes without the request coming back. */
    const leaseExpires = (key: string) => db.exec(`UPDATE energy_room_rest_models SET claimed_until=now()-interval '1 second' WHERE room_key='${key}'`);
    const delayPasses = (key: string) => db.exec(`UPDATE energy_room_rest_models SET retry_after=now()-interval '1 second' WHERE room_key='${key}'`);

    assertEquals(await due(), true);
    // The first room is handed out, and the attempt is recorded with the claim.
    assertEquals(await claim(), {room_key: 'attic', customer_id: home, fitted_at: null, backlog: null, more: true});
    assertEquals(await row('attic'), {waits: true, held: true});
    // Its request is killed: nothing is written. Three minutes later the claim has expired by itself.
    await leaseExpires('attic');
    // The next planning capture finds the other rooms due and wakes the refit, which is handed the next room, not the one that died.
    assertEquals(await due(), true);
    assertEquals((await claim())?.room_key, 'hall');
    await finish('hall');
    assertEquals(await claim(), {room_key: 'study', customer_id: home, fitted_at: null, backlog: null, more: false});
    await finish('study');
    // With every other room done, the room that died is not due until its delay has passed.
    assertEquals([await claim(), await due()], [null, false]);

    // Its delay passes while the others are due again: they are handed out first although it was checked longest ago, and it last.
    await delayPasses('attic');
    await db.exec(`UPDATE energy_room_rest_models SET checked_at=now()-interval '4 hours' WHERE room_key IN ('hall','study')`);
    assertEquals(await due(), true);
    const order: string[] = [];
    for (let taken = await claim(); taken; taken = await claim()) {
      order.push(taken.room_key);
      if (taken.room_key === 'attic') { assertEquals(taken.more, false); await leaseExpires('attic'); } else await finish(taken.room_key);
    }
    assertEquals(order, ['hall', 'study', 'attic']);
    // It died again, after the others this time, and waits again.
    assertEquals((await row('attic')).waits, true);
    // Once a request for it ends normally it takes its ordinary place: checked longest ago, first.
    await delayPasses('attic');
    assertEquals((await claim())?.room_key, 'attic');
    await finish('attic');
    await db.exec(`UPDATE energy_room_rest_models SET checked_at=now()-interval '5 hours' WHERE room_key='attic'`);
    await db.exec(`UPDATE energy_room_rest_models SET checked_at=now()-interval '4 hours' WHERE room_key IN ('hall','study')`);
    assertEquals((await claim())?.room_key, 'attic');
  } finally { await db.close(); }
});

Deno.test('a home\'s own fit is handed out once a day after its rooms, read with the rooms\' fits, and put off by its own claim', async () => {
  const db = new PGlite(), home = '11111111-1111-4111-8111-111111111111', other = '22222222-2222-4222-8222-222222222222';
  try {
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;
      CREATE SCHEMA private;
      CREATE TABLE homes(id uuid PRIMARY KEY);
      CREATE FUNCTION energy_home_matches_customer(uuid,uuid) RETURNS bool LANGUAGE sql AS $$SELECT $1=$2$$;
      CREATE TABLE energy_room_profiles(home_id uuid PRIMARY KEY, rooms jsonb NOT NULL DEFAULT '{}', connections jsonb NOT NULL DEFAULT '[]', revision integer NOT NULL DEFAULT 0);
      CREATE TABLE energy_home_locations(home_id uuid PRIMARY KEY, latitude double precision NOT NULL, longitude double precision NOT NULL);
      INSERT INTO homes VALUES('${home}'),('${other}');`);
    for (const migration of [MODELS, ATTEMPT, HOUSE]) await db.exec(await Deno.readTextFile(migration));
    // The claim states the delay a failed room waits, as a room's own claim does.
    assert((await Deno.readTextFile(HOUSE)).includes(`interval '${ROOM_REST_RETRY_MINUTES} minutes'`));
    type Capture = {rooms: unknown[]; house: unknown; due: boolean};
    const capture = async (id = home) => (await db.query<{c: Capture}>('SELECT capture_energy_room_rest_models($1,$1,$2) c', [id, ['attic', 'study']])).rows[0].c;
    const roomClaim = async () => (await db.query<{c: {room_key: string} | null}>('SELECT claim_energy_room_rest_refit($1) c', [home])).rows[0].c;
    const claim = async (id = home) => (await db.query<{c: {room_keys: string[]} | null}>('SELECT claim_energy_home_rest_refit($1,$2) c', [id, ROOM_REST_REFIT_HOURS])).rows[0].c;
    const row = async () => (await db.query<{waits: boolean; held: boolean; customer_id: string}>(
      `SELECT retry_after > now() + interval '29 minutes' AND retry_after <= now() + interval '30 minutes' AS waits, claimed_until > now() AS held, customer_id FROM energy_home_rest_models WHERE home_id=$1`, [home])).rows[0];

    // A home planning has never asked for has no rooms: nothing is handed out and no row is made.
    assertEquals(await claim(), null);
    // A home with no fit yet still answers a capture: no house, and every other field as before.
    assertEquals(await capture(), {rooms: [], names: {}, location: null, house: null, due: true});
    // While a room of the home is being refreshed, the home's own fit is not handed out.
    assertEquals((await roomClaim())?.room_key, 'attic');
    assertEquals(await claim(), null);
    await db.exec(`UPDATE energy_room_rest_models SET checked_at=now(), claimed_until=NULL, retry_after=NULL`);
    // Then it is: with the rooms whose stored days are to be read, and the attempt recorded with the claim.
    assertEquals(await claim(), {room_keys: ['attic', 'study']});
    assertEquals(await row(), {waits: true, held: true, customer_id: home});
    // Held: not handed out twice. A request that never came back: its claim expires, and its delay still holds it off.
    assertEquals(await claim(), null);
    await db.exec(`UPDATE energy_home_rest_models SET claimed_until=now()-interval '1 second'`);
    assertEquals(await claim(), null);
    await db.exec(`UPDATE energy_home_rest_models SET retry_after=now()-interval '1 second'`);
    assertEquals((await claim())?.room_keys.length, 2);
    // The request ends normally: the fit is stored and read by the next capture in the same statement as the rooms' fits.
    await db.exec(`UPDATE energy_home_rest_models SET model='{"version":1,"return_per_h":0.02}', fitted_at=now(), claimed_until=NULL, retry_after=NULL`);
    assertEquals((await capture()).house, {version: 1, return_per_h: 0.02});
    assertEquals((await capture(other)).house, null);
    // Not again until it is the rooms' daily age old; then once more.
    assertEquals(await claim(), null);
    await db.exec(`UPDATE energy_home_rest_models SET fitted_at=now()-interval '${ROOM_REST_REFIT_HOURS - 1} hours 59 minutes'`);
    assertEquals(await claim(), null);
    await db.exec(`UPDATE energy_home_rest_models SET fitted_at=now()-interval '${ROOM_REST_REFIT_HOURS} hours 1 minute'`);
    assertEquals((await claim())?.room_keys, ['attic', 'study']);
    // A home planning stopped asking for two days ago is no longer fitted.
    await db.exec(`UPDATE energy_home_rest_models SET fitted_at=now()-interval '3 days', claimed_until=NULL, retry_after=NULL;
      UPDATE energy_room_rest_models SET wanted_at=now()-interval '3 days'`);
    assertEquals(await claim(), null);

    await db.exec('SET ROLE authenticated;');
    await assertRejects(() => db.exec('SELECT * FROM energy_home_rest_models'), Error, 'permission denied');
    await assertRejects(() => db.query('SELECT claim_energy_home_rest_refit($1,20)', [home]), Error, 'permission denied');
  } finally { await db.close(); }
});
