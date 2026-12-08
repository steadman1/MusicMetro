"""Builds the metro map: a random network, with your listening run through it.

Model
-----
* The map is a **random metro network** made of clusters, one per artist
  (up to eight; after that a new artist joins the cluster of the artist whose
  name is alphabetically closest). Each cluster is a few short lines in the
  artist's colour, linked to a neighbouring cluster, and it appears when the
  artist first shows up in your listening.
* **Songs are edges.** Your recent plays, the song playing now and the queue
  are walked through the network as one trail: each song is a single edge in
  its artist's colour, from the station where the previous song ended to the
  next one, and carries the song's name. The walk keeps to the existing track
  where it can and lays new track (toward the artist's cluster) where it must.
* Edges no song is using are just track: the rest of the map.
* Where a song goes is kept while it stays in the window, so the map only
  changes where songs arrive or leave. Track laid for songs that have left is
  taken up again; the clusters stay while their artist is in the window.

MetroKit (vendored in ``metrokit/``) routes each edge and draws the stations.
``MusicRenderer`` runs the same steps as ``Renderer.draw_metro`` but returns the
geometry as data instead of writing an SVG file, so the browser can animate it.
"""
from __future__ import annotations

import hashlib
import os
import random
import sys
import time
from collections import deque
from dataclasses import dataclass, field
from itertools import permutations

_METROKIT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "metrokit")
if _METROKIT not in sys.path:
    sys.path.insert(0, _METROKIT)

# MetroKit's modules import each other by bare name (``from Edge import Edge``),
# so import them the same way to share one copy of every class.
import Renderer as _rmod  # noqa: E402
from MetroCoordinator import MetroCoordinator  # noqa: E402
from Point import Point  # noqa: E402
from Renderer import EPS, Renderer, _cross  # noqa: E402
from Vertex import Vertex, VertexType  # noqa: E402

GRID_W, GRID_H = 60, 36
CELL_SIZE = 192         # MetroKit draws one grid cell as CELL_SIZE / 2 px
MAGNETISM = 0.0         # edges are straight; nothing to pull toward
MAX_ARTIST_SLOTS = 8
MIN_GAP = 3             # Chebyshev distance between any two stations
EDGE_MIN, EDGE_PREF, EDGE_MAX = 3, 4, 5   # edge lengths in cells
EXPRESS_MAX = 12        # longest edge a song may lay to reach its artist's cluster
CLUSTER_GAP = 13        # preferred distance between cluster centres
MAX_DEGREE = 4          # most edges meeting at one station
MAX_DEGREE_STUCK = 6    # ... when the trail can't go on otherwise
MAX_DETOUR = 3          # bare edges the trail may ride to reach room for the next song
MAX_ORDERED_BUNDLE = 5  # lane-order search is factorial; bigger bundles keep their first order

# Line and station sizes from the design mockup, in px at 100% zoom: 28px bars
# that carry the song name, and stations 57px across with a 9px black ring.
_rmod.STROKE = 28.0
_rmod.STATION_R = 24.0
_rmod.STATION_STROKE_W = 9.0
_rmod.TURN_RADIUS = 60.0
_rmod.LANE_STEP = _rmod.STROKE * _rmod.OFFSET_STEP_FACTOR
_rmod.TURN_SLACK = _rmod.STATION_R - _rmod.STROKE / 2.0

DIRS8 = [(1, 0), (1, 1), (0, 1), (-1, 1), (-1, 0), (-1, -1), (0, -1), (1, -1)]


def _sign(v: float) -> int:
    return (v > 0) - (v < 0)


def _cheb(a: tuple, b: tuple) -> int:
    return max(abs(a[0] - b[0]), abs(a[1] - b[1]))


def _key(a: tuple, b: tuple) -> tuple:
    return (a, b) if a < b else (b, a)


def _dir(a: tuple, b: tuple) -> tuple:
    return (_sign(b[0] - a[0]), _sign(b[1] - a[1]))


def _turn(d1: tuple | None, d2: tuple) -> int:
    """Eighths of a turn between two headings (0 = straight on, 4 = straight back)."""
    if d1 is None:
        return 0
    k = abs(DIRS8.index(d1) - DIRS8.index(d2)) % 8
    return min(k, 8 - k)


def _rot(d: tuple, k: int) -> tuple:
    return DIRS8[(DIRS8.index(d) + k) % 8]


def _name_key(name: str) -> str:
    n = name.lower().strip()
    for prefix in ("the ", "a ", "an "):
        if n.startswith(prefix) and len(n) > len(prefix):
            n = n[len(prefix):]
    return "".join(ch for ch in n if ch.isalnum()) or "~"


