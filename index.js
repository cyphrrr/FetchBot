import {
  Client, GatewayIntentBits, Partials, ChannelType, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ApplicationCommandOptionType, ApplicationFlags, ApplicationFlagsBitField, IntentsBitField, Routes,
} from 'discord.js';
import express from 'express';
import Anthropic from '@anthropic-ai/sdk';
import { existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadCommands, saveCommands, safeEqual, TARGET_OPTION, RESERVED_NAMES, renderTextCommand } from './store.js';
import {
  loadSettings, saveSettings, normalizeMention, normalizeDistributor, normalizeChatBridge,
  parseTwitchLogin, parseClipDelay, parseClipTemplate, CLIP_DEFAULT_TEMPLATE, CLIP_TEMPLATE_MAX, CLIP_DELAY_MAX,
  BIRTHDAY_PLACEHOLDER, BIRTHDAY_MESSAGE_MAX, BIRTHDAY_MESSAGES_MAX, BIRTHDAY_GIFS_MAX,
  parseBirthdayMessages, parseBirthdayGifs, pickRandom, normalizeAiSettings, AI_LIMITS,
} from './settings.js';
import { createAi, DEFAULT_AI_MODEL } from './ai.js';
import { createJukebox } from './jukebox.js';
import { commandAllowedMentions, normalizeResearchDomain, RESEARCH_LINK_MODES } from './ai-tools.js';
import { createWordList, AI_MAX_INPUT, REPLY_KINDS } from './ai-guard.js';
import { cleanPersona, cleanKnowledge, HISTORY_MAX } from './ai-prompt.js';
import { botMentionKind, mentionText, channelAllowed, mentionTargets, searchMemberTargets } from './ai-mention.js';
import {
  loadBirthdays, saveBirthdays, validateBirthday, toDateString, formatDate, parseDayKey, ageOn,
} from './birthdays.js';
import { createBirthdayInteractions, BIRTHDAY_COMMAND, birthdayPromptButton } from './birthday-interactions.js';
import { createBirthdayScheduler } from './birthday-schedule.js';
import { emojiMatches } from './emoji.js';
import { createTwitchClient, buildLiveEmbed, parseHexColor } from './twitch.js';
import { createAdminServer } from './admin.js';
import {
  loadSecrets, saveSecrets, resolveConfig, describeSecrets, parseSecretValue, SECRET_KEYS, SECRET_GROUPS,
} from './secrets.js';
import { checkSecret } from './secrets-check.js';
import { createTwitchAuth } from './twitch-auth.js';
import { createChatBridge } from './chat-bridge.js';
import {
  createClipFeed, createClipApi, loadClipState, saveClipState, CLIP_PERMISSIONS, POLL_MS as CLIP_POLL_MS,
} from './clip-feed.js';

// --- Konfiguration ---

// Textbefehle liegen ausserhalb des Images (data/-Mount), damit Aenderungen
// Rebuilds ueberleben. Fehlt die Datei dort, wird die mitgelieferte kopiert (s.u.).
// Alle anderen Laufzeitdateien (settings.json, secrets.json, …) liegen daneben.
const BUNDLED_COMMANDS = fileURLToPath(new URL('./commands.json', import.meta.url));
const COMMANDS_FILE = process.env.COMMANDS_FILE || BUNDLED_COMMANDS;

// Zugangsdaten (Tokens, Secrets, IDs): aus der .env ODER aus dem Panel-Bereich
// „Zugangsdaten“ (secrets.json). Ein nicht leerer .env-Wert gewinnt und sperrt das
// Panel-Feld. Wirksam ist immer der Stand beim Start — Panel-Änderungen greifen erst
// nach „Bot neu starten“. Details und Prüfregeln: secrets.js.
const SECRETS_FILE = process.env.SECRETS_FILE || join(dirname(COMMANDS_FILE), 'secrets.json');
const secretsLoad = loadSecrets(SECRETS_FILE);
if (secretsLoad.error) console.error(`[zugang] ${secretsLoad.error}`);
let storedSecrets = secretsLoad.values;
const startConfig = resolveConfig(process.env, storedSecrets);

const {
  DISCORD_BOT_TOKEN,
  // Optional: Ziel-Channel der Live-Ansage (/notify). Nur nötig, wenn der
  // Twitch-Notify-Endpoint genutzt wird — ein reiner Command-/Reaction-Role-Bot
  // läuft auch ohne. Fehlt er, antwortet /notify mit einem klaren Fehler.
  DISCORD_CHANNEL_ID,
  // Optional: ohne Guild-ID werden keine Slash-Befehle registriert.
  DISCORD_GUILD_ID,
  // Optional: nur nötig für /live.
  TWITCH_CLIENT_ID,
  TWITCH_CLIENT_SECRET,
  TWITCH_LOGIN,
  // Optional: Chat-Brücke Twitch <-> Discord. Rücksprung-Adresse nach dem
  // Twitch-Login des Bot-Accounts, exakt wie in der Twitch-Konsole eingetragen,
  // z.B. https://bot.example.de/twitch/callback. Braucht zusätzlich die
  // drei Twitch-Werte oben und das Admin-Panel.
  TWITCH_REDIRECT_URI,
  // Optional: schützt /notify. Leer = offen (nur intern erreichbar, siehe README).
  NOTIFY_TOKEN,
  // Optional: Kanal für Geburtstags-Glückwünsche. Gilt, solange im Panel kein
  // Kanal gewählt ist — so läuft der Kalender auch ganz ohne Admin-Panel.
  BIRTHDAY_CHANNEL_ID,
  // Optional: KI-Stimme über die Claude API. Leer = aus, der Bot bleibt bei festen Texten.
  ANTHROPIC_API_KEY,
  // Optional: Jukebox im KI-Chat (YouTube Data API v3). Leer = aus, das Werkzeug wird
  // der KI gar nicht angeboten. Braucht zusätzlich ANTHROPIC_API_KEY.
  YOUTUBE_API_KEY,
} = startConfig.values;

