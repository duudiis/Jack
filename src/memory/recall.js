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

You get one question about the past, and the first results of searching for it. Dig until you can answer it from what was actually said:
- search_transcripts finds the talk itself, by meaning and by words. Try different phrasings, slang and both languages; put a phrase in quotes for exact words; sort by "oldest" for the first time something happened and "newest" for the last; narrow by speaker or dates once you know them.
- read_transcript opens the talk around a line, or a whole call, and says how to read on. Read before and after a promising line: the answer is often a few lines further, and a joke or a denial can turn it around.
- list_sessions finds calls by date, by who was there or by what came up; with a session_id it gives that call's outline.
- search_memory also covers notes, facts, pages and summaries; get_page and timeline tell what is known about a person or topic and how it changed. Notes were written by a model and can be wrong: when one matters, check it in the transcript.
- find_mentions lists every line with a name or word; run_script counts, ranks and compares over everything.
Ask for several things at once whenever they do not depend on each other: it is much faster.

Then answer in a short paragraph: what was said or decided, who said it, and when (dates). Quote the key words exactly as they are in the transcript, each with its line number (#123), so it can be opened. When people contradict each other or it changed over time, say so. If the archive does not contain the answer, say so plainly and say what you did find and where you looked. Never guess or fill gaps. Plain text, no markdown.`;

const MAX_STEPS = 12;

export async function deepRecall(app, question, ctx = {}) {
  const registry = new ToolRegistry({ narrate: false }).add(recallTools(app));
  const t0 = Date.now();
  // what a first search brings up, and the setting the question was asked in, save the first step or two
  const first = await registry.run({ id: 'first', name: 'search_transcripts', input: { query: question, limit: 6, context: 1 } }, ctx).catch(() => null);
  const setting = [
    `Today is ${dateTime(t0)}.`,
    ctx.requesterName ? `Asked by ${ctx.requesterName}: "eu", "me" and "I" in the question mean them.` : null,
    ctx.session ? `In the call right now: ${ctx.session.people().map((p) => p.name).join(', ')} (this call is ${ctx.session.id}).` : null,
    `People in the archive: ${app.memory.people().slice(0, 30).map((p) => p.name).join(', ')}.`,
  ].filter(Boolean).join('\n');
  const conversation = [{ role: 'user', text: `${setting}\n\nQuestion: ${question}${first && !first.isError ? `\n\nA first search of the transcripts for the question as it is gave this (it may or may not matter):\n${first.content.slice(0, 6000)}` : ''}` }];
  let step = 0;
  const res = await runLoop({
    llm: app.llm, role: 'recall', system: SYSTEM, conversation, registry, ctx: { ...ctx, requester: ctx.requester ?? null }, maxIterations: MAX_STEPS,
    // near the end he is told to wrap up, so a long dig ends in an answer and not in silence
    between: () => (++step === MAX_STEPS - 2 ? 'You have one more step for looking things up. After that, answer with what you have.' : step === MAX_STEPS - 1 ? 'No more searching: write the answer now from what you found.' : null),
  });
  log.info(`"${question}" answered in ${res.iterations} step(s), ${Date.now() - t0} ms`);
  return res.text?.trim() || 'I looked but could not find anything about that.';
}
