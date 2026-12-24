// One voice call, start to finish: hears lines, decides whether to speak, replies, remembers.
//
// The conversation sent to the model is append-only. Lines people say pile up in `pending` and are
// sent as one batch the next time the bot gets a turn, so staying quiet costs nothing.

import { cfg, nameRegex } from '../config.js';
import { mentions, scanNames, wornBits } from '../memory/bits.js';
import { segmentNext } from '../memory/scribe.js';
import { clock, estimateTokens, humanDuration, logger, truncate, withTimeout } from '../util.js';
import { retireImages } from '../llm/images.js';
import { loadImages } from '../vision.js';
import { describeUsage, newUsage, runLoop } from './loop.js';
import { gateSystem, gateUser, parseGate, preamble, systemPrompt } from './prompts.js';
import { SentenceSplitter, Speaker, isBackchannel, plain, PASS } from './speaker.js';

const log = logger('session');
// real words that speech recognition writes in place of his name: they count only where a name is called
const MAYBE_NAME = cfg.heardAs?.maybe?.length ? new RegExp(`(?<![\\p{L}\\p{N}])(${cfg.heardAs.maybe.join('|')})(?![\\p{L}\\p{N}])`, 'giu') : null;
const CALLING = /^(ô|ó|oh|ou|ei|ey|hey|oi|fala|valeu|obrigado|obrigada|né|tá|ta|beleza|favor|aí|cara|mano|ok|okay|então|mas|but|so)$/iu;
const FILLERS = { pt: ['Pera aí.', 'Deixa eu ver.', 'Um segundo.', 'Já vejo.'], en: ['One sec.', 'Let me check.', 'Hang on.'] };
// what he says when a tool has kept him silent for a while, by what he is busy with
const STILL = {
  pt: {
    web: ['Ainda tô procurando, pera.', 'O site tá demorando pra abrir.', 'Quase, tô lendo aqui.', 'Tô passando pelas páginas ainda.', 'Mais um clique e eu chego lá.'],
    memory: ['Tô puxando da memória, pera.', 'Ainda tô lembrando.', 'Tô voltando nas conversas antigas.'],
    music: ['O Nifty tá demorando, pera.', 'Ainda tô procurando a música.', 'Tô achando a faixa certa.'],
    file: ['Ainda tô mexendo nisso, pera.', 'Quase pronto.', 'Tô montando ainda, falta pouco.', 'Tô escrevendo o resto.', 'Ajeitando os detalhes aqui.'],
    any: ['Só mais um pouquinho.', 'Tá quase.', 'Ainda tô nisso.', 'Calma que tá indo.', 'Se quiser mudar algo, fala que eu ajusto.', 'Tô terminando.'],
  },
  en: {
    web: ['Still looking, hang on.', 'The page is taking a while.', 'Almost, just reading it.', 'Still clicking through.'],
    memory: ['Still digging through my memory.', 'Hang on, it is coming back to me.'],
    music: ['Nifty is taking a moment.', 'Still looking for the song.'],
    file: ['Still working on it.', 'Nearly done.', 'Still putting it together.', 'Writing the rest of it.'],
    any: ['Just a bit longer.', 'Almost there.', 'Still on it.', 'It is coming along.', 'Tell me if you want anything changed.'],
  },
};
const busyWith = (name) =>
  /^music_/.test(name) ? 'music'
    : /^(web_search|read_webpage|browser_|search_images|reverse_image|steam_|game_night)/.test(name) ? 'web'
      : /^(search_memory|search_transcripts|find_mentions|read_transcript|get_page|timeline|list_sessions|deep_recall|run_script)/.test(name) ? 'memory'
        : /^(edit_image|edit_document|convert_file|read_file|view_image|kith_view|generate_image)/.test(name) ? 'file' : 'any';
