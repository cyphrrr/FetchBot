// npm test — Jukebox: YouTube-Suche (mit Fake-fetch, nie echte API-Aufrufe),
// Zwischenspeicher, Limits, Fehlerfälle, Werkzeug in der KI und Link-Freigabe.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createJukebox, buildSearchUrl, parseSearchResponse, normalizeQuery, quotaDay, decodeEntities,
  videoUrl, loadJukeboxState, JUKEBOX_CACHE_MAX,
} from '../jukebox.js';
import { createAi } from '../ai.js';
import { JUKEBOX_TOOL_NAME, JUKEBOX_TOOL, jukeboxResultText } from '../ai-tools.js';
import { buildChatPrompt } from '../ai-prompt.js';
import { sanitizeOutput } from '../ai-guard.js';
import { normalizeAiSettings, AI_DEFAULTS } from '../settings.js';
import { createAdminServer } from '../admin.js';

const DIR = mkdtempSync(join(tmpdir(), 'jukebox-'));
after(() => rmSync(DIR, { recursive: true, force: true }));
let fileNo = 0;
const freshFile = () => join(DIR, `jukebox-${++fileNo}.json`);

// 16.12.2026 12:00 UTC = 04:00 Pacific, Kontingent-Tag 2026-12-16.
const T0 = Date.UTC(2026, 11, 16, 12, 0);
const ID_A = 'dQw4w9WgXcQ';
const ID_B = 'abcdefghijk';
const ID_C = 'A1_b2-C3d4E';

const item = (id, title, channel = 'Kanal') => ({ id: { kind: 'youtube#video', videoId: id }, snippet: { title, channelTitle: channel } });
const okBody = (...items) => ({ items });

