// After a call: turn the raw transcript into lasting memory.
//
//   segments -> session summary -> facts (new ones supersede contradicted ones) -> pages
//   -> group slang -> promises -> week / month / all-time summaries -> core index -> embeddings
//
// Everything here is derived from the raw archive and can be regenerated with `npm run rebuild`.

import { cfg } from '../config.js';
import { arr, bool, num, obj, oneOf, str } from '../llm/index.js';
import { dateTime, dayStamp, estimateTokens, logger, monthKey, truncate, weekKey } from '../util.js';
import { segmentAll } from './scribe.js';

const log = logger('consolidate');

const SESSION_SCHEMA = obj({ title: str(), summary: str(), highlights: arr(str()) });
const SESSION_SYSTEM = `You write the record of a group of friends' voice call from the notes of each stretch of it. Write in English, keep names, keep their slang and quoted phrases as spoken.
- title: a few words that would let them recognise this call later.
- summary: one paragraph, up to 180 words: what they did and talked about, what was decided, how the mood was.
- highlights: up to 6 short lines for the moments worth remembering (funny, important, new information about someone).`;

const EXTRACT_SCHEMA = obj({
  facts: arr(
    obj({
      subject: str('the person or thing the fact is about, by name; "group" for the group as a whole'),
      subject_type: oneOf(['person', 'game', 'project', 'place', 'joke', 'topic', 'group']),
      statement: str('a standalone sentence that will still make sense in a year'),
      category: oneOf(['identity', 'life', 'work', 'preference', 'opinion', 'plan', 'event', 'relationship', 'skill', 'gaming', 'other']),
      confidence: num('0 to 1'),
      line_ids: arr(num(), 'the line numbers this comes from'),
    }),
  ),
  commitments: arr(obj({ text: str('the promise, debt or thing to pass on, as a full sentence'), about: str('the person it concerns, or empty'), when_they_join: bool('true if it is something to tell that person next time they show up') })),
  lexicon: arr(obj({ term: str('the word or phrase, lowercase'), lang: oneOf(['pt', 'en']), meaning: str('what they mean by it'), tone: str('how it is used: hype, mocking, affectionate...'), say: str('a respelling if a voice would mispronounce it, otherwise empty'), example: str('one real line where it was used'), said_by: str('who uses it most, or empty') })),
});
EXTRACT_SCHEMA.properties.style_rules = arr(obj({ rule: str(`a lasting instruction to ${cfg.name} about how to talk or behave`), asked_by: str('who asked, or empty') }));
EXTRACT_SCHEMA.required.push('style_rules');

const PERSONA_SCHEMA = obj({ profile: str('the voice profile, as plain text with short lines') });
const PERSONA_SYSTEM = `${cfg.name} is an AI who talks in a group of friends' voice calls (Brazilian Portuguese and English mixed) and should sound like one of them. You write and keep up to date the description of how this group talks, which ${cfg.name} reads before every call to match them.

From the real lines you are given, describe in up to 220 words, as short plain lines (no markdown headings):
- register: how formal or loose, how much they swear and which swear words, how they mix the two languages
- how they address each other (mano, cara, velho, bro, nicknames for particular people)
- openers, reactions and fillers they actually use, with the exact wording
- their humour: teasing, irony, memes, running bits, and how far it goes
- rhythm: short bursts or long rambles, how they agree, disagree and laugh
- what would sound wrong here: words and tones nobody in this group uses (formal words, assistant phrases, dated slang)

Use their own words as examples, quoted. Describe what is there; invent nothing. If there is a previous profile, keep what still holds, fix what the new lines contradict, and add what is new. The rules people explicitly gave ${cfg.name} are listed separately and always win: never contradict them.`;

