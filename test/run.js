// Fast checks that need no Discord, no API key and no speech models:  npm test
//
// Covers sentence splitting, the memory store, tool permissions, timers and the full
// consolidation pipeline (with a scripted stand-in model).

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.BOT_QUIET = '1';

const { SentenceSplitter, plain } = await import('../src/brain/speaker.js');
const { openDatabase, ftsQuery } = await import('../src/memory/db.js');
const { runScript } = await import('../src/scripts/run.js');
const { Memory } = await import('../src/memory/store.js');
const { ToolRegistry, validate, input, S } = await import('../src/tools/registry.js');
const { parseWhen, Timers, timerTools } = await import('../src/tools/timers.js');
const { htmlToText } = await import('../src/tools/web.js');
const { LLM } = await import('../src/llm/index.js');
const { cfg, nameRegex } = await import('../src/config.js');
const { consolidateSession, rebuildCoreIndex } = await import('../src/memory/consolidate.js');
const { Settings } = await import('../src/settings.js');
const { speechTools } = await import('../src/tools/speech.js');
const { memoryTools } = await import('../src/tools/memory.js');
const { AnthropicProvider } = await import('../src/llm/anthropic.js');
const { OpenAIProvider } = await import('../src/llm/openai.js');

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok   ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`  FAIL ${name}\n       ${String(e.stack || e).split('\n').slice(0, 4).join('\n       ')}`);
  }
}

const split = (text, chunk = 3) => {
  const s = new SentenceSplitter();
  const out = [];
  for (let i = 0; i < text.length; i += chunk) out.push(...s.feed(text.slice(i, i + chunk)));
  return [...out, ...s.flush()];
};

console.log('sentences');
await test('splits a stream into sentences', () => {
  assert.deepEqual(split('Calma aí. Deixa eu ver isso direito! Pronto, achei.'), ['Calma aí.', 'Deixa eu ver isso direito!', 'Pronto, achei.']);
});
await test('never splits inside a language tag or a decimal', () => {
  assert.deepEqual(split('Vamos <en>lock in. Right now</en> galera. Custa 3.5 reais mesmo.'), ['Vamos <en>lock in. Right now</en> galera.', 'Custa 3.5 reais mesmo.']);
});
await test('<pass> means say nothing', () => {
  assert.deepEqual(split('<pass>'), []);
  assert.deepEqual(split('<pass>\n'), []);
  assert.deepEqual(split('  <PASS> nothing to add'), []);
});
await test('a reply that merely starts with "<" still speaks', () => {
  assert.deepEqual(split('<en>Nice</en> jogada, mano.'), ['<en>Nice</en> jogada, mano.']);
});
await test('plain() strips pronunciation tags', () => {
  assert.equal(plain('vamos <en>lock in</en> hoje'), 'vamos lock in hoje');
});
await test('name is matched as a whole word, with aliases', () => {
  const re = nameRegex();
  assert.ok(re.test(`ô ${cfg.name}, que horas são?`));
  assert.ok(re.test(`${cfg.name.toUpperCase()}!`));
  assert.ok(!re.test(`o ${cfg.name}son chegou`));
});

console.log('hearing');
const { Endpointer } = await import('../src/discord/voice.js');
const { Session } = await import('../src/brain/session.js');
const { parseGate } = await import('../src/brain/prompts.js');
const speakFrames = (ep, user, from, ms) => {
  for (let t = from; t < from + ms; t += 20) ep.frame(user, Buffer.alloc(640), true, t);
  return from + ms;
};
await test('an utterance is offered at the first short pause and closed after a long silence', () => {
  const events = [];
  const ep = new Endpointer((name, p) => events.push([name, p.id ?? p.voicedMs]));
  let t = speakFrames(ep, 'u1', 1000, 600); // 600 ms of speech
  ep.tick(t + 100);
  assert.equal(events.filter((e) => e[0] === 'pause').length, 0); // too soon
  ep.tick(t + cfg.behavior.pauseMs + 10);
  assert.deepEqual(events.filter((e) => e[0] !== 'talking'), [['pause', 1]]);
  ep.tick(t + cfg.behavior.silenceMs + 10);
  assert.deepEqual(events.filter((e) => e[0] !== 'talking'), [['pause', 1], ['end', 1]]);
  assert.equal(ep.commit('u1', 1), false); // already closed
});
await test('carrying on talking withdraws the offer; the next pause offers the whole thing', () => {
  const events = [];
  const pauses = [];
  const ep = new Endpointer((name, p) => (name === 'pause' ? pauses.push(p) : name !== 'talking' && events.push([name, p.id])));
  let t = speakFrames(ep, 'u1', 1000, 500);
  ep.tick(t + 300);
  t = speakFrames(ep, 'u1', t + 400, 700); // resumes after a 400 ms breath
  assert.deepEqual(events, [['resumed', 1]]);
  ep.tick(t + 300);
  assert.equal(pauses.length, 2);
  assert.ok(pauses[1].pcm.length > pauses[0].pcm.length); // includes the first part too
  assert.equal(pauses[1].voicedMs, 1200);
  assert.equal(ep.commit('u1', 1), false); // the withdrawn one cannot be claimed
  assert.equal(ep.commit('u1', 2), true);
  ep.tick(t + 5000);
  assert.deepEqual(events, [['resumed', 1]]); // committed: nothing left to end
});
await test('a cough is ignored', () => {
  const events = [];
  const ep = new Endpointer((name) => name !== 'talking' && events.push(name));
  const t = speakFrames(ep, 'u1', 1000, 100);
  ep.tick(t + 400);
  ep.tick(t + 2000);
  assert.deepEqual(events, []);
});
await test('a long speech is cut into pieces: only the rest is transcribed, with its own clock', () => {
  const grown = [];
  const seen = [];
  const ep = new Endpointer((name, p) => (name === 'growing' ? grown.push(p) : name !== 'talking' && seen.push(name)));
  let t = 1000;
  for (; t < 5000; t += 20) (ep.frame('u1', Buffer.alloc(640), true, t), ep.tick(t));
  assert.equal(grown.length, 2); // at 2.5 s and a second later
  assert.equal(grown[0].wallAt(1000), 2000);
  const got = ep.cut('u1', grown[1].part, 2000);
  assert.deepEqual(got, { endedAt: 3000, voicedMs: 2000 });
  assert.equal(ep.cut('u1', grown[1].part, 2000), null, 'the same audio is not taken twice');
  assert.equal(ep.state('u1').startedAt, 3000);
  assert.equal(ep.state('u1').bytes / 32, 2000);
  const id = ep.state('u1').part;
  ep.cut('u1', id, 1960); // almost everything: what is left is too short to be a line
  ep.tick(t + cfg.behavior.silenceMs + 10);
  assert.deepEqual(seen, ['dropped']);
});
await test('interruptions land where they were said, and he answers the whole of a long sentence', async () => {
  const lines = [];
  const decided = [];
  const io = { cut: () => ({ endedAt: 1, voicedMs: 1000 }), commit: () => true };
  const s = Object.assign(Object.create(Session.prototype), {
    active: true, io, live: new Map(), saying: new Map(), recent: [], pending: [], langOf: new Map(), nameRe: nameRegex(), lastSpokenLine: null,
    app: { memory: { seePerson() {}, personName: (u) => u, add: () => lines.push(1), formatLine: (r) => `${r.name}${r.meta?.more ? '+' : r.meta?.part ? '~' : ''}: ${r.text}` } },
    maybeSegment() {}, fireTrigger: () => false, decide: async (l) => void decided.push(l.text),
  });
  const say = (text, from = 0) => text.split(' ').map((w, i) => ({ w: ` ${w}`, s: from + i * 400, e: from + i * 400 + 350 }));
  const reading = (part, text) => s.heardSoFar({ userId: 'Rafa', part, startedAt: 1000, wallAt: (ms) => 1000 + ms }, { words: say(text), language: 'pt' });
  // a settled sentence becomes a line; a sentence end seen only once does not
  reading(1, 'Jack, eu acho que sim. mas');
  assert.equal(s.pending.length, 0);
  reading(1, 'Jack, eu acho que sim. mas o outro');
  assert.deepEqual(s.pending, ['Rafa+: Jack, eu acho que sim.']);
  // Bia cuts in at 4.0 s, and her line is transcribed while Rafa is still going
  s.live.set('Rafa', { userId: 'Rafa', part: 2, words: say('mas o outro cara lá disse que não'), agreed: 6, startedAt: 3400, wallAt: (ms) => 3400 + ms, language: 'pt' });
  await s.accept({ userId: 'Bia', startedAt: 4600, endedAt: 5000 }, { text: 'mentira', language: 'pt' });
  await s.accept({ userId: 'Rafa', startedAt: 5000, endedAt: 7000 }, { text: 'lá disse que não', language: 'pt' });
  assert.deepEqual(s.pending, ['Rafa+: Jack, eu acho que sim.', 'Rafa+: mas o outro', 'Bia: mentira', 'Rafa~: lá disse que não']);
  assert.equal(decided.at(-1), 'Jack, eu acho que sim. mas o outro lá disse que não');
  // a line that started earlier but came in later is still read first
  await s.accept({ userId: 'Leo', startedAt: 4700, endedAt: 9000 }, { text: 'eita', language: 'pt' });
  assert.equal(s.pending[3], 'Leo: eita');
  // a sound that was hardly words is written down but not answered, unless it is his name
  const before = decided.length;
  await s.accept({ userId: 'Leo', startedAt: 9500, endedAt: 9700 }, { text: 'Alevando', language: 'pt', unsure: true });
  assert.equal(decided.length, before);
  await s.accept({ userId: 'Leo', startedAt: 9900, endedAt: 9990 }, { text: `${cfg.name}?`, language: 'pt', unsure: true });
  assert.equal(decided.length, before + 1);
});
await test('half sentences and a bare name wait for more; complete sentences do not', () => {
  const finished = (text) => Session.prototype.soundsFinished.call({ nameRe: nameRegex() }, text);
  assert.ok(finished(`${cfg.name}, que horas são?`));
  assert.ok(finished('Bota um timer de dez minutos.'));
  assert.ok(!finished('Eu acho que'));
  assert.ok(!finished('Eu queria saber se o'));
  assert.ok(!finished('So I was thinking that,'));
  assert.ok(!finished(`${cfg.name}.`));
  assert.ok(!finished(`Ô ${cfg.name}`));
});
await test('the gate answer is read from one line, and anything odd means quiet', () => {
  assert.deepEqual(parseGate('respond command 0.95 asked for a timer'), { decision: 'respond', kind: 'command', confidence: 0.95, reason: 'asked for a timer' });
  assert.equal(parseGate('"chime question 0,8 unanswered"').confidence, 0.8);
  assert.equal(parseGate('Quiet none 1').decision, 'quiet');
  assert.equal(parseGate('I think he should answer').decision, 'quiet');
  assert.equal(parseGate('').decision, 'quiet');
});

