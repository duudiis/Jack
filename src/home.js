// People's homes: what is in them, who may use what, and running commands.
//
// A home belongs to the person who connected it. Only they can use it, and only they can let others
// use all of it, a room or single things. Being Jack's owner gives nobody a way into another home.
// Whoever is asking comes from the voice or text pipeline (ctx), never from what the model writes.

import { HomeError } from './googlehome.js';

export const ANYONE = '*';
const SERVICE = 'google_home';
const KEEP_MS = 5 * 60000; // the device list is kept in memory only, and briefly

export const flat = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Google's type names look like "GoogleLightDevice" or "SpeakerDevice"
const KINDS = {
  lock: /lock|security|alarm|garage|gate|doorbell|door|valve/i,
  camera: /camera|webcam/i,
  light: /light|lamp|bulb/i,
  climate: /thermostat|air_?condition|heater|heat_?pump|climate|hvac|radiator|boiler/i,
  vacuum: /vacuum|mop/i,
  cover: /blind|curtain|shade|shutter|awning|window|pergola/i,
  tv: /tv|television|video|display|set_?top|streaming/i,
  speaker: /speaker|audio|soundbar|receiver/i,
  fan: /fan|air_?purifier|ventilat|hood/i,
  plug: /plug|outlet|switch/i,
};
export const KIND_NAMES = Object.keys(KINDS);
const LIGHT_NAME = /\b(luz|luzes|lampada|lampadas|abajur|luminaria|lustre|led|light|lights|lamp)\b/;

export const isRoom = (r) => /^room@/.test(r.id) || /room$/i.test(r.type || '');
export const isScene = (r) => /^scene@/.test(r.id) || /scene/i.test(r.type || '');
const isHouse = (r) => /^structure@/.test(r.id) || /structure$/i.test(r.type || '');

export function kindOf(r) {
  if (isScene(r)) return 'scene';
  if (isRoom(r)) return 'room';
  const found = KIND_NAMES.find((k) => KINDS[k].test(r.type || ''));
  if (found) return found;
  const traits = (r.supportedTraits || []).join(' ');
  if (/lock|arm|openclose/i.test(traits)) return 'lock'; // when in doubt, it counts as something to be careful with
  if (/camera/i.test(traits)) return 'camera';
  return 'other';
}

/** Locks, doors, alarms and cameras: sharing "everything" or a room leaves these out; they are shared by name. */
export const careful = (r) => ['lock', 'camera'].includes(kindOf(r));

const isKind = (r, kind) => kindOf(r) === kind || (kind === 'light' && kindOf(r) === 'plug' && LIGHT_NAME.test(flat(r.displayName)));

export class Homes {
  constructor(db, integrations) {
    this.db = db;
    this.integrations = integrations;
    this.cache = new Map(); // owner -> {at, resources}
    this.abilities = new Map(); // owner -> Map(resource id -> traits)
  }

  get service() {
    return this.integrations.services.get(SERVICE);
  }

  status(userId) {
    return this.integrations.status(userId, SERVICE);
  }

  forget(userId) {
    this.cache.delete(String(userId));
    this.abilities.delete(String(userId));
  }

  /** Runs `fn` with a working token of the home's owner; a token Google no longer takes is renewed once. */
  async with(ownerId, fn) {
    try {
      return await fn(await this.integrations.token(ownerId, SERVICE));
    } catch (e) {
      if (!(e instanceof HomeError) || e.status !== 401) throw e;
      return fn(await this.integrations.token(ownerId, SERVICE, { renew: true }));
    }
  }

  async resources(ownerId, { fresh = false } = {}) {
    const id = String(ownerId);
    const kept = this.cache.get(id);
    if (!fresh && kept && Date.now() - kept.at < KEEP_MS) return kept.resources;
    const resources = [...(await this.with(id, (t) => this.service.resources(t)))].filter((r) => r.id);
    this.abilities.delete(id);
    this.cache.set(id, { at: Date.now(), resources });
    return resources;
  }

