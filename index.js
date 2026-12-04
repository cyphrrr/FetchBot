import {
  Client, GatewayIntentBits, Partials, ChannelType, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ApplicationCommandOptionType, ModalBuilder, LabelBuilder, TextInputBuilder, TextInputStyle, MessageFlags,
} from 'discord.js';
import express from 'express';
import { existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadCommands, saveCommands, safeEqual, TARGET_TOKEN, TARGET_OPTION } from './store.js';
import {
  loadSettings, saveSettings, normalizeMention, normalizeDistributor, normalizeChatBridge,
  BIRTHDAY_PLACEHOLDER, BIRTHDAY_MESSAGE_MAX,
} from './settings.js';
import {
  loadBirthdays, saveBirthdays, validateBirthday, toDateString, formatDate, parseDayKey,
  parseBirthdayInput, toInputString,
} from './birthdays.js';
import { createBirthdayScheduler } from './birthday-schedule.js';
import { emojiMatches } from './emoji.js';
import { createTwitchClient, buildLiveEmbed, parseHexColor } from './twitch.js';
import { createAdminServer } from './admin.js';
import { createTwitchAuth } from './twitch-auth.js';
import { createChatBridge } from './chat-bridge.js';

// --- Konfiguration (alles über Env, nichts hardcodiert) ---
const {
  DISCORD_BOT_TOKEN,
  // Optional: Ziel-Channel der Live-Ansage (/notify). Nur nötig, wenn der
  // Twitch-Notify-Endpoint genutzt wird — ein reiner Command-/Reaction-Role-Bot
  // läuft auch ohne. Fehlt er, antwortet /notify mit einem klaren Fehler.
  DISCORD_CHANNEL_ID = '',
  HTTP_PORT = '3010',
  // Optional: Start-Default für die Live-Ansage-Mention. "everyone" -> @everyone,
  // sonst eine Rollen-ID. Gilt nur solange keine settings.json existiert — danach
  // gewinnt die im Panel gesetzte Einstellung.
  MENTION_ROLE_ID = '',
  // Optional: ohne Guild-ID werden keine Slash-Befehle registriert.
  DISCORD_GUILD_ID = '',
  // Optional: nur nötig für /live.
  TWITCH_CLIENT_ID = '',
  TWITCH_CLIENT_SECRET = '',
  TWITCH_LOGIN = '',
  // Optional: Chat-Brücke Twitch <-> Discord. Rücksprung-Adresse nach dem
  // Twitch-Login des Bot-Accounts, exakt wie in der Twitch-Konsole eingetragen,
  // z.B. https://bot.example.de/twitch/callback. Braucht zusätzlich die
  // drei Twitch-Werte oben und das Admin-Panel.
  TWITCH_REDIRECT_URI = '',
  // --- Branding (white-label): eigener Name/Emoji/Akzentfarbe pro Deployment ---
  // BRAND_NAME überschreibt den Panel-Titel (leer = der live gelesene Bot-Name).
  // BRAND_EMOJI ist das Icon im Panel-Header/Login. EMBED_COLOR färbt alle Embeds.
  BRAND_NAME = '',
  BRAND_EMOJI = '🤖',
  EMBED_COLOR = '',
  // Optional: user-sichtbare /live-Texte überschreiben ({streamer}-Platzhalter).
  LIVE_OFFLINE_MESSAGE = '',
  LIVE_ERROR_MESSAGE = '',
  LIVE_EMBED_TEXT = '',
  LIVE_BUTTON_LABEL = '',
  // Optional: Admin-Panel. Ohne Passwort bleibt es aus.
  ADMIN_PASSWORD = '',
  ADMIN_PORT = '7855',
  // Optional: nur setzen, wenn das Panel hinter einem Reverse Proxy laeuft.
  // Sonst zaehlt die Login-Bremse alle Anfragen unter der Proxy-IP. Siehe .env.example.
  ADMIN_TRUST_PROXY = '',
  // Optional: schützt /notify. Leer = offen (nur intern erreichbar, siehe README).
  NOTIFY_TOKEN = '',
  // Optional: Kanal für Geburtstags-Glückwünsche. Gilt, solange im Panel kein
  // Kanal gewählt ist — so läuft der Kalender auch ganz ohne Admin-Panel.
  BIRTHDAY_CHANNEL_ID = '',
} = process.env;

// Nur der Bot-Token ist wirklich Pflicht — ohne ihn kann der Bot sich nicht
// verbinden. Alles andere ist optional und schaltet einzelne Features zu.
if (!DISCORD_BOT_TOKEN) {
  console.error('[fatal] Env-Variable DISCORD_BOT_TOKEN fehlt');
  process.exit(1);
}

const ACCENT_COLOR = parseHexColor(EMBED_COLOR, 0x9146ff);

// Textbefehle liegen ausserhalb des Images (data/-Mount), damit Aenderungen
// Rebuilds ueberleben. Fehlt die Datei dort, wird die mitgelieferte kopiert.
const BUNDLED_COMMANDS = fileURLToPath(new URL('./commands.json', import.meta.url));
const COMMANDS_FILE = process.env.COMMANDS_FILE || BUNDLED_COMMANDS;

if (COMMANDS_FILE !== BUNDLED_COMMANDS && !existsSync(COMMANDS_FILE) && existsSync(BUNDLED_COMMANDS)) {
  try {
    mkdirSync(dirname(COMMANDS_FILE), { recursive: true });
    copyFileSync(BUNDLED_COMMANDS, COMMANDS_FILE);
    console.log(`[commands] ${COMMANDS_FILE} aus dem Image initialisiert`);
  } catch (err) {
    console.error(`[commands] Konnte ${COMMANDS_FILE} nicht anlegen: ${err.message}`);
  }
}

// Laufzeit-Einstellungen (Live-Ansage-Mention) neben commands.json. MENTION_ROLE_ID
// aus der .env ist nur der Startwert, solange keine settings.json existiert; danach
// gewinnt die Datei (im Panel änderbar, ohne Rebuild).
const SETTINGS_FILE = process.env.SETTINGS_FILE || join(dirname(COMMANDS_FILE), 'settings.json');
const settingsLoad = loadSettings(SETTINGS_FILE, MENTION_ROLE_ID);
if (settingsLoad.error) console.error(`[settings] ${settingsLoad.error}`);
let settings = settingsLoad.settings;

// Geburtstage (nur Tag + Monat) ebenfalls im data/-Mount, eigene Datei, weil die
// Liste mit der Community wächst und nicht bei jeder Einstellung neu geschrieben
// werden soll.
const BIRTHDAYS_FILE = process.env.BIRTHDAYS_FILE || join(dirname(COMMANDS_FILE), 'birthdays.json');
const birthdaysLoad = loadBirthdays(BIRTHDAYS_FILE);
for (const msg of birthdaysLoad.errors) console.error(`[geburtstag] ${msg}`);
let birthdays = birthdaysLoad.birthdays;

