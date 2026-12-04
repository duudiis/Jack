"""OpenAI text to speech, as one more voice engine.

Audio is generated on OpenAI's servers (billed per use, nothing runs on the GPU) and streamed
back as it is made. One voice speaks Portuguese and English; the `instructions` text steers the
accent and the tone, and can be changed in config.json (speech.tts.instructions).

Needs OPENAI_API_KEY in .env. Standard library only.
"""
import http.client
import json
import os
import threading
import time
import urllib.parse

import numpy as np

import langmix
from xtts_engine import Upsampler2x, to_pcm

VOICES = {
    "alloy": "neutral", "ash": "male", "ballad": "male", "coral": "female", "echo": "male", "fable": "neutral",
    "nova": "female", "onyx": "male", "sage": "female", "shimmer": "female", "verse": "male", "marin": "female", "cedar": "male",
}

DEFAULT_INSTRUCTIONS = (
    "You are a young Brazilian guy talking with close friends on a voice call. Speak Brazilian Portuguese with a "
    "natural, relaxed Brazilian accent, never a European Portuguese one. When a sentence or a word is in English, say "
    "it in natural English, the way a fluent Brazilian would. Casual, lively and expressive: react, tease, laugh in "
    "your voice when it is funny, stress the words that matter, vary your rhythm. Never sound like an announcer or an "
    "assistant reading text."
)


class OpenAITTS:
    name = "openai_tts"
    device = "cloud"

    def __init__(self, model="gpt-4o-mini-tts", instructions=None, default_voice="ash", base_url="https://api.openai.com/v1", **_):
        if not os.environ.get("OPENAI_API_KEY"):
            raise RuntimeError("the OpenAI voice engine needs OPENAI_API_KEY in .env")
        self.model_name = model
        self.instructions = DEFAULT_INSTRUCTIONS if instructions is None else instructions
        self.default_voice = default_voice if default_voice in VOICES else "ash"
        parts = urllib.parse.urlsplit(base_url.rstrip("/") + "/audio/speech")
        self.host, self.path = parts.netloc, parts.path
        self.conn = None
        self.lock = threading.Lock()
        self.steerable = not model.startswith("tts-1")  # only the newer models take instructions; only tts-1 takes speed
        try:
            # open the connection now, so the first thing he says does not pay for it
            self.conn = http.client.HTTPSConnection(self.host, timeout=60)
            self.conn.connect()
        except OSError:
            self.conn = None

    def voices(self):
        return [{"id": v, "native": "pt+en", "gender": g, "kind": "OpenAI"} for v, g in VOICES.items()]

    def request(self, text, voice, speed):
        body = {"model": self.model_name, "voice": voice if voice in VOICES else self.default_voice, "input": text, "response_format": "pcm"}
        if self.steerable:
            pace = "" if abs(float(speed) - 1.0) < 0.06 else (" Speak noticeably faster than usual." if float(speed) > 1 else " Speak noticeably slower than usual.")
            if self.instructions or pace:
                body["instructions"] = (self.instructions + pace).strip()
        else:
            body["speed"] = max(0.25, min(4.0, float(speed)))
        payload = json.dumps(body).encode("utf-8")
        headers = {"Authorization": "Bearer " + os.environ["OPENAI_API_KEY"], "Content-Type": "application/json", "Connection": "keep-alive"}
        # One connection is kept open and reused: a fresh TLS handshake per sentence would add a
        # few hundred milliseconds before every line he says.
        resp = None
        for attempt in (0, 1):
            try:
                if self.conn is None:
                    self.conn = http.client.HTTPSConnection(self.host, timeout=60)
                self.conn.request("POST", self.path, body=payload, headers=headers)
                resp = self.conn.getresponse()
                break
            except (http.client.HTTPException, OSError):
                self.drop()  # the kept connection had gone stale: open a new one and try once more
                if attempt:
                    raise
        if resp.status != 200:
            detail = resp.read().decode("utf-8", "replace")
            try:
                detail = json.loads(detail)["error"]["message"]
            except Exception:  # noqa: BLE001
                detail = detail[:200]
            raise RuntimeError(f"OpenAI speech failed ({resp.status}): {detail}")
        return resp

    def drop(self):
        try:
            if self.conn is not None:
                self.conn.close()
        except Exception:  # noqa: BLE001
            pass
        self.conn = None

    def stream(self, text, voice=None, speed=1.0, lexicon=None, hint=None, volume=1.0):
        """Yields 48 kHz stereo s16le chunks as they arrive (OpenAI sends 24 kHz mono)."""
        pieces, _base = langmix.spans(text, lexicon, hint)
        plain = "".join(p for _, p in pieces).strip()
        if not plain:
            return
        up = Upsampler2x()
        carry = b""
        with self.lock:  # one sentence at a time on the shared connection
            resp = self.request(plain, voice, speed)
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

    def synthesize(self, text, voice=None, speed=1.0, lexicon=None, hint=None, volume=1.0):
        t0 = time.time()
        pieces, base = langmix.spans(text, lexicon, hint)
        pcm = b"".join(self.stream(text, voice, speed, lexicon, hint, volume))
        return pcm, {"duration_ms": len(pcm) // 192, "spans": [[l, p] for l, p in pieces], "base": base, "ms": int((time.time() - t0) * 1000)}
