// npm test — Admin-Panel: Clip-Feed-API.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createAdminServer } from '../admin.js';

let received = null;
const base0 = { password: 'geheim-geheim', getStatus: () => ({}), getCommands: () => ({}), codeCommands: [], reservedNames: [] };
const ctx = {
  ...base0,
  clips: {
    getState: () => ({ available: true, settings: { enabled: false }, runtime: { state: 'aus' } }),
    setSettings: (d) => {
      if (d.template === 'kaputt') throw Object.assign(new Error('Vorlage: {url} fehlt'), { httpStatus: 400 });
      received = d;
      return { enabled: true, ...d };
    },
  },
};

const server = createAdminServer(ctx).listen(0);
const withoutClips = createAdminServer(base0).listen(0);
const url = (srv, path) => `http://127.0.0.1:${srv.address().port}${path}`;
after(() => { server.close(); withoutClips.close(); });

async function login(srv) {
  const res = await fetch(url(srv, '/api/login'), {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify({ password: 'geheim-geheim' }),
  });
  return res.headers.get('set-cookie').split(';')[0];
}

test('Clip-API nur mit Login', async () => {
  assert.equal((await fetch(url(server, '/api/clips'))).status, 401);
});

test('Clip-API: lesen und speichern, nur bekannte Felder, Fehler als 400', async () => {
  const cookie = await login(server);
  const h = { Cookie: cookie, 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' };

  const state = await (await fetch(url(server, '/api/clips'), { headers: { Cookie: cookie } })).json();
  assert.equal(state.runtime.state, 'aus');

  const noCsrf = await fetch(url(server, '/api/clips'), { method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(noCsrf.status, 403);

  const body = { enabled: true, login: 'kanal', channelId: '123456789012345678', delayMinutes: 5, template: '{url}', evil: 1 };
  const put = await fetch(url(server, '/api/clips'), { method: 'PUT', headers: h, body: JSON.stringify(body) });
  assert.equal(put.status, 200);
  assert.deepEqual(received, { enabled: true, login: 'kanal', channelId: '123456789012345678', delayMinutes: 5, template: '{url}' });

  const bad = await fetch(url(server, '/api/clips'), { method: 'PUT', headers: h, body: JSON.stringify({ template: 'kaputt' }) });
  assert.equal(bad.status, 400);
  assert.match((await bad.json()).error, /\{url\} fehlt/);
});

test('Clip-API ohne Modul: 503', async () => {
  const cookie = await login(withoutClips);
  assert.equal((await fetch(url(withoutClips, '/api/clips'), { headers: { Cookie: cookie } })).status, 503);
});