// /live braucht alle drei Twitch-Werte; fehlt einer, wird der Befehl weggelassen.
const liveEnabled = Boolean(TWITCH_CLIENT_ID && TWITCH_CLIENT_SECRET && TWITCH_LOGIN);

// Chat-Brücke: verfügbar, wenn alle Twitch-Werte + Redirect-URI + Panel da sind.
// Ob sie tatsächlich läuft, entscheidet danach das Panel (an/aus + Kanal).
const bridgeMissingEnv = Object.entries({ TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET, TWITCH_LOGIN, TWITCH_REDIRECT_URI, ADMIN_PASSWORD })
  .filter(([, v]) => !v).map(([k]) => k);
let bridgeCallbackPath = null;
if (TWITCH_REDIRECT_URI) {
  try {
    bridgeCallbackPath = new URL(TWITCH_REDIRECT_URI).pathname;
  } catch {
    console.error(`[brücke] TWITCH_REDIRECT_URI ist keine gültige URL: ${TWITCH_REDIRECT_URI}`);
    bridgeMissingEnv.push('TWITCH_REDIRECT_URI (ungültig)');
  }
}
const bridgeAvailable = bridgeMissingEnv.length === 0;

// Guilds:               Kanäle/Rollen im Cache (Panel-Dropdowns) + Interactions.
// GuildMessageReactions: liefert die Reaction-Events für die Themenwoche.
// GuildMembers:          privilegiert! Muss im Developer Portal aktiviert sein,
//                        sonst schlägt der Login fehl. Für member.roles.add/remove.
// GuildMessages +        NUR wenn die Chat-Brücke konfiguriert ist (TWITCH_REDIRECT_URI
// MessageContent:        & Co. gesetzt): der Bot muss Nachrichten im Brücken-Kanal lesen.
//                        MessageContent ist privilegiert -> im Developer Portal unter
//                        Bot -> Privileged Gateway Intents "Message Content Intent"
//                        aktivieren, sonst startet der Container nicht ("Used disallowed
//                        intents"). Ohne Brücken-Config wird er nicht angefordert.
//
// Partials: Reactions treffen auch Nachrichten, die nicht im Cache liegen (z.B. die
// Einschreibungs-Nachricht nach einem Neustart). Ohne Partials würde Discord solche
// Events verschlucken — mit Partials kommen sie an und werden bei Bedarf per fetch()
// nachgeladen (siehe handleReaction).
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessageReactions,
    GatewayIntentBits.GuildMembers,
    ...(bridgeAvailable ? [GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] : []),
  ],
  partials: [Partials.Message, Partials.Reaction, Partials.User],
});

/** Fehler mit HTTP-Status, damit eine Panel-Aktion 400/404/503 signalisieren kann. */
function httpError(status, message) {
  return Object.assign(new Error(message), { httpStatus: status });
}

const startedAt = Date.now();

// Twitch-Client nur, wenn /live aktiv ist (alle drei TWITCH_*-Werte da). Sonst null.
const twitchClient = liveEnabled
  ? createTwitchClient({ clientId: TWITCH_CLIENT_ID, clientSecret: TWITCH_CLIENT_SECRET, login: TWITCH_LOGIN })
  : null;

/** Branding fürs Panel (Name/Emoji/Akzentfarbe). Nicht sensibel, auch öffentlich abrufbar. */
function getBrand() {
  return { name: BRAND_NAME, emoji: BRAND_EMOJI, color: `#${ACCENT_COLOR.toString(16).padStart(6, '0')}` };
}

/**
 * Mention-Text + erlaubte Pings, aus der Live-Einstellung (settings.mention).
 * Ohne allowedMentions pingt Discord sonst nichts bzw. zu viel. Wird bei jeder
 * Ansage frisch gelesen, damit Panel-Änderungen ohne Neustart greifen.
 */
function buildMention() {
  const m = settings.mention;
  if (!m || m === 'off') return { content: '', allowedMentions: { parse: [] } };
  if (m === 'everyone') return { content: '@everyone', allowedMentions: { parse: ['everyone'] } };
  return { content: `<@&${m}>`, allowedMentions: { roles: [m] } };
}

/**
 * Rollen des konfigurierten Guilds fürs Panel-Dropdown: die @everyone-Rolle und
 * verwaltete Integrations-Rollen (Bots etc.) raus, nach Position sortiert.
 * Leer, solange der Bot nicht verbunden ist.
 */
function getGuildRoles() {
  if (!DISCORD_GUILD_ID) return [];
  const guild = client.guilds.cache.get(DISCORD_GUILD_ID);
  if (!guild) return [];
  return [...guild.roles.cache.values()]
    .filter((r) => r.id !== guild.id && !r.managed)
    .sort((a, b) => b.position - a.position)
    .map((r) => ({ id: r.id, name: r.name }));
}

/** Setzt die Live-Ansage-Mention (aus dem Panel) und speichert. Wirft bei Unfug. */
function setMention(value) {
  const mention = normalizeMention(value);
  settings = saveSettings(SETTINGS_FILE, { ...settings, mention });
  return settings;
}

// --- Rollenverteilung (Reaction-Roles) ---

/**
 * Text-/Ankündigungskanäle des konfigurierten Guilds fürs Panel-Dropdown.
 * Leer, solange der Bot nicht verbunden ist — dann fällt das Panel auf ein
 * ID-Eingabefeld zurück.
 */
function getTextChannels() {
  if (!DISCORD_GUILD_ID) return [];
  const guild = client.guilds.cache.get(DISCORD_GUILD_ID);
  if (!guild) return [];
  return [...guild.channels.cache.values()]
    .filter((c) => c.type === ChannelType.GuildText || c.type === ChannelType.GuildAnnouncement)
    .sort((a, b) => a.rawPosition - b.rawPosition)
    .map((c) => ({ id: c.id, name: c.name }));
}

const getDistributors = () => settings.roleDistributors;

/** Verteilerliste speichern und settings neu übernehmen. */
function saveDistributors(list) {
  settings = saveSettings(SETTINGS_FILE, { ...settings, roleDistributors: list });
  return settings.roleDistributors;
}

/** Neuen Verteiler anlegen; gibt den erzeugten (inkl. frischer id) zurück. */
function createDistributor(data) {
  // id: undefined erzwingt eine neue id in normalizeDistributor.
  const dist = normalizeDistributor({ ...(data && typeof data === 'object' ? data : {}), id: undefined });
  saveDistributors([...settings.roleDistributors, dist]);
  return dist;
}

/**
 * Bestehenden Verteiler ändern. Nur mitgeschickte Felder werden gemerged; die
 * messageId bleibt erhalten, solange sie nicht ausdrücklich mitkommt (sie wird
 * vom Posten verwaltet, nicht im Editor).
 */
