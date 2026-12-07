"""Send a finished download to the home Jellyfin instead of keeping it in the studio.

The studio does not write into the library itself. It hands each file, named the way the home
media pipeline understands, to that pipeline's incoming folder; the pipeline moves it into the
library (series/season folders, duplicate check, ownership) and asks Jellyfin to rescan, with
retries while Jellyfin sleeps. So the studio needs no Jellyfin key.

  episode  "<series> - S01E05.mp4"     -> TV/<series>/Season 01/
  movie    "<title> (2024) [movie].mp4" -> Movies/<title> (2024)/

Configured with two folders inside the container (both optional; without the incoming folder the
choice is not offered):
  MBS_JELLYFIN_INCOMING  the pipeline's incoming folder (written)
  MBS_JELLYFIN_TV        the TV library (read only: series names and the next episode number)
"""

from __future__ import annotations

import os
import re
import shutil
import threading
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

VIDEO_SUFFIXES = {".mp4", ".mkv", ".webm", ".mov", ".m4v"}
_EPISODE_RE = re.compile(r"[Ss](\d{1,3})[ ._-]?[Ee](\d{1,4})")
_SEASON_DIR_RE = re.compile(r"(?i)^season\s*(\d{1,3})$")
_UNSAFE_RE = re.compile(r'[\x00-\x1f/\\:*?"<>|\[\]]+')
_PLAYLIST_PREFIX_RE = re.compile(r"^\d{3} - ")
_place_lock = threading.Lock()


class JellyfinError(RuntimeError):
    """A message written for the user."""


def clean_name(value: Any, limit: int = 80) -> str:
    """A folder-safe name: no path separators, no brackets (the pipeline reads [movie] as a tag)."""
    text = unicodedata.normalize("NFC", str(value or ""))
    text = _UNSAFE_RE.sub(" ", text)
    text = re.sub(r"\s+", " ", text).strip(" .-_")
    return text[:limit].strip(" .-_")


@dataclass
class JellyfinTarget:
    kind: str                 # episode | movie
    series: str = ""
    season: Optional[int] = None    # None: the series' last season in the library (1 for a new series)
    episode: Optional[int] = None   # None: the next free number in that season
    title: str = ""           # movie title; empty: the video's own title
    year: Optional[int] = None


def parse_target(body: Dict[str, Any]) -> JellyfinTarget:
    """The Jellyfin part of a download request, validated."""
    kind = str(body.get("jf_kind") or "episode")
    if kind not in ("episode", "movie"):
        raise JellyfinError("סוג לא מוכר: פרק או סרט")

    def number(key: str, low: int, high: int) -> Optional[int]:
        raw = str(body.get(key) or "").strip()
        if not raw:
            return None
        if not raw.isdigit() or not low <= int(raw) <= high:
            raise JellyfinError(f"מספר לא תקין: {raw}")
        return int(raw)

    if kind == "episode":
        series = clean_name(body.get("jf_series"))
        if not series:
            raise JellyfinError("כתוב את שם הסדרה")
        return JellyfinTarget("episode", series=series, season=number("jf_season", 0, 300),
                              episode=number("jf_episode", 1, 9999))
    return JellyfinTarget("movie", title=clean_name(body.get("jf_title")), year=number("jf_year", 1900, 2100))


