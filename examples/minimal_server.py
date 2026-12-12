#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Flow 极薄桥接插件 · 零依赖极简本地后台示例（仅用 Python 标准库 · 安全加固版）。

用法：
    python examples/minimal_server.py --jobs examples/sample_jobs.json --out-dir ./outputs

安全设计：
- 仅监听本机回环 127.0.0.1:8788，不向外部网页开放 CORS (*)，防止恶意网页跨站探测本机接口；
- /api/media 仅允许读取任务队列中明确登记且后缀为图片格式的白名单文件，杜绝任意本地文件读取；
- 成片保存路径严格净化文件名并锁定在 --out-dir 内，防止路径穿越；
- video_url 下载仅放行 https:// 官方 Google 域名，防止 SSRF；
- 默认防重复提交：submitted 状态不自动重提，避免重复扣积分。
"""
from __future__ import annotations

import argparse
import base64
import json
import mimetypes
import re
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
ALLOWED_IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
ALLOWED_VIDEO_HOST_SUFFIXES = (
    ".googleusercontent.com",
    ".googlevideo.com",
    ".googleapis.com",
    "flow.google.com",
    "labs.google",
    "docs.google.com",
)
MAX_VIDEO_BYTES = 200 * 1024 * 1024

LOCK = threading.RLock()
STATE: dict[str, Any] = {
    "items": [],
    "workers": {},
    "out_dir": Path("./outputs"),
    "allowed_media": set(),
}


def now_str() -> str:
    return datetime.now().strftime("%H:%M:%S")


def safe_clip_name(name: str, fallback: str) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|\r\n]+', "_", str(name or "").strip())
    cleaned = re.sub(r"\.{2,}", "_", cleaned).strip(". _")
    return cleaned or fallback


def is_allowed_video_url(url: str) -> bool:
    try:
        u = urlparse(url)
        if u.scheme != "https" or not u.hostname:
            return False
        host = u.hostname.lower()
        return any(host == s or (s.startswith(".") and host.endswith(s)) for s in ALLOWED_VIDEO_HOST_SUFFIXES)
    except Exception:
        return False


class _SafeGoogleRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if not is_allowed_video_url(newurl):
            raise ValueError(f"拒绝重定向到非 Google HTTPS 域名: {newurl}")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def download_google_video_bytes(url: str) -> bytes:
    if not is_allowed_video_url(url):
        raise ValueError("拒绝非 Google HTTPS 下载域名")
    opener = urllib.request.build_opener(_SafeGoogleRedirectHandler())
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with opener.open(req, timeout=60) as resp:
        data = resp.read(MAX_VIDEO_BYTES + 1)
    if len(data) > MAX_VIDEO_BYTES:
        raise ValueError("下载视频体积超出 200MB 安全上限")
    return data


def save_mp4_atomic(target: Path, out_dir: Path, data: bytes) -> None:
    resolved_target = target.resolve()
    resolved_root = out_dir.resolve()
    if resolved_root not in resolved_target.parents:
        raise ValueError("拒绝写入输出目录之外的路径")
    if len(data) < 50_000 or b"ftyp" not in data[:32]:
        raise ValueError(f"非法 MP4 数据 (len={len(data)})")
    resolved_root.mkdir(parents=True, exist_ok=True)
    tmp = resolved_target.with_suffix(".tmp.mp4")
    tmp.write_bytes(data)
    tmp.replace(resolved_target)


def load_jobs(jobs_path: Path, out_dir: Path) -> tuple[list[dict[str, Any]], set[str]]:
    raw = json.loads(jobs_path.read_text(encoding="utf-8"))
    items = []
    allowed_media: set[str] = set()
    for idx, j in enumerate(raw, 1):
        jid = safe_clip_name(j.get("job_id") or f"shot_{idx:02d}", f"shot_{idx:02d}")
        clip = safe_clip_name(j.get("clip_name") or jid, jid)
        save_path = (out_dir / f"{clip}.mp4").resolve()
        already = save_path.is_file() and save_path.stat().st_size > 50_000

        ref_raw = str(j.get("ref_image_path") or "").strip()
        ref_resolved = ""
        if ref_raw:
            rp = Path(ref_raw).resolve()
            if rp.is_file() and rp.suffix.lower() in ALLOWED_IMAGE_EXTS:
                ref_resolved = str(rp)
                allowed_media.add(ref_resolved)

        items.append({
            "job_id": jid,
            "clip_name": clip,
            "prompt": str(j.get("prompt") or ""),
            "mode": str(j.get("mode") or "VIDEO_FRAMES"),
            "model": str(j.get("model") or "veo_3_1_lite_low_priority"),
            "seconds": int(j.get("seconds") or 8),
            "aspect_ratio": str(j.get("aspect_ratio") or "9:16"),
            "ref_image_name": str(j.get("ref_image_name") or (Path(ref_resolved).name if ref_resolved else "")),
            "ref_image_path": ref_resolved,
            "save_path": str(save_path),
            "status": "completed" if already else "queued",
            "worker_id": "",
            "error": "",
        })
    return items, allowed_media


class MinimalThinHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt: str, *args: Any) -> None:
        pass

    def _json(self, obj: Any, code: int = 200) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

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
            raw_path = unquote((qs.get("path") or [""])[0]).strip()
            if not raw_path:
                self._json({"ok": False, "error": "missing path"}, 400)
                return
            try:
                resolved = str(Path(raw_path).resolve())
            except Exception:
                self._json({"ok": False, "error": "invalid path"}, 400)
                return
            with LOCK:
                allowed = resolved in STATE["allowed_media"]
            p = Path(resolved)
            if not allowed or p.suffix.lower() not in ALLOWED_IMAGE_EXTS:
                self._json({"ok": False, "error": "forbidden media path"}, 403)
                return
            if not p.is_file():
                self._json({"ok": False, "error": "file not found"}, 404)
                return
            mime = mimetypes.guess_type(str(p))[0] or "image/jpeg"
            data = p.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("X-Content-Type-Options", "nosniff")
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
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            self._json({"ok": False, "error": "invalid Content-Length"}, 400)
            return
        if length < 0 or length > MAX_VIDEO_BYTES:
            self._json({"ok": False, "error": "payload too large or invalid"}, 413)
            return
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8", errors="replace")) if length else {}
            if not isinstance(body, dict):
                raise ValueError("JSON root must be object")
        except Exception:
            self._json({"ok": False, "error": "invalid JSON body"}, 400)
            return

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
                            save_mp4_atomic(target, STATE["out_dir"], raw)
                        elif vurl:
                            save_mp4_atomic(target, STATE["out_dir"], download_google_video_bytes(vurl))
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
    ap = argparse.ArgumentParser(description="Flow 极薄桥接插件 · 极简本地后台示例（安全加固版）")
    ap.add_argument("--jobs", default="examples/sample_jobs.json", help="分镜任务 JSON 路径")
    ap.add_argument("--out-dir", default="./outputs", help="成片输出目录")
    ap.add_argument("--port", type=int, default=PORT, help="本地监听端口（插件默认 8788）")
    args = ap.parse_args()

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    items, allowed_media = load_jobs(Path(args.jobs), out_dir)
    STATE["out_dir"] = out_dir
    STATE["items"] = items
    STATE["allowed_media"] = allowed_media

    print(f"[{now_str()}] 🟢 极简本地后台已启动: http://{HOST}:{args.port} (安全白名单图片: {len(allowed_media)})", flush=True)
    print(f"[{now_str()}] 📋 已载入 {len(STATE['items'])} 条任务，成片输出目录: {out_dir}", flush=True)
    ThreadingHTTPServer((HOST, args.port), MinimalThinHandler).serve_forever()


if __name__ == "__main__":
    main()