// Alles Übrige nur über die .env: Ports, Bind-Adresse und Containername liest schon
// docker-compose.yml, das Admin-Passwort ist der Schlüssel zum Panel selbst.
const {
  HTTP_PORT = '3010',
  // Optional: Start-Default für die Live-Ansage-Mention. "everyone" -> @everyone,
  // sonst eine Rollen-ID. Gilt nur solange keine settings.json existiert — danach
  // gewinnt die im Panel gesetzte Einstellung.
  MENTION_ROLE_ID = '',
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
  // Optional: Modell der KI-Stimme. Leer = DEFAULT_AI_MODEL.
  AI_MODEL = '',
} = process.env;

// Wo jeder Zugangswert herkommt (nie der Wert selbst), damit man sofort sieht, warum
// sich ein Feld im Panel nicht ändern lässt.
{
  const used = SECRET_KEYS.filter((k) => startConfig.sources[k] !== 'none')
    .map((k) => `${k} (${startConfig.sources[k] === 'env' ? '.env' : 'Panel'})`);
  console.log(`[zugang] gesetzt: ${used.join(', ') || 'nichts'}`);
}

// Nur der Bot-Token ist wirklich Pflicht — ohne ihn kann der Bot sich nicht
// verbinden. Fehlt er, läuft der Bot im Setup-Modus: nur das Panel, damit man ihn
// dort eintragen kann. Ohne Panel-Passwort gibt es diesen Weg nicht.
const setupMode = !DISCORD_BOT_TOKEN;
if (setupMode && !ADMIN_PASSWORD) {
  console.error('[fatal] DISCORD_BOT_TOKEN fehlt — weder in der .env noch im Panel gesetzt.');
  console.error('[fatal] Entweder DISCORD_BOT_TOKEN in die .env eintragen oder ADMIN_PASSWORD setzen und den Token im Panel unter „Zugangsdaten“ eintragen.');
  process.exit(1);
}
// Warum Discord nicht verbunden ist, wenn der Grund an den Zugangsdaten liegt (fürs Panel).
let discordError = setupMode ? 'Kein Bot-Token gesetzt' : null;

const ACCENT_COLOR = parseHexColor(EMBED_COLOR, 0x9146ff);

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

// KI-Stimme: nur mit API-Key. Ob und wo sie spricht, entscheidet das Panel
// (settings.ai, Standard: alles aus). Die Wortliste liegt im data/-Mount und wird
// beim ersten Start aus der mitgelieferten Vorlage angelegt.
const aiAvailable = Boolean(ANTHROPIC_API_KEY);
const aiModel = AI_MODEL || DEFAULT_AI_MODEL;
const aiWordList = createWordList(join(dirname(COMMANDS_FILE), 'ai-wortliste.txt'), {
  bundled: fileURLToPath(new URL('./ai-wortliste.txt', import.meta.url)),
});
// /live braucht alle drei Twitch-Werte; fehlt einer, wird der Befehl weggelassen.
const liveEnabled = Boolean(TWITCH_CLIENT_ID && TWITCH_CLIENT_SECRET && TWITCH_LOGIN);

/** An/Aus-Schalter der KI im Panel (für Speichern, Panel-Status und Startlog). */
const AI_SWITCHES = ['mentionReplies', 'birthday', 'live', 'birthdayLookup', 'liveLookup', 'memberSearch', 'jukebox', 'research'];

// Jukebox: Musikwünsche im KI-Chat per YouTube-Suche. Nur mit beiden Schlüsseln; ob sie
// antwortet, entscheidet der Panel-Schalter (Standard: aus). Zwischenspeicher und Zähler
// liegen im data/-Mount, damit ein Neustart kein Kontingent verschenkt.
const jukeboxMissingEnv = [['ANTHROPIC_API_KEY', ANTHROPIC_API_KEY], ['YOUTUBE_API_KEY', YOUTUBE_API_KEY]]
  .filter(([, v]) => !v).map(([k]) => k);
const jukebox = jukeboxMissingEnv.length
  ? null
  : createJukebox({
    apiKey: YOUTUBE_API_KEY,
    file: join(dirname(COMMANDS_FILE), 'jukebox.json'),
    getLimits: () => ({ userLimit: settings.ai.jukeboxUserLimit, dailyLimit: settings.ai.jukeboxDailyLimit }),
  });

/** Name, unter dem die KI spricht: aus dem Panel, sonst der Discord-Name des Bots. */
function aiName() {
  return settings.ai.name || client.user?.displayName || client.user?.username || BRAND_NAME || 'Bot';
}
const ai = aiAvailable
  ? createAi({
    client: new Anthropic({ apiKey: ANTHROPIC_API_KEY }),
    model: aiModel,
    wordList: aiWordList,
    getConfig: () => ({ ...settings.ai, name: aiName() }),
    getBirthdays: aiBirthdayEntries,
    // Stream-Status nur mit Twitch-Zugangsdaten. Achtung, zwei Zeitpunkte:
    // - liveEnabled wird SOFORT ausgewertet (hier, beim createAi-Aufruf) und muss
    //   deshalb oberhalb dieses Blocks deklariert sein — sonst TDZ-Crash beim Start.
    // - twitchClient steht weiter unten; das ist in Ordnung, weil es nur im Pfeil
    //   steckt und erst beim Aufruf (zur Laufzeit) gelesen wird.
    // test/startup.test.js ("Start mit allem") fängt eine falsche Reihenfolge ab.
    getStream: liveEnabled ? () => twitchClient.fetchStream().then((s) => s ?? null) : null,
    streamer: TWITCH_LOGIN,
    // Textbefehle fürs Werkzeug befehl_ausfuehren. textCommands steht weiter unten; das
    // ist in Ordnung, weil es nur im Pfeil steckt und bei jeder Antwort frisch gelesen
    // wird (damit auch nach reloadTextCommands aktuell).
    getCommands: () => textCommands,
    jukebox,
  })
  : null;

