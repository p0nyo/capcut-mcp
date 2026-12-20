// Noise reduction (CC-106), all local: ffmpeg's afftdn (FFT denoiser) makes a cleaned COPY of a media file; the original is
// only read. The clip is then pointed at the copy (core.js, reduceNoise). No model, no network, no new dependency.
//
// The copy lives in <project>/Resources/mcp_denoise/, next to a small <file>.json that names the original. That record, not a
// field in the timeline (CapCut may drop unknown fields), is what restore and re-run use, so cleaning is never stacked.
//  - audio clips get a .wav (PCM has no encoder delay);
//  - video clips get a .mov with the video stream COPIED bit for bit and the sound as PCM, so nothing is re-encoded twice,
//    nothing is shifted by an AAC encoder and the clip stays one clip with all its edits.
// Timing: the sound starts at the source's time 0 (a late audio stream is padded with silence), has as many samples as the
// source's decoded sound, and afftdn's own delay (25 ms, measured on each run) is cut off again.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { SAFE_INPUT, assertPlainFormat } from './ffsafe.js';

export const DENOISE = { dir: 'mcp_denoise', strength: 50, maxSec: 7200, spareBytes: 200e6, version: 1 };
// video codecs a .mov can carry and CapCut reads; others are refused (the sound can still be cleaned on a detached audio clip)
const MOV_CODECS = new Set(['h264', 'hevc', 'prores', 'mpeg4', 'mjpeg', 'dnxhd']);
const RATE = 16000, FRAME = 320;   // 20 ms, for measuring levels
const TIMEOUT = 900000;

function ffmpeg(args, opts = {}) {
  const r = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { timeout: TIMEOUT, killSignal: 'SIGKILL', maxBuffer: 1 << 28, ...opts });
  if (r.error?.code === 'ENOENT') throw new Error('ffmpeg is not installed, so noise cannot be reduced; nothing was changed');
  if (r.error?.code === 'ETIMEDOUT') throw new Error(`ffmpeg took longer than ${TIMEOUT / 60000} minutes and was stopped; nothing was changed`);
  if (r.error || r.status !== 0) throw new Error(`ffmpeg failed (${r.error?.code || String(r.stderr).trim().split('\n').pop()?.slice(0, 200)}); nothing was changed`);
  return r.stdout;
}

