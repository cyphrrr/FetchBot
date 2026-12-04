// Wann ist eine Discord-Nachricht an den Bot gerichtet, und was steht drin?
// Reine Funktionen auf dem message-Objekt von discord.js — ohne Client testbar.

/**
 * Wie wurde der Bot angesprochen?
 *   'user'  — direkte Erwähnung (oder Antwort mit Ping auf eine Bot-Nachricht)
 *   'rolle' — Erwähnung der eigenen Bot-Rolle. Discord legt für jeden Bot eine
 *             Rolle mit seinem Namen an; in der Vorschlagsliste steht sie direkt
 *             neben dem Bot und sieht im Chat ohne Rollenfarbe genauso aus.
 *   null    — nicht angesprochen. @everyone/@here und andere Rollen (z.B. @Mods,
 *             selbst wenn der Bot sie hat) zählen bewusst nicht.
 */
export function botMentionKind(message, botUserId, botRoleId = null) {
  const m = message?.mentions;
  if (!m || !botUserId) return null;
  if (m.users?.has(botUserId)) return 'user';
  if (botRoleId && m.roles?.has(botRoleId)) return 'rolle';
  return null;
}

/**
 * Darf der Bot in diesem Kanal auf Erwähnungen antworten? allowed = Kanal-IDs aus dem
 * Panel, leer = überall. Ein Thread zählt zu dem Kanal, in dem er hängt (parentId).
 */
export function channelAllowed(message, allowed) {
  if (!allowed?.length) return true;
  const ch = message?.channel;
  return allowed.includes(String(message?.channelId ?? ch?.id ?? ''))
    || (ch?.parentId != null && allowed.includes(String(ch.parentId)));
}

/**
 * Text der Nachricht ohne die Erwähnung des Bots (als User und als Bot-Rolle);
 * andere Erwähnungen, Kanäle, Rollen und Custom-Emojis werden zu lesbaren Namen
 * (@Lena, #allgemein, :hype:).
 */
export function mentionText(message, botUserId, botRoleId = null) {
  const m = message.mentions;
  let text = String(message.content ?? '').replace(new RegExp(`<@!?${botUserId}>`, 'g'), ' ');
  if (botRoleId) text = text.replace(new RegExp(`<@&${botRoleId}>`, 'g'), ' ');
  return text
    .replace(/<@!?(\d+)>/g, (_, id) => '@' + (m.members?.get(id)?.displayName ?? m.users?.get(id)?.username ?? 'jemand'))
    .replace(/<@&(\d+)>/g, (_, id) => '@' + (m.roles?.get(id)?.name ?? 'Rolle'))
    .replace(/<#(\d+)>/g, (_, id) => '#' + (m.channels?.get(id)?.name ?? 'kanal'))
    .replace(/<a?:(\w+):\d+>/g, ':$1:')
    .trim();
}

/**
 * Mögliche Ziele für einen Befehl der KI: alle Nutzer, die im Text per @ erwähnt sind,
 * in der Reihenfolge des Texts, ohne den Bot selbst und ohne den Autor. Nur echte
 * <@id>-Erwähnungen zählen — der Ping einer "Antworten"-Nachricht nicht.
 * Rückgabe [{ id, name }], name = Anzeigename auf dem Server.
 */
export function mentionTargets(message, botUserId) {
  const m = message?.mentions;
  const authorId = message?.author?.id;
  const seen = new Set();
  const out = [];
  for (const [, id] of String(message?.content ?? '').matchAll(/<@!?(\d+)>/g)) {
    if (id === botUserId || id === authorId || seen.has(id)) continue;
    const user = m?.users?.get(id);
    if (!user) continue;
    seen.add(id);
    out.push({ id, name: m.members?.get(id)?.displayName ?? user.globalName ?? user.username ?? 'jemand' });
  }
  return out;
}
