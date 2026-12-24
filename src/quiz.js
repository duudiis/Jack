// The quote quiz: questions made from what people really said in past calls.
//
//   who     a real quote: who said it?
//   finish  a real quote without its ending: how did it end?
//   most    a word: who says it the most?
//
// Code picks the candidates, a model keeps the ones that are fun and harmless, and the answers stay
// here: the model talking in the call only learns one when it is revealed, so it cannot give it away.

import { logger, truncate } from './util.js';

const log = logger('quiz');
const KEEP_USED = 1500;
const KEEP_WORDS = 400;
const POINTS = { who: 1, finish: 2, most: 1 };

export const flat = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const wordsOf = (s) => flat(s).split(' ').filter(Boolean);

function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const k = Math.floor(Math.random() * (i + 1));
    [a[i], a[k]] = [a[k], a[i]];
  }
  return a;
}

/** Could this line stand on its own as a quote? (Transcripts are full of half sentences and repetition.) */
export function quotable(text) {
  const words = wordsOf(text);
  if (words.length < 6 || text.length < 30 || text.length > 170) return false;
  if (/https?:|\d{4,}/.test(text)) return false; // links, phone numbers, codes
  return new Set(words).size / words.length >= 0.72;
}

/** Is what someone said the missing ending? Speech recognition gets letters wrong, so near is enough. */
export function sameEnding(said, ending) {
  const want = wordsOf(ending);
  const got = wordsOf(said);
  if (!want.length || !got.length) return false;
  const near = (a, b) => a === b || (a.length >= 4 && distance(a, b) <= (a.length >= 7 ? 2 : 1));
  return want.filter((w) => got.some((g) => near(w, g))).length / want.length >= 0.6;
}