const { isBackchannel } = await import('../src/brain/speaker.js');
await test('a laugh or an "aham" over the bot lets it carry on; real words make it yield', () => {
  for (const t of ['', 'kkkkk', 'hahaha', 'aham', 'É, né', 'nossa, mano', 'yeah yeah']) assert.ok(isBackchannel(t), t);
  for (const t of ['para', 'espera aí', `${cfg.name}, cala a boca`, 'não foi isso que eu perguntei', 'what?']) assert.ok(!isBackchannel(t), t);
});
await test('requests that pile up while the bot is busy become one turn', () => {
  const merge = (w) => Session.prototype.mergeWaiting.call({}, w);
  const a = { reason: 'Rafa said your name.', requester: { userId: '1', name: 'Rafa' }, direct: true };
  const b = { reason: 'Pedro is talking to you.', requester: { userId: '2', name: 'Pedro' }, direct: true };
  const timer = { reason: 'A timer went off: "pizza".', direct: true };
  assert.deepEqual(merge([a]), [a]);
  const merged = merge([a, b, timer]);
  assert.equal(merged.length, 1);
  assert.match(merged[0].reason, /3 more things came up[\s\S]*1\. Rafa said your name\.[\s\S]*3\. A timer went off/);
  assert.equal(merged[0].requester.name, 'Pedro'); // the latest person who asked
  // written questions keep their channel, one per channel
  const t1 = { reason: 'x', mode: 'text', channel: { id: 'c1' } };
  const t2 = { reason: 'y', mode: 'text', channel: { id: 'c1' } };
  assert.deepEqual(merge([a, t1, t2]), [a, t2]);
});

console.log('memory');
const db = openDatabase(':memory:');
const memory = new Memory(db, null);
const RAFA = '111111111111111111';
const PEDRO = '222222222222222222';
memory.seePerson({ id: RAFA, name: 'Rafa' });
memory.seePerson({ id: PEDRO, name: 'Pedro' });
const sid = memory.startSession({ guildId: 'g1', channelId: 'c1', channelName: 'Geral', ts: Date.parse('2026-11-20T22:00:00') });
const t0 = Date.parse('2026-11-20T22:00:00');
const said = [
  [RAFA, 'Rafa', 'Mano, comecei no emprego novo na Nubank essa semana'],
  [PEDRO, 'Pedro', 'Sério? Bizarro, parabéns! E a viagem pra Floripa em janeiro?'],
  [RAFA, 'Rafa', 'Tá de pé, a gente fecha o Airbnb até sexta, lock in'],
  [PEDRO, 'Pedro', 'Eu te devo vinte reais da pizza ainda'],
  [RAFA, 'Rafa', 'Bora jogar Valorant então, lock in galera'],
];
const ids = said.map(([userId, name, text], i) => memory.add({ sessionId: sid, guildId: 'g1', channelId: 'c1', channelName: 'Geral', kind: 'voice', userId, name, text, ts: t0 + i * 20000, lang: 'pt', present: [RAFA, PEDRO] }));
memory.endSession(sid, t0 + 200000);

await test('archive keeps every line and finds it by keyword, ignoring accents', () => {
  assert.equal(memory.sessionLines(sid).length, 5);
  assert.equal(memory.searchUtterances('viagem floripa')[0].id, ids[1]);
  assert.equal(memory.searchUtterances('serio').length, 1);
  assert.equal(memory.searchUtterances('pizza', { speaker: RAFA }).length, 0);
});
await test('a message is archived once', () => {
  assert.ok(memory.add({ kind: 'text', msgId: 'm1', text: 'oi', guildId: 'g1', channelId: 'c2', channelName: 'chat', userId: RAFA, name: 'Rafa' }));
  assert.equal(memory.add({ kind: 'text', msgId: 'm1', text: 'oi', guildId: 'g1', channelId: 'c2', channelName: 'chat', userId: RAFA, name: 'Rafa' }), null);
});
await test('private messages do not show up in a general search', () => {
  memory.add({ kind: 'text', msgId: 'dm1', text: 'segredo do aniversário surpresa', guildId: null, channelId: 'dmchan', channelName: 'dm', userId: RAFA, name: 'Rafa' });
  assert.equal(memory.searchUtterances('segredo aniversário').length, 0);
  assert.equal(memory.searchUtterances('segredo aniversário', { channelId: 'dmchan' }).length, 1);
});
await test('people resolve by id, name and first name', () => {
  assert.equal(memory.entity(RAFA).name, 'Rafa');
  assert.equal(memory.entity('rafa').user_id, RAFA);
  assert.equal(memory.entity(`<@${PEDRO}>`).name, 'Pedro');
});
await test('a changed fact supersedes the old one and both stay in the timeline', () => {
  const slug = memory.entity(RAFA).slug;
  const a = memory.addFact({ subject: slug, statement: 'Rafa works at Itaú.', saidAt: t0 - 9e9 });
  const b = memory.addFact({ subject: slug, statement: 'Rafa works at Nubank since November 2026.', saidAt: t0 });
  memory.supersedeFact(a, b);
  assert.deepEqual(memory.facts(slug).map((f) => f.id), [b]);
  assert.equal(memory.factHistory(slug).length, 2);
  assert.equal(memory.db.get("SELECT COUNT(*) n FROM chunks WHERE kind = 'fact'").n, 1);
});
await test('full-text query builder is safe against odd input', () => {
  assert.equal(ftsQuery('"); DROP TABLE x; --'), '"drop" OR "table"');
  assert.equal(ftsQuery('!!!'), null);
  assert.doesNotThrow(() => memory.searchUtterances('AND OR NOT "'));
});
await test('hybrid search works without the embedding service (keywords only)', async () => {
  const hits = await memory.search('emprego novo Nubank');
  assert.ok(hits.length > 0);
  assert.ok(hits.some((h) => h.type === 'line' && h.id === ids[0]));
});

console.log('tools');
const settings = new Settings(db);
const app = { db, memory, settings, speech: { voices: async () => [{ id: 'pm_alex', native: 'pt', gender: 'male' }, { id: 'pf_dora', native: 'pt', gender: 'female' }], health: async () => null }, llm: null };
app.timers = new Timers(db, async () => {});
const registry = new ToolRegistry().add(timerTools(app), speechTools(app), memoryTools(app), [
  { name: 'owner_thing', tier: 'owner', description: 'x', schema: input({}), run: async () => 'did it' },
  { name: 'risky_thing', tier: 'confirm', description: 'x', schema: input({ what: S('what') }, ['what']), run: async ({ what }) => `did ${what}` },
]);
const ctxOf = (userId, name, ts = Date.now()) => ({ requester: userId, requesterName: name, ownerId: RAFA, ownerName: 'Rafa', triggerTs: ts, guildId: 'g1', channel: { id: 'c2', name: 'chat' } });
const call = (name, inp, ctx) => registry.run({ id: 't', name, input: inp }, ctx);

