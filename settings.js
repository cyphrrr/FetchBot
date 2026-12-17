// Laufzeit-Einstellungen (Live-Ansage-Mention + Rollenverteiler + Chat-Brücke +
// Clip-Feed + Geburtstagskalender). Liegt als
// settings.json im data/-Mount neben commands.json und überlebt damit Rebuilds.
// Erweiterbar: weitere Felder einfach in normalizeSettings ergänzen.
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { parseEmoji } from './emoji.js';
import { REPLY_KINDS } from './ai-guard.js';
import { cleanPersona, DEFAULT_PERSONA, PERSONA_MAX, cleanKnowledge, KNOWLEDGE_MAX } from './ai-prompt.js';
import { normalizeResearchDomain, RESEARCH_DOMAINS_MAX, RESEARCH_LINK_MODES, RESEARCH_LINKS_MAX } from './ai-tools.js';

export const MENTION_OFF = 'off';
export const MENTION_EVERYONE = 'everyone';

/** Prüft/normalisiert die Mention: 'off' | 'everyone' | Rollen-ID. Wirft bei Unfug. */
export function normalizeMention(value) {
  if (value == null || value === '' || value === MENTION_OFF) return MENTION_OFF;
  if (value === MENTION_EVERYONE) return MENTION_EVERYONE;
  const str = String(value).trim();
  if (/^\d{5,25}$/.test(str)) return str; // Discord-Rollen-ID (Snowflake)
  throw new Error('Mention muss "off", "everyone" oder eine Rollen-ID (nur Ziffern) sein');
}

// --- Rollenverteiler (Reaction-Roles) ---
// Ein Verteiler = eine Nachricht mit mehreren Emoji→Rolle-Zuordnungen. Mehrere
// Verteiler leben als Liste in settings.roleDistributors. Ein Verteiler:
//   { id, name, channelId, messageId, title, text, mappings:[{emoji, roleId}] }
// Discord-Limits als Obergrenze: Embed-Titel 256, Beschreibung 4096 (Puffer 4000).
const DIST_LIMITS = { name: 100, channelId: 200, messageId: 200, title: 256, text: 4000, emoji: 200, roleId: 200 };

// Neutrale Vorlage, falls beim Migrieren einer alten Einzel-Config kein eigener
// Titel/Text vorlag. {emoji} wird dabei fest eingesetzt. Betrifft nur Uralt-
// Installs; frische Deployments sehen das nie.
const LEGACY_TITLE = 'Rollen-Auswahl';
const LEGACY_TEXT =
  'Reagiere mit {emoji} auf diese Nachricht, um die Rolle zu bekommen.\n\n' +
  'Reaktion wieder entfernen nimmt die Rolle weg.';

const str = (v, max) => (v == null ? '' : String(v).trim().slice(0, max));
function newDistId() { return 'd_' + randomBytes(8).toString('hex'); }

/**
 * Emoji→Rolle-Zuordnungen. Unvollständige (Emoji oder Rolle leer) und doppelte
 * (gleiches Emoji) fliegen raus — sonst würde die zweite Zeille nie greifen.
 */
