// Upscale and flicker removal (CC-129), all local with ffmpeg. A clip's media file is re-rendered into a COPY (the original is only
// read) and the clip is pointed at the copy with replaceMedia (core.js, enhanceMedia).
//
// HONEST LIMITS: upscaling here is plain lanczos resampling. It makes the picture bigger and adds NO real detail; it is not CapCut's
// AI enhancement. Deflicker is ffmpeg's `deflicker` filter (it evens out the brightness of each frame against its neighbours).
//
// Copy: <project>/Resources/mcp_enhance/<stem>-enhanced-<pathKey>-<random>.mov (or .png for an image), plus <file>.json that names the
// original, so a clip is never enhanced twice (that would stack the loss) and can be restored.
//  - video: H.264 (crf 14, yuv420p, so the result plays everywhere), picture timestamps kept frame for frame (no frame is added or
//    dropped, so a variable frame rate stays as it was); the first sound stream is COPIED when a .mov can carry it (no encoder delay),
//    otherwise encoded as AAC; rotation in the file is applied to the pixels, so the copy has no rotation flag;
//  - image: PNG.
// Framing: the clip's scale in CapCut is relative to the picture fitted into the canvas, not to its pixels (see core.js, CC-040), so
// a copy with the same shape shows at the same size. The new size keeps the shape (to within one pixel, sizes are even).
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { SAFE_INPUT, assertPlainFormat } from './ffsafe.js';

export const ENHANCE = { dir: 'mcp_enhance', maxSide: 3840, minFactor: 1.25, maxFactor: 4, maxSec: 900, maxMegapixelFrames: 150000, spareBytes: 500e6,
  deflickerFrames: 15, timeout: 3600000, measureFrames: 600, version: 1 };
// sound a .mov can carry as it is
const COPY_AUDIO = new Set(['aac', 'mp3', 'ac3', 'eac3', 'alac', 'pcm_s16le', 'pcm_s16be', 'pcm_s24le', 'pcm_s24be', 'pcm_s32le', 'pcm_f32le', 'pcm_u8']);
const TAGS = { color_space: '-colorspace', color_primaries: '-color_primaries', color_transfer: '-color_trc' };
const num = x => (Number.isFinite(parseFloat(x)) ? parseFloat(x) : 0);
const frac = s => { const m = /^(\d+)\/(\d+)$/.exec(String(s)); return m && Number(m[2]) ? [Number(m[1]), Number(m[2])] : null; };

export function run(args, what, timeout = ENHANCE.timeout) {
  const r = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { timeout, killSignal: 'SIGKILL', maxBuffer: 1 << 28 });
  if (r.error?.code === 'ENOENT') throw new Error(`ffmpeg is not installed, so ${what} is not possible; nothing was changed`);
  if (r.error?.code === 'ETIMEDOUT') throw new Error(`ffmpeg took longer than ${Math.round(timeout / 60000)} minutes (${what}) and was stopped; nothing was changed`);
  if (r.error || r.status !== 0) throw new Error(`ffmpeg failed (${r.error?.code || String(r.stderr).trim().split('\n').pop()?.slice(0, 200)}) while ${what}; nothing was changed`);
  return r.stdout;
}