export function probeSound(file) {
  assertPlainFormat(file);
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-show_entries', 'format=format_name,duration,start_time:stream=index,start_time,codec_type,codec_name,sample_rate,channels:stream_disposition=attached_pic', '-of', 'json', `file:${file}`], { timeout: 30000, maxBuffer: 1 << 20 }).toString());
  const streams = j.streams || [], audio = streams.filter(s => s.codec_type === 'audio');
  const video = streams.find(s => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const a = audio[0];
  if (!a) throw new Error(`${path.basename(file)} has no sound, so there is no noise to reduce`);
  const rate = Number(a.sample_rate), channels = Number(a.channels), durationSec = parseFloat(j.format?.duration);
  if (!(rate >= 8000 && rate <= 192000) || !(channels >= 1)) throw new Error(`the sound of ${path.basename(file)} has an unsupported sample rate or channel count`);
  if (!(durationSec > 0)) throw new Error(`${path.basename(file)} has no readable length`);
  if (durationSec > DENOISE.maxSec) throw new Error(`${path.basename(file)} is longer than 2 hours; noise reduction is limited to that`);
  const movFamily = /(^|,)mov(,|$)/.test(j.format?.format_name || ''), num = x => (Number.isFinite(parseFloat(x)) ? parseFloat(x) : 0);
  // time 0 of the file: mp4 / mov stamps already count from it; other containers start wherever their first stream does
  const zero = movFamily ? 0 : num(j.format?.start_time);
  return { rate, channels, durationSec, movFamily, zero, video: video?.codec_name ?? null,
    videoStart: num(video?.start_time) - zero, audioStart: num(a.start_time) - zero,
    dropped: streams.length - 1 - (video ? 1 : 0) };
}

// how the sound is read everywhere here, so that sample 0 is the source's time 0 (see the note at the top)
// (-copyts and one offset for every stream: left to itself ffmpeg starts each stream of a .ts or .mpg at 0 on its own when a
// command reads only that stream, which moves the sound against the picture)
const timeFlags = info => ['-copyts', ...(info.zero ? ['-itsoffset', String(-info.zero)] : [])];
// min_hard_comp: a gap or overlap in the timestamps of 1 ms or more is filled or cut where it is (the default waits for 0.1 s,
// so many small gaps would add up to a drift)
const ALIGN = 'aresample=async=1:min_hard_comp=0.001:first_pts=0';
const WAV = ['-rf64', 'auto', '-f', 'wav'];   // RF64 past 4 GB

// 16 kHz mono level (dB) of every 20 ms frame
export function levels(file, info) {
  const b = ffmpeg([...timeFlags(info), ...SAFE_INPUT, '-i', `file:${file}`, '-map', '0:a:0', '-af', ALIGN, '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-']);
  const pcm = new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.length & ~1)));
  return Array.from({ length: Math.floor(pcm.length / FRAME) }, (_, i) => {
    let sum = 0; for (let k = i * FRAME; k < (i + 1) * FRAME; k++) sum += pcm[k] * pcm[k];
    return sum ? 10 * Math.log10(sum / FRAME / (32768 * 32768)) : -120;
  });
}
// mean power (dB) of the named frames
export function levelOf(db, frames) {
  let sum = 0, n = 0;
  for (const i of frames) if (i < db.length) { sum += 10 ** (db[i] / 10); n++; }
  return n && sum ? +(10 * Math.log10(sum / n)).toFixed(1) : -120;
}
// Where the noise can be heard on its own. floor = 10th percentile of the frames that are not digital silence; pause = the
// longest run near the floor (at least 0.4 s, at most 2 s of it) when the sound also gets at least 10 dB louder.
export function findNoise(db) {
  const real = db.filter(x => x > -100).sort((a, b) => a - b);
  if (!real.length) throw new Error('the sound is completely silent, so there is no noise to reduce');
  const floor = real[Math.floor(real.length * 0.1)], loud = real[Math.floor(real.length * 0.95)];
  const quiet = db.map((x, i) => [x, i]).filter(([x]) => x > -100 && x <= floor + 6).map(([, i]) => i);
  let best = null;
  for (let i = 0, from = 0; i < quiet.length; i++) {
    if (quiet[i] !== quiet[i - 1] + 1) from = i;
    if (!best || i - from > best[1] - best[0]) best = [from, i];
  }
  const frames = best ? best[1] - best[0] + 1 : 0;
  let pause = null;
  if (loud - floor >= 10 && frames >= 20) {
    const use = Math.min(frames - 4, 100), first = quiet[best[0]] + Math.floor((frames - use) / 2);   // away from the edges, where speech starts and ends
    pause = { startSec: first * FRAME / RATE, lengthSec: use * FRAME / RATE };
  }
  return { floor, quiet, pause };
}

export function filterSettings({ floor, pause }, strength) {
  const nr = +(6 + 0.3 * strength).toFixed(2);
  const nf = pause ? floor + 10 : Math.min(floor + 15, -35);
  return { nr, nf: +Math.min(-20, Math.max(-80, nf)).toFixed(1) };
}

// samples by which afftdn delays the sound at this rate (it keeps the sample count, so the end would be lost and all of it late)
export function filterDelay(rate) {
  const at = rate >> 1;
  const b = ffmpeg(['-f', 'lavfi', '-i', `aevalsrc='if(eq(n\\,${at})\\,0.9\\,0)':s=${rate}:d=1`, '-af', 'afftdn=nr=0.01:nf=-80', '-f', 's16le', '-']);
  let best = 0, peak = 0;
  for (let i = 0; i < b.length / 2; i++) { const v = Math.abs(b.readInt16LE(i * 2)); if (v > peak) { peak = v; best = i; } }
  if (!(peak > 1000) || best < at) throw new Error('could not measure the delay of this ffmpeg\'s noise filter; nothing was changed');
  return best - at;
}

