"""Collects what you're listening to and turns it into the page's state."""
from __future__ import annotations

import re
import threading
import time
import unicodedata
from collections import OrderedDict
from datetime import datetime

from .demo import DemoSession
from .layout import DRAWING_SETTINGS, SONGS_ALL, Planner, settings, update_settings
from .spotify import PlaybackError, SpotifyClient, SpotifyError, normalize_item

HISTORY_STATIONS = 22   # recently played songs kept on the map before they fade out
QUEUE_STATIONS = 20     # upcoming songs on the map and card: as many as Spotify's API gives (20)
RECENT_TTL = 25         # seconds between recently-played fetches (unless the song changes)
QUEUE_TTL = 8           # seconds between queue fetches (unless the song changes)
TOP_TTL = 3600          # seconds between top-track fetches
ARCHIVE_MAX = 5000      # older songs kept for the map's spare lines
APPLE_ROOMS = 16        # pages playing Apple Music whose maps are kept (the oldest goes first)
APPLE_OLDER = 1500      # songs from a while ago (Apple Music) kept for a page's spare lines
USERS_KEPT = 64          # browsers signed in to Spotify whose maps are kept in memory


def _played_at(value: str) -> float:
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
    except (AttributeError, ValueError):
        return 0.0


_VERSION = re.compile(r"\s+[-\u2010-\u2015]\s+.*$")     # "Song - 2015 Remaster", "Song - Live" (any dash)
_BRACKETS = re.compile(r"\s*[\(\[\{][^\)\]\}]*[\)\]\}]")   # "Song (feat. X)", "Song [Deluxe]"
_FEAT = re.compile(r"\s+(?:feat|ft|featuring)\b\.?\s+.*$", re.I)   # "Song feat. X"
_PUNCT = re.compile(r"[^\w\s]|_")
# the artists after the first: "A & B", "A, B", "A x B", "A feat. B", "A with B"
_MORE_ARTISTS = re.compile(r"\s*[,&;].*$|\s+(?:and|x|vs|feat|ft|featuring|with)\b\.?\s+.*$", re.I)


def _plain(text: str) -> str:
    """Text for telling two spellings apart: no accents, case or punctuation
    ("Don\u2019t Stop" and "dont stop" are the same)."""
    text = unicodedata.normalize("NFKD", text or "")
    text = "".join(ch for ch in text if not unicodedata.combining(ch)).casefold()
    return " ".join(_PUNCT.sub("", text.replace("&", " and ")).split())


def _song_key(t: dict) -> tuple:
    """The same song, whatever its id, version or spelling: its name without a
    " - Remaster"-style suffix, anything in brackets or a "feat. X" tail, and
    its first artist alone (of "A & B", "A, B" or "A feat. B"), both without
    accents, case or punctuation. No two songs on the map share one."""
    name = (t.get("name") or "").strip()
    short = _FEAT.sub("", _BRACKETS.sub("", _VERSION.sub("", name))).strip()
    artist = (t.get("artist") or "").strip()
    first = _MORE_ARTISTS.sub("", artist).strip()
    return (_plain(short) or _plain(name) or name.casefold(), _plain(first) or _plain(artist) or artist.casefold())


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


def _text(value, limit: int = 300) -> str:
    return value[:limit] if isinstance(value, str) else ""


def _link(value) -> str | None:
    value = _text(value, 600)
    return value if value.startswith("https://") else None


def apple_track(t) -> dict | None:
    """A song as the page sent it from Apple Music, kept to the fields (and
    sizes) the map and card use. None if it isn't one."""
    if not isinstance(t, dict):
        return None
    tid = _text(t.get("id"), 80)
    if not tid:
        return None
    artists = [_text(a, 200) for a in (t.get("artists") or [])[:8] if _text(a)] if isinstance(t.get("artists"), list) else []
    artists = artists or [_text(t.get("artist"), 200) or "Unknown artist"]
    try:
        duration = max(0, int(t.get("duration_ms") or 0))
    except (TypeError, ValueError):
        duration = 0
    try:
        played_at = float(t.get("played_at")) if t.get("played_at") is not None else None
    except (TypeError, ValueError):
        played_at = None
    return {
        "id": "am:" + tid,   # never the same id as a Spotify or demo song
        "name": _text(t.get("name")) or "Untitled",
        "artists": artists,
        "artist": artists[0],
        "album": _text(t.get("album")),
        "image": _link(t.get("image")),
        "duration_ms": duration,
        "uri": tid,          # what MusicKit plays it by
        "url": _link(t.get("url")),
        "album_uri": None,
        "album_url": _link(t.get("album_url")),
        "artist_urls": [],
        "linked_from": None,
        "kind": "track",
        "played_at": played_at,
    }


