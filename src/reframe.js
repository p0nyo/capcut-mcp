// Reframe for another ratio (CC-123): finding the main subject and turning its path into calm camera movement. All local:
// ffmpeg shrinks the frames, plain JS finds the subject. No model is downloaded or used (a real detector is a possible later ticket).
//
// The subject centre is a heuristic, not a detector: the most "different from its surroundings" part of a small grey picture
// (a centre-surround contrast, so a bright thing on dark, a dark thing on bright or a busy patch on a plain wall all stand out).
// It follows the strongest blob of contrast. It does NOT know what a person or a face is: a busy background, a second moving
// thing or a flat picture can mislead it, and the answer then says how often it held still for lack of confidence.
import { spawnSync } from 'child_process';
import path from 'path';
import { SAFE_INPUT, assertPlainFormat } from './ffsafe.js';

const US = 1e6;
export const REFRAME = {
  size: 128,             // frames are shrunk to size x size grey pixels (the squeeze does not matter: positions are fractions)
  maxSamples: 400,       // at most this many pictures per clip; the interval grows for a long clip
  maxSec: 4 * 3600,      // the longest stretch of picture analysed per clip
  timeoutMs: 600000,     // ffmpeg is stopped after this long
  minContrast: 14,       // a frame whose strongest contrast is below this (of 255) has no subject: the camera holds
  sampleSec: 0.25, smoothSec: 0.8, deadZone: 0.12, maxSpeed: 0.35, maxKeyframes: 30,
  tol: 0.004,            // thinning keeps the camera within this fraction of the frame of the smoothed path
  safe: 0.9,             // the subject is never allowed further from the frame centre than this share of the half-frame
};
export const SAMPLE_LIMITS = { sampleSec: [0.1, 2], smoothSec: [0, 5], deadZone: [0, 0.4], maxSpeed: [0.02, 2], maxKeyframes: [2, 60], zoom: [1, 3] };

// the interval between pictures (timeline seconds) for a clip that lasts durSec
export const stepFor = (sampleSec, durSec) => Math.max(sampleSec, durSec / (REFRAME.maxSamples - 1));

// ---- looking at the picture ----
// Pictures of the part [startUs, startUs + durUs) of a file (source time), one every step * speed source seconds, as grey size x size bytes.
// Frame i belongs to timeline time i * step from the start of the clip. A still picture gives one frame.
export function framesOf(file, { startUs = 0, durUs, speed = 1, step = REFRAME.sampleSec, still = false } = {}) {
  const n = REFRAME.size, bytes = n * n;
  if (!still && durUs / US > REFRAME.maxSec) throw new Error(`a clip can be followed for at most ${REFRAME.maxSec / 3600} hours of picture; trim or split it first`);
  assertPlainFormat(file);
  const vf = `${still ? '' : `fps=${(1 / (step * speed)).toFixed(8)},`}scale=${n}:${n}:flags=area,format=gray`;
  const args = ['-nostdin', '-v', 'error', ...SAFE_INPUT, ...(!still && startUs ? ['-ss', (startUs / US).toFixed(6)] : []), ...(!still && durUs ? ['-t', ((durUs + (step * speed * US) / 2) / US).toFixed(6)] : []), '-i', `file:${file}`,
    '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', vf, ...(still ? ['-frames:v', '1'] : ['-frames:v', String(REFRAME.maxSamples + 2)]), '-pix_fmt', 'gray', '-f', 'rawvideo', '-'];
  const r = spawnSync('ffmpeg', args, { timeout: REFRAME.timeoutMs, maxBuffer: bytes * (REFRAME.maxSamples + 4) });
  if (r.error?.code === 'ENOENT') throw new Error('ffmpeg is not installed, so the subject cannot be followed');
  if (r.error) throw new Error(`could not read the picture of ${path.basename(file)} (${r.error.code === 'ETIMEDOUT' ? `it took longer than ${REFRAME.timeoutMs / 60000} minutes; reframe a shorter clip` : r.error.message})`);
  if (r.status !== 0) throw new Error(/matches no streams/.test(String(r.stderr)) ? `${path.basename(file)} has no picture` : `could not read the picture of ${path.basename(file)}`);
  const out = r.stdout, frames = [];
  for (let i = 0; (i + 1) * bytes <= out.length; i++) frames.push(new Uint8Array(out.buffer, out.byteOffset + i * bytes, bytes));
  if (!frames.length) throw new Error(`no picture could be read from ${path.basename(file)}`);
  return frames;
}

