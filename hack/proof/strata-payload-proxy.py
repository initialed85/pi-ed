#!/usr/bin/env python3
"""Fingerprint every chat request that passes through, so two turns' prompts can be compared.

This is how the reverse-compaction cache question was settled: Pi's live turn and the summary
request it makes are two bodies, and the prompt the engine renders depends on fields the
messages do not show (`chat_template_kwargs.enable_thinking`, for one). One JSON line per
request with a per-message hash, the system head, the tool hash and the params that matter,
and the full body beside it.

    ./strata-payload-proxy.py --listen 8089 --upstream 8088 --dir ./logs

Both sides are local to this host by default; bind the listener wider only on purpose.
"""
import argparse
import hashlib
import http.client
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PARAMS = (
    "temperature",
    "top_p",
    "top_k",
    "min_p",
    "max_tokens",
    "presence_penalty",
    "repeat_penalty",
    "reasoning_effort",
    "chat_template_kwargs",
    "chat_template_args",
    "thinking",
    "reasoning",
)


def msg_sig(m):
    h = hashlib.sha256()
    h.update((m.get("role") or "").encode())
    c = m.get("content")
    if isinstance(c, str):
        h.update(c.encode())
        clen = len(c)
    elif c is None:
        clen = 0
    else:
        s = json.dumps(c, sort_keys=True)
        h.update(s.encode())
        clen = len(s)
    if m.get("tool_calls"):
        h.update(json.dumps(m["tool_calls"], sort_keys=True).encode())
    if m.get("tool_call_id"):
        h.update(str(m["tool_call_id"]).encode())
    return [m.get("role"), h.hexdigest()[:12], clen]


def make_handler(upstream, log_path, bodies_path):
    class H(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *a):
            pass

        def _serve(self):
            n = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(n) if n else b""
            if body and "/chat/completions" in self.path:
                try:
                    d = json.loads(body)
                except Exception:
                    d = None
                if isinstance(d, dict):
                    msgs = d.get("messages") or []
                    head = (msgs[0].get("content") or "") if msgs else ""
                    tools = d.get("tools")
                    ent = {
                        "ts": time.time(),
                        "path": self.path,
                        "model": d.get("model"),
                        "stream": d.get("stream"),
                        "n": len(msgs),
                        "tools": hashlib.sha256(json.dumps(tools, sort_keys=True).encode()).hexdigest()[:12] if tools else None,
                        "ntools": len(tools) if tools else 0,
                        "params": {k: d.get(k) for k in PARAMS if d.get(k) is not None},
                        "sys_head": head[:120] if isinstance(head, str) else "",
                        "sig": [msg_sig(m) for m in msgs],
                    }
                    with open(log_path, "a") as f:
                        f.write(json.dumps(ent) + "\n")
                    with open(bodies_path, "a") as f:
                        f.write(json.dumps({"ts": ent["ts"], "d": d}, sort_keys=True) + "\n")
            hdrs = {k: v for k, v in self.headers.items() if k.lower() not in ("host", "content-length", "connection")}
            try:
                c = http.client.HTTPConnection(*upstream, timeout=3600)
                c.request(self.command, self.path, body=body or None, headers=hdrs)
                r = c.getresponse()
            except Exception as e:
                self.send_response(502)
                self.send_header("Content-Length", "0")
                self.end_headers()
                sys.stderr.write(f"upstream error: {e}\n")
                return
            self.send_response(r.status)
            for k, v in r.getheaders():
                if k.lower() in ("transfer-encoding", "connection", "content-length"):
                    continue
                self.send_header(k, v)
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True
            while True:
                chunk = r.read(8192)
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                    self.wfile.flush()
                except Exception:
                    break

        do_GET = _serve
        do_POST = _serve

    return H


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--listen", type=int, default=8089)
    ap.add_argument("--bind", default="127.0.0.1")
    ap.add_argument("--upstream", default="127.0.0.1:8088", help="host:port")
    ap.add_argument("--dir", default=os.path.expanduser("~/Projects/Home/rustingstrata/logs"))
    args = ap.parse_args()
    host, _, port = args.upstream.rpartition(":")
    os.makedirs(args.dir, exist_ok=True)
    handler = make_handler((host, int(port)), os.path.join(args.dir, "payloads.jsonl"), os.path.join(args.dir, "bodies.jsonl"))
    srv = ThreadingHTTPServer((args.bind, args.listen), handler)
    print(f"proxy {args.bind}:{args.listen} -> {args.upstream}, log {args.dir}/payloads.jsonl", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