export function probe(file, kind, copyName = 'the enhanced copy') {
  assertPlainFormat(file);
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-show_streams', '-show_format', '-of', 'json', `file:${file}`], { timeout: 30000, maxBuffer: 1 << 24 }).toString());
  const streams = j.streams || [], v = streams.find(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1), a = streams.find(s => s.codec_type === 'audio');
  const name = path.basename(file);
  if (!v) throw new Error(`${name} has no picture`);
  let width = Number(v.width), height = Number(v.height);
  if (!(width >= 16 && height >= 16 && width <= 8192 && height <= 8192)) throw new Error(`${name} has an unsupported picture size`);
  const rot = (((Math.round((v.side_data_list || []).find(x => 'rotation' in x)?.rotation ?? Number(v.tags?.rotate ?? 0)) % 360) + 360) % 360);
  if (rot === 90 || rot === 270) [width, height] = [height, width];   // ffmpeg turns the pixels, so the copy has the size that is shown
  const pix = v.pix_fmt || '';
  if (/(yuva|rgba|bgra|argb|abgr|gbrap)/.test(pix) && kind === 'video') throw new Error(`${name} has transparency (${pix}); ${copyName} would lose it, so it is refused`);
  const alphaTag = Object.entries(v.tags || {}).find(([k]) => k.toLowerCase() === 'alpha_mode');
  if (kind === 'video' && alphaTag && String(alphaTag[1]) === '1') throw new Error(`${name} has transparency (alpha_mode tag, as in WebM with alpha); ${copyName} would lose it, so it is refused`);
  if (/smpte2084|arib-std-b67/.test(v.color_transfer || '')) throw new Error(`${name} is HDR (${v.color_transfer}); the 8-bit copy would look wrong, so it is refused`);
  const movFamily = /(^|,)mov(,|$)/.test(j.format?.format_name || ''), zero = movFamily ? 0 : num(j.format?.start_time);
  const info = { width, height, rotation: rot, pixFmt: pix, codec: v.codec_name, hasAudio: !!a, audioCodec: a?.codec_name ?? null, audioRate: a ? Number(a.sample_rate) : 0, audioChannels: a ? Number(a.channels) : 0,
    startTime: num(j.format?.start_time), videoStart: num(v.start_time) - zero, audioStart: a ? num(a.start_time) - zero : 0, zero, size: num(j.format?.size),
    tags: Object.fromEntries(Object.entries(TAGS).filter(([k]) => /^[a-z0-9-]+$/.test(v[k] || '') && v[k] !== 'unknown').map(([k, flag]) => [flag, v[k]])) };
  if (kind === 'image') return { ...info, frames: 1, fps: null, durationSec: 0, packets: 1, variableRate: false };
  const avg = frac(v.avg_frame_rate) || frac(v.r_frame_rate), r = frac(v.r_frame_rate);
  const durationSec = num(v.duration) || num(j.format?.duration);
  if (!avg || !(avg[0] / avg[1] > 0) || avg[0] / avg[1] > 240) throw new Error(`${name} has no usable frame rate`);
  if (!(durationSec > 0)) throw new Error(`${name} has no readable length`);
  const rate = avg[0] / avg[1];
  const frames = Number(v.nb_frames) > 0 ? Number(v.nb_frames) : Math.max(1, Math.round(durationSec * rate));
  return { ...info, fps: avg, rate, durationSec, frames, variableRate: !!r && Math.abs(r[0] / r[1] - rate) > rate * 0.01 };
}

const even = n => Math.max(2, 2 * Math.round(n / 2));
// -> { width, height, factor }; refuses a result past the limits
export function targetSize(info, upscale) {
  const f = upscale ?? 1;
  const width = even(info.width * f), height = even(info.height * f);
  if (Math.max(width, height) > ENHANCE.maxSide) {
    const top = Math.floor(ENHANCE.maxSide / Math.max(info.width, info.height) * 100) / 100;
    throw new Error(`the result would be ${width}x${height}; the longest side is limited to ${ENHANCE.maxSide} px (4K)${top >= ENHANCE.minFactor ? `, so the largest factor for this file is ${top}` : ', and this file is already as large as that allows'}`);
  }
  return { width, height, factor: f };
}

// The video is encoded with a bit-rate ceiling (-maxrate, with a buffer of one second of it), so the estimate is a bound, not a guess:
// x264 stays within maxrate x length plus one buffer. The ceiling is the larger of 0.4 bit per output pixel and frame and 1.5x the
// source's own rate scaled by the pixel ratio, and never more than 400 Mbit/s (so the numbers stay far below 2^31). Busy or grainy
// pictures reach it (and are then a little softer than crf 14); easy ones come out far smaller. The sound counts as PCM; the
// container adds 2 % and 64 kB.
export const MAX_RATE = 400e6;
export function estimate(info, size, kind) {
  const pixels = size.width * size.height;
  if (kind === 'image') return { estimatedBytes: Math.ceil(pixels * 4), estimatedSeconds: 2, workBytes: 0 };
  const audio = info.hasAudio ? info.durationSec * (info.audioRate * info.audioChannels * 2) : 0;   // upper bound: as if it were PCM
  const srcRate = info.size * 8 / info.durationSec, ratio = pixels / (info.width * info.height);
  const maxrate = Math.min(MAX_RATE, Math.ceil(Math.max(pixels * info.rate * 0.4, 1.5 * srcRate * ratio))), bufsize = maxrate;
  return { maxrate, bufsize, estimatedBytes: Math.ceil(((maxrate * info.durationSec + bufsize) / 8 + audio) * 1.02 + 65536), estimatedSeconds: Math.max(2, Math.round(info.frames * pixels / 1e6 * 0.012 + 2)), workBytes: 0 };
}

