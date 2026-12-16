// Zugangsdaten aus dem Admin-Panel (Tokens, Secrets, IDs). Liegen als secrets.json
// im data/-Mount neben settings.json, nur für den Bot-User lesbar (0600).
//
// Rangfolge pro Key: ein NICHT LEERER Wert aus der .env gewinnt, sonst der Wert aus
// dem Panel, sonst leer. "Nicht leer" ist wichtig: wer .env.example kopiert hat, hat
// alle Keys als KEY= drin, Docker reicht sie als leere Strings durch — die sollen das
// Panel-Feld nicht sperren.
//
// Geänderte Werte wirken erst nach einem Neustart (Button im Panel): Intents, Slash-
// Befehle und Clients werden beim Start fest verdrahtet.
import { existsSync, readFileSync, writeFileSync, renameSync, chmodSync } from 'node:fs';
import { parseTwitchLogin } from './settings.js';

const MAX = 500;
const SNOWFLAKE = /^\d{5,25}$/;
// Tokens/Keys: druckbares ASCII ohne Leerzeichen. Verhindert eingefügte Zeilenumbrüche
// und Anführungszeichen-Reste, ohne Formate einzelner Anbieter festzunageln.
const TOKEN = /^[\x21-\x7e]+$/;

function token(label) {
  return (v) => {
    if (!TOKEN.test(v)) throw new Error(`${label}: keine Leerzeichen oder Sonderzeichen außerhalb von ASCII`);
    if (v.length < 8) throw new Error(`${label}: zu kurz`);
    return v;
  };
}

function snowflake(label) {
  return (v) => {
    if (!SNOWFLAKE.test(v)) throw new Error(`${label}: nur Ziffern (Discord-ID, Rechtsklick -> ID kopieren)`);
    return v;
  };
}

function redirectUri(v) {
  let url;
  try { url = new URL(v); } catch { throw new Error('Redirect-URI: keine gültige URL'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Redirect-URI: muss mit http:// oder https:// beginnen');
  if (url.pathname === '/' || /^\/(api|login)(\/|$)/.test(url.pathname)) {
    throw new Error('Redirect-URI: braucht einen eigenen Pfad, z.B. /twitch/callback');
  }
  return v;
}

/**
 * Alle Felder, die im Panel gepflegt werden können. Der key ist zugleich der Name
 * der Env-Variable. secret = nie im Klartext ans Panel; test = Prüfung per Button.
 */
export const SECRET_FIELDS = [
  { key: 'DISCORD_BOT_TOKEN', group: 'discord', label: 'Bot-Token', secret: true, test: true,
    hint: 'Discord Developer Portal -> Bot -> Reset Token. Pflicht, ohne ihn läuft nur dieses Panel.',
    parse: (v) => token('Bot-Token')(v.replace(/^Bot\s+/i, '')) },
  { key: 'DISCORD_GUILD_ID', group: 'discord', label: 'Server-ID', test: true,
    hint: 'Rechtsklick auf den Server -> ID kopieren. Ohne sie werden keine Slash-Befehle registriert.',
    parse: snowflake('Server-ID') },
  { key: 'DISCORD_CHANNEL_ID', group: 'discord', label: 'Kanal für die Live-Ansage',
    hint: 'Ziel der /notify-Ansage. Nur nötig, wenn die Go-live-Meldung genutzt wird.',
    parse: snowflake('Kanal-ID') },
  { key: 'BIRTHDAY_CHANNEL_ID', group: 'discord', label: 'Standard-Kanal für Geburtstage',
    hint: 'Gilt nur, solange unter „Geburtstage“ kein Kanal gewählt ist.',
    parse: snowflake('Kanal-ID') },
  { key: 'TWITCH_CLIENT_ID', group: 'twitch', label: 'Client-ID', test: true,
    hint: 'Aus der Twitch-Entwicklerkonsole (dev.twitch.tv). Für /live, Clips und Chat-Brücke.',
    parse: token('Client-ID') },
  { key: 'TWITCH_CLIENT_SECRET', group: 'twitch', label: 'Client-Secret', secret: true, test: true,
    hint: 'Gehört zur Client-ID. Testen prüft beide zusammen.',
    parse: token('Client-Secret') },
  { key: 'TWITCH_LOGIN', group: 'twitch', label: 'Twitch-Kanal', test: true,
    hint: 'Login-Name aus twitch.tv/…, ein Link geht auch.',
    parse: (v) => parseTwitchLogin(v) },
  { key: 'TWITCH_REDIRECT_URI', group: 'twitch', label: 'Redirect-URI (Chat-Brücke)',
    hint: 'Exakt wie in der Twitch-App eingetragen, z.B. https://bot.example.de/twitch/callback. Achtung: schaltet den „Message Content Intent“ ein.',
    parse: redirectUri },
  { key: 'ANTHROPIC_API_KEY', group: 'ai', label: 'Claude-API-Key', secret: true, test: true,
    hint: 'platform.claude.com -> Settings -> API keys. Schaltet die KI-Stimme frei.',
    parse: token('API-Key') },
  { key: 'YOUTUBE_API_KEY', group: 'ai', label: 'YouTube-API-Key (Jukebox)', secret: true, test: true,
    hint: 'YouTube Data API v3. Braucht zusätzlich den Claude-API-Key.',
    parse: token('API-Key') },
  { key: 'NOTIFY_TOKEN', group: 'other', label: 'Notify-Token', secret: true,
    hint: 'Schützt /notify: Aufrufer müssen den Header X-Notify-Token mitschicken. Leer = offen (nur intern erreichbar).',
    parse: token('Notify-Token') },
];

export const SECRET_GROUPS = { discord: 'Discord', twitch: 'Twitch', ai: 'KI-Stimme & Jukebox', other: 'Sonstiges' };

const FIELD = new Map(SECRET_FIELDS.map((f) => [f.key, f]));
export const SECRET_KEYS = SECRET_FIELDS.map((f) => f.key);

/**
 * Prüft einen Panel-Wert. Leer (oder null) = löschen -> ''. Wirft mit verständlicher
 * Meldung bei unbekanntem Key oder ungültigem Wert.
 */
export function parseSecretValue(key, value) {
  const field = FIELD.get(key);
  if (!field) throw new Error(`Unbekanntes Feld: ${String(key).slice(0, 40)}`);
  const v = value == null ? '' : String(value).trim();
  if (!v) return '';
  if (v.length > MAX) throw new Error(`${field.label}: höchstens ${MAX} Zeichen`);
  return field.parse(v);
}

/** Nur bekannte Keys mit nicht leerem String-Wert; alles andere fliegt raus. */
function clean(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const key of SECRET_KEYS) {
    if (typeof raw[key] === 'string' && raw[key].trim()) out[key] = raw[key].trim();
  }
  return out;
}

/** Liest secrets.json. Fehlt sie, ist das kein Fehler. Kaputt = leer + Fehlermeldung. */
export function loadSecrets(file) {
  if (!existsSync(file)) return { values: {}, error: null };
  try {
    return { values: clean(JSON.parse(readFileSync(file, 'utf8'))), error: null };
  } catch (err) {
    return { values: {}, error: `secrets.json unlesbar oder ungültig: ${err.message}` };
  }
}

/** Schreibt secrets.json atomar und nur für den Besitzer lesbar. Gibt den sauberen Stand zurück. */
export function saveSecrets(file, values) {
  const data = clean(values);
  const json = JSON.stringify(data, null, 2);
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, json, { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, json, { mode: 0o600 });
  }
  try { chmodSync(file, 0o600); } catch { /* z.B. Windows: egal */ }
  return data;
}

