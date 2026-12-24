// SQLite storage (Node's built-in driver, no native module to install).
//
// `utterances` is the raw archive and the only source of truth: every spoken line, text message,
// event and tool call, never rewritten. Everything else here is derived from it and can be rebuilt
// with `npm run rebuild`.

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA } from '../config.js';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, guild_id TEXT, channel_id TEXT, channel_name TEXT,
  started_at INTEGER NOT NULL, ended_at INTEGER,
  status TEXT NOT NULL DEFAULT 'live',          -- live | ended | consolidated
  title TEXT, summary TEXT, people TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS utterances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT, ts INTEGER NOT NULL, end_ts INTEGER,
  kind TEXT NOT NULL,                            -- voice | text | bot | event | tool | note
  user_id TEXT, name TEXT, guild_id TEXT, channel_id TEXT, channel_name TEXT, msg_id TEXT,
  lang TEXT, text TEXT NOT NULL,
  present TEXT,                                  -- JSON user ids in the call when this was said
  meta TEXT, segment_id INTEGER, redacted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS utt_session ON utterances (session_id, ts);
CREATE INDEX IF NOT EXISTS utt_ts ON utterances (ts);
CREATE INDEX IF NOT EXISTS utt_channel ON utterances (channel_id, ts);
CREATE UNIQUE INDEX IF NOT EXISTS utt_msg ON utterances (msg_id) WHERE msg_id IS NOT NULL;

