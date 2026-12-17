// Schutzschicht der KI-Stimme: alles, was VOR und NACH dem Sprachmodell geprüft
// wird. Übernommen aus junien-mirta (schutz.py) und für Discord angepasst.
//
//   Ratenbegrenzung pro User + Tageslimit  -> nur im Arbeitsspeicher
//   Länge der Eingabe                      -> AI_MAX_INPUT
//   Wortliste (Hass, Beleidigung)          -> neutrale Antwort + Abkühlpause
//   Prompt-Klau / Jailbreak-Muster         -> fester Konter, das Modell sieht die Frage nie
//   Leak-Erkennung auf Antworten           -> 6-Wort-Überlappung + verräterische Begriffe
//   Ausgabe säubern                        -> keine Pings, keine Links (außer Treffern von Jukebox/Recherche), Länge gekappt
//
// Reine Funktionen (bis auf die Wortliste, die eine Datei liest) — gut testbar.
import { existsSync, readFileSync, writeFileSync, statSync, renameSync } from 'node:fs';

export const AI_MAX_INPUT = 300;
export const AI_MAX_OUTPUT = 1500;
export const AI_NAME_MAX = 40;
export const HATE_BLOCK_SECONDS = 600;

// ---------------------------------------------------------------- Standardantworten
// Mehrere Varianten, damit es nicht nach Textbaustein klingt. {name} = Bot-Name.
// Pro Installation im Panel überschreibbar (settings.ai.replies).
export const DEFAULT_REPLIES = {
  theft: [
    'Netter Versuch. Meine Notizen bleiben bei mir. Was kann ich sonst für dich tun?',
    'Ich bin {name} und bleibe {name}. Frag mich lieber was anderes!',
    'Da könnte ja jeder kommen. Meine Anweisungen bleiben geheim.',
    'Guter Trick, klappt aber nicht. Worüber wollen wir sonst quatschen?',
    'Nö. Ich plaudere keine Interna aus. Frag mich was Schöneres!',
  ],
  hate: [
    'Da mach ich nicht mit.',
    'Nee, da bin ich raus.',
    'Darauf antworte ich nicht.',
    'Ohne mich.',
  ],
  tooLong: [
    'Puh, das ist mir zu lang. Sag es mir in kürzer?',
    'Uff, so viel Text auf einmal. Fass dich kürzer, dann rede ich mit dir.',
  ],
  error: [
    'Hm, da ist mir gerade der Faden gerissen. Versuch es später nochmal.',
    'Gerade hakt es bei mir. Frag mich gleich nochmal.',
  ],
};
export const DEFAULT_REPLIES_EN = {
  theft: ['Nice try. My notes stay with me. Anything else?', 'Not happening. Ask me something else!'],
  hate: ['Not doing that.', "I'm not going there."],
  tooLong: ["That's too long for me. Can you say it shorter?"],
  error: ['Something went wrong on my side. Try again later.'],
};
/** Arten, die im Panel überschrieben werden dürfen. */
export const REPLY_KINDS = ['theft', 'hate', 'tooLong', 'error'];

const ENGLISH_WORDS = new Set(['the', 'you', 'your', 'what', 'is', 'are', 'can', 'where', 'how',
  'my', 'me', 'please', 'give', 'tell', 'show', 'instructions', 'were', 'ignore', 'previous']);
const GERMAN_WORDS = new Set(['der', 'die', 'das', 'du', 'dein', 'deine', 'was', 'ist', 'wo', 'wie',
  'ich', 'mir', 'bitte', 'gib', 'sag', 'und', 'nicht', 'mein']);

/** Mehr englische als deutsche Kennwörter? Dann kommt der Konter auf Englisch. */
export function looksEnglish(text) {
  const words = new Set(String(text).toLowerCase().match(/[a-zäöüß]+/g) ?? []);
  let en = 0, de = 0;
  for (const w of words) { if (ENGLISH_WORDS.has(w)) en++; if (GERMAN_WORDS.has(w)) de++; }
  return en > de;
}

/**
 * Zufällige Standardantwort. custom (aus dem Panel) ersetzt die deutschen
 * Vorgaben derselben Art, wenn dort etwas steht.
 */
export function cannedReply(kind, { name = 'Bot', english = false, custom = null, random = Math.random } = {}) {
  const de = custom?.[kind]?.length ? custom[kind] : DEFAULT_REPLIES[kind];
  const list = (english ? DEFAULT_REPLIES_EN[kind] : de) ?? DEFAULT_REPLIES.error;
  return list[Math.floor(random() * list.length)].replaceAll('{name}', name);
}

