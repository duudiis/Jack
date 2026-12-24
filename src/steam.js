// Steam: everything Jack can find out from it. People's accounts (library, profile, reviews,
// screenshots, comments, wishlist, achievements), the store (search, game pages, tags, prices,
// review scores), and what someone's library says about the games they like.
//
// The Web API needs STEAM_API_KEY in .env (free: https://steamcommunity.com/dev/apikey). The store
// and the public community pages need no key. What a person hides on their Steam profile stays
// hidden here too.

import { cfg } from './config.js';
import { decodeEntities } from './tools/web.js';
import { logger } from './util.js';

const log = logger('steam');
const API = 'https://api.steampowered.com';
const STORE = 'https://store.steampowered.com';
const COMMUNITY = 'https://steamcommunity.com';
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9' };
const DAY = 86400000;

// Steam's "number of players" category ids
export const PLAYERS = { 2: 'single-player', 1: 'multiplayer', 9: 'co-op', 38: 'online co-op', 39: 'split-screen co-op', 48: 'LAN co-op', 49: 'PvP', 36: 'online PvP', 37: 'split-screen PvP', 47: 'LAN PvP', 20: 'MMO', 27: 'cross-platform multiplayer' };
const MULTI = new Set([1, 36, 37, 27, 49, 47, 20]);
const COOP = new Set([9, 38, 39, 48]);
// tags that say how a game is played rather than what kind of game it is: counted as modes, not as taste
const MODE_TAGS = new Set(['Singleplayer', 'Multiplayer', 'Co-op', 'Online Co-Op', 'Local Co-Op', 'Local Multiplayer', 'PvP', 'PvE', 'Massively Multiplayer', 'Co-op Campaign', 'Split Screen', '4 Player Local', 'Team-Based']);
// tags nearly every game has: they say little about someone's taste
const GENERIC_TAGS = new Set(['Indie', 'Action', 'Adventure', 'Casual', '2D', '3D', 'Free to Play', 'Early Access', 'Great Soundtrack', 'Atmospheric', 'Story Rich', 'Funny', 'Colorful', 'Controller', 'Moddable', 'Difficult', 'Realistic', 'First-Person', 'Third Person']);

const strip = (html) => decodeEntities(String(html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ' ')).replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
// reviews are written with Steam's own [b] and [h1] marks, and some are walls of drawn characters
const plain = (s) => String(s || '').replace(/\[\/?[a-z0-9*]+(?:=[^\]]*)?\]/gi, ' ').replace(/([^\p{L}\p{N}\s])\1{5,}/gu, '$1').replace(/\s+/g, ' ').trim();
// the review service names filters by number, and languages by its own names
const REVIEW_ORDER = { helpful: null, recent: 1, funny: 3 };
export const REVIEW_LANGUAGES = { portuguese: ['brazilian', 'portuguese'], english: ['english'], spanish: ['latam', 'spanish'], any: ['all'] };
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

export class Steam {
  constructor(memory) {
    this.memory = memory;
    this.cache = new Map(); // short-lived: the same list is often asked for several times in one answer
    this.now = new Map(); // user id -> {game, at}: what linked people are playing, as last seen on Steam
  }

  get key() {
    return process.env.STEAM_API_KEY || '';
  }

  get country() {
    return cfg.steam?.country || 'BR';
  }