// the filter chain, shared by the render and the dry run
export function filterChain(size, { deflicker, deflickerFrames = ENHANCE.deflickerFrames, sharpen }, kind) {
  const f = [];
  if (deflicker && kind === 'video') f.push(`deflicker=size=${deflickerFrames}:mode=am`);
  f.push(`scale=${size.width}:${size.height}:flags=lanczos`);
  if (sharpen) f.push('unsharp=luma_msize_x=5:luma_msize_y=5:luma_amount=0.4:chroma_amount=0');
  return f.join(',');
}

export function renderArgs(p, out) {
  const { info } = p, chain = filterChain(p.size, p.options, p.kind);
  if (p.kind === 'image') return [...SAFE_INPUT, '-i', `file:${p.source}`, '-vf', chain, '-frames:v', '1', '-c:v', 'png', '-f', 'image2', '-update', '1', `file:${out}`];
  const copy = !info.hasAudio || COPY_AUDIO.has(info.audioCodec);
  return [...SAFE_INPUT, '-i', `file:${p.source}`, '-map', '0:v:0', ...(info.hasAudio ? ['-map', '0:a:0'] : []),
    '-vf', chain, '-fps_mode', 'passthrough', '-c:v', 'libx264', '-preset', 'medium', '-crf', '14', '-maxrate', String(p.maxrate), '-bufsize', String(p.bufsize), '-pix_fmt', 'yuv420p', ...Object.entries(info.tags).flat(),
    ...(info.hasAudio ? ['-c:a', copy ? 'copy' : 'aac', ...(copy ? [] : ['-b:a', '192k'])] : []),
    '-map_metadata', '0', '-metadata:s:v:0', 'rotate=0', '-movflags', 'use_metadata_tags', '-max_muxing_queue_size', '4096', '-f', 'mov', `file:${out}`];
}

// Flicker of a clip's file: the first measureFrames pictures are shrunk, and for each the mean grey level (0-255) is taken. A frame
// that differs from the mean of its two neighbours is flicker; the number is the root mean square of those differences, so a slow fade or a
// steady brightness does not count. (A hard cut counts as a spike; it is the same before and after.)
export function measureFlicker(file, maxFrames = ENHANCE.measureFrames) {
  const b = run([...SAFE_INPUT, '-i', `file:${file}`, '-map', '0:v:0', '-frames:v', String(maxFrames), '-fps_mode', 'passthrough', '-vf', 'scale=48:48:flags=area,format=gray', '-f', 'rawvideo', '-'], 'measuring flicker', 600000);
  const n = Math.floor(b.length / 2304);
  if (n < 3) return { flicker: 0, frames: n };
  const m = Array.from({ length: n }, (_, i) => { let s = 0; for (let k = 0; k < 2304; k++) s += b[i * 2304 + k]; return s / 2304; });
  let sq = 0;
  for (let i = 1; i < n - 1; i++) { const d = m[i] - (m[i - 1] + m[i + 1]) / 2; sq += d * d; }
  return { flicker: +Math.sqrt(sq / (n - 2)).toFixed(3), frames: n };
}

