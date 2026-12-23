// Turns streamed model text into speech, the way a person in a call would say it:
// waits for a gap before starting, speaks sentence by sentence, stops when someone really talks
// over it, and remembers exactly what was heard and what was left unsaid.
//
// Audio is streamed: playback starts while the rest of the sentence is still being generated, and
// the next sentence is generated while the current one plays.

import { cfg } from '../config.js';
import { logger, sleep } from '../util.js';

const log = logger('speaker');
export const PASS = '<pass>';

/** Splits a text stream into sentences as soon as each one is complete. */
export class SentenceSplitter {
  constructor() {
    this.buffer = '';
    this.started = false;
    this.passed = false;
  }

  /** Feed a delta; returns the sentences it completed. */
  feed(delta) {
    if (this.passed) return [];
    this.buffer += delta;
    if (!this.started) {
      const head = this.buffer.trimStart();
      // the model answers "<pass>" when it decides to stay quiet; wait until we can tell
      if (head.length < PASS.length && PASS.startsWith(head.toLowerCase())) return [];
      if (head.toLowerCase().startsWith(PASS)) {
        this.passed = true;
        this.buffer = '';
        return [];
      }
      this.started = true;
    }
    const out = [];
    for (;;) {
      const cut = this.boundary();
      if (cut < 0) break;
      const sentence = this.buffer.slice(0, cut).trim();
      this.buffer = this.buffer.slice(cut);
      if (sentence) out.push(sentence);
    }
    return out;
  }

