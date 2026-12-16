// npm test — Zugangsdaten: Rangfolge .env vs. Panel, Prüfregeln, Speichern, Maske, Prüf-Buttons.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resolveConfig, parseSecretValue, loadSecrets, saveSecrets, describeSecrets, maskSecret, SECRET_FIELDS, SECRET_KEYS,
} from '../secrets.js';
import { checkSecret, CHECKABLE_KEYS } from '../secrets-check.js';

const TOKEN = 'fake-bot-token-fuer-tests-0123456789'; // bewusst kein echtes Token-Format (Secret-Scanning)

test('Rangfolge: nicht leere .env gewinnt, leere .env lässt das Panel durch', () => {
  const { values, sources } = resolveConfig(
    { DISCORD_BOT_TOKEN: 'env-token', DISCORD_GUILD_ID: '', TWITCH_LOGIN: '   ' },
    { DISCORD_BOT_TOKEN: 'panel-token', DISCORD_GUILD_ID: '123456789012345678', TWITCH_LOGIN: 'kanal' },
  );
  assert.equal(values.DISCORD_BOT_TOKEN, 'env-token');
  assert.equal(sources.DISCORD_BOT_TOKEN, 'env');
  assert.equal(values.DISCORD_GUILD_ID, '123456789012345678');
  assert.equal(sources.DISCORD_GUILD_ID, 'panel');
  assert.equal(values.TWITCH_LOGIN, 'kanal'); // nur Leerzeichen zählt als leer
  assert.equal(values.ANTHROPIC_API_KEY, '');
  assert.equal(sources.ANTHROPIC_API_KEY, 'none');
  // Jeder Key ist immer da, damit index.js ohne Defaults destrukturieren kann.
  assert.deepEqual(Object.keys(values).sort(), [...SECRET_KEYS].sort());
});

test('Prüfregeln: leer = löschen, ungültig wirft, Normalisierung', () => {
  assert.equal(parseSecretValue('DISCORD_BOT_TOKEN', ''), '');
  assert.equal(parseSecretValue('DISCORD_BOT_TOKEN', null), '');
  assert.equal(parseSecretValue('DISCORD_BOT_TOKEN', `  Bot ${TOKEN} `), TOKEN);
  assert.throws(() => parseSecretValue('DISCORD_BOT_TOKEN', 'mit leerzeichen drin'), /Leerzeichen/);
  assert.throws(() => parseSecretValue('DISCORD_BOT_TOKEN', 'x'.repeat(501)), /500/);
  assert.equal(parseSecretValue('DISCORD_GUILD_ID', '123456789012345678'), '123456789012345678');
  assert.throws(() => parseSecretValue('DISCORD_GUILD_ID', '12345abc'), /nur Ziffern/);
  assert.equal(parseSecretValue('TWITCH_LOGIN', 'https://www.twitch.tv/MeinKanal'), 'meinkanal');
  assert.equal(parseSecretValue('TWITCH_REDIRECT_URI', 'https://bot.example.de/twitch/callback'), 'https://bot.example.de/twitch/callback');
  assert.throws(() => parseSecretValue('TWITCH_REDIRECT_URI', 'https://bot.example.de/'), /eigenen Pfad/);
  assert.throws(() => parseSecretValue('TWITCH_REDIRECT_URI', 'https://bot.example.de/api/x'), /eigenen Pfad/);
  assert.throws(() => parseSecretValue('TWITCH_REDIRECT_URI', 'ftp://x/cb'), /http/);
  assert.throws(() => parseSecretValue('ADMIN_PASSWORD', 'egal'), /Unbekanntes Feld/);
});

test('Speichern/Laden: nur bekannte Keys, Rechte 0600, kaputte Datei = leer + Fehler', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fetchbot-secrets-'));
  try {
    const file = join(dir, 'secrets.json');
    assert.deepEqual(loadSecrets(file), { values: {}, error: null });

    const saved = saveSecrets(file, { DISCORD_BOT_TOKEN: TOKEN, ADMIN_PASSWORD: 'nein', DISCORD_GUILD_ID: '', EVIL: 'x' });
    assert.deepEqual(saved, { DISCORD_BOT_TOKEN: TOKEN });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { DISCORD_BOT_TOKEN: TOKEN });
    assert.deepEqual(loadSecrets(file).values, { DISCORD_BOT_TOKEN: TOKEN });
    if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);

    writeFileSync(file, '{kaputt');
    const broken = loadSecrets(file);
    assert.deepEqual(broken.values, {});
    assert.match(broken.error, /secrets\.json unlesbar/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Panel-Zustand: Secrets nie im Klartext, IDs sichtbar, Neustart-Hinweis', () => {
  const env = { ANTHROPIC_API_KEY: 'sk-ant-aus-der-env-1234567890' };
  const applied = resolveConfig(env, { DISCORD_BOT_TOKEN: TOKEN }).values;
  const stored = { DISCORD_BOT_TOKEN: TOKEN, DISCORD_GUILD_ID: '123456789012345678' };
  const fields = describeSecrets(env, stored, applied);
  const by = Object.fromEntries(fields.map((f) => [f.key, f]));

  assert.equal(fields.length, SECRET_FIELDS.length);
  assert.ok(!JSON.stringify(fields).includes(TOKEN), 'Token darf nicht im Panel-Zustand stehen');
  assert.ok(!JSON.stringify(fields).includes(env.ANTHROPIC_API_KEY), 'Env-Key darf nicht im Panel-Zustand stehen');

  assert.equal(by.DISCORD_BOT_TOKEN.value, null);
  assert.equal(by.DISCORD_BOT_TOKEN.preview, `••••${TOKEN.slice(-4)}`);
  assert.equal(by.DISCORD_BOT_TOKEN.source, 'panel');
  assert.equal(by.DISCORD_BOT_TOKEN.pending, false);

  assert.equal(by.DISCORD_GUILD_ID.value, '123456789012345678');
  assert.equal(by.DISCORD_GUILD_ID.pending, true); // gespeichert, beim Start noch nicht da

  assert.equal(by.ANTHROPIC_API_KEY.source, 'env');
  assert.equal(by.ANTHROPIC_API_KEY.pending, false);
  assert.equal(by.TWITCH_LOGIN.source, 'none');
});

