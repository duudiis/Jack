"""The bot's local speech service: speech to text, text to speech and embeddings over HTTP on 127.0.0.1.

Standard library only for the server; the engines live in engines.py. Started by the Node app.

  GET  /health            which engines are ready
  GET  /voices            voices the TTS engine offers
  POST /stt?opts=<json>   body: raw PCM, 16 kHz mono s16le  -> {text, language, ...}
                          opts.live: someone still talking   -> {words: [{w, s, e}]} or {busy: true}
  POST /tts               body: {text, voice, speed, lexicon, hint} -> raw PCM, 48 kHz stereo s16le
  POST /embed             body: {texts, kind: "query"|"passage"} -> {dim, vectors}
  POST /shutdown
"""
import argparse
import json
import os
import sys
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import engines  # noqa: E402
import fetch_models  # noqa: E402

STATE = {"stt": None, "tts": None, "embed": None}
STATUS = {"stt": "off", "tts": "off", "embed": "off"}
CONFIG = {}


for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8")
    except Exception:  # noqa: BLE001
        pass


def log(*args):
    print("[speech]", *args, flush=True)


def load(kind):
    cfg = dict(CONFIG.get(kind) or {})
    registry = {"stt": engines.STT, "tts": engines.TTS, "embed": engines.EMBED}[kind]
    name = cfg.pop("engine", next(iter(registry)))
    STATUS[kind] = "loading"
    try:
        if kind == "tts" and name == "kokoro_onnx":
            fetch_models.kokoro()
        elif kind == "embed":
            fetch_models.e5()
        elif kind == "stt" and name == "openai_whisper":
            fetch_models.whisper_model(cfg.get("model", "turbo"))
        STATE[kind] = registry[name](**cfg)
        STATUS[kind] = "ready"
        log(f"{kind} ready: {name} ({getattr(STATE[kind], 'model_name', '')})")
    except Exception as e:  # noqa: BLE001
        STATUS[kind] = f"error: {e}"
        log(f"{kind} failed to load:", traceback.format_exc())


GONE = (ConnectionAbortedError, ConnectionResetError, BrokenPipeError)  # the caller hung up: normal on barge-in


class QuietServer(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        if not isinstance(sys.exc_info()[1], GONE):
            super().handle_error(request, client_address)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_):
        pass

    def send_json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def need(self, kind):
        if STATE[kind] is None:
            self.send_json({"error": f"{kind} is {STATUS[kind]}"}, 503)
            return None
        return STATE[kind]

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/health":
            info = {k: {"status": STATUS[k], "engine": getattr(STATE[k], "name", None),
                        "model": getattr(STATE[k], "model_name", None),
                        "device": getattr(STATE[k], "device", "cpu") if STATE[k] else None} for k in STATE}
            return self.send_json({"ok": True, **info})
        if path == "/voices":
            tts = self.need("tts")
            return tts and self.send_json({"voices": tts.voices()})
        self.send_json({"error": "not found"}, 404)

    def do_POST(self):
        url = urlparse(self.path)
        try:
            if url.path == "/stt":
                stt = self.need("stt")
                if not stt:
                    self.body()
                    return
                opts = json.loads((parse_qs(url.query).get("opts") or ["{}"])[0])
                audio = np.frombuffer(self.body(), dtype="<i2").astype(np.float32) / 32768.0
                if opts.get("live") and not hasattr(stt, "live"):
                    return self.send_json({"unsupported": True})
                res = (stt.live if opts.get("live") else stt.transcribe)(audio, tuple(opts.get("langs") or ("pt", "en")), opts.get("lock") or "auto",
                                     opts.get("prior"), opts.get("prompt"))
                return self.send_json(res)
            if url.path == "/tts":
                tts = self.need("tts")
                req = json.loads(self.body() or b"{}")
                if not tts:
                    return
                pcm, info = tts.synthesize(req.get("text") or "", req.get("voice"), req.get("speed") or 1.0,
                                           req.get("lexicon"), req.get("hint"), req.get("volume") or 1.0)
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(pcm)))
                self.send_header("X-Info", json.dumps(info, ensure_ascii=True))
                self.end_headers()
                self.wfile.write(pcm)
                return
            if url.path == "/tts_stream":
                # audio goes out in chunks as it is generated, so playback can start before the sentence is done
                tts = self.need("tts")
                req = json.loads(self.body() or b"{}")
                if not tts:
                    return
                chunks = tts.stream(req.get("text") or "", req.get("voice"), req.get("speed") or 1.0,
                                    req.get("lexicon"), req.get("hint"), req.get("volume") or 1.0)
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                try:
                    for chunk in chunks:
                        if chunk:
                            self.wfile.write(b"%x\r\n" % len(chunk) + chunk + b"\r\n")
                            self.wfile.flush()
                    self.wfile.write(b"0\r\n\r\n")
                finally:
                    chunks.close()  # the listener hung up (someone talked over the bot): stop generating
                return
            if url.path == "/embed":
                emb = self.need("embed")
                req = json.loads(self.body() or b"{}")
                if not emb:
                    return
                vecs = emb.embed(req.get("texts") or [], req.get("kind") or "passage")
                return self.send_json({"dim": int(vecs.shape[1]) if len(vecs) else emb.dim,
                                       "vectors": [[round(float(x), 5) for x in v] for v in vecs]})
            if url.path == "/shutdown":
                self.send_json({"ok": True})
                threading.Thread(target=lambda: os._exit(0), daemon=True).start()
                return
            self.body()
            self.send_json({"error": "not found"}, 404)
        except GONE:
            self.close_connection = True
        except Exception as e:  # noqa: BLE001
            log("request failed:", traceback.format_exc())
            try:
                self.send_json({"error": str(e)}, 500)
            except Exception:  # noqa: BLE001
                pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8177)
    ap.add_argument("--config", default="{}", help="JSON: {stt:{engine,model,device}, tts:{...}, embed:{...}}")
    ap.add_argument("--only", default="stt,tts,embed", help="which engines to load")
    args = ap.parse_args()
    CONFIG.update(json.loads(args.config))
    # if a native library ever crashes the process, leave a Python stack trace in the log first
    import faulthandler
    faulthandler.enable(all_threads=True)
    server = QuietServer(("127.0.0.1", args.port), Handler)
    log(f"listening on 127.0.0.1:{args.port}")
    # embeddings and TTS are quick to load; speech recognition is the slow one, so it goes last
    order = [k for k in ("embed", "tts", "stt") if k in args.only.split(",")]
    threading.Thread(target=lambda: [load(k) for k in order], daemon=True).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
