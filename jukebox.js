// Jukebox: Musikwünsche im KI-Chat. Sucht über die offizielle YouTube Data API v3
// (search.list) und liefert wenige Treffer (Titel, Kanal, Video-ID). Den Link baut
// der Code aus der ID; die KI darf nur Links posten, die von hier kamen.
//
// Kontingent schonen: Eine Suche kostet 100 Einheiten, das Standard-Kontingent sind
// 10.000 am Tag (rund 100 Suchen). Deshalb:
//   - Zwischenspeicher pro Suchanfrage (Treffer 30 Tage, "kein Treffer" 1 Tag),
//   - Limit pro Mitglied und Tageslimit für die ganze Instanz,
//   - nach "quotaExceeded" keine weiteren Aufrufe bis zum nächsten Kontingent-Tag.
// Gezählt werden nur echte API-Aufrufe; ein Treffer aus dem Zwischenspeicher ist frei.
// Zähler und Zwischenspeicher liegen in data/jukebox.json und überleben einen Neustart
// (das Kontingent bei Google tut das auch).
//
// Der Kontingent-Tag ist der von Google: Mitternacht Pacific Time.
//
// Kein Abspielen, kein Herunterladen — nur Links, Discord bettet den Player selbst ein.
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';

export const YOUTUBE_SEARCH_URL = 'https://www.googleapis.com/youtube/v3/search';
/** So viele Treffer fragt eine Suche an und liefert das Werkzeug höchstens. */
export const JUKEBOX_RESULTS = 5;
/** Längere Suchanfragen werden gekappt (die KI formuliert sie, kurz reicht). */
export const JUKEBOX_QUERY_MAX = 100;
export const JUKEBOX_CACHE_MAX = 500;
const HIT_TTL_MS = 30 * 86_400_000;
const EMPTY_TTL_MS = 86_400_000;
const TIMEOUT_MS = 5_000;
const QUOTA_TZ = 'America/Los_Angeles';
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** Der einzige Link, den die Jukebox kennt. */
export function videoUrl(id) {
  return `https://www.youtube.com/watch?v=${id}`;
}

export function isVideoId(id) {
  return typeof id === 'string' && VIDEO_ID.test(id);
}

/** Suchanfrage normalisieren: NFKC, klein, Leerraum zusammengefasst, gekappt. '' = leer. */
export function normalizeQuery(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, JUKEBOX_QUERY_MAX)
    .trim();
}

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: QUOTA_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
/** Kontingent-Tag "YYYY-MM-DD" (Pacific Time, wie bei Google). */
export function quotaDay(ms) {
  return dayFormat.format(new Date(ms));
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", '#34': '"' };
/** Titel kommen von der API HTML-kodiert ("Rock &amp; Roll"). */
export function decodeEntities(text) {
  return String(text ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    const low = e.toLowerCase();
    if (ENTITIES[low]) return ENTITIES[low];
    if (low.startsWith('#x')) { const n = parseInt(low.slice(2), 16); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; }
    if (low.startsWith('#')) { const n = Number(low.slice(1)); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m; }
    return m;
  });
}

/** URL für search.list: nur Videos, Kategorie Musik, nur einbettbare, Region DE. */
export function buildSearchUrl(query, apiKey, { maxResults = JUKEBOX_RESULTS } = {}) {
  const params = new URLSearchParams({
    part: 'snippet',
    type: 'video',
    videoCategoryId: '10', // Musik
    videoEmbeddable: 'true',
    regionCode: 'DE',
    safeSearch: 'moderate',
    maxResults: String(maxResults),
    q: query,
    key: apiKey,
  });
  return `${YOUTUBE_SEARCH_URL}?${params}`;
}