export function normalizeMappings(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const m of raw) {
    if (!m || typeof m !== 'object') continue;
    const emoji = str(m.emoji, DIST_LIMITS.emoji);
    const roleId = str(m.roleId, DIST_LIMITS.roleId);
    if (!emoji || !roleId) continue;
    const p = parseEmoji(emoji);
    const key = p.custom ? `c:${p.id}` : `u:${p.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ emoji, roleId });
  }
  return out;
}

/**
 * Ein Rollenverteiler. Bewusst tolerant (getrimmte Strings, Länge gekappt) — die
 * echte Prüfung (Kanal/Emoji/Rolle brauchbar?) passiert erst beim Posten bzw. im
 * Reaction-Handler. Fehlt die id, wird eine neue vergeben (bleibt danach stabil).
 */
export function normalizeDistributor(raw) {
  const d = raw && typeof raw === 'object' ? raw : {};
  const id = typeof d.id === 'string' && d.id.trim() ? d.id.trim().slice(0, 64) : newDistId();
  return {
    id,
    name: str(d.name, DIST_LIMITS.name) || 'Rollenverteiler',
    channelId: str(d.channelId, DIST_LIMITS.channelId),
    messageId: str(d.messageId, DIST_LIMITS.messageId),
    title: str(d.title, DIST_LIMITS.title),
    text: str(d.text, DIST_LIMITS.text),
    mappings: normalizeMappings(d.mappings),
  };
}

/** Alte Einzel-Config (settings.reactionRole) -> ein Verteiler "Themenwoche". */
function migrateLegacyReactionRole(rr) {
  const r = rr && typeof rr === 'object' ? rr : {};
  const emoji = r.emoji && r.emoji !== 'EMOJI' ? str(r.emoji, DIST_LIMITS.emoji) : '';
  const roleId = r.roleId && r.roleId !== 'ROLLEN_ID' ? str(r.roleId, DIST_LIMITS.roleId) : '';
  const mappings = emoji && roleId ? [{ emoji, roleId }] : [];
  // {emoji} fest einsetzen, da das Feld im neuen Modell nicht mehr existiert.
  const sub = (s) => String(s).replaceAll('{emoji}', emoji || '🎓');
  return normalizeDistributor({
    name: 'Themenwoche',
    channelId: r.channelId,
    messageId: r.messageId,
    title: sub(r.title != null ? r.title : LEGACY_TITLE),
    text: sub(r.text != null ? r.text : LEGACY_TEXT),
    mappings,
  });
}

/** Liste der Rollenverteiler aus dem Rohobjekt (inkl. Migration der Alt-Config). */
export function normalizeDistributors(rawSettings) {
  const s = rawSettings && typeof rawSettings === 'object' ? rawSettings : {};
  if (Array.isArray(s.roleDistributors)) return s.roleDistributors.map(normalizeDistributor);
  // Einmalige Migration: alte settings.reactionRole -> ein Verteiler. Nach dem
  // ersten Speichern steht roleDistributors in der Datei, reactionRole verschwindet.
  if (s.reactionRole && typeof s.reactionRole === 'object') return [migrateLegacyReactionRole(s.reactionRole)];
  return [];
}

// --- Chat-Brücke Twitch <-> Discord ---
// { enabled, channelId } — welcher Discord-Kanal mit dem Twitch-Chat verbunden ist.
// Standard: aus. Das Twitch-Token liegt NICHT hier, sondern in twitch-bridge-token.json.

/** Prüft/normalisiert die Brücken-Einstellung. Tolerant, wirft nicht. */
export function normalizeChatBridge(raw) {
  const b = raw && typeof raw === 'object' ? raw : {};
  const channelId = str(b.channelId, 30);
  return {
    enabled: b.enabled === true,
    channelId: /^\d{5,25}$/.test(channelId) ? channelId : '',
  };
}

// --- Clip-Feed: neue Twitch-Clips in einen Discord-Kanal ---
// { enabled, login, channelId, delayMinutes, template }. Standard: aus.
// Der Zustand (gepostete/wartende Clips) liegt NICHT hier, sondern in clip-feed.json.
export const CLIP_PLACEHOLDERS = ['{titel}', '{ersteller}', '{url}'];
export const CLIP_DEFAULT_TEMPLATE = '🎬 Neuer Clip von **{ersteller}**: {titel}\n{url}';
export const CLIP_TEMPLATE_MAX = 1500;
export const CLIP_DELAY_MAX = 1440; // Minuten (24 Stunden)
const TWITCH_LOGIN_RULE = /^[a-z0-9_]{1,25}$/;

/**
 * Twitch-Login streng prüfen (Panel). Nimmt auch einen eingefügten Kanal-Link
 * (twitch.tv/name) an. Leer ist erlaubt (= kein Kanal). Wirft mit deutscher Meldung.
 */
export function parseTwitchLogin(raw) {
  let s = String(raw ?? '').trim().toLowerCase();
  s = s.replace(/^(?:https?:\/\/)?(?:www\.|m\.)?twitch\.tv\//, '').replace(/^@/, '').replace(/[/?#].*$/, '');
  if (s && !TWITCH_LOGIN_RULE.test(s)) throw new Error('Twitch-Kanal: nur der Login-Name (a-z, 0-9, _), z.B. meinkanal');
  return s;
}

/** Verzögerung in Minuten streng prüfen (Panel). Wirft mit deutscher Meldung. */
export function parseClipDelay(raw) {
  const n = raw === '' || raw == null ? 0 : Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > CLIP_DELAY_MAX) throw new Error(`Verzögerung: ganze Minuten von 0 bis ${CLIP_DELAY_MAX}`);
  return n;
}

/** Nachrichtenvorlage streng prüfen (Panel). Leer = Standardtext. Wirft mit deutscher Meldung. */
export function parseClipTemplate(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return CLIP_DEFAULT_TEMPLATE;
  if (s.length > CLIP_TEMPLATE_MAX) throw new Error(`Vorlage ist länger als ${CLIP_TEMPLATE_MAX} Zeichen`);
  if (!s.includes('{url}')) throw new Error('Vorlage: {url} fehlt — dort steht der Link zum Clip');
  return s;
}

/** Prüft/normalisiert die Clip-Feed-Einstellung. Tolerant, wirft nicht. */
export function normalizeClipFeed(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const tryParse = (fn, v, fallback) => { try { return fn(v); } catch { return fallback; } };
  const channelId = str(c.channelId, 30);
  return {
    enabled: c.enabled === true,
    login: tryParse(parseTwitchLogin, c.login, ''),
    channelId: /^\d{5,25}$/.test(channelId) ? channelId : '',
    delayMinutes: tryParse(parseClipDelay, c.delayMinutes, 0),
    template: tryParse(parseClipTemplate, c.template, CLIP_DEFAULT_TEMPLATE),
  };
}

// --- Geburtstagskalender ---
// { channelId, mention, hour, messages, gifs, lastRun, promptChannelId, promptMessageId }
// — wohin und wann gratuliert wird, mit welchen Grüßen/GIFs (je Ansage zufällig
// einer), plus wo die Eintrage-Nachricht steht.
// Die Geburtstage selbst liegen in birthdays.json, hier nur Einstellung + Zustand.
// lastRun ("YYYY-MM-DD") ist der zuletzt erledigte Tag: Grundlage dafür, dass
// nichts doppelt und nichts verpasst wird (siehe birthday-schedule.js).
export const BIRTHDAY_PLACEHOLDER = '{user}';
export const BIRTHDAY_DEFAULT_HOUR = 9;
export const BIRTHDAY_MESSAGE_MAX = 1500;
export const BIRTHDAY_MESSAGES_MAX = 30;
export const BIRTHDAY_GIFS_MAX = 50;
const GIF_URL_MAX = 500;

// Formuliert so, dass sie auch mit mehreren Namen passen ("@A und @B").
export const BIRTHDAY_DEFAULT_MESSAGES = [
  '🎉 Alles Gute zum Geburtstag, {user}! 🎂',
  '🎂 Happy Birthday, {user}! Lasst euch heute ordentlich feiern! 🥳',
  '🥳 Geburtstag! {user} — Kuchen für alle und die besten Wünsche von uns! 🍰',
  '🎈 Hoch die Tassen auf {user}! Alles Liebe zum Geburtstag! 🎉',
  '🎁 Herzlichen Glückwunsch, {user}! Auf ein großartiges neues Lebensjahr! ✨',
  '🍰 Heute wird gefeiert: Alles Gute zum Geburtstag, {user}! 🎊',
  '🎊 Geburtstagsalarm! {user}, wir wünschen einen richtig schönen Tag! 🎂',
  '✨ Die ganze Community gratuliert {user} zum Geburtstag! 🎉',
];

// Start-Auswahl (Giphy, direkte Bild-Links). Im Panel frei änderbar.
export const BIRTHDAY_DEFAULT_GIFS = [
  'VyB31XTqZNJhFRZNyl', // Torte mit Kerzen und Ballons
  'TSpM3iivfaVfH5zjAC', // Party-Hamster mit Hütchen
  '3ohhwmQ0xIg8W3pHd6', // Schriftzug vor Feuerwerk
  's4LzrsdXzm9MYVSzw8', // tanzende Katze auf einer Party
  'OXY6TyrhUNdlu', // Hund auf dem Trampolin
  'TbyAOtYa4ywrSpvjtm', // "Have a happy birthday"
  'NspG4nRIcgUO35f40p', // Schriftzug mit Konfetti
].map((id) => `https://media.giphy.com/media/${id}/giphy.gif`);

/** Rohe Liste (Array oder Text mit einem Eintrag pro Zeile) -> getrimmte, nicht-leere Zeilen. */
function toLines(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/\r?\n/) : [];
  return list.map((v) => String(v ?? '').trim()).filter(Boolean);
}