def _name_value(name: str) -> float:
    """Position of a name in the alphabet, as a number (for nearest-name clustering)."""
    value, scale = 0.0, 1.0
    for ch in _name_key(name)[:4]:
        scale /= 37.0
        if ch.isdigit():
            idx = 1 + int(ch)
        elif "a" <= ch <= "z":
            idx = 11 + ord(ch) - ord("a")
        else:
            idx = 36
        value += idx * scale
    return value


@dataclass
class _Slot:
    index: int
    artists: list = field(default_factory=list)   # artist names, first = the slot's name


@dataclass
class _Edge:
    a: tuple
    b: tuple
    slot: int
    base: bool                 # part of the random map (kept) or laid for a song (taken up after)
    song: str | None = None    # track id riding this edge in the current window


class Planner:
    """The random map, and where each song in the window runs on it."""

    def __init__(self, seed: int | None = None) -> None:
        self.rng = random.Random(seed)
        self.slots: list = [None] * MAX_ARTIST_SLOTS
        self.artist_slot: dict = {}
        self.anchors: dict = {}      # slot -> cluster centre cell
        self.nodes: dict = {}        # cell -> set of edge keys
        self.edges: dict = {}        # key -> _Edge
        self.through: dict = {}      # cell an edge passes through -> keys
        self.crossings: dict = {}    # midpoint (doubled) of a diagonal step -> keys
        self.route: dict = {}        # track id -> (from cell, to cell)
        self.jumped: set = set()     # songs that had to start afresh, away from the song before
        self.past: dict = {}         # bare edge key -> track id of an older song shown on it
        self._signature = None
        self._layout = None

    # ---------- artist slots (colour, letter, cluster) ----------

    def _release(self, window_ids: set, window_artists: set) -> None:
        for tid in list(self.route):
            if tid not in window_ids:
                del self.route[tid]
        self.jumped &= window_ids
        for artist in list(self.artist_slot):
            if artist not in window_artists:
                self.slots[self.artist_slot.pop(artist)].artists.remove(artist)
        for i, slot in enumerate(self.slots):
            if slot is not None and not slot.artists:
                self.slots[i] = None
                self.anchors.pop(i, None)
                for key in [k for k, e in self.edges.items() if e.slot == i]:
                    self._remove_edge(key)

    def _assign_artist(self, artist: str) -> tuple[int, bool]:
        if artist in self.artist_slot:
            return self.artist_slot[artist], False
        free = [i for i, s in enumerate(self.slots) if s is None]
        if free:
            i = free[0]
            self.slots[i] = _Slot(i, [artist])
            new = True
        else:
            target = _name_value(artist)
            best = min((s for s in self.slots if s is not None),
                       key=lambda s: min(abs(_name_value(a) - target) for a in s.artists))
            best.artists.append(artist)
            i, new = best.index, False
        self.artist_slot[artist] = i
        return i, new

    # ---------- the graph ----------

    @staticmethod
    def _inside(c: tuple) -> bool:
        return 1 <= c[0] <= GRID_W - 2 and 1 <= c[1] <= GRID_H - 2

    @staticmethod
    def _path(a: tuple, b: tuple) -> tuple[list, list]:
        """Cells a straight edge passes through (not its ends), and the doubled
        midpoints of its diagonal steps (two diagonals crossing share one)."""
        d = _dir(a, b)
        cells, mids, cur = [], [], a
        for _ in range(_cheb(a, b)):
            nxt = (cur[0] + d[0], cur[1] + d[1])
            if d[0] and d[1]:
                mids.append((cur[0] + nxt[0], cur[1] + nxt[1]))
            cells.append(nxt)
            cur = nxt
        return cells[:-1], mids

    def _free_cell(self, c: tuple, besides: tuple | None = None) -> bool:
        """Room for a new station at c."""
        if not self._inside(c) or c in self.nodes or c in self.through:
            return False
        return all(_cheb(n, c) >= MIN_GAP for n in self.nodes if n != besides)

    def _can_edge(self, a: tuple, b: tuple, max_degree: int = MAX_DEGREE, cross: bool = False) -> bool:
        """Room for a straight edge a-b. With `cross`, it may cross other lines
        at an angle (no station there), but never run along one."""
        dx, dy = b[0] - a[0], b[1] - a[1]
        if not (dx == 0 or dy == 0 or abs(dx) == abs(dy)):
            return False
        if _cheb(a, b) < EDGE_MIN or not self._inside(b) or _key(a, b) in self.edges:
            return False
        if len(self.nodes.get(a, ())) >= max_degree or len(self.nodes.get(b, ())) >= max_degree:
            return False
        cells, mids = self._path(a, b)
        d = _dir(a, b)
        for c in cells:
            if c in self.nodes:
                return False
            for k in self.through.get(c, ()):
                e = self.edges[k]
                if not cross or _dir(e.a, e.b) in (d, (-d[0], -d[1])):
                    return False
        if not cross and any(m in self.crossings for m in mids):
            return False
        return b in self.nodes or self._free_cell(b, besides=a)

    def _add_edge(self, a: tuple, b: tuple, slot: int, base: bool) -> tuple:
        key = _key(a, b)
        self.edges[key] = _Edge(a, b, slot, base)
        for n in (a, b):
            self.nodes.setdefault(n, set()).add(key)
        cells, mids = self._path(a, b)
        for c in cells:
            self.through.setdefault(c, set()).add(key)
        for m in mids:
            self.crossings.setdefault(m, set()).add(key)
        return key

    def _remove_edge(self, key: tuple) -> None:
        e = self.edges.pop(key)
        cells, mids = self._path(e.a, e.b)
        for table, places in ((self.through, cells), (self.crossings, mids)):
            for c in places:
                keys = table.get(c)
                if keys is not None:
                    keys.discard(key)
                    if not keys:
                        del table[c]
        for n in (e.a, e.b):
            keys = self.nodes.get(n)
            if keys is not None:
                keys.discard(key)
                if not keys:
                    del self.nodes[n]

    def _slot_nodes(self, slot: int) -> list:
        return [n for n, keys in self.nodes.items() if any(self.edges[k].slot == slot for k in keys)]

    def _open_edges(self, node: tuple, slot: int) -> list:
        """Edges of `slot` at `node` that no song is using."""
        return [k for k in self.nodes.get(node, ()) if self.edges[k].slot == slot and self.edges[k].song is None]

    # ---------- the random map ----------

    def _pick_anchor(self, near: tuple | None) -> tuple | None:
        rng = self.rng
        for clearance in (6, 5, 4, MIN_GAP):
            best = None
            for _ in range(400):
                c = (rng.randint(5, GRID_W - 6), rng.randint(4, GRID_H - 5))
                if not self._free_cell(c):
                    continue
                clear = min((_cheb(c, n) for n in self.nodes), default=99)
                if clear < clearance:
                    continue
                sep = min((_cheb(c, a) for a in self.anchors.values()), default=99)
                score = max(0, CLUSTER_GAP - sep) * 2.0 - min(clear, 8) * 0.3
                if near is not None:
                    score += abs(_cheb(c, near) - CLUSTER_GAP) * 0.8
                else:
                    score += 0.15 * (abs(c[0] - GRID_W / 2) + abs(c[1] - GRID_H / 2))
                score += rng.random() * 1.5
                if best is None or score < best[0]:
                    best = (score, c)
            if best:
                return best[1]
        return None

    def _walk(self, start: tuple, heading: tuple, count: int, slot: int) -> None:
        """Lay up to `count` edges of a line from `start`, wandering a little."""
        rng, cur, d = self.rng, start, heading
        for _ in range(count):
            options = [(d, EDGE_PREF), (d, EDGE_MAX), (d, EDGE_MIN), (_rot(d, 1), EDGE_PREF), (_rot(d, -1), EDGE_PREF),
                       (_rot(d, 1), EDGE_MAX), (_rot(d, -1), EDGE_MAX)]
            options.sort(key=lambda o: rng.random() * (1.0 if o[0] == d else 2.4) * (1.6 if o[1] == EDGE_MIN else 1.0))
            for nd, length in options:
                t = (cur[0] + nd[0] * length, cur[1] + nd[1] * length)
                if self._can_edge(cur, t):
                    joined = t in self.nodes
                    self._add_edge(cur, t, slot, base=True)
                    cur, d = t, nd
                    break
            else:
                return
            if joined:
                return

    def _grow_cluster(self, slot: int, near: tuple | None) -> None:
        anchor = self._pick_anchor(near)
        if anchor is None:
            return
        self.anchors[slot] = anchor
        rng = self.rng
        d0 = rng.choice(DIRS8)
        self._walk(anchor, d0, rng.randint(2, 3), slot)
        if anchor in self.nodes:
            self._walk(anchor, _rot(d0, 4), rng.randint(1, 2), slot)
        for _ in range(rng.choice((0, 1, 1))):
            members = self._slot_nodes(slot)
            if not members:
                break
            start = rng.choice(members)
            used = [_dir(start, self.edges[k].b if self.edges[k].a == start else self.edges[k].a)
                    for k in self.nodes[start]]
            options = [d for d in DIRS8 if all(_turn(u, d) >= 2 for u in used)]
            if options:
                self._walk(start, rng.choice(options), rng.randint(2, 3), slot)
        self._link(slot)

    def _link(self, slot: int) -> None:
        """Join a new cluster to the nearest other part of the map with one straight edge."""
        mine = set(self._slot_nodes(slot))
        others = [n for n in self.nodes if n not in mine]
        best = None
        for a in mine:
            for b in others:
                d = _cheb(a, b)
                if d > EXPRESS_MAX or not self._can_edge(a, b):
                    continue
                score = d + self.rng.random()
                if best is None or score < best[0]:
                    best = (score, a, b)
        if best:
            self._add_edge(best[1], best[2], slot, base=True)

    # ---------- running the songs through it ----------

    def _home(self, slot: int) -> list:
        return self._slot_nodes(slot) or ([self.anchors[slot]] if slot in self.anchors else [])

    def _start_node(self, slot: int) -> tuple | None:
        ends = [n for n in self._slot_nodes(slot) if self._open_edges(n, slot)]
        if ends:
            # prefer the end of a line, so the trail runs along it
            ends.sort(key=lambda n: (len(self.nodes[n]), n))
            return ends[0]
        for c in [self.anchors.get(slot)] + [(x, y) for x in range(2, GRID_W - 2) for y in range(2, GRID_H - 2)]:
            if c is not None and self._free_cell(c):
                return c
        return None

    def _route_song(self, slot: int, v: tuple | None, heading: tuple | None, visited: set,
                    stuck: bool = False):
        """The edge for the next song: (from, to, existing key or None)."""
        rng = self.rng
        if v is None:
            v = self._start_node(slot)
            if v is None:
                return None
        home = self._home(slot)

        def home_dist(c):
            return min((_cheb(c, h) for h in home), default=0)

        far = home_dist(v)
        cands = []
        # track already on the map
        for key in self._open_edges(v, slot):
            e = self.edges[key]
            w = e.b if e.a == v else e.a
            d = _dir(v, w)
            score = -1.5 + 0.4 * _turn(heading, d)
            score += 8.0 if _turn(heading, d) == 4 else 0.0
            score += 0.4 * max(0, home_dist(w) - EDGE_PREF)
            score += 0.8 if not [k for k in self._open_edges(w, slot) if k != key] else 0.0
            score += 2.0 if w in visited else 0.0
            score += rng.random() * 0.5
            cands.append((score, w, key))
        # new track
        reach = EXPRESS_MAX if far > EDGE_MAX or stuck else EDGE_MAX
        max_degree = MAX_DEGREE_STUCK if stuck else MAX_DEGREE
        for d in DIRS8:
            turn = _turn(heading, d)
            for length in range(EDGE_MIN, reach + 1):
                t = (v[0] + d[0] * length, v[1] + d[1] * length)
                if not self._inside(t):
                    break
                if not self._can_edge(v, t, max_degree, cross=stuck):
                    continue
                score = 0.35 * turn + (8.0 if turn == 4 else 0.0) + (1.5 if turn == 3 else 0.0)
                if far > EDGE_MAX:
                    score += 1.0 * home_dist(t) + 0.1 * abs(length - EDGE_PREF)
                else:
                    score += 0.4 * max(0, home_dist(t) - EDGE_PREF) + 0.4 * abs(length - EDGE_PREF)
                if t in self.nodes:
                    score += -1.0 if self._open_edges(t, slot) else 0.5
                    score += 2.0 if t in visited else 0.0
                score += 0.4 * sum(1 for n in self.nodes if n != t and _cheb(n, t) <= MIN_GAP)
                margin = min(t[0], t[1], GRID_W - 1 - t[0], GRID_H - 1 - t[1])
                score += max(0, 3 - margin) * 1.0
                score += rng.random() * 0.5
                cands.append((score, t, None))
        if not cands:
            return None
        # look one song ahead: don't stop where the next song can't leave from
        cands.sort(key=lambda c: c[0])
        best = None
        for score, t, key in cands[:6]:
            exits = self._exits(t, v)
            score += 25.0 if exits == 0 else 3.0 if exits == 1 else 0.0
            if best is None or score < best[0]:
                best = (score, t, key)
        return v, best[1], best[2]

    def _exits(self, t: tuple, came_from: tuple) -> int:
        """Ways on from t (bare edges, or room for new track), not counting the way back."""
        back = _dir(t, came_from)
        n = sum(1 for k in self.nodes.get(t, ())
                if self.edges[k].song is None and _key(t, came_from) != k)
        if len(self.nodes.get(t, ())) + 1 >= MAX_DEGREE:
            return n
        for d in DIRS8:
            if d == back:
                continue
            if any(self._can_edge(t, (t[0] + d[0] * k, t[1] + d[1] * k)) for k in range(EDGE_MIN, EDGE_MAX + 1)):
                n += 1
        return n

    def _bare_paths(self, v: tuple, bridges: set, claimable: frozenset = frozenset()):
        """Stations reachable from v along up to MAX_DETOUR edges no song is
        using (or used by a song in `claimable`), nearest first, each with the
        edges on the way."""
        queue, seen = deque([(v, [])]), {v}
        while queue:
            n, path = queue.popleft()
            if len(path) >= MAX_DETOUR:
                continue
            for k in self.nodes.get(n, ()):
                e = self.edges[k]
                if (e.song is not None and e.song not in claimable) or k in bridges:
                    continue
                w = e.b if e.a == n else e.a
                if w in seen:
                    continue
                seen.add(w)
                yield w, path + [k], _dir(n, w)
                queue.append((w, path + [k]))

    # ---------- public ----------

    def update(self, window: list, archive: list = ()) -> dict:
        """window: tracks oldest -> newest (history, now playing, queue).
        archive: older songs, shown on the edges no song in the window uses.
        Returns the map layout (rebuilt only when something on it changed)."""
        window_ids = {t["id"] for t in window}
        self._release(window_ids, {t["artist"] for t in window})

        counts: dict = {}
        for t in window:
            counts[t["artist"]] = counts.get(t["artist"], 0) + 1
        new_slots = set()
        for artist in sorted(counts, key=lambda a: (-counts[a], _name_key(a))):
            slot, new = self._assign_artist(artist)
            if new:
                new_slots.add(slot)
        slot_of = {t["id"]: self.artist_slot[t["artist"]] for t in window}

        # new clusters, in the order their artists turn up, each near the one before
        prev_slot = None
        for t in window:
            s = slot_of[t["id"]]
            if s in new_slots:
                near = self.anchors.get(prev_slot) if prev_slot is not None else None
                if near is None and self.anchors:
                    near = next(iter(self.anchors.values()))
                self._grow_cluster(s, near)
                new_slots.discard(s)
            prev_slot = s

        # keep each song's edge where it can stay
        for e in self.edges.values():
            e.song = None
        for tid, (a, b) in list(self.route.items()):
            e = self.edges.get(_key(a, b))
            if e is None or e.slot != slot_of[tid]:
                del self.route[tid]
            else:
                e.song = tid

        v = heading = None
        visited, bridges = set(), set()
        ids = [t["id"] for t in window]
        for i, t in enumerate(window):
            tid, s = t["id"], slot_of[t["id"]]
            if tid in self.route:
                a, b = self.route[tid]
                ok = v is None or a == v or tid in self.jumped
                if not ok:
                    # the trail reached this song along bare track (a detour, or a
                    # song that dropped out from between two others): that track
                    # stays, so the rest needn't move. A song further on that
                    # used to sit in between (it's playing again) gives up its
                    # edge and is routed afresh when the walk gets to it.
                    for w, path, _ in self._bare_paths(v, bridges, frozenset(ids[i + 1:])):
                        if w == a:
                            for k in path:
                                gone = self.edges[k].song
                                if gone is not None:
                                    self.edges[k].song = None
                                    self.route.pop(gone, None)
                                    self.jumped.discard(gone)
                            bridges.update(path)
                            ok = True
                            break
                if ok:
                    visited.update((a, b))
                    v, heading = b, _dir(a, b)
                    continue
                self.edges[_key(a, b)].song = None
                del self.route[tid]
            found = self._route_song(s, v, heading, visited)
            if found is None and v is not None:
                # boxed in: squeeze in more track here, or ride bare track to
                # somewhere with room
                found = self._route_song(s, v, heading, visited, stuck=True)
                for stuck in (False, True):
                    if found is not None:
                        break
                    for w, path, d in self._bare_paths(v, bridges):
                        found = self._route_song(s, w, d, visited, stuck)
                        if found is not None:
                            bridges.update(path)
                            break
            self.jumped.discard(tid)
            if found is None:
                found = self._route_song(s, None, None, visited)   # start afresh
                if found is not None and v is not None:
                    self.jumped.add(tid)
            if found is None:
                continue
            a, b, key = found
            if key is None:
                key = self._add_edge(a, b, s, base=False)
            self.edges[key].song = tid
            self.route[tid] = (a, b)
            visited.update((a, b))
            v, heading = b, _dir(a, b)

        # take up track laid for songs that have gone
        for key in [k for k, e in self.edges.items() if not e.base and e.song is None and k not in bridges]:
            self._remove_edge(key)

        self._assign_past(archive)

        order = [t["id"] for t in window if t["id"] in self.route]
        signature = (
            tuple(sorted((k, e.slot, e.song, self.past.get(k)) for k, e in self.edges.items())),
            tuple((tid, self.route[tid], slot_of[tid]) for tid in order),
        )
        if signature != self._signature or self._layout is None:
            self._signature = signature
            self._layout = self._build_layout(order, slot_of)
        return self._layout

    def _assign_past(self, archive) -> None:
        """Give each bare edge an older song, at random (the edge's own artist
        first when there is one), and keep it there while it can stay."""
        pool = {t["id"]: t for t in archive}
        used = set()
        for key, tid in list(self.past.items()):
            e = self.edges.get(key)
            if e is None or e.song is not None or tid not in pool or tid in used:
                del self.past[key]
            else:
                used.add(tid)
        for key in sorted(self.edges):
            e = self.edges[key]
            if e.song is not None or key in self.past:
                continue
            avail = [tid for tid in pool if tid not in used]
            if not avail:
                break
            slot = self.slots[e.slot]
            own = [tid for tid in avail if slot is not None and pool[tid]["artist"] in slot.artists]
            tid = self.rng.choice(own or avail)
            self.past[key] = tid
            used.add(tid)

    def _build_layout(self, order: list, slot_of: dict) -> dict:
        started = time.perf_counter()
        keys = sorted(self.edges)
        vertex = {n: Vertex(VertexType.STATION, Point(*n), edges=[]) for n in self.nodes}
        lines = []
        if keys:
            coordinator = _MusicCoordinator([[vertex[k[0]], vertex[k[1]]] for k in keys], (GRID_W, GRID_H))
            coordinator.populate_lines(MAGNETISM)
            lines = coordinator.lines
        geometry = MusicRenderer((GRID_W, GRID_H), CELL_SIZE).layout(lines)
        center = {tuple(st["key"]): st["center"] for st in geometry["stations"]}

        letter = {i: (_name_key(s.artists[0])[:1] or "?").upper()
                  for i, s in enumerate(self.slots) if s is not None}
        songs, seen = {}, {}
        for tid in order:
            s = slot_of[tid]
            seen[s] = seen.get(s, 0) + 1
            songs[tid] = {"code": f"{letter[s]}{seen[s]}", "slot": s}

        out_lines = []
        for i, key in enumerate(keys):
            e = self.edges[key]
            geo = dict(geometry["lines"][i])
            fr, to = self.route[e.song] if e.song else (e.a, e.b)
            p_from, p_to = center.get(fr), center.get(to)
            # draw every edge from its song's first station to its last
            if geo["start"] and p_from and p_to:
                d_from = (geo["start"][0] - p_from[0]) ** 2 + (geo["start"][1] - p_from[1]) ** 2
                d_to = (geo["start"][0] - p_to[0]) ** 2 + (geo["start"][1] - p_to[1]) ** 2
                if d_to < d_from:
                    geo["d"], geo["d_rev"] = geo["d_rev"], geo["d"]
                    geo["start"], geo["end"] = geo["end"], geo["start"]
            past = None if e.song else self.past.get(key)
            out_lines.append({"id": i, "slot": e.slot, "track": e.song or past, "past": past is not None,
                              "from": p_from, "to": p_to, **geo})
            if e.song:
                songs[e.song]["line"] = i
            elif past:
                songs[past] = {"code": letter.get(e.slot, "?"), "slot": e.slot, "line": i}

        stations = [{k: st[k] for k in ("key", "tag", "attrs", "center")} for st in geometry["stations"]]
        return {
            "version": hashlib.sha1(repr(self._signature).encode()).hexdigest()[:12],
            "grid": [GRID_W, GRID_H],
            "width": geometry["width"],
            "height": geometry["height"],
            "cell": CELL_SIZE / 2,
            "padding": 10,
            "stroke": _rmod.STROKE,
            "stationRadius": _rmod.STATION_R,
            "stationStroke": _rmod.STATION_STROKE_W,
            "artists": {i: s.artists for i, s in enumerate(self.slots) if s is not None},
            "lines": out_lines,
            "stations": stations,
            "songs": songs,
            "buildMs": round((time.perf_counter() - started) * 1000),
        }


