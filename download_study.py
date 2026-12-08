"""从 B 或 C 的研究者快照生成原有研究表。仅使用 Python 标准库。"""
import argparse
from contextlib import closing
from datetime import datetime
from http.client import HTTPException
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, Request
from uuid import uuid4


HOME = Path.home() / ".bird-atlas-study"
COLUMNS = {
    "sessions": "session_id participant_id condition registered_at_ms started_at_ms ended_at_ms limit_ms status reason end_t_ms finalized_at_ms".split(),
    "events": "session_id event_id seq t_ms event_type data_json received_at_ms".split(),
    "identities": "participant_id name student_number registered_at_ms".split(),
}
SCHEMA = """
    PRAGMA foreign_keys=ON;
    CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY NOT NULL, participant_id TEXT UNIQUE NOT NULL, condition TEXT NOT NULL,
        registered_at_ms INTEGER NOT NULL, started_at_ms INTEGER, ended_at_ms INTEGER,
        limit_ms INTEGER NOT NULL, status TEXT NOT NULL, reason TEXT, end_t_ms INTEGER, finalized_at_ms INTEGER
    );
    CREATE TABLE events (
        session_id TEXT NOT NULL REFERENCES sessions, event_id TEXT NOT NULL, seq INTEGER NOT NULL,
        t_ms INTEGER NOT NULL, event_type TEXT NOT NULL, data_json TEXT NOT NULL, received_at_ms INTEGER NOT NULL,
        PRIMARY KEY (session_id,event_id), UNIQUE (session_id,seq)
    );
"""


class DownloadError(Exception):
    pass


class ExpiredSnapshot(DownloadError):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def https_origin(value):
    parts = urlsplit(value)
    if (parts.scheme != "https" or not parts.hostname or parts.username is not None
            or parts.password is not None or parts.path not in ("", "/") or parts.query or parts.fragment):
        raise DownloadError("请使用实验服务的 HTTPS 站点根地址。")
    return value.rstrip("/")


def request_json(opener, origin, route, payload=None, token=None):
    headers = {"Accept": "application/json", "User-Agent": "BirdAtlas-Research-Export/1"}
    encoded = None
    if payload is not None:
        encoded = json.dumps(payload).encode()
        headers["Content-Type"] = "application/json"
    if token is not None:
        headers["Authorization"] = "Bearer " + token
    req = Request(origin + route, data=encoded, headers=headers)
    for attempt in range(4):
        try:
            with opener.open(req, timeout=35) as response:
                result = json.load(response)
            if not isinstance(result, dict):
                raise DownloadError("服务返回了无法识别的数据。")
            return result
        except HTTPError as exc:
            status = exc.code
            exc.close()
            if status == 404 and route == "/api/admin/export":
                raise ExpiredSnapshot("快照已过期或不存在。") from None
            if status == 401:
                raise DownloadError("管理员令牌未通过验证，请检查本组的令牌文件。") from None
            if status not in (408, 425, 429, 500, 502, 503, 504) or attempt == 3:
                raise DownloadError(f"服务返回 HTTP {status}，本次未生成导出。") from None
        except (HTTPException, URLError, TimeoutError, OSError, ValueError):
            if attempt == 3:
                raise DownloadError("读取服务失败，请检查网络和 HTTPS 地址后重试。") from None
        time.sleep(2 ** attempt)


