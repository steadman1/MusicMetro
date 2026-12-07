import os
from pathlib import Path
import sys
import math
from itertools import permutations
import svgwrite

absolute_path = os.path.abspath(os.path.join(os.path.dirname(__file__)))
sys.path.append(absolute_path)

from Lines import Line
from Point import Point

SVG_OUTPUT_PATH = Path.cwd().joinpath("svgs")

COLORS = [
    "#fdce07", # yellow
    "#ef392f", # red
    "#0ab255", # green
    "#c3499b", # purple
    "#2752a4", # blue
    "#f47d20", # orange
    "#a9642a", # brown
    "#a7abae", # light grey
    "#858588", # dark grey
]

STROKE = 5.0
TURN_RADIUS = 12.0        # radius of a turn on the centre lane (px); 0 = sharp corners
OFFSET_STEP_FACTOR = 1.0  # spacing between side-by-side lanes, as a multiple of STROKE (1.0 = touching)
STATION_R = 6.0           # every station (circle or capsule) is 2 * STATION_R wide
STATION_STROKE_W = 2.5
MAX_ORDER_SWEEPS = 8      # passes of the lane-order search
PILL_SNAP = 0.5           # lanes running along a capsule this far out of line (in lane widths) still get a 1 x n capsule
TURN_SLACK = STATION_R - STROKE / 2.0  # how far a line turning or ending along a capsule may sit off its centre (px): still fully hidden

LANE_STEP = STROKE * OFFSET_STEP_FACTOR
EPS = 1e-6


SQRT_HALF = math.sqrt(0.5)

# The four track orientations: "H" horizontal, "V" vertical, "D" the
# down-right diagonal (x and y grow together) and "A" the up-right diagonal.
# NORMAL is the unit vector a lane offset is measured along.
NORMAL = {
    "H": (0.0, 1.0),
    "V": (1.0, 0.0),
    "D": (SQRT_HALF, -SQRT_HALF),
    "A": (SQRT_HALF, SQRT_HALF),
}


def _orient(d: tuple) -> str:
    if d[1] == 0:
        return "H"
    if d[0] == 0:
        return "V"
    return "D" if d[0] == d[1] else "A"


class _Run:
    """A maximal straight stretch of one line: horizontal, vertical or 45deg
    diagonal. It keeps one lane (a fixed perpendicular offset) along its whole
    length, so a line never jogs sideways mid-stretch; it can only change lane
    by turning."""

    def __init__(self, line: int, start: tuple, end: tuple) -> None:
        self.line = line
        self.start = start
        self.end = end
        self.dir = (_sign(end[0] - start[0]), _sign(end[1] - start[1]))
        self.orient = _orient(self.dir)
        # coord picks out the track (row, column or diagonal); along is the
        # position on it
        if self.orient == "H":
            self.coord = start[1]
        elif self.orient == "V":
            self.coord = start[0]
        elif self.orient == "D":
            self.coord = start[0] - start[1]
        else:
            self.coord = start[0] + start[1]
        self.lo, self.hi = sorted((self.along(start), self.along(end)))
        self.lane = 0
        self.offset = 0.0
        self.comp = -1
        self.prev = None  # run before this one on the same line (meets at self.start)
        self.next = None  # run after this one (meets at self.end)

    def along(self, p: tuple) -> float:
        return p[1] if self.orient == "V" else p[0]

    def point(self, a: float) -> tuple:
        """Grid point on this run's track at position a along it."""
        if self.orient == "H":
            return (a, self.coord)
        if self.orient == "V":
            return (self.coord, a)
        if self.orient == "D":
            return (a, a - self.coord)
        return (a, self.coord - a)

    def normal(self) -> tuple:
        return NORMAL[self.orient]

    def lateral(self) -> tuple:
        """Pixel shift of this run off its grid track."""
        n = self.normal()
        return (n[0] * self.offset, n[1] * self.offset)


def _sign(v: float) -> int:
    return (v > 0) - (v < 0)


def _dot(a: tuple, b: tuple) -> float:
    return a[0] * b[0] + a[1] * b[1]


