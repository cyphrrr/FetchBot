// Clip-Feed: neue Twitch-Clips eines Kanals automatisch in einen Discord-Kanal posten.
//
// Twitch hat kein EventSub-Ereignis für neue Clips (Stand Dezember 2026), deshalb ein
// regelmäßiger Abruf von GET /helix/clips mit dem App-Token (kein Scope nötig).
//
// Garantien, und wo sie stecken:
//   - Jeder Clip höchstens einmal: gepostete/verworfene Clip-IDs stehen in state.seen,
//     wartende in state.pending — beides in clip-feed.json (übersteht Neustarts).
//     Ein Clip gilt erst NACH dem erfolgreichen Senden als gepostet. Nur wenn der
//     Prozess genau zwischen Senden und Speichern stirbt, kann er doppelt kommen.
//   - Nichts verloren: Abgerufen wird ab dem letzten erfolgreichen Abruf minus
//     OVERLAP_MS (Twitch zeigt Clips teils verzögert an). Nach einem Ausfall wird
//     nachgeholt, höchstens MAX_CATCHUP_MS weit zurück.
//   - Erstaktivierung: Einschalten (oder Kanalwechsel) setzt state.since = jetzt.
//     Ältere Clips werden nie gepostet — auch nicht beim erneuten Einschalten nach
//     einer Pause. Gefiltert wird hier im Code, weil Twitch started_at auf die
//     Minute abschneidet.
//   - Verzögerung > 0: Ein Clip ist fällig bei created_at + Verzögerung. Vor dem
//     Posten wird per ID geprüft, ob es ihn noch gibt; gelöschte werden verworfen.
//
// Fehler (Twitch weg, Kanal gelöscht, Discord-Rechte) werfen nie bis in den Bot
// durch: sie landen geloggt im Status (Panel) und es gibt einen neuen Versuch.
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { PermissionFlagsBits, escapeMarkdown } from 'discord.js';

export const POLL_MS = 60_000;                 // Abrufintervall
export const POLL_JITTER_MS = 5_000;           // ± Streuung, damit mehrere Bots nicht im Gleichtakt fragen
export const OVERLAP_MS = 15 * 60_000;         // so weit vor den letzten Abruf zurückschauen
export const MAX_CATCHUP_MS = 7 * 24 * 60 * 60_000; // nach langem Ausfall höchstens 7 Tage nachholen
export const PRUNE_MARGIN_MS = 60 * 60_000;    // Puffer, bevor gesehene IDs vergessen werden
export const BACKOFF_MAX_MS = 5 * 60_000;
export const SEND_GIVE_UP_MS = 24 * 60 * 60_000; // Discord-Fehler: so lange wird ein Clip weiter versucht
export const USER_RECHECK_MS = 60 * 60_000;    // Kanal stündlich neu auflösen (gelöscht/gesperrt?)
export const POSTS_PER_TICK = 10;              // nach einem Ausfall nicht den Kanal fluten
const MAX_PAGES = 10;                          // Twitch liefert über alle Seiten eh nur ~1000
const ID_BATCH = 100;                          // Get Clips: max. 100 IDs pro Anfrage
const RATE_LIMIT_RESERVE = 5;                  // unter so vielen Restpunkten bis zum Reset warten
const DISCORD_MESSAGE_MAX = 2000;

/** Rechte, die der Bot im Clip-Kanal braucht — mit deutschen Namen fürs Panel. */
export const CLIP_PERMISSIONS = [
  [PermissionFlagsBits.ViewChannel, 'Kanal ansehen'],
  [PermissionFlagsBits.SendMessages, 'Nachrichten senden'],
  [PermissionFlagsBits.EmbedLinks, 'Links einbetten'],
];

/** Fehler mit optionalem retryAt (ms), z.B. bei Twitch-Rate-Limit. */
function feedError(message, extra = {}) {
  return Object.assign(new Error(message), extra);
}

/**
 * Text der Discord-Nachricht. Platzhalter in einem Durchgang ersetzen, damit ein
 * Clip-Titel wie "{url}" nicht selbst ersetzt wird. Titel und Ersteller werden
 * Markdown-escaped (Namen mit _ würden sonst kursiv).
 */
