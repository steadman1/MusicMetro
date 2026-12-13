"""A made-up listening session, used before you connect Spotify.

Every artist, song and album here is invented. Songs are shortened to about a
minute so the map visibly changes while you watch.
"""
from __future__ import annotations

import random
import time

_CATALOG = {
    "Velvet Junction": ("Night Service", ["Last Train Home", "Platform Nine", "Mind the Gap",
                                          "Overground", "Signal Failure", "Terminus"]),
    "Neon Tram": ("Electric Avenue Loop", ["Pantograph", "Tram Lights", "Third Rail Romance",
                                           "Depot at Dawn"]),
    "Mira Okafor": ("Transfer Season", ["Change Here", "Express Only", "Skip-Stop",
                                        "Rush Hour Heart", "Northbound"]),
    "The Switchbacks": ("Grade Separation", ["Viaduct", "Cut and Cover", "Tunnel Vision"]),
    "Lumen Park": ("Interchange", ["Escalator Song", "Turnstile", "Ticket Hall"]),
    "Casey Rowe": ("Off-Peak", ["Quiet Carriage", "Off-Peak", "Window Seat", "Sunday Service"]),
    "Ana Lux": ("Circle Line", ["Loop", "Round Trip", "Orbit"]),
    "Brakeman": ("Air Horn", ["Level Crossing", "Freight"]),
    "Arlo & The Signals": ("Green Light", ["Proceed", "Caution", "Danger Ahead"]),
    "Kiyo": ("Shinkansen", ["Bullet", "Nozomi"]),
    "Dot Matrix": ("Departure Board", ["Delayed", "On Time", "Cancelled", "Platform Change"]),
}

# older records: never in the demo's current rotation, they turn up on the
# map's bare track as songs from a while ago
_OLDER = {
    "Velvet Junction": ("Early Morning Stock", ["Shunting Yard", "Coal Tender", "Branch Line",
                                                "Request Stop", "Milk Train"]),
    "Neon Tram": ("Overhead Wires", ["Catenary", "Trolley Pole", "Spark Gap", "Tram Shed"]),
    "Mira Okafor": ("Season Ticket", ["Annual Pass", "Peak Fare", "Railcard", "Single Journey"]),
    "The Switchbacks": ("Gradients", ["Ruling Grade", "Zig Zag", "Summit Tunnel"]),
    "Lumen Park": ("Concourse", ["Clock Tower", "Lost Property", "Waiting Room"]),
    "Casey Rowe": ("Slow Train", ["Halt", "Branch Closure", "Last Excursion", "Sleeper"]),
    "Ana Lux": ("Ring Road", ["Beltway", "Ring Main", "Inner Circle"]),
    "Brakeman": ("Heavy Haul", ["Ballast", "Sleepers", "Hump Yard"]),
    "Arlo & The Signals": ("Semaphore", ["Home Signal", "Distant", "Token"]),
    "Kiyo": ("Local", ["Kodama", "Hikari", "Commuter Rapid"]),
    "Dot Matrix": ("Timetable", ["Connections", "Replacement Bus", "First Departure", "Last Call"]),
    "Halden Rhee": ("Night Freight", ["Container", "Gantry", "Reefer"]),
    "Ottoline": ("Funicular", ["Counterweight", "Passing Loop", "Upper Station"]),
    "Pell Street": ("Monorail", ["Beam", "Straddle", "Futureland"]),
}

# favourites come up more often, so some lines get long
_WEIGHTS = {"Velvet Junction": 6, "Mira Okafor": 5, "Neon Tram": 4, "Casey Rowe": 3,
            "Dot Matrix": 3, "The Switchbacks": 2, "Lumen Park": 2, "Ana Lux": 2,
            "Brakeman": 1, "Arlo & The Signals": 1, "Kiyo": 1}

_TRACKS = []
for _artist, (_album, _songs) in _CATALOG.items():
    for _n, _song in enumerate(_songs):
        _TRACKS.append({
            "id": f"demo-{_artist}-{_n}".replace(" ", "_"),
            "name": _song,
            "artists": [_artist],
            "artist": _artist,
            "album": _album,
            "image": None,
            "duration_ms": 45_000 + (sum(map(ord, _song)) % 5) * 7_000,
            "uri": None,
            "kind": "track",
        })

