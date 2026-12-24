// Tools that run the Discord server itself: roles (hand out, edit, reorder), channels, messages
// (pin, clear), emojis, events, invites, and what the server is like.
//
// Whatever changes something others depend on only goes through when the person asking holds that
// power on the server themself. Who asked comes from the voice or text pipeline, not from the model.

import { ChannelType, GuildScheduledEventEntityType, GuildScheduledEventPrivacyLevel, PermissionFlagsBits as P } from 'discord.js';
import { cfg } from '../config.js';
import { dateTime, dayStamp, humanDuration, truncate } from '../util.js';
import { A, B, E, input, N, S } from './registry.js';

// a role with any of these gives power over other people or the server: only the owner hands those out
const ELEVATED = [
  P.Administrator, P.ManageGuild, P.ManageRoles, P.ManageChannels, P.KickMembers, P.BanMembers, P.ModerateMembers, P.ManageWebhooks, P.ManageMessages,
  P.MentionEveryone, P.ManageNicknames, P.MoveMembers, P.MuteMembers, P.DeafenMembers, P.ViewAuditLog, P.ManageThreads, P.ManageEvents, P.ManageGuildExpressions,
].filter(Boolean);
const KINDS = { [ChannelType.GuildText]: 'text', [ChannelType.GuildVoice]: 'voice', [ChannelType.GuildCategory]: 'category', [ChannelType.GuildAnnouncement]: 'announcements', [ChannelType.GuildStageVoice]: 'stage', [ChannelType.GuildForum]: 'forum' };
const DAY = 86400000;

/**
 * Where a role ends up when it is moved. Roles come highest first, without @everyone.
 * @param order [{id}] highest first ; where 'top' | 'bottom' | 'up' | 'down' | 'above' | 'below'
 * @param floor how many roles at the start may not be touched (the bot's own role and those above it)
 * @returns the new order, or a string saying why not
 */
export function moveInOrder(order, id, where, { otherId = null, steps = 1, floor = 0 } = {}) {
  const from = order.findIndex((r) => r.id === id);
  if (from < 0) return 'that role is not in the list';
  if (from < floor) return 'it sits at or above my own role, so Discord will not let me move it';
  const rest = order.filter((r) => r.id !== id);
  const other = rest.findIndex((r) => r.id === otherId);
  if ((where === 'above' || where === 'below') && other < 0) return 'say which role it goes above or below';
  const to = { top: floor, bottom: rest.length, up: from - steps, down: from + steps, above: other, below: other + 1 }[where];
  if (to === undefined) return 'say where: top, bottom, up, down, above or below another role';
  if (to < floor && where !== 'up') return 'that place is above my own role, and I can only move roles below mine';
  const at = Math.max(floor, Math.min(rest.length, to));
  if (at === from) return 'it is already there';
  return [...rest.slice(0, at), order[from], ...rest.slice(at)];
}