// The pause, cut into a small file of its own first. Cutting it inside the main command would mean reading the source
// twice there, and ffmpeg can then deadlock waiting on itself (seen when the picture was re-encoded).
// Cut by sample position, not with -ss: that counts from the file's own start time, not from time 0.
export function sampleArgs(file, out, info, { pause }) {
  const from = Math.round(pause.startSec * info.rate), q = Math.round(pause.lengthSec * info.rate);
  return [...timeFlags(info), ...SAFE_INPUT, '-vn', '-i', `file:${file}`, '-map', '0:a:0',
    '-af', `${ALIGN},atrim=start_sample=${from}:end_sample=${from + q},asetpts=N/SR/TB,apad=whole_len=${q}`, '-c:a', 'pcm_f32le', ...WAV, `file:${out}`];
}

// The sound alone is filtered into a WAV; minSamples pads its end.
export function filterArgs(file, out, info, noise, { nr, nf }, delay, sample, minSamples = 0) {
  const { pause } = noise, rate = info.rate, q = pause ? Math.round(pause.lengthSec * rate) : 0;
  const clean = `${pause ? `asendcmd=c='0.0 afftdn sn start; ${(q / rate - 0.03).toFixed(3)} afftdn sn stop',` : ''}afftdn=nr=${nr}:nf=${nf},atrim=start_sample=${q + delay},asetpts=N/SR/TB${minSamples ? `,apad=whole_len=${minSamples}` : ''}`;
  // with a pause: it is put in front of the sound, the filter learns the noise from it, and it is cut off again
  const graph = pause
    ? `[1:a:0]${ALIGN}[f];[0:a:0][f]concat=n=2:v=0:a=1,apad=pad_len=${delay},${clean}[out]`
    : `[0:a:0]${ALIGN},apad=pad_len=${delay},${clean}[out]`;
  return [...(pause ? [...SAFE_INPUT, '-i', `file:${sample}`] : []),
    ...timeFlags(info), ...SAFE_INPUT, '-vn', '-i', `file:${file}`, '-filter_complex', graph,
    '-map', '[out]', '-c:a', 'pcm_s16le', '-map_metadata', pause ? '1' : '0', ...WAV, `file:${out}`];
}

// The picture and the cleaned sound put together, both copied. Kept apart from the filtering: a filtered sound next to a
// copied picture in one command can deadlock ffmpeg (sound longer than the picture, or starting late).
export function muxArgs(file, sound, out, info) {
  return [...timeFlags(info), ...SAFE_INPUT, '-an', '-i', `file:${file}`, ...SAFE_INPUT, '-i', `file:${sound}`,
    '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', ...(info.video === 'hevc' ? ['-tag:v', 'hvc1'] : []),
    // keep the camera's own tags, and the Dolby Vision box
    '-map_metadata', '0', '-movflags', 'use_metadata_tags', '-strict', 'unofficial', '-max_muxing_queue_size', '4096', '-f', 'mov', `file:${out}`];
}

