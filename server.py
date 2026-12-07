"""Local bird atlas study server. Run with Python 3.9+."""
import argparse
import base64
import hashlib
import hmac
import json
import logging
import mimetypes
import os
import re
import secrets
import shutil
import sqlite3
import time
import uuid
from contextlib import closing, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit


HERE = Path(__file__).resolve().parent
PUBLIC = HERE / "public"
DEFAULT_LIMIT_MS = 600000
ATLAS = HERE / "docs" / "atlas" / "b"
MAX_BATCH = 5000
MAX_BODY = 8 * 1024 * 1024
ASSET_TYPES = {".html", ".js", ".css", ".jpg", ".jpeg", ".png", ".svg",
               ".webp", ".ico", ".woff", ".woff2"}


def default_data_dir():
    value = os.environ.get("ATLAS_STUDY_DATA_DIR")
    return Path(value).expanduser() if value else Path.home() / "BirdAtlasStudyData"


def clock_ms():
    return time.time_ns() // 1_000_000


class RequestError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def integer(value, name):
    if type(value) is not int or not 0 <= value <= 2**53 - 1:
        raise RequestError(400, "invalid_" + name)
    return value


def field(value, name, maximum):
    if not isinstance(value, str) or not 0 < len(value.strip()) <= maximum:
        raise RequestError(400, "invalid_" + name)
    value = value.strip()
    if not value.isprintable():
        raise RequestError(400, "invalid_" + name)
    return value


def elapsed(row, now):
    if row["started_at_ms"] is None:
        return 0
    if row["end_t_ms"] is not None:
        return row["end_t_ms"]
    return min(row["limit_ms"], max(0, now - row["started_at_ms"]))


def state(row, now):
    return {key: row[key] for key in (
        "status", "condition", "participant_id", "session_id", "reason", "limit_ms"
    )} | {"elapsed_ms": elapsed(row, now)}


def expire(conn, now):
    conn.execute("""UPDATE sessions SET status='ended', reason='time_limit',
        ended_at_ms=started_at_ms+limit_ms, end_t_ms=limit_ms
        WHERE status='active' AND started_at_ms+limit_ms<=?""", (now,))