/**
 * Für das Nachschlage-Werkzeug der KI: Anzeigename + "MM-DD" aller Eingetragenen,
 * die noch auf dem Server sind. Das Jahr wird hier bewusst weggelassen.
 */
async function aiBirthdayEntries() {
  const members = new Map((await getGuildMembers()).map((m) => [m.id, m]));
  return Object.entries(birthdays).flatMap(([id, b]) => {
    const m = members.get(id);
    return m && b?.date ? [{ name: m.name, tag: m.tag, date: b.date }] : [];
  });
}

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
// GuildMessages allein:  auch mit KI-Stimme (ANTHROPIC_API_KEY), für Erwähnungen. Nicht
//                        privilegiert: den Inhalt von Nachrichten, die den Bot-USER
//                        erwähnen, liefert Discord auch ohne Message Content Intent —
//                        bei Erwähnung der Bot-ROLLE aber nicht. Deshalb fordert die
//                        KI-Stimme MessageContent zusätzlich an, sofern es im Developer
//                        Portal eingeschaltet ist (Prüfung vor dem Login, siehe
//                        enableAiMessageContent) — sonst bliebe der Start hängen.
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
    ...(bridgeAvailable || aiAvailable ? [GatewayIntentBits.GuildMessages] : []),
    ...(bridgeAvailable ? [GatewayIntentBits.MessageContent] : []),
  ],
  partials: [Partials.Message, Partials.Reaction, Partials.User],
});

/** Fehler mit HTTP-Status, damit eine Panel-Aktion 400/404/503 signalisieren kann. */
function httpError(status, message) {
  return Object.assign(new Error(message), { httpStatus: status });
}

const startedAt = Date.now();

// Twitch-App-Client (App-Token), sobald Client-ID + Secret da sind: für /live (braucht
// zusätzlich TWITCH_LOGIN) und den Clip-Feed. Sonst null.
const twitchClient = TWITCH_CLIENT_ID && TWITCH_CLIENT_SECRET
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

// --- Clip-Feed: neue Twitch-Clips in einen Discord-Kanal ---

// Verfügbar mit Client-ID + Secret (App-Token, kein Twitch-Login nötig). Ob er läuft,
// entscheidet das Panel (an/aus, Kanal). Der Zustand (gepostete/wartende Clips) liegt
// in einer eigenen Datei, weil er sich bei jedem Abruf ändert.
const clipMissingEnv = Object.entries({ TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET })
  .filter(([, v]) => !v).map(([k]) => k);
const CLIP_STATE_FILE = process.env.CLIP_STATE_FILE || join(dirname(COMMANDS_FILE), 'clip-feed.json');

/** Fehlende Rechte des Bots in einem Kanal (deutsche Namen). null = Kanal nicht gefunden. */
function missingClipPermissions(channelId) {
  if (!channelId || !client.isReady()) return null;
  const channel = client.channels.cache.get(channelId);
  const perms = channel?.permissionsFor?.(client.user);
  if (!perms) return null;
  return CLIP_PERMISSIONS.filter(([flag]) => !perms.has(flag)).map(([, label]) => label);
}

/** Postet einen Clip. Wirft mit verständlicher Meldung (landet im Panel-Status). */
async function postClip(channelId, text) {
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased?.()) throw new Error(`Kanal ${channelId} nicht gefunden oder kein Textkanal`);
  const missing = missingClipPermissions(channelId);
  if (missing?.length) throw new Error(`Dem Bot fehlen im Kanal #${channel.name} Rechte: ${missing.join(', ')}`);
  // Keine Pings: ein Clip-Titel wie "@everyone" soll niemanden erwähnen.
  await channel.send({ content: text, allowedMentions: { parse: [] } });
}

const clipFeed = twitchClient
  ? createClipFeed({
    api: createClipApi(twitchClient.helix),
    getSettings: () => settings.clipFeed,
    isReady: () => client.isReady(),
    post: postClip,
    loadState: () => loadClipState(CLIP_STATE_FILE),
    saveState: (state) => saveClipState(CLIP_STATE_FILE, state),
  })
  : null;

/**
 * Clip-Feed-Einstellung aus dem Panel speichern und den Feed passend starten/
 * stoppen. Nur mitgeschickte Felder ändern sich. Wirft 400 bei Unfug.
 */
function setClipFeedSettings(data) {
  const d = data && typeof data === 'object' ? data : {};
  const next = { ...settings.clipFeed };
  try {
    if (d.enabled !== undefined) next.enabled = d.enabled === true;
    if (d.login !== undefined) next.login = parseTwitchLogin(d.login);
    if (d.delayMinutes !== undefined) next.delayMinutes = parseClipDelay(d.delayMinutes);
    if (d.template !== undefined) next.template = parseClipTemplate(d.template);
  } catch (err) {
    throw httpError(400, err.message);
  }
  if (d.channelId !== undefined) {
    const id = String(d.channelId ?? '').trim();
    if (id && !/^\d{5,25}$/.test(id)) throw httpError(400, 'Ungültige Kanal-ID');
    const channels = getTextChannels();
    if (id && channels.length && !channels.some((c) => c.id === id)) {
      throw httpError(400, 'Kanal gehört nicht zum Server oder ist kein Textkanal');
    }
    next.channelId = id;
  }
  if (next.enabled && !next.login) throw httpError(400, 'Erst einen Twitch-Kanal eintragen, dann aktivieren');
  if (next.enabled && !next.channelId) throw httpError(400, 'Erst einen Discord-Kanal wählen, dann aktivieren');
  settings = saveSettings(SETTINGS_FILE, { ...settings, clipFeed: next });
  clipFeed?.reconcile();
  return settings.clipFeed;
}

/** Eine Zeile fürs Status-Modul. */
function clipStatusSummary() {
  const rt = clipFeed.status();
  return {
    available: true,
    enabled: settings.clipFeed.enabled,
    login: settings.clipFeed.login || null,
    state: rt.state,
    error: rt.error,
    pending: rt.pending,
    posted: rt.stats.posted,
  };
}