// ---- the record beside each cleaned file ----
export const recordPath = abs => `${abs}.json`;
const stemOf = file => path.basename(String(file).replace(/\\/g, '/').replace(/^.*\//, ''), path.extname(file)).replace(/[^\p{L}\p{N} _.-]/gu, '_').slice(0, 60);
const pathKey = stored => crypto.createHash('sha256').update(String(stored)).digest('hex').slice(0, 8);
const lstat = f => { try { return fs.lstatSync(f); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };

// <project>/Resources/mcp_denoise must be real folders inside the project: a link would send the files somewhere else
function assertOwnFolder(projectDir) {
  let at = projectDir;
  for (const name of ['Resources', DENOISE.dir]) {
    at = path.join(at, name);
    const st = lstat(at);
    if (!st) return;
    if (st.isSymbolicLink() || !st.isDirectory() || fs.realpathSync(at) !== path.join(fs.realpathSync(path.dirname(at)), name)) {
      throw new Error(`${at} is a link or not a folder, so nothing is written there; nothing was changed`);
    }
  }
}

// The record is a file in the project that anyone could have written. It counts only beside a cleaned file of this project or
// of a project next to it (a clone), in real folders, and when the path it names as the original is the one in the file's name.
export function readRecord(abs, projectDir) {
  if (!abs) return null;
  const dir = path.dirname(path.resolve(abs)), project = path.dirname(path.dirname(dir));
  if (path.basename(dir) !== DENOISE.dir || path.basename(path.dirname(dir)) !== 'Resources') return null;
  try {
    if (fs.realpathSync(path.dirname(project)) !== fs.realpathSync(path.dirname(path.resolve(projectDir)))) return null;
    assertOwnFolder(project);
    if (lstat(recordPath(abs))?.isSymbolicLink() || lstat(abs)?.isSymbolicLink()) return null;
    const r = JSON.parse(fs.readFileSync(recordPath(abs), 'utf8'));
    if (typeof r?.source !== 'string' || !r.source || typeof r.strength !== 'number') return null;
    const name = path.basename(abs), stem = stemOf(r.source);
    const prefix = `${stem}-clean-${pathKey(r.source)}-`;
    return name.startsWith(prefix) && /^[0-9a-f]{10}\.(mov|wav)$/.test(name.slice(prefix.length)) ? r : null;
  } catch { return null; }
}
export function writeRecord(abs, record) {
  const tmp = `${recordPath(abs)}.mcptmp`;
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, JSON.stringify(record), { flag: 'wx' });
  fs.renameSync(tmp, recordPath(abs));
}

// Everything that can be refused is refused here, before anything is written. -> what make() needs.
// stored = the source as the project writes it (what the record keeps)
export function plan(source, projectDir, { kind, strength, minSec = 0, stored = source }) {
  assertOwnFolder(projectDir);
  const info = probeSound(source);
  if (kind === 'video' && !MOV_CODECS.has(info.video)) throw new Error(info.video ? `the video codec "${info.video}" cannot be carried over unchanged; use capcut_detach_audio and clean the audio clip instead` : `${path.basename(source)} has no picture, but the clip is a video clip`);
  const st = fs.statSync(source);
  // an audio clip's file must not end before the length the project has for it
  const minSamples = kind === 'audio' && minSec > 0 ? Math.ceil(Math.min(minSec, DENOISE.maxSec) * info.rate) : 0;
  const key = crypto.createHash('sha256').update(JSON.stringify([DENOISE.version, source, st.size, st.mtimeMs, strength, kind, minSamples])).digest('hex').slice(0, 10);
  const stem = stemOf(source);
  const dir = path.join(projectDir, 'Resources', DENOISE.dir);
  const out = path.join(dir, `${stem}-clean-${pathKey(stored)}-${key}.${kind === 'video' ? 'mov' : 'wav'}`);
  const exists = !!readRecord(out, projectDir) && fs.existsSync(out);
  // (a video also needs its cleaned sound twice for a moment: on its own, then inside the video)
  const pcmBytes = Math.max(info.durationSec * info.rate, minSamples) * info.channels * 2;
  const bytes = Math.ceil(kind === 'video' ? 2 * pcmBytes + st.size : pcmBytes);
  let at = dir; while (!fs.existsSync(at)) at = path.dirname(at);
  const fsStat = fs.statfsSync(at), free = fsStat.bavail * fsStat.bsize;
  if (!exists && free < bytes * 1.1 + DENOISE.spareBytes) throw new Error(`not enough disk space: the cleaned copy needs about ${Math.ceil(bytes / 1e6)} MB plus ${DENOISE.spareBytes / 1e6} MB spare, and only ${Math.floor(free / 1e6)} MB are free; nothing was changed`);
  const db = levels(source, info), noise = findNoise(db);
  return { source, out, dir, projectDir, info, db, noise, settings: filterSettings(noise, strength), exists, bytes, minSamples };
}

// leftovers of a run that was killed: .part-<pid>-* of a process that no longer runs
function removeStaleParts(dir) {
  let names; try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const pid = Number(/^\.part-(\d+)-/.exec(name)?.[1]);
    if (!pid) continue;
    if (pid !== process.pid) { try { process.kill(pid, 0); continue; } catch (e) { if (e.code !== 'ESRCH') continue; } }
    fs.rmSync(path.join(dir, name), { force: true });
  }
}

// by how many frames b's loudness curve is late against a's
export function envelopeLag(a, b, max) {
  const amp = db => db.map(x => 10 ** (x / 20)), x = amp(a), y = amp(b);
  const mean = v => v.reduce((s, n) => s + n, 0) / (v.length || 1), mx = mean(x), my = mean(y);
  let best = 0, top = -Infinity;
  for (let L = -max; L <= max; L++) {
    let sum = 0;
    for (let i = Math.max(0, -L); i < x.length && i + L < y.length; i++) sum += (x[i] - mx) * (y[i + L] - my);
    if (sum > top || (sum === top && Math.abs(L) < Math.abs(best))) { top = sum; best = L; }
  }
  return best;
}
// The finished file against the source: the picture starts where it did and the sound is where it was.
function assertInStep(p, file) {
  const out = probeSound(file), after = levels(file, out);
  const off = (what, sec) => { throw new Error(`the cleaned copy would not be in step with the original (${what} moved by ${sec.toFixed(2)} s), so it was not kept; nothing was changed`); };
  if (p.out.endsWith('.mov')) {
    if (Math.abs(out.videoStart - p.info.videoStart) > 0.04) off('the picture', out.videoStart - p.info.videoStart);
    if (Math.abs(out.audioStart) > 0.04) off('the sound', out.audioStart);
  }
  // a sound stream that starts late must have been read as silence up to there
  const lead = p.db.findIndex(x => x > -100) / 50;
  if (p.info.audioStart > 0.1 && lead < p.info.audioStart - 0.1) off('the sound', lead - p.info.audioStart);
  // (without a pause there is nothing in the loudness to line up)
  if (p.noise.pause) {
    const lag = envelopeLag(p.db, after, Math.ceil((Math.abs(p.info.audioStart) + Math.abs(p.info.videoStart)) * 50) + 100);
    if (Math.abs(lag) > 2) off('the sound', lag / 50);
  }
}

// Writes the cleaned copy (or keeps the one already there) and says how much quieter the noise got.
export function make(p) {
  assertOwnFolder(p.projectDir);
  removeStaleParts(p.dir);
  if (!p.exists) {
    const madeDir = !fs.existsSync(p.dir), video = p.out.endsWith('.mov');
    const part = path.join(p.dir, `.part-${process.pid}-${path.basename(p.out)}`);
    const sample = `${part}.q.wav`, sound = video ? `${part}.a.wav` : part;
    const discard = () => { for (const f of new Set([sample, sound, part])) fs.rmSync(f, { force: true }); };
    try {
      fs.mkdirSync(p.dir, { recursive: true });
      discard();
      if (p.noise.pause) ffmpeg(sampleArgs(p.source, sample, p.info, p.noise));
      ffmpeg(filterArgs(p.source, sound, p.info, p.noise, p.settings, filterDelay(p.info.rate), sample, p.minSamples));
      if (video) ffmpeg(muxArgs(p.source, sound, part, p.info));
      assertInStep(p, part);
      fs.renameSync(part, p.out);
      discard();
    } catch (e) {
      try { discard(); if (madeDir) fs.rmdirSync(p.dir); } catch {}
      throw e;
    }
  }
  const after = levels(p.out, probeSound(p.out));
  return { noiseBeforeDb: levelOf(p.db, p.noise.quiet), noiseAfterDb: levelOf(after, p.noise.quiet) };
}
