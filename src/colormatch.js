// Colour match (CC-070): measure two clips locally with ffmpeg and suggest basic adjustments that move the target's picture toward the reference.
// Nothing is downloaded or sent. Measured on 6 frames, the one showing at the start of each of 6 equal slots of the part of the file a clip uses, shrunk to 64 x 36, as 8-bit
// RGB in the file's own (gamma-encoded, sRGB-like) values, scaled to 0..1; the file's colour tags are whatever ffmpeg's converter assumes. Luma is Rec.709 weights on those values.
//
// The slider -> picture scale of CapCut is UNVERIFIED (no real project holds a moved slider, see adjust.js). The suggestion therefore uses a stated MODEL of the
// sliders, on values 0..1, applied in this order (u = slider / 100):
//   contrast    v = (v - 0.5) * (1 + 0.5 u) + 0.5          brightness  v = v + 0.25 u           (each channel, then clipped to 0..1)
//   saturation  c = Y + (1 + u) (c - Y)  (Y = luma)         temperature R += 0.2 u, B -= 0.2 u    tint  G -= 0.2 u, R and B += 0.1 u   (positive = warmer / more magenta)
// The model is a guess at CapCut's look, not its code. The sliders are solved against this model on the sampled pixels, then written as ordinary sliders.
import path from 'path';
import { spawnSync } from 'child_process';
import { SAFE_INPUT, assertPlainFormat } from './ffsafe.js';

const US = 1e6;
export const MATCH = { frames: 6, width: 64, timeoutMs: 300000, iterations: 4 };
export const MODEL = { contrast: 0.5, brightness: 0.25, temperature: 0.2, tint: 0.2 };   // picture change per full slider (100)
const W = [0.2126, 0.7152, 0.0722];
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const c01 = x => (x < 0 ? 0 : x > 1 ? 1 : x);

// Sampling, in three steps that can each be checked:
//  1. ffprobe lists the presentation time of every video packet of the file (no decoding); the part [startUs, startUs + durUs) is taken in the file's own timeline (container start time added).
//  2. For each of n slots of equal length the frame shown at the slot's START is chosen: the last frame at or before it. Only frames that start inside the part, or the one showing at the part's
//     start when its display time reaches into the part, can be chosen; a part with no such frame is refused. Nothing outside the part is ever substituted.
//  3. ffmpeg decodes (from just before the first chosen frame, or from the file's start when that fails) and keeps exactly the frames whose time matches a chosen one; the count must equal the chosen
//     count, or the file is refused. A still image is its single picture.
export const sampleRate = (durUs, n = MATCH.frames) => (durUs > 0 ? n * US / durUs : 1);
const FW = MATCH.width, FH = 36, FBYTES = FW * FH * 3, EPS = 2e-6;

// [{ pts, end }] (seconds, sorted) of the video packets, and the container start time
export function listFrames(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,duration_time:format=start_time', '-of', 'csv=p=0', `file:${file}`], { timeout: MATCH.timeoutMs, maxBuffer: 1 << 28 });
  if (r.error?.code === 'ENOENT') throw new Error('ffprobe is not installed, so colours cannot be measured');
  if (r.error || r.status !== 0) throw new Error(`could not list the frames of ${path.basename(file)}`);
  const lines = r.stdout.toString().split('\n').map(l => l.trim()).filter(Boolean), pk = [];
  let start = NaN;
  for (const l of lines) {
    const [a, b] = l.split(',');
    const t = parseFloat(a);
    if (b === undefined) { start = t; continue; }   // the format line has one field (N/A gives NaN)
    // a packet without a presentation time (seen in AVI with B-frames) cannot be placed, and leaving it out would measure a wrong frame: refuse
    if (!Number.isFinite(t)) throw new Error(`${path.basename(file)} has pictures without a display time (an AVI with B-frames, for example), so the right frame cannot be picked; convert it to mp4 first`);
    pk.push({ pts: t, dur: parseFloat(b) });
  }
  if (!Number.isFinite(start)) { if (pk.length) throw new Error(`${path.basename(file)} has no start time, so the used part cannot be placed in it`); start = 0; }
  pk.sort((x, y) => x.pts - y.pts);
  for (let i = 1; i < pk.length; i++) if (pk[i].pts <= pk[i - 1].pts + EPS) throw new Error(`${path.basename(file)} has two pictures with the same time, so its frames cannot be told apart`);
  const step = pk.length > 1 ? pk[pk.length - 1].pts - pk[pk.length - 2].pts : 0;
  const frames = pk.map((f, i, all) => ({ pts: f.pts, end: all[i + 1] ? all[i + 1].pts : f.pts + (f.dur > 0 ? f.dur : step) }));
  if (!frames.length) throw new Error(`${path.basename(file)} has no picture`);
  return { frames, start };
}