/**
 * Führt .env und Panel zusammen. Gibt pro Key den wirksamen Wert und seine Quelle
 * ('env' | 'panel' | 'none') zurück.
 */
export function resolveConfig(env, stored) {
  const values = {};
  const sources = {};
  for (const key of SECRET_KEYS) {
    const fromEnv = typeof env?.[key] === 'string' ? env[key].trim() : '';
    const fromPanel = typeof stored?.[key] === 'string' ? stored[key].trim() : '';
    if (fromEnv) { values[key] = fromEnv; sources[key] = 'env'; }
    else if (fromPanel) { values[key] = fromPanel; sources[key] = 'panel'; }
    else { values[key] = ''; sources[key] = 'none'; }
  }
  return { values, sources };
}

/** Maskiert ein Secret: höchstens die letzten 4 Zeichen, und die nur bei langen Werten. */
export function maskSecret(value) {
  if (!value) return '';
  return value.length >= 16 ? `••••${value.slice(-4)}` : '••••';
}

/**
 * Zustand fürs Panel. applied = beim Start wirksame Werte (resolveConfig().values).
 * Secrets verlassen den Server nie im Klartext: für sie gibt es nur die Maske.
 * pending = gespeichert, aber erst nach dem Neustart wirksam.
 */
export function describeSecrets(env, stored, applied) {
  const next = resolveConfig(env, stored);
  return SECRET_FIELDS.map((f) => {
    const value = next.values[f.key];
    return {
      key: f.key,
      group: f.group,
      label: f.label,
      hint: f.hint,
      secret: Boolean(f.secret),
      testable: Boolean(f.test),
      source: next.sources[f.key],
      value: f.secret ? null : value,
      preview: f.secret ? maskSecret(value) : null,
      pending: value !== (applied?.[f.key] ?? ''),
    };
  });
}
