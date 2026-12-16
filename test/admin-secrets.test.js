// npm test — Admin-Panel: Zugangsdaten-API (/api/secrets).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createAdminServer } from '../admin.js';

const calls = { set: [], test: [], restart: 0 };
const state = { fields: [{ key: 'DISCORD_BOT_TOKEN', secret: true, value: null, preview: '••••abcd', source: 'panel' }], restartPending: false };
const base0 = { password: 'geheim-geheim', getStatus: () => ({}), getCommands: () => ({}), codeCommands: [], reservedNames: [] };
const ctx = {
  ...base0,
  secrets: {
    getState: () => state,
    set: (values) => {
      if (values.DISCORD_GUILD_ID === 'abc') throw Object.assign(new Error('Server-ID: nur Ziffern'), { httpStatus: 400 });
      if ('ANTHROPIC_API_KEY' in values) throw Object.assign(new Error('ANTHROPIC_API_KEY ist über die .env gesetzt'), { httpStatus: 409 });
      calls.set.push(values);
      return { ...state, restartPending: true };
    },
    test: async (key, value) => {
      calls.test.push([key, value]);
      if (key === 'NOTIFY_TOKEN') throw Object.assign(new Error('Für dieses Feld gibt es keine Prüfung'), { httpStatus: 404 });
      return { message: 'Gültig' };
    },
    restart: () => { calls.restart += 1; },
  },
};

const server = createAdminServer(ctx).listen(0);
const without = createAdminServer(base0).listen(0);
const url = (srv, path) => `http://127.0.0.1:${srv.address().port}${path}`;
after(() => { server.close(); without.close(); });

async function login(srv) {
  const res = await fetch(url(srv, '/api/login'), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ password: 'geheim-geheim' }),
  });
  return res.headers.get('set-cookie').split(';')[0];
}

test('Zugangsdaten nur mit Login, auch der Neustart', async () => {
  assert.equal((await fetch(url(server, '/api/secrets'))).status, 401);
  const r = await fetch(url(server, '/api/secrets/restart'), { method: 'POST', headers: { 'X-Requested-With': 'fetch' } });
  assert.equal(r.status, 401);
  assert.equal(calls.restart, 0);
});

test('Zugangsdaten: lesen, speichern, Fehler als 400/409, CSRF-Header Pflicht', async () => {
  const cookie = await login(server);
  const h = { Cookie: cookie, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' };

  const got = await (await fetch(url(server, '/api/secrets'), { headers: { Cookie: cookie } })).json();
  assert.equal(got.fields[0].preview, '••••abcd');

  const noCsrf = await fetch(url(server, '/api/secrets'), { method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{"values":{}}' });
  assert.equal(noCsrf.status, 403);

  const put = await fetch(url(server, '/api/secrets'), { method: 'PUT', headers: h, body: JSON.stringify({ values: { DISCORD_GUILD_ID: '123456789012345678', DISCORD_BOT_TOKEN: null } }) });
  assert.equal(put.status, 200);
  assert.equal((await put.json()).restartPending, true);
  assert.deepEqual(calls.set.at(-1), { DISCORD_GUILD_ID: '123456789012345678', DISCORD_BOT_TOKEN: null });

  const bad = await fetch(url(server, '/api/secrets'), { method: 'PUT', headers: h, body: JSON.stringify({ values: { DISCORD_GUILD_ID: 'abc' } }) });
  assert.equal(bad.status, 400);
  const locked = await fetch(url(server, '/api/secrets'), { method: 'PUT', headers: h, body: JSON.stringify({ values: { ANTHROPIC_API_KEY: 'x' } }) });
  assert.equal(locked.status, 409);
  const noValues = await fetch(url(server, '/api/secrets'), { method: 'PUT', headers: h, body: JSON.stringify({ DISCORD_GUILD_ID: '1' }) });
  assert.equal(noValues.status, 400);
  const notText = await fetch(url(server, '/api/secrets'), { method: 'PUT', headers: h, body: JSON.stringify({ values: { DISCORD_GUILD_ID: 123 } }) });
  assert.equal(notText.status, 400);
});

test('Zugangsdaten: Testen und Neustart', async () => {
  const cookie = await login(server);
  const h = { Cookie: cookie, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' };

  const ok = await fetch(url(server, '/api/secrets/test/DISCORD_BOT_TOKEN'), { method: 'POST', headers: h, body: JSON.stringify({ value: 'abc' }) });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).message, 'Gültig');
  assert.deepEqual(calls.test.at(-1), ['DISCORD_BOT_TOKEN', 'abc']);

  const none = await fetch(url(server, '/api/secrets/test/NOTIFY_TOKEN'), { method: 'POST', headers: h, body: '{}' });
  assert.equal(none.status, 404);
  assert.deepEqual(calls.test.at(-1), ['NOTIFY_TOKEN', '']);

  const restart = await fetch(url(server, '/api/secrets/restart'), { method: 'POST', headers: h });
  assert.equal(restart.status, 200);
  assert.equal(calls.restart, 1);
});

test('Zugangsdaten ohne Modul: 503', async () => {
  const cookie = await login(without);
  assert.equal((await fetch(url(without, '/api/secrets'), { headers: { Cookie: cookie } })).status, 503);
});
