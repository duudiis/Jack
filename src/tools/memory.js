// Memory tools: search, pages, transcripts, timelines, remembering, forgetting, correcting.

import { cfg } from '../config.js';
import { deepRecall } from '../memory/recall.js';
import { runScript } from '../scripts/run.js';
import { dateTime, dayStamp, truncate } from '../util.js';
import { A, B, E, findUser, input, N, S } from './registry.js';

const DAY = 86400000;

function dayRange(date) {
  const m = String(date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const start = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  return [start, start + DAY - 1];
}

/** A start and an end from what the model gives: a day, a range of days, times, or "the last N days". */
function span({ date, until_date, from_time, to_time, days_back }) {
  if (days_back) return { since: Date.now() - days_back * DAY };
  if (!date) return until_date && dayRange(until_date) ? { until: dayRange(until_date)[1] } : {};
  const first = dayRange(date);
  const last = until_date ? dayRange(until_date) : first;
  if (!first || !last) return { error: 'Write dates as YYYY-MM-DD.' };
  const at = (t, base, fallback) => {
    const m = String(t || '').match(/^(\d{1,2})[:h](\d{2})$/);
    return m ? base + (Number(m[1]) * 60 + Number(m[2])) * 60000 : fallback;
  };
  const since = at(from_time, first[0], first[0]);
  let until = at(to_time, last[0], last[1]);
  if (until < since && !until_date) until += DAY; // "from 22:00 to 01:00" runs past midnight
  return { since, until };
}

/** The read-only tools, also handed to the recall agent. */
export function recallTools(app) {
  const { memory } = app;
  const speakerOf = (ref) => (ref ? memory.entity(ref)?.user_id : undefined);
  const unknown = (ref) => `I do not know who "${ref}" is. People: ${memory.people().slice(0, 25).map((p) => p.name).join(', ')}.`;
  /** A call by its id, "current" or "last" (the one before this), or null. */
  const callOf = (ref, ctx) => {
    const s = String(ref || '').trim();
    if (/^(current|this|now)$/i.test(s)) return ctx?.session?.id ? memory.session(ctx.session.id) : null;
    if (/^(last|previous)$/i.test(s)) return memory.listSessions(2).find((x) => x.id !== ctx?.session?.id) || null;
    return memory.session(s);
  };
  const callTitle = (s) => (s ? `call ${s.id}${s.title ? ` "${s.title}"` : ''}` : 'text chat');
  return [
    {
      name: 'search_transcripts',
      narrate: true,
      maxChars: 16000,
      description:
        'Search only the transcripts: the actual words people said in calls and wrote in chat, not your notes about them. Finds by meaning and by words (other forms and misheard spellings too), and gives back stretches of talk with the lines around each match (">" marks the lines that match), so you can often quote straight from it. Put words in "quotes" to require them exactly. Narrow by who spoke, by day, or to one call; sort by newest or oldest for "a última vez que..." and "quando foi a primeira vez que...". For every mention of a word use find_mentions; to count, run_script.',
      schema: input(
        {
          query: S('what was said: words, "an exact phrase", or what it was about'),
          speaker: S('only talk where this person says it (name or id)'),
          date: S('a day, YYYY-MM-DD (with until_date: the first day)'),
          until_date: S('the last day, YYYY-MM-DD'),
          days_back: N('instead of dates: the last N days'),
          session_id: S('only this call: an id, "current" or "last"'),
          sort: E(['best', 'newest', 'oldest'], 'order, default best'),
          context: N('lines to show before and after each match, default 2, at most 8'),
          limit: N('how many stretches, default 8, at most 20'),
          page: N('page number, for more results'),
        },
        ['query'],
      ),
      run: async ({ query, speaker, date, until_date, days_back, session_id, sort, context, limit, page }, ctx) => {
        const who = speakerOf(speaker);
        if (speaker && !who) return unknown(speaker);
        const when = span({ date, until_date, days_back });
        if (when.error) return when.error;
        const call = session_id ? callOf(session_id, ctx) : null;
        if (session_id && !call) return `There is no call "${session_id}". list_sessions shows them.`;
        const n = Math.max(1, Math.min(20, Math.round(limit || 8)));
        const at = Math.max(1, Math.round(page || 1));
        const res = await memory.searchTranscripts({ query, speaker: who, ...when, sessionId: call?.id, sort: sort || 'best', limit: n, offset: (at - 1) * n, context: context == null ? 2 : Math.max(0, Math.min(8, Math.round(context))) });
        const heard = [...res.near].map(([w, l]) => `"${w}" was never said; also looked for ${l.map((x) => `"${x}"`).join(', ')}`).join('; ');
        if (!res.passages.length) return `Nothing like that in the transcripts${speaker || date || days_back || session_id ? ' with those limits' : ''}.${heard ? ` (${heard}.)` : ''} Try other words, or the other language.`;
        const out = [];
        let size = 0;
        for (const p of res.passages) {
          const s = p.session ? memory.session(p.session) : null;
          const block = `[${dayStamp(p.ts)}, ${callTitle(s)}]\n${p.lines.map((l) => `${p.hits.has(l.id) ? '>' : ' '} ${memory.formatLine(l, { id: true })}`).join('\n')}`;
          if (size + block.length > 15000 && out.length) break;
          out.push(block);
          size += block.length;
        }
        const left = res.more + res.passages.length - out.length;
        return `${heard ? `(${heard}.)\n` : ''}${out.join('\n\n')}${left ? `\n\n(${left} more: ${out.length < res.passages.length ? 'use a lower limit or less context' : `page ${at + 1}`}.)` : ''}`;
      },
    },
    {
      name: 'search_memory',
      narrate: true,
      description: 'Search everything you remember: past conversations, facts, pages about people and topics, summaries, and the links people posted or you read (by what the page is about). Returns short hits; open the talk around one with read_transcript. When only the actual words matter, use search_transcripts.',
      schema: input({ query: S('what you are looking for, in natural language or keywords'), speaker: S('only conversations this person took part in, and lines they said (name or id)'), days_back: N('only the last N days'), date: S('from this day on, YYYY-MM-DD'), until_date: S('up to this day, YYYY-MM-DD'), kinds: A({ type: 'string', enum: ['segment', 'fact', 'page', 'summary', 'line', 'link'] }, 'limit to these kinds of memory ("link": links people posted and pages you read)'), limit: N('how many, default 10, at most 30') }, ['query']),
      run: async ({ query, speaker, days_back, date, until_date, kinds, limit }) => {
        const who = speakerOf(speaker);
        if (speaker && !who) return unknown(speaker);
        const when = days_back ? span({ days_back }) : { since: date ? dayRange(date)?.[0] : undefined, until: until_date ? dayRange(until_date)?.[1] : undefined };
        const n = Math.max(1, Math.min(30, Math.round(limit || 10)));
        const hits = await memory.search(query, { limit: n, kinds: kinds?.length ? kinds : null, ...when, speaker: who, talk: true });
        return hits.length ? truncate(hits.map((h) => `- ${memory.formatHit(h, n > 12 ? 280 : 500)}`).join('\n'), 6900) : 'Nothing found.';
      },
    },
    {
      name: 'read_transcript',
      narrate: true,
      maxChars: 22000,
      description:
        'Read the transcript itself: a whole call ("current", "last", or its id), a day or part of one, or the talk around, after or before a line from a search. When it does not all fit, it says how to go on, so a long call can be read from start to end. Can keep to what one person said.',
      schema: input({
        session_id: S('a call: its id (from list_sessions or a search), "current" or "last"'),
        date: S('a day, YYYY-MM-DD'),
        from_time: S('HH:MM, with date'),
        to_time: S('HH:MM, with date (past midnight is fine)'),
        around_line: N('a line number: the talk on both sides of it'),
        after_line: N('carry on from this line'),
        before_line: N('what came just before this line'),
        speaker: S('only what this person said (name or id)'),
        limit: N('max lines, default 120, up to 500'),
      }),
      run: async ({ around_line, after_line, before_line, session_id, date, from_time, to_time, speaker, limit }, ctx) => {
        const max = Math.max(5, Math.min(500, Math.round(limit || 120)));
        const who = speakerOf(speaker);
        if (speaker && !who) return unknown(speaker);
        const call = session_id ? callOf(session_id, ctx) : null;
        if (session_id && !call) return `There is no call "${session_id}". list_sessions shows them.`;
        const when = date ? span({ date, from_time, to_time }) : {};
        if (when.error) return when.error;
        const line = around_line || after_line || before_line;
        if (!call && !date && !line) return 'Give session_id ("current", "last" or an id), a date as YYYY-MM-DD, or a line number.';
        const where = { sessionId: call?.id, fromTs: when.since, toTs: when.until, speaker: who, kinds: ['voice', 'text', 'bot', 'event'] };
        const rows = memory.readTranscript({ ...where, aroundId: around_line, afterId: around_line ? undefined : after_line, beforeId: around_line || after_line ? undefined : before_line, limit: max });
        if (!rows.length) return line && !memory.utterance(line) ? `There is no line #${line}.` : 'No lines there.';
        const out = [];
        let size = 0;
        let last = null; // the call and day already written as a heading
        // reading backwards keeps the end when it does not fit; every other way keeps the start
        const back = Boolean(before_line && !around_line && !after_line);
        const kept = [];
        for (const u of back ? [...rows].reverse() : rows) {
          size += u.text.length + String(u.name || '').length + 26;
          if (size > 20000) break;
          kept.push(u);
        }
        if (back) kept.reverse();
        for (const u of kept) {
          const head = `${u.session_id || ''}|${dayStamp(u.ts)}`;
          if (head !== last) {
            const s = u.session_id ? memory.session(u.session_id) : null;
            if (last?.split('|')[0] !== (u.session_id || '') || !last) out.push(`== ${callTitle(s)}, ${dayStamp(u.ts)}${s ? `, ${dateTime(s.started_at).slice(-5)} to ${s.ended_at ? dateTime(s.ended_at).slice(-5) : 'now'}` : ''} ==`);
            else out.push(`== ${dayStamp(u.ts)} ==`);
            last = head;
          }
          out.push(memory.formatLine(u, { id: true }));
        }
        const first = kept[0].id;
        const end = kept.at(-1).id;
        const same = [call ? `session_id "${call.id}"` : null, date ? `date "${date}"${from_time ? `, from_time "${from_time}"` : ''}${to_time ? `, to_time "${to_time}"` : ''}` : null, speaker ? `speaker "${speaker}"` : null].filter(Boolean).join(', ');
        const further = (dir, id) => memory.readTranscript({ ...where, [dir]: id, limit: 1 }).length > 0;
        const notes = [];
        if (further('afterId', end)) notes.push(`More after this: after_line ${end}${same ? ` with ${same}` : ''}.`);
        else notes.push('That is the end of it.');
        if ((line || !date) && further('beforeId', first)) notes.push(`More before it: before_line ${first}${same ? ` with ${same}` : ''}.`);
        return `${out.join('\n')}\n(${kept.length} lines. ${notes.join(' ')})`;
      },
    },
    {
      name: 'get_page',
      narrate: true,
      description: 'Everything you know about a person, game, project, place or running joke: their page plus the current facts.',
      schema: input({ name: S('name, nickname or id') }, ['name']),
      run: async ({ name }) => {
        const e = memory.entity(name);
        if (!e) return `No page for "${name}". Known: ${memory.entities().slice(0, 40).map((x) => x.name).join(', ') || 'nothing yet'}`;
        const facts = memory.facts(e.slug, { limit: 40 });
        return [`# ${e.name} (${e.type})`, e.lead || '', e.page || '(no page written yet)', facts.length ? `\nFacts:\n${facts.map((f) => `- ${f.statement} (${dayStamp(f.said_at)}, fact ${f.id})`).join('\n')}` : ''].filter(Boolean).join('\n');
      },
    },
    {
      name: 'find_mentions',
      narrate: true,
      maxChars: 22000,
      description:
        'Every line that mentions a person or a word in a stretch of time, in order, with who said it and when: for "o que falaram de mim hoje?", "quem falou do Rafa?". To count or rank, use run_script. It goes through all the lines (search_memory only returns the best few matches). The person\'s known names are looked for automatically; add in "also" every other way they are called or that speech recognition may write it (nicknames, short forms: "Paulão", "Paulao", "Paulo"). Without a time it covers today.',
      schema: input(
        {
          of: S('the person (name or id) or the word'),
          also: A({ type: 'string' }, 'other spellings and nicknames to look for too'),
          date: S('a day, YYYY-MM-DD; default today'),
          from_time: S('HH:MM, only lines from this time on'),
          to_time: S('HH:MM, only lines up to this time (for "before they joined")'),
          days_back: N('instead of one day: the last N days'),
          said_by: S('only lines by this person'),
          skip_own: B('leave out the lines the person said themselves, default true'),
        },
        ['of'],
      ),
      run: async ({ of, also, date, from_time, to_time, days_back, said_by, skip_own }, ctx) => {
        const now = new Date();
        const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
        const range = dayRange(date || today);
        if (!range) return 'Write the date as YYYY-MM-DD.';
        const at = (t, fallback) => {
          const m = String(t || '').match(/^(\d{1,2})[:h](\d{2})$/);
          return m ? range[0] + (Number(m[1]) * 60 + Number(m[2])) * 60000 : fallback;
        };
        // a call that runs past midnight still counts as "today": go back to the start of the session he is in
        const sessionStart = !date && !days_back && !from_time && ctx.session?.id ? memory.session(ctx.session.id)?.started_at : null;
        const since = days_back ? Date.now() - days_back * DAY : Math.min(at(from_time, range[0]), sessionStart ?? Infinity);
        const until = days_back ? Date.now() : at(to_time, range[1]);
        const person = memory.entity(of);
        const terms = [...new Set([of, ...memory.namesOf(of), ...(also || [])].map((t) => String(t).trim()).filter(Boolean))];
        const speaker = said_by ? memory.entity(said_by)?.user_id : undefined;
        let rows = memory.mentionsOf(terms, { since, until, speaker });
        if (skip_own !== false && person?.user_id) rows = rows.filter((u) => u.user_id !== person.user_id);
        if (!rows.length) return `Nobody mentioned ${terms.map((t) => `"${t}"`).join(' / ')} in that time. If they go by another name, or speech recognition writes it differently, add it in "also".`;
        const lines = [];
        let size = 0;
        for (const u of rows) {
          const line = `[${dateTime(u.ts)}] ${u.kind === 'bot' ? 'you' : u.name || '?'}${u.kind === 'text' ? ` (text, #${u.channel_name})` : ''}: ${truncate(u.text, 400)} (line #${u.id})`;
          if (size + line.length > 20000) break;
          lines.push(line);
          size += line.length + 1;
        }
        const by = {};
        for (const u of rows) by[u.kind === 'bot' ? 'you' : u.name || '?'] = (by[u.kind === 'bot' ? 'you' : u.name || '?'] || 0) + 1;
        const who = Object.entries(by).sort((x, y) => y[1] - x[1]).map(([n, c]) => `${n} ${c}`).join(', ');
        const more = lines.length < rows.length ? `\n(${rows.length - lines.length} more after these: narrow the time with from_time "${dateTime(rows[lines.length].ts).slice(-5)}".)` : '';
        return `${rows.length} line${rows.length > 1 ? 's' : ''} mention ${terms.map((t) => `"${t}"`).join(' / ')} (${who}). read_transcript around_line shows the talk around one.\n${lines.join('\n')}${more}`;
      },
    },
    {
      name: 'run_script',
      narrate: true,
      maxChars: 9000,
      description: [
        'Write and run a little JavaScript over everything you remember, for anything to count, rank, compare, average or work out: "qual palavra eu mais falo?", "quem mais xinga, proporcionalmente?", "que horas a gente mais entra na call?", a trend over the weeks, or plain maths. One script goes through every line at once: use it instead of many searches.',
        'Ready as globals:',
        '- lines: every line people said. {id, date "YYYY-MM-DD", time "HH:MM", hour, weekday (0 Sunday), ts (ms), who, kind "voice"|"text", text, seconds (how long they spoke), call, channel, with [names in the call then]}. mine: the same for your own lines. Sounds that were probably not words are left out.',
        '- calls {id, date, time, hour, weekday, minutes, title, summary, people [names]}; topics (stretches of a call) {call, date, time, minutes, title, summary, tags}; events {text, who, date, time, with}: "X joined the call", "X left the call", "X started playing Y"; facts {about, text, category, date}; people {name, aliases, first_seen, last_seen}; now {date, time, hour, weekday, ts}.',
        '- person("nickname") gives the name used in who, with and people. words(text) gives lowercase words, accents kept. has(text, "a", "b") and times(text, "a", "b"): whether, and how often, any of those words or phrases occurs, whole words, accents ignored. COMMON: a Set of filler words (articles, pronouns...) to leave out of "most said words".',
        '- count(list, fieldOrFunction) gives [[key, n], ...], most first (a function may return several keys); group(list, fieldOrFunction) gives {key: [items]}; sum, mean, median, stdev(list, fieldOrFunction); round(n, digits); linreg(xs, ys) gives {slope, intercept, r2}.',
        'print(...) what you need, or end with an expression. Print the result, not the raw lines. No files, internet, imports or await. It stops after 12 seconds.',
        'When comparing people use a rate (per 100 lines, per 1000 words), because some are in far more calls than others, and leave out those with too few lines to mean anything.',
        'Example: const by = group(lines, "who"); for (const [w, l] of Object.entries(by)) if (l.length > 300) print(w, l.length, round(100 * l.filter(x => has(x.text, "porra")).length / l.length, 2));',
      ].join('\n'),
      schema: input({ code: S('the script') }, ['code']),
      run: async ({ code }) => {
        const res = await runScript({ dbFile: memory.db.file, code, botName: cfg.name });
        if (!res.ok) throw new Error(`the script ${/^took|^the script/.test(res.error) ? res.error.replace(/^the script /, '') : `stopped with ${res.error}`}. Fix it and run it again.${res.output ? `\nPrinted before that:\n${truncate(res.output, 2000)}` : ''}`);
        return res.output || 'The script ran but printed nothing. Use print(...) or end with an expression.';
      },
    },
    {
      name: 'timeline',
      narrate: true,
      description: 'How things about a person or topic changed over time, including facts that are no longer true.',
      schema: input({ subject: S('name, nickname or id') }, ['subject']),
      run: async ({ subject }) => {
        const e = memory.entity(subject);
        if (!e) return `I have nothing filed under "${subject}".`;
        const rows = memory.factHistory(e.slug).filter((f) => f.status !== 'retracted');
        return rows.length ? rows.map((f) => `${dayStamp(f.said_at)}: ${f.statement}${f.status === 'superseded' ? ' (no longer true)' : ''}`).join('\n') : `No dated facts about ${e.name} yet.`;
      },
    },
    {
      name: 'list_sessions',
      narrate: true,
      description:
        'Past calls, newest first: when, who was there, title and summary. Narrow by who was in them, by day, or by what they were about. With session_id ("last", "current" or an id): the outline of that one call, topic by topic, each with its time and first line, to know where to start reading with read_transcript.',
      schema: input({
        session_id: S('one call, for its outline'),
        person: S('only calls this person was in'),
        about: S('only calls where this came up'),
        date: S('from this day on, YYYY-MM-DD'),
        until_date: S('up to this day, YYYY-MM-DD'),
        limit: N('how many, default 10, at most 40'),
        page: N('page number'),
      }),
      run: async ({ session_id, person, about, date, until_date, limit, page }, ctx) => {
        if (session_id) {
          const s = callOf(session_id, ctx);
          if (!s) return `There is no call "${session_id}".`;
          const parts = memory.outline(s.id);
          const full = memory.listSessions(1, { since: s.started_at, until: s.started_at }).find((x) => x.id === s.id);
          return truncate(`${callTitle(s)}: ${dateTime(s.started_at)} to ${s.ended_at ? dateTime(s.ended_at).slice(-5) : 'now'}, with ${full?.people.join(', ') || '?'}\n${s.summary || ''}\n${parts.map((p) => `- ${dateTime(p.start_ts).slice(-5)} (line #${p.first_utt}) ${p.title}: ${truncate(p.summary, parts.length > 25 ? 90 : 200)}`).join('\n') || 'No topics filed yet.'}`, 6900);
        }
        const who = speakerOf(person);
        if (person && !who) return unknown(person);
        const n = Math.max(1, Math.min(40, Math.round(limit || 10)));
        const at = Math.max(1, Math.round(page || 1));
        const rows = memory.listSessions(n + 1, { person: who, about, since: date ? dayRange(date)?.[0] : undefined, until: until_date ? dayRange(until_date)?.[1] : undefined, offset: (at - 1) * n });
        if (!rows.length) return person || about || date || until_date || at > 1 ? 'No calls like that.' : 'No calls recorded yet.';
        const list = rows.slice(0, n).map((s) => `${s.id} | ${dateTime(s.started_at)}${s.ended_at ? ` (${Math.round((s.ended_at - s.started_at) / 60000)} min)` : ''} | ${s.people.join(', ') || '?'} | ${s.title || (s.status === 'live' ? 'happening now' : 'not summarised yet')}${s.summary ? `: ${truncate(s.summary, 220)}` : ''}`);
        return truncate(`${list.join('\n')}${rows.length > n ? `\n(More: page ${at + 1}.)` : ''}`, 6900);
      },
    },
  ];
}

export function memoryTools(app) {
  const { memory } = app;
  return [
    ...recallTools(app),
    {
      name: 'deep_recall',
      narrate: true,
      description: 'For hard questions about the past that need digging ("what did we decide about the August trip?", "when did Rafa first mention the new job?"). A separate researcher goes through your whole memory in many steps, reading the transcripts themselves, and returns an answer with quotes, dates and line numbers. Slower than search_transcripts and search_memory; use those first for simple lookups.',
      schema: input({ question: S('the question, with any names and rough dates you have') }, ['question']),
      run: async ({ question }, ctx) => deepRecall(app, question, ctx),
    },
    {
      name: 'remember',
      description: 'Keep a fact for good. Use it on your own, without being asked, whenever you learn something you would want next time (a birthday, a date, a plan, a preference, a name, a decision, what someone looks like in a picture), and whenever someone says "remember that". Write it as a full sentence that will make sense later, with names and the date when timing matters.',
      schema: input({ text: S('the fact, as a standalone sentence'), about: S('who or what it is about (name); omit for the group in general') }, ['text']),
      run: async ({ text, about }, ctx) => {
        const slug = about ? memory.entity(about)?.slug || memory.upsertEntity({ type: 'topic', name: about }) : memory.upsertEntity({ type: 'group', name: 'The group' });
        const id = memory.addFact({ subject: slug, statement: text, category: 'told', sessionId: ctx.session?.id || null, confidence: 0.95, origin: 'manual', present: ctx.session?.people().map((p) => p.id) });
        await memory.embedPending(8);
        return `Remembered (fact ${id}).`;
      },
    },
    {
      name: 'correct_fact',
      description: 'Fix something you had wrong. The old fact is kept in history as no longer true and replaced by the correct one.',
      schema: input({ about: S('who or what it is about'), wrong: S('the thing that is wrong, roughly as you had it'), right: S('the correct fact, as a standalone sentence') }, ['about', 'right']),
      run: async ({ about, wrong, right }, ctx) => {
        const slug = memory.entity(about)?.slug || memory.upsertEntity({ type: 'topic', name: about });
        const current = memory.facts(slug);
        const words = new Set(String(wrong || right).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []);
        let best = null;
        for (const f of current) {
          const hit = (f.statement.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []).filter((w) => words.has(w)).length;
          if (hit >= 2 && (!best || hit > best.hit)) best = { f, hit };
        }
        const id = memory.addFact({ subject: slug, statement: right, category: 'corrected', sessionId: ctx.session?.id || null, confidence: 0.98, origin: 'manual' });
        if (best) memory.supersedeFact(best.f.id, id);
        await memory.embedPending(8);
        return best ? `Corrected: "${best.f.statement}" is now marked no longer true, replaced by "${right}".` : `Noted "${right}". I did not find an older fact to replace.`;
      },
    },
    {
      name: 'forget',
      description: 'Forget something on request. People can ask you to forget what they themselves said; forgetting what others said needs the owner. Removes matching facts and hides the matching lines from all future recall.',
      schema: input({ what: S('what to forget, in a few words'), minutes_back: N('only look at the last N minutes (default: everything)') }, ['what']),
      run: async ({ what, minutes_back }, ctx) => {
        if (!ctx.requester) return 'Nobody asked for this.';
        const owner = ctx.requester === ctx.ownerId;
        const since = minutes_back ? Date.now() - minutes_back * 60000 : undefined;
        const lines = memory.searchUtterances(what, { since, limit: 25, speaker: owner ? undefined : ctx.requester });
        const ids = new Set(lines.map((l) => l.id));
        memory.redactUtterances([...ids]);
        let facts = 0;
        const mine = memory.entity(ctx.requester)?.slug;
        for (const h of await memory.search(what, { kinds: ['fact'], limit: 12, raw: false })) {
          const f = memory.db.get('SELECT * FROM facts WHERE id = ?', Number(h.ref));
          if (!f || f.status !== 'current') continue;
          const fromThoseLines = JSON.parse(f.sources || '[]').some((s) => ids.has(s));
          if (owner || f.subject === mine || fromThoseLines) (memory.retractFact(f.id), facts++);
        }
        if (ids.size) await memory.embedPending(32);
        if (!ids.size && !facts) return owner ? 'I found nothing matching that.' : 'I found nothing you said that matches. Only the owner can make me forget what other people said.';
        return `Forgotten: ${ids.size} line(s) hidden from recall, ${facts} fact(s) removed.`;
      },
    },
    {
      name: 'note_commitment',
      description: 'Keep track of a promise, a debt, or something to tell someone later ("remind Pedro when he joins", "Rafa owes Lucas 20").',
      schema: input({ text: S('what it is, as a full sentence'), for_user: S('who it concerns (name or id)'), when_they_join: B('bring it up the next time that person joins a call') }, ['text']),
      run: async ({ text, for_user, when_they_join }, ctx) => {
        const target = for_user ? await findUser(app, for_user, ctx) : null;
        if (when_they_join && !target) return `I do not know who "${for_user}" is.`;
        const id = memory.addCommitment({ kind: 'manual', text, owner: ctx.requester, target, trigger: when_they_join ? 'join' : 'none', sessionId: ctx.session?.id || null });
        return `Noted (${id})${when_they_join ? `; I will bring it up when ${memory.personName(target)} joins` : ''}.`;
      },
    },
    {
      name: 'list_commitments',
      description: 'Open promises, debts and things to pass on.',
      schema: input({}),
      run: async () => {
        const rows = memory.openCommitments();
        return rows.length ? rows.map((c) => `${c.id}: ${c.text}${c.target ? ` (for ${memory.personName(c.target) || c.target}${c.trigger === 'join' ? ', when they join' : ''})` : ''}`).join('\n') : 'Nothing open.';
      },
    },
    {
      name: 'close_commitment',
      description: 'Mark a promise or debt as settled.',
      schema: input({ id: N('id from list_commitments') }, ['id']),
      run: async ({ id }) => {
        memory.closeCommitment(id);
        return 'Settled.';
      },
    },
  ];
}
