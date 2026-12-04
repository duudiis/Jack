// A simulated call, end to end, with everything real except Discord:  npm run sim
//
// Friends' lines are spoken by the TTS engine in different voices, go through real speech
// recognition, the real gate and brain (costs a few cents), real tools and the real speaking
// logic. A fake voice channel plays the audio in real time so interruption can be tested.
// Afterwards the call is consolidated into memory and searched.

import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

const { DATA, cfg } = await import('../src/config.js');
const { Session } = await import('../src/brain/session.js');
const { LLM } = await import('../src/llm/index.js');
const { consolidateSession } = await import('../src/memory/consolidate.js');
const { openDatabase } = await import('../src/memory/db.js');
const { Memory } = await import('../src/memory/store.js');
const { Settings } = await import('../src/settings.js');
const { SpeechService } = await import('../src/speech.js');
const { memoryTools } = await import('../src/tools/memory.js');
const { ToolRegistry } = await import('../src/tools/registry.js');
const { speechTools } = await import('../src/tools/speech.js');
const { Timers, timerTools } = await import('../src/tools/timers.js');
const { webTools } = await import('../src/tools/web.js');
const { sleep } = await import('../src/util.js');

const RAFA = { id: '111111111111111111', name: 'Rafa', voice: 'marcos-rudaski' };
const PEDRO = { id: '222222222222222222', name: 'Pedro', voice: 'ana-florence' };
const N = cfg.name;

class FakeVoice extends EventEmitter {
  constructor() {
    super();
    this.current = null;
    this.lastVoicedAt = 0;
    this.played = [];
  }
  get speaking() {
    return this.current != null;
  }
  talkers() {
    return [];
  }
  quietFor() {
    return Date.now() - this.lastVoicedAt;
  }
  listen() {}
  unlisten() {}
  leave() {
    this.stop();
  }
  /** Plays a feed in real time: time passes as audio arrives, and it waits if the feed runs dry. */
  playStream(feed) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      let stalls = 0;
      let over = false;
      const finish = (completed) => {
        if (over) return;
        over = true;
        clearInterval(timer);
        this.current = null;
        this.played.push({ durationMs: feed.ms, completed, stalls });
        if (stalls) this.stalled = (this.stalled || 0) + stalls * 20;
        resolve({ completed, playedMs: Date.now() - t0 });
      };
      let position = 0; // ms of audio played so far
      const timer = setInterval(() => {
        if (position + 20 <= feed.ms) position += 20;
        else if (feed.ended) finish(true);
        else stalls++; // playback caught up with generation: a gap the listener would hear
      }, 20);
      this.current = { finish };
    });
  }
  stop() {
    this.current?.finish(false);
  }
}

const fakeAwareness = {
  topic: null,
  members: () => [RAFA, PEDRO].map((p) => ({ id: p.id, name: p.name, muted: false, deaf: false, streaming: false, video: false, playing: p === RAFA ? 'VALORANT, Competitive' : null, game: null, listening: p === PEDRO ? 'Sweater Weather by The Neighbourhood' : null })),
  snapshot() {
    return `In the call: Rafa (playing VALORANT, Competitive), Pedro (listening to Sweater Weather by The Neighbourhood).${this.topic ? ` Current topic: ${this.topic}.` : ''}`;
  },
};

const dbFile = path.join(DATA, 'sim.db');
for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) fs.rmSync(f, { force: true });
const db = openDatabase(dbFile);
const speech = new SpeechService();
const memory = new Memory(db, speech);
const settings = new Settings(db);
const llm = new LLM();
const app = { db, memory, speech, settings, llm, ownerId: RAFA.id, session: null, sendText: async (ch, text) => (console.log(`   [text posted] ${text}`), { id: String(Date.now()) }) };
app.timers = new Timers(db, async (t) => app.session?.onTimer(t));
app.registry = new ToolRegistry().add(webTools(), timerTools(app), speechTools(app), memoryTools(app));

console.log('starting the speech service...');
await speech.start();
await speech.ready(['embed', 'tts', 'stt']);

const io = new FakeVoice();
const session = new Session(app, { io, awareness: fakeAwareness, guildId: 'g1', guildName: 'Os Parças', channelId: 'c1', channelName: 'Geral', homeChannel: { id: 'c1', name: 'Geral' } });
app.session = session;
await session.start();

/** One friend says a line: synthesised in their voice, then heard through the normal path. */
async function say(person, text, { wait = true } = {}) {
  const { pcm } = await speech.tts(text, { voice: person.voice, speed: 1.05 });
  const stereo = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
  const mono = Buffer.alloc(Math.floor(stereo.length / 6) * 2);
  for (let i = 0; i < mono.length / 2; i++) mono.writeInt16LE(Math.round((stereo[i * 6] + stereo[i * 6 + 2] + stereo[i * 6 + 4]) / 3), i * 2);
  const durationMs = Math.round(pcm.length / 192);
  const startedAt = Date.now() - durationMs;
  io.lastVoicedAt = Date.now();
  console.log(`\n> ${person.name} says: "${text}"`);
  const t0 = Date.now();
  const p = session.onUtterance({ userId: person.id, pcm: mono, startedAt, endedAt: Date.now(), voicedMs: durationMs, overBot: io.speaking });
  if (!wait) return p;
  await p;
  await settle();
  const bot = session.recent.filter((l) => l.kind === 'bot' && l.ts >= startedAt).map((l) => l.text);
  console.log(bot.length ? `< ${N}: "${bot.join(' ')}"   [${Date.now() - t0} ms including playback]` : `< ${N} stays quiet   [${Date.now() - t0} ms]`);
}

