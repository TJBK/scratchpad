// Pure 2D geometry utilities with no Foundry globals, allowing standalone unit testing in Node.
// All points are represented as [x, y] coordinate tuples.

export function bounds(points) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of points) {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

/**
 * Smooth a polyline using Chaikin's corner-cutting algorithm while preserving its endpoints.
 */
export function chaikin(points, iterations = 2) {
  let smoothed = points;
  for (let step = 0; step < iterations && smoothed.length > 2; step++) {
    const nextPoints = [smoothed[0]];
    for (let i = 0; i < smoothed.length - 1; i++) {
      const [ax, ay] = smoothed[i];
      const [bx, by] = smoothed[i + 1];
      nextPoints.push(
        [0.75 * ax + 0.25 * bx, 0.75 * ay + 0.25 * by],
        [0.25 * ax + 0.75 * bx, 0.25 * ay + 0.75 * by]
      );
    }
    nextPoints.push(smoothed.at(-1));
    smoothed = nextPoints;
  }
  return smoothed;
}

export function distanceToSegment(point, segStart, segEnd) {
  const dx = segEnd[0] - segStart[0];
  const dy = segEnd[1] - segStart[1];
  const lengthSq = dx * dx + dy * dy;
  const t = lengthSq
    ? Math.max(0, Math.min(1, ((point[0] - segStart[0]) * dx + (point[1] - segStart[1]) * dy) / lengthSq))
    : 0;
  return Math.hypot(point[0] - (segStart[0] + t * dx), point[1] - (segStart[1] + t * dy));
}

export function distanceToPolyline(point, polyline) {
  let min = Infinity;
  for (let i = 1; i < polyline.length; i++) {
    min = Math.min(min, distanceToSegment(point, polyline[i - 1], polyline[i]));
  }
  return min;
}

/**
 * Iterative Ramer-Douglas-Peucker polyline simplification.
 */
export function simplify(points, tolerance) {
  if (points.length < 3) return points.slice();

  const keep = new Uint8Array(points.length);
  keep[0] = keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];

  while (stack.length > 0) {
    const [start, end] = stack.pop();
    let maxDist = 0;
    let splitIndex = -1;

    for (let i = start + 1; i < end; i++) {
      const dist = distanceToSegment(points[i], points[start], points[end]);
      if (dist > maxDist) {
        maxDist = dist;
        splitIndex = i;
      }
    }

    if (maxDist > tolerance) {
      keep[splitIndex] = 1;
      stack.push([start, splitIndex], [splitIndex, end]);
    }
  }

  return points.filter((_, i) => keep[i]);
}

const lerpPoint = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];

/**
 * Parametric interval [tEnter, tExit] in [0, 1] where segment (a -> b) lies inside circle (center, radius).
 */
function circleIntersectionInterval(a, b, center, radius) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const fx = a[0] - center[0];
  const fy = a[1] - center[1];

  const A = dx * dx + dy * dy;
  const C = fx * fx + fy * fy - radius * radius;
  if (A === 0) return C < 0 ? [0, 1] : null;

  const B = 2 * (fx * dx + fy * dy);
  const discriminant = B * B - 4 * A * C;
  if (discriminant <= 0) return null;

  const root = Math.sqrt(discriminant);
  const tEnter = Math.max(0, (-B - root) / (2 * A));
  const tExit = Math.min(1, (-B + root) / (2 * A));
  return tEnter < tExit ? [tEnter, tExit] : null;
}

/**
 * Cut a circle out of a polyline and return the surviving pieces.
 * Returns `[points]` (same reference) if the circle misses the line completely.
 */
export function eraseCircle(points, center, radius) {
  if (points.length < 2) return [points];

  const pieces = [];
  let current = [];
  let touched = false;

  const flush = () => {
    if (current.length >= 2) pieces.push(current);
    current = [];
  };

  if (Math.hypot(points[0][0] - center[0], points[0][1] - center[1]) < radius) {
    touched = true;
  } else {
    current.push(points[0]);
  }

  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    const hit = circleIntersectionInterval(a, b, center, radius);

    if (!hit) {
      if (current.length === 0) current.push(a);
      current.push(b);
      continue;
    }

    touched = true;
    if (hit[0] > 0) current.push(lerpPoint(a, b, hit[0]));
    flush();
    if (hit[1] < 1) current = [lerpPoint(a, b, hit[1]), b];
  }

  flush();
  return touched ? pieces : [points];
}

export function erasePath(polylines, eraserPath, radius) {
  for (const center of eraserPath) {
    polylines = polylines.flatMap(line => eraseCircle(line, center, radius));
  }
  return polylines;
}

/**
 * Erase marks ({ r, p: [x0, y0, x1, y1, ...] }, relative to a drawing's origin) moved by (dx, dy),
 * keeping only those that reach `box`, which is in the new coordinates.
 */
