// Memory: the raw archive plus everything derived from it (search index, facts, pages, lexicon).

import fs from 'node:fs';
import path from 'node:path';
import { DATA } from '../config.js';
import { clock, dateTime, dayStamp, logger, slugify, truncate } from '../util.js';
import { ftsQuery, searchWords } from './db.js';

const log = logger('memory');
const PAGES_DIR = path.join(DATA, 'pages');
// links that are not worth keeping: files and GIFs hosted by Discord and GIF sites, links to messages
const SKIP_LINK = /^https?:\/\/((cdn|media|images-ext-\d)\.discordapp\.(com|net)|(\w+\.)?tenor\.com|(\w+\.)?giphy\.com|discord\.com\/channels)\b/i;
// private messages stay out of anything that reads across channels: they belong to that conversation
const NOT_DM = "COALESCE(lower(channel_name), '') != 'dm'";
const j = (v) => JSON.stringify(v ?? null);
const pj = (v, fallback) => {
  try {
    return v == null ? fallback : JSON.parse(v);
  } catch {
    return fallback;
  }
};

/** How a spoken line came in, for the label next to the name (explained in src/brain/prompts.js). */
function howHeard(meta) {
  const m = typeof meta === 'string' ? pj(meta, null) : meta;
  return m?.more ? ' (still talking)' : m?.part ? ' (went on)' : m?.unsure ? ' (unclear)' : '';
}

function toVec(blob) {
  return new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/** How many letters differ between two words, or more than `max` when it is over that. */
function distance(a, b, max) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let least = i;
    for (let k = 1; k <= b.length; k++) {
      row[k] = Math.min(prev[k] + 1, row[k - 1] + 1, prev[k - 1] + (a[i - 1] === b[k - 1] ? 0 : 1));
      least = Math.min(least, row[k]);
    }
    if (least > max) return max + 1;
    prev = row;
  }
  return prev[b.length];
}

export class Memory {
  /** @param db from openDatabase()  @param speech SpeechService (for embeddings) or null */
  constructor(db, speech = null) {
    this.db = db;
    this.speech = speech;
    this.vectors = null; // chunk id -> Float32Array, loaded on first search
    this.names = new Map();
    // readable copies of pages are only written for the real database, never for test ones
    this.pagesDir = path.basename(db.file || '') === 'memory.db' ? PAGES_DIR : null;
  }

  // ------------------------------------------------------------------ people

  seePerson({ id, name, bot = false, ts = Date.now() }) {
    if (!id) return;
    const row = this.db.get('SELECT name, names FROM people WHERE user_id = ?', id);
    const names = new Set(pj(row?.names, []));
    if (name) names.add(name);
    this.db.run(
      `INSERT INTO people (user_id, name, names, first_seen, last_seen, is_bot) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET name = COALESCE(excluded.name, name), names = excluded.names, last_seen = excluded.last_seen`,
      id, name || row?.name || id, j([...names]), ts, ts, bot,
    );
    if (name) this.names.set(id, name);
    if (!bot && name && !this.db.get('SELECT slug FROM entities WHERE user_id = ?', id)) {
      this.db.run('INSERT OR IGNORE INTO entities (slug, type, name, user_id, updated_at) VALUES (?, ?, ?, ?, ?)', `u${id}`, 'person', name, id, ts);
    } else if (!bot && name) {
      this.db.run('UPDATE entities SET name = ? WHERE user_id = ?', name, id);
    }
  }

  personName(id) {
    if (!id) return null;
    if (!this.names.has(id)) {
      const row = this.db.get('SELECT name FROM people WHERE user_id = ?', id);
      if (row) this.names.set(id, row.name);
    }
    return this.names.get(id) || null;
  }

  people() {
    return this.db.all('SELECT * FROM people WHERE is_bot = 0 ORDER BY last_seen DESC');
  }

  // ------------------------------------------------------------------ sessions

  startSession({ guildId, channelId, channelName, ts = Date.now() }) {
    const id = new Date(ts).toISOString().replace(/[:.]/g, '-').slice(0, 19);
    this.db.run('INSERT OR REPLACE INTO sessions (id, guild_id, channel_id, channel_name, started_at) VALUES (?, ?, ?, ?, ?)', id, guildId, channelId, channelName, ts);
    return id;
  }

  endSession(id, ts = Date.now()) {
    const people = this.db.all("SELECT DISTINCT user_id FROM utterances WHERE session_id = ? AND kind = 'voice' AND user_id IS NOT NULL", id).map((r) => r.user_id);
    this.db.run("UPDATE sessions SET ended_at = ?, people = ?, status = CASE WHEN status = 'live' THEN 'ended' ELSE status END WHERE id = ?", ts, j(people), id);
  }

  session(id) {
    return this.db.get('SELECT * FROM sessions WHERE id = ?', id);
  }

  /** Calls, newest first. Optionally only those a person was in, in a stretch of time, or about something. */
  listSessions(limit = 15, { person, since, until, about, offset = 0 } = {}) {
    const where = ['1 = 1'];
    const params = [];
    if (person) (where.push('(people LIKE ? OR id IN (SELECT DISTINCT session_id FROM utterances WHERE user_id = ? AND session_id IS NOT NULL))'), params.push(`%"${person}"%`, person));
    if (since) (where.push('COALESCE(ended_at, started_at) >= ?'), params.push(since));
    if (until) (where.push('started_at <= ?'), params.push(until));
    const q = about ? ftsQuery(about, { prefix: true }) : null;
    if (q) (where.push("id IN (SELECT c.session_id FROM chunk_fts JOIN chunks c ON c.id = chunk_fts.rowid WHERE chunk_fts MATCH ? AND c.kind = 'segment' AND c.redacted = 0)"), params.push(q));
    return this.db.all(`SELECT id, channel_name, started_at, ended_at, status, title, summary, people FROM sessions WHERE ${where.join(' AND ')} ORDER BY started_at DESC LIMIT ? OFFSET ?`, ...params, limit, offset).map((s) => ({
      ...s,
      people: pj(s.people, []).map((p) => this.personName(p) || p),
    }));
  }

  /** What one call went through: its topics in order, each with when it started and its first line. */
  outline(sessionId) {
    return this.db.all('SELECT id, start_ts, end_ts, first_utt, last_utt, title, summary, topics FROM segments WHERE session_id = ? ORDER BY start_ts, id', sessionId).map((s) => ({ ...s, topics: pj(s.topics, []) }));
  }

