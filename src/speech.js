// Client for the local speech service (speech/server.py): starts it, waits for it, talks to it.
// The engines behind it are chosen in config.speech and can be swapped without touching this file.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { ROOT, cfg } from './config.js';
import { logger, sleep } from './util.js';

const log = logger('speech');

export class SpeechService {
  constructor({ port = cfg.speech.port, only = 'stt,tts,embed' } = {}) {
    this.port = port;
    this.only = only;
    this.base = `http://127.0.0.1:${port}`;
    this.child = null;
    this.stopping = false;
  }

  async health() {
    try {
      const r = await fetch(`${this.base}/health`, { signal: AbortSignal.timeout(2000) });
      return r.ok ? await r.json() : null;
    } catch {
      return null;
    }
  }

  /** Starts the Python service unless one is already answering on the port. */
  async start() {
    if (await this.health()) {
      log.info(`using the speech service already running on port ${this.port}`);
      return;
    }
    const config = JSON.stringify({ stt: cfg.speech.stt, tts: cfg.speech.tts, embed: cfg.speech.embed });
    this.stopping = false;
    // a relative interpreter path is relative to the project; a bare name ("python") comes from PATH
    // an engine that needs its own environment (speech.envs) overrides the usual interpreter
    const chosen = cfg.speech.envs?.[cfg.speech.tts?.engine] || cfg.speech.python;
    const python = /[\\/]/.test(chosen) ? path.resolve(ROOT, chosen) : chosen;
    this.child = spawn(python, [path.join(ROOT, 'speech', 'server.py'), '--port', String(this.port), '--config', config, '--only', this.only], {
      cwd: ROOT,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const relay = (buf) => {
      for (const line of buf.toString('utf8').split(/\r?\n/)) {
        if (!line.trim() || /it\/s\]|iB\/s\]|UserWarning|warnings\.warn/.test(line)) continue;
        log.info(line.replace(/^\[speech\]\s*/, ''));
      }
    };
    this.child.stdout.on('data', relay);
    this.child.stderr.on('data', relay);
    this.child.on('exit', (code) => {
      this.child = null;
      if (this.stopping) return;
      // it should never die, but if a native library takes it down, bring it straight back
      const now = Date.now();
      this.crashes = (this.crashes || []).filter((t) => now - t < 10 * 60000).concat(now);
      if (this.crashes.length > 5) return log.error(`speech service exited (code ${code}) for the sixth time in ten minutes: not restarting it again. Restart Jack.`);
      log.warn(`speech service exited (code ${code}): restarting it`);
      this.recovering = sleep(800)
        .then(() => this.start())
        .then(() => this.ready(this.only.split(','), 180000))
        .then(() => log.info('speech service is back'))
        .catch((e) => log.error('speech service did not come back:', e.message))
        .finally(() => (this.recovering = null));
    });
  }

  /** Runs a request; if the service is down or restarting, waits for it and tries once more. */
  async withRecovery(fn) {
    try {
      return await fn();
    } catch (e) {
      if (this.stopping || e.name === 'AbortError' || e.name === 'TimeoutError' || /^(stt|tts|embed) failed: [45]\d\d/.test(e.message)) throw e;
      await sleep(300); // give the exit handler a moment to notice
      if (!this.recovering) throw e;
      await this.recovering;
      return fn();
    }
  }