export function shiftMarks(marks, dx, dy, box) {
  const out = [];
  for (const { r, p } of marks ?? []) {
    const q = p.map((v, i) => Math.round((v + (i % 2 ? dy : dx)) * 10) / 10);
    const pts = [];
    for (let i = 0; i + 1 < q.length; i += 2) pts.push([q[i], q[i + 1]]);
    // Test the mark's segments, not just its vertices: a simplified straight sweep can have both ends outside.
    const grown = { minX: box.minX - r, minY: box.minY - r, maxX: box.maxX + r, maxY: box.maxY + r };
    const hit = pts.some(pt => inBox(pt, grown)) ||
      pts.slice(1).some((b, i) => segmentHitsBox(pts[i], b, grown));
    if (hit) out.push({ r, p: q });
  }
  return out;
}

/**
 * Erase marks scaled to a drawing's current size. Each records the size it was made at (`s`), since
 * resizing a drawing scales its points but not its flags. Marks without one are taken to fit already.
 */
export function fitMarks(marks, { width, height }) {
  return (marks ?? []).map(({ r, p, s = [width, height] }) => {
    // Sizes of 1 or less are the padding of a flat line, not a size to scale from.
    const sx = s[0] > 1 ? width / s[0] : 1;
    const sy = s[1] > 1 ? height / s[1] : 1;
    // shortcut: a mark stays round, so uneven stretching is approximate; store ellipses if that shows.
    return { r: r * Math.sqrt(sx * sy), p: p.map((v, i) => v * (i % 2 ? sy : sx)), s: [width, height] };
  });
}

/**
 * Whether erase marks cover all the ink within `reach` of a polyline. Sampled with some slack, so a thin
 * visible sliver counts as not erased.
 */
export function inkErased(line, reach, marks) {
  const slack = reach / 8;
  const bands = marks.map(({ r, p }) => {
    const path = [];
    for (let i = 0; i + 1 < p.length; i += 2) path.push([p[i], p[i + 1]]);
    return { r: r - slack, path: path.length === 1 ? [path[0], path[0]] : path };
  });
  const ring = (radius, count) => Array.from({ length: count }, (_, i) => {
    const angle = (i / count) * Math.PI * 2;
    return [Math.cos(angle) * radius, Math.sin(angle) * radius];
  });
  const offsets = [[0, 0], ...ring(reach / 2, 8), ...ring(reach, 16)];
  return resample(line, Math.max(1, reach / 2)).every(([x, y]) => offsets.every(([ox, oy]) =>
    bands.some(({ r, path }) => distanceToPolyline([x + ox, y + oy], path) <= r)));
}

const inBox = ([x, y], b) => x >= b.minX && x <= b.maxX && y >= b.minY && y <= b.maxY;

// Liang-Barsky clip: does segment a-b pass through box b?
function segmentHitsBox(a, b, box) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  let t0 = 0, t1 = 1;
  for (const [p, q] of [[-dx, a[0] - box.minX], [dx, box.maxX - a[0]], [-dy, a[1] - box.minY], [dy, box.maxY - a[1]]]) {
    if (p === 0) { if (q < 0) return false; continue; }
    const t = q / p;
    if (p < 0) t0 = Math.max(t0, t); else t1 = Math.min(t1, t);
    if (t0 > t1) return false;
  }
  return true;
}

// Upper bound on dash pieces / brush stamps generated for one stroke.
export const MAX_GENERATED_POINTS = 100000;

export function pathLength(points) {
  let len = 0;
  for (let i = 1; i < points.length; i++) len += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  return len;
}

export function getDashPattern(dashStyle, strokeWidth) {
  return dashStyle === "dotted"
    ? [0.01, Math.max(3, strokeWidth * 2)]
    : [Math.max(6, strokeWidth * 4), Math.max(4, strokeWidth * 2.5)];
}

/**
 * Split a polyline into "on" dash segments of length `dashLength` separated by gaps of length `gapLength`.
 */
export function dashSegments(points, dashLength, gapLength) {
  const segments = [];
  if (points.length < 2 || dashLength <= 0 || gapLength <= 0) {
    return points.length >= 2 ? [points] : segments;
  }
  // Remote strokes come from other clients: a huge or non-finite length would hang the loop below
  // (and float subtraction stops making progress at extreme lengths), so draw those solid.
  if (!(2 * pathLength(points) / (dashLength + gapLength) < MAX_GENERATED_POINTS)) return [points];

  let drawingDash = true;
  let remaining = dashLength;
  let current = [points[0]];

  for (let i = 1; i < points.length; i++) {
    let a = points[i - 1];
    const b = points[i];
    let segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);

    while (segLen > remaining) {
      const split = lerpPoint(a, b, remaining / segLen);
      if (drawingDash) {
        current.push(split);
        segments.push(current);
        current = null;
      } else {
        current = [split];
      }
      segLen -= remaining;
      a = split;
      drawingDash = !drawingDash;
      remaining = drawingDash ? dashLength : gapLength;
    }

    remaining -= segLen;
    if (drawingDash) current.push(b);
  }

  if (drawingDash && current?.length >= 2) segments.push(current);
  return segments;
}