test('Maske: kurze Werte ganz verdeckt', () => {
  assert.equal(maskSecret(''), '');
  assert.equal(maskSecret('kurz-1234'), '••••');
  assert.equal(maskSecret('abcdefghijklmnop'), '••••mnop');
});

test('Jedes Feld mit Testen-Button hat eine Prüfung und umgekehrt', () => {
  assert.deepEqual(SECRET_FIELDS.filter((f) => f.test).map((f) => f.key).sort(), [...CHECKABLE_KEYS].sort());
});

/** Fake-fetch: merkt sich Aufrufe, antwortet nach URL. */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    for (const [prefix, [status, body]] of Object.entries(routes)) {
      if (String(url).startsWith(prefix)) return new Response(JSON.stringify(body), { status });
    }
    throw new Error('offline');
  };
  return { fn, calls };
}

test('Prüfung Discord-Token: Erfolg, Ablehnung, Token nie in der URL', async () => {
  const ok = fakeFetch({ 'https://discord.com/api/v10/users/@me': [200, { username: 'testbot' }] });
  const msg = await checkSecret('DISCORD_BOT_TOKEN', () => TOKEN, { fetch: ok.fn });
  assert.match(msg, /testbot/);
  assert.equal(ok.calls[0].init.headers.Authorization, `Bot ${TOKEN}`);
  assert.ok(!ok.calls[0].url.includes(TOKEN));

  const bad = fakeFetch({ 'https://discord.com/': [401, { message: '401: Unauthorized' }] });
  await assert.rejects(checkSecret('DISCORD_BOT_TOKEN', () => TOKEN, { fetch: bad.fn }), (err) => err.httpStatus === 400 && /lehnt den Token ab/.test(err.message));

  await assert.rejects(checkSecret('DISCORD_BOT_TOKEN', () => '', { fetch: ok.fn }), /fehlt noch: Bot-Token/);
  const offline = fakeFetch({});
  await assert.rejects(checkSecret('DISCORD_BOT_TOKEN', () => TOKEN, { fetch: offline.fn }), (err) => err.httpStatus === 502);
});

test('Prüfung Server-ID nutzt den Token, Twitch prüft Client-ID + Secret gemeinsam', async () => {
  const values = { DISCORD_BOT_TOKEN: TOKEN, DISCORD_GUILD_ID: '123456789012345678', TWITCH_CLIENT_ID: 'cid12345', TWITCH_CLIENT_SECRET: 'secret12345', TWITCH_LOGIN: 'kanal' };
  const get = (k) => values[k] ?? '';

  const guild = fakeFetch({ 'https://discord.com/api/v10/guilds/': [404, {}] });
  await assert.rejects(checkSecret('DISCORD_GUILD_ID', get, { fetch: guild.fn }), /nicht auf diesem Server/);

  const tw = fakeFetch({
    'https://id.twitch.tv/oauth2/token': [200, { access_token: 'apptoken' }],
    'https://api.twitch.tv/helix/users': [200, { data: [{ display_name: 'Kanal' }] }],
  });
  assert.match(await checkSecret('TWITCH_CLIENT_SECRET', get, { fetch: tw.fn }), /passen zusammen/);
  const body = String(tw.calls[0].init.body);
  assert.match(body, /client_id=cid12345/);
  assert.match(body, /client_secret=secret12345/);
  assert.match(await checkSecret('TWITCH_LOGIN', get, { fetch: tw.fn }), /Kanal/);

  const twBad = fakeFetch({ 'https://id.twitch.tv/': [403, { message: 'invalid client secret' }] });
  await assert.rejects(checkSecret('TWITCH_CLIENT_ID', get, { fetch: twBad.fn }), /invalid client secret/);

  await assert.rejects(checkSecret('NOTIFY_TOKEN', get, { fetch: tw.fn }), (err) => err.httpStatus === 404);
});

test('Prüfung Claude- und YouTube-Key: Key nur im Header', async () => {
  const f = fakeFetch({
    'https://api.anthropic.com/v1/models': [200, { data: [] }],
    'https://www.googleapis.com/youtube/v3/': [200, { items: [] }],
  });
  await checkSecret('ANTHROPIC_API_KEY', () => 'sk-ant-test-123456', { fetch: f.fn });
  assert.equal(f.calls[0].init.headers['x-api-key'], 'sk-ant-test-123456');
  await checkSecret('YOUTUBE_API_KEY', () => 'yt-key-123456', { fetch: f.fn });
  assert.equal(f.calls[1].init.headers['X-goog-api-key'], 'yt-key-123456');
  assert.ok(f.calls.every((c) => !c.url.includes('123456')));
});
