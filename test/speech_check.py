"""Round trip through the speech service: speak mixed-language lines, transcribe them back, embed.

  python test/speech_check.py [port]

Writes the spoken lines to data/check_*.wav so you can listen to the voice.
"""
import io
import json
import os
import sys
import time
import urllib.parse
import urllib.request
import wave

import numpy as np

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8177
BASE = f"http://127.0.0.1:{PORT}"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.stdout.reconfigure(encoding="utf-8")


def get(path):
    with urllib.request.urlopen(BASE + path, timeout=30) as r:
        return json.loads(r.read())


def post(path, data, raw=False, timeout=180):
    body = data if isinstance(data, (bytes, bytearray)) else json.dumps(data).encode("utf-8")
    req = urllib.request.Request(BASE + path, data=body, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        payload = r.read()
        return (payload, json.loads(r.headers.get("X-Info") or "{}")) if raw else json.loads(payload)


def wait_ready(kinds, seconds=240):
    t0 = time.time()
    while time.time() - t0 < seconds:
        try:
            h = get("/health")
            states = {k: h[k]["status"] for k in kinds}
            if all(s == "ready" for s in states.values()):
                return h
            if any(s.startswith("error") for s in states.values()):
                raise SystemExit(f"engine failed: {states}")
        except OSError:
            pass
        time.sleep(1)
    raise SystemExit("speech service did not become ready")


def main():
    h = wait_ready(("stt", "tts", "embed"))
    print("health:", {k: (v["engine"], v["model"], v["device"]) for k, v in h.items() if isinstance(v, dict)})
    voices = get("/voices")["voices"]
    print("voices:", len(voices), "| pt-br:", [v["id"] for v in voices if v["native"] == "pt"])

    lines = [
        ("pm_alex", "Calma aí, deixa eu ver. Vamos <en>lock in</en> hoje, galera."),
        ("pm_alex", "That was bizarro, mano. Não acredito que ele errou esse tiro."),
        ("pf_dora", "Oi gente, tudo bem? O timer da pizza acabou."),
        ("am_michael", "Yeah, I think we should queue again. Bora mais uma?"),
    ]
    lexicon = {"bizarro": {"lang": "pt"}, "lock in": {"lang": "en"}}
    for i, (voice, text) in enumerate(lines):
        t0 = time.time()
        pcm, info = post("/tts", {"text": text, "voice": voice, "speed": 1.0, "lexicon": lexicon}, raw=True)
        tts_ms = int((time.time() - t0) * 1000)
        with wave.open(os.path.join(ROOT, "data", f"check_{i}_{voice}.wav"), "wb") as w:
            w.setnchannels(2); w.setsampwidth(2); w.setframerate(48000); w.writeframes(pcm)
        stereo = np.frombuffer(pcm, dtype="<i2").reshape(-1, 2)
        mono16 = stereo[:, 0].astype(np.float32).reshape(-1, 3).mean(axis=1) if len(stereo) % 3 == 0 else \
            stereo[: len(stereo) // 3 * 3, 0].astype(np.float32).reshape(-1, 3).mean(axis=1)
        opts = urllib.parse.quote(json.dumps({"langs": ["pt", "en"], "prompt": "Jack, lock in, bizarro"}))
        t0 = time.time()
        res = post(f"/stt?opts={opts}", mono16.astype("<i2").tobytes())
        stt_ms = int((time.time() - t0) * 1000)
        rtf = info["duration_ms"] / max(1, info["ms"])
        print(f"\n[{voice}] said:  {text}")
        print(f"         spans: {info['spans']}")
        print(f"         heard: ({res.get('language')}) {res.get('text')!r}")
        print(f"         audio {info['duration_ms']} ms | tts {tts_ms} ms ({rtf:.1f}x realtime) | stt {stt_ms} ms")

    silence = np.zeros(16000, dtype="<i2").tobytes()
    print("\nsilence ->", post("/stt?opts=%7B%7D", silence))

    t0 = time.time()
    texts = ["Rafa mudou de emprego em março", "o servidor de Minecraft caiu ontem", "we argued about the trip to Floripa"]
    vecs = np.array(post("/embed", {"texts": texts, "kind": "passage"})["vectors"], dtype=np.float32)
    q = np.array(post("/embed", {"texts": ["when did Rafa change jobs?"], "kind": "query"})["vectors"][0], dtype=np.float32)
    print(f"\nembed: dim {vecs.shape[1]} in {int((time.time() - t0) * 1000)} ms; query matches:",
          [(round(float(s), 3), t) for s, t in sorted(zip(vecs @ q, texts), reverse=True)])


if __name__ == "__main__":
    main()