/** Rewrites the description of how the group talks, from recent real lines. */
async function writePersonaProfile({ memory, llm }) {
  const lines = memory.db.all("SELECT name, text FROM utterances WHERE kind = 'voice' AND redacted = 0 AND length(text) BETWEEN 8 AND 160 ORDER BY id DESC LIMIT 220").reverse();
  if (lines.length < 25) return false; // too little to describe a way of talking
  const lex = memory.lexicon(40).map((l) => `"${l.term}"${l.meaning ? ` = ${l.meaning}` : ''} (x${l.count})`);
  const rules = memory.styleRules().map((r) => `- ${r.text}`);
  const out = await llm.json('consolidator', {
    system: PERSONA_SYSTEM,
    user: [
      memory.personaProfile() ? `Previous profile:\n${memory.personaProfile()}` : 'There is no profile yet.',
      rules.length ? `Rules they gave ${cfg.name} (do not contradict):\n${rules.join('\n')}` : '',
      lex.length ? `Expressions on file: ${lex.join(', ')}` : '',
      `Recent real lines:\n${lines.map((l) => `${l.name}: ${l.text}`).join('\n')}`,
    ].filter(Boolean).join('\n\n'),
    schema: PERSONA_SCHEMA,
  });
  if (!out.profile?.trim()) return false;
  memory.setPersonaProfile(truncate(out.profile.trim(), 2400));
  return true;
}

const EXTRACT_SYSTEM = `You maintain the long-term memory of ${cfg.name}, an AI who is part of a group of friends. You read a stretch of their voice call (Brazilian Portuguese and English mixed; transcribed by speech recognition, so expect small errors) and pull out what is worth remembering for good.

facts: durable things only.
- About people: who they are, work and study, family and relationships, where they live, tastes and strong opinions, plans, things that happened to them, skills, how they play.
- About things: games they play together, projects, places, recurring events, running jokes and their origin.
- Each statement stands alone: use names (never "he", "she", "I"), and put the date in the sentence when timing matters ("In November 2026 Rafa started a new job at...").
- Skip moment-to-moment game chatter, small talk and anything said as an obvious joke or sarcasm, unless the joke itself is becoming a running joke (then file it as subject_type "joke").
- When speech recognition clearly garbled something, leave it out rather than guess.
- Fewer, better facts. A quiet stretch can have none.

commitments: promises, debts, bets and things someone asked to be told or reminded of.

lexicon: how THIS group talks. Slang, gírias, catchphrases, filler expressions they lean on, nicknames for things, inside expressions, including everyday ones if they clearly use them a lot ("mano", "pô", "slk", "tá ligado", "lock in", "bizarro"). Skip plain vocabulary anyone would use. "lang" is the language whose pronunciation the term follows. When someone corrects how ${cfg.name} says a name or a word, or explains how one sounds, add it too with "say" set to the respelling.

style_rules: lasting instructions someone gave ${cfg.name} about how it should talk or behave from now on ("para de falar companheiro", "me chama de chefe", "fala menos", "não repete o que eu falei"). Write each as a clear instruction to ${cfg.name}. Only real, lasting requests: not a one-off "cala a boca", not jokes.

Return empty arrays when there is nothing.`;

const RECONCILE_SCHEMA = obj({ decisions: arr(obj({ index: num('index of the new fact'), action: oneOf(['add', 'duplicate', 'update']), replaces: num('id of the existing fact it replaces, or 0') })) });
const RECONCILE_SYSTEM = `You keep a fact file consistent. You get the existing facts about one subject (with ids) and new candidate facts (with indexes). For each candidate decide:
- "duplicate": an existing fact already says this. Drop it.
- "update": it changes or contradicts an existing fact (new job, moved, changed their mind, more precise version). Give the id it replaces in "replaces"; the old one is kept in history as no longer true.
- "add": genuinely new information. "replaces" is 0.
When unsure between add and duplicate, prefer duplicate.`;