/** Fake-fetch: Antworten der Reihe nach; merkt sich die URLs. Ein Error-Objekt wird geworfen. */
function fakeFetch(...responses) {
  const urls = [];
  const fn = async (url) => {
    urls.push(String(url));
    const r = responses.length > 1 ? responses.shift() : responses[0];
    if (r instanceof Error) throw r;
    const { status = 200, body = okBody() } = r;
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  fn.urls = urls;
  return fn;
}

function setupBox({ responses = [{ body: okBody(item(ID_A, 'Song A'), item(ID_B, 'Song B')) }], file = null, userLimit = 10, dailyLimit = 90, start = T0 } = {}) {
  const clock = { t: start };
  const errors = [];
  const fetch = fakeFetch(...responses);
  const make = () => createJukebox({
    apiKey: 'SCHLUESSEL', file, fetch, now: () => clock.t,
    getLimits: () => ({ userLimit, dailyLimit }), logError: (l) => errors.push(l),
  });
  return { box: make(), make, fetch, clock, errors };
}

// --- reine Funktionen ---

test('Suchanfrage an YouTube: nur Videos, Kategorie Musik, einbettbar, Region DE, Schlüssel nur als Parameter', () => {
  const url = new URL(buildSearchUrl('nena 99 luftballons', 'KEY'));
  assert.equal(url.origin + url.pathname, 'https://www.googleapis.com/youtube/v3/search');
  const p = Object.fromEntries(url.searchParams);
  assert.deepEqual(p, {
    part: 'snippet', type: 'video', videoCategoryId: '10', videoEmbeddable: 'true', regionCode: 'DE',
    safeSearch: 'moderate', maxResults: '5', q: 'nena 99 luftballons', key: 'KEY',
  });
});

test('Antwort auswerten: nur gültige Video-IDs, keine Doppelten, Titel dekodiert, höchstens 5', () => {
  const hits = parseSearchResponse(okBody(
    item(ID_A, 'Rock &amp; Roll &#39;n&#x27; &quot;Soul&quot;', 'Tom &amp; Jerry'),
    item(ID_A, 'doppelt'),
    { id: { kind: 'youtube#channel', channelId: 'UCxyz' }, snippet: { title: 'Kanal' } },
    item('zu-kurz', 'kaputt'),
    item('<script>xx', 'kaputt'),
    item(ID_B, 'B'), item(ID_C, 'C'), item('11111111111', 'D'), item('22222222222', 'E'), item('33333333333', 'F'),
  ));
  assert.deepEqual(hits.map((h) => h.id), [ID_A, ID_B, ID_C, '11111111111', '22222222222']);
  assert.equal(hits[0].title, 'Rock & Roll \'n\' "Soul"');
  assert.equal(hits[0].channel, 'Tom & Jerry');
  assert.deepEqual(parseSearchResponse(null), []);
  assert.deepEqual(parseSearchResponse({ items: 'quatsch' }), []);
  assert.equal(decodeEntities('&unbekannt; &#0;'), '&unbekannt; &#0;');
});

test('Suchanfrage normalisieren und Kontingent-Tag in Pacific Time', () => {
  assert.equal(normalizeQuery('  Nena   99\nLuftballons '), 'nena 99 luftballons');
  assert.equal(normalizeQuery(''), '');
  assert.equal(normalizeQuery('x'.repeat(300)).length, 100);
  // 07:59 UTC ist in Kalifornien noch der Vortag, 08:00 UTC der neue Tag (PST, UTC-8).
  assert.equal(quotaDay(Date.UTC(2026, 11, 16, 7, 59)), '2026-12-15');
  assert.equal(quotaDay(Date.UTC(2026, 11, 16, 8, 0)), '2026-12-16');
  assert.equal(videoUrl(ID_A), `https://www.youtube.com/watch?v=${ID_A}`);
});

// --- Suche, Zwischenspeicher, Limits ---

test('Treffer: Status ok, Anfrage normalisiert, zählt als eine Suche', async () => {
  const { box, fetch } = setupBox();
  const r = await box.search('  Nena  99 Luftballons ', 'u1');
  assert.equal(r.status, 'ok');
  assert.equal(r.cached, false);
  assert.deepEqual(r.hits.map((h) => h.id), [ID_A, ID_B]);
  assert.equal(new URL(fetch.urls[0]).searchParams.get('q'), 'nena 99 luftballons');
  assert.equal(box.status().used, 1);
});

test('Wiederholter Wunsch kommt aus dem Zwischenspeicher: kein API-Aufruf, kein Limit verbraucht', async () => {
  const { box, fetch } = setupBox({ userLimit: 1, dailyLimit: 1 });
  await box.search('Nena 99 Luftballons', 'u1');
  const again = await box.search('nena   99 luftballons', 'u2');
  assert.equal(again.status, 'ok');
  assert.equal(again.cached, true);
  assert.equal(fetch.urls.length, 1);
  // Auch wer sein Limit erreicht hat, bekommt Treffer aus dem Speicher.
  assert.equal((await box.search('NENA 99 LUFTBALLONS', 'u1')).status, 'ok');
  assert.equal(box.status().used, 1);
});

test('Zwischenspeicher läuft ab: Treffer nach 30 Tagen, "kein Treffer" schon nach 1 Tag', async () => {
  const { box, fetch, clock } = setupBox({ responses: [{ body: okBody(item(ID_A, 'A')) }, { body: okBody() }, { body: okBody(item(ID_B, 'B')) }, { body: okBody(item(ID_C, 'C')) }] });
  await box.search('treffer', 'u');
  assert.equal((await box.search('nix', 'u')).status, 'leer');
  clock.t += 2 * 86_400_000;
  assert.equal((await box.search('treffer', 'u')).cached, true); // 2 Tage: noch da
  assert.equal((await box.search('nix', 'u')).status, 'ok'); // "leer" abgelaufen -> neu gesucht
  clock.t += 30 * 86_400_000;
  const r = await box.search('treffer', 'u');
  assert.equal(r.cached, false);
  assert.equal(r.hits[0].id, ID_C);
  assert.equal(fetch.urls.length, 4);
});

test('Zwischenspeicher ist begrenzt: die ältesten Einträge fliegen raus', async () => {
  const { box } = setupBox({ dailyLimit: 10_000, userLimit: 10_000 });
  for (let i = 0; i < JUKEBOX_CACHE_MAX + 5; i++) await box.search(`wunsch ${i}`, 'u');
  assert.equal(box.status().cacheSize, JUKEBOX_CACHE_MAX);
  assert.equal((await box.search('wunsch 0', 'u')).cached, false);
  assert.equal((await box.search(`wunsch ${JUKEBOX_CACHE_MAX + 4}`, 'u')).cached, true);
});

test('Limit pro Mitglied: andere dürfen weiter, kein API-Aufruf über dem Limit', async () => {
  const { box, fetch } = setupBox({ userLimit: 2 });
  assert.equal((await box.search('eins', 'u1')).status, 'ok');
  assert.equal((await box.search('zwei', 'u1')).status, 'ok');
  assert.deepEqual(await box.search('drei', 'u1'), { status: 'limit_person', hits: [] });
  assert.equal((await box.search('drei', 'u2')).status, 'ok');
  assert.equal(fetch.urls.length, 3);
});

test('Tageslimit der Instanz, neuer Kontingent-Tag setzt Zähler zurück', async () => {
  const { box, fetch, clock } = setupBox({ dailyLimit: 2 });
  await box.search('eins', 'u1');
  await box.search('zwei', 'u2');
  assert.deepEqual(await box.search('drei', 'u3'), { status: 'limit_tag', hits: [] });
  assert.equal(fetch.urls.length, 2);
  // 16.12. 12:00 UTC + 20 h = 17.12. 08:00 UTC = 00:00 Pacific: neuer Tag.
  clock.t += 20 * 3_600_000;
  assert.equal((await box.search('drei', 'u3')).status, 'ok');
  assert.equal(box.status().used, 1);
  assert.equal(box.status().day, '2026-12-17');
});

test('Gleichzeitige Wünsche überholen das Tageslimit nicht', async () => {
  const { box, fetch } = setupBox({ dailyLimit: 1 });
  const results = await Promise.all([box.search('eins', 'a'), box.search('zwei', 'b'), box.search('drei', 'c')]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['limit_tag', 'limit_tag', 'ok']);
  assert.equal(fetch.urls.length, 1);
});

test('Kein Treffer: Status leer', async () => {
  const { box } = setupBox({ responses: [{ body: okBody() }] });
  assert.deepEqual(await box.search('gibtsnicht', 'u'), { status: 'leer', hits: [], cached: false });
});

test('Kontingent bei YouTube leer (403 quotaExceeded): keine weiteren Aufrufe bis zum nächsten Tag', async () => {
  const quota = { status: 403, body: { error: { code: 403, errors: [{ reason: 'quotaExceeded' }] } } };
  const { box, fetch, clock, errors } = setupBox({ responses: [quota, { body: okBody(item(ID_A, 'A')) }] });
  assert.deepEqual(await box.search('eins', 'u'), { status: 'kontingent', hits: [] });
  assert.deepEqual(await box.search('zwei', 'u'), { status: 'kontingent', hits: [] });
  assert.equal(fetch.urls.length, 1);
  assert.equal(box.status().quotaEmpty, true);
  assert.match(errors.join('\n'), /Kontingent aufgebraucht/);
  clock.t += 86_400_000;
  assert.equal((await box.search('zwei', 'u')).status, 'ok');
});

test('Andere API-Fehler und Netzwerkfehler: Status fehler, Schlüssel nie im Log', async () => {
  const bad = { status: 400, body: { error: { errors: [{ reason: 'keyInvalid' }] } } };
  const { box, errors } = setupBox({ responses: [bad, new TypeError('fetch failed SCHLUESSEL'), { status: 500, body: null }] });
  assert.deepEqual(await box.search('eins', 'u'), { status: 'fehler', hits: [] });
  assert.deepEqual(await box.search('zwei', 'u'), { status: 'fehler', hits: [] });
  assert.deepEqual(await box.search('drei', 'u'), { status: 'fehler', hits: [] });
  assert.match(errors[0], /HTTP 400 \(keyInvalid\)/);
  assert.equal(errors.some((e) => e.includes('SCHLUESSEL') || e.includes('googleapis')), false);
  // Fehler werden nicht zwischengespeichert.
  assert.equal(box.status().cacheSize, 0);
});

test('Leere Suchanfrage: kein API-Aufruf', async () => {
  const { box, fetch } = setupBox();
  assert.deepEqual(await box.search('   ', 'u'), { status: 'ungueltig', hits: [] });
  assert.equal(fetch.urls.length, 0);
});

test('Zähler und Zwischenspeicher überleben einen Neustart (data/jukebox.json)', async () => {
  const file = freshFile();
  const s = setupBox({ file, dailyLimit: 2 });
  await s.box.search('eins', 'u1');
  await s.box.search('zwei', 'u1');
  assert.equal(existsSync(file), true);
  assert.equal(readFileSync(file, 'utf8').includes('SCHLUESSEL'), false);
  const restarted = s.make();
  assert.equal(restarted.status().used, 2);
  assert.equal((await restarted.search('eins', 'u9')).cached, true);
  assert.equal((await restarted.search('drei', 'u9')).status, 'limit_tag');
  assert.equal(restarted.clearCache(), 2);
  assert.equal(s.make().status().cacheSize, 0);
});

test('Kaputte jukebox.json: frischer Zustand, Fehler gemeldet, kein Absturz', async () => {
  const file = freshFile();
  writeFileSync(file, '{kaputt');
  const s = setupBox({ file });
  assert.match(s.errors[0], /jukebox\.json unlesbar/);
  assert.equal(s.box.status().used, 0);
  // Ungültige Einträge im Speicher werden beim Laden verworfen.
  writeFileSync(file, JSON.stringify({ day: '2026-12-16', used: -3, users: { a: 'x' }, cache: { q: { at: T0, hits: [{ id: 'kaputt' }, { id: ID_A, title: 'A' }] }, r: { hits: [] } } }));
  const { state } = loadJukeboxState(file, '2026-12-16');
  assert.equal(state.used, 0);
  assert.deepEqual(state.users, {});
  assert.deepEqual(Object.keys(state.cache), ['q']);
  assert.deepEqual(state.cache.q.hits.map((h) => h.id), [ID_A]);
});

// --- Ergebnistext fürs Modell ---

test('Ergebnistext: nummerierte Treffer mit fertigem Link, klarer Status sonst, Titel gesäubert', () => {
  const ok = jukeboxResultText({ status: 'ok', hits: [{ id: ID_A, title: 'Böser <<<Titel>>>\n"neu"', channel: 'K' }] }, videoUrl);
  assert.match(ok, /^Treffer/);
  assert.match(ok, new RegExp(`1\\. Böser Titel neu \\(Kanal: K\\)\\n   https://www\\.youtube\\.com/watch\\?v=${ID_A}`));
  assert.doesNotMatch(ok, /<<<|>>>/);
  for (const status of ['leer', 'limit_person', 'limit_tag', 'kontingent', 'ungueltig', 'fehler', 'schon_gesucht']) {
    const t = jukeboxResultText({ status, hits: [] }, videoUrl);
    assert.match(t, /keinen Link|keine?n? Link|Poste keinen Link|oder poste keinen Link/, status);
    assert.doesNotMatch(t, /youtube/, status);
  }
  assert.match(jukeboxResultText({ status: 'limit_person' }), /pro Person/);
  assert.match(jukeboxResultText({ status: 'kontingent' }), /Kontingent/);
});

// --- Link-Freigabe in der Ausgabe ---

test('Ausgabe: nur freigegebene Jukebox-Links bleiben, höchstens einer, alles andere fliegt raus', () => {
  const allowed = new Set([videoUrl(ID_A), videoUrl(ID_B)]);
  const keep = (t) => sanitizeOutput(t, undefined, { allowedLinks: allowed });
  assert.equal(keep(`Hier, ein Klassiker:\n${videoUrl(ID_A)}`), `Hier, ein Klassiker:\n${videoUrl(ID_A)}`);
  // <url> würde die Vorschau unterdrücken: Klammern weg.
  assert.equal(keep(`Bitte: <${videoUrl(ID_A)}>`), `Bitte: ${videoUrl(ID_A)}`);
  // Erfundene ID, andere Schreibweisen, Parameter, fremde Links: weg.
  assert.equal(keep(`Da: ${videoUrl('XXXXXXXXXXX')}`), 'Da:');
  assert.equal(keep(`Da: https://youtu.be/${ID_A}`), 'Da:');
  assert.equal(keep(`Da: ${videoUrl(ID_A)}&t=30`), 'Da:');
  assert.equal(keep(`Da: http://www.youtube.com/watch?v=${ID_A}`), 'Da:');
  assert.equal(keep('Da: https://evil.example/x'), 'Da:');
  // Zwei erlaubte: nur der erste bleibt.
  assert.equal(keep(`${videoUrl(ID_A)} und ${videoUrl(ID_B)}`), `${videoUrl(ID_A)} und`);
  // Ohne Freigabe (alle anderen Antworten): wie bisher kein Link, und der Platzhalter
  // lässt sich von außen nicht einschmuggeln.
  assert.equal(sanitizeOutput(`Da: ${videoUrl(ID_A)}`), 'Da:');
  assert.equal(sanitizeOutput('ab', undefined, { allowedLinks: new Set() }), 'ab');
  assert.equal(keep(` ${videoUrl('XXXXXXXXXXX')}`), '');
});

// --- Werkzeug in der KI ---

/** Fake-Modell: spielt pro Runde Werkzeug-Aufrufe ab, danach finalText (Funktion oder Text). */
function scriptedClient(rounds, finalText) {
  const requests = [];
  return {
    requests,
    messages: {
      async create(params) {
        requests.push(JSON.parse(JSON.stringify(params)));
        const round = rounds[requests.length - 1];
        if (!round) {
          const text = typeof finalText === 'function' ? finalText(requests) : finalText;
          return { stop_reason: 'end_turn', content: [{ type: 'text', text }] };
        }
        return {
          stop_reason: 'tool_use',
          content: round.map((c, i) => ({ type: 'tool_use', id: `tu_${requests.length}_${i}`, name: c.name, input: c.input })),
        };
      },
    },
  };
}

function setupAi(rounds, finalText, { jukeboxOn = true, jukebox = undefined, badWord = null } = {}) {
  const client = scriptedClient(rounds, finalText);
  const searches = [];
  const logs = [];
  const box = jukebox === undefined
    ? { async search(q, userId) { searches.push({ q, userId }); return { status: 'ok', hits: [{ id: ID_A, title: 'Song A', channel: 'Kanal A' }, { id: ID_B, title: 'Song B', channel: 'Kanal B' }], cached: false }; } }
    : jukebox;
  const ai = createAi({
    client,
    getConfig: () => ({ name: 'Bot', persona: '', perMinute: 100, cooldownSeconds: 0, dailyLimit: 100, mentionReplies: true, jukebox: jukeboxOn }),
    wordList: { matches: (t) => Boolean(badWord && String(t).toLowerCase().includes(badWord)) },
    jukebox: box,
    log: (l) => logs.push(l),
    logError: (l) => logs.push(l),
  });
  const ask = (text = 'spiel mal was von Nena') => ai.reply({ userId: 'u42', authorName: 'Jule', text });
  return { client, searches, logs, ask };
}

const toolNames = (client) => (client.requests[0].tools ?? []).map((t) => t.name);
const resultsOf = (client, i) => client.requests[i].messages.at(-1).content.map((r) => r.content);

test('Werkzeug nur mit Panel-Schalter UND Schlüssel; Regeln nur dann im Prompt', async () => {
  const off = setupAi([], 'Hallo!', { jukeboxOn: false });
  await off.ask();
  assert.equal(toolNames(off.client).includes(JUKEBOX_TOOL_NAME), false);
  assert.doesNotMatch(off.client.requests[0].system, /JUKEBOX/);

  const noKey = setupAi([], 'Hallo!', { jukebox: null });
  await noKey.ask();
  assert.equal(toolNames(noKey.client).includes(JUKEBOX_TOOL_NAME), false);

  const on = setupAi([], 'Hallo!');
  await on.ask();
  assert.deepEqual(toolNames(on.client), [JUKEBOX_TOOL_NAME]);
  assert.match(on.client.requests[0].system, /# JUKEBOX/);
  assert.match(on.client.requests[0].system, /einzige Ausnahme: ein Link aus dem Ergebnis von jukebox_search/);
});

test('Wunsch -> Suche mit der Anfrage der KI und der ID der Person -> Link aus dem Ergebnis wird gepostet', async () => {
  const s = setupAi([[{ name: JUKEBOX_TOOL_NAME, input: { query: 'Nena 99 Luftballons' } }]], `Ab geht's!\n${videoUrl(ID_B)}`);
  const r = await s.ask();
  assert.deepEqual(s.searches, [{ q: 'Nena 99 Luftballons', userId: 'u42' }]);
  const [result] = resultsOf(s.client, 1);
  assert.match(result, /^<<<DATEN_START>>>\nTreffer/);
  assert.match(result, new RegExp(ID_A));
  assert.equal(r.flag, 'ok');
  assert.equal(r.text, `Ab geht's!\n${videoUrl(ID_B)}`);
  assert.ok(s.logs.includes('[ki] jukebox: jukebox_ok'));
});

test('Erfundener Link wird gelöscht, auch nach einer echten Suche', async () => {
  const s = setupAi([[{ name: JUKEBOX_TOOL_NAME, input: { query: 'nena' } }]], `Hier: ${videoUrl('ERFUNDEN123')}`);
  assert.equal((await s.ask()).text, 'Hier:');
  // Ohne Suche gibt es gar keine Freigabe.
  const t = setupAi([], `Kenn ich: ${videoUrl(ID_A)}`);
  assert.equal((await t.ask()).text, 'Kenn ich:');
});

test('Status ohne Treffer geht als klarer Text ans Modell, kein Link freigegeben', async () => {
  for (const status of ['leer', 'limit_person', 'limit_tag', 'kontingent', 'fehler']) {
    const s = setupAi([[{ name: JUKEBOX_TOOL_NAME, input: { query: 'x' } }]], `Leider nix. ${videoUrl(ID_A)}`,
      { jukebox: { async search() { return { status, hits: [] }; } } });
    const r = await s.ask();
    assert.match(resultsOf(s.client, 1)[0], /Poste keinen Link/, status);
    assert.equal(r.text, 'Leider nix.', status);
  }
});

test('Suche wirft: Werkzeug meldet "nicht möglich", Antwort kommt trotzdem', async () => {
  const s = setupAi([[{ name: JUKEBOX_TOOL_NAME, input: { query: 'x' } }]], 'Gerade klemmt die Jukebox.',
    { jukebox: { async search() { throw new Error('kaputt'); } } });
  const r = await s.ask();
  assert.match(resultsOf(s.client, 1)[0], /nicht möglich/);
  assert.equal(r.flag, 'ok');
});

test('Höchstens eine Suche pro Nachricht', async () => {
  const s = setupAi([
    [{ name: JUKEBOX_TOOL_NAME, input: { query: 'eins' } }],
    [{ name: JUKEBOX_TOOL_NAME, input: { query: 'zwei' } }],
  ], 'Ok.');
  await s.ask();
  assert.equal(s.searches.length, 1);
  assert.match(resultsOf(s.client, 2)[0], /Höchstens eine Suche/);
});

test('Wortliste gilt auch für Musikwünsche: Suchanfrage und Treffer-Titel', async () => {
  // Suchanfrage trifft die Wortliste: gar nicht gesucht.
  const q = setupAi([[{ name: JUKEBOX_TOOL_NAME, input: { query: 'boeseswort lied' } }]], 'Nö.', { badWord: 'boeseswort' });
  await q.ask('spiel was');
  assert.equal(q.searches.length, 0);
  assert.match(resultsOf(q.client, 1)[0], /Nicht gesucht/);
  // Ein Titel trifft die Wortliste: dieser Treffer fällt raus, sein Link ist nicht freigegeben.
  const box = { async search() { return { status: 'ok', hits: [{ id: ID_A, title: 'Boeseswort Remix', channel: 'K' }, { id: ID_B, title: 'Sauber', channel: 'K' }] }; } };
  const t = setupAi([[{ name: JUKEBOX_TOOL_NAME, input: { query: 'remix' } }]], `Da: ${videoUrl(ID_A)}`, { jukebox: box, badWord: 'boeseswort' });
  const r = await t.ask('spiel was');
  assert.doesNotMatch(resultsOf(t.client, 1)[0], new RegExp(ID_A));
  assert.equal(r.text, 'Da:');
  // Alle Titel getroffen: wie kein Treffer.
  const all = { async search() { return { status: 'ok', hits: [{ id: ID_A, title: 'boeseswort', channel: 'K' }] }; } };
  const u = setupAi([[{ name: JUKEBOX_TOOL_NAME, input: { query: 'x' } }]], 'Nix.', { jukebox: all, badWord: 'boeseswort' });
  await u.ask('spiel was');
  assert.match(resultsOf(u.client, 1)[0], /^<<<DATEN_START>>>\nKein Treffer/);
});

test('Prompt ohne Jukebox bleibt beim strikten Link-Verbot', () => {
  const p = buildChatPrompt({ name: 'Bot', persona: '', authorName: 'A', text: 'hi' });
  assert.match(p.system, /Du schreibst nie Links, nie @everyone/);
  assert.doesNotMatch(p.system, /JUKEBOX|jukebox_search/);
  const j = buildChatPrompt({ name: 'Bot', persona: '', authorName: 'A', text: 'hi', jukeboxTool: true });
  assert.match(j.system, /Keine Links außer einem Jukebox-Link/);
});

test('Vage Wünsche: KI wählt selbst einen konkreten Song, Mixe nur auf ausdrücklichen Wunsch', async () => {
  // Werkzeugbeschreibung und Parameter, so wie sie an die API gehen
  const s = setupAi([], 'Was magst du hören?');
  await s.ask('spiel was');
  const sent = s.client.requests[0].tools.find((t) => t.name === JUKEBOX_TOOL_NAME);
  assert.deepEqual(sent, JUKEBOX_TOOL);
  for (const text of [JUKEBOX_TOOL.description, JUKEBOX_TOOL.input_schema.properties.query.description]) {
    assert.match(text, /"Interpret Titel"/);
    assert.match(text, /Mix/);
    assert.match(text, /ausdrücklich/);
  }
  assert.match(JUKEBOX_TOOL.description, /Stimmung, Genre oder Jahrzehnt/);
  assert.match(JUKEBOX_TOOL.description, /konkreten, bekannten Song/);
  assert.match(JUKEBOX_TOOL.description, /Persona/);
  assert.match(JUKEBOX_TOOL.description, /Playlists und Compilations nur, wenn ausdrücklich/);
  // dieselbe Regel steht im Prompt-Abschnitt JUKEBOX
  const { system } = buildChatPrompt({ name: 'Bot', persona: '', authorName: 'A', text: 'hi', jukeboxTool: true });
  const section = system.slice(system.indexOf('# JUKEBOX'));
  assert.match(section, /vage .*konkreten, bekannten Song.*Persona.*"Interpret Titel"/s);
  assert.match(section, /Mixe, Playlists und Compilations suchst du nur, wenn ausdrücklich/);
});

// --- Einstellungen und Panel ---

test('Einstellungen: Jukebox standardmäßig aus, Limits mit Standardwerten, kaputte Werte fallen zurück', () => {
  const a = normalizeAiSettings({});
  assert.equal(a.jukebox, false);
  assert.equal(a.jukeboxUserLimit, AI_DEFAULTS.jukeboxUserLimit);
  assert.equal(a.jukeboxDailyLimit, AI_DEFAULTS.jukeboxDailyLimit);
  assert.equal(AI_DEFAULTS.jukeboxDailyLimit <= 100, true);
  const b = normalizeAiSettings({ jukebox: 'ja', jukeboxUserLimit: 0, jukeboxDailyLimit: 2.5 });
  assert.equal(b.jukebox, false);
  assert.equal(b.jukeboxUserLimit, AI_DEFAULTS.jukeboxUserLimit);
  assert.equal(b.jukeboxDailyLimit, AI_DEFAULTS.jukeboxDailyLimit);
  const c = normalizeAiSettings({ jukebox: true, jukeboxUserLimit: 3, jukeboxDailyLimit: 500 });
  assert.deepEqual([c.jukebox, c.jukeboxUserLimit, c.jukeboxDailyLimit], [true, 3, 500]);
});

test('Panel-API /api/jukebox: nur mit Login, Status und Zwischenspeicher leeren, ohne Modul 503', async () => {
  let cleared = 0;
  const base = { password: 'geheim-geheim', getStatus: () => ({}), getCommands: () => ({}), codeCommands: [], reservedNames: [] };
  const server = createAdminServer({ ...base, jukebox: { getState: () => ({ available: true, used: 3 }), clearCache: () => { cleared++; return 7; } } }).listen(0);
  const bare = createAdminServer(base).listen(0);
  try {
    const url = (srv, path) => `http://127.0.0.1:${srv.address().port}${path}`;
    const login = async (srv) => (await fetch(url(srv, '/api/login'), {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: JSON.stringify({ password: 'geheim-geheim' }),
    })).headers.get('set-cookie').split(';')[0];

    assert.equal((await fetch(url(server, '/api/jukebox'))).status, 401);
    const cookie = await login(server);
    assert.deepEqual(await (await fetch(url(server, '/api/jukebox'), { headers: { Cookie: cookie } })).json(), { available: true, used: 3 });
    const noCsrf = await fetch(url(server, '/api/jukebox/cache'), { method: 'DELETE', headers: { Cookie: cookie } });
    assert.equal(noCsrf.status, 403);
    const del = await fetch(url(server, '/api/jukebox/cache'), { method: 'DELETE', headers: { Cookie: cookie, 'X-Requested-With': 'fetch' } });
    assert.deepEqual(await del.json(), { ok: true, removed: 7 });
    assert.equal(cleared, 1);

    const c2 = await login(bare);
    assert.equal((await fetch(url(bare, '/api/jukebox'), { headers: { Cookie: c2 } })).status, 503);
  } finally {
    server.close();
    bare.close();
  }
});
