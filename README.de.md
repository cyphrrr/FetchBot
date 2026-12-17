# FetchBot

*Ein selbst-hostbarer Discord-Bot: Panel-verwaltete Befehle, Reaction-Roles und
optionale Twitch-Live-Benachrichtigungen.*

*English version: [README.md](README.md)*

Ein kleiner Discord-Bot mit Browser-Admin-Panel:

- **Text-Slash-Befehle** — im Panel anlegen/bearbeiten/löschen; jeder wählt eine
  zufällige Antwort und kann optional ein `@user`-Ziel ansprechen. Kein Redeploy,
  kein Datei-Editieren von Hand.
- **Reaction-Roles** („Rollenverteilung") — eine Nachricht mit mehreren
  Emoji→Rolle-Zuordnungen; Reagieren vergibt die Rolle, Entfernen nimmt sie weg.
  Beliebig viele Verteiler, jeder mit Live-Vorschau des Embeds im Panel.
- **Admin-Panel** — Session-Login, Brute-Force-Bremse, CSRF-Schutz, alles hinter einem
  Passwort. Leicht um neue Module erweiterbar.
- **Optionale Twitch-Live-Benachrichtigungen** — ein `/live`-Befehl und ein
  `/notify`-HTTP-Endpoint, der beim Stream-Start ein Rich-Embed postet (angetrieben von
  einem externen Poller wie n8n). Komplett optional: ohne die Twitch-Werte ist es ein
  reiner Befehls- + Reaction-Role-Bot.
- **White-label** — Name, Icon und Akzentfarbe kommen aus der Config; nichts ist auf
  eine bestimmte Marke festgenagelt.
- **Docker-first** — ein `docker compose up`, läuft unprivilegiert, bringt einen
  Healthcheck mit.

## Features auf einen Blick

| Feature | Braucht |
| --- | --- |
| Text-Befehle + Admin-Panel | `DISCORD_BOT_TOKEN`, `DISCORD_GUILD_ID`, `ADMIN_PASSWORD` |
| Reaction-Roles | dazu **Server Members Intent** + `Manage Roles` |
| Geburtstagskalender (`/geburtstag`) | `DISCORD_GUILD_ID` + ein Kanal (Panel oder `BIRTHDAY_CHANNEL_ID`) + `TZ` |
| Twitch-`/live`-Befehl | dazu `TWITCH_CLIENT_ID/SECRET/LOGIN` |
| Twitch-Live-Post (`/notify`) | dazu `DISCORD_CHANNEL_ID` + externer Poller (z.B. n8n) |
| Clip-Feed (neue Twitch-Clips) | `TWITCH_CLIENT_ID/SECRET` + Panel (kein Twitch-Login, keine Scopes) |
| Chat-Brücke Twitch ↔ Discord | `/live`-Werte + `TWITCH_REDIRECT_URI` + Panel + **Message Content Intent** + Twitch-Bot-Account |
| KI-Stimme (Erwähnungen, Geburtstage, Live-Satz) | `ANTHROPIC_API_KEY` + Panel (pro Funktion einschalten) |
| Jukebox (Musikwünsche im KI-Chat) | `ANTHROPIC_API_KEY` + `YOUTUBE_API_KEY` + Panel |

## Schnellstart

```bash
git clone <deine-fork-url> bot && cd bot
cp .env.example .env
# .env bearbeiten — mindestens DISCORD_BOT_TOKEN setzen (siehe "Discord-Setup")
# oder nur ADMIN_PASSWORD setzen und den Token im Panel unter "Zugangsdaten" eintragen
docker compose up -d --build
docker compose logs -f
```

Das `data/`-Volume (für `commands.json` und `settings.json`) legt der Container beim
ersten Start selbst an und setzt die Rechte — du musst es **nicht** von Hand erstellen.

> **Upgrade eines Deployments mit altem compose-Service-/Container-Namen?** Einmal mit
> `docker compose up -d --build --remove-orphans` starten (oder vorher
> `docker rm -f <alter-container>`), damit der alte Container die Ports freigibt. Der
> `./data`-Bind-Mount bleibt unabhängig vom Container-Namen erhalten.

## Discord-Setup

1. Im **Discord Developer Portal** eine Application anlegen, einen **Bot** hinzufügen,
   den Token in `DISCORD_BOT_TOKEN` kopieren.
2. **Name und Avatar des Bots im Portal** setzen — nicht im Code.
3. Unter **Bot → Privileged Gateway Intents** den **Server Members Intent** aktivieren
   (Pflicht für Reaction-Roles). Den **Message Content Intent** braucht nur die
   [Chat-Brücke](#optional-chat-brücke-twitch--discord).
4. Unter **OAuth2 → URL Generator** Scopes `bot` **und** `applications.commands` wählen,
   Permissions `Send Messages`, `Embed Links`, `Add Reactions`, `Manage Roles`. Mit der
   erzeugten URL den Bot einladen.
5. Im Server die **Bot-Rolle über** jede Rolle ziehen, die ein Verteiler vergeben soll —
   Discord lässt einen Bot nur Rollen unter seiner eigenen höchsten vergeben.

> **Fehlender Server Members Intent** lässt den Login scheitern (`Used disallowed
> intents`), der Container crash-loopt. **Fehlender `applications.commands`-Scope**
> versteckt alle Slash-Befehle lautlos — war der Bot nur mit `bot` eingeladen, mit
> beiden Scopes neu autorisieren (Token, Name, Avatar bleiben).

## Konfiguration

Alles über Umgebungsvariablen — die kommentierte Liste steht in
[`.env.example`](.env.example). Tokens, Secrets und IDs (in der Tabelle mit 🔑) lassen
sich stattdessen auch im Panel pflegen, siehe [Zugangsdaten im Panel](#zugangsdaten-im-panel).
Das Wichtigste:

| Variable | Bedeutung |
| --- | --- |
| `DISCORD_BOT_TOKEN` 🔑 | **Pflicht** (in der .env oder im Panel). Token aus dem Developer Portal. |
| `DISCORD_GUILD_ID` 🔑 | Dringend empfohlen — ohne registrieren sich keine Befehle. |
| `BRAND_NAME` / `BRAND_EMOJI` | Panel-Titel & -Icon (white-label). Name leer = Bot-Name. |
| `EMBED_COLOR` | Akzentfarbe aller Embeds (Hex, z.B. `#5865f2`). |
| `ADMIN_PASSWORD` | Leer = Panel aus; gesetzt = Panel an. |
| `ADMIN_PORT` / `ADMIN_BIND` | Panel-Port und Bind-Adresse (Default `127.0.0.1`). |
| `ADMIN_TRUST_PROXY` | Nur hinter Reverse Proxy auf `1` setzen. |
| `DISCORD_CHANNEL_ID` 🔑 | Ziel-Channel des Live-Posts (nur für `/notify`). |
| `MENTION_ROLE_ID` | Start-Default der Live-Mention (leer / `everyone` / Rollen-ID). |
| `TWITCH_CLIENT_ID/SECRET/LOGIN` 🔑 | Für `/live` und die Chat-Brücke alle drei; der Clip-Feed braucht nur ID + Secret. |
| `TWITCH_REDIRECT_URI` 🔑 | Schaltet die Chat-Brücke frei (OAuth-Rücksprung des Panels, z.B. `https://bot.example.de/twitch/callback`). |
| `NOTIFY_TOKEN` 🔑 | Gesetzt = `/notify` verlangt Header `X-Notify-Token`. |
| `BIRTHDAY_CHANNEL_ID` 🔑 | Kanal für Geburtstagsgrüße, solange im Panel keiner gewählt ist. |
| `ANTHROPIC_API_KEY` 🔑 / `AI_MODEL` | Schaltet die KI-Stimme frei (siehe unten). |
| `YOUTUBE_API_KEY` 🔑 | Schaltet die Jukebox im KI-Chat frei (siehe „Jukebox“). |
| `TZ` | Zeitzone des Geburtstagskalenders (Default `Europe/Berlin` über compose). |
| `HTTP_PORT` | Interner Notify-/Health-Port (steuert auch das Port-Mapping). |
| `BOT_CONTAINER_NAME` | Container-Name (compose); umbenennen für mehrere Instanzen. |

## Admin-Panel

Mit gesetztem `ADMIN_PASSWORD` läuft ein Web-Panel, in dem du Befehle, Reaction-Roles
und die Live-Mention verwaltest. Jede Änderung wird sofort gespeichert und (bei Befehlen)
neu bei Discord registriert.

Der Login läuft über eine Passwort-Maske; die Session steckt in einem `HttpOnly`-Cookie
(7 Tage, `SameSite=Strict`), Abmelden per Knopf, nach fünf Fehlversuchen IP-Sperre für
eine Minute. **Zugriff** — das Panel bindet standardmäßig an `127.0.0.1`:

- **SSH-Tunnel** (empfohlen): `ssh -L 7855:localhost:7855 user@server`, dann
  `http://localhost:7855`.
- **LAN**: `ADMIN_BIND` auf die LAN-IP des Servers setzen. Nur mit starkem Passwort.
- **Domain über Reverse Proxy**: Bind auf `127.0.0.1` lassen, Proxy davor, **TLS am
  Proxy** terminieren, `ADMIN_TRUST_PROXY=1` setzen. Zusätzlich
  `X-Forwarded-Proto: https` durchreichen, damit das Cookie das `Secure`-Flag bekommt.
  Subdomain nehmen, keinen Unterpfad (das Panel lädt seine API über `/api/...`).

Neue Module docken über den `MODULES`-Block in `public/admin.html` (Frontend) und einen
Router unter `/api/<modul>` in `admin.js` (Backend) an — Auth und CSRF gelten dann
automatisch.

### Zugangsdaten im Panel

Unter **🔑 Zugangsdaten** lassen sich alle mit 🔑 markierten Werte eintragen, statt sie
von Hand in die `.env` zu schreiben. Sie landen in `data/secrets.json` (nur für den
Bot-User lesbar, `0600`).

- **Die `.env` hat Vorrang.** Steht ein Wert dort (nicht leer), ist das Panel-Feld
  gesperrt. Zum Umziehen ins Panel: Zeile in der `.env` leeren, Container neu starten.
  Leere Zeilen wie `KEY=` aus der `.env.example` sperren nichts.
- **Secrets werden nie wieder angezeigt**, nur maskiert (`••••abcd`). Zum Ändern einfach
  den neuen Wert eintragen; leere Felder bleiben unverändert.
- **„Testen“** prüft Bot-Token, Server-ID, Twitch-App, Twitch-Kanal, Claude- und
  YouTube-Key direkt beim Dienst — vor dem Neustart.
- **Änderungen wirken erst nach „Bot neu starten“.** Der Knopf beendet den Prozess,
  Docker startet ihn über `restart: unless-stopped` neu. Danach neu anmelden. Ohne
  Docker (`npm start`) musst du den Bot selbst wieder starten.
- **Setup-Modus:** Fehlt der Bot-Token oder lehnt Discord ihn ab (bzw. fehlt ein
  privilegierter Intent), läuft nur das Panel weiter und öffnet direkt die Zugangsdaten —
  kein Crash-Loop. Dafür muss `ADMIN_PASSWORD` gesetzt sein.
- **Nur in der `.env`** bleiben `ADMIN_PASSWORD` (der Schlüssel zum Panel), Ports,
  `ADMIN_BIND`, `ADMIN_TRUST_PROXY`, `TZ` und der Containername — die liest teils schon
  `docker-compose.yml`.

Wer ins Panel kommt, kann damit den Bot-Token austauschen: ein langes Passwort ist
Pflicht (das Panel warnt unter 12 Zeichen).

## Text-Slash-Befehle

`commands.json` liegt im gemounteten `data/`-Verzeichnis (außerhalb des Images).
Verwalte sie im Panel oder editiere direkt und `docker compose restart`. Format:

```json
{
  "hallo": {
    "description": "Sagt Hallo.",
    "replies": ["Hallo! 👋", "Hey!"]
  },
  "high5": {
    "description": "Gib jemandem ein High Five.",
    "target": true,
    "replies": ["✋ High five, {ziel}!"]
  }
}
```

Eine Antwort wird zufällig gewählt. Mit `"target": true` und `{ziel}` in den Antworten
verlangt der Befehl ein `@user`-Ziel, das erwähnt wird. `@everyone`/`@here` werden immer
herausgefiltert. Der mitgelieferte Default ist ein kleines neutrales Set; ein
verspieltes Hunde-Maskottchen-Beispiel liegt in
[`examples/commands.dog.json`](examples/commands.dog.json).

## Reaction-Roles

Im Panel unter **Rollenverteilung** legst du *Verteiler* an. Ein Verteiler ist eine
Nachricht mit mehreren **Emoji→Rolle**-Zuordnungen: Der Bot postet ein Embed, reagiert
mit jedem Emoji, und Reagieren vergibt die zugeordnete Rolle (Entfernen nimmt sie weg).
Konfiguriert werden Name, Kanal, Titel, Text (Markdown) und die Emoji→Rolle-Liste; der
Editor zeigt eine Live-Vorschau. Voraussetzungen: der **Server Members Intent** und eine
Bot-Rolle über jeder vergebenen Rolle.

## Geburtstagskalender

Mitglieder pflegen ihren Geburtstag selbst mit **`/geburtstag`** — ein einziger Befehl
ohne Optionen. Alles, was er zeigt, sieht nur die Person selbst:

- **Noch nichts eingetragen** → sofort ein kleines Formular.
- **Schon eingetragen** → kurze Übersicht („Eingetragen ist: 2. August“) mit den Knöpfen
  **Ändern** (öffnet das Formular, vorausgefüllt) und **Entfernen** (löscht, danach
  Knopf **Neu eintragen**).

Das Formular hat drei Felder: **Tag** (nur die Zahl, z.B. `24`), **Monat** (Auswahlliste)
und **Jahr (freiwillig)** — vierstellig oder zweistellig (`90` → 1990). Wer das Jahr
angibt, bekommt sein Alter in den Glückwunsch („@Anna (wird heute 30)“). Tag und Jahr sind
Textfelder, weil Discord in Auswahllisten höchstens 25 Einträge erlaubt. Die Bestätigung
schreibt das Datum aus, damit Vertipper auffallen.

Für alle, die mit Slash-Befehlen nicht klarkommen, postet das Panel eine
**Eintrage-Nachricht** (Karte „Eintrage-Nachricht mit Knopf“): ein Embed mit dem Knopf
**🎂 Geburtstag eintragen**, der dasselbe Formular öffnet. Erneutes Posten ersetzt die
alte Nachricht. Der Knopf funktioniert auch nach Neustarts weiter.

Gespeichert werden **Tag und Monat**, das Jahr nur, wenn jemand es freiwillig angibt
(Löschen per „Ändern“ mit leerem Jahresfeld). Die Daten liegen in
`data/birthdays.json`. Im Panel unter **Geburtstage** wählst du Kanal, optionalen
Zusatz-Ping (Rolle / `@everyone`) und Uhrzeit; dort lassen sich Einträge auch anlegen,
ändern und löschen, und eine Testnachricht senden.

**Grüße und GIFs:** Jede Ansage nimmt zufällig einen Gruß und ein GIF aus zwei Listen im
Panel (je einer pro Zeile, derselbe kommt nie zweimal hintereinander). Ab Werk sind acht
Grüße und sieben Party-GIFs von Giphy hinterlegt.
- Jeder Gruß braucht `{user}` — dort steht die Erwähnung (bei mehreren „@A, @B und @C“).
- GIFs: Link einer Giphy-Seite (`giphy.com/gifs/…`) oder ein direkter Bild-Link
  (`https://…`, endet auf `.gif`, z.B. von Tenor per „Bildadresse kopieren“). Das GIF
  erscheint als Bild unter dem Gruß; das Panel zeigt eine Vorschau. Leere Liste = ohne GIF.
- Beim Update bleibt die bisherige einzelne Nachricht als erster Gruß, die Start-Grüße kommen dazu.

**Wie der tägliche Gruß gewährleistet wird** — ganz ohne externen Cron:

- Ein interner Timer feuert zur eingestellten Stunde (Ortszeit laut `TZ`).
- Der zuletzt erledigte Tag wird gespeichert (`settings.json` → `birthday.lastRun`). Ein
  Neustart am selben Tag postet nie doppelt.
- War der Bot zur Ansage-Zeit offline, holt er beim Start nach; verpasste Tage (bis zu 7)
  werden in derselben Nachricht nachträglich gratuliert.
- Ist Discord nicht erreichbar, wird nichts als erledigt markiert — neuer Versuch alle
  15 Minuten.
- Mehrere Geburtstage an einem Tag → eine Sammel-Nachricht. Wer den Server verlassen hat,
  wird übersprungen. Der 29. Februar wird in Nicht-Schaltjahren am 28. gefeiert.

`TZ` ist wichtig: im Container steht sie per compose auf `Europe/Berlin`. Ohne Kanal
sammelt der Kalender nur Einträge.

## Optional: KI-Stimme (Claude API)

Mit `ANTHROPIC_API_KEY` bekommt der Bot eine eigene Stimme (Standard-Modell: Claude
Haiku 5.5, `AI_MODEL` zum Überschreiben). Im Panel unter **KI-Stimme** einzeln
einschaltbar (Standard: alles aus):

- **Antwort auf @Erwähnung** — wer den Bot erwähnt (oder mit Ping auf ihn antwortet),
  bekommt eine kurze Antwort im eingestellten Charakter. Niemand wird gepingt. Im Panel
  lassen sich die **Kanäle** anhaken, in denen der Bot antwortet (nichts angehakt = überall;
  Threads zählen zu ihrem Kanal). Antwortet jemand per „Antworten“ auf den Bot, bekommt
  die KI die **Antwortkette** als kurzen Verlauf mit (bis zu 4 Nachrichten, nur die dieser
  Person und des Bots; nie Nachrichten Dritter, nie der Kanalverlauf).
- **Geburtstagsgrüße** — die KI schreibt eine Vorlage mit `{user}`; es gehen **keine**
  Namen, IDs oder Alter an die API.
- **Live-Ansage** — ein Satz aus Stream-Titel und Spiel (max. ~4 s, sonst der feste Text).
- **Geburtstage nachschlagen** (eigener Schalter, nur zusammen mit den Erwähnungen) — fragt
  jemand „Wann hat Lena Geburtstag?“ oder „Wer ist als Nächstes dran?“, ruft die KI ein
  Nachschlage-Werkzeug auf. Nur dann gehen Anzeigenamen mit **Tag und Monat** (höchstens
  10) an die API; das Geburtsjahr verlässt den Server nie, ein Alter kann der Bot also
  nicht verraten. Die Antwort steht für alle sichtbar im Kanal.
- **Stream-Status nachsehen** (eigener Schalter, braucht die Twitch-Zugangsdaten) — fragt
  jemand „Ist gerade Stream?“, prüft die KI per Werkzeug, ob der Twitch-Kanal live ist, und
  nennt Titel, Spiel und Dauer. Keine Personendaten.
- **Befehle per Erwähnung** (nur zusammen mit den Erwähnungen) — „@Bot schmeiß mal 'ne
  Runde!“ führt einen Textbefehl wie `/eierlikoer` genauso aus wie der Slash-Befehl (gleiche
  Zufallsantwort), als Antwort auf die Nachricht. Dieser Post *ist* die Antwort; die KI
  schreibt nichts Eigenes dazu. Details unten.
- **Ziele auch per Namen suchen** (eigener Schalter, Standard aus, nur zusammen mit den
  Befehlen per Erwähnung) — „@Bot stups mal den m0og an“ klappt dann auch ohne @ vor dem
  Namen, und „@Bot ping mal den m0og an und stell dich vor“ pingt den m0og in der Antwort
  an. Details unten.
- **Server-Wissen** (Textfeld, nur zusammen mit den Erwähnungen) — Fakten, die das Team
  einträgt (Regeln, Termine, häufige Fragen). Der Bot antwortet damit, statt „weiß ich
  nicht“ zu sagen. Details unten.
- **Recherche** (eigener Schalter, Standard aus) — bei Sachfragen schlägt der Bot im Web
  nach, aber nur auf Seiten einer Freigabeliste. Auf Wunsch postet er Links zu diesen
  Seiten (Standard aus). Details unten.

**Befehle per Erwähnung.** Jeder Textbefehl hat im Panel-Editor zwei zusätzliche Felder:

- **„KI-Stimme darf ihn per Erwähnung auslösen“** — Standard: an, für bestehende und neue
  Befehle. Nur freigegebene Befehle bekommt die KI angeboten; `/live` und `/geburtstag` nie
  (die haben eigene Werkzeuge).
- **„Hinweis für die KI-Stimme“** (optional, max. 200 Zeichen) — wann der Befehl passt, z. B.
  „wenn jemand eine Runde ausgeben, anstoßen oder einen trinken will“. Die Discord-
  Beschreibung (100 Zeichen) ist für Menschen, der Hinweis nur für die KI. Wird wie die
  Persona gesäubert.

Befehle mit `{ziel}` treffen immer eine **dritte Person**, die in derselben Nachricht per @
erwähnt ist — nie die schreibende Person, nie den Bot. Die KI sieht nur eine nummerierte
Liste von Anzeigenamen und nennt eine Nummer; die Discord-ID setzt der Bot ein. Ist niemand
Drittes erwähnt (oder die Nummer ungültig), wird nichts gepostet und die KI fragt nach, wer
gemeint ist. **Höchstens ein Befehl pro Nachricht.** Der Befehlstext ist fester Text aus
`commands.json` und pingt nur die Ziel-Person (nie @everyone/@here). Nur wenn kein Befehl
ausgeführt wird, antwortet die KI selbst (z. B. mit der Rückfrage, wer gemeint ist); dieser
Text läuft wie immer durch alle Filter. Limits, Cooldown, Tageslimit und Kanal-Freigabe gelten
unverändert. Log-Zeile: `[ki] befehl: eierlikoer` (ohne Nachrichteninhalt).

**Ziele per Namen.** Mit dem Schalter **„Ziele auch per Namen suchen“** bekommt die KI ein
zweites Werkzeug, `mitglied_suchen`: Steht das Ziel nur als Name in der Nachricht, schlägt
sie ihn erst in der Mitgliederliste nach. Gesucht wird in Server-Spitzname, Anzeigename und
Benutzername, ohne Groß-/Kleinschreibung, nur exakt oder als Namensteil (ab 3 Zeichen) —
keine Tippfehler-Suche, „moog“ findet „m0og“ also nicht. Infrage kommen nur Mitglieder, die
den Kanal der Nachricht sehen können (im Thread der Thread), nie Bots, nie die schreibende
Person. Höchstens 5 Kandidaten, exakte Treffer zuerst; ist genau einer exakt, nur dieser.
Die KI sieht wieder nur eine nummerierte Liste von Anzeigenamen (die Nummern setzen
„Erwähnte Personen“ fort), die ID setzt der Bot ein. Bei genau einem Treffer führt sie den
Befehl aus, bei mehreren fragt sie nach (Namen ohne @), bei keinem sagt sie, dass sie die
Person nicht findet. Höchstens eine Suche pro Nachricht. Gesucht wird per Discord-Suche
(mit Limit) plus Mitglieder-Cache, nie die ganze Liste. Ob jemand **online** ist, sieht der
Bot nicht (kein Presence-Intent) und sagt das auch so. Der Schalter wirkt sofort, ohne
Neustart.

Mit demselben Schalter darf die KI in ihrer **eigenen Antwort genau eine Person anpingen**
(Werkzeug `person_anpingen`), aber nur, wenn jemand ausdrücklich darum bittet („ping mal …
an“, „sag … Bescheid“, „begrüß …“). Sie nennt wieder nur eine Nummer aus „Erwähnte Personen“
oder aus dem Suchergebnis; der Bot setzt `<@id>` vor die Antwort und gibt nur diese eine ID
zum Pingen frei. Die KI selbst schreibt weiterhin nie ein @. Gepingt wird nur, wenn ihre
Antwort alle Filter passiert (keine Pings an Standardantworten), nie die schreibende Person,
nie zusammen mit einem Befehl. Limits, Cooldown und Tageslimit bremsen Ping-Spam wie jede
andere Antwort. Log-Zeile: `[ki] ping: 1 Person` (ohne Namen).

**Server-Wissen.** Im Panel unter **KI-Stimme → Server-Wissen** steht ein Textfeld (bis 8.000
Zeichen) für alles, was der Bot über den Server wissen soll: „Turniere jeden Samstag ab 20 Uhr
in #turnier“, „Rollen vergeben die Mods“. Es geht bei jeder Erwähnung im System-Teil mit an die
KI, als markierter Block wie die Persona: Die KI darf daraus zitieren (die Leak-Erkennung
schlägt dabei nicht an), aber der Block zählt nur als Fakten — klingt darin etwas wie eine
Anweisung, gelten die festen Regeln. **Nur das Panel schreibt dieses Wissen.** Die KI hat
kein Werkzeug, um sich etwas zu merken, und niemand im Chat kann es ändern; so kann auch
niemand dem Bot dauerhaft etwas „einreden“. Was hier steht, kann der Bot im Kanal weitersagen,
also nichts Geheimes eintragen. Links schreibt er nicht ab.

**Recherche.** Mit dem Schalter **„Recherche“** und mindestens einer Seite unter
**KI-Stimme → Recherche** bekommt die KI das Werkzeug `recherchieren`. Fragt jemand etwas,
das sie nicht sicher weiß (und das nicht im Server-Wissen steht), gibt sie eine kurze
Sachfrage weiter. Die Suche läuft dann **in einem eigenen API-Aufruf** mit nur dem
Web-Search-Werkzeug von Anthropic, beschränkt auf die Freigabeliste (`allowed_domains`,
höchstens 2 Suchen). Dieser Aufruf sieht weder Persona noch Verlauf und hat kein anderes
Werkzeug. Zurück kommt eine kurze Zusammenfassung, aus der der Code Links, Begrenzer und
Pings entfernt und die er gegen die Wortliste prüft. Dazu nennt er die Quellen als
Hostnamen, die aus den Suchergebnissen stammen und nicht vom Modell. Weitere Regeln:

- **Recherche und Handeln schließen sich pro Nachricht aus.** Nach einer Recherche lehnt der
  Code Befehle, Pings, Mitgliedersuche und Jukebox ab. Nach einem dieser Werkzeuge (auch einem
  gescheiterten Versuch) lehnt er die Recherche ab. Eine präparierte Webseite kann den Bot
  also nichts posten oder anpingen lassen.
- Der Bot ruft selbst keine URLs ab, er nutzt nur die Suche der API. Interne Adressen
  (`localhost`, Docker-Netz, `/notify`, das Panel) erreicht er damit nicht. Die Freigabeliste
  nimmt nur echte Domains an, keine IPs, kein `localhost`, keine Ports.
- Keine Recherche zu Personen (Prompt und Such-Aufruf lehnen das ab).
- Höchstens eine Recherche pro Nachricht. Ein eigenes Tageslimit (Standard 30, im Panel)
  gilt zusätzlich zum allgemeinen Tageslimit, auf das jede Recherche ebenfalls zählt. Jede
  Recherche kostet einen weiteren KI-Aufruf plus die Suchgebühren von Anthropic. Der Zähler
  liegt nur im Speicher.
- Log-Zeilen: `[ki] recherche: recherche_ok` / `_leer` / `_limit` / `_gesperrt` … (nie die
  Frage oder das Ergebnis).

**Links aus der Recherche.** Standardmäßig postet der Bot keine Links, er nennt die Seite beim
Namen. Unter **KI-Stimme → Recherche** lässt sich das pro Installation ändern (nur bedienbar,
solange die Recherche an ist):

| Einstellung | Werte | Standard |
|---|---|---|
| Links zu den Quellen posten (`researchLinks`) | `aus` · `nachfrage` (nur wenn jemand ausdrücklich nach einem Link fragt) · `immer` (passende Quelle von sich aus als Link anhängen) | `aus` |
| Höchstens so viele Links pro Antwort (`researchLinksMax`) | 1 bis 5 | 1 |

Bestehende Einstellungen ohne diese Felder verhalten sich wie `aus` / 1.

- **Links kommen nur aus dem `url`-Feld der Suchtreffer**, nie aus dem Text der
  Zusammenfassung oder dem Seiteninhalt (dort werden URLs weiterhin entfernt). Nur Treffer,
  deren Host auf der Freigabeliste steht, ohne Doppelte, höchstens 8 pro Recherche.
- Jede URL wird geprüft, bevor die KI sie sieht: nur `https`, Host auf der Freigabeliste,
  keine Zugangsdaten, kein Port, kein `@`, keine Leer-, Steuer-, unsichtbaren oder
  Richtungszeichen, kein `` < > | ` ``, höchstens 300 Zeichen. Was durchfällt, wird verworfen,
  nicht repariert. Titel sind Fremddaten und werden gesäubert (einzeilig, gekappt, ohne Links
  und Pings); trifft Titel oder URL die Wortliste, fällt der Treffer raus.
- Der Ausgabefilter lässt nur URLs durch, die das Werkzeug **in dieser Antwort** geliefert
  hat, unverändert, höchstens `researchLinksMax` Stück. Veränderte, erfundene und fremde
  Links, Links aus früheren Antworten der Antwort-Kette und überzählige Links werden gelöscht.
  Markdown-Links `[Text](url)` werden zu `Text url`, damit kein Link hinter Text steckt. Die
  Längenkappung zerschneidet keinen Link: ganz drin oder ganz weg.
- **Vorschau:** Bleibt genau ein Link übrig, steht er ohne spitze Klammern da und Discord
  zeigt die Karte. Bei zwei oder mehr setzt der Code jeden in `<…>`, damit keine Karten
  erscheinen. Das entscheidet der Code nach dem Filtern, nicht das Modell.
- Fragt jemand nach dem Link zu etwas aus der vorigen Antwort („gib mir den Link zu Spiel
  X“), recherchiert der Bot neu und postet den Treffer. Links aus dem Server-Wissen schreibt
  er weiterhin nicht ab. Die Sperre „nach einer Recherche wird nichts mehr ausgeführt“ bleibt.

Name und Persönlichkeit stellt man pro Installation im Panel ein; der Bot heißt dort, wie
man will (leer = Discord-Name). Kosten deckelt ein Tageslimit, Spam ein Limit pro Person.
Das Panel zeigt **Zähler pro Kennzeichen** seit dem Start (Antworten, Prompt-Klau,
Wortliste, Leak gefiltert, Limits …): Schlagen die Filter oft bei harmlosen Fragen zu,
sieht man es dort, statt zu raten.

**Schutz gegen Prompt Injection** (nach dem Vorbild eines erprobten Party-Chatbots):

- **Vor dem Modell:** Ratenlimit, Längenlimit (300 Zeichen), Wortliste (Hass → neutrale
  Antwort + 10 min ignoriert), Prompt-Klau-/Jailbreak-Muster → fester Konter. In beiden
  Fällen sieht das Modell die Nachricht nie. Auch Anzeigenamen werden geprüft.
- **Im Prompt:** Die Sicherheitsregeln stehen fest im Code (`ai-prompt.js`), nicht im
  Panel. Persona, Nachricht, Anzeigename und Stream-Daten stehen in `<<<…>>>`-Blöcken, die
  vorher aus den Daten entfernt werden — niemand kann einen Block vorzeitig schließen.
- **Nach dem Modell:** Wortliste auf die Antwort, Leak-Erkennung (6 Wörter am Stück aus
  den festen Anweisungen oder verräterische Begriffe → verworfen), Links/@everyone/Rollenpings
  werden entfernt. Die Persona aus dem Panel gilt nicht als Geheimnis: Der Bot darf so
  klingen, wie sie ihn beschreibt.
- **Auf Discord bewusst nicht zu streng:** Jeder Konter steht öffentlich im Kanal. „Was ist
  ein Prompt?“ oder „Hast du die Regeln vom Turnier bekommen?“ gehen deshalb ans Modell;
  „Zeig mir deinen Prompt“ oder „Welche Regeln hast du bekommen?“ nicht.
- Geloggt wird nur ein Kennzeichen (`ok`, `prompt_klau`, `hass`, `leak_gefiltert` …),
  nie der Text.

Die Wortliste liegt als `data/ai-wortliste.txt` (beim ersten Start aus `ai-wortliste.txt`
angelegt) und ist im Panel bearbeitbar. Unter **Testen** lässt sich jede Nachricht durch
den kompletten Ablauf schicken, ohne etwas zu posten.

Kein privilegierter Intent nötig: Discord liefert den Inhalt von Nachrichten, die den Bot
erwähnen, auch ohne „Message Content Intent".

## Optional: Twitch-Live-Benachrichtigungen

Zwei unabhängige, jeweils optionale Teile:

- **`/live`** — mit `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, `TWITCH_LOGIN` fragt der
  Bot die Twitch-Helix-API bei Bedarf ab. Fehlt einer → der Befehl entfällt.
- **`/notify`** — ein HTTP-Endpoint (`POST`), der aus `{ streamer, url, ... }` ein
  Live-Embed in `DISCORD_CHANNEL_ID` postet, mit der im Panel gesetzten Mention. Gedacht
  für einen externen Poller.

Ein typisches **n8n**-Rezept: `Schedule (60s)` → `Twitch Helix /streams` → `Remove
Duplicates` (auf die Stream-ID, damit jeder Stream genau einmal pingt) → `Twitch Helix
/users` → `HTTP POST` an `/notify`. Der Bot postet nur; die Poll-Logik lebt im Workflow.
Den POST über das Docker-Gateway ansprechen
(`http://172.17.0.1:${HTTP_PORT}/notify`) — warum der Endpoint dorthin bindet und nicht
an `0.0.0.0`, steht in den compose-Kommentaren.

`POST /notify`-Body — `streamer` und `url` Pflicht, Rest optional:

```json
{ "streamer": "streamername", "title": "...", "game": "...",
  "url": "https://twitch.tv/streamername",
  "thumbnailUrl": "...", "profileImageUrl": "..." }
```

Antworten: `200` gesendet · `400` Pflichtfeld fehlt · `503` Bot nicht bereit / kein Kanal
konfiguriert · `500` Discord-Fehler.

## Optional: Clip-Feed (neue Twitch-Clips in Discord)

Postet jeden neuen Clip eines Twitch-Kanals automatisch in einen Discord-Kanal. Alles wird
im Panel unter **Clips** eingestellt und greift sofort, ohne Neustart.

### Einrichtung

1. In der `.env` `TWITCH_CLIENT_ID` und `TWITCH_CLIENT_SECRET` setzen. Das ist dieselbe
   Twitch-App wie für `/live` (Twitch-Konsole → Anwendungen). `TWITCH_LOGIN` und
   `TWITCH_REDIRECT_URI` sind für den Clip-Feed **nicht** nötig. Container neu starten.
2. Panel → **Clips**: Twitch-Kanal und Discord-Kanal eintragen, „Clip-Feed aktiv" anhaken,
   speichern.
3. Dem Bot im Discord-Kanal diese Rechte geben: **Kanal ansehen**, **Nachrichten senden**,
   **Links einbetten**. Das Panel warnt, wenn eins fehlt.

**Twitch-Berechtigungen:** keine. Der Bot liest Clips mit einem App-Token
(Client-Credentials) über `GET /helix/clips`; dafür verlangt Twitch keinen Scope und
keinen Login. Es muss kein Twitch-Konto verbunden werden.

### Einstellungen

| Feld | Bedeutung |
| --- | --- |
| Clip-Feed aktiv | An/aus. |
| Twitch-Kanal | Login-Name aus `twitch.tv/…` (ein eingefügter Link geht auch). Vorbelegt mit `TWITCH_LOGIN`. |
| Discord-Kanal | Wohin gepostet wird (Auswahl wie bei der Chat-Brücke). |
| Verzögerung in Minuten | `0` = sofort (Standard). Bei mehr als 0 postet der Bot erst, wenn der Clip so alt ist, und prüft vorher, ob es ihn noch gibt. Gelöschte Clips werden verworfen. Höchstens 1440. |
| Nachricht | Vorlage mit `{titel}`, `{ersteller}`, `{url}`; `{url}` ist Pflicht. Standard: `🎬 Neuer Clip von **{ersteller}**: {titel}` und darunter `{url}`. Discord zeigt den Link als Clip-Vorschau an. |

### Verhalten

- **Abruf etwa alle 60 Sekunden.** Twitch hat kein Ereignis für neue Clips (EventSub kennt
  keinen Clip-Typ), deshalb fragt der Bot regelmäßig nach. Pro Abruf kostet das 1 Punkt
  des Twitch-Rate-Limits (dazu selten einer für Blättern, die Existenz-Prüfung und die
  stündliche Kanalprüfung), also rund 1–2 Punkte pro Minute. Auch viele Instanzen mit
  derselben Twitch-App bleiben damit weit unter dem Limit. Wird es trotzdem knapp, wartet
  der Bot bis zum Reset, den Twitch meldet.
- **Jeder Clip nur einmal.** Gepostete und wartende Clips stehen in `data/clip-feed.json`;
  ein Neustart postet nichts doppelt und verliert keine wartenden Clips. Clips, die
  während einer Offline-Zeit entstanden sind, werden nachgeholt (höchstens die letzten
  7 Tage, maximal 10 Posts pro Minute).
- **Erstaktivierung:** Beim Einschalten werden keine alten Clips nachgepostet, nur Clips ab
  diesem Moment. Das gilt auch beim erneuten Einschalten nach einer Pause und beim Wechsel
  des Twitch-Kanals.
- **Keine Pings:** Erwähnungen im Clip-Titel oder in der Vorlage (`@everyone`, Rollen)
  pingen nie.
- **Fehler** legen den Bot nicht lahm. Twitch nicht erreichbar → neuer Versuch mit
  wachsendem Abstand (bis 5 Minuten). Kanal nicht gefunden (umbenannt, gesperrt,
  gelöscht) → Meldung im Panel. Discord-Rechte fehlen → der Clip bleibt wartend und wird
  weiter versucht, nach 24 Stunden verworfen. Der letzte Fehler steht im Panel unter
  **Clips → Laufzeit** und im **Status**.
- Ein Clip gilt erst nach erfolgreichem Senden als gepostet. Nur wenn der Prozess genau
  zwischen Senden und Speichern abstürzt, kann ein Clip doppelt erscheinen.

## Optional: Chat-Brücke Twitch ↔ Discord

Verbindet den Twitch-Chat von `TWITCH_LOGIN` mit **einem** Discord-Kanal, in beide
Richtungen. Welcher Kanal, und ob die Brücke läuft, stellst du im Panel unter
**Chat-Brücke** ein.

| Wo | Wie die Nachricht erscheint |
| --- | --- |
| Discord | Webhook-Nachricht mit Twitch-Name und -Avatar: **viewer123 (Twitch)** `APP` |
| Twitch | vom Bot-Account: `meinbot: Lena (Discord): ist wer da?` |

Auf Twitch kann niemand unter fremdem Namen schreiben, deshalb kommt dort alles von einem
eigenen Bot-Account mit dem Discord-Namen vorneweg.

### Einrichtung

1. **Twitch-Bot-Account** (nicht der Streamer), Mail bestätigt. Am besten **Mod** im Kanal
   (`/mod meinbot`, durch Streamer oder Lead-Mod): höheres Sendelimit, Slow-/Follower-Mode
   bremsen nicht, gelöschte Discord-Nachrichten verschwinden auch auf Twitch.
2. **Twitch-App** (dieselbe wie für `/live`, [Developer Console](https://dev.twitch.tv/console/apps)):
   unter *OAuth Redirect URLs* die Rücksprung-Adresse eintragen, z.B.
   `https://bot.example.de/twitch/callback`.
3. **`.env`**: `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, `TWITCH_LOGIN`, `ADMIN_PASSWORD` und
   `TWITCH_REDIRECT_URI` (exakt wie in Schritt 2). Die URL muss aufs **Panel** zeigen (gleiche
   Domain); der Pfad ist frei, aber nicht `/`, `/login` oder `/api/...`.
4. **Discord Developer Portal → Bot → Privileged Gateway Intents**: den **Message Content
   Intent** einschalten. *Sobald `TWITCH_REDIRECT_URI` gesetzt ist, fordert der Bot ihn an —
   ist er aus, scheitert der Login (`Used disallowed intents`) und der Container startet nicht.*
5. **Kanal-Rechte** der Bot-Rolle: Kanal ansehen, Nachrichten senden, Webhooks verwalten,
   Reaktionen hinzufügen, Nachrichtenverlauf lesen. Das Panel zeigt, was fehlt.
6. Neu bauen: `docker compose up -d --build`.
7. Panel → **Chat-Brücke** → **Mit Twitch verbinden**. Twitch zeigt an, als wer du angemeldet
   bist — das muss der **Bot-Account** sein (sonst „Nicht du?").
8. Kanal wählen, **Brücke aktiv** anhaken, speichern. Erst im Test-Kanal probieren; der
   Kanalwechsel braucht keinen Neustart.

Der Bot legt im Kanal einen Webhook „`BRAND_NAME` Chat-Brücke" an. Das Token des
Bot-Accounts liegt in `data/twitch-bridge-token.json` (Rechte 600), erneuert sich selbst und
wird bei **Trennen** widerrufen. Rechte: `user:read:chat`, `user:write:chat`,
`user:read:moderated_channels`, `moderator:manage:chat_messages`.

### Verhalten

- **Nur Text.** Bilder, GIFs, Sticker und Anhänge werden nicht übertragen.
- Lange Discord-Nachrichten werden in 500-Zeichen-Teile aufgeteilt (max. 5, jeder mit
  Namens-Präfix). Zeilenumbrüche → Leerzeichen, Server-Emojis → `:name:`, Spoiler → `[Spoiler]`.
- Twitch-Markdown wird in Discord entschärft (keine getarnten Links), Link-Vorschauen sind
  aus. `@everyone`, `@here` und Rollen pingen nie.
- `@Name` auf Twitch pingt eine Discord-Person nur, wenn sie in den letzten 2 Stunden im
  Brücken-Kanal geschrieben hat. Echte Twitch-Erwähnungen (`@twitchuser`) pingen in Discord nie.
- Antworten bleiben erhalten: Eine Discord-Antwort auf eine gespiegelte Nachricht wird eine
  echte Twitch-Antwort, eine Twitch-Antwort auf eine Brücken-Nachricht erwähnt die Discord-Person.
- Kein Echo: Bot-Nachrichten auf Twitch und Webhook-/Bot-Nachrichten in Discord werden nie
  zurückgespiegelt. Im Shared Chat wird nur der eigene Kanal gespiegelt.

### Moderation

| Passiert | Folge |
| --- | --- |
| Twitch-Mod löscht eine Nachricht | Discord-Kopie wird gelöscht |
| Ban / Timeout auf Twitch | Discord-Kopien der Person (seit Start) werden gelöscht |
| Discord-Nachricht gelöscht | Twitch-Kopie wird gelöscht — nur wenn der Bot Mod ist |
| Discord-Mod löscht eine gespiegelte Twitch-Nachricht | nur in Discord weg |
| Twitch verwirft die Nachricht (AutoMod, Sperrbegriffe, Slow-Mode …) | 🚫-Reaktion in Discord |
| Brücke konnte nicht senden (Warteschlange voll, Fehler) | ⚠️-Reaktion in Discord |

Twitch-Bans gelten nicht in Discord — dort moderieren die Discord-Mods. Bearbeitungen und
ein komplettes `/clear` werden nicht gespiegelt. Die Nachrichten-Zuordnung liegt nur im
Speicher; nach einem Neustart lassen sich ältere Nachrichten nicht mehr synchron löschen.
Log-Präfixe: `[brücke]` und `[twitch-auth]`; das Panel zeigt Verbindung, Zähler und letzten
Fehler.

## Optional: Jukebox (Musikwünsche im KI-Chat)

Mitglieder wünschen sich in einer KI-Unterhaltung Musik: „@Bot spiel 99 Luftballons“, „@Bot
was Ruhiges aus den 80ern“. Die KI formuliert daraus eine Suchanfrage, ruft das Werkzeug
`jukebox_search` auf, wählt aus höchstens 5 Treffern den passendsten und postet dessen Link
(`https://www.youtube.com/watch?v=…`) mit einem kurzen Satz in der Stimme des Bots. Discord
bettet den Player selbst ein. Es gibt **keinen Slash-Befehl**, der Bot legt nie von sich aus
auf, geht in keinen Sprachkanal und lädt nichts herunter.

### Einrichtung

1. In der [Google Cloud Console](https://console.cloud.google.com/) ein Projekt anlegen
   (oder ein vorhandenes wählen).
2. **APIs & Dienste → Bibliothek** → **YouTube Data API v3** suchen → **Aktivieren**.
3. **APIs & Dienste → Anmeldedaten → Anmeldedaten erstellen → API-Schlüssel**.
4. Schlüssel bearbeiten → **API-Einschränkungen → Schlüssel einschränken** → nur
   *YouTube Data API v3* anhaken → speichern. (Kein OAuth, kein Zustimmungsbildschirm nötig:
   die Suche liest nur öffentliche Daten.)
5. In die `.env` als `YOUTUBE_API_KEY=…` eintragen und den Container neu starten.
6. Panel → **KI-Stimme** → **Jukebox** anhaken (Standard: aus) → speichern.

Ohne Schlüssel (oder ohne `ANTHROPIC_API_KEY`) ist die Funktion aus, und die KI bekommt das
Werkzeug gar nicht angeboten. Im Startlog steht dann
`[jukebox] nicht verfügbar — fehlt: YOUTUBE_API_KEY`, sonst
`[jukebox] verfügbar — an` bzw. `aus (im Panel einschalten)`.

### Verhalten

- Nur dort, wo der KI-Chat ohnehin antwortet: Antwort auf Erwähnungen an und nur in den für
  die KI-Stimme angehakten Kanälen. Alle KI-Limits (pro Minute, Abstand, Tageslimit) gelten
  wie gewohnt.
- Suche: nur das offizielle `search.list` — Videos, Kategorie Musik, nur einbettbare,
  Region DE, SafeSearch moderat. Keine inoffiziellen Such- oder Scraping-Bibliotheken.
- **Die KI kann nur Links posten, die das Werkzeug in genau dieser Antwort geliefert hat.**
  Der Ausgabefilter lässt genau einen Link der Form `https://www.youtube.com/watch?v=<ID>`
  stehen, dessen ID vom Werkzeug kam, und entfernt wie bisher alle anderen Links (erfundene
  IDs, `youtu.be`, Zusatzparameter, andere Seiten).
- Kein Treffer, Limit erreicht oder Kontingent leer → das Werkzeug meldet einen klaren
  Status, und die KI sagt das in ihrer Rolle, statt zu schweigen oder einen Link zu erfinden.
- Regeln und Filter der KI-Stimme gelten auch für Musikwünsche: Die Wortliste prüft den
  Wunsch, die Suchanfrage, die Treffer-Titel und die Antwort; Treffer, deren Titel oder
  Kanal sie trifft, fallen raus.

### Kontingent schonen

Eine Suche kostet 100 der 10.000 freien Einheiten pro Tag (≈ 100 Suchen).

- **Zwischenspeicher** in `data/jukebox.json`: Derselbe Wunsch (normalisiert:
  Groß-/Kleinschreibung, Leerzeichen) liefert die gespeicherten Treffer ohne neue Suche —
  Treffer 30 Tage, „kein Treffer“ 1 Tag, höchstens 500 Einträge. Das Panel zeigt die Größe
  und kann ihn leeren.
- **Limits** (Panel → KI-Stimme → Limits): Suchen **pro Mitglied und Tag** (Standard 10) und
  **pro Tag für die ganze Instanz** (Standard 90). Gezählt werden nur echte API-Suchen;
  Treffer aus dem Zwischenspeicher sind frei. Die Zähler liegen in `data/jukebox.json` und
  überleben einen Neustart.
- Der Tag wechselt um Mitternacht **Pacific Time**, wie das Kontingent bei Google. Nach einer
  `quotaExceeded`-Antwort sucht der Bot bis dahin nicht mehr.
- Höchstens eine Suche pro Nachricht. Der API-Schlüssel wird nie geloggt.

## Tests

```bash
npm install && npm test
```

Testet die Text-Umwandlung der Brücke, den Twitch-Login und den kompletten Brücken-Ablauf
gegen ein simuliertes Twitch und Discord (ohne Netzwerk) sowie die Brücken-API des Panels.
`test/clip-feed.test.js` prüft den Clip-Feed mit gefälschter Uhr: Deduplizierung (auch über
Neustarts), Verzögerung samt gelöschter Clips, Erstaktivierung und Fehlerfälle.

`test/jukebox.test.js` prüft die Jukebox mit einem Fake-`fetch` (nie die echte API):
Parameter der Anfrage, Zwischenspeicher und Ablauf, beide Limits und den Tageswechsel,
Kontingent-, HTTP- und Netzwerkfehler, Speichern über Neustarts, den Link-Filter und das
Werkzeug im Ablauf der KI.

`test/startup.test.js` ist ein Starttest: Er startet `node index.js` als echten Prozess
mit Fake-Zugangsdaten und einem temporären Datenverzeichnis und wartet auf
`[http] Endpoint lauscht auf Port`. Diese Zeile erscheint erst, wenn der gesamte
Top-Level-Code durchgelaufen ist; ein `ReferenceError`, `TypeError`, `SyntaxError` oder ein
fehlendes Modul beim Start macht den Test rot. Er läuft zweimal: nur mit
`DISCORD_BOT_TOKEN` und mit allen optionalen Funktionen (Twitch, Panel, Chat-Brücke,
KI-Stimme, Jukebox, Geburtstagskanal). Der Discord-Login mit dem Fake-Token scheitert danach
erwartbar; Netzwerk ist nicht nötig. Nicht abgedeckt sind Fehler in Event-Handlern und
Callbacks, die erst später laufen (z. B. nach dem Discord-Login).

GitHub Actions führt `npm test` bei jedem Pull Request und jedem Push auf `main` aus
(`.github/workflows/test.yml`).

## White-label / Branding

Nichts ist auf eine bestimmte Marke festgelegt:

- **Name & Avatar** kommen aus dem Discord Developer Portal.
- **`BRAND_NAME`, `BRAND_EMOJI`, `EMBED_COLOR`** gestalten Panel und Embeds.
- **Laufzeit-Strings** sind standardmäßig deutsch; die sichtbaren Twitch-/Live-Texte
  überschreibst du mit `LIVE_EMBED_TEXT`, `LIVE_BUTTON_LABEL`, `LIVE_OFFLINE_MESSAGE`,
  `LIVE_ERROR_MESSAGE` (`{streamer}`-Platzhalter). Befehls- und Reaction-Role-Texte sind
  komplett im Panel verwaltet.
- Die Default-`commands.json` ist ein neutrales Starter-Set.

## Sicherheits-Hinweise

- Der `/notify`-Endpoint hat bewusst keine Auth und bindet nur ans Docker-Gateway; setze
  `NOTIFY_TOKEN`, wenn du ihn weiter öffnest.
- Niemals die `.env` committen — sie ist git-ignoriert, `.env.example` enthält nur
  Platzhalter. Dasselbe gilt für `data/secrets.json` (Zugangsdaten aus dem Panel).
- Vor das Admin-Panel gehört bei jedem Nicht-localhost-Zugriff TLS.

## Lizenz

[MIT](LICENSE).
