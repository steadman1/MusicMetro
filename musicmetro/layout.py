"""Turns a window of listening history into a MetroKit map.

Model
-----
* Every song in the window (recent plays, then the song playing now, then the
  queue) is a **station**.
* Songs that follow each other are joined directly: song *i*'s **line** runs
  from its own station to the station of the song after it, and carries its
  name. The car rides the now-playing song's line while it plays, reaching the
  next song's station as that song starts.
* Each artist has a colour and a letter (for station codes like ``V3``). Up to
  eight artists get their own; after that a new artist shares with the artist
  whose name is alphabetically closest (clustering by artist name).
* A new song's station is placed a few cells on from the previous song's, on a
  straight, vertical or 45 degree heading where possible, keeping the route
  flowing and leaning toward the same artist's other stations. Placements
  persist while a song stays in the window, so the map only changes where
  songs arrive or leave.

MetroKit (vendored in ``metrokit/``) routes the lines between the stations and
works out lanes, turns and interchange capsules. ``MusicRenderer`` runs the same
steps as ``Renderer.draw_metro`` but returns the geometry as data instead of
writing an SVG file, so the browser can animate it.
"""
from __future__ import annotations

import hashlib
import math
import os
import sys
import time
from dataclasses import dataclass, field
from itertools import permutations

_METROKIT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "metrokit")
if _METROKIT not in sys.path:
    sys.path.insert(0, _METROKIT)

# MetroKit's modules import each other by bare name (``from Edge import Edge``),
# so import them the same way to share one copy of every class.
import Renderer as _rmod  # noqa: E402
from Lines import Line  # noqa: E402
from MetroCoordinator import MetroCoordinator  # noqa: E402
from Point import Point  # noqa: E402
from Renderer import EPS, Renderer, _cross  # noqa: E402
from Vertex import Vertex, VertexType  # noqa: E402

GRID_W, GRID_H = 30, 16
CELL_SIZE = 192         # MetroKit draws one grid cell as CELL_SIZE / 2 px
MAGNETISM = 0.0         # no pull onto other lines: consecutive songs would double back over each other
MAX_ARTIST_SLOTS = 8
MIN_GAP = 2             # Chebyshev distance between any two stations
STEP = 3                # preferred distance (cells) from one song's station to the next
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


def _stable_hash(text: str) -> int:
    return int(hashlib.sha1(text.encode("utf-8")).hexdigest()[:8], 16)


def _sign(v: float) -> int:
    return (v > 0) - (v < 0)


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


def _unit_steps(a: tuple, b: tuple) -> set:
    """Grid steps of a straight (horizontal, vertical or 45 degree) leg from a
    to b, each as a sorted pair of cells; empty for any other angle."""
    dx, dy = b[0] - a[0], b[1] - a[1]
    if not (dx == 0 or dy == 0 or abs(dx) == abs(dy)):
        return set()
    sx, sy = _sign(dx), _sign(dy)
    out, cur = set(), a
    for _ in range(max(abs(dx), abs(dy))):
        nxt = (cur[0] + sx, cur[1] + sy)
        out.add(tuple(sorted((cur, nxt))))
        cur = nxt
    return out


@dataclass
class _Slot:
    index: int
    artists: list = field(default_factory=list)   # artist names, first = the slot's name


