// Object tracking (CC-126). All local: ffmpeg shrinks the pictures of a clip to small grey frames (piped, no temp files), and plain
// JS follows a chosen box from frame to frame by template matching (zero-mean normalised cross-correlation, searched in a window around
// the last position, with a sub-pixel refinement). No model is downloaded and no package is used.
//
// Limits that matter: the box must keep roughly the same look (a turn, a big change of size, blur or a cut loses it); the search window is
// about 12% of the picture width per sample, so something that moves faster than that between two samples is lost; tracking is by
// appearance only, a second look-alike object can pull it away. Lost tracking is reported, never guessed.
import { spawnSync } from 'child_process';
import path from 'path';
import { SAFE_INPUT, assertPlainFormat } from './ffsafe.js';

const US = 1e6;
export const TRACK = {
  sampleFps: 10,              // pictures per second of timeline (the interval grows for a long clip)
  fpsRange: [1, 30],
  maxSamples: 400,            // at most this many pictures per call
  maxSec: 4 * 3600,           // the longest stretch of picture read
  timeoutMs: 600000,          // ffmpeg is stopped after this long
  minConfidence: 0.5,         // correlation (0..1) below this counts as "not found"
  confidenceRange: [0.2, 0.95],
  lostRun: 2,                 // this many "not found" pictures in a row = tracking is lost (one bad picture is ridden out)
  minBoxPx: 8,                // smallest box, in pixels of the shrunk picture
  targetBoxPx: 28,            // the picture is shrunk so the box is about this big (within minFrameW..maxFrameW wide)
  minFrameW: 96, maxFrameW: 320,
  searchFrac: 0.12,           // search window radius, as a share of the picture width
  minTexture: 3,              // a box whose pixels vary less than this (of 255) has nothing to follow
  tolPx: 2,                   // position keyframes stay within about this many canvas pixels (each axis) of the path
  maxFrameH: 320,             // a very tall picture is made smaller so a frame stays small
  maxKeyframes: 100,          // per property; capcut_set_keyframes allows 100
};

// the size of the shrunk picture for a box of bw x bh (fractions of the picture) in a picture with the given aspect (width / height)
export function frameSizeFor(bw, bh, aspect) {
  let W = Math.round(Math.min(TRACK.maxFrameW, Math.max(TRACK.minFrameW, TRACK.targetBoxPx / Math.max(bw, bh * aspect))));
  if (W / aspect > TRACK.maxFrameH) W = Math.max(4, Math.floor(TRACK.maxFrameH * aspect));   // very tall video: cap the height (and so the buffer)
  return { W, H: Math.min(TRACK.maxFrameH, Math.max(4, Math.round(W / aspect))) };
}

// Grey W x H pictures of a stretch of a file (source time startUs, length durUs), one every step * speed source seconds.
export function trackFrames(file, { startUs = 0, durUs, speed = 1, step, W, H }) {
  if (durUs / US > TRACK.maxSec) throw new Error(`a clip can be tracked for at most ${TRACK.maxSec / 3600} hours of picture; trim or split it first`);
  assertPlainFormat(file);
  const bytes = W * H;
  const args = ['-nostdin', '-v', 'error', ...SAFE_INPUT, ...(startUs ? ['-ss', (startUs / US).toFixed(6)] : []), '-t', ((durUs + (step * speed * US) / 2) / US).toFixed(6), '-i', `file:${file}`,
    '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', `fps=fps=${(1 / (step * speed)).toFixed(8)}:round=up,scale=${W}:${H}:flags=area,format=gray`, '-frames:v', String(TRACK.maxSamples + 2), '-pix_fmt', 'gray', '-f', 'rawvideo', '-'];
  const r = spawnSync('ffmpeg', args, { timeout: TRACK.timeoutMs, maxBuffer: bytes * (TRACK.maxSamples + 4) });
  if (r.error?.code === 'ENOENT') throw new Error('ffmpeg is not installed, so the object cannot be tracked');
  if (r.error) throw new Error(`could not read the picture of ${path.basename(file)} (${r.error.code === 'ETIMEDOUT' ? `it took longer than ${TRACK.timeoutMs / 60000} minutes; track a shorter clip` : r.error.message})`);
  if (r.status !== 0) throw new Error(/matches no streams/.test(String(r.stderr)) ? `${path.basename(file)} has no picture` : `could not read the picture of ${path.basename(file)}`);
  const out = r.stdout, frames = [];
  for (let i = 0; (i + 1) * bytes <= out.length; i++) frames.push(new Uint8Array(out.buffer, out.byteOffset + i * bytes, bytes));
  if (!frames.length) throw new Error(`no picture could be read from ${path.basename(file)}`);
  return frames;
}

