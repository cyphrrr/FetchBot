// npm test — Clip-Feed: Deduplizierung, Verzögerung, Erstaktivierung, Fehler.
// Twitch, Discord, Uhr und Datei sind gefälscht; der Feed läuft über tick().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createClipFeed, createClipApi, renderClipMessage, normalizeClipState,
  POLL_MS, OVERLAP_MS, BACKOFF_MAX_MS, SEND_GIVE_UP_MS,
} from '../clip-feed.js';
import {
  normalizeClipFeed, parseTwitchLogin, parseClipTemplate, parseClipDelay, CLIP_DEFAULT_TEMPLATE,
} from '../settings.js';

const MIN = 60_000;
const START = Date.parse('2026-12-08T12:00:30Z'); // bewusst mitten in einer Minute

const clip = (id, createdAt, title = `Titel ${id}`) => ({
  id, createdAt, title, creator: 'kaffee_junkie', url: `https://clips.twitch.tv/${id}`,
});

/**
 * Gefälschte Umgebung. Die Twitch-Attrappe verhält sich wie die echte API:
 * started_at wird auf die Minute abgeschnitten, gelöschte Clips fehlen.
 */
function setup({ settings = {}, clips = [] } = {}) {
  let t = START;
  const cfg = {
    enabled: true, login: 'kanal', channelId: '123456789012345678', delayMinutes: 0,
    template: '{titel} | {ersteller} | {url}', ...settings,
  };
  const twitch = {
    clips: [...clips],
    deleted: new Set(),
    users: { kanal: { id: '42', login: 'kanal', name: 'Kanal' }, anderer: { id: '99', login: 'anderer', name: 'Anderer' } },
    down: false,
    windows: [],
    byIdCalls: 0,
  };
  const alive = () => twitch.clips.filter((c) => !twitch.deleted.has(c.id));
  const offline = () => { if (twitch.down) throw new Error('Twitch nicht erreichbar: fetch failed'); };
  const api = {
    resolveUser: async (login) => { offline(); return twitch.users[login] ?? null; },
    fetchClips: async (id, from, to) => {
      offline();
      twitch.windows.push({ from, to });
      const fromMinute = Math.floor(from / MIN) * MIN;
      const owner = id === '42' ? 'kanal' : 'anderer';
      return alive().filter((c) => (c.owner ?? 'kanal') === owner && c.createdAt >= fromMinute && c.createdAt <= to + MIN)
        .map((c) => ({ ...c }));
    },
    fetchClipsByIds: async (ids) => {
      offline();
      twitch.byIdCalls++;
      return new Map(alive().filter((c) => ids.includes(c.id)).map((c) => [c.id, { ...c }]));
    },
    rateLimit: () => null,
  };
  const posts = [];
  const discord = { fail: null };
  let saved = null;
  const deps = {
    api,
    getSettings: () => cfg,
    post: async (channelId, text) => {
      if (discord.fail) throw new Error(discord.fail);
      posts.push({ channelId, text });
    },
    loadState: () => (saved ? JSON.parse(JSON.stringify(saved)) : null),
    saveState: (s) => { saved = JSON.parse(JSON.stringify(s)); },
    now: () => t,
    setTimer: () => 0,
    clearTimer: () => {},
    random: () => 0.5,
    log: () => {},
    logError: () => {},
  };
  const env = {
    cfg, twitch, posts, discord,
    feed: createClipFeed(deps),
    advance: (ms) => { t += ms; },
    now: () => t,
    saved: () => saved,
    /** Simulierter Neustart: neuer Feed aus der gespeicherten Datei. */
    restart: () => { env.feed = createClipFeed(deps); env.feed.reconcile(); return env.feed; },
  };
  env.feed.reconcile();
  return env;
}

const ids = (posts) => posts.map((p) => p.text.split(' | ')[2].split('/').pop());

// ------------------------------------------------------------
// Erstaktivierung
// ------------------------------------------------------------

