"""ElevenLabs text to speech, as one more voice engine.

Audio is generated on ElevenLabs' servers (billed in credits, nothing runs on the GPU) and
streamed back as it is made. The voices are the ones in "My Voices" on your ElevenLabs account:
add a Brazilian voice from their voice library there and it shows up here under its name.

Credits: the default model, eleven_flash_v2_5, costs half a credit per character and is the
fastest. eleven_multilingual_v2 and eleven_v3 sound richer and cost one credit per character
(set speech.tts.model). A sentence that gets cut off is still billed in full.

Needs ELEVENLABS_API_KEY in .env. Standard library only.
"""
import http.client
import json
import os
import re
import sys
import threading
import time
import urllib.parse

import numpy as np

import langmix
from xtts_engine import Upsampler2x, slug, to_pcm

HOST = "api.elevenlabs.io"
DEFAULT_MODEL = "eleven_flash_v2_5"
VOICES_TTL = 60  # seconds before the voice list is fetched again, so a newly added voice appears


class ElevenLabsTTS:
    name = "elevenlabs"
    device = "cloud"

    def __init__(self, model=None, default_voice=None, stability=0.45, similarity_boost=0.8, style=0.0, language_code=True, pace=1.05, stitch=True, **_):
        self.key = os.environ.get("ELEVENLABS_API_KEY")
        if not self.key:
            raise RuntimeError("the ElevenLabs voice engine needs ELEVENLABS_API_KEY in .env")
        # `model` may be left over from another engine ("tts-1", a Qwen folder): only take an ElevenLabs one
        self.model_name = model if model and model.startswith("eleven_") else DEFAULT_MODEL
        # lower stability = livelier and more varied; style above 0 exaggerates the voice and adds delay
        self.settings = {"stability": float(stability), "similarity_boost": float(similarity_boost), "style": float(style)}
        # only the 2.5 models accept a language to enforce; the others reject the request if one is sent
        self.send_language = bool(language_code) and self.model_name.endswith("_v2_5")
        # A reply is sent one sentence at a time. Left alone, every sentence starts cold, with the
        # same "new paragraph" intonation, which is what makes it sound read out. With stitching each
        # request is told what was said just before, so the voice carries on like one person talking.
        # (eleven_v3 does not take it.)
        self.stitch = bool(stitch) and "v3" not in self.model_name
        self.said = []  # [(voice id, text, request id or None, when)] for the sentences just spoken
        # a touch quicker than the voice's own pace: it sounds less like narration (1.0 = unchanged)
        self.pace = float(pace)
        self.conn = None
        self.lock = threading.Lock()
        self.listed = []  # [{id, voice_id, name, native, gender, kind}]
        self.listed_at = 0.0
        self.blocked = set()  # voice ids the account's plan refuses (cloned voices on a plan without cloning)
        self.wanted_default = slug(default_voice or "liam")
        self.refresh_voices(force=True)  # also proves the key works before he tries to speak
        if not self.listed:
            raise RuntimeError("this ElevenLabs account has no voices: add one under My Voices")
        try:
            sub = self.get_json("/v1/user/subscription")
            left = int(sub["character_limit"]) - int(sub["character_count"])
            print(f"[elevenlabs] {left} credits left, model {self.model_name}", file=sys.stderr, flush=True)
        except Exception:  # noqa: BLE001  (a restricted key may not be allowed to read this)
            pass

    # ------------------------------------------------------------------ connection

    def connect(self):
        if self.conn is None:
            self.conn = http.client.HTTPSConnection(HOST, timeout=60)
        return self.conn

    def drop(self):
        try:
            if self.conn is not None:
                self.conn.close()
        except Exception:  # noqa: BLE001
            pass
        self.conn = None

    def send(self, method, path, body=None):
        """One request on the kept connection; a stale connection is reopened once."""
        headers = {"xi-api-key": self.key, "Connection": "keep-alive"}
        if body is not None:
            headers["Content-Type"] = "application/json"
        resp = None
        for attempt in (0, 1):
            try:
                self.connect().request(method, path, body=body, headers=headers)
                resp = self.conn.getresponse()
                break
            except (http.client.HTTPException, OSError):
                self.drop()
                if attempt:
                    raise
        if resp.status != 200:
            detail = resp.read().decode("utf-8", "replace")
            try:
                d = json.loads(detail)["detail"]
                detail = d.get("message") or d.get("status") if isinstance(d, dict) else str(d)
            except Exception:  # noqa: BLE001
                detail = detail[:200]
            raise RuntimeError(f"ElevenLabs failed ({resp.status}): {detail}")
        return resp

    def get_json(self, path):
        with self.lock:
            return json.loads(self.send("GET", path).read().decode("utf-8"))

    # ------------------------------------------------------------------ voices

    def refresh_voices(self, force=False):
        if not force and time.time() - self.listed_at < VOICES_TTL:
            return
        try:
            data = self.get_json("/v1/voices")
        except Exception:  # noqa: BLE001
            if force:
                raise
            return  # keep the list we had
        out, seen = [], set()
        for v in data.get("voices", []):
            labels = v.get("labels") or {}
            vid = slug(re.split(r"\s+[-–—]\s+", v.get("name") or "")[0]) or v["voice_id"].lower()
            if vid in seen:
                vid = f"{vid}-{v['voice_id'][:4].lower()}"
            seen.add(vid)
            accent = labels.get("accent") or labels.get("language") or v.get("category") or "?"
            brazilian = labels.get("language") == "pt" or "brazil" in str(labels.get("accent", "")).lower()
            out.append({"id": vid, "voice_id": v["voice_id"], "name": v.get("name"), "native": "pt" if brazilian else "pt+en",
                        "gender": labels.get("gender", "?"), "kind": f"ElevenLabs ({accent})"})
        out.sort(key=lambda x: (x["native"] != "pt", x["id"]))  # Brazilian voices first
        self.listed, self.listed_at = out, time.time()

    def voices(self):
        self.refresh_voices()
        return [{k: v[k] for k in ("id", "native", "gender", "kind")} for v in self.listed if v["voice_id"] not in self.blocked]

    def voice_id(self, voice):
        usable = [v for v in self.listed if v["voice_id"] not in self.blocked] or self.listed
        want = (voice or "").strip()
        for candidate in (slug(want), self.wanted_default):
            for v in usable:
                if candidate and v["id"] == candidate:
                    return v["voice_id"]
        if re.fullmatch(r"[A-Za-z0-9]{20}", want) and want not in self.blocked:  # a raw ElevenLabs voice id works too
            return want
        return usable[0]["voice_id"]

    # ------------------------------------------------------------------ synthesis

    def stream(self, text, voice=None, speed=1.0, lexicon=None, hint=None, volume=1.0):
        """Yields 48 kHz stereo s16le chunks as they arrive (ElevenLabs sends 24 kHz mono)."""
        pieces, base = langmix.spans(text, lexicon, hint)
        plain = "".join(p for _, p in pieces).strip()
        if not plain:
            return
        body = {"text": plain, "model_id": self.model_name,
                "voice_settings": {**self.settings, "speed": max(0.7, min(1.2, float(speed) * self.pace))}}
        if self.send_language and base in ("pt", "en"):
            body["language_code"] = base
        up = Upsampler2x()
        carry = b""
        with self.lock:  # one sentence at a time on the shared connection
            vid = self.voice_id(voice)
            before = self.context(vid)
            url = lambda v: f"/v1/text-to-speech/{urllib.parse.quote(v)}/stream?output_format=pcm_24000"
            encode = lambda extra: json.dumps({**body, **extra}).encode("utf-8")
            try:
                resp = self.send("POST", url(vid), encode(before))
            except RuntimeError as e:
                if "current plan" in str(e):
                    # the plan refuses this voice (a cloned one, usually): never offer it again and
                    # say the sentence in the default voice instead of staying silent
                    self.blocked.add(vid)
                    print(f"[elevenlabs] voice {vid} is not available on this plan, using another", file=sys.stderr, flush=True)
                    vid, before = self.voice_id(None), {}
                    resp = self.send("POST", url(vid), encode(before))
                elif before:
                    # the service did not take the "what came before" fields: say it without them, from now on
                    print(f"[elevenlabs] continuing from the previous sentence was refused ({e}); sentences are sent on their own from now on", file=sys.stderr, flush=True)
                    self.stitch, before = False, {}
                    resp = self.send("POST", url(vid), encode(before))
                else:
                    raise
            request_id = resp.getheader("request-id")
            finished = False
            try:
                while True:
                    chunk = resp.read(4800)  # 100 ms of audio
                    if not chunk:
                        finished = True
                        break
                    data = carry + chunk
                    usable = len(data) - (len(data) % 2)
                    carry = data[usable:]
                    if usable:
                        wav = np.frombuffer(data[:usable], dtype="<i2").astype(np.float32) / 32768.0
                        yield to_pcm(up.feed(wav), volume)
            finally:
                if not finished:
                    self.drop()  # stopped mid-sentence (someone talked over him): the connection cannot be reused
                # what the next sentence continues from; a sentence that was cut off is remembered by its words only
                self.said = (self.said + [(vid, plain, request_id if finished else None, time.time())])[-3:]

    def context(self, vid):
        """What was said just before, in this voice, for the next sentence to carry on from."""
        if not self.stitch:
            return {}
        recent = [x for x in self.said if x[0] == vid and time.time() - x[3] < 20]
        if not recent:
            return {}
        out = {"previous_text": " ".join(x[1] for x in recent)[-400:]}
        ids = [x[2] for x in recent if x[2]]
        if ids and len(ids) == len(recent):
            out["previous_request_ids"] = ids  # the audio itself, when every one of them was said in full
        return out

    def synthesize(self, text, voice=None, speed=1.0, lexicon=None, hint=None, volume=1.0):
        t0 = time.time()
        pieces, base = langmix.spans(text, lexicon, hint)
        pcm = b"".join(self.stream(text, voice, speed, lexicon, hint, volume))
        return pcm, {"duration_ms": len(pcm) // 192, "spans": [[l, p] for l, p in pieces], "base": base, "ms": int((time.time() - t0) * 1000)}
