// Background removal (CC-124), all local: every frame of a clip's file is cut out by Apple's own Vision framework
// (VNGenerateForegroundInstanceMaskRequest, macOS 14+, the model is part of the operating system: nothing is downloaded,
// installed or sent anywhere) and written, with the matte as its alpha channel, into a COPY of the file. The original is only read.
// The clip is then pointed at the copy (core.js, removeBackground), like noise reduction (denoise.js).
//
// Route: native/segment.swift is compiled once with the machine's own swiftc (Xcode command line tools) into <repo>/.build,
// and called with a folder of frames. Other routes were rejected: onnxruntime-node downloads its binary in an install script (the
// loop forbids scripts) and a segmentation model needs a download with a licence to check; ffmpeg-only keying needs one plain colour.
//  - a video gets a .mov of ProRes 4444 (yuva444p12le as ffprobe reports it): the one alpha format whose pixel format ffprobe can show, and that editors
//    read. It is big (about 1 to 2 bytes a pixel and frame), which is why the plan reports the size first. HEVC with alpha was
//    tried and left out: ffprobe cannot show its alpha, so it could not be verified here.
//  - an image gets a .png with alpha;
//  - the sound is carried over as PCM, aligned to the source's time 0, so nothing moves.
// The matte is made on frames of at most 960 pixels wide and scaled up to the picture, so its edge is soft, not pixel-exact.
// Frames are cut out one by one: a subject the model finds in one frame and not in the next can flicker.
//
// The copy lives in <project>/Resources/mcp_cutout/ next to a <file>.json record naming the original; restore and re-run use it.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFileSync, spawnSync } from 'child_process';
import { SAFE_INPUT, assertPlainFormat } from './ffsafe.js';

export const CUTOUT = { dir: 'mcp_cutout', maxFrames: 9000, maxWidth: 960, spareBytes: 2e9, version: 1, stepTimeout: 1800000, segTimeout: 3600000 };
// rough speed of this route on an Apple Silicon Mac (a 640x360 clip): seconds per frame, plus a share that grows with the pixels
const SEC_PER_FRAME = 0.06, SEC_PER_MEGAPIXEL = 0.12;
const BYTES_PER_PIXEL = 2;        // ProRes 4444 with alpha, busy footage (flat synthetic pictures are far smaller)
const WORK_BYTES_PER_FRAME = 150e3;   // the small input frame and its matte
const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SEGMENTER_SOURCE = path.join(HERE, '..', 'native', 'segment.swift');

function run(cmd, args, what, timeout) {
  const r = spawnSync(cmd, args, { timeout, killSignal: 'SIGKILL', maxBuffer: 1 << 26 });
  if (r.error?.code === 'ENOENT') throw new Error(`${cmd} is not installed, so ${what} is not possible; nothing was changed`);
  if (r.error?.code === 'ETIMEDOUT') throw new Error(`${cmd} took longer than ${Math.round(timeout / 60000)} minutes (${what}) and was stopped; nothing was changed`);
  if (r.error || r.status !== 0) throw new Error(`${cmd} failed (${r.error?.code || String(r.stderr).trim().split('\n').pop()?.slice(0, 200)}) while ${what}; nothing was changed`);
  return r;
}
const ffmpeg = (args, what) => run('ffmpeg', ['-nostdin', '-v', 'error', ...args], what, CUTOUT.stepTimeout);