function updateDistributor(id, data) {
  const list = settings.roleDistributors;
  const idx = list.findIndex((d) => d.id === id);
  if (idx < 0) throw httpError(404, 'Verteiler nicht gefunden');
  const merged = { ...list[idx], ...(data && typeof data === 'object' ? data : {}), id };
  const next = [...list];
  next[idx] = normalizeDistributor(merged);
  saveDistributors(next);
  return next[idx];
}

function deleteDistributor(id) {
  const list = settings.roleDistributors;
  if (!list.some((d) => d.id === id)) throw httpError(404, 'Verteiler nicht gefunden');
  saveDistributors(list.filter((d) => d.id !== id));
}

/** Baut das Embed eines Verteilers inkl. automatischer Emoji→Rolle-Legende. */
function buildDistributorEmbed(dist) {
  const embed = new EmbedBuilder().setColor(ACCENT_COLOR)
    .setFooter({ text: 'Reagiere unten, um dir eine Rolle zu geben.' });
  if (dist.title) embed.setTitle(dist.title);
  if (dist.text) embed.setDescription(dist.text);
  if (dist.mappings.length) {
    const legend = dist.mappings.map((m) => `${m.emoji} → <@&${m.roleId}>`).join('\n');
    embed.addFields({ name: 'Reagiere für deine Rolle', value: legend.slice(0, 1024) });
  }
  return embed;
}

/**
 * Postet die Nachricht eines Verteilers und reagiert mit jedem Emoji. Speichert die
 * neue Message-ID (ersetzt eine alte). Gibt den aktualisierten Verteiler zurück plus
 * die Emojis, die nicht als Reaktion gesetzt werden konnten. Wirft mit httpStatus.
 */
async function postDistributor(id) {
  if (!client.isReady()) throw httpError(503, 'Bot ist noch nicht mit Discord verbunden');
  const dist = settings.roleDistributors.find((d) => d.id === id);
  if (!dist) throw httpError(404, 'Verteiler nicht gefunden');
  if (!dist.channelId) throw httpError(400, 'Kein Kanal konfiguriert');
  if (dist.mappings.length === 0) throw httpError(400, 'Keine Emoji→Rolle-Zuordnung konfiguriert');
  if (!dist.title && !dist.text) throw httpError(400, 'Titel und Text sind leer');

  const channel = await client.channels.fetch(dist.channelId).catch(() => null);
  if (!channel?.isTextBased()) throw httpError(400, `Kanal ${dist.channelId} ist kein Textkanal (oder Bot hat keinen Zugriff)`);

  // allowedMentions leer: die Rollen-Erwähnungen in der Legende sollen nicht pingen.
  const msg = await channel.send({ embeds: [buildDistributorEmbed(dist)], allowedMentions: { parse: [] } });

  // Mit jedem Emoji reagieren; ein einzelnes ungültiges soll die anderen nicht kippen.
  const failed = [];
  for (const m of dist.mappings) {
    try { await msg.react(m.emoji); } catch { failed.push(m.emoji); }
  }

  const updated = updateDistributor(id, { messageId: msg.id }); // speichert
  console.log(`[rollen] "${dist.name}" -> Nachricht ${msg.id} in #${channel.name ?? dist.channelId} ` +
    `(${dist.mappings.length - failed.length}/${dist.mappings.length} Reaktionen gesetzt)`);
  return { distributor: updated, failed };
}

/**
 * Gemeinsamer Handler für Hinzufügen/Entfernen einer Reaktion. Sucht den Verteiler
 * zur Nachricht und darin die Emoji→Rolle-Zuordnung, vergibt/entzieht die Rolle.
 * Liest die Verteilerliste bei jedem Event frisch, damit Panel-Änderungen ohne
 * Neustart greifen. Fängt alles ab: fehlende Rechte/unbekannte Member stoppen den
 * Bot nie.
 */
async function handleReaction(reaction, user, add) {
  try {
    // message.id und emoji sind auch bei Partials schon da — erst billig filtern,
    // bevor wir für fremde Reaktionen überhaupt etwas nachladen.
    const messageId = reaction.message.id;
    const dist = settings.roleDistributors.find((d) => d.messageId && d.messageId === messageId);
    if (!dist) return;
    const mapping = dist.mappings.find((m) => emojiMatches(reaction.emoji, m.emoji));
    if (!mapping) return;

    // Ab hier ist es unsere Nachricht: Partials auflösen, um an Guild/Member zu kommen.
    if (user.partial) { try { user = await user.fetch(); } catch { /* egal, Bot-Check unten */ } }
    if (user.bot) return;
    if (reaction.partial) await reaction.fetch();
    if (reaction.message.partial) await reaction.message.fetch();

    const guild = reaction.message.guild;
    if (!guild) return;
    const member = await guild.members.fetch(user.id).catch(() => null);
    if (!member) {
      console.error(`[rollen] Member ${user.id} nicht gefunden — Rolle nicht ${add ? 'vergeben' : 'entfernt'}`);
      return;
    }

    if (add) {
      await member.roles.add(mapping.roleId);
      console.log(`[rollen] Rolle ${mapping.roleId} an ${member.user.tag} vergeben (${dist.name})`);
    } else {
      await member.roles.remove(mapping.roleId);
      console.log(`[rollen] Rolle ${mapping.roleId} von ${member.user.tag} entfernt (${dist.name})`);
    }
  } catch (err) {
    // Häufigster Fall: Bot-Rolle steht nicht über der Ziel-Rolle -> Missing Permissions.
    console.error(`[rollen] Konnte Rolle nicht ${add ? 'vergeben' : 'entfernen'}: ${err.message}`);
  }
}

// --- Chat-Brücke Twitch <-> Discord ---

// Token des Bot-Accounts liegt neben settings.json im data/-Mount (nicht im Repo!).
const TWITCH_TOKEN_FILE = join(dirname(COMMANDS_FILE), 'twitch-bridge-token.json');

const twitchAuth = bridgeAvailable
  ? createTwitchAuth({
    clientId: TWITCH_CLIENT_ID,
    clientSecret: TWITCH_CLIENT_SECRET,
    redirectUri: TWITCH_REDIRECT_URI,
    tokenFile: TWITCH_TOKEN_FILE,
  })
  : null;

const bridge = twitchAuth
  ? createChatBridge({
    client,
    auth: twitchAuth,
    broadcasterLogin: TWITCH_LOGIN.toLowerCase(),
    getSettings: () => settings.chatBridge,
    webhookName: `${BRAND_NAME || 'FetchBot'} Chat-Brücke`,
  })
  : null;

/**
 * Brücken-Einstellung aus dem Panel ({enabled, channelId}) speichern und die
 * Brücke passend starten/stoppen. Wirft 400 bei Unfug.
 */
