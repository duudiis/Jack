// Running jokes wear out when the same one comes back every call. This finds, without a model, the
// names and references the bot itself keeps bringing up far more than the people do, so it can be
// told to give them a rest.

import { cfg } from '../config.js';

const DAY = 86400000;
// a capitalised word inside a sentence ("Krafton"), or one with a capital inside ("McFly")
const NAME = /^(?:\p{Lu}[\p{L}\p{N}-]{2,}|\p{Ll}\p{Lu}[\p{L}\p{N}]{2,})$/u;
const bare = (word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
const squash = (s) => String(s).toLowerCase().normalize('NFD').replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * The names in something that was said, split by how they were used: "E o Krafton, Rod?" ->
 * {refs: ["Krafton"], addressed: ["Rod"]}. A name used only to address someone ("Rod, olha isso",
 * "..., Rod?") is not a reference to them.
 */
export function scanNames(text) {
  const refs = new Set();
  const addressed = new Set();
  for (const sentence of String(text || '').split(/(?<=[.!?…])\s+|\n+/)) {
    const tokens = sentence.split(/\s+/).filter(Boolean);
    let run = [];
    const flush = () => {
      if (run.length) refs.add(run.join(' '));
      run = [];
    };
    tokens.forEach((raw, i) => {
      const word = bare(raw);
      const afterComma = i > 0 && /,$/.test(tokens[i - 1]);
      // "Rod, olha", "E Marcão, foi sorte", "boa, Rod, ...", "duas tentativas, Marcão!"
      const addressing = (/[,!?]$/.test(raw) && (i <= 2 || afterComma)) || (afterComma && (i === tokens.length - 1 || /[,.!?]$/.test(raw)));
      const opens = i === 0 && !/^\p{Ll}\p{Lu}/u.test(word); // any sentence starts with a capital
      const name = NAME.test(word) && !/['’]\p{L}{2}/u.test(raw);
      if (name && addressing) addressed.add(word);
      if (name && !opens && !addressing) run.push(word);
      else flush();
      if (/[,;:)]$/.test(raw)) flush();
    });
    flush();
  }
  return { refs: [...refs], addressed: [...addressed] };
}

/** The names and references brought up in something that was said: "E o Krafton, Rod?" -> ["Krafton"]. */
export const namesIn = (text) => scanNames(text).refs;

/** Does this line bring the term up? Loose about spacing and case, since speech recognition is. */
export function mentions(text, term) {
  const t = squash(term);
  if (!t) return false;
  if (t.length >= 5) return squash(text).includes(t);
  return new RegExp(`(?<![\\p{L}\\p{N}])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'iu').test(text);
}

// things he names because he is using them, not because he is joking about them
const PLAIN = new Set(['nifty', 'kith', 'steam', 'discord', 'youtube', 'spotify', 'google'].map(squash));
let cached = { at: 0, key: '', list: [] };

/**
 * What the bot has been overusing: [{term, mine, theirs, absent}], most worn first. "mine" is how
 * many of its own lines brought the term up over the last days, "theirs" how many of the people's
 * lines did. For a person in the group ("absent"), only the lines said while that person was not
 * in the call count: naming someone who is there is just talking with them, going on about someone
 * who is not there is a bit.
 */
export function wornBits(memory, { days = cfg.behavior.wornDays ?? 7, min = cfg.behavior.wornMin ?? 6, limit = 8 } = {}) {
  const key = `${days}/${min}/${limit}`;
  if (cached.key === key && Date.now() - cached.at < 10 * 60000) return cached.list;
  const since = Date.now() - days * DAY;
  let mine = [];
  let theirs = [];
  const people = new Map(); // squashed name -> user id
  try {
    mine = memory.db.all("SELECT text, present FROM utterances WHERE kind = 'bot' AND ts >= ? AND redacted = 0", since);
    theirs = memory.db.all("SELECT text, present FROM utterances WHERE kind IN ('voice', 'text') AND ts >= ? AND redacted = 0", since).map((l) => ({ ...l, flat: squash(l.text) }));
    for (const r of memory.db.all('SELECT user_id, name, names FROM people WHERE is_bot = 0')) {
      let names = [];
      try {
        names = JSON.parse(r.names || '[]');
      } catch {
        /* just the one name */
      }
      for (const n of [r.name, ...names]) if (n) people.set(squash(n), String(r.user_id));
    }
  } catch {
    return [];
  }
  const self = squash(cfg.name);
  // said in a call (written lines do not record who was around) while that person was not in it
  const away = (line, id) => Boolean(line.present) && !String(line.present).includes(id);
  const counts = new Map(); // squashed term -> {term, mine, called, away}
  const count = (term) => {
    const k = squash(term);
    if (k.length < 3 || k === self || PLAIN.has(k)) return null;
    if (!counts.has(k)) counts.set(k, { term, mine: 0, called: 0, away: 0 });
    return counts.get(k);
  };
  for (const line of mine) {
    const { refs, addressed } = scanNames(line.text);
    for (const term of refs) {
      const c = count(term);
      if (!c) continue;
      c.mine++;
      const id = people.get(squash(term));
      if (id && away(line, id)) c.away++;
    }
    for (const term of addressed) {
      const c = count(term);
      if (c) c.called++;
    }
  }
  const said = (k, c, lines) => (k.length >= 5 ? lines.filter((l) => l.flat.includes(k)) : lines.filter((l) => mentions(l.text, c.term))).length;
  let worn = [];
  for (const [k, c] of counts) {
    const id = people.get(k);
    if (id) {
      // someone in the group: only what was said about them behind their back counts
      if (c.away < min) continue;
      const t = said(k, c, theirs.filter((l) => away(l, id)));
      if (c.away >= 3 * (t + 1)) worn.push({ term: c.term, mine: c.away, theirs: t, absent: true, key: k });
      continue;
    }
    // a name he mostly uses to call someone ("Bil, ...") is a nickname, not a joke
    if (c.mine < min || c.called >= 3) continue;
    const t = said(k, c, theirs);
    // a name the people use about as much as he does is just what the group talks about
    if (c.mine >= 3 * (t + 1)) worn.push({ term: c.term, mine: c.mine, theirs: t, absent: false, key: k });
  }
  // "Tame Impala" and "Impala" are one bit: keep the one he says more
  worn.sort((a, b) => b.mine - a.mine);
  worn = worn.filter((w, i) => !worn.some((o, j) => j < i && (o.key.includes(w.key) || w.key.includes(o.key))));
  const list = worn.slice(0, limit).map(({ key: _, ...w }) => w);
  cached = { at: Date.now(), key, list };
  return list;
}