test('Erstaktivierung: ältere Clips werden nicht gepostet, auch nicht aus derselben Minute', async () => {
  const env = setup({ clips: [clip('gestern', START - 24 * 60 * MIN), clip('gleicheMinute', START - 20_000)] });
  await env.feed.tick();
  assert.deepEqual(env.posts, []);
  assert.equal(env.feed.status().pending, 0);

  env.advance(MIN);
  env.twitch.clips.push(clip('neu', env.now() - 5_000));
  await env.feed.tick();
  assert.deepEqual(ids(env.posts), ['neu']);
});

test('Erstaktivierung: erster Abruf beginnt beim Aktivierungszeitpunkt', async () => {
  const env = setup();
  await env.feed.tick();
  assert.equal(env.twitch.windows[0].from, START);
});

test('Erneutes Einschalten nach einer Pause postet keinen Rückstand', async () => {
  const env = setup();
  await env.feed.tick();

  env.cfg.enabled = false;
  env.feed.reconcile();
  assert.equal(env.feed.status().state, 'aus');

  env.advance(30 * MIN);
  env.twitch.clips.push(clip('inDerPause', env.now()));
  env.advance(MIN);
  env.cfg.enabled = true;
  env.feed.reconcile();
  await env.feed.tick();
  assert.deepEqual(env.posts, []);

  env.advance(MIN);
  env.twitch.clips.push(clip('danach', env.now()));
  await env.feed.tick();
  assert.deepEqual(ids(env.posts), ['danach']);
});

test('Wechsel des Twitch-Kanals gilt als neue Aktivierung', async () => {
  const env = setup({ clips: [{ ...clip('altesVomAnderen', START + MIN), owner: 'anderer' }] });
  await env.feed.tick();
  env.advance(5 * MIN);

  env.cfg.login = 'anderer';
  env.feed.reconcile();
  await env.feed.tick();
  assert.deepEqual(env.posts, [], 'Clip von vor dem Wechsel darf nicht kommen');
  assert.equal(env.feed.status().since, env.now());

  env.advance(MIN);
  env.twitch.clips.push({ ...clip('neuVomAnderen', env.now()), owner: 'anderer' });
  await env.feed.tick();
  assert.deepEqual(ids(env.posts), ['neuVomAnderen']);
});

test('Neustart bei eingeschaltetem Feed setzt die Aktivierung NICHT zurück: Clips aus der Offline-Zeit kommen', async () => {
  const env = setup();
  await env.feed.tick();
  const since = env.feed.status().since;

  env.advance(3 * 60 * MIN); // Bot war drei Stunden weg
  env.twitch.clips.push(clip('waehrendOffline', START + 60 * MIN));
  env.restart();
  assert.equal(env.feed.status().since, since);
  await env.feed.tick();
  assert.deepEqual(ids(env.posts), ['waehrendOffline']);
});

test('Nach sehr langem Ausfall wird höchstens 7 Tage nachgeholt, mit ended_at bis jetzt', async () => {
  const env = setup();
  await env.feed.tick();
  env.advance(10 * 24 * 60 * MIN);
  env.restart();
  await env.feed.tick();
  const w = env.twitch.windows.at(-1);
  assert.equal(w.from, env.now() - 7 * 24 * 60 * MIN);
  assert.equal(w.to, env.now());
});

// ------------------------------------------------------------
// Deduplizierung
// ------------------------------------------------------------

test('Deduplizierung: derselbe Clip in mehreren Abrufen wird einmal gepostet', async () => {
  const env = setup();
  env.advance(MIN);
  env.twitch.clips.push(clip('a', env.now()));
  await env.feed.tick();
  for (let i = 0; i < 5; i++) { env.advance(MIN); await env.feed.tick(); } // Überlappung liefert "a" erneut
  assert.deepEqual(ids(env.posts), ['a']);
  assert.equal(env.feed.status().stats.posted, 1);
});

