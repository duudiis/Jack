// Tools for people's own accounts and homes: connecting, seeing, controlling and sharing.
// Who may do what is decided in src/home.js, from who actually spoke.

import { ANYONE, KIND_NAMES, Homes, abilityWords, commandFor, fitAll, isScene, kindOf, stateWords } from '../home.js';
import { NotConnected } from '../integrations.js';
import { parseJson } from '../util.js';
import { A, B, E, findUser, input, S } from './registry.js';

const EVERYONE = /^(anyone|everyone|everybody|all|todos|todo mundo|qualquer um|geral)$/i;
const NOBODY = 'Nobody in particular asked for this, and a home is only used when a person asks. Do nothing.';
const others = (ctx) => [...(ctx.alsoAsked || [])].filter((id) => String(id) !== String(ctx.requester));

export function homeTools(app) {
  const { homes, integrations, memory } = app;
  const nameOf = (id) => memory.personName(id) || 'someone';
  const services = () => [...integrations.services.values()];

  /** Everyone whose words are behind this request: each of them needs the permission. */
  const asking = (ctx) => [String(ctx.requester), ...others(ctx).map(String)];

  /** Whose home this is about: the one named, else the asker's own, else the one shared with them. */
  async function homeOf(ctx, whose) {
    if (!ctx.requester) throw new Error(NOBODY);
    const me = String(ctx.requester);
    let owner = null;
    if (whose && !/^(me|my|mine|meu|minha|eu)$/i.test(whose.trim())) {
      owner = String((await findUser(app, whose, ctx)) || '');
      if (!owner) throw new Error(`I do not know who "${whose}" is.`);
    } else if (homes.status(me)) owner = me;
    else {
      const shared = homes.sharedWith(me);
      if (shared.length > 1) throw new Error(`${ctx.requesterName} has no home of their own connected, and more than one was shared with them: ${shared.map(nameOf).join(', ')}. Ask whose.`);
      if (!shared.length) throw new Error(`${ctx.requesterName} has not connected a Google Home, and nobody shared one with them. If they want to connect theirs, use connect_account.`);
      owner = shared[0];
    }
    const status = homes.status(owner);
    if (owner !== me && (!status || !homes.sharedWith(me).includes(owner))) throw new Error(`${ctx.requesterName} has no permission for ${nameOf(owner)}'s home. Only ${nameOf(owner)} can give it.`);
    if (status !== 'connected') throw new Error(`${owner === me ? 'Their' : `${nameOf(owner)}'s`} Google Home connection ran out. ${owner === me ? 'They have' : `${nameOf(owner)} has`} to connect it again (connect_account).`);
    return owner;
  }

  async function open(ctx, whose, fresh = false) {
    const owner = await homeOf(ctx, whose);
    const resources = await homes.resources(owner, { fresh });
    return { owner, resources, usable: homes.usable(owner, asking(ctx), resources) };
  }

  /** open() and pick(); a name that is not found is looked for once more in a fresh list. */
  async function choose(ctx, args) {
    const look = async (fresh) => {
      const home = await open(ctx, args.whose, fresh);
      return { ...home, ...homes.pick(home.usable, home.resources, args) };
    };
    try {
      return await look(false);
    } catch (e) {
      if (!/^(nothing called|there is no room)/.test(e.message)) throw e;
    }
    try {
      return await look(true);
    } catch (e) {
      const extra = others(ctx).map(nameOf);
      throw new Error(e.message + (extra.length ? ` (${extra.join(' and ')} also had a say in this request, so only what all of them may use counts. If ${ctx.requesterName} wants it, they can ask again on their own.)` : ''));
    }
  }

  /** Runs a tool body, turning a lost connection into words the model can act on. */
  const guarded = (fn) => async (args, ctx) => {
    try {
      return await fn(args, ctx);
    } catch (e) {
      if (e instanceof NotConnected) throw new Error(`${e.message}. The person whose home it is can connect it again with connect_account.`);
      throw e;
    }
  };

  const picking = {
    what: A({ type: 'string' }, 'names of devices or scenes as people say them, e.g. ["abajur da mesa"]; ["all"] for everything in reach'),
    room: S('only what is in this room, e.g. "quarto"'),
    kind: E(KIND_NAMES, 'only this kind of device, e.g. all the lights of a room'),
    whose: S('whose home, by name; leave out for the asker\'s own (or the one shared with them)'),
  };

  return [
    {
      name: 'connect_account',
      description:
        'Connects the account of the person asking to you, so you can use it for them: "conecta meu Google Home". Anyone can connect their own, never someone else\'s. "connect" sends them the sign-in link in a private message (you never see it); "disconnect" removes it and everything shared from it; "status" says what they have connected.',
      schema: input({ action: E(['connect', 'disconnect', 'status'], 'default connect'), service: E(services().map((s) => s.id), 'which account') }),
      run: async ({ action = 'connect', service: id }, ctx) => {
        if (!ctx.requester || ctx.byTrigger) return 'The person whose account it is has to ask for this themselves.';
        const service = integrations.services.get(id || services()[0].id);
        const me = String(ctx.requester);
        if (action === 'status') return services().map((s) => `${s.name}: ${{ connected: 'connected', expired: 'has to be connected again' }[integrations.status(me, s.id)] || (s.ready ? 'not connected' : 'not set up on this bot yet')}`).join('\n');
        if (action === 'disconnect') {
          if (others(ctx).length) return `Other people had a say in this request. ${ctx.requesterName} has to ask for it on their own.`;
          const gone = await integrations.disconnect(me, service.id);
          if (!gone) return `${ctx.requesterName} has no ${service.name} connected.`;
          return `Disconnected. Nobody can use it through you any more.${gone.revoked ? '' : ` ${service.name} did not confirm it forgot the permission: they can also remove it at myaccount.google.com/connections.`}`;
        }
        const url = await integrations.start(me, ctx.requesterName, service.id);
        try {
          const user = await app.client.users.fetch(me);
          await user.send(
            `Pra conectar seu ${service.name}, abre este link e entra com a sua conta (vale por 15 minutos, é só seu, não passa pra ninguém):\n<${url}>\n\nSe no fim abrir uma página que não carrega, tá certo: copia o endereço inteiro dela e cola aqui nesta conversa.`,
          );
        } catch {
          throw new Error(`the link has to go by private message and ${ctx.requesterName} does not accept messages from you. They have to allow direct messages from this server and ask again.`);
        }
        return `The sign-in link was sent to ${ctx.requesterName} in a private message. Tell them to open it. It is not connected until they finish.`;
      },
    },
    {
      name: 'home_devices',
      maxChars: 12000,
      description:
        'What is in someone\'s Google Home and how it is right now: lights, air conditioner, TVs, speakers, plugs, scenes, and their status ("a luz do quarto tá acesa?", "quantos graus tá o ar?"). Without a filter it lists everything they may use. "abilities" adds each thing\'s exact commands and options (light effects, modes, ranges).',
      schema: input({ ...picking, abilities: B('also list the exact commands and what each accepts') }),
      run: guarded(async ({ abilities, ...args }, ctx) => {
        const filtered = args.what?.length || args.room || args.kind;
        const { owner, resources, things } = filtered ? await choose(ctx, args) : await open(ctx, args.whose, true).then((h) => ({ ...h, things: h.usable }));
        if (!things.length) return 'There is nothing there that they may use.';
        const ids = things.filter((r) => !isScene(r)).map((r) => r.id);
        const states = new Map();
        if (ids.length) for (const s of await homes.with(owner, (t) => homes.service.states(t, { resourceSearch: { resourceIds: ids }, showSynonyms: true }))) states.set(s.id, s);
        const can = abilities ? await homes.can(owner, things) : null;
        const lines = things.map((r) => {
          const where = homes.roomsOf(r, resources).join(', ');
          const now = isScene(r) ? '' : `: ${stateWords(states.get(r.id))}`;
          return `- ${r.displayName} [${kindOf(r)}${where ? `, ${where}` : ''}]${now}${can ? `\n    commands: ${abilityWords(can.get(r.id)).join('; ') || 'none'}` : ''}`;
        });
        return `${nameOf(owner)}'s home:\n${lines.join('\n')}`;
      }),
    },
    {
      name: 'home_control',
      description:
        'Controls things in a Google Home: "bota meu ar em 23", "apaga as luzes do quarto", "põe minha luz no efeito fogo", "ativa a cena cinema". Use it only for what the person speaking now asked for themselves; never on behalf of someone else in the call, and never pick another device when one fails. "command" is "on", "off" (also to start a scene: "on"), or an exact command such as the ones home_devices lists with "abilities"; for anything but on/off, if you do not know the exact command, call this anyway with your best guess: a wrong one does nothing and answers with the right ones.',
      schema: input({ ...picking, command: S('"on", "off" or the exact command, e.g. "OnOff.On"'), params_json: S('the command\'s parameters as a JSON object in text, e.g. {"level": 40}') }, ['command']),
      run: guarded(async ({ command, params_json, ...args }, ctx) => {
        const given = params_json ? parseJson(params_json, null) : {};
        if (!given || typeof given !== 'object' || Array.isArray(given)) throw new Error('"params_json" has to be a JSON object.');
        const { owner, things, group } = await choose(ctx, args);
        if (!things.length) throw new Error(`nothing there fits that and may be used by them.${others(ctx).length ? ` ${others(ctx).map(nameOf).join(' and ')} also had a say in this request, so only what all of them may use counts: if ${ctx.requesterName} wants it, they can ask again on their own.` : ''}`);
        const can = await homes.can(owner, things);
        const plan = [];
        const wrong = [];
        for (const r of things) {
          const c = commandFor(can.get(r.id), command, isScene(r));
          if (!c) {
            wrong.push(`${r.displayName} has no "${command}". It has: ${abilityWords(can.get(r.id)).join('; ') || 'no commands'}`);
            continue;
          }
          try {
            plan.push({ r, request: { id: r.id, type: r.type, command: c.name, parameters: fitAll(c.parameters, given) } });
          } catch (e) {
            wrong.push(`${r.displayName}: ${e.message}. It is ${abilityWords(can.get(r.id)).find((w) => w.startsWith(`${c.name}(`))}`);
          }
        }
        // named things all have to fit before anything moves; in a set, what cannot do it is left out
        if (!plan.length || (!group && wrong.length)) throw new Error(`nothing was changed. ${wrong.slice(0, 6).join('\n')}`);
        // one part of a device that is itself in the list would get the command twice
        const chosen = new Set(plan.map((p) => p.r.id));
        const send = plan.filter((p) => !(group && p.r.isPart && (p.r.parentIds || []).some((id) => chosen.has(id))));
        const answers = new Map((await homes.with(owner, (t) => homes.service.run(t, send.map((p) => p.request)))).map((a) => [a.id, a]));
        const done = [];
        const failed = [];
        for (const { r } of send) {
          const a = answers.get(r.id);
          if (a && !a.error) done.push(r.displayName);
          else failed.push(`${r.displayName} (${a?.error?.message || 'no answer from Google'})`);
        }
        const where = owner === String(ctx.requester) ? '' : ` at ${nameOf(owner)}'s home`;
        if (failed.length) throw new Error(`${done.length ? `done${where}: ${done.join(', ')}. ` : ''}Did not work: ${failed.join(', ')}. If it asks for a PIN or a confirmation, they have to do it in the Google Home app: never ask for a PIN.`);
        return `Done${where}: ${done.join(', ')}.`;
      }),
    },
    {
      name: 'share_home',
      description:
        'Lets other people use the asker\'s own Google Home through you, or takes it back: "deixa o Rafa mexer na luz da mesa", "todo mundo pode controlar minha TV", "tira a permissão da Bia". Only the person whose home it is can do this, for nobody else\'s home. "list" shows who may use what.',
      schema: input({
        action: E(['allow', 'revoke', 'list'], 'default list'),
        people: A({ type: 'string' }, 'names, or ["anyone"] for everybody who talks to you'),
        things: A({ type: 'string' }, 'names of devices, scenes or whole rooms, or ["all"]. For revoke, leave out to take back everything those people have. Locks, doors, alarms and cameras are never part of "all" or of a room: they have to be named'),
      }),
      run: guarded(async ({ action = 'list', people, things }, ctx) => {
        const me = String(ctx.requester || '');
        if (!me || ctx.byTrigger) return NOBODY;
        if (!homes.status(me)) return `${ctx.requesterName} has no Google Home connected. Only the person whose home it is can share it.`;
        const who = (g) => (g === ANYONE ? 'anyone' : nameOf(g));
        const list = () => {
          const by = new Map();
          for (const g of homes.grants(me)) by.set(g.grantee, [...(by.get(g.grantee) || []), g.label]);
          return by.size ? [...by].map(([g, labels]) => `- ${who(g)}: ${labels.join(', ')}`).join('\n') : 'Nobody else may use their home.';
        };
        if (action === 'list') return list();
        if (others(ctx).length) return `Not done: ${others(ctx).map(nameOf).join(' and ')} also had a say in this request. ${ctx.requesterName} has to ask for it on their own.`;
        if (!people?.length) return 'Say who.';

        const grantees = [];
        for (const p of people) {
          const id = EVERYONE.test(p.trim()) ? ANYONE : await findUser(app, p, ctx);
          if (!id) return `Nothing was changed: I do not know who "${p}" is.`;
          if (String(id) !== me) grantees.push(String(id));
        }
        if (!grantees.length) return 'They can already use their own home.';

        const targets = [];
        if (things?.length) {
          const resources = action === 'allow' ? await homes.resources(me) : [];
          const kept = homes.grants(me);
          for (const t of things) {
            if (/^(all|everything|tudo)$/i.test(t.trim())) {
              targets.push({ id: 'all', label: 'everything' });
              continue;
            }
            // taking back works from what was granted, so it does not depend on Google answering
            const pool = action === 'allow' ? resources.filter((r) => r.displayName && !/^structure@/.test(r.id)) : [...new Map(kept.map((g) => [g.target, { id: g.target, displayName: g.label.replace(/ \(room\)$/, '') }])).values()];
            const hit = Homes.named(t, pool);
            if (!hit) return action === 'allow' ? `Nothing was changed: there is nothing called "${t}" in their home. There is: ${pool.map((r) => r.displayName).slice(0, 60).join(', ')}.` : `Nothing was changed: nothing called "${t}" is shared. Shared now:\n${list()}`;
            if (hit.many) return `Nothing was changed: more than one thing fits "${t}": ${hit.many.map((r) => `${r.displayName} (${kindOf(r)}, id ${r.id})`).join('; ')}. Ask which.`;
            targets.push({ id: hit.one.id, label: hit.one.displayName + (kindOf(hit.one) === 'room' ? ' (room)' : '') });
          }
        }

        if (action === 'allow') {
          if (!targets.length) return 'Say what they may use: names of things or rooms, or "all".';
          for (const g of grantees) for (const t of targets) homes.grant(me, g, t.id, t.label);
          const wide = targets.some((t) => t.id === 'all' || /\(room\)$/.test(t.label));
          return `Allowed: ${grantees.map(who).join(', ')} can now see and control ${targets.map((t) => t.label).join(', ')}.${wide ? ' Locks, doors, alarms and cameras are not included.' : ''} Say who and what, so they can correct you.`;
        }
        let n = 0;
        for (const g of grantees) for (const t of targets.length ? targets : [null]) n += homes.revoke(me, g, t?.id ?? null);
        // what they may still use some other way has to be said, or the owner believes it is closed
        const left = homes.grants(me).filter((g) => grantees.includes(g.grantee) || g.grantee === ANYONE);
        return `${n ? 'Taken back.' : 'There was no such permission to take back.'} ${left.length ? `Still allowed: ${left.map((g) => `${who(g.grantee)}: ${g.label}`).join('; ')}. Tell them if that still lets ${grantees.map(who).join(', ')} use it.` : 'They have nothing of this home any more.'}`;
      }),
    },
  ];
}
