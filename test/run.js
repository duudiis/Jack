// Fast checks that need no Discord, no API key and no speech models:  npm test
//
// Covers sentence splitting, the memory store, tool permissions, timers and the full
// consolidation pipeline (with a scripted stand-in model).

import assert from 'node:assert/strict';
process.env.BOT_QUIET = '1';

const { SentenceSplitter, plain } = await import('../src/brain/speaker.js');
const { openDatabase, ftsQuery } = await import('../src/memory/db.js');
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

// ------------------------------------------------------------------ people's homes

await test('google home: each person connects their own, controls it, and shares only what they choose', async () => {
  const { Integrations } = await import('../src/integrations.js');
  const { GoogleHome } = await import('../src/googlehome.js');
  const { Homes } = await import('../src/home.js');
  const { homeTools } = await import('../src/tools/home.js');
  const BIA = '333333333333333333';
  const hdb = openDatabase(':memory:');

  // a pretend Google: two accounts, each with a home of its own
  const light = (id, name, room) => ({ id: `device@${id}`, displayName: name, type: 'GoogleLightDevice', parentIds: [room], metadataId: 'm-light', supportedTraits: ['OnOff', 'LightEffects'] });
  const house = {
    rafa: [
      { id: 'room@q', displayName: 'Quarto', type: 'GoogleRoom' }, { id: 'room@s', displayName: 'Sala', type: 'GoogleRoom' },
      light(1, 'Abajur da Mesa', 'room@q'), light(2, 'Luz do Teto', 'room@q'), light(3, 'Luz da Sala', 'room@s'),
      { id: 'device@4', displayName: 'Ar Condicionado', type: 'AirConditionerDevice', parentIds: ['room@q'], metadataId: 'm-ac' },
      { id: 'device@5', displayName: 'Porta da Frente', type: 'DoorLockDevice', parentIds: ['room@q'], metadataId: 'm-lock' },
      { id: 'scene@6', displayName: 'Cinema', type: 'Scene', metadataId: 'm-scene' },
    ],
    pedro: [light(9, 'Luz do Pedro', 'room@x')],
  };
  const onOff = { commands: { On: {}, Off: {} } };
  const metadata = [
    { id: 'm-light', traits: { OnOff: onOff, LightEffects: { commands: { ActivateEffect: { parameters: { effect: { required: true, numberParameter: { allowedValues: { values: [{ value: 1, synonyms: ['candle'] }, { value: 2, synonyms: ['fire', 'fogo'] }] } } } } } } } } },
    { id: 'm-ac', traits: { OnOff: onOff, Thermostat: { commands: { SetTemperature: { parameters: { celsius: { required: true, unit: 'C', numberParameter: { allowedRange: { min: 16, max: 30 } } } } } } } } },
    { id: 'm-lock', traits: { DoorLock: { commands: { Lock: {} } } } },
    { id: 'm-scene', traits: { Scene: { commands: { Activate: {} } } } },
  ];
  const ran = [];
  const revoked = [];
  let old = null; // an access token Google no longer takes
  let refreshes = 0;
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });
  const google = async (url, init) => {
    if (url.endsWith('/revoke')) return revoked.push(new URLSearchParams(init.body).get('token')), json({});
    if (url.endsWith('/token')) {
      const p = new URLSearchParams(init.body);
      if (p.get('grant_type') === 'refresh_token') return json({ access_token: `${p.get('refresh_token').slice(2)}:${++refreshes}`, expires_in: 3600 });
      return json({ access_token: `${p.get('code')}:0`, refresh_token: `r-${p.get('code')}`, expires_in: 3600 });
    }
    const token = init.headers.Authorization.slice(7);
    if (token === old) return json({ error: { message: 'expired' } }, 401);
    const mine = house[token.split(':')[0]];
    const { name, arguments: a } = JSON.parse(init.body).params;
    const only = a.filter?.resourceIds || a.resourceSearch?.resourceIds;
    const list = mine.filter((r) => !only || only.includes(r.id));
    const out = {
      list_homes: () => ({ structures: [{ structureId: 'h', displayName: 'Casa' }] }),
      list_home_resources: () => ({ resources: list, ...(a.view === 'VIEW_FULL' ? { resourceMetadata: metadata } : {}) }),
      list_home_states: () => ({ states: list.map((r) => ({ id: r.id, displayName: r.displayName, traits: { OnOff: { state: { onOff: true } } } })) }),
      run_home_actions: () => ({ homeActionResponses: a.homeActionRequests.map((q) => (ran.push({ who: token.split(':')[0], ...q }), mine.some((r) => r.id === q.id) ? { id: q.id, response: {} } : { id: q.id, error: { message: 'not yours' } })) }),
    }[name]();
    return json({ jsonrpc: '2.0', id: 1, result: { structuredContent: out } });
  };

  const integrations = new Integrations(hdb, { port: 18989 }).add(new GoogleHome({ clientId: 'id', clientSecret: 'secret', fetcher: google }));
  const homes = new Homes(hdb, integrations);
  integrations.onChange = (e) => (homes.forget(e.userId), e.type === 'disconnected' && homes.revokeAll(e.userId));
  const dms = [];
  const known = { rafa: RAFA, pedro: PEDRO, bia: BIA };
  const names = { [RAFA]: 'Rafa', [PEDRO]: 'Pedro', [BIA]: 'Bia' };
  const happ = {
    integrations, homes, memory: { personName: (id) => names[id], entity: () => null }, findUser: async (ref) => known[String(ref).toLowerCase()] || null,
    client: { users: { fetch: async (id) => ({ send: async (text) => dms.push({ id, text }) }) } },
  };
  const reg = new ToolRegistry().add(homeTools(happ));
  const as = (id, extra = {}) => ({ ...ctxOf(id, names[id]), ...extra });
  const go = async (name, inp, ctx) => (await reg.run({ id: 't', name, input: inp }, ctx));
  const moved = () => ran.splice(0).map((q) => `${q.who} ${q.id} ${q.command}${q.parameters && Object.keys(q.parameters).length ? ` ${JSON.stringify(q.parameters)}` : ''}`);

  // --- signing in: anyone can start it, the link goes only to them, and only they can finish it
  assert.match((await go('home_control', { kind: 'light', command: 'off' }, as(RAFA))).content, /has not connected/);
  const asked = await go('connect_account', {}, as(RAFA));
  assert.match(asked.content, /private message/);
  assert.doesNotMatch(asked.content, /https?:/); // the model never sees the link
  assert.equal(dms[0].id, RAFA);
  const stateOf = (dm) => new URL(dm.text.match(/<(https:[^>]+)>/)[1]).searchParams.get('state');
  const back = (state, code) => `http://127.0.0.1:18989/oauth/callback?state=${state}&code=${code}`;
  assert.match(await integrations.takeMessage(PEDRO, back(stateOf(dms[0]), 'pedro')), /não vale mais/); // somebody else's sign-in
  assert.equal(await integrations.takeMessage(RAFA, 'oi, tudo bem?'), null);
  // on this PC: the page says whose Discord account it is for, and connects only after a click
  const shown = await (await fetch(back(stateOf(dms[0]), 'rafa'))).text();
  assert.match(shown, /<b>Rafa<\/b>/);
  assert.equal(homes.status(RAFA), null);
  const clicked = await fetch('http://127.0.0.1:18989/oauth/confirm', { method: 'POST', body: new URLSearchParams({ state: stateOf(dms[0]) }) });
  assert.equal(clicked.status, 200);
  assert.equal(homes.status(RAFA), 'connected');
  // from another device: the address pasted in private
  await go('connect_account', {}, as(PEDRO));
  assert.match(await integrations.takeMessage(PEDRO, `aqui: ${back(stateOf(dms[1]), 'pedro')}`), /tá conectado/);
  assert.match(await integrations.takeMessage(PEDRO, back(stateOf(dms[1]), 'pedro')), /não vale mais/); // good for one use
  assert.doesNotMatch(JSON.stringify(hdb.all('SELECT * FROM integrations')), /r-rafa|r-pedro/); // encrypted

  // --- controlling
  await go('home_control', { kind: 'light', room: 'quarto', command: 'off' }, as(RAFA));
  assert.deepEqual(moved(), ['rafa device@1 OnOff.Off', 'rafa device@2 OnOff.Off']);
  assert.match((await go('home_control', { what: ['ar'], command: '23C' }, as(RAFA))).content, /Thermostat\.SetTemperature\(celsius: number 16 to 30 \[C\]\)/); // a wrong guess teaches the right one
  assert.match((await go('home_control', { what: ['ar'], command: 'Thermostat.SetTemperature', params_json: '{"celsius":50}' }, as(RAFA))).content, /cannot be 50/);
  assert.deepEqual(moved(), []);
  await go('home_control', { what: ['ar condicionado'], command: 'Thermostat.SetTemperature', params_json: '{"celsius":23}' }, as(RAFA));
  await go('home_control', { what: ['abajur'], command: 'ActivateEffect', params_json: '{"effect":"Fire"}' }, as(RAFA));
  await go('home_control', { what: ['cinema'], command: 'on' }, as(RAFA));
  assert.deepEqual(moved(), ['rafa device@4 Thermostat.SetTemperature {"celsius":23}', 'rafa device@1 LightEffects.ActivateEffect {"effect":2}', 'rafa scene@6 Scene.Activate']);
  assert.match((await go('home_devices', {}, as(RAFA))).content, /Abajur da Mesa \[light, Quarto\]: OnOff\.onOff=true/);
  old = 'rafa:0'; // Google drops the token early: it is renewed and the command still runs
  assert.equal((await go('home_control', { what: ['abajur'], command: 'on' }, as(RAFA))).isError, false);
  assert.equal(refreshes, 1);
  moved();

  // --- nobody else, not even through somebody's turn; "my lights" is always the asker's own home
  assert.match((await go('home_control', { whose: 'Rafa', kind: 'light', command: 'off' }, as(PEDRO))).content, /no permission/);
  assert.match((await go('home_control', { whose: 'Pedro', kind: 'light', command: 'off' }, as(RAFA))).content, /no permission/); // Rafa owns the bot, not Pedro's home
  assert.equal((await go('home_control', { kind: 'light', command: 'off' }, as(RAFA, { alsoAsked: new Set([BIA]) }))).isError, true);
  assert.equal((await go('home_control', { kind: 'light', command: 'off' }, { ...as(RAFA), requester: null })).isError, true);
  assert.deepEqual(moved(), []);
  await go('home_control', { kind: 'light', command: 'off' }, as(PEDRO));
  assert.deepEqual(moved(), ['pedro device@9 OnOff.Off']);

  // --- sharing one lamp, a room, everything, with one person or anyone
  assert.match((await go('share_home', { action: 'allow', people: ['Bia'], things: ['abajur'] }, as(BIA))).content, /no Google Home connected/);
  assert.match((await go('share_home', { action: 'allow', people: ['Bia'], things: ['abajur'] }, as(RAFA, { alsoAsked: new Set([BIA]) }))).content, /Not done/);
  assert.match((await go('share_home', { action: 'allow', people: ['Bia'], things: ['abajur'] }, as(RAFA))).content, /Allowed: Bia .*Abajur da Mesa/);
  await go('home_control', { what: ['abajur'], command: 'off' }, as(BIA));
  assert.deepEqual(moved(), ['rafa device@1 OnOff.Off']);
  const denied = await go('home_control', { what: ['luz do teto'], command: 'off' }, as(BIA));
  assert.equal(denied.isError, true);
  assert.doesNotMatch(denied.content, /Porta|Sala/); // what was not shared is not even named
  assert.equal((await go('home_devices', {}, as(BIA))).content.split('\n').length, 2);
  await go('share_home', { action: 'allow', people: ['anyone'], things: ['quarto'] }, as(RAFA));
  await go('home_control', { room: 'quarto', what: ['all'], command: 'off' }, as(BIA));
  assert.deepEqual(moved(), ['rafa device@1 OnOff.Off', 'rafa device@2 OnOff.Off', 'rafa device@4 OnOff.Off']);
  assert.match((await go('home_control', { what: ['porta da frente'], command: 'Lock' }, as(BIA))).content, /nothing called/); // locks are shared by name only
  assert.match((await go('share_home', { action: 'revoke', people: ['Bia'] }, as(RAFA))).content, /Still allowed: anyone: Quarto/);
  await go('share_home', { action: 'revoke', people: ['anyone'], things: ['quarto'] }, as(RAFA));
  assert.equal((await go('home_control', { what: ['abajur'], command: 'off' }, as(BIA))).isError, true);
  assert.deepEqual(moved(), []);

  // --- disconnecting ends it, for them and for everyone they had shared with
  await go('share_home', { action: 'allow', people: ['Bia'], things: ['all'] }, as(RAFA));
  assert.match((await go('connect_account', { action: 'disconnect' }, as(RAFA))).content, /Disconnected/);
  assert.deepEqual(revoked, ['r-rafa']);
  assert.equal(homes.status(RAFA), null);
  assert.equal(homes.grants(RAFA).length, 0);
});