OLDER_TRACKS = []
for _artist, (_album, _songs) in _OLDER.items():
    for _n, _song in enumerate(_songs):
        OLDER_TRACKS.append({
            "id": f"demo-old-{_artist}-{_n}".replace(" ", "_"),
            "name": _song,
            "artists": [_artist],
            "artist": _artist,
            "album": _album,
            "image": None,
            "duration_ms": 180_000 + (sum(map(ord, _song)) % 7) * 11_000,
            "uri": None,
            "kind": "track",
            "source": "older",
        })


def _sequence_item(i: int) -> dict:
    rng = random.Random(1234 + i)
    artists = list(_WEIGHTS)
    artist = rng.choices(artists, weights=[_WEIGHTS[a] for a in artists])[0]
    choices = [t for t in _TRACKS if t["artist"] == artist]
    return dict(choices[rng.randrange(len(choices))])


class DemoSession:
    """Plays an endless invented playlist against the wall clock."""

    def __init__(self) -> None:
        self.started = time.time() - 60 * 30  # pretend we've been listening a while
        # durations are fixed per track, so precompute positions lazily
        self._starts = [0.0]
        self._over: dict = {}   # playlist position -> song put there by reordering the queue

    def _item(self, j: int) -> dict:
        return dict(self._over[j]) if j in self._over else _sequence_item(j)

    def _index_at(self, elapsed_ms: float) -> int:
        i = 0
        while True:
            if i + 1 >= len(self._starts):
                self._starts.append(self._starts[i] + self._item(i)["duration_ms"])
            if self._starts[i + 1] > elapsed_ms:
                return i
            i += 1

    def seek(self, position_ms: float) -> None:
        """Jump to a point in the current invented song."""
        elapsed = (time.time() - self.started) * 1000
        i = self._index_at(elapsed)
        length = self._starts[i + 1] - self._starts[i]
        target = self._starts[i] + max(0.0, min(length - 500, position_ms))
        self.started = time.time() - target / 1000.0

    def play(self, track_id: str) -> bool:
        """Play this song now, as the next song of the invented playlist (the
        rest of the playlist follows as it was). Any of the demo's songs can
        be played: its playlist's and the older ones on the spare track.
        False if it isn't one of the demo's songs."""
        track = next((t for t in _TRACKS + OLDER_TRACKS if t["id"] == track_id), None)
        if track is None:
            return False
        elapsed = (time.time() - self.started) * 1000
        i = self._index_at(elapsed)
        if self._item(i)["id"] == track_id:
            return True   # it's playing already
        track = {k: v for k, v in track.items() if k != "source"}
        self._over[i + 1] = track
        del self._starts[i + 2:]   # the songs after it start at new times now
        self.started = time.time() - self._starts[i + 1] / 1000.0
        return True

    def reorder(self, ids: list) -> bool:
        """Put the coming songs in a new order: the queue's songs in `ids`
        swap places in the playlist (each where the queue first has one).
        False if they aren't all coming up."""
        elapsed = (time.time() - self.started) * 1000
        i = self._index_at(elapsed)
        spots = {}
        for j in range(i + 1, i + 61):
            spots.setdefault(self._item(j)["id"], j)
        if not ids or any(t not in spots for t in ids):
            return False
        places = sorted(spots[t] for t in ids)
        songs = {t: self._item(spots[t]) for t in ids}
        for j, t in zip(places, ids):
            self._over[j] = songs[t]
        del self._starts[i + 2:]   # the songs after this one start at new times now
        return True

    def state(self) -> dict:
        now = time.time()
        elapsed = (now - self.started) * 1000
        i = self._index_at(elapsed)
        current = self._item(i)
        progress = int(elapsed - self._starts[i])

        history = []
        for j in range(i - 1, max(-1, i - 60), -1):
            item = self._item(j)
            item["played_at"] = self.started + self._starts[j + 1] / 1000.0
            history.append(item)
        queue = [self._item(j) for j in range(i + 1, i + 61)]   # enough for 20 different songs
        return {
            "current": current,
            "progress_ms": progress,
            "is_playing": True,
            "history": history,   # newest first
            "queue": queue,
            "older": [dict(t) for t in OLDER_TRACKS],
        }
