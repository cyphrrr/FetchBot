// npm test — /geburtstag: Formular, Übersicht, Ändern, Entfernen.
// Discord-Interaktionen werden als kleine Fakes nachgebaut, die festhalten,
// womit geantwortet wurde (reply / update / showModal).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { createBirthdayInteractions, BD_ID } from '../birthday-interactions.js';

const USER = '111111111111111111';

/** Bot-Seite: Speicher im Arbeitsspeicher. */
function setup({ stored = {}, announcing = true } = {}) {
  const store = { ...stored };
  const logs = [];
  const handle = createBirthdayInteractions({
    getBirthday: (id) => store[id],
    setBirthday: async (id, { month, day }) => {
      store[id] = { date: `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` };
      return { date: store[id].date };
    },
    deleteBirthday: async (id) => {
      if (!store[id]) throw Object.assign(new Error('Kein Geburtstag eingetragen'), { httpStatus: 404 });
      delete store[id];
    },
    isAnnouncing: () => announcing,
    log: (m) => logs.push(m),
  });
  return { handle, store, logs };
}

/** Fake-Interaktion. kind: 'command' | 'button' | 'modal'. */
function fake(kind, { customId, commandName = 'geburtstag', value } = {}) {
  const calls = [];
  const i = {
    user: { id: USER },
    customId,
    commandName,
    replied: false,
    deferred: false,
    isChatInputCommand: () => kind === 'command',
    isButton: () => kind === 'button',
    isModalSubmit: () => kind === 'modal',
    fields: { getTextInputValue: () => value },
    showModal: async (m) => { calls.push({ type: 'modal', data: m.toJSON() }); },
    reply: async (r) => { i.replied = true; calls.push({ type: 'reply', ...r }); },
    update: async (r) => { calls.push({ type: 'update', ...r }); },
  };
  return { i, calls };
}

const buttonIds = (call) => call.components.flatMap((row) => row.toJSON().components.map((c) => c.custom_id));
const buttonLabels = (call) => call.components.flatMap((row) => row.toJSON().components.map((c) => c.label));
const prefill = (call) => call.data.components[0].component.value;

test('Ohne Eintrag: /geburtstag öffnet direkt das leere Formular', async () => {
  const { handle } = setup();
  const { i, calls } = fake('command');
  assert.equal(await handle(i), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'modal');
  assert.equal(calls[0].data.custom_id, BD_ID.modal);
  assert.equal(prefill(calls[0]), undefined);
});

test('Mit Eintrag: /geburtstag zeigt Übersicht mit Ändern und Entfernen (nur für mich)', async () => {
  const { handle } = setup({ stored: { [USER]: { date: '08-02' } } });
  const { i, calls } = fake('command');
  await handle(i);
  assert.equal(calls[0].type, 'reply');
  assert.match(calls[0].content, /Eingetragen ist: \*\*2\. August\*\*/);
  assert.equal(calls[0].flags, MessageFlags.Ephemeral);
  assert.deepEqual(buttonIds(calls[0]), [BD_ID.edit, BD_ID.remove]);
});

test('Knopf der Eintrage-Nachricht verhält sich wie /geburtstag', async () => {
  const leer = setup();
  const a = fake('button', { customId: BD_ID.open });
  await leer.handle(a.i);
  assert.equal(a.calls[0].type, 'modal');

  const voll = setup({ stored: { [USER]: { date: '12-24' } } });
  const b = fake('button', { customId: BD_ID.open });
  await voll.handle(b.i);
  assert.equal(b.calls[0].type, 'reply');
  assert.match(b.calls[0].content, /24\. Dezember/);
});

test('Ändern öffnet das Formular mit dem gespeicherten Datum', async () => {
  const { handle } = setup({ stored: { [USER]: { date: '08-02' } } });
  const { i, calls } = fake('button', { customId: BD_ID.edit });
  await handle(i);
  assert.equal(calls[0].type, 'modal');
  assert.equal(prefill(calls[0]), '02.08.');
});

test('Formular absenden: speichert und bestätigt ausgeschrieben', async () => {
  const { handle, store } = setup();
  const { i, calls } = fake('modal', { customId: BD_ID.modal, value: '02 08' });
  await handle(i);
  assert.deepEqual(store[USER], { date: '08-02' });
  assert.match(calls[0].content, /Gespeichert: \*\*2\. August\*\*/);
  assert.equal(calls[0].flags, MessageFlags.Ephemeral);
  assert.deepEqual(buttonIds(calls[0]), [BD_ID.edit, BD_ID.remove]);
});

test('Formular mit Jahr: Hinweis, dass das Jahr nicht gespeichert wird', async () => {
  const { handle } = setup();
  const { i, calls } = fake('modal', { customId: BD_ID.modal, value: '02.08.1990' });
  await handle(i);
  assert.match(calls[0].content, /Jahr speichere ich nicht/);
});

test('Formular ohne eingerichteten Kanal: Hinweis', async () => {
  const { handle } = setup({ announcing: false });
  const { i, calls } = fake('modal', { customId: BD_ID.modal, value: '1.1.' });
  await handle(i);
  assert.match(calls[0].content, /noch nicht eingerichtet/);
});

test('Formular mit Unsinn: nichts gespeichert, Fehlermeldung mit "Nochmal eingeben"', async () => {
  const { handle, store } = setup();
  const { i, calls } = fake('modal', { customId: BD_ID.modal, value: '31.02.' });
  await handle(i);
  assert.equal(store[USER], undefined);
  assert.match(calls[0].content, /31\. Februar/);
  assert.deepEqual(buttonIds(calls[0]), [BD_ID.edit]);
  assert.deepEqual(buttonLabels(calls[0]), ['Nochmal eingeben']);
});

test('Entfernen: löscht, ersetzt die Nachricht, bietet "Neu eintragen" an', async () => {
  const { handle, store } = setup({ stored: { [USER]: { date: '08-02' } } });
  const { i, calls } = fake('button', { customId: BD_ID.remove });
  await handle(i);
  assert.equal(store[USER], undefined);
  assert.equal(calls[0].type, 'update');
  assert.match(calls[0].content, /entfernt/);
  assert.deepEqual(buttonLabels(calls[0]), ['Neu eintragen']);
});

test('Entfernen ohne Eintrag (z.B. doppelt geklickt): freundliche Meldung statt Fehler', async () => {
  const { handle, logs } = setup();
  const { i, calls } = fake('button', { customId: BD_ID.remove });
  await handle(i);
  assert.equal(calls[0].type, 'update');
  assert.match(calls[0].content, /keinen Geburtstag/);
  assert.deepEqual(logs, []);
});

test('Fremde Befehle und Knöpfe werden nicht angefasst', async () => {
  const { handle } = setup();
  assert.equal(await handle(fake('command', { commandName: 'live' }).i), false);
  assert.equal(await handle(fake('button', { customId: 'rolle:xyz' }).i), false);
});

test('Fehler beim Speichern: Meldung an den User, Bot läuft weiter', async () => {
  const handle = createBirthdayInteractions({
    getBirthday: () => undefined,
    setBirthday: async () => { throw new Error('Platte voll'); },
    deleteBirthday: async () => {},
    isAnnouncing: () => true,
    log: () => {},
  });
  const { i, calls } = fake('modal', { customId: BD_ID.modal, value: '24.12.' });
  assert.equal(await handle(i), true);
  assert.match(calls[0].content, /nicht geklappt/);
});
