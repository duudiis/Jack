// Pictures inside a conversation. A picture is {mediaType, data} with data in base64, attached
// to a user turn (`images`) or to a tool result (`images`).

import { cfg } from '../config.js';

/** Shown in place of a picture that is no longer sent. */
export const GONE = '[a picture that was here is no longer attached; look at it again if you need it]';

const picturesOf = (conversation) => {
  const all = [];
  for (const item of conversation) {
    if (item.images) all.push(...item.images);
    for (const r of item.results || []) if (r.images) all.push(...r.images);
  }
  return all;
};

/** The pictures still sent with every request: all of them, except the ones retireImages let go of. */
export function keptImages(conversation) {
  return new Set(picturesOf(conversation).filter((img) => !img.gone));
}

/**
 * Lets go of all but the most recent pictures: each one is uploaded again with every request, so a
 * call full of pictures would get slower and dearer. An older one becomes a note.
 *
 * This changes what earlier messages look like, and a model's saved reasoning is tied to the exact
 * conversation it was written in: changing the past under it makes the next request fail. So this
 * is only called between turns, never in the middle of a run of tool steps, and the reasoning saved
 * in the messages so far is dropped along with the pictures (what was said and done stays).
 * @returns whether anything changed
 */
export function retireImages(conversation, keep = cfg.context?.keepImages ?? 4) {
  const all = picturesOf(conversation);
  let changed = false;
  for (const img of all.slice(0, Math.max(0, all.length - keep))) {
    if (img.gone) continue;
    img.gone = true;
    img.data = ''; // nothing sends it any more
    changed = true;
  }
  if (changed) for (const item of conversation) if (item.role === 'assistant' && item.native) item.noThinking = true;
  return changed;
}