function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let k = 1; k <= b.length; k++) next[k] = Math.min(row[k] + 1, next[k - 1] + 1, row[k - 1] + (a[i - 1] === b[k - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

const PICK_SYSTEM = `You prepare a party quiz for a group of friends, made of things they really said in their voice calls. You get numbered quotes (from automatic transcripts) and numbered words with how the group uses them.

Pick the quotes that make people laugh or go "that is SO him": absurd, dramatic, boastful, oddly specific, out of context, very much in character. Leave out the flat ones, instructions in a game nobody can place, and lines the transcript garbled.

Never pick a quote, however funny, that:
- touches something a person would not want repeated: health, sex life, money trouble, family or relationship problems, work trouble, crimes, drugs, addresses, passwords, a secret or something said about someone behind their back;
- insults a group of people (race, religion, sexuality, disability and the like) or is cruel to someone. Ordinary swearing and teasing between friends is fine;
- gives its author away by naming them.

For a quote whose last one to four words are the punchline and could be guessed, also give "ending": exactly those last words, copied from the quote. Otherwise give "".

From the words, pick the ones funny or telling to ask "who says this the most?" about: slang, swearing, catchphrases, pet subjects. Leave out ordinary words, slurs and anything private.`;

const PICK_SCHEMA = {
  type: 'object',
  properties: {
    quotes: {
      type: 'array',
      items: {
        type: 'object',
        properties: { n: { type: 'integer' }, fun: { type: 'integer', description: '1 to 10' }, ending: { type: 'string' } },
        required: ['n', 'fun', 'ending'],
        additionalProperties: false,
      },
    },
    words: { type: 'array', items: { type: 'integer' }, description: 'numbers of the words, best first' },
  },
  required: ['quotes', 'words'],
  additionalProperties: false,
};

export class Quiz {
  constructor(app, { role = 'consolidator' } = {}) {
    this.app = app;
    this.role = role;
    this.game = null; // one at a time, in the call
  }

  get db() {
    return this.app.db;
  }

  nameOf(id) {
    return this.app.memory.personName(id) || 'someone';
  }

  // ------------------------------------------------------------------ material

  /** People who do not want their words used. */
  leftOut() {
    return new Set([...(this.db.setting('quiz.leftOut', []) || []), ...(this.app.settings?.get?.('ignored') || [])].map(String));
  }

  setLeftOut(userId, out) {
    const list = new Set((this.db.setting('quiz.leftOut', []) || []).map(String));
    if (out) list.add(String(userId));
    else list.delete(String(userId));
    this.db.setSetting('quiz.leftOut', [...list]);
  }

  /** People heard enough, on this server, for the others to recognise them. */
  authors(guildId) {
    const out = this.leftOut();
    return this.db
      .all("SELECT user_id AS id, COUNT(*) AS n FROM utterances WHERE kind = 'voice' AND redacted = 0 AND user_id IS NOT NULL AND guild_id IS ? GROUP BY user_id HAVING n >= 40", guildId)
      .map((r) => String(r.id))
      .filter((id) => !out.has(id) && this.app.memory.personName(id));
  }

  /** Lines that could be quotes: spread over people, best those the players were there for. */
  candidates({ guildId, sessionId, players, authors, max = 90 }) {
    const used = new Set(this.db.setting('quiz.used', []) || []);
    // with only one or two playing, a quote of theirs is no question at all
    const from = authors.filter((id) => players.length > 2 || !players.includes(id));
    const each = Math.max(6, Math.ceil(max / Math.max(1, from.length)));
    const out = [];
    for (const id of from) {
      const rows = this.db.all(
        "SELECT id, text, ts, session_id, present FROM utterances WHERE kind = 'voice' AND redacted = 0 AND user_id = ? AND guild_id IS ? AND session_id IS NOT ? AND coalesce(meta, '') NOT LIKE '%\"part\"%' AND LENGTH(text) BETWEEN 30 AND 170 ORDER BY RANDOM() LIMIT 160",
        id, guildId, sessionId,
      );
      const there = (r) => {
        try {
          const ids = JSON.parse(r.present || '[]').map(String);
          return players.filter((p) => ids.includes(p)).length;
        } catch {
          return 0;
        }
      };
      out.push(
        ...rows
          .filter((r) => !used.has(r.id) && quotable(r.text))
          .map((r) => ({ id: r.id, text: r.text.trim(), ts: r.ts, author: id, there: there(r) }))
          .sort((a, b) => b.there - a.there)
          .slice(0, each),
      );
    }
    return shuffle(out).slice(0, max);
  }

  /** Words one person says clearly more than anyone else: [{word, total, by: [[id, count], ...]}]. */
  async favourites({ guildId, authors, max = 50 }) {
    const counts = new Map(); // word -> Map(user -> times)
    const known = new Set(authors);
    let last = 0;
    for (;;) {
      const rows = this.db.all("SELECT id, user_id, text FROM utterances WHERE id > ? AND kind = 'voice' AND redacted = 0 AND guild_id IS ? ORDER BY id LIMIT 2000", last, guildId);
      if (!rows.length) break;
      last = rows.at(-1).id;
      for (const r of rows) {
        const id = String(r.user_id);
        if (!known.has(id)) continue;
        // with its accents, as people would read it; once per line, so one rant does not decide it
        for (const w of new Set(r.text.toLowerCase().match(/\p{L}{4,}/gu) || [])) {
          if (!counts.has(w)) counts.set(w, new Map());
          const by = counts.get(w);
          by.set(id, (by.get(id) || 0) + 1);
        }
      }
      await new Promise((r) => setImmediate(r)); // the call's audio goes first
    }
    const used = new Set((this.db.setting('quiz.usedWords', []) || []).map(flat));
    const good = [...counts]
      .map(([word, by]) => ({ word, by: [...by].sort((a, b) => b[1] - a[1]), total: [...by.values()].reduce((a, b) => a + b, 0) }))
      .filter((w) => w.total >= 12 && w.by.length >= 3 && w.by[0][1] >= w.by[1][1] * 1.4 && w.by[0][1] - w.by[1][1] >= 4)
      .sort((a, b) => (b.by[0][1] / b.by[1][1]) * Math.log(b.total) - (a.by[0][1] / a.by[1][1]) * Math.log(a.total))
      .filter((w) => !used.has(flat(w.word)));
    // the most telling ones, but not always the same: a different handful of them each game
    return shuffle(good.slice(0, max * 3)).slice(0, max);
  }

  /** The questions of a game, best mix first. */
  async prepare({ guildId, sessionId, players, rounds, kinds }) {
    const authors = this.authors(guildId);
    if (authors.length < 3) throw new Error('there are not enough past calls with at least three people in them yet.');
    const lines = kinds.has('who') || kinds.has('finish') ? this.candidates({ guildId, sessionId, players, authors, max: Math.min(150, 50 + rounds * 5) }) : [];
    const words = kinds.has('most') ? await this.favourites({ guildId, authors }) : [];
    if (!lines.length && !words.length) throw new Error('there is nothing left to ask about: every good line was already used.');
    const out = await this.app.llm.json(this.role, {
      system: PICK_SYSTEM,
      user: `Pick up to ${rounds + 6} quotes and up to ${Math.ceil(rounds / 2)} words.\n\n# Quotes\n${lines.map((l, i) => `${i + 1}. ${this.nameOf(l.author)}: ${l.text}`).join('\n') || '(none)'}\n\n# Words\n${words.map((w, i) => `${i + 1}. ${w.word} (${w.total} times)`).join('\n') || '(none)'}`,
      schema: PICK_SCHEMA,
    });

    const seen = new Set();
    const picked = (out?.quotes || [])
      .filter((q) => lines[q.n - 1] && !seen.has(q.n) && seen.add(q.n))
      .map((q) => ({ ...lines[q.n - 1], fun: q.fun, ending: String(q.ending || '').trim() }))
      // the name of whoever said it, in the quote itself, would be the answer
      .filter((q) => !wordsOf(this.nameOf(q.author)).some((w) => w.length >= 3 && wordsOf(q.text).includes(w)))
      .sort((a, b) => b.fun - a.fun);
    const asked = [];
    for (const q of picked) {
      const cut = this.cut(q);
      if (cut && kinds.has('finish') && (!kinds.has('who') || asked.filter((x) => x.kind === 'finish').length < Math.ceil(rounds / 4))) asked.push({ kind: 'finish', id: q.id, ts: q.ts, author: q.author, text: q.text, start: cut, ending: q.ending });
      else if (kinds.has('who')) asked.push({ kind: 'who', id: q.id, ts: q.ts, author: q.author, text: q.text, options: this.options(q.author, authors, players) });
    }
    const most = [...new Set(out?.words || [])]
      .map((n) => words[n - 1])
      .filter(Boolean)
      .map((w) => ({ kind: 'most', word: w.word, author: w.by[0][0], by: w.by.slice(0, 3), options: shuffle(w.by.slice(0, 4).map(([id]) => id)) }));

    const share = lines.length ? Math.floor(rounds / 4) : rounds;
    const words4 = most.slice(0, share);
    const chosen = shuffle([...asked.slice(0, rounds - words4.length), ...words4]);
    // the same person twice in a row makes the second one a giveaway
    const order = [];
    while (chosen.length) {
      const i = chosen.findIndex((q) => q.author !== order.at(-1)?.author);
      order.push(...chosen.splice(Math.max(0, i), 1));
    }
    if (!order.length) throw new Error('nothing good enough came up this time. Trying again picks other lines.');
    return order;
  }

  /** The quote without its ending, or null when the ending does not fit the end of the quote. */
  cut({ text, ending }) {
    if (!ending) return null;
    const bare = text.replace(/[\s.!?…,"]+$/u, '');
    const end = ending.replace(/[\s.!?…,"]+$/u, '');
    if (!end || !bare.toLowerCase().endsWith(end.toLowerCase())) return null;
    const start = bare.slice(0, bare.length - end.length).trim();
    const n = wordsOf(end).length;
    return n >= 1 && n <= 5 && wordsOf(start).length >= 3 ? start : null;
  }

  /** Four names to choose from: the right one and others who could have said it, players first. */
  options(author, authors, players) {
    const others = shuffle(authors.filter((a) => a !== author)).sort((a, b) => Number(players.includes(b)) - Number(players.includes(a)));
    return shuffle([author, ...others.slice(0, 3)]);
  }

  // ------------------------------------------------------------------ playing

  async start({ guildId, sessionId, players, rounds = 8, kinds = null }) {
    const all = new Set(kinds?.length ? kinds : ['who', 'finish', 'most']);
    const questions = await this.prepare({ guildId, sessionId, players, rounds, kinds: all });
    this.game = { guildId, sessionId, players: new Set(players), questions, at: 0, scores: new Map(players.map((p) => [p, 0])), tried: new Map(), hints: 0 };
    this.asked();
    log.info(`quiz: ${questions.length} questions (${questions.map((q) => q.kind).join(', ')}) for ${players.length} players`);
    return this.game;
  }

  /** The game going on in this call, if any. */
  current(sessionId) {
    if (this.game && this.game.sessionId !== sessionId) this.game = null; // it belonged to another call
    return this.game;
  }

  question() {
    return this.game?.questions[this.game.at] || null;
  }

  /** What was asked, a quote or a word, is not asked again in another game. */
  asked() {
    const { id, word } = this.question() || {};
    if (word) this.db.setSetting('quiz.usedWords', [...(this.db.setting('quiz.usedWords', []) || []), word].slice(-KEEP_WORDS));
    if (id) this.db.setSetting('quiz.used', [...(this.db.setting('quiz.used', []) || []), id].slice(-KEEP_USED));
  }

  /** The question in words, without its answer. */
  ask() {
    const g = this.game;
    const q = this.question();
    const head = `Question ${g.at + 1} of ${g.questions.length}`;
    if (q.kind === 'who') return `${head}, who said it: "${q.text}"`;
    if (q.kind === 'finish') return `${head}, how did ${this.nameOf(q.author)} finish this (worth ${POINTS.finish} points, ${wordsOf(q.ending).length} word(s) missing): "${q.start} ..."`;
    return `${head}, who says "${q.word}" the most in the calls?`;
  }

  hint() {
    const q = this.question();
    const n = this.game.hints++;
    if (q.options && n === 0) return `It is one of: ${q.options.map((id) => this.nameOf(id)).join(', ')}.`;
    if (q.kind === 'most') return `They have said it in ${q.by[0][1]} lines.`;
    if (q.kind === 'finish' && n === 0) return `It starts with "${wordsOf(q.ending)[0].slice(0, 2)}".`;
    return `It was said on ${new Date(q.ts).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })}.`;
  }

  /** The answer in words. Only for when the question is over. */
  answer(q = this.question()) {
    const day = q.ts ? `, on ${new Date(q.ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}` : '';
    if (q.kind === 'who') return `It was ${this.nameOf(q.author)}${day}.`;
    if (q.kind === 'finish') return `The whole line: "${q.text}" (${this.nameOf(q.author)}${day}).`;
    return `It is ${this.nameOf(q.author)}: ${q.by.map(([id, n]) => `${this.nameOf(id)} ${n}`).join(', ')}.`;
  }

  /**
   * One person's guess. `target` is who they named (a user id, for who/most) and `said` their words.
   * Returns {result: right | wrong | own | again, over}: over when the question is finished.
   */
  guess(userId, { target = null, said = '' }) {
    const g = this.game;
    const q = this.question();
    const id = String(userId);
    g.players.add(id);
    if (!g.scores.has(id)) g.scores.set(id, 0);
    if (g.tried.has(id)) return { result: 'again', over: false };
    const right = q.kind === 'finish' ? sameEnding(said, q.ending) : String(target) === q.author;
    // whoever said it knows the answer: no point for that, and the question is given away
    if (right && q.kind !== 'most' && id === q.author) return { result: 'own', over: true };
    g.tried.set(id, right);
    if (right) g.scores.set(id, g.scores.get(id) + POINTS[q.kind]);
    this.record(id, right ? POINTS[q.kind] : 0);
    // everyone who can still guess has: nothing to wait for
    const left = [...g.players].filter((p) => !g.tried.has(p) && (q.kind === 'most' || p !== q.author));
    return { result: right ? 'right' : 'wrong', over: right || !left.length };
  }

  /** Moves on. Returns false when that was the last question. */
  next() {
    const g = this.game;
    g.at++;
    g.tried.clear();
    g.hints = 0;
    if (!this.question()) return false;
    this.asked();
    return true;
  }

  stop() {
    const board = this.board();
    this.game = null;
    return board;
  }

  board() {
    const list = [...(this.game?.scores || [])].sort((a, b) => b[1] - a[1]);
    return list.map(([id, n]) => `${this.nameOf(id)} ${n}`).join(', ');
  }

  // ------------------------------------------------------------------ the all-time table

  record(userId, points) {
    const key = `quiz.table.${this.game.guildId}`;
    const table = this.db.setting(key, {}) || {};
    const row = table[userId] || { points: 0, right: 0, guesses: 0 };
    table[userId] = { points: row.points + points, right: row.right + (points ? 1 : 0), guesses: row.guesses + 1 };
    this.db.setSetting(key, table);
  }

  ranking(guildId) {
    return Object.entries(this.db.setting(`quiz.table.${guildId}`, {}) || {})
      .sort((a, b) => b[1].points - a[1].points)
      .map(([id, r], i) => truncate(`${i + 1}. ${this.nameOf(id)}: ${r.points} points (${r.right} right of ${r.guesses} guesses)`, 120));
  }
}
