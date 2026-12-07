"""Downloads sent to Jellyfin: named for the home media pipeline and dropped in its incoming folder."""

from __future__ import annotations

import os
import shutil
import sys
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent))

from src.media.jellyfin import JellyfinDrop, JellyfinError, JellyfinTarget, clean_name, parse_target  # noqa: E402
from src.web.media import MediaRunner  # noqa: E402
from src.web.server import create_app  # noqa: E402
from test_media_tools import FakeTranscriber, wait_media  # noqa: E402
from web_fakes import fake_runner_factory, write_fake_env  # noqa: E402

REPO = Path(__file__).resolve().parents[1]


def library(tmp_path):
    tv, incoming = tmp_path / "tv", tmp_path / "incoming"
    (tv / "גולסטאר" / "Season 12").mkdir(parents=True)
    for n in (1, 2, 21):
        (tv / "גולסטאר" / "Season 12" / f"גולסטאר - S12E{n:02d}.mkv").write_bytes(b"x")
    (tv / "גולסטאר" / "Season 11").mkdir()
    incoming.mkdir()
    return JellyfinDrop(incoming, tv)


def test_clean_name_blocks_paths_and_tags():
    assert clean_name("../../etc/passwd") == "etc passwd"
    assert clean_name("שם [movie] / עוד") == "שם movie עוד"
    assert clean_name("  ..  ") == ""


def test_parse_target():
    assert parse_target({"jf_kind": "episode", "jf_series": "הסדרה", "jf_season": "2"}) == \
        JellyfinTarget("episode", series="הסדרה", season=2, episode=None)
    with pytest.raises(JellyfinError):
        parse_target({"jf_kind": "episode", "jf_series": "  / "})
    with pytest.raises(JellyfinError):
        parse_target({"jf_kind": "episode", "jf_series": "x", "jf_episode": "-3"})
    assert parse_target({"jf_kind": "movie", "jf_year": "2024"}).year == 2024


def test_season_defaults_to_the_series_last(tmp_path):
    drop = library(tmp_path)
    video = tmp_path / "v.mp4"
    video.write_bytes(b"v")
    placed = drop.place([video], parse_target({"jf_kind": "episode", "jf_series": "גולסטאר"}), lambda _l: None)
    assert placed[0].name == "גולסטאר - S12E22.mp4"
    other = tmp_path / "w.mp4"
    other.write_bytes(b"v")
    placed = drop.place([other], parse_target({"jf_kind": "episode", "jf_series": "חדשה"}), lambda _l: None)
    assert placed[0].name == "חדשה - S01E01.mp4"


def test_series_and_next_episode(tmp_path):
    drop = library(tmp_path)
    assert drop.series() == [{"name": "גולסטאר", "season": 12, "next": 22}]
    assert drop.next_episode("סדרה חדשה", 1) == 1


def test_place_numbers_episodes_and_never_overwrites(tmp_path):
    drop = library(tmp_path)
    src = tmp_path / "dl"
    src.mkdir()
    files = [src / "001 - a.mp4", src / "002 - b.mp4", src / "subs.srt"]
    for f in files:
        f.write_bytes(b"video")
    placed = drop.place(files, JellyfinTarget("episode", series="גולסטאר", season=12), lambda _l: None)
    assert [p.name for p in placed] == ["גולסטאר - S12E22.mp4", "גולסטאר - S12E23.mp4"]
    assert not (src / "001 - a.mp4").exists() and not list(drop.incoming.glob("*.partial"))
    # files waiting in the incoming folder count as taken
    assert drop.next_episode("גולסטאר", 12) == 24
    again = src / "c.mp4"
    again.write_bytes(b"v")
    placed = drop.place([again], JellyfinTarget("episode", series="גולסטאר", season=12, episode=22), lambda _l: None)
    assert placed[0].name == "גולסטאר - S12E22 (2).mp4"


def test_place_movie_and_audio_refused(tmp_path):
    drop = library(tmp_path)
    video = tmp_path / "Some Film.mp4"
    video.write_bytes(b"v")
    placed = drop.place([video], JellyfinTarget("movie", year=2024), lambda _l: None)
    assert placed[0].name == "Some Film (2024) [movie].mp4"
    audio = tmp_path / "a.mp3"
    audio.write_bytes(b"a")
    with pytest.raises(JellyfinError):
        drop.place([audio], JellyfinTarget("movie"), lambda _l: None)


def test_disabled_without_incoming(tmp_path):
    assert not JellyfinDrop(None).enabled
    assert not JellyfinDrop(tmp_path / "missing").enabled