// The program that cuts frames out: segment <inFolder> <outFolder>. CAPCUT_MCP_SEGMENTER names another program with the same
// interface (used by the tests). Otherwise the Swift file is compiled once, into .build next to the source (never anywhere global).
export function segmenter({ compile = true } = {}) {
  const own = process.env.CAPCUT_MCP_SEGMENTER;
  if (own) { if (!fs.existsSync(own)) throw new Error('CAPCUT_MCP_SEGMENTER does not name a file; nothing was changed'); return own; }
  if (process.platform !== 'darwin') throw new Error('background removal uses Apple\'s Vision framework and works on macOS 14 or newer only; nothing was changed');
  const major = Number(String(spawnSync('sw_vers', ['-productVersion']).stdout || '').split('.')[0]);
  if (!(major >= 14)) throw new Error('background removal needs macOS 14 or newer (Apple\'s Vision foreground mask); nothing was changed');
  const src = fs.readFileSync(SEGMENTER_SOURCE), id = crypto.createHash('sha256').update(src).digest('hex').slice(0, 10);
  const dir = path.join(HERE, '..', '.build'), bin = path.join(dir, `segment-${id}`);
  if (fs.existsSync(bin)) return bin;
  if (!compile) return null;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${bin}.part-${process.pid}`;
  try {
    run('swiftc', ['-O', SEGMENTER_SOURCE, '-o', tmp], 'compiling the cut-out helper (needs the Swift compiler from Xcode or its command line tools; nothing is installed for you)', 300000);
    fs.renameSync(tmp, bin);
  } finally { fs.rmSync(tmp, { force: true }); }
  return bin;
}
// without compiling anything: 'ready', 'will compile on the first run', or 'unavailable'
export const segmenterStatus = () => { try { return segmenter({ compile: false }) ? 'ready' : 'will compile'; } catch { return 'unavailable'; } };

const frac = s => { const m = /^(\d+)\/(\d+)$/.exec(String(s)); return m && Number(m[2]) ? [Number(m[1]), Number(m[2])] : null; };
const num = x => (Number.isFinite(parseFloat(x)) ? parseFloat(x) : 0);
const TAGS = { color_space: '-colorspace', color_primaries: '-color_primaries', color_transfer: '-color_trc' };

export function probe(file, kind) {
  assertPlainFormat(file);
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-show_streams', '-show_format', '-of', 'json', `file:${file}`], { timeout: 30000, maxBuffer: 1 << 24 }).toString());
  const streams = j.streams || [], v = streams.find(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1), a = streams.find(s => s.codec_type === 'audio');
  const name = path.basename(file);
  if (!v) throw new Error(`${name} has no picture`);
  const width = Number(v.width), height = Number(v.height);
  if (!(width >= 16 && height >= 16 && width <= 8192 && height <= 8192)) throw new Error(`${name} has an unsupported picture size`);
  const rot = (v.side_data_list || []).find(x => 'rotation' in x)?.rotation ?? Number(v.tags?.rotate ?? 0);
  if (rot) throw new Error(`${name} is stored rotated (${rot} degrees); a cut-out copy would not match the clip's size, so it is refused`);
  const movFamily = /(^|,)mov(,|$)/.test(j.format?.format_name || '');
  const zero = movFamily ? 0 : num(j.format?.start_time);
  const info = { width, height, hasAudio: !!a, audioRate: a ? Number(a.sample_rate) : 0, audioChannels: a ? Number(a.channels) : 0,
    audioStart: a ? num(a.start_time) - zero : 0, videoStart: num(v.start_time) - zero, zero, codec: v.codec_name,
    tags: Object.fromEntries(Object.entries(TAGS).filter(([k]) => /^[a-z0-9-]+$/.test(v[k] || '') && v[k] !== 'unknown').map(([k, flag]) => [flag, v[k]])) };
  if (kind === 'image') {
    if (a) throw new Error(`${name} has sound, so it is not an image`);
    return { ...info, frames: 1, fps: null, durationSec: 0 };
  }
  const fps = frac(v.avg_frame_rate) || frac(v.r_frame_rate);
  const durationSec = num(v.duration) || num(j.format?.duration);
  if (!fps || !(fps[0] / fps[1] > 0) || fps[0] / fps[1] > 120) throw new Error(`${name} has no usable frame rate`);
  if (!(durationSec > 0)) throw new Error(`${name} has no readable length`);
  const rate = fps[0] / fps[1];
  if (Math.abs(info.videoStart) > 0.04) throw new Error(`the picture of ${name} starts ${info.videoStart.toFixed(2)} s after the start of the file; a cut-out copy would not stay in step, so it is refused`);
  const r = frac(v.r_frame_rate);
  return { ...info, fps, rate, durationSec, frames: Math.max(1, Math.round(durationSec * rate)), variableRate: !!r && Math.abs(r[0] / r[1] - rate) > rate * 0.01 };
}

