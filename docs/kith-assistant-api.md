# Assistant API for Kith

**For the agent implementing this in `duudiis/Kith`.** Written against `main` as of 2026-11-22
(`server/index.mjs`, `server/presence.mjs`, `server/stream-previews.mjs`, `server/bridges.mjs`,
`server/companions.mjs`, `src/streams/previews.tsx`).

## Goal

Jack is a separate Discord voice assistant (another bot, running elsewhere) that sits in the
friends' call, hears everyone and can look at pictures. He needs two things from Kith:

1. **To know who is on Kith and what they are doing there**: which rooms have people, who is
   muted or deafened, who has a camera on, who is sharing a screen.
2. **To look at a screen share or a camera**: one still frame, fresh, sharp enough to read text,
   whenever he decides it would help ("olha minha tela", "o que eu faço aqui?", or on his own
   initiative while answering something).

He is a service, not a browser: no cookie, no Discord sign-in, no LiveKit connection.

**The owner's rule on permission: there is none to ask.** A screen or camera that is live in a
room is already there for the room to see, and Jack is part of the room. Do not add a consent
prompt, a per-person opt-in, or a confirmation of any kind. A person who does not want Jack to
see something stops sharing it, as they would for anyone else.

## Design in one paragraph

Three HTTP endpoints under `/assistant/`, authenticated with a shared secret. The roster comes
from the presence cache that already exists. A frame comes **from the publisher's own client**:
the server asks that client for one, the client grabs it from its local track exactly the way
`useStreamPreviewPublisher` already does once a minute, and uploads it. Jack never joins a room.

**Do not implement this as a hidden LiveKit participant that subscribes to the video.** A
subscriber takes part in the codec decision (`kith.decoders`, `kith.playable`,
`shouldSwitchCodec`), so a server-side viewer that cannot decode H.265 or AV1 on a GPU would make
live streams switch codec for everyone, and it would also show up as a viewer.

## Configuration

One new environment variable, documented in `.env.example`:

```
# Shared secret for the assistant API (/assistant/*). Leave empty to disable it.
ASSISTANT_TOKEN=
```

- Empty `ASSISTANT_TOKEN`: every `/assistant/*` request answers `404`.
- Requests send `Authorization: Bearer <ASSISTANT_TOKEN>`; compare with the same constant-time
  helper `internalBridgeAuth` uses. Wrong or missing token: `401 {"error":"Unauthorized."}`.
- Mount it next to `/api/internal` in `server/index.mjs`, before the cookie/CSRF routes. It is
  not part of `/api` (no session, no CSRF). `Cache-Control: no-store` on everything.
- A new file such as `server/assistant.mjs`, in the style of `server/stream-previews.mjs`.

## Endpoints

### 1. `GET /assistant/state`

Every room and who is in it. Jack polls this about every 30 seconds while he is in a call, so
serve it from `presence.read()` (the shared roster cache), **unfiltered**: the assistant sees
all rooms, including bridged ones (do not pass it through `bridges.filter`).

```json
{
  "ok": true,
  "available": true,
  "rooms": [
    {
      "id": "lounge",
      "name": "Lounge",
      "bridge": { "guildId": "100000000000000001", "channelId": "100000000000000002" },
      "members": [
        { "id": "111111111111111111", "name": "Rafa", "origin": "kith",
          "muted": false, "deafened": false, "camera": true, "sharing": true,
          "watching": ["222222222222222222"] },
        { "id": "discord:222222222222222222", "discordId": "222222222222222222", "name": "Pedro",
          "origin": "discord", "muted": false, "deafened": false, "camera": false, "sharing": false }
      ]
    }
  ]
}
```

- `members` is what `member()` in `server/presence.mjs` already produces (companions folded into
  their owner, bridged Discord people included), with `origin: "kith"` added for Kith accounts.
  A Kith account's `id` is the person's Discord user id, which is how Jack matches people.
- `bridge` is the Discord guild and voice channel the room is bridged to (from the bridge
  configs), or `null`. Jack uses it to tell which Kith room is the one behind his own call.
- `watching`: the ids of the people whose screens this person is watching (from the
  `kith.watching` attribute). Include it if it is cheap from the cached roster; leave the field
  out otherwise.
- Rooms with nobody in them may be left out.
- Voice server unreachable: `503` with `"available": false`, like `/api/rooms`.

### 2. `GET /assistant/frame?room=<roomId>&user=<userId>&source=screen|camera[&maxWidth=1920]`

One fresh still frame of a live screen share or camera. Answers the picture itself:

```
200 OK
Content-Type: image/jpeg
X-Kith-Captured-At: 1795538112345     (ms; when the frame was captured)
X-Kith-Fresh: true                    (false when it is the stored preview, see below)
X-Kith-Source: screen
```

