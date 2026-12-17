# FetchBot

*A self-hostable Discord bot: panel-managed commands, reaction roles, and optional
Twitch go-live notifications.*

*Deutsche Version: [README.de.md](README.de.md)*

A small Discord bot with a browser admin panel:

- **Text slash-commands** — create/edit/delete them in the panel; each picks a random
  reply and can optionally target a `@user`. No redeploy, no editing files by hand.
- **Reaction roles** ("Rollenverteilung") — post a message with several emoji→role
  mappings; reacting grants the role, un-reacting removes it. Multiple independent
  distributors, each with a live embed preview in the panel.
- **Admin panel** — session login, brute-force limiter, CSRF protection, all behind
  a single password. Easy to extend with new modules.
- **Optional Twitch go-live notifications** — a `/live` command and a `/notify` HTTP
  endpoint that posts a rich embed when your stream starts (driven by an external
  poller such as n8n). Fully optional: leave the Twitch variables unset and the bot
  is a pure commands + reaction-role bot.
- **White-label** — name, icon and accent color come from config; nothing is
  hardwired to a specific brand.
- **Docker-first** — one `docker compose up`, runs unprivileged, ships a healthcheck.

> The code comments are German; this README is the English reference. Runtime
> user-facing strings default to German and are overridable via env (see below).

## Features at a glance

| Feature | Needs |
| --- | --- |
| Text slash-commands + admin panel | `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID`, `ADMIN_PASSWORD` |
| Reaction roles | above + **Server Members Intent** + `Manage Roles` |
| Birthday calendar (`/geburtstag`) | `DISCORD_GUILD_ID` + a channel (panel or `BIRTHDAY_CHANNEL_ID`) + `TZ` |
| Twitch `/live` command | above + `TWITCH_CLIENT_ID/SECRET/LOGIN` |
| Twitch go-live post (`/notify`) | above + `DISCORD_CHANNEL_ID` + an external poller (e.g. n8n) |
| Clip feed (new Twitch clips) | `TWITCH_CLIENT_ID/SECRET` + panel (no Twitch login, no scopes) |
| Twitch ↔ Discord chat bridge | `/live` values + `TWITCH_REDIRECT_URI` + panel + **Message Content Intent** + a Twitch bot account |
| AI voice (mentions, birthdays, go-live line) | `ANTHROPIC_API_KEY` + panel (switched on per feature) |
| Jukebox (song wishes in the AI chat) | `ANTHROPIC_API_KEY` + `YOUTUBE_API_KEY` + panel |

## Quick start

```bash
git clone <your-fork-url> bot && cd bot
cp .env.example .env
# edit .env — at minimum set DISCORD_BOT_TOKEN (see "Discord setup" below)
# or set only ADMIN_PASSWORD and enter the token in the panel under "Zugangsdaten"
docker compose up -d --build
docker compose logs -f
```

The `data/` volume (holding `commands.json` and `settings.json`) is created and
chowned by the container on first start — you don't need to create it by hand.

> **Upgrading a deployment that used a different compose service/container name?**
> Run once with `docker compose up -d --build --remove-orphans` (or
> `docker rm -f <old-container>` first) so the previous container releases the ports.
> The `./data` bind mount is preserved regardless of the container name.

## Discord setup

1. Create an application in the **Discord Developer Portal**, add a **Bot**, and copy
   its token into `DISCORD_BOT_TOKEN`.
