"""Collects what you're listening to and turns it into the page's state."""
from __future__ import annotations

import threading
import time
from datetime import datetime

from .demo import DemoSession
from .layout import Planner
from .spotify import PlaybackError, SpotifyClient, SpotifyError, normalize_item

HISTORY_STATIONS = 22   # recently played songs kept on the map before they fade out
QUEUE_STATIONS = 5      # upcoming songs shown as stations under construction
RECENT_TTL = 25         # seconds between recently-played fetches (unless the song changes)
QUEUE_TTL = 8           # seconds between queue fetches (unless the song changes)
TOP_TTL = 3600          # seconds between top-track fetches
ARCHIVE_MAX = 150       # older songs kept for the map's bare track


def _played_at(value: str) -> float:
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return 0.0


def _song_key(t: dict) -> tuple:
    """The same song, whatever Spotify's id for it: name and first artist."""
    return ((t.get("name") or "").strip().lower(), (t.get("artist") or "").strip().lower())


class SpotifySource:
    def __init__(self, client: SpotifyClient) -> None:
        self.client = client
        self._recent = ([], 0.0)
        self._queue = ([], 0.0)
        self._top = ([], 0.0)
        self._last_id = None
        self._added: list = []   # (track, until): songs just queued, before Spotify's queue shows them

    def queued(self, track: dict) -> None:
        """A song was just added to the queue: show it now (where Spotify puts
        it, after other songs you've just queued) until Spotify's queue does."""
        self._added.append((dict(track), time.time() + 15))
        self._queue = (self._queue[0], 0.0)   # and ask Spotify for the queue again

    def forget(self) -> None:
        """Fetch the queue and recent plays afresh next time (playback changed)."""
        self._recent = (self._recent[0], 0.0)
        self._queue = (self._queue[0], 0.0)

    def _top_tracks(self, now: float) -> list:
        """Your long- and medium-term top tracks: songs from a while ago. Needs
        the user-top-read scope; sign-ins from before it was added go without."""
        if now - self._top[1] < TOP_TTL:
            return self._top[0]
        items = []
        for span in ("long_term", "medium_term"):
            try:
                data = self.client.get("/me/top/tracks", {"time_range": span, "limit": 50})
            except SpotifyError:
                data = None
            for item in (data or {}).get("items", []):
                t = normalize_item(item)
                if t:
                    t["source"] = "top"
                    items.append(t)
        self._top = (items, now)
        return items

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
                        ctx = entry.get("context") or {}
                        if ctx.get("type") in ("playlist", "album"):
                            t["context"] = ctx.get("uri")   # what it was played from
                        items.append(t)
                items.sort(key=lambda t: -t["played_at"])
                self._recent = (items, now)

        if current and (changed or now - self._queue[1] > QUEUE_TTL):
            data = self.client.get("/me/player/queue")
            if data is not None:
                self._queue = ([q for q in map(normalize_item, data.get("queue") or []) if q], now)
        elif not current:
            self._queue = ([], now)

        queue = self._queue[0]
        real = {t["id"] for t in queue}
        self._added = [(t, until) for t, until in self._added if until > now and t["id"] not in real]
        queue = [t for t, _ in self._added] + queue
        return {
            "current": current,
            "progress_ms": playing.get("progress_ms") or 0,
            "is_playing": bool(playing.get("is_playing")),
            "history": self._recent[0],
            "queue": queue,
            "older": self._top_tracks(now),
        }


