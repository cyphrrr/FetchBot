// Wann ist eine Discord-Nachricht an den Bot gerichtet, und was steht drin?
// Reine Funktionen auf dem message-Objekt von discord.js — ohne Client testbar.
import { findMembers, memberQuery, memberRank } from './ai-tools.js';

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

/** ChannelType.PrivateThread aus discord.js (hier als Zahl, damit das Modul ohne discord.js testbar bleibt). */
const PRIVATE_THREAD = 12;
/** So viele Treffer holt die Discord-Suche (Namensanfang); gefiltert wird danach. */
const DISCORD_SEARCH_LIMIT = 25;

/**
 * Mitglieder-Kandidaten für mitglied_suchen: Discord-Suche (Namensanfang, mit Limit)
 * plus der Mitglieder-Cache für Treffer in der Namensmitte — nie die ganze Liste laden.
 * Wer den Kanal der Nachricht nicht sehen kann, fällt raus (in Threads gilt der Thread;
 * private Threads nur für Mitglieder des Threads). Die Auswahl macht findMembers.
 * Rückgabe [{ id, name }]. Wirft, wenn die Discord-Suche scheitert.
 */
export async function searchMemberTargets(message, query, botUserId) {
  const q = memberQuery(query);
  const guild = message?.guild;
  if (!q || !guild) return [];
  const channel = message.channel;
  const byId = new Map();
  const found = await guild.members.search({ query: q, limit: DISCORD_SEARCH_LIMIT });
  for (const m of found?.values?.() ?? []) byId.set(m.id, m);
  for (const m of guild.members.cache?.values?.() ?? []) if (!byId.has(m.id)) byId.set(m.id, m);

  // Erst nach Namen filtern, dann die Kanalsicht prüfen (der Cache kann groß sein).
  const list = [...byId.values()]
    .map((m) => ({
      member: m,
      id: m.id,
      name: m.displayName ?? m.nickname ?? m.user?.globalName ?? m.user?.username,
      nick: m.nickname ?? null,
      globalName: m.user?.globalName ?? null,
      username: m.user?.username ?? null,
      bot: Boolean(m.user?.bot),
    }))
    .filter((e) => memberRank(e, q) !== null);
  if (!list.length) return [];

  const threadMembers = channel?.type === PRIVATE_THREAD ? new Set((await channel.members.fetch()).keys()) : null;
  for (const e of list) {
    if (threadMembers && !threadMembers.has(e.id)) { e.canView = false; continue; }
    try { e.canView = Boolean(channel?.permissionsFor?.(e.member)?.has('ViewChannel')); } catch { e.canView = false; }
  }
  return findMembers(list, q, { authorId: message.author?.id, botId: botUserId });
}