export function renderClipMessage(template, clip) {
  const values = {
    titel: escapeMarkdown(clip.title || 'Ohne Titel'),
    ersteller: escapeMarkdown(clip.creator || 'Unbekannt'),
    url: clip.url ?? '',
  };
  const text = String(template).replace(/\{(titel|ersteller|url)\}/g, (_, key) => values[key]);
  return text.length > DISCORD_MESSAGE_MAX ? text.slice(0, DISCORD_MESSAGE_MAX - 1) + '…' : text;
}

// ============================================================
// Zustand (clip-feed.json)
// ============================================================

const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const text = (v, max = 300) => (typeof v === 'string' ? v.slice(0, max) : '');

/** Leerer Zustand. active=false heißt: beim nächsten Einschalten neu aktivieren. */
export function emptyClipState() {
  return {
    active: false,
    login: '',
    since: null,          // Aktivierungszeitpunkt (ms); ältere Clips werden nie gepostet
    lastPollAt: null,     // Start des letzten erfolgreichen Abrufs (ms)
    broadcasterId: '',
    seen: {},             // clipId -> createdAt (ms): gepostet oder verworfen
    pending: [],          // [{ id, createdAt, title, creator, url, failedSince }]
    stats: { posted: 0, discarded: 0, lastPosted: null },
  };
}

/** Rohdaten aus der Datei -> geprüfter Zustand. Tolerant: Unbrauchbares fliegt raus. */
export function normalizeClipState(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const base = emptyClipState();
  const seen = {};
  if (s.seen && typeof s.seen === 'object') {
    for (const [id, at] of Object.entries(s.seen)) if (id && finite(at) != null) seen[id] = at;
  }
  const pending = Array.isArray(s.pending)
    ? s.pending
      .filter((p) => p && typeof p.id === 'string' && p.id && finite(p.createdAt) != null && !Object.hasOwn(seen, p.id))
      .map((p) => ({
        id: p.id.slice(0, 200),
        createdAt: p.createdAt,
        title: text(p.title),
        creator: text(p.creator, 100),
        url: text(p.url, 500),
        failedSince: finite(p.failedSince),
      }))
    : [];
  const st = s.stats && typeof s.stats === 'object' ? s.stats : {};
  const lp = st.lastPosted && typeof st.lastPosted === 'object' ? st.lastPosted : null;
  const since = finite(s.since);
  return {
    ...base,
    active: s.active === true && since != null,
    login: text(s.login, 25),
    since,
    lastPollAt: finite(s.lastPollAt),
    broadcasterId: text(s.broadcasterId, 30),
    seen,
    pending: pending.filter((p, i) => pending.findIndex((q) => q.id === p.id) === i),
    stats: {
      posted: Number.isInteger(st.posted) && st.posted >= 0 ? st.posted : 0,
      discarded: Number.isInteger(st.discarded) && st.discarded >= 0 ? st.discarded : 0,
      lastPosted: lp && finite(lp.at) != null ? { title: text(lp.title), url: text(lp.url, 500), at: lp.at } : null,
    },
  };
}

/** Liest clip-feed.json. null = keine Datei; kaputte Datei -> null + Fehler im Log. */
export function loadClipState(file, logError = console.error) {
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    logError(`[clips] ${file} unlesbar (${err.message}) — Clip-Feed startet neu ab jetzt`);
    return null;
  }
}

/** Schreibt atomar (tmp + rename), Fallback direkt (einzelner Bind-Mount). */
export function saveClipState(file, state) {
  const json = JSON.stringify(state, null, 2);
  const tmp = `${file}.tmp`;
  try {
    writeFileSync(tmp, json);
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, json);
  }
}

// ============================================================
// Twitch-Zugriff
// ============================================================

/** Twitch-Zeitstempel (RFC3339) ohne Millisekunden. */
const rfc3339 = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

function toClip(c) {
  return {
    id: String(c.id),
    createdAt: Date.parse(c.created_at),
    title: String(c.title ?? ''),
    creator: String(c.creator_name ?? ''),
    url: String(c.url ?? ''),
  };
}

/**
 * Übersetzt Helix-Antworten in Clips und verständliche deutsche Fehler.
 * helix(path, query) -> { status, json, rateLimit } (siehe twitch.js).
 */
