#!/usr/bin/env python3
"""Solstice dev server: static files (replaces "python3 -m http.server 8734") plus POST /api/coach.

/api/coach keeps XAI_API_KEY on the server side (never in the page) and asks Grok to EXPLAIN
engine-verified facts. Standard library only.

  export XAI_API_KEY=...            # required for Grok notes; without it the game still works (templates)
  python3 server/coach_server.py    # http://localhost:8734

Env: SOLSTICE_PORT (8734)  SOLSTICE_COACH_MODEL (grok-4.7)  SOLSTICE_COACH_API (responses|chat)
     XAI_BASE_URL (https://api.x.ai/v1)  SOLSTICE_PROMPT_DIR (<repo>/coach/prompts)
"""
import json
import mimetypes
import os
import sys
import time
import urllib.error
import urllib.request
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PROMPTS = Path(os.environ.get("SOLSTICE_PROMPT_DIR", ROOT / "coach" / "prompts"))
PORT = int(os.environ.get("SOLSTICE_PORT", "8734"))
MODEL = os.environ.get("SOLSTICE_COACH_MODEL", "grok-4.7")
API = os.environ.get("SOLSTICE_COACH_API", "responses")
BASE = os.environ.get("XAI_BASE_URL", "https://api.x.ai/v1").rstrip("/")
MAX_BODY = 24_000
MIN_GAP = 0.4  # seconds between model calls: a human-paced game never needs more

mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("text/javascript", ".js")

_last_call = 0.0


def load(name: str) -> str:
    return (PROMPTS / name).read_text(encoding="utf-8")


def build_request(kind: str, facts: dict) -> dict:
    if kind not in ("move", "recap"):
        raise ValueError("unknown kind")
    system = load("system.md")
    template = load(f"{kind}.md")
    user = template.replace("{{FACTS_JSON}}", json.dumps(facts, ensure_ascii=False, separators=(",", ":")))
    schema = json.loads(load(f"schemas/{kind}.json"))
    name = "move_note" if kind == "move" else "game_recap"
    if API == "chat":
        return {
            "model": MODEL,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "response_format": {"type": "json_schema", "json_schema": {"name": name, "strict": True, "schema": schema}},
            "max_tokens": 900,
        }
    return {
        "model": MODEL,
        "input": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        "text": {"format": {"type": "json_schema", "name": name, "strict": True, "schema": schema}},
        "max_output_tokens": 900,
    }


def extract_text(payload: dict) -> str:
    if API == "chat":
        return payload["choices"][0]["message"]["content"]
    if isinstance(payload.get("output_text"), str):
        return payload["output_text"]
    for item in payload.get("output", []):
        if item.get("type") == "message":
            for part in item.get("content", []):
                if part.get("type") in ("output_text", "text") and part.get("text"):
                    return part["text"]
    raise ValueError("no text in model response")


def call_grok(body: dict) -> dict:
    key = os.environ.get("XAI_API_KEY")
    if not key:
        raise PermissionError("XAI_API_KEY is not set")
    url = BASE + ("/chat/completions" if API == "chat" else "/responses")
    req = urllib.request.Request(
        url,
        data=json.dumps(body).encode(),
        headers={"authorization": "Bearer " + key, "content-type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=40) as res:
        return json.load(res)


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):  # quiet; never log request bodies
        if "--verbose" in sys.argv:
            super().log_message(fmt, *args)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _json(self, status: int, obj: dict):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        global _last_call
        if self.path != "/api/coach":
            return self._json(404, {"error": "not found"})
        if self.headers.get("origin") and f"localhost:{PORT}" not in self.headers["origin"] and f"127.0.0.1:{PORT}" not in self.headers["origin"]:
            return self._json(403, {"error": "origin"})
        length = int(self.headers.get("content-length") or 0)
        if length <= 0 or length > MAX_BODY:
            return self._json(413, {"error": "body size"})
        try:
            req = json.loads(self.rfile.read(length))
            body = build_request(req["kind"], req["facts"])
        except Exception as exc:  # malformed request
            return self._json(400, {"error": f"bad request: {exc}"})
        wait = _last_call + MIN_GAP - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        _last_call = time.monotonic()
        try:
            payload = call_grok(body)
            data = json.loads(extract_text(payload))
        except PermissionError as exc:
            return self._json(503, {"error": str(exc)})
        except urllib.error.HTTPError as exc:
            return self._json(502, {"error": f"upstream {exc.code}"})
        except Exception as exc:
            return self._json(502, {"error": f"upstream failure: {type(exc).__name__}"})
        return self._json(200, {"data": data, "model": MODEL})


def main():
    handler = partial(Handler, directory=str(ROOT))
    with ThreadingHTTPServer(("127.0.0.1", PORT), handler) as httpd:
        note = "Grok notes on" if os.environ.get("XAI_API_KEY") else "no XAI_API_KEY: engine-only notes"
        print(f"Solstice on http://localhost:{PORT}  ({note}; model {MODEL}, api {API})")
        httpd.serve_forever()


if __name__ == "__main__":
    main()