await test('input validation rejects missing and mistyped fields', () => {
  const schema = input({ a: S('a'), n: { type: 'number' } }, ['a']);
  assert.equal(validate(schema, { a: 'x', n: 2 }), null);
  assert.match(validate(schema, { n: 2 }), /missing "a"/);
  assert.match(validate(schema, { a: 'x', n: 'two' }), /must be a number/);
});
await test('slow tools must say something while they work; quick ones may carry their confirmation', async () => {
  const slow = new ToolRegistry().add({ name: 'look', narrate: true, description: 'x', schema: input({ q: S('q') }, ['q']), run: async (args) => JSON.stringify(args) });
  assert.deepEqual(slow.defs().find((t) => t.name === 'look').schema.required, ['say', 'q']);
  const quick = registry.defs().find((t) => t.name === 'set_timer').schema;
  assert.ok(quick.properties.say && !quick.required.includes('say'));
  assert.ok(!registry.defs().find((t) => t.name === 'confirm_action').schema.properties.say);
  // "say" is for the listeners: the tool itself never receives it
  assert.equal((await slow.run({ id: 't', name: 'look', input: { say: 'pera', q: 'x' } }, {})).content, '{"q":"x"}');
  // an agent nobody listens to gets plain schemas
  const silent = new ToolRegistry({ narrate: false }).add({ name: 'look', narrate: true, description: 'x', schema: input({ q: S('q') }, ['q']), run: async () => 'ok' });
  assert.deepEqual(silent.defs().find((t) => t.name === 'look').schema.required, ['q']);
});
await test('owner-only tools refuse everyone else', async () => {
  assert.ok((await call('owner_thing', {}, ctxOf(PEDRO, 'Pedro'))).isError);
  assert.equal((await call('owner_thing', {}, ctxOf(RAFA, 'Rafa'))).content, 'did it');
  assert.ok((await call('owner_thing', {}, { ...ctxOf(null, null) })).isError);
});
await test('confirm tools wait for a new yes from the same person', async () => {
  const asked = Date.now();
  const first = await call('risky_thing', { what: 'kick' }, ctxOf(PEDRO, 'Pedro', asked - 10));
  const id = Number(first.content.match(/id (\d+)/)[1]);
  assert.match(first.content, /needs a clear yes from Pedro/);
  // the model cannot confirm on its own: no new message from Pedro yet
  assert.match((await call('confirm_action', { id }, ctxOf(PEDRO, 'Pedro', asked - 10))).content, /have not answered/);
  // someone else saying yes does not count
  assert.match((await call('confirm_action', { id }, ctxOf('333', 'Lucas', Date.now() + 5))).content, /Only Pedro/);
  assert.equal((await call('confirm_action', { id }, ctxOf(PEDRO, 'Pedro', Date.now() + 5))).content, 'did kick');
  assert.match((await call('confirm_action', { id }, ctxOf(PEDRO, 'Pedro', Date.now() + 9))).content, /expired or does not exist/);
});
await test('timers: durations, clock times, list and cancel', async () => {
  const now = new Date(2026, 10, 21, 18, 0, 0).getTime();
  assert.equal(parseWhen({ seconds: 600 }, now), now + 600000);
  assert.equal(new Date(parseWhen({ at: '18:30' }, now)).getMinutes(), 30);
  assert.equal(new Date(parseWhen({ at: '17:00' }, now)).getDate(), 22); // already past: tomorrow
  assert.equal(parseWhen({ at: 'whenever' }, now), null);
  const set = await call('set_timer', { label: 'pizza', seconds: 600 }, ctxOf(PEDRO, 'Pedro'));
  assert.match(set.content, /Timer \d+ set: "pizza" in 10m/);
  assert.match((await call('list_timers', {}, ctxOf(PEDRO, 'Pedro'))).content, /pizza/);
  const id = Number(set.content.match(/Timer (\d+)/)[1]);
  assert.match((await call('cancel_timer', { id }, ctxOf(PEDRO, 'Pedro'))).content, /cancelled/);
  assert.equal(app.timers.pending().length, 0);
  app.timers.stop();
});
await test('a timer fires and survives being stored', async () => {
  const fired = [];
  const timers = new Timers(db, async (t) => fired.push(t.label));
  timers.add({ fireAt: Date.now() + 60, label: 'quick', createdBy: RAFA, createdByName: 'Rafa' });
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(fired, ['quick']);
  timers.stop();
});
await test('event reminders: fire when the game or music starts, not while it continues', async () => {
  const fired = [];
  const timers = new Timers(db, async (t) => fired.push(`${t.label} <- ${t.why}`));
  app.timers = timers;
  const any = await call('remind_when', { label: 'drink water', event: 'starts_playing' }, ctxOf(PEDRO, 'Pedro'));
  assert.match(any.content, /when Pedro starts playing\./);
  await call('remind_when', { label: 'you owe Rafa twenty', event: 'starts_listening', match: 'Linkin Park', for_user: 'Pedro' }, ctxOf(RAFA, 'Rafa'));
  await call('remind_when', { label: 'stretch', event: 'starts_playing', match: 'valorant', repeat: true }, ctxOf(RAFA, 'Rafa'));
  assert.match((await call('list_timers', {}, ctxOf(RAFA, 'Rafa'))).content, /"you owe Rafa twenty" when Pedro starts listening to "Linkin Park"/);

  await timers.happened('starts_listening', PEDRO, { value: 'Sweater Weather by The Neighbourhood', previous: '' }); // wrong artist
  await timers.happened('starts_playing', RAFA, { value: 'Minecraft', previous: '' }); // wrong game for Rafa's
  assert.deepEqual(fired, []);
  await timers.happened('starts_playing', PEDRO, { value: 'VALORANT, Competitive', previous: '' });
  assert.deepEqual(fired, ['drink water <- started playing VALORANT, Competitive']);
  await timers.happened('starts_playing', PEDRO, { value: 'Minecraft', previous: 'VALORANT' }); // one-shot: already used
  await timers.happened('starts_listening', PEDRO, { value: 'Numb by Linkin Park', previous: 'Sweater Weather by The Neighbourhood' });
  await timers.happened('starts_listening', PEDRO, { value: 'In the End by Linkin Park', previous: 'Numb by Linkin Park' }); // same artist continues
  assert.equal(fired.length, 2);
  assert.match(fired[1], /you owe Rafa twenty <- started listening to Numb by Linkin Park/);
  await timers.happened('starts_playing', RAFA, { value: 'VALORANT', previous: '' });
  await timers.happened('starts_playing', RAFA, { value: 'VALORANT', previous: '' }); // repeating, but not twice within half an hour
  assert.equal(fired.filter((f) => f.startsWith('stretch')).length, 1);
  assert.equal(timers.pending().filter((t) => t.watch).length, 1); // only the repeating one is still waiting
  for (const t of timers.pending()) timers.cancel(t.id);
});
await test('reminders can be set for someone on the server the bot has never heard', async () => {
  app.findUser = async (ref) => (/rodrigo/i.test(ref) ? '444444444444444444' : null); // stands in for the Discord search
  const res = await call('remind_when', { label: 'call your mom', event: 'comes_online', for_user: 'rodrigo' }, ctxOf(RAFA, 'Rafa'));
  assert.match(res.content, /Reminder \d+ set/);
  assert.equal(app.timers.pending().at(-1).target, '444444444444444444');
  assert.match((await call('remind_when', { label: 'x', event: 'comes_online', for_user: 'nobody-here' }, ctxOf(RAFA, 'Rafa'))).content, /Nobody called "nobody-here"/);
  for (const t of app.timers.pending()) app.timers.cancel(t.id);
  delete app.findUser;
});
await test('speech settings change and persist', async () => {
  await call('set_voice', { voice: 'pf_dora' }, ctxOf(PEDRO, 'Pedro'));
  await call('set_speed', { speed: 9 }, ctxOf(PEDRO, 'Pedro'));
  await call('set_volume', { percent: 40 }, ctxOf(PEDRO, 'Pedro'));
  assert.match((await call('set_voice', { voice: 'nope' }, ctxOf(PEDRO, 'Pedro'))).content, /no voice "nope"/);
  const again = new Settings(db);
  assert.equal(again.get('voice'), 'pf_dora');
  assert.equal(again.get('speed'), 1.6);
  assert.equal(again.get('volume'), 0.4);
  await call('stop_talking', { minutes: 5 }, ctxOf(PEDRO, 'Pedro'));
  assert.ok(new Settings(db).muted);
  await call('resume_talking', {}, ctxOf(PEDRO, 'Pedro'));
  assert.ok(!new Settings(db).muted);
});
await test('people can only switch listening off for themselves', async () => {
  assert.match((await call('set_listening', { user: 'Rafa', listen: false }, ctxOf(PEDRO, 'Pedro'))).content, /Not allowed/);
  await call('set_listening', { listen: false }, ctxOf(PEDRO, 'Pedro'));
  assert.ok(settings.isIgnored(PEDRO));
  await call('set_listening', { user: 'Pedro', listen: true }, ctxOf(RAFA, 'Rafa'));
  assert.ok(!settings.isIgnored(PEDRO));
});
await test('remember, get_page, timeline and correct_fact', async () => {
  await call('remember', { text: 'Pedro is allergic to shrimp.', about: 'Pedro' }, ctxOf(RAFA, 'Rafa'));
  assert.match((await call('get_page', { name: 'Pedro' }, ctxOf(RAFA, 'Rafa'))).content, /allergic to shrimp/);
  await call('correct_fact', { about: 'Pedro', wrong: 'allergic to shrimp', right: 'Pedro is allergic to peanuts, not shrimp.' }, ctxOf(PEDRO, 'Pedro'));
  const page = (await call('get_page', { name: 'Pedro' }, ctxOf(RAFA, 'Rafa'))).content;
  assert.match(page, /peanuts/);
  assert.doesNotMatch(page, /Pedro is allergic to shrimp\./);
  assert.match((await call('timeline', { subject: 'Pedro' }, ctxOf(RAFA, 'Rafa'))).content, /shrimp\. \(no longer true\)/);
});
await test('forget only touches what the asker said, unless the owner asks', async () => {
  const before = memory.searchUtterances('pizza vinte reais').length;
  assert.equal(before, 1);
  assert.match((await call('forget', { what: 'pizza vinte reais' }, ctxOf('333', 'Lucas'))).content, /nothing you said/);
  assert.equal(memory.searchUtterances('pizza vinte reais').length, 1);
  assert.match((await call('forget', { what: 'pizza vinte reais' }, ctxOf(PEDRO, 'Pedro'))).content, /1 line\(s\) hidden/);
  assert.equal(memory.searchUtterances('pizza vinte reais').length, 0);
});
const { personaTools, rollDice } = await import('../src/tools/persona.js');
const { steamTools, commonGames, findGame } = await import('../src/tools/steam.js');
const { Nifty } = await import('../src/nifty.js');
const { musicTools } = await import('../src/tools/music.js');
const { preamble } = await import('../src/brain/prompts.js');
app.nifty = new Nifty();
const extra = new ToolRegistry().add(personaTools(app), steamTools(app), musicTools(app));
const callX = (name, inp, ctx) => extra.run({ id: 't', name, input: inp }, ctx);
/** Replaces fetch for one test with canned JSON answers chosen by URL. */
async function withFetch(routes, fn) {
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, opts = {}) => {
    seen.push({ url: String(url), opts });
    const hit = routes.find(([pattern]) => String(url).includes(pattern));
    const body = hit ? (typeof hit[1] === 'function' ? hit[1](String(url), opts) : hit[1]) : {};
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  };
  try {
    return await fn(seen);
  } finally {
    globalThis.fetch = real;
  }
}