  boundary() {
    const b = this.buffer;
    const re = /([.!?…]+["')\]]*)(\s+)|(\n+)/g;
    let m;
    while ((m = re.exec(b))) {
      const end = m.index + (m[1] ? m[1].length : 0);
      const head = b.slice(0, end);
      if (head.trim().length < 6) continue; // "Ok." rides along with what follows
      if ((head.match(/<(en|pt)>/gi) || []).length !== (head.match(/<\/(en|pt)>/gi) || []).length) continue; // inside a language tag
      if (/\d\.$/.test(head) && /^\d/.test(b.slice(m.index + m[0].length))) continue; // 3.5
      return m.index + m[0].length;
    }
    // a long run with no full stop: break at a comma so speech can start
    if (b.length > 160) {
      const comma = b.lastIndexOf(', ', 150);
      if (comma > 40) return comma + 2;
    }
    return -1;
  }

  /** Whatever is left when the stream ends. */
  flush() {
    const rest = this.passed ? '' : this.buffer.trim();
    this.buffer = '';
    if (!this.started && rest.toLowerCase().startsWith(PASS.slice(0, Math.max(1, rest.length)))) return [];
    return rest && rest.toLowerCase() !== PASS ? [rest] : [];
  }
}

/** Text as it is stored and shown: language tags removed. */
export const plain = (text) => String(text || '').replace(/<\/?(en|pt)>/gi, '').replace(/\s+/g, ' ').trim();

const BACKCHANNEL = new Set(
  'aham uhum hum hm ah oh ih eita sim é né pois nossa caramba caraca mano cara boa top show oloco isso exato verdade ok okay tá beleza yeah yep yes right nice lol true wow damn man bro'.split(' '),
);

/** A laugh, a cough or a word of agreement: the kind of sound people make WHILE someone talks. */
// a short line with one of these, said over him, means "stop talking"
const STOP_WORDS = /(?<!\p{L})(para|pare|parou|pera|peraí|espera|cala|calma|chega|quieto|silêncio|sh+|stop|wait|hold on|shut up|quiet)(?!\p{L})/iu;

export function isBackchannel(text) {
  const words = plain(text).toLowerCase().replace(/[^\p{L}\s']/gu, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return true; // nothing recognisable was said
  if (words.length > 3) return false;
  return words.every((w) => BACKCHANNEL.has(w) || /^(k{2,}|(ha){2,}h?|(rs)+|h+m+|a+h+|o+h+|u+h+)$/.test(w));
}

/** Audio of one sentence arriving in chunks. Buffers everything, so it can be read while it fills. */
// A sound that starts the instant the bot begins transmitting loses its first moment: Discord takes
// a few packets to open the stream on the listeners' side. A little silence first, and the sound
// itself arrives whole.
const leadIn = () => Buffer.alloc(192 * Math.max(0, cfg.ack?.leadInMs ?? 220));

export class AudioFeed {
  constructor() {
    this.chunks = [];
    this.bytes = 0;
    this.ended = false;
    this.error = null;
    this.startedAt = Date.now();
    this.firstAt = 0;
    this.endedAt = 0;
    this.waiters = [];
    this.finished = new Promise((resolve) => (this.resolveFinished = resolve));
  }

  get ms() {
    return this.bytes / 192; // 48 kHz stereo s16le
  }

  async fill(body) {
    try {
      for await (const c of body) {
        if (this.ended) break;
        if (!this.firstAt) this.firstAt = Date.now();
        this.chunks.push(Buffer.from(c.buffer, c.byteOffset, c.byteLength));
        this.bytes += c.byteLength;
        this.wake();
      }
    } catch (e) {
      this.error = e;
    }
    this.close();
  }

  close() {
    if (this.ended) return;
    this.ended = true;
    this.endedAt = Date.now();
    this.resolveFinished();
    this.wake();
  }

  wake() {
    for (const w of this.waiters.splice(0)) w();
  }

  /** Resolves when at least `bytes` are buffered, or the feed has ended. */
  async until(bytes) {
    while (!this.ended && this.bytes < bytes) await new Promise((r) => this.waiters.push(r));
  }

  async *[Symbol.asyncIterator]() {
    for (let i = 0; ; ) {
      if (i < this.chunks.length) yield this.chunks[i++];
      else if (this.ended) return;
      else await new Promise((r) => this.waiters.push(r));
    }
  }
}

export class Speaker {
  /** @param io VoiceIO-like: playStream(), stop(), talkers(), quietFor(), on('talking') */
  constructor({ io, speech, settings, memory }) {
    this.io = io;
    this.speech = speech;
    this.settings = settings;
    this.memory = memory;
    this.lexicon = null;
    this.active = null;
    // learned as it speaks: how fast audio is generated, and how long a character takes to say
    this.rate = 1.0; // seconds of audio generated per second
    this.msPerChar = 68;
  }

  refreshLexicon() {
    this.lexicon = this.memory?.speechLexicon() ?? null;
  }

  begin(opts = {}) {
    if (this.lexicon === null) this.refreshLexicon();
    this.active = new Reply(this, opts);
    return this.active;
  }

  learn(feed, text) {
    if (!feed.bytes || feed.error || !feed.endedAt) return;
    const took = feed.endedAt - feed.startedAt;
    if (took > 50) this.rate = this.rate * 0.6 + (feed.ms / took) * 0.4;
    const chars = plain(text).length;
    if (chars > 8) this.msPerChar = this.msPerChar * 0.7 + (feed.ms / chars) * 0.3;
  }

  /**
   * How much audio to hold back before starting playback so it does not run dry mid-sentence.
   * When generation is comfortably faster than speech this is a short cushion; when it is about as
   * fast as speech, enough is buffered to cover the difference.
   */
  bufferFor(text) {
    const expected = plain(text).length * this.msPerChar;
    const shortfall = this.rate < 1.1 ? expected * (1.1 - this.rate) : 0;
    return Math.round(Math.max(cfg.speech.minBufferMs ?? 180, Math.min(shortfall, 2500)));
  }
}

class Reply {
  /**
   * @param firm he was asked something, so he may finish his last words through an interruption (off when he chimed in unprompted)
   * @param nameRe matches his own name
   */
  constructor(speaker, { onInterrupt = null, maxWaitMs = 7000, hint = null, firm = false, nameRe = null, ack = null } = {}) {
    this.s = speaker;
    this.onInterrupt = onInterrupt;
    this.maxWaitMs = maxWaitMs;
    this.hint = hint;
    this.firm = firm;
    this.nameRe = nameRe;
    this.ack = ack; // a short "I heard you" sound played before anything is said
    this.cursor = 0; // the sentence being played
    this.playingSince = 0;
    this.idleSince = Date.now(); // when he last stopped making sound
    this.queue = []; // {text, feed: AudioFeed, requested: Promise}
    this.ended = false;
    this.cancelled = false;
    this.closed = false;
    this.result = { spoken: '', unsaid: '', interrupted: false, interruptedBy: null, held: false, startedAt: 0, endedAt: 0, firstAudioAt: 0 };
    this.wake = null;
    this.ttsAbort = new AbortController();
    this.finished = this.run();
  }

  /** Queue one sentence. Generation starts as soon as the previous sentence has been generated. */
  /** @param voice say this sentence in another voice (the voice setting itself does not change) */
  push(text, { voice = null } = {}) {
    if (this.ended || this.cancelled || this.closed || !text?.trim()) return;
    const feed = new AudioFeed();
    const prev = this.queue.at(-1)?.feed.finished ?? Promise.resolve();
    // one sentence is generated at a time: it keeps the order and never does work that gets thrown away
    const requested = prev.then(async () => {
      if (this.cancelled || this.closed) return feed.close();
      feed.startedAt = Date.now();
      try {
        const s = this.s.settings;
        const body = await this.s.speech.ttsStream(text, { voice: voice || s.get('voice'), speed: s.get('speed'), volume: s.get('volume'), lexicon: this.s.lexicon, hint: this.hint, signal: this.ttsAbort.signal });
        await feed.fill(body);
        if (feed.error && !this.ttsAbort.signal.aborted) log.warn('speech stream broke off:', feed.error.message);
        this.s.learn(feed, text);
      } catch (e) {
        if (!this.ttsAbort.signal.aborted) log.warn('could not synthesise a sentence:', e.message);
        feed.close();
      }
    });
    this.queue.push({ text, feed, requested });
    this.wake?.();
  }

  /** Queue a sound effect (48 kHz stereo PCM) to play in order with what is being said. */
  pushSound(pcm, label = 'sound') {
    if (this.ended || this.cancelled || this.closed || !pcm?.length) return false;
    const feed = new AudioFeed();
    const lead = leadIn();
    feed.chunks.push(lead, pcm);
    feed.bytes = lead.length + pcm.length;
    feed.firstAt = Date.now();
    feed.close();
    this.queue.push({ text: '', sound: label, feed, requested: Promise.resolve() });
    this.wake?.();
    return true;
  }

  /** A moment of silence in the queue, as when one voice hands over to another. */
  pushPause(ms) {
    if (this.ended || this.cancelled || this.closed || !(ms > 0)) return;
    const feed = new AudioFeed();
    // it takes its place after what was queued before it, so sentences are still generated one at a time
    const prev = this.queue.at(-1)?.feed.finished ?? Promise.resolve();
    const requested = prev.then(() => {
      if (!this.cancelled && !this.closed) {
        const pcm = Buffer.alloc(Math.round(ms) * 192); // 48 kHz stereo s16le
        feed.chunks.push(pcm);
        feed.bytes = pcm.length;
        feed.firstAt = Date.now();
      }
      feed.close();
    });
    this.queue.push({ text: '', sound: 'pause', feed, requested });
    this.wake?.();
  }

  end() {
    this.ended = true;
    this.wake?.();
  }

  /** Stop without it counting as an interruption (shutdown, leaving the call). */
  cancel() {
    this.cancelled = true;
    this.ttsAbort.abort();
    this.s.io.stop();
    this.wake?.();
  }

  done() {
    return this.finished;
  }

  /** How long he has been silent with nothing left to say, in milliseconds (0 while speaking or about to). */
  silentFor() {
    if (this.playingSince || this.cursor < this.queue.length) return 0;
    return Date.now() - this.idleSince;
  }

  /** Roughly how much there is left to say, in milliseconds. Unknown (Infinity) while the model is still writing. */
  remainingMs() {
    if (!this.ended) return Infinity;
    const length = (q) => (q.feed.ended ? q.feed.ms : Math.max(q.feed.ms, plain(q.text).length * this.s.msPerChar));
    let left = 0;
    for (let i = this.cursor; i < this.queue.length; i++) left += length(this.queue[i]);
    if (this.playingSince) left -= Date.now() - this.playingSince;
    return Math.max(0, left);
  }

  /**
   * Someone started talking over him: does he keep going? Only when he is about to finish anyway:
   * nobody stops dead a couple of words from the end of a sentence.
   */
  holdsFloor() {
    if (!this.firm) return false; // he chimed in unprompted: no claim on the floor
    return this.remainingMs() <= cfg.behavior.finishMs;
  }

  /** What the person who spoke over the bot turned out to have said (empty when it was just noise). */
  overlapHeard(userId, text) {
    if (this.overlap?.userId !== userId) return;
    if (this.overlap.holding) {
      // he talked through it. Their words are answered afterwards, unless they called him or told him to stop.
      clearTimeout(this.overlapTimer);
      this.overlap = null;
      const told = this.nameRe?.test(text) || (text.trim().split(/\s+/).length <= 4 && STOP_WORDS.test(text));
      if (told && this.remainingMs() > 800) this.yieldTo?.(userId);
      return;
    }
    if (isBackchannel(text)) this.settleOverlap(true);
    else this.yieldTo?.(userId);
  }

  settleOverlap(carryOn) {
    clearTimeout(this.overlapTimer);
    const o = this.overlap;
    this.overlap = null;
    if (!o) return;
    if (carryOn) this.s.io.resume?.();
    else this.yieldTo?.(o.userId);
  }

  async waitForFloor() {
    const t0 = Date.now();
    while (!this.cancelled) {
      if (this.s.io.talkers().length === 0 && this.s.io.quietFor() >= 250) return true;
      if (Date.now() - t0 > this.maxWaitMs) return false;
      await sleep(50);
    }
    return false;
  }

  async run() {
    const r = this.result;
    const said = [];
    let index = 0;
    let talker = null;
    let afterSound = false;
    // give up the floor: playback stops and the rest is kept as unsaid
    this.yieldTo = (userId) => {
      if (talker) return;
      talker = userId;
      clearTimeout(this.overlapTimer);
      this.overlap = null;
      this.s.io.stop();
    };
    const onTalking = ({ userId, voicedMs }) => {
      if (this.acking) return; // the "heard you" sound is not him talking: nothing to interrupt
      if (!this.s.io.speaking || talker) return;
      if (!this.playingSince) return; // what is playing is not this reply's: not its to stop
      const b = cfg.behavior;
      if (voicedMs < b.bargeInMs) return;
      if (this.playingSound) {
        // A sound effect is not him talking: people talk and laugh over it, and it plays to the end.
        // It is noted who spoke, so that his name or a "para" from them still stops it (overlapHeard).
        if (!this.overlap) {
          this.overlap = { userId, holding: true };
          this.overlapTimer = setTimeout(() => {
            if (this.overlap?.holding) this.overlap = null;
          }, 6000);
        }
        return;
      }
      if (!this.overlap && this.holdsFloor()) {
        // he is about to finish: he says his last words through this one
        this.overlap = { userId, holding: true };
        this.overlapTimer = setTimeout(() => {
          if (this.overlap?.holding) this.overlap = null;
        }, 6000);
        return;
      }
      if (this.overlap?.holding) return;
      if (voicedMs >= b.bargeInStopMs) return this.yieldTo(userId); // they are properly talking now
      if (!this.overlap) {
        // Someone made a sound over the bot. Like a person would, stop for a moment and find out
        // what it was: a laugh or an "aham" and it carries on; real words and it yields.
        this.overlap = { userId };
        this.s.io.pause?.();
        this.overlapTimer = setTimeout(() => {
          if (!this.overlap) return;
          // nothing was recognised in time: carry on unless they are still going
          if (this.s.io.talkers().includes(this.overlap.userId)) this.yieldTo(this.overlap.userId);
          else this.settleOverlap(true);
        }, 3000);
      }
    };
    this.s.io.on('talking', onTalking);
    try {
      if (this.ack?.length && !this.cancelled) {
        // "I heard you": at once, while the answer is still being worked out. Never over someone who is talking.
        for (let waited = 0; waited < 400 && this.s.io.talkers().length; waited += 40) await sleep(40);
        if (!this.s.io.talkers().length && !this.cancelled) {
          this.acking = true;
          await this.s.io.playStream([leadIn(), this.ack, Buffer.alloc(192 * 80)]);
          this.acking = false;
          this.acked = true; // it was heard, so a turn that ends in silence owes its closing sound
          this.idleSince = Date.now();
        }
      }
      for (;;) {
        while (index >= this.queue.length && !this.ended && !this.cancelled) await new Promise((res) => (this.wake = res));
        this.wake = null;
        if (this.cancelled || index >= this.queue.length) break;
        const item = this.queue[index];
        // hold back a cushion of audio so playback does not run dry while the rest is generated
        await item.feed.until(this.s.bufferFor(item.text) * 192);
        if (this.cancelled) break;
        if (!item.feed.bytes) {
          index++; // nothing came out for this sentence: skip it
          this.cursor = index;
          continue;
        }
        const isSound = Boolean(item.sound) && item.sound !== 'pause';
        if (!isSound && (!r.startedAt || afterSound)) {
          // never start talking over someone who is mid-sentence (a sound effect does not wait: it is not talk)
          if (!(await this.waitForFloor())) {
            r.held = !this.cancelled;
            break;
          }
        }
        if (!r.startedAt) r.startedAt = r.firstAudioAt = Date.now();
        this.cursor = index;
        this.playingSound = isSound;
        this.playingSince = Date.now();
        const played = await this.s.io.playStream(item.feed);
        this.playingSince = 0;
        this.playingSound = false;
        afterSound = isSound; // people may have talked over the sound: his next words wait for them
        if (isSound) {
          clearTimeout(this.overlapTimer);
          this.overlap = null;
        }
        this.idleSince = Date.now();
        this.cursor = index + 1;
        if (this.cancelled) break;
        if (played.completed) {
          if (item.text) said.push(item.text);
          index++;
          continue;
        }
        // cut off mid-sentence: keep the words that were actually heard (a sound effect has none)
        const words = item.sound ? [] : plain(item.text).split(' ');
        const total = item.feed.ended ? item.feed.ms : Math.max(item.feed.ms, plain(item.text).length * this.s.msPerChar);
        const heard = Math.floor(words.length * Math.min(1, played.playedMs / Math.max(1, total)));
        if (heard > 0) said.push(words.slice(0, heard).join(' ') + '…');
        r.interrupted = true;
        r.interruptedBy = talker;
        const rest = [words.slice(heard).join(' '), ...this.queue.slice(index + 1).map((q) => plain(q.text))].filter(Boolean);
        r.unsaid = rest.join(' ');
        index = this.queue.length;
        break;
      }
      if (r.held || (this.cancelled && index < this.queue.length)) {
        r.unsaid = this.queue.slice(index).map((q) => plain(q.text)).join(' ');
      }
    } finally {
      this.closed = true; // anything the model is still writing is not going to be spoken
      clearTimeout(this.overlapTimer);
      this.overlap = null;
      this.s.io.off('talking', onTalking);
      this.ttsAbort.abort();
      for (const q of this.queue) q.feed.close();
      if (this.s.active === this) this.s.active = null;
    }
    r.spoken = said.map(plain).join(' ');
    r.endedAt = Date.now();
    if (r.interrupted) this.onInterrupt?.(r);
    return r;
  }
}