// the frames (indices into `frames`) for the n slots of [a, b) (seconds, file timeline), with a note when something is not as it seems
export function chooseFrames(frames, a, b, n = MATCH.frames) {
  if (!Number.isFinite(a) || !Number.isFinite(b) || !(n >= 1)) throw new Error('the used part of the file has no valid start or length');
  const picks = [], notes = [];
  let before = false;
  for (let k = 0; k < n; k++) {
    const sk = a + k * (b - a) / n;
    let i = -1; for (let j = 0; j < frames.length && frames[j].pts <= sk + EPS; j++) i = j;
    if (i < 0) i = 0;
    if (frames[i].pts < a - EPS) {
      if (frames[i].end > a + EPS) before = true;
      else i++;
    }
    if (i >= frames.length || frames[i].pts >= b - EPS) throw new Error('the used part of the file holds no picture (it ends after the last frame, or is shorter than a frame between two frames)');
    picks.push(i);
  }
  if (before) notes.push('the part starts between frames, so the frame showing at its start was used');
  return { picks, notes };
}

// The frames of a file as Uint8Array r,g,b ... , one per slot (a frame chosen for several slots is the same array); `.distinct` is how many different frames, `.notes` anything to say.
// `vf` adds a filter after the scale (tests render adjustments this way).
export function readFrames(file, { startUs = 0, durUs = 0, n = MATCH.frames, image = false, vf = '' } = {}) {
  assertPlainFormat(file);
  const scale = `scale=${FW}:${FH}:flags=area${vf ? ',' + vf : ''},format=rgb24`;
  const decode = (pre, sel, count, seek) => {
    const args = ['-nostdin', '-v', 'error', ...SAFE_INPUT, ...(seek > 0 ? ['-ss', seek.toFixed(6), '-copyts'] : ['-copyts']), '-i', `file:${file}`, '-map', '0:v:0', '-an', '-sn', '-dn',
      '-vf', `${pre}${sel ? `select='${sel}',` : ''}${scale}`, '-fps_mode', 'passthrough', ...(count ? ['-frames:v', String(count)] : []), '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'];
    const r = spawnSync('ffmpeg', args, { timeout: MATCH.timeoutMs, maxBuffer: 1 << 26 });
    if (r.error?.code === 'ENOENT') throw new Error('ffmpeg is not installed, so colours cannot be measured');
    if (r.error) throw new Error(`could not read the picture of ${path.basename(file)} (${r.error.code === 'ETIMEDOUT' ? 'it took too long; use a shorter clip' : r.error.message})`);
    const out = [];
    if (r.status === 0) for (let o = 0; o + FBYTES <= r.stdout.length; o += FBYTES) out.push(new Uint8Array(r.stdout.buffer, r.stdout.byteOffset + o, FBYTES));
    return out;
  };
  if (image) {
    const one = decode('', '', 1, 0);
    if (!one.length) throw new Error(`no picture could be read from ${path.basename(file)}`);
    return Object.assign(one, { distinct: 1, notes: [] });
  }
  if (!(durUs > 0)) throw new Error('the used part of the file has no length');
  const { frames, start } = listFrames(file);
  const a = start + startUs / US, b = a + durUs / US, { picks, notes } = chooseFrames(frames, a, b, n);
  const uniq = [...new Set(picks)].sort((x, y) => x - y), sel = uniq.map(i => `between(t,${(frames[i].pts - EPS).toFixed(7)},${(frames[i].pts + EPS).toFixed(7)})`).join('+');
  const first = frames[uniq[0]].pts;
  let got = decode('', sel, uniq.length, Math.max(0, first - 3));
  if (got.length !== uniq.length) got = decode('', sel, uniq.length, 0);
  if (got.length !== uniq.length) throw new Error(`the frames of ${path.basename(file)} could not be picked out exactly (${got.length} of ${uniq.length} came back; a file with few keyframes or odd timestamps); nothing was measured`);
  const byIndex = new Map(uniq.map((i, k) => [i, got[k]]));
  if (uniq.length < n) notes.push(`only ${uniq.length} different frame${uniq.length === 1 ? '' : 's'} lie in the used part, so the measurement rests on ${uniq.length === 1 ? 'it' : 'them'}`);
  return Object.assign(picks.map(i => byIndex.get(i)), { distinct: uniq.length, notes });
}

