// Settings people change by talking to the bot. They persist in the database across restarts.

import { cfg } from './config.js';

export class Settings {
  constructor(db) {
    this.db = db;
    this.state = {
      voice: cfg.voice.id,
      speed: cfg.voice.speed,
      volume: cfg.voice.volume,
      chattiness: cfg.behavior.chattiness,
      ack: cfg.ack?.sound ?? 'voice', // the "I heard you" sound: voice | chime | bell | pop | blip | knock | drop | off
      languageLock: 'auto', // auto | pt | en
      ignored: [], // user ids the bot does not listen to
      aliases: [], // extra names it answers to (a nickname it was given on the server)
      mutedUntil: 0, // while in the future the bot only answers when called by name
      ...(db.setting('runtime', {}) || {}),
    };
  }

  get(key) {
    return this.state[key];
  }

  set(patch) {
    Object.assign(this.state, patch);
    this.db.setSetting('runtime', this.state);
    return this.state;
  }

  isIgnored(userId) {
    return this.state.ignored.includes(userId);
  }

  get muted() {
    return this.state.mutedUntil > Date.now();
  }

  describe() {
    const s = this.state;
    const parts = [`voice ${s.voice}`, `speed ${s.speed}x`, `volume ${Math.round(s.volume * 100)}%`, `chattiness ${Math.round(s.chattiness * 100)}%`];
    parts.push(`"heard you" sound ${s.ack ?? 'voice'}`);
    if (s.languageLock !== 'auto') parts.push(`language locked to ${s.languageLock}`);
    if (this.muted) parts.push(`muted until ${new Date(s.mutedUntil).toLocaleTimeString()} (only answers when called by name)`);
    if (s.ignored.length) parts.push(`not listening to ${s.ignored.length} person(s)`);
    return parts.join(', ');
  }
}
