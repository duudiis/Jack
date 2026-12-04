// The "I heard you" sound: something short played the instant he is triggered (his name, a
// follow-up, an opening he takes), before the answer exists, so people know right away whether
// they were heard.
//
// Two kinds. "voice": a short "hm?", "oi?", "fala" in his own current voice, picked at random from
// a set recorded once per voice through the speech engine and kept in data/acks. The others are
// small synthesised effects (deep, chime, bell, pop, blip, knock, drop), each with a closing
// counterpart for when he was triggered and then chose to say nothing. The choice is a setting he can
// change with a tool, like his voice; "off" plays nothing.

import fs from 'node:fs';
import path from 'node:path';
import { cfg, DATA } from '../config.js';
import { logger } from '../util.js';

const log = logger('acks');
const RATE = 48000;
const DIR = path.join(DATA, 'acks');
const VERSION = 'v2'; // of how the recordings are cut: changing it has them made again

/** What he "says" to show he heard: short enough to be over before the answer starts. */
const PHRASES = ['Hm?', 'Hmm?', 'Hm.', 'Hmm.', 'Hum?', 'Uhum?', 'Aham?', 'Ahn?', 'Hã?', 'Oi?', 'Oi.', 'Opa.', 'Fala.', 'Diga.', 'Sim?', 'Eu.', 'Hm, fala.', 'Opa, fala.', 'Tô aqui.', 'Manda.'];

/** Stereo 16-bit PCM from a function of time (seconds) that returns a sample between -1 and 1. */
function synth(ms, fn) {
  const n = Math.round((ms / 1000) * RATE);
  const out = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    // a few milliseconds of fade at both ends, so it never clicks
    const edge = Math.min(1, i / (RATE * 0.004), (n - i) / (RATE * 0.008));
    const v = Math.round(Math.max(-1, Math.min(1, fn(t) * edge)) * 32767);
    out.writeInt16LE(v, i * 4);
    out.writeInt16LE(v, i * 4 + 2);
  }
  return out;
}
const sine = (f, t) => Math.sin(2 * Math.PI * f * t);
const note = (f, t, start, decay) => (t < start ? 0 : sine(f, t - start) * Math.exp(-(t - start) / decay));

// a soft, round note: the tone with a little of its octave, for the low sounds
const warm = (f, t, start, decay) => note(f, t, start, decay) + 0.22 * note(f * 2, t, start, decay * 0.6);
const bellAt = (f, t, decay) => note(f, t, 0, decay) + 0.5 * note(f * 2.76, t, 0, decay * 0.55) + 0.25 * note(f * 5.4, t, 0, decay * 0.32);

/**
 * Each effect comes as a pair: "heard" when he is triggered, and "pass" when he then decides to say
 * nothing, which is the same idea closing instead of opening (falling where the other rises, lower, softer).
 */
// a plain beep from `from` to `to` seconds, with soft edges
const beep = (f, t, from, to) => (t < from || t > to ? 0 : sine(f, t - from) * Math.min(1, (t - from) / 0.006, (to - t) / 0.02));

export const EFFECTS = {
  // low and soft, two round notes rising: the kind of sound a smart speaker makes when it wakes
  deep: {
    heard: () => synth(600, (t) => 0.5 * (warm(196, t, 0, 0.17) + warm(293.7, t, 0.17, 0.2))),
    pass: () => synth(600, (t) => 0.4 * (warm(293.7, t, 0, 0.17) + warm(196, t, 0.17, 0.2))),
  },
  chime: {
    heard: () => synth(720, (t) => 0.32 * (note(1318.5, t, 0, 0.19) + note(1760, t, 0.17, 0.24))),
    pass: () => synth(720, (t) => 0.26 * (note(1760, t, 0, 0.19) + note(1318.5, t, 0.17, 0.24))),
  },
  bell: {
    heard: () => synth(950, (t) => 0.3 * bellAt(880, t, 0.34)),
    pass: () => synth(720, (t) => 0.24 * bellAt(587.3, t, 0.25)),
  },
  pop: {
    heard: () => synth(220, (t) => 0.5 * Math.sin(2 * Math.PI * (380 * t + 2200 * t * t)) * Math.exp(-t / 0.075)),
    pass: () => synth(220, (t) => 0.42 * Math.sin(2 * Math.PI * (900 * t - 2000 * t * t)) * Math.exp(-t / 0.075)),
  },
  blip: {
    heard: () => synth(340, (t) => 0.3 * (beep(660, t, 0, 0.13) + beep(990, t, 0.17, 0.33))),
    pass: () => synth(340, (t) => 0.25 * (beep(990, t, 0, 0.13) + beep(660, t, 0.17, 0.33))),
  },
  knock: {
    heard: () => synth(440, (t) => 0.6 * (note(190, t, 0, 0.05) + note(170, t, 0.21, 0.05))),
    pass: () => synth(260, (t) => 0.45 * note(130, t, 0, 0.065)),
  },
  drop: {
    heard: () => synth(330, (t) => 0.4 * Math.sin(2 * Math.PI * (1250 * t - 1300 * t * t)) * Math.exp(-t / 0.13)),
    pass: () => synth(330, (t) => 0.32 * Math.sin(2 * Math.PI * (700 * t - 650 * t * t)) * Math.exp(-t / 0.13)),
  },
};
export const ACK_SOUNDS = ['voice', ...Object.keys(EFFECTS), 'off'];

