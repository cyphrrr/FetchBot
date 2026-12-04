// npm test — Geburtstagskalender: Validierung, Datei, Kalender-Logik.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  validateBirthday, loadBirthdays, saveBirthdays, birthdaysOn, pendingDays, nextRunAt,
  formatDate, dayKey, MAX_BACKFILL_DAYS, parseBirthdayInput, toInputString,
} from '../birthdays.js';
import { normalizeBirthdaySettings } from '../settings.js';

const dir = mkdtempSync(join(tmpdir(), 'fetchbot-bd-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const ID_A = '111111111111111111';
const ID_B = '222222222222222222';
const ID_C = '333333333333333333';

test('Gültige Daten werden akzeptiert, auch der 29. Februar', () => {
  assert.equal(validateBirthday(ID_A, { month: 12, day: 24 }), null);
  assert.equal(validateBirthday(ID_A, { month: 2, day: 29 }), null);
  assert.equal(validateBirthday(ID_A, { month: 1, day: 31 }), null);
});

test('Ungültige Daten und User-IDs werden abgelehnt', () => {
  assert.match(validateBirthday(ID_A, { month: 2, day: 30 }), /30\. Februar/);
  assert.match(validateBirthday(ID_A, { month: 4, day: 31 }), /31\. April/);
  assert.match(validateBirthday(ID_A, { month: 13, day: 1 }), /Monat/);
  assert.match(validateBirthday(ID_A, { month: 0, day: 1 }), /Monat/);
  assert.match(validateBirthday(ID_A, { month: 5, day: 0 }), /gibt es nicht/);
  assert.match(validateBirthday(ID_A, { month: 5, day: 1.5 }), /gibt es nicht/);
  assert.match(validateBirthday('abc', { month: 5, day: 1 }), /User-ID/);
  assert.match(validateBirthday('', { month: 5, day: 1 }), /User-ID/);
});

test('Speichern und Laden ergeben denselben Stand', () => {
  const file = join(dir, 'roundtrip.json');
  const data = {
    [ID_A]: { date: '12-24', addedAt: '2026-01-01T00:00:00.000Z' },
    [ID_B]: { date: '02-29', addedAt: '2026-01-02T00:00:00.000Z' },
  };
  saveBirthdays(file, data);
  const { birthdays, errors } = loadBirthdays(file);
  assert.deepEqual(errors, []);
  assert.deepEqual(birthdays, data);
});

test('Speichern wirft bei ungültigem Eintrag und schreibt nichts', () => {
  const file = join(dir, 'invalid.json');
  writeFileSync(file, '{}');
  assert.throws(() => saveBirthdays(file, { [ID_A]: { date: '02-30' } }), /Februar/);
  assert.equal(readFileSync(file, 'utf8'), '{}');
});

test('Fehlende Datei = leerer Kalender ohne Fehler', () => {
  assert.deepEqual(loadBirthdays(join(dir, 'gibtsnicht.json')), { birthdays: {}, errors: [] });
});

test('Kaputte Datei: leerer Kalender plus Meldung, kein Absturz', () => {
  const file = join(dir, 'kaputt.json');
  writeFileSync(file, '{ das ist kein json');
  const { birthdays, errors } = loadBirthdays(file);
  assert.deepEqual(birthdays, {});
  assert.equal(errors.length, 1);
});

test('Einzelne ungültige Einträge werden übersprungen, der Rest bleibt', () => {
  const file = join(dir, 'gemischt.json');
  writeFileSync(file, JSON.stringify({
    [ID_A]: { date: '03-15' },
    [ID_B]: { date: '15-03' },
    nichtnumerisch: { date: '01-01' },
  }));
  const { birthdays, errors } = loadBirthdays(file);
  assert.deepEqual(Object.keys(birthdays), [ID_A]);
  assert.equal(errors.length, 2);
});

test('birthdaysOn findet alle Geburtstagskinder des Tages', () => {
  const map = { [ID_A]: { date: '06-01' }, [ID_B]: { date: '06-01' }, [ID_C]: { date: '06-02' } };
  assert.deepEqual(birthdaysOn(map, new Date(2026, 5, 1, 9)), [ID_A, ID_B]);
  assert.deepEqual(birthdaysOn(map, new Date(2026, 5, 3, 9)), []);
});

test('Schaltjahr: 29.02. wird in Nicht-Schaltjahren am 28.02. gefeiert', () => {
  const map = { [ID_A]: { date: '02-29' }, [ID_B]: { date: '02-28' } };
  // 2027 ist kein Schaltjahr -> beide am 28.02.
  assert.deepEqual(birthdaysOn(map, new Date(2027, 1, 28, 9)), [ID_A, ID_B]);
  // 2028 ist eins -> getrennt.
  assert.deepEqual(birthdaysOn(map, new Date(2028, 1, 28, 9)), [ID_B]);
  assert.deepEqual(birthdaysOn(map, new Date(2028, 1, 29, 9)), [ID_A]);
});

test('pendingDays: erster Lauf nur heute, und erst ab der Ansage-Stunde', () => {
  assert.deepEqual(pendingDays('', new Date(2026, 11, 4, 8, 59), 9), []);
  assert.deepEqual(pendingDays('', new Date(2026, 11, 4, 9, 0), 9), ['2026-12-04']);
});

test('pendingDays: heute schon erledigt -> nichts (kein Doppelpost)', () => {
  assert.deepEqual(pendingDays('2026-12-04', new Date(2026, 11, 4, 23), 9), []);
});

test('pendingDays: verpasste Tage werden nachgeholt, auch über den Monatswechsel', () => {
  assert.deepEqual(pendingDays('2026-11-29', new Date(2026, 11, 2, 10), 9),
    ['2026-11-30', '2026-12-01', '2026-12-02']);
  // Vor der Ansage-Stunde: gestern ja, heute noch nicht.
  assert.deepEqual(pendingDays('2026-11-30', new Date(2026, 11, 2, 7), 9), ['2026-12-01']);
});

test('pendingDays: über den Jahreswechsel', () => {
  assert.deepEqual(pendingDays('2026-12-30', new Date(2027, 0, 1, 9), 9), ['2026-12-31', '2027-01-01']);
});

test('pendingDays: lange Ausfälle nur begrenzt nachholen', () => {
  const days = pendingDays('2026-01-01', new Date(2026, 11, 4, 10), 9);
  assert.equal(days.length, MAX_BACKFILL_DAYS + 1);
  assert.equal(days.at(-1), '2026-12-04');
});

test('pendingDays: lastRun in der Zukunft (Uhr verstellt) -> nichts', () => {
  assert.deepEqual(pendingDays('2027-01-01', new Date(2026, 11, 4, 10), 9), []);
});

test('nextRunAt: heute, wenn die Stunde noch kommt, sonst morgen', () => {
  assert.equal(nextRunAt(new Date(2026, 11, 4, 8, 30), 9).getTime(), new Date(2026, 11, 4, 9).getTime());
  assert.equal(nextRunAt(new Date(2026, 11, 4, 9, 0), 9).getTime(), new Date(2026, 11, 5, 9).getTime());
  assert.equal(nextRunAt(new Date(2026, 11, 31, 22), 9).getTime(), new Date(2027, 0, 1, 9).getTime());
});

test('Formular-Eingabe: alle üblichen Schreibweisen für den 2. August', () => {
  const inputs = [
    '02 08', '02.08', '2.8', '2.8.', '02.08.', '2. 8.', '2/8', '2-8', '0208',
    ' 02.08 ', '2. August', '2 august', '2 Aug', '2.aug', '02. AUGUST',
  ];
  for (const input of inputs) {
    assert.deepEqual(parseBirthdayInput(input), { month: 8, day: 2, hadYear: false }, input);
  }
});

test('Formular-Eingabe: ein Jahr wird erkannt und verworfen', () => {
  for (const input of ['02.08.1990', '2.8.90', '02 08 1990', '2. August 1990', '1990-08-02']) {
    assert.deepEqual(parseBirthdayInput(input), { month: 8, day: 2, hadYear: true }, input);
  }
});

test('Formular-Eingabe: Umlaute und Kürzel bei Monatsnamen', () => {
  assert.deepEqual(parseBirthdayInput('3. März'), { month: 3, day: 3, hadYear: false });
  assert.deepEqual(parseBirthdayInput('3 maerz'), { month: 3, day: 3, hadYear: false });
  assert.deepEqual(parseBirthdayInput('24. Dez'), { month: 12, day: 24, hadYear: false });
  assert.deepEqual(parseBirthdayInput('29.02.'), { month: 2, day: 29, hadYear: false });
});

test('Formular-Eingabe: Unsinn gibt eine verständliche Meldung', () => {
  assert.match(parseBirthdayInput('').error, /Tag und Monat/);
  assert.match(parseBirthdayInput('morgen').error, /verstehe ich nicht/);
  assert.match(parseBirthdayInput('2. Augsut').error, /augsut.*kenne ich nicht/i);
  assert.match(parseBirthdayInput('31.02.').error, /31\. Februar/);
  assert.match(parseBirthdayInput('08.13').error, /Monat/);
  assert.match(parseBirthdayInput('12345').error, /verstehe ich nicht/);
});

test('Vorausfüllen des Formulars', () => {
  assert.equal(toInputString('08-02'), '02.08.');
  assert.equal(toInputString('12-24'), '24.12.');
  assert.deepEqual(parseBirthdayInput(toInputString('02-29')), { month: 2, day: 29, hadYear: false });
});

test('Einstellungen: Position der Eintrage-Nachricht bleibt erhalten, Unsinn fliegt raus', () => {
  const ok = normalizeBirthdaySettings({ promptChannelId: '500000000000000002', promptMessageId: '777777777777777777' });
  assert.equal(ok.promptChannelId, '500000000000000002');
  assert.equal(ok.promptMessageId, '777777777777777777');
  const bad = normalizeBirthdaySettings({ promptChannelId: 'abc', promptMessageId: 42 });
  assert.equal(bad.promptChannelId, '');
  assert.equal(bad.promptMessageId, '');
  // Alte settings.json ohne die Felder: leer statt undefined.
  assert.equal(normalizeBirthdaySettings(undefined).promptMessageId, '');
});

test('Anzeige-Helfer', () => {
  assert.equal(formatDate('12-24'), '24. Dezember');
  assert.equal(formatDate('03-01'), '1. März');
  assert.equal(dayKey(new Date(2026, 0, 5, 12)), '2026-01-05');
});
