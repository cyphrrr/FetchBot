// npm test — Admin-Panel: Geburtstags-API (Login, CSRF, Fehlercodes, Routing).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createAdminServer } from '../admin.js';

const ID = '111111111111111111';
const store = {};
let savedSettings = null;
const httpError = (status, message) => Object.assign(new Error(message), { httpStatus: status });

const ctx = {
  password: 'geheim-geheim',
  getStatus: () => ({}),
  getCommands: () => ({}),
  codeCommands: [],
  reservedNames: [],
  birthdays: {
    getState: async () => ({ birthdays: Object.entries(store).map(([userId, e]) => ({ userId, ...e })), settings: savedSettings }),
    set: async (userId, { month, day, year }) => {
      if (!/^\d{5,25}$/.test(userId)) throw httpError(400, 'Ungültige User-ID');
      if (month === 2 && day === 30) throw httpError(400, 'Den 30. Februar gibt es nicht');
      store[userId] = { date: `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`, ...(year && { year }) };
      return { userId, ...store[userId] };
    },
    remove: async (userId) => {
      if (!store[userId]) throw httpError(404, 'Kein Geburtstag eingetragen');
      delete store[userId];
    },
    setSettings: (d) => {
      if (d.hour !== undefined && (d.hour < 0 || d.hour > 23)) throw httpError(400, 'Uhrzeit ungültig');
      savedSettings = { ...savedSettings, ...d };
      return savedSettings;
    },
    testPost: async () => { throw httpError(503, 'Bot ist noch nicht mit Discord verbunden'); },
    postPrompt: async (channelId) => {
      if (!channelId) throw httpError(400, 'Erst einen Kanal wählen');
      return { channel: 'geburtstage', messageId: '777777777777777777', got: channelId };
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

test('Geburtstags-API nur mit Login', async () => {
  assert.equal((await fetch(base + '/api/birthdays')).status, 401);
});

test('Schreiben ohne CSRF-Header wird abgelehnt', async () => {
  const cookie = await login();
  const res = await fetch(base + '/api/birthdays', {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: ID, month: 1, day: 1 }),
  });
  assert.equal(res.status, 403);
});

test('Anlegen, ändern, lesen, löschen', async () => {
  const cookie = await login();

  let res = await call(cookie, '/api/birthdays', 'POST', { userId: ID, month: 12, day: 24 });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).birthday, { userId: ID, date: '12-24' });

  res = await call(cookie, `/api/birthdays/${ID}`, 'PUT', { month: 3, day: 1 });
  assert.equal(res.status, 200);

  res = await call(cookie, '/api/birthdays');
  assert.deepEqual((await res.json()).birthdays, [{ userId: ID, date: '03-01' }]);

  res = await call(cookie, `/api/birthdays/${ID}`, 'DELETE');
  assert.equal(res.status, 200);
  res = await call(cookie, `/api/birthdays/${ID}`, 'DELETE');
  assert.equal(res.status, 404);
});

test('Freiwilliges Jahr wird durchgereicht', async () => {
  const cookie = await login();
  let res = await call(cookie, '/api/birthdays', 'POST', { userId: ID, month: 8, day: 2, year: 1990 });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).birthday, { userId: ID, date: '08-02', year: 1990 });
  // Ändern ohne Jahr entfernt es wieder.
  res = await call(cookie, `/api/birthdays/${ID}`, 'PUT', { month: 8, day: 2, year: null });
  assert.deepEqual((await res.json()).birthday, { userId: ID, date: '08-02' });
  await call(cookie, `/api/birthdays/${ID}`, 'DELETE');
});

test('Ungültiges Datum -> 400 mit Meldung', async () => {
  const cookie = await login();
  const res = await call(cookie, '/api/birthdays', 'POST', { userId: ID, month: 2, day: 30 });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /30\. Februar/);
});

test('Einstellungen: /settings wird nicht als User-ID gelesen', async () => {
  const cookie = await login();
  let res = await call(cookie, '/api/birthdays/settings', 'PUT', { hour: 8, message: 'Hoch soll {user} leben!' });
  assert.equal(res.status, 200);
  assert.deepEqual(savedSettings, { hour: 8, message: 'Hoch soll {user} leben!' });

  res = await call(cookie, '/api/birthdays/settings', 'PUT', { hour: 25 });
  assert.equal(res.status, 400);
});

test('Einstellungen: Grüße- und GIF-Listen werden durchgereicht', async () => {
  const cookie = await login();
  const res = await call(cookie, '/api/birthdays/settings', 'PUT', {
    messages: ['A {user}', 'B {user}'], gifs: ['https://media.tenor.com/a.gif'],
  });
  assert.equal(res.status, 200);
  assert.deepEqual(savedSettings.messages, ['A {user}', 'B {user}']);
  assert.deepEqual(savedSettings.gifs, ['https://media.tenor.com/a.gif']);
});

test('Eintrage-Nachricht posten: Kanal wird durchgereicht, ohne Kanal 400', async () => {
  const cookie = await login();
  let res = await call(cookie, '/api/birthdays/prompt', 'POST', { channelId: '500000000000000002' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.got, '500000000000000002');
  assert.equal(body.messageId, '777777777777777777');

  res = await call(cookie, '/api/birthdays/prompt', 'POST', {});
  assert.equal(res.status, 400);
});

test('Testnachricht: Fehlerstatus wird durchgereicht', async () => {
  const cookie = await login();
  const res = await call(cookie, '/api/birthdays/test', 'POST');
  assert.equal(res.status, 503);
});
