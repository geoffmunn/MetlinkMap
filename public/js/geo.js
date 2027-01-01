/*
 * Geometry helpers: Web Mercator maths, route shapes, and snapping a GPS fix
 * onto a route shape.
 *
 * Everything works in "mercator units": x and y run from 0 to 1 across the
 * whole world (x east, y south). That is the same space the map is drawn in,
 * so a straight line between two mercator points is a straight line on screen.
 */
(function (ML) {
  'use strict';

  const EARTH_CIRCUMFERENCE = 40075016.686; // metres, on the Web Mercator sphere
  const RAD = Math.PI / 180;

  const lngToX = (lng) => (lng + 180) / 360;
  const latToY = (lat) => {
    const s = Math.sin(lat * RAD);
    return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
  };
  const xToLng = (x) => x * 360 - 180;
  const yToLat = (y) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) / RAD;

  /** How many metres one mercator unit covers at the given latitude. */
  const metresPerUnit = (lat) => EARTH_CIRCUMFERENCE * Math.cos(lat * RAD);

  /** Compass bearing (degrees clockwise from north, 0-360) of a mercator vector. */
  const bearingOf = (dx, dy) => {
    const b = Math.atan2(dx, -dy) / RAD;
    return b < 0 ? b + 360 : b;
  };

  /** Smallest angle between two bearings, 0-180 degrees. */
  const angleBetween = (a, b) => {
    const d = Math.abs(a - b) % 360;
    return d > 180 ? 360 - d : d;
  };

  /**
   * Build a route shape from a flat [lng, lat, lng, lat, ...] list.
   * Returns null if there are fewer than two distinct points.
   *
   * shape.x / shape.y  mercator coordinates of each vertex
   * shape.cum          metres travelled along the shape to reach each vertex
   * shape.length       total length in metres
   */
  function buildShape(id, lngLat) {
    const max = lngLat.length >> 1;
    const x = new Float64Array(max);
    const y = new Float64Array(max);
    const cum = new Float64Array(max);
    let n = 0;
    let prevLat = 0;
    for (let i = 0; i < max; i++) {
      const lng = lngLat[2 * i];
      const lat = lngLat[2 * i + 1];
      if (!(Math.abs(lat) < 85) || !(Math.abs(lng) <= 180)) continue;
      const px = lngToX(lng);
      const py = latToY(lat);
      if (n > 0) {
        const dx = px - x[n - 1];
        const dy = py - y[n - 1];
        if (dx === 0 && dy === 0) continue; // repeated vertex
        cum[n] = cum[n - 1] + Math.hypot(dx, dy) * metresPerUnit((lat + prevLat) / 2);
      }
      x[n] = px;
      y[n] = py;
      prevLat = lat;
      n++;
    }
    if (n < 2) return null;
    return {
      id,
      n,
      x: x.subarray(0, n),
      y: y.subarray(0, n),
      cum: cum.subarray(0, n),
      length: cum[n - 1],
    };
  }

  /** Index of the segment that contains distance `d` (metres) along the shape. */
  function segmentAt(shape, d) {
    const cum = shape.cum;
    let lo = 0;
    let hi = shape.n - 1;
    if (!(d > 0)) return 0;
    if (d >= cum[hi]) return hi - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= d) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  /** Write the mercator position `d` metres along the shape into out.x / out.y. */
  function pointAt(shape, d, out) {
    const i = segmentAt(shape, d);
    const c0 = shape.cum[i];
    let f = (d - c0) / (shape.cum[i + 1] - c0);
    f = f < 0 ? 0 : f > 1 ? 1 : f;
    out.x = shape.x[i] + (shape.x[i + 1] - shape.x[i]) * f;
    out.y = shape.y[i] + (shape.y[i + 1] - shape.y[i]) * f;
    return out;
  }

  const _a = { x: 0, y: 0 };
  const _b = { x: 0, y: 0 };

  /**
   * Direction of travel `d` metres along the shape, as a compass bearing.
   * Measured across a short chord rather than a single segment so that it
   * turns smoothly through corners instead of flicking at every vertex.
   */
  function headingAt(shape, d, span) {
    const half = span || 8;
    pointAt(shape, Math.max(0, d - half), _a);
    pointAt(shape, Math.min(shape.length, d + half), _b);
    if (_a.x === _b.x && _a.y === _b.y) return NaN;
    return bearingOf(_b.x - _a.x, _b.y - _a.y);
  }

  // How much a wrong direction of travel counts against a candidate, in metres.
  // Large enough to separate the two directions of an out-and-back road.
  const HEADING_PENALTY = 60;
  // Within the expected stretch, prefer the candidate closest to where the
  // vehicle was (metres of penalty per metre along the shape).
  const CONTINUITY_WEIGHT = 0.02;

  function scan(shape, x, y, mpu, i0, i1, near, heading, tol, best) {
    const xs = shape.x;
    const ys = shape.y;
    const cum = shape.cum;
    const tolU = tol / mpu;
    for (let i = i0; i < i1; i++) {
      const ax = xs[i];
      const ay = ys[i];
      const bx = xs[i + 1];
      const by = ys[i + 1];
      // Cheap reject: the point is further than `tol` outside the segment's box.
      if (
        (x < ax - tolU && x < bx - tolU) || (x > ax + tolU && x > bx + tolU) ||
        (y < ay - tolU && y < by - tolU) || (y > ay + tolU && y > by + tolU)
      ) continue;
      const dx = bx - ax;
      const dy = by - ay;
      let t = ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy);
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const px = ax + dx * t;
      const py = ay + dy * t;
      const dist = Math.hypot(x - px, y - py) * mpu;
      if (dist > tol) continue;
      const d = cum[i] + (cum[i + 1] - cum[i]) * t;
      let score = dist;
      if (heading === heading) {
        const off = angleBetween(heading, bearingOf(dx, dy));
        if (off > 60) score += ((off - 60) / 120) * HEADING_PENALTY;
      }
      if (near === near) score += Math.abs(d - near) * CONTINUITY_WEIGHT;
      if (score < best.score) {
        best.score = score;
        best.d = d;
        best.dist = dist;
        best.x = px;
        best.y = py;
      }
    }
  }

  const _local = { score: 0, d: 0, dist: 0, x: 0, y: 0 };
  const _global = { score: 0, d: 0, dist: 0, x: 0, y: 0 };

  /**
   * Snap a point to a route shape.
   *
   * x, y      the point, in mercator units
   * mpu       metres per mercator unit at the point (see metresPerUnit)
   * near      metres along the shape where the vehicle was last known to be,
   *           or NaN. Routes double back and loop, so the closest piece of the
   *           shape is not always the right one: when `near` is given, the
   *           stretch around it is searched first.
   * range     how far from `near` the vehicle could plausibly have got (m)
   * heading   direction of travel in degrees, or NaN if unknown
   * tol       furthest the point may be from the shape (m)
   *
   * Returns {d, dist, x, y}: metres along the shape, metres from the shape, and
   * the snapped position. Returns null if the point is not on the shape. The
   * returned object is reused between calls; copy what you need.
   */
  function snapToShape(shape, x, y, mpu, near, range, heading, tol) {
    const last = shape.n - 1;
    _global.score = Infinity;
    if (near === near) {
      _local.score = Infinity;
      const i0 = segmentAt(shape, near - range);
      const i1 = Math.min(last, segmentAt(shape, near + range) + 1);
      scan(shape, x, y, mpu, i0, i1, near, heading, tol, _local);
      if (_local.score < Infinity) {
        if (_local.dist <= 20) return _local;
        // A poor fit nearby: only keep it if nowhere else fits clearly better.
        scan(shape, x, y, mpu, 0, last, NaN, heading, tol, _global);
        return _global.dist + 15 < _local.dist ? _global : _local;
      }
    }
    scan(shape, x, y, mpu, 0, last, NaN, heading, tol, _global);
    return _global.score < Infinity ? _global : null;
  }

  ML.geo = {
    lngToX, latToY, xToLng, yToLat, metresPerUnit, bearingOf, angleBetween,
    buildShape, segmentAt, pointAt, headingAt, snapToShape,
  };
})(globalThis.MetlinkLive = globalThis.MetlinkLive || {});