/**
 * Grüße streng prüfen (Panel). Wirft mit deutscher Meldung. Doppelte fliegen raus.
 * Jeder Gruß braucht {user} — dort erscheint das Geburtstagskind.
 */
export function parseBirthdayMessages(raw) {
  const list = [...new Set(toLines(raw))];
  if (!list.length) throw new Error('Mindestens ein Gruß wird gebraucht');
  if (list.length > BIRTHDAY_MESSAGES_MAX) throw new Error(`Höchstens ${BIRTHDAY_MESSAGES_MAX} Grüße`);
  list.forEach((msg, i) => {
    if (msg.length > BIRTHDAY_MESSAGE_MAX) throw new Error(`Gruß ${i + 1} ist länger als ${BIRTHDAY_MESSAGE_MAX} Zeichen`);
    if (!msg.includes(BIRTHDAY_PLACEHOLDER)) throw new Error(`Gruß ${i + 1}: ${BIRTHDAY_PLACEHOLDER} fehlt — dort erscheint das Geburtstagskind`);
  });
  return list;
}

/**
 * Ein GIF-Link -> direkte Bild-URL, die Discord im Embed anzeigt, oder null.
 *   - Giphy-Seite (giphy.com/gifs/name-ID) -> media.giphy.com/media/ID/giphy.gif
 *   - sonst: https-Link, der direkt auf ein Bild zeigt (.gif/.webp/.png/.jpg),
 *     z.B. media.tenor.com/... oder media.giphy.com/...
 */
