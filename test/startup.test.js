// npm test — Starttest: index.js läuft als echter Prozess durch den gesamten
// Top-Level-Code, ohne Discord-, Twitch- oder Anthropic-Verbindung.
//
// Hintergrund: Ein TDZ-Fehler (liveEnabled vor der Deklaration benutzt) hat den
// Bot beim Start abstürzen lassen, ohne dass ein Unit-Test anschlug — keiner hat
// index.js selbst geladen. Dieser Test tut genau das.
//
// Erfolg = "[http] Endpoint lauscht auf Port" in stdout. Der listen()-Callback läuft
// erst, nachdem der synchrone Top-Level-Code komplett durch ist; ein Referenz-,
// Typ- oder Syntaxfehler dort würde den Prozess vorher beenden.
//
// Der Discord-Login mit Fake-Token scheitert erwartbar (asynchron, nach dem listen)
// und beendet den Prozess mit exit(1) — das ist hier kein Fehler. Deshalb lässt sich
// auch "[ki] verfügbar" nicht prüfen: die Zeile kommt erst im clientReady-Handler.
// Dass der KI-Zweig (aiAvailable + liveEnabled) im Fall "alles an" wirklich
// ausgewertet wird, folgt daraus, dass ANTHROPIC_API_KEY und alle TWITCH_*-Werte
// gesetzt sind: createAi({...}) samt getStream-Ausdruck läuft dann zwingend vor
// dem listen. Die Gegenprobe (TDZ-Bug wieder eingebaut -> nur dieser Fall rot)
// ist im Pull Request "Starttest + CI" dokumentiert.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TIMEOUT_MS = 15_000;
const READY = '[http] Endpoint lauscht auf Port';
const FATAL = /ReferenceError|TypeError|SyntaxError|Cannot find module/;

/** Freier TCP-Port: kurz auf Port 0 lauschen, Nummer merken, wieder schließen. */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Startet index.js mit genau dieser Env (plus PATH) und wartet, bis alle
 * `expect`-Zeilen in stdout stehen. Wirft mit vollständigem stdout/stderr, wenn
 * der Prozess vorher endet, stderr einen harten JS-Fehler zeigt oder die Zeit
 * abläuft.
 */
async function startBot(extraEnv, expect, files = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'fetchbot-start-'));
  for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
  const [httpPort, adminPort] = [await freePort(), await freePort()];
  const env = {
    PATH: process.env.PATH,
    // Windows: ohne SystemRoot scheitern dort u. a. DNS und Krypto in Node.
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
    COMMANDS_FILE: join(dir, 'commands.json'),
    SETTINGS_FILE: join(dir, 'settings.json'),
    BIRTHDAYS_FILE: join(dir, 'birthdays.json'),
    HTTP_PORT: String(httpPort),
    ADMIN_PORT: String(adminPort),
    ...extraEnv,
  };

  const child = spawn(process.execPath, ['index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
  child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
  const report = (why) => `${why}\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`;

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(report(`Timeout nach ${TIMEOUT_MS} ms`))), TIMEOUT_MS);
      const finish = (fn) => { clearTimeout(timer); child.stdout.off('data', check); child.off('exit', onExit); fn(); };
      const check = () => {
        if (FATAL.test(stderr)) return finish(() => reject(new Error(report('Harter JS-Fehler in stderr'))));
        if (expect.every((line) => stdout.includes(line))) finish(resolve);
      };
      const onExit = (code, signal) => {
        check(); // letzte Ausgabe noch auswerten
        finish(() => reject(new Error(report(`Prozess vorzeitig beendet (code ${code}, signal ${signal})`))));
      };
      child.stdout.on('data', check);
      child.stderr.on('data', check);
      child.on('exit', onExit);
      child.on('error', (err) => finish(() => reject(err)));
    });
    return { stdout, stderr };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGTERM');
      await exited;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

test('Start minimal: nur DISCORD_BOT_TOKEN', { timeout: TIMEOUT_MS + 5_000 }, async () => {
  const { stdout } = await startBot({ DISCORD_BOT_TOKEN: 'fake' }, [READY]);
  assert.match(stdout, /\[admin\] deaktiviert/);
});

test('Start mit allem: Twitch, Panel, Brücke, KI, Geburtstagskanal', { timeout: TIMEOUT_MS + 5_000 }, async () => {
  const { stderr } = await startBot({
    DISCORD_BOT_TOKEN: 'fake',
    TWITCH_CLIENT_ID: 'fake-client-id',
    TWITCH_CLIENT_SECRET: 'fake-client-secret',
    TWITCH_LOGIN: 'fakestreamer',
    TWITCH_REDIRECT_URI: 'http://localhost/twitch/callback',
    ADMIN_PASSWORD: 'fake-admin-password',
    ANTHROPIC_API_KEY: 'sk-ant-fake',
    YOUTUBE_API_KEY: 'yt-fake',
    BIRTHDAY_CHANNEL_ID: '123456789012345678',
  }, [READY, '[admin] Panel lauscht auf Port']);
  // Gültige Redirect-URI -> Brücke verfügbar; keine Beschwerde darüber.
  assert.doesNotMatch(stderr, /TWITCH_REDIRECT_URI ist keine gültige URL/);
});

test('Setup-Modus: ohne Bot-Token, mit Panel-Passwort läuft nur das Panel', { timeout: TIMEOUT_MS + 5_000 }, async () => {
  const { stdout } = await startBot({ ADMIN_PASSWORD: 'fake-admin-password' }, [READY, '[admin] Panel lauscht auf Port', '[setup] Kein Bot-Token']);
  assert.match(stdout, /\[zugang\] gesetzt: nichts/);
});

test('Ohne Bot-Token und ohne Panel: klarer Abbruch', { timeout: TIMEOUT_MS + 5_000 }, async () => {
  await assert.rejects(startBot({}, [READY]), (err) => /vorzeitig beendet \(code 1/.test(err.message) && /DISCORD_BOT_TOKEN fehlt/.test(err.message));
});

test('Bot-Token aus dem Panel (secrets.json); ein .env-Wert gewinnt', { timeout: TIMEOUT_MS + 5_000 }, async () => {
  const files = { 'secrets.json': JSON.stringify({ DISCORD_BOT_TOKEN: 'panel-fake-token', ANTHROPIC_API_KEY: 'sk-ant-panel' }) };
  const { stdout } = await startBot({ ANTHROPIC_API_KEY: 'sk-ant-env' }, [READY, '[zugang] gesetzt:'], files);
  assert.match(stdout, /DISCORD_BOT_TOKEN \(Panel\)/);
  assert.match(stdout, /ANTHROPIC_API_KEY \(\.env\)/);
  assert.doesNotMatch(stdout, /\[setup\]/);
  // Werte selbst tauchen nie im Log auf.
  assert.doesNotMatch(stdout, /panel-fake-token|sk-ant-/);
});
