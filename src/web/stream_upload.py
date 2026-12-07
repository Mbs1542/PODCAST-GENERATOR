"""In-browser download to Jellyfin.

The browser the user watches a video in is authorised to fetch its stream; the studio, a different
machine, is not (embed-locked Dailymotion videos return 403 to anyone else). So for those, the
extension downloads the HLS/MP4 stream inside the user's own browser and uploads the bytes here. The
studio never touches the source site — it only appends the received bytes to a file, remuxes that to
an mp4 with ffmpeg (``-c copy``, no re-encode), and hands it to the Jellyfin pipeline like any download.

Chunks are appended straight to disk (never held in memory), and each is small enough to pass through
Cloudflare. These routes sit under /api/media, so the browser's Cloudflare Access login and the
X-MBS-Token guard both apply — the same protection as the rest of the Tools API.
"""

from __future__ import annotations

import shutil
import subprocess
import time
import uuid
from dataclasses import asdict
from pathlib import Path
from typing import Any, Dict

from fastapi import FastAPI, HTTPException, Request
from starlette.concurrency import run_in_threadpool

from ..media.jellyfin import JellyfinError, JellyfinTarget, parse_target

# One upload is one video. A long film is a few GB; refuse anything past this so a stuck client cannot
# fill the disk. Containers we can receive and remux; the extension says which it is sending.
MAX_UPLOAD_BYTES = 8 * 1024 * 1024 * 1024
CONTAINERS = {"ts", "mp4", "m4v", "webm", "mkv", "mov"}
SESSION_IDLE_SECONDS = 30 * 60  # a half-finished upload nobody is feeding is dropped after this


class _Session:
    __slots__ = ("item_id", "path", "handle", "bytes", "container", "total", "touched")

    def __init__(self, item_id: str, path: Path, container: str, total: int) -> None:
        self.item_id = item_id
        self.path = path
        self.handle = path.open("wb")
        self.bytes = 0
        self.container = container
        self.total = total  # bytes the client expects to send, for the progress bar (0 = unknown)
        self.touched = time.time()