  /** Resolves once the named engines are ready; throws if one failed to load. */
  async ready(kinds = this.only.split(','), timeoutMs = 600000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const h = await this.health();
      if (h) {
        const bad = kinds.find((k) => String(h[k]?.status).startsWith('error'));
        if (bad) throw new Error(`speech engine "${bad}" failed: ${h[bad].status}`);
        if (kinds.every((k) => h[k]?.status === 'ready')) return h;
      } else if (!this.child && Date.now() - t0 > 5000) {
        throw new Error('speech service is not running');
      }
      await sleep(500);
    }
    throw new Error('speech service did not become ready in time');
  }

  async isReady(kind) {
    const h = await this.health();
    return h?.[kind]?.status === 'ready';
  }

  /** @param pcm Buffer of 16 kHz mono s16le  @returns {text, language, ...} (text is '' when nothing was said) */
  async stt(pcm, { langs = cfg.languages, lock = 'auto', prior = null, prompt = null } = {}) {
    const opts = encodeURIComponent(JSON.stringify({ langs, lock, prior, prompt }));
    return this.withRecovery(async () => {
      const r = await fetch(`${this.base}/stt?opts=${opts}`, { method: 'POST', body: pcm, headers: { 'Content-Type': 'application/octet-stream' }, signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error(`stt failed: ${r.status} ${await r.text()}`);
      return r.json();
    });
  }

  /**
   * What someone who is still talking has said so far: {words: [{w, s, e}], language}, times in ms.
   * {busy: true} when a finished line is being transcribed (those go first) or it did not work out;
   * {unsupported: true} when the engine cannot do it.
   */
  async sttLive(pcm, { langs = cfg.languages, lock = 'auto', prior = null, prompt = null } = {}) {
    try {
      const opts = encodeURIComponent(JSON.stringify({ langs, lock, prior, prompt, live: true }));
      const r = await fetch(`${this.base}/stt?opts=${opts}`, { method: 'POST', body: pcm, headers: { 'Content-Type': 'application/octet-stream' }, signal: AbortSignal.timeout(6000) });
      return r.ok ? await r.json() : { busy: true };
    } catch {
      return { busy: true };
    }
  }

  /** @returns {pcm: Buffer (48 kHz stereo s16le), info: {duration_ms, spans, base}} */
  async tts(text, { voice, speed = 1, lexicon = null, hint = null, signal } = {}) {
    const r = await fetch(`${this.base}/tts`, {
      method: 'POST',
      body: JSON.stringify({ text, voice, speed, lexicon, hint }),
      headers: { 'Content-Type': 'application/json' },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000),
    });
    if (!r.ok) throw new Error(`tts failed: ${r.status} ${await r.text()}`);
    const info = JSON.parse(r.headers.get('x-info') || '{}');
    return { pcm: Buffer.from(await r.arrayBuffer()), info };
  }

  /**
   * Speech as it is generated: resolves to an async iterable of 48 kHz stereo s16le chunks.
   * With a streaming engine the first chunk arrives long before the sentence is finished.
   */
  async ttsStream(text, { voice, speed = 1, volume = 1, lexicon = null, hint = null, signal } = {}) {
    const r = await fetch(`${this.base}/tts_stream`, {
      method: 'POST',
      body: JSON.stringify({ text, voice, speed, volume, lexicon, hint }),
      headers: { 'Content-Type': 'application/json' },
      signal,
    });
    if (!r.ok) throw new Error(`tts failed: ${r.status} ${await r.text()}`);
    return r.body;
  }

  async voices() {
    const r = await fetch(`${this.base}/voices`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`voices failed: ${r.status}`);
    return (await r.json()).voices;
  }

  async embed(texts, kind = 'passage') {
    if (!texts.length) return [];
    const r = await fetch(`${this.base}/embed`, { method: 'POST', body: JSON.stringify({ texts, kind }), headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(60000) });
    if (!r.ok) throw new Error(`embed failed: ${r.status} ${await r.text()}`);
    return (await r.json()).vectors;
  }

  async stop() {
    this.stopping = true;
    if (!this.child) return;
    try {
      await fetch(`${this.base}/shutdown`, { method: 'POST', signal: AbortSignal.timeout(1500) });
    } catch {
      /* fall through to kill */
    }
    try {
      this.child?.kill();
    } catch {
      /* already gone */
    }
  }

  /** Applies new engine settings by restarting the service. */
  async restart() {
    await this.stop();
    await sleep(800);
    await this.start();
  }
}