class Listening:
    def __init__(self, client: SpotifyClient) -> None:
        self.client = client
        self.spotify = SpotifySource(client)
        self.demo = DemoSession()
        self.planners = {"spotify": Planner(), "demo": Planner()}
        self._lock = threading.Lock()
        self._regen: dict = {}   # mode -> (track id, deadline): a new map once that song is playing
        self._known: dict = {}   # track id -> track, for every song the page can see (to play it)
        self._fallback: dict = {}   # mode -> kept edge: rebuild around it if laying the new queue fails
        self._upcoming: list = []   # the queue's URIs, to follow a song played on its own

    def seek(self, position_ms: int, demo: bool) -> None:
        """Move playback in the current song. Raises PlaybackError."""
        if demo or not self.client.authed:
            with self._lock:
                self.demo.seek(position_ms)
            return
        self.client.seek(position_ms)

    def enqueue(self, uri: str, track_id: str, demo: bool) -> None:
        """Add a song to your queue; it shows (and its line is drawn) on the
        very next update. Raises PlaybackError."""
        if demo or not self.client.authed:
            raise PlaybackError("demo", "The demo's queue can't be changed. Connect Spotify to queue songs.")
        self.client.add_to_queue(uri)
        with self._lock:
            track = self._known.get(track_id)
            if track and track.get("uri") == uri:
                self.spotify.queued(track)
            else:
                self.spotify.forget()   # not one we know: fetch the queue afresh

    def play(self, uri: str, track_id: str, demo: bool) -> None:
        """Play a song now, then rebuild the map around the new queue once
        Spotify (or the demo) reports it playing. Raises PlaybackError."""
        mode = "spotify" if self.client.authed and not demo else "demo"
        with self._lock:
            keep = self.planners[mode].kept_edge(track_id)   # the clicked song stays put
        if mode == "demo":
            with self._lock:
                if not self.demo.play(track_id):
                    raise PlaybackError("demo", "That song isn't in the demo's playlist.")
        else:
            known = self._known.get(track_id) or {}
            contexts = [known.get("context"), known.get("album_uri")]
            self.client.play(uri, contexts=contexts, then=self._upcoming)
            with self._lock:
                self.spotify.forget()
        with self._lock:
            self._regen[mode] = (track_id, time.time() + 8, keep)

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
                               "history": [], "queue": [], "older": []}
            else:
                raw = self.demo.state()
            # a song was picked: once it's playing, start a fresh map around it
            regen = self._regen.get(mode)
            current = raw.get("current")
            playing = current and regen and regen[0] in (current["id"], current.get("linked_from"))
            if regen and (playing or time.time() > regen[1]):
                del self._regen[mode]
                keep = regen[2]
                if keep and playing and current["id"] != keep["track"]:
                    keep = dict(keep, track=current["id"])   # Spotify played its own version of it
                # keep the map: the song stays on its edge and the new queue is
                # laid on from it. Only if a queued song can't be laid anywhere
                # (see _build) is the map made afresh around the song. A song
                # that isn't on the map gets a line of its own, like any other
                # that starts without being queued; one that hasn't started in
                # time changes nothing.
                planner = self.planners[mode]
                if playing and planner.pin(current["id"] if keep is None else keep["track"]):
                    self._fallback[mode] = keep
            return self._build(mode, raw, error)

    def _build(self, mode: str, raw: dict, error: str | None) -> dict:
        current = raw["current"]
        cur_id = current["id"] if current else None

        # One song, one line: a song is matched by its id and by its name and
        # artist (a single and its album version are the same song). The song
        # playing and the queue come first; history leaves out anything in
        # them, and the older songs on the spare track leave out all of these.
        seen_ids, seen_keys = set(), set()

        def fresh(t):
            k = _song_key(t)
            if t["id"] in seen_ids or k in seen_keys:
                return False
            seen_ids.add(t["id"])
            seen_keys.add(k)
            return True

        if current:
            fresh(current)
        queue = []
        for t in raw["queue"]:
            if len(queue) >= QUEUE_STATIONS:
                break
            if fresh(t):
                queue.append(t)
        history = []
        for t in raw["history"]:
            if len(history) >= HISTORY_STATIONS:
                break
            if fresh(t):
                history.append(t)

        # oldest -> newest, then now playing, then what's coming
        window = list(reversed(history)) + ([current] if current else []) + queue

        # older songs for the bare track: plays from before the window, then
        # long-standing favourites
        archive = []
        for t in list(raw["history"]) + list(raw.get("older", [])):
            if len(archive) >= ARCHIVE_MAX:
                break
            if fresh(t):
                archive.append(t)

        self._known = {t["id"]: t for t in list(archive) + window}
        self._upcoming = [t.get("uri") for t in queue]
        queue_ids = [t["id"] for t in queue]
        layout = self.planners[mode].update(window, archive, now_id=cur_id, queue_ids=queue_ids)
        fallback = self._fallback.pop(mode, None)
        if fallback is not None and self.planners[mode].strained:
            # the new queue didn't fit on this map: make a fresh one around the song
            self.planners[mode] = Planner(keep=fallback)
            layout = self.planners[mode].update(window, archive, now_id=cur_id, queue_ids=queue_ids)

        tracks = {}
        for t in window:
            tracks[t["id"]] = {k: t.get(k) for k in
                               ("id", "name", "artists", "artist", "album", "image",
                                "duration_ms", "url", "uri", "kind", "artist_urls", "album_url")}
            tracks[t["id"]]["status"] = "played"
        for age, t in enumerate(history):
            tracks[t["id"]]["age"] = age  # 0 = most recent
            tracks[t["id"]]["played_at"] = t.get("played_at")
        for pos, t in enumerate(queue):
            tracks[t["id"]]["status"] = "queued"
            tracks[t["id"]]["queue_pos"] = pos
        if current:
            tracks[cur_id]["status"] = "now"
        shown = {ln["track"] for ln in layout["lines"] if ln.get("past")}
        for t in archive:
            if t["id"] in shown:
                tracks[t["id"]] = {k: t.get(k) for k in
                                   ("id", "name", "artists", "artist", "album", "image",
                                    "duration_ms", "url", "uri", "kind", "played_at", "source")}
                tracks[t["id"]]["status"] = "past"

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