def register_stream_upload(app: FastAPI, store: Any, jellyfin: Any) -> None:
    sessions: Dict[str, _Session] = {}

    def _ffmpeg() -> str:
        path = shutil.which("ffmpeg")
        if not path:
            raise HTTPException(500, "ffmpeg לא מותקן בשרת")
        return path

    def _drop_idle() -> None:
        for sid, s in list(sessions.items()):
            if time.time() - s.touched > SESSION_IDLE_SECONDS:
                s.handle.close()
                sessions.pop(sid, None)
                store.update(s.item_id, status="error", error="ההעלאה מהדפדפן נקטעה (אין נתונים)")

    def _session(upload_id: str) -> _Session:
        s = sessions.get(upload_id or "")
        if s is None:
            raise HTTPException(404, "ההעלאה לא נמצאה (אולי נקטעה). התחל שוב.")
        return s

    @app.post("/api/media/stream/start")
    async def stream_start(request: Request) -> Dict[str, Any]:
        _drop_idle()
        if not jellyfin.enabled:
            raise HTTPException(400, "היעד גֶ'לִיפִין לא מוגדר בשרת הזה")
        body = await request.json()
        if not isinstance(body, dict):
            raise HTTPException(400, "bad request")
        container = str(body.get("container") or "ts").lower().lstrip(".")
        if container not in CONTAINERS:
            raise HTTPException(400, f"מכל לא נתמך: {container}")
        try:
            target = parse_target(body)
        except JellyfinError as exc:
            raise HTTPException(400, str(exc))
        try:
            total = int(body.get("total") or 0)
        except (TypeError, ValueError):
            total = 0
        name = str(body.get("name") or "").strip() or "הורדה מהדפדפן"
        source = str(body.get("source") or "browser")[:2000]
        item = store.create("download", name, source,
                            {"destination": "jellyfin", "jellyfin": asdict(target),
                             "uploaded": True, "quality": "best"})
        folder = store.folder(item.id) / "files"
        folder.mkdir(parents=True, exist_ok=True)
        upload_id = uuid.uuid4().hex
        sessions[upload_id] = _Session(item.id, folder / f"incoming.{container}", container, total)
        store.update(item.id, status="running", stage="מוריד דרך הדפדפן", progress=0.0)
        store.append_log(item.id, "הדפדפן מוריד את הזרם ושולח אותו לאולפן")
        return {"id": upload_id, "item": item.id}

    @app.post("/api/media/stream/chunk")
    async def stream_chunk(request: Request) -> Dict[str, Any]:
        s = _session(request.query_params.get("id", ""))
        body = await request.body()
        if not body:
            return {"received": s.bytes}
        if s.bytes + len(body) > MAX_UPLOAD_BYTES:
            s.handle.close()
            sessions.pop(request.query_params.get("id", ""), None)
            store.update(s.item_id, status="error", error="הקובץ גדול מדי")
            raise HTTPException(413, "הקובץ גדול מדי")
        await run_in_threadpool(s.handle.write, body)
        s.bytes += len(body)
        s.touched = time.time()
        if s.total:
            store.update(s.item_id, progress=min(0.99, s.bytes / s.total))
        return {"received": s.bytes}

    @app.post("/api/media/stream/finish")
    async def stream_finish(request: Request) -> Dict[str, Any]:
        upload_id = request.query_params.get("id", "")
        s = _session(upload_id)
        s.handle.close()
        sessions.pop(upload_id, None)
        if s.bytes == 0:
            store.update(s.item_id, status="error", error="לא התקבלו נתונים מהדפדפן")
            raise HTTPException(400, "לא התקבלו נתונים")
        item = store.get(s.item_id)
        out = s.path.with_name("video.mp4")
        store.update(s.item_id, stage="ממזג וידאו", progress=None)
        # Remux the concatenated stream to a clean mp4 without re-encoding. The HLS fragments the browser
        # joined are already H.264/AAC; -c copy just rewraps them and moves the index to the front.
        cmd = [_ffmpeg(), "-y", "-loglevel", "error", "-i", str(s.path),
               "-c", "copy", "-movflags", "+faststart", str(out)]
        try:
            result = await run_in_threadpool(
                lambda: subprocess.run(cmd, capture_output=True, text=True, timeout=1800))
        except subprocess.TimeoutExpired:
            store.update(s.item_id, status="error", error="המיזוג לקח יותר מדי זמן")
            raise HTTPException(500, "timeout")
        if result.returncode != 0 or not out.exists() or out.stat().st_size == 0:
            # Some streams carry codecs mp4 refuses (e.g. in a .ts); let ffmpeg choose the wrapper it can.
            store.append_log(s.item_id, "מיזוג ישיר נכשל, ממיר מכל…")
            fallback = s.path.with_name("video.mkv")
            cmd2 = [_ffmpeg(), "-y", "-loglevel", "error", "-i", str(s.path), "-c", "copy", str(fallback)]
            result2 = await run_in_threadpool(
                lambda: subprocess.run(cmd2, capture_output=True, text=True, timeout=1800))
            if result2.returncode != 0 or not fallback.exists() or fallback.stat().st_size == 0:
                detail = (result.stderr or result2.stderr or "ffmpeg failed").strip().splitlines()[-1:] or ["ffmpeg failed"]
                store.update(s.item_id, status="error", error=f"מיזוג הווידאו נכשל: {detail[0][:160]}")
                raise HTTPException(500, "remux failed")
            out = fallback
        s.path.unlink(missing_ok=True)
        store.update(s.item_id, stage="שולח לגֶ'לִיפִין")
        try:
            placed = jellyfin.place([out], JellyfinTarget(**item.options.get("jellyfin", {})),
                                    lambda line: store.append_log(s.item_id, line))
        except (JellyfinError, OSError) as exc:
            store.update(s.item_id, status="error", error=f"השליחה לגֶ'לִיפִין נכשלה: {exc}")
            raise HTTPException(500, str(exc))
        store.register_files(s.item_id, placed)
        store.update(s.item_id, status="done", stage="", progress=1.0)
        store.append_log(s.item_id, "הקובץ יופיע בגֶ'לִיפִין אחרי שהמערכת תסדר אותו (בדרך כלל תוך דקה-שתיים)")
        return {"item": s.item_id, "name": placed[0].name if placed else ""}

    @app.post("/api/media/stream/abort")
    async def stream_abort(request: Request) -> Dict[str, Any]:
        upload_id = request.query_params.get("id", "")
        s = sessions.pop(upload_id, None)
        if s:
            s.handle.close()
            s.path.unlink(missing_ok=True)
            store.update(s.item_id, status="cancelled", stage="", error="בוטל")
        return {"ok": True}