def _fake_download(request, progress=None, log=None, cancel=None):
    request.folder.mkdir(parents=True, exist_ok=True)
    path = request.folder / "My Video.mp4"
    path.write_bytes(b"media")
    return [path]


@pytest.fixture
def client(tmp_path):
    saved_env = dict(os.environ)
    root = tmp_path / "app"
    (root / "docs").mkdir(parents=True)
    shutil.copy(REPO / "docs" / "guide.he.html", root / "docs")
    shutil.copy(REPO / "LOGO.JPEG", root)
    write_fake_env(root, tmp_path / "outputs")
    drop = library(tmp_path)
    app = create_app(root, runner_factory=fake_runner_factory(), media_runner_factory=lambda store: MediaRunner(
        store, downloader=_fake_download, transcriber_factory=FakeTranscriber, jellyfin=drop))
    state = app.state.mbs
    state.allowed_hosts = {"testserver"}
    with TestClient(app) as test_client:
        test_client.headers["X-MBS-Token"] = state.token
        test_client.drop = drop
        yield test_client
    os.environ.clear()
    os.environ.update(saved_env)


def test_api_download_to_jellyfin(client):
    assert client.get("/api/media").json()["jellyfin"] is True
    assert client.get("/api/media/jellyfin").json()["series"][0]["next"] == 22
    assert client.get("/api/media/jellyfin/next", params={"series": "גולסטאר", "season": 12}).json() == {"next": 22}

    bad = client.post("/api/media/download", json={"urls": "https://x.test/v", "destination": "jellyfin", "jf_kind": "episode"})
    assert bad.status_code == 400
    audio = client.post("/api/media/download", json={"urls": "https://x.test/v", "destination": "jellyfin",
                                                     "jf_kind": "movie", "quality": "audio"})
    assert audio.status_code == 400

    item = client.post("/api/media/download", json={
        "urls": "https://x.test/v", "destination": "jellyfin", "jf_kind": "episode",
        "jf_series": "גולסטאר", "jf_season": "12", "transcribe": True}).json()["items"][0]
    assert item["options"]["transcribe"] is False
    done = wait_media(client, item["id"])
    assert done["status"] == "done", done
    assert (client.drop.incoming / "גולסטאר - S12E22.mp4").read_bytes() == b"media"
    assert FakeTranscriber.calls == [] or all(c[0] != "My Video.mp4" for c in FakeTranscriber.calls)


INTAKE = "t" * 40


def test_intake_needs_its_own_token(client):
    assert client.get("/api/intake/jellyfin").status_code == 401           # intake off: no token configured
    client.app.state.mbs.intake_token = INTAKE
    assert client.get("/api/intake/jellyfin").status_code == 401           # the browser's API token is not enough
    assert client.get("/api/intake/jellyfin", headers={"Authorization": "Bearer wrong"}).status_code == 401
    ok = client.get("/api/intake/jellyfin", headers={"Authorization": f"Bearer {INTAKE}"})
    assert ok.status_code == 200 and ok.json()["series"][0]["name"] == "גולסטאר"
    # the intake token opens nothing outside /api/intake/
    other = client.get("/api/media", headers={"Authorization": f"Bearer {INTAKE}", "X-MBS-Token": ""})
    assert other.status_code == 401


def test_intake_download_to_jellyfin(client):
    client.app.state.mbs.intake_token = INTAKE
    auth = {"Authorization": f"Bearer {INTAKE}", "X-MBS-Token": ""}
    bad = client.post("/api/intake/download", headers=auth, json={"url": "https://x.test/v", "jf_kind": "episode"})
    assert bad.status_code == 400
    # a folder on disk can never be chosen through the intake
    made = client.post("/api/intake/download", headers=auth, json={
        "url": "https://x.test/v https://x.test/second", "jf_kind": "episode", "jf_series": "גולסטאר",
        "jf_season": 12, "folder": "/tmp/elsewhere"}).json()
    assert set(made) == {"id", "status", "stage", "progress", "error", "title", "files"}
    deadline = time.time() + 10
    while time.time() < deadline:
        item = client.get(f"/api/intake/items/{made['id']}", headers=auth).json()
        if item["status"] not in ("queued", "running"):
            break
        time.sleep(0.05)
    assert item["status"] == "done" and item["files"] == ["גולסטאר - S12E22.mp4"]
    assert len(client.get("/api/media").json()["items"]) == 1                # only the first link was taken
    plain = client.post("/api/media/download", json={"urls": "https://x.test/p"}).json()["items"][0]
    assert client.get(f"/api/intake/items/{plain['id']}", headers=auth).status_code == 404