  async api(path, params = {}) {
    if (!this.key) throw new Error('Steam is not set up: the owner has to put STEAM_API_KEY in .env (free at steamcommunity.com/dev/apikey)');
    const url = `${API}/${path}/?${new URLSearchParams({ key: this.key, format: 'json', ...params })}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(12000) });
    if (r.status === 401 || r.status === 403) {
      const err = new Error('private');
      err.private = true;
      throw err;
    }
    if (!r.ok) throw new Error(`Steam answered ${r.status}`);
    return r.json();
  }

  /** A public store or community address, as text. */
  async page(url) {
    const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(12000) });
    if (!r.ok) throw new Error(`Steam answered ${r.status}`);
    return r.text();
  }

  async cached(key, ttlMs, fn) {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    const value = await fn();
    this.cache.set(key, { at: Date.now(), value });
    return value;
  }

  stored(service, id, maxAgeMs) {
    const row = this.memory.db.get('SELECT data, fetched_at FROM store_apps WHERE service = ? AND app_id = ?', service, String(id));
    if (!row || Date.now() - row.fetched_at > maxAgeMs) return null;
    try {
      return JSON.parse(row.data);
    } catch {
      return null;
    }
  }

  store(service, id, name, data) {
    this.memory.db.run('INSERT OR REPLACE INTO store_apps (service, app_id, name, data, fetched_at) VALUES (?, ?, ?, ?, ?)', service, String(id), name || null, JSON.stringify(data), Date.now());
  }

  linked(userId) {
    return this.memory.account(userId, 'steam');
  }

  // ------------------------------------------------------------------ accounts

  /** A 17-digit id, a profile link or a custom name -> the 64-bit Steam id. */
  async resolve(ref) {
    const s = String(ref || '').trim().replace(/\/+$/, '');
    const id = s.match(/(?:profiles\/)?(\d{17})$/);
    if (id) return id[1];
    const vanity = (s.match(/steamcommunity\.com\/id\/([^/?#]+)/i) || [])[1] || s.replace(/^@/, '');
    if (!/^[\w.-]{2,64}$/.test(vanity)) return null;
    const j = await this.api('ISteamUser/ResolveVanityURL/v1', { vanityurl: vanity });
    return j.response?.success === 1 ? j.response.steamid : null;
  }

  async summaries(ids) {
    const out = [];
    for (let i = 0; i < ids.length; i += 100) {
      const j = await this.api('ISteamUser/GetPlayerSummaries/v2', { steamids: ids.slice(i, i + 100).join(',') });
      out.push(...(j.response?.players || []));
    }
    return out;
  }

  /** Owned games with playtime in minutes, or null when the profile hides them. */
  ownedGames(steamId) {
    return this.cached(`games:${steamId}`, 10 * 60000, async () => {
      try {
        const j = await this.api('IPlayerService/GetOwnedGames/v1', { steamid: steamId, include_appinfo: 1, include_played_free_games: 1 });
        if (!j.response || j.response.game_count === undefined) return null;
        return (j.response.games || []).map((g) => ({ appid: g.appid, name: g.name, minutes: g.playtime_forever || 0, recent: g.playtime_2weeks || 0, last: (g.rtime_last_played || 0) * 1000 }));
      } catch (e) {
        if (e.private) return null;
        throw e;
      }
    });
  }

  async level(steamId) {
    try {
      return (await this.api('IPlayerService/GetSteamLevel/v1', { steamid: steamId })).response?.player_level ?? null;
    } catch {
      return null;
    }
  }

  async bans(steamId) {
    try {
      return (await this.api('ISteamUser/GetPlayerBans/v1', { steamids: steamId })).players?.[0] || null;
    } catch {
      return null;
    }
  }

  /** The public profile page's own words: real name, location, bio, member since, groups. */
  async profilePage(steamId) {
    try {
      const xml = await this.page(`${COMMUNITY}/profiles/${steamId}/?xml=1`);
      const tag = (name) => strip((xml.match(new RegExp(`<${name}>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${name}>`)) || [])[1] || '');
      const groups = [...xml.matchAll(/<groupName>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/groupName>/g)].map((m) => strip(m[1])).filter(Boolean);
      const bio = tag('summary');
      return { privacy: tag('privacyState'), realName: tag('realname'), location: tag('location'), headline: tag('headline'), memberSince: tag('memberSince'), bio: /^No information given\.?$/i.test(bio) ? '' : bio, groups, customUrl: tag('customURL') };
    } catch (e) {
      log.debug(`profile page of ${steamId} failed: ${e.message}`);
      return null;
    }
  }

  /** [{appid, priority, added}], most wanted first; null when hidden. */
  async wishlist(steamId) {
    try {
      const items = (await this.api('IWishlistService/GetWishlist/v1', { steamid: steamId })).response?.items;
      if (!items) return [];
      const rank = (i) => (i.priority > 0 ? i.priority : 1e9); // 0 means "not ranked"
      return items.map((i) => ({ appid: i.appid, priority: i.priority || 0, added: (i.date_added || 0) * 1000 })).sort((a, b) => rank(a) - rank(b) || b.added - a.added);
    } catch (e) {
      if (e.private) return null;
      throw e;
    }
  }

  /** Their uploaded screenshots, newest first. */
  async screenshots(steamId, { count = 6, appid = 0, page = 1 } = {}) {
    const j = await this.api('IPublishedFileService/GetUserFiles/v1', { steamid: steamId, appid, numperpage: count, page, filetype: 4, return_short_description: 1 });
    const files = j.response?.publishedfiledetails || [];
    return { total: j.response?.total || 0, items: files.map((f) => ({ url: f.file_url || f.preview_url, preview: f.preview_url || null, game: f.app_name || '', caption: f.short_description || f.title || '', at: (f.time_created || 0) * 1000, views: f.views || 0 })).filter((f) => f.url) };
  }

  /** The reviews they wrote, from their public profile (10 per page). */
  async reviews(steamId, page = 1) {
    const html = await this.page(`${COMMUNITY}/profiles/${steamId}/recommended/?p=${page}`);
    const total = Number((html.match(/of\s+([\d,.]+)\s+entries/) || [])[1]?.replace(/[,.]/g, '')) || null;
    const items = [];
    const boxes = html.split('<div class="review_box_content');
    for (const [i, box] of boxes.entries()) {
      if (!i) continue;
      const pick = (re) => strip((box.match(re) || [])[1] || '');
      const appid = Number((box.match(/steamcommunity\.com\/app\/(\d+)/) || [])[1]) || null;
      if (!appid) continue;
      items.push({
        appid,
        recommended: !/Not Recommended/i.test(pick(/class="title"[^>]*>([\s\S]*?)<\/div>/)),
        hours: pick(/class="hours"[^>]*>([\s\S]*?)<\/div>/),
        posted: pick(/class="posted"[^>]*>([\s\S]*?)<\/div>/).replace(/^Posted\s*/i, '').replace(/\.$/, ''),
        text: pick(/class="content\s*"[^>]*>([\s\S]*?)<\/div>/),
        // "10 people found this review helpful" is written just before the review it belongs to
        votes: [...boxes[i - 1].matchAll(/([\d,]+) (?:people|person) found this review (helpful|funny)/g)].map((m) => `${m[1]} ${m[2]}`).join(', '),
      });
    }
    return { total: total ?? items.length, items };
  }

  /** What one person wrote about one game, or null. */
  reviewOf(steamId, appid) {
    return this.cached(`review:${steamId}:${appid}`, 30 * 60000, async () => {
      const html = await this.page(`${COMMUNITY}/profiles/${steamId}/recommended/${appid}/`);
      const pick = (re) => strip((html.match(re) || [])[1] || '');
      const text = pick(/<div id="ReviewText">([\s\S]*?)<\/div>/);
      if (!text) return null;
      const head = strip((html.match(/id="ReviewTitle">([\s\S]*?)<div id="ReviewText">/) || [])[1] || '');
      const bar = pick(/class="ratingBar">([\s\S]*?)<\/div>/);
      return {
        appid: Number(appid),
        recommended: !/Not Recommended/i.test(head),
        hours: (head.match(/[\d.,]+ hrs on record(?: \([^)]*\))?/) || [])[0] || '',
        posted: (head.match(/Posted:\s*([^\n]+)/) || [])[1]?.trim() || '',
        text,
        votes: [...bar.matchAll(/([\d,]+) (?:people|person) found this review (helpful|funny)/g)].map((m) => `${m[1]} ${m[2]}`).join(', '),
      };
    });
  }

  /**
   * What only the profile page itself shows: how many of each thing they have, their favourite
   * badge, and the showcases they chose to put there, as text.
   */
  async showcases(steamId) {
    const html = (await this.page(`${COMMUNITY}/profiles/${steamId}`)).replace(/<script[\s\S]*?<\/script>|<!--[\s\S]*?-->/g, ' ');
    const line = (s) => strip(s).replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ').trim();
    const counts = [...html.matchAll(/class="count_link_label">([\s\S]*?)<\/span>[\s\S]{0,60}?class="profile_count_link_total">([\s\S]*?)<\/span>/g)].map((m) => [line(m[1]), line(m[2])]).filter(([, n]) => n);
    const badge = line((html.match(/class="favorite_badge_description">[\s\S]*?class="name[^"]*">([\s\S]*?)<\/div>/) || [])[1] || '');
    const shown = html.split(/<div[^>]*class="profile_customization">/).slice(1).map((part) => {
      const head = part.match(/profile_customization_header[^>]*>([\s\S]*?)<div class="profile_customization_block[^>]*>/);
      // names that are only in tooltips and picture titles count as well: an item or achievement showcase is all pictures
      const hints = [...part.matchAll(/(?:data-tooltip-(?:text|html)|title|alt)="([^"]{2,200})"/g)].map((m) => line(decodeEntities(m[1])));
      const text = line(part.slice(head ? head.index + head[0].length : 0).split(/class="profile_(?:customization|comment|rightcol)/)[0].replace(/<[^>]*$/, ''));
      return { title: line(head?.[1] || '').slice(0, 80), text, hints: [...new Set(hints)].filter((h) => h && !text.includes(h)).slice(0, 12) };
    });
    return { counts, badge, shown: shown.filter((s) => s.title && !/^Recent Activity/i.test(s.title) && (s.text || s.hints.length)) };
  }

  /** The comments other people left on their profile, newest first. */
  async comments(steamId, count = 10) {
    const j = JSON.parse(await this.page(`${COMMUNITY}/comment/Profile/render/${steamId}/-1/?start=0&count=${count}`));
    const items = String(j.comments_html || '').split('commentthread_comment responsive_body_text').slice(1).map((c) => ({
      author: strip((c.match(/<bdi>([\s\S]*?)<\/bdi>/) || [])[1] || ''),
      at: Number((c.match(/data-timestamp="(\d+)"/) || [])[1] || 0) * 1000,
      text: strip((c.match(/class="commentthread_comment_text"[^>]*>([\s\S]*?)<\/div>/) || [])[1] || ''),
    }));
    return { total: j.total_count || items.length, items: items.filter((c) => c.text) };
  }

  /** Achievements in one game: {done, total, list} or null when the game has none or it is hidden. */
  async achievements(steamId, appid) {
    try {
      const list = (await this.api('ISteamUserStats/GetPlayerAchievements/v1', { steamid: steamId, appid, l: 'english' })).playerstats?.achievements || [];
      return { done: list.filter((x) => x.achieved).length, total: list.length, list };
    } catch (e) {
      if (e.private) throw e;
      return { done: 0, total: 0, list: [] }; // Steam answers with an error for games without achievements
    }
  }

  /**
   * How far they got in each of their most played games, by achievements. Steam has no list of
   * "completed" games, so each game is asked once and remembered until its playtime changes.
   * @returns [{appid, name, minutes, done, total}] for games that have achievements
   */
  async completion(steamId, games, { limit = 120 } = {}) {
    const played = games.filter((g) => g.minutes >= 30).sort((a, b) => b.minutes - a.minutes).slice(0, limit);
    const out = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < played.length) {
        const g = played[cursor++];
        const saved = this.stored(`steam-ach:${steamId}`, g.appid, 30 * DAY);
        let rec = saved && saved.minutes === g.minutes ? saved : null;
        if (!rec) {
          const a = await this.achievements(steamId, g.appid);
          rec = { minutes: g.minutes, done: a.done, total: a.total };
          this.store(`steam-ach:${steamId}`, g.appid, g.name, rec);
        }
        if (rec.total) out.push({ appid: g.appid, name: g.name, minutes: g.minutes, done: rec.done, total: rec.total });
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    return { checked: played.length, games: out.sort((a, b) => b.done / b.total - a.done / a.total || b.minutes - a.minutes) };
  }

  /** What linked people are playing right now on Steam: Map steam id -> game name or null. */
  async playing(steamIds) {
    const players = await this.summaries(steamIds);
    return new Map(players.map((p) => [p.steamid, p.gameextrainfo || null]));
  }

  // ------------------------------------------------------------------ the store

  /** Tag id -> name ("Roguelike", "Co-op"...), and back. */
  async tagNames() {
    if (this.tags) return this.tags;
    let list = this.stored('steam-tags', 'all', 30 * DAY);
    if (!list) {
      list = ((await this.api('IStoreService/GetTagList/v1', { language: 'english' })).response?.tags || []).map((t) => [t.tagid, t.name]);
      if (list.length) this.store('steam-tags', 'all', null, list);
    }
    this.tags = { byId: new Map(list), byName: new Map(list.map(([id, name]) => [norm(name), id])) };
    return this.tags;
  }

  /**
   * What the store says about games, many at once: name, tags, how it is played, review score,
   * price. Remembered in the database (tags hardly change; pass a short maxAgeMs for fresh prices).
   * @returns Map appid -> info ({missing: true} for things the store does not sell)
   */
  async items(appids, { maxAgeMs = 30 * DAY } = {}) {
    const out = new Map();
    const need = [];
    for (const id of [...new Set(appids.map(Number).filter(Boolean))]) {
      const saved = this.stored('steam', id, maxAgeMs);
      if (saved?.v === 2) out.set(id, saved);
      else need.push(id);
    }
    if (!need.length) return out;
    const tags = await this.tagNames().catch(() => ({ byId: new Map() }));
    for (let i = 0; i < need.length; i += 50) {
      const batch = need.slice(i, i + 50);
      const input = { ids: batch.map((appid) => ({ appid })), context: { language: 'english', country_code: this.country }, data_request: { include_tag_count: 12, include_basic_info: true, include_reviews: true, include_release: true } };
      let found = [];
      try {
        const r = await fetch(`${API}/IStoreBrowseService/GetItems/v1/?input_json=${encodeURIComponent(JSON.stringify(input))}`, { headers: HEADERS, signal: AbortSignal.timeout(12000) });
        found = (await r.json()).response?.store_items || [];
      } catch (e) {
        log.debug(`store lookup failed: ${e.message}`);
        continue; // not remembered: asked again next time
      }
      const byId = new Map(found.map((it) => [it.appid ?? it.id, it]));
      for (const id of batch) {
        const it = byId.get(id);
        let info = { v: 2, missing: true };
        if (it && it.success === 1 && it.name) {
          const players = it.categories?.supported_player_categoryids || [];
          const best = it.best_purchase_option;
          const rev = it.reviews?.summary_filtered;
          info = {
            v: 2,
            name: it.name,
            type: it.type || 0, // 0 is a game; demos, DLC, soundtracks and tools have other numbers
            free: Boolean(it.is_free),
            tags: (it.tagids || []).map((t) => tags.byId.get(t)).filter(Boolean),
            players,
            multiplayer: players.some((c) => MULTI.has(c)) || players.some((c) => COOP.has(c)),
            coop: players.some((c) => COOP.has(c)),
            review: rev?.review_count ? { label: rev.review_score_label, pct: rev.percent_positive, count: rev.review_count } : null,
            price: it.is_free ? 'free' : best?.formatted_final_price || null,
            cents: it.is_free ? 0 : Number(best?.final_price_in_cents) || null,
            discount: best?.discount_pct || 0,
            released: (it.release?.steam_release_date || 0) * 1000,
            desc: it.basic_info?.short_description || '',
            devs: (it.basic_info?.developers || []).map((d) => d.name).slice(0, 2),
          };
        }
        this.store('steam', id, info.name, info);
        out.set(id, info);
      }
    }
    return out;
  }

  /** One game's facts, for the group-play table. */
  async appInfo(appid) {
    const info = (await this.items([appid])).get(Number(appid));
    if (!info || info.missing) return { multiplayer: null, coop: null, genres: [] };
    return { multiplayer: info.multiplayer, coop: info.coop, genres: info.tags.filter((t) => !MODE_TAGS.has(t)).slice(0, 3) };
  }

  /**
   * Searches the store.
   * @param q {term, tags: [names], players: 'multiplayer'|'coop'|'online_coop'|'singleplayer', maxPrice, onSale, sort: 'relevance'|'reviews'|'newest'|'price', count}
   * @returns [{appid, name, released, review: {label, pct, count}|null, price, cents, discount, tags: [names]}]
   */
  async search({ term = '', tags = [], players = null, maxPrice = null, onSale = false, sort = 'relevance', count = 25 } = {}) {
    const names = await this.tagNames();
    const tagIds = [];
    const unknown = [];
    for (const t of tags) {
      const id = names.byName.get(norm(t)) ?? [...names.byName].find(([n]) => n.includes(norm(t)))?.[1];
      if (id) tagIds.push(id);
      else unknown.push(t);
    }
    const p = new URLSearchParams({ start: '0', count: String(count), category1: '998', infinite: '1', cc: this.country, l: 'english', ignore_preferences: '1' });
    if (term) p.set('term', term);
    if (tagIds.length) p.set('tags', tagIds.join(','));
    const cat = { multiplayer: '1', coop: '9', online_coop: '38', singleplayer: '2' }[players];
    if (cat) p.set('category3', cat);
    if (maxPrice != null) p.set('maxprice', maxPrice <= 0 ? 'free' : String(Math.round(maxPrice)));
    if (onSale) p.set('specials', '1');
    const order = { reviews: 'Reviews_DESC', newest: 'Released_DESC', price: 'Price_ASC' }[sort];
    if (order) p.set('sort_by', order);
    const j = JSON.parse(await this.page(`${STORE}/search/results/?${p}`));
    const results = String(j.results_html || '').split('<a href=').slice(1).map((row) => {
      const tip = decodeEntities((row.match(/data-tooltip-html="([^"]*)"/) || [])[1] || '');
      const rev = tip.match(/^(.*?)<br>(\d+)% of the ([\d,]+) user reviews/);
      const cents = (row.match(/data-price-final="(\d+)"/) || [])[1];
      return {
        appid: Number((row.match(/data-ds-appid="(\d+)"/) || [])[1]) || null,
        name: strip((row.match(/<span class="title">([\s\S]*?)<\/span>/) || [])[1] || ''),
        released: strip((row.match(/class="search_released[^"]*">([\s\S]*?)<\/div>/) || [])[1] || ''),
        review: rev ? { label: rev[1], pct: Number(rev[2]), count: Number(rev[3].replace(/,/g, '')) } : null,
        price: cents === '0' ? 'free' : strip((row.match(/class="discount_final_price"[^>]*>([\s\S]*?)<\/div>/) || [])[1] || '') || null,
        cents: cents != null ? Number(cents) : null,
        discount: Number((row.match(/data-discount="(\d+)"/) || [])[1] || 0),
        tags: JSON.parse((row.match(/data-ds-tagids="(\[[^"]*\])"/) || [])[1] || '[]').map((t) => names.byId.get(t)).filter(Boolean),
      };
    });
    return { total: j.total_count || results.length, results: results.filter((r) => r.appid && r.name), unknownTags: unknown };
  }

  /** The store's long entry for one game (description, pictures, languages, requirements). */
  async details(appid) {
    return this.cached(`details:${appid}`, 30 * 60000, async () => {
      const j = JSON.parse(await this.page(`${STORE}/api/appdetails?appids=${appid}&cc=${this.country.toLowerCase()}&l=english`));
      return j?.[appid]?.data || null;
    });
  }

  /**
   * Players' reviews of a game, from Steam's review service.
   * @param opts.order 'helpful' (lately), 'funny' or 'recent' ; opts.verdict 'positive' | 'negative' | null
   * @param opts.languages Steam's names for them ('brazilian', 'english'), or ['all']
   * @returns {summary: {label, pct, count} | null, matching, items: [{recommended, hours, language, helpful, funny, at, text}]}
   */
  async gameReviews(appid, { order = 'helpful', verdict = null, languages = ['all'], count = 10 } = {}) {
    const p = new URLSearchParams({ appid: String(appid), num_per_page: String(Math.max(1, Math.min(100, count))) });
    if (REVIEW_ORDER[order]) p.set('filter', String(REVIEW_ORDER[order]));
    else p.set('day_range', '365');
    if (verdict) p.set('review_type', verdict === 'negative' ? '2' : '1');
    languages.forEach((l, i) => p.set(`languages[${i}]`, l));
    return this.cached(`reviews:${p}`, 15 * 60000, async () => {
      const r = await fetch(`${API}/IUserReviewsService/GetAppReviews/v1/?${p}`, { signal: AbortSignal.timeout(12000) });
      if (!r.ok) throw new Error(`Steam answered ${r.status}`);
      const res = (await r.json()).response || {};
      const q = res.query_summary || {};
      return {
        summary: q.total_reviews ? { label: q.review_score_desc, pct: Math.round((q.total_positive / q.total_reviews) * 100), count: q.total_reviews } : null,
        matching: res.total_matching ?? null,
        items: (res.reviews || []).map((x) => ({
          recommended: Boolean(x.voted_up),
          hours: Math.round((x.author?.playtime_at_review ?? x.author?.playtime_forever ?? 0) / 60),
          language: x.language,
          helpful: x.votes_up || 0,
          // Steam sends an enormous number here for some old reviews
          funny: x.votes_funny > 0 && x.votes_funny < 1e7 ? x.votes_funny : 0,
          at: (x.timestamp_created || 0) * 1000,
          free: Boolean(x.received_for_free),
          refunded: Boolean(x.refunded),
          text: plain(x.review),
        })).filter((x) => x.text),
      };
    });
  }

  /** How a game's reviews went over time: the last 30 days, and month by month. */
  async reviewTrend(appid) {
    const { results } = JSON.parse(await this.page(`${STORE}/appreviewhistogram/${appid}?l=english`));
    const total = (list) => list.reduce((s, x) => ({ up: s.up + x.recommendations_up, down: s.down + x.recommendations_down }), { up: 0, down: 0 });
    const rate = ({ up, down }) => (up + down ? { pct: Math.round((up / (up + down)) * 100), count: up + down } : null);
    return {
      recent: rate(total(results?.recent || [])),
      every: results?.rollup_type || 'month',
      steps: (results?.rollups || []).map((x) => ({ at: x.date * 1000, ...rate(total([x])) })).filter((x) => x.count),
    };
  }

  /** How many people are in a game right now, or null. */
  async playersNow(appid) {
    try {
      const r = await fetch(`${API}/ISteamUserStats/GetNumberOfCurrentPlayers/v1/?appid=${appid}`, { signal: AbortSignal.timeout(8000) });
      return (await r.json()).response?.player_count ?? null;
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------------ taste

  /**
   * What kinds of games someone likes, worked out from what they actually play: the tags of their
   * most played games, weighted by hours (recent play counts more), and how they play (alone,
   * with others, co-op).
   * @returns {tags: [{name, share}], modes: {multiplayer, coop, single}, basedOn, at} or null if the library is hidden
   */
  async taste(steamId) {
    const games = await this.ownedGames(steamId);
    if (!games) return null;
    const played = games.filter((g) => g.minutes >= 60).sort((a, b) => b.minutes - a.minutes).slice(0, 60);
    const info = await this.items(played.map((g) => g.appid));
    const weights = new Map();
    const modes = { multiplayer: 0, coop: 0, single: 0 };
    let total = 0;
    for (const g of played) {
      const it = info.get(g.appid);
      if (!it || it.missing) continue;
      const w = Math.log2(1 + g.minutes / 60) * (g.recent ? 1.5 : 1);
      total += w;
      it.tags.filter((t) => !MODE_TAGS.has(t)).slice(0, 10).forEach((t, k) => weights.set(t, (weights.get(t) || 0) + w * (1 - k * 0.06) * (GENERIC_TAGS.has(t) ? 0.35 : 1)));
      if (it.coop) modes.coop += w;
      if (it.multiplayer) modes.multiplayer += w;
      else modes.single += w;
    }
    if (!total) return { tags: [], modes: null, basedOn: 0, at: Date.now() };
    const pct = (x) => Math.round((x / total) * 100);
    return {
      tags: [...weights].sort((a, b) => b[1] - a[1]).slice(0, 14).map(([name, w]) => ({ name, share: Math.round((w / total) * 100) / 100 })),
      modes: { multiplayer: pct(modes.multiplayer), coop: pct(modes.coop), single: pct(modes.single) },
      basedOn: played.length,
      at: Date.now(),
    };
  }
}

/** "FPS, Survival, Open World; mostly with others (80%), co-op 45%" */
export function describeTaste(taste, max = 8) {
  if (!taste?.tags?.length) return '';
  const m = taste.modes;
  const how = m ? `${m.multiplayer >= 60 ? 'mostly with others' : m.multiplayer <= 35 ? 'mostly alone' : 'alone and with others'} (${m.multiplayer}% of play in multiplayer games, ${m.coop}% in co-op ones)` : '';
  return `${taste.tags.slice(0, max).map((t) => t.name).join(', ')}${how ? `; ${how}` : ''}`;
}

/** Finds a game in a list by (part of) its name. */
export function findGame(games, query) {
  // "cs", "cs2", "gta": the first letters of each word (and any digits) of the title
  const initials = (s) => (String(s || '').toLowerCase().match(/[a-z0-9]+/g) || []).map((w) => (/^\d+$/.test(w) ? w : w[0])).join('');
  const q = norm(query);
  if (!q) return null;
  const most = (list) => list.sort((a, b) => b.minutes - a.minutes)[0] || null;
  return games.find((g) => norm(g.name) === q) || most(games.filter((g) => norm(g.name).includes(q))) || (q.length >= 2 ? most(games.filter((g) => initials(g.name).startsWith(q))) : null);
}

/**
 * What a group could play: games several of them own, most widely owned and most played first.
 * @param libraries [{name, games: [{appid, name, minutes, recent}] | null}]
 */
export function commonGames(libraries, { minOwners = 2 } = {}) {
  const withGames = libraries.filter((l) => l.games);
  const byApp = new Map();
  for (const lib of withGames) {
    for (const g of lib.games) {
      const e = byApp.get(g.appid) || { appid: g.appid, name: g.name, owners: [], minutes: 0, recent: 0 };
      e.owners.push({ name: lib.name, minutes: g.minutes });
      e.minutes += g.minutes;
      e.recent += g.recent;
      byApp.set(g.appid, e);
    }
  }
  const need = Math.min(minOwners, Math.max(1, withGames.length));
  return [...byApp.values()]
    .filter((e) => e.owners.length >= need)
    .sort((a, b) => b.owners.length - a.owners.length || b.recent - a.recent || b.minutes - a.minutes);
}
