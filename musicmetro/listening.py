"""Collects what you're listening to and turns it into the page's state."""
from __future__ import annotations

import re
import threading
import time
from datetime import datetime

from .demo import DemoSession
from .layout import Planner
from .spotify import PlaybackError, SpotifyClient, SpotifyError, normalize_item

HISTORY_STATIONS = 22   # recently played songs kept on the map before they fade out
QUEUE_STATIONS = 20     # upcoming songs on the map and card: as many as Spotify's API gives (20)
RECENT_TTL = 25         # seconds between recently-played fetches (unless the song changes)
QUEUE_TTL = 8           # seconds between queue fetches (unless the song changes)
TOP_TTL = 3600          # seconds between top-track fetches
ARCHIVE_MAX = 5000      # older songs kept for the map's spare lines


def _played_at(value: str) -> float:
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return 0.0


_VERSION = re.compile(r"\s+-\s+.*$")              # "Song - 2015 Remaster", "Song - Live"
_BRACKETS = re.compile(r"\s*[\(\[][^\)\]]*[\)\]]")   # "Song (feat. X)", "Song [Deluxe]"


def _song_key(t: dict) -> tuple:
    """The same song, whatever Spotify's id or version of it: its name without
    a " - Remaster"-style suffix or anything in brackets, and its first artist."""
    name = (t.get("name") or "").strip().lower()
    name = _BRACKETS.sub("", _VERSION.sub("", name)).strip() or name
    return (" ".join(name.split()), (t.get("artist") or "").strip().lower())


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

    def reordered(self, items: list) -> None:
        """The queue was just put in a new order: show it so until Spotify's
        own queue catches up (the next fetch)."""
        self._added = []
        self._queue = ([dict(t) for t in items], time.time())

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
        for span, offset in (("long_term", 0), ("long_term", 49), ("medium_term", 0),
                             ("medium_term", 49), ("short_term", 0)):
            try:
                data = self.client.get("/me/top/tracks", {"time_range": span, "limit": 50, "offset": offset})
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


def window_all(current, raw) -> list:
    """The song playing and the queue, as they came."""
    return ([current] if current else []) + list(raw["queue"])


class Listening:
    def __init__(self, client: SpotifyClient) -> None:
        self.client = client
        self.spotify = SpotifySource(client)
        self.demo = DemoSession()
        self.planners = {"spotify": Planner(), "demo": Planner()}
        self._lock = threading.Lock()
        self._regen: dict = {}   # mode -> (track id, deadline): a new map once that song is playing
        self._known: dict = {}   # track id -> track, for every song the page can see (to play it)
        self._library: dict = {"spotify": {}, "demo": {}}   # every song seen this session, newest last
        self._upcoming: list = []   # the queue's URIs, to follow a song played on its own

    def resume(self, demo: bool) -> None:
        """Carry on playing where Spotify was paused. Raises PlaybackError."""
        if demo or not self.client.authed:
            return   # the demo never pauses
        self.client.resume()
        with self._lock:
            self.spotify.forget()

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

    def reorder(self, ids: list, demo: bool) -> None:
        """Put the queue in a new order: the songs in `ids` first, in that
        order, then the rest as they were. Spotify's API can't reorder a
        queue, so the song playing restarts where it is with the new order
        after it (the playlist or album that would have carried on is left
        behind). Raises PlaybackError."""
        ids = [i for i in dict.fromkeys(ids) if i]
        if demo or not self.client.authed:
            with self._lock:
                if not self.demo.reorder(ids):
                    raise PlaybackError("demo", "That isn't the demo's queue any more.")
            return
        playing = self.client.get("/me/player/currently-playing", {"additional_types": "track,episode"}) or {}
        fetched = time.monotonic()
        current = normalize_item(playing.get("item"))
        if not current or not current.get("uri"):
            raise PlaybackError("idle", "Nothing's playing, so there's no queue to reorder.")
        was_playing = bool(playing.get("is_playing"))
        progress = int(playing.get("progress_ms") or 0)

        def position() -> int:
            """Where the song is now: where it was, plus the time since if it's playing."""
            return progress + (int((time.monotonic() - fetched) * 1000) if was_playing else 0)
        with self._lock:
            queue = [t for t, _ in self.spotify._added] + list(self.spotify._queue[0])
            by_id = {}
            for t in queue:
                by_id.setdefault(t["id"], t)
            for tid in ids:
                if tid not in by_id and tid in self._known:
                    by_id[tid] = self._known[tid]
            first = [by_id[i] for i in ids if i in by_id]
            seen = {t["id"] for t in first} | {current["id"]}
            rest = []
            for t in queue:
                if t["id"] not in seen:
                    seen.add(t["id"])
                    rest.append(t)
            order = first + rest
        # a moment for the request to land, so it carries on from where it is
        self.client.play_list([current["uri"]] + [t.get("uri") for t in order], position_ms=position() + 250)
        with self._lock:
            self.spotify.reordered(order)
        self._keep_place(current["id"], position, was_playing)

    def _keep_place(self, track_id: str, position, was_playing: bool) -> None:
        """After the queue is reordered, keep the song where it was. Some
        devices ignore the starting position and play the song from the top:
        once the device reports the song, put it back. A song that was paused
        stays paused."""
        for _ in range(8):
            time.sleep(0.3)
            try:
                now = self.client.get("/me/player/currently-playing", {"additional_types": "track,episode"}) or {}
            except SpotifyError:
                continue
            item = normalize_item(now.get("item"))
            if not item or item["id"] != track_id:
                continue   # the new order hasn't reached the device yet
            try:
                if int(now.get("progress_ms") or 0) < position() - 1500:
                    self.client.seek(position() + 150)
                if not was_playing:
                    self.client.pause()
            except PlaybackError:
                pass   # the order is in place; the position is the best we could do
            return

    def play(self, uri: str, track_id: str, demo: bool) -> None:
        """Play a song now, then rebuild the map around the new queue once
        Spotify (or the demo) reports it playing. Raises PlaybackError."""
        mode = "spotify" if self.client.authed and not demo else "demo"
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
            self._regen[mode] = (track_id, time.time() + 8)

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
            # a song was picked: once it's playing it stays on its own line, and
            # the new queue is laid on from it. The map itself never changes.
            regen = self._regen.get(mode)
            current = raw.get("current")
            playing = current and regen and regen[0] in (current["id"], current.get("linked_from"))
            if regen and (playing or time.time() > regen[1]):
                del self._regen[mode]
                if playing:
                    self.planners[mode].pin(current["id"]) or self.planners[mode].pin(regen[0])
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

        # older songs for the spare lines: plays from before the window, then
        # long-standing favourites, then every other song seen this session (so
        # a song stays on its line once it's there, and no line goes blank)
        library = self._library[mode]
        for t in list(raw.get("older", [])) + list(raw["history"]) + window_all(current, raw):
            library.pop(t["id"], None)
            library[t["id"]] = t
        archive = []
        for t in list(raw["history"]) + list(raw.get("older", [])) + list(reversed(library.values())):
            if len(archive) >= ARCHIVE_MAX:
                break
            if fresh(t):
                archive.append(t)

        self._known = {t["id"]: t for t in list(archive) + window}
        self._upcoming = [t.get("uri") for t in queue]
        queue_ids = [t["id"] for t in queue]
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