/** Antwort von search.list -> [{ id, title, channel }], nur gültige Video-IDs, ohne Doppelte. */
export function parseSearchResponse(json, limit = JUKEBOX_RESULTS) {
  const out = [];
  for (const item of Array.isArray(json?.items) ? json.items : []) {
    const id = item?.id?.videoId;
    if (item?.id?.kind && item.id.kind !== 'youtube#video') continue;
    if (!isVideoId(id) || out.some((h) => h.id === id)) continue;
    out.push({
      id,
      title: decodeEntities(item?.snippet?.title).slice(0, 200),
      channel: decodeEntities(item?.snippet?.channelTitle).slice(0, 100),
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** Fehlerantwort der API: Kontingent leer? (403 mit reason quotaExceeded / dailyLimitExceeded) */
function isQuotaError(status, body) {
  if (status !== 403 && status !== 429) return false;
  const reasons = (body?.error?.errors ?? []).map((e) => e?.reason);
  return status === 429 || reasons.some((r) => r === 'quotaExceeded' || r === 'dailyLimitExceeded' || r === 'rateLimitExceeded');
}

function emptyState(day) {
  return { day, used: 0, users: {}, quotaEmpty: false, cache: {} };
}

/** data/jukebox.json lesen. Tolerant: kaputte Datei = frischer Zustand (Fehler kommt zurück). */
export function loadJukeboxState(file, day) {
  if (!file || !existsSync(file)) return { state: emptyState(day), error: null };
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const s = emptyState(typeof raw?.day === 'string' ? raw.day : day);
    s.used = Number.isInteger(raw?.used) && raw.used >= 0 ? raw.used : 0;
    s.quotaEmpty = raw?.quotaEmpty === true;
    if (raw?.users && typeof raw.users === 'object') {
      for (const [k, v] of Object.entries(raw.users)) if (Number.isInteger(v) && v > 0) s.users[k] = v;
    }
    if (raw?.cache && typeof raw.cache === 'object') {
      for (const [k, v] of Object.entries(raw.cache)) {
        if (!Number.isFinite(v?.at) || !Array.isArray(v?.hits)) continue;
        const hits = v.hits.filter((h) => isVideoId(h?.id)).map((h) => ({ id: h.id, title: String(h.title ?? ''), channel: String(h.channel ?? '') }));
        s.cache[k] = { at: v.at, hits };
      }
    }
    return { state: s, error: null };
  } catch (err) {
    return { state: emptyState(day), error: `jukebox.json unlesbar: ${err.message}` };
  }
}

/**
 * apiKey:    YOUTUBE_API_KEY.
 * file:      data/jukebox.json (null = nur im Speicher, für Tests).
 * getLimits: () => { userLimit, dailyLimit } — bei jedem Aufruf gelesen (Panel).
 * fetch/now: eingeschleust für Tests.
 *
 * search(query, userId) -> { status, hits, cached }
 *   status: 'ok' | 'leer' | 'ungueltig' | 'limit_person' | 'limit_tag' | 'kontingent' | 'fehler'
 */
export function createJukebox({
  apiKey, file = null, getLimits, fetch: doFetch = globalThis.fetch, now = () => Date.now(),
  logError = console.error,
}) {
  const loaded = loadJukeboxState(file, quotaDay(now()));
  if (loaded.error) logError(`[jukebox] ${loaded.error}`);
  const state = loaded.state;

  function save() {
    if (!file) return;
    const json = JSON.stringify(state);
    const tmp = `${file}.tmp`;
    try {
      writeFileSync(tmp, json);
      renameSync(tmp, file);
    } catch {
      try { writeFileSync(file, json); } catch (err) { logError(`[jukebox] jukebox.json nicht gespeichert: ${err.message}`); }
    }
  }

  /** Neuer Kontingent-Tag: Zähler und "Kontingent leer" zurücksetzen. Der Zwischenspeicher bleibt. */
  function rollDay() {
    const d = quotaDay(now());
    if (d === state.day) return false;
    state.day = d;
    state.used = 0;
    state.users = {};
    state.quotaEmpty = false;
    return true;
  }

  function fromCache(key) {
    const entry = state.cache[key];
    if (!entry) return null;
    const ttl = entry.hits.length ? HIT_TTL_MS : EMPTY_TTL_MS;
    if (now() - entry.at > ttl) { delete state.cache[key]; return null; }
    return entry.hits;
  }

  function remember(key, hits) {
    delete state.cache[key]; // neu einsortieren: jüngste zuletzt
    state.cache[key] = { at: now(), hits };
    const keys = Object.keys(state.cache);
    for (let i = 0; i < keys.length - JUKEBOX_CACHE_MAX; i++) delete state.cache[keys[i]];
  }

  async function search(query, userId) {
    const key = normalizeQuery(query);
    if (!key) return { status: 'ungueltig', hits: [] };
    const rolled = rollDay();

    const cached = fromCache(key);
    if (cached) {
      if (rolled) save();
      return { status: cached.length ? 'ok' : 'leer', hits: cached, cached: true };
    }

    const { userLimit, dailyLimit } = getLimits();
    const uid = String(userId ?? '');
    if (state.quotaEmpty) { if (rolled) save(); return { status: 'kontingent', hits: [] }; }
    if (state.used >= dailyLimit) { if (rolled) save(); return { status: 'limit_tag', hits: [] }; }
    if ((state.users[uid] ?? 0) >= userLimit) { if (rolled) save(); return { status: 'limit_person', hits: [] }; }

    // Vor dem Aufruf zählen: zwei gleichzeitige Wünsche dürfen das Limit nicht überholen.
    // Ein gescheiterter Aufruf bleibt gezählt (Google rechnet ihn meist auch ab).
    state.used++;
    state.users[uid] = (state.users[uid] ?? 0) + 1;
    save();

    let res;
    let body = null;
    try {
      res = await doFetch(buildSearchUrl(key, apiKey), { signal: AbortSignal.timeout(TIMEOUT_MS) });
      body = await res.json().catch(() => null);
    } catch (err) {
      // Nie die URL loggen: da steht der Schlüssel drin.
      logError(`[jukebox] Suche fehlgeschlagen — ${err?.name ?? 'Fehler'}`);
      return { status: 'fehler', hits: [] };
    }
    if (!res.ok) {
      if (isQuotaError(res.status, body)) {
        state.quotaEmpty = true;
        save();
        logError(`[jukebox] YouTube-Kontingent aufgebraucht (HTTP ${res.status}) — bis zum nächsten Kontingent-Tag keine Suchen`);
        return { status: 'kontingent', hits: [] };
      }
      const reason = body?.error?.errors?.[0]?.reason ?? '';
      logError(`[jukebox] YouTube-API antwortet HTTP ${res.status}${reason ? ` (${reason})` : ''}`);
      return { status: 'fehler', hits: [] };
    }
    const hits = parseSearchResponse(body);
    remember(key, hits);
    save();
    return { status: hits.length ? 'ok' : 'leer', hits, cached: false };
  }

  return {
    search,
    status() {
      if (rollDay()) save();
      const { userLimit, dailyLimit } = getLimits();
      return { day: state.day, used: state.used, dailyLimit, userLimit, quotaEmpty: state.quotaEmpty, cacheSize: Object.keys(state.cache).length };
    },
    clearCache() {
      const n = Object.keys(state.cache).length;
      state.cache = {};
      save();
      return n;
    },
  };
}
