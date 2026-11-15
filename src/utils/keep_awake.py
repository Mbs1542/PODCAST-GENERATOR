"""Keep the computer from sleeping while a long job runs (transcription, downloads, a podcast, an exam).

The request lasts while the job holds it and is released when the job ends, even on error, so the user's
power settings are never changed. The display may still turn off and the screen may lock.

  Windows  SetThreadExecutionState (from the TOOLS transcriber's SleepInhibitor).
  macOS    the system's own `caffeinate` tool: -i stops idle sleep, -s stops system sleep on mains power
           (locking the screen no longer puts a plugged-in Mac to sleep mid-job); -w ends it with the app.
           Closing the lid on battery still sleeps: then the network time limits let the job resume on wake.
  Elsewhere (Linux, a container) it does nothing.
"""

from __future__ import annotations

import os
import subprocess
import sys
from contextlib import contextmanager
from typing import Iterator

_ES_CONTINUOUS = 0x80000000
_ES_SYSTEM_REQUIRED = 0x00000001


@contextmanager
def keep_awake() -> Iterator[None]:
    if sys.platform == "win32":
        import ctypes

        kernel32 = ctypes.windll.kernel32
        kernel32.SetThreadExecutionState(_ES_CONTINUOUS | _ES_SYSTEM_REQUIRED)
        try:
            yield
        finally:
            kernel32.SetThreadExecutionState(_ES_CONTINUOUS)  # this thread no longer needs the machine awake
        return
    if sys.platform == "darwin":
        try:
            process = subprocess.Popen(["caffeinate", "-i", "-s", "-w", str(os.getpid())],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError:  # caffeinate missing: the job still runs, the Mac may sleep
            process = None
        try:
            yield
        finally:
            if process is not None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
        return
    yield
