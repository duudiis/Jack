import fs from 'node:fs';
import path from 'node:path';
import { DATA } from './config.js';

const LOG_FILE = path.join(DATA, 'logs', `${new Date().toISOString().slice(0, 10)}.log`);
fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
const quiet = process.env.BOT_QUIET === '1';

function write(level, scope, args) {
  const msg = args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  const line = `${clock(Date.now())} ${level.padEnd(5)} ${scope ? `[${scope}] ` : ''}${msg}`;
  if (!quiet || level === 'error') (level === 'error' ? console.error : console.log)(line);
  if (quiet) return; // tests and one-off scripts must not write into the bot's real log
  try {
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch {
    /* logging must never take the bot down */
  }
}

export function logger(scope) {
  return {
    info: (...a) => write('info', scope, a),
    warn: (...a) => write('warn', scope, a),
    error: (...a) => write('error', scope, a),
    debug: (...a) => process.env.BOT_DEBUG && write('debug', scope, a),
  };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** HH:MM:SS in local time. */
export function clock(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function dayStamp(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function dateTime(ts) {
  return `${dayStamp(ts)} ${clock(ts).slice(0, 5)}`;
}

/** ISO week key such as 2026-W47. */
export function weekKey(ts) {
  const d = new Date(ts);
  const day = (d.getDay() + 6) % 7;
  const thursday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - day + 3);
  const firstThursday = new Date(thursday.getFullYear(), 0, 4);
  const week = 1 + Math.round(((thursday - firstThursday) / 86400000 - 3 + ((firstThursday.getDay() + 6) % 7)) / 7);
  return `${thursday.getFullYear()}-W${String(week).padStart(2, '0')}`;
}

export const monthKey = (ts) => dayStamp(ts).slice(0, 7);

/** Rough token count: good enough for budgeting context. */
export const estimateTokens = (text) => Math.ceil((text || '').length / 3.3);

export function truncate(text, max) {
  const s = String(text ?? '');
  return s.length <= max ? s : s.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}

export function slugify(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

export function parseJson(text, fallback = null) {
  if (text == null) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    // models sometimes wrap JSON in prose or a code fence
    const m = String(text).match(/[[{][\s\S]*[\]}]/);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch {
        /* fall through */
      }
    }
    return fallback;
  }
}

export function humanDuration(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
}

/** Runs async jobs one at a time, in order. */
export function serialQueue() {
  let tail = Promise.resolve();
  return (job) => {
    const run = tail.then(job, job);
    tail = run.catch(() => {});
    return run;
  };
}

export function withTimeout(promise, ms, label = 'operation') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