2. Set the bot's **name and avatar in the Portal** — they are not in code.
3. Under **Bot → Privileged Gateway Intents**, enable the **Server Members Intent**
   (required for reaction roles). The **Message Content Intent** is only needed for the
   [chat bridge](#optional-twitch--discord-chat-bridge).
4. Under **OAuth2 → URL Generator**, pick scopes `bot` **and** `applications.commands`,
   and permissions `Send Messages`, `Embed Links`, `Add Reactions`, `Manage Roles`.
   Invite the bot with the generated URL.
5. In your server, drag the **bot's role above** every role a reaction-role
   distributor should hand out — Discord only lets a bot assign roles below its own.

> **Missing the Server Members Intent** makes the login fail (`Used disallowed
> intents`) and the container crash-loops. **Missing `applications.commands`** silently
> hides all slash commands — if the bot was invited with only `bot`, re-invite it with
> both scopes (it keeps its token, name and avatar).

## Configuration

All configuration is via environment variables — see [`.env.example`](.env.example) for
the annotated list. Tokens, secrets and IDs (marked 🔑 below) can instead be managed in
the panel, see [Credentials in the panel](#credentials-in-the-panel). The essentials:

| Variable | Meaning |
| --- | --- |
| `DISCORD_BOT_TOKEN` 🔑 | **Required** (in .env or the panel). Bot token from the Developer Portal. |
| `DISCORD_GUILD_ID` 🔑 | Strongly recommended — without it no slash commands register. |
| `BRAND_NAME` / `BRAND_EMOJI` | Panel title & icon (white-label). Name empty = live bot name. |
| `EMBED_COLOR` | Accent color of all embeds (hex, e.g. `#5865f2`). |
| `ADMIN_PASSWORD` | Empty = panel off; set = panel on. |
| `ADMIN_PORT` / `ADMIN_BIND` | Panel port and bind address (default `127.0.0.1`). |
| `ADMIN_TRUST_PROXY` | Set to `1` only when behind a reverse proxy. |
| `DISCORD_CHANNEL_ID` 🔑 | Target channel for the go-live post (only for `/notify`). |
| `MENTION_ROLE_ID` | Start default for the go-live mention (empty / `everyone` / role ID). |
| `TWITCH_CLIENT_ID/SECRET/LOGIN` 🔑 | All three for `/live` and the chat bridge; the clip feed only needs ID + secret. |
| `TWITCH_REDIRECT_URI` 🔑 | Enables the chat bridge (OAuth callback of the panel, e.g. `https://bot.example.com/twitch/callback`). |
| `NOTIFY_TOKEN` 🔑 | If set, `/notify` requires header `X-Notify-Token`. |
| `BIRTHDAY_CHANNEL_ID` 🔑 | Birthday greeting channel, used while none is picked in the panel. |
| `ANTHROPIC_API_KEY` 🔑 / `AI_MODEL` | Enables the AI voice (see below). |
| `YOUTUBE_API_KEY` 🔑 | Enables the jukebox in the AI chat (see "Jukebox"). |
| `TZ` | Time zone for the birthday calendar (default `Europe/Berlin` via compose). |
| `HTTP_PORT` | Internal notify/health port (also drives the compose port mapping). |
| `BOT_CONTAINER_NAME` | Container name (compose); rename to run several instances. |

## Admin panel

Set `ADMIN_PASSWORD` to enable a small web panel where you manage commands, reaction
roles and the go-live mention. Every change is saved immediately and (for commands)
re-registered with Discord.

Login is a password form; the session lives in an `HttpOnly` cookie (7 days,
`SameSite=Strict`), with a logout button and a per-IP lockout after five failed
attempts. **Reaching it** — the panel binds to `127.0.0.1` by default:

- **SSH tunnel** (recommended): `ssh -L 7855:localhost:7855 user@server`, then open
  `http://localhost:7855`.
- **LAN**: set `ADMIN_BIND` to the server's LAN IP. Strong password only.
- **Domain via reverse proxy**: keep the bind on `127.0.0.1`, point the proxy at it,
  terminate **TLS at the proxy**, and set `ADMIN_TRUST_PROXY=1`. Also forward
  `X-Forwarded-Proto: https` so the session cookie gets the `Secure` flag. Use a
  subdomain, not a sub-path (the panel loads its API from root paths `/api/...`).

New modules plug in via the `MODULES` block in `public/admin.html` (frontend) and a
router under `/api/<module>` in `admin.js` (backend); auth and CSRF then apply
automatically.

### Credentials in the panel

Under **🔑 Zugangsdaten** you can enter every value marked 🔑 instead of editing `.env`
by hand. They are stored in `data/secrets.json` (readable by the bot user only, `0600`).

- **`.env` wins.** A non-empty value there locks the panel field. To move it into the
  panel, clear the line in `.env` and restart the container. Empty `KEY=` lines from
  `.env.example` lock nothing.
- **Secrets are never shown again**, only masked (`••••abcd`). To change one, type the
  new value; empty fields stay unchanged.
- **"Testen"** checks the bot token, guild ID, Twitch app, Twitch channel, Claude and
  YouTube keys against the real service — before you restart.
- **Changes take effect after "Bot neu starten".** The button exits the process and
  Docker restarts it via `restart: unless-stopped`; log in again afterwards. Without
  Docker (`npm start`) you have to start the bot yourself.
- **Setup mode:** if the bot token is missing or Discord rejects it (or a privileged
  intent is not enabled), only the panel keeps running and opens the credentials page —
  no crash loop. Requires `ADMIN_PASSWORD`.
- **`.env` only:** `ADMIN_PASSWORD` (the key to the panel itself), ports, `ADMIN_BIND`,
  `ADMIN_TRUST_PROXY`, `TZ` and the container name — partly read by
  `docker-compose.yml` already.

Anyone who gets into the panel can swap the bot token, so use a long password (the panel
warns below 12 characters).

## Text slash-commands

`commands.json` lives in the mounted `data/` directory (outside the image). Manage it
in the panel, or edit it directly and `docker compose restart`. Format:

```json
{
  "hello": {
    "description": "Says hello.",
    "replies": ["Hi there! 👋", "Hey!"]
  },
  "high5": {
    "description": "High-five someone.",
    "target": true,
    "replies": ["✋ high five, {ziel}!"]
  }
}
```

One reply is picked at random. Set `"target": true` and put `{ziel}` in the replies to
require a `@user` argument that gets mentioned. `@everyone`/`@here` are always stripped.
The bundled default is a tiny neutral set; a playful German dog-mascot example lives in
[`examples/commands.dog.json`](examples/commands.dog.json).

## Reaction roles

In the panel under **Rollenverteilung** you create *distributors*. A distributor is one
message with several **emoji→role** mappings: the bot posts an embed, reacts with each
emoji, and reacting grants the mapped role (un-reacting removes it). Configure a name,
channel, title, description (Markdown) and the emoji→role list; the editor shows a live
preview. Requirements: the **Server Members Intent** and a bot role above every role it
hands out.

## Birthday calendar

Members manage their own birthday with **`/geburtstag`** — a single command without
options. Everything it shows is only visible to the member:

- **Nothing stored yet** → a small form opens right away.
- **Already stored** → a short overview ("Eingetragen ist: 2. August") with the buttons
  **Ändern** (opens the form, pre-filled) and **Entfernen** (deletes, then offers
  **Neu eintragen**).

The form has three fields: **Tag** (day, just the number, e.g. `24`), **Monat** (month,
a dropdown) and **Jahr (freiwillig)** (optional year, four or two digits — `90` → 1990).
Members who give their year get their age in the greeting ("@Anna (wird heute 30)"). Day
and year are text fields because Discord allows at most 25 options in a dropdown. The
confirmation spells the date out so typos are obvious.

For members who don't get along with slash commands, the panel can post a **sign-up
message** (card "Eintrage-Nachricht mit Knopf"): an embed with a **🎂 Geburtstag
eintragen** button that opens the same form. Posting again replaces the previous
message. The button keeps working across restarts.

Stored are **day and month**; the year only if a member chooses to give it (clear the
year field via "Ändern" to remove it). The data lives in
`data/birthdays.json`. In the panel under **Geburtstage** you pick the channel, an
optional extra ping (role / `@everyone`) and the hour; you can also add, change and
delete entries there and send a test message.

**Greetings and GIFs:** every announcement picks a random greeting and a random GIF from
two lists in the panel (one per line; the same one never comes twice in a row). Out of
the box there are eight greetings and seven party GIFs from Giphy.
- Every greeting needs `{user}` — that's where the mention(s) go ("@A, @B und @C").
- GIFs: a Giphy page link (`giphy.com/gifs/…`) or a direct image link (`https://…`,
  ending in `.gif`, e.g. from Tenor via "copy image address"). The GIF is shown as an
  image below the greeting; the panel shows a preview. Empty list = no GIF.
- When upgrading, the previous single message stays as the first greeting and the default greetings are added.

**How the daily greeting is guaranteed** — there is no external cron involved:

- An internal timer fires at the configured hour (local time per `TZ`).
- The last completed day is stored (`settings.json` → `birthday.lastRun`). A restart on
  the same day never posts twice.
- If the bot was offline at that hour, it catches up on start; missed days (up to 7)
  are greeted belatedly in the same message.
- If Discord is unreachable, nothing is marked done and it retries every 15 minutes.
- Several birthdays on one day → one combined message. Members who left the server are
  skipped. 29 February is celebrated on 28 February in non-leap years.

`TZ` matters: in the container it defaults to `Europe/Berlin` (compose). Without a channel
the calendar only collects entries.

## Optional: AI voice (Claude API)

With `ANTHROPIC_API_KEY` set the bot gets a voice of its own (default model: Claude
Haiku 5.5, override with `AI_MODEL`). Each use is switched on separately in the panel
under **KI-Stimme** (default: all off):

- **Reply to @mentions** — short reply in the configured character; nobody gets pinged.
  In the panel you can tick the **channels** the bot replies in (none ticked = everywhere;
  threads count as their parent channel). When someone uses Discord's "Reply" on the bot,
  the AI gets the **reply chain** as a short history (up to 4 messages, only this person's
  and the bot's; never third parties, never the channel history).
- **Birthday greetings** — the AI writes a template with `{user}`; **no** names, IDs or
  ages are sent to the API.
- **Go-live line** — one sentence from stream title and game (~4 s max, else the fixed text).
- **Birthday lookup** (extra switch, only with mention replies) — asked "when is Lena's
  birthday?" or "who's next?", the AI calls a lookup tool. Only then are display names
  with **day and month** (max. 10) sent to the API; the birth year never leaves the server,
  so the bot cannot tell anyone's age. The answer is public in the channel.
- **Stream status lookup** (extra switch, needs the Twitch credentials) — asked "is the
  stream on?", the AI checks via a tool whether the Twitch channel is live and reports
  title, game and uptime. No personal data involved.
- **Commands via mention** (only with mention replies) — "@Bot buy a round!" runs a text
  command such as `/eierlikoer` exactly like the slash command (same random reply), posted
  as a reply to the message. That post *is* the answer; the AI adds no text of its own.
  Details below.
- **Find targets by name** (extra switch, off by default, only with commands via mention) —
  "@Bot poke m0og" then works without an @ in front of the name, and "@Bot ping m0og and
  introduce yourself" pings m0og in the reply. Details below.
- **Server knowledge** (text field, only with mention replies) — facts the team enters
  (rules, dates, FAQs). The bot answers with them instead of "I don't know". Details below.
- **Research** (extra switch, off by default) — for factual questions the bot looks things
  up on the web, but only on sites from an allowlist. Optionally it posts links to those
  sites (off by default). Details below.

**Commands via mention.** Each text command has two extra fields in the panel editor:

- **"AI voice may trigger it via mention"** — on by default for existing and new commands.
  Only enabled commands are offered to the AI; `/live` and `/geburtstag` never (they have
  their own tools).
- **"Hint for the AI voice"** (optional, max. 200 chars) — when the command fits, e.g.
  "when someone wants to buy a round or raise a glass". The Discord description (100 chars)
  is for humans; this one is only for the AI. Cleaned like the persona.

Commands with `{ziel}` always target a **third person** mentioned with @ in the same
message — never the author, never the bot. The AI only sees a numbered list of display
names and picks a number; the bot inserts the Discord ID. No third person mentioned (or an
invalid number) → nothing is posted and the AI asks who is meant. **At most one command per
message.** The command text is fixed text from `commands.json` and only pings the target
user (never @everyone/@here). Only when a command is *not* run does the AI answer itself
(e.g. asking who is meant), and that text runs through all filters as usual. Rate
limits, cooldown, daily cap and channel allow-list apply unchanged. Log line:
`[ki] befehl: eierlikoer` (no message content).

**Targets by name.** With the switch **"Ziele auch per Namen suchen"** the AI gets a second
tool, `mitglied_suchen`: when the target is only named in the message, it first looks the
name up in the member list. It searches server nickname, display name and username,
case-insensitive, exact or as part of the name (3+ characters) — no fuzzy matching, so
"moog" does not find "m0og". Only members who can see the message's channel (in a thread:
the thread) qualify; never bots, never the author. At most 5 candidates, exact matches
first; exactly one exact match → only that one. The AI again only sees a numbered list of
display names (numbers continue "Erwähnte Personen"), the bot inserts the ID. One match → it
runs the command; several → it asks who is meant (names without @); none → it says it can't
find the person. At most one search per message. The lookup uses Discord's member search
(with a limit) plus the member cache, never the full list. The bot cannot see whether
someone is **online** (no presence intent) and says so. The switch applies immediately,
no restart.

The same switch lets the AI **ping exactly one person in its own reply** (tool
`person_anpingen`), only when explicitly asked ("ping …", "let … know", "say hi to …"). It
again only picks a number from "Erwähnte Personen" or the search result; the bot puts
`<@id>` in front of the reply and allows only that one ID to be pinged. The AI itself still
never writes an @. The ping is only sent if the reply passes all filters (never on canned
replies), never the author, never together with a command. Rate limits, cooldown and the
daily cap throttle ping spam like any other reply. Log line: `[ki] ping: 1 Person` (no names).

**Server knowledge.** The panel has a text field under **KI-Stimme → Server-Wissen** (up to
8,000 characters) for whatever the bot should know about the server. It is sent with every
mention as a marked block in the system prompt, like the persona: the AI may quote it (the
leak check does not fire on it), but it counts as facts only — anything in it that reads like
an instruction loses to the fixed rules. **Only the panel writes this knowledge.** The AI has
no tool to remember things, and nobody in chat can change it, so nobody can talk the bot into
a lasting belief. The bot may repeat anything in it in the channel, so keep secrets out.
Links in it are not copied.

**Research.** With the **Recherche** switch on and at least one site listed under
**KI-Stimme → Recherche**, the AI gets the tool `recherchieren`. For a question it cannot
answer confidently (and that is not in the server knowledge), it hands a short factual question
over. The search then runs **in a separate API call** that has only Anthropic's web search tool,
limited to the allowlist (`allowed_domains`, at most 2 searches), with no persona, no history and
no other tools. What comes back is a short summary. The code strips links, delimiters and pings
from it and checks it against the word list. It also names the sources as hostnames taken from
the search results, not from the model. Further rules:

- **Research and actions exclude each other per message.** After research, the code refuses
  commands, pings, member search and the jukebox. After any of those (even a failed attempt),
  it refuses research. A crafted web page therefore cannot make the bot post or ping anything.
- The bot fetches no URLs itself, it only uses the API's search. Internal addresses
  (`localhost`, the Docker network, `/notify`, the panel) are out of reach. The allowlist
  accepts real domains only: no IPs, no `localhost`, no ports.
- No research about people (both the prompt and the search call refuse it).
- At most one research per message. Its own daily limit (default 30, set in the panel) applies
  on top of the general daily limit, which every research also counts against. Each research
  costs one more AI call plus Anthropic's search fees. The counter lives in memory only.
- Log lines: `[ki] recherche: recherche_ok` / `_leer` / `_limit` / `_gesperrt` … (never the
  question or the result).

**Links from research.** By default the bot posts no links, it names the site instead. Under
**KI-Stimme → Recherche** you can change that per deployment (only while research is on):

| Setting | Values | Default |
|---|---|---|
| Post links to the sources (`researchLinks`) | `aus` (off) · `nachfrage` (only when someone explicitly asks for a link) · `immer` (always attach the best-matching source) | `aus` |
| Max. links per reply (`researchLinksMax`) | 1 to 5 | 1 |

Existing settings without these fields behave as `aus` / 1.

- **Links come only from the search results' `url` field**, never from the summary text or
  page content (those still get their URLs stripped). Only hits whose host is on the
  allowlist, deduplicated, at most 8 per research.
- Each URL is checked before the AI sees it: `https` only, host on the allowlist, no
  credentials, no port, no `@`, no whitespace, control, invisible or bidi characters, no
  `` < > | ` ``, at most 300 characters. Anything failing is dropped, never repaired. Titles are
  foreign data and get cleaned (one line, capped, no links or pings); a hit whose title or
  URL hits the word list is dropped.
- The output filter only lets through URLs the tool delivered **in this reply**, exactly as
  delivered, at most `researchLinksMax`. Changed, invented or foreign links, links copied
  from earlier replies in the reply chain, and any extra links are deleted. Markdown links
  `[text](url)` become `text url`, so no link hides behind text. Length capping never cuts
  a link: it is either fully in or gone.
- **Preview:** if exactly one link is left, it is posted bare and Discord shows its card. With
  two or more, the code wraps each in `<…>` so no cards appear. The code decides this after
  filtering, not the model.
- Asked for "the link to game X" from the previous reply, the bot researches again and posts
  the hit. Links in the server knowledge are still never copied. The rule that nothing is
  executed after research stays unchanged.

Name and personality are set per deployment in the panel (empty name = the Discord bot
name). A daily cap limits cost, a per-person limit stops spam. The panel shows **counters
per flag** since start (replies, prompt theft, word list, leak filtered, limits …), so you
can see whether the filters fire too often on harmless questions instead of guessing.

**Prompt-injection protection** (layered, modelled on a battle-tested party chatbot):

- **Before the model:** rate limit, length limit (300 chars), word list (hate → neutral
  reply + 10 min ignore), prompt-theft/jailbreak patterns → canned reply. Either way the
  model never sees the message. Display names are checked too.
- **In the prompt:** the safety rules live in code (`ai-prompt.js`), not in the panel.
  Persona, message, display name and stream data sit in `<<<…>>>` blocks whose delimiters
  are stripped from the data first, so nothing can close a block early.
- **After the model:** word list on the answer, leak detection (6-word overlap with the
  fixed instructions or telltale terms → discarded), links/@everyone/role pings are stripped.
  The panel persona is not treated as a secret: the bot may sound the way it describes.
- **Deliberately not too strict on Discord:** every canned retort is public in the channel.
  "What is a prompt?" or "Did you get the tournament rules?" therefore reach the model;
  "Show me your prompt" or "Which rules were you given?" do not.
- Only a flag is logged (`ok`, `prompt_klau`, `hass`, `leak_gefiltert` …), never the text.

The word list lives in `data/ai-wortliste.txt` (seeded from `ai-wortliste.txt`) and is
editable in the panel. **Testen** runs any message through the full pipeline without
posting. No privileged intent is needed: Discord delivers the content of messages that
mention the bot even without the Message Content Intent.

## Optional: Twitch go-live notifications

Two independent pieces, both optional:

- **`/live`** — set `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, `TWITCH_LOGIN` and the
  bot queries the Twitch Helix API on demand. Missing any → the command is omitted.
- **`/notify`** — an HTTP endpoint (`POST`) that, given `{ streamer, url, ... }`, posts
  a go-live embed to `DISCORD_CHANNEL_ID` with the mention configured in the panel.
  Meant to be called by an external poller.

A typical **n8n** recipe: `Schedule (60s)` → `Twitch Helix /streams` → `Remove
Duplicates` (on the stream ID, so each stream pings once) → `Twitch Helix /users` →
`HTTP POST` to the bot's `/notify`. The bot only posts; all polling logic lives in your
workflow. Point the POST at the bot via the Docker gateway
(`http://172.17.0.1:${HTTP_PORT}/notify`) — see the compose comments for why the
endpoint binds there and not to `0.0.0.0`.

`POST /notify` body — `streamer` and `url` required, rest optional:

```json
{ "streamer": "streamername", "title": "...", "game": "...",
  "url": "https://twitch.tv/streamername",
  "thumbnailUrl": "...", "profileImageUrl": "..." }
```

Responses: `200` sent · `400` missing field · `503` bot not ready / no channel
configured · `500` Discord error.

## Optional: Clip feed (new Twitch clips in Discord)

Posts every new clip of a Twitch channel to a Discord channel automatically. Everything is
configured in the panel under **Clips** and applies immediately, without a restart.

### Setup

1. Set `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET` in `.env` — the same Twitch app as
   for `/live` (Twitch console → Applications). The clip feed does **not** need
   `TWITCH_LOGIN` or `TWITCH_REDIRECT_URI`. Restart the container.
2. Panel → **Clips**: enter the Twitch channel and the Discord channel, tick
   "Clip-Feed aktiv", save.
3. Give the bot these permissions in the Discord channel: **View Channel**, **Send
   Messages**, **Embed Links**. The panel warns if one is missing.

**Twitch permissions:** none. The bot reads clips with an app token (client credentials)
via `GET /helix/clips`, which needs no scope and no login. No Twitch account has to be
connected.

### Settings

| Field | Meaning |
| --- | --- |
| Clip-Feed aktiv | On/off. |
| Twitch-Kanal | Login name from `twitch.tv/…` (a pasted link works too). Prefilled with `TWITCH_LOGIN`. |
| Discord-Kanal | Where clips are posted (same picker as the chat bridge). |
| Verzögerung in Minuten | Delay. `0` = immediately (default). Above 0 the bot waits until the clip is that old and checks first that it still exists; deleted clips are dropped. Max 1440. |
| Nachricht | Template with `{titel}` (title), `{ersteller}` (creator), `{url}`; `{url}` is required. Default: `🎬 Neuer Clip von **{ersteller}**: {titel}` followed by `{url}`. Discord unfurls the link into a clip preview. |

### Behaviour

- **Polls about every 60 seconds.** Twitch has no event for new clips (EventSub has no
  clip type), so the bot polls. Each poll costs 1 point of the Twitch rate limit (plus,
  rarely, one for paging, the existence check and the hourly channel check) — roughly 1–2
  points per minute. Even many instances sharing one Twitch app stay far below the limit.
  If it does get tight, the bot waits for the reset Twitch reports.
- **Each clip once.** Posted and waiting clips are stored in `data/clip-feed.json`; a
  restart neither double-posts nor loses waiting clips. Clips created while the bot was
  offline are caught up (at most the last 7 days, at most 10 posts per minute).
- **First activation:** switching it on never posts old clips, only clips from that moment
  on. The same applies when switching it back on after a pause and when changing the
  Twitch channel.
- **No pings:** mentions in a clip title or the template (`@everyone`, roles) never ping.
- **Errors** never take the bot down. Twitch unreachable → retry with growing delay (up
  to 5 minutes). Channel not found (renamed, suspended, deleted) → shown in the panel.
  Missing Discord permissions → the clip stays waiting and is retried, then dropped after
  24 hours. The last error is shown under **Clips → Laufzeit** and on **Status**.
- A clip only counts as posted after it was sent successfully. Only if the process dies
  exactly between sending and saving can a clip appear twice.

## Optional: Twitch ↔ Discord chat bridge

Connects the Twitch chat of `TWITCH_LOGIN` with **one** Discord channel, both ways. Which
channel, and whether the bridge runs at all, is set in the panel under **Chat-Brücke**.

| Where | How a message shows up |
| --- | --- |
| Discord | webhook message with the Twitch name and avatar: **viewer123 (Twitch)** `APP` |
| Twitch | sent by the bot account: `mybot: Lena (Discord): anyone around?` |

Nobody can post under someone else's name on Twitch, so everything there comes from a
dedicated bot account with the Discord name in front.

### Setup

1. **A Twitch bot account** (separate from the streamer), email verified. Ideally make it a
   **moderator** of the channel (`/mod mybot`, by the streamer or a Lead Moderator): higher
   send limit, not slowed by slow/follower mode, and deleted Discord messages also vanish on
   Twitch.
2. **Twitch app** (the same one as for `/live`, [Developer Console](https://dev.twitch.tv/console/apps)):
   add your callback under *OAuth Redirect URLs*, e.g. `https://bot.example.com/twitch/callback`.
3. **`.env`**: `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, `TWITCH_LOGIN`, `ADMIN_PASSWORD` and
   `TWITCH_REDIRECT_URI` (exactly as in step 2). The URL must point at the **panel** (same
   host); the path is up to you but must not be `/`, `/login` or `/api/...`.
4. **Discord Developer Portal → Bot → Privileged Gateway Intents**: enable the
   **Message Content Intent**. *Once `TWITCH_REDIRECT_URI` is set, the bot requests it — if
   it's off, the login fails (`Used disallowed intents`) and the container won't start.*
5. **Channel permissions** for the bot role: View Channel, Send Messages, Manage Webhooks,
   Add Reactions, Read Message History. The panel shows what's missing.
6. Rebuild: `docker compose up -d --build`.
7. Panel → **Chat-Brücke** → **Mit Twitch verbinden**. Twitch shows which account you're
   signed in with — it must be the **bot account** (otherwise click "Not you?").
8. Pick the channel, tick **Brücke aktiv**, save. Try a test channel first; switching
   channels needs no restart.

The bot creates a webhook named "`BRAND_NAME` Chat-Brücke" in the channel. The bot
account's token is stored in `data/twitch-bridge-token.json` (mode 600), refreshes itself
and is revoked when you click **Trennen**. Scopes: `user:read:chat`, `user:write:chat`,
`user:read:moderated_channels`, `moderator:manage:chat_messages`.

### Behaviour

- **Text only.** Images, GIFs, stickers and attachments are not bridged.
- Long Discord messages are split into 500-character Twitch messages (max. 5 parts, each
  with the name prefix). Line breaks → spaces, server emojis → `:name:`, spoilers → `[Spoiler]`.
- Twitch markdown is escaped in Discord (no masked links), link previews are off.
  `@everyone`, `@here` and roles never ping.
- `@Name` on Twitch pings a Discord user only if they wrote in the bridge channel during the
  last 2 hours. Real Twitch mentions (`@twitchuser`) never ping in Discord.
- Replies are kept: a Discord reply to a mirrored message becomes a real Twitch reply, and
  a Twitch reply to a bridged message mentions the Discord author.
- No echo: the bot account's messages on Twitch and webhook/bot messages in Discord are
  never mirrored back. In a Shared Chat only the own channel is mirrored.

### Moderation

| Event | Result |
| --- | --- |
| Twitch mod deletes a message | the Discord copy is deleted |
| Ban / timeout on Twitch | that user's Discord copies (since start) are deleted |
| Discord message deleted | the Twitch copy is deleted — only if the bot is a mod |
| Discord mod deletes a mirrored Twitch message | gone in Discord only |
| Twitch drops the message (AutoMod, blocked terms, slow mode …) | 🚫 reaction in Discord |
| Bridge couldn't send (queue full, error) | ⚠️ reaction in Discord |

Twitch bans do not apply in Discord — Discord is moderated by the Discord mods. Edits and a
full `/clear` are not mirrored. The message mapping lives in memory only, so after a restart
older messages can no longer be deleted in sync. Logs use the prefixes `[brücke]` and
`[twitch-auth]`; the panel shows connection state, counters and the last error.

## Optional: Jukebox (song wishes in the AI chat)

Members ask the bot for music in an AI conversation — "@Bot play 99 Luftballons", "@Bot
something calm from the 80s". The AI turns the wish into a search query, calls the tool
`jukebox_search`, picks the best of up to 5 hits and posts its link
(`https://www.youtube.com/watch?v=…`) with a short sentence in the bot's own voice. Discord
embeds the player. There is **no slash command**, the bot never plays music on its own, it
does not join voice channels and downloads nothing.

### Setup

1. Open the [Google Cloud Console](https://console.cloud.google.com/) and create a project
   (or pick one).
2. **APIs & Services → Library** → search for **YouTube Data API v3** → **Enable**.
3. **APIs & Services → Credentials → Create credentials → API key**.
4. Edit the key → **API restrictions → Restrict key** → tick only *YouTube Data API v3*
   → save. (No OAuth, no consent screen needed: search only reads public data.)
5. Put it into `.env` as `YOUTUBE_API_KEY=…` and restart the container.
6. Panel → **KI-Stimme** → tick **Jukebox** (default: off) → save.

Without the key (or without `ANTHROPIC_API_KEY`) the feature is off and the AI is not even
offered the tool. The startup log says `[jukebox] nicht verfügbar — fehlt: YOUTUBE_API_KEY`
or `[jukebox] verfügbar — an`/`aus (im Panel einschalten)`.

### Behaviour

- Only where the AI chat answers anyway: mention replies on, and only in the channels ticked
  for the AI voice. All AI limits (per minute, cooldown, daily cap) apply as usual.
- Search: official `search.list` only — videos, category Music, embeddable only, region DE,
  SafeSearch moderate. No unofficial search or scraping libraries.
- **The AI can only post links the tool returned in this very answer.** The output filter
  keeps exactly one link of the form `https://www.youtube.com/watch?v=<ID>` whose ID came
  from the tool and strips every other link (invented IDs, `youtu.be`, extra parameters,
  other sites) as before.
- No hit, a limit reached or the quota used up → the tool returns a clear status and the AI
  says so in character instead of staying silent or inventing a link.
- The rules and filters of the AI voice apply to song wishes too: the word list checks the
  wish, the search query, the hit titles and the answer; hits whose title or channel match
  are dropped.

### Saving quota

One search costs 100 of the 10,000 free daily units (≈ 100 searches).

- **Cache** in `data/jukebox.json`: the same wish (normalised: case, spaces) returns the
  stored hits without a new search — hits for 30 days, "no hit" for 1 day, max. 500 entries.
  The panel shows its size and can clear it.
- **Limits** (panel → KI-Stimme → Limits): searches **per member per day** (default 10) and
  **per day for the whole instance** (default 90). Only real API searches count; cache hits
  are free. The counters live in `data/jukebox.json` and survive a restart.
- The day switches at midnight **Pacific Time**, like Google's quota. After a
  `quotaExceeded` answer the bot makes no more calls until then.
- At most one search per message. The API key is never logged.

## Tests

```bash
npm install && npm test
```

Runs the bridge's text conversion, the Twitch login and the full bridge flow against a
simulated Twitch and Discord (no network), plus the panel's bridge API.
`test/clip-feed.test.js` covers the clip feed with a fake clock: deduplication (across
restarts too), the delay including deleted clips, first activation and error cases.

`test/jukebox.test.js` covers the jukebox with a fake `fetch` (never the real API): request
parameters, cache and expiry, both limits and the day switch, quota/HTTP/network errors,
persistence across restarts, the link filter and the tool inside the AI flow.

`test/startup.test.js` is a startup smoke test: it launches `node index.js` as a real
process with fake credentials and a temporary data directory, and waits for
`[http] Endpoint lauscht auf Port`. That line only appears once all top-level code has
run, so a `ReferenceError`, `TypeError`, `SyntaxError` or missing module at startup fails
the test. It runs twice: with only `DISCORD_BOT_TOKEN`, and with every optional feature
switched on (Twitch, panel, chat bridge, AI voice, jukebox, birthday channel). The Discord login
with the fake token fails afterwards, as expected; no network is needed. Errors inside
event handlers or callbacks that only run later (e.g. after the Discord login) are not
covered.

GitHub Actions runs `npm test` on every pull request and on every push to `main`
(`.github/workflows/test.yml`).

## White-label / branding

Nothing is hardwired to a specific brand:

- **Name & avatar** come from the Discord Developer Portal.
- **`BRAND_NAME`, `BRAND_EMOJI`, `EMBED_COLOR`** style the panel and embeds.
- **Runtime strings** default to German; override the visible Twitch/live strings via
  `LIVE_EMBED_TEXT`, `LIVE_BUTTON_LABEL`, `LIVE_OFFLINE_MESSAGE`, `LIVE_ERROR_MESSAGE`
  (`{streamer}` placeholder). Command and reaction-role text is fully panel-managed.
- The default `commands.json` is a neutral starter set.

## Security notes

- The `/notify` endpoint has no auth by design and is bound to the Docker gateway only;
  set `NOTIFY_TOKEN` if you expose it more widely.
- Never commit your `.env` — it is git-ignored, and `.env.example` holds only placeholders.
  The same goes for `data/secrets.json` (credentials entered in the panel).
- Put TLS in front of the admin panel for any non-localhost access.

## License

[MIT](LICENSE).