function setBridgeSettings(data) {
  const next = normalizeChatBridge({ ...settings.chatBridge, ...(data && typeof data === 'object' ? data : {}) });
  if (data?.channelId && !next.channelId) throw httpError(400, 'Ungültige Kanal-ID');
  if (next.enabled && !next.channelId) throw httpError(400, 'Erst einen Kanal wählen, dann aktivieren');
  const channels = getTextChannels();
  if (next.channelId && channels.length && !channels.some((c) => c.id === next.channelId)) {
    throw httpError(400, 'Kanal gehört nicht zum Server oder ist kein Textkanal');
  }
  settings = saveSettings(SETTINGS_FILE, { ...settings, chatBridge: next });
  bridge?.reconcile();
  return settings.chatBridge;
}

/** Alles, was das Panel-Modul "Chat-Brücke" anzeigt. */
function getBridgeState() {
  const cfg = settings.chatBridge;
  return {
    available: bridgeAvailable,
    missingEnv: bridgeMissingEnv,
    settings: cfg,
    channels: getTextChannels(),
    missingPermissions: bridge ? bridge.missingPermissions(cfg.channelId) : null,
    account: twitchAuth ? twitchAuth.info() : null,
    broadcasterLogin: TWITCH_LOGIN.toLowerCase() || null,
    runtime: bridge ? bridge.status() : null,
  };
}

if (bridge) {
  client.on('messageCreate', (message) => bridge.handleDiscordMessage(message));
  client.on('messageDelete', (message) => bridge.handleDiscordDelete(message));
}

// --- Geburtstagskalender ---

// Slash-Befehl und Panel schreiben beide birthdays.json — nacheinander, damit sich
// zwei gleichzeitige Änderungen nicht gegenseitig überschreiben. Der Mutator
// bekommt den aktuellen Stand erst innerhalb der Sperre.
let birthdayLock = Promise.resolve();
function mutateBirthdays(mutator) {
  const run = birthdayLock.then(() => {
    const next = mutator({ ...birthdays });
    birthdays = saveBirthdays(BIRTHDAYS_FILE, next);
    return birthdays;
  });
  birthdayLock = run.catch(() => {});
  return run;
}

/** Kanal aus dem Panel, sonst der Env-Default. Leer = Ansagen aus. */
const birthdayChannelId = () => settings.birthday.channelId || BIRTHDAY_CHANNEL_ID;

/** "a", "a und b", "a, b und c" */
function joinNames(list) {
  return list.length <= 1 ? list.join('') : `${list.slice(0, -1).join(', ')} und ${list[list.length - 1]}`;
}

/** Zerlegt Zeilen in Nachrichten ≤ 2000 Zeichen (Discord-Limit). */
function chunkLines(lines, max = 2000) {
  const out = [];
  let cur = '';
  for (const line of lines) {
    const next = cur ? `${cur}\n${line}` : line;
    if (next.length > max && cur) { out.push(cur); cur = line.slice(0, max); } else cur = next.slice(0, max);
  }
  if (cur) out.push(cur);
  return out;
}

/** Mention-Präfix der Geburtstags-Ansage (wie buildMention, aber eigene Einstellung). */
function birthdayMentionPrefix() {
  const m = settings.birthday.mention;
  if (!m || m === 'off') return { text: '', allowed: {} };
  if (m === 'everyone') return { text: '@everyone', allowed: { parse: ['everyone'] } };
  return { text: `<@&${m}>`, allowed: { roles: [m] } };
}

async function fetchBirthdayChannel() {
  const channelId = birthdayChannelId();
  if (!channelId) throw httpError(400, 'Kein Geburtstags-Kanal konfiguriert');
  if (!client.isReady()) throw httpError(503, 'Bot ist noch nicht mit Discord verbunden');
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased()) throw httpError(400, `Kanal ${channelId} ist kein Textkanal (oder Bot hat keinen Zugriff)`);
  return channel;
}

/**
 * Sagt die fälligen Geburtstage an. days = [{ day, userIds, belated }].
 * Wer den Server verlassen hat, wird übersprungen (kein Geister-Ping). Alles in
 * einer Sammel-Nachricht. Wirft, wenn Discord nicht erreichbar ist — dann bleibt
 * lastRun stehen und der Scheduler versucht es später erneut.
 */
async function announceBirthdays(days) {
  const channel = await fetchBirthdayChannel();
  const guild = channel.guild;
  if (!guild) throw new Error('Geburtstags-Kanal gehört zu keinem Server');

  const lines = [];
  const pinged = [];
  for (const { day, userIds, belated } of days) {
    const present = [];
    for (const id of userIds) {
      const member = await guild.members.fetch(id).catch((err) => {
        // 10007 = Unknown Member: hat den Server verlassen -> still überspringen.
        if (err?.code === 10007 || err?.code === 10013) return null;
        throw err;
      });
      if (member) present.push(id);
      else console.log(`[geburtstag] ${id} ist nicht mehr auf dem Server — übersprungen`);
    }
    if (!present.length) continue;
    pinged.push(...present);
    const names = joinNames(present.map((id) => `<@${id}>`));
    if (belated) {
      const date = parseDayKey(day);
      lines.push(`🎈 Nachträglich alles Gute an ${names} (Geburtstag am ${formatDate(toDateString(date.getMonth() + 1, date.getDate()))})!`);
    } else {
      lines.push(settings.birthday.message.replaceAll(BIRTHDAY_PLACEHOLDER, names));
    }
  }
  if (!lines.length) return;

  const prefix = birthdayMentionPrefix();
  if (prefix.text) lines.unshift(prefix.text);
  for (const content of chunkLines(lines)) {
    // Nur die Geburtstagskinder (+ ggf. die konfigurierte Rolle/@everyone) pingen.
    await channel.send({ content, allowedMentions: { users: pinged, ...prefix.allowed } });
  }
}

const birthdayScheduler = createBirthdayScheduler({
  getBirthdays: () => birthdays,
  getConfig: () => ({ hour: settings.birthday.hour, channelId: birthdayChannelId() }),
  getLastRun: () => settings.birthday.lastRun,
  setLastRun: (day) => {
    settings = saveSettings(SETTINGS_FILE, { ...settings, birthday: { ...settings.birthday, lastRun: day } });
  },
  announce: announceBirthdays,
});

/**
 * Alle Mitglieder des Servers fürs Panel-Dropdown (ohne Bots). Holt einmal die
 * komplette Liste (braucht den GuildMembers-Intent, ist eh an) und hält sie 60s.
 */
let membersFetchedAt = 0;
async function getGuildMembers() {
  if (!DISCORD_GUILD_ID || !client.isReady()) return [];
  const guild = client.guilds.cache.get(DISCORD_GUILD_ID);
  if (!guild) return [];
  if (Date.now() - membersFetchedAt > 60_000) {
    try {
      await guild.members.fetch();
      membersFetchedAt = Date.now();
    } catch (err) {
      console.error(`[geburtstag] Mitgliederliste nicht abrufbar: ${err.message}`);
    }
  }
  return [...guild.members.cache.values()]
    .filter((m) => !m.user.bot)
    .map((m) => ({ id: m.id, name: m.displayName, tag: m.user.username }))
    .sort((a, b) => a.name.localeCompare(b.name, 'de'));
}

