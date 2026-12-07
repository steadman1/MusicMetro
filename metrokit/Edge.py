import os
import sys
from math import sqrt, atan2

absolute_path = os.path.abspath(os.path.join(os.path.dirname(__file__)))
sys.path.append(absolute_path)

from Direction import Direction
from Point import Point

# a single edge between two vertices
class Edge:
    def __init__(self, start: Point, end: Point) -> None:
        self.start = start
        self.end = end
        
        if start.y == end.y:
            self.direction = Direction.NORTH_SOUTH_BI
        elif start.x == end.x:
            self.direction = Direction.WEST_EAST_BI
        elif (end.x - start.x) == (end.y - start.y):
            self.direction = Direction.NORTH_WEST_BI
        elif (end.x - start.x) == -(end.y - start.y):
            self.direction = Direction.NORTH_EAST_BI
        else:
            self.direction = Direction.UNKNOWN
            # raise Exception("Invalid edge start, end pair")
    
    def __eq__(self, other) -> bool:
        return self.start == other.start and self.end == other.end
    
    def __str__(self) -> str:
        return f"({self.start.x}, {self.start.y})->({self.end.x}, {self.end.y}), len: {self.get_length()}, angle: {self.get_angle_rad()}"
    
    def trim_length(self, trim_amount: float, ) -> None:
        # using direction, and/or start, end positions subtract from start.x, start.y or end.x, end.y
        pass
    
    def get_direction(self) -> Direction:
        return self.direction
    
    def get_length(self) -> float:
        return sqrt( pow(self.end.x - self.start.x, 2) + pow(self.start.y - self.end.y, 2) )
    
    def get_angle_rad(self) -> float:
        return atan2(self.end.y - self.start.y, self.end.x - self.start.x)
    def get_unit(self):
        """Return (ux, uy) unit vector along this edge, or (0, 0) if degenerate."""
        dx = self.end.x - self.start.x
        dy = self.end.y - self.start.y
        length = sqrt(dx * dx + dy * dy)
        if length == 0:
            return (0.0, 0.0)
        return (dx / length, dy / length)

    def is_cardinal(self) -> bool:
        """True if the edge is axis-aligned (horizontal or vertical)."""
        return self.start.x == self.end.x or self.start.y == self.end.y

    def rasterize_unit_segments(self):
        """Yield unit-segment keys (sorted tuple of two points) along the edge.

        Assumes grid-aligned edges: horizontal, vertical or 45deg diagonal. Each key is ((x1, y1), (x2, y2)) with points sorted.
        """
        x1, y1 = int(self.start.x), int(self.start.y)
        x2, y2 = int(self.end.x), int(self.end.y)
        dx = 1 if x2 > x1 else -1 if x2 < x1 else 0
        dy = 1 if y2 > y1 else -1 if y2 < y1 else 0
        cx, cy = x1, y1
        while (cx != x2 or cy != y2):
            nx, ny = cx + dx, cy + dy
            yield tuple(sorted(((cx, cy), (nx, ny))))
            cx, cy = nx, ny
