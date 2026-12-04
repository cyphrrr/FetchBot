// Täglicher Geburtstags-Scheduler. Kein Cron, keine Abhängigkeit: ein Timer auf
// die nächste Ansage-Stunde, danach neu planen.
//
// Die Garantie ("jeder Geburtstag wird genau einmal angesagt") steckt in lastRun
// (in settings.json): Ein Lauf arbeitet alle fälligen Tage seit lastRun ab und
// setzt lastRun erst NACH erfolgreicher Ansage. Dadurch
//   - kein Doppelpost (Neustart am selben Tag: lastRun === heute -> nichts zu tun),
//   - kein verpasster Tag (Bot war offline: beim Start werden die Tage nachgeholt),
//   - Discord-Fehler: lastRun bleibt stehen, Wiederholung nach RETRY_MS.
import { birthdaysOn, pendingDays, nextRunAt, parseDayKey, dayKey } from './birthdays.js';

export const RETRY_MS = 15 * 60 * 1000;

/**
 * deps:
 *   getBirthdays()  — aktuelle Map { userId: { date } }
 *   getConfig()     — { hour, channelId } ; ohne channelId ist das Feature aus
 *   getLastRun()    — "YYYY-MM-DD" | ''
 *   setLastRun(key) — speichert den zuletzt erledigten Tag
 *   announce(days)  — async; days = [{ day: "YYYY-MM-DD", userIds:[…], belated:bool }]
 *                     (nur Tage mit Geburtstagen). Wirft bei Fehlschlag.
 *   now, setTimer, clearTimer, log — für Tests injizierbar
 */
export function createBirthdayScheduler({
  getBirthdays,
  getConfig,
  getLastRun,
  setLastRun,
  announce,
  now = () => new Date(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  log = (msg) => console.log(`[geburtstag] ${msg}`),
}) {
  let timer = null;
  let running = null; // laufender Durchgang (Promise), damit sich zwei nie überlappen
  let lastError = null;
  let nextAt = null;

  /** Arbeitet alle fälligen Tage ab. Gibt { status, days } zurück, wirft nicht. */
  async function runPending() {
    const cfg = getConfig();
    if (!cfg.channelId) return { status: 'aus', days: [] };

    const current = now();
    const due = pendingDays(getLastRun(), current, cfg.hour);
    if (due.length === 0) return { status: 'nichts-fällig', days: [] };

    const todayKey = dayKey(current);
    const birthdays = getBirthdays();
    const days = due
      .map((day) => ({ day, userIds: birthdaysOn(birthdays, parseDayKey(day)), belated: day !== todayKey }))
      .filter((d) => d.userIds.length > 0);

    try {
      if (days.length) await announce(days);
      setLastRun(due[due.length - 1]);
      lastError = null;
      const n = days.reduce((s, d) => s + d.userIds.length, 0);
      log(`${due.join(', ')} erledigt — ${n ? n + ' Geburtstag(e) angesagt' : 'keine Geburtstage'}`);
      return { status: 'ok', days };
    } catch (err) {
      lastError = err.message;
      log(`Ansage fehlgeschlagen (${err.message}) — neuer Versuch in ${RETRY_MS / 60000} min`);
      return { status: 'fehler', days, error: err.message };
    }
  }

  /** Serialisiert Durchläufe: ein zweiter Aufruf wartet auf den ersten. */
  function runOnce() {
    const run = (running ?? Promise.resolve()).then(runPending);
    running = run;
    const clear = () => { if (running === run) running = null; };
    run.then(clear, clear);
    return run;
  }

  function schedule(delayMs) {
    if (timer) clearTimer(timer);
    nextAt = new Date(now().getTime() + delayMs);
    timer = setTimer(tick, delayMs);
  }

  function scheduleNext() {
    const current = now();
    schedule(nextRunAt(current, getConfig().hour).getTime() - current.getTime());
  }

  async function tick() {
    timer = null;
    const result = await runOnce();
    if (result.status === 'fehler') schedule(RETRY_MS);
    else scheduleNext();
  }

  return {
    /** Beim Start bzw. nach Discord-Verbindung: fällige Tage nachholen und planen. */
    start: () => tick(),
    /** Nach Einstellungs-Änderung (Stunde/Kanal): sofort prüfen und neu planen. */
    reschedule: () => tick(),
    /** Für Panel/Tests: einmal sofort abarbeiten, ohne den Timer anzufassen. */
    runNow: () => runOnce(),
    stop() {
      if (timer) clearTimer(timer);
      timer = null;
      nextAt = null;
    },
    status: () => ({ nextRunAt: nextAt ? nextAt.toISOString() : null, lastError }),
  };
}