CREATE VIRTUAL TABLE IF NOT EXISTS utt_fts USING fts5(
  text, name, content='utterances', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS utt_ai AFTER INSERT ON utterances BEGIN
  INSERT INTO utt_fts (rowid, text, name) VALUES (new.id, new.text, new.name); END;
CREATE TRIGGER IF NOT EXISTS utt_ad AFTER DELETE ON utterances BEGIN
  INSERT INTO utt_fts (utt_fts, rowid, text, name) VALUES ('delete', old.id, old.text, old.name); END;
CREATE TRIGGER IF NOT EXISTS utt_au AFTER UPDATE OF text, name ON utterances BEGIN
  INSERT INTO utt_fts (utt_fts, rowid, text, name) VALUES ('delete', old.id, old.text, old.name);
  INSERT INTO utt_fts (rowid, text, name) VALUES (new.id, new.text, new.name); END;

-- Topic-sized stretches of one session.
CREATE TABLE IF NOT EXISTS segments (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
  start_ts INTEGER, end_ts INTEGER, first_utt INTEGER, last_utt INTEGER,
  title TEXT, summary TEXT, topics TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS seg_session ON segments (session_id, start_ts);

-- Summary tree above segments: session -> week -> month -> all.
CREATE TABLE IF NOT EXISTS summaries (
  level TEXT NOT NULL, period TEXT NOT NULL, start_ts INTEGER, end_ts INTEGER,
  title TEXT, text TEXT NOT NULL, sources TEXT NOT NULL DEFAULT '[]', updated_at INTEGER,
  PRIMARY KEY (level, period)
);

-- Searchable text with an embedding: segments, summaries, facts, pages.
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL, ref TEXT NOT NULL, session_id TEXT, ts INTEGER,
  title TEXT, text TEXT NOT NULL, vec BLOB, present TEXT, redacted INTEGER NOT NULL DEFAULT 0,
  UNIQUE (kind, ref)
);
CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(
  text, title, content='chunks', content_rowid='id', tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER IF NOT EXISTS chunk_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunk_fts (rowid, text, title) VALUES (new.id, new.text, new.title); END;
CREATE TRIGGER IF NOT EXISTS chunk_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunk_fts (chunk_fts, rowid, text, title) VALUES ('delete', old.id, old.text, old.title); END;
CREATE TRIGGER IF NOT EXISTS chunk_au AFTER UPDATE OF text, title ON chunks BEGIN
  INSERT INTO chunk_fts (chunk_fts, rowid, text, title) VALUES ('delete', old.id, old.text, old.title);
  INSERT INTO chunk_fts (rowid, text, title) VALUES (new.id, new.text, new.title); END;

-- Atomic facts. A changed fact is superseded, never erased.
CREATE TABLE IF NOT EXISTS facts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject TEXT NOT NULL,                         -- entity slug
  statement TEXT NOT NULL, category TEXT,
  said_at INTEGER, session_id TEXT, sources TEXT NOT NULL DEFAULT '[]',
  confidence REAL NOT NULL DEFAULT 0.7,
  status TEXT NOT NULL DEFAULT 'current',        -- current | superseded | retracted
  superseded_by INTEGER, present TEXT, origin TEXT NOT NULL DEFAULT 'extracted', created_at INTEGER
);
CREATE INDEX IF NOT EXISTS fact_subject ON facts (subject, status);

-- People, games, projects, places, running jokes: each has a page.
CREATE TABLE IF NOT EXISTS entities (
  slug TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL,
  aliases TEXT NOT NULL DEFAULT '[]', user_id TEXT, lead TEXT, page TEXT, updated_at INTEGER
);
CREATE INDEX IF NOT EXISTS entity_user ON entities (user_id);

-- The group's own vocabulary.
CREATE TABLE IF NOT EXISTS lexicon (
  term TEXT PRIMARY KEY, lang TEXT, meaning TEXT, tone TEXT, say TEXT,
  examples TEXT NOT NULL DEFAULT '[]', users TEXT NOT NULL DEFAULT '[]',
  count INTEGER NOT NULL DEFAULT 0, first_seen INTEGER, last_seen INTEGER
);

-- Promises, things to pass on, things to bring up when someone joins.
CREATE TABLE IF NOT EXISTS commitments (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, text TEXT NOT NULL,
  owner TEXT, target TEXT, trigger TEXT NOT NULL DEFAULT 'none',  -- none | join
  status TEXT NOT NULL DEFAULT 'open', session_id TEXT, created_at INTEGER, done_at INTEGER
);

CREATE TABLE IF NOT EXISTS timers (
  id INTEGER PRIMARY KEY AUTOINCREMENT, fire_at INTEGER NOT NULL, label TEXT NOT NULL,
  created_by TEXT, created_by_name TEXT, target TEXT, guild_id TEXT, channel_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER,
  watch TEXT                                     -- JSON {event, match, repeat} for event-based reminders
);

CREATE TABLE IF NOT EXISTS people (
  user_id TEXT PRIMARY KEY, name TEXT, names TEXT NOT NULL DEFAULT '[]',
  first_seen INTEGER, last_seen INTEGER, lang TEXT, is_bot INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Accounts on other services linked to a person (Steam, later Spotify): part of their profile.
CREATE TABLE IF NOT EXISTS accounts (
  user_id TEXT NOT NULL, service TEXT NOT NULL, account_id TEXT NOT NULL,
  name TEXT, url TEXT, data TEXT, linked_at INTEGER, linked_by TEXT,
  PRIMARY KEY (user_id, service)
);

-- What is known about a game on a store (multiplayer? co-op? genres), cached so it is asked once.
CREATE TABLE IF NOT EXISTS store_apps (
  service TEXT NOT NULL, app_id TEXT NOT NULL, name TEXT, data TEXT, fetched_at INTEGER,
  PRIMARY KEY (service, app_id)
);

-- Files kept for a person for good: a picture of how they look, a logo, a work file (see src/userfiles.js).
CREATE TABLE IF NOT EXISTS user_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, name TEXT NOT NULL, label TEXT,
  kind TEXT, size INTEGER NOT NULL DEFAULT 0, added_by TEXT, added_at INTEGER,
  UNIQUE (user_id, name)
);

-- Links people posted and pages that were read, findable later by what they are about.
CREATE TABLE IF NOT EXISTS links (
  url TEXT PRIMARY KEY, title TEXT, about TEXT, shared_by TEXT, place TEXT,
  first_ts INTEGER, last_ts INTEGER, count INTEGER NOT NULL DEFAULT 0
);

-- Every decision about whether to speak, for tuning chattiness later.
CREATE TABLE IF NOT EXISTS gate_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, session_id TEXT, utt_id INTEGER,
  decision TEXT, kind TEXT, confidence REAL, reason TEXT, spoke INTEGER NOT NULL DEFAULT 0
);
`;

export function openDatabase(file = path.join(DATA, 'memory.db')) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  // columns added after the first release: add them to databases created before
  for (const [table, column, type] of [['timers', 'watch', 'TEXT']]) {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  const cache = new Map();
  const prep = (sql) => {
    let st = cache.get(sql);
    if (!st) cache.set(sql, (st = db.prepare(sql)));
    return st;
  };
  const clean = (params) => params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? Number(p) : p));
  return {
    raw: db,
    file,
    run: (sql, ...params) => prep(sql).run(...clean(params)),
    get: (sql, ...params) => prep(sql).get(...clean(params)),
    all: (sql, ...params) => prep(sql).all(...clean(params)),
    exec: (sql) => db.exec(sql),
    tx(fn) {
      db.exec('BEGIN');
      try {
        const out = fn();
        db.exec('COMMIT');
        return out;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
    setting(key, fallback = null) {
      const row = prep('SELECT value FROM settings WHERE key = ?').get(key);
      if (!row) return fallback;
      try {
        return JSON.parse(row.value);
      } catch {
        return fallback;
      }
    },
    setSetting(key, value) {
      prep('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(
        key,
        JSON.stringify(value),
      );
    },
    close: () => db.close(),
  };
}

/**
 * Turns free text into a safe FTS5 query: quoted terms joined with OR; a phrase the person put in
 * quotes has to be there word for word.
 * @param prefix longer words also match what they begin ("jogo" finds "jogos")
 * @param near Map word -> other spellings to accept for it
 */
export function ftsQuery(text, { prefix = false, near = null } = {}) {
  const { phrases, words } = searchWords(text);
  const loose = words.slice(0, 24).flatMap((t) => [prefix && t.length >= 5 ? `"${t}"*` : `"${t}"`, ...(near?.get(t) || []).map((n) => `"${n}"`)]).join(' OR ');
  if (!phrases.length) return loose || null;
  return `${phrases.map((p) => `"${p}"`).join(' AND ')}${loose ? ` AND (${loose})` : ''}`;
}

// words too common to look for; when a search has nothing else, they are looked for all the same
const FILLER = new Set(
  ('a o as os um uma uns umas de do da dos das em no na nos nas por pelo pela para pra pro com sem que se e ou mas eu tu ele ela eles elas gente voce voces me te lhe isso isto aquilo esse essa este esta esses essas aquele aquela ' +
    'foi era ser sao ta tava to tem tinha vai ja nao sim la ai aqui ali como quando onde quem qual quais muito mais menos so tambem meu minha seu sua dele dela ' +
    'the an of in on at for and or but i you he she it we they my your his her is are was were be been did does that these those what who when where which how with from about not').split(' '),
);

/** What a search is made of: the phrases in quotes, and the words that carry meaning. */
export function searchWords(text) {
  const bare = (v) => v.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const tokens = (v) => v.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const phrases = [];
  const rest = String(text || '').replace(/["\u201c\u201d]([^"\u201c\u201d]+)["\u201c\u201d]/g, (_, p) => {
    const t = tokens(p);
    if (t.length) phrases.push(t.join(' '));
    return ' ';
  });
  const all = [...new Set(tokens(rest).filter((t) => t.length >= 2))];
  const words = all.filter((t) => !FILLER.has(bare(t)));
  return { phrases, words: words.length || phrases.length ? words : all };
}