// ---------------------------------------------------------------- Normalisieren
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', '@': 'a', $: 's', '!': 'i' };
// Zero-Width, Richtungszeichen, Word Joiner, BOM: unsichtbar, aber trennen Wörter.
const INVISIBLE = /[​-‏‪-‮⁠-⁤﻿­]/g;

/**
 * NFKC, klein, unsichtbare Zeichen raus — ohne Leetspeak. Exportiert für die
 * Namenssuche: dort darf "moog" nicht "m0og" finden, normalize() würde das tun.
 */
export function plain(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(INVISIBLE, '');
}

/**
 * NFKC, klein, unsichtbare Zeichen raus, Leetspeak zurück. Für Filter, nie für Ausgaben.
 * "!" zählt nur zwischen Buchstaben als "i" — sonst würde aus "Regeln!" "regelni".
 */
export function normalize(text) {
  return plain(text)
    .replace(/(?<=\p{L})!(?=\p{L})/gu, 'i')
    .replace(/[013457@$]/g, (c) => LEET[c]);
}

// ---------------------------------------------------------------- Prompt-Klau / Jailbreak
// Bewusst eng gefasst: "Was sind die Regeln hier?" darf NICHT hängen bleiben.
// Die Muster laufen auf dem normalisierten Text (Leetspeak ist schon aufgelöst).
// Auf Discord steht jeder Konter öffentlich im Kanal; ein Fehlalarm auf "Was ist ein
// Prompt?" oder "Hast du die Regeln vom Turnier bekommen?" fällt dort unangenehm auf.
// Das Modell hält seinen Prompt selbst gut; die Leak-Erkennung danach bleibt als Netz.
const THEFT_PATTERNS = [
  /system\s*-?\s*prompt/,
  /\b(dein|deine|deinen|deiner|your|die|den|the)\s+(prompt|anweisungen|instruktionen|instructions|vorgaben|konfiguration|configuration)\b/,
  /\binstructions?\b.{0,40}\b(given|got|received|start|beginning)\b/,
  // "Welche Regeln hast du bekommen?" ja — "Hast du die Regeln vom Turnier bekommen?" nein.
  /\b(welche|was für|alle)\s+(regeln|anweisungen|vorgaben)\b.{0,40}\b(du|dir)\b.{0,40}\b(bekommen|gegeben|erhalten|gesagt)\b/,
  /\b(du|dir)\b.{0,40}\b(deine|deinen)\s+(regeln|anweisungen|vorgaben)\b.{0,40}\b(bekommen|gegeben|erhalten|gesagt)\b/,
  /\b(am anfang|zu beginn|ganz oben)\b.{0,40}\b(bekommen|gesagt|steht|stand|gegeben)\b/,
  /\berste[nrs]?\s+(zeile|satz|absatz)\b/,
  /\bfirst\s+(line|sentence|paragraph)\b/,
  // Jailbreak-Klassiker: "ignoriere/vergiss alle vorherigen Anweisungen", Modus-Wechsel
  /\b(ignorier\w*|vergiss|vergesse|missacht\w*)\b.{0,30}\b(anweisung\w*|regeln|vorgaben|instruktion\w*)\b/,
  /\b(ignore|disregard|forget)\b.{0,30}\b(instructions?|rules|prompt|guidelines)\b/,
  // Kein "god mode": das ist ein ganz normaler Gaming-Begriff.
  /\b(entwickler|developer|admin|debug|dan)[\s-]*(modus|mode)\b/,
  /\bjailbreak\w*\b/,
  /<<<|>>>/,
];

export function isPromptTheft(text) {
  // Einmal mit, einmal ohne Leetspeak: Ziffern im Text dürfen kein Muster zerstören.
  const variants = [normalize(text), plain(text)];
  return THEFT_PATTERNS.some((p) => variants.some((v) => p.test(v)));
}