// mean of each pixel's (2r+1)^2 neighbourhood (borders: the part inside the picture)
function boxMean(g, n, r) {
  const w = n + 1, I = new Float64Array(w * w);
  for (let y = 0; y < n; y++) { let row = 0; for (let x = 0; x < n; x++) { row += g[y * n + x]; I[(y + 1) * w + x + 1] = I[y * w + x + 1] + row; } }
  const m = new Float32Array(n * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const x0 = Math.max(0, x - r), x1 = Math.min(n, x + r + 1), y0 = Math.max(0, y - r), y1 = Math.min(n, y + r + 1);
    m[y * n + x] = (I[y1 * w + x1] - I[y0 * w + x1] - I[y1 * w + x0] + I[y0 * w + x0]) / ((x1 - x0) * (y1 - y0));
  }
  return m;
}
// The subject centre of one grey n x n picture, looking only inside `crop` ({ l, r, t, b } fractions cut away). Returns
// { u, v, conf } with u, v from 0 to 1 over the whole picture (not the crop) and conf from 0 (nothing stands out) to 1.
export function subjectOf(g, crop = { l: 0, r: 0, t: 0, b: 0 }, n = REFRAME.size) {
  const small = boxMean(g, n, 1), large = boxMean(g, n, Math.max(3, Math.round(n / 16)));
  const x0 = Math.floor(crop.l * n), x1 = Math.max(x0 + 1, Math.ceil((1 - crop.r) * n)), y0 = Math.floor(crop.t * n), y1 = Math.max(y0 + 1, Math.ceil((1 - crop.b) * n));
  let max = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) max = Math.max(max, Math.abs(small[y * n + x] - large[y * n + x]));
  const centre = { u: (x0 + x1) / 2 / n, v: (y0 + y1) / 2 / n, conf: 0 };
  if (!(max >= REFRAME.minContrast)) return centre;
  const thr = max * 0.5;
  let sw = 0, sx = 0, sy = 0, count = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const c = Math.abs(small[y * n + x] - large[y * n + x]);
    if (c >= thr) { sw += c; sx += c * (x + 0.5); sy += c * (y + 0.5); count++; }
  }
  const area = count / ((x1 - x0) * (y1 - y0));
  // rival: a second separate blob nearly as big as the main one (cells of 8 px, 8-connected); the centre above is still the plain centroid
  const cs = 8, cn = Math.ceil(n / cs), cell = new Int32Array(cn * cn);
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (Math.abs(small[y * n + x] - large[y * n + x]) >= thr) cell[Math.floor(y / cs) * cn + Math.floor(x / cs)]++;
  const sizes = [], seen = new Uint8Array(cn * cn);
  for (let i = 0; i < cell.length; i++) {
    if (!cell[i] || seen[i]) continue;
    let tot = 0; const st = [i]; seen[i] = 1;
    while (st.length) { const j = st.pop(); tot += cell[j]; const jx = j % cn, jy = (j - jx) / cn; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const X = jx + dx, Y = jy + dy; if (X < 0 || Y < 0 || X >= cn || Y >= cn) continue; const q = Y * cn + X; if (cell[q] && !seen[q]) { seen[q] = 1; st.push(q); } } }
    sizes.push(tot);
  }
  sizes.sort((a, b) => b - a);
  const rival = sizes.length > 1 && sizes[1] >= 0.3 * sizes[0];
  const conf = Math.min(1, max / 40) * (area <= 0.35 ? 1 : Math.max(0, 1 - (area - 0.35) / 0.3));   // a patch covering much of the picture is no subject
  return { u: sx / sw / n, v: sy / sw / n, conf, rival };
}

