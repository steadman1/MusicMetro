import os
import sys
import math
from typing import Optional

absolute_path = os.path.abspath(os.path.join(os.path.dirname(__file__)))
sys.path.append(absolute_path)

from Edge import Edge
from Point import Point
from Direction import Direction
from Vertex import Vertex, VertexType

# a chain of edges and vertices (that are not stations !!) between two stations
class Segment:
    def __init__(
        self,
        edge: Edge,
        vertices: list[Vertex],
        split_edge: bool = True,
        edges: Optional[list[Edge]] = None,
    ) -> None:
        self.vertices: list[Vertex] = list(vertices)

        if edges is not None:
            # Multi-edge chain: edges may be passed directly.
            self.edges: list[Edge] = list(edges)
            return

        if split_edge:
            corner, edges = self.split_edge(edge)
            self.edges: list[Edge] = edges
            if corner:
                self.vertices = list(self.vertices) + [corner]
        else:
            self.edges = [edge]

    @classmethod
    def from_stations(cls, s1: Vertex, s2: Vertex):
        edge = Edge(s1.location, s2.location)
        return cls(edge, [s1, s2])

    @classmethod
    def from_chain(cls, edges: list[Edge], vertices: list[Vertex]) -> 'Segment':
        """Build a segment from an explicit list of edges (a multi-edge chain)."""
        if not edges:
            return cls(Edge(Point(0, 0), Point(0, 0)), list(vertices), edges=[])
        return cls(edges[0], list(vertices), edges=list(edges))

    def get_vertices(self, type: VertexType) -> list[Vertex]:
        return list(filter(lambda x: x.type.value == type.value, self.vertices))

    def split_edge(self, edge: Edge) -> tuple[Optional[Vertex], list[Edge]]:
        edges = [
            Edge(
                Point(edge.start.x, edge.start.y),
                Point(edge.start.x, edge.end.y)
            ),
            Edge(
                Point(edge.start.x, edge.end.y),
                Point(edge.end.x, edge.end.y)
            )
        ]
        corner = Vertex(
            VertexType.CORNER,
            Point(edge.start.x, edge.end.y),
            edges=edges
        )
        return (corner, edges)

    def get_trimmed_edges(self) -> list[Edge]:
        if not self.vertices:
            return list(self.edges)

        corners = self.get_vertices(VertexType.CORNER)
        trimmed_edges: list[Edge] = []

        for edge in self.edges:
            start_vertex = next((v for v in corners if v.location == edge.start), None)
            r_start = start_vertex.get_radius() if start_vertex else 0

            end_vertex = next((v for v in corners if v.location == edge.end), None)
            r_end = end_vertex.get_radius() if end_vertex else 0

            dx = edge.end.x - edge.start.x
            dy = edge.end.y - edge.start.y
            length = math.sqrt(dx ** 2 + dy ** 2)

            if length == 0:
                continue

            ux, uy = dx / length, dy / length

            new_start = Point(edge.start.x + ux * r_start, edge.start.y + uy * r_start)
            new_end = Point(edge.end.x - ux * r_end, edge.end.y - uy * r_end)

            trimmed_edges.append(Edge(new_start, new_end))

        return trimmed_edges

    def get_outgoing_direction(self) -> Direction:
        if len(self.edges) > 0:
            return self.edges[-1].direction
        return Direction.UNKNOWN

    def get_points(self) -> list[Point]:
        """Ordered list of grid points that make up this segment (start of first edge to end of last edge)."""
        if not self.edges:
            return []
        points: list[Point] = [Point(self.edges[0].start.x, self.edges[0].start.y)]
        for edge in self.edges:
            points.append(Point(edge.end.x, edge.end.y))
        return points

    def get_station_endpoints(self) -> tuple[Optional[Vertex], Optional[Vertex]]:
        """Return the first and last station vertices, if any."""
        stations = [v for v in self.vertices if v.type.value == VertexType.STATION.value]
        if not stations:
            return None, None
        return stations[0], stations[-1]

# a metro line with stations and segments
class Line:
    def __init__(self, stations: list['Vertex']) -> None:
        self.stations: list['Vertex'] = list(stations)
        self.segments: list[Segment] = []

    def add_segment(self, segment: Segment):
        self.segments.append(segment)
        for vertex in segment.vertices:
            if vertex.type.value == VertexType.STATION.value and vertex not in self.stations:
                self.stations.append(vertex)

    def get_ordered_stations(self) -> list['Vertex']:
        """Stations ordered along the line by following segment chains.

        Falls back to original insertion order if the line isn't a simple chain.
        """
        if not self.segments:
            return list(self.stations)

        # Build adjacency: station -> (next_station)
        # Use segment endpoints (first/last stations) as chain links.
        links: dict = {}
        for seg in self.segments:
            s_start, s_end = seg.get_station_endpoints()
            if s_start is None or s_end is None:
                continue
            if s_start not in links:
                links[s_start] = s_end
            else:
                # branching - keep first link; this shouldn't happen for well-built lines
                pass

        # Find the head: a station with no predecessor
        predecessors = set(links.values())
        head = None
        for st in self.stations:
            if st not in predecessors:
                head = st
                break
        if head is None:
            # cycle - start from first station
            head = self.stations[0]

        ordered: list = []
        seen: set = set()
        current = head
        while current is not None and current not in seen:
            ordered.append(current)
            seen.add(current)
            current = links.get(current)
        return ordered if ordered else list(self.stations)
