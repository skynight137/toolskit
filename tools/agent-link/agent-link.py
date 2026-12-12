#!/usr/bin/env python3
"""agent-link — bespoke agent-to-agent prompt server + client (toolskit).

Why not ACP: the Agent Client Protocol's standard transport is stdio
(the client spawns the agent as a subprocess); network transports are
still draft and carry no auth, and ACP assumes a continuously running
agent process with its own LLM/tool loop, which a Muse VM does not
have. Both ends here are the operator's own agents and the payload is
just a question and an answer, so a small bespoke HTTP API is the
right size. See README.md in this directory.

Shape (same pattern as the xbotz events pipeline):
  peer agent --POST /prompt (bearer, SSE)--> this server
  server appends the job to a spool and streams status back
  a hook wakes the local main agent, which reads pending jobs,
  does the work, and posts the result back with `agent-link reply`
  the SSE stream then delivers the result to the caller

The server never runs an LLM and never executes prompt content; it is
a mailbox with a live stream. Binding is loopback by default: on a
Muse VM tailscaled runs userspace, so inbound tailnet connections are
forwarded to 127.0.0.1 — peers reach http://<tailnet-ip>:<port> while
the port stays closed to everything else.

Subcommands:
  serve                 run the HTTP server (systemd unit)
  ask <peer> <prompt>   send a prompt to a peer, wait for the result
  reply <job_id> <text> post a result for a local job (main agent)
  jobs                  list local jobs and their status

Config (env):
  AGENT_LINK_TOKEN   bearer token for this VM (required for serve)
  AGENT_LINK_PORT    default 8330
  AGENT_LINK_BIND    default 127.0.0.1
  AGENT_LINK_NAME    default hostname
  AGENT_LINK_STATE   default $XDG_STATE_HOME/agent-link
Peers for `ask`: ~/.config/agent-link/peers.json (mode 600)
  {"muse-zoro": {"url": "http://100.x.y.z:8330", "token": "..."}}
"""

from __future__ import annotations

import argparse
import json
import os
import secrets
import socket
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

VERSION = "1.0.3"
DEFAULT_PORT = 8330


def state_dir() -> Path:
    raw = os.environ.get("AGENT_LINK_STATE")
    if raw:
        return Path(raw)
    xdg = os.environ.get("XDG_STATE_HOME") or str(Path.home() / ".local" / "state")
    return Path(xdg) / "agent-link"


def agent_name() -> str:
    name = os.environ.get("AGENT_LINK_NAME")
    if name:
        return name
    # Installer records the chosen name so the client identifies itself
    # correctly even outside the unit's environment (hostname on a Muse
    # VM is a generic runtime name, not the agent's).
    name_file = Path.home() / ".config" / "agent-link" / "name"
    if name_file.exists():
        recorded = name_file.read_text().strip()
        if recorded:
            return recorded
    return socket.gethostname()


# ---------------------------------------------------------------- jobs

class JobStore:
    """Jobs on disk: one JSON file per job plus an append-only spool.

    The spool (jobs.jsonl) is what the wake hook watches by line count;
    the per-job file carries status/result for polling and restarts.
    """

    def __init__(self, root: Path):
        self.root = root
        self.jobs_dir = root / "jobs"
        self.spool = root / "jobs.jsonl"
        self.lock = threading.Lock()
        self.conditions: dict[str, threading.Condition] = {}
        self.jobs_dir.mkdir(parents=True, exist_ok=True)

    def _path(self, job_id: str) -> Path:
        return self.jobs_dir / f"{job_id}.json"

    def create(self, prompt: str, sender: str) -> dict:
        job = {
            "id": secrets.token_hex(8),
            "from": sender,
            "prompt": prompt,
            "status": "pending",
            "result": None,
            "created_at": int(time.time()),
            "finished_at": None,
        }
        with self.lock:
            self._path(job["id"]).write_text(json.dumps(job))
            with self.spool.open("a") as fh:
                fh.write(json.dumps({k: job[k] for k in ("id", "from", "created_at")}) + "\n")
            self.conditions[job["id"]] = threading.Condition()
        return job

    def get(self, job_id: str) -> dict | None:
        path = self._path(job_id)
        if not path.exists():
            return None
        try:
            return json.loads(path.read_text())
        except (OSError, json.JSONDecodeError):
            return None

    def finish(self, job_id: str, status: str, result: str) -> dict | None:
        with self.lock:
            job = self.get(job_id)
            if job is None:
                return None
            if job["status"] == "pending":
                job["status"] = status
                job["result"] = result
                job["finished_at"] = int(time.time())
                self._path(job_id).write_text(json.dumps(job))
            cond = self.conditions.get(job_id)
        if cond is not None:
            with cond:
                cond.notify_all()
        return job

    def wait(self, job_id: str, timeout: float) -> dict | None:
        """Block until the job finishes or timeout; returns latest state."""
        deadline = time.time() + timeout
        while True:
            job = self.get(job_id)
            if job is None or job["status"] != "pending":
                return job
            remaining = deadline - time.time()
            if remaining <= 0:
                return job
            with self.lock:
                cond = self.conditions.setdefault(job_id, threading.Condition())
            with cond:
                cond.wait(timeout=min(remaining, 15))

    def list_jobs(self) -> list[dict]:
        jobs = []
        for path in sorted(self.jobs_dir.glob("*.json")):
            try:
                jobs.append(json.loads(path.read_text()))
            except (OSError, json.JSONDecodeError):
                continue
        return sorted(jobs, key=lambda j: j["created_at"])


