// Reverse clip (CC-029), all local with ffmpeg. Only the part of the file a clip USES is rendered, backwards, into a new file, and the
// clip is pointed at it with replaceMedia (core.js, reverseSegment). This is NOT CapCut's own reverse (a `reverse` flag on the clip).
//
// Mapping: a clip uses the source range [S, S+D] of its file (D = source_timerange.duration; at speed v the clip is D / v long on the
// timeline). The copy holds exactly that range backwards, so the clip is pointed at the copy from 0 with the same D and the same
// speed: timeline length, position, speed, effects and keyframes (which are in timeline time) stay as they were; only the content
// runs the other way. Restoring maps whatever part of the copy the clip uses back onto the original range, so a trim made in between
// is kept.
// Picture: the frames shown inside [S, S+D] (the frame showing at S is included, as for a freeze frame; found with ffprobe, so a
// variable frame rate and a start offset need no guessing) are cut out by time, turned into 8-bit 4:2:0, reversed with `reverse`
// (which keeps every frame in memory: that is what the limits below are for) and encoded as H.264 crf 14 under a bit-rate ceiling
// (as enhance.js). Rotation is applied to the pixels. Sound: the range S..S+D reversed with `areverse` as 16-bit PCM in the .mov (so the
// samples are exactly those of the original, backwards, and no encoder delay), or none (audio: 'mute'). An audio-only clip becomes a .wav.
// Copy: <project>/Resources/mcp_reverse/<stem>-reversed-<pathKey>-<random>.mov|.wav, plus <file>.json that names the original file.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { SAFE_INPUT, assertPlainFormat } from './ffsafe.js';
import { probe as probeVideo, estimate as estimateVideo, assertOwnFolder, recordPath, writeRecord, run } from './enhance.js';