class AppleRoom:
    """What the server keeps for one page playing Apple Music: its map, and
    the songs it sent last (it sends its history and library only when they
    change)."""

    def __init__(self) -> None:
        self.planner = Planner()
        self.library: dict = {}
        self.history: list | None = None
        self.older: list | None = None
        self.regen = None   # (track id, deadline): pin the song picked once it's playing
        self.filled_for = None   # the map whose bare track was filled with the older songs


# how far from its place a reordered song may be, held paused, before it's put back
HOLD_SLACK_MS = 300
PICK_WAIT = 12   # seconds a picked song has to show as playing, to keep its line


class SpotifyUser:
    """One browser signed in to Spotify: its own client (and token), and its
    own map, queue and songs. Nothing here is ever shown to another browser."""

    def __init__(self, client: SpotifyClient) -> None:
        self.client = client
        self.source = SpotifySource(client)
        self.planner = Planner()
        self.lock = threading.Lock()   # one update of this browser's map at a time
        self.regen = None    # (track id, deadline): pin the song picked once it's playing
        self.known: dict = {}      # track id -> track, for every song the page can see (to play it)
        self.library: dict = {}    # every song seen while signed in, newest last
        self.upcoming: list = []   # the queue's URIs, to follow a song played on its own
        self.stale = None    # "new" or "redraw": the settings changed since the map was made


