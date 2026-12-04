# Assistant API for the Nifty Dashboard

**For the agent implementing this in `duudiis/Nifty-Dashboard`.** Written against `main` as of
2026-11-21 (`src/server.js`, `src/ws/registry.js`, `src/lib/db.js`, `src/pages/api/search.js`).

## Goal

Jack is a separate Discord voice assistant (another bot, running elsewhere). People in a call ask
him to control the music: "Jack, toca Linkin Park", "pula essa", "abaixa o volume". He needs to do
what a logged-in dashboard user can do, but he is a service, not a browser: no cookie, no OAuth.

Add three HTTP endpoints, authenticated with a shared secret, that let him read a server's player
and queue, send the same control actions the browser sends, and search. **No change to the bot
and no change to existing routes or the WebSocket protocol.**

## Where to put it

In `src/server.js`, inside `http.createServer(...)`, **before** the request is handed to Next:

```js
const server = http.createServer((req, res) => {
    if (req.url.startsWith("/assistant/")) return handleAssistant(req, res); // new
    handle(req, res, parse(req.url, true));
});
```

Do **not** implement these as `src/pages/api/*` routes. `routeAction` and the bot registry live in
the custom server's module instance of `src/ws/registry.js`; a Next API route gets its own bundled
copy of that module, where the set of connected bots is empty, so actions would go nowhere. Put
the handler in a new file such as `src/assistant/http.js`, imported by `server.js`.

## Configuration

One new environment variable, documented in `.env.example`:

```
# ---- Assistant link ----
# Shared secret for the assistant API (/assistant/*). Leave empty to disable it.
ASSISTANT_TOKEN=
```

- When `ASSISTANT_TOKEN` is empty, every `/assistant/*` request answers `404`.
- Requests must send `Authorization: Bearer <ASSISTANT_TOKEN>`. Compare with
  `crypto.timingSafeEqual`. A missing or wrong token answers `401 {"message":"Unauthorized."}`.
- All responses are JSON with `Cache-Control: no-store`.

## Endpoints

### 1. `GET /assistant/state?guildId=<id>[&botId=<id>]`

The player and queue of one server, plus which bot serves it.

- `guildId` is required and numeric, else `400`.
- Which bot: use `botId` when given. Otherwise pick the bot serving that guild: the connected bot
  in `guildOwners` for the guild if there is one; else a bot with a row in `players` for the guild
  (prefer one with a track loaded); else the only connected bot, if exactly one is connected.
- Reuse `getPlayerState(botId, guildId)` and `getQueue(botId, guildId)` from `src/lib/db.js`
  unchanged. Return their results as they are.

```json
{
  "ok": true,
  "connected": true,
  "botId": "123456789012345678",
  "botName": "Nifty",
  "player": { "playing": true, "progress": 61234, "volume": 100, "loop": "disabled", "shuffle": false,
              "speed": 1, "position": 3, "track": { "title": "...", "artist": "...", "...": "..." } },
  "queue": { "position": 3, "tracks": [ { "track_id": 0, "entry_id": "9912", "title": "...", "...": "..." } ],
             "autoplay": { "enabled": false, "tracks": [] } }
}
```

- `player` is `null` when nothing is loaded (what `getPlayerState` returns).
- `connected` is whether that bot currently has a socket on the hub (`botsById.has(botId)`).
- No bot found for the guild: `200` with `"connected": false, "botId": null, "player": null` and an
  empty queue. That is a normal state, not an error.

### 2. `POST /assistant/action`

Sends one control action to the bot, on behalf of a Discord user.

Body:

```json
{ "guildId": "111", "botId": "123", "userId": "111111111111111111", "action": "play", "query": "Numb Linkin Park", "next": false, "now": false }
```