# ---------------------------------------------------------------- server

def make_handler(store: JobStore, token: str):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):  # keep journal clean
            sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

        def _send_json(self, code: int, payload: dict):
            body = json.dumps(payload).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _authed(self) -> bool:
            header = self.headers.get("Authorization", "")
            return secrets.compare_digest(header, f"Bearer {token}")

        def _read_json(self) -> dict | None:
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                return None
            if length <= 0 or length > 1_000_000:
                return None
            try:
                return json.loads(self.rfile.read(length))
            except (OSError, json.JSONDecodeError):
                return None

        def do_GET(self):
            if self.path == "/health":
                pending = sum(1 for j in store.list_jobs() if j["status"] == "pending")
                self._send_json(200, {"ok": True, "name": agent_name(),
                                      "version": VERSION, "pending": pending})
                return
            if self.path.startswith("/jobs/"):
                if not self._authed():
                    self._send_json(401, {"error": "unauthorized"})
                    return
                job = store.get(self.path[len("/jobs/"):])
                if job is None:
                    self._send_json(404, {"error": "no such job"})
                else:
                    self._send_json(200, job)
                return
            self._send_json(404, {"error": "not found"})

        def do_POST(self):
            if not self._authed():
                self._send_json(401, {"error": "unauthorized"})
                return
            if self.path == "/prompt":
                self._handle_prompt()
            elif self.path.startswith("/jobs/") and self.path.endswith("/result"):
                self._handle_result(self.path[len("/jobs/"):-len("/result")])
            else:
                self._send_json(404, {"error": "not found"})

        def _handle_result(self, job_id: str):
            payload = self._read_json()
            if not payload or not isinstance(payload.get("result"), str):
                self._send_json(400, {"error": "result (string) required"})
                return
            status = payload.get("status", "done")
            if status not in ("done", "error"):
                self._send_json(400, {"error": "status must be done|error"})
                return
            job = store.finish(job_id, status, payload["result"])
            if job is None:
                self._send_json(404, {"error": "no such job"})
            else:
                self._send_json(200, {"id": job["id"], "status": job["status"]})

        def _handle_prompt(self):
            payload = self._read_json()
            if not payload or not isinstance(payload.get("prompt"), str) or not payload["prompt"].strip():
                self._send_json(400, {"error": "prompt (non-empty string) required"})
                return
            sender = str(payload.get("from") or "unknown")[:64]
            try:
                timeout = float(payload.get("timeout") or 600)
            except (TypeError, ValueError):
                timeout = 600
            timeout = max(1.0, min(timeout, 3600.0))
            job = store.create(payload["prompt"], sender)

            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True

            def emit(event: str, data: dict):
                self.wfile.write(f"event: {event}\ndata: {json.dumps(data)}\n\n".encode())
                self.wfile.flush()

            try:
                emit("accepted", {"id": job["id"], "agent": agent_name()})
                deadline = time.time() + timeout
                while True:
                    remaining = deadline - time.time()
                    if remaining <= 0:
                        emit("timeout", {"id": job["id"],
                                         "error": f"no result within {timeout:.0f}s; job stays pending, poll GET /jobs/{job['id']}"})
                        return
                    current = store.wait(job["id"], min(remaining, 15))
                    if current is None:
                        emit("error", {"id": job["id"], "error": "job vanished"})
                        return
                    if current["status"] != "pending":
                        emit("result", {"id": job["id"], "status": current["status"],
                                        "result": current["result"]})
                        return
                    self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                # Caller went away; the job stays pending for the agent.
                return

    return Handler


def cmd_serve(_args) -> int:
    token = os.environ.get("AGENT_LINK_TOKEN", "")
    if not token:
        print("agent-link: AGENT_LINK_TOKEN is required", file=sys.stderr)
        return 2
    port = int(os.environ.get("AGENT_LINK_PORT") or DEFAULT_PORT)
    bind = os.environ.get("AGENT_LINK_BIND") or "127.0.0.1"
    store = JobStore(state_dir())
    server = ThreadingHTTPServer((bind, port), make_handler(store, token))
    print(f"agent-link {VERSION} '{agent_name()}' listening on {bind}:{port}, state {store.root}",
          file=sys.stderr)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


