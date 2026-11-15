"""Notice when the computer slept, so a job's log can say why it seemed stuck.

During sleep the wall clock keeps going but the process's monotonic clock does not (macOS and Windows), so
a jump between the two, checked every few seconds, is the time asleep. The callback gets the seconds slept.
"""

from __future__ import annotations

import threading
import time
from typing import Callable, Optional

MIN_SLEEP = 120  # shorter gaps are scheduling noise or a busy machine, not sleep


def watch_sleep(on_wake: Callable[[float], None], every: float = 15.0, stop: Optional[threading.Event] = None,
                clock: Callable[[], float] = time.time, monotonic: Callable[[], float] = time.monotonic) -> threading.Thread:
    stop = stop or threading.Event()

    def loop() -> None:
        wall, mono = clock(), monotonic()
        while not stop.wait(every):
            now_wall, now_mono = clock(), monotonic()
            slept = (now_wall - wall) - (now_mono - mono)
            wall, mono = now_wall, now_mono
            if slept >= MIN_SLEEP:
                try:
                    on_wake(slept)
                except Exception:  # a failed log line must never stop the watch
                    pass

    thread = threading.Thread(target=loop, name="mbs-sleep-watch", daemon=True)
    thread.start()
    return thread