/** Alles, was das Panel-Modul "Geburtstage" anzeigt. */
async function getBirthdayState() {
  const members = await getGuildMembers();
  const byId = new Map(members.map((m) => [m.id, m]));
  return {
    birthdays: Object.entries(birthdays).map(([userId, e]) => ({
      userId,
      date: e.date,
      name: byId.get(userId)?.name ?? null, // null = (nicht mehr) auf dem Server
      tag: byId.get(userId)?.tag ?? null,
    })),
    members,
    channels: getTextChannels(),
    roles: getGuildRoles(),
    settings: settings.birthday,
    envChannelId: BIRTHDAY_CHANNEL_ID || null,
    placeholder: BIRTHDAY_PLACEHOLDER,
    messageMax: BIRTHDAY_MESSAGE_MAX,
    scheduler: birthdayScheduler.status(),
  };
}

/** Geburtstag setzen (anlegen oder ändern). Wirft 400 bei ungültigem Datum. */
async function setBirthday(userId, { month, day } = {}) {
  const id = String(userId ?? '');
  const problem = validateBirthday(id, { month, day });
  if (problem) throw httpError(400, problem);
  const date = toDateString(month, day);
  await mutateBirthdays((current) => ({
    ...current,
    [id]: { date, addedAt: current[id]?.addedAt ?? new Date().toISOString() },
  }));
  return { userId: id, date };
}

/** Geburtstag löschen. Wirft 404, wenn keiner eingetragen ist. */
async function deleteBirthday(userId) {
  await mutateBirthdays((current) => {
    if (!current[userId]) throw httpError(404, 'Kein Geburtstag eingetragen');
    const next = { ...current };
    delete next[userId];
    return next;
  });
}

/**
 * Einstellungen aus dem Panel ({channelId, mention, hour, message}) streng prüfen,
 * speichern und den Scheduler neu planen. lastRun bleibt unangetastet.
 */
function setBirthdaySettings(data) {
  const d = data && typeof data === 'object' ? data : {};
  const next = { ...settings.birthday };

  if (d.channelId !== undefined) {
    const ch = String(d.channelId ?? '').trim();
    if (ch && !/^\d{5,25}$/.test(ch)) throw httpError(400, 'Ungültige Kanal-ID');
    const channels = getTextChannels();
    if (ch && channels.length && !channels.some((c) => c.id === ch)) {
      throw httpError(400, 'Kanal gehört nicht zum Server oder ist kein Textkanal');
    }
    next.channelId = ch;
  }
  if (d.mention !== undefined) {
    try { next.mention = normalizeMention(d.mention); } catch (err) { throw httpError(400, err.message); }
  }
  if (d.hour !== undefined) {
    const h = Number(d.hour);
    if (!Number.isInteger(h) || h < 0 || h > 23) throw httpError(400, 'Uhrzeit muss eine volle Stunde zwischen 0 und 23 sein');
    next.hour = h;
  }
  if (d.message !== undefined) {
    const msg = String(d.message ?? '').trim();
    if (!msg) throw httpError(400, 'Nachricht ist leer');
    if (msg.length > BIRTHDAY_MESSAGE_MAX) throw httpError(400, `Nachricht darf max ${BIRTHDAY_MESSAGE_MAX} Zeichen haben`);
    if (!msg.includes(BIRTHDAY_PLACEHOLDER)) throw httpError(400, `${BIRTHDAY_PLACEHOLDER} fehlt — dort erscheint das Geburtstagskind`);
    next.message = msg;
  }

  settings = saveSettings(SETTINGS_FILE, { ...settings, birthday: next });
  // Neu planen; ist die Uhrzeit heute schon vorbei und heute noch nicht gratuliert
  // (z.B. Kanal gerade erst gewählt), wird sofort nachgeholt.
  if (client.isReady()) birthdayScheduler.reschedule();
  return settings.birthday;
}

/** Probe-Nachricht in den Geburtstags-Kanal (Rechte prüfen). Pingt niemanden. */
async function testBirthdayPost() {
  const channel = await fetchBirthdayChannel();
  const content = '🧪 Testnachricht des Geburtstagskalenders:\n' +
    settings.birthday.message.replaceAll(BIRTHDAY_PLACEHOLDER, '**Testperson**');
  await channel.send({ content, allowedMentions: { parse: [] } });
  return { channel: channel.name ?? channel.id };
}

// --- /geburtstag: ein Befehl ohne Optionen -> Formular (Modal) ---
// Bewusst keine Slash-Optionen/Unterbefehle: die wurden in der Praxis als Text
// eingetippt ("/geburtstag 02 08") und kamen nie beim Bot an. Das Formular hat
// ein einziges Freitextfeld, das fast jede Schreibweise versteht; die Antwort
// nennt das erkannte Datum ausgeschrieben und bietet Ändern/Entfernen per Knopf.
const BD_ID = {
  modal: 'geburtstag:modal',
  input: 'datum',
  edit: 'geburtstag:edit',
  remove: 'geburtstag:remove',
  // Knopf der öffentlichen Eintrage-Nachricht. Läuft über die customId, nicht über
  // die Nachricht — funktioniert also auch nach Neustarts ohne Nachladen.
  open: 'geburtstag:open',
};

const BIRTHDAY_COMMAND = {
  name: 'geburtstag',
  description: 'Geburtstag eintragen, ändern oder löschen — öffnet ein kurzes Formular',
};

/** Das Formular; mit vorhandenem Eintrag vorausgefüllt. */
function buildBirthdayModal(userId) {
  const current = birthdays[userId];
  const input = new TextInputBuilder()
    .setCustomId(BD_ID.input)
    .setStyle(TextInputStyle.Short)
    .setRequired(true)
    .setMinLength(3)
    .setMaxLength(20)
    .setPlaceholder('z.B. 24.12. oder 2. August');
  if (current) input.setValue(toInputString(current.date));

  return new ModalBuilder()
    .setCustomId(BD_ID.modal)
    .setTitle('🎂 Dein Geburtstag')
    .addLabelComponents(
      new LabelBuilder()
        .setLabel('Tag und Monat')
        .setDescription('Nur Tag + Monat, kein Jahr. Z.B. 24.12. — die Reihenfolge ist immer Tag, dann Monat.')
        .setTextInputComponent(input),
    );
}