def token_hash(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", value):
        raise RequestError(401, "invalid_token")
    return hashlib.sha256(value.encode("ascii")).hexdigest()


def parse_events(items):
    if not isinstance(items, list) or len(items) > MAX_BATCH:
        raise RequestError(400, "invalid_event_batch")
    events = []
    for item in items:
        if not isinstance(item, dict):
            raise RequestError(400, "invalid_event")
        eid = field(item.get("id"), "event_id", 128)
        seq = integer(item.get("seq"), "seq")
        offset = integer(item.get("t_ms"), "t_ms")
        kind = field(item.get("type"), "event_type", 96)
        data = item.get("data", {})
        if not isinstance(data, dict):
            raise RequestError(400, "invalid_event_data")
        payload = json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
        if len(payload.encode("utf-8")) > 32768:
            raise RequestError(400, "event_data_too_large")
        events.append((eid, seq, offset, kind, payload))
    return events


def record_events(conn, sid, events, cutoff, now):
    counts = {"accepted": 0, "duplicate": 0, "outside_window": 0}
    for event in events:
        eid, seq, t_ms, kind, data = event
        if t_ms > cutoff:
            counts["outside_window"] += 1
            continue
        try:
            conn.execute("INSERT INTO events VALUES (?,?,?,?,?,?,?)", (sid, *event, now))
        except sqlite3.IntegrityError:
            stored = conn.execute("""SELECT event_id,seq,t_ms,event_type,data_json FROM events
                WHERE session_id=? AND event_id=?""", (sid, eid)).fetchone()
            if not stored or tuple(stored) != (eid, seq, t_ms, kind, data):
                raise RequestError(409, "event_id_or_sequence_conflict")
            counts["duplicate"] += 1
        else:
            counts["accepted"] += 1
    return counts


class Study:
    def __init__(self, directory, limit_ms):
        self.limit = limit_ms
        self.directory = Path(directory).expanduser().resolve()
        for root in (PUBLIC, ATLAS):
            if self.directory == root.resolve() or root.resolve() in self.directory.parents:
                raise ValueError("Data directory must be outside a website directory")
        self.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.db = self.directory / "research.sqlite3"
        self.identities = self.directory / "identities.sqlite3"
        for file in (self.db, self.identities):
            file.touch(mode=0o600, exist_ok=True)
        with closing(self.connect()) as conn:
            conn.executescript("""
                CREATE TABLE IF NOT EXISTS sessions (
                    session_id TEXT PRIMARY KEY, participant_id TEXT NOT NULL UNIQUE,
                    condition TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
                    registered_at_ms INTEGER NOT NULL, started_at_ms INTEGER,
                    ended_at_ms INTEGER, limit_ms INTEGER NOT NULL,
                    status TEXT NOT NULL, reason TEXT, end_t_ms INTEGER, finalized_at_ms INTEGER
                );
                CREATE INDEX IF NOT EXISTS by_status ON sessions(status);
                CREATE TABLE IF NOT EXISTS events (
                    session_id TEXT NOT NULL REFERENCES sessions(session_id),
                    event_id TEXT NOT NULL, seq INTEGER NOT NULL, t_ms INTEGER NOT NULL,
                    event_type TEXT NOT NULL, data_json TEXT NOT NULL, received_at_ms INTEGER NOT NULL,
                    PRIMARY KEY(session_id,event_id), UNIQUE(session_id,seq)
                );
            """)
            expire(conn, clock_ms())
        with closing(sqlite3.connect(self.identities)) as conn, conn:
            conn.execute("""CREATE TABLE IF NOT EXISTS identities (
                participant_id TEXT PRIMARY KEY, name TEXT NOT NULL, student_number TEXT NOT NULL,
                registered_at_ms INTEGER NOT NULL)""")
            conn.execute("""CREATE TABLE IF NOT EXISTS registrations (
                request_hash TEXT PRIMARY KEY, participant_id TEXT NOT NULL UNIQUE)""")
            conn.execute("CREATE TABLE IF NOT EXISTS service_keys (name TEXT PRIMARY KEY, value BLOB NOT NULL)")
            conn.execute("INSERT OR IGNORE INTO service_keys VALUES('registration',?)", (secrets.token_bytes(32),))

    def connect(self):
        conn = sqlite3.connect(self.db, timeout=10, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    @contextmanager
    def transaction(self, identity=False):
        with closing(self.connect()) as conn:
            if identity:
                conn.execute("ATTACH DATABASE ? AS identity_db", (str(self.identities),))
            conn.execute("BEGIN IMMEDIATE")
            with conn:
                yield conn

    def register(self, body):
        name = field(body.get("name"), "name", 120)
        if body.get("condition") != "B":
            raise RequestError(400, "invalid_condition")
        request_id = body.get("registration_id")
        if request_id is not None and (not isinstance(request_id, str) or
                not re.fullmatch(r"[A-Za-z0-9_-]{22,128}", request_id)):
            raise RequestError(400, "invalid_registration_id")
        with self.transaction(identity=True) as conn:
            pid, sid = "P-" + uuid.uuid4().hex, "S-" + uuid.uuid4().hex
            token = secrets.token_urlsafe(32)
            if request_id is not None:
                request_hash = hashlib.sha256(request_id.encode("ascii")).hexdigest()
                prior = conn.execute("""SELECT s.session_id,s.participant_id,s.limit_ms,i.name,i.student_number
                    FROM identity_db.registrations r JOIN identity_db.identities i USING(participant_id)
                    JOIN sessions s USING(participant_id) WHERE r.request_hash=?""", (request_hash,)).fetchone()
                if prior:
                    if prior["name"] != name:
                        raise RequestError(409, "registration_conflict")
                    # Preserve identity checks for retries from the earlier two-field form.
                    if prior["student_number"] and body.get("student_number") not in (None, ""):
                        if field(body["student_number"], "student_number", 80) != prior["student_number"]:
                            raise RequestError(409, "registration_conflict")
                    sid, pid = prior["session_id"], prior["participant_id"]
                key = conn.execute("SELECT value FROM identity_db.service_keys WHERE name='registration'").fetchone()[0]
                secret = hmac.digest(key, (request_id + ":" + sid).encode("ascii"), "sha256")
                token = base64.urlsafe_b64encode(secret).decode("ascii").rstrip("=")
                if prior:
                    return {"token":token, "participant_id":pid, "session_id":sid,
                            "condition":"B", "limit_ms":prior["limit_ms"]}
                conn.execute("INSERT INTO identity_db.registrations VALUES(?,?)", (request_hash, pid))
            now = clock_ms()
            conn.execute("INSERT INTO identity_db.identities VALUES(?,?,'',?)", (pid, name, now))
            conn.execute("""INSERT INTO sessions (session_id,participant_id,condition,token_hash,
                registered_at_ms,limit_ms,status) VALUES(?,?,?,?,?,?,'registered')""",
                (sid, pid, "B", token_hash(token), now, self.limit))
        return {"token": token, "participant_id": pid, "session_id": sid, "condition": "B",
                "limit_ms": self.limit}

    def update(self, action, body):
        digest = token_hash(body.get("token"))
        events = parse_events(body.get("events", [])) if action in ("events", "end") else []
        if action == "end":
            reason = body.get("reason")
            if reason not in ("participant", "time_limit"):
                raise RequestError(400, "invalid_reason")
            offset = integer(body.get("t_ms"), "t_ms")
        with self.transaction() as conn:
            now = clock_ms()
            lookup = lambda: conn.execute("SELECT * FROM sessions WHERE token_hash=?", (digest,)).fetchone()
            row = lookup()
            if not row:
                raise RequestError(401, "invalid_token")
            expire(conn, now)
            row = lookup()
            sid = row["session_id"]
            if action == "start" and row["status"] == "registered":
                conn.execute("UPDATE sessions SET status='active',started_at_ms=? WHERE session_id=?", (now, sid))
                row = lookup()
            if action in ("start", "status"):
                return state(row, now)
            if row["started_at_ms"] is None:
                raise RequestError(409, "session_not_started")
            cutoff = elapsed(row, now)
            if action == "end" and row["finalized_at_ms"] is None:
                if reason == "time_limit" and cutoff < row["limit_ms"]:
                    raise RequestError(409, "deadline_not_reached")
                if reason == "participant":
                    # An offline end can arrive after the server's automatic deadline.
                    latest = conn.execute("SELECT MAX(t_ms) FROM events WHERE session_id=?", (sid,)).fetchone()[0] or 0
                    cutoff = min(cutoff, max(latest, offset))
                    if cutoff == row["limit_ms"]:
                        reason = "time_limit"
                conn.execute("""UPDATE sessions SET status='ended',reason=?,end_t_ms=?,ended_at_ms=?,
                    finalized_at_ms=? WHERE session_id=?""",
                    (reason, cutoff, row["started_at_ms"] + cutoff, now, sid))
            # Registered/start/end all use the server clock. A later retry may import
            # events from before the cutoff, but cannot extend the study interval.
            if row["status"] == "active" and action == "events":
                if any(cutoff < e[2] <= row["limit_ms"] for e in events):
                    raise RequestError(409, "event_ahead_of_server_clock")
            counts = record_events(conn, sid, events, cutoff, now)
            return state(lookup(), now) | counts


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 128
    last_sweep = 0

    def service_actions(self):
        if time.monotonic() - self.last_sweep >= 2:
            self.last_sweep = time.monotonic()
            try:
                with closing(self.study.connect()) as conn:
                    expire(conn, clock_ms())
            except sqlite3.OperationalError:
                logging.exception("Could not check for elapsed sessions")


class Handler(BaseHTTPRequestHandler):
    server_version = "BirdAtlasStudy"
    protocol_version = "HTTP/1.1"
    timeout = 20

    def log_message(self, fmt, *args):
        # URLs, names and tokens are deliberately omitted from server output.
        return

    def reply(self, code, obj, *, public_health=False):
        data = json.dumps(obj, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if public_health:
            self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", str(len(data)))
        if code >= 400:
            self.close_connection = True
            self.send_header("Connection", "close")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def host_check(self):
        if self.headers.get("Host", "").lower() not in self.server.hosts:
            raise RequestError(403, "unrecognized_host")

    def do_POST(self):
        try:
            self.host_check()
            origin = self.headers.get("Origin")
            permitted_origin = "http://" + self.headers["Host"].lower()
            if origin and origin.lower() not in (permitted_origin, getattr(self.server, "public_origin", None)):
                raise RequestError(403, "unrecognized_origin")
            action = self.path.removeprefix("/api/")
            if self.path != "/api/" + action or action not in {"register","start","status","events","end"}:
                raise RequestError(404, "not_found")
            if self.headers.get_content_type() != "application/json":
                raise RequestError(415, "expected_application_json")
            length = self.headers.get("Content-Length", "")
            if not length.isdecimal() or not 0 < int(length) <= MAX_BODY:
                raise RequestError(413, "invalid_request_length")
            body = json.loads(self.rfile.read(int(length)).decode("utf-8"))
            if not isinstance(body, dict):
                raise RequestError(400, "expected_json_object")
            result = self.server.study.register(body) if action == "register" else self.server.study.update(action, body)
            self.reply(200, result)
        except RequestError as exc:
            self.reply(exc.code, {"error": str(exc)})
        except (ValueError, RecursionError):
            self.reply(400, {"error": "invalid_json_value"})
        except sqlite3.Error:
            logging.exception("Study database request failed")
            self.reply(503, {"error": "storage_unavailable"})
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        try:
            self.host_check()
            path = unquote(urlsplit(self.path).path, errors="strict")
            if path == "/api/health":
                self.reply(200, {"service": "bird-atlas-b-pilot", "ready": True}, public_health=True)
                return
            if path.startswith("/api/"):
                raise RequestError(405, "use_post")
            if path in ("/", "/study", "/study/"):
                root, name = PUBLIC, "index.html"
            elif path.startswith("/study/"):
                root, name = PUBLIC, path[len("/study/"):]
            elif path.startswith("/atlas/b/"):
                root, name = ATLAS, path[len("/atlas/b/"):] or "index.html"
            else:
                raise RequestError(404, "not_found")
            if any(part.startswith(".") or not part for part in name.split("/")) or re.search(r"[\\:\x00-\x1f]", name):
                raise RequestError(404, "not_found")
            file = (root / name).resolve()
            if root.resolve() not in file.parents or file.suffix.lower() not in ASSET_TYPES or not file.is_file():
                raise RequestError(404, "not_found")
            stat = file.stat()
            inject = root == ATLAS and name == "index.html"
            version = Path(__file__).stat().st_mtime_ns if inject else 0
            etag = f'W/"{stat.st_mtime_ns:x}-{stat.st_size:x}-{version:x}"'
            if etag == self.headers.get("If-None-Match"):
                self.send_response(304)
                self.send_header("Cache-Control", "no-cache")
                self.send_header("ETag", etag)
                self.end_headers()
                return
            data = None
            if inject:
                page = file.read_text(encoding="utf-8-sig")
                page = page.replace("</head>", '<link rel="stylesheet" href="/study/study.css">\n</head>', 1)
                page = page.replace("</body>", '<script src="/study/study.js"></script>\n<script src="/study/atlas-events.js"></script>\n</body>', 1)
                data = page.encode("utf-8")
            size = len(data) if data is not None else stat.st_size
            self.send_response(200)
            mime = {".js":"text/javascript", ".css":"text/css", ".html":"text/html"}.get(file.suffix.lower()) or mimetypes.guess_type(file.name)[0] or "application/octet-stream"
            self.send_header("Content-Type", mime + ("; charset=utf-8" if mime.startswith("text/") else ""))
            self.send_header("Content-Length", str(size))
            self.send_header("Cache-Control", "no-cache")
            self.send_header("ETag", etag)
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.end_headers()
            if self.command == "HEAD":
                return
            if data is not None:
                self.wfile.write(data)
            else:
                with file.open("rb") as src:
                    shutil.copyfileobj(src, self.wfile)
        except RequestError as exc:
            self.reply(exc.code, {"error": str(exc)})
        except (ValueError, UnicodeError):
            self.reply(400, {"error": "invalid_path"})
        except (BrokenPipeError, ConnectionResetError):
            pass


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument("--data-dir", type=Path, default=default_data_dir())
    parser.add_argument("--limit-ms", type=int, default=DEFAULT_LIMIT_MS)
    parser.add_argument("--public-origin", default=os.environ.get("ATLAS_PUBLIC_ORIGIN", ""),
                        help="Exact public HTTPS origin supplied by the hosting service")
    args = parser.parse_args()
    if not 0 <= args.port <= 65535 or args.limit_ms <= 0:
        parser.error("Invalid port or limit")
    origin = args.public_origin.rstrip("/").lower()
    if origin and not re.fullmatch(r"https://[a-z0-9.-]+(?::\d+)?", origin):
        parser.error("Expected an HTTPS origin without a path")
    study = Study(args.data_dir, args.limit_ms)
    with Server((args.host, args.port), Handler) as httpd:
        httpd.study = study
        port = httpd.server_address[1]
        hosts = {args.host.lower(), "localhost", "127.0.0.1", httpd.server_address[0]}
        httpd.hosts = {host + ":" + str(port) for host in hosts}
        httpd.public_origin = origin or None
        if origin:
            httpd.hosts.add(urlsplit(origin).netloc)
        if port == 80:
            httpd.hosts.update(hosts)
        print(f"Listening on http://{args.host}:{port}/", flush=True)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