def _sub(a: tuple, b: tuple) -> tuple:
    return (a[0] - b[0], a[1] - b[1])


def _cross(a: tuple, b: tuple) -> float:
    return a[0] * b[1] - a[1] * b[0]


def _unit(v: tuple) -> tuple:
    length = math.hypot(v[0], v[1])
    if length <= EPS:
        return (0.0, 0.0)
    return (v[0] / length, v[1] / length)


def _heading(forward: tuple, d: tuple) -> float:
    """Signed angle from forward to d (radians, positive toward +y on screen)."""
    return math.atan2(_cross(forward, d), _dot(forward, d))


class Renderer:
    def __init__(self, GRID_SIZE: tuple[int, int], CELL_SIZE: int) -> None:
        os.makedirs(SVG_OUTPUT_PATH, exist_ok=True)

        self.GRID_SIZE: tuple[int, int] = GRID_SIZE
        self.CELL_SIZE: int = CELL_SIZE
        self.PADDING: int = 10
        self.cell_px: float = CELL_SIZE / 2.0

    # ---------- helpers ----------

    def _get_color(self, index: int) -> str:
        if index < len(COLORS):
            return COLORS[index]
        return "#000000"

    def _get_cell_pos(self, x: float, y: float) -> tuple[float, float]:
        return (x * self.cell_px + self.PADDING, y * self.cell_px + self.PADDING)

    def _line_polyline(self, line: Line) -> list[Point]:
        """Ordered polyline points for a line (grid coords)."""
        pts: list[Point] = []
        for seg in line.segments:
            if not seg.edges:
                continue
            seg_pts = [Point(seg.edges[0].start.x, seg.edges[0].start.y)]
            for e in seg.edges:
                seg_pts.append(Point(e.end.x, e.end.y))
            if pts:
                if pts[-1] == seg_pts[0]:
                    pts.extend(seg_pts[1:])
                else:
                    pts.extend(seg_pts)
            else:
                pts = list(seg_pts)
        return pts

    def _station_groups(self, lines: list[Line]) -> dict:
        """location key -> sorted list of distinct line indices with a station there."""
        groups: dict = {}
        for i, line in enumerate(lines):
            for v in line.stations:
                key = (v.location.x, v.location.y)
                if i not in groups.setdefault(key, []):
                    groups[key].append(i)
        for key in groups:
            groups[key].sort()
        return groups

    # ---------- line structure ----------

    def _line_vertices(self, line: Line, station_keys: set) -> list[tuple]:
        """Grid points of a line that matter for drawing: its ends, every
        corner, and every station of the line (even mid-stretch)."""
        pts = [(p.x, p.y) for p in self._line_polyline(line)]
        dedup: list[tuple] = []
        for p in pts:
            if not dedup or dedup[-1] != p:
                dedup.append(p)
        if len(dedup) < 2:
            return dedup
        out = [dedup[0]]
        for i in range(1, len(dedup) - 1):
            a, b, c = dedup[i - 1], dedup[i], dedup[i + 1]
            d1 = (_sign(b[0] - a[0]), _sign(b[1] - a[1]))
            d2 = (_sign(c[0] - b[0]), _sign(c[1] - b[1]))
            if d1 != d2 or b in station_keys:
                out.append(b)
        out.append(dedup[-1])
        # stations strictly inside a polyline step (no polyline point there)
        full: list[tuple] = [out[0]]
        for a, b in zip(out, out[1:]):
            d = (_sign(b[0] - a[0]), _sign(b[1] - a[1]))
            n = int(round(max(abs(b[0] - a[0]), abs(b[1] - a[1]))))
            for k in range(1, n):
                q = (a[0] + d[0] * k, a[1] + d[1] * k)
                if q in station_keys:
                    full.append(q)
            full.append(b)
        return full

    def _build_runs(self, verts: list[tuple], line_index: int) -> tuple[list[_Run], list[int]]:
        """Straight runs of a line, plus for each leg (verts[k] -> verts[k+1])
        the index of the run it belongs to."""
        runs: list[_Run] = []
        leg_run: list[int] = []
        for a, b in zip(verts, verts[1:]):
            d = (_sign(b[0] - a[0]), _sign(b[1] - a[1]))
            if runs and runs[-1].dir == d:
                run = runs[-1]
                run.end = b
                run.lo, run.hi = sorted((run.lo, run.hi, run.along(b)))[0::2]
            else:
                run = _Run(line_index, a, b)
                if runs:
                    run.prev = runs[-1]
                    runs[-1].next = run
                runs.append(run)
            leg_run.append(len(runs) - 1)
        return runs, leg_run

    # ---------- lane assignment ----------

    def _conflicts(self, runs: list[_Run], station_groups: dict) -> dict:
        """run id -> set of run ids that need a different lane: other lines'
        runs on the same row/column/diagonal that share track, or that meet at a
        station both lines serve (so they pass the capsule side by side)."""
        conflicts: dict = {id(r): set() for r in runs}
        by_track: dict = {}
        for r in runs:
            by_track.setdefault((r.orient, r.coord), []).append(r)
        for group in by_track.values():
            for i in range(len(group)):
                for j in range(i + 1, len(group)):
                    a, b = group[i], group[j]
                    if a.line == b.line:
                        continue
                    lo = max(a.lo, b.lo)
                    hi = min(a.hi, b.hi)
                    if hi - lo > EPS:
                        hit = True
                    elif abs(hi - lo) <= EPS:
                        p = a.point(lo)
                        served = station_groups.get(p, [])
                        hit = a.line in served and b.line in served
                    else:
                        hit = False
                    if hit:
                        conflicts[id(a)].add(id(b))
                        conflicts[id(b)].add(id(a))
        return conflicts

    def _components(self, runs: list[_Run], conflicts: dict) -> list[list[_Run]]:
        by_id = {id(r): r for r in runs}
        comps: list[list[_Run]] = []
        seen: set = set()
        for r in runs:
            if id(r) in seen:
                continue
            stack = [id(r)]
            seen.add(id(r))
            comp = []
            while stack:
                rid = stack.pop()
                comp.append(by_id[rid])
                for nid in conflicts[rid]:
                    if nid not in seen:
                        seen.add(nid)
                        stack.append(nid)
            for c in comp:
                c.comp = len(comps)
            comps.append(comp)
        return comps

    def _assign_lanes(self, comp: list[_Run], order: tuple, conflicts: dict) -> None:
        """Greedy lowest-free-lane in the given line order, then centre the
        lanes on the grid row/column."""
        rank = {li: k for k, li in enumerate(order)}
        placed: dict = {}
        for r in sorted(comp, key=lambda r: (rank[r.line], r.lo)):
            used = {placed[n] for n in conflicts[id(r)] if n in placed}
            lane = 0
            while lane in used:
                lane += 1
            placed[id(r)] = lane
            r.lane = lane
        n_lanes = max(placed.values()) + 1
        for r in comp:
            r.offset = (r.lane - (n_lanes - 1) / 2.0) * LANE_STEP

    def _end_events(self, run: _Run) -> list[tuple]:
        """(grid point, outward dir along the run, dir the line turns to, neighbour run)
        for each end of the run where the line carries on round a corner."""
        events = []
        if run.next is not None:
            events.append((run.end, run.dir, run.next.dir, run.next))
        if run.prev is not None:
            back = (-run.dir[0], -run.dir[1])
            events.append((run.start, back, (-run.prev.dir[0], -run.prev.dir[1]), run.prev))
        return events

    def _crossings(self, comp: list[_Run]) -> int:
        """How many times lines sharing this component cross each other where
        they turn off it (both directions are counted, consistently).

        Where two lines part at a point, the one that swings further toward
        a side must be in the lane on that side, or they cross."""
        cost = 0
        for a in comp:
            for p, e, s, n in self._end_events(a):
                pa = a.along(p)
                # side is the lateral direction that headings > 0 swing toward
                side = (-e[1], e[0])
                head_a = _heading(e, s)
                for c in comp:
                    if c.line == a.line:
                        continue
                    rel = _dot(_sub(c.lateral(), a.lateral()), side)
                    # c carries straight on past the point where a turns off
                    covers = c.lo - EPS <= pa <= c.hi + EPS
                    beyond = (c.hi > pa + EPS) if a.along(e) > 0 else (c.lo < pa - EPS)
                    if covers and beyond:
                        if head_a * rel > EPS:
                            cost += 1
                        continue
                    for pc, ec, sc, nc in self._end_events(c):
                        if pc != p or ec != e:
                            continue
                        if sc != s:
                            # they part, swinging by different amounts
                            if (_heading(e, sc) - head_a) * rel < -EPS:
                                cost += 1
                        else:
                            # they turn together: the outer one must stay outer
                            out_here = _dot(_sub(a.lateral(), c.lateral()), (-s[0], -s[1]))
                            out_there = _dot(_sub(n.lateral(), nc.lateral()), e)
                            if out_here * out_there < -EPS:
                                cost += 1
        return cost

    def _order_lanes(self, runs: list[_Run], comps: list[list[_Run]], conflicts: dict) -> None:
        """Pick, per component, the line order whose lanes cross least. Each
        component's cost depends on its neighbours' lanes, so sweep until stable."""
        orders = []
        for comp in comps:
            order = tuple(sorted({r.line for r in comp}))
            orders.append(order)
            self._assign_lanes(comp, order, conflicts)

        def touched(ci: int) -> list[int]:
            ids = {ci}
            for r in comps[ci]:
                for nb in (r.prev, r.next):
                    if nb is not None:
                        ids.add(nb.comp)
            return sorted(ids)

        neighbours = [touched(ci) for ci in range(len(comps))]

        def local_cost(ci: int) -> tuple:
            lanes = sum(max(r.lane for r in comps[k]) for k in neighbours[ci])
            return (sum(self._crossings(comps[k]) for k in neighbours[ci]), lanes)

        for _ in range(MAX_ORDER_SWEEPS):
            changed = False
            for ci, comp in enumerate(comps):
                if len(orders[ci]) < 2:
                    continue
                best_order = orders[ci]
                best_cost = local_cost(ci)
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

    # ---------- geometry ----------

    def _vertex_px(self, p: tuple, runs_here: list[_Run]) -> tuple:
        """Pixel point of a line at grid point p: where the lanes of the runs
        meeting there intersect."""
        x, y = self._get_cell_pos(p[0], p[1])
        if not runs_here:
            return (x, y)
        r1, r2 = runs_here[0], runs_here[-1]
        n1, n2 = r1.normal(), r2.normal()
        det = _cross(n1, n2)
        if abs(det) <= EPS:
            # one run (or two parallel ones): just shift into the lane
            lx, ly = r1.lateral()
            return (x + lx, y + ly)
        # solve dot(q, n1) = offset1, dot(q, n2) = offset2
        o1, o2 = r1.offset, r2.offset
        dx = (o1 * n2[1] - o2 * n1[1]) / det
        dy = (n1[0] * o2 - n2[0] * o1) / det
        return (x + dx, y + dy)

    # A station outline is a rectangle with fully rounded corners (radius r)
    # around the lanes of the lines it serves. It is laid out in a frame:
    # "square" (axes along x and y) or "diagonal" (axes along the two 45deg
    # diagonals), so a capsule can turn to sit across diagonal tracks. In each
    # frame, the first axis is the one vertical / "D" lanes are spread along,
    # the second the one horizontal / "A" lanes are spread along.
    FRAMES = {
        "square": (NORMAL["V"], NORMAL["H"], "V", "H"),
        "diagonal": (NORMAL["D"], NORMAL["A"], "D", "A"),
    }

    def _station_shape(self, key: tuple, members: list[int], at: dict) -> dict:
        """The outline drawn for a station, covering the lanes of its lines.

        A track running through the station sets a position across it that the
        outline must cover. One line (or one each way) gives a circle; n
        parallel lines give a 1 x n capsule turned across them, whether they
        run straight or diagonally; a junction of crossing bundles gives a
        rounded box. Diagonal tracks turn the outline 45deg; if both kinds
        meet, it takes whichever frame fits the lanes more tightly.
        `at[line]` = (pixel point of that line at the station, runs touching it).
        Returns {"e1", "e2", "a0", "a1", "b0", "b1", "r"}: the rectangle
        [a0, a1] x [b0, b1] before rounding, in coordinates along e1 and e2.
        A 1 x n capsule may also carry "moves": {line: [pixel points]}, the
        points that line should pass through under the capsule instead of
        its own lane point (see _snap_to_pill)."""
        here = [at[li] for li in members if li in at]
        if not here:
            cx, cy = self._get_cell_pos(key[0], key[1])
            e1, e2 = self.FRAMES["square"][:2]
            a, b = _dot((cx, cy), e1), _dot((cx, cy), e2)
            return {"e1": e1, "e2": e2, "a0": a, "a1": a, "b0": b, "b1": b, "r": STATION_R}

        orients = {r.orient for _, runs in here for r in runs}
        square = bool(orients & {"H", "V"})
        diagonal = bool(orients & {"D", "A"})
        if square and diagonal:
            candidates = ["square", "diagonal"]
        else:
            candidates = ["diagonal"] if diagonal else ["square"]

        best = None
        for name in candidates:
            e1, e2, o1, o2 = self.FRAMES[name]
            if len(candidates) == 1:
                # a track pins down the coordinate along its own normal; the
                # other coordinate only follows from lines that cross it
                as_ = [_dot(p, e1) for p, runs in here if any(r.orient == o1 for r in runs)]
                bs = [_dot(p, e2) for p, runs in here if any(r.orient == o2 for r in runs)]
                if not as_:
                    as_ = [sum(_dot(p, e1) for p, _ in here) / len(here)]
                if not bs:
                    bs = [sum(_dot(p, e2) for p, _ in here) / len(here)]
            else:
                as_ = [_dot(p, e1) for p, _ in here]
                bs = [_dot(p, e2) for p, _ in here]
            shape = {"e1": e1, "e2": e2, "a0": min(as_), "a1": max(as_),
                     "b0": min(bs), "b1": max(bs), "r": STATION_R}
            area = (shape["a1"] - shape["a0"] + 2 * STATION_R) * (shape["b1"] - shape["b0"] + 2 * STATION_R)
            if best is None or area < best[0] - EPS:
                best = (area, shape)
        box = best[1]
        if len(here) < 2:
            return box  # a single line: a circle
        lines_here = [(li, at[li][0], at[li][1]) for li in members if li in at]
        if self._is_corner(key, lines_here):
            return box  # an n x m junction covering both bundles
        return self._snap_to_pill(key, lines_here) or box

    def _is_corner(self, key: tuple, lines_here: list) -> bool:
        """True where bundles turn a corner together: every line leaves
        through one of two neighbouring sides (90deg apart), with at least
        two lines on each. Such a junction gets a box n lanes by m lanes
        rather than a 1 x n capsule."""
        count: dict = {}
        for _, _, runs in lines_here:
            for d in self._exits(key, runs):
                count[d] = count.get(d, 0) + 1
        if len(count) != 2:
            return False
        d1, d2 = count
        return _dot(d1, d2) == 0 and min(count.values()) >= 2

    @staticmethod
    def _exits(key: tuple, runs: list[_Run]) -> set:
        """Grid directions in which a line leaves the station at `key`."""
        out = set()
        for r in runs:
            back = (-r.dir[0], -r.dir[1])
            if r.start == key:
                out.add(r.dir)
            elif r.end == key:
                out.add(back)
            else:  # carries straight through
                out.update((r.dir, back))
        return out

    def _pill_axes(self, key: tuple, lines_here: list) -> list[tuple]:
        """Capsule axes to try, best first, each as (axis, cross axis).

        A capsule faces its long sides toward the direction most of the
        station's lines leave in, so they all leave through a long side; the
        axis is then that direction's lane normal. Ties go to the track (both
        directions) more lines leave along, then to facing left/right, then
        up/down, so junctions look alike across the map."""
        count: dict = {}
        for _, _, runs in lines_here:
            for d in self._exits(key, runs):
                count[d] = count.get(d, 0) + 1
        per_orient: dict = {}
        for d, c in count.items():
            per_orient[_orient(d)] = per_orient.get(_orient(d), 0) + c
        preference = {"H": 3, "V": 2, "D": 1, "A": 0}
        ranked = sorted(count, key=lambda d: (count[d], per_orient[_orient(d)],
                                              preference[_orient(d)]), reverse=True)
        orients = []
        for d in ranked:
            if _orient(d) not in orients:
                orients.append(_orient(d))
        orients += [o for o in ("H", "V", "D", "A") if o not in orients]

        cross_of = {"H": NORMAL["V"], "V": NORMAL["H"], "D": NORMAL["A"], "A": NORMAL["D"]}
        return [(NORMAL[o], cross_of[o]) for o in orients]

    def _snap_to_pill(self, key: tuple, lines_here: list) -> dict:
        """A 1 x n capsule for a junction, turned as _pill_axes says.

        A line whose tracks here all cross the capsule needs no room beside
        it: it is rerouted to meet the capsule's centre line, so it runs in on
        its own lane, turns (or ends, or carries straight on) under the
        capsule along that centre line, and leaves on its own lane. A line
        with a track running along the capsule can't be moved that way; its
        lane must already sit near the centre line: within PILL_SNAP lanes if
        it carries straight on, or hidden under the capsule (TURN_SLACK) if
        it turns or ends here. Otherwise the next way round is tried, and if
        none fits the junction keeps its box, as where two bundles genuinely
        cross. `lines_here` = [(line, pixel point, runs touching it)].
        Returns None if no capsule fits."""
        strict = PILL_SNAP * LANE_STEP / 2.0
        centre = self._get_cell_pos(key[0], key[1])

        for axis, cross_axis in self._pill_axes(key, lines_here):
            pinned = []  # lines with a track along the capsule: (point, tolerance)
            free = []    # lines whose tracks all cross it: (line, point, runs)
            for li, p, runs in lines_here:
                if any(abs(_dot(r.dir, cross_axis)) <= EPS for r in runs):
                    passes_through = len(runs) == 2 and runs[0] is runs[1]
                    pinned.append((p, strict if passes_through else TURN_SLACK))
                else:
                    free.append((li, p, runs))
            if pinned:
                across = [_dot(p, cross_axis) for p, _ in pinned]
                mid = (max(across) + min(across)) / 2.0
                if any(abs(c - mid) > tol + EPS for c, (_, tol) in zip(across, pinned)):
                    continue
            else:
                mid = _dot(centre, cross_axis)

            moves = {}
            points = [p for p, _ in pinned]
            for li, p, runs in free:
                pts = []
                for k, r in enumerate(runs):
                    if k > 0 and r is runs[k - 1]:
                        continue  # carries straight on: one crossing point
                    # slide along this lane to the centre line
                    t = (mid - _dot(p, cross_axis)) / _dot(r.dir, cross_axis)
                    pts.append((p[0] + r.dir[0] * t, p[1] + r.dir[1] * t))
                moves[li] = pts
                points.extend(pts)
            along = [_dot(q, axis) for q in points]
            return {"e1": axis, "e2": cross_axis, "a0": min(along), "a1": max(along),
                    "b0": mid, "b1": mid, "r": STATION_R, "moves": moves}
        return None

    # ---------- drawing ----------

    def _line_path(self, verts_px: list[tuple], dirs: list[tuple], turns: list[float]) -> str:
        """SVG path for a whole line: straight legs joined by circular arcs
        (45deg, 90deg or 135deg). dirs[k] is the direction of leg k; turns[k]
        is the nominal radius at interior vertex k+1 (0 = square corner)."""
        n = len(verts_px)
        legs = [math.hypot(*_sub(verts_px[k + 1], verts_px[k])) for k in range(n - 1)]
        units = [_unit(d) for d in dirs]

        def tan_half(k: int) -> float:
            # an arc of radius r turning by angle t leaves each leg r*tan(t/2) early
            u_in, u_out = units[k], units[k + 1]
            angle = math.atan2(abs(_cross(u_in, u_out)), _dot(u_in, u_out))
            return math.tan(angle / 2.0)

        def avail(leg: int, other_vertex: int) -> float:
            # a leg is shared with the turn at its other end, unless that end
            # is the line's terminus or a square corner
            if other_vertex in (0, n - 1) or turns[other_vertex - 1] <= EPS:
                return legs[leg]
            return legs[leg] / 2.0

        radii = []
        for k, r in enumerate(turns):
            th = tan_half(k)
            if r <= EPS or th <= EPS:
                radii.append(0.0)
                continue
            setback = min(r * th, avail(k, k), avail(k + 1, k + 2))
            radii.append(max(0.0, setback / th))

        parts = [f"M {verts_px[0][0]:.3f},{verts_px[0][1]:.3f}"]
        for k, r in enumerate(radii):
            p = verts_px[k + 1]
            if dirs[k] == dirs[k + 1]:
                continue  # a station part-way along a straight stretch
            if r <= EPS:
                parts.append(f"L {p[0]:.3f},{p[1]:.3f}")
                continue
            u_in, u_out = units[k], units[k + 1]
            t = r * tan_half(k)
            t_in = (p[0] - u_in[0] * t, p[1] - u_in[1] * t)
            t_out = (p[0] + u_out[0] * t, p[1] + u_out[1] * t)
            sweep = 1 if _cross(u_in, u_out) > 0 else 0
            parts.append(f"L {t_in[0]:.3f},{t_in[1]:.3f}")
            parts.append(f"A {r:.3f},{r:.3f} 0 0 {sweep} {t_out[0]:.3f},{t_out[1]:.3f}")
        parts.append(f"L {verts_px[-1][0]:.3f},{verts_px[-1][1]:.3f}")
        return " ".join(parts)

    def _turn_radius(self, r_in: _Run, r_out: _Run) -> float:
        """Radius for a turn so lines turning together stay concentric: the
        outer lane gets a wider arc, the inner one a tighter arc."""
        u_in, u_out = _unit(r_in.dir), _unit(r_out.dir)
        # the side each run turns toward (the centre of the arc is that way)
        inner_in = _unit(_sub(u_out, (u_in[0] * _dot(u_out, u_in), u_in[1] * _dot(u_out, u_in))))
        back = (-u_in[0], -u_in[1])
        inner_out = _unit(_sub(back, (u_out[0] * _dot(back, u_out), u_out[1] * _dot(back, u_out))))
        outward_in = -_dot(r_in.lateral(), inner_in)
        outward_out = -_dot(r_out.lateral(), inner_out)
        return max(0.0, TURN_RADIUS + (outward_in + outward_out) / 2.0)

    def _draw_station(self, dwg: svgwrite.Drawing, shape: dict):
        r = shape["r"]
        e1, e2 = shape["e1"], shape["e2"]
        a0, a1, b0, b1 = shape["a0"], shape["a1"], shape["b0"], shape["b1"]

        def pt(a: float, b: float) -> tuple:
            return (a * e1[0] + b * e2[0], a * e1[1] + b * e2[1])

        style = {"fill": "white", "stroke": "black", "stroke_width": STATION_STROKE_W}
        if a1 - a0 <= EPS and b1 - b0 <= EPS:
            dwg.add(dwg.circle(center=pt(a0, b0), r=r, **style))
            return
        if e1 in ((1.0, 0.0), (0.0, 1.0)):
            x0, x1, y0, y1 = (a0, a1, b0, b1) if e1 == (1.0, 0.0) else (b0, b1, a0, a1)
            dwg.add(dwg.rect(insert=(x0 - r, y0 - r), size=(x1 - x0 + 2 * r, y1 - y0 + 2 * r),
                             rx=r, ry=r, **style))
            return
        # turned outline: four straight sides joined by quarter circles
        sweep = 1 if _cross(e1, e2) > 0 else 0
        corners = [
            (pt(a0, b0 - r), pt(a1, b0 - r), pt(a1 + r, b0)),
            (pt(a1 + r, b0), pt(a1 + r, b1), pt(a1, b1 + r)),
            (pt(a1, b1 + r), pt(a0, b1 + r), pt(a0 - r, b1)),
            (pt(a0 - r, b1), pt(a0 - r, b0), pt(a0, b0 - r)),
        ]
        start = corners[0][0]
        parts = [f"M {start[0]:.3f},{start[1]:.3f}"]
        for _, side_end, arc_end in corners:
            parts.append(f"L {side_end[0]:.3f},{side_end[1]:.3f}")
            parts.append(f"A {r:.3f},{r:.3f} 0 0 {sweep} {arc_end[0]:.3f},{arc_end[1]:.3f}")
        parts.append("Z")
        dwg.add(dwg.path(d=" ".join(parts), **style))

    def draw_metro(self, lines: list[Line], filename: str = "graph.svg"):
        width = self.GRID_SIZE[0] * self.cell_px + 2 * self.PADDING
        height = self.GRID_SIZE[1] * self.cell_px + 2 * self.PADDING

        dwg = svgwrite.Drawing(
            SVG_OUTPUT_PATH / filename,
            profile='tiny',
            size=(width, height),
            viewBox=f"0 0 {width} {height}",
        )

        station_groups = self._station_groups(lines)

        # structure: vertices, legs and straight runs per line
        line_verts: list[list[tuple]] = []
        line_runs: list[list[_Run]] = []
        line_leg_run: list[list[int]] = []
        all_runs: list[_Run] = []
        for i, line in enumerate(lines):
            own = {(v.location.x, v.location.y) for v in line.stations}
            verts = self._line_vertices(line, own)
            runs, leg_run = self._build_runs(verts, i) if len(verts) >= 2 else ([], [])
            line_verts.append(verts)
            line_runs.append(runs)
            line_leg_run.append(leg_run)
            all_runs.extend(runs)

        # one lane per straight run, ordered to avoid crossings
        conflicts = self._conflicts(all_runs, station_groups)
        comps = self._components(all_runs, conflicts)
        self._order_lanes(all_runs, comps, conflicts)

        # pixel position of every vertex of every line
        line_px: list[list[tuple]] = []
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

        # station shapes, centred on the lanes that serve them
        at_station: dict = {}
        station_vertex: dict = {}  # (station, line) -> index of the line's vertex there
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
        shapes = {
            key: self._station_shape(key, members, at_station.get(key, {}))
            for key, members in station_groups.items()
        }

        # where a capsule reroutes a line underneath it, the line passes
        # through those points instead of its lane point
        moved: dict = {}  # (line, vertex index) -> points
        for key, shape in shapes.items():
            for li, pts in shape.get("moves", {}).items():
                moved[(li, station_vertex[(key, li)])] = pts

        # lines: one continuous path each, running underneath the stations.
        # A turn at one of the line's own stations is a square corner, which
        # the station hides; elsewhere turns are arcs.
        for i, verts in enumerate(line_verts):
            if len(verts) < 2:
                continue
            runs, leg_run = line_runs[i], line_leg_run[i]
            own = {(v.location.x, v.location.y) for v in lines[i].stations}
            n = len(verts)
            pxs: list = []
            dirs: list = []
            corner: list = []  # turn radius at each point (ends ignored)
            for k in range(n):
                pts = moved.get((i, k), [line_px[i][k]])
                if k > 0:
                    dirs.append(runs[leg_run[k - 1]].dir)
                for j, q in enumerate(pts):
                    if j > 0:
                        dirs.append((0, 0))  # hop along a capsule's centre line
                    pxs.append(q)
                    if len(pts) > 1 or k in (0, n - 1) or verts[k] in own:
                        corner.append(0.0)
                    else:
                        corner.append(self._turn_radius(runs[leg_run[k - 1]], runs[leg_run[k]]))
            turns = corner[1:-1]
            d_str = self._line_path(pxs, dirs, turns)
            dwg.add(dwg.path(d=d_str, fill="none", stroke=self._get_color(i),
                             stroke_width=STROKE))

        # stations on top, one shape per location
        for key in station_groups:
            self._draw_station(dwg, shapes[key])

        dwg.save()