// pooled statistics of frames (arrays of r,g,b bytes, or floats 0..1 when `unit`)
export function statsOf(frames, unit = false) {
  const hist = new Array(256).fill(0), sum = [0, 0, 0];
  let n = 0, chroma = 0, sat = 0, ys = 0;
  for (const f of frames) for (let i = 0; i + 2 < f.length; i += 3) {
    const r = unit ? f[i] : f[i] / 255, g = unit ? f[i + 1] : f[i + 1] / 255, b = unit ? f[i + 2] : f[i + 2] / 255, y = W[0] * r + W[1] * g + W[2] * b;
    sum[0] += r; sum[1] += g; sum[2] += b; ys += y; n++;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    chroma += mx - mn; sat += mx > 0 ? (mx - mn) / mx : 0;
    hist[Math.min(255, Math.round(y * 255))]++;
  }
  const pct = p => { let a = 0; for (let k = 0; k < 256; k++) { a += hist[k]; if (a >= p * n) return k / 255; } return 1; };
  const rgb = sum.map(x => x / n), p5 = pct(0.05), p95 = pct(0.95);
  return { samples: n, lumaMean: ys / n, lumaP5: p5, lumaP95: p95, spread: p95 - p5, chroma: chroma / n, saturation: sat / n, r: rgb[0], g: rgb[1], b: rgb[2] };
}

// the slider model on one pixel set (floats 0..1, r,g,b), sliders in UI units
export function applyModel(frames, s = {}) {
  const gain = 1 + MODEL.contrast * (s.contrast || 0) / 100, br = MODEL.brightness * (s.brightness || 0) / 100, sat = 1 + (s.saturation || 0) / 100,
    t = MODEL.temperature * (s.temperature || 0) / 100, v = MODEL.tint * (s.tint || 0) / 100;
  return frames.map(f => {
    const o = new Float32Array(f.length - (f.length % 3));
    for (let i = 0; i < o.length; i += 3) {
      let r = c01((f[i] / 255 - 0.5) * gain + 0.5 + br), g = c01((f[i + 1] / 255 - 0.5) * gain + 0.5 + br), b = c01((f[i + 2] / 255 - 0.5) * gain + 0.5 + br);
      const y = W[0] * r + W[1] * g + W[2] * b;
      r = y + sat * (r - y); g = y + sat * (g - y); b = y + sat * (b - y);
      o[i] = c01(r + t + v / 2); o[i + 1] = c01(g - v); o[i + 2] = c01(b - t + v / 2);
    }
    return o;
  });
}
// the same model as an ffmpeg filter chain (what the tests render; also a way to preview the suggestion)
export function ffmpegFilter(s = {}) {
  const gain = 1 + MODEL.contrast * (s.contrast || 0) / 100, br = MODEL.brightness * (s.brightness || 0) / 100, sat = 1 + (s.saturation || 0) / 100,
    t = MODEL.temperature * (s.temperature || 0) / 100, v = MODEL.tint * (s.tint || 0) / 100, f = x => (+x.toFixed(6)).toString();
  const lut = (r, g, b) => `lutrgb=r='clip(${r},0,maxval)':g='clip(${g},0,maxval)':b='clip(${b},0,maxval)'`;
  const base = `(val/maxval-0.5)*${f(gain)}+0.5+${f(br)}`;
  const cc = [0, 1, 2].map(i => [0, 1, 2].map(j => f(i === j ? sat + (1 - sat) * W[j] : (1 - sat) * W[j])).join(':'));
  return [lut(`(${base})*maxval`, `(${base})*maxval`, `(${base})*maxval`),
    `colorchannelmixer=rr=${cc[0].split(':')[0]}:rg=${cc[0].split(':')[1]}:rb=${cc[0].split(':')[2]}:gr=${cc[1].split(':')[0]}:gg=${cc[1].split(':')[1]}:gb=${cc[1].split(':')[2]}:br=${cc[2].split(':')[0]}:bg=${cc[2].split(':')[1]}:bb=${cc[2].split(':')[2]}`,
    lut(`val+${f((t + v / 2) * 255)}`, `val-${f(v * 255)}`, `val-${f((t - v / 2) * 255)}`)].join(',');
}