// integral images of one frame (sum and sum of squares)
function integral(g, W, H) {
  const w = W + 1, S = new Float64Array(w * (H + 1)), Q = new Float64Array(w * (H + 1));
  for (let y = 0; y < H; y++) {
    let rs = 0, rq = 0;
    for (let x = 0; x < W; x++) { const v = g[y * W + x]; rs += v; rq += v * v; S[(y + 1) * w + x + 1] = S[y * w + x + 1] + rs; Q[(y + 1) * w + x + 1] = Q[y * w + x + 1] + rq; }
  }
  return { S, Q, w };
}
const patchOf = (g, W, x, y, tw, th) => { const p = new Float32Array(tw * th); for (let j = 0; j < th; j++) for (let i = 0; i < tw; i++) p[j * tw + i] = g[(y + j) * W + x + i]; return p; };
function zeroMean(p) {
  let m = 0; for (const v of p) m += v; m /= p.length;
  const t = new Float32Array(p.length); let n = 0;
  for (let i = 0; i < p.length; i++) { t[i] = p[i] - m; n += t[i] * t[i]; }
  return { t, norm: Math.sqrt(n), std: Math.sqrt(n / p.length) };
}

// Follow a box through `frames`, starting at frame i0 and going in direction dir (+1 or -1).
// box: { x, y, w, h } in pixels of the shrunk picture (the box as the user placed it in frame i0).
// Returns { samples: [{ i, cx, cy, conf }] (frame i0 included, in the order walked), lostAt: index of the first frame not found, or null, reason }.
// cx, cy are the box centre in shrunk-picture pixels. A single bad picture is ridden out (the last position is held, conf is reported);
// `lostRun` bad pictures in a row end the tracking, and the held ones are dropped.
export function trackBox(frames, W, H, i0, box, { dir = 1, minConfidence = TRACK.minConfidence, lostRun = TRACK.lostRun } = {}) {
  const tw = Math.round(box.w), th = Math.round(box.h);
  let px = Math.round(box.x), py = Math.round(box.y);
  if (tw < TRACK.minBoxPx || th < TRACK.minBoxPx) throw new Error(`the box is too small to follow (${tw} x ${th} px at the size used for tracking, at least ${TRACK.minBoxPx}); draw a bigger box`);
  px = Math.min(Math.max(0, px), W - tw); py = Math.min(Math.max(0, py), H - th);
  const first = zeroMean(patchOf(frames[i0], W, px, py, tw, th));
  if (first.std < TRACK.minTexture) throw new Error('the box has no texture to follow (it is nearly one flat colour); choose a box that includes some edge or detail of the object');
  let tpl = first.t, tnorm = first.norm;
  const cx0 = box.x + box.w / 2 - px - tw / 2;   // the exact box centre minus the (rounded) template centre, so the first sample is exactly the user's box
  const cy0 = box.y + box.h / 2 - py - th / 2;
  const r = Math.max(10, Math.round(TRACK.searchFrac * W)), n = tw * th;
  const out = [{ i: i0, cx: px + tw / 2 + cx0, cy: py + th / 2 + cy0, conf: 1 }];
  let lowRun = 0, lostAt = null, reason = null, fx = px, fy = py;
  for (let i = i0 + dir; i >= 0 && i < frames.length; i += dir) {
    const g = frames[i], { S, Q, w } = integral(g, W, H);
    const x0 = Math.max(0, Math.round(fx) - r), x1 = Math.min(W - tw, Math.round(fx) + r), y0 = Math.max(0, Math.round(fy) - r), y1 = Math.min(H - th, Math.round(fy) + r);
    const rows = y1 - y0 + 1, cols = x1 - x0 + 1, score = new Float32Array(Math.max(0, rows * cols)).fill(-1);
    let best = -1, bx = Math.round(fx), by = Math.round(fy);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const a = y * w + x, b = (y + th) * w + x;
      const sum = S[b + tw] - S[a + tw] - S[b] + S[a], sq = Q[b + tw] - Q[a + tw] - Q[b] + Q[a];
      const v = sq - sum * sum / n;
      if (v < 1e-6) continue;
      let dot = 0;
      for (let j = 0; j < th; j++) { const gi = (y + j) * W + x, ti = j * tw; for (let k = 0; k < tw; k++) dot += tpl[ti + k] * g[gi + k]; }
      const c = dot / (Math.sqrt(v) * tnorm);
      score[(y - y0) * cols + (x - x0)] = c;
      if (c > best) { best = c; bx = x; by = y; }
    }
    const conf = Math.max(0, Math.min(1, best));
    if (conf < minConfidence) {
      lowRun++;
      if (lowRun >= lostRun) { lostAt = i - dir * (lowRun - 1); reason = `the best match fell below ${minConfidence} (object moved out of view, hidden, changed a lot or moved faster than the search window)`; break; }
      out.push({ i, cx: out.at(-1).cx, cy: out.at(-1).cy, conf, held: true });
      continue;
    }
    lowRun = 0;
    // sub-pixel: a parabola through the best score and its two neighbours on each axis
    const at = (x, y) => (x < x0 || x > x1 || y < y0 || y > y1 ? null : score[(y - y0) * cols + (x - x0)]);
    const sub = (m, c, p) => { if (m == null || p == null || m < 0 || p < 0) return 0; const d = m - 2 * c + p; return d < -1e-9 ? Math.max(-0.5, Math.min(0.5, 0.5 * (m - p) / d)) : 0; };
    const dx = sub(at(bx - 1, by), best, at(bx + 1, by)), dy = sub(at(bx, by - 1), best, at(bx, by + 1));
    fx = bx; fy = by;
    out.push({ i, cx: bx + dx + tw / 2 + cx0, cy: by + dy + th / 2 + cy0, conf });
    if (conf >= 0.9) {   // slowly learn the object's changing look, only when it is clearly the same thing
      const nt = zeroMean(patchOf(g, W, bx, by, tw, th));
      if (nt.std >= TRACK.minTexture) { const m = new Float32Array(tpl.length); let s = 0; for (let k = 0; k < m.length; k++) { m[k] = 0.9 * tpl[k] + 0.1 * nt.t[k]; s += m[k] * m[k]; } tpl = m; tnorm = Math.sqrt(s); }
    }
  }
  // drop the held pictures of a run that ended in loss
  if (lostAt != null) while (out.length > 1 && out.at(-1).held) out.pop();
  return { samples: out, lostAt, reason };
}