class JellyfinDrop:
    def __init__(self, incoming: Optional[Any], tv: Optional[Any] = None) -> None:
        self.incoming = Path(incoming) if incoming else None
        self.tv = Path(tv) if tv else None

    @classmethod
    def from_env(cls) -> "JellyfinDrop":
        return cls(os.environ.get("MBS_JELLYFIN_INCOMING") or None, os.environ.get("MBS_JELLYFIN_TV") or None)

    @property
    def enabled(self) -> bool:
        return bool(self.incoming and self.incoming.is_dir())

    # ------------------------------------------------------------------ what the library already has

    def _season_dirs(self, series: str) -> Dict[int, Path]:
        if not self.tv:
            return {}
        folder = self.tv / series
        result: Dict[int, Path] = {}
        try:
            for child in folder.iterdir():
                match = _SEASON_DIR_RE.match(child.name)
                if child.is_dir() and match:
                    result[int(match.group(1))] = child
        except OSError:
            pass
        return result

    def _episodes_in(self, folder: Path, season: int) -> set:
        numbers = set()
        try:
            names = [p.name for p in folder.iterdir()]
        except OSError:
            return numbers
        for name in names:
            match = _EPISODE_RE.search(name)
            if match and int(match.group(1)) == season:
                numbers.add(int(match.group(2)))
        return numbers

    def _taken(self, series: str, season: int) -> set:
        """Episode numbers already in the library or waiting in the incoming folder."""
        taken = set()
        folder = self._season_dirs(series).get(season)
        if folder:
            taken |= self._episodes_in(folder, season)
        if self.incoming:
            prefix = unicodedata.normalize("NFC", f"{series} - ")
            try:
                waiting = [p.name for p in self.incoming.iterdir()
                           if unicodedata.normalize("NFC", p.name).startswith(prefix)]
            except OSError:
                waiting = []
            for name in waiting:
                match = _EPISODE_RE.search(name)
                if match and int(match.group(1)) == season:
                    taken.add(int(match.group(2)))
        return taken

    def last_season(self, series: str) -> int:
        seasons = self._season_dirs(series)
        return max(seasons) if seasons else 1

    def next_episode(self, series: str, season: int) -> int:
        taken = self._taken(series, season)
        return max(taken) + 1 if taken else 1

    def series(self) -> List[Dict[str, Any]]:
        """Series in the library, newest activity first, with their last season and its next episode."""
        if not self.tv:
            return []
        try:
            folders = [p for p in self.tv.iterdir() if p.is_dir() and not p.name.startswith(".")]
        except OSError:
            return []
        result = []
        for folder in folders:
            season = self.last_season(folder.name)
            try:
                changed = folder.stat().st_mtime
            except OSError:
                changed = 0
            result.append({"name": unicodedata.normalize("NFC", folder.name), "season": season,
                           "next": self.next_episode(folder.name, season), "changed": changed})
        result.sort(key=lambda s: -s["changed"])
        for entry in result:
            entry.pop("changed")
        return result

    # ------------------------------------------------------------------ the hand-over

    def place(self, files: List[Path], target: JellyfinTarget, log: Callable[[str], None]) -> List[Path]:
        """Move the downloaded videos into the incoming folder under pipeline names. Returns the new paths.

        A file is copied under a name the pipeline ignores and renamed when complete, so the pipeline
        never picks up half a file.
        """
        if not self.enabled or self.incoming is None:
            raise JellyfinError("היעד גֶ'לִיפִין לא מוגדר בשרת הזה")
        incoming = self.incoming
        videos = [f for f in files if f.suffix.lower() in VIDEO_SUFFIXES]
        if not videos:
            raise JellyfinError("לא הורד קובץ וידאו (אולי נבחר 'שמע בלבד'), אין מה לשלוח לגֶ'לִיפִין")
        placed: List[Path] = []
        with _place_lock:
            episode = target.episode
            season = target.season if target.season is not None else self.last_season(target.series)
            for source in videos:
                suffix = source.suffix.lower()
                if target.kind == "episode":
                    if episode is None:
                        episode = self.next_episode(target.series, season)
                    name = f"{target.series} - S{season:02d}E{episode:02d}{suffix}"
                    episode += 1
                else:
                    own = clean_name(_PLAYLIST_PREFIX_RE.sub("", source.stem)) or "סרט"
                    title = target.title if target.title and len(videos) == 1 else own
                    year = f" ({target.year})" if target.year else ""
                    name = f"{title}{year} [movie]{suffix}"
                destination = self._free(incoming / name)
                partial = destination.with_name(destination.name + ".partial")
                shutil.copyfile(source, partial)
                partial.replace(destination)
                source.unlink(missing_ok=True)
                log(f"נשלח לגֶ'לִיפִין: {destination.name}")
                placed.append(destination)
        return placed

    @staticmethod
    def _free(path: Path) -> Path:
        if not path.exists():
            return path
        for n in range(2, 100):
            candidate = path.with_name(f"{path.stem} ({n}){path.suffix}")
            if not candidate.exists():
                return candidate
        raise JellyfinError("יותר מדי קבצים באותו שם ממתינים לגֶ'לִיפִין")
