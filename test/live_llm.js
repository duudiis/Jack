// Live check of the model roles against the real API (costs a few cents):  node test/live_llm.js
//
// 1. gate: one JSON decision per sample line
// 2. brain: a streamed reply that has to call a tool, then answer
// 3. cache warm-up request

process.env.BOT_QUIET = '1';
const { LLM } = await import('../src/llm/index.js');
const { cfg } = await import('../src/config.js');
const { gateSystem, gateUser, parseGate, systemPrompt } = await import('../src/brain/prompts.js');
const { runLoop } = await import('../src/brain/loop.js');
const { ToolRegistry, input, S } = await import('../src/tools/registry.js');
const { SentenceSplitter } = await import('../src/brain/speaker.js');

const llm = new LLM();
const N = cfg.name;
console.log(`gate = ${llm.describe('gate')}, brain = ${llm.describe('brain')}\n`);

const state = { chattiness: 0.5, sinceBotSpoke: null, lastWasUnprompted: false, people: ['Rafa', 'Pedro'] };
const cases = [
  ['respond', [`[21:04:10] Rafa: ô ${N}, que horas são?`]],
  ['quiet', ['[21:04:10] Rafa: ele tá atrás da caixa, cuidado', '[21:04:12] Pedro: vi, vi, peguei']],
  ['chime', ['[21:04:10] Rafa: mano, quem ganhou a copa de 2002 mesmo?', '[21:04:14] Pedro: sei lá, não lembro', '[21:04:17] Rafa: alguém sabe?']],
  ['quiet/feedback', [`[21:04:00] ${N} (you): Na verdade foi em 1998.`, '[21:04:05] Pedro: cara, cala a boca, ninguém perguntou']],
  ['respond', [`[21:04:00] Rafa: ${N}, bota um timer de dez minutos`, `[21:04:04] ${N} (you): Feito, dez minutos.`, '[21:04:08] Rafa: na real faz quinze']],
];
console.log('gate');
for (const [want, lines] of cases) {
  const t0 = Date.now();
  try {
    const d = parseGate(await llm.text('gate', { system: gateSystem({}), user: gateUser({ lines, state }) }));
    console.log(`  ${String(Date.now() - t0).padStart(5)} ms  want ${want.padEnd(15)} got ${d.decision}/${d.kind} ${d.confidence}  "${d.reason}"`);
  } catch (e) {
    console.log(`  FAILED: ${llm.explain('gate', e)}`);
    process.exit(1);
  }
}

console.log('\nbrain (streamed, with a tool)');
const registry = new ToolRegistry().add({
  name: 'set_timer',
  description: 'Set a timer. Use "seconds" for durations.',
  schema: input({ label: S('what it is for'), seconds: { type: 'number', description: 'fire after this many seconds' } }, ['label', 'seconds']),
  run: async ({ label, seconds }) => `Timer 1 set: "${label}" in ${Math.round(seconds / 60)}m.`,
});
const conversation = [
  { role: 'user', text: `# Session\nIt is Saturday, 2026-11-21 21:00. You are in the voice channel "Geral".\n\n# People here\n- Rafa (id 1) [owner]\n- Pedro (id 2)\n\nThe live transcript follows.` },
  { role: 'user', text: `[21:04:02] Pedro: mano que jogo bizarro\n[21:04:10] Rafa: ô ${N}, bota um timer de dez minutos pra pizza\n[turn] Rafa said your name. They are talking to you.` },
];
const splitter = new SentenceSplitter();
const sentences = [];
let first = 0;
const t0 = Date.now();
try {
  const res = await runLoop({
    llm, system: systemPrompt({}), conversation, registry, ctx: { requester: '1', requesterName: 'Rafa', ownerId: '1' },
    onText: (d) => {
      if (!first) first = Date.now() - t0;
      sentences.push(...splitter.feed(d));
    },
    onTools: (calls) => console.log(`  ${String(Date.now() - t0).padStart(5)} ms  tool call: ${calls.map((c) => `${c.name}(${JSON.stringify(c.input)})`).join(', ')}`),
  });
  sentences.push(...splitter.flush());
  console.log(`  ${String(Date.now() - t0).padStart(5)} ms  done in ${res.iterations} step(s); first text at ${first} ms`);
  console.log(`  spoken sentences: ${JSON.stringify(sentences)}`);
  console.log(`  usage: ${JSON.stringify(res.usage)}`);
} catch (e) {
  console.log(`  FAILED: ${llm.explain('brain', e)}`);
  console.error(e);
  process.exit(1);
}

console.log('\nsecond turn on the same conversation (checks history replay and caching)');
conversation.push({ role: 'user', text: `[21:05:30] Pedro: ${N}, you think Rafa is gonna burn the pizza again?\n[turn] Pedro said your name. They are talking to you.` });
const t1 = Date.now();
const res2 = await runLoop({ llm, system: systemPrompt({}), conversation, registry, ctx: { requester: '2', requesterName: 'Pedro', ownerId: '1' } });
console.log(`  ${String(Date.now() - t1).padStart(5)} ms  "${res2.text.trim()}"`);
console.log(`  usage: ${JSON.stringify(res2.usage)}`);

console.log('\nchime-in turn where passing is right');
conversation.push({ role: 'user', text: `[21:06:00] Rafa: ele tá na direita, na direita\n[21:06:02] Pedro: peguei\n[turn] Nobody addressed you, but there may be an opening (none: game callouts). Speak only if you add something; otherwise <pass>.` });
const res3 = await runLoop({ llm, system: systemPrompt({}), conversation, registry, ctx: {} });
console.log(`  reply: ${JSON.stringify(res3.text.trim())}`);

console.log('\ncache warm-up');
console.log(`  ${(await llm.warm('brain', { system: systemPrompt({}), conversation, tools: registry.defs() })) ? 'accepted' : 'not accepted (the bot carries on without it)'}`);