/** Alles, was das Panel-Modul "Clips" anzeigt. */
function getClipFeedState() {
  const cfg = settings.clipFeed;
  return {
    available: Boolean(clipFeed),
    missingEnv: clipMissingEnv,
    settings: cfg,
    defaults: { login: TWITCH_LOGIN.toLowerCase(), template: CLIP_DEFAULT_TEMPLATE },
    limits: { templateMax: CLIP_TEMPLATE_MAX, delayMax: CLIP_DELAY_MAX, pollSeconds: CLIP_POLL_MS / 1000 },
    channels: getTextChannels(),
    missingPermissions: missingClipPermissions(cfg.channelId),
    runtime: clipFeed ? clipFeed.status() : null,
  };
}

// --- KI-Stimme: Antwort auf @Erwähnung ---

/**
 * Antwortkette als kurzer Verlauf: der Nachricht über "Antworten" rückwärts folgen,
 * höchstens HISTORY_MAX Schritte. Mitgenommen werden nur Nachrichten des Bots und
 * dieser einen Person; bei der ersten fremden Nachricht ist Schluss. Nichts aus dem
 * Kanalverlauf, keine Dritten. Älteste zuerst, leer wenn keine Antwort.
 */
async function replyChain(message, botRoleId) {
  const chain = [];
  let current = message;
  for (let i = 0; i < HISTORY_MAX && current.reference?.messageId; i++) {
    let ref;
    try {
      ref = await current.channel.messages.fetch(current.reference.messageId);
    } catch { break; }
    if (ref.author?.id === client.user.id) chain.push({ role: 'bot', text: ref.content ?? '' });
    else if (ref.author?.id === message.author.id && !ref.webhookId) chain.push({ role: 'user', text: mentionText(ref, client.user.id, botRoleId) });
    else break;
    current = ref;
  }
  return chain.reverse();
}

async function handleAiMention(message) {
  if (!ai || !settings.ai.mentionReplies) return;
  // Nur echte Menschen auf dem Server; Webhooks (auch die der Chat-Brücke) nie.
  if (!message.guild || message.author?.bot || message.webhookId || message.system) return;
  // Direkte Erwähnung, Antwort mit Ping oder die eigene Bot-Rolle (siehe ai-mention.js).
  if (!client.user) return;
  const botRoleId = message.guild.members.me?.roles.botRole?.id ?? null;
  const kind = botMentionKind(message, client.user.id, botRoleId);
  if (!kind) return;
  // Kanal-Freigabe aus dem Panel: außerhalb schweigt der Bot ganz (auch kein ⏳).
  if (!channelAllowed(message, settings.ai.channels)) return;

  const text = mentionText(message, client.user.id, botRoleId);
  // Ohne "Message Content Intent" liefert Discord den Text nur bei direkter
  // Erwähnung des Bots-Users mit. Eine Rollen-Erwähnung ohne Text bleibt unbeantwortet:
  // sonst rät das Modell ("du hast mich gerufen, aber nix gesagt"), obwohl die Person
  // etwas geschrieben hat, das wir nur nicht sehen.
  if (kind === 'rolle' && !text) {
    if (!message.content) console.log('[ki] erwähnung: über die Bot-Rolle, aber ohne Text — ignoriert (ggf. "Message Content Intent" nötig)');
    return;
  }

  try {
    await message.channel.sendTyping?.().catch(() => {});
    const result = await ai.reply({
      userId: message.author.id,
      authorName: message.member?.displayName ?? message.author.username,
      text,
      history: await replyChain(message, botRoleId),
      // Mögliche Ziele für Befehle: per @ erwähnte Dritte (nie Autor, nie der Bot).
      // Die KI sieht davon nur Nummer + Anzeigename, die ID setzt der Code ein.
      targets: mentionTargets(message, client.user.id),
      // Ziel per Namen (ohne @), nur mit Panel-Schalter "memberSearch": Suche über Discord
      // + Cache, nur wer diesen Kanal sehen kann, nie Bots, nie Autor. Auch hier nur IDs im Code.
      searchMembers: (query) => searchMemberTargets(message, query, client.user.id),
      // Befehlstext ist fester Text aus commands.json, ohne KI-Filter. Er IST die
      // Antwort (die KI schreibt danach nichts mehr) und kommt deshalb als Antwort auf
      // die Nachricht. Pingen darf er nur den Ziel-User, nicht die fragende Person.
      postCommand: ({ content, targetId }) => message.reply({
        content,
        allowedMentions: { ...commandAllowedMentions(targetId), repliedUser: false },
      }),
    });
    if (result.flag === 'befehl') return;
    if (!result.text) {
      // Limit erreicht: kurze Reaktion statt Schweigen (bei Sperre nach Hass: gar nichts).
      if (result.flag !== 'sperre') await message.react('⏳').catch(() => {});
      return;
    }
    // Gepingt wird höchstens die eine Person, die die KI per person_anpingen gewählt hat
    // (nur aus Erwähnten/Gefundenen, die ID setzt der Code). Nie die fragende Person.
    await message.reply({
      content: result.pingId ? `<@${result.pingId}> ${result.text}` : result.text,
      allowedMentions: { ...commandAllowedMentions(result.pingId), repliedUser: false },
    });
  } catch (err) {
    console.error('[ki] Antwort nicht gesendet:', err.message);
  }
}

if (ai) client.on('messageCreate', handleAiMention);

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

// Zuletzt verwendeter Gruß/GIF — damit nicht zweimal hintereinander derselbe kommt.
let lastGreeting;
let lastGif;

/** Zufälliger Gruß mit eingesetzten Namen. */
function randomGreeting(names) {
  lastGreeting = pickRandom(settings.birthday.messages, lastGreeting);
  return lastGreeting.replaceAll(BIRTHDAY_PLACEHOLDER, names);
}

/**
 * Von der KI geschriebene Gruß-Vorlage mit {user}, oder null (KI aus, Fehler,
 * Prüfung nicht bestanden) — dann gilt eine Vorlage aus dem Panel.
 * Es gehen keine Namen, IDs oder Alter an die API.
 */