// ---- trackData, as made by capcut_track_object and read by capcut_follow_track ----
// { kind: 'capcut-mcp-track', version: 1, sourceSegmentId, canvas: { width, height }, atSec, stepSec, minConfidence,
//   lostAtSec: number | null, lostBeforeSec: number | null, samples: [{ timeSec, x, y, confidence }] }
// timeSec: seconds on the timeline; x, y: where the tracked point is on the canvas as fractions from the top left (may leave 0..1).
export const TRACK_KIND = 'capcut-mcp-track';
export const MAX_TRACK_SAMPLES = 2000;
export function checkTrackData(td) {
  const bad = why => { throw new Error(`trackData is not usable: ${why}`); };
  const num = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  if (!td || typeof td !== 'object' || Array.isArray(td)) bad('give the object capcut_track_object returned');
  if (td.kind !== TRACK_KIND || td.version !== 1) bad(`kind must be "${TRACK_KIND}" and version 1`);
  if (!td.canvas || !(td.canvas.width > 0) || !(td.canvas.height > 0)) bad('canvas width and height are missing');
  if (!Array.isArray(td.samples) || td.samples.length < 1 || td.samples.length > MAX_TRACK_SAMPLES) bad(`samples must hold 1 to ${MAX_TRACK_SAMPLES} entries`);
  let last = -Infinity;
  td.samples.forEach((p, i) => {
    if (!p || typeof p !== 'object') bad(`sample ${i + 1} is not an object`);
    if (!num(p.timeSec, 0, 1e7)) bad(`sample ${i + 1}: timeSec must be a number, zero or more`);
    if (!(p.timeSec > last)) bad(`sample ${i + 1}: times must be strictly increasing`);
    last = p.timeSec;
    if (!num(p.x, -5, 6) || !num(p.y, -5, 6)) bad(`sample ${i + 1}: x and y must be numbers from -5 to 6 (fractions of the canvas)`);
  });
  for (const k of ['lostAtSec', 'lostBeforeSec']) if (td[k] != null && !num(td[k], 0, 1e7)) bad(`${k} must be a number or null`);
}