- `guildId`, `userId` (numeric strings) and `action` (string) are required, else `400`. `botId` is optional.
- Forward it exactly as `UserSocket` does for a browser:

  ```js
  routeAction(botId, guildId, { ...body, botId: botId ? String(botId) : undefined, guildId: String(guildId), action, userId: String(userId) });
  ```

  The only difference from a browser is that `userId` comes from the body: the assistant is a
  trusted service acting for whoever spoke to it, so that the track is attributed to that person.
- Every extra field in the body passes through untouched. The assistant sends the same actions and
  arguments the dashboard UI sends today:

  | action | extra fields |
  |---|---|
  | `play` | `query` (text or link), `now` (bool), `next` (bool) |
  | `togglePause`, `skip`, `back`, `shuffle`, `loop`, `clear`, `summon`, `toggleAutoplay` | none |
  | `volume` | `volume` (number) |
  | `seek` | `position` (ms) |
  | `remove`, `jump`, `playNow`, `playNext`, `moveToLast` | `trackId` (queue index), `entryId` (stable id, when known) |
  | `autoplayRemove`, `autoplayPlay`, `autoplayPlayNext`, `autoplayQueue` | `autoId` (the `auto_id` of a track in `queue.autoplay.tracks`) |
  | `autoplayMove` | `autoId`, `toIndex` (new place among the autoplay tracks, counted from 0) |

  The autoplay rows need nothing new on the dashboard: `getQueue` already returns the bot's
  recommendation buffer as `queue.autoplay.tracks` (each with its `auto_id`), and these are the
  actions the dashboard UI already sends for it.

- Response: `{"ok": true, "delivered": true}`. `delivered` is `false` when no bot socket could
  receive it (no bot with that `botId`, no owner for the guild, and no bots connected at all).
  Actions are fire-and-forget, as for browsers: there is no result to wait for. The assistant
  reads `/assistant/state` again afterwards.
- Read the body with a size cap (16 KB is plenty); invalid JSON answers `400`.

### 3. `GET /assistant/search?query=<text>`

The same search the dashboard does, for the assistant to pick the right track or offer choices.

- Reuse the active source exactly as `src/pages/api/search.js` does
  (`getActiveSource().search(query)`), and return the same body: `{ "sections": [...], "source": "deezer" }`.
- Empty `query` answers `400`. Upstream failure answers `502`.
- The assistant uses each item's `playQuery` (falling back to `url`) as the `query` of a `play`
  action, so keep those fields as they are today.

## Not needed

- No WebSocket role for the assistant, no new bot operations, no database changes.
- No CORS headers: the caller is a server, not a browser.

## Two things to tell the owner after implementing

These are questions about the bot, not work for this change:

1. Does `play` make the bot join the requester's voice channel when it is not in one, or must
   `summon` be sent first? The assistant currently sends only `play` and suggests `summon` if
   nothing starts.
2. What is the valid range for `volume`? The assistant clamps to 0 to 150.

## Acceptance checks

With the dashboard running, a bot connected and `ASSISTANT_TOKEN=test`:

```bash
# 401 without the token, 404 when ASSISTANT_TOKEN is unset
curl -i http://localhost:3000/assistant/state?guildId=GUILD

# player + queue of a server where the bot is playing
curl -s -H "Authorization: Bearer test" "http://localhost:3000/assistant/state?guildId=GUILD"

# queue a song as a given user; the dashboard UI shows it added by that user
curl -s -X POST -H "Authorization: Bearer test" -H "Content-Type: application/json" \
  -d '{"guildId":"GUILD","userId":"USER","action":"play","query":"Numb Linkin Park"}' \
  http://localhost:3000/assistant/action

# pause, then check "playing": false in the state
curl -s -X POST -H "Authorization: Bearer test" -H "Content-Type: application/json" \
  -d '{"guildId":"GUILD","userId":"USER","action":"togglePause"}' http://localhost:3000/assistant/action

# search
curl -s -H "Authorization: Bearer test" "http://localhost:3000/assistant/search?query=linkin+park"
```

Also confirm that existing behaviour is untouched: the dashboard UI still loads, logs in and
controls playback, and `/ws` still connects.