class _MusicCoordinator(MetroCoordinator):
    """MetroCoordinator with k-means clustering swapped for given lines (here,
    one two-station line per edge of the map)."""

    def __init__(self, groups: list, grid: tuple) -> None:
        stations = []
        for g in groups:
            for v in g:
                if v not in stations:
                    stations.append(v)
        super().__init__(stations, GRID_SIZE=grid, LINE_COUNT=len(groups))
        self._groups = groups

    def _get_clusters(self, vertices, cluster_count, iterations=10):
        return [list(g) for g in self._groups]

    def _connect_subgraphs(self, magnetism):
        """The map is joined up by the planner (or deliberately not): add no lines."""
        return


class MusicRenderer(Renderer):
    """Renderer.draw_metro, returning path data and station outlines instead of an SVG file."""

    def __init__(self, GRID_SIZE, CELL_SIZE) -> None:  # noqa: N803 (MetroKit's names)
        # skip Renderer.__init__: it creates an svgs/ folder for output files
        self.GRID_SIZE = GRID_SIZE
        self.CELL_SIZE = CELL_SIZE
        self.PADDING = 10
        self.cell_px = CELL_SIZE / 2.0

    def _conflicts(self, runs, station_groups):
        """Only lines that share track need separate lanes. MetroKit also
        separates lines that merely meet at a station they both serve; here
        every song's line meets the next one's at a station, and those should
        join head to tail as one route through a round station."""
        return super()._conflicts(runs, {})

    def _order_lanes(self, runs, comps, conflicts) -> None:
        """Renderer._order_lanes, but bundles of more than MAX_ORDERED_BUNDLE
        lines skip the (factorial) permutation search."""
        orders = []
        for comp in comps:
            order = tuple(sorted({r.line for r in comp}))
            orders.append(order)
            self._assign_lanes(comp, order, conflicts)

        def touched(ci):
            ids = {ci}
            for r in comps[ci]:
                for nb in (r.prev, r.next):
                    if nb is not None:
                        ids.add(nb.comp)
            return sorted(ids)

        neighbours = [touched(ci) for ci in range(len(comps))]

        def local_cost(ci):
            lanes = sum(max(r.lane for r in comps[k]) for k in neighbours[ci])
            return (sum(self._crossings(comps[k]) for k in neighbours[ci]), lanes)

        for _ in range(_rmod.MAX_ORDER_SWEEPS):
            changed = False
            for ci, comp in enumerate(comps):
                if not 2 <= len(orders[ci]) <= MAX_ORDERED_BUNDLE:
                    continue
                best_order, best_cost = orders[ci], local_cost(ci)
                for order in permutations(orders[ci]):
                    if order == best_order:
                        continue
                    self._assign_lanes(comp, order, conflicts)
                    cost = local_cost(ci)
                    if cost < best_cost:
                        best_order, best_cost = order, cost
                if best_order != orders[ci]:
                    orders[ci] = best_order
                    changed = True
                self._assign_lanes(comp, best_order, conflicts)
            if not changed:
                break

    def _station_outline(self, shape: dict) -> dict:
        r = shape["r"]
        e1, e2 = shape["e1"], shape["e2"]
        a0, a1, b0, b1 = shape["a0"], shape["a1"], shape["b0"], shape["b1"]

        def pt(a, b):
            return (a * e1[0] + b * e2[0], a * e1[1] + b * e2[1])

        cx, cy = pt((a0 + a1) / 2, (b0 + b1) / 2)
        centre = [round(cx, 2), round(cy, 2)]
        if a1 - a0 <= EPS and b1 - b0 <= EPS:
            return {"tag": "circle", "attrs": {"cx": round(cx, 3), "cy": round(cy, 3), "r": r}, "center": centre}
        if e1 in ((1.0, 0.0), (0.0, 1.0)):
            x0, x1, y0, y1 = (a0, a1, b0, b1) if e1 == (1.0, 0.0) else (b0, b1, a0, a1)
            return {"tag": "rect", "attrs": {
                "x": round(x0 - r, 3), "y": round(y0 - r, 3),
                "width": round(x1 - x0 + 2 * r, 3), "height": round(y1 - y0 + 2 * r, 3),
                "rx": r, "ry": r}, "center": centre}
        sweep = 1 if _cross(e1, e2) > 0 else 0
        corners = [
            (pt(a1, b0 - r), pt(a1 + r, b0)),
            (pt(a1 + r, b1), pt(a1, b1 + r)),
            (pt(a0, b1 + r), pt(a0 - r, b1)),
            (pt(a0 - r, b0), pt(a0, b0 - r)),
        ]
        start = pt(a0, b0 - r)
        parts = [f"M {start[0]:.3f},{start[1]:.3f}"]
        for side_end, arc_end in corners:
            parts.append(f"L {side_end[0]:.3f},{side_end[1]:.3f}")
            parts.append(f"A {r:.3f},{r:.3f} 0 0 {sweep} {arc_end[0]:.3f},{arc_end[1]:.3f}")
        parts.append("Z")
        return {"tag": "path", "attrs": {"d": " ".join(parts)}, "center": centre}

    def layout(self, lines: list) -> dict:
        """Same steps as Renderer.draw_metro. Returns {"lines": [{"d", "d_rev",
        "start", "end"}], "stations": [...]}; d_rev is the same route drawn the
        other way, so a label can always read left to right."""
        width = self.GRID_SIZE[0] * self.cell_px + 2 * self.PADDING
        height = self.GRID_SIZE[1] * self.cell_px + 2 * self.PADDING
        station_groups = self._station_groups(lines)

        line_verts, line_runs, line_leg_run, all_runs = [], [], [], []
        for i, line in enumerate(lines):
            own = {(v.location.x, v.location.y) for v in line.stations}
            verts = self._line_vertices(line, own)
            runs, leg_run = self._build_runs(verts, i) if len(verts) >= 2 else ([], [])
            line_verts.append(verts)
            line_runs.append(runs)
            line_leg_run.append(leg_run)
            all_runs.extend(runs)

        conflicts = self._conflicts(all_runs, station_groups)
        comps = self._components(all_runs, conflicts)
        self._order_lanes(all_runs, comps, conflicts)

        line_px = []
        for i, verts in enumerate(line_verts):
            runs, leg_run = line_runs[i], line_leg_run[i]
            pxs = []
            for k, p in enumerate(verts):
                here = []
                if k > 0:
                    here.append(runs[leg_run[k - 1]])
                if k < len(leg_run):
                    here.append(runs[leg_run[k]])
                pxs.append(self._vertex_px(p, here))
            line_px.append(pxs)

        at_station: dict = {}
        station_vertex: dict = {}
        for i, verts in enumerate(line_verts):
            runs, leg_run = line_runs[i], line_leg_run[i]
            members = {(v.location.x, v.location.y) for v in lines[i].stations}
            for k, p in enumerate(verts):
                if p in members and i not in at_station.setdefault(p, {}):
                    here = []
                    if k > 0:
                        here.append(runs[leg_run[k - 1]])
                    if k < len(leg_run):
                        here.append(runs[leg_run[k]])
                    at_station[p][i] = (line_px[i][k], here)
                    station_vertex[(p, i)] = k
        shapes = {key: self._station_shape(key, members, at_station.get(key, {}))
                  for key, members in station_groups.items()}

        moved: dict = {}
        for key, shape in shapes.items():
            for li, pts in shape.get("moves", {}).items():
                moved[(li, station_vertex[(key, li)])] = pts

        out_lines = []
        for i, verts in enumerate(line_verts):
            if len(verts) < 2:
                out_lines.append({"d": "", "d_rev": "", "start": None, "end": None})
                continue
            runs, leg_run = line_runs[i], line_leg_run[i]
            own = {(v.location.x, v.location.y) for v in lines[i].stations}
            n = len(verts)
            pxs, dirs, corner = [], [], []
            for k in range(n):
                pts = moved.get((i, k), [line_px[i][k]])
                if k > 0:
                    dirs.append(runs[leg_run[k - 1]].dir)
                for j, q in enumerate(pts):
                    if j > 0:
                        dirs.append((0, 0))
                    pxs.append(q)
                    if len(pts) > 1 or k in (0, n - 1) or verts[k] in own:
                        corner.append(0.0)
                    else:
                        corner.append(self._turn_radius(runs[leg_run[k - 1]], runs[leg_run[k]]))
            turns = corner[1:-1]
            out_lines.append({
                "d": self._line_path(pxs, dirs, turns),
                "d_rev": self._line_path(pxs[::-1], [(-a, -b) for a, b in dirs[::-1]], turns[::-1]),
                "start": [round(pxs[0][0], 2), round(pxs[0][1], 2)],
                "end": [round(pxs[-1][0], 2), round(pxs[-1][1], 2)],
            })

        stations = []
        for key, members in station_groups.items():
            outline = self._station_outline(shapes[key])
            stations.append({"key": (int(key[0]), int(key[1])), "lines": list(members), **outline})
        return {"lines": out_lines, "stations": stations, "width": width, "height": height}