export function normalizeGifUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s || s.length > GIF_URL_MAX) return null;
  let url;
  try { url = new URL(s); } catch { return null; }
  if (url.protocol !== 'https:') return null;
  const giphyPage = /^(?:www\.)?giphy\.com$/.test(url.hostname) && /^\/gifs\/(?:[\w-]*-)?([A-Za-z0-9]+)\/?$/.exec(url.pathname);
  if (giphyPage) return `https://media.giphy.com/media/${giphyPage[1]}/giphy.gif`;
  if (/\.(gif|webp|png|jpe?g)$/i.test(url.pathname)) return url.href;
  return null;
}

/** GIF-Links streng prüfen (Panel). Leer ist erlaubt (= ohne GIF). Wirft bei unbrauchbaren Links. */
export function parseBirthdayGifs(raw) {
  const lines = toLines(raw);
  const out = [];
  lines.forEach((line, i) => {
    const url = normalizeGifUrl(line);
    if (!url) throw new Error(`GIF ${i + 1} ist kein direkter Bild-Link (https, endet auf .gif) und keine Giphy-Seite: ${line.slice(0, 80)}`);
    if (!out.includes(url)) out.push(url);
  });
  if (out.length > BIRTHDAY_GIFS_MAX) throw new Error(`Höchstens ${BIRTHDAY_GIFS_MAX} GIFs`);
  return out;
}

