// Werkzeuge, die die KI-Stimme bei Bedarf aufrufen darf. Die Ergebnisse rechnet
// der Code aus (Datum, Tage bis zum Geburtstag) — das Modell soll nicht rechnen.
//
// Geburtstage: nur Name, Tag und Monat. Das freiwillig angegebene Jahr verlässt
// den Server nie (es ist nur für den Alters-Zusatz im Glückwunsch gedacht).
import { sanitizeName, sanitizeInput, normalize } from './ai-guard.js';
import { isLeapYear, MONTH_NAMES } from './birthdays.js';
import { RESERVED_NAMES, kiEnabled, cleanKiHint } from './store.js';

export const BIRTHDAY_TOOL_NAME = 'geburtstage_nachschlagen';
export const BIRTHDAY_TOOL_LIMIT = 10;
/** So viele zurückliegende Geburtstage zeigt die Übersicht ("Wer hatte zuletzt?"). */
export const BIRTHDAY_TOOL_PAST = 3;
/** Liegt der Geburtstag höchstens so viele Tage zurück, steht bei einer Person auch "war vor X Tagen". */
const RECENT_DAYS = 30;

/** Werkzeug-Definition für die Claude API (strict: Eingabe passt garantiert zum Schema). */
export const BIRTHDAY_TOOL = {
  name: BIRTHDAY_TOOL_NAME,
  description:
    'Schlägt die Geburtstage nach, die Mitglieder dieses Discord-Servers mit /geburtstag eingetragen haben ' +
    '(nur Tag und Monat, nie Jahr oder Alter). Mit Namen: Geburtstag dieser Person, auch ob er gerade erst war. ' +
    `Mit leerem Namen: die letzten ${BIRTHDAY_TOOL_PAST} Geburtstage vor heute und die nächsten ` +
    `${BIRTHDAY_TOOL_LIMIT} ab heute (inklusive heute). Die Tage sind exakt gerechnet.`,
  strict: true,
  input_schema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Name oder Teil des Namens der gesuchten Person. Leerer Text = Übersicht (zuletzt und als Nächstes).',
      },
    },
    required: ['name'],
    additionalProperties: false,
  },
};

// ---------------------------------------------------------------- Textbefehle
export const COMMAND_TOOL_NAME = 'befehl_ausfuehren';

/** Namen der Textbefehle, die die KI auslösen darf: im Panel freigegeben, nicht reserviert. */
export function aiCommandNames(commands) {
  return Object.keys(commands ?? {})
    .filter((name) => !RESERVED_NAMES.includes(name) && kiEnabled(commands[name]))
    .sort();
}

/**
 * Werkzeug-Definition aus den aktuell geladenen Textbefehlen, oder null, wenn keiner
 * freigegeben ist. Wird pro Antwort neu gebaut, ist also nach einem Reload aktuell.
 * Beschreibung und Hinweis stammen aus dem Panel und werden wie die Persona gesäubert.
 */
export function buildCommandTool(commands) {
  const names = aiCommandNames(commands);
  if (!names.length) return null;
  const list = names.map((name) => {
    const c = commands[name];
    const hint = cleanKiHint(c.kiHinweis);
    return `- ${name}: ${cleanKiHint(c.description)}${hint ? ` (passt: ${hint})` : ''}${c.target === true ? ' [braucht ein Ziel]' : ''}`;
  });
  return {
    name: COMMAND_TOOL_NAME,
    description:
      'Führt einen Textbefehl dieses Discord-Servers aus: Der Bot postet dessen festen Text als Antwort auf die ' +
      'Nachricht; klappt das, ist die Antwort damit fertig. Nur nutzen, wenn die Person erkennbar möchte, dass du so etwas tust. ' +
      'Höchstens ein Befehl pro Nachricht. Befehle mit "[braucht ein Ziel]" richten sich an eine andere Person: ' +
      'gib dann bei "ziel" ihre Nummer aus der Liste "Erwähnte Personen" an.\nVerfügbare Befehle:\n' + list.join('\n'),
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        befehl: { type: 'string', enum: names, description: 'Name des Befehls.' },
        ziel: { type: 'integer', description: 'Nur bei Befehlen mit Ziel: Nummer der Person aus der Liste "Erwähnte Personen".' },
      },
      required: ['befehl'],
      additionalProperties: false,
    },
  };
}

