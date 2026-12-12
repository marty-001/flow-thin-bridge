#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Flow 极薄桥接插件 · 零依赖极简本地后台示例（仅用 Python 标准库）。

用法：
    python examples/minimal_server.py --jobs examples/sample_jobs.json --out-dir ./outputs

说明：
- 默认监听 http://127.0.0.1:8788，仅限本机访问；
- 实现插件所需的全部 4 个标准接口：
    1) GET  /api/thin/next-job
    2) GET  /api/media?path=...
    3) POST /api/thin/report
    4) GET  /api/thin/status
- 支持浏览器直传 video_b64（含合法 MP4 ftyp 文件头校验）与 video_url 自动下载落盘；
- 默认防重复提交：submitted 超时不会自动重提，避免重复扣积分。
"""
from __future__ import annotations

import argparse
import base64
import json
import mimetypes
import threading
import time
import urllib.request
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, unquote, urlparse

HOST = "127.0.0.1"
PORT = 8788

LOCK = threading.RLock()
STATE: dict[str, Any] = {"items": [], "workers": {}, "out_dir": Path("./outputs")}


def now_str() -> str:
    return datetime.now().strftime("%H:%M:%S")


def save_mp4_atomic(target: Path, data: bytes) -> None:
    if len(data) < 50_000 or b"ftyp" not in data[:32]:
        raise ValueError(f"非法 MP4 数据 (len={len(data)})")
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(".tmp.mp4")
    tmp.write_bytes(data)
    tmp.replace(target)


def load_jobs(jobs_path: Path, out_dir: Path) -> list[dict[str, Any]]:
    raw = json.loads(jobs_path.read_text(encoding="utf-8"))
    items = []
    for idx, j in enumerate(raw, 1):
        jid = str(j.get("job_id") or f"shot_{idx:02d}")
        clip = str(j.get("clip_name") or jid)
        save_path = out_dir / f"{clip}.mp4"
        already = save_path.is_file() and save_path.stat().st_size > 50_000
        items.append({
            "job_id": jid,
            "clip_name": clip,
            "prompt": str(j.get("prompt") or ""),
            "mode": str(j.get("mode") or "VIDEO_FRAMES"),
            "model": str(j.get("model") or "veo_3_1_lite_low_priority"),
            "seconds": int(j.get("seconds") or 8),
            "aspect_ratio": str(j.get("aspect_ratio") or "9:16"),
            "ref_image_name": str(j.get("ref_image_name") or Path(j["ref_image_path"]).name if j.get("ref_image_path") else ""),
            "ref_image_path": str(j.get("ref_image_path") or ""),
            "save_path": str(save_path),
            "status": "completed" if already else "queued",
            "worker_id": "",
            "error": "",
        })
    return items


class MinimalThinHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args: Any) -> None:
        pass

    def _json(self, obj: Any, code: int = 200) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)

        if parsed.path == "/api/thin/status":
            with LOCK:
                now = time.time()
                workers = [
                    {"worker_id": wid, **w}
                    for wid, w in STATE["workers"].items()
                    if now - w.get("last_seen", 0) < 35
                ]
                self._json({"ok": True, "workers": workers, "items": STATE["items"]})
            return

        if parsed.path == "/api/media":
            raw_path = unquote((qs.get("path") or [""])[0])
            p = Path(raw_path)
            if not raw_path or not p.is_file():
                self._json({"ok": False, "error": "file not found"}, 404)
                return
            mime = mimetypes.guess_type(str(p))[0] or "application/octet-stream"
            data = p.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return

        if parsed.path == "/api/thin/next-job":
            wid = (qs.get("worker_id") or ["unknown"])[0]
            acct = (qs.get("account") or ["Flow"])[0]
            credits = (qs.get("credits") or [None])[0]
            credits_text = (qs.get("credits_text") or [""])[0]
            ext_ver = (qs.get("ext_version") or [""])[0]
            exhausted = (qs.get("quota_exhausted") or ["0"])[0] == "1"

            with LOCK:
                STATE["workers"][wid] = {
                    "account": acct,
                    "credits": credits,
                    "credits_text": credits_text,
                    "ext_version": ext_ver,
                    "quota_exhausted": exhausted,
                    "last_seen": time.time(),
                }
                if exhausted:
                    self._json({"ok": True, "has_job": False, "paused": True, "paused_reason": "账号额度不足"})
                    return
                nxt = next((x for x in STATE["items"] if x["status"] == "queued"), None)
                if not nxt:
                    self._json({"ok": True, "has_job": False})
                    return
                nxt["status"] = "submitting"
                nxt["worker_id"] = wid
                print(f"[{now_str()}] 🚀 派单 -> [{wid} | {acct}] {nxt['clip_name']} ({nxt['seconds']}s)", flush=True)
                self._json({"ok": True, "has_job": True, "job": nxt})
            return

        self._json({"ok": False, "error": f"unknown route {parsed.path}"}, 404)

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length).decode("utf-8", errors="replace")) if length else {}

        if parsed.path == "/api/thin/report":
            wid = str(body.get("worker_id") or "")
            status = str(body.get("status") or "")
            jid = str(body.get("job_id") or "")

            with LOCK:
                if wid and wid in STATE["workers"]:
                    if body.get("credits") is not None:
                        STATE["workers"][wid]["credits"] = body.get("credits")
                    if body.get("credits_text"):
                        STATE["workers"][wid]["credits_text"] = str(body.get("credits_text"))
                    STATE["workers"][wid]["last_seen"] = time.time()

                if status == "credits_update":
                    print(f"[{now_str()}] 🔋 积分同步 [{wid}]: {body.get('credits')} ({body.get('credits_text', '')})", flush=True)
                    self._json({"ok": True})
                    return

                it = next((x for x in STATE["items"] if x["job_id"] == jid), None)
                if not it:
                    self._json({"ok": True})
                    return

                if status == "submitted":
                    it["status"] = "submitted"
                    print(f"[{now_str()}] ⏳ 生成中: {it['clip_name']}", flush=True)
                elif status == "failed":
                    it["status"] = "failed"
                    it["error"] = str(body.get("error") or "unknown error")
                    print(f"[{now_str()}] ❌ 失败: {it['clip_name']} -> {it['error']}", flush=True)
                elif status == "completed":
                    target = Path(it["save_path"])
                    try:
                        b64 = str(body.get("video_b64") or "")
                        vurl = str(body.get("video_url") or "")
                        if b64:
                            if "," in b64[:80]:
                                b64 = b64.split(",", 1)[1]
                            raw = base64.b64decode(b64)
                            save_mp4_atomic(target, raw)
                        elif vurl:
                            with urllib.request.urlopen(vurl, timeout=60) as resp:
                                save_mp4_atomic(target, resp.read())
                        else:
                            raise ValueError("未收到 video_b64 或 video_url")
                        it["status"] = "completed"
                        mb = target.stat().st_size / 1048576
                        print(f"[{now_str()}] ✅ 已落盘: {target.name} ({mb:.2f} MB)", flush=True)
                    except Exception as exc:
                        it["status"] = "failed"
                        it["error"] = f"落盘失败: {exc}"
                        print(f"[{now_str()}] ⚠️ 落盘失败 {it['clip_name']}: {exc}", flush=True)
            self._json({"ok": True})
            return

        self._json({"ok": False, "error": f"unknown POST {parsed.path}"}, 404)


def main() -> None:
    ap = argparse.ArgumentParser(description="Flow 极薄桥接插件 · 极简本地后台示例")
    ap.add_argument("--jobs", default="examples/sample_jobs.json", help="分镜任务 JSON 路径")
    ap.add_argument("--out-dir", default="./outputs", help="成片输出目录")
    ap.add_argument("--port", type=int, default=PORT, help="本地监听端口（插件默认 8788）")
    args = ap.parse_args()

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    STATE["out_dir"] = out_dir
    STATE["items"] = load_jobs(Path(args.jobs), out_dir)

    print(f"[{now_str()}] 🟢 极简本地后台已启动: http://{HOST}:{args.port}", flush=True)
    print(f"[{now_str()}] 📋 已载入 {len(STATE['items'])} 条任务，成片输出目录: {out_dir}", flush=True)
    ThreadingHTTPServer((HOST, args.port), MinimalThinHandler).serve_forever()


if __name__ == "__main__":
    main()