/**
 * Zufällig einen Eintrag wählen; nach Möglichkeit nicht denselben wie `avoid`
 * (damit nicht zweimal hintereinander derselbe Gruß kommt).
 */
export function pickRandom(list, avoid = undefined, random = Math.random) {
  if (!list?.length) return undefined;
  const pool = list.length > 1 && list.includes(avoid) ? list.filter((v) => v !== avoid) : list;
  return pool[Math.floor(random() * pool.length)];
}

/**
 * Prüft/normalisiert die Geburtstags-Einstellung. Tolerant (wirft nicht) — eine
 * kaputte Mention fällt auf 'off', eine kaputte Stunde auf den Default. Strenge
 * Prüfung beim Speichern aus dem Panel macht index.js (setBirthdaySettings).
 */
export function normalizeBirthdaySettings(raw) {
  const b = raw && typeof raw === 'object' ? raw : {};
  const channelId = str(b.channelId, 30);
  let mention;
  try { mention = normalizeMention(b.mention); } catch { mention = MENTION_OFF; }
  const hour = Number(b.hour);
  // Tolerant: unbrauchbare Einträge fallen raus statt den Start zu blockieren.
  // Alte settings.json mit einem einzelnen "message": die bleibt als erster Gruß,
  // die Start-Auswahl kommt dazu (sonst gäbe es nach dem Update keine Abwechslung).
  const legacy = !Array.isArray(b.messages) && typeof b.message === 'string' && b.message.trim();
  const messages = toLines(Array.isArray(b.messages) ? b.messages : legacy ? [b.message, ...BIRTHDAY_DEFAULT_MESSAGES] : [])
    .filter((m) => m.length <= BIRTHDAY_MESSAGE_MAX && m.includes(BIRTHDAY_PLACEHOLDER))
    .slice(0, BIRTHDAY_MESSAGES_MAX);
  const gifs = [...new Set(toLines(b.gifs).map(normalizeGifUrl).filter(Boolean))].slice(0, BIRTHDAY_GIFS_MAX);
  const lastRun = str(b.lastRun, 10);
  const snowflake = (v) => { const s = str(v, 30); return /^\d{5,25}$/.test(s) ? s : ''; };
  return {
    channelId: /^\d{5,25}$/.test(channelId) ? channelId : '',
    // Wo die Eintrage-Nachricht (Knopf "Geburtstag eintragen") steht — damit ein
    // erneutes Posten die alte ersetzt statt eine zweite daneben zu stellen.
    promptChannelId: snowflake(b.promptChannelId),
    promptMessageId: snowflake(b.promptMessageId),
    mention,
    hour: Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : BIRTHDAY_DEFAULT_HOUR,
    messages: messages.length ? [...new Set(messages)] : [...BIRTHDAY_DEFAULT_MESSAGES],
    // Kein "gifs"-Feld = frische/alte Installation -> Start-Auswahl. Eine bewusst
    // geleerte Liste ([]) bleibt leer (dann ohne GIF).
    gifs: Array.isArray(b.gifs) ? gifs : [...BIRTHDAY_DEFAULT_GIFS],
    lastRun: /^\d{4}-\d{2}-\d{2}$/.test(lastRun) ? lastRun : '',
  };
}

