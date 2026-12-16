// Speed curves (CC-049): our own presets, point checks and the length maths. Pure functions, no project access.
//
// A curve is a list of points { x, y }: x is the position in the clip's SOURCE range (0 = first source frame, 1 = last), y is the
// speed multiplier there (1 = normal, 0.5 = half speed, 2 = double). The app's own library names the conversion
// "transferVideoPointXtoPlayPointX" (video point -> play point), which is why x is source time and not output time.
// Between two points the speed is interpolated LINEARLY (our choice; CapCut's curve may be smooth: UNVERIFIED, no real project holds
// a curve). The time the source takes to play is the integral of 1 / speed over the source range:
//   output = sourceLength * sum over segments of  dx * (ln(b / a) / (b - a))     for a segment going from speed a to speed b
//   (a == b: dx / a). That is exact for linear speed, so the only error is the rounding to a whole microsecond.
export const SPEED_MIN = 0.1, SPEED_MAX = 10, MAX_POINTS = 50;
const r6 = v => Math.round(v * 1e6) / 1e6;

// our own named curves (our points, our names; not CapCut's)
export const SPEED_PRESETS = {
  'ramp-up': [{ x: 0, y: 0.5 }, { x: 1, y: 3 }],
  'ramp-down': [{ x: 0, y: 3 }, { x: 1, y: 0.5 }],
  'bounce': [{ x: 0, y: 1 }, { x: 0.25, y: 3 }, { x: 0.5, y: 0.5 }, { x: 0.75, y: 3 }, { x: 1, y: 1 }],
  'pulse': [{ x: 0, y: 1 }, { x: 0.2, y: 0.3 }, { x: 0.4, y: 1 }, { x: 0.6, y: 0.3 }, { x: 0.8, y: 1 }, { x: 1, y: 1 }],
  'hero-time': [{ x: 0, y: 2 }, { x: 0.3, y: 2 }, { x: 0.4, y: 0.3 }, { x: 0.6, y: 0.3 }, { x: 0.7, y: 2 }, { x: 1, y: 2 }],
};

// the points as stored, from a clip's curve_speed object (any of the names we know), or null when there is no readable curve
export function readCurvePoints(cs) {
  if (!cs || typeof cs !== 'object') return null;
  const list = [cs.speed_points, cs.curve_speed_points, cs.points].find(Array.isArray);
  if (!list) return null;
  const pts = list.map(p => ({ x: p?.x, y: p?.y }));
  return pts.length >= 2 && pts.every(p => Number.isFinite(p.x) && Number.isFinite(p.y) && p.y > 0) ? pts : null;
}

// check custom points; returns clean copies. Throws a message that says what is wrong.
export function checkPoints(points) {
  if (!Array.isArray(points)) throw new Error('points must be a list of { x, y }');
  if (points.length < 2 || points.length > MAX_POINTS) throw new Error(`a speed curve needs 2 to ${MAX_POINTS} points (got ${points.length})`);
  const out = points.map((p, i) => {
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error(`point ${i + 1} must be { x, y }`);
    const { x, y } = p;
    if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1) throw new Error(`point ${i + 1}: x must be a number from 0 to 1 (position in the clip's source range)`);
    if (typeof y !== 'number' || !Number.isFinite(y) || y < SPEED_MIN || y > SPEED_MAX) throw new Error(`point ${i + 1}: y (speed) must be a number from ${SPEED_MIN} to ${SPEED_MAX}`);
    return { x: r6(x), y: r6(y) };
  });
  if (out[0].x !== 0) throw new Error('the first point must have x 0');
  if (out[out.length - 1].x !== 1) throw new Error('the last point must have x 1');
  for (let i = 1; i < out.length; i++) if (!(out[i].x > out[i - 1].x)) throw new Error(`points must be sorted with x increasing (point ${i + 1} is not after point ${i})`);
  return out;
}

// time (in source-length units) that the source from x=a to x=b takes at the speed going linearly from ya to yb
const seg = (dx, ya, yb) => Math.abs(yb - ya) < 1e-9 * Math.max(ya, yb) ? dx / ((ya + yb) / 2) : dx * Math.log(yb / ya) / (yb - ya);
// output time as a multiple of the source length: the integral of 1 / speed
export function timeFactor(points) { let t = 0; for (let i = 1; i < points.length; i++) t += seg(points[i].x - points[i - 1].x, points[i - 1].y, points[i].y); return t; }
// output length in microseconds for a source range of srcDur microseconds
export function outputDuration(points, srcDur) { return Math.round(srcDur * timeFactor(points)); }
// the share (0..1) of the output time that has passed when the source is at x
export function timeAt(points, x) {
  const total = timeFactor(points); let t = 0;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    if (x >= b.x) { t += seg(b.x - a.x, a.y, b.y); continue; }
    const dx = x - a.x, yx = a.y + (b.y - a.y) * (dx / (b.x - a.x)); t += seg(dx, a.y, yx); break;
  }
  return Math.min(1, Math.max(0, t / total));
}
// the source position x (0..1) at a share f (0..1) of the output time (inverse of timeAt)
export function sourceAt(points, f) {
  if (f <= 0) return 0; if (f >= 1) return 1;
  let lo = 0, hi = 1; for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (timeAt(points, m) < f) lo = m; else hi = m; }
  return (lo + hi) / 2;
}
