// Entry point. Starts the speech service, connects to Discord, joins the call, and on exit leaves
// cleanly and hands the heavy "what did I learn" work to a process that outlives this window.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA, ROOT, cfg } from './config.js';
import { startBot } from './discord/bot.js';
import { LLM } from './llm/index.js';
import { closeStaleSessions, consolidatePending } from './memory/consolidate.js';
import { openDatabase } from './memory/db.js';
import { Memory } from './memory/store.js';
import { Settings } from './settings.js';
import { SpeechService } from './speech.js';
import { adminTools } from './tools/admin.js';
import { discordTools } from './tools/discord.js';
import { memoryTools } from './tools/memory.js';
import { ToolRegistry } from './tools/registry.js';
import { speechTools } from './tools/speech.js';
import { Timers, timerTools } from './tools/timers.js';
import { webTools } from './tools/web.js';
import { Nifty } from './nifty.js';
import { musicTools } from './tools/music.js';
import { personaTools } from './tools/persona.js';
import { steamTools } from './tools/steam.js';
import { WebBrowser } from './browser.js';
import { Kith } from './kith.js';
import { kithTools } from './tools/kith.js';
import { soundTools } from './tools/sounds.js';
import { Triggers } from './triggers.js';
import { triggerTools } from './tools/triggers.js';
import { fileTools } from './tools/files.js';
import { Integrations } from './integrations.js';
import { GoogleHome } from './googlehome.js';
import { Homes } from './home.js';
import { homeTools } from './tools/home.js';
import { UserFiles } from './userfiles.js';
import { browserTools } from './tools/browser.js';
import { Acks } from './brain/acks.js';
import { watchLinks } from './links.js';
import { logger, serialQueue, sleep } from './util.js';

const log = logger('main');
const LOCK = path.join(DATA, 'run.lock');

function checkSetup() {
  const missing = [];
  if (!process.env.DISCORD_TOKEN) missing.push('DISCORD_TOKEN (your bot token from the Discord developer portal)');
  const providers = new Set(Object.values(cfg.llm.roles).map((r) => r.provider));
  if (providers.has('anthropic') && !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) missing.push('ANTHROPIC_API_KEY (from console.anthropic.com)');
  if (providers.has('openai') && !process.env.OPENAI_API_KEY) missing.push('OPENAI_API_KEY (from platform.openai.com)');
  if (!missing.length) return;
  console.error(`\nNot ready to start. Add these to ${path.join(ROOT, '.env')} (copy .env.example to .env first):\n${missing.map((m) => `  - ${m}`).join('\n')}\n\nSetup steps are in README.md.\n`);
  process.exit(2);
}

async function deliverTimer(app, t) {
  if (app.session?.onTimer(t)) return;
  // nobody is in a call: say it in text instead
  const text = `⏰ ${t.target ? `<@${t.target}> ` : ''}${t.label}${t.why ? ` (you ${t.why})` : ''}${t.late ? ' (this was due while I was offline)' : ''}`;
  const channel = t.channel_id ? await app.client.channels.fetch(t.channel_id).catch(() => null) : null;
  if (channel?.isTextBased?.()) return void (await app.sendText(channel, text, { mentionUsers: t.target ? [t.target] : [] }));
  const user = await app.client.users.fetch(t.target || t.created_by).catch(() => null);
  if (user) await user.send(text.replace(/<@\d+> /, ''));
}