const PAGE_SCHEMA = obj({ lead: str('one or two sentences: the essentials, as you would brief a friend'), page: str('the page body in markdown') });
const PAGE_SYSTEM = `You write the page ${cfg.name} keeps about one person or thing in a group of friends, from the dated facts on file. Write in English; keep names, slang and quoted phrases as they are.
- lead: one or two sentences with what matters most: who they are and what is lasting about them. This line is in ${cfg.name}'s head in every call, and whatever is in it gets brought up again and again, so keep running jokes, teasing material and single incidents out of it: those belong in the page.
- page: up to 300 words of markdown. For a person: who they are, what is going on in their life, tastes and opinions, how they talk and joke, history with the group, running jokes about them. For a thing: what it is, the group's history with it, current state. Prefer current facts; mention changes over time briefly ("used to...").
Only what the facts support. No filler, no speculation.`;

const ROLLUP_SCHEMA = obj({ title: str(), text: str() });
const ROLLUP_SYSTEM = `You compress a group of friends' history. From the summaries you are given, write the summary one level up. Keep names, decisions, life events, new running jokes and anything that changed. Drop routine detail. English; keep slang and quotes as spoken.
- title: a few words.
- text: one or two paragraphs, up to 220 words.`;

const norm = (s) => String(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

async function pool(items, size, fn) {
  const queue = [...items.entries()];
  await Promise.all(Array.from({ length: Math.min(size, queue.length) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) await fn(next[1], next[0]);
  }));
}

function resolveSubject(memory, name, type) {
  const n = String(name || '').trim();
  if (!n || /^(group|the group|grupo|galera|everyone)$/i.test(n) || type === 'group') return memory.upsertEntity({ type: 'group', name: 'The group' });
  return memory.entity(n)?.slug || memory.upsertEntity({ type: type || 'topic', name: n });
}

/** Lines of a session grouped into batches small enough for one extraction call. */
function batches(memory, sessionId, maxTokens = 7000) {
  const lines = memory.sessionLines(sessionId, { kinds: ['voice', 'text', 'bot'] });
  const out = [];
  let cur = [];
  let size = 0;
  for (const l of lines) {
    const t = estimateTokens(l.text) + 12;
    if (cur.length && size + t > maxTokens) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(l);
    size += t;
  }
  if (cur.length) out.push(cur);
  return out;
}

async function extract({ memory, llm }, session, lines) {
  const people = memory.people().map((p) => p.name).filter(Boolean);
  const known = memory.entities().filter((e) => e.type !== 'person').map((e) => e.name);
  const terms = memory.db.all('SELECT term FROM lexicon').map((r) => r.term);
  const user = [
    `Date of this call: ${dayStamp(session.started_at)}.`,
    `People in the group: ${people.join(', ') || 'unknown'}. The bot is ${cfg.name}; things it said are not facts about anyone.`,
    known.length ? `Things already on file (reuse these names): ${known.slice(0, 80).join(', ')}.` : '',
    terms.length ? `Slang already on file (only add new terms or better meanings): ${terms.slice(0, 80).join(', ')}.` : '',
    '',
    lines.map((l) => `#${l.id} ${memory.formatLine(l)}`).join('\n'),
  ].filter((x) => x !== '').join('\n');
  return llm.json('consolidator', { system: EXTRACT_SYSTEM, user, schema: EXTRACT_SCHEMA });
}