await test('dice: notation, totals and limits', () => {
  const fixed = (sides) => sides; // every die shows its highest face
  assert.equal(rollDice('d20', fixed).total, 20);
  assert.equal(rollDice('2d6+3', fixed).text, '2d6 [6, 6] + 3 = 15');
  assert.equal(rollDice('1d20 + 1d4 - 1', fixed).total, 23);
  for (let i = 0; i < 200; i++) {
    const { total } = rollDice('3d6');
    assert.ok(total >= 3 && total <= 18);
  }
  assert.throws(() => rollDice('banana'));
  assert.throws(() => rollDice('500d6'));
});
await test('a style rule sticks: it is in every new session\'s briefing until removed', async () => {
  await callX('set_style_rule', { rule: "Never call anyone 'companheiro'." }, ctxOf(RAFA, 'Rafa'));
  await callX('set_style_rule', { rule: "never call anyone 'companheiro'" }, ctxOf(PEDRO, 'Pedro')); // same rule again
  assert.equal(memory.styleRules().length, 1);
  const brief = () => preamble({ memory, session: { channelName: 'Geral', guildName: 'X' }, people: [{ id: RAFA, name: 'Rafa' }], settings, ownerId: RAFA });
  assert.match(brief(), /How you have been told to talk and behave[\s\S]*Never call anyone 'companheiro'\. \(asked by Rafa\)/);
  assert.equal(new Memory(db, null).styleRules().length, 1); // read back from the database, as after a restart
  await callX('remove_style_rule', { id: memory.styleRules()[0].id }, ctxOf(RAFA, 'Rafa'));
  assert.doesNotMatch(brief(), /companheiro/);
});
await test('a taught expression joins the vocabulary and the voice knows its language', async () => {
  await callX('learn_expression', { term: 'Slk', meaning: 'expression of disbelief', language: 'pt' }, ctxOf(RAFA, 'Rafa'));
  assert.ok(memory.lexicon().some((l) => l.term === 'slk' && l.meaning === 'expression of disbelief'));
  assert.deepEqual(memory.speechLexicon().slk, { lang: 'pt' });
});
await test('steam: linking, library, and what a group has in common', async () => {
  process.env.STEAM_API_KEY = 'test';
  const lib = (games) => ({ response: { game_count: games.length, games: games.map(([appid, name, playtime_forever, playtime_2weeks = 0]) => ({ appid, name, playtime_forever, playtime_2weeks })) } });
  const routes = [
    ['ResolveVanityURL', (url) => ({ response: url.includes('rafa_br') ? { success: 1, steamid: '76561198000000001' } : { success: 42 } })],
    ['GetPlayerSummaries', (url) => ({ response: { players: [{ steamid: url.includes('0001') ? '76561198000000001' : '76561198000000002', personaname: url.includes('0001') ? 'rafa_br' : 'pedrinho', profileurl: 'https://steamcommunity.com/id/x/', personastate: 1 }] } })],
    ['GetOwnedGames', (url) => (url.includes('0001') ? lib([[730, 'Counter-Strike 2', 60000, 300], [1, 'Stardew Valley', 6000], [2, 'Portal 2', 600]]) : lib([[730, 'Counter-Strike 2', 1200], [2, 'Portal 2', 900], [3, 'Hades', 4000]]))],
    ['GetTagList', () => ({ response: { tags: [{ tagid: 19, name: 'Action' }, { tagid: 3859, name: 'Multiplayer' }] } })],
    ['GetItems', (url) => ({ response: { store_items: JSON.parse(decodeURIComponent(url.split('input_json=')[1])).ids.map(({ appid }) => ({ appid, success: 1, name: `Game ${appid}`, type: 0, tagids: [3859, 19], categories: { supported_player_categoryids: appid === 2 ? [9, 1] : appid === 730 ? [1, 36] : [2] } })) } })],
  ];
  await withFetch(routes, async () => {
    assert.match((await callX('link_steam', { steam: 'https://steamcommunity.com/id/rafa_br/' }, ctxOf(RAFA, 'Rafa'))).content, /Linked Rafa to the Steam account "rafa_br".*3 games visible/);
    assert.match((await callX('link_steam', { steam: 'nobody_real' }, ctxOf(RAFA, 'Rafa'))).content, /could not find a Steam profile/);
    await callX('link_steam', { steam: '76561198000000002', user: 'Pedro' }, ctxOf(RAFA, 'Rafa'));
    assert.equal(memory.account(PEDRO, 'steam').name, 'pedrinho');
    assert.match(memory.accountsLine(RAFA), /Steam: rafa_br/);
    assert.match((await callX('steam_games', { search: 'counter' }, ctxOf(RAFA, 'Rafa'))).content, /Counter-Strike 2: 1000h \(5\.0h in the last two weeks\)/);
    assert.match((await callX('steam_games', { user: 'Pedro', search: 'stardew' }, ctxOf(RAFA, 'Rafa'))).content, /does not own anything matching/);
    const night = (await callX('game_night', { users: ['Rafa', 'Pedro'] }, ctxOf(RAFA, 'Rafa'))).content;
    assert.match(night, /SHARED GAMES/);
    assert.match(night, /Counter-Strike 2 \[multiplayer; Action\]: owned by 2\/2 \(Rafa 1000h, Pedro 20h\); played in the last two weeks/);
    assert.match(night, /Portal 2 \[co-op; Action\]: owned by 2\/2/);
    assert.doesNotMatch(night, /- Hades|- Stardew/); // owned by only one of them
    // what each of them likes is worked out from what they play, and stays in their profile
    assert.match(night, /Rafa:[\s\S]*likes \(from what they play\): Action/);
    assert.match(memory.accountsLine(RAFA), /Steam: rafa_br \(likes Action\)/);
  });
  assert.equal(findGame([{ name: 'Counter-Strike 2', minutes: 5 }], 'cs').name, 'Counter-Strike 2');
  assert.equal(commonGames([{ name: 'A', games: [{ appid: 1, name: 'X', minutes: 1, recent: 0 }] }, { name: 'B', games: null }], { minOwners: 2 }).length, 1); // one visible library: its games still count
  delete process.env.STEAM_API_KEY;
  assert.match((await callX('steam_profile', {}, ctxOf(RAFA, 'Rafa'))).content, /STEAM_API_KEY/);
});
await test('music: speaks the dashboard contract, acts for whoever asked, and says so when not set up', async () => {
  const ctx = { ...ctxOf(PEDRO, 'Pedro'), guildId: '999' };
  // start from "not set up", whatever this PC's real config says (the test must never reach the real dashboard)
  cfg.nifty = { url: '' };
  delete process.env.NIFTY_ASSISTANT_TOKEN;
  assert.match((await callX('music_now_playing', {}, ctx)).content, /not connected yet/);
  cfg.nifty = { url: 'https://nifty.example/' };
  process.env.NIFTY_ASSISTANT_TOKEN = 'secret';
  const state = { ok: true, connected: true, botId: '42', botName: 'Nifty', player: { playing: true, progress: 61000, volume: 80, loop: 'disabled', shuffle: false, position: 1, track: { title: 'Numb', artist: 'Linkin Park', duration: 185000, added_by: 'Rafa' } },
    queue: { position: 1, tracks: [{ track_id: 0, entry_id: '10', title: 'Old' }, { track_id: 1, entry_id: '11', title: 'Numb', artist: 'Linkin Park' }, { track_id: 2, entry_id: '12', title: 'Faint', artist: 'Linkin Park', duration: 162000 }], autoplay: { enabled: false } } };
  await withFetch([['/assistant/state', state], ['/assistant/action', { ok: true, delivered: true }], ['/assistant/search', { sections: [{ kind: 'song', items: [{ title: 'In the End', artist: 'Linkin Park', playQuery: 'https://deezer.com/track/1' }] }] }]], async (seen) => {
    assert.match((await callX('music_now_playing', {}, ctx)).content, /Playing: Numb by Linkin Park \(3:05\) at 1:01, added by Rafa\nvolume 80; loop disabled; shuffle off; autoplay off\nnext: 1\. Faint by Linkin Park \(2:42\)/);
    await callX('music_volume', { volume: 60 }, ctx);
    await callX('music_queue_edit', { action: 'remove', number: 1 }, ctx);
    await callX('music_control', { action: 'pause' }, ctx);
    assert.match((await callX('music_search', { say: 'x', query: 'in the end' }, ctx)).content, /In the End by Linkin Park \[song, Deezer\]\n   play: https:\/\/deezer\.com\/track\/1/);
    // a name no result clearly matches plays nothing: he gets the closest ones to choose from
    assert.match((await callX('music_play', { say: 'x', query: 'in the end versão do Zé' }, ctx)).content, /Nothing played yet[\s\S]*In the End by Linkin Park \[song, Deezer\]\n   play: https:\/\/deezer\.com\/track\/1/);
    assert.ok(!seen.some((s) => s.opts.method === 'POST' && JSON.parse(s.opts.body).action === 'play'));
    const posts = seen.filter((s) => s.opts.method === 'POST').map((s) => JSON.parse(s.opts.body));
    assert.deepEqual(posts[0], { guildId: '999', botId: '42', userId: PEDRO, action: 'volume', volume: 60 });
    assert.deepEqual(posts[1], { guildId: '999', botId: '42', userId: PEDRO, action: 'remove', trackId: 2, entryId: '12' });
    assert.equal(posts[2].action, 'togglePause'); // it was playing, so pausing means toggling
    assert.ok(seen.every((s) => s.opts.headers.Authorization === 'Bearer secret'));
  });
  // autoplay: its picks are listed with the queue and edited by their stable id, never by position
  const auto = structuredClone(state);
  auto.queue.autoplay = { enabled: true, tracks: [{ auto_id: '71', title: 'Papercut', artist: 'Linkin Park' }, { auto_id: '72', title: 'Crawling', artist: 'Linkin Park' }, { auto_id: '73', title: 'One Step Closer', artist: 'Linkin Park' }] };
  await withFetch([['/assistant/state', auto], ['/assistant/action', { ok: true, delivered: true }]], async (seen) => {
    assert.match((await callX('music_autoplay', { action: 'show' }, ctx)).content, /Autoplay is on\. They start after the 1 track\(s\) still in the queue\.\n1\. Papercut by Linkin Park\n2\. Crawling by Linkin Park\n3\. One Step Closer/);
    assert.match((await callX('music_now_playing', {}, ctx)).content, /autoplay on\n.*\nthen from autoplay: Papercut by Linkin Park; Crawling/);
    assert.match((await callX('music_autoplay', { action: 'on' }, ctx)).content, /already on/);
    await callX('music_autoplay', { action: 'remove', numbers: [3, 1] }, ctx);
    await callX('music_autoplay', { action: 'move', numbers: [3], to: 1 }, ctx);
    await callX('music_autoplay', { action: 'add_to_queue', numbers: [2] }, ctx);
    assert.match((await callX('music_autoplay', { action: 'play_now', numbers: [9] }, ctx)).content, /no pick number 9; the list has 3/);
    const posts = seen.filter((s) => s.opts.method === 'POST').map((s) => JSON.parse(s.opts.body));
    assert.deepEqual(posts.map((p) => [p.action, p.autoId, p.toIndex]), [['autoplayRemove', '73', undefined], ['autoplayRemove', '71', undefined], ['autoplayMove', '73', 0], ['autoplayQueue', '72', undefined]]);
    assert.ok(posts.every((p) => p.userId === PEDRO && p.guildId === '999'));
  });
  cfg.nifty = { url: '' };
  delete process.env.NIFTY_ASSISTANT_TOKEN;
});
await test('trigger words: who says it, how wrong the transcript may be, and what happens', async () => {
  const { Triggers, saidIn, wordsOf } = await import('../src/triggers.js');
  const { triggerTools } = await import('../src/tools/triggers.js');
  const w = wordsOf;
  // the transcript is never exact: a share of the letters may differ, and words may be split differently
  assert.ok(saidIn(w('Cara, de volta para o futuro é muito bom'), w('de volta pro futuro')));
  assert.ok(saidIn(w('de vouta pro futuro'), w('De volta pro Futuro')));
  assert.ok(!saidIn(w('de volta para o futuro'), w('de volta pro futuro'), { tolerance: 0 }));
  assert.ok(!saidIn(w('eu volto no futuro'), w('de volta pro futuro')));
  assert.ok(saidIn(w('conta uma joke aí'), w('joke')) && !saidIn(w('conta uma joke aí'), w('joke'), { whole: true }) && saidIn(w('Joke!'), w('joke'), { whole: true }));
  assert.ok(!saidIn(w('ele é um joker'), w('joke'))); // a short word has to be that word

  const store = { v: null, setting(k, f) { return this.v ?? f; }, setSetting(k, v) { this.v = structuredClone(v); } };
  const tapp = { triggers: new Triggers(store), settings, registry: null, client: null };
  const ran = [];
  tapp.registry = new ToolRegistry({ narrate: false }).add(triggerTools(tapp), [{ name: 'music_play', schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }, run: async (i) => (ran.push(i), 'ok') }]);
  const tx = { ...ctxOf(PEDRO, 'Pedro'), guildId: '999' };
  const tw = async (input) => (await tapp.registry.run({ id: 't', name: 'trigger_words', input }, tx)).content;
  assert.match(await tw({ phrase: 'joke', does: 'do', text: 'tell a random joke', whole_line: true }), /Set \(number 1\): "joke" said by Pedro -> you are asked to: tell a random joke/);
  assert.match(await tw({ phrase: 'hora do rock', who: ['anyone'], does: 'tool', tool: 'music_play', input_json: '{"query":"Numb, for {speaker}"}', tolerance: 30 }), /said by anyone -> runs music_play .*tolerance 30%/);
  assert.match(await tw({ phrase: 'x y z', does: 'tool', tool: 'music_play', input_json: '{}' }), /does not fit music_play: missing "query"/);
  assert.match(await tw({ phrase: 'x y z', does: 'tool', tool: 'nope', input_json: '{}' }), /no tool called "nope"/);
  // only the person it was set for, and not again within its wait
  assert.equal(tapp.triggers.match('joke', RAFA, '999'), null);
  assert.equal(tapp.triggers.match('Joke.', PEDRO, '999')?.id, 1);
  assert.equal(tapp.triggers.match('joke', PEDRO, '999'), null);
  assert.equal(tapp.triggers.match('é hora do roque galera', RAFA, '999')?.tool, 'music_play');
  assert.match(await tw({ action: 'change', number: 2, who: ['me'], enabled: false }), /Changed \(number 2\).*said by Pedro.*SWITCHED OFF/);
  assert.equal(new Triggers(store).list.length, 2); // they survive a restart
  assert.match(await tw({ action: 'remove', number: 1 }), /Removed: "joke"/);
});
await test('kith: knows who is there, notices a screen share starting, and looks at it without asking', async () => {
  const { Kith } = await import('../src/kith.js');
  const { kithTools } = await import('../src/tools/kith.js');
  cfg.kith = { url: '' };
  delete process.env.KITH_ASSISTANT_TOKEN;
  app.kith = new Kith();
  const kr = new ToolRegistry({ narrate: false }).add(kithTools(app));
  const run = async (name, input, ctx = ctxOf(PEDRO, 'Pedro')) => kr.run({ id: 'k', name, input }, ctx);
  assert.match((await run('kith_status', {})).content, /not connected yet/);
  cfg.kith = { url: 'https://kith.example' };
  process.env.KITH_ASSISTANT_TOKEN = 'secret';
  const room = (sharing) => ({ ok: true, available: true, rooms: [{ id: 'lounge', name: 'Lounge', bridge: { guildId: 'g1', channelId: 'c1' }, members: [
    { id: RAFA, name: 'rafa_account', origin: 'kith', muted: false, deafened: false, camera: true, sharing, watching: [] },
    { id: `discord:${PEDRO}`, discordId: PEDRO, name: 'Pedro', origin: 'discord', muted: true, deafened: false, camera: false, sharing: false },
  ] }] });
  let sharing = false;
  const asked = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    asked.push({ url: String(url), auth: opts.headers?.Authorization });
    if (String(url).includes('/assistant/frame')) return { ok: true, status: 200, headers: new Headers({ 'x-kith-captured-at': String(Date.now()), 'x-kith-fresh': 'true' }), arrayBuffer: async () => Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]).buffer };
    return { ok: true, status: 200, json: async () => room(sharing) };
  };
  try {
    const events = [];
    const session = { guildId: 'g1', channelId: 'c1', awareness: {}, nameOf: (id) => (id === RAFA ? 'Rafa' : 'someone'), onEvent: (e) => events.push(e.text) };
    await app.kithWatch(session);
    assert.match(session.awareness.kith, /On Kith .*Lounge: Rafa \(camera on\)\./);
    assert.equal(events.length, 0); // the first look only takes stock
    assert.match((await run('kith_view', { source: 'screen' })).content, /Rafa \(camera on\)|Nobody|Say whose|not sharing/);
    sharing = true;
    await app.kithWatch(session);
    assert.deepEqual(events, ['Rafa started sharing their screen on Kith (kith_view shows it to you)']);
    assert.match((await run('kith_status', {})).content, /Room "Lounge" \(linked to a Discord voice channel\):\n- Rafa: sharing their screen; camera on\n  heard there through Discord: Pedro/);
    // Pedro asks to see "the screen": Rafa is the only one sharing, so it is his, and nobody is asked
    const seen = await run('kith_view', {});
    assert.match(seen.content, /This is Rafa's shared screen on Kith, as it is right now/);
    assert.equal(seen.images[0].mediaType, 'image/jpeg');
    const frame = asked.find((a) => a.url.includes('/assistant/frame'));
    assert.match(frame.url, new RegExp(`room=lounge&user=${RAFA}&source=screen`));
    assert.ok(asked.every((a) => a.auth === 'Bearer secret'));
    assert.match((await run('kith_view', { user: 'Rafa', source: 'camera' })).content, /Rafa's camera on Kith/);
  } finally {
    globalThis.fetch = real;
    cfg.kith = { url: '' };
    delete process.env.KITH_ASSISTANT_TOKEN;
    delete app.kithSeen;
  }
});
await test('web page text extraction drops scripts and menus', () => {
  const { title, text } = htmlToText('<html><head><title>T &amp; U</title><script>x()</script></head><body><nav>menu</nav><article><h1>Head</h1><p>First &quot;para&quot;.</p><ul><li>one</li></ul></article><footer>foot</footer></body></html>');
  assert.equal(title, 'T & U');
  assert.match(text, /Head\nFirst "para"\.\n- one/);
  assert.doesNotMatch(text, /menu|foot|x\(\)/);
});