  /** What things can do, by id: {trait: {commands, states}}, as Google describes them. */
  async can(ownerId, list) {
    const id = String(ownerId);
    if (!this.abilities.has(id)) this.abilities.set(id, new Map());
    const known = this.abilities.get(id);
    const missing = list.filter((r) => !known.has(r.id)).map((r) => r.id);
    for (let i = 0; i < missing.length; i += 25) {
      const ids = missing.slice(i, i + 25);
      const full = await this.with(id, (t) => this.service.resources(t, { view: 'VIEW_FULL', filter: { resourceIds: ids } }));
      const byId = new Map(full.metadata.map((m) => [m.id, m.traits || {}]));
      for (const r of full) known.set(r.id, byId.get(r.metadataId) || byId.get(r.id) || {});
      for (const x of ids) if (!known.has(x)) known.set(x, {});
    }
    return new Map(list.map((r) => [r.id, known.get(r.id)]));
  }

  // ------------------------------------------------------------------ who may use what

  grants(ownerId) {
    return this.db.all('SELECT * FROM home_grants WHERE owner_id = ? ORDER BY granted_at', String(ownerId));
  }

  /** Lets someone (a user id, or ANYONE) use a thing: 'all', or the id of a room, device or scene. */
  grant(ownerId, grantee, target, label) {
    this.db.run(
      'INSERT INTO home_grants (owner_id, grantee, target, label, granted_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (owner_id, grantee, target) DO UPDATE SET label = excluded.label',
      String(ownerId), String(grantee), target, label, Date.now(),
    );
  }

  /** Takes permissions back; without `target`, all of that person's. Returns how many. */
  revoke(ownerId, grantee, target = null) {
    return target === null
      ? this.db.run('DELETE FROM home_grants WHERE owner_id = ? AND grantee = ?', String(ownerId), String(grantee)).changes
      : this.db.run('DELETE FROM home_grants WHERE owner_id = ? AND grantee = ? AND target = ?', String(ownerId), String(grantee), target).changes;
  }

  revokeAll(ownerId) {
    return this.db.run('DELETE FROM home_grants WHERE owner_id = ?', String(ownerId)).changes;
  }

  /** The homes someone else shared with this person: their owners' ids. */
  sharedWith(userId) {
    return this.db
      .all('SELECT DISTINCT owner_id FROM home_grants WHERE grantee IN (?, ?) AND owner_id != ?', String(userId), ANYONE, String(userId))
      .map((r) => r.owner_id)
      .filter((o) => this.status(o));
  }

  /** The things in a home that every one of these people may use. */
  usable(ownerId, people, resources) {
    const byId = new Map(resources.map((r) => [r.id, r]));
    const above = (r, seen = new Set()) => {
      for (const p of r.parentIds || []) if (!seen.has(p)) (seen.add(p), byId.has(p) && above(byId.get(p), seen));
      return seen;
    };
    const grants = this.grants(ownerId);
    const may = (person, r) => {
      if (person === String(ownerId)) return true;
      const targets = new Set(grants.filter((g) => g.grantee === ANYONE || g.grantee === person).map((g) => g.target));
      if (targets.has(r.id)) return true;
      if (careful(r)) return false;
      return targets.has('all') || [...above(r)].some((p) => targets.has(p));
    };
    return resources.filter((r) => !isRoom(r) && !isHouse(r) && people.length > 0 && people.every((p) => may(String(p), r)));
  }

  // ------------------------------------------------------------------ finding things by name

  /** The rooms a thing is in, by name. */
  roomsOf(r, resources) {
    return resources.filter((x) => isRoom(x) && (r.parentIds || []).includes(x.id)).map((x) => x.displayName);
  }