test('Deduplizierung: nach einem Neustart wird nichts doppelt gepostet', async () => {
  const env = setup();
  env.advance(MIN);
  env.twitch.clips.push(clip('a', env.now() - 1000), clip('b', env.now()));
  await env.feed.tick();
  assert.deepEqual(ids(env.posts), ['a', 'b']);

  env.restart();
  env.advance(MIN);
  await env.feed.tick();
  env.restart();
  await env.feed.tick();
  assert.deepEqual(ids(env.posts), ['a', 'b']);
});

test('Deduplizierung: mehrere neue Clips in zeitlicher Reihenfolge (Twitch sortiert nach Aufrufen)', async () => {
  const env = setup();
  env.advance(2 * MIN);
  // Twitch liefert nach view_count, nicht nach Zeit
  env.twitch.clips.push(clip('spaet', env.now() - 1000), clip('frueh', env.now() - 60_000));
  await env.feed.tick();
  assert.deepEqual(ids(env.posts), ['frueh', 'spaet']);
});

test('Deduplizierung: gesehene IDs werden vergessen, sobald Twitch sie nicht mehr liefern kann', async () => {
  const env = setup();
  env.advance(MIN);
  env.twitch.clips.push(clip('alt', env.now()));
  await env.feed.tick();
  assert.ok('alt' in env.saved().seen);

  env.advance(OVERLAP_MS);
  await env.feed.tick();
  assert.ok('alt' in env.saved().seen, 'noch im Abruffenster: muss bleiben');

  env.advance(3 * 60 * MIN);
  await env.feed.tick();
  env.advance(MIN);
  await env.feed.tick();
  assert.ok(!('alt' in env.saved().seen), 'außerhalb des Fensters: darf weg');
  assert.deepEqual(ids(env.posts), ['alt']);
});

// ------------------------------------------------------------
// Verzögerung
// ------------------------------------------------------------

test('Verzögerung: Clip wird erst nach Ablauf gepostet', async () => {
  const env = setup({ settings: { delayMinutes: 5 } });
  env.advance(MIN);
  env.twitch.clips.push(clip('a', env.now()));
  await env.feed.tick();
  assert.deepEqual(env.posts, []);
  assert.equal(env.feed.status().pending, 1);

  env.advance(4 * MIN);
  await env.feed.tick();
  assert.deepEqual(env.posts, [], 'nach 4 Minuten noch nicht');

  env.advance(MIN);
  await env.feed.tick();
  assert.deepEqual(ids(env.posts), ['a']);
  assert.equal(env.feed.status().pending, 0);
});

test('Verzögerung: in der Wartezeit gelöschter Clip wird verworfen', async () => {
  const env = setup({ settings: { delayMinutes: 5 } });
  env.advance(MIN);
  env.twitch.clips.push(clip('weg', env.now()), clip('bleibt', env.now()));
  await env.feed.tick();

  env.twitch.deleted.add('weg');
  env.advance(5 * MIN);
  await env.feed.tick();
  assert.deepEqual(ids(env.posts), ['bleibt']);
  assert.equal(env.feed.status().stats.discarded, 1);
  assert.equal(env.feed.status().pending, 0);

  env.advance(MIN);
  await env.feed.tick();
  assert.deepEqual(ids(env.posts), ['bleibt'], 'verworfen heißt: kommt auch später nicht');
});

test('Verzögerung: nach der Wartezeit geänderter Titel wird übernommen', async () => {
  const env = setup({ settings: { delayMinutes: 2 } });
  env.advance(MIN);
  env.twitch.clips.push(clip('a', env.now(), 'Erster Titel'));
  await env.feed.tick();
  env.twitch.clips[0].title = 'Besserer Titel';
  env.advance(2 * MIN);
  await env.feed.tick();
  assert.match(env.posts[0].text, /^Besserer Titel \|/);
});