/** Liste der möglichen Ziele für den Prompt: nur Nummer + Anzeigename, nie IDs. */
export function targetListText(targets) {
  if (!targets?.length) return 'Erwähnte Personen: niemand (außer dir und der Person, die schreibt).';
  return `Erwähnte Personen (mögliche Ziele für Befehle):\n${targets.map((t, i) => `${i + 1}. ${sanitizeName(t.name, 40)}`).join('\n')}`;
}

/** Pings für einen Befehlstext der KI: nur der Ziel-User, nie @everyone/@here, keine Rollen. */
export function commandAllowedMentions(targetId) {
  return { parse: [], users: targetId ? [String(targetId)] : [] };
}

// ---------------------------------------------------------------- Stream-Status
export const STREAM_TOOL_NAME = 'stream_status';

/** Werkzeug-Definition: keine Eingabe. Nur wenn Twitch konfiguriert und im Panel erlaubt. */
export const STREAM_TOOL = {
  name: STREAM_TOOL_NAME,
  description:
    'Prüft, ob der Twitch-Kanal dieses Servers gerade live ist, und liefert dann Titel und Spiel des Streams. ' +
    'Nutze es, wenn jemand fragt, ob gestreamt wird, was gerade läuft oder ob der Streamer online ist.',
  strict: true,
  input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
};

/**
 * Ergebnis des Werkzeugs als Text. stream = Objekt aus der Twitch-API (user_name, title,
 * game_name, started_at) oder null/undefined = offline. Titel und Spiel sind Fremddaten.
 */
export function streamStatusText(stream, { streamer = '', now = new Date() } = {}) {
  const name = sanitizeName(stream?.user_name || streamer, 60);
  if (!stream) return `${name} ist gerade nicht live.`;
  const title = sanitizeInput(String(stream.title ?? '').replace(/[\r\n]/g, ' '), 200) || '(kein Titel)';
  const game = sanitizeInput(String(stream.game_name ?? '').replace(/[\r\n]/g, ' '), 100) || '(unbekannt)';
  const started = Date.parse(stream.started_at ?? '');
  const minutes = Number.isFinite(started) ? Math.max(0, Math.round((now.getTime() - started) / 60_000)) : null;
  const since = minutes === null ? '' : minutes < 60 ? ` Live seit ${minutes} Minuten.` : ` Live seit ${Math.floor(minutes / 60)} Stunden und ${minutes % 60} Minuten.`;
  return `${name} ist gerade live.${since}\nTitel: ${title}\nSpiel: ${game}`;
}

const WEEKDAYS = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];

/** Tage zwischen heute und dem Geburtstag "MM-DD" im Jahr year (negativ = liegt zurück). 29.02. in Nicht-Schaltjahren -> 28.02. */
function diffInYear(date, today, year) {
  const [month, day] = String(date).split('-').map(Number);
  const d = month === 2 && day === 29 && !isLeapYear(year) ? 28 : day;
  const start = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  return Math.round((Date.UTC(year, month - 1, d) - start) / 86_400_000);
}

/** Tage bis zum nächsten Geburtstag (0 = heute). */
export function daysUntil(date, today) {
  const y = today.getFullYear();
  const diff = diffInYear(date, today, y);
  return diff >= 0 ? diff : diffInYear(date, today, y + 1);
}

