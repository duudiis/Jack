"""Writes short samples of several voices so you can pick one by ear.

  python test/voice_samples.py [voice-id ...]      (speech service must be running)

Each voice says the same lines, mixing Portuguese and English. Files go to samples/<voice>.wav.
Also prints how fast the first sound arrives and what speech recognition heard back.
"""
import json
import os
import sys
import time
import urllib.parse
import urllib.request
import wave

import numpy as np

BASE = "http://127.0.0.1:8177"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "samples")
sys.stdout.reconfigure(encoding="utf-8")

LINES = [
    "E aí, galera, cheguei. Quem tá ganhando?",
    "Calma, deixa eu dar uma olhada nisso rapidinho.",
    "Mano, que jogada bizarra. Vamos dar lock in agora, sem desculpa.",
    "Honestly, that was a terrible idea, but I respect it.",
    "Feito, timer de dez minutos pra pizza.",
]


def get(path):
    with urllib.request.urlopen(BASE + path, timeout=30) as r:
        return json.loads(r.read())


def stream(text, voice):
    req = urllib.request.Request(BASE + "/tts_stream", data=json.dumps({"text": text, "voice": voice}).encode("utf-8"), method="POST")
    t0 = time.time()
    first = None
    parts = []
    with urllib.request.urlopen(req, timeout=180) as r:
        while True:
            chunk = r.read1(65536)
            if not chunk:
                break
            if first is None:
                first = time.time() - t0
            parts.append(chunk)
    pcm = b"".join(parts)
    return pcm, (first or 0) * 1000, (time.time() - t0) * 1000


def hear(pcm):
    stereo = np.frombuffer(pcm[: len(pcm) // 12 * 12], dtype="<i2").reshape(-1, 2)[:, 0].astype(np.float32)
    mono = stereo.reshape(-1, 3).mean(axis=1).astype("<i2")
    req = urllib.request.Request(BASE + "/stt?opts=" + urllib.parse.quote(json.dumps({"langs": ["pt", "en"]})), data=mono.tobytes(), method="POST")
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.loads(r.read()).get("text", "")


def main():
    voices = sys.argv[1:] or ["luis-moray", "gilberto-mathias", "marcos-rudaski", "dionisio-schuyler", "ana-florence", "alma-maria", "sofia-hellen"]
    known = {v["id"] for v in get("/voices")["voices"]}
    os.makedirs(OUT, exist_ok=True)
    gap = np.zeros(int(48000 * 0.45) * 2, dtype="<i2").tobytes()
    for voice in voices:
        if voice not in known:
            print(f"{voice}: no such voice")
            continue
        firsts, speeds, audio = [], [], []
        heard = []
        for line in LINES:
            pcm, first, total = stream(line, voice)
            firsts.append(first)
            speeds.append((len(pcm) / 192) / total)
            audio += [pcm, gap]
            heard.append(hear(pcm))
        path = os.path.join(OUT, f"{voice}.wav")
        with wave.open(path, "wb") as w:
            w.setnchannels(2); w.setsampwidth(2); w.setframerate(48000); w.writeframes(b"".join(audio))
        print(f"\n{voice}: first sound after {sorted(firsts)[len(firsts) // 2]:.0f} ms (median), generated at {sum(speeds) / len(speeds):.2f}x realtime -> {os.path.relpath(path, ROOT)}")
        for line, h in zip(LINES, heard):
            print(f"   said:  {line}\n   heard: {h}")


if __name__ == "__main__":
    main()
