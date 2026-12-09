"""The made-up map behind the Connect music page.

A few lines come in from the edges of the window, bend at their stations at
45 or 90 degrees and run off again, kept clear of whatever the page asks
(its logo and its choices); a river may cut across and a park or two reach in
from the sides. MetroKit routes the lines and ``MusicRenderer`` draws them, at
the main map's sizes, so they look exactly like the map's own lines and
stations (shared stations become its capsules).

Everything is measured in grid cells of the window: (0, 0) is its top-left
corner and (cols, rows) its bottom-right. The grid MetroKit works in runs
``OFF`` cells further on every side, so lines can end out of sight.
"""
from __future__ import annotations

import math
import random

from metrokit import MetroMap

from .layout import CELL_SIZE, DIRS8, MusicRenderer, _cheb, _rmod, _rot, density, magnetism_factor, min_track

OFF = 4                  # cells of grid past each edge of the window
PAD = 10                 # MusicRenderer's padding, in px
HALF = CELL_SIZE / 2     # px a cell
LINES = (5, 6)           # how many lines, at random
SLOTS = 9                # the map's colours
TRIES = 40               # fresh networks tried before settling for the best


def _px(p: tuple) -> tuple:
    """Window cells to map px."""
    return (PAD + (p[0] + OFF) * HALF, PAD + (p[1] + OFF) * HALF)


def _path(pts: list, close: bool, radius: float) -> str:
    """The map's terrain outline (see Planner._make_terrain): through pts
    (window cells), every corner rounded with a curve of about `radius` cells."""
    P = [_px(p) for p in pts]
    fmt = lambda p: f"{p[0]:.1f},{p[1]:.1f}"
    n = len(P)
    corners = range(n) if close else range(1, n - 1)
    cut = {}
    for i in corners:
        a, p, b = P[i - 1], P[i], P[(i + 1) % n]
        la, lb = math.dist(a, p), math.dist(p, b)
        t = min(radius * HALF, la / 2, lb / 2)
        cut[i] = ((p[0] + (a[0] - p[0]) * t / la, p[1] + (a[1] - p[1]) * t / la),
                  (p[0] + (b[0] - p[0]) * t / lb, p[1] + (b[1] - p[1]) * t / lb))
    parts = ["M " + fmt(cut[0][1] if close else P[0])]
    for i in (range(1, n + 1) if close else range(1, n)):
        j = i % n
        if j in cut:
            into, out = cut[j]
            parts.append("L " + fmt(into))
            parts.append(f"Q {fmt(P[j])} {fmt(out)}")
        else:
            parts.append("L " + fmt(P[j]))
    return " ".join(parts) + (" Z" if close else "")


def _box_gap(x: float, y: float, b: tuple) -> float:
    """How far (cells) the point is from the box; 0 inside it."""
    return math.hypot(max(b[0] - x, 0, x - b[2]), max(b[1] - y, 0, y - b[3]))


def _steps(pts: list):
    """Every half cell along a polyline of straight octilinear legs, doubled
    (so a diagonal's midpoints are whole numbers), with its heading."""
    for a, b in zip(pts, pts[1:]):
        d = (_sign(b[0] - a[0]), _sign(b[1] - a[1]))
        for t in range(2 * _cheb(a, b) + 1):
            yield (2 * a[0] + d[0] * t, 2 * a[1] + d[1] * t), d


def _sign(v: float) -> int:
    return (v > 0) - (v < 0)