/** Knöpfe unter der Bestätigung. */
function birthdayButtons({ withRemove }) {
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(BD_ID.edit).setLabel('Ändern').setEmoji('✏️').setStyle(ButtonStyle.Secondary),
  );
  if (withRemove) {
    row.addComponents(new ButtonBuilder().setCustomId(BD_ID.remove).setLabel('Entfernen').setEmoji('🗑️').setStyle(ButtonStyle.Danger));
  }
  return [row];
}

const ephemeral = (content, components = []) => ({ content, components, flags: MessageFlags.Ephemeral });

/** Formular abgeschickt: Eingabe deuten, speichern, ausgeschrieben bestätigen. */
async function handleBirthdayModal(interaction) {
  const raw = interaction.fields.getTextInputValue(BD_ID.input);
  const parsed = parseBirthdayInput(raw);
  if (parsed.error) {
    return interaction.reply(ephemeral(`❌ ${parsed.error}`, birthdayButtons({ withRemove: false })));
  }
  const { date } = await setBirthday(interaction.user.id, parsed);
  const lines = [`🎂 Gespeichert: **${formatDate(date)}**. Ich gratuliere dir an deinem Tag!`];
  if (parsed.hadYear) lines.push('_(Das Jahr speichere ich nicht — nur Tag und Monat.)_');
  if (!birthdayChannelId()) lines.push('_(Hinweis: Auf diesem Server sind die Glückwünsche noch nicht eingerichtet.)_');
  return interaction.reply(ephemeral(lines.join('\n'), birthdayButtons({ withRemove: true })));
}

/** Knopf "Entfernen" unter der Bestätigung. */
async function handleBirthdayRemove(interaction) {
  try {
    await deleteBirthday(interaction.user.id);
    return interaction.update({ content: '🗑️ Dein Geburtstag wurde entfernt. Neu eintragen geht jederzeit mit `/geburtstag`.', components: [] });
  } catch (err) {
    if (err.httpStatus === 404) return interaction.update({ content: 'Du hast keinen Geburtstag eingetragen.', components: [] });
    throw err;
  }
}

/**
 * Alle Geburtstags-Interaktionen: Befehl und "Ändern" öffnen das Formular,
 * Formular speichert, "Entfernen" löscht. true = war unsere.
 */
async function handleBirthdayInteraction(interaction) {
  const isCommand = interaction.isChatInputCommand() && interaction.commandName === BIRTHDAY_COMMAND.name;
  const id = interaction.isButton() || interaction.isModalSubmit() ? interaction.customId : null;
  if (!isCommand && !Object.values(BD_ID).includes(id)) return false;

  try {
    if (isCommand || id === BD_ID.edit || id === BD_ID.open) await interaction.showModal(buildBirthdayModal(interaction.user.id));
    else if (id === BD_ID.modal) await handleBirthdayModal(interaction);
    else if (id === BD_ID.remove) await handleBirthdayRemove(interaction);
  } catch (err) {
    console.error('[geburtstag] Interaktion fehlgeschlagen:', err.message);
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply(ephemeral('❌ Das hat nicht geklappt — bitte gleich nochmal versuchen.')).catch(() => {});
    }
  }
  return true;
}

/**
 * Postet die Eintrage-Nachricht (Embed + Knopf "Geburtstag eintragen") in einen
 * Kanal — für alle, die mit Slash-Befehlen nicht klarkommen. Eine früher gepostete
 * wird gelöscht, damit es nur eine gibt. Ohne channelId: Geburtstags-Kanal.
 */
async function postBirthdayPrompt(channelId) {
  if (!client.isReady()) throw httpError(503, 'Bot ist noch nicht mit Discord verbunden');
  const targetId = String(channelId ?? '').trim() || birthdayChannelId();
  if (!targetId) throw httpError(400, 'Erst einen Kanal wählen');
  if (!/^\d{5,25}$/.test(targetId)) throw httpError(400, 'Ungültige Kanal-ID');
  const channel = await client.channels.fetch(targetId).catch(() => null);
  if (!channel?.isTextBased()) throw httpError(400, `Kanal ${targetId} ist kein Textkanal (oder Bot hat keinen Zugriff)`);

  const embed = new EmbedBuilder()
    .setColor(ACCENT_COLOR)
    .setTitle('🎂 Geburtstagskalender')
    .setDescription(
      'Trag deinen Geburtstag ein, dann gratuliere ich dir an deinem Tag! 🎉\n\n' +
      'Klick unten auf den Knopf — es öffnet sich ein kleines Formular. Gespeichert werden nur ' +
      '**Tag und Monat**, kein Jahr. Ändern oder löschen geht über denselben Knopf.',
    )
    .setFooter({ text: 'Alternativ: /geburtstag' });
  const button = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(BD_ID.open).setLabel('Geburtstag eintragen').setEmoji('🎂').setStyle(ButtonStyle.Primary),
  );
  const msg = await channel.send({ embeds: [embed], components: [button], allowedMentions: { parse: [] } });

  // Alte Nachricht wegräumen (kann schon gelöscht sein — dann egal).
  const { promptChannelId: oldCh, promptMessageId: oldMsg } = settings.birthday;
  if (oldCh && oldMsg && oldMsg !== msg.id) {
    try {
      const oldChannel = await client.channels.fetch(oldCh);
      await oldChannel?.messages?.delete(oldMsg);
    } catch { /* schon weg oder kein Zugriff */ }
  }

  settings = saveSettings(SETTINGS_FILE, {
    ...settings,
    birthday: { ...settings.birthday, promptChannelId: channel.id, promptMessageId: msg.id },
  });
  console.log(`[geburtstag] Eintrage-Nachricht ${msg.id} in #${channel.name ?? channel.id} gepostet`);
  return { channel: channel.name ?? channel.id, messageId: msg.id };
}

// --- Slash-Befehle ---

// Code-Befehle haben Vorrang: eine gleichnamige JSON-Eintragung darf /live nicht verdecken.
const CODE_COMMANDS = [
  ...(liveEnabled ? [{ name: 'live', description: 'Läuft gerade ein Stream?' }] : []),
  BIRTHDAY_COMMAND,
];
// Auch reserviert, wenn der Code-Befehl gerade deaktiviert ist — sonst legt man
// heute einen Textbefehl "live" an und wundert sich nach dem Twitch-Setup.
const RESERVED_NAMES = ['live', 'geburtstag'];

let textCommands = {};

/** Lädt commands.json neu und wirft Kollisionen mit reservierten Namen raus. */
function reloadTextCommands() {
  const { commands, errors } = loadCommands(COMMANDS_FILE);
  for (const msg of errors) console.error(`[commands] ${msg}`);
  // Gegen RESERVED_NAMES filtern, nicht nur gegen CODE_COMMANDS: "live" bleibt
  // auch dann gesperrt, wenn /live gerade mangels Twitch-Config deaktiviert ist.
  for (const name of RESERVED_NAMES) {
    if (commands[name]) {
      console.error(`[commands] "${name}" aus commands.json ignoriert — Name ist reserviert`);
      delete commands[name];
    }
  }
  textCommands = commands;
}
reloadTextCommands();