await test('who has a say: merged turns and triggers changed by someone else keep their people', async () => {
  const { Session } = await import('../src/brain/session.js').then((m) => ({ Session: m.CallSession || m.Session || Object.values(m).find((v) => v?.prototype?.mergeWaiting) }));
  const [merged] = Session.prototype.mergeWaiting([{ at: 1, reason: 'a', requester: { userId: PEDRO } }, { at: 2, reason: 'b', requester: { userId: RAFA } }]);
  assert.equal(merged.requester.userId, RAFA);
  assert.ok(merged.alsoAsked.includes(PEDRO));

  const { triggerTools } = await import('../src/tools/triggers.js');
  const list = [];
  const triggers = {
    on: () => list, get: (id) => list.find((t) => t.id === id), describe: (t) => t.phrase,
    add: (t) => (list.push({ ...t, id: 1 }), list[0]), change: (id, p) => Object.assign(list[0], p),
  };
  const treg = new ToolRegistry().add({ name: 'some_tool', description: 'x', schema: input({}), run: async () => 'ok' });
  const [tool] = triggerTools({ triggers, registry: treg, memory, settings });
  await tool.run({ action: 'add', phrase: 'boa noite', does: 'tool', tool: 'some_tool', input_json: '{}' }, ctxOf(RAFA, 'Rafa'));
  assert.equal(list[0].by, RAFA);
  await tool.run({ action: 'change', number: 1, who: ['anyone'] }, ctxOf(PEDRO, 'Pedro'));
  assert.equal(list[0].by, PEDRO); // it no longer acts in Rafa's name
});

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log(failures.map((f) => ` - ${f}`).join('\n'));
  process.exit(1);
}
