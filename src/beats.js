// Beat finding (CC-105), all local: ffmpeg decodes the sound to samples and the rest is plain JavaScript.
// 1. onset strength: how much the spectrum grows from one 11.6 ms step to the next (log magnitudes, only increases count)
// 2. tempo: the period at which that strength repeats best (autocorrelation, mildly preferring about 120 BPM)
// 3. beats: the chain of strong onsets spaced about one period apart (dynamic programming, after Ellis 2007)
// 4. each beat is then moved to the sharpest rise in loudness next to it, so a click is placed to about a millisecond
// Also the choice of cut points for capcut_cut_to_beats, which is pure arithmetic.
import path from 'path';
import { spawnSync } from 'child_process';
import { SAFE_INPUT, assertPlainFormat } from './ffsafe.js';

const US = 1e6, RATE = 22050, SIZE = 1024, HOP = 256, FPS = RATE / HOP;
export const BEATS = { minBpm: 55, maxBpm: 215, maxSec: 1200, silentDb: -55, minConfidence: 0.1, minSec: 2 };

// in-place radix-2 FFT of SIZE points
// spectrum bins gathered into bands of roughly equal pitch width, so a hiss (very many bins) does not outweigh a drum (few);
// the bands hear a change of note, the rise of the whole frame (weighted by WHOLE) keeps quiet off-beat ticks below the beat
const BANDS = 36, WHOLE = 12;
const EDGES = (() => {
  const mel = f => 2595 * Math.log10(1 + f / 700), hz = m => 700 * (10 ** (m / 2595) - 1), top = mel(RATE / 2), out = [1];
  for (let i = 1; i <= BANDS; i++) out.push(Math.min(SIZE / 2, Math.max(out[i - 1] + 1, Math.round(hz(top * i / BANDS) * SIZE / RATE))));
  return out;
})();
const COS = new Float64Array(SIZE / 2), SIN = new Float64Array(SIZE / 2), REV = new Uint16Array(SIZE);
for (let i = 0; i < SIZE / 2; i++) { COS[i] = Math.cos(-2 * Math.PI * i / SIZE); SIN[i] = Math.sin(-2 * Math.PI * i / SIZE); }
for (let i = 0; i < SIZE; i++) { let r = 0; for (let b = 1, v = i; b < SIZE; b <<= 1, v >>= 1) r = (r << 1) | (v & 1); REV[i] = r; }
function fft(re, im) {
  for (let i = 0; i < SIZE; i++) if (REV[i] > i) { const j = REV[i]; let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  for (let len = 2; len <= SIZE; len <<= 1) {
    const half = len >> 1, step = SIZE / len;
    for (let a = 0; a < SIZE; a += len) for (let k = 0; k < half; k++) {
      const i = a + k, j = i + half, c = COS[k * step], s = SIN[k * step];
      const xr = re[j] * c - im[j] * s, xi = re[j] * s + im[j] * c;
      re[j] = re[i] - xr; im[j] = im[i] - xi; re[i] += xr; im[i] += xi;
    }
  }
}

// frame i is centred on sample i * HOP
function onsetStrength(x) {
  const n = Math.floor(x.length / HOP) + 1;
  const win = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / SIZE));
  const re = new Float64Array(SIZE), im = new Float64Array(SIZE), prev = new Float64Array(BANDS), flux = new Float64Array(n);
  let was = 0;
  const level = power => Math.log1p(Math.sqrt(power) * 4 / SIZE * 20);
  for (let f = 0; f < n; f++) {
    const at = f * HOP - SIZE / 2;
    for (let i = 0; i < SIZE; i++) { const k = at + i; re[i] = k >= 0 && k < x.length ? x[k] * win[i] : 0; im[i] = 0; }
    fft(re, im);
    let sum = 0, all = 0;
    for (let b = 0; b < BANDS; b++) {
      let power = 0; for (let k = EDGES[b]; k < EDGES[b + 1]; k++) power += re[k] * re[k] + im[k] * im[k];
      const m = level(power);
      if (m > prev[b]) sum += m - prev[b];
      prev[b] = m; all += power;
    }
    const whole = level(all);
    if (whole > was) sum += WHOLE * (whole - was);
    was = whole;
    flux[f] = sum;
  }
  // take away the local average (about 0.5 s), keep what sticks out, then smooth a little so a period need not be a whole step
  const acc = new Float64Array(n + 1); for (let i = 0; i < n; i++) acc[i + 1] = acc[i] + flux[i];
  const half = Math.round(FPS / 4), peaks = flux.map((v, i) => { const a = Math.max(0, i - half), b = Math.min(n, i + half + 1); return Math.max(0, v - (acc[b] - acc[a]) / (b - a)); });
  const kernel = [0.25, 0.6, 1, 0.6, 0.25];
  const out = peaks.map((_, i) => kernel.reduce((s, w, k) => s + w * (peaks[i + k - 2] || 0), 0));
  let mean = 0; for (const v of out) mean += v; mean /= n || 1;
  let dev = 0; for (const v of out) dev += (v - mean) ** 2; dev = Math.sqrt(dev / (n || 1)) || 1;
  return { env: out.map(v => v / dev), mean: mean / dev };
}