/** Baut die Discord-Definitionen aus dem aktuellen Stand. */
function buildCommandDefs() {
  return [
    ...Object.entries(textCommands).map(([name, { description, target }]) => ({
      name,
      description,
      ...(target === true && {
        options: [{
          name: TARGET_OPTION,
          description: 'Wen?',
          type: ApplicationCommandOptionType.User,
          required: true,
        }],
      }),
    })),
    ...CODE_COMMANDS,
  ];
}

// Ergebnis der letzten Registrierung, sichtbar im Admin-Panel.
let lastRegistration = { ok: false, at: null, names: [], error: 'noch nicht registriert' };

/** Registriert alle Befehle bei Discord (Guild-Scope: sofort sichtbar). */
async function registerCommands() {
  const defs = buildCommandDefs();

  if (!DISCORD_GUILD_ID) {
    lastRegistration = { ok: false, at: new Date().toISOString(), names: [], error: 'DISCORD_GUILD_ID fehlt' };
    console.log('[discord] DISCORD_GUILD_ID fehlt — keine Slash-Befehle registriert');
    return lastRegistration;
  }
  if (!client.isReady()) {
    lastRegistration = { ok: false, at: new Date().toISOString(), names: [], error: 'Bot nicht mit Discord verbunden' };
    return lastRegistration;
  }
  if (defs.length === 0) {
    lastRegistration = { ok: false, at: new Date().toISOString(), names: [], error: 'keine gültigen Befehle' };
    console.error('[discord] keine gültigen Befehle — nichts registriert');
    return lastRegistration;
  }

  try {
    await client.application.commands.set(defs, DISCORD_GUILD_ID);
    const names = defs.map((c) => '/' + c.name);
    lastRegistration = { ok: true, at: new Date().toISOString(), names, error: null };
    console.log(`[discord] ${defs.length} Befehle registriert: ${names.join(' ')}`);
  } catch (err) {
    lastRegistration = { ok: false, at: new Date().toISOString(), names: [], error: err.message };
    console.error('[discord] Befehle konnten nicht registriert werden:', err.message);
    console.error('[discord] Fehlt der OAuth2-Scope "applications.commands"? Bot neu einladen.');
  }
  return lastRegistration;
}

function randomReply(command) {
  const list = textCommands[command].replies;
  return list[Math.floor(Math.random() * list.length)];
}

client.on('interactionCreate', async (interaction) => {
  // Geburtstag zuerst: hängt auch an Formularen und Knöpfen, nicht nur am Befehl.
  if (await handleBirthdayInteraction(interaction)) return;
  if (!interaction.isChatInputCommand()) return;

  const textCommand = textCommands[interaction.commandName];
  if (textCommand) {
    try {
      let reply = randomReply(interaction.commandName);
      if (textCommand.target === true) {
        // Kann null sein, wenn die bei Discord registrierte Definition (noch)
        // keine User-Option hat — z.B. direkt nach dem Umstellen auf target,
        // solange die Registrierung noch nicht durch ist.
        const target = interaction.options.getUser(TARGET_OPTION);
        if (!target) {
          return interaction.reply({ content: 'Bitte gib jemanden an. (Befehl wird gerade aktualisiert — gleich nochmal versuchen.)', ephemeral: true });
        }
        reply = reply.replaceAll(TARGET_TOKEN, `<@${target.id}>`);
      }
      // Die Erwähnung soll pingen (darum kein allowedMentions-Filter),
      // aber @everyone/@here nie — auch nicht, wenn es in commands.json steht.
      return await interaction.reply({ content: reply, allowedMentions: { parse: ['users'] } });
    } catch (err) {
      console.error(`[command] /${interaction.commandName} Fehler:`, err.message);
      return;
    }
  }

  if (interaction.commandName === 'live') {
    if (!liveEnabled) {
      return interaction.reply('/live ist auf diesem Server nicht konfiguriert.');
    }
    // Discord verlangt Antwort binnen 3s, der Twitch-Aufruf kann länger dauern.
    await interaction.deferReply();
    try {
      const stream = await twitchClient.fetchStream();
      if (!stream) {
        const offline = (LIVE_OFFLINE_MESSAGE || '**{streamer}** ist gerade nicht live.')
          .replaceAll('{streamer}', TWITCH_LOGIN);
        return interaction.editReply(offline);
      }
      return interaction.editReply({
        embeds: [
          buildLiveEmbed({
            streamer: stream.user_name,
            title: stream.title,
            game: stream.game_name,
            thumbnailUrl: stream.thumbnail_url?.replace('{width}', '1280').replace('{height}', '720'),
            url: `https://twitch.tv/${stream.user_login}`,
          }, { color: ACCENT_COLOR, text: LIVE_EMBED_TEXT }),
        ],
      });
    } catch (err) {
      console.error('[live] Fehler:', err.message);
      return interaction.editReply(LIVE_ERROR_MESSAGE || 'Twitch ist gerade nicht erreichbar.');
    }
  }
});

// Reaction-Role: eine Reaktion vergibt die Rolle, ihr Entfernen nimmt sie wieder.
client.on('messageReactionAdd', (reaction, user) => handleReaction(reaction, user, true));
client.on('messageReactionRemove', (reaction, user) => handleReaction(reaction, user, false));

// --- HTTP-Endpoint für n8n ---

const app = express();
app.use(express.json());

// Healthcheck für docker-compose / n8n
app.get('/health', (_req, res) => {
  res.json({ ok: client.isReady(), bot: client.user?.tag ?? null });
});

