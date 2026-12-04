// Voice in and out for one call.
//
// In:  every person's audio arrives as its own stream, so speaker labels are free. Packets are
//      decoded and cut into utterances. To answer quickly, an utterance is offered for
//      recognition at the first short pause ('pause'); if the person carries on talking it is
//      withdrawn ('resumed'), and after a long silence it is closed for good ('end').
// Out: sentences are played one at a time, from audio that is still arriving, so we always know
//      exactly what was actually heard.

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import opus from '@discordjs/opus';
import {
  AudioPlayerStatus,
  EndBehaviorType,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';
import { cfg } from '../config.js';
import { logger } from '../util.js';

const { OpusEncoder } = opus; // CommonJS package: no named exports
const log = logger('voice');
const VOICED_MS2 = (32768 * 10 ** (-45 / 20)) ** 2; // mean square of a -45 dBFS frame
const FRAME_MS = 20;

/** 48 kHz stereo s16le -> 16 kHz mono s16le, plus the frame's mean square. */
export function downsample(pcm) {
  const input = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length >> 1);
  const frames = Math.floor(input.length / 6);
  const out = Buffer.allocUnsafe(frames * 2);
  let energy = 0;
  for (let i = 0; i < frames; i++) {
    const o = i * 6;
    const s = (input[o] + input[o + 1] + input[o + 2] + input[o + 3] + input[o + 4] + input[o + 5]) / 6;
    energy += s * s;
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s))), i * 2);
  }
  return { mono: out, energy: frames ? energy / frames : 0 };
}

/**
 * Cuts one person's audio into utterances. Kept separate from Discord so it can be tested.
 * Emits through `emit(name, payload)`:
 *   'pause'   {id, userId, pcm, startedAt, endedAt, voicedMs, overBot}  first short pause: probably done
 *   'resumed' {id, userId}                                              they kept talking: forget that one
 *   'end'     {id, userId}                                              long silence: definitely done
 *   'talking' {userId, voicedMs}                                        while they are mid-utterance
 */
export class Endpointer {
  constructor(emit, { isBotSpeaking = () => false } = {}) {
    this.emit = emit;
    this.isBotSpeaking = isBotSpeaking;
    this.users = new Map();
    this.seq = 0;
    this.lastVoicedAt = 0;
  }

  state(userId) {
    let s = this.users.get(userId);
    if (!s) this.users.set(userId, (s = { userId, chunks: [], bytes: 0, startedAt: 0, lastPacketAt: 0, lastVoicedAt: 0, voicedMs: 0, overBot: false, probe: null }));
    return s;
  }

  /** One decoded 20 ms frame (16 kHz mono) and whether it carries sound. */
  frame(userId, mono, voiced, now = Date.now()) {
    const s = this.state(userId);
    if (!s.startedAt) {
      if (!voiced) return; // do not open an utterance on background noise
      s.startedAt = now;
      s.overBot = this.isBotSpeaking();
    } else {
      // keep natural pauses (capped), so words on either side of a gap do not run together
      const gap = now - s.lastPacketAt - FRAME_MS;
      if (gap > 60) {
        const silence = Buffer.alloc(Math.min(gap, 300) * 32);
        s.chunks.push(silence);
        s.bytes += silence.length;
      }
    }
    s.lastPacketAt = now;
    s.chunks.push(mono);
    s.bytes += mono.length;
    if (!voiced) return;
    s.voicedMs += FRAME_MS;
    s.lastVoicedAt = now;
    this.lastVoicedAt = now;
    if (this.isBotSpeaking()) s.overBot = true;
    if (s.probe) {
      this.emit('resumed', { id: s.probe.id, userId });
      s.probe = null;
    }
    this.emit('talking', { userId, voicedMs: s.voicedMs });
  }

  offer(s) {
    s.probe = { id: ++this.seq };
    this.emit('pause', { id: s.probe.id, userId: s.userId, pcm: Buffer.concat(s.chunks, s.bytes), startedAt: s.startedAt, endedAt: s.lastVoicedAt, voicedMs: s.voicedMs, overBot: s.overBot });
  }

  reset(s) {
    s.chunks = [];
    s.bytes = 0;
    s.startedAt = 0;
    s.voicedMs = 0;
    s.overBot = false;
    s.probe = null;
  }

  tick(now = Date.now()) {
    const b = cfg.behavior;
    for (const s of this.users.values()) {
      if (!s.startedAt) continue;
      const quiet = now - s.lastVoicedAt;
      const real = s.voicedMs >= b.minVoicedMs;
      if (!s.probe && real && quiet >= b.pauseMs) this.offer(s);
      if (quiet >= b.silenceMs || now - s.startedAt >= b.maxUtteranceMs) {
        if (real) {
          if (!s.probe) this.offer(s);
          this.emit('end', { id: s.probe.id, userId: s.userId });
        }
        this.reset(s); // a cough or a click: dropped
      }
    }
  }

  /** The offered utterance was accepted: clear it. False if the person has resumed since. */
  commit(userId, id) {
    const s = this.users.get(userId);
    if (!s?.probe || s.probe.id !== id) return false;
    this.reset(s);
    return true;
  }

  drop(userId) {
    const s = this.users.get(userId);
    if (!s) return;
    if (s.startedAt && s.voicedMs >= cfg.behavior.minVoicedMs) {
      if (!s.probe) this.offer(s);
      this.emit('end', { id: s.probe.id, userId });
    }
    this.users.delete(userId);
  }

