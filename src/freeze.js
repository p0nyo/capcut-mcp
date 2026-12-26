// Freeze frame (CC-028): one picture of a video clip, written as a PNG into <project>/Resources/mcp_freeze, so the clip can be
// split and the still shown between the halves (core.js, freezeFrame).
//
// WHICH FRAME. A clip that starts at source time S and plays at speed v shows, at clip time x, the source picture at S + x * v. The
// picture shown at a source time is the LAST frame whose timestamp is at or before it (a few microseconds of leeway for the rounding
// of times to whole microseconds). That frame's timestamp is found with ffprobe (so a variable frame rate, B-frames and a start offset
// need no guessing), then ffmpeg decodes exactly that frame: a quick seek to a few seconds before it (-ss before -i, which lands on a
// key frame) followed by an exact -ss after -i that discards decoded frames until the wanted timestamp. It is never a key-frame neighbour.
// The still has the size of the picture as shown (rotation in the file is applied to the pixels), as a PNG.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { SAFE_INPUT, assertPlainFormat } from './ffsafe.js';
import { assertOwnFolder, recordPath, writeRecord } from './enhance.js';

export { writeRecord, recordPath };
export const FREEZE = { dir: 'mcp_freeze', minSec: 0.001, maxSec: 600, window: 10, preroll: 3, spareBytes: 200e6, timeout: 600000, version: 1 };
const num = x => (Number.isFinite(parseFloat(x)) ? parseFloat(x) : 0);
const frac = s => { const m = /^(\d+)\/(\d+)$/.exec(String(s)); return m && Number(m[2]) ? [Number(m[1]), Number(m[2])] : null; };
const stemOf = file => path.basename(String(file).replace(/\\/g, '/').replace(/^.*\//, ''), path.extname(file)).replace(/[^\p{L}\p{N} _.-]/gu, '_').slice(0, 60);
const pathKey = stored => crypto.createHash('sha256').update(String(stored)).digest('hex').slice(0, 8);

// what the file is, as far as a freeze needs: size as shown, rotation, start offset
export function probe(file) {
  assertPlainFormat(file);
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-show_streams', '-show_format', '-of', 'json', `file:${file}`], { timeout: 30000, maxBuffer: 1 << 24 }).toString());
  const v = (j.streams || []).find(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1), name = path.basename(file);
  if (!v) throw new Error(`${name} has no picture`);
  let width = Number(v.width), height = Number(v.height);
  if (!(width >= 2 && height >= 2 && width <= 8192 && height <= 8192)) throw new Error(`${name} has an unsupported picture size`);
  const sar = frac(String(v.sample_aspect_ratio || '1:1').replace(':', '/'));
  if (sar && Math.abs(sar[0] / sar[1] - 1) > 0.005) throw new Error(`${name} has non-square pixels (sample aspect ratio ${v.sample_aspect_ratio}); the still would not have the size CapCut shows, so it is refused`);
  if (/smpte2084|arib-std-b67/.test(v.color_transfer || '')) throw new Error(`${name} is HDR (${v.color_transfer}); an 8-bit still would look wrong, so it is refused`);
  const rot = (((Math.round((v.side_data_list || []).find(x => 'rotation' in x)?.rotation ?? Number(v.tags?.rotate ?? 0)) % 360) + 360) % 360);
  if (rot === 90 || rot === 270) [width, height] = [height, width];
  return { width, height, rotation: rot, startTime: num(j.format?.start_time), videoStart: num(v.start_time), durationSec: num(v.duration) || num(j.format?.duration), pixFmt: v.pix_fmt || '' };
}

// Timestamp (seconds from the start of the file) of the frame shown at `timeSec`: the last one at or before it. null: none found.
export function frameTimeAt(file, timeSec, info = probe(file), eps = 5e-6) {
  const want = timeSec + info.startTime;   // ffprobe shows file time; ffmpeg's -ss counts from the file's start
  for (const from of [Math.max(0, want - FREEZE.window), 0]) {
    const r = spawnSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-select_streams', 'v:0', '-read_intervals', `${from.toFixed(6)}%${(want + 1).toFixed(6)}`,
      '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'csv=p=0', `file:${file}`], { timeout: FREEZE.timeout, maxBuffer: 1 << 26 });
    if (r.error?.code === 'ENOENT') throw new Error('ffprobe is not installed, so the frame cannot be found; nothing was changed');
    if (r.error || r.status !== 0) throw new Error(`could not read the frame times of ${path.basename(file)}; nothing was changed`);
    const t = String(r.stdout).split('\n').map(x => parseFloat(x.split(',')[0])).filter(Number.isFinite).filter(x => x <= want + eps);
    if (t.length) return { fileTime: Math.max(...t), clipTime: Math.max(...t) - info.startTime };
    if (from === 0) break;
  }
  return null;
}

export function renderArgs(file, frame, out, startTime) {
  const at = Math.max(0, frame.fileTime - startTime), pre = Math.max(0, at - FREEZE.preroll), rel = Math.max(0, at - pre - 0.0005);
  return ['-nostdin', '-v', 'error', ...SAFE_INPUT, ...(pre > 0 ? ['-ss', pre.toFixed(6)] : []), '-i', `file:${file}`, ...(rel > 0 ? ['-ss', rel.toFixed(6)] : []),
    '-map', '0:v:0', '-an', '-sn', '-dn', '-frames:v', '1', '-fps_mode', 'passthrough', '-c:v', 'png', '-f', 'image2', '-update', '1', `file:${out}`];
}

// everything that can be refused is refused here, before anything is written. -> what make() needs
export function plan(source, projectDir, { sourceSec, stored = source, speed = 1 }) {
  const envSpare = Number(process.env.CAPCUT_MCP_FREEZE_SPARE_BYTES), spare = Number.isFinite(envSpare) && envSpare >= 0 && process.env.CAPCUT_MCP_FREEZE_SPARE_BYTES !== '' ? envSpare : FREEZE.spareBytes;   // a non-numeric value falls back to the default
  assertOwnFolder(projectDir, FREEZE.dir);
  const info = probe(source);
  const frame = frameTimeAt(source, sourceSec, info, 5e-6 * (1 + speed));
  if (!frame) throw new Error(`no picture was found at ${sourceSec.toFixed(3)} s of ${path.basename(source)} (the clip reaches past the end of its file?); nothing was changed`);
  const dir = path.join(projectDir, 'Resources', FREEZE.dir), out = path.join(dir, `${stemOf(source)}-freeze-${pathKey(stored)}-${crypto.randomBytes(6).toString('hex')}.png`);
  const estimatedBytes = info.width * info.height * 4 + 65536;
  let at = dir; while (!fs.existsSync(at)) at = path.dirname(at);
  const st = fs.statfsSync(at), free = st.bavail * st.bsize;
  if (free < estimatedBytes * 1.1 + spare) throw new Error(`not enough disk space: the still needs up to about ${Math.ceil(estimatedBytes / 1e6)} MB plus ${spare / 1e6} MB spare, and only ${Math.floor(free / 1e6)} MB are free; nothing was changed`);
  return { source, out, dir, projectDir, info, frame, sourceSec, estimatedBytes, freeBytes: free };
}

// writes the PNG (a part file, renamed when complete); -> { bytes, width, height }
export function make(p) {
  assertOwnFolder(p.projectDir, FREEZE.dir);
  const madeDir = !fs.existsSync(p.dir), part = path.join(p.dir, `.part-${process.pid}-${path.basename(p.out)}`);
  try {
    fs.mkdirSync(p.dir, { recursive: true });
    fs.rmSync(part, { force: true });
    const r = spawnSync('ffmpeg', renderArgs(p.source, p.frame, part, p.info.startTime), { timeout: FREEZE.timeout, killSignal: 'SIGKILL', maxBuffer: 1 << 24 });
    if (r.error?.code === 'ENOENT') throw new Error('ffmpeg is not installed, so the frame cannot be taken; nothing was changed');
    if (r.error || r.status !== 0 || !fs.existsSync(part)) throw new Error(`ffmpeg could not take the frame (${r.error?.code || String(r.stderr).trim().split('\n').pop()?.slice(0, 200) || 'no picture'}); nothing was changed`);
    const o = probe(part);
    if (o.width !== p.info.width || o.height !== p.info.height) throw new Error(`the still is ${o.width}x${o.height}, not ${p.info.width}x${p.info.height}, so it was not kept; nothing was changed`);
    if (fs.existsSync(p.out)) throw new Error('the output name is already taken; nothing was changed');
    fs.renameSync(part, p.out);
    return { bytes: fs.statSync(p.out).size, width: o.width, height: o.height };
  } catch (e) {
    try { fs.rmSync(part, { force: true }); if (madeDir) fs.rmdirSync(p.dir); } catch {}
    throw e;
  }
}