export { writeRecord, recordPath };
export const REVERSE = { dir: 'mcp_reverse', maxSec: 60, maxFps: 200, maxBytes: 3e9, spareBytes: 500e6, timeout: 3600000, version: 1 };
const num = x => (Number.isFinite(parseFloat(x)) ? parseFloat(x) : 0);
const stemOf = file => path.basename(String(file).replace(/\\/g, '/').replace(/^.*\//, ''), path.extname(file)).replace(/[^\p{L}\p{N} _.-]/gu, '_').slice(0, 60);
const pathKey = stored => crypto.createHash('sha256').update(String(stored)).digest('hex').slice(0, 8);
const lstat = f => { try { return fs.lstatSync(f); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
const envNum = (name, dflt) => { const v = process.env[name]; const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n >= 0 ? n : dflt; };   // test-only overrides; non-numeric falls back

// sound-only file: what a reversed copy needs
export function probeAudio(file) {
  assertPlainFormat(file);
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-show_streams', '-show_format', '-of', 'json', `file:${file}`], { timeout: 30000, maxBuffer: 1 << 24 }).toString());
  const a = (j.streams || []).find(s => s.codec_type === 'audio'), name = path.basename(file);
  if (!a) throw new Error(`${name} has no sound`);
  const durationSec = num(a.duration) || num(j.format?.duration);
  if (!(durationSec > 0)) throw new Error(`${name} has no readable length`);
  return { hasAudio: true, audioRate: Number(a.sample_rate) || 48000, audioChannels: Math.min(Number(a.channels) || 2, 8), durationSec, startTime: num(j.format?.start_time) };
}

// where the first sound stream ends in the file's own time (null when it is not known)
function audioEnd(file) {
  try {
    const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-select_streams', 'a:0', '-show_entries', 'stream=start_time,duration', '-of', 'json', `file:${file}`], { timeout: 30000, maxBuffer: 1 << 20 }).toString()).streams?.[0];
    return Number.isFinite(parseFloat(j?.duration)) ? num(j.duration) + num(j.start_time) : null;
  } catch { return null; }
}

// The frames a clip shows inside source range [startSec, startSec + durSec): times in the file's own time (ffprobe), from the one showing at
// startSec (the last at or before it; the first one if none is) up to the last one before the end. -> { times (file time), first, last, startTime }
export function framesIn(file, startSec, durSec, startTime, eps = 5e-6, margin = 1) {
  const from = startSec + startTime, to = startSec + durSec + startTime;
  // ffprobe stops a read by decode time, so with -read_intervals it can stop before the frames that still belong to the range (a frame that
  // stands over a gap of a second or more, sound interleaved ahead of the picture). So the end grows until a frame at or past the end of the
  // range has been seen, and the last try reads to the end of the file; a listing that reaches the file's end is complete.
  for (const lo of [Math.max(0, from - Math.max(10, margin)), 0]) {
    for (const end of [to + margin, to + Math.max(margin, 10) * 8, Infinity]) {
      const whole = !Number.isFinite(end), r = spawnSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-select_streams', 'v:0', ...(whole && lo === 0 ? [] : ['-read_intervals', whole ? `${lo.toFixed(6)}%` : `${lo.toFixed(6)}%${end.toFixed(6)}`]),
        '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'csv=p=0', `file:${file}`], { timeout: REVERSE.timeout, maxBuffer: 1 << 28 });
      if (r.error?.code === 'ENOENT') throw new Error('ffprobe is not installed, so the frames cannot be found; nothing was changed');
      if (r.error || r.status !== 0) throw new Error(`could not read the frame times of ${path.basename(file)}; nothing was changed`);
      const raw = String(r.stdout).split('\n').map(x => parseFloat(x.split(',')[0])).filter(Number.isFinite), all = [...new Set(raw)].sort((a, b) => a - b);
      if (!whole && !all.some(t => t >= to - eps)) continue;   // the read may have stopped early: look further
      const atOrBefore = all.filter(t => t <= from + eps);
      if (!atOrBefore.length && lo > 0) break;   // not the frame showing at the start: read from the beginning
      const f0 = atOrBefore.length ? atOrBefore[atOrBefore.length - 1] : all[0];
      const times = all.filter(t => t >= f0 && t < to - eps);
      const last = times[times.length - 1], same = raw.filter(t => t >= f0 && t <= last).length - times.length;   // frames sharing a time
      return { times, first: times[0], last, startTime, same };
    }
  }
  return { times: [] };
}

// Memory: `reverse` holds every frame of the range (8-bit 4:2:0, 1.5 bytes a pixel) plus a few copies in flight.
export function memoryBytes(width, height, frames) { return Math.ceil(frames * width * height * 1.5 * 1.15) + 64e6; }

// Everything that can be refused is refused here, before anything is written. -> what make() needs.
export function plan(source, projectDir, { kind, startSec, durSec, audio = 'reverse', stored = source }) {
  const lim = { maxSec: envNum('CAPCUT_MCP_REVERSE_MAX_SEC', REVERSE.maxSec), maxBytes: envNum('CAPCUT_MCP_REVERSE_MAX_BYTES', REVERSE.maxBytes), spare: envNum('CAPCUT_MCP_REVERSE_SPARE_BYTES', REVERSE.spareBytes) };
  assertOwnFolder(projectDir, REVERSE.dir);
  const name = path.basename(source);
  if (durSec > lim.maxSec) throw new Error(`the clip uses ${durSec.toFixed(1)} s of its file; reversing is limited to ${lim.maxSec} s of source, because every frame is held in memory while it is reversed. Split the clip into shorter pieces first`);
  let info, est, frames = null, memory = 0;
  if (kind === 'audio') {
    info = probeAudio(source);
    if (startSec > info.durationSec + 0.05 || startSec + durSec > info.durationSec + 0.05) throw new Error(`the clip uses ${startSec.toFixed(3)} s to ${(startSec + durSec).toFixed(3)} s of ${name}, which is only ${info.durationSec.toFixed(3)} s long; nothing was changed`);
    memory = Math.ceil(durSec * info.audioRate * info.audioChannels * 4) + 64e6;
    est = { estimatedBytes: Math.ceil(durSec * info.audioRate * info.audioChannels * 2 * 1.02 + 65536), estimatedSeconds: 2 };
  } else {
    info = probeVideo(source, 'video', 'the reversed copy');
    if (startSec + durSec > info.durationSec + 0.05) throw new Error(`the clip uses ${startSec.toFixed(3)} s to ${(startSec + durSec).toFixed(3)} s of ${name}, which is only ${info.durationSec.toFixed(3)} s long; nothing was changed`);
    if (info.rate > REVERSE.maxFps) throw new Error(`${name} runs at ${info.rate.toFixed(0)} frames a second; reversing is limited to ${REVERSE.maxFps} (the copy gets a held last picture and must stay under the 240 fps the tool can read back); nothing was changed`);
    if (audio === 'reverse' && info.hasAudio && info.audioChannels > 8) throw new Error(`${name} has ${info.audioChannels} sound channels; at most 8 are supported`);
    if (audio === 'reverse' && info.hasAudio) {
      const a = audioEnd(source);
      if (a !== null && startSec + info.startTime >= a - 0.001) throw new Error(`the sound of ${name} ends at ${(a - info.startTime).toFixed(3)} s, before the part the clip uses (from ${startSec.toFixed(3)} s), so there is no sound to reverse; use audio "mute"; nothing was changed`);
    }
    frames = framesIn(source, startSec, durSec, info.startTime, undefined, Math.min(120, Math.max(1, 30 / info.rate)));   // (ffprobe stops by decode time: a few frames of delay are a long time at 1 frame a second)
    if (!frames.times.length) throw new Error(`no picture was found in the range the clip uses of ${name}; nothing was changed`);
    memory = memoryBytes(info.width, info.height, frames.times.length);
    if (memory > lim.maxBytes) throw new Error(`reversing ${frames.times.length} frames of ${info.width}x${info.height} would hold about ${Math.ceil(memory / 1e6)} MB of pictures in memory; this tool is limited to ${Math.round(lim.maxBytes / 1e6)} MB. Use a shorter clip (split it) or a smaller picture`);
    // `reverse` keeps the spacing of the frames in the order they had. The copy ends with held (cloned) copies of the last picture, each
    // `padGap` apart and right after it (a decoder would not return the very last frame of a .mov, which has no length of its own), and long
    // enough for the copy to reach the range length (a clip whose last frame stands over a gap in a variable frame rate, or a range of one frame)
    const t = frames.times, minGap = t.length > 1 ? Math.min(...t.slice(1).map((x, i) => x - t[i])) : Math.min(1 / info.rate, durSec / 2), span = t[t.length - 1] - t[0];
    if (frames.same > 0) throw new Error(`${name} has frames with identical timestamps in the range the clip uses; they cannot be told apart, so it is refused; nothing was changed`);
    // the copy keeps the spacing of the frames in their old order, so a frame is at (its time - the first time) in the copy and the clip plays
    // only the first durSec of it: frames that would land after that are lost. One is the frame showing at the start (M3); more mean a hole.
    const lost = t.filter(x => x - t[0] >= durSec - 1e-6).length;
    if (lost > 1) throw new Error(`${name} has uneven frame spacing in the range the clip uses (a gap of up to ${(Math.max(...t.slice(1).map((x, i) => x - t[i]))).toFixed(2)} s between pictures), so ${lost} of its ${t.length} pictures would fall outside the clip's length once reversed; nothing was changed. Make the file constant frame rate first, or reverse a different part`);
    const gap = Math.max(minGap, 1 / 100), need = durSec - span;   // (held pictures at least 10 ms apart: a few pictures in a few milliseconds would read as over 240 frames a second)
    frames.pad = Math.max(2, Math.min(4, Math.ceil(need / gap - 1e-6)));
    frames.padGap = Math.max(gap, need / frames.pad);
    frames.span = span;
    const wantSound = audio === 'reverse' && info.hasAudio;
    // (the ceiling is per frame: a source of a frame every few seconds would otherwise get a buffer smaller than one picture and come out as grey mush)
    est = estimateVideo({ ...info, rate: Math.max(info.rate, 30), hasAudio: wantSound, durationSec: durSec, size: info.size * durSec / info.durationSec, frames: frames.times.length }, { width: info.width, height: info.height }, 'video');
  }
  const dir = path.join(projectDir, 'Resources', REVERSE.dir);
  const out = path.join(dir, `${stemOf(source)}-reversed-${pathKey(stored)}-${crypto.randomBytes(6).toString('hex')}.${kind === 'audio' ? 'wav' : 'mov'}`);
  let at = dir; while (!fs.existsSync(at)) at = path.dirname(at);
  const st = fs.statfsSync(at), free = st.bavail * st.bsize;
  if (free < est.estimatedBytes * 1.1 + lim.spare) throw new Error(`not enough disk space: the reversed copy needs up to about ${Math.ceil(est.estimatedBytes / 1e6)} MB plus ${lim.spare / 1e6} MB spare, and only ${Math.floor(free / 1e6)} MB are free; nothing was changed`);
  return { source, out, dir, projectDir, kind, info, startSec, durSec, audio, frames, memoryBytes: memory, ...est, freeBytes: free };
}

const selectMargin = p => { const t = p.frames.times, gap = t.length > 1 ? Math.min(...t.slice(1).map((x, i) => x - t[i])) : 1 / p.info.rate; return Math.min(0.01, Math.max(1e-4, gap / 3)); };

export function renderArgs(p, out) {
  const { info } = p, E = p.startSec + p.durSec, z = info.startTime || 0;
  const aStart = p.startSec.toFixed(6), aEnd = E.toFixed(6), afilter = `atrim=start=${aStart}:end=${aEnd},asetpts=PTS-STARTPTS,areverse,asetpts=PTS-STARTPTS`;
  if (p.kind === 'audio') return [...SAFE_INPUT, '-t', (E + (info.startTime || 0) + 1).toFixed(6), '-i', `file:${p.source}`, '-map', '0:a:0', '-vn', '-af', afilter, '-c:a', 'pcm_s16le', '-f', 'wav', `file:${out}`];
  // frame times in file time -> the time ffmpeg's filters see (its start is the file's start time)
  // select (not trim: trim dropped the last frame of avi files); a margin of a third of the closest frame gap covers the rounding of millisecond timebases (mkv, webm, avi)
  const m = selectMargin(p), a = p.frames.first - z - m, b = p.frames.last - z + m;
  const nf = p.frames.times.length, pad = `,tpad=stop_mode=clone:stop=${p.frames.pad},setpts='if(gte(N,${nf}),PREV_OUTPTS+max(1,round(${p.frames.padGap.toFixed(6)}/TB)),PTS)'`;
  const vfilter = `select='gte(t,${Math.max(0, a).toFixed(6)})*lt(t,${b.toFixed(6)})',setpts=PTS-STARTPTS,format=yuv420p,reverse,setpts=PTS-STARTPTS${pad}`;
  const sound = p.audio === 'reverse' && info.hasAudio;
  return [...SAFE_INPUT, '-t', (Math.max(E, b) + z + 2).toFixed(6), '-i', `file:${p.source}`, '-map', '0:v:0', ...(sound ? ['-map', '0:a:0'] : []),
    ...(sound ? ['-filter:a:0', afilter] : []), '-filter:v:0', vfilter, '-fps_mode', 'passthrough', '-c:v', 'libx264', '-preset', 'medium', '-crf', '14', '-bf', '0', '-maxrate', String(p.maxrate), '-bufsize', String(p.bufsize), '-pix_fmt', 'yuv420p', ...Object.entries(info.tags).flat(),
    ...(sound ? ['-c:a', 'pcm_s16le'] : ['-an']), '-sn', '-dn', '-map_metadata', '0', '-metadata:s:v:0', 'rotate=0', '-movflags', 'use_metadata_tags', '-max_muxing_queue_size', '4096', '-f', 'mov', `file:${out}`];
}

// ---- the record beside each copy ----
// counts only beside a copy of this project or of one next to it (a clone), in real folders, with the name this tool gives
export function readRecord(abs, projectDir) {
  if (!abs) return null;
  const dir = path.dirname(path.resolve(abs)), project = path.dirname(path.dirname(dir));
  if (path.basename(dir) !== REVERSE.dir || path.basename(path.dirname(dir)) !== 'Resources') return null;
  try {
    if (fs.realpathSync(path.dirname(project)) !== fs.realpathSync(path.dirname(path.resolve(projectDir)))) return null;
    assertOwnFolder(project, REVERSE.dir);
    if (lstat(recordPath(abs))?.isSymbolicLink() || lstat(abs)?.isSymbolicLink()) return null;
    const r = JSON.parse(fs.readFileSync(recordPath(abs), 'utf8'));
    if (typeof r?.source !== 'string' || !r.source || !Number.isSafeInteger(r.srcStartUs) || !Number.isSafeInteger(r.srcDurUs)) return null;
    const name = path.basename(abs), prefix = `${stemOf(r.source)}-reversed-${pathKey(r.source)}-`;
    return name.startsWith(prefix) && /^[0-9a-f]{12}\.(mov|wav)$/.test(name.slice(prefix.length)) ? r : null;
  } catch { return null; }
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

// 16x16 grey thumbnails of the pictures `vf` lets through, in the order they are decoded (a few hundred bytes each)
const THUMB = 16 * 16;
function thumbs(file, vf, tSec) {
  const out = run([...SAFE_INPUT, '-t', tSec.toFixed(6), '-i', `file:${file}`, '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', `${vf}format=yuv420p,scale=16:16:flags=area,format=gray`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-'], 'comparing the pictures of the copy with the clip', REVERSE.timeout);
  return Array.from({ length: Math.floor(out.length / THUMB) }, (_, i) => out.subarray(i * THUMB, (i + 1) * THUMB));
}
const distance = (a, b) => { let s = 0; for (let i = 0; i < THUMB; i++) s += Math.abs(a[i] - b[i]); return s / THUMB; };

// The pictures themselves: decode the range of the ORIGINAL (by time, with ffmpeg, independent of the ffprobe list) and the copy, and
// require picture i of the copy to be picture (n - 1 - i) of the original: within half the distance to the nearest different neighbour
// (and 6 of 255 at most), so a missing, repeated or shifted picture cannot pass; identical neighbours may trade places. Not verifiable -> refused.
function checkPictures(p, file) {
  const z = p.info.startTime || 0, E = p.startSec + p.durSec, m = selectMargin(p), n = p.frames.times.length;
  const a = Math.max(0, p.frames.first - z - m), b = E - 5e-6;
  const src = thumbs(p.source, `select='gte(t,${a.toFixed(6)})*lt(t,${b.toFixed(6)})',setpts=PTS-STARTPTS,`, Math.max(E, b) + z + 2);
  if (src.length !== n) throw new Error(`the pictures of the clip could not be verified: ${src.length} were decoded from the original in the range, ${n} were expected, so the copy was not kept; nothing was changed`);
  const out = thumbs(file, '', p.durSec + (p.frames.span || 0) + 10);
  if (out.length < n) throw new Error(`only ${out.length} of the ${n} pictures of the clip could be compared in the copy, so it was not kept; nothing was changed`);
  for (let i = 0; i < n; i++) {
    const j = n - 1 - i, near = [src[j - 1], src[j + 1]].filter(Boolean).map(x => distance(x, src[j])).filter(d => d > 0.5);
    const tol = Math.min(6, near.length ? Math.min(...near) / 2 : 6);
    if (distance(out[i], src[j]) > tol) throw new Error(`picture ${i + 1} of the copy is not picture ${n - i} of the clip backwards (a picture is missing, repeated or changed), so it was not kept; nothing was changed`);
  }
}

// the finished file: size, the number of frames, a length not shorter than the range, sound only when asked
export function check(p, file) {
  if (p.kind === 'audio') {
    const o = probeAudio(file);
    if (o.durationSec < p.durSec - 0.05) throw new Error(`the copy is ${o.durationSec.toFixed(2)} s long, the range ${p.durSec.toFixed(2)} s, so it was not kept; nothing was changed`);
    return o;
  }
  const o = probeVideo(file, 'video', 'the reversed copy');
  if (o.width !== p.info.width || o.height !== p.info.height) throw new Error(`the copy is ${o.width}x${o.height}, not ${p.info.width}x${p.info.height}, so it was not kept; nothing was changed`);
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-count_packets', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_packets,nb_read_frames', '-of', 'json', `file:${file}`], { timeout: 600000, maxBuffer: 1 << 20 }).toString());
  const n = Number(j.streams?.[0]?.nb_read_packets), decoded = Number(j.streams?.[0]?.nb_read_frames), real = p.frames.times.length, want = real + (p.frames.pad || 0);
  if (n !== want) throw new Error(`the copy has ${n} pictures, expected ${want} (${real} from the clip plus ${p.frames.pad || 0} held at the end), so it was not kept; nothing was changed`);
  if (!(decoded >= real)) throw new Error(`only ${decoded} of the ${real} pictures of the clip can be decoded from the copy, so it was not kept; nothing was changed`);
  if (o.durationSec < p.durSec - 0.05) throw new Error(`the copy is ${o.durationSec.toFixed(2)} s long, the range ${p.durSec.toFixed(2)} s, so it was not kept; nothing was changed`);
  const end = (p.frames.span || 0) + (p.frames.pad || 0) * (p.frames.padGap || 0);
  if (o.durationSec > Math.max(end, p.durSec) + (p.frames.padGap || 0) + 0.1) throw new Error(`the copy is ${o.durationSec.toFixed(2)} s long, but the range is ${p.durSec.toFixed(2)} s, so it was not kept; nothing was changed`);
  const wantSound = p.audio === 'reverse' && p.info.hasAudio;
  if (wantSound !== o.hasAudio) throw new Error(wantSound ? 'the copy lost the sound (the original\'s sound may be too short or unreadable over this range; audio "mute" skips it), so it was not kept; nothing was changed' : 'the copy has sound although it was to be muted, so it was not kept; nothing was changed');
  checkPictures(p, file);
  return o;
}

// Writes the copy. -> { bytes }
export function make(p) {
  assertOwnFolder(p.projectDir, REVERSE.dir);
  removeStaleParts(p.dir);
  const madeDir = !fs.existsSync(p.dir), part = path.join(p.dir, `.part-${process.pid}-${path.basename(p.out)}`);
  try {
    fs.mkdirSync(p.dir, { recursive: true });
    fs.rmSync(part, { force: true });
    run(renderArgs(p, part), 'rendering the reversed copy', REVERSE.timeout);
    check(p, part);
    if (fs.existsSync(p.out)) throw new Error('the output name is already taken; nothing was changed');
    fs.renameSync(part, p.out);
    return { bytes: fs.statSync(p.out).size };
  } catch (e) {
    try { fs.rmSync(part, { force: true }); if (madeDir) fs.rmdirSync(p.dir); } catch {}
    throw e;
  }
}
