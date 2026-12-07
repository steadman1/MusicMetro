import os
import sys
from math import sin
from random import sample, choice

absolute_path = os.path.abspath(os.path.join(os.path.dirname(__file__)))
sys.path.append(absolute_path)

from Edge import Edge
from Vertex import Vertex, VertexType
from Lines import Line, Segment
from Point import Point
from MagnetismPathfinder import MagnetismPathfinder

# create stations given (or not given) location
# ^ use PCA or MDS to place points given a similarity vector
# create lines given stations locations
# create Segments between stations with edges, corners, etc.
# handle segment magnetism: creation, modification (anchor point updates)
#
class MetroCoordinator:
    def __init__(
        self,
        stations: list[Vertex],
        GRID_SIZE: tuple[int, int],
        LINE_COUNT: int = 6
    ) -> None:
        self.stations: list[Vertex] = stations
        self.lines: list[Line] = []

        self.GRID_SIZE = GRID_SIZE
        self.LINE_COUNT = LINE_COUNT

    @classmethod
    def from_lines(
        cls,
        stations: list[Vertex],
        lines: list[Line],
        GRID_SIZE: tuple[int, int],
        LINE_COUNT: int
    ):
        coordinator = cls(stations, GRID_SIZE, LINE_COUNT)
        coordinator.lines = lines
        return coordinator

    # generate clusters using k-means
    def _get_clusters(self, vertices: list[Vertex], cluster_count: int, iterations: int = 10) -> list[list[Vertex]]:
        if not vertices or cluster_count <= 0:
            return []
        if cluster_count >= len(vertices):
            return [[v] for v in vertices]

        centroids = [v.location for v in sample(vertices, cluster_count)]

        clusters: list[list[Vertex]] = [[] for _ in range(cluster_count)]

        for _ in range(iterations):
            clusters = [[] for _ in range(cluster_count)]

            for vertex in vertices:
                best_centroid_idx = 0
                min_cost = float('inf')

                for i, centroid_loc in enumerate(centroids):
                    cost = self._edge_cost(vertex.location, centroid_loc)
                    if cost < min_cost:
                        min_cost = cost
                        best_centroid_idx = i

                clusters[best_centroid_idx].append(vertex)

            for i in range(cluster_count):
                if not clusters[i]:
                    centroids[i] = choice(vertices).location
                    continue

                avg_x = sum(v.location.x for v in clusters[i]) / len(clusters[i])
                avg_y = sum(v.location.y for v in clusters[i]) / len(clusters[i])
                centroids[i] = Point(avg_x, avg_y)

        return clusters

    # define costs for each line
    def _edge_cost(self, start: Point, end: Point) -> float:
        edge = Edge(start, end)
        distance = edge.get_length()
        four_gonality = abs(sin(4 * edge.get_angle_rad()))

        # prioritize lines that have angle 0/180deg, 45/135/225/315deg, 90/270deg
        return distance * (1 + four_gonality)

    def _calculate_lines_efficiency(self, lines: list[Line]) -> float:
        result = 0
        for line in lines:
            for segment in line.segments:
                if segment.edges:
                    result += self._edge_cost(segment.edges[0].start, segment.edges[0].end)
        return result

    def _are_stations_connected(self, v1: Vertex, v2: Vertex) -> bool:
        for line in self.lines:
            if v1 in line.stations and v2 in line.stations:
                return True
        return False

    def _get_closest_unconnected_station(self, vertex: Vertex) -> Vertex:
        """Find the station not already connected to vertex, nearest by cost."""
        if not self.stations:
            raise ValueError("No stations available in MetroCoordinator.")

        closest_station = None
        min_cost = float('inf')

        for station in self.stations:
            if station.location == vertex.location:
                continue
            if self._are_stations_connected(station, vertex):
                continue

            current_cost = self._edge_cost(vertex.location, station.location)

            if current_cost < min_cost:
                min_cost = current_cost
                closest_station = station

        if closest_station is None:
            # All stations are connected; fall back to the nearest station regardless.
            for station in self.stations:
                if station.location == vertex.location:
                    continue
                current_cost = self._edge_cost(vertex.location, station.location)
                if current_cost < min_cost:
                    min_cost = current_cost
                    closest_station = station
        return closest_station

    def _order_line_stations(self, stations: list[Vertex]) -> list[Vertex]:
        """Order stations along a line so it doesn't branch.

        Greedy nearest-neighbour chain starting from the lowest-leftmost station.
        This avoids the MST branching problem: each station has at most one
        predecessor and one successor, so the line is a simple chain.
        """
        if len(stations) <= 2:
            return list(stations)

        remaining = list(stations)
        # Start from the station with the smallest (x, y) — keeps lines anchored.
        start = min(remaining, key=lambda s: (s.location.x, s.location.y))
        ordered = [start]
        remaining.remove(start)

        while remaining:
            last = ordered[-1]
            best = None
            best_cost = float('inf')
            for s in remaining:
                cost = self._edge_cost(last.location, s.location)
                if cost < best_cost:
                    best_cost = cost
                    best = s
            ordered.append(best)
            remaining.remove(best)

        return self._untangle_order(ordered)

    def _untangle_order(self, ordered: list[Vertex]) -> list[Vertex]:
        """2-opt pass over the chain: reverse any stretch whose reversal makes
        the chain cheaper. Greedy nearest-neighbour chains often double back
        across themselves; removing those zig-zags removes most places where a
        line would have to cross its own track. The first station stays first."""
        n = len(ordered)
        if n < 4:
            return ordered
        cost = lambda a, b: self._edge_cost(a.location, b.location)
        improved = True
        passes = 0
        while improved and passes < 50:
            improved = False
            passes += 1
            for i in range(1, n - 1):
                for j in range(i + 1, n):
                    before = cost(ordered[i - 1], ordered[i])
                    after = cost(ordered[i - 1], ordered[j])
                    if j + 1 < n:
                        before += cost(ordered[j], ordered[j + 1])
                        after += cost(ordered[i], ordered[j + 1])
                    if after < before - 1e-9:
                        ordered[i:j + 1] = reversed(ordered[i:j + 1])
                        improved = True
        return ordered

    def _collect_line_edges(self, exclude_line: Line = None) -> list[Edge]:
        """All edges of all lines (used for overlap discount in subsequent pathfinding)."""
        edges: list[Edge] = []
        for line in self.lines:
            if line is exclude_line:
                continue
            for seg in line.segments:
                edges.extend(seg.edges)
        return edges

    def _add_segment_to_line(self, line: Line, start_station: Vertex, end_station: Vertex, magnetism: float):
        """Path-find between two stations and add the resulting segment to the line.

        The segment is appended to the line's chain (stations already contain both
        stations in the correct order).
        """
        own_edges: list[Edge] = []
        for seg in line.segments:
            own_edges.extend(seg.edges)

        other_edges = self._collect_line_edges(exclude_line=line)

        own_stations = [st.location for st in line.stations
                        if st is not start_station and st is not end_station]
        pathfinder = MagnetismPathfinder(other_edges, own_edges, self.GRID_SIZE, own_stations)
        path_points = pathfinder.find_path(start_station.location, end_station.location, magnetism)
        new_edges, new_corners = MagnetismPathfinder.process_path_into_segment_data(path_points)

        if not new_edges:
            return None

        # Vertices: corners + the two endpoint stations
        vertices = list(new_corners) + [start_station, end_station]
        seg = Segment.from_chain(new_edges, vertices)
        line.add_segment(seg)
        return seg

    def populate_lines(self, magnetism: float):
        clusters: list[list[Vertex]] = self._get_clusters(self.stations, self.LINE_COUNT)

        # Build each cluster as a simple chain (no MST branching).
        # self.lines is updated incrementally so pathfinding for later lines
        # sees the tracks of earlier lines and can overlap them.
        self.lines = []

        for cluster in clusters:
            ordered = self._order_line_stations(cluster)
            line = Line(ordered)

            # Publish the line to self.lines BEFORE building its segments so
            # that later pathfinding calls see this line's edges as "other" edges.
            self.lines.append(line)

            for i in range(len(ordered) - 1):
                self._add_segment_to_line(line, ordered[i], ordered[i + 1], magnetism)

        # Connect lines together (direct + indirect), ignoring already-connected stations.
        self._connect_subgraphs(magnetism)

        # A line that runs through a station stops there.
        self._adopt_passed_stations()

        return

    def _adopt_passed_stations(self):
        """Add to each line every station its track passes through but that
        it doesn't yet serve, so it visits that station instead of running
        past it."""
        by_location = {(int(st.location.x), int(st.location.y)): st for st in self.stations}
        for line in self.lines:
            served = {id(st) for st in line.stations}
            for seg in line.segments:
                for edge in seg.edges:
                    for key in edge.rasterize_unit_segments():
                        for cell in key:
                            st = by_location.get(cell)
                            if st is not None and id(st) not in served:
                                line.stations.append(st)
                                served.add(id(st))

    def _connect_subgraphs(self, magnetism: float):
        """Ensure all lines are connected into a single graph.

        Direct connections: for each line, find the closest unconnected station
        and extend the chain with a connecting segment.
        Indirect connections: a line is considered connected if any of its
        stations is in the connected component of the first line.
        """
        def get_connected_component(start_line: Line) -> set:
            """BFS over segments to find all stations connected to start_line."""
            adjacency: dict = {}
            for line in self.lines:
                for seg in line.segments:
                    s_start, s_end = seg.get_station_endpoints()
                    if s_start is None or s_end is None:
                        continue
                    adjacency.setdefault(s_start, set()).add(s_end)
                    adjacency.setdefault(s_end, set()).add(s_start)
            if not start_line.stations:
                return set()
            start = start_line.stations[0]
            visited = {start}
            queue = [start]
            while queue:
                cur = queue.pop()
                for nxt in adjacency.get(cur, set()):
                    if nxt not in visited:
                        visited.add(nxt)
                        queue.append(nxt)
            return visited

        if not self.lines:
            return

        # Keep extending until every line has a station in the connected component.
        max_iterations = len(self.lines) * 4 + 4
        for _ in range(max_iterations):
            connected = get_connected_component(self.lines[0])

            # Find lines with no station in the connected component
            disconnected_lines = []
            for line in self.lines:
                if not line.stations:
                    continue
                if not any(st in connected for st in line.stations):
                    disconnected_lines.append(line)

            if not disconnected_lines:
                return

            # Connect the first disconnected line to the connected component.
            line = disconnected_lines[0]

            # Find the station in this line closest to the connected component
            best_self = None
            best_self_cost = float('inf')
            best_connected = None
            best_total = float('inf')

            for st in line.stations:
                for other_st in connected:
                    cost = self._edge_cost(st.location, other_st.location)
                    if cost < best_total:
                        best_total = cost
                        best_self = st
                        best_connected = other_st

            if best_self is None:
                return

            # Extend the line's chain with a connecting segment.
            # Find which end of the line the best_self station belongs to (head/tail)
            # and attach the connection at that end.
            ordered = line.get_ordered_stations()
            if ordered and ordered[0] == best_self:
                # Attach at the head: insert the connected station as a new head.
                seg = self._add_segment_to_line(line, best_connected, best_self, magnetism)
                if seg is not None:
                    # Move the new segment to the front of the chain
                    line.segments.remove(seg)
                    line.segments.insert(0, seg)
                    # Prepend the new head station to the line's station list
                    if best_connected not in line.stations:
                        line.stations.insert(0, best_connected)
                    else:
                        # Rebuild: remove best_connected and re-insert at head
                        line.stations = [best_connected] + [s for s in line.stations if s is not best_connected]
            elif ordered and ordered[-1] == best_self:
                # Attach at the tail: extend the chain
                self._add_segment_to_line(line, best_self, best_connected, magnetism)
                if best_connected not in line.stations:
                    line.stations = ordered + [best_connected]
                else:
                    # Rebuild: remove best_connected and re-append at tail
                    line.stations = [s for s in line.stations if s is not best_connected] + [best_connected]
            else:
                # best_self is in the middle; attach at the tail for simplicity
                tail = ordered[-1] if ordered else best_self
                # If tail is already connected, use head instead
                if tail in connected:
                    head = ordered[0] if ordered else best_self
                    seg = self._add_segment_to_line(line, best_connected, head, magnetism)
                    if seg is not None:
                        line.segments.remove(seg)
                        line.segments.insert(0, seg)
                    if best_connected not in line.stations:
                        line.stations.insert(0, best_connected)
                    else:
                        line.stations = [best_connected] + [s for s in line.stations if s is not best_connected]
                else:
                    self._add_segment_to_line(line, tail, best_connected, magnetism)
                    if best_connected not in line.stations:
                        line.stations = ordered + [best_connected]
                    else:
                        line.stations = [s for s in line.stations if s is not best_connected] + [best_connected]