class Listening:
    def __init__(self) -> None:
        self.demo = DemoSession()
        self.demo_planner = Planner()
        self._demo_regen = None
        self._demo_library: dict = {}
        self._lock = threading.Lock()   # the demo, the Apple Music rooms and the users list
        self._users: OrderedDict = OrderedDict()   # browser key -> SpotifyUser
        self._apple: OrderedDict = OrderedDict()   # page id -> AppleRoom

    # ---------- signed-in browsers ----------

    def user(self, key: str, make) -> SpotifyUser | None:
        """The browser `key`'s Spotify user: kept in memory, else made with
        make() (which gives a SpotifyClient, or None if it has no sign-in)."""
        with self._lock:
            user = self._users.pop(key, None)
            if user is None:
                client = make()
                if client is None:
                    return None
                user = SpotifyUser(client)
            self._users[key] = user
            while len(self._users) > USERS_KEPT:
                self._users.popitem(last=False)   # its sign-in stays on disk; the map is made again
            return user

    def drop(self, key: str) -> None:
        """Forget a browser that disconnected."""
        with self._lock:
            self._users.pop(key, None)

    def set_settings(self, values: dict) -> dict:
        """Change the map's settings (layout.SETTING_RANGES): every map is made afresh with them."""
        with self._lock:
            before = settings()
            out = update_settings(values)
            if out == before:
                return out
            if all(out[k] == before[k] for k in out if k not in DRAWING_SETTINGS):
                # only how it's drawn: the same maps, drawn again
                for planner in [self.demo_planner, *(room.planner for room in self._apple.values())]:
                    self._redraw(planner)
                for user in self._users.values():
                    user.stale = user.stale or "redraw"
                return out
            self._new_maps()
        return out

    @staticmethod
    def _redraw(planner: Planner) -> None:
        planner._layout = None
        planner.kept_look = None   # (a song drawn as on an older map would keep the old look)

    def redraw(self) -> None:
        """Every map made afresh, on a new random network (the same settings)."""
        with self._lock:
            self._new_maps()

    def _new_maps(self) -> None:
        # (with the lock held) each Planner draws its own random seed
        self.demo_planner = Planner()
        self._demo_regen = None
        for room in self._apple.values():
            room.planner = Planner()
        for user in self._users.values():
            user.stale = "new"   # made afresh on its next update (with its own lock)

    @staticmethod
    def _fresh(user: SpotifyUser) -> None:
        """(with user.lock held) a map made or redrawn for settings changed since."""
        stale, user.stale = user.stale, None
        if stale == "new":
            user.planner = Planner()
            user.regen = None
        elif stale == "redraw":
            Listening._redraw(user.planner)

    def resume(self, user: SpotifyUser | None, demo: bool) -> None:
        """Carry on playing where Spotify was paused. Raises PlaybackError."""
        if demo or not (user and user.client.authed):
            return   # the demo never pauses
        user.client.resume()
        with user.lock:
            user.source.forget()

    def seek(self, user: SpotifyUser | None, position_ms: int, demo: bool) -> None:
        """Move playback in the current song. Raises PlaybackError."""
        if demo or not (user and user.client.authed):
            with self._lock:
                self.demo.seek(position_ms)
            return
        user.client.seek(position_ms)

    def enqueue(self, user: SpotifyUser | None, uri: str, track_id: str, demo: bool) -> None:
        """Add a song to your queue; it shows (and its line is drawn) on the
        very next update. Raises PlaybackError."""
        if demo or not (user and user.client.authed):
            raise PlaybackError("demo", "The demo's queue can't be changed. Connect Spotify to queue songs.")
        user.client.add_to_queue(uri)
        with user.lock:
            track = user.known.get(track_id)
            if track and track.get("uri") == uri:
                user.source.queued(track)
            else:
                user.source.forget()   # not one we know: fetch the queue afresh

    def reorder(self, user: SpotifyUser | None, ids: list, demo: bool) -> None:
        """Put the queue in a new order: the songs in `ids` first, in that
        order, then the rest as they were. Spotify's API can't reorder a
        queue, so the song playing is played again with the new order after it
        (the playlist or album that would have carried on is left behind),
        from exactly where it was:

        1. pause it, so its place holds still, and read that place;
        2. play it with the new order after it, from that place;
        3. pause it again as soon as the device has it, and check the time:
           some devices start the song from the top, so put it back if it
           isn't where it was;
        4. carry on playing (a song that was paused stays paused), and check
           once more that it didn't start over.

        Raises PlaybackError."""
        ids = [i for i in dict.fromkeys(ids) if i]
        if demo or not (user and user.client.authed):
            with self._lock:
                if not self.demo.reorder(ids):
                    raise PlaybackError("demo", "That isn't the demo's queue any more.")
            return
        playing = user.client.get("/me/player/currently-playing", {"additional_types": "track,episode"}) or {}
        current = normalize_item(playing.get("item"))
        if not current or not current.get("uri"):
            raise PlaybackError("idle", "Nothing's playing, so there's no queue to reorder.")
        tid = current["id"]
        was_playing = bool(playing.get("is_playing"))

        # 1. stop where it is
        position = int(playing.get("progress_ms") or 0)
        if was_playing:
            user.client.pause()
            held = self._wait_for(user.client, tid, lambda progress, on: not on)
            if held:
                position = held[0]

        with user.lock:
            queue = [t for t, _ in user.source._added] + list(user.source._queue[0])
            by_id = {}
            for t in queue:
                by_id.setdefault(t["id"], t)
            for i in ids:
                if i not in by_id and i in user.known:
                    by_id[i] = user.known[i]
            first = [by_id[i] for i in ids if i in by_id]
            seen = {t["id"] for t in first} | {tid}
            rest = []
            for t in queue:
                if t["id"] not in seen:
                    seen.add(t["id"])
                    rest.append(t)
            order = first + rest

        # 2. the new order, from that place (this starts it playing)
        try:
            user.client.play_list([current["uri"]] + [t.get("uri") for t in order], position_ms=position)
        except PlaybackError:
            if was_playing:
                self._try(user.client.resume)   # leave it playing as it was
            raise
        with user.lock:
            user.source.reordered(order)

        # 3. once the device is playing the new order, hold it still and check the time
        if self._wait_for(user.client, tid, lambda progress, on: on):
            self._try(user.client.pause)
            self._wait_for(user.client, tid, lambda progress, on: not on)
        close = lambda progress, on: abs(progress - position) <= HOLD_SLACK_MS
        for _ in range(3):
            now = self._wait_for(user.client, tid, lambda progress, on: True, tries=2)
            if not now or close(*now):
                break
            # it started over (or ran on before the pause): put it back, and see it there
            self._try(lambda: user.client.seek(position))
            if self._wait_for(user.client, tid, close, tries=8):
                break

        # 4. carry on, and make sure it carries on from there
        if was_playing:
            self._try(user.client.resume)
            now = self._wait_for(user.client, tid, lambda progress, on: on, tries=4)
            if now and now[0] < position - 1500:
                self._try(lambda: user.client.seek(position))

    @staticmethod
    def _wait_for(client: SpotifyClient, track_id, ok, tries: int = 12, every: float = 0.25):
        """Ask the device what it's playing until it's `track_id` (an id, or a
        test of the song) and ok(progress_ms, is_playing) holds. Returns
        (progress_ms, is_playing), or None if that never happened."""
        for _ in range(tries):
            time.sleep(every)
            try:
                now = client.get("/me/player/currently-playing", {"additional_types": "track,episode"}) or {}
            except SpotifyError:
                continue
            item = normalize_item(now.get("item"))
            if not item or not (track_id(item) if callable(track_id) else item["id"] == track_id):
                continue
            state = (int(now.get("progress_ms") or 0), bool(now.get("is_playing")))
            if ok(*state):
                return state
        return None

    @staticmethod
    def _try(command) -> bool:
        """A playback command that may fail without spoiling the reorder."""
        try:
            command()
            return True
        except PlaybackError:
            return False

    def play(self, user: SpotifyUser | None, uri: str, track_id: str, demo: bool) -> None:
        """Play a song now, then rebuild the map around the new queue once
        Spotify (or the demo) reports it playing. Raises PlaybackError."""
        if demo or not (user and user.client.authed):
            with self._lock:
                if not self.demo.play(track_id):
                    raise PlaybackError("demo", "That song isn't in the demo's playlist.")
                self._demo_regen = (track_id, time.time() + 8)
            return
        known = user.known.get(track_id) or {}
        contexts = [known.get("context"), known.get("album_uri")]
        then = list(user.upcoming)
        user.client.play(uri, contexts=contexts, then=then)
        with user.lock:
            user.source.forget()
            user.regen = (track_id, time.time() + PICK_WAIT)
        # Spotify can accept the command and still not start the song (a device
        # that's gone quiet): see that it started, and if not, play it again
        threading.Thread(target=self._see_it_plays, args=(user, uri, track_id, dict(known), then), daemon=True).start()

    def _see_it_plays(self, user: SpotifyUser, uri: str, track_id: str, known: dict, then: list) -> None:
        """(in the background) Wait for the song picked to show as playing; if
        the device never took it, play it once more, straight on a device."""
        key = _song_key(known) if known else None

        def picked(item: dict) -> bool:
            return (item["id"] == track_id or item.get("linked_from") == track_id or item.get("uri") == uri
                    or (key is not None and _song_key(item) == key))

        try:
            if self._wait_for(user.client, picked, lambda progress, on: on, tries=7, every=0.5):
                return
            device = user.client.device()
            if device is None:
                return
            user.client.play(uri, then=then, device_id=device)
            with user.lock:
                user.source.forget()
                user.regen = (track_id, time.time() + PICK_WAIT)
        except SpotifyError:
            pass   # the page shows what's playing either way

    def snapshot_apple(self, page: str, body: dict) -> dict:
        """The map for a page playing Apple Music, from what its player says
        (MusicKit runs in the page: the server can't see Apple Music itself).
        The page sends its history and library only when they've changed;
        with `resend` in the answer it should send them again."""
        page = _text(page, 64) or "page"
        clean = lambda items, n: [t for t in map(apple_track, (items or [])[:n] if isinstance(items, list) else []) if t]
        current = apple_track(body.get("current"))
        try:
            progress = max(0, int(body.get("progress_ms") or 0))
        except (TypeError, ValueError):
            progress = 0
        with self._lock:
            room = self._apple.pop(page, None) or AppleRoom()
            self._apple[page] = room
            while len(self._apple) > APPLE_ROOMS:
                self._apple.popitem(last=False)
            if isinstance(body.get("history"), list):
                room.history = clean(body["history"], 100)
            if isinstance(body.get("older"), list):
                room.older = clean(body["older"], APPLE_OLDER)
                for t in room.older:
                    t["source"] = "top"
            if room.older and room.filled_for is not room.planner:
                # the older songs came after the map was first drawn (the page
                # fetches them a moment later): fill its bare track with them
                room.planner.fill_again()
                room.filled_for = room.planner
            picked = _text(body.get("picked"), 80)
            if picked:
                room.regen = ("am:" + picked, time.time() + 8)
            raw = {
                "current": current,
                "progress_ms": progress,
                "is_playing": bool(body.get("is_playing")),
                "history": room.history or [],
                "queue": clean(body.get("queue"), 60),
                "older": room.older or [],
            }
            # a song was picked: once it's playing it keeps its own line
            room.regen = self._pin(room.planner, room.regen, current, room.library)
            out = self._build("apple", raw, _text(body.get("error"), 300) or None,
                              planner=room.planner, library=room.library)
        out["resend"] = room.history is None or room.older is None   # e.g. the server restarted
        return out

    def snapshot(self, user: SpotifyUser | None, force_demo: bool = False) -> dict:
        """The page's state: this browser's own Spotify if it's signed in (and
        didn't ask for the demo), else the demo."""
        error = None
        if user and user.client.authed and not force_demo:
            with user.lock:
                try:
                    raw = user.source.state()
                except SpotifyError as exc:
                    error = str(exc)
                    raw = None if not user.client.authed else \
                        {"current": None, "progress_ms": 0, "is_playing": False,
                         "history": [], "queue": [], "older": []}
                if raw is not None:
                    self._fresh(user)
                    user.regen = self._pin(user.planner, user.regen, raw.get("current"), user.known)
                    return self._build("spotify", raw, error, user.planner, user.library, user)
        with self._lock:
            raw = self.demo.state()
            self._demo_regen = self._pin(self.demo_planner, self._demo_regen, raw.get("current"), {})
            return self._build("demo", raw, error, self.demo_planner, self._demo_library)

    @staticmethod
    def _pin(planner: Planner, regen, current, known: dict):
        """A song was picked: once it's playing it stays on its own line, and
        the new queue is laid on from it. The map itself never changes.
        `known`: the songs by id, to see that another version of the song
        picked is what's playing (it then takes the picked song's line).
        Returns what's still waiting (None once it's done or too late)."""
        if not regen:
            return None
        playing = bool(current) and regen[0] in (current["id"], current.get("linked_from"))
        if current and not playing and regen[0] in known and _song_key(known[regen[0]]) == _song_key(current):
            playing = True
        if playing:
            planner.rename(regen[0], current["id"])   # (the same song under the id it plays by)
            planner.pin(current["id"])
            return None
        return None if time.time() > regen[1] else regen

    def _build(self, mode: str, raw: dict, error: str | None,
               planner: Planner, library: dict, user: SpotifyUser | None = None) -> dict:
        """The page's state from what's playing (`raw`). `user`: keep its
        songs for playing them through the server."""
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
        # the song count setting: your recent plays give way first (the queue,
        # up to 20, and the song playing always show)
        songs = settings()["songs"]
        keep_history = HISTORY_STATIONS if songs >= SONGS_ALL else \
            min(HISTORY_STATIONS, max(0, int(songs) - len(queue) - (1 if current else 0)))
        history = []
        for t in raw["history"]:
            if len(history) >= keep_history:
                break
            if fresh(t):
                history.append(t)

        # oldest -> newest, then now playing, then what's coming
        window = list(reversed(history)) + ([current] if current else []) + queue

        # older songs for the spare lines: plays from before the window, then
        # long-standing favourites, then every other song seen this session (so
        # a song stays on its line once it's there, and no line goes blank)
        for t in list(raw.get("older", [])) + list(raw["history"]) + window_all(current, raw):
            library.pop(t["id"], None)
            library[t["id"]] = t
        archive = []
        for t in list(raw["history"]) + list(raw.get("older", [])) + list(reversed(library.values())):
            if len(archive) >= ARCHIVE_MAX:
                break
            if fresh(t):
                archive.append(t)

        if user:
            user.known = {t["id"]: t for t in list(archive) + window}
            user.upcoming = [t.get("uri") for t in queue]
        queue_ids = [t["id"] for t in queue]
        # A song playing or queued that's already on the map under another id
        # (another version of it: the album's, a remaster) takes that line
        # over, so it's never on the map twice and its line doesn't change.
        ahead = ([current] if current else []) + queue
        if ahead:
            in_window = {t["id"] for t in window}
            there = planner.on_map()
            placed = set(there)
            by_key = {}
            for tid in there:
                if tid not in in_window and tid in library:
                    by_key.setdefault(_song_key(library[tid]), tid)
            for t in ahead:
                old = by_key.get(_song_key(t))
                if old and t["id"] not in placed and planner.rename(old, t["id"]):
                    placed.add(t["id"])
                    del by_key[_song_key(t)]
        layout = planner.update(window, archive, now_id=cur_id, queue_ids=queue_ids)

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
