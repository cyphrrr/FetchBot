// "Testen"-Button im Panel-Bereich Zugangsdaten: prüft einen Wert gegen den echten
// Dienst, bevor man den Bot neu startet. Jede Prüfung ist eine einzelne, billige
// Leseanfrage (YouTube: 1 Kontingent-Einheit). Werte landen nur in Headern bzw. im
// POST-Body, nie in einer URL — so tauchen sie in keinem Proxy-Log auf.
//
// get(key) liefert den zu prüfenden Wert: das, was gerade im Panel-Feld steht, sonst
// den Wert, der nach dem nächsten Neustart gilt. Zusammengehörige Werte (Client-ID +
// Secret, Token + Server-ID) holt sich die Prüfung darüber selbst.

const TIMEOUT_MS = 8000;

function fail(message) {
  return Object.assign(new Error(message), { httpStatus: 400 });
}

function need(get, key, label) {
  const v = get(key);
  if (!v) throw fail(`Zum Prüfen fehlt noch: ${label}`);
  return v;
}

async function request(fetchFn, url, init = {}) {
  let res;
  try {
    res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw Object.assign(new Error(`Dienst nicht erreichbar: ${err.message}`), { httpStatus: 502 });
  }
  let body = null;
  try { body = await res.json(); } catch { /* keine JSON-Antwort */ }
  return { res, body };
}

async function twitchAppToken(fetchFn, get) {
  const clientId = need(get, 'TWITCH_CLIENT_ID', 'Client-ID');
  const clientSecret = need(get, 'TWITCH_CLIENT_SECRET', 'Client-Secret');
  const { res, body } = await request(fetchFn, 'https://id.twitch.tv/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: 'client_credentials' }),
  });
  if (!res.ok || !body?.access_token) {
    throw fail(`Twitch lehnt Client-ID/Secret ab (${body?.message ?? `HTTP ${res.status}`})`);
  }
  return { clientId, token: body.access_token };
}

const CHECKS = {
  async DISCORD_BOT_TOKEN(get, fetchFn) {
    const tok = need(get, 'DISCORD_BOT_TOKEN', 'Bot-Token');
    const { res, body } = await request(fetchFn, 'https://discord.com/api/v10/users/@me', {
      headers: { Authorization: `Bot ${tok}` },
    });
    if (res.status === 401) throw fail('Discord lehnt den Token ab — im Developer Portal neu erzeugen?');
    if (!res.ok) throw fail(`Discord antwortet mit HTTP ${res.status}`);
    return `Gültig — angemeldet als ${body?.username ?? 'unbekannt'}`;
  },

  async DISCORD_GUILD_ID(get, fetchFn) {
    const id = need(get, 'DISCORD_GUILD_ID', 'Server-ID');
    const tok = need(get, 'DISCORD_BOT_TOKEN', 'Bot-Token');
    const { res, body } = await request(fetchFn, `https://discord.com/api/v10/guilds/${encodeURIComponent(id)}`, {
      headers: { Authorization: `Bot ${tok}` },
    });
    if (res.status === 401) throw fail('Der Bot-Token ist ungültig, damit lässt sich die Server-ID nicht prüfen');
    if (res.status === 403 || res.status === 404) throw fail('Der Bot ist nicht auf diesem Server — ID falsch oder Bot noch nicht eingeladen');
    if (!res.ok) throw fail(`Discord antwortet mit HTTP ${res.status}`);
    return `Gefunden — Server „${body?.name ?? id}“`;
  },

  async TWITCH_CLIENT_ID(get, fetchFn) {
    await twitchAppToken(fetchFn, get);
    return 'Client-ID und Secret passen zusammen';
  },

  async TWITCH_CLIENT_SECRET(get, fetchFn) {
    await twitchAppToken(fetchFn, get);
    return 'Client-ID und Secret passen zusammen';
  },

  async TWITCH_LOGIN(get, fetchFn) {
    const login = need(get, 'TWITCH_LOGIN', 'Twitch-Kanal');
    const { clientId, token } = await twitchAppToken(fetchFn, get);
    const { res, body } = await request(fetchFn, `https://api.twitch.tv/helix/users?login=${encodeURIComponent(login)}`, {
      headers: { 'Client-Id': clientId, Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw fail(`Twitch antwortet mit HTTP ${res.status}`);
    const user = body?.data?.[0];
    if (!user) throw fail(`Kanal „${login}“ gibt es auf Twitch nicht`);
    return `Gefunden — ${user.display_name ?? login}`;
  },

  async ANTHROPIC_API_KEY(get, fetchFn) {
    const key = need(get, 'ANTHROPIC_API_KEY', 'Claude-API-Key');
    const { res, body } = await request(fetchFn, 'https://api.anthropic.com/v1/models?limit=1', {
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    });
    if (res.status === 401) throw fail('Anthropic lehnt den Key ab');
    if (!res.ok) throw fail(`Anthropic antwortet mit HTTP ${res.status}${body?.error?.message ? `: ${body.error.message}` : ''}`);
    return 'Gültig — die Claude API antwortet';
  },

  async YOUTUBE_API_KEY(get, fetchFn) {
    const key = need(get, 'YOUTUBE_API_KEY', 'YouTube-API-Key');
    const { res, body } = await request(fetchFn, 'https://www.googleapis.com/youtube/v3/i18nRegions?part=snippet&hl=de', {
      headers: { 'X-goog-api-key': key },
    });
    if (!res.ok) throw fail(`YouTube lehnt den Key ab (${body?.error?.message ?? `HTTP ${res.status}`})`);
    return 'Gültig — die YouTube Data API antwortet';
  },
};

export const CHECKABLE_KEYS = Object.keys(CHECKS);

/** Prüft einen Key. Gibt eine kurze Erfolgsmeldung zurück oder wirft (httpStatus 400/502). */
export async function checkSecret(key, get, { fetch: fetchFn = globalThis.fetch } = {}) {
  const check = CHECKS[key];
  if (!check) throw Object.assign(new Error('Für dieses Feld gibt es keine Prüfung'), { httpStatus: 404 });
  return check(get, fetchFn);
}
