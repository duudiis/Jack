// Timers and reminders. Stored in the database, so they survive a restart.
//
// Two kinds share one table:
//   time-based   fire at a moment ("in ten minutes", "at 18:30")
//   event-based  fire when something happens to a person: they start playing (optionally a given
//                game), start listening to music (optionally a given artist or song), join a voice
//                call, or come online. These are fed by Discord presence and voice events.

import { dateTime, humanDuration, logger } from '../util.js';
import { B, E, findUser, input, N, S } from './registry.js';

const log = logger('timers');
const MAX_DELAY = 2 ** 31 - 1;
const REPEAT_GAP_MS = 30 * 60000;
const EVENTS = ['starts_playing', 'starts_listening', 'joins_call', 'comes_online'];
const EVENT_TEXT = { starts_playing: 'starts playing', starts_listening: 'starts listening to', joins_call: 'joins a voice call', comes_online: 'comes online' };

const parse = (row) => ({ ...row, watch: row.watch ? JSON.parse(row.watch) : null });

export class Timers {
  /** @param onFire async (timer) => void */
  constructor(db, onFire) {
    this.db = db;
    this.onFire = onFire;
    this.handle = null;
  }

  start() {
    // anything that should have fired while the bot was off fires now, marked late
    this.schedule();
  }

  stop() {
    clearTimeout(this.handle);
  }

  /** Everything still waiting: time-based first (soonest first), then event-based. */
  pending() {
    return this.db.all("SELECT * FROM timers WHERE status = 'pending' ORDER BY watch IS NOT NULL, fire_at").map(parse);
  }

  add({ fireAt, label, createdBy, createdByName, target, guildId, channelId }) {
    const id = Number(this.db.run('INSERT INTO timers (fire_at, label, created_by, created_by_name, target, guild_id, channel_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', fireAt, label, createdBy, createdByName, target, guildId, channelId, Date.now()).lastInsertRowid);
    this.schedule();
    return id;
  }

  /** @param watch {event, match, repeat} : fires when `target` does `event` (and `match` is in what they play/hear) */
  addWatch({ label, watch, createdBy, createdByName, target, guildId, channelId }) {
    return Number(this.db.run('INSERT INTO timers (fire_at, label, created_by, created_by_name, target, guild_id, channel_id, created_at, watch) VALUES (0, ?, ?, ?, ?, ?, ?, ?, ?)', label, createdBy, createdByName, target, guildId, channelId, Date.now(), JSON.stringify(watch)).lastInsertRowid);
  }

  cancel(id) {
    const res = this.db.run("UPDATE timers SET status = 'cancelled' WHERE id = ? AND status = 'pending'", id);
    this.schedule();
    return res.changes > 0;
  }

  schedule() {
    clearTimeout(this.handle);
    const next = this.db.get("SELECT * FROM timers WHERE status = 'pending' AND watch IS NULL ORDER BY fire_at LIMIT 1");
    if (!next) return;
    this.handle = setTimeout(() => this.fire(), Math.min(MAX_DELAY, Math.max(0, next.fire_at - Date.now())));
    this.handle.unref?.();
  }

  async deliver(t) {
    try {
      await this.onFire(t);
    } catch (e) {
      log.warn(`reminder "${t.label}" could not be delivered:`, e.message);
    }
  }

  async fire() {
    const due = this.db.all("SELECT * FROM timers WHERE status = 'pending' AND watch IS NULL AND fire_at <= ? ORDER BY fire_at", Date.now() + 250);
    for (const t of due) {
      this.db.run("UPDATE timers SET status = 'fired' WHERE id = ?", t.id);
      const late = Date.now() - t.fire_at;
      await this.deliver({ ...t, late: late > 60000 ? late : 0 });
    }
    this.schedule();
  }

  /**
   * Something happened to a person. Fires the event reminders waiting on it.
   * @param event one of EVENTS  @param value what they play / hear now  @param previous what it was before
   */
  async happened(event, userId, { value = '', previous = '' } = {}) {
    const now = Date.now();
    for (const t of this.db.all("SELECT * FROM timers WHERE status = 'pending' AND watch IS NOT NULL AND target = ?", userId).map(parse)) {
      const w = t.watch;
      if (w.event !== event) continue;
      if (w.match) {
        const m = w.match.toLowerCase();
        // only when the thing they asked about begins, not on every song change while it continues
        if (!String(value).toLowerCase().includes(m) || String(previous).toLowerCase().includes(m)) continue;
      } else if (previous && (event === 'starts_playing' || event === 'starts_listening')) {
        continue; // already playing / listening: this is a change of game or song, not a start
      }
      if (w.repeat) {
        if (w.lastFiredAt && now - w.lastFiredAt < REPEAT_GAP_MS) continue;
        this.db.run('UPDATE timers SET watch = ? WHERE id = ?', JSON.stringify({ ...w, lastFiredAt: now }), t.id);
      } else {
        this.db.run("UPDATE timers SET status = 'fired' WHERE id = ?", t.id);
      }
      log.info(`reminder ${t.id} "${t.label}" triggered: ${userId} ${EVENT_TEXT[event]} ${value}`.trim());
      await this.deliver({ ...t, late: 0, why: `${EVENT_TEXT[event].replace(/^(starts|joins|comes)/, (v) => ({ starts: 'started', joins: 'joined', comes: 'came' })[v])}${value ? ` ${value}` : ''}` });
    }
  }
}