async function reconcile({ memory, llm }, slug, candidates, session) {
  const existing = memory.facts(slug, { limit: 80 });
  const fresh = [];
  const seen = new Set(existing.map((f) => norm(f.statement)));
  for (const c of candidates) {
    const key = norm(c.statement);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    fresh.push(c);
  }
  if (!fresh.length) return 0;
  let decisions = fresh.map((_, index) => ({ index, action: 'add', replaces: 0 }));
  if (existing.length) {
    const e = memory.db.get('SELECT name FROM entities WHERE slug = ?', slug);
    try {
      const out = await llm.json('consolidator', {
        system: RECONCILE_SYSTEM,
        user: `Subject: ${e?.name || slug}\n\nExisting facts:\n${existing.map((f) => `[${f.id}] (${dayStamp(f.said_at)}) ${f.statement}`).join('\n')}\n\nNew candidates (${dayStamp(session.started_at)}):\n${fresh.map((c, i) => `(${i}) ${c.statement}`).join('\n')}`,
        schema: RECONCILE_SCHEMA,
      });
      if (Array.isArray(out.decisions) && out.decisions.length) decisions = out.decisions;
    } catch (err) {
      log.warn(`could not reconcile facts for ${slug}; adding them as new:`, llm.explain('consolidator', err));
    }
  }
  const ids = new Set(existing.map((f) => f.id));
  let added = 0;
  for (const d of decisions) {
    const c = fresh[d.index];
    if (!c || d.action === 'duplicate') continue;
    const id = memory.addFact({ subject: slug, statement: c.statement, category: c.category, saidAt: session.started_at, sessionId: session.id, sources: c.line_ids || [], confidence: Math.max(0, Math.min(1, Number(c.confidence) || 0.7)), present: JSON.parse(session.people || '[]') });
    added++;
    if (d.action === 'update' && ids.has(d.replaces)) memory.supersedeFact(d.replaces, id);
  }
  return added;
}

async function writePage({ memory, llm }, slug) {
  const e = memory.db.get('SELECT * FROM entities WHERE slug = ?', slug);
  const facts = memory.facts(slug, { limit: 90 });
  if (!e || !facts.length) return;
  const old = memory.facts(slug, { status: 'superseded', limit: 15 });
  const out = await llm.json('consolidator', {
    system: PAGE_SYSTEM,
    user: `${e.type === 'person' ? 'Person' : `Thing (${e.type})`}: ${e.name}\nToday: ${dayStamp(Date.now())}\n\nCurrent facts:\n${facts.map((f) => `- (${dayStamp(f.said_at)}) ${f.statement}`).join('\n')}${old.length ? `\n\nNo longer true:\n${old.map((f) => `- (${dayStamp(f.said_at)}) ${f.statement}`).join('\n')}` : ''}`,
    schema: PAGE_SCHEMA,
  });
  memory.setPage(slug, { lead: truncate(out.lead, 400), page: out.page });
}

/** The always-loaded index: who is who, what the things are, the story so far. Built without a model. */
export function rebuildCoreIndex(memory) {
  const out = [];
  const people = memory.entities('person').filter((e) => e.lead);
  if (people.length) out.push('## People', ...people.map((e) => `- ${e.name}: ${e.lead}`));
  const things = memory.db.all("SELECT * FROM entities WHERE type != 'person' AND lead IS NOT NULL ORDER BY updated_at DESC LIMIT 40");
  if (things.length) out.push('', '## Games, projects, places, running jokes (get_page has the details)', ...things.map((e) => `- ${e.name} (${e.type}): ${e.lead}`));
  const all = memory.summary('all', 'all');
  if (all) out.push('', '## The story so far', truncate(all.text, 1400));
  // the finer levels only earn their place once they say something the level above does not
  const months = memory.summaries('month', 2);
  if (months.length > 1) out.push('', `## This month (${months[0].period})`, truncate(months[0].text, 900));
  const weeks = memory.summaries('week', 2);
  if (weeks.length > 1) out.push('', `## This week (${weeks[0].period})`, truncate(weeks[0].text, 700));
  const text = truncate(out.join('\n').trim(), 9000);
  memory.setCoreIndex(text);
  return text;
}