// --- KI-Stimme (optional, braucht ANTHROPIC_API_KEY) ---
// { mentionReplies, birthday, live, ..., jukebox, jukeboxUserLimit, jukeboxDailyLimit, name, persona, perMinute, cooldownSeconds,
//   dailyLimit, replies: { theft, hate, tooLong, error } }
// Standard: alles aus — erst im Panel einschalten. name leer = Discord-Name des Bots.
// Persona und eigene Konter sind Ton und Charakter; die festen Regeln stehen im
// Code (ai-prompt.js) und sind hier bewusst nicht einstellbar.
export const AI_LIMITS = {
  name: 40, persona: PERSONA_MAX, reply: 200, replies: 20, channels: 50,
  perMinute: [1, 30], cooldownSeconds: [0, 600], dailyLimit: [1, 100_000],
  jukeboxUserLimit: [1, 1000], jukeboxDailyLimit: [1, 10_000],
  knowledge: KNOWLEDGE_MAX, researchDomains: RESEARCH_DOMAINS_MAX, researchDailyLimit: [1, 1000],
  researchLinksMax: [1, RESEARCH_LINKS_MAX],
};
// Jukebox: eine YouTube-Suche kostet 100 Einheiten, das Standard-Kontingent sind 10.000
// am Tag (rund 100 Suchen). 90 lässt Luft; wer mehr Kontingent hat, stellt höher.
export const AI_DEFAULTS = { perMinute: 4, cooldownSeconds: 10, dailyLimit: 200, jukeboxUserLimit: 10, jukeboxDailyLimit: 90, researchDailyLimit: 30, researchLinksMax: 1 };

const intIn = (v, [min, max], fallback) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};

/** Eigene Konter-Varianten: pro Art eine Liste (oder Text, eine Zeile pro Variante). */
function normalizeAiReplies(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const kind of REPLY_KINDS) {
    out[kind] = [...new Set(toLines(r[kind]).filter((l) => l.length <= AI_LIMITS.reply))].slice(0, AI_LIMITS.replies);
  }
  return out;
}

/** Kanal-IDs (Discord-Snowflakes), ohne Doppelte; alles andere fliegt still raus. */
function normalizeAiChannels(raw) {
  return [...new Set(toLines(raw).filter((id) => /^\d{17,20}$/.test(id)))].slice(0, AI_LIMITS.channels);
}

/** Freigabeliste der Recherche: nur gültige Hostnamen, ohne Doppelte; der Rest fliegt still raus. */
export function normalizeResearchDomains(raw) {
  const hosts = toLines(raw).map(normalizeResearchDomain).filter(Boolean);
  return [...new Set(hosts)].slice(0, AI_LIMITS.researchDomains);
}