  /** The one thing a name means, or {many: [...]} or null. */
  static named(name, list) {
    const want = flat(name);
    if (!want) return null;
    const direct = list.filter((r) => r.id === name || flat(r.displayName) === want);
    const words = want.split(' ').filter((w) => !['o', 'a', 'os', 'as', 'do', 'da', 'de', 'the', 'my', 'meu', 'minha'].includes(w));
    const holds = (r) => {
      const has = flat(r.displayName).split(' ');
      return words.length > 0 && words.every((w) => has.includes(w));
    };
    const found = direct.length ? direct : list.filter(holds);
    if (!found.length) return null;
    return found.length === 1 ? { one: found[0] } : { many: found };
  }

  /**
   * What a request is about. `what` are names; `room` and `kind` narrow a group ("the bedroom
   * lights"). Returns {things, group} (group: picked as a set, so what cannot do it is skipped).
   */
  pick(list, resources, { what, room, kind }) {
    const names = [].concat(what || []).map(String).filter((w) => w.trim());
    let pool = list;
    if (room) {
      // only rooms holding something this person may use: others are not even mentioned
      const rooms = resources.filter((r) => isRoom(r) && list.some((x) => (x.parentIds || []).includes(r.id)));
      const hit = Homes.named(room, rooms);
      if (!hit) throw new Error(`there is no room called "${room}" here. Rooms: ${[...new Set(rooms.map((r) => r.displayName))].join(', ') || 'none'}.`);
      if (hit.many) throw new Error(`more than one room fits "${room}": ${hit.many.map((r) => r.displayName).join(', ')}. Ask which.`);
      pool = pool.filter((r) => (r.parentIds || []).includes(hit.one.id));
    }
    if (kind) pool = pool.filter((r) => isKind(r, kind));
    const everything = names.length === 1 && /^(all|everything|tudo|todos|todas)$/.test(flat(names[0]));
    if (!names.length || everything) {
      if (!room && !kind && !everything) throw new Error('say which device, room or kind of device.');
      // a set never sweeps in locks, cameras or scenes: those are named
      return { things: pool.filter((r) => (kind === 'lock' || kind === 'camera' || !careful(r)) && !isScene(r)), group: true };
    }
    const things = new Map();
    for (const n of names) {
      const hit = Homes.named(n, pool);
      if (!hit) throw new Error(`nothing called "${n}" is there for them to use. There is: ${pool.map((r) => r.displayName).slice(0, 40).join(', ') || 'nothing'}.`);
      if (hit.many) throw new Error(`more than one thing fits "${n}": ${hit.many.map((r) => `${r.displayName} (${this.roomsOf(r, resources).join(', ') || kindOf(r)}, id ${r.id})`).join('; ')}. Ask which, or give the id.`);
      things.set(hit.one.id, hit.one);
    }
    return { things: [...things.values()], group: false };
  }
}

// -------------------------------------------------------------------- commands

/** Every command of a thing: [{name: "OnOff.On", parameters, description}]. */
export function commandsOf(traits) {
  return Object.entries(traits || {}).flatMap(([trait, t]) =>
    Object.entries(t.commands || {}).map(([key, c]) => ({ name: key.includes('.') ? key : `${trait}.${key}`, parameters: c.parameters || {}, description: c.description || '' })),
  );
}

/** The command a request means: its full name, its last part ("On"), or the on/off of whatever this is. */
export function commandFor(traits, wanted, scene = false) {
  const all = commandsOf(traits);
  const want = String(wanted || '').trim().toLowerCase();
  const last = (c) => c.name.split('.').pop().toLowerCase();
  const exact = all.find((c) => c.name.toLowerCase() === want);
  if (exact) return exact;
  if (scene && ['on', 'start', 'activate', 'run'].includes(want)) return all.find((c) => /activate|start|run|^on$/.test(last(c))) || null;
  if (want === 'on' || want === 'off') return all.find((c) => c.name.toLowerCase() === `onoff.${want}`) || null;
  const byLast = all.filter((c) => last(c) === want);
  return byLast.length === 1 ? byLast[0] : null;
}

const number = (n) => (Number.isInteger(n) ? n : Math.round(n * 100) / 100);