// -> { period (in frames, fractional), confidence 0..1 }
function tempo(env, mean, minBpm, maxBpm) {
  const n = env.length, lo = Math.max(2, Math.floor(60 * FPS / maxBpm)), hi = Math.min(Math.ceil(60 * FPS / minBpm), Math.floor(n / 2));
  if (hi <= lo) return { period: 0, confidence: 0 };
  const z = env.map(v => v - mean);
  let zero = 0; for (const v of z) zero += v * v; zero /= n;
  const ac = new Float64Array(hi + 2);
  for (let l = lo - 1; l <= hi + 1; l++) { let s = 0; for (let i = l; i < n; i++) s += z[i] * z[i - l]; ac[l] = zero ? s / (n - l) / zero : 0; }
  const peakNear = (c, spread) => { let best = 0; for (let l = Math.max(lo, Math.floor(c - spread)); l <= Math.min(hi, Math.ceil(c + spread)); l++) if (!best || ac[l] > ac[best]) best = l; return best; };
  let best = 0, score = -Infinity;
  for (let l = lo; l <= hi; l++) {
    if (!(ac[l] >= ac[l - 1] && ac[l] >= ac[l + 1])) continue;
    const s = ac[l] * Math.exp(-0.5 * Math.log2(60 * FPS / l / 120) ** 2);
    if (s > score) { score = s; best = l; }
  }
  if (!best) return { period: 0, confidence: 0 };
  // a period that repeats nearly as well at half or a third of the length is the beat; the longer one is two or three beats
  for (let again = true; again;) {
    again = false;
    for (const k of [3, 2]) {
      const l = peakNear(best / k, 1 + best / k * 0.03);
      if (l && l < best && ac[l] >= 0.9 * ac[best]) { best = l; again = true; break; }
    }
  }
  const confidence = Math.max(0, Math.min(1, ac[best]));
  // refine on a multiple of the period: the error of a whole step is divided by the multiple
  let period = best;
  for (let k = 1; k <= 8; k++) {
    const c = Math.round(period * k); if (c + 3 >= n / 2) break;
    const value = l => { let s = 0; for (let i = l; i < n; i++) s += z[i] * z[i - l]; return s / (n - l); };
    let top = c, tv = -Infinity; for (let l = c - 2; l <= c + 2; l++) { const v = value(l); if (v > tv) { tv = v; top = l; } }
    const a = value(top - 1), b = value(top + 1), d = a - 2 * tv + b;
    period = (top + (d < 0 ? 0.5 * (a - b) / d : 0)) / k;
  }
  return { period, confidence };
}

function track(env, period) {
  const n = env.length, score = new Float64Array(n), from = new Int32Array(n).fill(-1);
  const near = Math.max(1, Math.round(period / 2)), far = Math.round(period * 2);
  for (let t = 0; t < n; t++) {
    let best = 0, at = -1;
    for (let p = Math.max(0, t - far); p <= t - near; p++) {
      const s = score[p] - 100 * Math.log((t - p) / period) ** 2;
      if (s > best) { best = s; at = p; }
    }
    score[t] = env[t] + best; from[t] = at;
  }
  let end = n - 1; for (let t = Math.max(0, n - Math.ceil(period)); t < n; t++) if (score[t] > score[end]) end = t;
  const beats = []; for (let t = end; t >= 0; t = from[t]) beats.push(t);
  beats.reverse();
  // no beats in the silence before the music starts or after it stops
  const strength = beats.map(b => Math.max(...env.subarray(Math.max(0, b - 3), b + 4)));
  const floor = 0.15 * [...strength].sort((a, b) => a - b)[Math.floor(strength.length / 2)];
  let a = 0, b = beats.length;
  while (a < b && !(strength[a] > floor)) a++;
  while (b > a && !(strength[b - 1] > floor)) b--;
  return beats.slice(a, b);
}