export function pointInPolygon([x, y], polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function segmentsIntersect(a, b, c, d) {
  const cross = (o, p, q) => (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0]);
  const d1 = cross(c, d, a), d2 = cross(c, d, b);
  const d3 = cross(a, b, c), d4 = cross(a, b, d);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

export function polylineHitsPolygon(polyline, polygon) {
  if (polygon.length < 3 || polyline.length === 0) return false;
  if (polyline.some(pt => pointInPolygon(pt, polygon))) return true;

  for (let i = 1; i < polyline.length; i++) {
    const a = polyline[i - 1], b = polyline[i];
    if (pointInPolygon(lerpPoint(a, b, 0.5), polygon)) return true;
    for (let j = 0, k = polygon.length - 1; j < polygon.length; k = j++) {
      if (segmentsIntersect(a, b, polygon[k], polygon[j])) return true;
    }
  }
  return false;
}

export function rotateAbout([x, y], [cx, cy], degrees) {
  if (!degrees) return [x, y];
  const rad = (degrees * Math.PI) / 180;
  const dx = x - cx, dy = y - cy;
  return [cx + dx * Math.cos(rad) - dy * Math.sin(rad), cy + dx * Math.sin(rad) + dy * Math.cos(rad)];
}

export function snapAngle(start, end) {
  const step = Math.PI / 4;
  const angle = Math.round(Math.atan2(end[1] - start[1], end[0] - start[0]) / step) * step;
  const length = Math.hypot(end[0] - start[0], end[1] - start[1]);
  return [start[0] + Math.cos(angle) * length, start[1] + Math.sin(angle) * length];
}

export function snapSquare(start, end) {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const side = Math.max(Math.abs(dx), Math.abs(dy));
  return [start[0] + (dx < 0 ? -side : side), start[1] + (dy < 0 ? -side : side)];
}

export function rectShape(a, b) {
  return [[a[0], a[1]], [b[0], a[1]], [b[0], b[1]], [a[0], b[1]], [a[0], a[1]]];
}

// Closed shapes end on their exact first point: fills are only kept for exactly closed lines,
// and cos/sin of 2π would land a rounding error away.
const closeLoop = pts => [...pts, pts[0]];

export function ellipseShape(a, b, segments = 36) {
  const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2;
  const rx = Math.abs(b[0] - a[0]) / 2, ry = Math.abs(b[1] - a[1]) / 2;
  return closeLoop(Array.from({ length: segments }, (_, i) => {
    const angle = (i / segments) * Math.PI * 2;
    return [cx + Math.cos(angle) * rx, cy + Math.sin(angle) * ry];
  }));
}

// Evenly spaced points along a polyline as [x, y, value]; value is linearly interpolated from `values` (default 1).
export function resample(points, step, values = null) {
  const out = [];
  const val = i => (values ? values[i] : 1);
  if (!points.length) return out;
  out.push([points[0][0], points[0][1], val(0)]);
  // Same bound as dashSegments: widen the step rather than emit an unbounded number of stamps.
  const total = pathLength(points);
  if (!Number.isFinite(total)) return [...out, [...points.at(-1).slice(0, 2), val(points.length - 1)]];
  step = Math.max(step, total / MAX_GENERATED_POINTS);
  let carry = 0;
  for (let i = 1; i < points.length; i++) {
    const [ax, ay] = points[i - 1], [bx, by] = points[i];
    const len = Math.hypot(bx - ax, by - ay);
    let d = step - carry;
    while (d <= len) {
      const t = d / len;
      out.push([ax + (bx - ax) * t, ay + (by - ay) * t, val(i - 1) + (val(i) - val(i - 1)) * t]);
      d += step;
    }
    carry = len - (d - step);
  }
  const last = points.at(-1);
  out.push([last[0], last[1], val(points.length - 1)]);
  return out;
}

// For each dst point, the value of the nearest src point (keeps pen pressure aligned after smoothing or erasing).
export function nearestValues(src, values, dst) {
  return dst.map(([x, y]) => {
    let best = 0, bestD = Infinity;
    for (let i = 0; i < src.length; i++) {
      const d = (src[i][0] - x) ** 2 + (src[i][1] - y) ** 2;
      if (d < bestD) { bestD = d; best = i; }
    }
    return values[best];
  });
}

// Regular polygon (or star when inner < 1) inscribed in the box a-b, first vertex at top.
export function polyShape(a, b, sides, inner = 1) {
  const cx = (a[0] + b[0]) / 2, cy = (a[1] + b[1]) / 2;
  const rx = Math.abs(b[0] - a[0]) / 2, ry = Math.abs(b[1] - a[1]) / 2;
  const count = inner < 1 ? sides * 2 : sides;
  return closeLoop(Array.from({ length: count }, (_, i) => {
    const angle = -Math.PI / 2 + (i / count) * Math.PI * 2;
    const r = inner < 1 && i % 2 ? inner : 1;
    return [cx + Math.cos(angle) * rx * r, cy + Math.sin(angle) * ry * r];
  }));
}

export function arrowShape(start, tip, headLength) {
  const angle = Math.atan2(tip[1] - start[1], tip[0] - start[0]);
  const spread = 0.45;
  const barb = offset => [tip[0] - headLength * Math.cos(angle + offset), tip[1] - headLength * Math.sin(angle + offset)];
  return [start, tip, barb(-spread), tip, barb(spread)];
}
