// npm test — /geburtstag: Formular, Übersicht, Ändern, Entfernen.
// Discord-Interaktionen werden als kleine Fakes nachgebaut, die festhalten,
// womit geantwortet wurde (reply / update / showModal).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { createBirthdayInteractions, BD_ID, BD_FIELD } from '../birthday-interactions.js';

const USER = '111111111111111111';

/** Bot-Seite: Speicher im Arbeitsspeicher. */
function setup({ stored = {}, announcing = true } = {}) {
  const store = { ...stored };
  const logs = [];
  const handle = createBirthdayInteractions({
    getBirthday: (id) => store[id],
    setBirthday: async (id, { month, day, year }) => {
      store[id] = { date: `${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`, ...(year && { year }) };
      return { ...store[id] };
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

/**
 * Fake-Interaktion. kind: 'command' | 'button' | 'modal'.
 * form = { tag, monat, jahr } wie im Formular eingegeben (monat = gewählter Wert).
 */
function fake(kind, { customId, commandName = 'geburtstag', form = {} } = {}) {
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
    fields: {
      getTextInputValue: (id) => form[id] ?? '',
      getStringSelectValues: (id) => (form[id] ? [String(form[id])] : []),
    },
    showModal: async (m) => { calls.push({ type: 'modal', data: m.toJSON() }); },
    reply: async (r) => { i.replied = true; calls.push({ type: 'reply', ...r }); },
    update: async (r) => { calls.push({ type: 'update', ...r }); },
  };
  return { i, calls };
}

const buttonIds = (call) => call.components.flatMap((row) => row.toJSON().components.map((c) => c.custom_id));
const buttonLabels = (call) => call.components.flatMap((row) => row.toJSON().components.map((c) => c.label));
/** Vorausgefüllte Werte des Formulars: Tag, gewählter Monat, Jahr. */
const prefill = (call) => {
  const [day, month, year] = call.data.components.map((c) => c.component);
  return {
    day: day.value,
    month: month.options.find((o) => o.default)?.value,
    year: year.value,
  };
};
const modal = (form) => ({ customId: BD_ID.modal, form });

test('Ohne Eintrag: /geburtstag öffnet direkt das leere Formular', async () => {
  const { handle } = setup();
  const { i, calls } = fake('command');
  assert.equal(await handle(i), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'modal');
  assert.equal(calls[0].data.custom_id, BD_ID.modal);
  assert.deepEqual(prefill(calls[0]), { day: undefined, month: undefined, year: undefined });
  // Tag (Zahl), Monat (Auswahl mit 12 Monaten), Jahr (freiwillig)
  const [day, month, year] = calls[0].data.components.map((c) => c.component);
  assert.equal(day.custom_id, BD_FIELD.day);
  assert.equal(day.required, true);
  assert.equal(month.custom_id, BD_FIELD.month);
  assert.equal(month.options.length, 12);
  assert.equal(month.options[7].label, 'August');
  assert.equal(year.custom_id, BD_FIELD.year);
  assert.equal(year.required, false);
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
  assert.deepEqual(prefill(calls[0]), { day: '2', month: '8', year: undefined });
});

test('Ändern mit gespeichertem Jahr: Jahr ist vorausgefüllt, Übersicht nennt es', async () => {
  const { handle } = setup({ stored: { [USER]: { date: '08-02', year: 1990 } } });
  const a = fake('button', { customId: BD_ID.edit });
  await handle(a.i);
  assert.deepEqual(prefill(a.calls[0]), { day: '2', month: '8', year: '1990' });
  const b = fake('command');
  await handle(b.i);
  assert.match(b.calls[0].content, /2\. August 1990/);
});

test('Formular absenden: speichert und bestätigt ausgeschrieben', async () => {
  const { handle, store } = setup();
  const { i, calls } = fake('modal', modal({ tag: '2', monat: '8' }));
  await handle(i);
  assert.deepEqual(store[USER], { date: '08-02' });
  assert.match(calls[0].content, /Gespeichert: \*\*2\. August\*\*/);
  assert.equal(calls[0].flags, MessageFlags.Ephemeral);
  assert.deepEqual(buttonIds(calls[0]), [BD_ID.edit, BD_ID.remove]);
});

test('Formular mit Jahr: wird gespeichert und genannt', async () => {
  const { handle, store } = setup();
  const { i, calls } = fake('modal', modal({ tag: '02', monat: '8', jahr: '1990' }));
  await handle(i);
  assert.deepEqual(store[USER], { date: '08-02', year: 1990 });
  assert.match(calls[0].content, /Gespeichert: \*\*2\. August 1990\*\*/);
});

test('Formular mit falschem Jahr oder Tag: verständliche Meldung, nichts gespeichert', async () => {
  for (const [form, msg] of [
    [{ tag: '2', monat: '8', jahr: 'neunzig' }, /Jahreszahl/],
    [{ tag: '29', monat: '2', jahr: '1990' }, /kein Schaltjahr/],
    [{ tag: 'zwei', monat: '8' }, /nur eine Zahl/],
  ]) {
    const { handle, store } = setup();
    const { i, calls } = fake('modal', modal(form));
    await handle(i);
    assert.equal(store[USER], undefined);
    assert.match(calls[0].content, msg);
  }
});

test('Formular ohne eingerichteten Kanal: Hinweis', async () => {
  const { handle } = setup({ announcing: false });
  const { i, calls } = fake('modal', modal({ tag: '1', monat: '1' }));
  await handle(i);
  assert.match(calls[0].content, /noch nicht eingerichtet/);
});

test('Formular mit Unsinn: nichts gespeichert, Fehlermeldung mit "Nochmal eingeben"', async () => {
  const { handle, store } = setup();
  const { i, calls } = fake('modal', modal({ tag: '31', monat: '2' }));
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
  const { i, calls } = fake('modal', modal({ tag: '24', monat: '12' }));
  assert.equal(await handle(i), true);
  assert.match(calls[0].content, /nicht geklappt/);
});