class _Scene:
    def __init__(self, rng: random.Random, cols: int, rows: int, keep: list) -> None:
        self.rng, self.cols, self.rows, self.keep = rng, cols, rows, keep

    def view_in(self, p: tuple, m: float) -> bool:
        return m <= p[0] <= self.cols - m and m <= p[1] <= self.rows - m

    def in_grid(self, p: tuple) -> bool:
        return -OFF <= p[0] <= self.cols + OFF - 1 and -OFF <= p[1] <= self.rows + OFF - 1

    def clear(self, pts: list, gap: float) -> bool:
        return all(_box_gap(c[0] / 2, c[1] / 2, b) >= gap for c, _ in _steps(pts) for b in self.keep)

    def walk(self, legs: tuple, out: int, bends: tuple) -> list | None:
        """A route in from an edge, a few bends, and straight on off another:
        its corners, in window cells. The first and last are out of sight."""
        rng, cols, rows = self.rng, self.cols, self.rows
        # more often from the window's long sides: there's more room there
        long_sides = (0, 2) if rows >= cols else (1, 3)
        edge = rng.choice((0, 1, 2, 3) + long_sides)
        if edge == 0:
            p, d = (rng.randint(0, cols), -out), (0, 1)
        elif edge == 1:
            p, d = (cols + out, rng.randint(0, rows)), (-1, 0)
        elif edge == 2:
            p, d = (rng.randint(0, cols), rows + out), (0, -1)
        else:
            p, d = (-out, rng.randint(0, rows)), (1, 0)
        d = _rot(d, rng.choice((-1, 0, 1)))
        pts = [p]
        for i in range(rng.randint(*bends)):
            n = rng.randint(*legs) + (out if i == 0 else 0)
            p = (p[0] + d[0] * n, p[1] + d[1] * n)
            pts.append(p)
            d = _rot(d, rng.choice((-1, 1, -1, 1, -1, 1, -2, 2)))
        # straight on until it's out of sight
        for _ in range(4 * (cols + rows)):
            if not (-out < p[0] < cols + out and -out < p[1] < rows + out):
                break
            p = (p[0] + d[0], p[1] + d[1])
        pts.append(p)
        return pts

    # ---------- the lines ----------

    def lines(self) -> list:
        rng = self.rng
        # more lines on a denser map (the side bar's density)
        want = max(2, min(9, round(rng.randint(*LINES) * density())))
        routes = []
        track: dict = {}      # doubled cell -> headings of the track through it
        stations: set = set()
        for _ in range(400):
            if len(routes) >= want:
                break
            pts = self.walk(legs=(3, 7), out=2, bends=(1, 3))
            if not all(self.in_grid(p) for p in pts):
                continue
            bends = pts[1:-1]
            if not all(self.view_in(p, 1) for p in bends):
                continue
            if not self.clear(pts, 0.8):
                continue
            shown = sum(1 for c, _ in _steps(pts) if self.view_in((c[0] / 2, c[1] / 2), 0)) / 2
            if shown < 5:
                continue
            # its stops: both ends (out of sight), every bend, and halfway along a long leg
            stops = list(pts)
            for a, b in zip(pts[1:-2], pts[2:-1]):
                n = _cheb(a, b)
                if n >= 6 and rng.random() < 0.6:
                    d = (_sign(b[0] - a[0]), _sign(b[1] - a[1]))
                    k = n // 2
                    stops.insert(stops.index(b), (a[0] + d[0] * k, a[1] + d[1] * k))
            # a stop lands on another line's station (an interchange) or well clear of them all
            if any(s not in stations and any(_cheb(s, o) < 3 for o in stations) for s in stops):
                continue
            mine = {(2 * s[0], 2 * s[1]) for s in stops}
            ok = True
            for c, d in _steps(pts):
                at_station = c[0] % 2 == 0 and c[1] % 2 == 0 and (c[0] // 2, c[1] // 2) in stations
                if at_station and c not in mine:
                    ok = False   # through another line's station without stopping
                    break
                there = track.get(c, ())
                if there and (any(t in (d, (-d[0], -d[1])) for t in there) or (c in mine and not at_station)):
                    ok = False   # along another line's track, or a stop of this one on it
                    break
            if not ok:
                continue
            for c, d in _steps(pts):
                track.setdefault(c, set()).add(d)
            stations.update(stops)
            routes.append(stops)
        return routes

    # ---------- the ground ----------

    def terrain(self) -> list:
        rng, cols, rows = self.rng, self.cols, self.rows
        out = []
        boxes = []   # what's taken, in cells
        if rng.random() < 0.85:
            for _ in range(200):
                width = rng.uniform(1.4, 2.0)   # as the map's rivers
                pts = self.walk(legs=(4, 9), out=OFF, bends=(1, 2))
                if not all(self.view_in(p, -1) for p in pts[1:-1]):
                    continue
                if not self.clear(pts, width / 2 + 0.4):
                    continue
                out.append({"kind": "river", "d": _path(pts, False, 1.5), "width": round(width * HALF, 1)})
                r = width / 2 + 0.5
                for a, b in zip(pts, pts[1:]):
                    boxes.append((min(a[0], b[0]) - r, min(a[1], b[1]) - r, max(a[0], b[0]) + r, max(a[1], b[1]) + r))
                break
        parks = []
        for _ in range(rng.choice((1, 1, 2))):
            for _ in range(200):
                length, depth = rng.randint(5, 10), rng.randint(3, 6)
                cut = rng.choice((2, 2, 3))
                side = rng.choice(("top", "bottom", "left", "right"))
                if side in ("top", "bottom"):
                    x0 = rng.uniform(-2, cols - length + 2)
                    box, cuts = ((x0, -OFF, x0 + length, depth), (0, 0, cut, cut)) if side == "top" \
                        else ((x0, rows - depth, x0 + length, rows + OFF), (cut, cut, 0, 0))
                else:
                    y0 = rng.uniform(-2, rows - length + 2)
                    box, cuts = ((-OFF, y0, depth, y0 + length), (0, cut, cut, 0)) if side == "left" \
                        else ((cols - depth, y0, cols + OFF, y0 + length), (cut, 0, 0, cut))
                x0, y0, x1, y1 = box
                if any(x0 < b[2] + 1 and b[0] - 1 < x1 and y0 < b[3] + 1 and b[1] - 1 < y1 for b in self.keep + boxes):
                    continue
                a, b, c, d = cuts   # 45 degree corner cuts: top-left, top-right, bottom-right, bottom-left
                pts = [(x0 + a, y0), (x1 - b, y0), (x1, y0 + b), (x1, y1 - c),
                       (x1 - c, y1), (x0 + d, y1), (x0, y1 - d), (x0, y0 + a)]
                pts = [p for i, p in enumerate(pts) if p != pts[i - 1]]
                parks.append({"kind": "park", "d": _path(pts, True, 0.5)})
                boxes.append(box)
                break
        return parks + out   # rivers over parks, as on the map


def scenery(cols: float, rows: float, keep: list, seed: int | None = None) -> dict:
    """The map for a window `cols` x `rows` cells, clear of the `keep` boxes
    ((x0, y0, x1, y1) in cells)."""
    rng = random.Random(seed)
    C, R = max(4, math.ceil(cols)), max(4, math.ceil(rows))
    grid = (C + 2 * OFF, R + 2 * OFF)
    best = None
    for _ in range(TRIES):
        scene = _Scene(rng, C, R, keep)
        routes = scene.lines()
        if not routes:
            continue
        m = MetroMap(grid_size=grid, cell_size=CELL_SIZE, magnetism=magnetism_factor(),
                     min_segment_length=min_track())
        names = {}
        for stops in routes:
            for s in stops:
                if s not in names:
                    names[s] = f"s{len(names)}"
                    m.add_station(names[s], (s[0] + OFF, s[1] + OFF))
        for i, stops in enumerate(routes):
            m.add_line(f"l{i}", [names[s] for s in stops])
        lines = m.route()
        # MetroKit may route a line its own way: keep the map whose track stays clearest
        bad = 0
        for line in lines:
            for seg in line.segments:
                for e in seg.edges:
                    pts = [(e.start.x - OFF, e.start.y - OFF), (e.end.x - OFF, e.end.y - OFF)]
                    if not scene.clear(pts, 0.6):
                        bad += 1
        score = (bad, -len(routes))
        if best is None or score < best[0]:
            best = (score, scene, routes, lines)
        if bad == 0 and len(routes) >= LINES[0]:
            break
    if best is None:
        return {"lines": [], "stations": [], "terrain": []}
    _, scene, routes, lines = best
    geometry = MusicRenderer(grid, CELL_SIZE).layout(lines)
    slots = rng.sample(range(SLOTS), len(lines))
    out_lines = []
    for i, geo in enumerate(geometry["lines"]):
        if not geo["d"]:
            continue
        stops = [st["center"] for st in geometry["stations"] if i in st["lines"]]
        out_lines.append({"d": geo["d"], "slot": slots[i], "stops": stops})
    return {
        "origin": [PAD + OFF * HALF, PAD + OFF * HALF],   # map px at the window's top-left corner
        "cell": HALF,
        "stroke": _rmod.STROKE,
        "stationRadius": _rmod.STATION_R,
        "stationStroke": _rmod.STATION_STROKE_W,
        "lines": out_lines,
        "stations": [{"tag": st["tag"], "attrs": st["attrs"]} for st in geometry["stations"]],
        "terrain": scene.terrain(),
    }