/** Prüft/normalisiert die KI-Einstellung. Tolerant (wirft nicht). */
export function normalizeAiSettings(raw) {
  const a = raw && typeof raw === 'object' ? raw : {};
  return {
    mentionReplies: a.mentionReplies === true,
    // Kanäle, in denen der Bot auf Erwähnungen antwortet (Threads zählen zu ihrem Kanal).
    // Leer = überall.
    channels: normalizeAiChannels(a.channels),
    birthday: a.birthday === true,
    live: a.live === true,
    // Darf die KI bei Erwähnungen Geburtstage nachschlagen (nur Tag + Monat, nie das Jahr)?
    birthdayLookup: a.birthdayLookup === true,
    // Darf die KI bei Erwähnungen nachsehen, ob der Twitch-Kanal live ist (Titel, Spiel)?
    liveLookup: a.liveLookup === true,
    // Darf die KI ein Ziel per Namen in der Mitgliederliste suchen (ohne @) und auf Wunsch
    // genau eine Person aus der Zielliste in ihrer Antwort anpingen?
    memberSearch: a.memberSearch === true,
    // Jukebox: Musikwünsche per YouTube-Suche (braucht YOUTUBE_API_KEY). Nur in Kanälen,
    // in denen der KI-Chat ohnehin antwortet. Limits zählen nur echte API-Suchen.
    jukebox: a.jukebox === true,
    jukeboxUserLimit: intIn(a.jukeboxUserLimit, AI_LIMITS.jukeboxUserLimit, AI_DEFAULTS.jukeboxUserLimit),
    jukeboxDailyLimit: intIn(a.jukeboxDailyLimit, AI_LIMITS.jukeboxDailyLimit, AI_DEFAULTS.jukeboxDailyLimit),
    // Server-Wissen: Fakten vom Team (FAQ, Regeln, Termine), geht bei jeder Erwähnung mit.
    // Nur das Panel schreibt es; die KI liest es nur.
    knowledge: typeof a.knowledge === 'string' ? cleanKnowledge(a.knowledge) : '',
    // Recherche im Web, nur auf Seiten der Freigabeliste (ohne Liste kein Werkzeug).
    research: a.research === true,
    researchDomains: normalizeResearchDomains(a.researchDomains),
    researchDailyLimit: intIn(a.researchDailyLimit, AI_LIMITS.researchDailyLimit, AI_DEFAULTS.researchDailyLimit),
    // Links aus der Recherche: 'aus' (Standard, auch für alte Einstellungen), 'nachfrage'
    // (nur auf ausdrücklichen Wunsch) oder 'immer' (passende Quelle als Link anhängen).
    // Verlinkt werden nur Treffer von Seiten der Freigabeliste, höchstens researchLinksMax.
    researchLinks: RESEARCH_LINK_MODES.includes(a.researchLinks) ? a.researchLinks : 'aus',
    researchLinksMax: intIn(a.researchLinksMax, AI_LIMITS.researchLinksMax, AI_DEFAULTS.researchLinksMax),
    name: str(a.name, AI_LIMITS.name).replace(/[\r\n"]/g, ''),
    persona: typeof a.persona === 'string' ? cleanPersona(a.persona) : DEFAULT_PERSONA,
    perMinute: intIn(a.perMinute, AI_LIMITS.perMinute, AI_DEFAULTS.perMinute),
    cooldownSeconds: intIn(a.cooldownSeconds, AI_LIMITS.cooldownSeconds, AI_DEFAULTS.cooldownSeconds),
    dailyLimit: intIn(a.dailyLimit, AI_LIMITS.dailyLimit, AI_DEFAULTS.dailyLimit),
    replies: normalizeAiReplies(a.replies),
  };
}

/** Rohobjekt -> geprüftes Settings-Objekt. */
export function normalizeSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    mention: normalizeMention(s.mention),
    roleDistributors: normalizeDistributors(s),
    chatBridge: normalizeChatBridge(s.chatBridge),
    clipFeed: normalizeClipFeed(s.clipFeed),
    birthday: normalizeBirthdaySettings(s.birthday),
    ai: normalizeAiSettings(s.ai),
  };
}

/**
 * Lädt settings.json. Fehlt die Datei, wird aus fallbackMention (dem Env-Default
 * MENTION_ROLE_ID) geseedet. Kaputte Datei oder unbrauchbarer Default -> 'off'
 * plus Fehlermeldung, damit der Bot nie am Start scheitert.
 */
export function loadSettings(file, fallbackMention) {
  // Über normalizeSettings bauen, damit der Fallback IMMER die volle Form hat
  // (inkl. leerer roleDistributors) — sonst wären die Felder beim allerersten
  // Start ohne Datei undefined. normalizeMention ist das Einzige, das werfen kann.
  let fallback;
  try {
    fallback = normalizeSettings({ mention: fallbackMention });
  } catch {
    fallback = normalizeSettings({ mention: MENTION_OFF });
  }

  if (!existsSync(file)) return { settings: fallback, error: null };

  try {
    return { settings: normalizeSettings(JSON.parse(readFileSync(file, 'utf8'))), error: null };
  } catch (err) {
    return { settings: fallback, error: `settings.json unlesbar oder ungültig: ${err.message}` };
  }
}

/** Schreibt atomar (tmp + rename), Fallback direkt. Gibt das geprüfte Objekt zurück. */
export function saveSettings(file, settings) {
  const clean = normalizeSettings(settings);
  const json = JSON.stringify(clean, null, 2);
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, json);
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, json);
  }
  return clean;
}