export function describeTimer(t, nameOf = (id) => id) {
  if (!t.watch) return `${t.id}: "${t.label}" in ${humanDuration(Math.max(0, t.fire_at - Date.now()))} (set by ${t.created_by_name || 'someone'})`;
  const w = t.watch;
  return `${t.id}: "${t.label}" when ${nameOf(t.target)} ${EVENT_TEXT[w.event]}${w.match ? ` "${w.match}"` : w.event.startsWith('starts') ? ' anything' : ''}${w.repeat ? ' (every time)' : ''} (set by ${t.created_by_name || 'someone'})`;
}

/** "90" seconds, or a clock time such as "18:30" / "6:30pm" (today, or tomorrow if already past). */
export function parseWhen({ seconds, at }, now = Date.now()) {
  if (typeof seconds === 'number' && seconds > 0) return now + seconds * 1000;
  if (!at) return null;
  const m = String(at).trim().match(/^(\d{1,2})[:h](\d{2})?\s*(am|pm)?$/i);
  if (m) {
    let h = Number(m[1]);
    const min = Number(m[2] || 0);
    if (m[3]) h = (h % 12) + (m[3].toLowerCase() === 'pm' ? 12 : 0);
    if (h > 23 || min > 59) return null;
    const d = new Date(now);
    d.setHours(h, min, 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  const parsed = Date.parse(at);
  return Number.isFinite(parsed) && parsed > now ? parsed : null;
}

export function timerTools(app) {
  const nameOf = (id) => app.memory.personName(id) || id || 'someone';
  return [
    {
      name: 'set_timer',
      description: 'Set a timer or reminder for a moment in time. When it goes off you tell the group out loud if a call is on, otherwise you post it in text. Use "seconds" for durations ("in ten minutes" = 600) or "at" for a clock time ("18:30"). For reminders tied to something happening (a game, music, someone joining), use remind_when instead.',
      schema: input({ label: S('what it is for, in the words to say when it fires'), seconds: N('fire after this many seconds'), at: S('or a clock time today/tomorrow (HH:MM) or an ISO date-time'), for_user: S('who it is for, if not the person asking (name or id)') }, ['label']),
      run: async ({ label, seconds, at, for_user }, ctx) => {
        const fireAt = parseWhen({ seconds, at });
        if (!fireAt) return 'I could not understand when. Give seconds, or a time like 18:30.';
        const target = for_user ? await findUser(app, for_user, ctx) : ctx.requester;
        const id = app.timers.add({ fireAt, label, createdBy: ctx.requester, createdByName: ctx.requesterName, target, guildId: ctx.guildId, channelId: ctx.channel?.id || null });
        return `Timer ${id} set: "${label}" in ${humanDuration(fireAt - Date.now())} (at ${dateTime(fireAt)}).`;
      },
    },
    {
      name: 'remind_when',
      description: 'Remind someone of something when an event happens, instead of at a set time: when they start playing a game (any, or a specific one), start listening to music (any, or a specific artist or song), join a voice call, or come online. Examples: "remind me to drink water when I start playing", "when Pedro puts on Linkin Park tell him he owes me twenty", "remind Rafa about the form next time he is online". You deliver it out loud if that person is in the call with you, otherwise in text.',
      schema: input(
        {
          label: S('what to remind them of, in the words to say when it fires'),
          event: E(EVENTS, 'what has to happen'),
          match: S('optional: only for this game, artist or song (part of the name is enough, e.g. "valorant", "linkin park")'),
          for_user: S('who it is for and whose activity to watch, if not the person asking (name or id)'),
          repeat: B('true to remind every time it happens, not just the next time'),
        },
        ['label', 'event'],
      ),
      run: async ({ label, event, match, for_user, repeat }, ctx) => {
        const target = for_user ? await findUser(app, for_user, ctx) : ctx.requester;
        if (!target) return for_user ? `Nobody called "${for_user}" is on this server. Ask for their exact Discord name.` : 'Nobody in particular asked, so say who it is for.';
        if ((event === 'starts_playing' || event === 'starts_listening' || event === 'comes_online') && app.privileged === false) {
          return 'I cannot see what people play or listen to: the Presence intent is switched off for me in the Discord developer portal. Only "joins_call" reminders work until it is enabled.';
        }
        const watch = { event, ...(match?.trim() ? { match: match.trim() } : {}), ...(repeat ? { repeat: true } : {}) };
        const id = app.timers.addWatch({ label, watch, createdBy: ctx.requester, createdByName: ctx.requesterName, target, guildId: ctx.guildId, channelId: ctx.channel?.id || null });
        const current = app.activityNow?.(target);
        const already = current && ((event === 'starts_playing' && current.playing) || (event === 'starts_listening' && current.listening));
        return `Reminder ${id} set: "${label}" when ${nameOf(target)} ${EVENT_TEXT[event]}${watch.match ? ` "${watch.match}"` : ''}${repeat ? ', every time' : ''}.${already ? ` Note: they are already doing that right now (${already}); this waits for the next time it starts.` : ''}`;
      },
    },
    {
      name: 'list_timers',
      description: 'List the timers and reminders that are still waiting, both the timed ones and the ones tied to an event.',
      schema: input({}),
      run: async () => {
        const list = app.timers.pending();
        return list.length ? list.map((t) => describeTimer(t, nameOf)).join('\n') : 'No timers or reminders waiting.';
      },
    },
    {
      name: 'cancel_timer',
      description: 'Cancel a timer or reminder by its id (see list_timers).',
      schema: input({ id: N('timer or reminder id') }, ['id']),
      run: async ({ id }) => (app.timers.cancel(id) ? `${id} cancelled.` : `There is no waiting timer or reminder ${id}.`),
    },
  ];
}
