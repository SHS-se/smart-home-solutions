// SYNTHETIC homes and rooms; no household data.
import {PGlite} from 'npm:@electric-sql/pglite@0.3.14';
import {assertEquals, assertRejects} from '@std/assert';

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
    await db.exec(await Deno.readTextFile('supabase/migrations/20261201233000_room_rest_models.sql'));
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
    await db.exec(`UPDATE energy_room_rest_models SET model='{"version":2}', peer_references='{"store":null}', fitted_at=now(), checked_at=now(), claimed_until=NULL
      WHERE home_id='${home}' AND room_key='library'`);
    const next = await claim(home);
    assertEquals([next?.room_key, next?.more], ['studio', false]);
    // A room left unfinished is released without being checked: it is taken again, with what was left to read.
    await db.exec(`UPDATE energy_room_rest_models SET backlog=120, claimed_until=NULL WHERE home_id='${home}' AND room_key='studio'`);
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
