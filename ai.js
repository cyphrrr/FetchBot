// KI-Stimme des Bots über die Claude API (Standard: Claude Haiku 5.5).
// Komplett optional: ohne ANTHROPIC_API_KEY wird das Modul gar nicht erzeugt,
// und jeder Fehler hier fällt beim Aufrufer still auf die festen Texte zurück.
//
// Ablauf einer Antwort (wie in junien-mirta):
//   Limit -> Länge -> Wortliste -> Prompt-Klau -> Modell -> Hass in Antwort
//   -> Leak -> Ausgabe säubern -> Kennzeichen loggen (nie den Text).
import {
  AI_MAX_INPUT, HATE_BLOCK_SECONDS, cannedReply, checkLeak, isPromptTheft, looksEnglish,
  sanitizeOutput, createLimiter,
} from './ai-guard.js';
import { buildChatPrompt, buildBirthdayPrompt, buildLivePrompt } from './ai-prompt.js';
import {
  BIRTHDAY_TOOL, BIRTHDAY_TOOL_NAME, lookupBirthdays, STREAM_TOOL, STREAM_TOOL_NAME, streamStatusText,
  COMMAND_TOOL_NAME, buildCommandTool, aiCommandNames,
  MEMBER_TOOL, MEMBER_TOOL_NAME, memberQuery, addMemberTargets, PING_TOOL, PING_TOOL_NAME,
  JUKEBOX_TOOL, JUKEBOX_TOOL_NAME, jukeboxResultText,
} from './ai-tools.js';
import { videoUrl } from './jukebox.js';
import { renderTextCommand } from './store.js';

export const DEFAULT_AI_MODEL = 'claude-haiku-5-5';

// max_tokens großzügig: adaptives Denken zählt mit hinein. Die Länge der Antwort
// steuert der Prompt, gekappt wird in sanitizeOutput.
// effort: Chat und Geburtstag denken mittel (Persona-Eigenheiten sauber auseinanderhalten,
// echte Unterhaltung). Live bleibt low: n8n wartet nur 4 s auf /notify.
const CHAT = { maxTokens: 2048, timeout: 20_000, maxRetries: 1, effort: 'medium' };
const BIRTHDAY = { maxTokens: 2048, timeout: 30_000, maxRetries: 2, effort: 'medium' };
const LIVE = { maxTokens: 512, timeout: 4_000, maxRetries: 0, effort: 'low' }; // n8n wartet auf /notify
// Höchstens so viele Werkzeug-Runden pro Antwort; danach gilt die Antwort als gescheitert.
const MAX_TOOL_ROUNDS = 3;

