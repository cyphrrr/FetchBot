// npm test — Geburtstag: mehrere Grüße + GIFs, zufällig ausgespielt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeBirthdaySettings, parseBirthdayMessages, parseBirthdayGifs, normalizeGifUrl, pickRandom,
  BIRTHDAY_DEFAULT_MESSAGES, BIRTHDAY_DEFAULT_GIFS, BIRTHDAY_MESSAGES_MAX, BIRTHDAY_PLACEHOLDER,
} from '../settings.js';

test('Frische Installation: Start-Auswahl an Grüßen und GIFs', () => {
  const s = normalizeBirthdaySettings(undefined);
  assert.deepEqual(s.messages, BIRTHDAY_DEFAULT_MESSAGES);
  assert.deepEqual(s.gifs, BIRTHDAY_DEFAULT_GIFS);
  assert.ok(BIRTHDAY_DEFAULT_MESSAGES.length >= 5);
  for (const m of BIRTHDAY_DEFAULT_MESSAGES) assert.ok(m.includes(BIRTHDAY_PLACEHOLDER), m);
  for (const g of BIRTHDAY_DEFAULT_GIFS) assert.equal(normalizeGifUrl(g), g);
});

test('Alte settings.json mit einer einzelnen Nachricht: bleibt erster Gruß, Start-Grüße dazu', () => {
  const s = normalizeBirthdaySettings({ message: 'Hoch soll {user} leben!' });
  assert.deepEqual(s.messages, ['Hoch soll {user} leben!', ...BIRTHDAY_DEFAULT_MESSAGES]);
  assert.equal('message' in s, false);
  // Alte Standard-Nachricht ist schon in der Start-Auswahl -> nicht doppelt.
  assert.deepEqual(normalizeBirthdaySettings({ message: BIRTHDAY_DEFAULT_MESSAGES[0] }).messages, BIRTHDAY_DEFAULT_MESSAGES);
  // Nach dem ersten Speichern zählt nur noch die Liste.
  assert.deepEqual(normalizeBirthdaySettings({ message: 'alt {user}', messages: ['neu {user}'] }).messages, ['neu {user}']);
});

test('Bewusst geleerte GIF-Liste bleibt leer, Unsinn fliegt beim Laden raus', () => {
  assert.deepEqual(normalizeBirthdaySettings({ gifs: [] }).gifs, []);
  const s = normalizeBirthdaySettings({
    messages: ['ohne Platzhalter', 'Gruß an {user}'],
    gifs: ['http://unsicher.example/a.gif', 'https://media.tenor.com/x/party.gif'],
  });
  assert.deepEqual(s.messages, ['Gruß an {user}']);
  assert.deepEqual(s.gifs, ['https://media.tenor.com/x/party.gif']);
  // Nur unbrauchbare Grüße -> Standard statt gar keinem Gruß.
  assert.deepEqual(normalizeBirthdaySettings({ messages: ['kaputt'] }).messages, BIRTHDAY_DEFAULT_MESSAGES);
});

test('Grüße aus dem Panel: Zeilen, Leerzeilen und Doppelte', () => {
  assert.deepEqual(parseBirthdayMessages('A {user}\n\n  B {user}  \nA {user}'), ['A {user}', 'B {user}']);
  assert.deepEqual(parseBirthdayMessages(['A {user}', '', 'B {user}']), ['A {user}', 'B {user}']);
});

test('Grüße aus dem Panel: verständliche Fehler', () => {
  assert.throws(() => parseBirthdayMessages(''), /Mindestens ein Gruß/);
  assert.throws(() => parseBirthdayMessages(['A {user}', 'ohne Platzhalter']), /Gruß 2: \{user\} fehlt/);
  assert.throws(() => parseBirthdayMessages(['x {user}'.padEnd(1600, '!')]), /länger als/);
  const many = Array.from({ length: BIRTHDAY_MESSAGES_MAX + 1 }, (_, i) => `${i} {user}`);
  assert.throws(() => parseBirthdayMessages(many), /Höchstens/);
});

test('GIF-Links: Giphy-Seite wird zum direkten Bild, direkte Bild-Links bleiben', () => {
  assert.equal(normalizeGifUrl('https://giphy.com/gifs/happy-birthday-cROwFEvVvhNG8'), 'https://media.giphy.com/media/cROwFEvVvhNG8/giphy.gif');
  assert.equal(normalizeGifUrl('https://giphy.com/gifs/cROwFEvVvhNG8'), 'https://media.giphy.com/media/cROwFEvVvhNG8/giphy.gif');
  assert.equal(normalizeGifUrl('https://media.tenor.com/abc/party.gif'), 'https://media.tenor.com/abc/party.gif');
  assert.equal(normalizeGifUrl('https://i.imgur.com/abc.webp'), 'https://i.imgur.com/abc.webp');
});

test('GIF-Links: alles andere wird abgelehnt', () => {
  for (const bad of ['', 'kein link', 'http://media.giphy.com/a.gif', 'https://tenor.com/view/party-gif-123', 'javascript:alert(1)', 'https://example.com/seite']) {
    assert.equal(normalizeGifUrl(bad), null, bad);
  }
  assert.throws(() => parseBirthdayGifs(['https://media.tenor.com/a.gif', 'https://tenor.com/view/x']), /GIF 2/);
  assert.deepEqual(parseBirthdayGifs(''), []);
  assert.deepEqual(parseBirthdayGifs('https://a.example/x.gif\nhttps://a.example/x.gif'), ['https://a.example/x.gif']);
});

test('Zufallsauswahl: nie zweimal hintereinander dasselbe (wenn es Alternativen gibt)', () => {
  const list = ['a', 'b', 'c'];
  for (let i = 0; i < 50; i++) assert.notEqual(pickRandom(list, 'b'), 'b');
  assert.equal(pickRandom(['a'], 'a'), 'a');
  assert.equal(pickRandom([], 'a'), undefined);
  assert.equal(pickRandom(list, undefined, () => 0), 'a');
  assert.equal(pickRandom(list, undefined, () => 0.99), 'c');
  // Auf Dauer kommt jeder mal dran.
  const seen = new Set(Array.from({ length: 200 }, () => pickRandom(list)));
  assert.deepEqual([...seen].sort(), list);
});