async function aiGreeting(several) {
  if (!ai || !settings.ai.birthday) return null;
  return ai.birthdayGreeting({ several, placeholder: BIRTHDAY_PLACEHOLDER, maxLength: BIRTHDAY_MESSAGE_MAX });
}

/** Zufälliges GIF als Embed (oder keins, wenn die Liste leer ist). */
function randomGifEmbeds() {
  lastGif = pickRandom(settings.birthday.gifs, lastGif);
  return lastGif ? [new EmbedBuilder().setColor(ACCENT_COLOR).setImage(lastGif)] : [];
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
    const date = parseDayKey(day);
    // Mit freiwillig angegebenem Jahr kommt das Alter dazu: "<@id> (wird 30)".
    const names = joinNames(present.map((id) => {
      const age = ageOn(birthdays[id], date);
      if (age === null || age < 1) return `<@${id}>`;
      return belated ? `<@${id}> (ist ${age} geworden)` : `<@${id}> (wird heute ${age})`;
    }));
    if (belated) {
      lines.push(`🎈 Nachträglich alles Gute an ${names} (Geburtstag am ${formatDate(toDateString(date.getMonth() + 1, date.getDate()))})!`);
    } else {
      lines.push((await aiGreeting(present.length > 1))?.replaceAll(BIRTHDAY_PLACEHOLDER, names) ?? randomGreeting(names));
    }
  }
  if (!lines.length) return;

  const prefix = birthdayMentionPrefix();
  if (prefix.text) lines.unshift(prefix.text);
  const chunks = chunkLines(lines);
  const embeds = randomGifEmbeds();
  for (const [i, content] of chunks.entries()) {
    // Nur die Geburtstagskinder (+ ggf. die konfigurierte Rolle/@everyone) pingen.
    // Das GIF hängt an der letzten Nachricht.
    await channel.send({
      content,
      allowedMentions: { users: pinged, ...prefix.allowed },
      ...(i === chunks.length - 1 && { embeds }),
    });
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
      year: e.year ?? null,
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
    messagesMax: BIRTHDAY_MESSAGES_MAX,
    gifsMax: BIRTHDAY_GIFS_MAX,
    scheduler: birthdayScheduler.status(),
  };
}

/**
 * Geburtstag setzen (anlegen oder ändern). Ersetzt den ganzen Eintrag: ohne year
 * (leer/null) wird ein vorher gespeichertes Jahr entfernt. Wirft 400 bei ungültigen Daten.
 */
async function setBirthday(userId, { month, day, year } = {}) {
  const id = String(userId ?? '');
  const withYear = year !== undefined && year !== null && year !== '';
  const problem = validateBirthday(id, { month, day, year: withYear ? year : null });
  if (problem) throw httpError(400, problem);
  const date = toDateString(month, day);
  const y = withYear ? Number(year) : undefined;
  await mutateBirthdays((current) => ({
    ...current,
    [id]: { date, ...(y !== undefined && { year: y }), addedAt: current[id]?.addedAt ?? new Date().toISOString() },
  }));
  return { userId: id, date, ...(y !== undefined && { year: y }) };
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
  // messages: Liste der Grüße (oder Text, ein Gruß pro Zeile). Altes Einzelfeld
  // "message" wird weiter angenommen und zur Liste mit einem Gruß.
  const messages = d.messages !== undefined ? d.messages : d.message !== undefined ? [d.message] : undefined;
  if (messages !== undefined) {
    try { next.messages = parseBirthdayMessages(messages); } catch (err) { throw httpError(400, err.message); }
  }
  if (d.gifs !== undefined) {
    try { next.gifs = parseBirthdayGifs(d.gifs); } catch (err) { throw httpError(400, err.message); }
  }

  settings = saveSettings(SETTINGS_FILE, { ...settings, birthday: next });
  // Neu planen; ist die Uhrzeit heute schon vorbei und heute noch nicht gratuliert
  // (z.B. Kanal gerade erst gewählt), wird sofort nachgeholt.
  if (client.isReady()) birthdayScheduler.reschedule();
  return settings.birthday;
}

/** Probe-Nachricht in den Geburtstags-Kanal (Rechte prüfen): zufälliger Gruß + GIF. Pingt niemanden. */
async function testBirthdayPost() {
  const channel = await fetchBirthdayChannel();
  const greeting = (await aiGreeting(false))?.replaceAll(BIRTHDAY_PLACEHOLDER, '**Testperson**') ?? randomGreeting('**Testperson**');
  const content = '🧪 Testnachricht des Geburtstagskalenders:\n' + greeting;
  await channel.send({ content, embeds: randomGifEmbeds(), allowedMentions: { parse: [] } });
  return { channel: channel.name ?? channel.id };
}

// --- /geburtstag: Formular, Übersicht, Knöpfe (siehe birthday-interactions.js) ---
const handleBirthdayInteraction = createBirthdayInteractions({
  getBirthday: (userId) => birthdays[userId],
  setBirthday,
  deleteBirthday,
  isAnnouncing: () => Boolean(birthdayChannelId()),
});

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
  const msg = await channel.send({ embeds: [embed], components: [birthdayPromptButton()], allowedMentions: { parse: [] } });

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

// --- KI-Stimme: Panel ---

/** Alles, was das Panel-Modul "KI-Stimme" anzeigt. */
function getAiState() {
  return {
    available: aiAvailable,
    model: aiModel,
    settings: settings.ai,
    effectiveName: aiName(),
    channels: getTextChannels(),
    wordList: aiWordList.getText(),
    limits: AI_LIMITS,
    maxInput: AI_MAX_INPUT,
    status: ai ? ai.status() : null,
  };
}

