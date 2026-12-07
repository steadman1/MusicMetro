"""Collects what you're listening to and turns it into the page's state."""
from __future__ import annotations

import threading
import time
from datetime import datetime

from .demo import DemoSession
from .layout import Planner
from .spotify import SpotifyClient, SpotifyError, normalize_item

HISTORY_STATIONS = 22   # recently played songs kept on the map before they fade out
QUEUE_STATIONS = 5      # upcoming songs shown as stations under construction
RECENT_TTL = 25         # seconds between recently-played fetches (unless the song changes)
QUEUE_TTL = 8           # seconds between queue fetches (unless the song changes)


def _played_at(value: str) -> float:
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return 0.0


class SpotifySource:
    def __init__(self, client: SpotifyClient) -> None:
        self.client = client
        self._recent = ([], 0.0)
        self._queue = ([], 0.0)
        self._last_id = None

    def state(self) -> dict:
        now = time.time()
        playing = self.client.get("/me/player/currently-playing",
                                  {"additional_types": "track,episode"}) or {}
        current = normalize_item(playing.get("item"))
        current_id = current["id"] if current else None
        changed = current_id != self._last_id
        self._last_id = current_id

        if changed or now - self._recent[1] > RECENT_TTL:
            data = self.client.get("/me/player/recently-played", {"limit": 50})
            if data is not None:
                items = []
                for entry in data.get("items", []):
                    t = normalize_item(entry.get("track"))
                    if t:
                        t["played_at"] = _played_at(entry.get("played_at"))
                        items.append(t)
                items.sort(key=lambda t: -t["played_at"])
                self._recent = (items, now)

        if current and (changed or now - self._queue[1] > QUEUE_TTL):
            data = self.client.get("/me/player/queue")
            if data is not None:
                self._queue = ([q for q in map(normalize_item, data.get("queue") or []) if q], now)
        elif not current:
            self._queue = ([], now)

        return {
            "current": current,
            "progress_ms": playing.get("progress_ms") or 0,
            "is_playing": bool(playing.get("is_playing")),
            "history": self._recent[0],
            "queue": self._queue[0],
        }


class Listening:
    def __init__(self, client: SpotifyClient) -> None:
        self.client = client
        self.spotify = SpotifySource(client)
        self.demo = DemoSession()
        self.planners = {"spotify": Planner(), "demo": Planner()}
        self._lock = threading.Lock()

    def snapshot(self, force_demo: bool = False) -> dict:
        mode = "spotify" if self.client.authed and not force_demo else "demo"
        error = None
        with self._lock:
            if mode == "spotify":
                try:
                    raw = self.spotify.state()
                except SpotifyError as exc:
                    error = str(exc)
                    if not self.client.authed:
                        mode = "demo"
                        raw = self.demo.state()
                    else:
                        raw = {"current": None, "progress_ms": 0, "is_playing": False,
                               "history": [], "queue": []}
            else:
                raw = self.demo.state()
            return self._build(mode, raw, error)

    def _build(self, mode: str, raw: dict, error: str | None) -> dict:
        current = raw["current"]
        cur_id = current["id"] if current else None

        history, seen = [], {cur_id}
        for t in raw["history"]:
            if t["id"] in seen:
                continue
            seen.add(t["id"])
            history.append(t)
            if len(history) >= HISTORY_STATIONS:
                break
        queue, qseen = [], {cur_id}
        for t in raw["queue"]:
            if t["id"] in qseen:
                continue
            qseen.add(t["id"])
            queue.append(t)
            if len(queue) >= QUEUE_STATIONS:
                break

        # oldest -> newest, then now playing, then what's coming
        window, wseen = [], set()
        for t in list(reversed(history)) + ([current] if current else []) + queue:
            if t["id"] not in wseen:
                wseen.add(t["id"])
                window.append(t)

        layout = self.planners[mode].update(window)

        tracks = {}
        for t in window:
            tracks[t["id"]] = {k: t.get(k) for k in
                               ("id", "name", "artists", "artist", "album", "image",
                                "duration_ms", "url", "kind")}
            tracks[t["id"]]["status"] = "played"
        for age, t in enumerate(history):
            tracks[t["id"]]["age"] = age  # 0 = most recent
            tracks[t["id"]]["played_at"] = t.get("played_at")
        for pos, t in enumerate(queue):
            tracks[t["id"]]["status"] = "queued"
            tracks[t["id"]]["queue_pos"] = pos
        if current:
            tracks[cur_id]["status"] = "now"

        return {
            "mode": mode,
            "error": error,
            "server_time": time.time(),
            "now": {
                "track": cur_id,
                "progress_ms": raw["progress_ms"],
                "is_playing": raw["is_playing"],
            } if current else None,
            "queue": [t["id"] for t in queue],
            "history": [t["id"] for t in history],
            "tracks": tracks,
            "layout": layout,
        }