export function createClipApi(helix) {
  let rate = null;

  async function call(path, query) {
    let res;
    try {
      res = await helix(path, query);
    } catch (err) {
      throw feedError(`Twitch nicht erreichbar: ${err.message}`);
    }
    if (res.rateLimit) rate = res.rateLimit;
    const { status, json } = res;
    if (status === 200) return json ?? {};
    if (status === 429) throw feedError('Twitch-Abfragelimit erreicht — warte bis zum Reset', { retryAt: rate?.resetAt ?? null });
    if (status === 401 || status === 403) throw feedError('Twitch lehnt die App-Anmeldung ab — TWITCH_CLIENT_ID und TWITCH_CLIENT_SECRET prüfen');
    if (status >= 500) throw feedError(`Twitch hat einen Serverfehler gemeldet (HTTP ${status}) — neuer Versuch folgt`);
    throw feedError(`Twitch hat die Anfrage abgelehnt (HTTP ${status}): ${json?.message ?? 'unbekannt'}`);
  }

  /** Login -> { id, login, name } oder null (gibt es nicht, gesperrt, gelöscht). */
  async function resolveUser(login) {
    const json = await call('/users', { login });
    const u = json.data?.[0];
    return u ? { id: String(u.id), login: String(u.login), name: String(u.display_name || u.login) } : null;
  }

  /** Alle Clips des Kanals, erstellt zwischen fromMs und toMs (über alle Seiten). */
  async function fetchClips(broadcasterId, fromMs, toMs) {
    const out = [];
    let cursor = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const q = {
        broadcaster_id: broadcasterId,
        started_at: rfc3339(fromMs),
        // Ohne ended_at nimmt Twitch started_at + 1 Woche — nach einem langen
        // Ausfall würden neuere Clips sonst fehlen. Eine Minute Puffer nach vorn.
        ended_at: rfc3339(toMs + 60_000),
        first: '100',
        ...(cursor && { after: cursor }),
      };
      const json = await call('/clips', q);
      for (const c of json.data ?? []) out.push(toClip(c));
      cursor = json.pagination?.cursor || null;
      if (!cursor) break;
    }
    return out.filter((c) => c.id && Number.isFinite(c.createdAt));
  }

  /** Map id -> Clip für die IDs, die es noch gibt. Gelöschte fehlen einfach. */
  async function fetchClipsByIds(ids) {
    const found = new Map();
    for (let i = 0; i < ids.length; i += ID_BATCH) {
      const q = new URLSearchParams();
      for (const id of ids.slice(i, i + ID_BATCH)) q.append('id', id);
      const json = await call('/clips', q);
      for (const c of json.data ?? []) { const clip = toClip(c); found.set(clip.id, clip); }
    }
    return found;
  }

  return { resolveUser, fetchClips, fetchClipsByIds, rateLimit: () => rate };
}

// ============================================================
// Feed
// ============================================================

const byCreated = (a, b) => a.createdAt - b.createdAt;

/**
 * deps:
 *   api            — aus createClipApi()
 *   getSettings()  — { enabled, login, channelId, delayMinutes, template } (frisch je Aufruf)
 *   isReady()      — ist Discord verbunden?
 *   post(channelId, text) — async, wirft mit verständlicher Meldung
 *   loadState()    — Rohzustand oder null;  saveState(state)
 *   now, setTimer, clearTimer, random, log, logError — für Tests injizierbar
 */
