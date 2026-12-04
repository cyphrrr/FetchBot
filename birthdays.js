// Geburtstagskalender: Laden, Validieren, Speichern (birthdays.json) und die
// reine Kalender-Logik (wer hat wann Geburtstag, welche Tage sind fällig).
// Bewusst ohne Discord-Bezug, damit Bot, Panel und Tests dieselben Regeln nutzen.
//
// Gespeichert wird NUR Tag + Monat (kein Jahr) — datensparsam, kein Alter.
// Datei: { "<userId>": { "date": "MM-DD", "addedAt": "<ISO>" } }
//
// Tage werden in der LOKALEN Zeit des Prozesses gerechnet. Im Container setzt
// man dafür TZ (z.B. Europe/Berlin), siehe README.
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';

export const USERID_RULE = /^\d{5,25}$/;
export const DATE_RULE = /^(\d{2})-(\d{2})$/;
const DAY_KEY_RULE = /^\d{4}-\d{2}-\d{2}$/;

/** Höchstens so viele verpasste Tage werden nachträglich gratuliert. */
export const MAX_BACKFILL_DAYS = 7;

export const MONTH_NAMES = [
  'Januar', 'Februar', 'März', 'April', 'Mai', 'Juni',
  'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember',
];

const pad = (n) => String(n).padStart(2, '0');

export function isLeapYear(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

/** Tage im Monat; Februar mit 29, weil der 29.02. als Geburtstag gültig ist. */
function daysInMonth(month) {
  return [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
}

/** "MM-DD" aus Monat/Tag (Zahlen oder Zahl-Strings). */
export function toDateString(month, day) {
  return `${pad(Number(month))}-${pad(Number(day))}`;
}

/** "MM-DD" -> { month, day } oder null. */
export function parseDateString(s) {
  const m = DATE_RULE.exec(String(s ?? ''));
  return m ? { month: Number(m[1]), day: Number(m[2]) } : null;
}

/** "MM-DD" -> "24. Dezember" für Anzeigen. */
export function formatDate(s) {
  const p = parseDateString(s);
  return p ? `${p.day}. ${MONTH_NAMES[p.month - 1]}` : String(s);
}

/** Lokales Datum -> "YYYY-MM-DD" (Schlüssel für lastRun). */
export function dayKey(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** "YYYY-MM-DD" -> lokales Date um 12:00 (Mittag: robust gegen Sommerzeit-Sprünge). */
export function parseDayKey(key) {
  if (!DAY_KEY_RULE.test(String(key ?? ''))) return null;
  const [y, m, d] = key.split('-').map(Number);
  const date = new Date(y, m - 1, d, 12);
  return dayKey(date) === key ? date : null;
}

/**
 * Prüft einen Eintrag. Gibt eine deutsche Fehlermeldung zurück oder null.
 * Der 29.02. ist erlaubt (wird in Nicht-Schaltjahren am 28.02. gefeiert).
 */
export function validateBirthday(userId, { month, day } = {}) {
  if (!USERID_RULE.test(String(userId ?? ''))) return 'Ungültige User-ID';
  const m = Number(month);
  const d = Number(day);
  if (!Number.isInteger(m) || m < 1 || m > 12) return 'Monat muss zwischen 1 und 12 liegen';
  if (!Number.isInteger(d) || d < 1 || d > daysInMonth(m)) {
    return `Den ${d || '?'}. ${MONTH_NAMES[m - 1]} gibt es nicht`;
  }
  return null;
}

/** Reduziert einen gespeicherten Eintrag auf die bekannten Felder. */
export function normalizeBirthday(entry) {
  return {
    date: String(entry.date),
    addedAt: typeof entry.addedAt === 'string' ? entry.addedAt : new Date().toISOString(),
  };
}

/** Prüft einen gespeicherten Eintrag (userId + {date}). */
function validateStored(userId, entry) {
  const p = parseDateString(entry?.date);
  if (!p) return 'Datum muss im Format MM-DD sein';
  return validateBirthday(userId, p);
}

/**
 * Liest birthdays.json. Fehlende Datei = leerer Kalender (kein Fehler).
 * Kaputte Datei oder ungültige Einträge landen in errors — der Bot startet trotzdem.
 */
export function loadBirthdays(file) {
  if (!existsSync(file)) return { birthdays: {}, errors: [] };
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    return { birthdays: {}, errors: [`${file} nicht lesbar (${err.message})`] };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { birthdays: {}, errors: [`${file}: erwartet wird ein Objekt { userId: { date } }`] };
  }

  const birthdays = {};
  const errors = [];
  for (const [userId, entry] of Object.entries(raw)) {
    const problem = validateStored(userId, entry);
    if (problem) {
      errors.push(`Geburtstag von ${userId} übersprungen: ${problem}`);
      continue;
    }
    birthdays[userId] = normalizeBirthday(entry);
  }
  return { birthdays, errors };
}

/**
 * Validiert ALLE Einträge und schreibt atomar (tmp + rename), Fallback direkt
 * (Einzeldatei-Bind-Mount). Wirft bei ungültigen Daten — nie Schrott auf der Platte.
 */
export function saveBirthdays(file, birthdays) {
  const clean = {};
  for (const [userId, entry] of Object.entries(birthdays)) {
    const problem = validateStored(userId, entry);
    if (problem) throw new Error(`${userId}: ${problem}`);
    clean[userId] = normalizeBirthday(entry);
  }

  const json = JSON.stringify(clean, null, 2) + '\n';
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, json, 'utf8');
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, json, 'utf8');
  }
  return clean;
}

