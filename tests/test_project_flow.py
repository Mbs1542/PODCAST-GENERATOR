"""Renaming a project, the choice after the transcript (summary only / summary and podcast), and surviving sleep."""

from __future__ import annotations

import sys
import time
from pathlib import Path

import pytest
import requests

sys.path.insert(0, str(Path(__file__).resolve().parent))

from src.utils import keep_awake as keep_awake_module  # noqa: E402
from src.utils.sleep_watch import watch_sleep  # noqa: E402
from src.web.projects import ProjectStore  # noqa: E402
from test_web import client, wait_idle  # noqa: E402,F401
from web_fakes import SAMPLE  # noqa: E402


def _upload(client, **params):  # noqa: F811
    created = client.post("/api/projects/upload", params={"filename": "lecture.txt", "format": "auto", "voice": "auto", **params},
                          content=SAMPLE.read_bytes())
    assert created.status_code == 200, created.text
    return created.json()["id"]


def _wait_done(client, pid, timeout=30):  # noqa: F811
    """Until no job runs and none is queued after it (a chain shows as running all the way)."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        project = client.get(f"/api/projects/{pid}").json()
        if not project["running"]:
            return project
        time.sleep(0.05)
    raise AssertionError("jobs did not finish")


def test_renaming_changes_the_name_only_never_the_folder(client, tmp_path):  # noqa: F811
    pid = _upload(client, title="הרצאה מקישור")
    wait_idle(client, pid)
    store = client.mbs.store
    before = store.run_paths(store.get(pid)).run_dir
    assert client.patch(f"/api/projects/{pid}", json={"title": "   "}).status_code == 400
    renamed = client.patch(f"/api/projects/{pid}", json={"title": "מבוא למדע הנתונים - שיעור 3"}).json()
    assert renamed["title"] == "מבוא למדע הנתונים - שיעור 3" and renamed["options"]["title_given"] is True
    after = store.get(pid)
    assert store.run_paths(after).run_dir == before and before.name == pid  # same folder, same files
    assert "transcript_txt" in renamed["files"] and client.get(f"/api/projects/{pid}/plan").status_code == 200


def test_summary_only_after_the_transcript_makes_the_summary_and_its_folder_without_a_podcast(client, tmp_path):  # noqa: F811
    client.mbs.delivery.root_for = lambda options: tmp_path / "delivered"
    pid = _upload(client, title="שיעור 1")
    assert wait_idle(client, pid)["status"] == "plan_ready"
    done = client.post(f"/api/projects/{pid}/summary-only")
    assert done.status_code == 200, done.text
    project = done.json()
    assert project["options"]["summary_ready"] and project["status"] == "plan_ready" and "audio" not in project["files"]
    assert "summary_html" in project["files"]
    folder = Path(project["options"]["output_folder"])
    names = sorted(p.name for p in folder.iterdir())
    assert "שיעור 1 - סיכום.html" in names and "שיעור 1 - סיכום.docx" in names and not any("פודקאסט" in n for n in names)
    assert any("הסיכום מוכן" in line for line in project["log"])


def test_choosing_summary_when_creating_stops_after_the_summary(client, tmp_path):  # noqa: F811
    client.mbs.delivery.root_for = lambda options: tmp_path / "delivered"
    pid = _upload(client, title="שיעור 2", goal="summary")
    project = _wait_done(client, pid)
    assert project["status"] == "plan_ready" and project["options"]["summary_ready"] and not project["error"]


def test_summary_and_podcast_runs_to_the_end_without_stopping(client, tmp_path):  # noqa: F811
    client.mbs.delivery.root_for = lambda options: tmp_path / "delivered"
    pid = _upload(client, title="שיעור 3", goal="podcast")
    project = _wait_done(client, pid)
    assert project["status"] == "audio_ready", project.get("error")
    # from the choice card after the transcript: the script, then the voices, in one click
    other = _upload(client, title="שיעור 4")
    assert wait_idle(client, other)["status"] == "plan_ready"
    assert client.post(f"/api/projects/{other}/jobs/write", json={"then": ["audio"]}).status_code == 200
    assert _wait_done(client, other)["status"] == "audio_ready"
    assert client.post(f"/api/projects/{other}/jobs/write", json={"then": ["nonsense"]}).status_code == 409


def test_folder_comes_from_the_id_for_projects_made_before_renaming_existed(tmp_path):
    store = ProjectStore(tmp_path)
    project = store.create("הרצאה מקישור", "url", "https://x", {})
    first = store.run_paths(project).run_dir
    store.update(project.id, title="שם חדש לגמרי")
    assert store.run_paths(store.get(project.id)).run_dir == first


# ------------------------------------------------------------------ sleep

def test_a_mac_is_kept_awake_during_a_job_and_released_after(monkeypatch):
    started, stopped = [], []

    class FakeProcess:
        def __init__(self, args, **kwargs):
            started.append(args)

        def terminate(self):
            stopped.append(True)

        def wait(self, timeout=None):
            return 0

    monkeypatch.setattr(keep_awake_module.sys, "platform", "darwin")
    monkeypatch.setattr(keep_awake_module.subprocess, "Popen", FakeProcess)
    with keep_awake_module.keep_awake():
        assert started and started[0][:3] == ["caffeinate", "-i", "-s"] and not stopped
    assert stopped == [True]


def test_sleep_is_noticed_from_the_two_clocks():
    wall, mono, woke = [1000.0], [50.0], []
    import threading

    stop = threading.Event()
    watch_sleep(woke.append, every=0.01, stop=stop, clock=lambda: wall[0], monotonic=lambda: mono[0])
    time.sleep(0.05)
    wall[0] += 30
    mono[0] += 30  # awake: both clocks moved together
    time.sleep(0.05)
    wall[0] += 9 * 3600  # asleep for nine hours: only the wall clock moved
    time.sleep(0.05)
    stop.set()
    assert len(woke) == 1 and abs(woke[0] - 9 * 3600) < 1


def test_elevenlabs_part_is_retried_after_a_dropped_connection_then_fails_clearly(monkeypatch, tmp_path):
    from src.audio import dialogue_tts

    monkeypatch.setattr(dialogue_tts.time, "sleep", lambda s: None)
    calls = []

    class Http:
        def __init__(self, fail_times):
            self.fail_times = fail_times

        def post(self, *args, **kwargs):
            calls.append(kwargs["timeout"])
            if len(calls) <= self.fail_times:
                raise requests.ReadTimeout("read timed out")
            raise RuntimeError("reached the server")  # past the network step: the retry worked

    synth = dialogue_tts.ElevenLabsDialogue.__new__(dialogue_tts.ElevenLabsDialogue)
    synth.api_key, synth.voices, synth.model, synth.language = "k", {"A": "v1"}, "m", "he"
    synth.http = Http(fail_times=2)
    with pytest.raises(RuntimeError, match="reached the server"):
        synth.render([{"speaker": "A", "text": "שלום"}], tmp_path / "x.mp3")
    assert calls == [dialogue_tts.ELEVENLABS_TIMEOUT] * 3 and dialogue_tts.ELEVENLABS_TIMEOUT[1] <= 300
    calls.clear()
    synth.http = Http(fail_times=9)
    with pytest.raises(dialogue_tts.DialogueTTSError, match="לא ענה"):
        synth.render([{"speaker": "A", "text": "שלום"}], tmp_path / "x.mp3")
    assert len(calls) == dialogue_tts.ELEVENLABS_ATTEMPTS


def test_gemini_calls_have_a_time_limit():
    from src.engine import llm

    client = llm.GeminiChatClient(model="gemini-3.8-flash", name="cloud", api_key="fake-key")
    options = client.client._api_client._http_options
    assert llm.GEMINI_TIMEOUT_MS == 300_000 and options.timeout == llm.GEMINI_TIMEOUT_MS


def test_the_installed_google_sdk_has_the_interactions_api_that_gemini_voices_use():
    """Model reviewers trained on older SDKs claim genai.Client has no `interactions`; check the installed one."""
    from google import genai

    client = genai.Client(api_key="fake-key")
    assert callable(getattr(client.interactions, "create", None))


def test_the_choice_shows_what_each_option_still_costs(client):  # noqa: F811
    pid = _upload(client, title="שיעור מחיר")
    assert wait_idle(client, pid)["status"] == "plan_ready"
    client.mbs.credits.record("google", 0.1, pid, "ניתוח ותוכנית")
    full = client.get(f"/api/projects/{pid}/estimate").json()
    rest = client.get(f"/api/projects/{pid}/estimate", params={"from_plan": 1}).json()
    assert rest["script"]["high"] < full["script"]["high"]  # the analysis is no longer counted
    assert rest["spent_so_far"]["usd"] == 0.1 and rest["spent_so_far"]["ils"] > 0
    assert rest["google"]["low"] <= rest["google"]["high"] and rest["target_minutes"] > 0