const sameWord = (a, b) => a.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') === b.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const SENTENCE_END = /[.!?…]["'”)]?$/;
const pick = (list) => list[Math.floor(Math.random() * list.length)];
// "you" in the singular, as a word of its own ("vocês" is the whole group, not the bot)
const SECOND_PERSON = /(?<!\p{L})(você|voce|vc|cê|tu|teu|tua|contigo|you|your|yours|you're|youre)(?!\p{L})/iu;
// words a sentence does not end on: after one of these, the speaker is only pausing
const DANGLING = new Set(
  'e mas que porque pra para por de do da dos das no na nos nas em com sem o a os as um uma se tipo então aí ou quando como onde meu minha seu sua the an and but so because to of for with or if when that like my your is are was'.split(' '),
);

export class Session {
  /**
   * @param app {memory, llm, speech, settings, registry, ownerId, timers}
   * @param opts {io, awareness, guildId, guildName, channelId, channelName, homeChannel}
   */
  constructor(app, opts) {
    this.app = app;
    Object.assign(this, opts);
    this.speaker = new Speaker({ io: this.io, speech: app.speech, settings: app.settings, memory: app.memory });
    this.nameRe = nameRegex(app.settings.get('aliases'));
    this.conversation = [];
    this.pending = []; // lines not yet sent to the model
    this.recent = []; // last lines, for the gate and for recall
    this.recalled = new Set();
    this.langOf = new Map();
    this.turn = null;
    this.queued = [];
    this.dirty = null; // newest human line that arrived while a turn was running
    this.decideSeq = 0;
    this.lastBotSpokeAt = 0;
    this.lastUnpromptedAt = 0;
    this.lastWasUnprompted = false;
    this.lastHumanAt = 0;
    this.lastModelAt = 0;
    this.quietUntil = 0;
    this.penalty = 0; // temporary chattiness reduction after being shut up or talked over
    this.interruptions = [];
    this.unsaid = null;
    this.usage = newUsage(); // the brain's token usage over the call
    this.partners = new Map(); // user id -> when the bot last answered them out loud
    this.lastSpokenLine = null; // the bot's latest spoken line
    this.held = null; // {userId, name, requester, at}: an answer held back because that person kept talking
    this.missed = []; // what people said while a turn was running
    this.focus = null; // {users, what, until}: an ongoing game or back-and-forth with specific people
    this.lastAddressee = null;
    this.sinceSegment = 0;
    this.lastSegmentAt = Date.now();
    this.segmenting = false;
    this.lastNow = '';
    this.active = false;
  }

  get memory() {
    return this.app.memory;
  }

  people() {
    return this.awareness?.members() || [];
  }

  nameOf(userId) {
    return this.people().find((p) => p.id === userId)?.name || this.memory.personName(userId) || 'someone';
  }

  async start() {
    const { memory, settings } = this.app;
    this.id = memory.startSession({ guildId: this.guildId, channelId: this.channelId, channelName: this.channelName });
    for (const p of this.people()) memory.seePerson(p);
    this.system = systemPrompt({ hidden: this.app.llm.looksUpTools?.('brain') ? this.app.registry.hiddenGroups() : [] });
    this.gateSystem = gateSystem({});
    // the briefing never changes during the call, so it is cached on its own (see rollOverIfNeeded)
    this.conversation = [{ role: 'user', text: preamble({ memory, session: this, people: this.people(), settings, ownerId: this.app.ownerId }), cache: true }];
    this.active = true;
    this.io.on('utterance', (u) => this.onUtterance(u).catch((e) => log.error('utterance failed:', e)));
    // quick endpointing: recognition starts at the first short pause instead of after a long silence
    this.probes = new Map(); // userId -> the utterance currently being considered
    this.io.on('pause', (p) => this.onPause(p).catch((e) => log.error('utterance failed:', e)));
    this.io.on('resumed', ({ userId, id }) => {
      const rec = this.probes.get(userId);
      if (rec?.id !== id) return;
      rec.cancelled = true;
      if (rec.res && !rec.done) this.keepPause(rec);
    });
    // long speeches are followed while they last, in pieces (see heardSoFar)
    this.live = new Map(); // userId -> the latest reading of what they are in the middle of saying
    this.saying = new Map(); // userId -> {texts, line}: pieces of theirs already written down, with more to come
    this.liveNext = new Map(); // readings waiting for their turn, the newest per person
    this.io.on('growing', (p) => {
      this.liveNext.set(p.userId, p);
      this.pumpLive().catch((e) => log.debug('live reading:', e.message));
    });
    this.io.on('dropped', ({ userId }) => this.closeSaying(userId));
    this.io.on('end', ({ userId, id }) => {
      const rec = this.probes.get(userId);
      if (!rec || rec.id !== id || rec.cancelled) return;
      rec.ended = true;
      if (rec.res) this.finalize(rec);
    });
    // If the person the bot is about to answer starts talking again before it has made a sound,
    // they were not finished: drop that answer and wait for the whole thing.
    this.io.on('talking', ({ userId, voicedMs }) => {
      const t = this.turn;
      if (!t || t.dropped || t.requesterId !== userId || t.reply?.result.startedAt) return;
      // only a real continuation counts: clear speech (not a breath or a laugh) right after they paused.
      // Later than that, the answer is kept and simply waits for a gap.
      if (voicedMs < cfg.behavior.continueVoicedMs || Date.now() - t.startedAt > cfg.behavior.continueWindowMs) return;
      t.dropped = true;
      t.abort.abort();
      t.reply?.cancel();
      // The answer is owed, not cancelled: it is given as soon as they finish (see answerHeld).
      if (t.direct && t.requester) {
        this.held = { userId, name: t.requester.name || this.nameOf(userId), requester: t.requester, at: Date.now() };
        clearTimeout(this.heldTimer);
        this.heldTimer = setTimeout(() => this.heldCheck(), cfg.behavior.heldWaitMs);
      }
    });
    this.addLine({ kind: 'event', text: `You joined the call. ${this.awareness?.snapshot() || ''}`.trim() });
    this.app.steamWatch?.(this).catch((e) => log.debug('steam watch:', e.message)); // who is in which game, per Steam
    this.app.kithWatch?.(this).catch((e) => log.debug('kith watch:', e.message)); // who is on Kith, and who is sharing
    this.housekeeping = setInterval(() => this.tick().catch((e) => log.debug('tick:', e.message)), 30000);
    log.info(`session ${this.id} started in "${this.channelName}" (brain ${this.app.llm.describe('brain')}, gate ${this.app.llm.describe('gate')})`);
    return this;
  }

  /** Leaves the call and closes the session. Fast: heavy summarising happens afterwards. */
  stop(reason = 'left') {
    if (!this.active) return;
    this.active = false;
    clearInterval(this.housekeeping);
    clearTimeout(this.heldTimer);
    this.gateAbort?.abort();
    this.turn?.abort.abort();
    this.speaker.active?.cancel();
    this.addLine({ kind: 'event', text: `You left the call (${reason}).`, pend: false });
    this.io.leave();
    this.memory.endSession(this.id);
    log.info(`session ${this.id} ended after ${humanDuration(Date.now() - this.memory.session(this.id).started_at)}`);
    if (this.usage.requests) log.info(`brain usage this call: ${describeUsage(this.usage, this.app.llm.role?.('brain'))} (not counting the turn check, memory work or cache keep-alives)`);
  }

  // ------------------------------------------------------------------ lines

  addLine({ kind, text, userId = null, name = null, ts = Date.now(), endTs = null, lang = null, meta = null, channelId, channelName, msgId = null, pend = true }) {
    const row = { kind, text, user_id: userId, name, ts, channel_name: channelName ?? this.channelName, channel_id: channelId ?? this.channelId, msg_id: msgId, meta };
    const id = this.memory.add({
      sessionId: this.id, guildId: this.guildId, kind, text, userId, name, ts, endTs, lang, meta, msgId,
      channelId: channelId ?? this.channelId, channelName: row.channel_name, present: this.people().map((p) => p.id),
    });
    if (id == null) return null;
    const line = { id, kind, text, userId, name, ts, str: this.memory.formatLine(row, { msg: true }) };
    this.recent.push(line);
    if (this.recent.length > 80) this.recent.shift();
    if (pend) {
      // what was said first is read first, also when it took longer to say or to transcribe
      let at = this.pending.length;
      if (kind === 'voice') {
        for (; at > 0; at--) {
          const before = this.recent.findLast((l) => l.str === this.pending[at - 1]);
          if (before?.kind !== 'voice' || before.ts <= ts) break;
        }
      }
      this.pending.splice(at, 0, line.str);
    }
    if (kind === 'voice' || kind === 'text' || kind === 'bot') this.sinceSegment++;
    return line;
  }

  /**
   * Keeps count of the names and references he brings up in this call, and tells him when one is
   * wearing thin: a joke that comes back again and again stops being one.
   */
  countBits(spoken) {
    const counts = (this.bits ||= new Map());
    const here = new Set(this.people().flatMap((p) => String(p.name).toLowerCase().split(/\s+/)));
    const worn = wornBits(this.memory);
    const terms = new Map(scanNames(spoken).refs.map((t) => [t.toLowerCase(), t]));
    for (const w of worn) if (mentions(spoken, w.term)) terms.set(w.term.toLowerCase(), w.term);
    for (const [key, term] of terms) {
      const n = (counts.get(key) || 0) + 1;
      counts.set(key, n);
      const old = worn.some((w) => w.term.toLowerCase() === key);
      // naming someone who is in the call, or himself, is just talking
      if (!old && (here.has(key) || this.nameRe.test(term))) continue;
      if (old ? n !== 2 && n !== 4 : n !== 3 && n !== 6) continue;
      const theirs = this.memory.db.all("SELECT text FROM utterances WHERE session_id = ? AND kind IN ('voice', 'text')", this.id).filter((l) => mentions(l.text, term)).length;
      if (n <= 2 * theirs) continue; // they are the ones on about it
      this.note(`You have now brought up "${term}" ${n} times in this call${theirs ? `, the others ${theirs}` : ', and nobody else has'}${old ? ', and it is one you had already worn out lately' : ''}. Leave it alone from here unless someone else raises it.`);
    }
  }

  note(text) {
    this.memory.add({ sessionId: this.id, guildId: this.guildId, kind: 'note', text, channelId: this.channelId, channelName: this.channelName });
    this.pending.push(`[note] ${text}`);
  }

  // ------------------------------------------------------------------ input

  async onUtterance(u) {
    if (!this.active) return;
    const { speech, settings } = this.app;
    const name = this.nameOf(u.userId);
    let res;
    try {
      res = await speech.stt(u.pcm, { lock: settings.get('languageLock'), prior: this.langOf.get(u.userId) || null, prompt: this.sttPrompt() });
    } catch (e) {
      log.warn('speech recognition failed:', e.message);
      return;
    }
    if (!this.active) return;
    if (!res.text) {
      if (this.held?.userId === u.userId) this.answerHeld(); // what made him hold back was not words
      return;
    }
    await this.accept(u, res);
  }

  /**
   * The bot held an answer back because the person kept talking. Now they are done: answer.
   * @param line what they went on to say, or null if nothing more came (a laugh, a noise, silence)
   */
  answerHeld(line = null) {
    const h = this.held;
    if (!h) return false;
    this.held = null;
    clearTimeout(this.heldTimer);
    if (!this.active || Date.now() - h.at > 45000) return false;
    this.logGate(line || h.requester, { decision: 'respond', kind: 'followup', confidence: 0.9, reason: line ? 'they finished talking' : 'nothing more came' }, true);
    this.requestTurn({
      reason: line
        ? `${h.name} has now finished what they were saying to you. You held your answer back because they were still talking, so their message is spread over their last lines above: read them as one and answer the whole thing.`
        : `${h.name} was speaking to you, you held your answer back because it sounded like they were going on, and nothing more came. Answer what they said (their last lines above).`,
      requester: line || h.requester,
      direct: true,
    });
    return true;
  }

  /** Safety net: if no further line ever arrives from the person the bot is holding for, answer anyway. */
  heldCheck() {
    if (!this.held || !this.active) return;
    const probe = this.probes?.get(this.held.userId);
    const busy = this.io.talkers?.().includes(this.held.userId) || (probe && !probe.done && !probe.cancelled);
    if (busy) this.heldTimer = setTimeout(() => this.heldCheck(), 1200); // still talking or being transcribed
    else this.answerHeld();
  }

  // ------------------------------------------------------------------ long speeches, as they are said

  /** One reading at a time, for whoever is talking at length. Finished lines always go before these. */
  async pumpLive() {
    if (this.livePass || this.liveOff || !this.active) return;
    const next = this.liveNext.values().next().value;
    if (!next) return;
    this.liveNext.delete(next.userId);
    this.livePass = true;
    try {
      const { speech, settings } = this.app;
      const res = await speech.sttLive?.(next.pcm, { lock: settings.get('languageLock'), prior: this.langOf.get(next.userId) || null, prompt: this.sttPrompt(next.userId) });
      if (!res || res.unsupported) this.liveOff = true; // this engine only does whole lines: pauses still split them
      else if (res.busy) setTimeout(() => this.active && !this.liveNext.has(next.userId) && this.liveNext.set(next.userId, next) && this.pumpLive(), 250).unref?.();
      else if (this.active && res.words?.length) this.heardSoFar(next, res);
    } finally {
      this.livePass = false;
    }
    return this.pumpLive();
  }

  /**
   * A reading of what someone is still saying. The end of it is a guess (a word cut in half), but
   * words that came out the same in two readings are settled. A settled sentence becomes a line
   * right away and its audio is let go, so only what follows is transcribed from then on.
   */
  heardSoFar(p, res) {
    const words = res.words;
    const last = this.live.get(p.userId);
    let agreed = 0;
    if (last?.part === p.part) while (agreed < words.length && agreed < last.words.length && sameWord(words[agreed].w, last.words[agreed].w)) agreed++;
    const now = { userId: p.userId, part: p.part, words, agreed, startedAt: p.startedAt, wallAt: p.wallAt, language: res.language, ms: res.ms };
    this.live.set(p.userId, now);
    const top = Math.min(agreed, words.length - 1) - 1; // never the last word: more of it may be coming
    for (let i = top; i >= 0 && words[i].e >= 1500; i--) {
      if (SENTENCE_END.test(words[i].w) && SENTENCE_END.test(last.words[i].w)) return this.cutAt(now, i);
    }
    if (top >= 0 && words[top].e >= cfg.behavior.livePartMs) {
      let i = top;
      while (i > 0 && !(words[i].w.endsWith(',') && words[i].e >= 3000)) i--;
      return this.cutAt(now, i || top);
    }
    return false;
  }

  /** Words 0..i of a reading become a line of their own. False if that audio is no longer waiting. */
  cutAt(l, i) {
    while (i > 0 && l.words[i + 1] && !/^\s/.test(l.words[i + 1].w)) i--; // "lock" + "-in" is one word
    const taken = this.io.cut?.(l.userId, l.part, l.words[i].e);
    if (this.live.get(l.userId) === l) this.live.delete(l.userId);
    if (!taken) return false;
    const text = l.words.slice(0, i + 1).map((w) => w.w).join('').trim();
    return this.addPart(l.userId, { text, ts: l.startedAt, endTs: taken.endedAt, lang: l.language, voicedMs: taken.voicedMs, sttMs: l.ms });
  }

  /** They paused for breath and went on: what was understood up to the pause is kept, not done again. */
  keepPause({ p, res }) {
    const ms = p.pcm.length / 32;
    if (!res?.text || res.unsure || ms < cfg.behavior.liveAfterMs) return;
    const taken = this.io.cut?.(p.userId, p.part, ms);
    if (!taken) return;
    this.live.delete(p.userId);
    this.addPart(p.userId, { text: res.text, ts: p.startedAt, endTs: p.endedAt, lang: res.language, voicedMs: taken.voicedMs, sttMs: res.ms });
  }

  /** Writes down a piece of what someone is still saying. He hears it, but waits for the rest to answer. */
  addPart(userId, { text, ts, endTs, lang, voicedMs, sttMs }) {
    if (!text) return false;
    const name = this.nameOf(userId);
    if (lang) this.langOf.set(userId, lang);
    this.memory.seePerson({ id: userId, name });
    const said = this.saying.get(userId) || { texts: [], line: null };
    const line = this.addLine({ kind: 'voice', text, userId, name, ts, endTs, lang, meta: { voicedMs, sttMs, part: said.texts.length + 1, more: true } });
    if (!line) return false;
    said.texts.push(text);
    said.line = line;
    this.saying.set(userId, said);
    this.lastHumanAt = Date.now();
    log.info(`${name} (still talking): ${text}`);
    return true;
  }

  /** Someone spoke at `ts` while others were mid-speech: what those had said by then goes first. */
  splitOthers(userId, ts) {
    for (const l of [...(this.live?.values() || [])]) {
      if (l.userId === userId || l.startedAt >= ts) continue;
      const end = l.words.at(-1).e;
      let i = -1;
      while (i + 1 < l.words.length - 1 && l.wallAt(l.words[i + 1].e) <= ts + 150 && (i + 1 < l.agreed || l.words[i + 1].e <= end - 800)) i++;
      if (i >= 1) this.cutAt(l, i);
    }
  }

  /** Everything someone said in one go: the pieces already written down and this last one. */
  wholeOf(userId, text) {
    return [...(this.saying?.get(userId)?.texts || []), text].filter(Boolean).join(' ');
  }

  /** After the last piece nothing more came (a breath, a click): now the whole of it can be answered. */
  closeSaying(userId) {
    const said = this.saying?.get(userId);
    if (!said) return false;
    this.saying.delete(userId);
    if (!this.active) return false;
    said.line.text = said.texts.join(' ');
    if (!this.fireTrigger(said.line)) this.decide(said.line).catch((e) => log.error('utterance failed:', e));
    return true;
  }

  /** A line he can hardly make out counts only where a word or two is expected from this person. */
  worthAnswering(line) {
    return this.nameUse(line.text) === 'called' || this.focusedOn(line.userId) || (line.userId === this.lastAddressee && /\?\s*$/.test(this.lastSpokenLine?.text || '') && Date.now() - this.lastBotSpokeAt < cfg.behavior.followUpMs);
  }

  /** A transcribed utterance becomes a line of the call, and the bot considers answering. */
  async accept(u, res) {
    const name = this.nameOf(u.userId);
    this.live?.delete(u.userId);
    this.splitOthers(u.userId, u.startedAt);
    const said = this.saying?.get(u.userId);
    this.saying?.delete(u.userId);
    if (!res.unsure) this.langOf.set(u.userId, res.language);
    this.memory.seePerson({ id: u.userId, name });
    const line = this.addLine({ kind: 'voice', text: res.text, userId: u.userId, name, ts: u.startedAt, endTs: u.endedAt, lang: res.language, meta: { voicedMs: u.voicedMs, overBot: u.overBot || undefined, sttMs: res.ms, sure: res.avg_logprob == null ? undefined : Math.round(res.avg_logprob * 100) / 100, both: res.both || undefined, waited: res.waited > 200 ? res.waited : undefined, unsure: res.unsure || undefined, part: said ? said.texts.length + 1 : undefined } });
    if (!line) return;
    this.lastHumanAt = Date.now();
    log.info(`${name}${res.unsure ? ' (unclear)' : said ? ' (went on)' : ''}: ${res.text}`);
    this.maybeSegment();
    // what he answers to is everything they said, not just the last piece ("Jack, ..." may be in the first)
    if (said) line.text = [...said.texts, res.text].join(' ');
    else if (res.unsure && !this.worthAnswering(line)) {
      if (this.held?.userId === u.userId) this.answerHeld();
      return;
    }
    if (this.fireTrigger(line)) return;
    await this.decide(line);
  }

  /**
   * A trigger word was said (see src/triggers.js): do what was set up for it. Sounds, fixed lines
   * and tool runs happen here, at once, without the model. Returns true when the line needs
   * nothing more from him.
   */
  fireTrigger(line) {
    const triggers = this.app.triggers;
    if (!triggers?.list.length) return false;
    // Said to him by name ("Jack, tira aquele gatilho do de volta pro futuro"): nothing goes off by
    // itself. He is told the phrase is in the line, and decides whether it was meant to set it off.
    if (this.nameUse(line.text) === 'called') {
      const t = triggers.match(line.text, line.userId, this.guildId, { peek: true });
      if (t) this.addLine({ kind: 'event', text: `That line holds a trigger phrase (number ${t.id}: ${triggers.describe(t)}). It did not go off, because they were talking to you: if they meant to set it off, do it yourself; if they are talking about the trigger, do not.` });
      return false;
    }
    if (this.app.settings.muted) return false; // told to be quiet: that covers these too
    const t = triggers.match(line.text, line.userId, this.guildId);
    if (!t) return false;
    const said = `${line.name} said "${t.phrase}", a trigger phrase${t.byName && t.byName !== line.name ? ` ${t.byName} set up` : ''}`;
    log.info(`trigger ${t.id} "${t.phrase}" (${line.name}) -> ${t.does}`);
    if (t.does === 'do') {
      this.requestTurn({ reason: `${said}: every time it is said, you are to do this: ${t.text}\nDo it now, as if they had asked you by name, without commenting on the trigger itself.`, requester: line, direct: true });
      return true;
    }
    const failed = (e) => {
      log.warn(`trigger ${t.id} failed:`, e.message);
      this.addLine({ kind: 'event', text: `${said}, but it failed: ${truncate(e.message, 160)}` });
    };
    if (t.does === 'sound') {
      const pcm = triggers.audio(t.id);
      const sounds = this.app.sounds;
      if (!pcm || !sounds) return failed(new Error('its sound is not on disk any more: set the trigger again')), true;
      if (sounds.tooMany()) return true;
      sounds.played();
      this.addLine({ kind: 'event', text: `${said}: the sound "${t.sound?.name}" played by itself.` });
      sounds.playInCall(this, pcm, t.sound?.name).catch(failed);
      return true;
    }
    if (t.does === 'say') {
      this.sayNow(t.text);
      return true;
    }
    // any tool, with the input it was given: it acts for whoever set the trigger up, with their permissions
    const fill = (v) => (typeof v === 'string' ? v.replaceAll('{speaker}', line.name) : Array.isArray(v) ? v.map(fill) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)])) : v);
    const ctx = { session: this, mode: 'voice', requester: t.by || line.userId, requesterName: t.byName || line.name, triggerTs: line.ts, ownerId: this.app.ownerId, ownerName: this.memory.personName(this.app.ownerId), guildId: this.guildId, byTrigger: t.id };
    this.app.registry
      .run({ id: `trigger-${t.id}`, name: t.tool, input: fill(t.input) }, ctx)
      .then((r) => this.addLine({ kind: 'event', text: `${said}: ${t.tool} ran by itself. Result: ${truncate(String(r.content), 240)}` }))
      .catch(failed);
    return true;
  }

  /** Says a fixed line out loud right now, without a turn: in order with what he is saying, or on its own. */
  sayNow(text) {
    const reply = this.turn?.reply;
    if (reply && !reply.closed && !reply.ended) reply.push(text);
    else {
      const own = this.speaker.begin({});
      own.push(text);
      own.end();
    }
    this.addLine({ kind: 'bot', text, name: cfg.name, pend: false, meta: { trigger: true } });
  }

  /** Someone paused. Transcribe what they said so far; act on it now if it sounds finished. */
  async onPause(p) {
    if (!this.active) return;
    const rec = { id: p.id, userId: p.userId, p, cancelled: false, ended: false, res: null, done: false };
    this.probes.set(p.userId, rec);
    const { speech, settings } = this.app;
    try {
      rec.res = await speech.stt(p.pcm, { lock: settings.get('languageLock'), prior: this.langOf.get(p.userId) || null, prompt: this.sttPrompt(p.userId) });
    } catch (e) {
      log.warn('speech recognition failed:', e.message);
      rec.res = { text: '' };
    }
    if (!this.active) return;
    if (rec.cancelled) return this.keepPause(rec); // they kept talking: the rest is coming
    // if the bot paused because this person spoke over it, what they said decides: carry on, or yield
    this.speaker.active?.overlapHeard(p.userId, rec.res.text || '');
    if (!rec.res.text) {
      rec.done = true;
      this.io.commit?.(p.userId, p.id); // noise, not words: drop it
      if (this.closeSaying(p.userId)) return; // but it came after something real
      if (this.held?.userId === p.userId) this.answerHeld(); // and it was this noise that made him hold back
      return;
    }
    if (rec.ended || this.soundsFinished(this.wholeOf(p.userId, rec.res.text))) this.finalize(rec);
    // otherwise it sounds unfinished ("eu acho que..."): wait for them to go on, or for the long silence
  }

  finalize(rec) {
    if (rec.done || rec.cancelled) return;
    rec.done = true;
    // unless the long silence already closed it, claim it; if they resumed meanwhile, let it go
    if (!rec.ended && this.io.commit && !this.io.commit(rec.userId, rec.id)) return;
    this.accept(rec.p, rec.res).catch((e) => log.error('utterance failed:', e));
  }

  /** Does this transcript read like a complete thought, or like someone drawing breath mid-sentence? */
  soundsFinished(text) {
    const t = text.trim();
    if (/[,;:–-]$/.test(t)) return false;
    const words = t.toLowerCase().replace(/[.!?…]+$/, '').split(/\s+/).filter(Boolean);
    if (!words.length) return false;
    if (DANGLING.has(words.at(-1).replace(/[^\p{L}']/gu, ''))) return false;
    // just the name, or "ô Jack": the question is still coming
    if (words.length <= 2 && this.nameRe.test(t)) return false;
    return true;
  }

  /** Something happened (join, leave, game started). `consider` lets the bot react to it. */
  onEvent(ev, { consider = false } = {}) {
    if (!this.active) return;
    const line = this.addLine({ kind: 'event', text: ev.text, userId: ev.userId, name: ev.name });
    log.info(`* ${ev.text}`);
    if (ev.type === 'join') {
      this.memory.seePerson({ id: ev.userId, name: ev.name });
      this.io.listen?.(ev.userId);
      const e = this.memory.entity(ev.userId);
      if (e?.lead) this.pending.push(`[memory] About ${ev.name}: ${e.lead}`);
      const owed = this.memory.openCommitments({ target: ev.userId, trigger: 'join' });
      if (owed.length) {
        for (const c of owed) this.memory.closeCommitment(c.id);
        this.requestTurn({ reason: `${ev.name} just joined, and you have something to pass on to them: ${owed.map((c) => c.text).join('; ')}. Tell them now, naturally.`, direct: true });
        return;
      }
    }
    if (ev.type === 'leave') this.io.unlisten?.(ev.userId);
    if (consider && line) this.decide(line).catch((e) => log.debug('decide:', e.message));
  }

  /** A text message in the server while the call is on. */
  async onTextMessage(m) {
    if (!this.active) return;
    const line = this.addLine({ kind: 'text', text: m.text, userId: m.userId, name: m.name, ts: m.ts, channelId: m.channelId, channelName: m.channelName, msgId: m.msgId });
    if (!line) return;
    if (m.dm) {
      // a private message while he is in the call: same Jack, answered in writing where it was sent
      const inCall = this.people().some((p) => p.id === m.userId);
      this.requestTurn({
        reason: `${m.name} wrote to you in a private message (DM) just now${inCall ? ', while in this call with you' : '; they are not in this call'}. Answer them there in writing: this reply is posted as a private message, not spoken, and only they see it (still short; links are fine in text). You are in the call as you write, so you know what is going on here and can tell them. What they write to you privately you also know here in the call: use it when it is useful, but do not read out loud something they clearly meant just for you.`,
        requester: line, direct: true, mode: 'text', channel: m.channel, images: m.images,
      });
    } else if (m.mentionsBot || this.nameUse(m.text) === 'called') {
      this.requestTurn({
        reason: `${m.name} wrote to you in #${m.channelName}. Answer there in writing: this reply is posted as a text message, not spoken (still short; links are fine in text).`,
        requester: line, direct: true, mode: 'text', channel: m.channel, images: m.images,
      });
    }
  }

  onTimer(t) {
    if (!this.active) return false;
    const who = t.target ? this.nameOf(t.target) : t.created_by_name;
    if (t.why) {
      // an event-based reminder: only said out loud if the person it is for can hear it
      if (!this.people().some((p) => p.id === t.target)) return false;
      this.addLine({ kind: 'event', text: `Reminder for ${who} is due because they ${t.why}: "${t.label}" (asked by ${t.created_by_name || 'someone'})` });
      this.requestTurn({ reason: `${who} just ${t.why}, and you were asked to remind them of this when that happened: "${t.label}". Tell them now, naturally, in a few words.`, direct: true });
      return true;
    }
    this.addLine({ kind: 'event', text: `Timer "${t.label}" is up (set by ${t.created_by_name || 'someone'})` });
    this.requestTurn({ reason: `A timer you set for ${who || 'the group'} just went off: "${t.label}". Tell them, in a few words.`, direct: true });
    return true;
  }

  sttPrompt(userId = null) {
    const words = [cfg.name, ...(cfg.nicknames || []), ...this.people().map((p) => p.name.split(/\s+/)[0]), ...(this.app.triggers?.phrases(this.guildId).slice(0, 5) || []), ...this.memory.lexicon(12).map((l) => l.term)];
    const names = truncate([...new Set(words)].join(', '), 220);
    // The rest of a sentence needs its beginning: handed only names, Whisper skips to the next sentence.
    const said = this.saying?.get(userId)?.texts.at(-1);
    return said ? `${names}. ${said.slice(-200)}` : names;
  }

  // ------------------------------------------------------------------ deciding whether to speak

  chattiness() {
    return Math.max(0, Math.min(1, this.app.settings.get('chattiness') - this.penalty));
  }

  /**
   * What was said to him while he was busy with tools: handed to him between two steps, so the
   * people in the call can steer a long task (stop, change, add) instead of waiting for it to end.
   */
  steering(turn) {
    const lines = this.missed.filter((l) => !l.steered && (this.nameUse(l.text) === 'called' || (l.userId && l.userId === turn.requesterId)));
    if (!lines.length) return null;
    for (const l of lines) l.steered = true;
    this.missed = this.missed.filter((l) => !lines.includes(l));
    this.pending = this.pending.filter((s) => !lines.some((l) => l.str === s)); // they reach him here, not again with the next lines
    if (this.dirty?.steered) this.dirty = null;
    return `While you were working, this was said:\n${lines.map((l) => l.str).join('\n')}\nIf it is for you, act on it now: change what you are doing, stop, or carry on, and say so in a few words. If it was not for you, ignore it.`;
  }

  async decide(line) {
    if (!this.active || line.steered) return;
    const seq = ++this.decideSeq;
    const isHuman = line.kind === 'voice';
    if (this.turn) {
      this.dirty = line;
      if (isHuman) this.missed.push(line);
      return;
    }
    const { settings, llm } = this.app;
    // What was said while the bot was busy with its last turn (this line is the newest of them).
    const missed = this.missed.splice(0).filter((l) => l !== line);
    // The person the bot held its answer back for has finished their sentence: answer now.
    if (isHuman && this.held?.userId === line.userId) return this.answerHeld(line);
    // "Jack, ..." is said to him; "o Jack ficou..." is said about him, and that goes to the gate like any other line
    const use = isHuman ? this.nameUse(line.text) : null;
    const about = use === 'mentioned';
    if (use === 'called') {
      const heard = this.nameRe.test(line.text) ? null : this.maybeCalled(line.text);
      this.logGate(line, { decision: 'respond', kind: 'addressed', confidence: heard ? 0.8 : 1, reason: heard ? `name, heard as "${heard}"` : 'name' }, true);
      return this.requestTurn({
        reason: heard ? `${line.name} most likely said your name: speech recognition wrote "${heard}" where a name is called. Answer as if they called you; only if the line plainly has nothing to do with you, ${PASS}.` : `${line.name} said your name. They are talking to you.`,
        requester: line, direct: true,
      });
    }
    // Someone called the bot while it was talking, and others have spoken since: it is still owed an answer.
    const called = missed.filter((l) => this.nameUse(l.text) === 'called');
    if (called.length) {
      const last = called.at(-1);
      this.logGate(last, { decision: 'respond', kind: 'addressed', confidence: 1, reason: 'name, while busy' }, true);
      return this.requestTurn({ reason: `While you were busy, ${[...new Set(called.map((l) => l.name))].join(' and ')} said your name and spoke to you (it is in the transcript above). Answer now, taking into account what was said after.`, requester: last, direct: true });
    }
    if (settings.muted) return;
    const now = Date.now();
    const sinceBot = this.lastBotSpokeAt ? now - this.lastBotSpokeAt : null;
    // Right after the bot spoke, the next person is very likely answering it. Skip the gate (it
    // costs over a second) and let the model itself pass if the line was for someone else.
    // In the middle of a game or a back-and-forth with this person: every line of theirs may be a move.
    if (isHuman && this.focusedOn(line.userId)) {
      this.logGate(line, { decision: 'respond', kind: 'followup', confidence: 0.8, reason: `focus: ${this.focus.what}` }, true);
      return this.requestTurn({ reason: `${line.name} spoke, and you are in the middle of this with them: ${this.focus.what}. If it is their move, their answer or anything meant for you, respond. If they are talking to someone else, ${PASS}.`, requester: line, direct: true });
    }
    // A bare reaction after he spoke ("kkk", "boa", "ah tá", "valeu") needs no answer: he does not take the
    // last word. Unless he had asked something, in which case a short "sim" or "pode" is the answer.
    const asked = /\?\s*$/.test(this.lastSpokenLine?.text || '');
    const reaction = isHuman && !asked && (isBackchannel(line.text) || (line.text.trim().split(/\s+/).length <= 2 && !/\?/.test(line.text)));
    const lastWord = `A reaction that needs nothing from you ("kkk", "boa", "ah tá", agreeing, laughing, commenting to the others) gets ${PASS}: never speak just to have the last word.`;
    // A line right after he spoke is only taken as meant for him when it says so itself: a question,
    // "você"/"tu"/"you", or the answer to something he asked. People who carry on talking to each
    // other after he spoke (even about him) are not talking to him; those lines go through the gate.
    const toBot = !about && !this.namesSomeoneElse(line) && (asked || /\?\s*$/.test(line.text.trim()) || SECOND_PERSON.test(line.text));
    const mine = `Reply only if this is plainly said to you: a question to you, an answer to you, an order, or a remark about what you just said that expects something back. If they are talking to each other, even about you, ${PASS}.`;
    // Only the person the bot was just talking with gets this shortcut; everyone else goes through the gate.
    if (isHuman && !reaction && toBot && line.userId === this.lastAddressee && sinceBot != null && sinceBot < cfg.behavior.followUpMs && now >= this.quietUntil) {
      this.logGate(line, { decision: 'respond', kind: 'followup', confidence: 0.7, reason: 'right after you spoke' }, true);
      return this.requestTurn({ reason: `${line.name} spoke right after you answered them. ${mine} ${lastWord}`, requester: line, direct: true });
    }
    // Anyone answering what the bot just said: its line is the last thing somebody else said, moments ago.
    if (isHuman && !reaction && toBot && sinceBot != null && now >= this.quietUntil) {
      const b = cfg.behavior;
      const lastOther = this.recent.findLast((l) => l !== line && (l.kind === 'voice' || l.kind === 'bot') && l.userId !== line.userId);
      const repliesToBot = lastOther === this.lastSpokenLine && sinceBot < b.replyMs;
      // "você", "cê", "tu", "you" without a name, from someone the bot was just talking with or right
      // after it spoke: they mean the bot. (With another person's name in the line, the gate decides.)
      const partner = now - (this.partners.get(line.userId) || 0) < b.partnerMs;
      const justSpoke = this.recent.filter((l) => l.kind === 'voice' || l.kind === 'bot').slice(-5).includes(this.lastSpokenLine);
      const secondPerson = SECOND_PERSON.test(line.text) && sinceBot < b.secondPersonMs && (partner || justSpoke);
      if (repliesToBot || secondPerson) {
        this.logGate(line, { decision: 'respond', kind: 'followup', confidence: 0.6, reason: repliesToBot ? 'spoke right after you' : 'said "você" after you spoke' }, true);
        return this.requestTurn({
          reason: `${line.name} said this ${repliesToBot ? 'right after you spoke' : 'in the second person ("você", "you") shortly after you spoke'}. ${mine} ${lastWord}`,
          requester: line, direct: true,
        });
      }
    }
    // with chattiness at zero the bot only ever continues a conversation it is already in
    if (this.chattiness() <= 0 && (sinceBot == null || sinceBot > 20000)) return;

    this.gateAbort?.abort();
    const ac = (this.gateAbort = new AbortController());
    const lines = this.recent.filter((l) => now - l.ts < cfg.context.gateWindowMs).slice(-cfg.context.gateLines).map((l) => l.str);
    let d;
    try {
      // answered as one plain line, which comes back several hundred milliseconds sooner than JSON
      const raw = await llm.text('gate', {
        system: this.gateSystem,
        user: gateUser({
          lines,
          state: {
            chattiness: this.chattiness(), sinceBotSpoke: sinceBot, lastWasUnprompted: this.lastWasUnprompted, people: this.people().map((p) => p.name),
            unsaid: this.resumable(now)?.text, unsaidAge: this.unsaid ? now - this.unsaid.at : 0, muted: false,
            activity: this.focus && now < this.focus.until ? `${this.focus.what} (with ${[...this.focus.users].map((u) => this.nameOf(u)).join(', ')})` : null,
            sees: this.seesLine(),
            missed: missed.length,
            about,
            talkingWith: [...this.partners].filter(([, at]) => now - at < 180000).map(([id, at]) => `${this.nameOf(id)} (${Math.round((now - at) / 1000)}s ago)`),
          },
        }),
        signal: ac.signal,
      });
      d = parseGate(raw);
    } catch (e) {
      if (!ac.signal.aborted) log.warn('gate failed:', llm.explain('gate', e));
      return;
    }
    if (seq !== this.decideSeq || this.turn || !this.active) return; // something newer was said meanwhile

    if (d.kind === 'feedback_negative') {
      this.quietUntil = now + cfg.behavior.quietAfterShutUpMs;
      this.penalty = Math.min(1, this.penalty + 0.25);
      this.unsaid = null;
      this.logGate(line, d, false);
      log.info(`told to be quiet: staying out of it for ${humanDuration(cfg.behavior.quietAfterShutUpMs)}`);
      return;
    }
    const who = line.name || 'someone';
    if (d.decision === 'respond') {
      this.logGate(line, d, true);
      return this.requestTurn({ reason: `${who} is talking to you (${d.reason}).`, requester: isHuman ? line : null, direct: true });
    }
    if (d.decision === 'resume') {
      const unsaid = this.resumable(now);
      this.logGate(line, d, Boolean(unsaid));
      if (!unsaid) return;
      this.unsaid = null; // one try: if the moment is not right, the thought is dropped
      return this.requestTurn({ reason: `There is a gap now. A moment ago you were answering someone and got cut off before finishing: "${truncate(unsaid.text, 240)}". The default is ${PASS}: people have usually moved on, and repeating yourself is worse than leaving it. Pick it up, briefly, only if they are clearly still waiting for the rest.`, direct: false, resume: true });
    }
    if (d.decision === 'chime') {
      // Speaking without being spoken to has to clear a high bar; a question he can answer, a slightly lower one.
      const answerable = d.kind === 'question' || d.kind === 'memory';
      let bar = 1.15 - 0.5 * this.chattiness() - (answerable ? 0.08 : 0);
      if (now - this.lastUnpromptedAt < cfg.behavior.cooldownMs) bar += 0.1; // he spoke unprompted a moment ago: once is enough
      const ok = now >= this.quietUntil && d.confidence >= bar;
      this.logGate(line, d, ok);
      if (!ok) return;
      const reason = answerable
        ? `${who} asked or wondered about something, to nobody in particular, and you know it or can find it out in a moment (${d.reason}). Just answer, short, the way a friend who knows would. ${PASS} only if someone already answered it or it was plainly meant for one particular person.`
        : `Nobody addressed you, but there may be an opening (${d.kind}: ${d.reason}). The default is ${PASS}. Speak only if what you would say is clearly worth cutting into their conversation for, and keep it to one short line.`;
      return this.requestTurn({ reason, requester: isHuman ? line : null, direct: false });
    }
    this.logGate(line, d, false);
  }

  /**
   * What he was cut off saying, if it is still worth picking up: only the rest of an answer
   * someone asked for (never something he volunteered), only for a short while, only if there is
   * enough of it to matter.
   */
  resumable(now = Date.now()) {
    const u = this.unsaid;
    return u && u.direct && now - u.at < cfg.behavior.resumeWindowMs && u.text.length >= 20 ? u : null;
  }

  logGate(line, d, spoke) {
    this.memory.db.run('INSERT INTO gate_log (ts, session_id, utt_id, decision, kind, confidence, reason, spoke) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', Date.now(), this.id, line.id, d.decision, d.kind, d.confidence, truncate(d.reason, 200), spoke);
    if (d.decision !== 'quiet') log.info(`gate: ${d.decision}/${d.kind} ${Number(d.confidence).toFixed(2)} "${d.reason}" -> ${spoke ? 'speaking' : 'staying quiet'}`);
  }

  // ------------------------------------------------------------------ turns

  /** Runs a turn now. While one is running, requests wait and are later answered together, once. */
  requestTurn(args) {
    if (this.turn) {
      if (args.direct) this.queued.push({ at: Date.now(), ...args });
      return Promise.resolve();
    }
    return this.runTurn(args).catch((e) => log.error('turn failed:', e));
  }

  /**
   * Everything that asked for a turn while the bot was busy becomes one turn, so it answers the
   * room as it is now instead of working through old requests one by one.
   */
  mergeWaiting(waiting) {
    const voice = waiting.filter((w) => (w.mode || 'voice') === 'voice');
    const text = waiting.filter((w) => w.mode === 'text');
    const out = [];
    if (voice.length === 1) out.push(voice[0]);
    else if (voice.length > 1) {
      const latest = voice.at(-1);
      out.push({
        reason: `While you were busy, ${voice.length} more things came up for you:\n${voice.map((w, i) => `  ${i + 1}. ${w.reason}`).join('\n')}\nIt is all in the transcript above. Answer once, to the room as it is now: cover what still matters, and skip anything already answered, repeated or overtaken by what was said after it.`,
        requester: latest.requester || voice.findLast((w) => w.requester)?.requester || null,
        direct: true,
        at: Math.min(...voice.map((w) => w.at)),
      });
    }
    // written questions keep their own channel: only the latest one per channel is answered
    const perChannel = new Map();
    for (const w of text) perChannel.set(w.channel?.id, w);
    return [...out, ...perChannel.values()];
  }

  /** Does the line call another person in the call by name? Then it is probably for them, not for the bot. */
  /**
   * How a line uses his name: 'called' (spoken to: "Jack, ...", "ô Jack") or 'mentioned' (spoken
   * about: "o Jack ficou...", "do Jack", "Jack's"). Null when the name is not in it. In Portuguese a
   * person talked about takes an article and a person called never does, which is what tells them apart.
   */
  nameUse(text) {
    let use = null;
    for (const m of String(text || '').matchAll(new RegExp(this.nameRe.source, 'giu'))) {
      const before = text.slice(0, m.index).trimEnd();
      const prev = (before.match(/([\p{L}']+)$/u) || [])[1] || '';
      const after = text.slice(m.index + m[0].length);
      const article = /^(o|a|do|da|no|na|ao|pro|pra|pelo|de|the|esse|este|aquele|nosso|mesmo|outro|próprio|proprio|novo|um|tal|como|chama|chamado|nome|apelido)$/i.test(prev);
      // "Ô Jack, ..." is often written "O Jack, ...": opening the line and followed by a comma, it is a call
      const opens = !before.slice(0, before.length - prev.length).trim();
      const call = article && opens && /^\s*[,!?:]/.test(after);
      if ((article && !call) || /^['’]s(?![\p{L}])/iu.test(after)) use = 'mentioned';
      else return 'called';
    }
    return use || (this.maybeCalled(text) ? 'called' : null);
  }

  /**
   * His name written as a real word by speech recognition ("check" for "Jack"): the word that was
   * heard, when it stands where a name is called (opening the line or a clause, or after "ô", "ei",
   * "valeu", "tá"...) and is followed by a pause. "Tá, check, check, obrigado" yes; "we'll check" no.
   */
  maybeCalled(text) {
    if (!MAYBE_NAME) return null;
    for (const m of String(text || '').matchAll(MAYBE_NAME)) {
      const before = text.slice(0, m.index).trimEnd();
      const after = text.slice(m.index + m[0].length);
      const prev = (before.match(/([\p{L}']+)$/u) || [])[1] || '';
      const opens = !before || /[,.!?…;:]$/.test(before);
      const paused = !after.trim() || /^\s*[,.!?…;:](\s|$)/.test(after); // a real pause, not the dot of "jazz.com"
      if (paused && (opens || CALLING.test(prev))) return m[1];
    }
    return null;
  }

  namesSomeoneElse(line) {
    const flat = (s) => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
    const words = new Set(flat(line.text).split(/[^a-z0-9]+/));
    return this.people().some((p) => p.id !== line.userId && flat(p.name).split(/[^a-z0-9]+/).some((w) => w.length >= 3 && words.has(w)));
  }

  /** Is this person in the middle of something with the bot (a game, a quiz) right now? */
  focusedOn(userId) {
    const f = this.focus;
    if (!f) return false;
    if (Date.now() > f.until) {
      this.focus = null;
      return false;
    }
    return f.users.has(userId);
  }

  setFocus({ users, what, minutes = 20 }) {
    this.focus = { users: new Set(users), what, minutes, until: Date.now() + minutes * 60000 };
    this.lastNow = '';
  }

  async autoRecall() {
    const said = this.recent.filter((l) => l.kind === 'voice' || l.kind === 'text').slice(-3).map((l) => l.text).join(' ');
    if (said.length < 12) return null;
    let hits = [];
    try {
      hits = await withTimeout(this.memory.search(said, { limit: cfg.context.recallItems + 4, excludeSession: this.id }), 900, 'recall');
    } catch (e) {
      log.debug('recall skipped:', e.message);
      return null;
    }
    const fresh = hits.filter((h) => !this.recalled.has(`${h.type}${h.id}`)).slice(0, cfg.context.recallItems);
    if (!fresh.length) return null;
    for (const h of fresh) this.recalled.add(`${h.type}${h.id}`);
    return `[memory] Things you remember that may matter here:\n${fresh.map((h) => `- ${this.memory.formatHit(h)}`).join('\n')}`;
  }

  /** What the bot can tell at a glance right now (who plays what, the music, timers): shown to the gate. */
  seesLine() {
    const timers = (this.app.timers?.pending() || []).filter((t) => !t.watch).slice(0, 4).map((t) => `"${t.label}" in ${humanDuration(Math.max(0, t.fire_at - Date.now()))}`);
    return `${this.awareness?.snapshot() || ''}${timers.length ? ` Timers running: ${timers.join(', ')}.` : ''}`.trim();
  }

  nowLine() {
    const timers = (this.app.timers?.pending() || []).filter((t) => !t.watch).slice(0, 4).map((t) => `"${t.label}" in ${humanDuration(Math.max(0, t.fire_at - Date.now()))}`);
    const focus = this.focus && Date.now() < this.focus.until ? ` You are in the middle of: ${this.focus.what}.` : '';
    return `${this.awareness?.snapshot() || ''}${focus} Your settings: ${this.app.settings.describe()}.${timers.length ? ` Timers running: ${timers.join(', ')}.` : ''}`.trim();
  }

  async buildBatch(reason) {
    // someone is in the middle of a long sentence: he gets what they have said up to now
    for (const l of [...(this.live?.values() || [])]) {
      const i = Math.min(l.agreed, l.words.length - 1) - 1;
      if (i >= 2) this.cutAt(l, i);
    }
    const parts = this.pending.splice(0);
    const mem = await this.autoRecall();
    if (mem) parts.push(mem);
    const now = this.nowLine();
    if (now !== this.lastNow) {
      parts.push(`[now] ${clock(Date.now())}. ${now}`);
      this.lastNow = now;
    }
    parts.push(`[turn] ${reason}`);
    return parts.join('\n');
  }

  /** Starts a fresh context once enough new talk has piled up, carrying summaries forward. */
  /**
   * A job of several tool steps is kept as "the task in hand": what was asked, by whom, what he
   * said he was doing as he went, and what the last tool told him. It is what lets a continuation,
   * a compaction or a fresh start of the conversation pick the job up instead of dropping it.
   */
  rememberTask(job, { requester, reason, continued, unfinished }) {
    const carried = continued && this.task ? this.task : null;
    const last = this.conversation.findLast((m) => m.role === 'tool');
    this.task = {
      asked: carried?.asked || truncate(requester?.text ? `${requester.name}: ${requester.text}` : reason, 400),
      by: carried?.by || (requester ? { userId: requester.userId, name: requester.name } : null),
      steps: (carried?.steps || 0) + job.steps,
      progress: [...(carried?.progress || []), ...job.progress].slice(-8),
      tools: [...new Set([...(carried?.tools || []), ...job.tools])].slice(-8),
      last: truncate(String(last?.results?.at(-1)?.content || carried?.last || ''), 500),
      unfinished,
      at: Date.now(),
    };
  }

  /** The task in hand, for the summary that replaces the conversation when it is compacted or started afresh. */
  taskNotes() {
    const t = this.task;
    if (!t?.unfinished) return [];
    return [
      '', '# What you were in the middle of (not finished)',
      `Asked: ${t.asked}`,
      `Done so far (${t.steps} steps${t.tools.length ? `, with ${t.tools.join(', ')}` : ''})${t.progress.length ? `, as you said along the way: ${t.progress.join(' / ')}` : ''}`,
      ...(t.last ? [`The last thing a tool told you: ${t.last}`] : []),
      'Carry on from where it stands: look first (pages and files you had open are still there), then go on, keeping to everything that was asked, including what they wanted along the way (pictures in the chat, updates). Do not start over and do not wait to be told to continue.',
    ];
  }

  rollOverIfNeeded(force = false) {
    // What has piled up since the briefing and the last compaction: lines, tool calls and results,
    // pictures (about 1,500 tokens each). The summary carried over from the last compaction is not
    // counted: counting it made a long call compact every few minutes, since it alone was already
    // more than half of the limit.
    const PICTURE = 1500;
    const size = this.conversation.slice(1).filter((m) => !m.carry).reduce(
      (n, m) => n + estimateTokens(m.text || '') + (m.images?.filter((i) => !i.gone).length || 0) * PICTURE + (m.toolCalls ? estimateTokens(JSON.stringify(m.toolCalls)) : 0)
        + (m.results || []).reduce((k, r) => k + estimateTokens(String(r.content || '')) + (r.images?.filter((i) => !i.gone).length || 0) * PICTURE, 0),
      0,
    );
    if (!force && size < cfg.context.maxTokens) return;
    // In the middle of a game or a task with someone, the exact earlier lines matter (the moves of a
    // chess game, the steps so far): wait until it is over, unless the conversation has grown far too big.
    if (this.task?.unfinished && Date.now() - this.task.at > 10 * 60000) this.task.unfinished = false; // long abandoned
    const busy = (this.focus && Date.now() < this.focus.until) || this.task?.unfinished; // ...and the same goes for a job he is in the middle of
    if (!force && busy && size < cfg.context.maxTokens * 4) return;
    // Everything after the briefing is replaced by one message: the call so far as topic summaries,
    // and the latest lines word for word. The briefing itself stays as it is, so it is still read
    // from the cache and a compaction only pays for writing the short summary. The full transcript
    // stays in memory.
    const segs = this.memory.db.all('SELECT title, summary, start_ts FROM segments WHERE session_id = ? ORDER BY start_ts', this.id);
    // The latest topics are carried in full and the older ones by title only (their summaries stay
    // in memory), so what is carried stays about the same size however long the call runs.
    const latest = segs.slice(-(cfg.context.carryTopics || 12));
    const older = segs.slice(0, segs.length - latest.length);
    const carry = [
      '# Earlier in this same call (the full transcript is in your memory: read_transcript, search_memory)',
      ...(older.length ? [`Before ${clock(latest[0].start_ts)}, in order: ${older.map((s) => s.title).join('; ')}.`] : []),
      ...latest.map((s) => `- (${clock(s.start_ts)}) ${s.title}: ${s.summary}`),
      '', '# The most recent lines, word for word', ...this.recent.slice(-(cfg.context.keepLines || 40)).map((l) => l.str),
      ...this.taskNotes(),
    ].join('\n');
    this.conversation = [this.conversation[0], { role: 'user', text: carry, carry: true }];
    this.lastNow = '';
    this.compactions = (this.compactions || 0) + 1;
    log.info(`compaction ${this.compactions} of this call: about ${size} tokens of new talk were replaced by a summary of about ${estimateTokens(carry)} tokens (${segs.length} topics so far). The whole call up to now, not this compaction: ${describeUsage(this.usage, this.app.llm.role?.('brain'))}`);
  }

  toolCtx({ requester, mode, channel }) {
    const ownerId = this.app.ownerId;
    return {
      session: this,
      mode,
      requester: requester?.userId ?? null,
      requesterName: requester?.name ?? null,
      triggerTs: requester?.ts ?? 0,
      ownerId,
      ownerName: this.memory.personName(ownerId),
      channel: channel || this.homeChannel || null,
      guildId: this.guildId,
    };
  }

  /**
   * When the bot gets to something that came up while it was still talking, it should not start
   * cold: the turn asks for a spoken bridge ("e Rafa, ..."), which the model words itself.
   */
  bridge({ requester, direct, mode, at }) {
    const asked = at ?? requester?.ts;
    const b = this.lastSpeech; // {startedAt, endedAt, interrupted, to}
    if (mode !== 'voice' || !direct || !asked || !b || b.interrupted) return '';
    if (Date.now() - b.endedAt > 8000 || asked <= b.startedAt || asked >= b.endedAt) return '';
    const first = requester?.name?.split(/\s+/)[0];
    const same = requester && requester.userId === b.to;
    const prev = !same && b.to ? this.nameOf(b.to) : null;
    const examples = same || !first ? '"ah, e sobre a outra coisa...", "e quanto a isso...", "oh, and about that..."' : `"e ${first}, ...", "ah, ${first}, sobre o que cê perguntou...", "and ${first}, about that..."`;
    return `\nThis came up while you were still talking${prev ? ` to ${prev}` : ''}, and you are only getting to it now, right after finishing. So do not start cold: open with a short natural bridge${first && !same ? ` that turns to ${first}` : ''}, the way a person moves on to the next thing in a conversation (${examples}). Your own words, a different one each time, in the language being spoken, flowing straight into the answer. If you ${PASS}, say nothing at all.`;
  }

  async runTurn({ reason, requester = null, direct = true, mode = 'voice', channel = null, resume = false, at = null, images = null, retried = false, continued = 0 }) {
    if (!this.active || this.turn) return;
    const { llm, registry } = this.app;
    const turn = (this.turn = { abort: new AbortController(), direct, startedAt: Date.now(), requester, requesterId: requester?.userId ?? null, reply: null, dropped: false });
    const t0 = Date.now();
    let reply = null;
    let again = null;
    const job = { steps: 0, progress: [], tools: [] }; // the tool work of this turn
    try {
      const lang = requester ? this.langOf.get(requester.userId) : null;
      if (mode === 'voice') {
        // heard: a short sound at once, before the answer exists (not when one just played, or when picking a cut-off thought back up)
        const gap = cfg.ack?.minGapMs ?? 3000;
        const ack = !resume && Date.now() - (this.lastAckAt || 0) > gap ? this.app.acks?.pick() : null;
        if (ack) this.lastAckAt = Date.now();
        // asked something, he may finish his last words through an interruption; chiming in, he yields at once
        reply = this.speaker.begin({ onInterrupt: () => turn.abort.abort(), hint: lang, firm: direct, nameRe: this.nameRe, ack });
        turn.reply = reply;
      }
      retireImages(this.conversation); // between turns is the only safe moment to let old pictures go
      this.rollOverIfNeeded();
      // pictures that came with a written message are shown to him along with it
      const shown = images?.length ? (await loadImages(images).catch(() => ({ images: [] }))).images : [];
      const pictures = shown.length ? `\nThe ${shown.length === 1 ? 'picture' : `${shown.length} pictures`} that came with their message ${shown.length === 1 ? 'is' : 'are'} shown to you here.` : '';
      this.conversation.push({ role: 'user', text: await this.buildBatch(reason + pictures + this.bridge({ requester, direct, mode, at })), ...(shown.length ? { images: shown } : {}) });
      let splitter = new SentenceSplitter();
      let pushed = 0;
      let pushedThisStep = 0;
      const spokenLines = new Set();
      let firstAudioAt = 0;
      const say = (sentence) => {
        pushed++;
        pushedThisStep++;
        if (!firstAudioAt) firstAudioAt = Date.now();
        reply.push(sentence);
      };
      // a line the model wrote into a tool call's "say" field: spoken once, never repeated
      const sayLine = (line) => {
        const key = plain(line).toLowerCase();
        if (!key || spokenLines.has(key)) return false;
        spokenLines.add(key);
        job.progress.push(truncate(plain(line), 90));
        const parts = new SentenceSplitter();
        for (const s of [...parts.feed(line), ...parts.flush()]) say(/[.!?…]$/.test(s) ? s : `${s}.`);
        return true;
      };
      const lineOf = (c) => (typeof c.input?.say === 'string' ? c.input.say.trim() : '');
      let written = '';
      // A tool that takes long leaves him silent: after a while he says, in a few words, that he is still at it.
      let working = null; // {kind, since} while tools run
      let nudges = 0;
      const stillAtIt = setInterval(() => {
        if (!reply || !working || nudges >= (cfg.behavior.stillWorkingMax ?? 5) || turn.abort.signal.aborted) return;
        const quiet = Math.min(Date.now() - working.since, reply.silentFor());
        if (quiet < cfg.behavior.stillWorkingMs * (nudges ? 1.7 : 1)) return; // the first after 7 s of silence, then every 12 s or so
        const pool = STILL[lang === 'en' ? 'en' : 'pt'];
        const fresh = [...(pool[working.kind] || []), ...pool.any].filter((l) => !spokenLines.has(plain(l).toLowerCase()));
        nudges++;
        if (fresh.length) sayLine(nudges === 1 ? fresh[Math.floor(Math.random() * Math.min(fresh.length, 3))] : pick(fresh));
      }, 500);
      const res = await runLoop({
        llm, system: this.system, conversation: this.conversation, registry, signal: turn.abort.signal, usage: this.usage, maxIterations: cfg.behavior.maxToolSteps ?? 40,
        ctx: this.toolCtx({ requester, mode, channel }),
        onText: (delta) => {
          written += delta;
          if (reply) for (const s of splitter.feed(delta)) say(s);
        },
        // A slow tool's call has only begun to be written: from here on he counts as busy, so a call
        // that takes long to write (a whole document) gets its "still at it" too.
        onToolStart: (name) => {
          if (!reply || !registry.get(name)?.narrate) return;
          for (const s of splitter.flush()) say(s);
          working ||= { kind: busyWith(name), since: Date.now() };
        },
        // ...and its "say" line is complete: spoken now, long before the call is.
        onToolSay: (name, line) => {
          if (reply && registry.get(name)?.narrate && !pushedThisStep && String(line || '').trim()) sayLine(String(line).trim());
        },
        between: () => this.steering(turn),
        loaded: (this.loadedTools ||= new Set()), // tools find_tools has brought into reach during this call
        onTools: (calls) => {
          if (!reply) return;
          working = { kind: busyWith(calls[0]?.name || ''), since: working?.since || Date.now() };
          for (const s of splitter.flush()) say(s);
          // Slow tools (search, reading, remembering): what the model chose to say while it works
          // ("pera, vou dar uma olhada") is spoken right now, before the tool even starts.
          const slow = calls.filter((c) => registry.get(c.name)?.narrate);
          const line = slow.map(lineOf).find(Boolean);
          const said = line && !pushedThisStep ? sayLine(line) : false;
          if (!said && !pushed && slow.length) say(pick(FILLERS[lang === 'en' ? 'en' : 'pt'])); // nothing given: fill the silence anyway
        },
        onResults: (calls, results) => {
          job.steps++;
          for (const c of calls) job.tools.push(c.name);
          if (!reply) return;
          working = null;
          // Quick actions (timer, voice change, posting): the confirmation the model wrote is spoken
          // as soon as the action has worked, without waiting for another round with the model.
          for (const [i, c] of calls.entries()) {
            if (registry.get(c.name)?.narrate || results[i].isError || /^Not done yet/.test(results[i].content)) continue;
            const line = lineOf(c);
            if (line && !pushedThisStep) sayLine(line);
          }
          pushedThisStep = 0;
          splitter = new SentenceSplitter(); // the next model step starts a fresh reply (and may be just <pass>)
        },
      }).finally(() => clearInterval(stillAtIt));
      this.lastModelAt = Date.now();

      // A job of several steps: remember it, and when it stopped short (out of steps, or cut off by
      // someone talking) carry it on by itself instead of waiting for someone to say "continua".
      if (job.steps >= 3 || res.capped || continued) {
        this.rememberTask(job, { requester, reason, continued, unfinished: Boolean(res.capped || (res.aborted && job.steps >= 2)) });
        const t = this.task;
        if (t.unfinished && continued < (cfg.behavior.maxContinuations ?? 4)) {
          const next = {
            reason: `${res.capped ? 'You paused this job after many steps to take stock' : 'You were cut off in the middle of this job'}, and it is not finished (${t.asked}). Carry on now from where it stands, without recapping and with few words, and keep to everything that was asked, including what they wanted along the way (a picture of each stage in the chat, updates). If someone told you meanwhile to stop or to change course, do that instead; if it turns out to be done, say so in one line.`,
            requester: t.by ? { ...requester, userId: t.by.userId, name: t.by.name } : requester, direct: true, mode, channel, continued: continued + 1,
          };
          if (res.capped) again = next;
          else {
            // cut off by talk: whoever spoke may be about to say something to him, so wait a moment for that first
            const stamp = t.at;
            setTimeout(() => this.active && this.task?.unfinished && this.task.at === stamp && this.requestTurn(next), 5000).unref?.();
          }
        } else if (t.unfinished) this.note(`You have worked on this job for a long time (${t.steps} steps) and stopped without finishing it. Say in a line where it stands, and ask whether to keep going.`);
      }

      if (mode === 'text') {
        const text = plain(written.replace(/<pass>/gi, ''));
        if (text && channel) {
          const sent = await this.app.sendText(channel, text);
          this.addLine({ kind: 'bot', text, name: cfg.name, channelId: channel.id, channelName: channel.name || 'DM', msgId: sent?.id ?? null, pend: false });
          log.info(`${cfg.name} (text): ${text}`);
        }
        return;
      }

      for (const s of splitter.flush()) say(s);
      reply.end();
      const out = await reply.done();
      if (turn.dropped) {
        // the person was not done talking: nothing was said, and their full sentence is on its way
        this.note(`${requester?.name || 'They'} carried on talking before you answered, so you held back and said nothing.`);
        log.info(`${cfg.name} held back: ${requester?.name || 'the speaker'} was not finished`);
        return;
      }
      if (out.spoken) {
        this.lastSpokenLine = this.addLine({ kind: 'bot', text: out.spoken, name: cfg.name, ts: out.startedAt || Date.now(), endTs: out.endedAt, pend: false, meta: { unprompted: !direct || undefined, interrupted: out.interrupted || undefined } });
        this.lastBotSpokeAt = out.endedAt;
        this.countBits(out.spoken);
        if (requester?.userId) this.partners.set(requester.userId, out.endedAt); // who the bot has been talking with lately
        this.lastSpeech = { startedAt: t0, endedAt: out.endedAt, interrupted: Boolean(out.interrupted), to: requester?.userId ?? null };
        this.lastAddressee = requester?.userId ?? null;
        if (this.focus) this.focus.until = Date.now() + this.focus.minutes * 60000; // still going
        this.lastWasUnprompted = !direct;
        if (!direct) this.lastUnpromptedAt = out.endedAt;
        log.info(`${cfg.name}: ${out.spoken}  (first words ready after ${firstAudioAt ? firstAudioAt - t0 : '-'} ms, audible after ${out.firstAudioAt ? out.firstAudioAt - t0 : '-'} ms)`);
      } else if (!res.aborted) {
        log.info(pushed ? `${cfg.name} had something to say but never got the floor` : `${cfg.name} passed`);
        // He made his "heard you" sound and then chose to say nothing: the matching closing sound
        // tells people it was heard and let go, instead of leaving them waiting for an answer.
        const closing = !pushed && reply.acked ? this.app.acks?.passSound() : null;
        if (closing) {
          const end = this.speaker.begin({ ack: closing });
          end.end();
          await end.done();
        }
      }
      if (out.interrupted) {
        const by = out.interruptedBy ? this.nameOf(out.interruptedBy) : 'Someone';
        this.note(`${by} talked over you. What was heard: "${out.spoken || 'nothing'}". What you did not get to say: "${out.unsaid || 'nothing more'}".`);
        this.unsaid = out.unsaid ? { text: out.unsaid, at: Date.now(), direct: direct && !resume } : null;
        const now = Date.now();
        this.interruptions = [...this.interruptions.filter((t) => now - t < 120000), now];
        if (this.interruptions.length >= 2 && !direct) this.penalty = Math.min(1, this.penalty + 0.15);
      } else if (out.held && out.unsaid) {
        this.note(`You did not get a gap to speak, so you said nothing. You were going to say: "${out.unsaid}".`);
        this.unsaid = { text: out.unsaid, at: Date.now(), direct: direct && !resume };
      } else if (resume || out.spoken) {
        this.unsaid = null;
      }
    } catch (e) {
      reply?.cancel();
      // The model refuses the conversation as it stands (a broken exchange somewhere in it): every
      // later request would be refused the same way. So it starts afresh from the summary and the
      // latest lines, and this turn is tried once more.
      const message = String(e?.message || '');
      const refused = (e?.status === 400 || /\b400\b|invalid_request/i.test(message)) && /messages[.[]\d+|tool_use|tool_result|tool_reference|thinking/i.test(message);
      if (refused && !retried && Date.now() - (this.healedAt || 0) > 60000) {
        this.healedAt = Date.now(); // once a minute at most: if it is refused again right away, the cause is elsewhere
        log.warn(`the model refused the conversation (${truncate(message, 200)}): starting it afresh from the summary and trying this turn again`);
        if (job.steps >= 2 || continued) this.rememberTask(job, { requester, reason, continued, unfinished: true }); // so the fresh start knows the job in hand
        this.rollOverIfNeeded(true);
        again = { reason, requester, direct, mode, channel, resume, at, images, retried: true, continued };
      } else log.error(`turn failed: ${llm.explain('brain', e)}`);
    } finally {
      this.turn = null;
      if (again) this.queued.unshift({ at: Date.now(), ...again });
      const waiting = this.queued.splice(0);
      if (waiting.length) {
        // anyone who called him by name meanwhile is owed an answer in that same merged turn
        for (const l of this.missed.splice(0).filter((x) => this.nameUse(x.text) === 'called')) waiting.push({ reason: `${l.name} said your name and spoke to you while you were busy.`, requester: l, direct: true, at: l.ts });
        this.dirty = null; // whatever else was said is in the same batch the merged turn reads
        for (const next of this.mergeWaiting(waiting)) this.requestTurn(next);
      } else if (this.dirty) {
        const line = this.dirty;
        this.dirty = null;
        this.decide(line).catch((e) => log.debug('decide:', e.message));
      }
    }
  }

  // ------------------------------------------------------------------ background work

  maybeSegment() {
    if (this.segmenting) return;
    const due = this.sinceSegment >= cfg.context.segmentUtterances || (this.sinceSegment >= 10 && Date.now() - this.lastSegmentAt > cfg.context.segmentMinutes * 60000);
    if (!due) return;
    this.segmenting = true;
    segmentNext({ memory: this.memory, llm: this.app.llm }, this.id)
      .then(async (res) => {
        if (res?.currentTopic && this.awareness) this.awareness.topic = res.currentTopic;
        if (res?.segmentId) {
          this.sinceSegment = 0;
          this.lastSegmentAt = Date.now();
          await this.memory.embedPending();
        } else if (res) {
          this.sinceSegment = Math.floor(cfg.context.segmentUtterances / 2); // look again after some more talk
        }
      })
      .catch((e) => log.warn('segmenting failed:', e.message))
      .finally(() => (this.segmenting = false));
  }

  async tick() {
    if (!this.active) return;
    // let temporary shyness wear off
    if (this.penalty > 0 && Date.now() > this.quietUntil) this.penalty = Math.max(0, this.penalty - 0.02);
    if (this.unsaid && Date.now() - this.unsaid.at > cfg.behavior.resumeWindowMs) this.unsaid = null; // the moment has passed
    this.maybeSegment();
    // keep an eye on what the music bot is playing, so "what song is this?" needs no lookup
    if (this.app.nifty?.ready && this.awareness) {
      this.app.nifty
        .watch(this.guildId)
        .then(({ summary, started }) => {
          this.awareness.music = summary;
          // a new track came on: it goes in the transcript, so he knows what played and when
          if (started && this.active) this.addLine({ kind: 'event', text: `Nifty started playing ${started.title}${started.artist ? ` by ${started.artist}` : ''}${started.source ? ` (${started.source})` : ''}${started.addedBy ? `, added by ${started.addedBy}` : ', an autoplay pick'}.` });
        })
        .catch(() => (this.awareness.music = ''));
    }
    // and on what each person is playing according to Steam, for those whose Discord does not show it
    this.app.steamWatch?.(this).catch((e) => log.debug('steam watch:', e.message));
    // and on Kith: who is there, who is sharing a screen or has a camera on
    this.app.kithWatch?.(this).catch((e) => log.debug('kith watch:', e.message));
    // keep the model's prompt cache alive while people are around but not talking to the bot
    const every = cfg.llm.cacheWarmMinutes * 60000;
    if (!every || this.turn || this.app.llm.role('brain').provider !== 'anthropic') return;
    const now = Date.now();
    const peopleAround = now - this.lastHumanAt < 15 * 60000;
    if (peopleAround && now - Math.max(this.lastModelAt, this.startedWarmAt || 0) >= every) {
      this.startedWarmAt = now;
      // a request must end with a user message, so there is only something to warm once new lines exist
      if (!this.pending.length) return;
      this.conversation.push({ role: 'user', text: this.pending.splice(0).join('\n') });
      if (await this.app.llm.warm('brain', { system: this.system, conversation: this.conversation, tools: this.app.registry.defs() })) this.lastModelAt = Date.now();
    }
  }
}