/** Tage seit dem letzten Geburtstag (0 = heute). */
export function daysSince(date, today) {
  const y = today.getFullYear();
  const diff = diffInYear(date, today, y);
  return diff <= 0 ? Math.abs(diff) : -diffInYear(date, today, y - 1);
}

function whenText(days) {
  if (days === 0) return 'heute!';
  if (days === 1) return 'morgen';
  return `in ${days} Tagen`;
}

function agoText(days) {
  return days === 1 ? 'gestern' : `vor ${days} Tagen`;
}

function dateText(e) {
  const [month, day] = e.date.split('-').map(Number);
  return `${sanitizeName(e.name, 40)}: ${day}. ${MONTH_NAMES[month - 1]}`;
}

/** Zeile für die Vorschau: "in X Tagen". withRecent: auch "war vor X Tagen", wenn er gerade erst war. */
function line(e, today, { withRecent = false } = {}) {
  const next = daysUntil(e.date, today);
  const ago = daysSince(e.date, today);
  if (withRecent && ago > 0 && ago <= RECENT_DAYS) {
    return `- ${dateText(e)} (war ${agoText(ago)}; nächstes Mal ${whenText(next)})`;
  }
  return `- ${dateText(e)} (${whenText(next)})`;
}

function pastLine(e, today) {
  return `- ${dateText(e)} (war ${agoText(daysSince(e.date, today))})`;
}

/**
 * Ergebnis des Werkzeugs als Text.
 * entries: [{ name, tag?, date: "MM-DD" }] — nur Mitglieder, die noch auf dem Server sind.
 */
export function lookupBirthdays(entries, { name = '', today = new Date(), limit = BIRTHDAY_TOOL_LIMIT } = {}) {
  const head = `Heute ist ${WEEKDAYS[today.getDay()]}, ${today.getDate()}. ${MONTH_NAMES[today.getMonth()]} ${today.getFullYear()}.`;
  const list = (entries ?? []).filter((e) => /^\d{2}-\d{2}$/.test(e?.date ?? ''));
  if (!list.length) {
    return `${head}\nEs hat noch niemand einen Geburtstag eingetragen. Eintragen geht mit /geburtstag.`;
  }
  const byDate = (a, b) => daysUntil(a.date, today) - daysUntil(b.date, today) || String(a.name).localeCompare(String(b.name), 'de');
  // "@" vorher weg: normalize() liest es sonst als Leetspeak-"a".
  const query = normalize(String(name ?? '').trim().replace(/^@+/, '').trim());

  if (!query) {
    const next = [...list].sort(byDate).slice(0, limit);
    // Zuletzt: wer heute dran ist, steht schon bei "als Nächstes".
    const past = list
      .filter((e) => daysUntil(e.date, today) !== 0)
      .sort((a, b) => daysSince(a.date, today) - daysSince(b.date, today) || String(a.name).localeCompare(String(b.name), 'de'))
      .slice(0, BIRTHDAY_TOOL_PAST);
    const count = list.length === 1 ? 'Ein Geburtstag' : `${list.length} Geburtstage`;
    const parts = [`${head}\n${count} eingetragen, nur Tag und Monat bekannt.`];
    if (past.length) parts.push(`Zuletzt hatten Geburtstag:\n${past.map((e) => pastLine(e, today)).join('\n')}`);
    parts.push(`Als Nächstes:\n${next.map((e) => line(e, today)).join('\n')}`);
    return parts.join('\n');
  }

  const hits = list
    .filter((e) => normalize(e.name).includes(query) || (e.tag && normalize(e.tag).includes(query)))
    .sort(byDate)
    .slice(0, limit);
  if (!hits.length) {
    return `${head}\nZu "${sanitizeName(name, 40)}" ist kein Geburtstag eingetragen. Vielleicht hat die Person nichts eingetragen; das geht mit /geburtstag.`;
  }
  return `${head}\nGefunden (nur Tag und Monat bekannt):\n${hits.map((e) => line(e, today, { withRecent: true })).join('\n')}`;
}