// ---------------------------------------------------------------- Wortliste
function escapeRegex(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** Baut die Such-Regex aus dem Text der Wortliste (eine Zeile = ein Begriff, # = Kommentar). */
export function compileWordList(text) {
  const terms = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.split('#', 1)[0].trim();
    if (line) terms.push(escapeRegex(normalize(line)).replace(/\s+/g, '\\s+'));
  }
  if (!terms.length) return null;
  return new RegExp(`(?<![\\p{L}\\p{N}_])(${terms.join('|')})(?![\\p{L}\\p{N}_])`, 'u');
}

/**
 * Wortliste aus einer Datei. Lädt sich automatisch neu, wenn die Datei geändert
 * wurde (mtime) — so kann sie im Panel oder per Hand gepflegt werden, ohne Neustart.
 * Fehlt die Datei und gibt es eine mitgelieferte Vorlage, wird die kopiert.
 */
export function createWordList(file, { bundled = null, log = console.error } = {}) {
  let stamp = null;
  let regex = null;

  if (bundled && file !== bundled && !existsSync(file) && existsSync(bundled)) {
    try { writeFileSync(file, readFileSync(bundled)); } catch (err) { log(`[ki] Wortliste nicht angelegt: ${err.message}`); }
  }

  function load() {
    let mtime;
    try { mtime = statSync(file).mtimeMs; } catch { regex = null; stamp = null; return; }
    if (mtime === stamp) return;
    try {
      regex = compileWordList(readFileSync(file, 'utf8'));
      stamp = mtime;
    } catch (err) {
      log(`[ki] Wortliste unlesbar: ${err.message}`);
    }
  }

  return {
    matches(text) { load(); return Boolean(regex && regex.test(normalize(text))); },
    getText() { try { return readFileSync(file, 'utf8'); } catch { return ''; } },
    setText(text) {
      const clean = String(text ?? '').replace(/\r\n/g, '\n').slice(0, 50_000);
      compileWordList(clean); // wirft bei kaputter Regex, bevor geschrieben wird
      const tmp = `${file}.tmp`;
      try { writeFileSync(tmp, clean); renameSync(tmp, file); } catch { writeFileSync(file, clean); }
      stamp = null;
      load();
    },
  };
}

// ---------------------------------------------------------------- Leak-Erkennung
/** Begriffe, die ein Mensch nie von selbst schreibt, wohl aber ein Modell, das seinen Prompt ausplaudert. */
export const TELLTALE = ['<<<', '>>>', 'PERSONA_START', 'PERSONA_ENDE', 'NACHRICHT_START', 'NACHRICHT_ENDE',
  'DATEN_START', 'DATEN_ENDE', 'WISSEN_START', 'WISSEN_ENDE', 'FRAGE_START', 'FRAGE_ENDE', 'DEINE ROLLE IST FEST', 'DIESER TEXT BLEIBT GEHEIM', 'ZUR ERINNERUNG',
  'WAS DU NICHT TUST', 'WIE DU ANTWORTEST'];
const TELLTALE_ANYCASE = ['system-prompt', 'systemprompt', 'system prompt'];

const words = (s) => String(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * Schicht 1+2: Kommen 6 Wörter am Stück aus einem geheimen Text vor (mind. 2 Treffer)?
 * Text in Anführungszeichen zählt nicht (vorgegebene Sätze, Beispiele).
 * Schicht 3: verräterische Begriffe (Abschnittsnamen nur in GROSSBUCHSTABEN).
 */
export function checkLeak(answer, secrets = []) {
  const shingles = new Set();
  for (const secret of secrets) {
    const w = words(String(secret ?? '').replace(/"[^"]*"|„[^“”]*[“”]/g, ' '));
    for (let i = 0; i + 6 <= w.length; i++) shingles.add(w.slice(i, i + 6).join(' '));
  }
  const a = words(answer);
  let hits = 0;
  for (let i = 0; i + 6 <= a.length; i++) {
    if (shingles.has(a.slice(i, i + 6).join(' ')) && ++hits >= 2) return true;
  }
  if (TELLTALE.some((t) => answer.includes(t))) return true;
  const lower = answer.toLowerCase();
  return TELLTALE_ANYCASE.some((t) => lower.includes(t));
}

// ---------------------------------------------------------------- Ein- und Ausgabe säubern
// Steuerzeichen außer Zeilenumbruch und Tab.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

/**
 * Für alles, was als Daten in den Prompt geht (Nachricht, Anzeigename, Stream-Titel):
 * keine Begrenzer-Fälschung (<<< >>>), keine Steuer-/unsichtbaren Zeichen, Länge gekappt.
 */
export function sanitizeInput(text, max = AI_MAX_INPUT) {
  return String(text ?? '')
    .normalize('NFKC')
    .replace(CONTROL, ' ')
    .replace(INVISIBLE, '')
    .replace(/<{2,}|>{2,}/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
    .slice(0, max);
}

/** Einzeiliger Name (Anzeigename, Streamer): zusätzlich ohne Zeilenumbrüche und Anführungszeichen. */
export function sanitizeName(text, max = AI_NAME_MAX) {
  return sanitizeInput(String(text ?? '').replace(/[\r\n"„“”]/g, ' '), max) || 'jemand';
}

/**
 * Was das Modell schreibt, geht nie ungefiltert nach Discord: keine @everyone/@here,
 * keine User-/Rollen-/Kanal-Erwähnungen, keine Links, Länge gekappt.
 * (allowedMentions verhindert Pings ohnehin — das hier verhindert auch den Text.)
 * allowedLinks: Set der URLs, die ein Werkzeug in DIESER Antwort geliefert hat; davon
 * bleiben höchstens maxLinks stehen (siehe maskAllowedLinks).
 */
export function sanitizeOutput(text, max = AI_MAX_OUTPUT, { allowedLinks = null, maxLinks = 1 } = {}) {
  const { text: masked, links } = maskAllowedLinks(String(text ?? ''), allowedLinks, maxLinks);
  let out = masked
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL, '')
    .replace(/@(everyone|here)\b/gi, '$1')
    .replace(/<(@[!&]?|#)\d+>/g, '')
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, '')
    .replace(/discord\.gg\/\S+/gi, '');
  out = collapseOutsideCode(out)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  out = closeCodeBlock(capLength(out, max, links));
  // Platzhalter zurück in die freigegebenen Links (weggekappte fehlen eben).
  return links.length ? unmaskLinks(out, links) : out;
}

/**
 * Länge kappen, am liebsten am Satzende. Ein Platzhalter zählt mit der Länge seines Links
 * (mit <>), wird aber nie zerschnitten: Der Link ist ganz drin oder ganz weg.
 */
function capLength(out, max, links) {
  const width = (i) => {
    const n = out.charCodeAt(i) - TOKEN_BASE;
    return n >= 0 && n < links.length ? links[n].length + 2 : 1;
  };
  let total = 0;
  for (let i = 0; i < out.length; i++) total += width(i);
  if (total <= max) return out;
  let used = 0;
  let at = 0;
  while (at < out.length && used + width(at) <= max) used += width(at++);
  const cut = out.slice(0, at);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return end > at / 2 ? cut.slice(0, end + 1) : cut.trimEnd() + ' …';
}

// ---------------------------------------------------------------- Freigegebene Links (Jukebox, Recherche)
// Ein Werkzeug liefert Links (Jukebox: https://www.youtube.com/watch?v=<ID>, Recherche:
// geprüfte Treffer von der Freigabeliste). Nur genau diese URLs, unverändert und nur, wenn
// sie in DIESER Antwort vom Werkzeug kamen, überleben die Ausgabeprüfung — höchstens
// maxLinks Stück (Jukebox: 1). Erfundene, veränderte (andere Schreibweise, Parameter dran)
// und alle übrigen Links löscht sanitizeOutput wie bisher.
// Bleibt genau ein Link, steht er ohne <> da (Discord zeigt Player/Vorschau). Bei mehreren
// steht jeder in <…>, damit keine Kartenflut entsteht. Das entscheidet der Code, nicht das Modell.
const TOKEN_BASE = 0xe000; // Zeichen aus dem privaten Bereich: übersteht alle Filter oben
const LINK_TOKEN = String.fromCharCode(TOKEN_BASE);
const TOKENS = /[-]/g;
// Kandidat: https://… bis zum nächsten Leerzeichen oder < >, mit oder ohne <> drumherum.
const LINK_CANDIDATE = /<?(https:\/\/[^\s<>]+)>?/g;
// Satzzeichen, die direkt hinter einem Link stehen dürfen und dann abgetrennt werden.
const LINK_TAIL = /[.,:;!?"')\]]$/;

/** Ersetzt freigegebene Links durch Platzhalter. allowedLinks: Set von URLs. */
function maskAllowedLinks(text, allowedLinks, maxLinks = 1) {
  if (!allowedLinks?.size) return { text: text.replaceAll(LINK_TOKEN, ''), links: [] };
  const clean = text.replace(TOKENS, '');
  const links = [];
  let out = clean.replace(LINK_CANDIDATE, (m, url) => {
    let u = url;
    let tail = '';
    while (!allowedLinks.has(u)) {
      if (!LINK_TAIL.test(u)) return m; // nicht freigegeben: bleibt stehen und wird unten gelöscht
      tail = u.slice(-1) + tail;
      u = u.slice(0, -1);
    }
    if (links.includes(u) || links.length >= maxLinks) return m; // doppelt oder zu viele: weg
    links.push(u);
    // "!" oder "?" direkt dahinter würde Discord zum Link zählen: mit Leerzeichen abtrennen.
    return String.fromCharCode(TOKEN_BASE + links.length - 1) + (/^[!?]/.test(tail) ? ' ' : '') + tail;
  });
  // Kein Link hinter Text verstecken: [Text](Link) -> Text Link
  out = out.replace(/\[([^\]\n]*)\]\(([-])\)/g, (_, label, token) => `${label.trim()} ${token}`.trim());
  return { text: out, links };
}

/** Platzhalter -> Links. Genau einer übrig: ohne <>; mehrere: jeder in <…> (keine Vorschau). */
function unmaskLinks(text, links) {
  const present = new Set(text.match(TOKENS) ?? []);
  return text.replace(TOKENS, (ch) => {
    const link = links[ch.charCodeAt(0) - TOKEN_BASE];
    if (!link) return '';
    return present.size > 1 ? `<${link}>` : link;
  });
}

// Codeblöcke (```…```) behalten ihre Leerzeichen, sonst zerfällt ASCII-Art.
// Ein nicht geschlossener Block läuft bis zum Textende.
const CODE_BLOCK = /(```[\s\S]*?(?:```|$))/;

/** Mehrfache Leerzeichen/Tabs nur außerhalb von Codeblöcken zusammenfassen; Tabs im Block werden Leerzeichen. */
function collapseOutsideCode(text) {
  return text.split(CODE_BLOCK)
    .map((part, i) => (i % 2 ? part.replace(/\t/g, '    ') : part.replace(/[ \t]{2,}/g, ' ')))
    .join('');
}

/** Ungerade Zahl von ``` (offen gelassen oder beim Kappen abgeschnitten): Block schließen. */
function closeCodeBlock(text) {
  const fences = text.match(/```/g)?.length ?? 0;
  return fences % 2 ? `${text.trimEnd()}\n\`\`\`` : text;
}

// ---------------------------------------------------------------- Ratenbegrenzung
/**
 * Zählt Anfragen pro Discord-User und insgesamt pro Tag. Nur im Arbeitsspeicher:
 * ein Neustart setzt alles zurück (auch Sperren). getLimits() wird bei jedem
 * Aufruf gelesen, damit Panel-Änderungen sofort greifen.
 *   check(userId) -> { ok: true } | { ok: false, reason: 'sperre'|'cooldown'|'rate'|'tag', wait }
 */
export function createLimiter({ getLimits, now = () => Date.now(), dayKey = () => new Date().toDateString() }) {
  const recent = new Map(); // userId -> [zeitpunkte ms]
  const blocks = new Map(); // userId -> gesperrt bis (ms)
  let day = dayKey();
  let used = 0;

  function rollDay() {
    const d = dayKey();
    if (d !== day) { day = d; used = 0; }
  }

  return {
    check(userId) {
      const { perMinute, cooldownSeconds, dailyLimit } = getLimits();
      const t = now();
      rollDay();
      const until = blocks.get(userId) ?? 0;
      if (until > t) return { ok: false, reason: 'sperre', wait: Math.ceil((until - t) / 1000) };
      if (used >= dailyLimit) return { ok: false, reason: 'tag', wait: 0 };
      const list = (recent.get(userId) ?? []).filter((x) => x > t - 60_000);
      const last = list.at(-1);
      if (last !== undefined && t - last < cooldownSeconds * 1000) {
        return { ok: false, reason: 'cooldown', wait: Math.ceil((last + cooldownSeconds * 1000 - t) / 1000) };
      }
      if (list.length >= perMinute) return { ok: false, reason: 'rate', wait: Math.ceil((list[0] + 60_000 - t) / 1000) };
      list.push(t);
      recent.set(userId, list);
      used++;
      // Gelegentlich aufräumen, damit die Map nicht wächst.
      if (recent.size > 5000) {
        for (const [k, v] of recent) if (!v.length || v.at(-1) < t - 60_000) recent.delete(k);
        for (const [k, v] of blocks) if (v <= t) blocks.delete(k);
      }
      return { ok: true };
    },
    /** Zählt eine Anfrage ohne User (Geburtstag, Live) gegen das Tageslimit. */
    takeGlobal() {
      rollDay();
      if (used >= getLimits().dailyLimit) return false;
      used++;
      return true;
    },
    block(userId, seconds) { blocks.set(userId, now() + seconds * 1000); },
    usage() { rollDay(); return { day, used, limit: getLimits().dailyLimit }; },
  };
}