// n8n POSTet hierhin, sobald der Stream online geht.
app.post('/notify', async (req, res) => {
  // Optionaler Schutz: nur aktiv, wenn NOTIFY_TOKEN gesetzt ist.
  if (NOTIFY_TOKEN) {
    const provided = req.get('X-Notify-Token') || (req.get('Authorization') || '').replace(/^Bearer /i, '');
    if (!safeEqual(provided, NOTIFY_TOKEN)) {
      return res.status(401).json({ error: 'ungültiges oder fehlendes Token' });
    }
  }

  // Ohne Ziel-Channel ist der Notify-Teil nicht konfiguriert (reiner Command-/
  // Reaction-Role-Bot). Klar melden statt an client.channels.fetch(undefined) crashen.
  if (!DISCORD_CHANNEL_ID) {
    return res.status(503).json({ error: 'DISCORD_CHANNEL_ID nicht gesetzt — /notify ist deaktiviert' });
  }

  const { streamer, title, game, thumbnailUrl, profileImageUrl, url } = req.body ?? {};

  if (!streamer || !url) {
    return res.status(400).json({ error: 'streamer und url sind Pflichtfelder' });
  }
  if (!client.isReady()) {
    return res.status(503).json({ error: 'Bot ist noch nicht mit Discord verbunden' });
  }

  try {
    const channel = await client.channels.fetch(DISCORD_CHANNEL_ID);
    if (!channel?.isTextBased()) {
      throw new Error(`Channel ${DISCORD_CHANNEL_ID} ist kein Textkanal`);
    }

    const { content, allowedMentions } = buildMention();
    const button = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setLabel(LIVE_BUTTON_LABEL || 'Zum Stream').setStyle(ButtonStyle.Link).setURL(url),
    );

    const msg = await channel.send({
      content,
      embeds: [buildLiveEmbed({ streamer, title, game, thumbnailUrl, profileImageUrl, url }, { color: ACCENT_COLOR, text: LIVE_EMBED_TEXT })],
      components: [button],
      allowedMentions,
    });

    console.log(`[notify] Nachricht ${msg.id} gesendet für ${streamer}`);
    res.json({ ok: true, messageId: msg.id });
  } catch (err) {
    console.error('[notify] Fehler:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// --- Admin-Panel ---

// Schreibvorgänge nacheinander abarbeiten, damit sich zwei gleichzeitige
// Speichern-Klicks nicht gegenseitig die Datei zerschießen.
let writeLock = Promise.resolve();

/**
 * Wendet eine Mutation atomar an: der Mutator bekommt den AKTUELLEN Stand
 * (erst innerhalb der Sperre gelesen, nicht vorher im Handler), gibt den neuen
 * zurück oder wirft. So kann eine zweite Änderung, die während der Discord-
 * Registrierung einer ersten hereinkommt, nichts mehr überschreiben.
 * Der Mutator darf einen Fehler mit .httpStatus werfen (404/409/400 …).
 */
function mutateCommands(mutator) {
  const run = writeLock.then(async () => {
    const next = mutator(textCommands);
    saveCommands(COMMANDS_FILE, next);
    reloadTextCommands();
    const registration = await registerCommands();
    return { registration };
  });
  // Fehler hier schlucken, damit die Kette weiterläuft; der Aufrufer bekommt
  // den echten Fehler über das zurückgegebene Promise.
  writeLock = run.catch(() => {});
  return run;
}

if (ADMIN_PASSWORD) {
  const adminApp = createAdminServer({
    password: ADMIN_PASSWORD,
    getBrand,
    getStatus: () => ({
      bot: client.user?.tag ?? null,
      ready: client.isReady(),
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      guildConfigured: Boolean(DISCORD_GUILD_ID),
      liveEnabled,
      counts: { text: Object.keys(textCommands).length, code: CODE_COMMANDS.length },
      lastRegistration,
      commandsFile: String(COMMANDS_FILE),
      bridge: bridge
        ? { available: true, enabled: settings.chatBridge.enabled, connection: bridge.status().connection, account: twitchAuth.info().login }
        : { available: false, missingEnv: bridgeMissingEnv },
      birthday: {
        count: Object.keys(birthdays).length,
        channelId: birthdayChannelId() || null,
        lastRun: settings.birthday.lastRun || null,
        ...birthdayScheduler.status(),
      },
    }),
    getCommands: () => textCommands,
    codeCommands: CODE_COMMANDS,
    reservedNames: RESERVED_NAMES,
    trustProxy: ADMIN_TRUST_PROXY,
    mutateCommands,
    registerNow: registerCommands,
    getSettings: () => settings,
    getRoles: getGuildRoles,
    setMention,
    getChannels: getTextChannels,
    getDistributors,
    createDistributor,
    updateDistributor,
    deleteDistributor,
    postDistributor,
    bridge: bridge && {
      callbackPath: bridgeCallbackPath,
      getState: getBridgeState,
      setSettings: setBridgeSettings,
      connectUrl: () => twitchAuth.authorizeUrl(),
      handleCallback: (query) => twitchAuth.handleCallback(query),
      disconnect: () => twitchAuth.disconnect(),
      refreshMod: () => bridge.refreshModStatus(),
    },
    bridgeUnavailable: bridge ? null : { missingEnv: bridgeMissingEnv },
    birthdays: {
      getState: getBirthdayState,
      set: setBirthday,
      remove: deleteBirthday,
      setSettings: setBirthdaySettings,
      testPost: testBirthdayPost,
      postPrompt: postBirthdayPrompt,
    },
  });
  adminApp.listen(Number(ADMIN_PORT), () => {
    console.log(`[admin] Panel lauscht auf Port ${ADMIN_PORT}`);
  });
} else {
  console.log('[admin] deaktiviert — ADMIN_PASSWORD fehlt');
}

client.once('clientReady', async () => {
  console.log(`[discord] Online als ${client.user.tag}`);
  await registerCommands();
  if (!liveEnabled) console.log('[discord] /live ausgelassen — TWITCH_CLIENT_ID/SECRET/LOGIN unvollständig');
  if (bridge) bridge.reconcile();
  else console.log(`[brücke] nicht verfügbar — fehlt: ${bridgeMissingEnv.join(', ')}`);
  // Erst nach der Discord-Verbindung starten: holt verpasste Tage nach und plant
  // den nächsten Lauf. Ohne Kanal bleibt der Kalender still (nur Einträge).
  if (!birthdayChannelId()) console.log('[geburtstag] kein Kanal gesetzt — Glückwünsche aus (Panel oder BIRTHDAY_CHANNEL_ID)');
  birthdayScheduler.start();
});

// Nach einem Discord-Reconnect die Brücke ggf. wieder anwerfen.
client.on('shardResume', () => bridge?.reconcile());

client.on('error', (err) => console.error('[discord] Fehler:', err.message));

// HTTP zuerst starten: n8n bekommt so ein sauberes 503 statt Connection-Refused,
// falls Discord gerade noch verbindet oder kurz wegbricht.
const server = app.listen(Number(HTTP_PORT), () => {
  console.log(`[http] Endpoint lauscht auf Port ${HTTP_PORT}`);
});

client.login(DISCORD_BOT_TOKEN).catch((err) => {
  console.error('[fatal] Discord-Login fehlgeschlagen:', err.message);
  if (bridgeAvailable && /disallowed intents/i.test(err.message)) {
    console.error('[fatal] Die Chat-Brücke ist konfiguriert (TWITCH_REDIRECT_URI) und braucht den "Message Content Intent".');
    console.error('[fatal] Discord Developer Portal -> Bot -> Privileged Gateway Intents -> Message Content Intent einschalten,');
    console.error('[fatal] oder TWITCH_REDIRECT_URI in der .env leeren, dann startet der Bot ohne Brücke.');
  }
  process.exit(1);
});

// Sauberes Herunterfahren, damit der Bot nicht minutenlang als "online" hängen bleibt.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    console.log(`[exit] ${signal} empfangen, fahre herunter`);
    server.close();
    bridge?.stop();
    birthdayScheduler.stop();
    client.destroy();
    process.exit(0);
  });
}