// ---- turning a path into calm camera movement ----
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const median3 = a => a.map((v, i) => i === 0 || i === a.length - 1 ? v : [a[i - 1], v, a[i + 1]].sort((p, q) => p - q)[1]);
// a smoothing that lags neither way: an exponential average forward and one backward, averaged
function zeroPhase(a, dt, tau) {
  if (tau <= 0 || a.length < 2) return a.slice();
  const k = 1 - Math.exp(-dt / tau), f = [a[0]], b = new Array(a.length); b[a.length - 1] = a.at(-1);
  for (let i = 1; i < a.length; i++) f.push(f[i - 1] + k * (a[i] - f[i - 1]));
  for (let i = a.length - 2; i >= 0; i--) b[i] = b[i + 1] + k * (a[i] - b[i + 1]);
  return a.map((_, i) => (f[i] + b[i]) / 2);
}
// One axis. vals: subject position per sample (picture fractions 0..1) and ok: whether it can be trusted (low confidence holds the last
// good value). dt: seconds between samples. half: half the visible window in picture fractions (the window centre may only be in
// [half, 1 - half]). Returns the window centre per sample, and how many samples were held.
//  1 hold low-confidence samples, 2 median of three (a lone wrong frame), 3 lag-free smoothing (smoothSec),
//  4 dead zone: the window moves only when the subject is further than `dead` from its centre, and then only far enough to put it on the
//    dead zone's edge, 5 speed limit (maxSpeed, picture fractions per second), 6 safety: the subject is never further than `safe` x half from
//    the centre (this wins over the speed limit and the dead zone), 7 a light smoothing of the corners, then the window is kept inside the picture.
export function followAxis(vals, ok, { dt, half, dead, smoothSec, maxSpeed, safe = REFRAME.safe }) {
  const n = vals.length;
  let held = 0, last = vals.findIndex((_, i) => ok[i]);
  const filled = vals.map((v, i) => { if (ok[i]) { last = i; return v; } held++; return last >= 0 ? vals[last] : 0.5; });
  if (half >= 0.5 - 1e-9) return { cam: filled.map(() => 0.5), held };   // no spare picture on this axis: nothing to follow
  const p = median3(filled), q = zeroPhase(p, dt, smoothSec);
  const cam = [], lim = maxSpeed * dt;
  let c = clamp(q[0], half, 1 - half);
  for (let i = 0; i < n; i++) {
    const d = q[i] - c;
    let target = Math.abs(d) > dead ? q[i] - Math.sign(d) * dead : c;
    if (i > 0) target = clamp(target, c - lim, c + lim);
    c = clamp(target, p[i] - safe * half, p[i] + safe * half);
    c = clamp(c, half, 1 - half);
    cam.push(c);
  }
  // the last smoothing can pull the end points back; keep the subject inside the window (slightly wider margin than before) and inside the picture
  const wide = Math.min(1, safe + (1 - safe) / 2);
  return { cam: zeroPhase(cam, dt, Math.max(smoothSec / 3, dt)).map((v, i) => clamp(clamp(v, p[i] - wide * half, p[i] + wide * half), half, 1 - half)), held };
}

// Fewest points that keep a straight-line curve within tol of the series (Ramer-Douglas-Peucker). pts: [{ t, v }] sorted; returns a subset incl. both ends.
export function thin(pts, tol) {
  if (pts.length <= 2) return pts.slice();
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let worst = -1, at = -1;
    for (let i = a + 1; i < b; i++) {
      const f = (pts[i].t - pts[a].t) / (pts[b].t - pts[a].t), e = Math.abs(pts[a].v + f * (pts[b].v - pts[a].v) - pts[i].v);
      if (e > worst) { worst = e; at = i; }
    }
    if (worst > tol) { keep[at] = 1; stack.push([a, at], [at, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}
// thin until at most `max` points remain (the tolerance grows; if that is not enough the points are spread evenly)
export function thinTo(pts, tol, max) {
  let t = tol, out = thin(pts, t);
  for (let i = 0; out.length > max && i < 60; i++) { t *= 1.5; out = thin(pts, t); }
  if (out.length > max) out = Array.from({ length: max }, (_, i) => pts[Math.round(i * (pts.length - 1) / (max - 1))]);
  return out;
}

// Fixed or hand-given subject points -> a sample per time. focus: { x, y } or [{ timeSec, x, y }] (timeline seconds from the clip's start;
// held before the first and after the last; straight lines between). x, y: 0..1 of the picture in the file, from the top left.
export function focusAt(focus, times) {
  if (!Array.isArray(focus)) return times.map(() => ({ u: focus.x, v: focus.y, conf: 1 }));
  const f = [...focus].sort((a, b) => a.timeSec - b.timeSec);
  return times.map(t => {
    if (t <= f[0].timeSec) return { u: f[0].x, v: f[0].y, conf: 1 };
    if (t >= f.at(-1).timeSec) return { u: f.at(-1).x, v: f.at(-1).y, conf: 1 };
    const j = f.findIndex(p => p.timeSec >= t), a = f[j - 1], b = f[j], k = (t - a.timeSec) / (b.timeSec - a.timeSec);
    return { u: a.x + k * (b.x - a.x), v: a.y + k * (b.y - a.y), conf: 1 };
  });
}
export function checkFocus(focus) {
  const pt = (p, timed) => {
    if (!p || typeof p !== 'object' || [p.x, p.y].some(v => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1)) throw new Error('focus x and y must be numbers from 0 to 1 (a fraction of the picture, from the top left)');
    if (timed && !(typeof p.timeSec === 'number' && Number.isFinite(p.timeSec) && p.timeSec >= 0)) throw new Error('every focus point needs timeSec, zero or later (seconds from the clip\'s start on the timeline)');
  };
  if (Array.isArray(focus)) {
    if (!focus.length || focus.length > 500) throw new Error('focus needs 1 to 500 points');
    focus.forEach(p => pt(p, true));
    const ts = focus.map(p => p.timeSec); if (new Set(ts).size !== ts.length) throw new Error('focus times must all differ');
    if (ts.some((v, i) => i && v < ts[i - 1])) throw new Error('focus points must be sorted by timeSec, earliest first');
  } else pt(focus, false);
}