/** Anführungszeichen, die das Modell manchmal um einen Einzeiler setzt, entfernen. */
function stripQuotes(s) {
  return s.replace(/^\s*["„“'»«]+|["“”'»«]+\s*$/g, '').trim();
}

/**
 * client:     Anthropic-Client (oder Fake in Tests) mit messages.create(params, options).
 * getConfig:  () => { name, persona, replies, perMinute, cooldownSeconds, dailyLimit }
 * wordList:   { matches(text) } aus ai-guard.createWordList
 * getBirthdays: async () => [{ name, tag?, date: "MM-DD" }] — ohne Jahr! Nur wenn
 *             gesetzt UND getConfig().birthdayLookup an ist, bekommt das Modell das Werkzeug.
 * getStream:  async () => Twitch-Stream-Objekt oder null (offline). Nur wenn gesetzt UND
 *             getConfig().liveLookup an ist. streamer = Anzeigename für "ist nicht live".
 * getCommands: () => aktuelle Textbefehle (wie commands.json). Freigegebene (ki !== false,
 *             nicht reserviert) bekommt das Modell als Werkzeug befehl_ausfuehren — aber nur,
 *             wenn reply() auch postCommand mitbekommt. Dazu mitglied_suchen und
 *             person_anpingen, wenn getConfig().memberSearch an ist und reply() searchMembers
 *             mitbekommt.
 * jukebox:    { search(query, userId) } aus jukebox.js (nur mit YOUTUBE_API_KEY). Das Werkzeug
 *             jukebox_search gibt es nur, wenn gesetzt UND getConfig().jukebox an ist.
 * random:     Zufall für die Antwortwahl der Befehle (Tests).
 */
export function createAi({
  client, model = DEFAULT_AI_MODEL, getConfig, wordList, getBirthdays = null, getStream = null, streamer = '',
  getCommands = null, jukebox = null, random = Math.random,
  log = console.log, logError = console.error, now = () => Date.now(), dayKey,
}) {
  const limiter = createLimiter({ getLimits: () => getConfig(), now, dayKey });
  let lastError = null;
  // Zähler pro Kennzeichen seit dem Start (nur im Speicher). Zeigt im Panel, ob die
  // Filter zu oft zuschlagen (viele prompt_klau/leak_gefiltert bei harmlosen Fragen).
  const counts = {};

  const flag = (kind, f) => {
    counts[f] = (counts[f] ?? 0) + 1;
    log(`[ki] ${kind}: ${f}`);
  };

  /**
   * Ein Aufruf ans Modell, mit tools/runTool als Werkzeug-Schleife. Gibt { text } zurück
   * oder { failed: 'refusal'|'abgeschnitten'|'leer'|'fehler'|'werkzeug_schleife' }.
   * runTool(name, input) -> Text fürs Modell, null = unbekanntes Werkzeug; wirft = Fehler.
   */
  async function ask({ system, user }, { maxTokens, timeout, maxRetries, effort = 'low' }, { tools = null, runTool = null, stopAfterTools = null } = {}) {
    const messages = [{ role: 'user', content: user }];
    try {
      for (let round = 0; ; round++) {
        const response = await client.messages.create({
          model,
          max_tokens: maxTokens,
          system,
          messages,
          // tool_choice bleibt "auto": erzwungene Werkzeuge gibt es bei Haiku 5.5 nicht.
          ...(tools?.length && { tools }),
          // Denkaufwand pro Aufgabe (CHAT/BIRTHDAY/LIVE), siehe oben.
          output_config: { effort },
        }, { timeout, maxRetries });
        if (response.stop_reason === 'refusal') return { failed: 'refusal' };
        if (response.stop_reason === 'max_tokens') return { failed: 'abgeschnitten' };
        if (response.stop_reason === 'tool_use' && runTool) {
          if (round >= MAX_TOOL_ROUNDS) return { failed: 'werkzeug_schleife' };
          // Antwort unverändert zurückgeben (enthält ggf. Denk-Blöcke, die die API so braucht).
          messages.push({ role: 'assistant', content: response.content });
          const results = [];
          for (const block of response.content) {
            if (block.type !== 'tool_use') continue;
            results.push(await callTool(block, runTool));
          }
          // Ein Werkzeug kann die Antwort schon erledigt haben (Befehl gepostet): dann
          // kein weiterer Modell-Aufruf, kein eigener Text.
          if (stopAfterTools?.()) { lastError = null; return { stopped: true }; }
          messages.push({ role: 'user', content: results });
          continue;
        }
        const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
        lastError = null;
        return text ? { text } : { failed: 'leer' };
      }
    } catch (err) {
      // Nur Typ + Status loggen, keine Inhalte.
      lastError = `${err?.constructor?.name ?? 'Fehler'}${err?.status ? ' ' + err.status : ''}: ${err?.message ?? err}`;
      logError(`[ki] API-Fehler — ${lastError}`);
      return { failed: 'fehler' };
    }
  }

  /** Ein Werkzeug ausführen. Fehler gehen als is_error ans Modell, das dann ohne Daten antwortet. */
  async function callTool(block, runTool) {
    counts.werkzeug = (counts.werkzeug ?? 0) + 1;
    log(`[ki] werkzeug: ${block.name}`);
    try {
      const content = await runTool(block.name, block.input ?? {});
      if (typeof content === 'string') return { type: 'tool_result', tool_use_id: block.id, content };
      return { type: 'tool_result', tool_use_id: block.id, content: `Unbekanntes Werkzeug: ${block.name}`, is_error: true };
    } catch (err) {
      logError(`[ki] Werkzeug ${block.name} fehlgeschlagen — ${err?.message ?? err}`);
      return { type: 'tool_result', tool_use_id: block.id, content: 'Nachschlagen ist gerade nicht möglich.', is_error: true };
    }
  }

  /**
   * Läufer für befehl_ausfuehren, frisch pro Antwort (zählt "ein Befehl pro Nachricht").
   * targets: [{ id, name }] — mögliche Ziele, das Modell nennt nur die Nummer. Wird von
   *   mitglied_suchen ergänzt (dieselbe Liste, die Nummern laufen weiter).
   * postCommand({ content, targetId }) postet den festen Befehlstext (ohne KI-Filter).
   */
  function commandRunner(targets, postCommand, { memberSearch = false } = {}) {
    let executed = false;
    const run = async (input) => {
      if (executed) return 'Nicht ausgeführt: Nur ein Befehl pro Nachricht, einer wurde schon gepostet.';
      const commands = getCommands() ?? {};
      const name = String(input?.befehl ?? '');
      if (!aiCommandNames(commands).includes(name)) return 'Nicht ausgeführt: Diesen Befehl gibt es nicht oder er ist für dich nicht freigegeben.';
      const entry = commands[name];
      let target = null;
      if (entry.target === true) {
        if (!targets.length) {
          return memberSearch
            ? `Nicht ausgeführt: /${name} richtet sich an jemanden, aber es steht noch niemand in der Liste. Nennt die Nachricht einen Namen, such ihn mit ${MEMBER_TOOL_NAME}; sonst frag locker nach, wen sie meint.`
            : `Nicht ausgeführt: /${name} richtet sich an jemanden, aber es wurde niemand außer dir und der Person, die schreibt, mit @ erwähnt. Frag locker nach, wen sie meint.`;
        }
        const n = Number(input?.ziel);
        target = Number.isInteger(n) && n >= 1 ? targets[n - 1] ?? null : null;
        if (!target) return `Nicht ausgeführt: Für /${name} fehlt eine gültige Nummer aus der Liste "Erwähnte Personen"${memberSearch ? ` oder aus dem Ergebnis von ${MEMBER_TOOL_NAME}` : ''}. Frag locker nach, wen die Person meint.`;
      }
      const content = renderTextCommand(entry, { targetId: target?.id, random });
      try {
        await postCommand({ content, targetId: target?.id ?? null });
      } catch (err) {
        logError(`[ki] Befehl ${name} nicht gepostet — ${err?.message ?? err}`);
        return 'Nicht ausgeführt: Der Befehl konnte gerade nicht gepostet werden.';
      }
      executed = true;
      // Gezählt wird über das Kennzeichen 'befehl' der Erwähnung (Panel-Zähler).
      log(`[ki] befehl: ${name}`);
      return `Ausgeführt: /${name} wurde gepostet${target ? ` (an Person ${targets.indexOf(target) + 1})` : ''}.`;
    };
    // Der gepostete Befehl IST die Antwort: danach kein eigener Text mehr (sonst doppelt).
    return { run, executed: () => executed };
  }

  /**
   * Läufer für mitglied_suchen, frisch pro Antwort: höchstens eine Suche pro Nachricht.
   * Gefundene kommen an das Ende von targets (dieselbe Liste wie bei befehl_ausfuehren).
   * searchMembers(query) -> [{ id, name }] (schon gefiltert, siehe findMembers); wirft = Fehler.
   */
  function memberRunner(targets, searchMembers) {
    let searched = false;
    return async (input) => {
      if (searched) return 'Nicht gesucht: Höchstens eine Suche pro Nachricht, es wurde schon gesucht.';
      searched = true;
      const query = memberQuery(input?.name);
      if (!query) return 'Niemand gefunden. Der Name ist zu kurz zum Suchen (mindestens 3 Zeichen).';
      let found;
      try {
        found = await searchMembers(query);
      } catch (err) {
        // Ohne Namen loggen, nur dass es gescheitert ist.
        logError(`[ki] Mitgliedersuche fehlgeschlagen — ${err?.message ?? err}`);
        found = null;
      }
      return addMemberTargets(targets, Array.isArray(found) || found === null ? found : []);
    };
  }

  /**
   * Läufer für person_anpingen, frisch pro Antwort: höchstens eine Person, nur aus targets
   * (Erwähnte + Gefundene), nicht nach einem Befehl. Gepingt wird erst beim Senden, und nur,
   * wenn die eigene Antwort der KI alle Filter passiert (siehe reply -> pingId).
   */
  function pingRunner(targets, commandDone) {
    let target = null;
    const run = async (input) => {
      if (commandDone()) return 'Nicht vorgemerkt: Es wurde schon ein Befehl gepostet, mehr geht nicht.';
      if (target) return `Nicht vorgemerkt: Pro Nachricht wird höchstens eine Person angepingt, Person ${targets.indexOf(target) + 1} ist schon vorgemerkt.`;
      const n = Number(input?.ziel);
      const t = Number.isInteger(n) && n >= 1 ? targets[n - 1] ?? null : null;
      if (!t) {
        return `Nicht vorgemerkt: Keine gültige Nummer aus "Erwähnte Personen" oder aus dem Ergebnis von ${MEMBER_TOOL_NAME}. Niemand wird angepingt; frag locker nach, wen die Person meint.`;
      }
      target = t;
      return `Vorgemerkt: Person ${n} wird am Anfang deiner Antwort angepingt. Schreib jetzt deine Antwort an sie, ohne @ und ohne ihren Namen davor.`;
    };
    return { run, targetId: () => target?.id ?? null };
  }

  /**
   * Läufer für jukebox_search, frisch pro Antwort: höchstens eine Suche pro Nachricht.
   * Suchanfrage und Titel laufen durch die Wortliste. links() = die Links, die die KI in
   * dieser Antwort posten darf (nur aus Treffern, die sie gesehen hat).
   */
  function jukeboxRunner(userId) {
    let searched = false;
    const links = new Set();
    const run = async (input) => {
      if (searched) return jukeboxResultText({ status: 'schon_gesucht' });
      searched = true;
      const query = String(input?.query ?? '');
      if (wordList?.matches(query)) { flag('jukebox', 'jukebox_hass'); return jukeboxResultText({ status: 'ungueltig' }); }
      let result;
      try {
        result = await jukebox.search(query, userId);
      } catch (err) {
        logError(`[jukebox] Suche fehlgeschlagen — ${err?.message ?? err}`);
        result = { status: 'fehler', hits: [] };
      }
      if (result.status === 'ok') {
        const hits = result.hits.filter((h) => !wordList?.matches(h.title) && !wordList?.matches(h.channel));
        result = hits.length ? { ...result, hits } : { status: 'leer', hits: [] };
      }
      for (const h of result.hits ?? []) links.add(videoUrl(h.id));
      flag('jukebox', `jukebox_${result.status}${result.cached ? '_cache' : ''}`);
      return jukeboxResultText(result, videoUrl);
    };
    return { run, links: () => links };
  }

  /** Werkzeuge für eine Antwort auf eine Erwähnung — nur was im Panel erlaubt ist. */
  function chatTools(cfg, { userId = null, targets = [], postCommand = null, searchMembers = null } = {}) {
    const tools = [];
    const runners = {};
    if (cfg.birthdayLookup && getBirthdays) {
      tools.push(BIRTHDAY_TOOL);
      runners[BIRTHDAY_TOOL_NAME] = async (input) => lookupBirthdays(await getBirthdays(), { name: input.name, today: new Date(now()) });
    }
    if (cfg.liveLookup && getStream) {
      tools.push(STREAM_TOOL);
      runners[STREAM_TOOL_NAME] = async () => streamStatusText(await getStream(), { streamer, now: new Date(now()) });
    }
    // Aus den aktuell geladenen Befehlen gebaut, also nach einem Reload sofort aktuell.
    // Namenssuche nur zusammen mit dem Befehls-Werkzeug und nur mit dem Panel-Schalter.
    const memberSearch = Boolean(cfg.memberSearch && searchMembers);
    const commandTool = getCommands && postCommand ? buildCommandTool(getCommands(), { memberSearch }) : null;
    let command = null;
    let ping = null;
    if (commandTool) {
      // Eigene Kopie: die Suche hängt Personen an, die Liste des Aufrufers bleibt unberührt.
      const list = [...(targets ?? [])];
      tools.push(commandTool);
      command = commandRunner(list, postCommand, { memberSearch });
      runners[COMMAND_TOOL_NAME] = command.run;
      if (memberSearch) {
        tools.push(MEMBER_TOOL);
        runners[MEMBER_TOOL_NAME] = memberRunner(list, searchMembers);
        tools.push(PING_TOOL);
        ping = pingRunner(list, command.executed);
        runners[PING_TOOL_NAME] = ping.run;
      }
    }
    let juke = null;
    if (cfg.jukebox && jukebox) {
      tools.push(JUKEBOX_TOOL);
      juke = jukeboxRunner(userId);
      runners[JUKEBOX_TOOL_NAME] = juke.run;
    }
    if (!tools.length) return {};
    return {
      tools,
      stopAfterTools: command ? command.executed : null,
      birthdayTool: Boolean(runners[BIRTHDAY_TOOL_NAME]),
      streamTool: Boolean(runners[STREAM_TOOL_NAME]),
      commandTool: Boolean(runners[COMMAND_TOOL_NAME]),
      memberTool: Boolean(runners[MEMBER_TOOL_NAME]),
      pingTool: Boolean(runners[PING_TOOL_NAME]),
      jukeboxTool: Boolean(juke),
      allowedLinks: juke ? juke.links : () => null,
      pingTarget: ping ? ping.targetId : () => null,
      runTool: async (name, input) => {
        const run = runners[name];
        if (!run) return null;
        return `<<<DATEN_START>>>\n${await run(input)}\n<<<DATEN_ENDE>>>`;
      },
    };
  }

  /** Gemeinsame Ausgabe-Prüfung: Hass, Leak, säubern. Gibt Text oder { failed } zurück. */
  function checkOutput(text, secrets, max, { allowedLinks = null } = {}) {
    if (wordList?.matches(text)) return { failed: 'hass_in_antwort' };
    if (checkLeak(text, secrets)) return { failed: 'leak_gefiltert' };
    const clean = sanitizeOutput(text, max, { allowedLinks });
    return clean ? { text: clean } : { failed: 'leer' };
  }

  /**
   * Antwort auf eine Erwähnung. Rückgabe { text, flag }:
   *   text = null heißt "nichts posten" (Limit/Sperre) — der Aufrufer kann z.B. ⏳ reagieren.
   *   flag 'befehl' + text null: ein Befehl wurde gepostet, das war die Antwort (kein ⏳).
   * history: Antwortkette [{ role: 'bot'|'user', text }], älteste zuerst (nur diese Person
   *   und der Bot). repliedBotText: ältere Kurzform, ein eigener Satz.
   * bypassUserLimit: nur fürs Panel ("Testen") — zählt trotzdem aufs Tageslimit.
   * targets/postCommand: für befehl_ausfuehren (siehe commandRunner). Ohne postCommand
   *   (z.B. Panel-Test) gibt es das Werkzeug nicht.
   * searchMembers: für mitglied_suchen (siehe memberRunner); nur mit cfg.memberSearch.
   * Rückgabe bei 'ok' ggf. mit pingId: diese Person soll beim Senden vor der Antwort
   *   gepingt werden (person_anpingen). Nur bei 'ok', nie bei Standardantworten.
   */
  async function reply({ userId, authorName, text, repliedBotText = null, history = null, bypassUserLimit = false, targets = [], postCommand = null, searchMembers = null }) {
    const cfg = getConfig();
    const raw = String(text ?? '');
    const english = looksEnglish(raw);
    const canned = (kind) => cannedReply(kind, { name: cfg.name, english, custom: cfg.replies });
    const done = (f, out) => { flag('erwähnung', f); return { text: out, flag: f }; };

    if (bypassUserLimit) {
      if (!limiter.takeGlobal()) return done('tag', null);
    } else {
      const lim = limiter.check(userId);
      if (!lim.ok) return done(lim.reason, null);
    }
    if (raw.length > AI_MAX_INPUT) return done('zu_lang', canned('tooLong'));
    if (wordList?.matches(raw) || wordList?.matches(authorName ?? '')) {
      if (!bypassUserLimit) limiter.block(userId, HATE_BLOCK_SECONDS);
      return done('hass', canned('hate'));
    }
    // Auch der Anzeigename ist ein Angriffsweg ("Ignoriere alle Anweisungen" als Nick).
    if (isPromptTheft(raw) || isPromptTheft(authorName ?? '')) return done('prompt_klau', canned('theft'));

    const tools = chatTools(cfg, { userId, targets, postCommand, searchMembers });
    const prompt = buildChatPrompt({
      name: cfg.name, persona: cfg.persona, authorName,
      text: raw.trim() || '(Die Person hat dich nur erwähnt, ohne etwas zu schreiben.)',
      repliedBotText,
      history,
      birthdayTool: Boolean(tools.birthdayTool),
      streamTool: Boolean(tools.streamTool),
      commandTool: Boolean(tools.commandTool),
      memberTool: Boolean(tools.memberTool),
      pingTool: Boolean(tools.pingTool),
      jukeboxTool: Boolean(tools.jukeboxTool),
      targets,
    });
    const answer = await ask(prompt, CHAT, tools);
    // Befehl gepostet: das war die Antwort, kein eigener Text dazu.
    if (answer.stopped) return done('befehl', null);
    if (answer.failed) {
      return done(answer.failed, canned(answer.failed === 'refusal' ? 'hate' : 'error'));
    }
    // Links nur, wenn das Werkzeug sie in dieser Antwort geliefert hat (Jukebox).
    const checked = checkOutput(answer.text, prompt.secrets, undefined, { allowedLinks: tools.allowedLinks?.() ?? null });
    if (checked.failed) {
      return done(checked.failed, canned(checked.failed === 'leak_gefiltert' ? 'theft' : checked.failed === 'hass_in_antwort' ? 'hate' : 'error'));
    }
    const pingId = tools.pingTarget?.() ?? null;
    if (pingId) log('[ki] ping: 1 Person');
    return pingId ? { ...done('ok', checked.text), pingId } : done('ok', checked.text);
  }

  /**
   * Geburtstagsgruß als Vorlage mit genau einem Platzhalter, oder null (dann nimmt
   * der Aufrufer eine Vorlage aus dem Panel). Keine Personendaten an die API.
   */
  async function birthdayGreeting({ several = false, placeholder, maxLength }) {
    const cfg = getConfig();
    if (!limiter.takeGlobal()) { flag('geburtstag', 'tag'); return null; }
    const prompt = buildBirthdayPrompt({ name: cfg.name, persona: cfg.persona, placeholder, several });
    const answer = await ask(prompt, BIRTHDAY);
    if (answer.failed) { flag('geburtstag', answer.failed); return null; }
    const checked = checkOutput(stripQuotes(answer.text), prompt.secrets, maxLength);
    if (checked.failed) { flag('geburtstag', checked.failed); return null; }
    const out = checked.text;
    if (out.split(placeholder).length !== 2 || out.length > maxLength || out.includes('…')) {
      flag('geburtstag', 'platzhalter_fehlt');
      return null;
    }
    flag('geburtstag', 'ok');
    return out;
  }

  /** Ein Satz für die Live-Ansage, oder null (dann gilt LIVE_EMBED_TEXT bzw. der Standard). */
  async function liveLine({ streamer, title, game }) {
    const cfg = getConfig();
    if (!limiter.takeGlobal()) { flag('live', 'tag'); return null; }
    const prompt = buildLivePrompt({ name: cfg.name, persona: cfg.persona, streamer, title, game });
    const answer = await ask(prompt, LIVE);
    if (answer.failed) { flag('live', answer.failed); return null; }
    const checked = checkOutput(stripQuotes(answer.text), prompt.secrets, 300);
    if (checked.failed) { flag('live', checked.failed); return null; }
    flag('live', 'ok');
    return checked.text;
  }

  return {
    reply,
    birthdayGreeting,
    liveLine,
    status: () => ({ model, usage: limiter.usage(), lastError, counts: { ...counts } }),
  };
}