/** Einstellungen aus dem Panel streng prüfen und speichern. Wortliste geht in ihre eigene Datei. */
function setAiSettings(data) {
  const d = data && typeof data === 'object' ? data : {};
  const next = { ...settings.ai };
  for (const key of AI_SWITCHES) {
    if (d[key] !== undefined) next[key] = d[key] === true;
  }
  if (d.channels !== undefined) {
    const list = Array.isArray(d.channels) ? d.channels : String(d.channels ?? '').split('\n');
    const ids = [...new Set(list.map((v) => String(v ?? '').trim()).filter(Boolean))];
    const bad = ids.find((id) => !/^\d{17,20}$/.test(id));
    if (bad !== undefined) throw httpError(400, `Kanal-ID ungültig: ${bad.slice(0, 30)}`);
    if (ids.length > AI_LIMITS.channels) throw httpError(400, `Höchstens ${AI_LIMITS.channels} Kanäle`);
    next.channels = ids;
  }
  if (d.name !== undefined) {
    const name = String(d.name ?? '').trim();
    if (name.length > AI_LIMITS.name) throw httpError(400, `Name: höchstens ${AI_LIMITS.name} Zeichen`);
    next.name = name;
  }
  if (d.persona !== undefined) {
    const persona = String(d.persona ?? '');
    if (persona.length > AI_LIMITS.persona) throw httpError(400, `Persönlichkeit: höchstens ${AI_LIMITS.persona} Zeichen`);
    next.persona = cleanPersona(persona);
  }
  if (d.knowledge !== undefined) {
    const knowledge = String(d.knowledge ?? '');
    if (knowledge.length > AI_LIMITS.knowledge) throw httpError(400, `Server-Wissen: höchstens ${AI_LIMITS.knowledge} Zeichen`);
    next.knowledge = cleanKnowledge(knowledge);
  }
  if (d.researchDomains !== undefined) {
    const list = Array.isArray(d.researchDomains) ? d.researchDomains : String(d.researchDomains ?? '').split('\n');
    const domains = [];
    for (const raw of list.map((v) => String(v ?? '').trim()).filter(Boolean)) {
      const host = normalizeResearchDomain(raw);
      if (!host) throw httpError(400, `Recherche: „${raw.slice(0, 60)}“ ist keine gültige Domain (nur Namen wie de.wikipedia.org, keine IPs, kein localhost, kein Port)`);
      if (!domains.includes(host)) domains.push(host);
    }
    if (domains.length > AI_LIMITS.researchDomains) throw httpError(400, `Recherche: höchstens ${AI_LIMITS.researchDomains} Seiten`);
    next.researchDomains = domains;
  }
  if (d.researchLinks !== undefined) {
    if (!RESEARCH_LINK_MODES.includes(d.researchLinks)) throw httpError(400, `Recherche-Links: erlaubt sind ${RESEARCH_LINK_MODES.join(', ')}`);
    next.researchLinks = d.researchLinks;
  }
  for (const key of ['perMinute', 'cooldownSeconds', 'dailyLimit', 'jukeboxUserLimit', 'jukeboxDailyLimit', 'researchDailyLimit', 'researchLinksMax']) {
    if (d[key] === undefined) continue;
    const n = Number(d[key]);
    const [min, max] = AI_LIMITS[key];
    if (!Number.isInteger(n) || n < min || n > max) throw httpError(400, `${key} muss eine ganze Zahl von ${min} bis ${max} sein`);
    next[key] = n;
  }
  if (d.replies !== undefined) {
    const replies = {};
    for (const kind of REPLY_KINDS) {
      const raw = d.replies?.[kind];
      const lines = (Array.isArray(raw) ? raw : String(raw ?? '').split('\n')).map((l) => String(l).trim()).filter(Boolean);
      if (lines.some((l) => l.length > AI_LIMITS.reply)) throw httpError(400, `Eine Antwort ist länger als ${AI_LIMITS.reply} Zeichen`);
      if (lines.length > AI_LIMITS.replies) throw httpError(400, `Höchstens ${AI_LIMITS.replies} Varianten pro Art`);
      replies[kind] = lines;
    }
    next.replies = replies;
  }
  if (d.wordList !== undefined) {
    try { aiWordList.setText(String(d.wordList ?? '')); } catch (err) { throw httpError(400, `Wortliste: ${err.message}`); }
  }
  settings = saveSettings(SETTINGS_FILE, { ...settings, ai: normalizeAiSettings(next) });
  return settings.ai;
}

/** Jukebox-Status fürs Panel. Ohne Schlüssel: available false + was in der .env fehlt. */
function getJukeboxState() {
  if (!jukebox) return { available: false, missingEnv: jukeboxMissingEnv, enabled: settings.ai.jukebox };
  return { available: true, enabled: settings.ai.jukebox, ...jukebox.status() };
}

function clearJukeboxCache() {
  if (!jukebox) throw httpError(503, `Jukebox ist nicht verfügbar — fehlt: ${jukeboxMissingEnv.join(', ')}`);
  return jukebox.clearCache();
}

/** Probefrage aus dem Panel: kompletter Ablauf mit allen Filtern, postet nichts. */
async function testAi(text) {
  if (!ai) throw httpError(503, 'KI ist nicht eingerichtet (ANTHROPIC_API_KEY fehlt)');
  const t = String(text ?? '').trim();
  if (!t) throw httpError(400, 'Bitte eine Testnachricht eingeben');
  return ai.reply({ userId: 'panel', authorName: 'Panel-Test', text: t, bypassUserLimit: true });
}

// --- Slash-Befehle ---

// Code-Befehle haben Vorrang: eine gleichnamige JSON-Eintragung darf /live nicht verdecken.
const CODE_COMMANDS = [
  ...(liveEnabled ? [{ name: 'live', description: 'Läuft gerade ein Stream?' }] : []),
  BIRTHDAY_COMMAND,
];
// RESERVED_NAMES (store.js): auch reserviert, wenn der Code-Befehl gerade deaktiviert
// ist — sonst legt man heute einen Textbefehl "live" an und wundert sich nach dem Twitch-Setup.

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