// move an estimate (seconds) to the point near it where the sound rises most sharply
function sharpen(x, sec) {
  const w = Math.round(RATE * 0.005), reach = Math.round(RATE * 0.04), mid = Math.round(sec * RATE);
  const lo = mid - reach - w, len = 2 * (reach + w) + 1, acc = new Float64Array(len + 1);
  for (let i = 0; i < len; i++) { const k = lo + i, d = k > 0 && k < x.length ? x[k] - x[k - 1] : 0; acc[i + 1] = acc[i] + d * d; }
  let best = 0, at = -1, before = 0, after = 0;
  for (let i = w; i <= len - w; i++) {
    const a = acc[i + w] - acc[i], b = acc[i] - acc[i - w];
    if (a - b >= best && a - b > 0) { best = a - b; at = lo + i; before = b; after = a; }
  }
  return at >= 0 && after > 3 * before ? Math.max(0, at) / RATE : sec;
}

// samples (mono, RATE Hz, -1..1) -> { bpm, confidence, beats: [seconds], reason?: 'silent' | 'short' | 'unsteady' }
export function findBeats(x, { minBpm = BEATS.minBpm, maxBpm = BEATS.maxBpm } = {}) {
  const none = reason => ({ bpm: null, confidence: 0, beats: [], reason });
  if (x.length < RATE * BEATS.minSec) return none('short');
  let peak = 0; for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > peak) peak = Math.abs(x[i]);
  if (!(peak > 10 ** (BEATS.silentDb / 20))) return none('silent');
  const { env, mean } = onsetStrength(x), { period, confidence } = tempo(env, mean, minBpm, maxBpm);
  if (!period || confidence < BEATS.minConfidence) return { ...none('unsteady'), confidence: +confidence.toFixed(2) };
  const beats = track(env, period).map(f => sharpen(x, f * HOP / RATE)).filter((t, i, a) => i === 0 || t > a[i - 1]);
  if (beats.length < 2) return none('unsteady');
  // the tempo of the beats as placed: the middle of the gaps
  const gaps = beats.slice(1).map((t, i) => t - beats[i]).sort((a, b) => a - b);
  const mid = gaps.slice(Math.floor(gaps.length * 0.2), Math.ceil(gaps.length * 0.8));
  return { bpm: +(60 * mid.length / mid.reduce((s, g) => s + g, 0)).toFixed(1), confidence: +confidence.toFixed(2), beats };
}

// findBeats over [startUs, startUs + durUs) of the file's first sound stream (the whole file without them); times are from startUs
export function beatsInFile(file, { startUs = 0, durUs, minBpm, maxBpm } = {}) {
  const tooLong = () => new Error(`beats can be found in at most ${BEATS.maxSec} s (20 minutes) of sound; trim or split the clip first`);
  if (durUs > BEATS.maxSec * US) throw tooLong();
  assertPlainFormat(file);
  const r = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', ...SAFE_INPUT, ...(startUs ? ['-ss', (startUs / US).toFixed(6)] : []), '-t', ((durUs ?? (BEATS.maxSec + 1) * US) / US).toFixed(6), '-i', `file:${file}`,
    '-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', '-'], { timeout: 180000, maxBuffer: 1 << 28 });
  if (r.error?.code === 'ENOENT') throw new Error('ffmpeg is not installed, so beats cannot be found');
  if (r.error?.code === 'ENOBUFS') throw tooLong();
  if (r.error) throw new Error(`could not read the sound of ${path.basename(file)} (${r.error.code === 'ETIMEDOUT' ? 'it took too long' : r.error.message})`);
  if (r.status !== 0) throw new Error(/matches no streams/.test(String(r.stderr)) ? 'the file has no sound' : `could not read the sound of ${path.basename(file)}`);
  const b = r.stdout, x = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.length & ~3)));
  if (durUs === undefined && x.length > BEATS.maxSec * RATE) throw tooLong();
  return findBeats(x, { minBpm, maxBpm });
}

// every Nth of the beats (µs), from the startBeat-th one (1 = the first), each moved to the nearest frame
export function cutTimes(beatsUs, { every = 1, startBeat = 1, fps = 30 } = {}) {
  const sorted = [...beatsUs].sort((a, b) => a - b), out = [];
  for (let i = startBeat - 1; i < sorted.length; i += every) {
    const t = Math.round(Math.round(sorted[i] * fps / US) * US / fps);
    if (t !== out.at(-1)) out.push(t);
  }
  return out;
}