/** A parameter in words: `effect: one of 1 (fire), 2 (candle)`. */
function paramWords(name, p) {
  const n = p.numberParameter;
  const names = (v) => `${v.value}${v.synonyms?.length ? ` (${v.synonyms.slice(0, 3).join('/')})` : ''}`;
  let kind = 'value';
  if (p.booleanParameter) kind = 'true/false';
  else if (n) kind = n.allowedValues?.values?.length ? `one of ${n.allowedValues.values.slice(0, 40).map(names).join(', ')}` : n.allowedRange ? `number ${number(n.allowedRange.min ?? 0)} to ${number(n.allowedRange.max ?? 0)}` : 'number';
  else if (p.stringParameter) kind = p.stringParameter.allowedValues?.length ? `one of ${p.stringParameter.allowedValues.slice(0, 40).map(names).join(', ')}` : 'text';
  else if (p.structParameter) kind = `{${Object.entries(p.structParameter.fields || {}).map(([k, f]) => paramWords(k, f)).join('; ')}}`;
  else if (p.listParameter) kind = `list of ${paramWords('item', p.listParameter)}`;
  const unit = [p.unit, p.unitScale && p.unitScale !== 1 ? `in steps of ${p.unitScale}` : ''].filter(Boolean).join(' ');
  return `${name}${p.required ? '' : '?'}: ${kind}${unit ? ` [${unit}]` : ''}`;
}

export function abilityWords(traits) {
  return commandsOf(traits).map((c) => {
    const params = Object.entries(c.parameters).map(([k, p]) => paramWords(k, p));
    return `${c.name}(${params.join(', ')})`;
  });
}

/** Checks a value against what Google allows, turning a name ("fire") into its value. Throws when it does not fit. */
function fit(name, p, value) {
  const n = p.numberParameter;
  const choices = n?.allowedValues?.values || p.stringParameter?.allowedValues;
  if (choices?.length) {
    const hit = choices.find((c) => c.value === value) || choices.find((c) => [c.value, ...(c.synonyms || [])].some((x) => flat(x) === flat(value)));
    if (!hit) throw new Error(`"${name}" cannot be ${JSON.stringify(value)}`);
    return hit.value;
  }
  if (n) {
    const v = typeof value === 'string' && value.trim() ? Number(value) : value;
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`"${name}" has to be a number`);
    const { min, max } = n.allowedRange || {};
    if ((min !== undefined && v < min) || (max !== undefined && v > max)) throw new Error(`"${name}" cannot be ${v}`);
    return v;
  }
  if (p.booleanParameter && typeof value !== 'boolean') throw new Error(`"${name}" has to be true or false`);
  if (p.stringParameter && typeof value !== 'string') throw new Error(`"${name}" has to be text`);
  if (p.structParameter && value && typeof value === 'object') return fitAll(p.structParameter.fields || {}, value);
  if (p.listParameter && Array.isArray(value)) return value.map((v) => fit(name, p.listParameter, v));
  return value;
}

export function fitAll(parameters, given) {
  const out = {};
  for (const [key, value] of Object.entries(given || {})) {
    const p = parameters[key];
    if (!p) throw new Error(`there is no "${key}"`);
    out[key] = fit(key, p, value);
  }
  for (const [key, p] of Object.entries(parameters)) if (p.required && out[key] === undefined) throw new Error(`"${key}" is missing`);
  return out;
}

/** What a thing reports, in a line. */
export function stateWords(state) {
  const show = (v) => (v && typeof v === 'object' && 'value' in v ? (v.synonyms?.length ? v.synonyms[0] : v.value) : v);
  const parts = Object.entries(state?.traits || {}).flatMap(([trait, t]) =>
    Object.entries(t.state || {}).map(([k, v]) => `${trait}.${k}=${typeof show(v) === 'object' ? JSON.stringify(show(v)) : show(v)}`),
  );
  const off = state?.resourceConnectivityState === 'OFFLINE' ? ['offline'] : [];
  return [...off, ...parts].join(', ').slice(0, 500) || 'reports nothing';
}
