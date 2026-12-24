// The deep-recall agent: a separate model loop with its own context that digs through memory in
// several steps and comes back with an answer and its sources. The main conversation only sees
// the answer, not the digging.

import { runLoop } from '../brain/loop.js';
import { cfg } from '../config.js';
import { ToolRegistry } from '../tools/registry.js';
import { recallTools } from '../tools/memory.js';
import { dateTime, logger } from '../util.js';

const log = logger('recall');

const SYSTEM = `You are the memory researcher for ${cfg.name}, an AI who is part of a group of friends on Discord. ${cfg.name} keeps a full archive of their voice calls and text chats (in Brazilian Portuguese and English, transcribed by speech recognition, so expect small errors and misspelled names).

You get one question about the past. Find the answer using the tools:
- search_memory first, with a few different phrasings and both languages if the first try is thin.
- read_transcript around promising hits to see what was actually said, by whom, and when.
- get_page and timeline for what is known about a person or topic and how it changed.
- list_sessions to find a call by date or by who was there.
- run_script for anything to count, rank or compare: one script goes through every line.

Then answer in a short paragraph: what was said or decided, who said it, and when (dates). Quote the key words where it helps. If the archive does not contain the answer, say so plainly and say what you did find. Never guess or fill gaps. Plain text, no markdown.`;

export async function deepRecall(app, question, ctx = {}) {
  const registry = new ToolRegistry({ narrate: false }).add(recallTools(app));
  const conversation = [{ role: 'user', text: `Today is ${dateTime(Date.now())}.\nQuestion: ${question}` }];
  const t0 = Date.now();
  const res = await runLoop({ llm: app.llm, role: 'recall', system: SYSTEM, conversation, registry, ctx: { ...ctx, requester: ctx.requester ?? null }, maxIterations: 7 });
  log.info(`"${question}" answered in ${res.iterations} step(s), ${Date.now() - t0} ms`);
  return res.text?.trim() || 'I looked but could not find anything about that.';
}