export function createClipFeed({
  api,
  getSettings,
  isReady = () => true,
  post,
  loadState = () => null,
  saveState = () => {},
  now = () => Date.now(),
  setTimer = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
  clearTimer = clearTimeout,
  random = Math.random,
  log = (msg) => console.log(`[clips] ${msg}`),
  logError = (msg) => console.error(`[clips] ${msg}`),
}) {
  let state = normalizeClipState(loadState());
  let generation = 0;     // jede (De-)Aktivierung zählt hoch; alte async-Reste erkennen sich daran
  let timer = null;
  let busy = false;
  let again = false;
  let failures = 0;
  let userCheckedAt = 0;
  const runtime = {
    state: 'aus',         // aus | wartet | läuft | fehler
    error: null,
    errorSince: null,
    broadcasterName: null,
    lastAttemptAt: null,
    nextPollAt: null,
  };

  const configured = (cfg) => Boolean(cfg.enabled && cfg.login && cfg.channelId);
  const persist = (st) => {
    try { saveState(st); } catch (err) { logError(`Zustand nicht speicherbar: ${err.message}`); }
  };

  function setError(message) {
    if (runtime.error !== message) runtime.errorSince = now();
    runtime.error = message;
    runtime.state = 'fehler';
  }
  function clearError() {
    runtime.error = null;
    runtime.errorSince = null;
    runtime.state = 'läuft';
  }

  function activate(login) {
    generation++;
    state = { ...emptyClipState(), active: true, login, since: now() };
    userCheckedAt = 0;
    failures = 0;
    runtime.broadcasterName = null;
    persist(state);
    log(`aktiviert für twitch.tv/${login} — Clips ab ${new Date(state.since).toISOString()}`);
  }

  function drop(st, p, kind) {
    st.pending = st.pending.filter((q) => q.id !== p.id);
    st.seen[p.id] = p.createdAt;
    if (kind === 'posted') {
      st.stats.posted++;
      st.stats.lastPosted = { title: p.title, url: p.url, at: now() };
    } else {
      st.stats.discarded++;
    }
  }

  /** Gesehene IDs vergessen, die Twitch im Abruffenster nie mehr liefern kann. */
  function prune(st, windowStart) {
    const limit = windowStart - PRUNE_MARGIN_MS;
    for (const [id, at] of Object.entries(st.seen)) if (at < limit) delete st.seen[id];
  }

  /** Fällige Clips posten. Gibt eine Discord-Fehlermeldung zurück oder null. */
  async function processDue(st, cfg, gen) {
    const delayMs = cfg.delayMinutes * 60_000;
    const t = now();
    let due = st.pending.filter((p) => t >= p.createdAt + delayMs).sort(byCreated).slice(0, POSTS_PER_TICK);
    if (!due.length) return null;

    if (delayMs > 0) {
      // Gibt es die Clips nach der Wartezeit noch? Gelöschte verwerfen.
      const alive = await api.fetchClipsByIds(due.map((p) => p.id));
      if (gen !== generation) return null;
      for (const p of due) {
        const fresh = alive.get(p.id);
        if (fresh) {
          // Titel kann in der Wartezeit geändert worden sein.
          Object.assign(p, { title: fresh.title, creator: fresh.creator, url: fresh.url || p.url });
        } else {
          drop(st, p, 'discarded');
          log(`Clip ${p.id} („${p.title}") gibt es nicht mehr — verworfen`);
        }
      }
      due = due.filter((p) => alive.has(p.id));
      persist(st);
    }

    for (const p of due) {
      try {
        await post(cfg.channelId, renderClipMessage(cfg.template, p));
      } catch (err) {
        if (gen !== generation) return null;
        const msg = `Discord: ${err.message}`;
        p.failedSince ??= now();
        if (now() - p.failedSince >= SEND_GIVE_UP_MS) {
          drop(st, p, 'discarded');
          logError(`Clip ${p.id} nach 24 h ohne Erfolg verworfen (${err.message})`);
        } else {
          logError(`Clip ${p.id} nicht gepostet, neuer Versuch folgt (${err.message})`);
        }
        persist(st);
        return msg; // Rest wartet bis zum nächsten Durchgang — sonst nur dieselben Fehler
      }
      // Auch wenn inzwischen neu aktiviert wurde: der Clip ist älter als das neue
      // since und kommt deshalb nie wieder. Den alten Zustand nicht mehr speichern.
      if (gen !== generation) return null;
      drop(st, p, 'posted');
      persist(st);
      log(`Clip gepostet: ${p.id} („${p.title}" von ${p.creator})`);
    }
    return null;
  }

  function nextDelay() {
    const base = POLL_MS + Math.round((random() * 2 - 1) * POLL_JITTER_MS);
    const r = api.rateLimit?.();
    if (r && r.remaining < RATE_LIMIT_RESERVE && r.resetAt && r.resetAt > now()) {
      return Math.max(base, r.resetAt - now() + 1000);
    }
    return base;
  }

  function backoffDelay(err) {
    if (err.retryAt && err.retryAt > now()) return err.retryAt - now() + 1000;
    return Math.min(POLL_MS * 2 ** Math.max(0, failures - 1), BACKOFF_MAX_MS);
  }

  /**
   * Ein Durchgang: Kanal auflösen, neue Clips holen, fällige posten.
   * Gibt die Wartezeit bis zum nächsten Durchgang zurück (null = aus). Wirft nie.
   */
  async function tick() {
    const cfg = getSettings();
    if (!configured(cfg)) { runtime.state = 'aus'; return null; }
    if (!state.active || state.login !== cfg.login) activate(cfg.login);
    if (!isReady()) { runtime.state = 'wartet'; return POLL_MS; }

    const gen = generation;
    const st = state;
    const t0 = now();
    runtime.lastAttemptAt = t0;
    try {
      // 1. Login -> ID (beim Start und stündlich: wurde der Kanal gelöscht/gesperrt?)
      if (!st.broadcasterId || t0 - userCheckedAt >= USER_RECHECK_MS) {
        const user = await api.resolveUser(cfg.login);
        if (gen !== generation) return 0;
        if (!user) {
          st.broadcasterId = '';
          runtime.broadcasterName = null;
          throw feedError(`Twitch-Kanal „${cfg.login}" nicht gefunden — umbenannt, gesperrt oder gelöscht?`);
        }
        if (st.broadcasterId !== user.id) { st.broadcasterId = user.id; persist(st); }
        runtime.broadcasterName = user.name;
        userCheckedAt = t0;
      }

      // 2. Neue Clips holen und als wartend vormerken
      const windowStart = Math.max(st.since, (st.lastPollAt ?? st.since) - OVERLAP_MS, t0 - MAX_CATCHUP_MS);
      const clips = await api.fetchClips(st.broadcasterId, windowStart, t0);
      if (gen !== generation) return 0;
      const known = new Set(st.pending.map((p) => p.id));
      for (const c of clips.sort(byCreated)) {
        if (Object.hasOwn(st.seen, c.id) || known.has(c.id)) continue;
        if (c.createdAt < st.since) continue; // vor der Aktivierung entstanden: nie posten
        st.pending.push({ id: c.id, createdAt: c.createdAt, title: c.title, creator: c.creator, url: c.url, failedSince: null });
        known.add(c.id);
      }
      st.lastPollAt = t0;
      prune(st, windowStart);
      persist(st);

      // 3. Fällige posten
      const sendError = await processDue(st, cfg, gen);
      if (gen !== generation) return 0;
      failures = 0;
      if (sendError) setError(sendError);
      else clearError();
      return nextDelay();
    } catch (err) {
      if (gen !== generation) return 0;
      failures++;
      setError(err.message);
      logError(err.message);
      return backoffDelay(err);
    }
  }

  function schedule(ms) {
    if (timer) clearTimer(timer);
    timer = null;
    runtime.nextPollAt = ms == null ? null : now() + ms;
    if (ms == null) return;
    timer = setTimer(() => { timer = null; run(); }, ms);
  }

  async function run() {
    if (busy) { again = true; return; }
    busy = true;
    let delay;
    try {
      delay = await tick();
    } catch (err) {
      // tick() wirft eigentlich nie — falls doch, nicht den Bot mitreißen.
      logError(`unerwarteter Fehler: ${err.message}`);
      delay = BACKOFF_MAX_MS;
    } finally {
      busy = false;
    }
    if (again) { again = false; delay = configured(getSettings()) ? 0 : null; }
    schedule(delay);
  }

  /** Nach jeder Änderung (Panel, Discord bereit) aufrufen: startet/stoppt passend. */
  function reconcile() {
    const cfg = getSettings();
    if (!configured(cfg)) {
      if (state.active) {
        generation++;
        state = { ...state, active: false };
        persist(state);
        log('aus');
      }
      schedule(null);
      Object.assign(runtime, { state: 'aus', error: null, errorSince: null });
      return;
    }
    if (!state.active || state.login !== cfg.login) activate(cfg.login);
    schedule(0);
  }

  function stop() {
    generation++;
    schedule(null);
  }

  /** Für das Panel. */
  function status() {
    const cfg = getSettings();
    const delayMs = cfg.delayMinutes * 60_000;
    const next = state.pending.length ? Math.min(...state.pending.map((p) => p.createdAt + delayMs)) : null;
    return {
      ...runtime,
      login: state.login || null,
      since: state.active ? state.since : null,
      lastPollAt: state.lastPollAt,
      pending: state.pending.length,
      nextDueAt: next,
      stats: { ...state.stats },
    };
  }

  return { reconcile, tick, stop, status, getState: () => state };
}
