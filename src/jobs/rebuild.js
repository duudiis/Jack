// Rebuilds all derived memory (segments, summaries, facts, pages, slang, search index) from the
// raw archive. The archive itself is never touched. Run with the bot closed:  npm run rebuild
//
// Facts stored on purpose with "remember" or "correct" are kept.

import { LLM } from '../llm/index.js';
import { closeStaleSessions, consolidateSession, rebuildCoreIndex, rollups } from '../memory/consolidate.js';
import { openDatabase } from '../memory/db.js';
import { Memory } from '../memory/store.js';
import { logger, weekKey } from '../util.js';
import { botRunning, embedder } from './consolidate.js';

const log = logger('rebuild');

async function main() {
  if (botRunning()) {
    console.error('The bot is running. Close it first, then run the rebuild.');
    process.exit(2);
  }
  const db = openDatabase();
  const llm = new LLM();
  const emb = await embedder();
  const memory = new Memory(db, emb.speech);
  const ctx = { memory, llm };
  closeStaleSessions(memory);
  log.info(`rebuilding from ${memory.stats().lines} archived lines`);
  memory.wipeDerived();
  const sessions = db.all('SELECT id, started_at FROM sessions ORDER BY started_at');
  let lastWeek = null;
  for (const [i, s] of sessions.entries()) {
    log.info(`call ${i + 1}/${sessions.length}: ${s.id}`);
    try {
      await consolidateSession(ctx, s.id, { withRollups: false });
    } catch (e) {
      log.error(`skipped ${s.id}: ${llm.explain('consolidator', e)}`);
    }
    // roll up each week once, when the next call belongs to a later one
    const wk = weekKey(s.started_at);
    const next = sessions[i + 1];
    if (!next || weekKey(next.started_at) !== wk) {
      await rollups(ctx, s.started_at).catch((e) => log.warn('roll-up failed:', e.message));
      lastWeek = wk;
    }
  }
  rebuildCoreIndex(memory);
  await memory.embedPending(100000);
  log.info(`rebuilt${lastWeek ? ` through ${lastWeek}` : ''}: ${JSON.stringify(memory.stats())}`);
  await emb.stop();
  db.close();
}

main().catch((e) => {
  log.error('rebuild failed:', e);
  process.exit(1);
});
