// npm test — Geburtstags-Scheduler: genau einmal pro Tag, Nachholen, Wiederholen.
// Uhr, Timer und Ansage sind injiziert — kein echter Timer, kein Discord.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBirthdayScheduler, RETRY_MS } from '../birthday-schedule.js';

const ID_A = '111111111111111111';
const ID_B = '222222222222222222';

/** Testaufbau mit verstellbarer Uhr und mitprotokollierten Ansagen/Timern. */
function setup({ clock, lastRun = '', birthdays = {}, hour = 9, channelId = '999999999999', failTimes = 0 } = {}) {
  const state = { now: clock, lastRun, announced: [], timers: [], failLeft: failTimes };
  const scheduler = createBirthdayScheduler({
    getBirthdays: () => birthdays,
    getConfig: () => ({ hour, channelId }),
    getLastRun: () => state.lastRun,
    setLastRun: (d) => { state.lastRun = d; },
    announce: async (days) => {
      if (state.failLeft > 0) { state.failLeft -= 1; throw new Error('Discord weg'); }
      state.announced.push(days);
    },
    now: () => state.now,
    setTimer: (fn, ms) => { const t = { fn, ms }; state.timers.push(t); return t; },
    clearTimer: (t) => { t.cleared = true; },
    log: () => {},
  });
  return { state, scheduler };
}

test('Geburtstag heute nach der Ansage-Stunde: genau eine Ansage', async () => {
  const { state, scheduler } = setup({
    clock: new Date(2026, 11, 4, 10),
    birthdays: { [ID_A]: { date: '12-04' }, [ID_B]: { date: '12-04' } },
  });
  await scheduler.start();
  assert.deepEqual(state.announced, [[{ day: '2026-12-04', userIds: [ID_A, ID_B], belated: false }]]);
  assert.equal(state.lastRun, '2026-12-04');

  // Neustart am selben Tag: nichts mehr.
  await scheduler.start();
  await scheduler.runNow();
  assert.equal(state.announced.length, 1);
});

test('Vor der Ansage-Stunde: noch nichts, Timer auf heute 9:00', async () => {
  const { state, scheduler } = setup({ clock: new Date(2026, 11, 4, 7, 30), birthdays: { [ID_A]: { date: '12-04' } } });
  await scheduler.start();
  assert.equal(state.announced.length, 0);
  assert.equal(state.lastRun, '');
  assert.equal(state.timers.at(-1).ms, 90 * 60 * 1000);

  // Timer läuft ab -> Ansage.
  state.now = new Date(2026, 11, 4, 9, 0);
  await state.timers.at(-1).fn();
  assert.equal(state.announced.length, 1);
  assert.equal(state.lastRun, '2026-12-04');
  // Und der nächste Lauf ist morgen 9:00.
  assert.equal(state.timers.at(-1).ms, 24 * 60 * 60 * 1000);
});

test('Bot war offline: verpasster Geburtstag wird nachträglich gratuliert', async () => {
  const { state, scheduler } = setup({
    clock: new Date(2026, 11, 4, 10),
    lastRun: '2026-12-02',
    birthdays: { [ID_A]: { date: '12-03' }, [ID_B]: { date: '12-04' } },
  });
  await scheduler.start();
  assert.deepEqual(state.announced, [[
    { day: '2026-12-03', userIds: [ID_A], belated: true },
    { day: '2026-12-04', userIds: [ID_B], belated: false },
  ]]);
  assert.equal(state.lastRun, '2026-12-04');
});

test('Tag ohne Geburtstage: keine Nachricht, aber als erledigt markiert', async () => {
  const { state, scheduler } = setup({ clock: new Date(2026, 11, 4, 10), birthdays: { [ID_A]: { date: '01-01' } } });
  await scheduler.start();
  assert.equal(state.announced.length, 0);
  assert.equal(state.lastRun, '2026-12-04');
});

test('Discord-Fehler: lastRun bleibt, Wiederholung nach RETRY_MS, dann Erfolg', async () => {
  const { state, scheduler } = setup({
    clock: new Date(2026, 11, 4, 10),
    birthdays: { [ID_A]: { date: '12-04' } },
    failTimes: 1,
  });
  await scheduler.start();
  assert.equal(state.lastRun, '');
  assert.equal(state.timers.at(-1).ms, RETRY_MS);
  assert.match(scheduler.status().lastError, /Discord weg/);

  state.now = new Date(2026, 11, 4, 10, 15);
  await state.timers.at(-1).fn();
  assert.equal(state.announced.length, 1);
  assert.equal(state.lastRun, '2026-12-04');
  assert.equal(scheduler.status().lastError, null);
});

test('Ohne Kanal: nichts angesagt, nichts als erledigt markiert', async () => {
  const { state, scheduler } = setup({
    clock: new Date(2026, 11, 4, 10), channelId: '',
    birthdays: { [ID_A]: { date: '12-04' } },
  });
  await scheduler.start();
  assert.equal(state.announced.length, 0);
  assert.equal(state.lastRun, '', 'später gesetzter Kanal soll heute noch nachholen können');
});

test('Gleichzeitige Läufe überlappen nicht (kein Doppelpost)', async () => {
  const { state, scheduler } = setup({ clock: new Date(2026, 11, 4, 10), birthdays: { [ID_A]: { date: '12-04' } } });
  await Promise.all([scheduler.runNow(), scheduler.runNow(), scheduler.start()]);
  assert.equal(state.announced.length, 1);
});

test('stop() räumt den Timer ab', async () => {
  const { state, scheduler } = setup({ clock: new Date(2026, 11, 4, 7) });
  await scheduler.start();
  const t = state.timers.at(-1);
  scheduler.stop();
  assert.equal(t.cleared, true);
  assert.equal(scheduler.status().nextRunAt, null);
});