console.log('model adapters (request shapes only: no API calls)');
const convo = [
  { role: 'user', text: 'hi' },
  { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'set_timer', input: { label: 'x', seconds: 5 } }], native: null },
  { role: 'tool', results: [{ id: 'c1', name: 'set_timer', content: 'Timer 1 set', isError: false }] },
  { role: 'assistant', text: '', toolCalls: [], native: null },
  { role: 'assistant', text: 'Feito.', toolCalls: [], native: { provider: 'anthropic', model: 'm', content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text: 'Feito.' }] } },
  { role: 'user', text: 'valeu' },
];
await test('Claude request: roles alternate correctly, native blocks replayed untouched, cache markers set', () => {
  process.env.ANTHROPIC_API_KEY ||= 'test-key-not-used';
  const p = new AnthropicProvider({}).params({ model: 'claude-opus-5-6', system: 'SYS', conversation: convo, tools: registry.defs(['set_timer', 'cancel_timer']), effort: 'low', maxTokens: 100 });
  assert.deepEqual(p.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant', 'user']);
  assert.equal(p.messages[1].content[0].type, 'tool_use');
  assert.equal(p.messages[2].content[0].tool_use_id, 'c1');
  assert.equal(p.messages[3].content[0].type, 'thinking'); // the model's own blocks, unchanged
  assert.deepEqual(p.system[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(p.cache_control, { type: 'ephemeral' });
  assert.deepEqual(p.tools.map((t) => t.name), ['cancel_timer', 'set_timer']); // stable order keeps the cache valid
  assert.ok(p.tools.every((t) => t.eager_input_streaming && t.input_schema.type === 'object'));
  assert.deepEqual(p.output_config, { effort: 'low' });
});
await test('ChatGPT request: tool calls and results use its format', () => {
  const msgs = new OpenAIProvider({}).toMessages('SYS', convo);
  assert.deepEqual(msgs.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'assistant', 'user']);
  assert.equal(msgs[2].tool_calls[0].function.arguments, '{"label":"x","seconds":5}');
  assert.equal(msgs[3].tool_call_id, 'c1');
});

console.log('consolidation (scripted model)');
const llm = new LLM();
for (const role of Object.keys(cfg.llm.roles)) cfg.llm.roles[role] = { ...cfg.llm.roles[role], provider: 'mock' };
llm.mock.handler = async ({ kind, system, user }) => {
  if (kind !== 'json') return undefined;
  if (system.includes('running notes')) {
    const last = Number([...user.matchAll(/^#(\d+)/gm)].pop()[1]);
    return { cut_after: last, title: 'New job and the Floripa trip', summary: 'Rafa said he started a new job at Nubank. They confirmed the Floripa trip in January and will book the Airbnb by Friday.', topics: ['work', 'Floripa'], current_topic: 'Valorant' };
  }
  if (system.includes('write the record')) return { title: 'Nubank news and Floripa plans', summary: 'Rafa announced his new job; the group confirmed the January trip.', highlights: ['Rafa joined Nubank'] };
  if (system.includes('long-term memory')) {
    return {
      facts: [
        { subject: 'Rafa', subject_type: 'person', statement: 'In November 2026 Rafa started a new job at Nubank.', category: 'work', confidence: 0.9, line_ids: [ids[0]] },
        { subject: 'Floripa trip', subject_type: 'project', statement: 'The group is travelling to Floripa in January 2027 and will book an Airbnb.', category: 'plan', confidence: 0.8, line_ids: [ids[1], ids[2]] },
        { subject: 'group', subject_type: 'group', statement: 'The group plays Valorant together.', category: 'gaming', confidence: 0.8, line_ids: [ids[4]] },
      ],
      commitments: [{ text: 'Book the Floripa Airbnb by Friday.', about: 'Rafa', when_they_join: false }],
      lexicon: [{ term: 'lock in', lang: 'en', meaning: 'get serious, commit', tone: 'hype', say: '', example: 'Bora jogar Valorant então, lock in galera', said_by: 'Rafa' }, { term: 'bizarro', lang: 'pt', meaning: 'wild, unbelievable', tone: 'surprise', say: '', example: 'Sério? Bizarro, parabéns!', said_by: 'Pedro' }],
    };
  }
  if (system.includes('fact file consistent')) {
    // Rafa already has "works at Nubank since November 2026": the new one is a duplicate
    return { decisions: [{ index: 0, action: 'duplicate', replaces: 0 }] };
  }
  if (system.includes('write the page')) return { lead: `Lead for ${user.split('\n')[0]}`, page: 'Body.' };
  if (system.includes('compress')) return { title: 'Roll-up', text: 'What happened in this period.' };
  return undefined;
};
let report;
await test('a finished call becomes segments, a summary, facts, pages, slang and promises', async () => {
  report = await consolidateSession({ memory, llm }, sid);
  assert.equal(memory.session(sid).status, 'consolidated');
  assert.equal(memory.session(sid).title, 'Nubank news and Floripa plans');
  assert.ok(report.segments >= 1);
  assert.equal(memory.db.get('SELECT COUNT(*) n FROM utterances WHERE session_id = ? AND segment_id IS NULL AND kind = ?', sid, 'voice').n, 0);
  assert.equal(memory.facts(memory.entity('Floripa trip').slug).length, 1);
  assert.equal(memory.facts('the-group').length, 1);
  assert.match(memory.entity('Floripa trip').lead, /Lead for Thing \(project\): Floripa trip/);
  assert.equal(memory.openCommitments().filter((c) => /Airbnb/.test(c.text)).length, 1);
});
await test('a fact already on file is not stored twice', () => {
  const rafa = memory.facts(memory.entity(RAFA).slug).filter((f) => /Nubank/.test(f.statement));
  assert.equal(rafa.length, 1);
});
await test('slang is learned with its language, counted, and handed to the voice', () => {
  const lex = memory.lexicon();
  const lockIn = lex.find((l) => l.term === 'lock in');
  assert.equal(lockIn.lang, 'en');
  assert.equal(lockIn.count, 2); // said twice in the call
  assert.deepEqual(lockIn.users, [RAFA]);
  assert.deepEqual(memory.speechLexicon()['lock in'], { lang: 'en' });
});
await test('summary tree and the always-loaded index are built', () => {
  assert.ok(memory.summary('session', sid));
  assert.equal(memory.summaries('week').length, 1);
  assert.equal(memory.summaries('month').length, 1);
  assert.ok(memory.summary('all', 'all'));
  const index = memory.coreIndex();
  assert.match(index, /## People/);
  assert.match(index, /Floripa trip \(project\)/);
  assert.match(index, /## The story so far/);
  assert.equal(rebuildCoreIndex(memory), index);
});
await test('running consolidation again changes nothing', async () => {
  const before = memory.stats();
  await consolidateSession({ memory, llm }, sid);
  assert.deepEqual(memory.stats(), before);
});
await test('derived memory can be wiped and rebuilt; the archive and manual facts survive', async () => {
  const lines = memory.stats().lines;
  memory.wipeDerived();
  assert.equal(memory.stats().lines, lines);
  assert.equal(memory.stats().segments, 0);
  assert.equal(memory.lexicon().length, 0);
  assert.ok(memory.facts(memory.entity(PEDRO).slug).some((f) => /peanuts/.test(f.statement))); // told with "remember"/"correct"
  await consolidateSession({ memory, llm }, sid);
  assert.ok(memory.stats().segments >= 1);
  assert.ok(memory.lexicon().some((l) => l.term === 'bizarro'));
});

// ------------------------------------------------------------------ the quote quiz

await test('quote quiz: real lines, answers kept secret until the end, one guess each, points and table', async () => {
  const { Quiz, quotable, sameEnding } = await import('../src/quiz.js');
  const { quizTools } = await import('../src/tools/quiz.js');
  assert.equal(quotable('eu comprei três geladeiras e nenhuma delas gela direito'), true);
  assert.equal(quotable('vai vai vai vai vai vai vai pra lá'), false);
  assert.equal(quotable('me liga no 99887766 amanhã de manhã cedo'), false);
  assert.equal(sameEnding('foi o motorista do aviao', 'motorista do avião?'), true);
  assert.equal(sameEnding('o piloto', 'motorista do avião?'), false);

  const qdb = openDatabase(':memory:');
  const mem = new Memory(qdb, null);
  const ids = { Rafa: RAFA, Pedro: PEDRO, Bia: '333333333333333333', Leo: '444444444444444444' };
  const things = ['geladeira', 'bicicleta', 'capivara', 'churrasqueira', 'enciclopédia'];
  for (const [name, id] of Object.entries(ids)) {
    mem.seePerson({ id, name });
    for (let i = 0; i < 45; i++) mem.db.run("INSERT INTO utterances (session_id, ts, kind, user_id, name, guild_id, text, present) VALUES ('old', ?, 'voice', ?, ?, 'g1', ?, '[]')", 1e12 + i, id, name, `${name === 'Leo' && i < 30 ? 'gurizada ' : i < 3 ? 'gurizada ' : ''}ontem comprei uma linda ${things[i % 5]} numero ${'abcdefghij'[i % 10]}${'klmnopqrst'[i % 9]}`);
  }
  // the forgotten, the secret-keepers and the current call never come up
  const qset = new Settings(qdb);
  let shown = '';
  const qapp = {
    db: qdb, memory: mem, settings: qset, findUser: async (ref) => ids[ref] || null,
    llm: { json: async (role, { user }) => {
      shown = user;
      const quotes = [...user.matchAll(/^(\d+)\. \w+: (.+)$/gm)].slice(0, 12).map((m, i) => ({ n: Number(m[1]), fun: 9, ending: i % 4 === 0 ? m[2].split(' ').slice(-2).join(' ') : '' }));
      return { quotes, words: /1\. gurizada/.test(user) ? [1] : [] };
    } },
  };
  qapp.quiz = new Quiz(qapp);
  const qreg = new ToolRegistry().add(quizTools(qapp));
  const session = { id: 'now', focus: null, people: () => ['Rafa', 'Pedro', 'Bia'].map((n) => ({ id: ids[n], name: n })), setFocus(f) { this.focus = f; } };
  const play = async (inp, by = 'Rafa') => (await qreg.run({ id: 't', name: 'quiz_play', input: inp }, { ...ctxOf(ids[by], by), session })).content;
  await play({ action: 'leave_me_out' }, 'Bia');

  const begun = await qreg.run({ id: 't', name: 'quiz_start', input: { say: 'bora', rounds: 6 } }, { ...ctxOf(RAFA, 'Rafa'), session });
  assert.match(begun.content, /Question 1 of 6/);
  assert.deepEqual(begun.tools, ['quiz_play']);
  assert.doesNotMatch(shown, /\d\. Bia:/); // she asked to be left out
  assert.equal(session.focus.users.length, 3);
  const quiz = qapp.quiz;
  const said = (q) => (q.kind === 'finish' ? q.ending : mem.personName(q.author));
  const guessers = () => ['Rafa', 'Pedro', 'Bia'].filter((n) => quiz.question().kind === 'most' || ids[n] !== quiz.question().author);

  // a wrong guess gives nothing away and cannot be repeated; the right one ends the question
  const q1 = quiz.question();
  const [a, b] = guessers();
  const wrong = await play({ guesses: [{ player: a, answer: q1.kind === 'finish' ? 'nada disso' : Object.keys(ids).find((n) => ids[n] !== q1.author && n !== a) }] });
  assert.match(wrong, /is wrong\. The question is still open/);
  if (q1.kind === 'who') assert.doesNotMatch(wrong, /It was/);
  assert.match(await play({ guesses: [{ player: a, answer: said(q1) }] }), /already guessed/);
  const right = await play({ guesses: [{ player: b, answer: said(q1) }] });
  assert.match(right, new RegExp(`${b} is RIGHT`));
  assert.match(right, /Question 2 of 6/);
  assert.equal(quiz.game.scores.get(ids[b]), q1.kind === 'finish' ? 2 : 1);

  // your own line is worth nothing
  while (quiz.question() && (quiz.question().kind === 'most' || quiz.question().author !== RAFA)) if (/last question/.test(await play({ action: 'skip' }))) break;
  if (quiz.game) assert.match(await play({ guesses: [{ player: 'Rafa', answer: quiz.question().kind === 'finish' ? quiz.question().ending : 'eu' }] }), /own line: no point/);
  let end = '';
  while (quiz.game) end = await play({ action: 'skip' });
  if (end) assert.match(end, /Final score/);
  assert.equal(session.focus, null);
  assert.match(await play({ action: 'ranking' }), new RegExp(`1\\. ${b}: `));
  assert.ok(new Set(qdb.setting('quiz.used')).size >= 4); // asked lines do not come back

  // who says a word the most is counted, not guessed
  qdb.setSetting("quiz.usedWords", []); // the only word there is may have come up above
  await qreg.run({ id: 't', name: 'quiz_start', input: { say: '', rounds: 3, kinds: ['most'] } }, { ...ctxOf(RAFA, 'Rafa'), session });
  assert.match(await play({ guesses: [{ player: 'Pedro', answer: 'leo' }] }), /Pedro is RIGHT\. It is Leo: Leo 30/);
  // ...and a word already asked does not come back in the next game
  assert.equal((await quiz.favourites({ guildId: 'g1', authors: quiz.authors('g1') })).some((w) => w.word === 'gurizada'), false);
});

// ------------------------------------------------------------------ tool calls that are not valid JSON

await test('a tool call with invalid JSON is not run and goes back to the model, without losing the turn', async () => {
  const { AnthropicProvider } = await import('../src/llm/anthropic.js');
  const { runLoop } = await import('../src/brain/loop.js');
  const sse = (args, stop) => {
    const start = (index, content_block) => ({ type: 'content_block_start', index, content_block });
    const events = [{ type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } }];
    if (args == null) events.push(start(0, { type: 'text', text: '' }), { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'achei' } }, { type: 'content_block_stop', index: 0 });
    else {
      events.push(start(0, { type: 'tool_use', id: 'good', name: 'look', input: {} }), { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query": "ok"}' } }, { type: 'content_block_stop', index: 0 });
      events.push(start(1, { type: 'tool_use', id: 'bad', name: 'look', input: {} }));
      for (const part of args.match(/.{1,9}/g)) events.push({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: part } });
      events.push({ type: 'content_block_stop', index: 1 });
    }
    events.push({ type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 9 } }, { type: 'message_stop' });
    return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  };
  // one the SDK cannot read at all, and one it would quietly cut short
  for (const wrong of ['{"query": "pérola", "also": Bil}', '{"query": "ele disse "oi" e saiu"}']) {
    const provider = new AnthropicProvider({ refusalFallback: false });
    const bodies = [];
    const replies = [sse(wrong, 'tool_use'), sse(null, 'end_turn')];
    const { default: Anthropic } = await import('@anthropic-ai/sdk');
    provider.client = new Anthropic({ apiKey: 'test', maxRetries: 0, fetch: async (_url, init) => (bodies.push(JSON.parse(init.body)), replies.shift()) });
    const ran = [];
    const reg = new ToolRegistry().add([{ name: 'look', description: 'x', schema: { type: 'object', properties: { query: { type: 'string' }, also: { type: 'array', items: { type: 'string' } } }, required: ['query'], additionalProperties: false }, run: async (i) => (ran.push(i.query), 'found') }]);
    const res = await runLoop({ llm: { chat: (_role, req) => provider.chat({ model: 'claude-haiku-5-5', ...req }) }, conversation: [{ role: 'user', text: 'oi' }], registry: reg });
    assert.equal(res.text, 'achei');
    assert.deepEqual(ran, ['ok']); // the good call ran, the broken one did not
    const [good, bad] = bodies[1].messages.at(-1).content;
    assert.equal(good.is_error, undefined);
    assert.equal(bad.tool_use_id, 'bad');
    assert.equal(bad.is_error, true);
    assert.match(typeof bad.content === 'string' ? bad.content : bad.content[0].text, /not valid JSON[\s\S]*INVALID_JSON/);
    assert.deepEqual(bodies[1].messages.at(-2).content.map((b) => b.id), ['good', 'bad']);
  }
});

await test('good tool calls run whole: with a say line first, and long ones without', async () => {
  const { AnthropicProvider } = await import('../src/llm/anthropic.js');
  const { default: Anthropic } = await import('@anthropic-ai/sdk');
  for (const want of [{ say: 'Pera, vou ver.', game: 'ASTRONEER: "Megatech"', n: 3 }, { say: '', query: 'Astroneer DLC' }, { body: 'x "y" '.repeat(300), end: true }, {}]) {
    const events = [
      { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-6', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'look', input: {} } },
      ...(JSON.stringify(want).match(/[\s\S]{1,7}/g) || []).map((part) => ({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: part } })),
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } },
      { type: 'message_stop' },
    ];
    const provider = new AnthropicProvider({ refusalFallback: false });
    provider.client = new Anthropic({ apiKey: 'test', maxRetries: 0, fetch: async () => new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } }) });
    const said = [];
    const res = await provider.chat({ model: 'claude-opus-5-6', conversation: [{ role: 'user', text: 'oi' }], onToolSay: (_t, line) => said.push(line) });
    assert.deepEqual(res.toolCalls, [{ id: 't', name: 'look', input: want }]);
    assert.deepEqual(said, 'say' in want ? [want.say] : []); // spoken once
  }
});