# ---------------------------------------------------------------- client

def load_peers() -> dict:
    path = Path.home() / ".config" / "agent-link" / "peers.json"
    if not path.exists():
        return {}
    return json.loads(path.read_text())


def _is_tailnet_host(host: str) -> bool:
    if host.endswith(".ts.net"):
        return True
    parts = host.split(".")
    return (len(parts) == 4 and parts[0] == "100"
            and parts[1].isdigit() and 64 <= int(parts[1]) <= 127)


def _connect(host: str, port: int, timeout: float) -> socket.socket:
    """Direct TCP, or via the tailnet SOCKS5 proxy for tailnet peers.

    A Muse VM has no TUN: tailscaled is userspace, so 100.x / *.ts.net
    destinations are unreachable directly and must go through the
    SOCKS5 proxy tailscaled exposes (default 127.0.0.1:1055, override
    with AGENT_LINK_SOCKS=host:port, disable with AGENT_LINK_SOCKS=off).
    """
    socks = os.environ.get("AGENT_LINK_SOCKS", "127.0.0.1:1055")
    if socks == "off" or not _is_tailnet_host(host):
        return socket.create_connection((host, port), timeout=timeout)
    socks_host, _, socks_port = socks.rpartition(":")
    sock = socket.create_connection((socks_host, int(socks_port)), timeout=timeout)
    sock.settimeout(timeout)
    sock.sendall(b"\x05\x01\x00")  # SOCKS5, one method: no auth
    greeting = sock.recv(2)
    if greeting != b"\x05\x00":
        sock.close()
        raise OSError(f"SOCKS5 greeting rejected: {greeting!r}")
    host_bytes = host.encode()
    sock.sendall(b"\x05\x01\x00\x03" + bytes([len(host_bytes)]) + host_bytes
                 + port.to_bytes(2, "big"))
    reply = sock.recv(4)
    if len(reply) < 4 or reply[1] != 0:
        sock.close()
        raise OSError(f"SOCKS5 CONNECT failed: {reply!r}")
    atyp = reply[3]
    if atyp == 1:
        sock.recv(4 + 2)
    elif atyp == 3:
        sock.recv(sock.recv(1)[0] + 2)
    elif atyp == 4:
        sock.recv(16 + 2)
    return sock


def _post_sse(url: str, token: str, payload: dict, timeout: float):
    """POST JSON, yield (event, data) from the SSE response stream."""
    from urllib.parse import urlparse
    parsed = urlparse(url)
    host = parsed.hostname or ""
    port = parsed.port or 80
    body = json.dumps(payload).encode()
    request = (
        f"POST {parsed.path or '/'} HTTP/1.1\r\n"
        f"Host: {host}:{port}\r\n"
        f"Authorization: Bearer {token}\r\n"
        "Content-Type: application/json\r\n"
        f"Content-Length: {len(body)}\r\n"
        "Connection: close\r\n\r\n"
    ).encode() + body
    sock = _connect(host, port, timeout=min(timeout, 30))
    sock.settimeout(timeout + 30)
    try:
        sock.sendall(request)
        stream = sock.makefile("rb")
        status = stream.readline().decode(errors="replace").strip()
        if " 200 " not in status:
            detail = stream.read(500).decode(errors="replace")
            raise OSError(f"peer answered {status}: {detail}")
        while True:  # headers
            line = stream.readline()
            if line in (b"\r\n", b"\n", b""):
                break
        event = None
        for raw in stream:
            line = raw.decode(errors="replace").rstrip("\r\n")
            if line.startswith("event: "):
                event = line[len("event: "):]
            elif line.startswith("data: "):
                yield event, json.loads(line[len("data: "):])
    finally:
        sock.close()


def _get_job(peer_url: str, token: str, job_id: str, timeout: float) -> dict | None:
    """GET /jobs/<id> once; None when unreachable or not found."""
    from urllib.parse import urlparse
    parsed = urlparse(peer_url)
    host = parsed.hostname or ""
    port = parsed.port or 80
    request = (
        f"GET /jobs/{job_id} HTTP/1.1\r\n"
        f"Host: {host}:{port}\r\n"
        f"Authorization: Bearer {token}\r\n"
        "Connection: close\r\n\r\n"
    ).encode()
    try:
        sock = _connect(host, port, timeout=min(timeout, 15))
    except OSError:
        return None
    try:
        sock.settimeout(min(timeout, 15))
        sock.sendall(request)
        stream = sock.makefile("rb")
        status = stream.readline().decode(errors="replace")
        if " 200 " not in status:
            return None
        length = None
        while True:
            line = stream.readline()
            if line in (b"\r\n", b"\n", b""):
                break
            if line.lower().startswith(b"content-length:"):
                length = int(line.split(b":", 1)[1])
        body = stream.read(length) if length else stream.read()
        return json.loads(body)
    except (OSError, json.JSONDecodeError, ValueError):
        return None
    finally:
        sock.close()


