// Turns finished calls into lasting memory. Runs by itself after the bot window is closed, and can
// be run by hand:  npm run consolidate
//
//   --pending           every finished call not yet consolidated (default)
//   --session <id>      one call
//   --after-pid <pid>   wait for that process to exit first

import fs from 'node:fs';
import path from 'node:path';
import { DATA, cfg } from '../config.js';
import { LLM } from '../llm/index.js';
import { closeStaleSessions, consolidatePending, consolidateSession } from '../memory/consolidate.js';
import { openDatabase } from '../memory/db.js';
import { Memory } from '../memory/store.js';
import { SpeechService } from '../speech.js';
import { logger, sleep } from '../util.js';

const log = logger('job');
const args = process.argv.slice(2);
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);

export const alive = (pid) => {
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
};

export function botRunning() {
  try {
    const pid = fs.readFileSync(path.join(DATA, 'run.lock'), 'utf8').trim();
    return pid && Number(pid) !== process.pid && alive(pid);
  } catch {
    return false;
  }
}

/** The embedding service: the bot's own if it is up, otherwise a small one of our own. */
export async function embedder() {
  const main = new SpeechService();
  if (await main.isReady('embed')) return { speech: main, stop: async () => {} };
  const own = new SpeechService({ port: cfg.speech.port + 1, only: 'embed' });
  await own.start();
  await own.ready(['embed'], 180000);
  return { speech: own, stop: () => own.stop() };
}

async function main() {
  const waitFor = arg('--after-pid');
  for (let i = 0; waitFor && alive(waitFor) && i < 60; i++) await sleep(500);

  const db = openDatabase();
  const llm = new LLM();
  let emb = null;
  try {
    emb = await embedder();
  } catch (e) {
    log.warn('no embedding service; search vectors will be filled in on the next start:', e.message);
  }
  const memory = new Memory(db, emb?.speech || null);
  if (!botRunning()) closeStaleSessions(memory);
  const ctx = { memory, llm };
  const one = arg('--session');
  const reports = one ? [await consolidateSession(ctx, one)] : await consolidatePending(ctx);
  await memory.embedPending(5000);
  log.info(`done: ${reports.length} call(s) consolidated. Memory now: ${JSON.stringify(memory.stats())}`);
  await emb?.stop();
  db.close();
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  main().catch((e) => {
    log.error('consolidation job failed:', e);
    process.exit(1);
  });
}