`user` is the Kith account id (the Discord user id). `maxWidth` defaults to 1920 and is capped
there; the frame fits inside `maxWidth` x `maxWidth * 9 / 16`, never upscaled.

How a frame is obtained:

1. **Check** the person is in that room with that source live. `activeTrack` in
   `server/stream-previews.mjs` does this for screens; it needs the same for `TrackSource.CAMERA`.
2. **Ask their client.** Create a pending request `{ id, room, identity, source, maxWidth }` and
   push it to that person's open clients over the stream they already hold (`/api/events`), as a
   new event, for example:

   ```
   event: capture
   data: {"id":"c_8f2k…","room":"lounge","source":"screen","maxWidth":1920}
   ```

3. **The client that publishes that track captures one frame** from its own local track. The
   code is already there: `useStreamPreviewPublisher` in `src/streams/previews.tsx` borrows a
   frame through a temporary `<video>` and a canvas, with no new capture permission and no remote
   subscription. Reuse that routine with the requested size, for the screen share or the camera
   publication, JPEG quality around 0.8 (step down if over the byte limit), and upload it:

   ```
   PUT /api/rooms/:id/streams/:identity/capture/:requestId
   Content-Type: image/jpeg
   X-Kith-Participant: PA_…      X-Kith-Track: TR_…
   ```

   Same guards as the preview `PUT` (auth, CSRF, own identity only, room still visible, track
   still live). A client that does not publish that source ignores the event. Nothing is shown
   to the person and nothing is asked.
4. **Answer the assistant** with the uploaded bytes as soon as they arrive. The frame is held in
   memory only until it is delivered; it is never stored, logged or shown to anyone else.
5. **No answer within about 4 seconds**: for a screen, fall back to the stored preview if there
   is one (`X-Kith-Fresh: false`, `X-Kith-Captured-At` = its `updatedAt`); otherwise `504`.

Limits for these frames are separate from `PREVIEW_LIMITS` (960x540, 240 KB, which is too small
to read a screen): up to 1920x1080 and 1.5 MB. `validPreviewJpeg` can take the limits as a
parameter. Raise the body limit for the capture route only.

Requests for the same stream that arrive while one is pending share its result. Rate limit:
two per second per stream is plenty.

Errors (JSON `{"error": "..."}` with a message fit to be read to a person):

| Status | When |
|---|---|
| `400` | missing or malformed `room`, `user` or `source` |
| `404` | no such room, or that person is not in it |
| `409` | they are in the room but that source is not live (not sharing / camera off) |
| `409` | the stream comes from the native encoder and no frame can be taken (see below) |
| `504` | their client did not answer in time and there is no preview to fall back on |
| `503` | the voice server is unreachable |

**Native encoder streams.** On Linux with NVENC the screen or camera is published by a companion
participant (`screen:<id>`, `camera:<id>`, `server/companions.mjs`), and the web client holds no
`MediaStreamTrack` for it, which is also why those streams have no preview today. If the helper
can hand the client a frame cheaply, use it; if not, answer `409` with a clear message for now
and say so to the owner. Bridged Discord participants never have video.

### 3. Nothing else

No endpoint to join, speak, or control anything. No WebSocket for the assistant. No database
change. Existing routes, the preview feature and the LiveKit setup stay as they are.

## Tell the owner after implementing

1. Whether frames work for native encoder (Linux NVENC) streams, or answer `409` for now.
2. The largest frame size the capture really produces (some captures are below 1080p).
3. Whether `watching` is included in the state.
4. The `ASSISTANT_TOKEN` value, so it can go in Jack's `.env` as `KITH_ASSISTANT_TOKEN`.

## Acceptance checks

With the server running, `ASSISTANT_TOKEN=test`, and one person in a room sharing a screen with
their camera on:

```bash
# 401 without the token; 404 when ASSISTANT_TOKEN is unset
curl -i https://HOST/assistant/state

# who is where
curl -s -H "Authorization: Bearer test" https://HOST/assistant/state

# a fresh frame of the screen, then of the camera; both open as normal JPEGs
curl -s -H "Authorization: Bearer test" -D - -o screen.jpg "https://HOST/assistant/frame?room=ROOM&user=USER&source=screen"
curl -s -H "Authorization: Bearer test" -D - -o camera.jpg "https://HOST/assistant/frame?room=ROOM&user=USER&source=camera"

# 409 once they stop sharing; 404 for someone who is not in the room
curl -i -H "Authorization: Bearer test" "https://HOST/assistant/frame?room=ROOM&user=USER&source=screen"
```

Also confirm that: the person sharing sees no prompt and no interruption of their stream when a
frame is taken; a text document on the shared screen is readable in `screen.jpg`; the hover
previews still work; and a tab that is not the publisher ignores the `capture` event.