def test_intake_behind_cloudflare_access(client):
    state = client.app.state.mbs
    state.intake_token, state.external_auth = INTAKE, "cloudflare-access"
    assert client.get("/api/intake/jellyfin", headers={"Authorization": f"Bearer {INTAKE}"}).status_code == 200
    assert client.get("/api/media").status_code == 403          # everything else still needs the Access header
    assert client.get("/m/").status_code == 403


def test_outputs_follow_output_base_dir_before_any_key(tmp_path, monkeypatch):
    """No API key yet (settings do not load): outputs still go to OUTPUT_BASE_DIR, not into the app folder."""
    root = tmp_path / "app"
    (root / "docs").mkdir(parents=True)
    shutil.copy(REPO / "docs" / "guide.he.html", root / "docs")
    shutil.copy(REPO / "LOGO.JPEG", root)
    target = tmp_path / "volume" / "outputs"
    monkeypatch.setenv("OUTPUT_BASE_DIR", str(target))
    monkeypatch.setenv("MBS_ENV_FILE", str(tmp_path / "volume" / ".env"))  # missing: nothing configured
    app = create_app(root, runner_factory=fake_runner_factory())
    assert app.state.mbs.settings_store.load_settings()[0] is None
    assert app.state.mbs.media_store.root == target / "media"
    assert not (root / "outputs").exists()


def test_stream_upload_to_jellyfin(client, tmp_path):
    """The browser-side downloader: raw stream bytes in, remuxed episode in the Jellyfin incoming folder."""
    import subprocess
    src = tmp_path / "tiny.mp4"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=32x32:r=5",
                    "-t", "1", "-pix_fmt", "yuv420p", str(src)], check=True)
    data = src.read_bytes()

    assert client.post("/api/media/stream/start", json={"jf_kind": "episode", "jf_series": "x",
                                                        "container": "avi"}).status_code == 400

    start = client.post("/api/media/stream/start", json={
        "jf_kind": "episode", "jf_series": "גולסטאר", "jf_season": "13", "container": "mp4", "name": "browser"}).json()
    assert "id" in start and "item" in start
    half = len(data) // 2
    assert client.post(f"/api/media/stream/chunk?id={start['id']}", content=data[:half]).status_code == 200
    assert client.post(f"/api/media/stream/chunk?id={start['id']}", content=data[half:]).status_code == 200
    fin = client.post(f"/api/media/stream/finish?id={start['id']}", json={}).json()
    assert fin["name"] == "גולסטאר - S13E01.mp4"
    placed = client.drop.incoming / "גולסטאר - S13E01.mp4"
    assert placed.exists() and placed.stat().st_size > 0
    item = client.get(f"/api/media/{start['item']}").json()
    assert item["status"] == "done"


def test_stream_upload_muxes_separate_audio(client, tmp_path):
    """HLS often splits video and audio: the browser sends two tracks and the server muxes them back."""
    import json as _json
    import subprocess
    video = tmp_path / "v.mp4"  # video only, no sound (like an HLS video rendition)
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=32x32:r=5",
                    "-t", "1", "-an", "-pix_fmt", "yuv420p", str(video)], check=True)
    audio = tmp_path / "a.m4a"  # the separate audio rendition
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
                    "-c:a", "aac", str(audio)], check=True)

    start = client.post("/api/media/stream/start", json={
        "jf_kind": "episode", "jf_series": "אודיוטסט", "jf_season": "1",
        "container": "mp4", "audio_container": "m4a", "name": "browser"}).json()
    assert client.post(f"/api/media/stream/chunk?id={start['id']}&track=video", content=video.read_bytes()).status_code == 200
    assert client.post(f"/api/media/stream/chunk?id={start['id']}&track=audio", content=audio.read_bytes()).status_code == 200
    fin = client.post(f"/api/media/stream/finish?id={start['id']}", json={}).json()

    placed = client.drop.incoming / fin["name"]
    assert placed.exists() and placed.stat().st_size > 0
    probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type",
                            "-of", "json", str(placed)], capture_output=True, text=True)
    kinds = {s["codec_type"] for s in _json.loads(probe.stdout)["streams"]}
    assert kinds == {"video", "audio"}  # the muxed file carries both tracks
    assert client.get(f"/api/media/{start['item']}").json()["status"] == "done"


def test_stream_upload_rejects_empty_and_unknown(client):
    start = client.post("/api/media/stream/start", json={
        "jf_kind": "movie", "jf_title": "סרט", "container": "ts"}).json()
    assert client.post(f"/api/media/stream/finish?id={start['id']}", json={}).status_code == 400  # no bytes
    assert client.post("/api/media/stream/chunk?id=nope", content=b"x").status_code == 404