client.on('interactionCreate', async (interaction) => {
  // Geburtstag zuerst: hängt auch an Formularen und Knöpfen, nicht nur am Befehl.
  if (await handleBirthdayInteraction(interaction)) return;
  if (!interaction.isChatInputCommand()) return;

  const textCommand = textCommands[interaction.commandName];
  if (textCommand) {
    try {
      // Kann null sein, wenn die bei Discord registrierte Definition (noch)
      // keine User-Option hat — z.B. direkt nach dem Umstellen auf target,
      // solange die Registrierung noch nicht durch ist.
      const target = textCommand.target === true ? interaction.options.getUser(TARGET_OPTION) : null;
      // Gemeinsame Funktion mit dem KI-Werkzeug (store.js), damit beide gleich bleiben.
      const reply = renderTextCommand(textCommand, { targetId: target?.id });
      if (!reply) {
        return interaction.reply({ content: 'Bitte gib jemanden an. (Befehl wird gerade aktualisiert — gleich nochmal versuchen.)', ephemeral: true });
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
    // KI-Satz (höchstens ~4 s, sonst/bei Fehler der feste Text). Ein {streamer}
    // darin wird von buildLiveEmbed ersetzt, sonst bleibt der Satz wie er ist.
    const liveText = ai && settings.ai.live
      ? await ai.liveLine({ streamer, title, game }).catch(() => null)
      : null;
    const button = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setLabel(LIVE_BUTTON_LABEL || 'Zum Stream').setStyle(ButtonStyle.Link).setURL(url),
    );

    const msg = await channel.send({
      content,
      embeds: [buildLiveEmbed({ streamer, title, game, thumbnailUrl, profileImageUrl, url }, { color: ACCENT_COLOR, text: liveText || LIVE_EMBED_TEXT })],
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

// --- Zugangsdaten (Panel) ---

/** Panel-Zustand: pro Feld Quelle, Maske bzw. ID, und ob ein Neustart aussteht. */
function getSecretsState() {
  const fields = describeSecrets(process.env, storedSecrets, startConfig.values);
  return {
    fields,
    groups: SECRET_GROUPS,
    restartPending: fields.some((f) => f.pending),
    setupMode,
    discordError,
    // Wer ins Panel kommt, kann hier den Bot-Token tauschen — ein kurzes Passwort ist
    // damit ein echtes Risiko. Nur ein Hinweis, keine Sperre.
    weakPassword: ADMIN_PASSWORD.length < 12,
  };
}

/**
 * Speichert Panel-Werte ({ KEY: Wert }, leer = löschen). Wirkt erst nach dem Neustart.
 * Wirft 400 bei ungültigem Wert, 409 bei einem Feld, das die .env setzt.
 */
function setSecrets(changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw httpError(400, 'Erwartet: { FELD: Wert }');
  const next = { ...storedSecrets };
  for (const [key, raw] of Object.entries(changes)) {
    let value;
    try { value = parseSecretValue(key, raw); } catch (err) { throw httpError(400, err.message); }
    if (startConfig.sources[key] === 'env') throw httpError(409, `${key} ist über die .env gesetzt und kann hier nicht geändert werden`);
    if (value) next[key] = value; else delete next[key];
  }
  storedSecrets = saveSecrets(SECRETS_FILE, next);
  // Nur die Namen, nie die Werte.
  console.log(`[zugang] im Panel geändert: ${Object.keys(changes).join(', ')} — wirkt nach dem Neustart`);
  return getSecretsState();
}

/**
 * „Testen“: prüft den eingegebenen Wert (oder, ohne Eingabe, den nach dem Neustart
 * gültigen) gegen den echten Dienst. Zusammengehörige Werte kommen aus demselben Stand.
 */
async function testSecret(key, typedRaw) {
  let typed = '';
  if (typedRaw != null && String(typedRaw).trim()) {
    try { typed = parseSecretValue(key, typedRaw); } catch (err) { throw httpError(400, err.message); }
  }
  const next = resolveConfig(process.env, storedSecrets).values;
  const get = (k) => (k === key && typed && startConfig.sources[k] !== 'env' ? typed : next[k] ?? '');
  return { message: await checkSecret(key, get) };
}

let adminServer = null;

if (ADMIN_PASSWORD) {
  const adminApp = createAdminServer({
    password: ADMIN_PASSWORD,
    getBrand,
    getStatus: () => ({
      bot: client.user?.tag ?? null,
      ready: client.isReady(),
      setupMode,
      discordError,
      restartPending: getSecretsState().restartPending,
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      guildConfigured: Boolean(DISCORD_GUILD_ID),
      liveEnabled,
      counts: { text: Object.keys(textCommands).length, code: CODE_COMMANDS.length },
      lastRegistration,
      commandsFile: String(COMMANDS_FILE),
      bridge: bridge
        ? { available: true, enabled: settings.chatBridge.enabled, connection: bridge.status().connection, account: twitchAuth.info().login }
        : { available: false, missingEnv: bridgeMissingEnv },
      clips: clipFeed ? clipStatusSummary() : { available: false, missingEnv: clipMissingEnv },
      birthday: {
        count: Object.keys(birthdays).length,
        channelId: birthdayChannelId() || null,
        lastRun: settings.birthday.lastRun || null,
        ...birthdayScheduler.status(),
      },
      ai: ai
        ? { available: true, model: aiModel, on: AI_SWITCHES.filter((k) => settings.ai[k]), ...ai.status().usage }
        : { available: false },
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
    clips: {
      getState: getClipFeedState,
      setSettings: setClipFeedSettings,
    },
    birthdays: {
      getState: getBirthdayState,
      set: setBirthday,
      remove: deleteBirthday,
      setSettings: setBirthdaySettings,
      testPost: testBirthdayPost,
      postPrompt: postBirthdayPrompt,
    },
    ai: {
      getState: getAiState,
      setSettings: setAiSettings,
      test: testAi,
    },
    jukebox: {
      getState: getJukeboxState,
      clearCache: clearJukeboxCache,
    },
    secrets: {
      getState: getSecretsState,
      set: setSecrets,
      test: testSecret,
      restart: requestRestart,
    },
  });
  adminServer = adminApp.listen(Number(ADMIN_PORT), () => {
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
  if (clipFeed) clipFeed.reconcile();
  else console.log(`[clips] nicht verfügbar — fehlt: ${clipMissingEnv.join(', ')}`);
  // Erst nach der Discord-Verbindung starten: holt verpasste Tage nach und plant
  // den nächsten Lauf. Ohne Kanal bleibt der Kalender still (nur Einträge).
  if (!birthdayChannelId()) console.log('[geburtstag] kein Kanal gesetzt — Glückwünsche aus (Panel oder BIRTHDAY_CHANNEL_ID)');
  birthdayScheduler.start();
  console.log(ai
    ? `[ki] verfügbar (${aiModel}) — an: ${AI_SWITCHES.filter((k) => settings.ai[k]).join(', ') || 'nichts (im Panel einschalten)'}`
    : '[ki] aus — ANTHROPIC_API_KEY fehlt');
  if (jukebox) console.log(`[jukebox] verfügbar — ${settings.ai.jukebox ? 'an' : 'aus (im Panel einschalten)'}`);
  else console.log(`[jukebox] nicht verfügbar — fehlt: ${jukeboxMissingEnv.join(', ')}`);
});

// Nach einem Discord-Reconnect die Brücke ggf. wieder anwerfen.
client.on('shardResume', () => { bridge?.reconcile(); clipFeed?.reconcile(); });

client.on('error', (err) => console.error('[discord] Fehler:', err.message));

// HTTP zuerst starten: n8n bekommt so ein sauberes 503 statt Connection-Refused,
// falls Discord gerade noch verbindet oder kurz wegbricht.
const server = app.listen(Number(HTTP_PORT), () => {
  console.log(`[http] Endpoint lauscht auf Port ${HTTP_PORT}`);
});

/**
 * Scheitert der Login an den Zugangsdaten (Token falsch, privilegierter Intent nicht
 * freigeschaltet), hilft ein Neustart nicht — dann lieber im Setup-Modus weiterlaufen,
 * damit man es im Panel beheben kann. Netzwerkfehler & Co. dagegen beenden den Prozess
 * wie bisher, Docker startet ihn neu und der nächste Versuch klappt meist.
 */
function isLoginConfigError(err) {
  return err?.code === 'TokenInvalid' || err?.code === 4004 || err?.code === 4014
    || /invalid token|disallowed intents/i.test(err?.message ?? '');
}

/**
 * KI-Stimme ohne Brücke: MessageContent nur anfordern, wenn es im Developer Portal
 * eingeschaltet ist (Application-Flags), sonst scheitert der Login an "disallowed
 * intents". Ohne das Intent liefert Discord bei Erwähnung der Bot-Rolle keinen Text.
 */
async function enableAiMessageContent() {
  if (!aiAvailable || bridgeAvailable) return;
  const hint = 'Erwähnungen der Bot-Rolle kommen ohne Text an und werden ignoriert.';
  try {
    client.rest.setToken(DISCORD_BOT_TOKEN);
    const app = await client.rest.get(Routes.currentApplication());
    const flags = new ApplicationFlagsBitField(app?.flags ?? 0);
    if (flags.any([ApplicationFlags.GatewayMessageContent, ApplicationFlags.GatewayMessageContentLimited])) {
      client.options.intents = new IntentsBitField(client.options.intents).add(GatewayIntentBits.MessageContent).freeze();
      console.log('[ki] Message Content Intent aktiv — auch Erwähnungen der Bot-Rolle kommen mit Text an.');
    } else {
      console.warn(`[ki] "Message Content Intent" ist im Developer Portal aus. ${hint}`);
    }
  } catch (err) {
    console.warn(`[ki] Message-Content-Prüfung fehlgeschlagen (${err.message}). ${hint}`);
  }
}

if (setupMode) {
  console.log('[setup] Kein Bot-Token — es läuft nur das Admin-Panel. Dort unter „Zugangsdaten“ eintragen und „Bot neu starten“ klicken.');
} else {
  enableAiMessageContent().then(() => client.login(DISCORD_BOT_TOKEN)).catch((err) => {
    const intents = bridgeAvailable && /disallowed intents/i.test(err.message);
    const stay = Boolean(adminServer) && isLoginConfigError(err);
    const tag = stay ? '[discord]' : '[fatal]';
    console.error(`${tag} Discord-Login fehlgeschlagen:`, err.message);
    if (intents) {
      console.error(`${tag} Die Chat-Brücke ist konfiguriert (TWITCH_REDIRECT_URI) und braucht den "Message Content Intent".`);
      console.error(`${tag} Discord Developer Portal -> Bot -> Privileged Gateway Intents -> Message Content Intent einschalten,`);
      console.error(`${tag} oder TWITCH_REDIRECT_URI leeren (.env bzw. Panel „Zugangsdaten“), dann startet der Bot ohne Brücke.`);
    }
    if (!stay) process.exit(1);
    discordError = intents
      ? `${err.message} — „Message Content Intent“ im Developer Portal einschalten oder die Redirect-URI leeren`
      : err.message;
    console.error('[setup] Bot bleibt im Setup-Modus: Panel läuft weiter, Zugangsdaten dort korrigieren und neu starten.');
  });
}

/** Sauberes Herunterfahren, damit der Bot nicht minutenlang als "online" hängen bleibt. */
function shutdown(reason) {
  console.log(`[exit] ${reason}, fahre herunter`);
  server.close();
  adminServer?.close();
  bridge?.stop();
  clipFeed?.stop();
  birthdayScheduler.stop();
  client.destroy();
  process.exit(0);
}

/**
 * „Bot neu starten“ aus dem Panel: beendet den Prozess, Docker startet ihn über
 * restart: unless-stopped neu (das greift auch bei Exit-Code 0). Kurz warten, damit
 * die Antwort ans Panel noch rausgeht. Ohne Docker (npm start) endet der Bot einfach.
 */
function requestRestart() {
  setTimeout(() => shutdown('Neustart aus dem Panel'), 300);
}

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => shutdown(`${signal} empfangen`));
}