async function main() {
  checkSetup();
  // Two copies logged in as the same bot fight over the voice connection: never start a second one.
  const other = Number(fs.existsSync(LOCK) ? fs.readFileSync(LOCK, 'utf8') : 0);
  if (other && other !== process.pid) {
    let alive = true;
    try {
      process.kill(other, 0); // only asks whether that process exists
    } catch (e) {
      alive = e.code === 'EPERM';
    }
    if (alive) {
      console.error(`\n${cfg.name} is already running (process ${other}). Close that one first.\n`);
      process.exit(3);
    }
  }
  fs.writeFileSync(LOCK, String(process.pid));

  const db = openDatabase();
  const speech = new SpeechService();
  const memory = new Memory(db, speech);
  const settings = new Settings(db);
  const llm = new LLM();
  const app = { db, memory, speech, settings, llm, ownerId: cfg.ownerId || '', session: null, shuttingDown: false };
  app.timers = new Timers(db, (t) => deliverTimer(app, t));
  app.acks = new Acks({ speech, settings }); // the "I heard you" sounds
  app.nifty = new Nifty();
  app.registry = new ToolRegistry().add(webTools(app), discordTools(app), timerTools(app), speechTools(app), memoryTools(app), adminTools(app), personaTools(app), steamTools(app), musicTools(app));
  watchLinks(memory); // links posted in chat get their page title in the background
  app.userFiles = new UserFiles(db);
  app.kith = new Kith();
  app.registry.add(kithTools(app));
  if (cfg.sounds?.enabled !== false) app.registry.add(soundTools(app));
  app.triggers = new Triggers(db); // phrases that set something off when said in a call
  app.registry.add(triggerTools(app));
  app.registry.add(fileTools(app));
  // accounts people connect themselves, with a sign-in of their own
  app.integrations = new Integrations(db).add(new GoogleHome());
  app.homes = new Homes(db, app.integrations);
  app.integrations.onChange = ({ type, userId, name, service }) => {
    app.homes.forget(userId);
    if (type === 'disconnected') app.homes.revokeAll(userId); // what they had shared ends with it
    else app.session?.addLine({ kind: 'event', text: `${name} just connected their ${service.name} to you. It works from now on.` });
  };
  app.registry.add(homeTools(app));
  if (cfg.browser.enabled) {
    app.browser = new WebBrowser(); // Chrome itself only starts the first time he uses it
    app.registry.add(browserTools(app));
  }

  if (cfg.tools?.lookup) app.registry.hide({ ...cfg.tools.hidden, ...(app.homes.service.ready ? {} : { 'Google Home (not set up on this bot yet)': ['home_devices', 'home_control'] }) }); // rarely used tools are looked up on demand
  log.info(`${cfg.name} starting: ${app.registry.defs().length} tools (${app.registry.defs().filter((t) => t.defer).length} of them looked up on demand), memory has ${JSON.stringify(memory.stats())}`);
  closeStaleSessions(memory);

  // consolidation runs one session at a time, in the background, never blocking the call
  const background = serialQueue();
  const consolidate = () =>
    background(async () => {
      if (app.shuttingDown) return;
      await consolidatePending({ memory, llm }, { exclude: app.session?.id });
      await memory.embedPending(2000);
      app.session?.speaker.refreshLexicon();
    }).catch((e) => log.error('background consolidation failed:', e));
  app.afterSession = () => consolidate();

  await speech.start();
  const client = await startBot(app);

  let closing = false;
  const shutdown = async (why) => {
    if (closing) return;
    closing = true;
    app.shuttingDown = true;
    log.info(`closing (${why}): leaving the call and saving`);
    const hadSession = Boolean(app.session);
    try {
      app.session?.stop('shutting down');
    } catch (e) {
      log.error('while leaving:', e);
    }
    app.session = null;
    app.timers.stop();
    // Windows gives a closing console window only a few seconds, so the summarising, fact
    // extraction and page writing happen in a detached process that carries on after we exit.
    if (hadSession || memory.pendingSessions().length) {
      try {
        spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'src', 'jobs', 'consolidate.js'), '--pending', '--after-pid', String(process.pid)], { cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true }).unref();
        log.info('handed what was learned to the background consolidator (see data/logs)');
      } catch (e) {
        log.warn('could not start the background consolidator; it will run on next start:', e.message);
      }
    }
    await sleep(400); // let the "left voice" message reach Discord
    await Promise.race([client.destroy(), sleep(1500)]).catch(() => {});
    await Promise.race([Promise.all([speech.stop(), app.browser?.close('closed with Jack')]), sleep(1500)]).catch(() => {});
    try {
      db.close();
    } catch {
      /* already closed */
    }
    fs.rmSync(LOCK, { force: true });
    process.exit(0);
  };
  // SIGHUP is what Node receives when the terminal window is closed with the X
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(sig, () => shutdown(sig));
  app.shutdown = shutdown;

  log.info('loading speech models (first start downloads them; later starts take a few seconds)');
  await speech.ready(['embed', 'tts', 'stt']);
  log.info(`speech ready. Voice: ${settings.get('voice')}. Models: brain ${llm.describe('brain')}, gate ${llm.describe('gate')}`);
  app.timers.start();
  await app.autojoin();
  consolidate();
}

process.on('unhandledRejection', (e) => log.error('unhandled rejection:', e));
process.on('uncaughtException', (e) => log.error('uncaught exception:', e));

main().catch((e) => {
  log.error('could not start:', e);
  fs.rmSync(LOCK, { force: true });
  process.exit(1);
});
