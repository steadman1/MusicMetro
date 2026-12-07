import heapq
from math import sqrt
from typing import Set, Tuple, List
import os
import sys

absolute_path = os.path.abspath(os.path.join(os.path.dirname(__file__)))
sys.path.append(absolute_path)

from Point import Point
from Edge import Edge
from Vertex import Vertex, VertexType

class MagnetismPathfinder:
    """A* pathfinder that understands shared tracks.

    Cost model per unit step:
      - Same-line edge  -> HIGH cost (avoid branching/self-intersection)
      - Other-line edge -> LOW cost  ("less weight per unit of distance")
                          to incentivize overlapping existing tracks
      - Empty edge      -> base cost

    Steps go in 8 directions (horizontal, vertical and 45deg diagonal); a
    diagonal step costs sqrt(2) times as much, and bends cost a little extra.
    Diagonal steps also pay DIAGONAL_PENALTY unless they run straight along
    the 45deg line between two diagonally aligned stations.

    Stepping onto any cell the line already uses (crossing it, touching it or
    retracing it) costs SELF_TOUCH_PENALTY extra, so the search will take a
    detour of up to that many cells to keep the line from meeting itself.
    """

    SELF_TOUCH_PENALTY = 30.0

    # Lines may run horizontally, vertically or at 45deg. A diagonal step is
    # sqrt(2) long, so it costs that much more than a straight one.
    DIRECTIONS = [(1, 0), (1, 1), (0, 1), (-1, 1), (-1, 0), (-1, -1), (0, -1), (1, -1)]
    DIAGONAL_LENGTH = sqrt(2)

    # Bends cost extra so paths don't zig-zag between straight and diagonal
    # steps. A turn sharper than 90deg (a 45deg hairpin) is never taken.
    BEND_45_PENALTY = 0.5
    BEND_90_PENALTY = 1.0

    # Diagonal track is (almost) only for stations that line up diagonally.
    # Every diagonal step pays this extra, except along the straight 45deg
    # line between two such stations, so other paths go diagonal only when
    # there is no reasonable horizontal/vertical route.
    DIAGONAL_PENALTY = 4.0

    def __init__(self, other_edges: List[Edge], own_edges: List[Edge], grid_size: Tuple[int, int],
                 own_stations: List[Point] = ()):
        self.width, self.height = grid_size

        # Unit-segment keys (sorted tuple of two points)
        self.other_segments: Set[Tuple[Tuple[int, int], Tuple[int, int]]] = set()
        self.own_segments: Set[Tuple[Tuple[int, int], Tuple[int, int]]] = set()
        # Grid cells the line already passes through.
        self.own_nodes: Set[Tuple[int, int]] = set()

        self._rasterize(other_edges, self.other_segments, None)
        self._rasterize(own_edges, self.own_segments, self.own_nodes)
        # The line's other stations count too, even before they are connected,
        # so a segment doesn't run through a station the line visits later.
        self.own_nodes.update((int(p.x), int(p.y)) for p in own_stations)

    def _rasterize(self, edges: List[Edge], target: Set, nodes: Set = None):
        for edge in edges:
            for key in edge.rasterize_unit_segments():
                target.add(key)
                if nodes is not None:
                    nodes.update(key)

    def _heuristic(self, a: Tuple[int, int], b: Tuple[int, int]) -> float:
        # Octile distance: diagonal steps first, then straight ones.
        dx, dy = abs(a[0] - b[0]), abs(a[1] - b[1])
        return max(dx, dy) + (self.DIAGONAL_LENGTH - 1) * min(dx, dy)

    @staticmethod
    def _bend(d1: Tuple[int, int], d2: Tuple[int, int]) -> int:
        """Angle between two step directions, in multiples of 45deg (0-4)."""
        i = MagnetismPathfinder.DIRECTIONS.index(d1)
        j = MagnetismPathfinder.DIRECTIONS.index(d2)
        k = abs(i - j) % 8
        return min(k, 8 - k)

    def find_path(self, start: Point, end: Point, magnetism_factor: float) -> List[Point]:
        """A* search over grid points, stepping in any of 8 directions.

        magnetism_factor in [0, 1]: higher => stronger discount for overlapping
        other lines' tracks (the path prefers riding shared tracks).
        """
        start_node = (int(start.x), int(start.y))
        target_node = (int(end.x), int(end.y))

        # If the two stations sit on a common 45deg line, steps along that
        # line are diagonal steps without the penalty.
        span_x = target_node[0] - start_node[0]
        span_y = target_node[1] - start_node[1]
        inline_dir = None
        if span_x != 0 and abs(span_x) == abs(span_y):
            inline_dir = ((span_x > 0) - (span_x < 0), (span_y > 0) - (span_y < 0))

        def on_inline(node: Tuple[int, int]) -> bool:
            return ((node[0] - start_node[0]) * inline_dir[1]
                    == (node[1] - start_node[1]) * inline_dir[0])

        # Search state is (grid point, direction of the step that reached it),
        # so bends can be priced.
        start_state = (start_node, None)
        open_set = [(0.0, 0.0, start_state, [Point(start_node[0], start_node[1])])]
        visited: Set = set()

        base_cost = 1.0
        # Overlap discount: M=1 => cost 0.06 (heavily preferred); M=0 => 1.0
        overlap_cost = base_cost * (1.0 - (magnetism_factor * 0.94))
        own_cost = base_cost * 9.0          # avoid own-line edges (no branching/looping)

        while open_set:
            f, g, state, path = heapq.heappop(open_set)
            current, last_dir = state

            if current == target_node:
                return path

            if state in visited:
                continue
            visited.add(state)

            for step in self.DIRECTIONS:
                bend = 0 if last_dir is None else self._bend(last_dir, step)
                if bend > 2:
                    continue  # no hairpins

                nx, ny = current[0] + step[0], current[1] + step[1]
                next_node = (nx, ny)
                if nx < 0 or ny < 0 or nx >= self.width or ny >= self.height:
                    continue
                next_state = (next_node, step)
                if next_state in visited:
                    continue

                diagonal = step[0] != 0 and step[1] != 0
                segment_key = tuple(sorted((current, next_node)))

                if segment_key in self.own_segments:
                    step_cost = own_cost
                elif segment_key in self.other_segments:
                    step_cost = overlap_cost
                else:
                    step_cost = base_cost
                if diagonal:
                    step_cost *= self.DIAGONAL_LENGTH
                    if not (step == inline_dir and on_inline(current)):
                        step_cost += self.DIAGONAL_PENALTY

                # Keep the line from crossing, touching or retracing itself.
                if next_node in self.own_nodes and next_node != target_node:
                    step_cost += self.SELF_TOUCH_PENALTY
                # Two diagonals through the same cell cross between grid points.
                if diagonal:
                    crossing = tuple(sorted(((nx, current[1]), (current[0], ny))))
                    if crossing in self.own_segments:
                        step_cost += self.SELF_TOUCH_PENALTY

                if bend == 1:
                    step_cost += self.BEND_45_PENALTY
                elif bend == 2:
                    step_cost += self.BEND_90_PENALTY

                new_g = g + step_cost
                new_f = new_g + self._heuristic(next_node, target_node)
                new_path = path + [Point(nx, ny)]
                heapq.heappush(open_set, (new_f, new_g, next_state, new_path))

        return [start, end]

    @staticmethod
    def points_to_edges(path: List[Point]) -> List[Edge]:
        if len(path) < 2:
            return []
        edges = []
        segment_start = path[0]
        if len(path) == 2:
            return [Edge(path[0], path[1])]

        last_dx = path[1].x - path[0].x
        last_dy = path[1].y - path[0].y

        for i in range(2, len(path)):
            curr = path[i]
            prev = path[i - 1]
            dx = curr.x - prev.x
            dy = curr.y - prev.y
            if dx != last_dx or dy != last_dy:
                edges.append(Edge(segment_start, prev))
                segment_start = prev
                last_dx = dx
                last_dy = dy

        edges.append(Edge(segment_start, path[-1]))
        return edges

    @staticmethod
    def process_path_into_segment_data(path: List[Point]) -> Tuple[List[Edge], List[Vertex]]:
        if len(path) < 2:
            return [], []

        edges: List[Edge] = []
        corners: List[Vertex] = []

        segment_start = path[0]
        last_dx, last_dy = 0, 0
        for i in range(1, len(path)):
            dx = path[i].x - path[i - 1].x
            dy = path[i].y - path[i - 1].y
            if dx != 0 or dy != 0:
                last_dx, last_dy = dx, dy
                break

        for i in range(2, len(path)):
            curr = path[i]
            prev = path[i - 1]
            dx = curr.x - prev.x
            dy = curr.y - prev.y
            if dx != last_dx or dy != last_dy:
                incoming_edge = Edge(segment_start, prev)
                edges.append(incoming_edge)
                corner = Vertex(VertexType.CORNER, prev, edges=[incoming_edge])
                corners.append(corner)
                segment_start = prev
                last_dx = dx
                last_dy = dy

        final_edge = Edge(segment_start, path[-1])
        edges.append(final_edge)

        if corners:
            corners[-1].add_edge(final_edge)

        for i, corner in enumerate(corners):
            if i + 1 < len(edges):
                if edges[i + 1] not in corner.edges:
                    corner.add_edge(edges[i + 1])

        return edges, corners
