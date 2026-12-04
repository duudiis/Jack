// Browser tools: Jack's own Chrome, for pages that need clicking, typing or looking at.

import { truncate } from '../util.js';
import { B, E, input, N, S } from './registry.js';

export function browserTools(app) {
  const browser = app.browser;
  return [
    {
      name: 'browser_open',
      narrate: true,
      description:
        'Open a web address in your own browser (a real Chrome that runs pages fully, with JavaScript). You get the page\'s title and text, and a numbered list of everything you can press or type into. Use the browser when a page has to be used rather than just read: sites that load their content with scripts, searching inside a site, clicking through results, filling a form, checking how something looks. For a plain article, read_webpage is quicker. The browser keeps its page between calls, so carry on with browser_act and browser_view.',
      schema: input({ url: S('the address to open') }, ['url']),
      run: async ({ url }) => {
        const page = await browser.goto(url);
        app.memory?.noteLink({ url: /^https?:/i.test(url) ? url : `https://${url}` }); // kept, so it can be found again later
        return page;
      },
    },
    {
      name: 'browser_act',
      narrate: true,
      description:
        'Do something on the page that is open in your browser, then get the page as it is afterwards (text and a fresh numbered list). Actions: "click" an element; "type" text into a field (replaces what is there; submit true presses Enter after, which is how most searches are sent); "choose" an option of a dropdown by its text; "hover" over an element; "press" a key (Enter, Escape, Tab, ArrowDown, PageDown...); "scroll" up, down, top or bottom; "back", "forward", "reload". Elements are named by their number in the latest list: numbers change whenever the page does, so always use the list from your last browser call.',
      schema: input(
        {
          action: E(['click', 'type', 'choose', 'hover', 'press', 'scroll', 'back', 'forward', 'reload'], 'what to do'),
          target: N('the number of the element, for click, type, choose and hover'),
          text: S('what to type, or the option to choose'),
          submit: B('for type: press Enter afterwards'),
          key: S('for press: the key'),
          direction: E(['down', 'up', 'top', 'bottom'], 'for scroll, default down'),
        },
        ['action'],
      ),
      run: async (a) => {
        if (['click', 'type', 'choose', 'hover'].includes(a.action) && !a.target) return `"${a.action}" needs the number of an element (target).`;
        if (!browser.open) return 'No page is open in your browser yet: start with browser_open.';
        return browser.act(a);
      },
    },
    {
      name: 'browser_view',
      narrate: true,
      description:
        'Look at or read the page open in your browser. "screenshot" shows you the page as it looks right now, as a picture, with each element\'s number drawn on it: use it for anything visual (a layout, a chart, a map, a picture, a video frame, where things are on the page) or when the text list does not explain the page. "text" gives more of the page\'s text than the short excerpt the other browser tools return. share true also posts the screenshot in the text chat so the others can see what you see.',
      schema: input(
        { what: E(['screenshot', 'text'], 'default screenshot'), full_page: B('screenshot the whole page from top to bottom instead of what is on screen'), share: B('also post the screenshot in the text chat'), from: N('for text: start at this character, to read further into a long page') },
        [],
      ),
      run: async ({ what, full_page, share, from }, ctx) => {
        if (!browser.open) return 'No page is open in your browser yet: start with browser_open.';
        if (what === 'text') return browser.text({ from: Math.max(0, Math.round(from || 0)) });
        const { buffer, text } = await browser.screenshot({ fullPage: Boolean(full_page) });
        let shared = '';
        if (share) {
          if (!ctx.channel) shared = ' There is no text channel here to post it in.';
          else {
            // posted clean, without the numbers: those are only for you
            const clean = await browser.screenshot({ fullPage: Boolean(full_page), numbers: false });
            const sent = await ctx.channel.send({ files: [{ attachment: clean.buffer, name: 'page.jpg' }], allowedMentions: { parse: [] } });
            app.archiveMessage?.(sent, app.session?.guildId === sent.guildId ? app.session.id : null);
            shared = ` Posted in #${ctx.channel.name} as well.`;
          }
        }
        return { text: `This is the page as it looks now${full_page ? ' (the whole page)' : ', with element numbers drawn in yellow'}.${shared}\n${truncate(text, 3500)}`, images: [{ mediaType: 'image/jpeg', data: buffer.toString('base64') }] };
      },
    },
    {
      name: 'browser_close',
      description: 'Close your browser when you are done with it. It also closes by itself after a while unused.',
      schema: input({}),
      run: async () => ((await browser.close('closed by request')) ? 'Browser closed.' : 'The browser was not open.'),
    },
  ];
}