// distance between two sets of stats, in percent of full scale: RMS over the channel means, spread and chroma
export const distance = (a, b) => +(100 * Math.sqrt([['r'], ['g'], ['b'], ['spread'], ['chroma']].reduce((n, [k]) => n + (a[k] - b[k]) ** 2, 0) / 5)).toFixed(3);

// params -> sliders (rounded to whole numbers, clamped to -100..100)
const toSliders = p => ({
  contrast: Math.round(clamp((p.gain - 1) / MODEL.contrast * 100, -100, 100)), brightness: Math.round(clamp(p.br / MODEL.brightness * 100, -100, 100)),
  saturation: Math.round(clamp((p.sat - 1) * 100, -100, 100)), temperature: Math.round(clamp(p.t / MODEL.temperature * 100, -100, 100)), tint: Math.round(clamp(p.v / MODEL.tint * 100, -100, 100)),
});

// Solve the sliders that move `target` frames (bytes) toward `ref` stats: a few rounds of closed-form corrections (spread -> contrast, mean luma -> brightness,
// chroma -> saturation, channel offsets -> temperature and tint) with the real clipping simulated on the sampled pixels each time.
export function solve(targetFrames, ref) {
  const p = { gain: 1, br: 0, sat: 1, t: 0, v: 0 };
  let cur = statsOf(targetFrames);
  const start = cur;
  for (let it = 0; it < MATCH.iterations; it++) {
    if (cur.spread > 0.01) p.gain = clamp(p.gain * clamp(ref.spread / cur.spread, 0.5, 2), 0.5, 1.5);
    else p.gain = clamp(p.gain, 0.5, 1.5);
    let s = toSliders(p); p.gain = 1 + MODEL.contrast * s.contrast / 100;
    cur = statsOf(applyModel(targetFrames, { contrast: s.contrast, brightness: s.brightness, saturation: s.saturation, temperature: s.temperature, tint: s.tint }), true);
    p.br = clamp(p.br + (ref.lumaMean - cur.lumaMean), -MODEL.brightness, MODEL.brightness);
    s = toSliders(p); p.br = MODEL.brightness * s.brightness / 100;
    cur = statsOf(applyModel(targetFrames, s), true);
    if (cur.chroma > 0.004) p.sat = clamp(p.sat * clamp(ref.chroma / cur.chroma, 0.5, 2), 0, 2);
    s = toSliders(p); p.sat = 1 + s.saturation / 100;
    cur = statsOf(applyModel(targetFrames, s), true);
    const dR = ref.r - cur.r, dG = ref.g - cur.g, dB = ref.b - cur.b;
    p.t = clamp(p.t + (dR - dB) / 2, -MODEL.temperature, MODEL.temperature);
    p.v = clamp(p.v - (dG - (dR + dB) / 2) / 1.5, -MODEL.tint, MODEL.tint);
    s = toSliders(p); p.t = MODEL.temperature * s.temperature / 100; p.v = MODEL.tint * s.tint / 100;
    cur = statsOf(applyModel(targetFrames, s), true);
  }
  return { sliders: toSliders(p), before: start, after: cur };
}

const show = s => Object.fromEntries(Object.entries(s).map(([k, v]) => [k, +v.toFixed(4)]));
// target / reference: { file, srcStartUs, srcDurUs, image }
export function matchColor(target, reference) {
  const rf = readFrames(reference.file, { image: reference.image, startUs: reference.srcStartUs, durUs: reference.srcDurUs });
  const tf = readFrames(target.file, { image: target.image, startUs: target.srcStartUs, durUs: target.srcDurUs });
  const ref = statsOf(rf), r = solve(tf, ref);
  const suggested = Object.fromEntries(Object.entries(r.sliders).filter(([, v]) => v !== 0));
  return { suggested, target: show(r.before), predictedAfter: show(r.after), reference: show(ref), differenceBefore: distance(r.before, ref), differenceAfter: distance(r.after, ref),
    framesMeasured: { target: tf.distinct, reference: rf.distinct }, ...((tf.notes.length || rf.notes.length) && { notes: [...tf.notes.map(x => `target: ${x}`), ...rf.notes.map(x => `reference: ${x}`)] }) };
}
