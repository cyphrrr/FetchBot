// Twitch-Integration: App-Access-Token + Stream-Abfrage (für /live) und das
// Live-Embed (für /live und den /notify-Endpoint). Eigenes Modul, damit index.js
// schlank bleibt und der Twitch-Teil klar als optionale Integration abgetrennt ist —
// ohne die drei TWITCH_*-Werte wird hier gar nichts erzeugt.
import { EmbedBuilder } from 'discord.js';

const TWITCH_PURPLE = 0x9146ff;

/** Hex-String ("#rrggbb" | "rrggbb" | "0xrrggbb") -> int, sonst fallback. */
export function parseHexColor(input, fallback) {
  if (!input) return fallback;
  const hex = String(input).trim().replace(/^#/, '').replace(/^0x/i, '');
  return /^[0-9a-fA-F]{6}$/.test(hex) ? Number.parseInt(hex, 16) : fallback;
}

/**
 * App-Zugriff auf die Twitch-API (Client-Credentials, kein User-Login nötig).
 * getToken() hält den App-Access-Token bis kurz vor Ablauf im Speicher; helix() ist
 * der allgemeine Aufruf (für /live und den Clip-Feed); fetchStream() cacht die
 * Live-Abfrage von `login` 60s gegen Rate-Limits bei /live-Spam.
 * login ist nur für fetchStream nötig — der Clip-Feed kommt ohne aus.
 */
export function createTwitchClient({ clientId, clientSecret, login = '', fetchImpl = fetch }) {
  let tokenCache = { token: null, expiresAt: 0 };
  let tokenPending = null; // laufende Token-Anfrage, damit parallele Aufrufer sie teilen
  let streamCache = { data: undefined, at: 0 };

  async function requestToken() {
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'client_credentials',
    });
    const res = await fetchImpl('https://id.twitch.tv/oauth2/token', { method: 'POST', body });
    if (!res.ok) throw new Error(`Twitch-Token fehlgeschlagen (HTTP ${res.status}) — TWITCH_CLIENT_ID/SECRET prüfen`);

    const json = await res.json();
    // 60s Sicherheitsabstand, damit kein Request auf einen gerade abgelaufenen Token trifft.
    tokenCache = { token: json.access_token, expiresAt: Date.now() + (json.expires_in - 60) * 1000 };
    return tokenCache.token;
  }

  function getToken() {
    if (tokenCache.token && Date.now() < tokenCache.expiresAt) return Promise.resolve(tokenCache.token);
    tokenPending ??= requestToken().finally(() => { tokenPending = null; });
    return tokenPending;
  }

  /**
   * GET auf die Helix-API mit dem App-Token. query: Objekt oder URLSearchParams
   * (für wiederholte Parameter wie id=…&id=…). Bei 401 wird das Token einmal neu
   * geholt. Gibt { status, json, rateLimit } zurück und wirft nur bei Netzwerk-
   * oder Token-Fehlern. rateLimit: { limit, remaining, resetAt (ms) } oder null.
   */
  async function helix(path, query) {
    const qs = query ? new URLSearchParams(query).toString() : '';
    const url = `https://api.twitch.tv/helix${path}${qs ? '?' + qs : ''}`;
    const call = async (token) => fetchImpl(url, { headers: { 'Client-Id': clientId, Authorization: `Bearer ${token}` } });
    let res = await call(await getToken());
    if (res.status === 401) {
      tokenCache = { token: null, expiresAt: 0 };
      res = await call(await getToken());
    }
    let json = null;
    try { json = await res.json(); } catch { /* leer */ }
    const num = (name) => { const v = Number(res.headers?.get?.(name)); return Number.isFinite(v) ? v : null; };
    const remaining = num('ratelimit-remaining');
    const reset = num('ratelimit-reset');
    const rateLimit = remaining == null ? null : { limit: num('ratelimit-limit'), remaining, resetAt: reset == null ? null : reset * 1000 };
    return { status: res.status, json, rateLimit };
  }

  async function fetchStream() {
    if (Date.now() - streamCache.at < 60_000) return streamCache.data;

    const { status, json } = await helix('/streams', { user_login: login });
    if (status !== 200) throw new Error(`Twitch-Abfrage fehlgeschlagen (HTTP ${status})`);

    streamCache = { data: json?.data?.[0], at: Date.now() };
    return streamCache.data;
  }

  return { getToken, helix, fetchStream };
}

/**
 * Baut das Rich-Embed aus den Stream-Daten.
 *   color: Akzentfarbe als int (Default Twitch-Lila).
 *   text:  optionaler Beschreibungs-Override mit {streamer}-Platzhalter.
 */
export function buildLiveEmbed(
  { streamer, title, game, thumbnailUrl, profileImageUrl, url },
  { color = TWITCH_PURPLE, text = '' } = {},
) {
  const description = (text || '**{streamer}** ist jetzt live auf Twitch!').replaceAll('{streamer}', streamer ?? '');
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(title || `${streamer} ist live`)
    .setURL(url)
    .setDescription(description)
    .setTimestamp();

  if (profileImageUrl) embed.setThumbnail(profileImageUrl);
  // Cache-Buster: Twitch liefert unter derselben Thumbnail-URL wechselnde Bilder,
  // Discord würde sonst ein altes Preview aus dem Cache zeigen.
  if (thumbnailUrl) embed.setImage(`${thumbnailUrl}${thumbnailUrl.includes('?') ? '&' : '?'}t=${Date.now()}`);
  if (game) embed.addFields({ name: 'Spielt gerade', value: game, inline: true });

  return embed;
}
