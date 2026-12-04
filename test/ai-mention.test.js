// npm test — Wann ist eine Nachricht an den Bot gerichtet (auch über die Bot-Rolle)?
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { botMentionKind, mentionText, channelAllowed } from '../ai-mention.js';

const BOT = '100000000000000001';
const BOT_ROLE = '200000000000000002';
const MODS = '200000000000000003';

/** Nachbau der discord.js-Struktur, soweit gebraucht (Collections sind Maps). */
function msg(content, { users = [], roles = [], members = [] } = {}) {
  return {
    content,
    mentions: {
      users: new Map(users.map(([id, username]) => [id, { id, username }])),
      members: new Map(members.map(([id, displayName]) => [id, { displayName }])),
      roles: new Map(roles.map(([id, name]) => [id, { id, name }])),
      channels: new Map(),
    },
  };
}

test('Direkte Erwähnung des Bots', () => {
  assert.equal(botMentionKind(msg(`<@${BOT}> hi`, { users: [[BOT, 'Napoli']] }), BOT, BOT_ROLE), 'user');
});

test('Erwähnung der eigenen Bot-Rolle zählt (sieht im Chat aus wie der Bot)', () => {
  assert.equal(botMentionKind(msg(`<@&${BOT_ROLE}> Was ist dein Lieblingsessen`, { roles: [[BOT_ROLE, 'Napoli']] }), BOT, BOT_ROLE), 'rolle');
});

test('Andere Rollen und @everyone zählen nicht, ohne Bot-Rolle auch keine Rollen', () => {
  assert.equal(botMentionKind(msg(`<@&${MODS}> hilfe`, { roles: [[MODS, 'Mods']] }), BOT, BOT_ROLE), null);
  assert.equal(botMentionKind(msg('@everyone hallo'), BOT, BOT_ROLE), null);
  assert.equal(botMentionKind(msg(`<@&${BOT_ROLE}> hi`, { roles: [[BOT_ROLE, 'Napoli']] }), BOT, null), null);
  assert.equal(botMentionKind(msg('hi'), null, BOT_ROLE), null);
});

test('Kanal-Freigabe: leer = überall, sonst nur gelistete Kanäle und ihre Threads', () => {
  const ALLG = '300000000000000010', OFF = '300000000000000011', THREAD = '300000000000000012';
  const inChannel = { channelId: ALLG, channel: { id: ALLG, parentId: null } };
  const inThread = { channelId: THREAD, channel: { id: THREAD, parentId: ALLG } };
  const elsewhere = { channelId: OFF, channel: { id: OFF, parentId: null } };
  assert.equal(channelAllowed(elsewhere, []), true);
  assert.equal(channelAllowed(elsewhere, undefined), true);
  assert.equal(channelAllowed(inChannel, [ALLG]), true);
  assert.equal(channelAllowed(inThread, [ALLG]), true);
  assert.equal(channelAllowed(elsewhere, [ALLG]), false);
});

test('Text: Bot und Bot-Rolle fliegen raus, andere werden lesbar', () => {
  const m = msg(`<@&${BOT_ROLE}> sag <@!300000000000000004> und <@&${MODS}> hallo <:hype:123>`, {
    roles: [[BOT_ROLE, 'Napoli'], [MODS, 'Mods']],
    users: [['300000000000000004', 'steve']],
    members: [['300000000000000004', 'cluelesssteve']],
  });
  assert.equal(mentionText(m, BOT, BOT_ROLE), 'sag @cluelesssteve und @Mods hallo :hype:');
  assert.equal(mentionText(msg(`<@${BOT}>   Wann streamt Nilz?`, { users: [[BOT, 'Napoli']] }), BOT, BOT_ROLE), 'Wann streamt Nilz?');
});