export function estimate(info) {
  const mp = info.width * info.height / 1e6, outW = Math.min(info.width, CUTOUT.maxWidth);
  const outBytes = info.frames * info.width * info.height * (info.kind === 'image' ? 4 : BYTES_PER_PIXEL);
  return { frames: info.frames, estimatedSeconds: Math.max(1, Math.round(info.frames * (SEC_PER_FRAME + SEC_PER_MEGAPIXEL * mp) + 2)),
    estimatedBytes: Math.ceil(outBytes), workBytes: Math.ceil(info.frames * WORK_BYTES_PER_FRAME * (outW / CUTOUT.maxWidth)) };
}

// ---- the record beside each copy ----
export const recordPath = abs => `${abs}.json`;
const stemOf = file => path.basename(String(file).replace(/\\/g, '/').replace(/^.*\//, ''), path.extname(file)).replace(/[^\p{L}\p{N} _.-]/gu, '_').slice(0, 60);
const pathKey = stored => crypto.createHash('sha256').update(String(stored)).digest('hex').slice(0, 8);
const lstat = f => { try { return fs.lstatSync(f); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };

// <project>/Resources/mcp_cutout must be real folders inside the project: a link would send the files somewhere else
function assertOwnFolder(projectDir) {
  let at = projectDir;
  for (const name of ['Resources', CUTOUT.dir]) {
    at = path.join(at, name);
    const st = lstat(at);
    if (!st) return;
    if (st.isSymbolicLink() || !st.isDirectory() || fs.realpathSync(at) !== path.join(fs.realpathSync(path.dirname(at)), name)) {
      throw new Error(`${at} is a link or not a folder, so nothing is written there; nothing was changed`);
    }
  }
}

// A record counts only beside a copy of this project or of a project next to it, in real folders, and when the path it names as
// the original is the one in the copy's name.
export function readRecord(abs, projectDir) {
  if (!abs) return null;
  const dir = path.dirname(path.resolve(abs)), project = path.dirname(path.dirname(dir));
  if (path.basename(dir) !== CUTOUT.dir || path.basename(path.dirname(dir)) !== 'Resources') return null;
  try {
    if (fs.realpathSync(path.dirname(project)) !== fs.realpathSync(path.dirname(path.resolve(projectDir)))) return null;
    assertOwnFolder(project);
    if (lstat(recordPath(abs))?.isSymbolicLink() || lstat(abs)?.isSymbolicLink()) return null;
    const r = JSON.parse(fs.readFileSync(recordPath(abs), 'utf8'));
    if (typeof r?.source !== 'string' || !r.source) return null;
    const name = path.basename(abs), prefix = `${stemOf(r.source)}-cutout-${pathKey(r.source)}-`;
    return name.startsWith(prefix) && /^[0-9a-f]{10}\.(mov|png)$/.test(name.slice(prefix.length)) ? r : null;
  } catch { return null; }
}
export function writeRecord(abs, record) {
  const tmp = `${recordPath(abs)}.mcptmp`;
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx' });
  fs.renameSync(tmp, recordPath(abs));
}

// Everything that can be refused is refused here, before anything is written. -> what make() needs.
export function plan(source, projectDir, { kind, stored = source }) {
  assertOwnFolder(projectDir);
  const info = probe(source, kind);
  info.kind = kind;
  if (info.frames > CUTOUT.maxFrames) throw new Error(`${path.basename(source)} has about ${info.frames} frames; background removal is limited to ${CUTOUT.maxFrames} (about ${Math.round(CUTOUT.maxFrames / info.rate / 60)} minutes at this rate). Split the clip's source or use a shorter file`);
  const st = fs.statSync(source);
  const key = crypto.createHash('sha256').update(JSON.stringify([CUTOUT.version, source, st.size, st.mtimeMs, kind])).digest('hex').slice(0, 10);
  const dir = path.join(projectDir, 'Resources', CUTOUT.dir);
  const out = path.join(dir, `${stemOf(source)}-cutout-${pathKey(stored)}-${key}.${kind === 'image' ? 'png' : 'mov'}`);
  const exists = !!readRecord(out, projectDir) && fs.existsSync(out);
  const est = estimate(info);
  let at = dir; while (!fs.existsSync(at)) at = path.dirname(at);
  const fsStat = fs.statfsSync(at), free = fsStat.bavail * fsStat.bsize, copies = info.hasAudio && kind === 'video' ? 2 : 1, need = est.estimatedBytes * copies + est.workBytes + (info.hasAudio ? info.durationSec * info.audioRate * info.audioChannels * 4 : 0);
  if (!exists && free < need * 1.1 + CUTOUT.spareBytes) throw new Error(`not enough disk space: the cut-out copy needs up to about ${Math.ceil(need / 1e6)} MB plus ${CUTOUT.spareBytes / 1e6} MB spare, and only ${Math.floor(free / 1e6)} MB are free; nothing was changed`);
  return { source, out, dir, projectDir, info, exists, kind, ...est, freeBytes: free, needBytes: Math.ceil(need), copies };
}

// leftovers of a run that was killed: .part-<pid>-* (files or folders) of a process that no longer runs
function removeStaleParts(dir) {
  let names; try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const pid = Number(/^\.part-(\d+)-/.exec(name)?.[1]);
    if (!pid) continue;
    if (pid !== process.pid) { try { process.kill(pid, 0); continue; } catch (e) { if (e.code !== 'ESRCH') continue; } }
    fs.rmSync(path.join(dir, name), { force: true, recursive: true });
  }
}

const rateText = info => `${info.fps[0]}/${info.fps[1]}`;
const ALIGN = 'aresample=async=1:min_hard_comp=0.001:first_pts=0';

export function extractArgs(p, framesDir) {
  const { info } = p, scale = `scale='min(${CUTOUT.maxWidth},iw)':-2:flags=area`;
  return [...SAFE_INPUT, '-an', '-sn', '-i', `file:${p.source}`, '-vf', p.kind === 'image' ? scale : `fps=${rateText(info)},${scale}`,
    ...(p.kind === 'image' ? ['-frames:v', '1'] : ['-fps_mode', 'passthrough']), '-q:v', '2', '-start_number', '1', `${framesDir}/f%06d.jpg`];
}
export function composeArgs(p, mattesDir, out) {
  const { info } = p, size = `${info.width}:${info.height}`;
  if (p.kind === 'image') {
    return [...SAFE_INPUT, '-i', `file:${p.source}`, '-i', `${mattesDir}/f000001.png`,
      '-filter_complex', `[1:v]scale=${size}:flags=bicubic,format=gray[m];[0:v:0]format=rgb24[v];[v][m]alphamerge,format=rgba[o]`,
      '-map', '[o]', '-frames:v', '1', '-c:v', 'png', '-f', 'image2', '-update', '1', `file:${out}`];
  }
  return [...SAFE_INPUT, '-an', '-i', `file:${p.source}`, '-framerate', rateText(info), '-start_number', '1', '-i', `${mattesDir}/f%06d.png`,
    '-filter_complex', `[1:v]scale=${size}:flags=bicubic,format=gray[m];[0:v:0]fps=${rateText(info)},format=yuv444p10le[v];[v][m]alphamerge,format=yuva444p10le[o]`,
    '-map', '[o]', '-fps_mode', 'passthrough', '-c:v', 'prores_ks', '-profile:v', '4444', '-vendor', 'apl0', '-alpha_bits', '16', '-pix_fmt', 'yuva444p10le',
    ...Object.entries(info.tags).flat(), '-an', '-f', 'mov', `file:${out}`];
}
export function soundArgs(p, out) {
  const { info } = p;
  return ['-copyts', ...(info.zero ? ['-itsoffset', String(-info.zero)] : []), ...SAFE_INPUT, '-vn', '-i', `file:${p.source}`, '-map', '0:a:0', '-af', ALIGN, '-c:a', 'pcm_s16le', '-rf64', 'auto', '-f', 'wav', `file:${out}`];
}
export function muxArgs(video, sound, out) {
  return [...SAFE_INPUT, '-i', `file:${video}`, ...SAFE_INPUT, '-i', `file:${sound}`, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-f', 'mov', `file:${out}`];
}

// how much of each frame is foreground: [mean 0..1 of every matte]
function coverage(mattesDir, count) {
  const b = ffmpeg(['-start_number', '1', '-i', `${mattesDir}/f%06d.png`, '-vf', 'scale=24:24:flags=area,format=gray', '-f', 'rawvideo', '-'], 'measuring the cut-out').stdout;
  const out = [];
  for (let f = 0; f < count && (f + 1) * 576 <= b.length; f++) { let s = 0; for (let i = 0; i < 576; i++) s += b[f * 576 + i]; out.push(s / 576 / 255); }
  return out;
}

const countFiles = (dir, ext) => fs.readdirSync(dir).filter(n => n.endsWith(ext)).length;
export function check(p, file) {
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=pix_fmt,nb_read_frames,width,height,start_time:format=duration', '-of', 'json', `file:${file}`], { timeout: 600000, maxBuffer: 1 << 20 }).toString());
  const s = j.streams?.[0] || {};
  if (!/(yuva|rgba|bgra|argb|abgr|gbrap)/.test(s.pix_fmt || '')) throw new Error(`the cut-out copy has no alpha channel (${s.pix_fmt}), so it was not kept; nothing was changed`);
  if (Number(s.width) !== p.info.width || Number(s.height) !== p.info.height) throw new Error('the cut-out copy has a different size than the original, so it was not kept; nothing was changed');
  if (p.kind === 'video') {
    if (Number(s.nb_read_frames) !== p.frames && Math.abs(Number(s.nb_read_frames) - p.frames) > 1) throw new Error(`the cut-out copy has ${s.nb_read_frames} frames, the original ${p.frames}, so it was not kept; nothing was changed`);
    if (Math.abs(num(s.start_time)) > 0.04) throw new Error('the cut-out copy would not be in step with the original, so it was not kept; nothing was changed');
    if (Math.abs(num(j.format?.duration) - p.info.durationSec) > 0.1 + 1 / p.info.rate) throw new Error(`the cut-out copy is ${num(j.format?.duration).toFixed(2)} s long, the original ${p.info.durationSec.toFixed(2)} s, so it was not kept; nothing was changed`);
  }
  return s.pix_fmt;
}

// Writes the copy (or keeps the one already there) and says how much of the picture was cut out.
export function make(p) {
  assertOwnFolder(p.projectDir);
  removeStaleParts(p.dir);
  if (p.exists) return { reusedFile: true, alpha: null };
  const bin = segmenter(), madeDir = !fs.existsSync(p.dir);
  const part = path.join(p.dir, `.part-${process.pid}-${path.basename(p.out)}`), work = `${part}.work`;
  const files = [part, `${part}.v.mov`, `${part}.a.wav`], discard = () => { fs.rmSync(work, { recursive: true, force: true }); for (const f of files) fs.rmSync(f, { force: true }); };
  let result;
  try {
    fs.mkdirSync(p.dir, { recursive: true });
    discard();
    const frames = path.join(work, 'frames'), mattes = path.join(work, 'mattes');
    fs.mkdirSync(frames, { recursive: true }); fs.mkdirSync(mattes);
    ffmpeg(extractArgs(p, frames), 'reading the frames');
    const n = countFiles(frames, '.jpg');
    if (!n || (p.kind === 'video' && Math.abs(n - p.frames) > 1)) throw new Error(`read ${n} frames where about ${p.frames} were expected; nothing was changed`);
    p.frames = n;
    run(bin, [frames, mattes], 'cutting out the subject', CUTOUT.segTimeout);
    if (countFiles(mattes, '.png') !== n) throw new Error('the cut-out helper did not return a matte for every frame; nothing was changed');
    const cover = coverage(mattes, n), empty = cover.filter(x => x < 0.002).length, full = cover.filter(x => x > 0.998).length;
    if (empty === n) throw new Error('no foreground subject was found in any frame (the model looks for people, animals and objects that stand out), so there is nothing to cut out; nothing was changed');
    const target = p.info.hasAudio && p.kind === 'video' ? `${part}.v.mov` : part;
    ffmpeg(composeArgs(p, mattes, target), 'rendering the cut-out copy');
    if (target !== part) {
      ffmpeg(soundArgs(p, `${part}.a.wav`), 'reading the sound');
      ffmpeg(muxArgs(target, `${part}.a.wav`, part), 'putting picture and sound together');
    }
    const pixFmt = check(p, part);
    fs.renameSync(part, p.out);
    result = { reusedFile: false, pixelFormat: pixFmt, framesCut: n, framesWithoutSubject: empty, framesAllSubject: full,
      foregroundPercent: +(100 * cover.reduce((s, x) => s + x, 0) / n).toFixed(1), bytes: fs.statSync(p.out).size };
    discard();
  } catch (e) {
    try { discard(); if (madeDir) fs.rmdirSync(p.dir); } catch {}
    throw e;
  }
  return result;
}