  talkers(now = Date.now()) {
    return [...this.users.values()].filter((s) => s.startedAt && now - s.lastVoicedAt < 400).map((s) => s.userId);
  }
}

export class VoiceIO extends EventEmitter {
  constructor({ guild, channel, isIgnored = () => false }) {
    super();
    this.guild = guild;
    this.channel = channel;
    this.isIgnored = isIgnored;
    this.streams = new Map(); // userId -> {stream, decoder}
    this.endpointer = new Endpointer((name, payload) => this.emit(name, payload), { isBotSpeaking: () => this.speaking });
    this.connection = null;
    this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play, maxMissedFrames: 100 } });
    this.player.on('error', (e) => log.warn('player error:', e.message));
    this.current = null; // playback in progress
    this.ticker = null;
    this.left = false;
  }

  async join() {
    this.connection = joinVoiceChannel({
      channelId: this.channel.id,
      guildId: this.guild.id,
      adapterCreator: this.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
      daveEncryption: true,
    });
    this.connection.on('error', (e) => log.warn('connection error:', e.message));
    this.connection.on(VoiceConnectionStatus.Disconnected, async () => {
      if (this.left) return;
      try {
        // moved to another channel or a brief network drop: this resolves if it is recovering
        await Promise.race([
          entersState(this.connection, VoiceConnectionStatus.Signalling, 5000),
          entersState(this.connection, VoiceConnectionStatus.Connecting, 5000),
        ]);
      } catch {
        if (!this.left) this.emit('disconnected');
      }
    });
    await entersState(this.connection, VoiceConnectionStatus.Ready, 30000);
    this.connection.subscribe(this.player);
    this.connection.receiver.speaking.on('start', (userId) => this.listen(userId));
    for (const [, m] of this.channel.members) if (!m.user.bot) this.listen(m.id);
    this.ticker = setInterval(() => this.endpointer.tick(), 40);
    log.info(`joined voice channel "${this.channel.name}"`);
  }

  listen(userId) {
    if (this.streams.has(userId) || this.left) return;
    const m = this.guild.members.cache.get(userId);
    if (m?.user.bot && cfg.behavior.ignoreBots) return;
    if (userId === this.guild.client.user.id) return;
    const decoder = new OpusEncoder(48000, 2);
    const stream = this.connection.receiver.subscribe(userId, { end: { behavior: EndBehaviorType.Manual } });
    stream.on('data', (packet) => {
      if (this.isIgnored(userId)) return;
      let pcm;
      try {
        pcm = decoder.decode(packet);
      } catch {
        return;
      }
      const { mono, energy } = downsample(pcm);
      this.endpointer.frame(userId, mono, energy > VOICED_MS2);
    });
    stream.on('error', (e) => log.warn(`receive stream ${userId}:`, e.message));
    this.streams.set(userId, { stream, decoder });
  }

  unlisten(userId) {
    const s = this.streams.get(userId);
    if (!s) return;
    this.endpointer.drop(userId);
    try {
      s.stream.destroy();
    } catch {
      /* already closed */
    }
    this.streams.delete(userId);
  }

  commit(userId, id) {
    return this.endpointer.commit(userId, id);
  }

  /** People who are mid-utterance right now. */
  talkers() {
    return this.endpointer.talkers();
  }

  /** Milliseconds since anyone last made a sound. */
  quietFor() {
    return Date.now() - this.endpointer.lastVoicedAt;
  }

  get speaking() {
    return this.current != null;
  }

  /**
   * Plays audio that may still be arriving (an async iterable of 48 kHz stereo PCM chunks).
   * Resolves when it ends or is stopped: {completed, playedMs}.
   */
  playStream(chunks) {
    if (this.left) return Promise.resolve({ completed: true, playedMs: 0 });
    const pass = new PassThrough({ highWaterMark: 8 * 1024 * 1024 });
    let over = false;
    (async () => {
      try {
        for await (const c of chunks) {
          if (over) break;
          pass.write(c);
        }
      } catch (e) {
        log.warn('audio stream failed:', e.message);
      }
      pass.end();
    })();
    const resource = createAudioResource(pass, { inputType: StreamType.Raw });
    return new Promise((resolve) => {
      const done = (completed) => {
        if (this.current?.resource !== resource) return;
        this.player.off(AudioPlayerStatus.Idle, onIdle);
        over = true;
        this.current = null;
        pass.destroy();
        resolve({ completed, playedMs: resource.playbackDuration || 0 });
      };
      const onIdle = () => done(!this.current?.stopped);
      this.current = { resource, stopped: false, done };
      this.player.on(AudioPlayerStatus.Idle, onIdle);
      this.player.play(resource);
    });
  }

  /** Holds playback where it is (someone spoke over the bot); resume() carries on from there. */
  pause() {
    if (this.current && !this.current.paused) {
      this.current.paused = true;
      this.player.pause(true);
    }
  }

  resume() {
    if (this.current?.paused) {
      this.current.paused = false;
      this.player.unpause();
    }
  }

  /** Stops whatever is playing, immediately. */
  stop() {
    if (!this.current) return;
    this.current.stopped = true;
    const { done } = this.current;
    this.player.stop(true);
    done(false);
  }

  leave() {
    if (this.left) return;
    this.left = true;
    clearInterval(this.ticker);
    this.stop();
    for (const id of [...this.streams.keys()]) this.unlisten(id);
    try {
      this.connection?.destroy();
    } catch {
      /* already destroyed */
    }
    log.info('left the voice channel');
  }
}
