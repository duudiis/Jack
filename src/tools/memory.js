// Memory tools: search, pages, transcripts, timelines, remembering, forgetting, correcting.

import { cfg } from '../config.js';
import { deepRecall } from '../memory/recall.js';
import { runScript } from '../scripts/run.js';
import { dateTime, dayStamp, truncate } from '../util.js';
import { A, B, findUser, input, N, S } from './registry.js';

const DAY = 86400000;

function dayRange(date) {
  const m = String(date || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const start = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
  return [start, start + DAY - 1];
}

/** The read-only tools, also handed to the recall agent. */
export function recallTools(app) {
  const { memory } = app;
  return [
    {
      name: 'search_memory',
      narrate: true,
      description: 'Search everything you remember: past conversations (by meaning and by exact words), facts, pages about people and topics, summaries, and the links people posted or you read (by what the page is about). Returns short hits; open the surrounding talk with read_transcript.',
      schema: input({ query: S('what you are looking for, in natural language or keywords'), speaker: S('only things said by this person (name or id)'), days_back: N('only the last N days'), kinds: A({ type: 'string', enum: ['segment', 'fact', 'page', 'summary', 'line', 'link'] }, 'limit to these kinds of memory ("link": links people posted and pages you read)') }, ['query']),
      run: async ({ query, speaker, days_back, kinds }) => {
        const hits = await memory.search(query, { limit: 10, kinds: kinds?.length ? kinds : null, since: days_back ? Date.now() - days_back * DAY : undefined, speaker: speaker ? memory.entity(speaker)?.user_id : undefined });
        return hits.length ? hits.map((h) => `- ${memory.formatHit(h, 500)}`).join('\n') : 'Nothing found.';
      },
    },
    {
      name: 'read_transcript',
      narrate: true,
      maxChars: 22000,
      description: 'Read the raw transcript: around a specific line (from a search hit), or a whole session, or a day and time range. Lines are numbered so you can ask for more around one.',
      schema: input({ around_line: N('a line number from a search hit'), session_id: S('a session id from list_sessions or a search hit'), date: S('a day, YYYY-MM-DD'), from_time: S('HH:MM, with date'), to_time: S('HH:MM, with date'), limit: N('max lines, default 60, up to 400 for reading a long stretch') }),
      run: async ({ around_line, session_id, date, from_time, to_time, limit }) => {
        const max = Math.max(10, Math.min(400, limit || 60));
        let rows;
        if (around_line) rows = memory.readTranscript({ aroundId: around_line, limit: max });
        else if (session_id) rows = memory.readTranscript({ sessionId: session_id, limit: max });
        else {
          const range = dayRange(date);
          if (!range) return 'Give around_line, session_id, or a date as YYYY-MM-DD.';
          const at = (t, fallback) => {
            const m = String(t || '').match(/^(\d{1,2}):(\d{2})$/);
            return m ? range[0] + (Number(m[1]) * 60 + Number(m[2])) * 60000 : fallback;
          };
          rows = memory.readTranscript({ fromTs: at(from_time, range[0]), toTs: at(to_time, range[1]), limit: max });
        }
        rows = rows.filter((u) => u.kind !== 'note' && u.kind !== 'tool');
        return rows.length ? rows.map((u) => memory.formatLine(u, { date: true, id: true })).join('\n') : 'No lines there.';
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
      description: 'Past calls, newest first: when, who was there, title and summary.',
      schema: input({ limit: N('how many, default 10') }),
      run: async ({ limit }) => {
        const rows = memory.listSessions(Math.max(1, Math.min(40, limit || 10)));
        return rows.length ? rows.map((s) => `${s.id} | ${dateTime(s.started_at)} | ${s.people.join(', ') || '?'} | ${s.title || (s.status === 'live' ? 'happening now' : 'not summarised yet')}${s.summary ? `: ${truncate(s.summary, 220)}` : ''}`).join('\n') : 'No calls recorded yet.';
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
      description: 'For hard questions about the past that need digging ("what did we decide about the August trip?", "when did Rafa first mention the new job?"). A separate researcher searches your whole memory in several steps and returns an answer with where it came from. Slower than search_memory; use that first for simple lookups.',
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
