// Werkzeuge, die die KI-Stimme bei Bedarf aufrufen darf. Die Ergebnisse rechnet
// der Code aus (Datum, Tage bis zum Geburtstag) — das Modell soll nicht rechnen.
//
// Geburtstage: nur Name, Tag und Monat. Das freiwillig angegebene Jahr verlässt
// den Server nie (es ist nur für den Alters-Zusatz im Glückwunsch gedacht).
import { sanitizeName, normalize } from './ai-guard.js';
import { isLeapYear, MONTH_NAMES } from './birthdays.js';

export const BIRTHDAY_TOOL_NAME = 'geburtstage_nachschlagen';
export const BIRTHDAY_TOOL_LIMIT = 10;

/** Werkzeug-Definition für die Claude API (strict: Eingabe passt garantiert zum Schema). */
export const BIRTHDAY_TOOL = {
  name: BIRTHDAY_TOOL_NAME,
  description:
    'Schlägt die Geburtstage nach, die Mitglieder dieses Discord-Servers mit /geburtstag eingetragen haben ' +
    '(nur Tag und Monat, nie Jahr oder Alter). Mit Namen: Geburtstag dieser Person. Mit leerem Namen: ' +
    `die nächsten ${BIRTHDAY_TOOL_LIMIT} Geburtstage ab heute, inklusive heute.`,
  strict: true,
  input_schema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Name oder Teil des Namens der gesuchten Person. Leerer Text = die nächsten Geburtstage.',
      },
    },
    required: ['name'],
    additionalProperties: false,
  },
};

const WEEKDAYS = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];

/** Tage von heute bis zum nächsten Geburtstag "MM-DD" (0 = heute). 29.02. in Nicht-Schaltjahren -> 28.02. */
export function daysUntil(date, today) {
  const [month, day] = String(date).split('-').map(Number);
  const start = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  for (const year of [today.getFullYear(), today.getFullYear() + 1]) {
    const d = month === 2 && day === 29 && !isLeapYear(year) ? 28 : day;
    const diff = Math.round((Date.UTC(year, month - 1, d) - start) / 86_400_000);
    if (diff >= 0) return diff;
  }
  return null;
}

function whenText(days) {
  if (days === 0) return 'heute!';
  if (days === 1) return 'morgen';
  return `in ${days} Tagen`;
}

function line(e, today) {
  const [month, day] = e.date.split('-').map(Number);
  return `- ${sanitizeName(e.name, 40)}: ${day}. ${MONTH_NAMES[month - 1]} (${whenText(daysUntil(e.date, today))})`;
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
    return `${head}\nDie nächsten Geburtstage (${list.length} eingetragen, nur Tag und Monat bekannt):\n${next.map((e) => line(e, today)).join('\n')}`;
  }

  const hits = list
    .filter((e) => normalize(e.name).includes(query) || (e.tag && normalize(e.tag).includes(query)))
    .sort(byDate)
    .slice(0, limit);
  if (!hits.length) {
    return `${head}\nZu "${sanitizeName(name, 40)}" ist kein Geburtstag eingetragen. Vielleicht hat die Person nichts eingetragen; das geht mit /geburtstag.`;
  }
  return `${head}\nGefunden (nur Tag und Monat bekannt):\n${hits.map((e) => line(e, today)).join('\n')}`;
}