/** Cuts the silence a voice engine leaves before and after a short word, and caps its length. */
function trim(pcm, maxMs = 1600) {
  const quiet = 150; // low enough to keep the breath a "hm" starts with
  let a = 0;
  let b = pcm.length - 4;
  while (a < b && Math.abs(pcm.readInt16LE(a)) < quiet) a += 4;
  while (b > a && Math.abs(pcm.readInt16LE(b)) < quiet) b -= 4;
  a = Math.max(0, a - 0.07 * RATE * 4);
  b = Math.min(pcm.length, b + 0.14 * RATE * 4);
  a -= a % 4;
  b -= b % 4;
  return pcm.subarray(a, Math.min(b, a + Math.round((maxMs / 1000) * RATE) * 4));
}

function scaled(pcm, k) {
  if (Math.abs(k - 1) < 0.02) return pcm;
  const out = Buffer.alloc(pcm.length);
  for (let i = 0; i + 1 < pcm.length; i += 2) out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(i) * k))), i);
  return out;
}

export class Acks {
  constructor({ speech, settings }) {
    this.speech = speech;
    this.settings = settings;
    this.voices = new Map(); // voice id -> [PCM]
    this.building = new Set();
    this.effects = new Map();
    this.last = null;
  }

  kind() {
    const k = this.settings.get('ack') ?? cfg.ack?.sound ?? 'voice';
    return ACK_SOUNDS.includes(k) ? k : 'voice';
  }

  effect(name, which = 'heard') {
    const key = `${name}/${which}`;
    if (!this.effects.has(key)) this.effects.set(key, EFFECTS[name][which]());
    return this.effects.get(key);
  }

  /**
   * The closing sound for when he was triggered, made his "heard you" sound, and then decided to say
   * nothing: each effect has its own. With his voice as the sound, the low closing tone, quietly.
   */
  passSound() {
    const kind = this.kind();
    if (kind === 'off' || cfg.ack?.passSound === false) return null;
    const volume = (this.settings.get('volume') ?? 1) * (cfg.ack?.volume ?? 0.6);
    return kind === 'voice' ? scaled(this.effect('deep', 'pass'), volume * 0.7) : scaled(this.effect(kind, 'pass'), volume);
  }

  /** The sound to play now, or null for none. Never the same recorded one twice in a row. */
  pick() {
    const kind = this.kind();
    if (kind === 'off') return null;
    const volume = this.settings.get('volume') ?? 1;
    if (kind !== 'voice') return scaled(this.effect(kind), volume * (cfg.ack?.volume ?? 0.6));
    const voice = this.settings.get('voice');
    const set = this.voices.get(voice);
    if (!set?.length) {
      this.prepare(voice); // recorded in the background; until then a soft effect stands in
      return scaled(this.effect('pop'), volume * (cfg.ack?.volume ?? 0.6));
    }
    let pcm;
    do pcm = set[Math.floor(Math.random() * set.length)];
    while (set.length > 1 && pcm === this.last);
    this.last = pcm;
    return scaled(pcm, cfg.ack?.voiceVolume ?? 0.9);
  }

  /** Loads the recordings for a voice, making the missing ones through the speech engine (once per voice). */
  async prepare(voice = this.settings.get('voice')) {
    if (!voice || this.building.has(voice)) return;
    this.building.add(voice);
    const dir = path.join(DIR, String(voice).replace(/[^\w.-]+/g, '_'));
    try {
      fs.mkdirSync(dir, { recursive: true });
      // recordings made with an earlier way of cutting them are made again
      for (const f of fs.readdirSync(dir)) if (!f.startsWith(`${VERSION}-`)) fs.rmSync(path.join(dir, f), { force: true });
      const set = [];
      for (const [i, phrase] of PHRASES.entries()) {
        const file = path.join(dir, `${VERSION}-${String(i + 1).padStart(2, '0')}.pcm`);
        if (!fs.existsSync(file)) {
          try {
            const body = await this.speech.ttsStream(phrase, { voice, speed: 1, volume: this.settings.get('volume') ?? 1, hint: 'pt' });
            const chunks = [];
            for await (const c of body) chunks.push(Buffer.from(c.buffer, c.byteOffset, c.byteLength));
            const pcm = trim(Buffer.concat(chunks));
            if (pcm.length < RATE * 4 * 0.08) continue; // nothing audible came out
            fs.writeFileSync(file, pcm);
          } catch (e) {
            log.debug(`"${phrase}" in ${voice}: ${e.message}`);
            continue;
          }
        }
        set.push(fs.readFileSync(file));
        this.voices.set(voice, [...set]); // usable as soon as the first ones exist
      }
      if (set.length) log.info(`"heard you" sounds ready for the voice ${voice}: ${set.length}`);
      // a few voices' worth is kept; older sets make room
      const kept = fs.readdirSync(DIR).map((d) => ({ d, at: fs.statSync(path.join(DIR, d)).mtimeMs })).sort((x, y) => y.at - x.at);
      for (const old of kept.slice(cfg.ack?.keepVoices ?? 6)) fs.rmSync(path.join(DIR, old.d), { recursive: true, force: true });
    } catch (e) {
      log.debug('preparing the sounds:', e.message);
    } finally {
      this.building.delete(voice);
    }
  }
}
