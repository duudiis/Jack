// Trigger words: a phrase someone says in a call, and what happens every time they do.
//
// A trigger does one of four things. Three happen at once, without the model being asked: "sound"
// plays a soundboard effect, "say" speaks a fixed line, "tool" runs any tool with a fixed input.
// The fourth, "do", hands the model an instruction ("tell a random joke"), as if it had been
// called. They are kept in the database, and a trigger's sound is kept on disk ready to play.

import fs from 'node:fs';
import path from 'node:path';
import { DATA } from './config.js';

const DIR = path.join(DATA, 'triggers');

/** A line as plain words: no accents, no capitals, no punctuation. */
export const wordsOf = (text) =>
  String(text ?? '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);

/** How many letters have to be added, dropped or changed to turn one string into the other. */
export function distance(a, b, limit = Infinity) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (row[j] < best) best = row[j];
    }
    if (best > limit) return limit + 1;
    prev = row;
  }
  return prev[b.length];
}

/**
 * Is the phrase in the line? Speech recognition is never exact, so a share of the phrase's letters
 * (`tolerance`: 0 is exact, 0.2 lets one letter in five be wrong) may differ, and the words may be
 * split differently ("pro" heard as "para o"). With `whole`, the line has to be the phrase and nothing else.
 * @param line, phrase arrays of plain words
 */
export function saidIn(line, phrase, { tolerance = 0.2, whole = false } = {}) {
  if (!phrase.length || !line.length) return false;
  const want = phrase.join('');
  const allowed = Math.floor(Math.max(0, Math.min(0.5, tolerance)) * want.length);
  if (whole) return distance(line.join(''), want, allowed) <= allowed;
  // a stretch of the line with about as many words, compared letter by letter
  const spans = [...new Set([phrase.length, phrase.length - 1, phrase.length + 1, phrase.length + 2])].filter((n) => n >= 1 && (allowed > 0 || n === phrase.length));
  for (let i = 0; i < line.length; i++) {
    for (const n of spans) {
      if (i + n > line.length) continue;
      const got = line.slice(i, i + n).join('');
      // a different first letter is nearly always a different word, whatever the count says
      if (allowed > 0 && got[0] !== want[0] && want.length < 12) continue;
      if (distance(got, want, allowed) <= allowed) return true;
    }
  }
  return false;
}

export class Triggers {
  constructor(db) {
    this.db = db;
    this.list = db.setting('triggers', []) || [];
    this.firedAt = new Map(); // id -> when it last went off
  }

  save() {
    this.db.setSetting('triggers', this.list);
  }

  /** The triggers that apply on a server. */
  on(guildId) {
    return this.list.filter((t) => !t.guildId || !guildId || t.guildId === String(guildId));
  }

  get(id) {
    return this.list.find((t) => t.id === Number(id)) || null;
  }

  add(t) {
    const made = { ...t, id: this.list.reduce((m, x) => Math.max(m, x.id), 0) + 1, at: Date.now() };
    this.list.push(made);
    this.save();
    return made;
  }

  /** Changes some settings of a trigger, keeping the rest. */
  change(id, patch) {
    const t = this.get(id);
    if (!t) return null;
    Object.assign(t, patch);
    this.save();
    return t;
  }

  remove(id) {
    const t = this.get(id);
    if (!t) return null;
    this.list = this.list.filter((x) => x !== t);
    this.save();
    fs.rm(this.audioPath(t.id), { force: true }, () => {});
    return t;
  }

  /** Every way a trigger may be said. */
  ways(t) {
    return [t.phrase, ...(t.also || [])];
  }

  /** The phrases themselves, to help speech recognition write them right. */
  phrases(guildId) {
    return this.on(guildId).map((t) => t.phrase);
  }

  /**
   * The trigger this line sets off, the longest phrase first, or null. Unless `peek`, one that
   * went off moments ago is left alone, chance has its say, and the one returned starts its wait.
   */
  match(text, userId, guildId, { peek = false, random = Math.random } = {}) {
    const line = wordsOf(text);
    const now = Date.now();
    const hit = this.on(guildId)
      .filter((t) => t.on !== false && (!t.users?.length || t.users.some((u) => u.id === String(userId))))
      .filter((t) => this.ways(t).some((p) => saidIn(line, wordsOf(p), { tolerance: t.tolerance ?? 0.2, whole: Boolean(t.whole) })))
      .filter((t) => peek || now - (this.firedAt.get(t.id) || 0) >= (t.cooldownS ?? 15) * 1000)
      .sort((a, b) => wordsOf(b.phrase).join('').length - wordsOf(a.phrase).join('').length)[0];
    if (!hit) return null;
    if (peek) return hit;
    this.firedAt.set(hit.id, now); // the wait starts even when chance says no, so it cannot be hammered until it goes off
    return (hit.chance ?? 100) >= 100 || random() * 100 < hit.chance ? hit : null;
  }

  audioPath(id) {
    return path.join(DIR, `${id}.pcm`);
  }

  /** Keeps a trigger's sound on disk, ready to play the instant the words are heard. */
  keepAudio(id, pcm) {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(this.audioPath(id), pcm);
  }

  audio(id) {
    try {
      return fs.readFileSync(this.audioPath(id));
    } catch {
      return null;
    }
  }

  describe(t) {
    const who = t.users?.length ? t.users.map((u) => u.name).join(' or ') : 'anyone';
    const what =
      t.does === 'sound' ? `plays the sound "${t.sound?.name}"` : t.does === 'say' ? `says "${t.text}"` : t.does === 'tool' ? `runs ${t.tool} ${JSON.stringify(t.input)}` : `you are asked to: ${t.text}`;
    const fine = [
      t.also?.length ? `also heard as ${t.also.map((a) => `"${a}"`).join(', ')}` : '',
      t.whole ? 'only as the whole line' : '',
      `tolerance ${Math.round((t.tolerance ?? 0.2) * 100)}%`,
      `waits ${t.cooldownS ?? 15} s`,
      (t.chance ?? 100) < 100 ? `${t.chance}% of the time` : '',
      t.on === false ? 'SWITCHED OFF' : '',
    ].filter(Boolean);
    return `"${t.phrase}" said by ${who} -> ${what} (${fine.join('; ')})`;
  }
}
