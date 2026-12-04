// Cuts a session into topic-sized segments and summarises each one. Runs live during the call
// (so the current topic is known and recent talk is searchable) and again when the call ends.

import { arr, obj, str, num } from '../llm/index.js';
import { clock, logger, truncate } from '../util.js';

const log = logger('scribe');

const SYSTEM = `You keep the running notes of a group of friends' voice call. They mix Brazilian Portuguese and English. The transcript comes from speech recognition, so expect small errors.

You get a stretch of transcript; every line starts with its number (#123). Find where the first topic of this stretch ends and summarise that topic.

- cut_after: the number of the last line that belongs to the first topic. If the whole stretch is one topic, use the number of the final line.
- title: a few words naming the topic.
- summary: 2 to 5 sentences. Who said what, what was decided, anything worth remembering (plans, facts about people, jokes that landed). Use people's names. Write in English, keeping their slang and any quoted phrases as spoken.
- topics: 1 to 5 short tags (games, people, projects, places).
- current_topic: a few words on what they are talking about at the very end of the stretch.`;

const SCHEMA = obj({ cut_after: num(), title: str(), summary: str(), topics: arr(str()), current_topic: str() });

const KINDS = ['voice', 'text', 'bot', 'event'];

function unsegmented(memory, sessionId, limit = 80) {
  return memory.db.all(`SELECT * FROM utterances WHERE session_id = ? AND segment_id IS NULL AND redacted = 0 AND kind IN ('voice','text','bot','event') ORDER BY ts, id LIMIT ?`, sessionId, limit);
}

/**
 * Closes the next segment of a session if there is enough new material.
 * @param force close whatever is left even if it is short (end of call)
 * @returns {segmentId, currentTopic} or null when nothing was closed
 */
export async function segmentNext({ memory, llm }, sessionId, { force = false, minLines = 12 } = {}) {
  const lines = unsegmented(memory, sessionId);
  const spoken = lines.filter((l) => l.kind !== 'event');
  if (!spoken.length || (!force && spoken.length < minLines)) return null;

  let cut = lines.at(-1).id;
  let out = { title: 'Short exchange', summary: spoken.map((l) => `${l.name}: ${l.text}`).join(' ').slice(0, 500), topics: [], current_topic: '' };
  if (spoken.length >= 3) {
    const text = lines.map((l) => `#${l.id} ${memory.formatLine(l)}`).join('\n');
    try {
      out = await llm.json('scribe', { system: SYSTEM, user: text, schema: SCHEMA });
      const wanted = Number(out.cut_after);
      // the cut must be a real line, and far enough in that we make progress
      const idx = lines.findIndex((l) => l.id === wanted);
      cut = idx >= Math.min(4, lines.length - 1) ? wanted : lines.at(-1).id;
      if (!force && idx === lines.length - 1 && lines.length < 80) {
        // one unfinished topic: leave it open unless it has grown long
        if (spoken.length < minLines * 2) return { segmentId: null, currentTopic: out.current_topic || out.title };
      }
    } catch (e) {
      log.warn('could not summarise a segment:', llm.explain('scribe', e));
      if (!force) return null;
    }
  }
  const part = lines.filter((l) => l.id <= cut);
  const first = part[0];
  const last = part.at(-1);
  const segId = Number(
    memory.db.run('INSERT INTO segments (session_id, start_ts, end_ts, first_utt, last_utt, title, summary, topics) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', sessionId, first.ts, last.end_ts || last.ts, first.id, last.id, truncate(out.title, 120), out.summary, JSON.stringify(out.topics || [])).lastInsertRowid,
  );
  memory.db.run(`UPDATE utterances SET segment_id = ? WHERE session_id = ? AND segment_id IS NULL AND id <= ? AND kind IN ('voice','text','bot','event')`, segId, sessionId, cut);
  // searchable text: the summary plus the talk itself, so exact words can still be found by meaning
  const talk = part.filter((l) => l.kind !== 'event').map((l) => `${l.name}: ${l.text}`).join(' / ');
  const present = [...new Set(part.map((l) => l.user_id).filter(Boolean))];
  memory.putChunk({ kind: 'segment', ref: segId, sessionId, ts: first.ts, title: out.title, text: `${out.summary}\n(${clock(first.ts)}–${clock(last.ts)}) ${truncate(talk, 1400)}`, present });
  log.info(`segment closed: "${out.title}" (${part.length} lines)`);
  return { segmentId: segId, currentTopic: out.current_topic || out.title };
}

/** Segments everything that is left in a session. */
export async function segmentAll(ctx, sessionId) {
  let closed = 0;
  for (let guard = 0; guard < 500; guard++) {
    const res = await segmentNext(ctx, sessionId, { force: true });
    if (!res?.segmentId) break;
    closed++;
  }
  return closed;
}

export { KINDS };