// ------------------------------------------------------------------ reverse image search

await test('reverse image search: reads the guess, trusts only close anime matches, links only for public pictures', async () => {
  const { animeScene, byHand, guessFrom, nameOfPicture } = await import('../src/reverse.js');
  assert.equal(guessFrom('https://www.bing.com/search?q=Mona%20Lisa&bcid=x'), 'Mona Lisa');
  assert.equal(guessFrom('https://www.bing.com/images?FORM=SBIVSP'), null);
  assert.equal(byHand('https://cdn.example/a.png?x=1&y=2')[0], 'Google Lens: https://lens.google.com/uploadbyurl?url=https%3A%2F%2Fcdn.example%2Fa.png%3Fx%3D1%26y%3D2');
  assert.deepEqual(byHand(undefined), []); // a file on this PC has no address
  const real = globalThis.fetch;
  try {
    const answer = (similarity) => async () => new Response(JSON.stringify({ result: [{ similarity, episode: 3, from: 272.4, anilist: { title: { english: 'Rabbit Cafe', romaji: 'Rabbit Cafe' } } }] }), { status: 200 });
    globalThis.fetch = answer(0.97);
    assert.deepEqual(await animeScene({ mediaType: 'image/png', data: 'AAAA' }), { title: 'Rabbit Cafe', episode: 3, at: '4:32', sure: 97 });
    globalThis.fetch = answer(0.7);
    assert.equal(await animeScene({ mediaType: 'image/png', data: 'AAAA' }), null);
    globalThis.fetch = async () => new Response('', { status: 503 });
    await assert.rejects(nameOfPicture({ mediaType: 'image/png', data: 'AAAA' }), /503/);
  } finally {
    globalThis.fetch = real;
  }
});