/** Week, month and all-time summaries for the period a session falls in. */
export async function rollups({ memory, llm }, ts) {
  const up = async (level, period, title, items, range) => {
    if (!items.length) return;
    const out = await llm.json('consolidator', { system: ROLLUP_SYSTEM, user: `Write the ${title} from these:\n\n${items.join('\n\n')}`, schema: ROLLUP_SCHEMA });
    memory.putSummary({ level, period, startTs: range[0], endTs: range[1], title: out.title, text: out.text });
  };
  const wk = weekKey(ts);
  const mo = monthKey(ts);
  const sessions = memory.db.all("SELECT period, start_ts, end_ts, title, text FROM summaries WHERE level = 'session' ORDER BY start_ts");
  const inWeek = sessions.filter((s) => weekKey(s.start_ts) === wk);
  if (inWeek.length) await up('week', wk, `summary of the week ${wk}`, inWeek.map((s) => `${dateTime(s.start_ts)} "${s.title}": ${s.text}`), [inWeek[0].start_ts, inWeek.at(-1).end_ts]);
  const weeks = memory.db.all("SELECT * FROM summaries WHERE level = 'week' ORDER BY start_ts").filter((w) => monthKey(w.start_ts) === mo || monthKey(w.end_ts) === mo);
  if (weeks.length) await up('month', mo, `summary of the month ${mo}`, weeks.map((w) => `${w.period} "${w.title}": ${w.text}`), [weeks[0].start_ts, weeks.at(-1).end_ts]);
  const months = memory.db.all("SELECT * FROM summaries WHERE level = 'month' ORDER BY start_ts");
  if (months.length) await up('all', 'all', "history of the group from the bot's first call until now", months.slice(-36).map((m) => `${m.period} "${m.title}": ${m.text}`), [months[0].start_ts, months.at(-1).end_ts]);
}

/**
 * Consolidates one ended session. Safe to run again: a session is only marked consolidated at the end.
 * @returns a short report
 */
