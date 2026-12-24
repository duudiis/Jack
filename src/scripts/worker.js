// The worker thread behind run.js: copies the records out of the database, then runs the script on
// them inside the sandbox.

import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import variant from '@jitl/quickjs-wasmfile-release-sync';
import { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline } from 'quickjs-emscripten-core';
import { PRELUDE } from './prelude.js';

const MAX_OUTPUT = 60000;
const pj = (s, fallback) => {
  try {
    return JSON.parse(s) ?? fallback;
  } catch {
    return fallback;
  }
};
const two = (n) => String(n).padStart(2, '0');
// days and hours in this PC's time: the sandbox has no time zone of its own
const when = (ts) => {
  const d = new Date(ts);
  return { ts, date: `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`, time: `${two(d.getHours())}:${two(d.getMinutes())}`, hour: d.getHours(), weekday: d.getDay() };
};
const minutes = (a, b) => (a && b ? Math.round((b - a) / 6000) / 10 : null);

/** A sound that came out as words nobody said would spoil every count. Older lines have no mark, only how sure it was. */
function phantom(u) {
  if (u.kind !== 'voice') return false;
  const m = pj(u.meta, {});
  return Boolean(m.unsure) || (m.sure < -0.8 && m.voicedMs < 900) || /^(\W*tchau\W*){2,}$/i.test(u.text);
}

/** Only what the script mentions is loaded. Forgotten lines and private messages are never handed over. */
function records(db, code, botName) {
  const uses = (name) => new RegExp(`\\b${name}\\b`).test(code);
  const names = new Map(db.prepare('SELECT user_id, name FROM people').all().map((p) => [p.user_id, p.name]));
  const nameOf = (id, fallback) => names.get(id) || fallback || '?';
  const spoken = (kinds) =>
    db
      .prepare(`SELECT id, ts, end_ts, kind, user_id, name, text, session_id, channel_name, present, meta FROM utterances
        WHERE redacted = 0 AND kind IN (${kinds.map(() => '?').join(',')}) AND (guild_id IS NOT NULL OR kind = 'voice') AND lower(coalesce(channel_name, '')) != 'dm' ORDER BY ts, id`)
      .all(...kinds)
      .filter((u) => !phantom(u))
      .map((u) => ({
        id: u.id, ...when(u.ts), who: u.kind === 'bot' ? botName : u.user_id ? nameOf(u.user_id, u.name) : u.name || null, kind: u.kind, text: u.text,
        seconds: u.end_ts > u.ts ? Math.round((u.end_ts - u.ts) / 100) / 10 : 0, call: u.session_id, channel: u.channel_name,
        with: pj(u.present, []).map((id) => nameOf(id)),
      }));
  const data = { now: when(Date.now()), alias: {}, botName };
  const people = db.prepare('SELECT user_id, name, names, first_seen, last_seen FROM people WHERE is_bot = 0').all();
  const pages = db.prepare('SELECT slug, name, aliases, user_id, type FROM entities').all();
  data.people = people.map((p) => {
    const page = pages.find((e) => e.user_id === p.user_id);
    const aliases = [...new Set([...pj(p.names, []), ...(page ? [page.name, ...pj(page.aliases, [])] : [])])].filter((n) => n && n !== p.name);
    for (const n of aliases) data.alias[n] ??= p.name;
    return { name: p.name, aliases, first_seen: p.first_seen ? when(p.first_seen).date : null, last_seen: p.last_seen ? when(p.last_seen).date : null };
  });
  for (const p of people) data.alias[p.name] = p.name; // their own name wins over someone else's nickname
  if (uses('lines')) data.lines = spoken(['voice', 'text']);
  if (uses('mine')) data.mine = spoken(['bot']);
  if (uses('events')) data.events = spoken(['event']);
  if (uses('calls')) {
    data.calls = db.prepare('SELECT id, channel_name, started_at, ended_at, title, summary, people FROM sessions ORDER BY started_at').all()
      .map((s) => ({ id: s.id, ...when(s.started_at), minutes: minutes(s.started_at, s.ended_at), channel: s.channel_name, title: s.title, summary: s.summary, people: pj(s.people, []).map((id) => nameOf(id, id)) }));
  }
  if (uses('topics')) {
    data.topics = db.prepare('SELECT session_id, start_ts, end_ts, title, summary, topics FROM segments ORDER BY start_ts').all()
      .map((s) => ({ call: s.session_id, ...when(s.start_ts), minutes: minutes(s.start_ts, s.end_ts), title: s.title, summary: s.summary, tags: pj(s.topics, []) }));
  }
  if (uses('facts')) {
    const about = new Map(pages.map((e) => [e.slug, e.user_id ? nameOf(e.user_id, e.name) : e.name]));
    data.facts = db.prepare("SELECT subject, statement, category, said_at FROM facts WHERE status = 'current' ORDER BY said_at").all()
      .map((f) => ({ about: about.get(f.subject) || f.subject, text: f.statement, category: f.category, ...when(f.said_at || 0) }));
  }
  return data;
}

async function main({ dbFile, code, botName, timeoutMs }) {
  const db = new DatabaseSync(dbFile, { readOnly: true });
  const data = records(db, code, botName);
  db.close();

  const quickjs = await newQuickJSWASMModuleFromVariant(variant);
  const runtime = quickjs.newRuntime();
  runtime.setMemoryLimit(768 * 1024 * 1024);
  runtime.setMaxStackSize(1024 * 1024);
  const vm = runtime.newContext();
  const run = (source, file) => {
    const res = vm.evalCode(source, file);
    if (!res.error) return { value: vm.dump(res.value) };
    const e = vm.dump(res.error);
    const at = String(e?.stack || '').match(/script\.js:(\d+)/)?.[1];
    return { error: e?.name ? `${e.name}: ${e.message}${at ? ` (line ${at})` : ''}` : String(e), syntax: e?.name === 'SyntaxError' };
  };
  vm.setProp(vm.global, '__data', vm.newString(JSON.stringify(data)));
  const ready = run(PRELUDE, 'prelude.js');
  if (ready.error) throw new Error(ready.error);

  runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + timeoutMs));
  // the last expression counts as the answer; a script with a "return" (or with a name of its own that
  // is already one of the helpers) is run as the body of a function instead
  let res = run(code, 'script.js');
  if (res.syntax) res = run(`(function () {${code}\n})()`, 'script.js');
  runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + 2000));
  const printed = run('__out.join("\\n")', 'out.js').value || '';
  const value = res.value === undefined || typeof res.value === 'function' ? '' : typeof res.value === 'string' ? res.value : JSON.stringify(res.value);
  const output = (printed || value).slice(0, MAX_OUTPUT);
  const error = res.error && /interrupted/.test(res.error) ? `took over ${Math.round(timeoutMs / 1000)} seconds and was stopped` : res.error;
  parentPort.postMessage(error ? { ok: false, error, output } : { ok: true, output });
}

main(workerData).catch((e) => parentPort.postMessage({ ok: false, error: e.message, output: '' }));