  pendingSessions() {
    return this.db.all("SELECT * FROM sessions WHERE status != 'consolidated' ORDER BY started_at");
  }

  // ------------------------------------------------------------------ archive

  /** Appends one line to the raw archive. Returns its id. */
  add(u) {
    const text = String(u.text ?? '').trim();
    if (!text) return null;
    try {
      const res = this.db.run(
        `INSERT INTO utterances (session_id, ts, end_ts, kind, user_id, name, guild_id, channel_id, channel_name, msg_id, lang, text, present, meta)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        u.sessionId, u.ts ?? Date.now(), u.endTs, u.kind, u.userId, u.name, u.guildId, u.channelId, u.channelName, u.msgId,
        u.lang, text, u.present ? j(u.present) : null, u.meta ? j(u.meta) : null,
      );
      // links in written messages are kept on their own, so "that site Rod sent" can be found later
      if ((u.kind === 'text' || u.kind === 'bot') && text.includes('http')) {
        const where = !u.channelName ? null : /^dm$/i.test(u.channelName) ? 'a private message' : `#${u.channelName}`;
        for (const url of (text.match(/https?:\/\/[^\s<>"')\]]+/g) || []).slice(0, 5)) this.noteLink({ url, by: u.name, where, ts: u.ts ?? Date.now() });
      }
      return Number(res.lastInsertRowid);
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) return null; // a message we already archived
      throw e;
    }
  }

  utterance(id) {
    return this.db.get('SELECT * FROM utterances WHERE id = ?', id);
  }

  // ------------------------------------------------------------------ links

  link(url) {
    return this.db.get('SELECT * FROM links WHERE url = ?', String(url));
  }

  /**
   * Keeps a link (one somebody posted, or a page that was read) so it can be found again by what it
   * is about. While its title is unknown, onLink (set at startup) is asked to fetch it.
   */
  noteLink({ url, title = null, about = null, by = null, where = null, ts = Date.now() }) {
    const key = String(url || '').trim().replace(/[.,!?;:>*_~]+$/, '');
    if (!/^https?:\/\/[^\s/]+\.[^\s]+$/i.test(key) || key.length > 600 || SKIP_LINK.test(key)) return false;
    try {
      this.db.run(
        `INSERT INTO links (url, title, about, shared_by, place, first_ts, last_ts, count) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (url) DO UPDATE SET title = COALESCE(excluded.title, title), about = COALESCE(excluded.about, about),
           shared_by = COALESCE(shared_by, excluded.shared_by), place = COALESCE(place, excluded.place),
           last_ts = MAX(last_ts, excluded.last_ts), count = count + excluded.count`,
        key, title || null, about || null, by || null, where || null, ts, ts, by ? 1 : 0,
      );
    } catch (e) {
      log.debug('link not kept:', e.message);
      return false;
    }
    const row = this.link(key);
    this.linkChunk(row);
    if (!row.title) this.onLink?.(key);
    return true;
  }

  linkChunk(row) {
    let host = '';
    try {
      host = new URL(row.url).hostname.replace(/^www\./, '');
    } catch {
      /* kept as written */
    }
    const from = row.shared_by ? `sent by ${row.shared_by}${row.place ? ` in ${row.place}` : ''}` : 'a page you read';
    this.putChunk({ kind: 'link', ref: row.url, ts: row.last_ts, title: row.title || host, text: `${row.url}${row.about ? ` (${row.about})` : ''}, ${from}` });
  }

  sessionLines(sessionId, { afterId = 0, kinds = null, limit = 5000 } = {}) {
    const k = kinds ? `AND kind IN (${kinds.map(() => '?').join(',')})` : '';
    return this.db.all(`SELECT * FROM utterances WHERE session_id = ? AND id > ? AND redacted = 0 ${k} ORDER BY ts, id LIMIT ?`, sessionId, afterId, ...(kinds || []), limit);
  }

  /** @param msg also show a written message's Discord id, which is what reacting, replying, editing and deleting take */
  formatLine(u, { date = false, id = false, msg = false } = {}) {
    const t = date ? dateTime(u.ts) : clock(u.ts);
    const tag = id ? `#${u.id} ` : '';
    const dm = String(u.channel_name || '').toLowerCase() === 'dm';
    // a private message's id carries its channel too, since a private conversation has no name to find it by
    const ref = msg && u.msg_id ? ` (msg ${dm && u.channel_id ? `${u.channel_id}/` : ''}${u.msg_id})` : '';
    if (u.kind === 'voice') return `${tag}[${t}] ${u.name || '?'}${howHeard(u.meta)}: ${u.text}`;
    if (u.kind === 'bot') return `${tag}[${t}] ${u.name || 'bot'} (you${u.msg_id ? `, written in ${dm ? 'a private message' : `#${u.channel_name || 'text'}`}` : ''}): ${u.text}${ref}`;
    if (u.kind === 'text') return `${tag}[${t}] #${u.channel_name || 'text'} ${u.name || '?'} (text): ${u.text}${ref}`;
    if (u.kind === 'tool') return `${tag}[${t}] (tool) ${u.text}`;
    return `${tag}[${t}] * ${u.text}`;
  }

  /**
   * Raw lines in order: by session or time range, around one line, or carrying on after (or before) one.
   * @param kinds only these kinds of line ; speaker only what this person said
   */
  readTranscript({ sessionId, fromTs, toTs, aroundId, afterId, beforeId, channelId, speaker, kinds, limit = 80 } = {}) {
    const where = ['redacted = 0'];
    const params = [];
    const only = (sql, ...values) => (where.push(sql), params.push(...values));
    const anchor = aroundId || afterId || beforeId ? this.utterance(aroundId || afterId || beforeId) : null;
    if ((aroundId || afterId || beforeId) && !anchor) return [];
    // carrying on from a line stays in the same call (or channel), unless a stretch of time was asked for
    if (anchor && !sessionId && !channelId && !fromTs && !toTs) {
      if (anchor.session_id) sessionId = anchor.session_id;
      else channelId = anchor.channel_id;
    }
    if (sessionId) only('session_id = ?', sessionId);
    if (channelId) only('channel_id = ?', channelId);
    if (fromTs) only('ts >= ?', fromTs);
    if (toTs) only('ts <= ?', toTs);
    if (speaker) only('user_id = ?', speaker);
    if (kinds?.length) only(`kind IN (${kinds.map(() => '?').join(',')})`, ...kinds);
    if (!sessionId && !channelId) only('guild_id IS NOT NULL'); // never leak DMs into a broad read
    if (!channelId && String(anchor?.channel_name || '').toLowerCase() !== 'dm') only(NOT_DM);
    const get = (extra, values, order, n) => this.db.all(`SELECT * FROM utterances WHERE ${[...where, ...extra].join(' AND ')} ORDER BY ts ${order}, id ${order} LIMIT ?`, ...params, ...values, n);
    if (!anchor) return get([], [], '', limit);
    const at = [anchor.ts, anchor.ts, anchor.id];
    if (afterId) return get(['(ts > ? OR (ts = ? AND id > ?))'], at, '', limit);
    if (beforeId) return get(['(ts < ? OR (ts = ? AND id < ?))'], at, 'DESC', limit).reverse();
    const half = Math.floor(limit / 2);
    return [...get(['(ts < ? OR (ts = ? AND id <= ?))'], at, 'DESC', half + 1).reverse(), ...get(['(ts > ? OR (ts = ? AND id > ?))'], at, '', half)];
  }

  recentChannelLines(channelId, limit = 30) {
    return this.db.all("SELECT * FROM utterances WHERE channel_id = ? AND kind IN ('text','bot') AND redacted = 0 ORDER BY ts DESC, id DESC LIMIT ?", channelId, limit).reverse();
  }

  /** Private messages (DMs) written to the bot and its answers since a moment, oldest first, grouped by conversation. */
  recentDMs(since, limit = 30) {
    return this.db
      .all("SELECT * FROM utterances WHERE lower(channel_name) = 'dm' AND kind IN ('text','bot') AND redacted = 0 AND ts > ? ORDER BY ts DESC, id DESC LIMIT ?", since, limit)
      .reverse()
      .sort((a, b) => String(a.channel_id).localeCompare(String(b.channel_id)) || a.ts - b.ts);
  }

  /** Keyword search over raw lines, best matches first. `prefix` also finds longer forms and close spellings. */
  searchUtterances(query, { speaker, since, until, channelId, sessionId, kinds = ['voice', 'text', 'bot'], limit = 20, excludeSession, prefix = false, near = null } = {}) {
    const q = ftsQuery(query, { prefix, near });
    if (!q) return [];
    const where = ['utt_fts MATCH ?', 'u.redacted = 0', `u.kind IN (${kinds.map(() => '?').join(',')})`];
    const params = [prefix ? `{text} : (${q})` : q, ...kinds];
    if (speaker) (where.push('u.user_id = ?'), params.push(speaker));
    if (since) (where.push('u.ts >= ?'), params.push(since));
    if (until) (where.push('u.ts <= ?'), params.push(until));
    if (sessionId) (where.push('u.session_id = ?'), params.push(sessionId));
    if (excludeSession) (where.push('(u.session_id IS NULL OR u.session_id != ?)'), params.push(excludeSession));
    if (channelId) (where.push('u.channel_id = ?'), params.push(channelId));
    else where.push(`(u.guild_id IS NOT NULL OR u.kind = 'voice') AND ${NOT_DM.replace('channel_name', 'u.channel_name')}`); // DMs stay private to their channel
    return this.db.all(`SELECT u.* FROM utt_fts JOIN utterances u ON u.id = utt_fts.rowid WHERE ${where.join(' AND ')} ORDER BY utt_fts.rank LIMIT ?`, ...params, limit);
  }

  /** Every word ever said or written -> in how many lines. Read again every ten minutes. */
  wordCounts() {
    if (!this.vocab || Date.now() - this.vocab.at > 10 * 60000) {
      this.vocab = { at: Date.now(), words: new Map() };
      try {
        this.db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS temp.utt_vocab USING fts5vocab('main', 'utt_fts', 'row')");
        for (const r of this.db.all('SELECT term, doc FROM temp.utt_vocab')) this.vocab.words.set(r.term, r.doc);
      } catch (e) {
        log.debug('no word list:', e.message);
      }
    }
    return this.vocab.words;
  }

  /** How much of what a search asks for a text has, 0 to 1. A rare word counts for more than a common one. */
  coverage(words, near) {
    const flat = (v) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const counts = this.wordCounts();
    const parts = words.map((w) => {
      const forms = [flat(w), ...(near.get(w) || [])];
      const said = forms.reduce((n, f) => n + (counts.get(f) || 0), 0);
      return { forms, long: flat(w).length >= 5, weight: 1 / Math.log2(4 + said) };
    });
    const all = parts.reduce((n, p) => n + p.weight, 0) || 1;
    return (text) => {
      const has = flat(text).match(/[a-z0-9]+/g) || [];
      return parts.reduce((n, p) => n + (has.some((t) => p.forms.includes(t) || (p.long && t.startsWith(p.forms[0]))) ? p.weight : 0), 0) / all;
    };
  }

  /**
   * For words nobody ever said, the closest ones somebody did: speech recognition writes names and
   * slang its own way, so "Krillion" may be on file as "Crilion". @returns Map word -> [spellings]
   */
  nearSpellings(query) {
    const out = new Map();
    const flat = (v) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const { words } = searchWords(query);
    if (!words.length || !this.wordCounts().size) return out;
    for (const word of words) {
      const w = flat(word);
      if (w.length < 4 || (this.vocab.words.get(w) || 0) > 0) continue;
      const far = w.length >= 7 ? 2 : 1;
      const hits = [];
      for (const [term, doc] of this.vocab.words) {
        if (Math.abs(term.length - w.length) > far || term.length < 3 || /^\d+$/.test(term)) continue;
        const d = distance(w, term, far);
        if (d <= far) hits.push({ term, d, doc });
      }
      if (hits.length) out.set(word, hits.sort((a, b) => a.d - b.d || b.doc - a.doc).slice(0, 4).map((x) => x.term));
    }
    return out;
  }

  /**
   * Searches only what was said and written, never notes, facts or summaries: by the words and by
   * the meaning, and gives back stretches of talk, with the lines around each match.
   * @param query leave out to list what was said in a stretch of time (needs speaker, since or sessionId)
   * @param sort 'best' | 'newest' | 'oldest'
   * @returns {passages: [{lines, hits: Set of ids, score, ts, session}], more, near}
   */
  async searchTranscripts({ query = '', speaker, since, until, sessionId, kinds = ['voice', 'text', 'bot'], sort = 'best', limit = 8, offset = 0, context = 2 } = {}) {
    const { phrases, words } = searchWords(query);
    const near = this.nearSpellings(query);
    const covers = words.length ? this.coverage(words, near) : () => 1;
    const found = []; // a line {u} or a passage {first, last, session}, each with a score
    if (phrases.length || words.length) {
      this.searchUtterances(query, { speaker, since, until, sessionId, kinds, limit: 150, prefix: true, near }).forEach((u, rank) => found.push({ u, score: covers(u.text) ** 1.5 / (20 + rank * 0.5) }));
      // a phrase in quotes is about the exact words; anything else is looked for by meaning too
      if (words.length && this.speech) {
        try {
          const [qv] = await this.speech.embed([truncate(query, 600)], 'query');
          this.nearest(Float32Array.from(qv), { kinds: ['talk'], speaker, since, until, sessionId, min: 0.79, limit: 40 }).forEach((c, rank) => {
            const [first, last] = c.ref.split(':')[1].split('-').map(Number);
            found.push({ first, last, session: c.session_id, score: 1 / (22 + rank) });
          });
        } catch (e) {
          log.debug('meaning search skipped:', e.message);
        }
      }
    }
    const passages = [];
    const top = found.sort((a, b) => b.score - a.score).slice(0, sort === 'best' ? (offset + limit) * 5 : 150);
    for (const f of top) {
      const lines = f.u
        ? context ? this.readTranscript({ aroundId: f.u.id, kinds: ['voice', 'text', 'bot'], limit: context * 2 }) : [f.u]
        : this.db.all(`SELECT * FROM utterances WHERE session_id = ? AND id BETWEEN ? AND ? AND redacted = 0 AND kind IN ('voice','text','bot') AND ${NOT_DM} ORDER BY ts, id`, f.session, f.first, f.last);
      if (!lines.length) continue;
      const same = passages.find((p) => p.session === lines[0].session_id && lines.some((l) => p.lines.has(l.id)));
      const p = same || { lines: new Map(), hits: new Set(), score: 0, session: lines[0].session_id };
      for (const l of lines) p.lines.set(l.id, l);
      if (f.u) p.hits.add(f.u.id);
      // several weak matches in one place add up, but do not beat one strong match by much
      p.score = Math.max(p.score, f.score) + (same ? Math.min(p.score, f.score) * 0.35 : 0);
      if (!same) passages.push(p);
    }
    for (const p of passages) {
      p.lines = [...p.lines.values()].sort((a, b) => a.ts - b.ts || a.id - b.id);
      p.ts = p.lines[0].ts;
    }
    passages.sort(sort === 'newest' ? (a, b) => b.ts - a.ts : sort === 'oldest' ? (a, b) => a.ts - b.ts : (a, b) => b.score - a.score);
    return { passages: passages.slice(offset, offset + limit), more: Math.max(0, passages.length - offset - limit), near };
  }

  /**
   * Every line in a stretch of time that mentions any of the given names or words, in order. Unlike
   * search (the best few matches), this goes through all the lines, forgiving accents and case.
   */
  mentionsOf(terms, { since, until, sessionId, speaker, kinds = ['voice', 'text', 'bot'] } = {}) {
    const flat = (v) => String(v ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    const wanted = [...new Set((terms || []).map((t) => flat(t).trim()).filter((t) => t.length >= 2))];
    if (!wanted.length) return [];
    const tests = wanted.map((t) => new RegExp(`(?<![a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}(?![a-z0-9])`));
    const where = ['redacted = 0', `kind IN (${kinds.map(() => '?').join(',')})`, "(guild_id IS NOT NULL OR kind = 'voice')", NOT_DM]; // private messages stay out
    const params = [...kinds];
    if (since) (where.push('ts >= ?'), params.push(since));
    if (until) (where.push('ts <= ?'), params.push(until));
    if (sessionId) (where.push('session_id = ?'), params.push(sessionId));
    if (speaker) (where.push('user_id = ?'), params.push(speaker));
    return this.db.all(`SELECT id, ts, kind, user_id, name, text, session_id, channel_name FROM utterances WHERE ${where.join(' AND ')} ORDER BY ts, id`, ...params).filter((u) => {
      const text = flat(u.text);
      return tests.some((re) => re.test(text));
    });
  }

  /** The names a person goes by: their Discord names over time, their page's name and aliases. */
  namesOf(ref) {
    const e = this.entity(ref);
    const out = new Set(e ? [e.name, ...pj(e.aliases, [])] : []);
    if (e?.user_id) {
      const row = this.db.get('SELECT name, names FROM people WHERE user_id = ?', e.user_id);
      for (const n of [row?.name, ...pj(row?.names, [])]) if (n) out.add(n);
    }
    return [...out].filter(Boolean);
  }

  redactUtterances(ids) {
    const touched = new Set();
    for (const id of ids) {
      const seg = this.db.get('SELECT segment_id FROM utterances WHERE id = ?', id)?.segment_id;
      if (seg) touched.add(seg);
      this.db.run('UPDATE utterances SET redacted = 1 WHERE id = ?', id);
    }
    for (const seg of touched) this.indexSegment(seg); // the search index quotes the lines: write it again without them
  }

  // ------------------------------------------------------------------ chunks and vectors

  /** Inserts or updates a searchable chunk. Its embedding is computed later by embedPending(). */
  putChunk({ kind, ref, sessionId = null, ts = Date.now(), title = null, text, present = null }) {
    const body = String(text || '').trim();
    if (!body) return null;
    const old = this.db.get('SELECT id, text, title FROM chunks WHERE kind = ? AND ref = ?', kind, String(ref));
    if (old) {
      if (old.text !== body || old.title !== title) {
        this.db.run('UPDATE chunks SET text = ?, title = ?, ts = ?, vec = NULL, redacted = 0 WHERE id = ?', body, title, ts, old.id);
        this.vectors?.delete(old.id);
      }
      return old.id;
    }
    const res = this.db.run('INSERT INTO chunks (kind, ref, session_id, ts, title, text, present) VALUES (?, ?, ?, ?, ?, ?, ?)', kind, String(ref), sessionId, ts, title, body, present ? j(present) : null);
    return Number(res.lastInsertRowid);
  }

  /** (Re)writes the searchable text of one topic of a call: its summary with the start of the talk, and all of the talk in short passages. */
  indexSegment(segId) {
    const seg = this.db.get('SELECT * FROM segments WHERE id = ?', segId);
    if (!seg) return;
    const lines = this.db.all(`SELECT id, ts, user_id, name, text, meta FROM utterances WHERE session_id = ? AND segment_id = ? AND redacted = 0 AND kind IN ('voice','text','bot') AND ${NOT_DM} ORDER BY ts, id`, seg.session_id, segId);
    const present = [...new Set(lines.map((l) => l.user_id).filter(Boolean))];
    const talk = lines.map((l) => `${l.name}: ${l.text}`).join(' / ');
    this.putChunk({ kind: 'segment', ref: segId, sessionId: seg.session_id, ts: seg.start_ts, title: seg.title, text: `${seg.summary}\n(${clock(seg.start_ts)}–${clock(seg.end_ts)}) ${truncate(talk, 1400)}`, present });
    this.indexTalk(segId, seg.session_id, lines);
  }

  /** The talk of one topic, cut into passages short enough to be found by what they are about. */
  indexTalk(segId, sessionId, lines, { fresh = false } = {}) {
    const passages = [];
    let cur = null;
    for (const l of lines) {
      if (pj(l.meta, null)?.unsure) continue; // sounds that were probably not words
      if (!cur || cur.size > 600 || cur.lines.length >= 12 || l.ts - cur.lines.at(-1).ts > 120000) passages.push((cur = { lines: [], size: 0 }));
      cur.lines.push(l);
      cur.size += l.text.length + 12;
    }
    const keep = new Set();
    for (const p of passages) {
      if (p.size < 60) continue;
      // lines can be filed a little out of order: the range covers them all
      const ids = p.lines.map((l) => l.id);
      const ref = `${segId}:${Math.min(...ids)}-${Math.max(...ids)}`;
      keep.add(ref);
      this.putChunk({ kind: 'talk', ref, sessionId, ts: p.lines[0].ts, text: p.lines.map((l) => `${l.name}: ${l.text}`).join('\n'), present: [...new Set(p.lines.map((l) => l.user_id).filter(Boolean))] });
    }
    if (fresh) return;
    for (const old of this.db.all("SELECT ref FROM chunks WHERE kind = 'talk' AND session_id = ? AND ref LIKE ?", sessionId, `${segId}:%`)) if (!keep.has(old.ref)) this.dropChunk('talk', old.ref);
  }

  /** Indexes the talk of calls from before passages existed. Quick, and does nothing once it is done. */
  indexOldTalk() {
    const done = new Set(this.db.all("SELECT ref FROM chunks WHERE kind = 'talk'").map((r) => Number(r.ref.split(':')[0])));
    const missing = this.db.all('SELECT id, session_id FROM segments').filter((s) => !done.has(s.id));
    if (!missing.length) return 0;
    const lines = new Map(missing.map((s) => [s.id, []]));
    for (const u of this.db.all(`SELECT id, ts, user_id, name, text, meta, segment_id FROM utterances WHERE segment_id IS NOT NULL AND redacted = 0 AND kind IN ('voice','text','bot') AND ${NOT_DM} ORDER BY ts, id`)) lines.get(u.segment_id)?.push(u);
    this.db.tx(() => {
      for (const s of missing) this.indexTalk(s.id, s.session_id, lines.get(s.id), { fresh: true });
    });
    return missing.length;
  }

  dropChunk(kind, ref) {
    const row = this.db.get('SELECT id FROM chunks WHERE kind = ? AND ref = ?', kind, String(ref));
    if (!row) return;
    this.db.run('DELETE FROM chunks WHERE id = ?', row.id);
    this.vectors?.delete(row.id);
  }

  /** Embeds chunks that have no vector yet. Safe to call often; does nothing when up to date. */
  async embedPending(max = 256) {
    if (!this.speech) return 0;
    let done = 0;
    while (done < max) {
      const rows = this.db.all('SELECT id, title, text FROM chunks WHERE vec IS NULL AND redacted = 0 ORDER BY id LIMIT 16');
      if (!rows.length) break;
      let vectors;
      try {
        vectors = await this.speech.embed(rows.map((r) => truncate(`${r.title ? r.title + '. ' : ''}${r.text}`, 1800)), 'passage');
      } catch (e) {
        log.warn('embedding unavailable, will retry later:', e.message);
        break;
      }
      rows.forEach((r, i) => {
        const v = Float32Array.from(vectors[i]);
        this.db.run('UPDATE chunks SET vec = ? WHERE id = ?', new Uint8Array(v.buffer), r.id);
        this.vectors?.set(r.id, v);
      });
      done += rows.length;
    }
    return done;
  }

  loadVectors() {
    if (this.vectors) return this.vectors;
    this.vectors = new Map();
    for (const r of this.db.all('SELECT id, vec FROM chunks WHERE vec IS NOT NULL AND redacted = 0')) this.vectors.set(r.id, toVec(r.vec));
    return this.vectors;
  }

  /** The filters shared by both ways of searching chunks, as SQL. */
  chunkFilter({ kinds, since, until, speaker, sessionId, excludeSession }) {
    const where = ['c.redacted = 0', `c.kind IN (${kinds.map(() => '?').join(',')})`];
    const params = [...kinds];
    if (since) (where.push('c.ts >= ?'), params.push(since));
    if (until) (where.push('c.ts <= ?'), params.push(until));
    if (sessionId) (where.push('c.session_id = ?'), params.push(sessionId));
    if (speaker) (where.push('c.present LIKE ?'), params.push(`%"${speaker}"%`)); // only talk this person took part in
    if (excludeSession) (where.push("(c.session_id IS NULL OR c.session_id != ? OR c.kind NOT IN ('segment', 'talk'))"), params.push(excludeSession));
    return { where: where.join(' AND '), params };
  }

  /** The chunks closest in meaning to a query vector, among those the filters let through. */
  nearest(q, { min = 0.75, limit = 60, ...filter }) {
    const { where, params } = this.chunkFilter(filter);
    const vectors = this.loadVectors();
    const scored = [];
    for (const { id } of this.db.all(`SELECT c.id FROM chunks c WHERE c.vec IS NOT NULL AND ${where}`, ...params)) {
      const v = vectors.get(id);
      const sim = v ? dot(q, v) : 0;
      if (sim >= min) scored.push([sim, id]); // e5 similarities bunch up high; below this is noise
    }
    return scored.sort((a, b) => b[0] - a[0]).slice(0, limit).map(([sim, id]) => ({ ...this.db.get('SELECT id, kind, ref, session_id, ts, title, text FROM chunks WHERE id = ?', id), sim }));
  }

  /**
   * Hybrid search: meaning (embeddings) and exact words (full text) over chunks, plus exact words
   * over raw lines, fused by reciprocal rank.
   * @param talk also look through the talk itself by meaning, not just what was noted about it
   */
  async search(query, { limit = 8, kinds = null, since, until, excludeSession, speaker, raw = true, talk = false } = {}) {
    const ranked = new Map(); // key -> {score, item}
    const bump = (key, rank, item) => {
      const cur = ranked.get(key) || { score: 0, item };
      cur.score += 1 / (60 + rank);
      ranked.set(key, cur);
    };
    const wanted = (kinds || ['segment', 'fact', 'page', 'summary', 'link', ...(talk ? ['talk'] : [])]).filter((k) => k !== 'line');
    const filter = { kinds: speaker ? wanted.filter((k) => k === 'segment' || k === 'talk') : wanted, since, until, excludeSession, speaker };

    // meaning
    if (this.speech && filter.kinds.length) {
      try {
        const [qv] = await this.speech.embed([truncate(query, 600)], 'query');
        this.nearest(Float32Array.from(qv), filter).forEach((c, rank) => bump(`c${c.id}`, rank, { type: 'chunk', ...c }));
      } catch (e) {
        log.debug('vector search skipped:', e.message);
      }
    }
    // exact words over chunks (the words of the talk itself are searched line by line, below)
    const q = ftsQuery(query);
    const named = filter.kinds.filter((k) => k !== 'talk');
    if (q && named.length) {
      const { where, params } = this.chunkFilter({ ...filter, kinds: named });
      this.db
        .all(`SELECT c.id, c.kind, c.ref, c.session_id, c.ts, c.title, c.text FROM chunk_fts JOIN chunks c ON c.id = chunk_fts.rowid WHERE chunk_fts MATCH ? AND ${where} ORDER BY chunk_fts.rank LIMIT 40`, q, ...params)
        .forEach((c, rank) => bump(`c${c.id}`, rank, { type: 'chunk', ...c }));
    }
    // exact words over raw lines
    if (raw && (!kinds || kinds.includes('line'))) {
      this.searchUtterances(query, { speaker, since, until, excludeSession, limit: 30 }).forEach((u, rank) => bump(`u${u.id}`, rank + 3, { type: 'line', ...u }));
    }
    return [...ranked.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ score, item }) => ({ ...item, score }));
  }

  formatHit(h, max = 420) {
    if (h.type === 'line') return `(line #${h.id}, ${dateTime(h.ts)}) ${h.name || '?'}: ${truncate(h.text, max)}`;
    const when = h.ts ? dayStamp(h.ts) : '';
    if (h.kind === 'talk') return `(talk, ${dateTime(h.ts)}, from line #${h.ref.split(':')[1].split('-')[0]}) ${truncate(h.text.replace(/\n/g, ' / '), max)}`;
    const label = { segment: 'conversation', fact: 'fact', page: 'page', summary: 'summary', link: 'link' }[h.kind] || h.kind;
    return `(${label}${when ? ', ' + when : ''}${h.kind === 'segment' ? ', session ' + h.session_id : ''}) ${h.title ? h.title + ': ' : ''}${truncate(h.text, max)}`;
  }

  // ------------------------------------------------------------------ entities and pages

  /** Finds an entity by user id, slug, name or alias. */
  entity(ref) {
    if (!ref) return null;
    const s = String(ref).trim();
    const id = s.replace(/^<@!?(\d+)>$/, '$1');
    if (/^\d{15,}$/.test(id)) return this.db.get('SELECT * FROM entities WHERE user_id = ?', id) || null;
    const direct = this.db.get('SELECT * FROM entities WHERE slug = ? OR lower(name) = lower(?)', s, s);
    if (direct) return direct;
    const low = s.toLowerCase();
    for (const e of this.db.all('SELECT * FROM entities')) {
      if (pj(e.aliases, []).some((a) => String(a).toLowerCase() === low)) return e;
    }
    // a first name or nickname people use for someone
    for (const p of this.db.all('SELECT user_id, name, names FROM people')) {
      const all = [p.name, ...pj(p.names, [])].filter(Boolean).map((n) => n.toLowerCase());
      if (all.some((n) => n === low || n.split(/\s+/)[0] === low)) return this.db.get('SELECT * FROM entities WHERE user_id = ?', p.user_id) || null;
    }
    return this.db.get('SELECT * FROM entities WHERE slug = ?', slugify(s)) || null;
  }

  upsertEntity({ type = 'topic', name, aliases = [], userId = null }) {
    const existing = this.entity(userId || name);
    if (existing) {
      const merged = [...new Set([...pj(existing.aliases, []), ...aliases])].filter((a) => a && a.toLowerCase() !== existing.name.toLowerCase());
      this.db.run('UPDATE entities SET aliases = ? WHERE slug = ?', j(merged), existing.slug);
      return existing.slug;
    }
    const slug = userId ? `u${userId}` : slugify(name) || `e${Date.now()}`;
    this.db.run('INSERT OR IGNORE INTO entities (slug, type, name, aliases, user_id, updated_at) VALUES (?, ?, ?, ?, ?, ?)', slug, type, name, j(aliases), userId, Date.now());
    return slug;
  }

  setPage(slug, { lead, page }) {
    const e = this.db.get('SELECT * FROM entities WHERE slug = ?', slug);
    if (!e) return;
    this.db.run('UPDATE entities SET lead = ?, page = ?, updated_at = ? WHERE slug = ?', lead, page, Date.now(), slug);
    this.putChunk({ kind: 'page', ref: slug, title: e.name, text: `${lead || ''}\n${page || ''}` });
    if (!this.pagesDir) return;
    try {
      fs.mkdirSync(this.pagesDir, { recursive: true });
      fs.writeFileSync(path.join(this.pagesDir, `${slugify(e.name) || slug}.md`), `# ${e.name}\n\n${lead || ''}\n\n${page || ''}\n`);
    } catch (err) {
      log.warn('could not write page file:', err.message);
    }
  }

  entities(type = null) {
    return type ? this.db.all('SELECT * FROM entities WHERE type = ? ORDER BY name', type) : this.db.all('SELECT * FROM entities ORDER BY type, name');
  }

  // ------------------------------------------------------------------ facts

  addFact({ subject, statement, category = null, saidAt = Date.now(), sessionId = null, sources = [], confidence = 0.7, present = null, origin = 'extracted' }) {
    const res = this.db.run(
      'INSERT INTO facts (subject, statement, category, said_at, session_id, sources, confidence, present, origin, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      subject, statement, category, saidAt, sessionId, j(sources), confidence, present ? j(present) : null, origin, Date.now(),
    );
    const id = Number(res.lastInsertRowid);
    const e = this.db.get('SELECT name FROM entities WHERE slug = ?', subject);
    this.putChunk({ kind: 'fact', ref: id, sessionId, ts: saidAt, title: e?.name || subject, text: statement, present });
    return id;
  }

  supersedeFact(oldId, newId) {
    this.db.run("UPDATE facts SET status = 'superseded', superseded_by = ? WHERE id = ?", newId, oldId);
    this.dropChunk('fact', oldId);
  }

  retractFact(id) {
    this.db.run("UPDATE facts SET status = 'retracted' WHERE id = ?", id);
    this.dropChunk('fact', id);
  }

  facts(subject, { status = 'current', limit = 200 } = {}) {
    return this.db.all('SELECT * FROM facts WHERE subject = ? AND status = ? ORDER BY said_at DESC LIMIT ?', subject, status, limit);
  }

  factHistory(subject) {
    return this.db.all('SELECT * FROM facts WHERE subject = ? ORDER BY said_at', subject);
  }

  // ------------------------------------------------------------------ lexicon

  upsertLexicon({ term, lang, meaning, tone, say, example, user, ts = Date.now(), count = 0 }) {
    const key = String(term || '').toLowerCase().trim();
    if (!key) return;
    const row = this.db.get('SELECT * FROM lexicon WHERE term = ?', key);
    const examples = pj(row?.examples, []);
    if (example && !examples.includes(example)) examples.unshift(example);
    const users = new Set(pj(row?.users, []));
    if (user) users.add(user);
    this.db.run(
      `INSERT INTO lexicon (term, lang, meaning, tone, say, examples, users, count, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (term) DO UPDATE SET lang = COALESCE(excluded.lang, lang), meaning = COALESCE(excluded.meaning, meaning),
         tone = COALESCE(excluded.tone, tone), say = COALESCE(excluded.say, say), examples = excluded.examples, users = excluded.users,
         count = count + excluded.count, last_seen = MAX(last_seen, excluded.last_seen)`,
      key, lang || null, meaning || null, tone || null, say || null, j(examples.slice(0, 6)), j([...users]), count, ts, ts,
    );
  }

  /** The group's vocabulary, freshest and most used first. */
  lexicon(limit = 40) {
    const now = Date.now();
    return this.db
      .all('SELECT * FROM lexicon')
      .map((r) => ({ ...r, examples: pj(r.examples, []), users: pj(r.users, []), weight: Math.log2(2 + r.count) * Math.exp(-(now - (r.last_seen || now)) / (45 * 86400000)) }))
      .sort((a, b) => b.weight - a.weight)
      .slice(0, limit);
  }

  /** term -> {lang, say} for the speech engines. */
  speechLexicon() {
    const out = {};
    for (const r of this.db.all('SELECT term, lang, say FROM lexicon WHERE lang IS NOT NULL')) out[r.term] = { lang: r.lang, ...(r.say ? { say: r.say } : {}) };
    return out;
  }

  /** Counts how often known terms were said in a batch of lines. */
  countLexicon(lines) {
    const terms = this.db.all('SELECT term FROM lexicon').map((r) => r.term);
    if (!terms.length) return;
    for (const u of lines) {
      if (u.kind !== 'voice' && u.kind !== 'text') continue;
      const low = ` ${u.text.toLowerCase()} `;
      for (const t of terms) {
        if (low.includes(t) && new RegExp(`(?<![\\p{L}\\p{N}])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(low)) {
          this.db.run('UPDATE lexicon SET count = count + 1, last_seen = MAX(last_seen, ?) WHERE term = ?', u.ts, t);
        }
      }
    }
  }

  // ------------------------------------------------------------------ commitments

  addCommitment({ kind = 'promise', text, owner = null, target = null, trigger = 'none', sessionId = null }) {
    return Number(this.db.run('INSERT INTO commitments (kind, text, owner, target, trigger, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', kind, text, owner, target, trigger, sessionId, Date.now()).lastInsertRowid);
  }

  openCommitments({ target, trigger } = {}) {
    const where = ["status = 'open'"];
    const params = [];
    if (target) (where.push('target = ?'), params.push(target));
    if (trigger) (where.push('trigger = ?'), params.push(trigger));
    return this.db.all(`SELECT * FROM commitments WHERE ${where.join(' AND ')} ORDER BY created_at`, ...params);
  }

  closeCommitment(id) {
    this.db.run("UPDATE commitments SET status = 'done', done_at = ? WHERE id = ?", Date.now(), id);
  }

  // ------------------------------------------------------------------ linked accounts

  linkAccount({ userId, service, accountId, name = null, url = null, data = null, linkedBy = null }) {
    this.db.run(
      `INSERT INTO accounts (user_id, service, account_id, name, url, data, linked_at, linked_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, service) DO UPDATE SET account_id = excluded.account_id, name = excluded.name, url = excluded.url, data = excluded.data, linked_at = excluded.linked_at, linked_by = excluded.linked_by`,
      userId, service, String(accountId), name, url, data ? j(data) : null, Date.now(), linkedBy,
    );
  }

  unlinkAccount(userId, service) {
    return this.db.run('DELETE FROM accounts WHERE user_id = ? AND service = ?', userId, service).changes > 0;
  }

  account(userId, service) {
    return this.db.get('SELECT * FROM accounts WHERE user_id = ? AND service = ?', userId, service) || null;
  }

  accounts(userId) {
    return this.db.all('SELECT * FROM accounts WHERE user_id = ? ORDER BY service', userId);
  }

  /** Extra things learned about a linked account (for Steam: the kinds of games the person likes). */
  accountData(userId, service) {
    try {
      return JSON.parse(this.account(userId, service)?.data || 'null') || {};
    } catch {
      return {};
    }
  }

  setAccountData(userId, service, patch) {
    this.db.run('UPDATE accounts SET data = ? WHERE user_id = ? AND service = ?', j({ ...this.accountData(userId, service), ...patch }), userId, service);
  }

  /** "Steam: rafa_br (likes FPS, Survival)" style summary of someone's linked accounts, or ''. */
  accountsLine(userId) {
    return this.accounts(userId)
      .map((a) => {
        let likes = '';
        try {
          likes = JSON.parse(a.data || 'null')?.likes || '';
        } catch {
          /* no extra data */
        }
        return `${a.service[0].toUpperCase()}${a.service.slice(1)}: ${a.name || a.account_id}${likes ? ` (likes ${likes})` : ''}`;
      })
      .join(', ');
  }

  // ------------------------------------------------------------------ how the bot itself should be

  /** Lasting instructions people gave the bot about how to talk or behave. They survive every restart. */
  styleRules() {
    return this.db.setting('style_rules', []);
  }

  addStyleRule(text, by = null) {
    const rule = String(text || '').trim();
    if (!rule) return null;
    const rules = this.styleRules();
    const key = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const same = rules.find((r) => key(r.text) === key(rule));
    if (same) return same.id;
    const id = rules.reduce((m, r) => Math.max(m, r.id), 0) + 1;
    this.db.setSetting('style_rules', [...rules, { id, text: rule, by, at: Date.now() }]);
    return id;
  }

  removeStyleRule(id) {
    const rules = this.styleRules();
    const next = rules.filter((r) => r.id !== Number(id));
    this.db.setSetting('style_rules', next);
    return next.length < rules.length;
  }

  /** A written portrait of how this group talks, rebuilt after calls, for the bot to match. */
  personaProfile() {
    return this.db.setting('persona_profile', '');
  }

  setPersonaProfile(text) {
    this.db.setSetting('persona_profile', text);
    if (!this.pagesDir) return;
    try {
      fs.mkdirSync(this.pagesDir, { recursive: true });
      fs.writeFileSync(path.join(this.pagesDir, '_how-we-talk.md'), `${text}\n`);
    } catch {
      /* the database copy is the one that matters */
    }
  }

  // ------------------------------------------------------------------ summaries and the core index

  putSummary({ level, period, startTs, endTs, title = null, text, sources = [] }) {
    this.db.run(
      `INSERT INTO summaries (level, period, start_ts, end_ts, title, text, sources, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (level, period) DO UPDATE SET start_ts = excluded.start_ts, end_ts = excluded.end_ts, title = excluded.title, text = excluded.text, sources = excluded.sources, updated_at = excluded.updated_at`,
      level, period, startTs, endTs, title, text, j(sources), Date.now(),
    );
    this.putChunk({ kind: 'summary', ref: `${level}:${period}`, ts: endTs || Date.now(), title: title || `${level} ${period}`, text });
  }

  summary(level, period) {
    return this.db.get('SELECT * FROM summaries WHERE level = ? AND period = ?', level, period);
  }

  summaries(level, limit = 50) {
    return this.db.all('SELECT * FROM summaries WHERE level = ? ORDER BY start_ts DESC LIMIT ?', level, limit);
  }

  coreIndex() {
    return this.db.setting('core_index', '');
  }

  setCoreIndex(text) {
    this.db.setSetting('core_index', text);
    if (!this.pagesDir) return;
    try {
      fs.mkdirSync(this.pagesDir, { recursive: true });
      fs.writeFileSync(path.join(this.pagesDir, '_core-index.md'), text + '\n');
    } catch {
      /* the database copy is the one that matters */
    }
  }

  // ------------------------------------------------------------------ maintenance

  /** Deletes everything derived from the raw archive. The archive itself is untouched. */
  wipeDerived({ keepManual = true } = {}) {
    this.db.tx(() => {
      this.db.exec('DELETE FROM segments; DELETE FROM summaries; DELETE FROM chunks; UPDATE utterances SET segment_id = NULL;');
      this.db.exec(keepManual ? "DELETE FROM facts WHERE origin != 'manual'" : 'DELETE FROM facts');
      this.db.exec("UPDATE entities SET lead = NULL, page = NULL; DELETE FROM entities WHERE type != 'person';");
      this.db.exec("DELETE FROM lexicon; DELETE FROM commitments WHERE status = 'open' AND kind != 'manual'; DELETE FROM settings WHERE key IN ('core_index', 'persona_profile');");
      this.db.exec("UPDATE sessions SET status = 'ended', title = NULL, summary = NULL WHERE status = 'consolidated'");
    });
    this.vectors = null;
    for (const f of this.db.all("SELECT * FROM facts WHERE status = 'current'")) {
      this.putChunk({ kind: 'fact', ref: f.id, sessionId: f.session_id, ts: f.said_at, title: f.subject, text: f.statement });
    }
    for (const row of this.db.all('SELECT * FROM links')) this.linkChunk(row);
  }

  stats() {
    const n = (sql) => this.db.get(sql).n;
    return {
      lines: n('SELECT COUNT(*) n FROM utterances'),
      sessions: n('SELECT COUNT(*) n FROM sessions'),
      segments: n('SELECT COUNT(*) n FROM segments'),
      chunks: n('SELECT COUNT(*) n FROM chunks'),
      embedded: n('SELECT COUNT(*) n FROM chunks WHERE vec IS NOT NULL'),
      facts: n("SELECT COUNT(*) n FROM facts WHERE status = 'current'"),
      pages: n('SELECT COUNT(*) n FROM entities WHERE page IS NOT NULL'),
      lexicon: n('SELECT COUNT(*) n FROM lexicon'),
    };
  }
}