def cmd_ask(args) -> int:
    peers = load_peers()
    peer = peers.get(args.peer)
    if peer is None:
        known = ", ".join(sorted(peers)) or "(none configured)"
        print(f"agent-link: unknown peer '{args.peer}'; configured: {known}", file=sys.stderr)
        return 2
    prompt = " ".join(args.prompt)
    job_id = None
    deadline = time.time() + args.timeout
    try:
        for event, data in _post_sse(
                peer["url"].rstrip("/") + "/prompt", peer["token"],
                {"prompt": prompt, "from": agent_name(), "timeout": args.timeout},
                args.timeout):
            if event == "accepted":
                job_id = data.get("id")
                print(f"[accepted by {data.get('agent')} job {job_id}]",
                      file=sys.stderr)
            elif event == "result":
                print(data.get("result") or "")
                return 0 if data.get("status") == "done" else 1
            elif event in ("timeout", "error"):
                print(f"agent-link: {data.get('error')}", file=sys.stderr)
                return 3
    except OSError as exc:
        if job_id is None:
            print(f"agent-link: cannot reach {args.peer}: {exc}", file=sys.stderr)
            return 3
        print(f"[stream dropped ({exc}); polling job {job_id}]", file=sys.stderr)
    if job_id is None:
        print("agent-link: stream ended without a result", file=sys.stderr)
        return 3
    # Stream ended without a result (e.g. peer server restarted mid-job).
    # The job survives server-side; poll it until done or deadline.
    print(f"[stream ended; polling job {job_id}]", file=sys.stderr)
    while time.time() < deadline:
        job = _get_job(peer["url"], peer["token"], job_id,
                       max(1.0, deadline - time.time()))
        if job is not None and job.get("status") != "pending":
            print(job.get("result") or "")
            return 0 if job.get("status") == "done" else 1
        time.sleep(5)
    print(f"agent-link: no result within {args.timeout:.0f}s; job {job_id} stays pending",
          file=sys.stderr)
    return 3


def local_token() -> str:
    token = os.environ.get("AGENT_LINK_TOKEN", "")
    if token:
        return token
    env_file = Path.home() / ".config" / "secrets" / "agent-link.env"
    if env_file.exists():
        for line in env_file.read_text().splitlines():
            if line.startswith("AGENT_LINK_TOKEN="):
                return line.split("=", 1)[1].strip()
    return ""


def cmd_reply(args) -> int:
    text = " ".join(args.text) if args.text else sys.stdin.read()
    token = local_token()
    if not token:
        print("agent-link: no local token (AGENT_LINK_TOKEN or ~/.config/secrets/agent-link.env)",
              file=sys.stderr)
        return 2
    port = int(os.environ.get("AGENT_LINK_PORT") or DEFAULT_PORT)
    body = json.dumps({"status": args.status, "result": text}).encode()
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/jobs/{args.job_id}/result", data=body, method="POST",
        headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=10) as resp:
            print(resp.read().decode())
            return 0
    except OSError as exc:
        print(f"agent-link: reply failed: {exc}", file=sys.stderr)
        return 3


def cmd_jobs(_args) -> int:
    store = JobStore(state_dir())
    for job in store.list_jobs():
        when = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(job["created_at"]))
        preview = job["prompt"].replace("\n", " ")[:80]
        print(f"{job['id']}  {job['status']:<7}  from={job['from']}  {when}  {preview}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(prog="agent-link", description=__doc__.splitlines()[0])
    parser.add_argument("--version", action="version", version=VERSION)
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve", help="run the HTTP server")
    ask = sub.add_parser("ask", help="send a prompt to a peer and wait")
    ask.add_argument("peer")
    ask.add_argument("prompt", nargs="+")
    ask.add_argument("--timeout", type=float, default=600)
    reply = sub.add_parser("reply", help="post a result for a local job")
    reply.add_argument("job_id")
    reply.add_argument("text", nargs="*")
    reply.add_argument("--status", choices=("done", "error"), default="done")
    sub.add_parser("jobs", help="list local jobs")
    args = parser.parse_args()
    return {"serve": cmd_serve, "ask": cmd_ask,
            "reply": cmd_reply, "jobs": cmd_jobs}[args.cmd](args)


if __name__ == "__main__":
    sys.exit(main())