/** @param h the name finders and small helpers of discordTools */
export function serverTools(app, h) {
  const { guildOf, memberFor, unknownPerson, channelOf, picturesOf, fetchMessage, flat } = h;
  const whoAsked = (ctx) => ctx.requesterName || 'the person asking';
  const why = (ctx, reason) => truncate(`asked by ${ctx.requesterName || 'someone'}${reason ? `: ${reason}` : ''}`, 480);
  const note = (ctx, text) => ctx.session?.addLine?.({ kind: 'event', text: `${text} (asked by ${ctx.requesterName || 'someone'}).`, pend: false });

  /** Does the person asking hold this power here, and does the bot? {boss, asker, me} or {no: why not}. */
  async function power(ctx, flag, label, channel = null) {
    const guild = guildOf(ctx);
    if (!guild) return { no: 'This only works on a server.' };
    const asker = ctx.requester ? await guild.members.fetch(ctx.requester).catch(() => null) : null;
    const boss = Boolean(ctx.requester && (ctx.requester === ctx.ownerId || ctx.requester === guild.ownerId));
    const me = guild.members.me;
    const has = (m) => Boolean(m && (channel?.permissionsFor?.(m) ?? m.permissions).has(flag));
    if (!boss && !has(asker)) return { no: `Not done: ${whoAsked(ctx)} does not have the "${label}" power on this server, and I only do this for someone who does.` };
    if (!has(me)) return { no: `Not done: I do not have the "${label}" permission here. Someone has to give it to my role.` };
    return { guild, asker, boss, me };
  }

  // ---- roles
  const rolesOf = (guild) => [...guild.roles.cache.values()].filter((r) => r.id !== guild.id).sort((a, b) => b.position - a.position);
  const elevated = (r) => r.permissions.any(ELEVATED);
  function roleNamed(guild, name) {
    const id = String(name ?? '').match(/^<@&(\d+)>$|^(\d{15,})$/);
    const all = rolesOf(guild);
    if (id) return all.find((r) => r.id === (id[1] || id[2])) || null;
    const low = String(name ?? '').trim().toLowerCase().replace(/^@/, '');
    const want = flat(name);
    if (!low) return null;
    return all.find((r) => r.name.toLowerCase() === low) || (want && (all.find((r) => flat(r.name) === want) || all.find((r) => flat(r.name).startsWith(want)) || all.find((r) => flat(r.name).includes(want)))) || null;
  }
  const hexOf = (color) => (/^#?[0-9a-f]{6}$/i.test(String(color || '').trim()) ? `#${String(color).trim().replace('#', '')}` : null);
  const refusedRole = (e) => `Discord refused (${e.message}). I need the "Manage Roles" permission, and my own role has to be above the role in question.`;

  // ---- channels
  function anyChannel(ctx, ref) {
    const all = [...(guildOf(ctx)?.channels.cache.values() || [])].filter((c) => !c.isThread?.());
    const id = String(ref ?? '').replace(/^<#(\d+)>$/, '$1').trim();
    const want = flat(id);
    return all.find((c) => c.id === id) || (want && (all.find((c) => flat(c.name) === want) || all.find((c) => flat(c.name).startsWith(want)))) || null;
  }

  /** "2026-12-31 22:00" (or with a T) in this PC's time -> ms, or null. */
  function moment(text) {
    const m = String(text || '').match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2})[:h](\d{2})/);
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime() : null;
  }

  return [
    {
      name: 'manage_roles',
      description:
        'Server roles (cargos). "list" them, highest first; "members" of one; "create" a new one (a label, with no powers); "give" a role to someone or "take" it from them; "edit" its name, colour or how it shows; "move" it in the list: to the top or bottom, up or down some places, or right above or below another role; "delete" it. Editing, moving and deleting need the person asking to have the "Manage Roles" power. Roles that carry moderation powers are only given or taken when the owner asks. A role can only be touched while it sits below your own.',
      schema: input(
        {
          action: E(['list', 'members', 'create', 'give', 'take', 'edit', 'move', 'delete'], 'what to do'),
          role: S('the role\'s name (for create: the name of the new role)'),
          user: S('for give and take: who (name or id, "me" for the person asking). With create: also give the new role to this person'),
          place: E(['top', 'bottom', 'up', 'down', 'above', 'below'], 'for move: where to'),
          other_role: S('for move above or below: the role it goes next to'),
          steps: N('for move up or down: how many places, default 1'),
          new_name: S('for edit: the new name'),
          color: S('for create and edit: a hex colour such as #ff8800'),
          show_separately: B('for create and edit: list its members apart in the member list'),
          mentionable: B('for create and edit: let anyone @mention the role'),
        },
        ['action'],
      ),
      run: async ({ action, role, user, place, other_role, steps, new_name, color, show_separately, mentionable }, ctx) => {
        const guild = guildOf(ctx);
        if (!guild) return 'This only works on a server.';
        const reason = why(ctx);
        const all = rolesOf(guild);
        const list = (roles) => roles.map((r, i) => `${i + 1}. ${r.name}: ${r.members.size} member(s)${r.hexColor && r.hexColor !== '#000000' ? `; ${r.hexColor}` : ''}${r.hoist ? '; shown separately' : ''}${elevated(r) ? '; has moderation powers' : ''}${r.managed ? '; belongs to a bot or integration' : ''}${r.editable ? '' : r.id === guild.members.me?.roles.highest.id ? '; my own highest role' : '; at or above my own role, so I cannot touch it'}`).join('\n');
        if (action === 'list') return all.length ? `Roles, highest first:\n${list(all)}` : 'This server has no roles besides @everyone.';
        if (!role) return 'Say which role.';

        if (action === 'create') {
          if (all.some((r) => r.name.toLowerCase() === role.trim().toLowerCase())) return `There is already a role called "${role}".`;
          const hex = hexOf(color);
          let made;
          try {
            made = await guild.roles.create({ name: role.trim().slice(0, 100), ...(hex ? { color: hex } : {}), hoist: Boolean(show_separately), mentionable: Boolean(mentionable), permissions: [], reason });
          } catch (e) {
            return refusedRole(e);
          }
          if (!user) return `Created the role "${made.name}"${hex ? ` in ${hex}` : ''}. It is a label with no powers.`;
          const m = await memberFor(user, ctx);
          if (!m) return `Created the role "${made.name}", but I do not know who "${user}" is.`;
          try {
            await m.roles.add(made, reason);
            return `Created the role "${made.name}" and gave it to ${m.displayName}.`;
          } catch (e) {
            return `Created the role "${made.name}", but could not give it to ${m.displayName}: ${refusedRole(e)}`;
          }
        }

        const found = roleNamed(guild, role);
        if (!found) return `There is no role called "${role}". Roles: ${all.map((r) => r.name).join(', ') || 'none'}.`;
        if (action === 'members') return `${found.name}: ${[...found.members.values()].map((m) => m.displayName).join(', ') || 'nobody has it'}.`;

        if (action === 'give' || action === 'take') {
          if (found.managed) return `"${found.name}" belongs to a bot or integration and cannot be handed out.`;
          if (elevated(found) && ctx.requester !== ctx.ownerId) return `Not allowed: "${found.name}" carries moderation powers, so only ${ctx.ownerName || 'the owner'} can have it given or taken.`;
          const m = await memberFor(user || 'me', ctx);
          if (!m) return `I do not know who "${user}" is on this server.`;
          const has = m.roles.cache.has(found.id);
          if (action === 'give' && has) return `${m.displayName} already has "${found.name}".`;
          if (action === 'take' && !has) return `${m.displayName} does not have "${found.name}".`;
          try {
            await (action === 'give' ? m.roles.add(found, reason) : m.roles.remove(found, reason));
          } catch (e) {
            return refusedRole(e);
          }
          return action === 'give' ? `Gave "${found.name}" to ${m.displayName}.` : `Took "${found.name}" from ${m.displayName}.`;
        }

        // edit, move, delete: for people who could do it themselves
        const may = await power(ctx, P.ManageRoles, 'Manage Roles');
        if (may.no) return may.no;
        const top = may.asker?.roles.highest;
        const beyond = (r) => !may.boss && top && r.position >= top.position;
        if (beyond(found)) return `Not done: "${found.name}" sits at or above ${whoAsked(ctx)}'s own highest role, so they cannot change it.`;
        if (!found.editable) return `Not done: "${found.name}" sits at or above my own role, so Discord will not let me. My role has to be above it.`;

        if (action === 'edit') {
          const hex = hexOf(color);
          if (color && !hex) return 'Write the colour as a hex code, like #ff8800.';
          const change = { ...(new_name?.trim() ? { name: new_name.trim().slice(0, 100) } : {}), ...(hex ? { color: hex } : {}), ...(show_separately != null ? { hoist: show_separately } : {}), ...(mentionable != null ? { mentionable } : {}) };
          if (!Object.keys(change).length) return 'Say what to change: new_name, color, show_separately or mentionable.';
          const before = found.name;
          try {
            await found.edit({ ...change, reason });
          } catch (e) {
            return refusedRole(e);
          }
          note(ctx, `You changed the role "${before}"${change.name ? ` (now "${change.name}")` : ''}`);
          return `Changed "${before}": ${Object.entries(change).map(([k, v]) => `${{ name: 'name', color: 'colour', hoist: 'shown separately', mentionable: 'mentionable' }[k]} ${v === true ? 'on' : v === false ? 'off' : v}`).join(', ')}.`;
        }

        if (action === 'delete') {
          if (found.managed) return `"${found.name}" belongs to a bot or integration and cannot be deleted.`;
          if (flat(found.name) !== flat(role) && found.id !== String(role).replace(/\D/g, '')) return `Not done: to delete a role, give its exact name. Did you mean "${found.name}"?`;
          const had = found.members.size;
          try {
            await found.delete(reason);
          } catch (e) {
            return refusedRole(e);
          }
          note(ctx, `You deleted the role "${found.name}"`);
          return `Deleted the role "${found.name}"${had ? `, which ${had} member(s) had` : ''}.`;
        }

        // move
        const other = other_role ? roleNamed(guild, other_role) : null;
        if (other_role && !other) return `There is no role called "${other_role}". Roles: ${all.map((r) => r.name).join(', ')}.`;
        const mine = guild.members.me.roles.highest;
        // neither the bot nor the person asking can put a role above their own
        const floor = all.filter((r) => r.position >= mine.position || beyond(r)).length;
        const where = place || (other ? 'above' : null);
        const order = moveInOrder(all, found.id, where, { otherId: other?.id, steps: Math.max(1, Math.round(steps || 1)), floor });
        if (typeof order === 'string') return `Not moved: ${order}.`;
        // Discord counts from the bottom, with @everyone at 0. Only what is below the bot is sent.
        const positions = order.map((r, i) => ({ role: r.id, position: order.length - i, raw: r.rawPosition })).slice(floor);
        try {
          await guild.roles.setPositions(positions.filter((p) => p.position !== p.raw).map(({ role: id, position }) => ({ role: id, position })));
        } catch (e) {
          return refusedRole(e);
        }
        const at = order.findIndex((r) => r.id === found.id);
        note(ctx, `You moved the role "${found.name}"`);
        return `Moved "${found.name}": it is now number ${at + 1} of ${order.length}, ${[order[at - 1] ? `below "${order[at - 1].name}"` : null, order[at + 1] ? `above "${order[at + 1].name}"` : null].filter(Boolean).join(' and ') || 'the only one'}.`;
      },
    },
    {
      name: 'manage_channels',
      description:
        'The server\'s channels: "create" a text channel, voice channel or category; "edit" one (new name, topic, slow mode, user limit of a voice channel); "move" it into a category, or above or below another channel; "lock" (people without a special role can no longer write there, or join if it is voice) and "unlock"; "delete" it, with everything in it, for good. The person asking needs the "Manage Channels" power. list_channels shows what there is.',
      schema: input(
        {
          action: E(['create', 'edit', 'move', 'lock', 'unlock', 'delete'], 'what to do'),
          channel: S('the channel\'s name or id (for create: the name of the new one; for delete: its exact name)'),
          kind: E(['text', 'voice', 'category'], 'for create, default text'),
          category: S('for create and move: the category to put it in ("none" takes it out)'),
          new_name: S('for edit'),
          topic: S('for create and edit: the line of text at the top of a text channel'),
          slow_mode_seconds: N('for edit: how long people wait between messages, 0 to turn it off'),
          user_limit: N('for create and edit of a voice channel: how many people fit, 0 for no limit'),
          place: E(['above', 'below'], 'for move: which side of the other channel'),
          other_channel: S('for move: the channel it goes next to'),
        },
        ['action', 'channel'],
      ),
      run: async ({ action, channel, kind, category, new_name, topic, slow_mode_seconds, user_limit, place, other_channel }, ctx) => {
        const may = await power(ctx, P.ManageChannels, 'Manage Channels');
        if (may.no) return may.no;
        const { guild } = may;
        const reason = why(ctx);
        const refused = (e) => `Discord refused (${e.message}).`;
        const none = /^(none|nenhuma?)$/i.test(String(category || '').trim());
        const parent = category && !none ? [...guild.channels.cache.values()].filter((c) => c.type === ChannelType.GuildCategory).find((c) => c.id === category || flat(c.name) === flat(category)) || [...guild.channels.cache.values()].find((c) => c.type === ChannelType.GuildCategory && flat(c.name).includes(flat(category))) : null;
        if (category && !none && !parent) return `There is no category called "${category}". Categories: ${[...guild.channels.cache.values()].filter((c) => c.type === ChannelType.GuildCategory).map((c) => c.name).join(', ') || 'none'}.`;
        const limit = user_limit != null ? Math.max(0, Math.min(99, Math.round(user_limit))) : null;

        if (action === 'create') {
          const type = { text: ChannelType.GuildText, voice: ChannelType.GuildVoice, category: ChannelType.GuildCategory }[kind || 'text'];
          try {
            const made = await guild.channels.create({ name: channel.trim().slice(0, 100), type, ...(parent && type !== ChannelType.GuildCategory ? { parent: parent.id } : {}), ...(topic && type === ChannelType.GuildText ? { topic: topic.slice(0, 1024) } : {}), ...(limit && type === ChannelType.GuildVoice ? { userLimit: limit } : {}), reason });
            note(ctx, `You created the ${kind || 'text'} channel "${made.name}"`);
            return `Created the ${kind === 'category' ? 'category' : `${kind || 'text'} channel`} "${made.name}" (${made.id})${parent ? ` in "${parent.name}"` : ''}.`;
          } catch (e) {
            return refused(e);
          }
        }
        const ch = anyChannel(ctx, channel);
        if (!ch) return `There is no channel called "${channel}". list_channels shows them.`;
        const voice = ch.type === ChannelType.GuildVoice || ch.type === ChannelType.GuildStageVoice;
        try {
          if (action === 'edit') {
            const change = { ...(new_name?.trim() ? { name: new_name.trim().slice(0, 100) } : {}), ...(topic != null && !voice ? { topic: topic.slice(0, 1024) } : {}), ...(slow_mode_seconds != null ? { rateLimitPerUser: Math.max(0, Math.min(21600, Math.round(slow_mode_seconds))) } : {}), ...(limit != null && voice ? { userLimit: limit } : {}) };
            if (!Object.keys(change).length) return 'Say what to change: new_name, topic, slow_mode_seconds, or user_limit for a voice channel.';
            const before = ch.name;
            await ch.edit({ ...change, reason });
            note(ctx, `You changed the channel "${before}"`);
            return `Changed "${before}": ${Object.entries(change).map(([k, v]) => `${{ name: 'name', topic: 'topic', rateLimitPerUser: 'slow mode (seconds)', userLimit: 'user limit' }[k]} ${v === '' ? 'cleared' : v}`).join(', ')}.`;
          }
          if (action === 'move') {
            const other = other_channel ? anyChannel(ctx, other_channel) : null;
            if (other_channel && !other) return `There is no channel called "${other_channel}".`;
            if (!other && !category) return 'Say where: a category, or above or below another channel.';
            const wanted = other ? other.parentId ?? null : none ? null : parent?.id;
            if (ch.type !== ChannelType.GuildCategory && wanted !== undefined && (ch.parentId ?? null) !== wanted) await ch.setParent(wanted, { lockPermissions: false, reason });
            if (other) {
              // discord.js takes the place among the channels it sits with, counted without the one being moved
              const beside = [...guild.channels.cache.values()].filter((c) => c.id !== ch.id && (c.parentId ?? null) === (other.parentId ?? null) && !c.isThread?.() && (c.type === ChannelType.GuildCategory) === (ch.type === ChannelType.GuildCategory) && Boolean(c.isVoiceBased?.()) === Boolean(ch.isVoiceBased?.())).sort((a, b) => a.rawPosition - b.rawPosition);
              const i = beside.findIndex((c) => c.id === other.id);
              if (i < 0) return `${wanted !== undefined ? `"${ch.name}" is now in the same place as "${other.name}", but ` : ''}Discord keeps text channels above voice channels, so it cannot sit right next to it.`;
              await ch.setPosition(place === 'below' ? i + 1 : i, { reason });
            }
            note(ctx, `You moved the channel "${ch.name}"`);
            return `Moved "${ch.name}"${other ? ` ${place === 'below' ? 'below' : 'above'} "${other.name}"` : none ? ' out of its category' : ` into "${parent.name}"`}.`;
          }
          if (action === 'lock' || action === 'unlock') {
            const shut = action === 'lock';
            // null hands the decision back to the server's normal rules
            await ch.permissionOverwrites.edit(guild.roles.everyone, voice ? { Connect: shut ? false : null } : { SendMessages: shut ? false : null }, { reason });
            note(ctx, `You ${shut ? 'locked' : 'unlocked'} the channel "${ch.name}"`);
            return shut ? `Locked "${ch.name}": only people whose role allows it, or who can manage the server, can ${voice ? 'join' : 'write'}.` : `Unlocked "${ch.name}".`;
          }
          if (action === 'delete') {
            if (flat(ch.name) !== flat(channel) && ch.id !== String(channel).replace(/\D/g, '')) return `Not done: to delete a channel, give its exact name. Did you mean "${ch.name}"?`;
            if (ctx.session?.channelId === ch.id) return 'Not done: that is the voice channel of the call you are in.';
            if (ctx.channel?.id === ch.id) return 'Not done: that is the channel this conversation is in.';
            await ch.delete(reason);
            note(ctx, `You deleted the channel "${ch.name}"`);
            return `Deleted the ${KINDS[ch.type] || ''} channel "${ch.name}". That cannot be undone.`;
          }
        } catch (e) {
          return refused(e);
        }
        return 'Actions: create, edit, move, lock, unlock, delete.';
      },
    },
    {
      name: 'manage_messages',
      description:
        'Tidy a text channel: "pin" or "unpin" a message, list what is "pinned", or "clear" the latest messages, all of them or only one person\'s (up to 100, none older than 14 days). Clearing deletes for good and needs the person asking to have the "Manage Messages" power; anyone may clear what they wrote themself.',
      schema: input(
        {
          action: E(['pin', 'unpin', 'pinned', 'clear'], 'what to do'),
          message_id: S('for pin and unpin: the message id, or "latest"'),
          count: N('for clear: how many messages to delete, 1 to 100'),
          user: S('for clear: only this person\'s messages'),
          channel: S('channel name or id; omit for the current one'),
        },
        ['action'],
      ),
      run: async ({ action, message_id, count, user, channel }, ctx) => {
        const ch = channelOf(ctx, channel);
        if (action === 'pinned') {
          const got = await (ch.messages.fetchPins ? ch.messages.fetchPins() : ch.messages.fetchPinned());
          const pins = (got.items ? got.items.map((p) => p.message) : [...got.values()]).slice(0, 25);
          return pins.length ? `Pinned in #${ch.name || 'here'}:\n${pins.map((m) => `- [${dateTime(m.createdTimestamp)}] ${m.member?.displayName || m.author.username}: ${truncate(m.content || '(no text)', 240)} (msg ${m.id})`).join('\n')}` : 'Nothing is pinned there.';
        }
        if (action === 'pin' || action === 'unpin') {
          if (!message_id) return 'Say which message.';
          const m = message_id === 'latest' ? (await ch.messages.fetch({ limit: 5 })).find((x) => !x.system) : await fetchMessage(ch, String(message_id).split('/').pop());
          if (!m) return 'There is no message there.';
          try {
            await (action === 'pin' ? m.pin(why(ctx)) : m.unpin(why(ctx)));
          } catch (e) {
            return `Discord refused (${e.message}). I need the permission to pin messages there.`;
          }
          return `${action === 'pin' ? 'Pinned' : 'Unpinned'} the message by ${m.member?.displayName || m.author.username}: "${truncate(m.content || '(no text)', 120)}".`;
        }
        if (!ch.guild) return 'Only a server channel can be cleared.';
        const target = user ? await memberFor(user, ctx) : null;
        if (user && !target) return unknownPerson(ctx, user);
        if (target?.id !== ctx.requester || !ctx.requester) {
          const may = await power(ctx, P.ManageMessages, 'Manage Messages', ch);
          if (may.no) return may.no;
        }
        if (!count) return 'Say how many messages to delete.';
        const n = Math.max(1, Math.min(100, Math.round(count)));
        const recent = [...(await ch.messages.fetch({ limit: 100 })).values()].filter((m) => Date.now() - m.createdTimestamp < 14 * DAY - 60000 && !m.pinned && (!target || m.author.id === target.id)).slice(0, n);
        if (!recent.length) return 'There is nothing there to delete (messages older than 14 days and pinned ones are left alone).';
        let gone;
        try {
          gone = recent.length === 1 ? (await recent[0].delete(), 1) : (await ch.bulkDelete(recent, true)).size;
        } catch (e) {
          return `Discord refused (${e.message}). I need the "Manage Messages" permission there.`;
        }
        note(ctx, `You deleted ${gone} message(s)${target ? ` by ${target.displayName}` : ''} in #${ch.name}`);
        return `Deleted ${gone} message(s)${target ? ` by ${target.displayName}` : ''} in #${ch.name}. Pinned ones were left.`;
      },
    },
    {
      name: 'manage_emojis',
      description:
        'The server\'s own emojis: "list" them, "add" one from a picture (a link, "latest", "msg:<channel>/<message>", or a file you made: anything view_image takes; small and square works best), "rename" or "delete" one. Changing them needs the person asking to have the "Manage Expressions" power.',
      schema: input({ action: E(['list', 'add', 'rename', 'delete'], 'what to do'), name: S('the emoji\'s name: letters, digits and _'), image: S('for add: the picture'), new_name: S('for rename') }, ['action']),
      run: async ({ action, name, image, new_name }, ctx) => {
        const guild = guildOf(ctx);
        const clean = (v) => String(v || '').replace(/^:|:$/g, '').normalize('NFD').replace(/[^A-Za-z0-9_]+/g, '').slice(0, 32);
        const all = [...guild.emojis.cache.values()];
        if (action === 'list') return all.length ? `${all.length} emojis (write one in a message as shown): ${all.slice(0, 120).map((e) => `${e.name} ${e}`).join(', ')}` : 'This server has no emojis of its own.';
        const may = await power(ctx, P.ManageGuildExpressions, 'Manage Expressions');
        if (may.no) return may.no;
        const label = clean(name);
        if (label.length < 2) return 'Give it a name of at least two letters.';
        try {
          if (action === 'add') {
            if (!image) return 'Say which picture.';
            const [pic] = await picturesOf(image, ctx);
            // Discord serves its own pictures at any size: 128 is all an emoji shows
            const from = pic.path || (/(?:cdn|media)\.discordapp\.(?:com|net)\/(?:avatars|icons|emojis|guilds)/.test(pic.url) ? pic.url.replace(/([?&]size=)\d+/, '$1128') : pic.url);
            const made = await guild.emojis.create({ attachment: from, name: label, reason: why(ctx) });
            return `Added the emoji ${made} (:${made.name}:).`;
          }
          const hit = all.find((e) => e.name === label) || all.find((e) => e.name.toLowerCase() === label.toLowerCase());
          if (!hit) return `There is no emoji called "${name}".`;
          if (action === 'rename') {
            if (clean(new_name).length < 2) return 'Say the new name.';
            await hit.edit({ name: clean(new_name), reason: why(ctx) });
            return `Renamed :${label}: to :${clean(new_name)}:.`;
          }
          await hit.delete(why(ctx));
          return `Deleted the emoji :${hit.name}:.`;
        } catch (e) {
          return `Discord refused (${e.message}).${action === 'add' ? ' An emoji picture has to be a PNG, JPG or GIF under 256 KB: edit_image can make a 128 by 128 one first.' : ''}`;
        }
      },
    },
    {
      name: 'server_events',
      description:
        'Events on the server\'s calendar ("marca jogatina sábado às 21h"): "list" what is coming, who is interested; "create" one, in a voice channel or anywhere else; "cancel" one. Discord reminds the people interested when it starts. Creating and cancelling need the person asking to have the "Manage Events" power.',
      schema: input(
        {
          action: E(['list', 'create', 'cancel'], 'what to do'),
          name: S('the event\'s name'),
          start: S('for create: when, as YYYY-MM-DD HH:MM'),
          minutes: N('for create: how long, default 120'),
          where: S('for create: a voice channel, or a place in words; omit for the call you are in'),
          description: S('for create: what it is about'),
        },
        ['action'],
      ),
      run: async ({ action, name, start, minutes, where, description }, ctx) => {
        const guild = guildOf(ctx);
        const all = [...(await guild.scheduledEvents.fetch({ withUserCount: true })).values()].filter((e) => e.scheduledStartTimestamp > Date.now() - DAY).sort((a, b) => a.scheduledStartTimestamp - b.scheduledStartTimestamp);
        if (action === 'list') {
          if (!all.length) return 'Nothing is on the calendar.';
          const lines = [];
          for (const e of all.slice(0, 10)) {
            const who = await e.fetchSubscribers({ limit: 30 }).catch(() => null);
            lines.push(`- ${e.name}: ${dateTime(e.scheduledStartTimestamp)}, ${e.channel?.name || e.entityMetadata?.location || 'place not said'}${who?.size ? `; interested: ${[...who.values()].map((s) => guild.members.cache.get(s.user.id)?.displayName || s.user.username).join(', ')}` : ''}${e.description ? `; ${truncate(e.description, 200)}` : ''}`);
          }
          return lines.join('\n');
        }
        const may = await power(ctx, P.ManageEvents, 'Manage Events');
        if (may.no) return may.no;
        if (!name) return 'Say the name of the event.';
        if (action === 'cancel') {
          const hit = all.find((e) => flat(e.name) === flat(name)) || all.find((e) => flat(e.name).includes(flat(name)));
          if (!hit) return `There is no event called "${name}". Coming up: ${all.map((e) => e.name).join(', ') || 'nothing'}.`;
          await guild.scheduledEvents.delete(hit.id);
          return `Cancelled "${hit.name}" (${dateTime(hit.scheduledStartTimestamp)}).`;
        }
        const at = moment(start);
        if (!at) return 'Write the start as YYYY-MM-DD HH:MM.';
        if (at < Date.now() + 60000) return `${start} is already in the past.`;
        const place = where ? anyChannel(ctx, where) : guild.members.me?.voice?.channel;
        const voice = place?.isVoiceBased?.() ? place : null;
        if (!voice && !where) return 'Say where: a voice channel, or a place in words.';
        const end = at + Math.max(5, Math.round(minutes || 120)) * 60000;
        try {
          const e = await guild.scheduledEvents.create({
            name: name.slice(0, 100), scheduledStartTime: at, scheduledEndTime: end, privacyLevel: GuildScheduledEventPrivacyLevel.GuildOnly, ...(description ? { description: description.slice(0, 1000) } : {}), reason: why(ctx),
            ...(voice ? { entityType: GuildScheduledEventEntityType.Voice, channel: voice.id } : { entityType: GuildScheduledEventEntityType.External, entityMetadata: { location: String(where).slice(0, 100) } }),
          });
          return `Put "${e.name}" on the calendar: ${dateTime(at)}, ${voice ? voice.name : where}. Link: ${e.url}`;
        } catch (e) {
          return `Discord refused (${e.message}). I need the "Create Events" and "Manage Events" permissions.`;
        }
      },
    },
    {
      name: 'create_invite',
      description: 'Make an invite link to this server, for a channel (the current voice call by default). Give the link in the text chat or a private message, not out loud.',
      schema: input({ channel: S('the channel it opens; omit for the call or the current channel'), hours: N('how long it works, default 24, 0 for ever'), uses: N('how many people can use it, 0 for no limit (default)') }),
      run: async ({ channel, hours, uses }, ctx) => {
        const guild = guildOf(ctx);
        const ch = channel ? anyChannel(ctx, channel) : guild.members.me?.voice?.channel || (ctx.channel?.guild ? ctx.channel : null);
        if (!ch) return channel ? `There is no channel called "${channel}".` : 'Say which channel.';
        const may = await power(ctx, P.CreateInstantInvite, 'Create Invite', ch);
        if (may.no) return may.no;
        const h2 = hours == null ? 24 : Math.max(0, Math.min(168, hours));
        const inv = await ch.createInvite({ maxAge: Math.round(h2 * 3600), maxUses: Math.max(0, Math.min(100, Math.round(uses || 0))), unique: true, reason: why(ctx) });
        return `${inv.url} (opens "${ch.name}"; ${h2 ? `works for ${humanDuration(h2 * 3600000)}` : 'never expires'}${uses ? `, ${uses} use(s)` : ''})`;
      },
    },
    {
      name: 'server_info',
      description: 'This server at a glance: how old it is, who owns it, how many people, boosts, channels, roles and emojis, who joined last, and what you are allowed to do in it.',
      schema: input({}),
      run: async (_, ctx) => {
        const guild = guildOf(ctx);
        if (!guild) return 'This only works on a server.';
        const people = [...guild.members.cache.values()];
        const humans = people.filter((m) => !m.user.bot);
        const kinds = {};
        for (const c of guild.channels.cache.values()) if (KINDS[c.type]) kinds[KINDS[c.type]] = (kinds[KINDS[c.type]] || 0) + 1;
        const last = humans.filter((m) => m.joinedTimestamp).sort((a, b) => b.joinedTimestamp - a.joinedTimestamp).slice(0, 5);
        const first = humans.filter((m) => m.joinedTimestamp).sort((a, b) => a.joinedTimestamp - b.joinedTimestamp).slice(0, 5);
        const me = guild.members.me;
        const powers = { 'Manage Roles': P.ManageRoles, 'Manage Channels': P.ManageChannels, 'Manage Messages': P.ManageMessages, 'Manage Nicknames': P.ManageNicknames, 'Manage Expressions': P.ManageGuildExpressions, 'Manage Events': P.ManageEvents, 'Move Members': P.MoveMembers, 'Mute Members': P.MuteMembers, 'Deafen Members': P.DeafenMembers, 'Timeout Members': P.ModerateMembers, 'Kick Members': P.KickMembers, 'Ban Members': P.BanMembers, 'View Audit Log': P.ViewAuditLog, 'Create Invite': P.CreateInstantInvite };
        const [can, cannot] = [true, false].map((want) => Object.entries(powers).filter(([, f]) => Boolean(me?.permissions.has(f)) === want).map(([n]) => n));
        const names = (list) => list.map((m) => `${m.displayName} (${dayStamp(m.joinedTimestamp)})`).join(', ');
        return [
          `${guild.name}: made on ${dayStamp(guild.createdTimestamp)}, owned by ${guild.members.cache.get(guild.ownerId)?.displayName || guild.ownerId}`,
          guild.description ? `description: ${guild.description}` : null,
          `${guild.memberCount} members (${people.length - humans.length} of them bots that I can see); ${humans.filter((m) => m.presence && m.presence.status !== 'offline').length} people online; ${humans.filter((m) => m.voice?.channelId).length} in voice`,
          `boosts: ${guild.premiumSubscriptionCount || 0} (level ${guild.premiumTier || 0})`,
          `channels: ${Object.entries(kinds).map(([k, n]) => `${n} ${k}`).join(', ')}; ${rolesOf(guild).length} roles; ${guild.emojis.cache.size} emojis`,
          `first to join: ${names(first)}`,
          `last to join: ${names(last)}`,
          `${cfg.name} can: ${can.join(', ') || 'nothing special'}${cannot.length ? `. Cannot, until someone gives my role the permission: ${cannot.join(', ')}` : ''}`,
        ].filter(Boolean).join('\n');
      },
    },
  ];
}