def restrict_directory(folder):
    if os.name == "nt":
        # Set a protected user-only DACL before writing any study data. A
        # relative directory chosen by the researcher may inherit a shared ACL.
        user = subprocess.check_output(["whoami", "/user", "/fo", "csv", "/nh"])
        sid = re.search(rb"S-1-\d+(?:-\d+)+", user)
        if not sid:
            raise DownloadError("未能识别当前 Windows 用户，无法创建私有导出目录。")
        subprocess.run(["icacls", str(folder), "/inheritance:r", "/grant:r",
                        "*" + sid[0].decode("ascii") + ":(OI)(CI)F"],
                       check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        folder.chmod(0o700)


def copy_page(conn, table, rows, condition):
    columns = COLUMNS[table]
    target = "private.identities" if table == "identities" else table
    values = []
    for row in rows:
        if not isinstance(row, dict) or set(row) != set(columns):
            raise DownloadError(f"{table} 字段与当前导出器不一致。")
        if table == "sessions" and row["condition"] != condition:
            raise DownloadError("场次组别与所选条件不一致。")
        if table == "identities" and not conn.execute(
                "SELECT 1 FROM sessions WHERE participant_id=?", (row["participant_id"],)).fetchone():
            raise DownloadError("身份记录与本次场次快照不一致。")
        values.append(tuple(row[col] for col in columns))
    with conn:
        conn.executemany(f"INSERT INTO {target} ({','.join(columns)}) VALUES ({','.join('?' for _ in columns)})", values)


def mirror(post, folder, condition, identities):
    expected = ["sessions", "events"] + (["identities"] if identities else [])
    snap = post("/api/admin/snapshot", {"include_identities": identities})
    snapshot = snap.get("snapshot")
    if (snap.get("condition") != condition or snap.get("tables") != expected
            or not isinstance(snapshot, str) or not snapshot):
        raise DownloadError("返回的快照与请求的组别或表范围不一致。")
    counts = {}
    with closing(sqlite3.connect(folder / "research.sqlite3")) as conn:
        conn.executescript(SCHEMA)
        if condition == "C":
            conn.execute("PRAGMA application_id=0x42524443")
        if identities:
            conn.execute("ATTACH DATABASE ? AS private", (str(folder / "identities.sqlite3"),))
            conn.execute("""CREATE TABLE private.identities (
                participant_id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL,
                student_number TEXT NOT NULL, registered_at_ms INTEGER NOT NULL)""")
        for table in expected:
            count = after = 0
            while True:
                page = post("/api/admin/export", {"snapshot": snapshot, "table": table, "after": after, "limit": 100})
                rows = page.get("rows")
                if (page.get("condition") != condition or page.get("table") != table or "next_after" not in page
                        or not isinstance(rows, list) or len(rows) > 100):
                    raise DownloadError(f"{table} 分页响应无效。")
                copy_page(conn, table, rows, condition)
                count += len(rows)
                cursor = page["next_after"]
                if cursor is None:
                    break
                if not rows or type(cursor) is not int or cursor <= after:
                    raise DownloadError(f"{table} 游标无效。")
                after = cursor
            counts[table] = count
    return counts


def find_exporter(condition, specified):
    here = Path(__file__).resolve().parent
    candidates = [specified] if specified else [here, here.parents[1] / "outputs" / f"bird-atlas-{condition.lower()}-pilot"]
    for directory in candidates:
        directory = directory.expanduser().resolve()
        if (directory / "export_study.py").is_file() and (directory / "server.py").is_file():
            return directory
    raise DownloadError("找不到原有导出器，请用 --exporter-dir 指定本组项目目录。")


def write_reports(post, output_parent, exporter, condition, identities):
    output_parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    for attempt in range(2):
        with tempfile.TemporaryDirectory(dir=output_parent, prefix=".bird-download-") as scratch:
            temp = Path(scratch)
            restrict_directory(temp)
            try:
                counts = mirror(post, temp, condition, identities)
            except ExpiredSnapshot:
                if attempt == 0:
                    continue
                raise
            reports = temp / "reports"
            # A fresh interpreter imports the matching B or C server module. No
            # bearer token, snapshot identifier, names or event rows enter argv.
            program = ("import sys;from pathlib import Path;from export_study import export;"
                       "export(Path(sys.argv[1]),Path(sys.argv[2]),sys.argv[3]=='yes')")
            subprocess.run([sys.executable, "-B", "-c", program, str(temp), str(reports),
                            "yes" if identities else "no"], cwd=exporter, check=True)
            restrict_directory(reports)
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            destination = output_parent / f"{condition}-{stamp}-{uuid4().hex[:10]}"
            reports.rename(destination)
            return destination, counts


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--condition", required=True, type=str.upper, choices=("B","C"), help="实验组别")
    parser.add_argument("--url", help="该组实验服务的 HTTPS 根地址，默认读取同组 origin.txt")
    parser.add_argument("--token-file", type=Path, help="该组管理员令牌文件的路径")
    parser.add_argument("--output-parent", type=Path, default=HOME / "exports", help="新导出目录的上级目录")
    parser.add_argument("--exporter-dir", type=Path, help="含本组 export_study.py 和 server.py 的目录")
    parser.add_argument("--with-identities", action="store_true", help="另外下载私有身份对照表")
    args = parser.parse_args(argv)
    os.umask(0o077)
    try:
        profile = HOME / args.condition.lower()
        origin_file = profile / "origin.txt"
        configured = https_origin(origin_file.read_text(encoding="utf-8-sig").strip()) if origin_file.exists() else None
        if not args.url and not configured:
            raise DownloadError("请通过 --url 提供本组 HTTPS 根地址，或先设置本组 origin.txt。")
        origin = https_origin(args.url) if args.url else configured
        if configured and configured != origin:
            raise DownloadError("提供的地址与本组已配置的 origin.txt 不一致。")
        exporter = find_exporter(args.condition, args.exporter_dir)
        opener = build_opener(NoRedirect())
        health = request_json(opener, origin, "/api/health")
        if health.get("service") != "bird-atlas-"+args.condition.lower()+"-pilot" or health.get("ready") is not True:
            raise DownloadError("该地址不是所选组别的就绪服务。")
        token_file = (args.token_file or profile / "admin-token.txt").expanduser()
        token = token_file.read_text(encoding="utf-8-sig").strip()
        if not re.fullmatch(r"[!-~]{32,512}", token):
            raise DownloadError("管理员令牌文件格式无效。")
        def post(route, payload):
            return request_json(opener, origin, route, payload, token)
        target, counts = write_reports(post, args.output_parent.expanduser().resolve(), exporter,
                                       args.condition, args.with_identities)
        print(f"{args.condition} 组 · {counts['sessions']} 个场次 · {counts['events']} 条事件")
        print(target)
    except (DownloadError, OSError, sqlite3.Error, ValueError, subprocess.CalledProcessError) as exc:
        parser.exit(1, f"下载未完成：{exc}\n")


if __name__ == "__main__":
    main()