/**
 * User-IDs, die am gegebenen (lokalen) Tag Geburtstag haben.
 * Schaltjahr-Regel: in Nicht-Schaltjahren feiern 29.02.-Kinder am 28.02.
 */
export function birthdaysOn(birthdays, date) {
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const wanted = new Set([toDateString(month, day)]);
  if (month === 2 && day === 28 && !isLeapYear(date.getFullYear())) wanted.add('02-29');

  return Object.entries(birthdays)
    .filter(([, e]) => wanted.has(e.date))
    .map(([userId]) => userId)
    .sort();
}

/**
 * Welche Tage muss der Scheduler jetzt abarbeiten? Liefert "YYYY-MM-DD"-Schlüssel,
 * älteste zuerst.
 *   - Heute zählt erst, wenn die Ansage-Stunde erreicht ist.
 *   - lastRun leer (allererster Lauf): nur heute, nichts rückwirkend.
 *   - Sonst alle Tage nach lastRun, höchstens MAX_BACKFILL_DAYS zurück — damit nach
 *     einem Ausfall (Bot über Mitternacht offline) niemand übergangen wird.
 *   - lastRun in der Zukunft (Uhr verstellt): nichts.
 */
export function pendingDays(lastRun, now, hour) {
  const todayKey = dayKey(now);
  const includeToday = now.getHours() >= hour;

  const last = parseDayKey(lastRun);
  if (!last) return includeToday ? [todayKey] : [];
  if (lastRun >= todayKey) return [];

  const days = [];
  const cursor = new Date(last);
  for (;;) {
    cursor.setDate(cursor.getDate() + 1);
    const key = dayKey(cursor);
    if (key > todayKey) break;
    if (key === todayKey && !includeToday) break;
    days.push(key);
  }
  // Nur die letzten MAX_BACKFILL_DAYS (inkl. heute) — ältere Ausfälle verfallen.
  const oldestAllowed = new Date(now.getFullYear(), now.getMonth(), now.getDate() - MAX_BACKFILL_DAYS, 12);
  return days.filter((k) => k >= dayKey(oldestAllowed));
}

/** Nächster Zeitpunkt "hour:00" lokal, der nach `now` liegt. */
export function nextRunAt(now, hour) {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next;
}