class Planner:
    """Keeps artist slots and station placements stable across updates."""

    def __init__(self) -> None:
        self.slots: list = [None] * MAX_ARTIST_SLOTS
        self.artist_slot: dict = {}
        self.cells: dict = {}           # track id -> (x, y)
        self.order: list = []           # track ids in window order (with a cell)
        self._signature = None
        self._layout = None

    # ---------- artist slots (colour + letter) ----------

    def _release(self, window_ids: set, window_artists: set) -> None:
        for tid in list(self.cells):
            if tid not in window_ids:
                del self.cells[tid]
        for artist in list(self.artist_slot):
            if artist not in window_artists:
                self.slots[self.artist_slot.pop(artist)].artists.remove(artist)
        for i, slot in enumerate(self.slots):
            if slot is not None and not slot.artists:
                self.slots[i] = None

    def _assign_artist(self, artist: str) -> int:
        if artist in self.artist_slot:
            return self.artist_slot[artist]
        free = [i for i, s in enumerate(self.slots) if s is None]
        if free:
            i = free[0]
            self.slots[i] = _Slot(i, [artist])
        else:
            target = _name_value(artist)
            best = min((s for s in self.slots if s is not None),
                       key=lambda s: min(abs(_name_value(a) - target) for a in s.artists))
            best.artists.append(artist)
            i = best.index
        self.artist_slot[artist] = i
        return i

    # ---------- placement ----------

    def _free(self, cell: tuple, taken: list) -> bool:
        x, y = cell
        if x < 1 or y < 1 or x > GRID_W - 2 or y > GRID_H - 2:
            return False
        return all(max(abs(x - ox), abs(y - oy)) >= MIN_GAP for ox, oy in taken)

    def _place(self, tid: str, prev: tuple | None, heading: tuple | None, kin: list,
               used: set) -> tuple | None:
        """Free cell for a song after the one at `prev`, arriving from `heading`.
        `kin` are the cells of the same artist's other songs; `used` the unit
        steps of the straight legs already on the map."""
        taken = list(self.cells.values())
        taken_set = set(taken)
        on_lines = {c for step in used for c in step}
        origin = prev or (GRID_W // 2, GRID_H // 2)
        seed = _stable_hash(tid)
        for reach in (STEP + 1, STEP + 3, STEP + 6, max(GRID_W, GRID_H)):
            best = None
            for x in range(1, GRID_W - 1):
                for y in range(1, GRID_H - 1):
                    cell = (x, y)
                    dx, dy = x - origin[0], y - origin[1]
                    d = max(abs(dx), abs(dy))
                    if d > reach or (prev is not None and d < MIN_GAP):
                        continue
                    if not self._free(cell, taken):
                        continue
                    score = abs(d - STEP) * 0.8 if prev else d * 0.5
                    # straight, vertical or diagonal from the last station: a clean leg
                    if prev and not (dx == 0 or dy == 0 or abs(dx) == abs(dy)):
                        score += 2.0
                    # don't run along another song's line or through its station
                    if cell in on_lines:
                        score += 5.0
                    if prev:
                        steps = _unit_steps(prev, cell)
                        score += 2.5 * len(steps & used)
                        score += 4.0 * sum(1 for st in steps for c in st
                                           if c in taken_set and c != prev)
                    # keep going roughly the same way; never straight back
                    if prev and heading:
                        k = abs(DIRS8.index((_sign(dx), _sign(dy))) - DIRS8.index(heading)) % 8
                        turn = min(k, 8 - k)
                        score += 0.45 * turn + (6.0 if turn == 4 else 0.0)
                    # lean toward the same artist's other stations
                    if kin:
                        score += 0.22 * min(math.hypot(x - kx, y - ky) for kx, ky in kin)
                    # room to breathe: away from the edge and from other stations
                    margin = min(x, y, GRID_W - 1 - x, GRID_H - 1 - y)
                    if margin < 3:
                        score += (3 - margin) * 1.2
                    score += 0.5 * sum(1 for ox, oy in taken if max(abs(x - ox), abs(y - oy)) <= 3)
                    score += ((seed ^ (x * 73856093) ^ (y * 19349663)) % 1000) / 1000.0 * 0.4
                    if best is None or score < best[0]:
                        best = (score, cell)
            if best:
                return best[1]
        return None

    # ---------- public ----------

    def update(self, window: list) -> dict:
        """window: tracks oldest -> newest (history, now playing, queue).
        Returns the map layout (recomputed only when stations or their order change)."""
        window_ids = {t["id"] for t in window}
        self._release(window_ids, {t["artist"] for t in window})

        counts: dict = {}
        for t in window:
            counts[t["artist"]] = counts.get(t["artist"], 0) + 1
        for artist in sorted(counts, key=lambda a: (-counts[a], _name_key(a))):
            self._assign_artist(artist)

        artist_of = {t["id"]: t["artist"] for t in window}
        placed = [self.cells[t["id"]] for t in window if t["id"] in self.cells]
        used = set()
        for a, b in zip(placed, placed[1:]):
            used |= _unit_steps(a, b)
        prev = heading = None
        for t in window:
            tid = t["id"]
            # a song that moved in the order (played again, or a song slotted in
            # before it) is re-placed if its station is now far from the song
            # before it, so consecutive songs stay close
            if tid in self.cells and prev is not None:
                old = self.cells[tid]
                if max(abs(old[0] - prev[0]), abs(old[1] - prev[1])) > 2 * STEP:
                    del self.cells[tid]
            if tid not in self.cells:
                kin = [self.cells[o] for o in self.cells if artist_of.get(o) == t["artist"]]
                cell = self._place(tid, prev, heading, kin, used)
                if cell is not None and prev is not None:
                    used |= _unit_steps(prev, cell)
                if cell is not None:
                    self.cells[tid] = cell
            if tid in self.cells:
                cell = self.cells[tid]
                if prev is not None and cell != prev:
                    heading = (_sign(cell[0] - prev[0]), _sign(cell[1] - prev[1]))
                prev = cell

        self.order = [t["id"] for t in window if t["id"] in self.cells]
        signature = tuple((tid, self.cells[tid], self.artist_slot[artist_of[tid]]) for tid in self.order)
        if signature != self._signature or self._layout is None:
            self._signature = signature
            self._layout = self._build_layout(artist_of)
        return self._layout

    def _build_layout(self, artist_of: dict) -> dict:
        started = time.perf_counter()
        order = self.order
        vertex = {tid: Vertex(VertexType.STATION, Point(*self.cells[tid]), edges=[]) for tid in order}
        legs = list(zip(order, order[1:]))

        lines = []
        if legs:
            coordinator = _MusicCoordinator([[vertex[a], vertex[b]] for a, b in legs], (GRID_W, GRID_H))
            coordinator.populate_lines(MAGNETISM)
            lines = coordinator.lines
        elif order:
            lines = [Line([vertex[order[0]]])]  # a lone station
        geometry = MusicRenderer((GRID_W, GRID_H), CELL_SIZE).layout(lines)

        slot_of = {tid: self.artist_slot[artist_of[tid]] for tid in order}
        letter = {i: (_name_key(s.artists[0])[:1] or "?").upper()
                  for i, s in enumerate(self.slots) if s is not None}

        # station codes: artist letter + that artist's song number, in listening order
        codes, seen = {}, {}
        for tid in order:
            s = slot_of[tid]
            seen[s] = seen.get(s, 0) + 1
            codes[tid] = f"{letter[s]}{seen[s]}"

        out_lines = []
        for k, (a, b) in enumerate(legs):
            geo = geometry["lines"][k]
            out_lines.append({"id": k, "track": a, "to": b, "slot": slot_of[a], **geo})

        track_at = {self.cells[tid]: tid for tid in order}
        stations = []
        for st in geometry["stations"]:
            tid = track_at.get(st["key"])
            if tid is None:
                continue
            stations.append({**st, "track": tid, "line": slot_of[tid], "code": codes[tid]})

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
            "buildMs": round((time.perf_counter() - started) * 1000),
        }


class _MusicCoordinator(MetroCoordinator):
    """MetroCoordinator with k-means clustering swapped for given lines (here,
    one two-station line per pair of consecutive songs)."""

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