await test('scripts count over memory, without private or forgotten lines, and cannot reach out', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jack-script-'));
  const sdb = openDatabase(path.join(dir, 'm.db'));
  const add = (user, text, extra = {}) => sdb.run('INSERT INTO utterances (session_id, ts, kind, user_id, name, guild_id, channel_name, text, redacted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', 's', Date.now(), extra.kind || 'voice', user, user, 'g', extra.channel || 'call', text, extra.redacted || 0);
  for (const [id, name] of [['1', 'rafa'], ['2', 'bia']]) sdb.run('INSERT INTO people (user_id, name, names) VALUES (?, ?, ?)', id, name, JSON.stringify([name, `${name}zinho`]));
  add('1', 'Não, NAO e não'), add('1', 'ok'), add('2', 'não sei'), add('2', 'nãozinho');
  add('2', 'não, segredo', { kind: 'text', channel: 'DM' }), add('2', 'não, esquece', { redacted: 1 });
  const go = (code, more) => runScript({ dbFile: sdb.file, code, ...more });
  assert.equal((await go('print(lines.length, sum(lines, l => times(l.text, "nao")), person("Rafazinho")); print(count(lines, "who"))')).output, '4 4 rafa\n[["rafa",2],["bia",2]]');
  assert.equal((await go('const count = 2;\nreturn count + 1')).output, '3', 'a return, and a name that is also a helper');
  assert.equal((await go('[typeof process, typeof require, typeof fetch, typeof Function("return this")().process].join()')).output, 'undefined,undefined,undefined,undefined');
  const bad = await go('print("oi");\nnope()');
  assert.ok(!bad.ok && /nope.*line 2/.test(bad.error) && bad.output === 'oi');
  assert.match((await go('while (true) {}', { timeoutMs: 300 })).error, /stopped/);
  sdb.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

console.log('\ntranscripts');
await test('transcript search ranks, narrows, forgives spelling, forgets, and keeps private messages out', async () => {
  const mem = new Memory(openDatabase(':memory:'));
  const sid = mem.startSession({ guildId: 'g', channelId: 'vc', channelName: 'Geral', ts: 1000 });
  const say = (i, who, text, extra = {}) => mem.add({ sessionId: sid, ts: 1000 + i * 5000, kind: 'voice', guildId: 'g', channelId: 'vc', channelName: 'Geral', userId: who, name: who, text, ...extra });
  const a = say(1, 'Rafa', 'meu PC novo chegou ontem');
  const b = say(2, 'Bia', 'o meu computador vive travando no jogo, que raiva');
  say(3, 'Rafa', 'reinicia ele, sempre funciona');
  for (let i = 4; i < 40; i++) say(i, 'Leo', `conversa qualquer sobre o pc numero ${i}`);
  const c = say(41, 'Rafa', 'bora jogar Krillion depois');
  const dm = mem.add({ sessionId: sid, ts: 900000, kind: 'text', guildId: 'g', channelId: 'd1', channelName: 'DM', userId: 'Rafa', name: 'Rafa', text: 'segredo: o jogo vive travando' });
  const hit = async (o) => (await mem.searchTranscripts({ context: 0, ...o })).passages.map((p) => [...p.hits]).flat();
  assert.equal((await hit({ query: 'pc travando' }))[0], b); // the rare word outweighs the common one
  assert.ok(!(await hit({ query: 'travando segredo' })).includes(dm));
  assert.deepEqual(await hit({ query: '"pc novo"' }), [a]);
  assert.deepEqual(await hit({ query: 'krilion' }), [c]); // misspelt, still found
  assert.ok((await hit({ query: 'pc', speaker: 'Leo' })).every((id) => id !== a));
  assert.equal((await hit({ query: 'jogar', sort: 'newest' }))[0], c);
  // reading on from where it stopped
  const first = mem.readTranscript({ sessionId: sid, limit: 10 });
  const next = mem.readTranscript({ afterId: first.at(-1).id, limit: 100 });
  assert.equal(first.length + next.length, 40);
  assert.ok(!next.some((l) => l.id === dm));
  assert.equal(mem.readTranscript({ beforeId: next[0].id, limit: 1 })[0].id, first.at(-1).id);
  // what is forgotten leaves the search index too
  const seg = Number(mem.db.run('INSERT INTO segments (session_id, start_ts, end_ts, first_utt, last_utt, title, summary) VALUES (?, ?, ?, ?, ?, ?, ?)', sid, 1000, 300000, a, c, 'PC', 'talk about computers').lastInsertRowid);
  mem.db.run('UPDATE utterances SET segment_id = ? WHERE session_id = ?', seg, sid);
  mem.indexSegment(seg);
  const quoted = (text) => mem.db.get('SELECT count(*) n FROM chunks WHERE instr(text, ?) > 0', text).n;
  assert.equal(quoted('vive travando no jogo'), 2);
  assert.equal(quoted('segredo'), 0);
  mem.redactUtterances([b]);
  assert.equal(quoted('vive travando no jogo'), 0);
  assert.ok(quoted('Krillion') > 0);
});

console.log('\nserver tools');
await test('roles are moved in order, never past his own role or without the power', async () => {
  const { moveInOrder, serverTools } = await import('../src/tools/server.js');
  const ids = (x) => (typeof x === 'string' ? x : x.map((r) => r.id).join(''));
  const list = [...'JABCD'].map((id) => ({ id })); // J is his own role, highest first
  assert.equal(ids(moveInOrder(list, 'C', 'top', { floor: 1 })), 'JCABD');
  assert.equal(ids(moveInOrder(list, 'A', 'below', { otherId: 'C', floor: 1 })), 'JBCAD');
  assert.equal(ids(moveInOrder(list, 'D', 'above', { otherId: 'B', floor: 1 })), 'JADBC');
  assert.equal(ids(moveInOrder(list, 'D', 'up', { steps: 2, floor: 1 })), 'JADBC');
  assert.equal(ids(moveInOrder(list, 'A', 'bottom', { floor: 1 })), 'JBCDA');
  assert.match(moveInOrder(list, 'B', 'above', { otherId: 'J', floor: 1 }), /above my own role/);
  assert.match(moveInOrder(list, 'J', 'bottom', { floor: 1 }), /at or above my own role/);
  assert.match(moveInOrder(list, 'A', 'top', { floor: 1 }), /already there/);

  // the whole tool, on a made-up server: positions sent to Discord count from the bottom
  const role = (id, name, position) => ({ id, name, position, rawPosition: position, editable: position < 4, managed: false, members: new Map(), permissions: { any: () => false } });
  const roles = [role('r4', 'Jack', 4), role('r3', 'Mods', 3), role('r2', 'Gamers', 2), role('r1', 'Novatos', 1)];
  let sent = null;
  const member = (id, powers, top) => ({ id, displayName: id, permissions: { has: () => powers }, roles: { highest: top } });
  const people = { boss: member('boss', true, roles[1]), guest: member('guest', false, roles[3]) };
  const guild = { id: 'g', ownerId: 'someone', roles: { cache: new Map([['g', { id: 'g', position: 0 }], ...roles.map((r) => [r.id, r])]), setPositions: async (p) => (sent = p) }, members: { me: member('jack', true, roles[0]), fetch: async (id) => people[id] } };
  const flatName = (v) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const tool = serverTools({}, { guildOf: () => guild, flat: flatName }).find((x) => x.name === 'manage_roles');
  assert.match(await tool.run({ action: 'move', role: 'novatos', place: 'above', other_role: 'gamers' }, { requester: 'guest', requesterName: 'Leo' }), /Leo does not have the "Manage Roles" power/);
  assert.equal(sent, null);
  assert.match(await tool.run({ action: 'move', role: 'novatos', place: 'above', other_role: 'gamers' }, { requester: 'boss' }), /below "Mods" and above "Gamers"/);
  assert.deepEqual(sent, [{ role: 'r1', position: 2 }, { role: 'r2', position: 1 }]);
  // someone with the power still cannot lift a role over their own
  assert.match(await tool.run({ action: 'move', role: 'novatos', place: 'above', other_role: 'mods' }, { requester: 'boss' }), /Not moved/);
  assert.match(await tool.run({ action: 'delete', role: 'nov' }, { requester: 'boss' }), /exact name/);
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log(failures.map((f) => ` - ${f}`).join('\n'));
  process.exit(1);
}