// ---- the record beside each copy ----
export const recordPath = abs => `${abs}.json`;
const stemOf = file => path.basename(String(file).replace(/\\/g, '/').replace(/^.*\//, ''), path.extname(file)).replace(/[^\p{L}\p{N} _.-]/gu, '_').slice(0, 60);
const pathKey = stored => crypto.createHash('sha256').update(String(stored)).digest('hex').slice(0, 8);
const lstat = f => { try { return fs.lstatSync(f); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };

// <project>/Resources/mcp_enhance must be real folders inside the project: a link would send the files somewhere else
export function assertOwnFolder(projectDir, dirName = ENHANCE.dir) {
  let at = projectDir;
  for (const name of ['Resources', dirName]) {
    at = path.join(at, name);
    const st = lstat(at);
    if (!st) return;
    if (st.isSymbolicLink() || !st.isDirectory() || fs.realpathSync(at) !== path.join(fs.realpathSync(path.dirname(at)), name)) {
      throw new Error(`${at} is a link or not a folder, so nothing is written there; nothing was changed`);
    }
  }
}

// counts only beside a copy of this project or of a project next to it (a clone), in real folders, with the name this tool gives
export function readRecord(abs, projectDir) {
  if (!abs) return null;
  const dir = path.dirname(path.resolve(abs)), project = path.dirname(path.dirname(dir));
  if (path.basename(dir) !== ENHANCE.dir || path.basename(path.dirname(dir)) !== 'Resources') return null;
  try {
    if (fs.realpathSync(path.dirname(project)) !== fs.realpathSync(path.dirname(path.resolve(projectDir)))) return null;
    assertOwnFolder(project);
    if (lstat(recordPath(abs))?.isSymbolicLink() || lstat(abs)?.isSymbolicLink()) return null;
    const r = JSON.parse(fs.readFileSync(recordPath(abs), 'utf8'));
    if (typeof r?.source !== 'string' || !r.source) return null;
    const name = path.basename(abs), prefix = `${stemOf(r.source)}-enhanced-${pathKey(r.source)}-`;
    return name.startsWith(prefix) && /^[0-9a-f]{12}\.(mov|png)$/.test(name.slice(prefix.length)) ? r : null;
  } catch { return null; }
}
export function writeRecord(abs, record) {
  const tmp = `${recordPath(abs)}.mcptmp`;
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx' });
  fs.renameSync(tmp, recordPath(abs));
}

// Everything that can be refused is refused here, before anything is written. -> what make() needs.
export function plan(source, projectDir, { kind, upscale, deflicker, deflickerFrames, sharpen, stored = source }) {
  // (the env values only let the tests reach the limits without huge files)
  const lim = { maxSec: Number(process.env.CAPCUT_MCP_ENHANCE_MAX_SEC) || ENHANCE.maxSec, maxMpf: Number(process.env.CAPCUT_MCP_ENHANCE_MAX_MPF) || ENHANCE.maxMegapixelFrames, spare: process.env.CAPCUT_MCP_ENHANCE_SPARE_BYTES ? Number(process.env.CAPCUT_MCP_ENHANCE_SPARE_BYTES) : ENHANCE.spareBytes };
  assertOwnFolder(projectDir);
  const options = { deflicker: !!deflicker, deflickerFrames: deflickerFrames ?? ENHANCE.deflickerFrames, sharpen: !!sharpen };
  if (!options.deflicker && upscale === undefined) throw new Error('ask for at least one of upscale and deflicker');
  if (kind === 'image' && options.deflicker) throw new Error('an image has no frames to compare, so deflicker is refused; use upscale');
  const info = probe(source, kind);
  if (kind === 'image' && info.hasAudio) throw new Error(`${path.basename(source)} has sound, so it is not an image`);
  const size = targetSize(info, upscale);
  if (kind === 'video') {
    if (info.durationSec > lim.maxSec) throw new Error(`${path.basename(source)} is ${Math.round(info.durationSec)} s long; this tool is limited to ${lim.maxSec / 60} minutes of source file, because the whole file is re-rendered`);
    const work = info.frames * size.width * size.height / 1e6;
    if (work > lim.maxMpf) throw new Error(`the result would be about ${Math.round(work)} megapixel-frames (${info.frames} frames of ${size.width}x${size.height}); this tool is limited to ${lim.maxMpf}. Use a shorter file or a smaller factor`);
  }
  const est = estimate(info, size, kind);
  const dir = path.join(projectDir, 'Resources', ENHANCE.dir);
  const nonce = crypto.randomBytes(6).toString('hex');
  const out = path.join(dir, `${stemOf(source)}-enhanced-${pathKey(stored)}-${nonce}.${kind === 'image' ? 'png' : 'mov'}`);
  let at = dir; while (!fs.existsSync(at)) at = path.dirname(at);
  const fsStat = fs.statfsSync(at), free = fsStat.bavail * fsStat.bsize;
  if (free < est.estimatedBytes * 1.1 + lim.spare) throw new Error(`not enough disk space: the enhanced copy needs up to about ${Math.ceil(est.estimatedBytes / 1e6)} MB plus ${lim.spare / 1e6} MB spare, and only ${Math.floor(free / 1e6)} MB are free; nothing was changed`);
  return { source, out, dir, projectDir, kind, info, size, options, ...est, freeBytes: free };
}

function removeStaleParts(dir) {
  let names; try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const pid = Number(/^\.part-(\d+)-/.exec(name)?.[1]);
    if (!pid) continue;
    if (pid !== process.pid) { try { process.kill(pid, 0); continue; } catch (e) { if (e.code !== 'ESRCH') continue; } }
    fs.rmSync(path.join(dir, name), { force: true });
  }
}

// the finished file against the source: same frames and length, sound and picture start where they did, the expected size
export function check(p, file) {
  const o = probe(file, p.kind);
  if (o.width !== p.size.width || o.height !== p.size.height) throw new Error(`the copy is ${o.width}x${o.height}, not ${p.size.width}x${p.size.height}, so it was not kept; nothing was changed`);
  if (p.kind === 'video') {
    const count = f => { const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-count_packets', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_packets', '-of', 'json', `file:${f}`], { timeout: 600000, maxBuffer: 1 << 20 }).toString()); return Number(j.streams?.[0]?.nb_read_packets); };
    const a = count(p.source), b = count(file);
    if (a !== b) throw new Error(`the copy has ${b} frames, the original ${a}, so it was not kept; nothing was changed`);
    if (Math.abs(o.durationSec - p.info.durationSec) > 0.1 + 1 / p.info.rate) throw new Error(`the copy is ${o.durationSec.toFixed(2)} s long, the original ${p.info.durationSec.toFixed(2)} s, so it was not kept; nothing was changed`);
    if (p.info.hasAudio) {
      if (!o.hasAudio) throw new Error('the copy lost the sound, so it was not kept; nothing was changed');
      const shift = (o.audioStart - o.videoStart) - (p.info.audioStart - p.info.videoStart);
      if (Math.abs(shift) > 0.05) throw new Error(`sound and picture of the copy would be ${shift.toFixed(2)} s out of step with the original, so it was not kept; nothing was changed`);
    }
    if (Math.abs(o.videoStart - p.info.videoStart) > 0.1) throw new Error('the picture of the copy starts at another time than the original, so it was not kept; nothing was changed');
  }
  return o;
}

// Writes the copy; says how flicker changed.
export function make(p) {
  assertOwnFolder(p.projectDir);
  removeStaleParts(p.dir);
  const madeDir = !fs.existsSync(p.dir), part = path.join(p.dir, `.part-${process.pid}-${path.basename(p.out)}`);
  const before = p.options.deflicker ? measureFlicker(p.source) : null;
  try {
    fs.mkdirSync(p.dir, { recursive: true });
    fs.rmSync(part, { force: true });
    run(renderArgs(p, part), 'rendering the enhanced copy');
    check(p, part);
    const after = p.options.deflicker ? measureFlicker(part) : null;
    if (fs.existsSync(p.out)) throw new Error('the output name is already taken; nothing was changed');
    fs.renameSync(part, p.out);
    return { bytes: fs.statSync(p.out).size, ...(before && { flicker: { unit: 'grey levels (0-255), rms of each frame against the mean of its neighbours, first ' + before.frames + ' frames', before: before.flicker, after: after.flicker, reduced: after.flicker < before.flicker } }) };
  } catch (e) {
    try { fs.rmSync(part, { force: true }); if (madeDir) fs.rmdirSync(p.dir); } catch {}
    throw e;
  }
}
