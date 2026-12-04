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

export const DEFAULT_AI_MODEL = 'claude-haiku-5-5';

// max_tokens großzügig: adaptives Denken zählt mit hinein. Die Länge der Antwort
// steuert der Prompt, gekappt wird in sanitizeOutput.
// effort: Chat und Geburtstag denken mittel (Persona-Eigenheiten sauber auseinanderhalten,
// echte Unterhaltung). Live bleibt low: n8n wartet nur 4 s auf /notify.
const CHAT = { maxTokens: 2048, timeout: 20_000, maxRetries: 1, effort: 'medium' };
const BIRTHDAY = { maxTokens: 2048, timeout: 30_000, maxRetries: 2, effort: 'medium' };
const LIVE = { maxTokens: 512, timeout: 4_000, maxRetries: 0, effort: 'low' }; // n8n wartet auf /notify

/** Anführungszeichen, die das Modell manchmal um einen Einzeiler setzt, entfernen. */
function stripQuotes(s) {
  return s.replace(/^\s*["„“'»«]+|["“”'»«]+\s*$/g, '').trim();
}

/**
 * client:     Anthropic-Client (oder Fake in Tests) mit messages.create(params, options).
 * getConfig:  () => { name, persona, replies, perMinute, cooldownSeconds, dailyLimit }
 * wordList:   { matches(text) } aus ai-guard.createWordList
 */
export function createAi({
  client, model = DEFAULT_AI_MODEL, getConfig, wordList, log = console.log, logError = console.error,
  now, dayKey,
}) {
  const limiter = createLimiter({ getLimits: () => getConfig(), now, dayKey });
  let lastError = null;

  const flag = (kind, f) => log(`[ki] ${kind}: ${f}`);

  /** Ein Aufruf ans Modell. Gibt den Text zurück oder { failed: 'refusal'|'abgeschnitten'|'leer'|'fehler' }. */
  async function ask({ system, user }, { maxTokens, timeout, maxRetries, effort = 'low' }) {
    try {
      const response = await client.messages.create({
        model,
        max_tokens: maxTokens,
        system,
        messages: [{ role: 'user', content: user }],
        output_config: { effort },
      }, { timeout, maxRetries });
      if (response.stop_reason === 'refusal') return { failed: 'refusal' };
      if (response.stop_reason === 'max_tokens') return { failed: 'abgeschnitten' };
      const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
      lastError = null;
      return text ? { text } : { failed: 'leer' };
    } catch (err) {
      // Nur Typ + Status loggen, keine Inhalte.
      lastError = `${err?.constructor?.name ?? 'Fehler'}${err?.status ? ' ' + err.status : ''}: ${err?.message ?? err}`;
      logError(`[ki] API-Fehler — ${lastError}`);
      return { failed: 'fehler' };
    }
  }

  /** Gemeinsame Ausgabe-Prüfung: Hass, Leak, säubern. Gibt Text oder { failed } zurück. */
  function checkOutput(text, secrets, max) {
    if (wordList?.matches(text)) return { failed: 'hass_in_antwort' };
    if (checkLeak(text, secrets)) return { failed: 'leak_gefiltert' };
    const clean = sanitizeOutput(text, max);
    return clean ? { text: clean } : { failed: 'leer' };
  }

  /**
   * Antwort auf eine Erwähnung. Rückgabe { text, flag }:
   *   text = null heißt "nichts posten" (Limit/Sperre) — der Aufrufer kann z.B. ⏳ reagieren.
   * bypassUserLimit: nur fürs Panel ("Testen") — zählt trotzdem aufs Tageslimit.
   */
  async function reply({ userId, authorName, text, repliedBotText = null, bypassUserLimit = false }) {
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

    const prompt = buildChatPrompt({
      name: cfg.name, persona: cfg.persona, authorName,
      text: raw.trim() || '(Die Person hat dich nur erwähnt, ohne etwas zu schreiben.)',
      repliedBotText,
    });
    const answer = await ask(prompt, CHAT);
    if (answer.failed) {
      return done(answer.failed, canned(answer.failed === 'refusal' ? 'hate' : 'error'));
    }
    const checked = checkOutput(answer.text, prompt.secrets);
    if (checked.failed) {
      return done(checked.failed, canned(checked.failed === 'leak_gefiltert' ? 'theft' : checked.failed === 'hass_in_antwort' ? 'hate' : 'error'));
    }
    return done('ok', checked.text);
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
    status: () => ({ model, usage: limiter.usage(), lastError }),
  };
}