test('Verzögerung: wartende Clips überleben einen Neustart und kommen genau einmal', async () => {
  const env = setup({ settings: { delayMinutes: 10 } });
  env.advance(MIN);
  env.twitch.clips.push(clip('a', env.now()));
  await env.feed.tick();
  assert.equal(env.saved().pending.length, 1);

  env.restart();
  assert.equal(env.feed.status().pending, 1);
  env.advance(10 * MIN);
  await env.feed.tick();
  env.restart();
  env.advance(MIN);
  await env.feed.tick();
  assert.deepEqual(ids(env.posts), ['a']);
});

test('Verzögerung 0: sofort posten, ohne zweite Abfrage', async () => {
  const env = setup();
  env.advance(MIN);
  env.twitch.clips.push(clip('a', env.now()));
  await env.feed.tick();
  assert.deepEqual(ids(env.posts), ['a']);
  assert.equal(env.twitch.byIdCalls, 0);
});

// ------------------------------------------------------------
// Fehler
// ------------------------------------------------------------

test('Discord-Fehler: Clip bleibt wartend, Status zeigt den Fehler, später einmal gepostet', async () => {
  const env = setup();
  env.advance(MIN);
  env.twitch.clips.push(clip('a', env.now()));
  env.discord.fail = 'Missing Permissions';
  await env.feed.tick();
  assert.deepEqual(env.posts, []);
  assert.equal(env.feed.status().state, 'fehler');
  assert.match(env.feed.status().error, /Discord: Missing Permissions/);
  assert.equal(env.feed.status().pending, 1);

  env.discord.fail = null;
  env.advance(MIN);
  await env.feed.tick();
  assert.deepEqual(ids(env.posts), ['a']);
  assert.equal(env.feed.status().state, 'läuft');
  assert.equal(env.feed.status().error, null);
});

test('Discord-Fehler: nach 24 Stunden ohne Erfolg wird der Clip verworfen', async () => {
  const env = setup();
  env.advance(MIN);
  env.twitch.clips.push(clip('a', env.now()));
  env.discord.fail = 'Unknown Channel';
  await env.feed.tick();
  env.advance(SEND_GIVE_UP_MS);
  await env.feed.tick();
  assert.equal(env.feed.status().pending, 0);
  assert.equal(env.feed.status().stats.discarded, 1);
  env.discord.fail = null;
  env.advance(MIN);
  await env.feed.tick();
  assert.deepEqual(env.posts, []);
});

test('Twitch nicht erreichbar: kein Absturz, Fehler im Status, Backoff, danach weiter', async () => {
  const env = setup();
  env.twitch.down = true;
  const d1 = await env.feed.tick();
  const d2 = await env.feed.tick();
  const d3 = await env.feed.tick();
  assert.equal(env.feed.status().state, 'fehler');
  assert.match(env.feed.status().error, /nicht erreichbar/);
  assert.ok(d1 >= POLL_MS && d2 > d1 && d3 > d2 && d3 <= BACKOFF_MAX_MS, `Backoff ${d1}, ${d2}, ${d3}`);

  env.twitch.down = false;
  env.twitch.clips.push(clip('a', env.now()));
  await env.feed.tick();
  assert.equal(env.feed.status().state, 'läuft');
  assert.deepEqual(ids(env.posts), ['a']);
});

