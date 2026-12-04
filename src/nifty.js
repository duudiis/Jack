// Client for Nifty, the music bot, through the Nifty Dashboard's assistant API.
// The contract it speaks is written down in docs/nifty-assistant-api.md.
//
// Set nifty.url in config.json (the dashboard's address) and NIFTY_ASSISTANT_TOKEN in .env.

import { cfg } from './config.js';

const ms = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);

export function clockTime(millis) {
  const s = Math.max(0, Math.round(ms(millis) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** Where a link plays from: "YouTube", "Deezer", "Spotify", "SoundCloud", or '' when it does not say. */
export function sourceOf(url) {
  const u = String(url || '');
  return /youtu\.?be|youtube\.com/i.test(u) ? 'YouTube' : /deezer\./i.test(u) ? 'Deezer' : /spotify\./i.test(u) ? 'Spotify' : /soundcloud\./i.test(u) ? 'SoundCloud' : '';
}

/** One track, whatever field names the dashboard uses for it. */
export function trackOf(t) {
  if (!t) return null;
  const url = t.songUrl || t.url || t.source_url || '';
  return {
    title: t.title || 'Unknown',
    artist: t.artist || '',
    duration: ms(t.duration ?? t.duration_ms),
    url,
    source: sourceOf(url),
    addedBy: t.addedBy || t.added_by || '',
    trackId: t.track_id,
    entryId: t.entry_id,
    autoId: t.auto_id, // only on autoplay suggestions: the stable id their actions take
  };
}

export const trackLine = (t) => `${t.title}${t.artist ? ` by ${t.artist}` : ''}${t.duration ? ` (${clockTime(t.duration)})` : ''}`;
/** The same with where it comes from: "Numb by Linkin Park (3:07, Deezer)". */
export const trackFull = (t) => `${t.title}${t.artist ? ` by ${t.artist}` : ''}${t.duration || t.source ? ` (${[t.duration ? clockTime(t.duration) : '', t.source].filter(Boolean).join(', ')})` : ''}`;

export class Nifty {
  constructor() {
    this.bots = new Map(); // guildId -> botId, learned from the last state read
    this.asked = new Map(); // guildId -> the last few things put on through the assistant: [{at, by, query, got}]
    this.heard = new Map(); // guildId -> the track last seen playing, to notice when it changes
  }

  /** Keeps what was asked for and what that turned into, so "that is not the one" can be put right. */
  noteAsked(guildId, entry) {
    const list = this.asked.get(String(guildId)) || [];
    list.push({ at: Date.now(), ...entry });
    this.asked.set(String(guildId), list.slice(-5));
  }

  lastAsked(guildId, withinMs = 20 * 60000) {
    return (this.asked.get(String(guildId)) || []).filter((a) => Date.now() - a.at < withinMs);
  }

  get url() {
    return String(cfg.nifty?.url || '').replace(/\/+$/, '');
  }

  get ready() {
    return Boolean(this.url && process.env.NIFTY_ASSISTANT_TOKEN);
  }

  async request(method, path, { query, body } = {}) {
    if (!this.ready) throw new Error('Nifty is not connected yet: set nifty.url in config.json and NIFTY_ASSISTANT_TOKEN in .env');
    const qs = query ? `?${new URLSearchParams(Object.entries(query).filter(([, v]) => v !== undefined && v !== null && v !== ''))}` : '';
    let r;
    try {
      r = await fetch(`${this.url}${path}${qs}`, {
        method,
        headers: { Authorization: `Bearer ${process.env.NIFTY_ASSISTANT_TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(8000),
      });
    } catch (e) {
      throw new Error(`the Nifty dashboard did not answer (${e.name === 'TimeoutError' ? 'timed out' : e.message})`);
    }
    if (r.status === 401 || r.status === 403) throw new Error('the Nifty dashboard rejected the assistant token');
    if (r.status === 404) throw new Error('the Nifty dashboard does not have the assistant API yet (see docs/nifty-assistant-api.md)');
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.message || `the Nifty dashboard answered ${r.status}`);
    return data;
  }

  /** {connected, botId, botName, player|null, queue} for a server. */
  async state(guildId) {
    const s = await this.request('GET', '/assistant/state', { query: { guildId, botId: this.bots.get(String(guildId)) } });
    if (s.botId) this.bots.set(String(guildId), String(s.botId));
    const tracks = (s.queue?.tracks || []).map(trackOf);
    const position = ms(s.queue?.position ?? s.player?.position);
    return {
      connected: s.connected !== false,
      botName: s.botName || 'Nifty',
      player: s.player?.track ? { ...s.player, track: trackOf(s.player.track), progress: ms(s.player.progress) } : null,
      tracks,
      position,
      upcoming: tracks.filter((t) => ms(t.trackId) > position),
      autoplay: Boolean(s.queue?.autoplay?.enabled),
      // "Next from: Autoplay": what Nifty will put on by itself once the queue runs out, in order
      suggestions: (s.queue?.autoplay?.tracks || []).map(trackOf).filter((t) => t.autoId != null),
    };
  }

  /** Sends a control action on behalf of a Discord user. Returns {delivered}. */
  async action(guildId, userId, action, args = {}) {
    // ids go as strings: a Discord id sent as a JSON number loses its last digits, and the dashboard rejects it
    const botId = this.bots.get(String(guildId));
    const res = await this.request('POST', '/assistant/action', { body: { guildId: String(guildId), ...(botId ? { botId: String(botId) } : {}), userId: String(userId), action, ...args } });
    return { delivered: res.delivered !== false };
  }

  /** Search results flattened to [{kind, title, artist, play}] where `play` is what to hand to the play action. */
  async search(query) {
    const res = await this.request('GET', '/assistant/search', { query: { query } });
    const out = [];
    for (const section of res.sections || []) {
      for (const item of section.items || []) {
        const play = item.playQuery || item.url || (item.videoId ? `https://www.youtube.com/watch?v=${item.videoId}` : '');
        const kind = item.kind || section.kind || 'song';
        // a video is always YouTube; a song is from the catalogue (Deezer) unless its link says otherwise
        const source = sourceOf(play) || (item.videoId || kind === 'video' ? 'YouTube' : /deezer/i.test(String(item.browseId || item.artistBrowseId || '')) ? 'Deezer' : '');
        if (item.title && play) out.push({ kind, title: item.title, artist: item.artist || item.subtitle || '', duration: item.duration || '', source, play });
      }
    }
    return out;
  }

  /** One line for the bot's awareness of what is playing, or '' when nothing is. */
  async summary(guildId) {
    return (await this.watch(guildId)).summary;
  }

  /**
   * The same line, plus what changed since the last look: {summary, started} where `started` is the
   * track that came on since then (null when it is the same one, or on the first look).
   */
  async watch(guildId) {
    const s = await this.state(guildId);
    const key = String(guildId);
    const t = s.player?.track || null;
    const id = t ? `${t.entryId ?? ''}|${t.title}|${t.artist}` : '';
    const before = this.heard.get(key);
    this.heard.set(key, id);
    const started = t && before !== undefined && before !== id ? t : null;
    if (!t) return { summary: '', started: null };
    const next = s.upcoming[0] || (s.autoplay ? s.suggestions[0] : null);
    const after = next ? `; next: ${trackFull(next)}${s.upcoming[0] ? (s.upcoming.length > 1 ? `, then ${s.upcoming.length - 1} more` : '') : ' (an autoplay pick)'}` : `; nothing after it${s.autoplay ? '' : ' (autoplay off)'}`;
    const asked = this.lastAsked(guildId).slice(-2).map((a) => `"${a.query}"${a.by ? ` for ${a.by}` : ''} -> ${a.got}`).join('; ');
    const summary = `${s.player.playing ? 'playing' : 'paused'}: ${trackFull(t)} at ${clockTime(s.player.progress)}${t.addedBy ? `, added by ${t.addedBy}` : ''}; volume ${s.player.volume}${after}${asked ? `. What you put on lately: ${asked}` : ''}`;
    return { summary, started };
  }
}