export async function consolidateSession(ctx, sessionId, { withRollups = true } = {}) {
  const { memory, llm } = ctx;
  const session = memory.session(sessionId);
  if (!session) throw new Error(`no session ${sessionId}`);
  const spoken = memory.db.get("SELECT COUNT(*) n FROM utterances WHERE session_id = ? AND kind IN ('voice','text') AND redacted = 0", sessionId).n;
  if (!spoken) {
    memory.db.run("UPDATE sessions SET status = 'consolidated', title = COALESCE(title, 'Nobody spoke') WHERE id = ?", sessionId);
    return { sessionId, empty: true };
  }
  const report = { sessionId, segments: 0, facts: 0, pages: 0, slang: 0, commitments: 0 };

  report.segments = await segmentAll(ctx, sessionId);
  const segs = memory.db.all('SELECT * FROM segments WHERE session_id = ? ORDER BY start_ts', sessionId);

  // 1. the session's own summary
  const people = JSON.parse(session.people || '[]').map((p) => memory.personName(p) || p);
  const sum = await llm.json('consolidator', { system: SESSION_SYSTEM, user: `Call on ${dateTime(session.started_at)} in "${session.channel_name}". People: ${people.join(', ') || 'unknown'}.\n\n${segs.map((s) => `- ${s.title}: ${s.summary}`).join('\n')}`, schema: SESSION_SCHEMA });
  const text = `${sum.summary}${sum.highlights?.length ? `\nHighlights: ${sum.highlights.join(' | ')}` : ''}`;
  memory.db.run('UPDATE sessions SET title = ?, summary = ? WHERE id = ?', truncate(sum.title, 120), text, sessionId);
  memory.putSummary({ level: 'session', period: sessionId, startTs: session.started_at, endTs: session.ended_at || session.started_at, title: sum.title, text, sources: segs.map((s) => s.id) });

  // 2. facts, promises and slang out of the raw lines
  const bySubject = new Map();
  for (const lines of batches(memory, sessionId)) {
    let out;
    try {
      out = await extract(ctx, session, lines);
    } catch (e) {
      log.warn('extraction failed for one stretch:', llm.explain('consolidator', e));
      continue;
    }
    for (const f of out.facts || []) {
      if (!f.statement?.trim()) continue;
      const slug = resolveSubject(memory, f.subject, f.subject_type);
      if (!bySubject.has(slug)) bySubject.set(slug, []);
      bySubject.get(slug).push(f);
    }
    const open = new Set(memory.openCommitments().map((c) => norm(c.text)));
    for (const c of out.commitments || []) {
      if (!c.text?.trim() || open.has(norm(c.text))) continue;
      const target = c.about ? memory.entity(c.about)?.user_id || null : null;
      memory.addCommitment({ kind: 'promise', text: c.text, target, trigger: c.when_they_join && target ? 'join' : 'none', sessionId });
      report.commitments++;
    }
    // requests about how the bot should talk that it did not record itself at the time
    for (const r of out.style_rules || []) {
      if (r.rule?.trim() && r.rule.length < 240) memory.addStyleRule(r.rule.trim(), r.asked_by || null);
    }
    for (const l of out.lexicon || []) {
      if (!l.term?.trim() || l.term.length > 40) continue;
      memory.upsertLexicon({ term: l.term, lang: l.lang, meaning: l.meaning, tone: l.tone, say: l.say || null, example: l.example, user: l.said_by ? memory.entity(l.said_by)?.user_id : null, ts: session.started_at });
      report.slang++;
    }
  }
  memory.countLexicon(memory.sessionLines(sessionId, { kinds: ['voice', 'text'] }));
  try {
    if (await writePersonaProfile(ctx)) report.persona = true;
  } catch (e) {
    log.warn('could not update the voice profile:', llm.explain('consolidator', e));
  }

  // 3. reconcile with what was already known, then rewrite the pages that changed
  const touched = [];
  await pool([...bySubject.entries()], 3, async ([slug, candidates]) => {
    const added = await reconcile(ctx, slug, candidates, session);
    report.facts += added;
    if (added) touched.push(slug);
  });
  // also pages that are missing or older than their facts (things told with "remember" or corrected by hand)
  const stale = memory.db.all(
    `SELECT e.slug FROM entities e WHERE EXISTS (SELECT 1 FROM facts f WHERE f.subject = e.slug AND f.status = 'current'
       AND (e.lead IS NULL OR f.created_at > COALESCE(e.updated_at, 0)))`,
  );
  for (const r of stale) if (!touched.includes(r.slug)) touched.push(r.slug);
  await pool(touched, 3, async (slug) => {
    try {
      await writePage(ctx, slug);
      report.pages++;
    } catch (e) {
      log.warn(`could not write the page for ${slug}:`, llm.explain('consolidator', e));
    }
  });

  // 4. the levels above, and the index that is always in the prompt
  if (withRollups) {
    try {
      await rollups(ctx, session.started_at);
    } catch (e) {
      log.warn('roll-up summaries failed:', llm.explain('consolidator', e));
    }
    rebuildCoreIndex(memory);
  }
  await memory.embedPending(2000);
  memory.db.run("UPDATE sessions SET status = 'consolidated' WHERE id = ?", sessionId);
  log.info(`session ${sessionId} "${sum.title}": ${report.segments} new segment(s), ${report.facts} fact(s), ${report.pages} page(s), ${report.slang} slang, ${report.commitments} promise(s)`);
  return report;
}

/** Consolidates every ended session that has not been done yet. */
export async function consolidatePending(ctx, { exclude = null } = {}) {
  const reports = [];
  for (const s of ctx.memory.pendingSessions()) {
    if (s.id === exclude || s.status === 'live') continue;
    try {
      reports.push(await consolidateSession(ctx, s.id));
    } catch (e) {
      log.error(`could not consolidate ${s.id}: ${ctx.llm.explain('consolidator', e)}`);
    }
  }
  return reports;
}

/** Sessions still marked live from a run that died: close them at their last line. */
export function closeStaleSessions(memory, liveId = null) {
  for (const s of memory.db.all("SELECT id FROM sessions WHERE status = 'live'")) {
    if (s.id === liveId) continue;
    const last = memory.db.get('SELECT MAX(COALESCE(end_ts, ts)) t FROM utterances WHERE session_id = ?', s.id)?.t;
    memory.endSession(s.id, last || Date.now());
  }
}