/** Wait until no turn is running and nothing is queued. */
async function settle() {
  for (let i = 0; i < 400; i++) {
    if (!session.turn && !session.queued.length && !session.dirty) return;
    await sleep(50);
  }
}

await say(PEDRO, 'Cara, esse jogo tá bizarro hoje, não acerto um tiro.');
await say(RAFA, `${N}, bota um timer de dez minutos pra pizza.`);
await say(RAFA, 'Na real, faz quinze minutos.');
console.log('   timers now:', app.timers.pending().map((t) => `"${t.label}" in ${Math.round((t.fire_at - Date.now()) / 60000)}m`).join(', ') || 'none');
await say({ ...PEDRO, voice: 'gilberto-mathias' }, `${N}, who won the World Cup in 2002?`);
await say(RAFA, 'Mano, eu comecei no emprego novo na Nubank essa semana, tô morrendo de sono.');
await say(PEDRO, 'Vamos dar lock in nessa partida, galera, lock in.');

// speaking while working: a web lookup and a memory lookup should each come with a spoken line first
await say(PEDRO, `${N}, pesquisa aí qual é a população de Florianópolis hoje.`);
await say(PEDRO, `${N}, você lembra onde o Rafa disse que tá trabalhando?`);

// a reminder tied to an event instead of a time
await say(RAFA, `${N}, me lembra de beber água quando eu começar a jogar Valorant.`);
console.log('   waiting:', app.timers.pending().map((t) => `"${t.label}"${t.watch ? ` on ${t.watch.event}${t.watch.match ? ` (${t.watch.match})` : ''}` : ''}`).join(', ') || 'none');
console.log('\n> (Discord reports: Rafa started playing VALORANT)');
const before = Date.now();
await app.timers.happened('starts_playing', RAFA.id, { value: 'VALORANT, Competitive', previous: '' });
await sleep(300);
await settle();
console.log(`< ${N}: "${session.recent.filter((l) => l.kind === 'bot' && l.ts >= before).map((l) => l.text).join(' ')}"`);

// interruption: ask for something long, then talk over the answer
const asking = say(RAFA, `${N}, me explica em detalhes como funciona um motor a combustão.`, { wait: false });
for (let i = 0; i < 300 && !io.speaking; i++) await sleep(50);
await sleep(1800);
console.log('\n> Pedro talks over him');
io.lastVoicedAt = Date.now();
io.emit('talking', { userId: PEDRO.id, voicedMs: 2000 });
await asking;
await settle();
const last = session.recent.filter((l) => l.kind === 'bot').at(-1);
console.log(`< ${N} was cut off after: "${last?.text}"`);
console.log(`   unsaid kept for later: ${session.unsaid ? `"${session.unsaid.text.slice(0, 120)}..."` : 'nothing'}`);
await say(PEDRO, `Deixa pra lá, ${N}, a gente tá no meio da partida.`);
await say(PEDRO, `${N}, fala mais devagar e troca pra voz da Dora.`);
console.log(`   settings now: ${settings.describe()}`);

console.log('\n--- gate decisions ---');
for (const g of db.all('SELECT g.decision, g.kind, g.confidence, g.reason, g.spoke, u.text FROM gate_log g JOIN utterances u ON u.id = g.utt_id ORDER BY g.id')) {
  console.log(`  ${g.decision}/${g.kind} ${Number(g.confidence).toFixed(2)} ${g.spoke ? 'SPOKE' : 'quiet'}  "${g.text.slice(0, 60)}"  (${g.reason})`);
}

console.log('\n--- ending the call and consolidating ---');
app.timers.stop();
session.stop('simulation over');
const report = await consolidateSession({ memory, llm }, session.id);
console.log('report:', JSON.stringify(report));
console.log('stats:', JSON.stringify(memory.stats()));
console.log('\ncore index:\n' + memory.coreIndex());
console.log('\nfacts:');
for (const f of db.all("SELECT e.name, f.statement FROM facts f JOIN entities e ON e.slug = f.subject WHERE f.status = 'current'")) console.log(`  [${f.name}] ${f.statement}`);
console.log('\nslang:', memory.lexicon().map((l) => `${l.term} [${l.lang}] = ${l.meaning} (x${l.count})`).join(' | ') || 'none');
console.log('\nsearch "where does Rafa work now?":');
for (const h of await memory.search('where does Rafa work now?', { limit: 4 })) console.log('  -', memory.formatHit(h, 160));

await speech.stop();
db.close();
process.exit(0);