test('Twitch-Kanal gibt es nicht (mehr): verständlicher Fehler', async () => {
  const env = setup({ settings: { login: 'gibtsnicht' } });
  await env.feed.tick();
  assert.equal(env.feed.status().state, 'fehler');
  assert.match(env.feed.status().error, /„gibtsnicht" nicht gefunden/);
});

test('Ohne Discord-Verbindung wartet der Feed, statt zu posten', async () => {
  const env = setup();
  let ready = false;
  env.feed = createClipFeed({
    api: { resolveUser: async () => ({ id: '42', name: 'K' }), fetchClips: async () => [], fetchClipsByIds: async () => new Map() },
    getSettings: () => env.cfg,
    isReady: () => ready,
    post: async () => {},
    now: env.now, setTimer: () => 0, clearTimer: () => {}, log: () => {},
  });
  assert.equal(await env.feed.tick(), POLL_MS);
  assert.equal(env.feed.status().state, 'wartet');
  ready = true;
  await env.feed.tick();
  assert.equal(env.feed.status().state, 'läuft');
});

test('Unvollständig konfiguriert = aus, ohne Abruf', async () => {
  const env = setup({ settings: { channelId: '' } });
  assert.equal(await env.feed.tick(), null);
  assert.equal(env.feed.status().state, 'aus');
  assert.equal(env.twitch.windows.length, 0);
});

// ------------------------------------------------------------
// Twitch-API-Adapter
// ------------------------------------------------------------

test('createClipApi: Abruf mit started_at/ended_at, blättert über Seiten', async () => {
  const calls = [];
  const helix = async (path, query) => {
    const q = new URLSearchParams(query);
    calls.push({ path, q });
    if (!q.get('after')) {
      return { status: 200, json: { data: [{ id: 'x', created_at: '2026-12-08T12:01:00Z', title: 'X', creator_name: 'c', url: 'u' }], pagination: { cursor: 'p2' } } };
    }
    return { status: 200, json: { data: [{ id: 'y', created_at: '2026-12-08T12:02:00Z', title: 'Y', creator_name: 'c', url: 'u' }], pagination: {} } };
  };
  const api = createClipApi(helix);
  const clips = await api.fetchClips('42', Date.parse('2026-12-08T12:00:30.123Z'), Date.parse('2026-12-08T12:05:00Z'));
  assert.deepEqual(clips.map((c) => c.id), ['x', 'y']);
  assert.equal(calls[0].path, '/clips');
  assert.equal(calls[0].q.get('broadcaster_id'), '42');
  assert.equal(calls[0].q.get('started_at'), '2026-12-08T12:00:30Z');
  assert.equal(calls[0].q.get('ended_at'), '2026-12-08T12:06:00Z');
  assert.equal(calls[0].q.get('first'), '100');
  assert.equal(calls[1].q.get('after'), 'p2');
});

test('createClipApi: Existenz-Prüfung schickt IDs als wiederholte Parameter', async () => {
  let seen;
  const api = createClipApi(async (_path, query) => {
    seen = new URLSearchParams(query).getAll('id');
    return { status: 200, json: { data: [{ id: 'a', created_at: '2026-12-08T12:00:00Z' }] } };
  });
  const found = await api.fetchClipsByIds(['a', 'b']);
  assert.deepEqual(seen, ['a', 'b']);
  assert.deepEqual([...found.keys()], ['a']);
});

test('createClipApi: Fehler werden zu verständlichen Meldungen', async () => {
  const resetAt = Date.now() + 30_000;
  const answer = (status) => createClipApi(async () => ({ status, json: { message: 'nope' }, rateLimit: { remaining: 0, resetAt } }));
  await assert.rejects(answer(401).resolveUser('x'), /TWITCH_CLIENT_ID und TWITCH_CLIENT_SECRET prüfen/);
  await assert.rejects(answer(503).resolveUser('x'), /Serverfehler/);
  await assert.rejects(answer(429).resolveUser('x'), (err) => err.retryAt === resetAt);
  await assert.rejects(createClipApi(async () => { throw new Error('ECONNRESET'); }).resolveUser('x'), /Twitch nicht erreichbar: ECONNRESET/);
  assert.equal(await createClipApi(async () => ({ status: 200, json: { data: [] } })).resolveUser('weg'), null);
});

test('Rate-Limit fast aufgebraucht: nächster Abruf erst nach dem Reset', async () => {
  const env = setup();
  const resetAt = env.now() + 3 * MIN;
  const feed = createClipFeed({
    api: {
      resolveUser: async () => ({ id: '42', name: 'K' }),
      fetchClips: async () => [],
      fetchClipsByIds: async () => new Map(),
      rateLimit: () => ({ remaining: 2, resetAt }),
    },
    getSettings: () => env.cfg, post: async () => {}, now: env.now,
    setTimer: () => 0, clearTimer: () => {}, log: () => {},
  });
  const delay = await feed.tick();
  assert.ok(delay >= 3 * MIN, `wartet ${delay} ms`);
});

// ------------------------------------------------------------
// Nachricht und Einstellungen
// ------------------------------------------------------------

test('renderClipMessage: Platzhalter, Markdown-Escaping, kein Doppel-Ersetzen', () => {
  const text = renderClipMessage('{titel} von {ersteller}: {url}', { title: 'Lol {url} **fett**', creator: 'kaffee_junkie', url: 'https://clips.twitch.tv/x' });
  assert.equal(text, 'Lol {url} \\*\\*fett\\*\\* von kaffee\\_junkie: https://clips.twitch.tv/x');
  assert.equal(renderClipMessage('{titel}', { title: '', url: '' }), 'Ohne Titel');
  assert.equal(renderClipMessage('x'.repeat(1500) + '{titel}'.repeat(10), { title: 'y'.repeat(100), url: '' }).length, 2000);
});

test('Einstellungen: Standardwerte und tolerantes Normalisieren', () => {
  assert.deepEqual(normalizeClipFeed(undefined), {
    enabled: false, login: '', channelId: '', delayMinutes: 0, template: CLIP_DEFAULT_TEMPLATE,
  });
  const n = normalizeClipFeed({ enabled: true, login: 'Mein Kanal!', channelId: 'abc', delayMinutes: -3, template: 'ohne Link' });
  assert.equal(n.login, '');
  assert.equal(n.channelId, '');
  assert.equal(n.delayMinutes, 0);
  assert.equal(n.template, CLIP_DEFAULT_TEMPLATE);
  assert.ok(CLIP_DEFAULT_TEMPLATE.includes('{titel}') && CLIP_DEFAULT_TEMPLATE.includes('{ersteller}') && CLIP_DEFAULT_TEMPLATE.includes('{url}'));
});

test('Einstellungen: strenge Prüfung fürs Panel', () => {
  assert.equal(parseTwitchLogin('https://www.twitch.tv/MeinKanal/clips'), 'meinkanal');
  assert.equal(parseTwitchLogin(' @kanal_1 '), 'kanal_1');
  assert.equal(parseTwitchLogin(''), '');
  assert.throws(() => parseTwitchLogin('kein kanal'), /Login-Name/);
  assert.throws(() => parseClipTemplate('Neuer Clip: {titel}'), /\{url\} fehlt/);
  assert.equal(parseClipTemplate('   '), CLIP_DEFAULT_TEMPLATE);
  assert.throws(() => parseClipTemplate('{url}' + 'x'.repeat(1500)), /länger als 1500/);
  assert.equal(parseClipDelay('15'), 15);
  assert.equal(parseClipDelay(''), 0);
  assert.throws(() => parseClipDelay(1441), /0 bis 1440/);
  assert.throws(() => parseClipDelay(2.5), /ganze Minuten/);
});

test('Zustand: kaputte Einträge fliegen beim Laden raus', () => {
  const s = normalizeClipState({
    active: true, since: 5, login: 'kanal',
    seen: { a: 1, b: 'kaputt' },
    pending: [{ id: 'a', createdAt: 1 }, { id: 'c', createdAt: 2 }, { id: 'c', createdAt: 2 }, { createdAt: 3 }],
  });
  assert.deepEqual(Object.keys(s.seen), ['a']);
  assert.deepEqual(s.pending.map((p) => p.id), ['c'], 'schon gesehen, doppelt und ohne ID fliegen raus');
  assert.equal(normalizeClipState({ active: true }).active, false, 'ohne since keine gültige Aktivierung');
});
