// Links people post are kept in memory with the page's title and opening words, fetched once in the
// background, so they can be found later by what they are about and not only by their address.

import { readWebpage } from './tools/web.js';
import { truncate } from './util.js';

export function watchLinks(memory) {
  const tried = new Set();
  let busy = 0;
  memory.onLink = (url) => {
    if (tried.has(url) || busy >= 3) return;
    tried.add(url);
    busy++;
    readWebpage(url, 400)
      .then((page) => {
        const title = truncate(String(page.title || '').replace(/\s+/g, ' ').trim(), 160);
        const about = truncate(String(page.text || '').replace(/\s+/g, ' ').trim(), 220);
        if (title || about) memory.noteLink({ url, title: title || null, about: about || null });
        return memory.embedPending(8);
      })
      .catch(() => {}) // a page that cannot be read is still kept by its address
      .finally(() => {
        busy--;
      });
  };
}
