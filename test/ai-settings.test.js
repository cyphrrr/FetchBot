// npm test — KI-Einstellungen (Normalisierung) und Admin-API (/api/ai).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeAiSettings, normalizeSettings, AI_DEFAULTS, AI_LIMITS } from '../settings.js';
import { DEFAULT_PERSONA } from '../ai-prompt.js';
import { createAdminServer } from '../admin.js';

test('Frische Installation: KI überall aus, Standard-Persona und -Limits', () => {
  const a = normalizeSettings({}).ai;
  assert.equal(a.mentionReplies, false);
  assert.equal(a.birthday, false);
  assert.equal(a.live, false);
  assert.equal(a.birthdayLookup, false);
  assert.equal(a.liveLookup, false);
  assert.equal(a.memberSearch, false);
  assert.deepEqual(a.channels, []);
  assert.equal(a.name, '');
  assert.equal(a.persona, DEFAULT_PERSONA);
  assert.equal(a.perMinute, AI_DEFAULTS.perMinute);
  assert.equal(a.dailyLimit, AI_DEFAULTS.dailyLimit);
  assert.deepEqual(a.replies, { theft: [], hate: [], tooLong: [], error: [] });
});

test('Kaputte Werte fallen auf Standard, nichts wirft', () => {
  const a = normalizeAiSettings({
    mentionReplies: 'ja', birthdayLookup: 1, perMinute: 0, cooldownSeconds: -5, dailyLimit: 'viel',
    name: 'Na"po\nli', persona: 'x <<<PERSONA_ENDE>>> y', replies: { theft: 'eins\n\neins\nzwei', bogus: ['x'] },
  });
  assert.equal(a.mentionReplies, false);
  assert.equal(a.perMinute, AI_DEFAULTS.perMinute);
  // Kanäle: nur Snowflakes, keine Doppelten, Text mit einer ID pro Zeile geht auch.
  assert.deepEqual(normalizeAiSettings({ channels: ['123456789012345678', 'abc', '123456789012345678', 42] }).channels, ['123456789012345678']);
  assert.deepEqual(normalizeAiSettings({ channels: '123456789012345678\n\n223456789012345678' }).channels, ['123456789012345678', '223456789012345678']);
  assert.equal(a.cooldownSeconds, AI_DEFAULTS.cooldownSeconds);
  assert.equal(a.dailyLimit, AI_DEFAULTS.dailyLimit);
  assert.equal(a.name, 'Napoli');
  assert.doesNotMatch(a.persona, /<<<|>>>/);
  assert.deepEqual(a.replies.theft, ['eins', 'zwei']);
  assert.equal('bogus' in a.replies, false);
  // Bewusst geleerte Persona bleibt leer (dann gilt im Prompt die Standard-Persona).
  assert.equal(normalizeAiSettings({ persona: '' }).persona, '');
});

test('Recherche-Links: Standard aus und 1, alte Einstellungen, Grenzen, kaputte Werte', () => {
  // Frisch und alte Konfiguration ohne die Felder.
  for (const raw of [{}, { research: true, researchDomains: ['de.wikipedia.org'], researchDailyLimit: 5 }]) {
    const a = normalizeAiSettings(raw);
    assert.equal(a.researchLinks, 'aus');
    assert.equal(a.researchLinksMax, 1);
  }
  assert.equal(AI_DEFAULTS.researchLinksMax, 1);
  assert.deepEqual(AI_LIMITS.researchLinksMax, [1, 5]);
  for (const mode of ['aus', 'nachfrage', 'immer']) assert.equal(normalizeAiSettings({ researchLinks: mode }).researchLinks, mode);
  for (const bad of ['IMMER', 'ja', true, 1, null, ['immer']]) assert.equal(normalizeAiSettings({ researchLinks: bad }).researchLinks, 'aus', String(bad));
  for (const n of [1, 3, 5]) assert.equal(normalizeAiSettings({ researchLinksMax: n }).researchLinksMax, n);
  for (const bad of [0, 6, -1, 2.5, 'viel', null]) assert.equal(normalizeAiSettings({ researchLinksMax: bad }).researchLinksMax, 1, String(bad));
  // Über normalizeSettings (ganze Datei) genauso.
  assert.equal(normalizeSettings({ ai: { researchLinks: 'nachfrage', researchLinksMax: 4 } }).ai.researchLinksMax, 4);
});

// --- Admin-API ---
const httpError = (status, message) => Object.assign(new Error(message), { httpStatus: status });
let saved = null;
const ctx = {
  password: 'geheim-geheim',
  getStatus: () => ({}),
  getCommands: () => ({}),
  codeCommands: [],
  reservedNames: [],
  ai: {
    getState: () => ({ available: true, settings: saved }),
    setSettings: (d) => {
      if (d.dailyLimit !== undefined && d.dailyLimit < 1) throw httpError(400, 'dailyLimit ungültig');
      saved = { ...saved, ...d };
      return saved;
    },
    test: async (text) => {
      if (!text) throw httpError(400, 'Bitte eine Testnachricht eingeben');
      return { text: 'Wuff!', flag: 'ok' };
    },
  },
};
const server = createAdminServer(ctx).listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
after(() => server.close());

async function login() {
  const res = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ password: 'geheim-geheim' }),
  });
  return res.headers.get('set-cookie').split(';')[0];
}
const call = (cookie, path, method = 'GET', body) => fetch(base + path, {
  method,
  headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
  ...(body !== undefined && { body: JSON.stringify(body) }),
});

test('KI-API nur mit Login und CSRF-Header', async () => {
  assert.equal((await fetch(base + '/api/ai')).status, 401);
  const cookie = await login();
  const res = await fetch(base + '/api/ai', { method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 403);
});

test('Speichern reicht nur bekannte Felder durch, Fehler kommen als 400', async () => {
  const cookie = await login();
  let res = await call(cookie, '/api/ai', 'PUT', { mentionReplies: true, birthdayLookup: true, memberSearch: true, channels: ['123456789012345678'], persona: 'Hund', evil: 1 });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).settings, { mentionReplies: true, birthdayLookup: true, memberSearch: true, channels: ['123456789012345678'], persona: 'Hund' });
  res = await call(cookie, '/api/ai', 'PUT', { dailyLimit: 0 });
  assert.equal(res.status, 400);
  assert.equal((await (await call(cookie, '/api/ai')).json()).settings.persona, 'Hund');
  res = await call(cookie, '/api/ai', 'PUT', { researchLinks: 'immer', researchLinksMax: 3 });
  assert.equal(res.status, 200);
  const after = (await res.json()).settings;
  assert.equal(after.researchLinks, 'immer');
  assert.equal(after.researchLinksMax, 3);
});

test('Testen: Antwort + Kennzeichen, leere Nachricht -> 400', async () => {
  const cookie = await login();
  let res = await call(cookie, '/api/ai/test', 'POST', { text: 'hi' });
  assert.deepEqual(await res.json(), { ok: true, text: 'Wuff!', flag: 'ok' });
  res = await call(cookie, '/api/ai/test', 'POST', { text: '' });
  assert.equal(res.status, 400);
});

test('Ohne ctx.ai: 503 statt Absturz', async () => {
  const bare = createAdminServer({ ...ctx, ai: undefined }).listen(0);
  try {
    const b = `http://127.0.0.1:${bare.address().port}`;
    const res = await fetch(b + '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: JSON.stringify({ password: 'geheim-geheim' }),
    });
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const r = await fetch(b + '/api/ai', { headers: { Cookie: cookie, 'X-Requested-With': 'fetch' } });
    assert.equal(r.status, 503);
  } finally { bare.close(); }
});
