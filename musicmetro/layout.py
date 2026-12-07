"""Turns a window of listening history into a MetroKit map.

Model
-----
* Every song in the window is a **station**.
* Songs are grouped into **lines** by artist. Each artist gets its own line while
  there is a free line; once all lines are taken, a new artist joins the line
  whose artist name is alphabetically closest (clustering by artist name).
* Each line owns a straight **corridor** across the grid (horizontal, vertical
  or 45 degrees, the angles MetroKit draws). A new song is placed on its line's
  corridor a few cells on from the line's last song, so lines grow in
  listening order and cross each other like a real network.
* Placements persist while a song stays in the window, so the map only changes
  where songs arrive or leave.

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

_METROKIT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "metrokit")
if _METROKIT not in sys.path:
    sys.path.insert(0, _METROKIT)

# MetroKit's modules import each other by bare name (``from Edge import Edge``),
# so import them the same way to share one copy of every class.
from MetroCoordinator import MetroCoordinator  # noqa: E402
from Point import Point  # noqa: E402
from Renderer import EPS, STATION_R, STROKE, Renderer, _cross  # noqa: E402
from Vertex import Vertex, VertexType  # noqa: E402

GRID_W, GRID_H = 30, 16
CELL_SIZE = 60          # MetroKit draws one grid cell as CELL_SIZE / 2 px
MAGNETISM = 0.65        # how strongly lines are pulled onto each other's track
MAX_LINES = 8
MIN_GAP = 2             # Chebyshev distance between any two stations
STEP = 3                # how far along its corridor a line advances per song

# Corridors, one per line slot: (start cell, end cell). All of them are
# horizontal, vertical or diagonal; together they criss-cross the map.
CORRIDORS = [
    ((2, 4), (27, 4)),
    ((7, 1), (7, 14)),
    ((8, 1), (21, 14)),
    ((2, 11), (27, 11)),
    ((22, 1), (22, 14)),
    ((8, 14), (21, 1)),
    ((3, 8), (26, 8)),
    ((15, 1), (15, 14)),
]


def _stable_hash(text: str) -> int:
    return int(hashlib.sha1(text.encode("utf-8")).hexdigest()[:8], 16)


def _name_key(name: str) -> str:
    n = name.lower().strip()
    for prefix in ("the ", "a ", "an "):
        if n.startswith(prefix) and len(n) > len(prefix):
            n = n[len(prefix):]
    return "".join(ch for ch in n if ch.isalnum()) or "~"


def _name_value(name: str) -> float:
    """Position of a name in the alphabet, as a number (for nearest-name clustering)."""
    key = _name_key(name)
    value = 0.0
    scale = 1.0
    for ch in key[:4]:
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
    artists: list = field(default_factory=list)   # artist names, first = the line's name
    cursor: float = 0.0                            # position along the corridor of the last placed song
    heading: int = 1                               # direction the line grows along the corridor


class _Corridor:
    def __init__(self, start: tuple, end: tuple) -> None:
        self.start = start
        dx, dy = end[0] - start[0], end[1] - start[1]
        n = max(abs(dx), abs(dy))
        self.length = n
        self.dir = ((dx > 0) - (dx < 0), (dy > 0) - (dy < 0))
        # perpendicular grid step, for placing songs just off the centre line
        if self.dir[1] == 0:
            self.side = (0, 1)
        elif self.dir[0] == 0:
            self.side = (1, 0)
        else:
            self.side = (self.dir[0], 0)

    def cells(self):
        """(cell, position along, offset across) for every candidate cell."""
        for t in range(self.length + 1):
            base = (self.start[0] + self.dir[0] * t, self.start[1] + self.dir[1] * t)
            for off in (0, -1, 1):
                yield (base[0] + self.side[0] * off, base[1] + self.side[1] * off), t, off


class Planner:
    """Keeps line slots and station placements stable across updates."""

    def __init__(self) -> None:
        self.slots: list = [None] * MAX_LINES
        self.artist_slot: dict = {}
        self.cells: dict = {}           # track id -> (x, y)
        self.track_slot: dict = {}      # track id -> slot index
        self.corridors = [_Corridor(*c) for c in CORRIDORS]
        self._signature = None
        self._layout = None

    # ---------- line slots ----------

    def _release(self, window_ids: set, window_artists: set) -> None:
        for tid in list(self.cells):
            if tid not in window_ids:
                del self.cells[tid]
                self.track_slot.pop(tid, None)
        for artist in list(self.artist_slot):
            if artist not in window_artists:
                slot = self.slots[self.artist_slot.pop(artist)]
                slot.artists.remove(artist)
        for i, slot in enumerate(self.slots):
            if slot is not None and not slot.artists:
                self.slots[i] = None

    def _assign_artist(self, artist: str) -> int:
        if artist in self.artist_slot:
            return self.artist_slot[artist]
        free = [i for i, s in enumerate(self.slots) if s is None]
        if free:
            # slots are ordered so the first few lines criss-cross the map
            i = free[0]
            slot = _Slot(i, [artist])
            c = self.corridors[i]
            seed = _stable_hash(artist)
            slot.heading = 1 if seed % 2 == 0 else -1
            slot.cursor = (c.length * 0.15) if slot.heading > 0 else (c.length * 0.85)
            slot.cursor -= slot.heading * STEP  # first song lands on the start point
            self.slots[i] = slot
        else:
            target = _name_value(artist)
            best = min(
                (s for s in self.slots if s is not None),
                key=lambda s: min(abs(_name_value(a) - target) for a in s.artists),
            )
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

    def _place(self, tid: str, slot: _Slot) -> tuple:
        taken = list(self.cells.values())
        c = self.corridors[slot.index]
        target = slot.cursor + slot.heading * STEP
        if target < 0 or target > c.length:
            slot.heading *= -1
            target = slot.cursor + slot.heading * STEP
        jitter = (_stable_hash(tid) % 100) / 100.0

        best = None
        for cell, t, off in c.cells():
            if not self._free(cell, taken):
                continue
            score = abs(t - target) + abs(off) * 1.25 + jitter * 0.3
            # keep the line growing forward rather than doubling back
            if (t - slot.cursor) * slot.heading < 0:
                score += 4
            if best is None or score < best[0]:
                best = (score, cell, t)
        if best is None:
            # corridor is full: nearest free cell anywhere
            cx = c.start[0] + c.dir[0] * target
            cy = c.start[1] + c.dir[1] * target
            for y in range(GRID_H):
                for x in range(GRID_W):
                    if self._free((x, y), taken):
                        d = math.hypot(x - cx, y - cy)
                        if best is None or d < best[0]:
                            best = (d, (x, y), slot.cursor)
        if best is None:
            return None
        slot.cursor = best[2]
        return best[1]

    # ---------- public ----------

    def update(self, window: list) -> dict:
        """window: tracks oldest -> newest (history, now playing, queue).
        Returns the map layout (recomputed only when stations change)."""
        window_ids = {t["id"] for t in window}
        window_artists = {t["artist"] for t in window}
        self._release(window_ids, window_artists)

        # dedicated lines go to the artists with the most songs in the window
        counts: dict = {}
        for t in window:
            counts[t["artist"]] = counts.get(t["artist"], 0) + 1
        for artist in sorted(counts, key=lambda a: (-counts[a], _name_key(a))):
            self._assign_artist(artist)

        for t in window:
            tid = t["id"]
            slot_i = self.artist_slot[t["artist"]]
            if tid in self.cells and self.track_slot.get(tid) == slot_i:
                continue
            self.cells.pop(tid, None)
            cell = self._place(tid, self.slots[slot_i])
            if cell is not None:
                self.cells[tid] = cell
                self.track_slot[tid] = slot_i

        signature = tuple(sorted((tid, self.cells[tid], self.track_slot[tid]) for tid in self.cells))
        if signature != self._signature or self._layout is None:
            self._signature = signature
            self._layout = self._build_layout()
        return self._layout

    def _build_layout(self) -> dict:
        started = time.perf_counter()
        slot_ids = [i for i, s in enumerate(self.slots) if s is not None
                    and any(self.track_slot.get(t) == i for t in self.cells)]
        vertex_of: dict = {}
        groups = []
        for i in slot_ids:
            group = []
            for tid, cell in self.cells.items():
                if self.track_slot[tid] == i:
                    v = Vertex(VertexType.STATION, Point(cell[0], cell[1]), edges=[])
                    vertex_of[tid] = v
                    group.append(v)
            groups.append(group)

        lines = []
        if groups:
            coordinator = _MusicCoordinator(groups, (GRID_W, GRID_H))
            coordinator.populate_lines(MAGNETISM)
            lines = coordinator.lines
        geometry = MusicRenderer((GRID_W, GRID_H), CELL_SIZE).layout(lines) if lines else {
            "lines": [], "stations": [], "width": GRID_W * CELL_SIZE / 2 + 20,
            "height": GRID_H * CELL_SIZE / 2 + 20}

        track_at = {cell: tid for tid, cell in self.cells.items()}
        out_lines = []
        for k, i in enumerate(slot_ids):
            slot = self.slots[i]
            line = lines[k] if k < len(lines) else None
            own = [tid for tid in self.cells if self.track_slot[tid] == i]
            ordered = []
            if line is not None:
                for v in line.get_ordered_stations():
                    tid = track_at.get((int(v.location.x), int(v.location.y)))
                    if tid in own and tid not in ordered:
                        ordered.append(tid)
            for tid in own:  # anything the chain walk missed
                if tid not in ordered:
                    ordered.append(tid)
            geo = geometry["lines"][k] if k < len(geometry["lines"]) else {"d": ""}
            name = slot.artists[0]
            out_lines.append({
                "id": i,
                "slot": i,
                "name": name,
                "artists": list(slot.artists),
                "letter": (_name_key(name)[:1] or "?").upper(),
                "d": geo["d"],
                "stations": ordered,
            })

        codes: dict = {}
        for line in out_lines:
            for n, tid in enumerate(line["stations"], start=1):
                codes[tid] = {"line": line["id"], "code": f"{line['letter']}{n}"}

        stations = []
        for st in geometry["stations"]:
            tid = track_at.get(st["key"])
            if tid is None:
                continue
            served = sorted({out_lines[k]["id"] for k in st["lines"] if k < len(out_lines)})
            stations.append({**st, "track": tid, "served": served, **codes.get(tid, {})})

        return {
            "version": hashlib.sha1(repr(self._signature).encode()).hexdigest()[:12],
            "grid": [GRID_W, GRID_H],
            "width": geometry["width"],
            "height": geometry["height"],
            "cell": CELL_SIZE / 2,
            "padding": 10,
            "stroke": STROKE,
            "stationRadius": STATION_R,
            "lines": out_lines,
            "stations": stations,
            "buildMs": round((time.perf_counter() - started) * 1000),
        }


class _MusicCoordinator(MetroCoordinator):
    """MetroCoordinator with the k-means clustering swapped for artist groups."""

    def __init__(self, groups: list, grid: tuple) -> None:
        stations = [v for g in groups for v in g]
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
        """Same steps as Renderer.draw_metro; returns {"lines": [{"d"}], "stations": [...]}."""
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
                out_lines.append({"d": ""})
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
            out_lines.append({"d": self._line_path(pxs, dirs, corner[1:-1])})

        stations = []
        for key, members in station_groups.items():
            outline = self._station_outline(shapes[key])
            stations.append({"key": (int(key[0]), int(key[1])), "lines": list(members), **outline})
        return {"lines": out_lines, "stations": stations, "width": width, "height": height}
