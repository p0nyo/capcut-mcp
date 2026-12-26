// Footage overview (CC-128): for each media file a contact sheet, length, size, rotation, sound level and optionally a transcript.
// Read-only on the media: ffprobe and ffmpeg only read the files; contact sheets are written into an output folder that is
// never a media folder or a CapCut project. Everything runs locally (ffmpeg, and whisper-cli when asked and installed).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { SAFE_INPUT } from './ffsafe.js';
import { transcribeRange, findModel, findProgram, MAX_AUDIO_SEC } from './transcribe.js';

const US = 1e6;
export const FOOTAGE = {
  maxFiles: 100,             // files looked at in one call (a longer list is refused, a folder is paged with offset)
  maxFrames: 12, defaultFrames: 8,
  minThumb: 80, maxThumb: 480, defaultThumb: 240,
  maxDepth: 5, defaultDepth: 2,
  minFreeBytes: 500 * 1024 * 1024,   // the output folder's disk must keep this much free
  probeMs: 30000, soundMs: 120000, frameMs: 30000, tileMs: 30000,
  budgetMs: 10 * 60000,      // after this long the rest of the files are left for another call
  transcriptFiles: 20, transcriptChars: 1500,
};
const EXPECTED = {
  png_pipe: 1, jpeg_pipe: 1, webp_pipe: 1, bmp_pipe: 1, tiff_pipe: 1, ico_pipe: 1, jpegxl_pipe: 1, avif_pipe: 1, tga_pipe: 1, pam_pipe: 1, pgm_pipe: 1, ppm_pipe: 1, image2: 1,
};
const GRID = { 1: 1, 2: 2, 3: 3, 4: 2, 5: 3, 6: 3, 7: 4, 8: 4, 9: 3, 10: 5, 11: 4, 12: 4 };   // columns for n frames

const run = (exe, args, timeout, maxBuffer = 1 << 22) => spawnSync(exe, args, { shell: false, timeout, killSignal: 'SIGKILL', maxBuffer, stdio: ['ignore', 'pipe', 'pipe'] });
const timedOut = r => r.error && (r.error.code === 'ETIMEDOUT' || r.signal === 'SIGKILL');
const num = v => { const n = Number(v); return Number.isFinite(n) ? n : null; };
const ratio = s => { const m = /^(\d+)\/(\d+)$/.exec(String(s || '')); return m && +m[2] ? +m[1] / +m[2] : null; };
const noPath = (msg, ...paths) => { let s = String(msg); for (const p of paths) if (p) s = s.split(p).join('<folder>'); return s.slice(0, 300); };

// ---- what to look at ----
// -> { candidates: [{ file (absolute path), name }], skipped: [{ file, reason }], hidden, more }
function listFolder(folder, { recursive, maxDepth, offset, limit }) {
  const root = fs.realpathSync(folder), found = [], skipped = [];
  let hidden = 0;
  const walk = (dir, depth) => {
    let names; try { names = fs.readdirSync(dir).sort(); } catch (e) { skipped.push({ file: path.basename(dir), reason: `folder cannot be read (${e.code || 'error'})` }); return; }
    for (const name of names) {
      if (name.startsWith('.')) { hidden++; continue; }
      const full = path.join(dir, name);
      let ls; try { ls = fs.lstatSync(full); } catch { continue; }
      if (ls.isSymbolicLink()) {
        let real; try { real = fs.realpathSync(full); } catch { skipped.push({ file: name, reason: 'broken symbolic link' }); continue; }
        if (real !== root && !real.startsWith(root + path.sep)) { skipped.push({ file: name, reason: 'symbolic link pointing outside the folder' }); continue; }
        if (!fs.statSync(real).isFile()) continue;   // links to folders are not followed
        found.push({ file: real, name }); continue;
      }
      if (ls.isDirectory()) { if (recursive && depth < maxDepth) walk(full, depth + 1); continue; }
      if (ls.isFile()) found.push({ file: full, name });
      else skipped.push({ file: name, reason: 'not a regular file' });
    }
  };
  walk(root, 1);
  return { candidates: found.slice(offset, offset + limit), skipped, hidden, total: found.length, more: Math.max(0, found.length - offset - limit) };
}

// ---- probing ----
function probe(file) {
  const r = run('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-print_format', 'json', '-show_format', '-show_streams', `file:${file}`], FOOTAGE.probeMs);
  if (r.error?.code === 'ENOENT') throw new Error('ffprobe is not installed, so media cannot be inspected; install ffmpeg first');
  if (timedOut(r)) return { error: `ffprobe took longer than ${FOOTAGE.probeMs / 1000} s` };
  if (r.status !== 0) return { error: 'not a media file ffprobe can read (another kind of file, or damaged)' };
  let j; try { j = JSON.parse(r.stdout.toString()); } catch { return { error: 'ffprobe gave no usable answer' }; }
  if (!j.streams?.length) return { error: 'no picture or sound streams found' };
  return { info: j };
}

// clockwise degrees (0, 90, 180, 270) the picture is turned for display: the display matrix, else the old rotate tag
export function rotationOf(stream) {
  let r = null;
  for (const sd of stream.side_data_list || []) if (sd.rotation !== undefined && num(sd.rotation) !== null) r = -num(sd.rotation);
  if (r === null && stream.tags?.rotate !== undefined && num(stream.tags.rotate) !== null) r = num(stream.tags.rotate);
  if (r === null) return 0;
  const d = ((Math.round(r / 90) * 90) % 360 + 360) % 360;
  return d;
}

function summarise(info) {
  const fmt = info.format || {}, streams = info.streams;
  const video = streams.find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const audio = streams.find(s => s.codec_type === 'audio');
  if (!video && !audio) return { error: 'no picture or sound stream' };
  const formats = String(fmt.format_name || '').split(',');
  const imageFormat = formats.some(f => EXPECTED[f]) && !!video;
  const frames = num(video?.nb_frames);
  let dur = num(fmt.duration); if (dur === null || dur <= 0) dur = num(video?.duration) ?? num(audio?.duration);
  const gif = formats.includes('gif');
  const animated = gif && ((frames ?? 0) > 1 || (dur ?? 0) > 0.05 && (frames === null || frames > 1));
  const isImage = !!video && !audio && (imageFormat && !gif || (gif && !animated));
  const out = { kind: isImage ? 'image' : video ? 'video' : 'audio' };
  if (animated) out.animated = true;
  if (video) {
    const rot = rotationOf(video), w = video.width, h = video.height;
    out.width = rot % 180 ? h : w; out.height = rot % 180 ? w : h;   // as displayed
    out.rotationDeg = rot;
    if (rot) { out.codedWidth = w; out.codedHeight = h; }
    if (!isImage) {
      const avg = ratio(video.avg_frame_rate), r = ratio(video.r_frame_rate);
      if (avg) out.fps = +avg.toFixed(3);
      if (avg && r && Math.abs(avg - r) / r > 0.01) out.variableFrameRate = true;
    }
  }
  if (!isImage) out.durationSec = dur !== null && dur >= 0 ? +dur.toFixed(3) : null;
  out.hasAudio = !!audio;
  if (audio) { out.audioChannels = audio.channels ?? null; out.audioRateHz = num(audio.sample_rate); }
  return { out, hasVideo: !!video, dur, isImage, animated };
}

// ---- sound level ----
function soundLevel(file) {
  const r = run('ffmpeg', ['-nostdin', '-hide_banner', '-v', 'info', ...SAFE_INPUT, '-i', `file:${file}`, '-vn', '-sn', '-dn', '-map', '0:a:0', '-af', 'volumedetect', '-f', 'null', '-'], FOOTAGE.soundMs);
  if (timedOut(r)) return { note: `sound level not measured: it took longer than ${FOOTAGE.soundMs / 1000} s` };
  const text = String(r.stderr || '');
  const mean = /mean_volume:\s*(-?[\d.]+|-inf) dB/.exec(text), peak = /max_volume:\s*(-?[\d.]+|-inf) dB/.exec(text);
  if (!mean || !peak) return { note: r.status === 0 ? 'the audio has no samples' : 'sound level not measured: the audio could not be decoded (damaged or cut short?)' };
  const m = mean[1] === '-inf' ? -91 : +mean[1], p = peak[1] === '-inf' ? -91 : +peak[1];
  return { sound: { meanDb: m, peakDb: p, ...(p <= -80 && { silent: true }), ...(r.status !== 0 && { note: 'the audio is damaged or cut short; this covers the part that could be read' }) } };
}

// ---- contact sheet ----
const stem = (name, i) => `footage-${String(i + 1).padStart(3, '0')}-${path.basename(name, path.extname(name)).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+/, '').slice(0, 40) || 'file'}`;
function contactSheet(file, name, index, s, { outDir, frames, thumb, format }) {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'capcut-mcp-frames-'));
  try {
    const n = s.isImage || !(s.dur > 0) ? 1 : Math.max(1, Math.min(frames, Math.floor(s.dur * 4)));
    const times = [], vf = `scale=${thumb}:'trunc(${thumb}/dar/2)*2',setsar=1`;
    for (let i = 0; i < n; i++) {
      const t = n === 1 ? 0 : s.dur * (i + 0.5) / n, out = path.join(tmp, `f${String(times.length + 1).padStart(2, '0')}.png`);
      const r = run('ffmpeg', ['-nostdin', '-v', 'error', ...SAFE_INPUT, ...(t ? ['-ss', t.toFixed(3)] : []), '-i', `file:${file}`, '-map', '0:v:0', '-an', '-sn', '-dn', '-frames:v', '1', '-vf', vf, '-y', out], FOOTAGE.frameMs);
      if (timedOut(r)) { if (!times.length && n === 1) return { note: `no picture: ffmpeg took longer than ${FOOTAGE.frameMs / 1000} s` }; continue; }
      if (r.status === 0 && fs.existsSync(out) && fs.statSync(out).size > 0) times.push(+t.toFixed(3)); else try { fs.rmSync(out, { force: true }); } catch {}
    }
    if (!times.length) return { note: 'no picture could be decoded (damaged or cut short?)' };
    const cols = Math.min(GRID[times.length] || 4, times.length), rows = Math.ceil(times.length / cols);
    let base = stem(name, index), target = path.join(outDir, `${base}.${format}`);
    for (let k = 2; fs.existsSync(target); k++) target = path.join(outDir, `${base}-${k}.${format}`);
    const r = run('ffmpeg', ['-nostdin', '-v', 'error', '-framerate', '1', '-i', path.join(tmp, 'f%02d.png'), '-vf', `tile=${cols}x${rows}:padding=2:margin=2:color=black${format === 'jpg' ? ',format=yuvj420p' : ''}`, '-frames:v', '1', ...(format === 'jpg' ? ['-q:v', '4'] : []), '-n', target], FOOTAGE.tileMs);
    if (r.status !== 0 || !fs.existsSync(target)) return { note: 'the contact sheet could not be written' };
    return { sheet: path.basename(target), frameTimesSec: times, grid: `${cols}x${rows}` };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// ---- the output folder ----
function prepareOutput(outputFolder, { forbidden = [], mediaDirs = [] }) {
  const inside = (p, d) => p === d || p.startsWith(d + path.sep);
  let dir;
  if (outputFolder === undefined) dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'capcut-mcp-footage-'));
  else {
    if (typeof outputFolder !== 'string' || !path.isAbsolute(outputFolder) || outputFolder.includes('\0')) throw new Error('outputFolder must be an absolute path');
    let real;
    try { real = fs.realpathSync(outputFolder); }
    catch (e) {
      if (e.code !== 'ENOENT') throw new Error(`outputFolder cannot be used (${e.code || e.message})`);
      const parent = path.dirname(outputFolder);
      if (!fs.existsSync(parent)) throw new Error('outputFolder does not exist and neither does its parent folder');
      real = path.join(fs.realpathSync(parent), path.basename(outputFolder));
    }
    for (const d of [...forbidden, ...mediaDirs]) if (d && inside(real, d)) throw new Error(`outputFolder must not be inside the media folders or a CapCut project folder; choose another place (or leave it out to use a fresh temporary folder)`);
    if (fs.existsSync(real)) {
      if (!fs.statSync(real).isDirectory()) throw new Error('outputFolder is not a folder');
      if (['draft_content.json', 'draft_info.json', 'draft_meta_info.json', 'template.tmp'].some(f => fs.existsSync(path.join(real, f)))) throw new Error('outputFolder looks like a CapCut project folder; choose another place');
    } else fs.mkdirSync(real);
    dir = real;
  }
  let free; try { const st = fs.statfsSync(dir); free = st.bavail * st.bsize; } catch { free = Infinity; }
  if (free < FOOTAGE.minFreeBytes) throw new Error(`the disk of the output folder has less than ${FOOTAGE.minFreeBytes / 1048576} MB free; free some space or choose another outputFolder`);
  return dir;
}

// ---- the tool ----
// files: absolute paths, or folder: an absolute path. -> { folder?, outputFolder, ... files: [per-file result] }
export async function inspectMedia({ files, folder, recursive = false, maxDepth = FOOTAGE.defaultDepth, offset = 0, frames = FOOTAGE.defaultFrames, thumbWidth = FOOTAGE.defaultThumb, format = 'jpg', transcript = false, language, model, outputFolder, forbidden = [] } = {}) {
  if ((files === undefined) === (folder === undefined)) throw new Error('give either files (a list of paths) or folder');
  if (!Number.isInteger(frames) || frames < 1 || frames > FOOTAGE.maxFrames) throw new Error(`frames must be a whole number from 1 to ${FOOTAGE.maxFrames}`);
  if (!Number.isInteger(thumbWidth) || thumbWidth < FOOTAGE.minThumb || thumbWidth > FOOTAGE.maxThumb) throw new Error(`thumbWidth must be from ${FOOTAGE.minThumb} to ${FOOTAGE.maxThumb} pixels`);
  if (!['jpg', 'png'].includes(format)) throw new Error('format must be "jpg" or "png"');
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > FOOTAGE.maxDepth) throw new Error(`maxDepth must be from 1 to ${FOOTAGE.maxDepth}`);
  if (!Number.isInteger(offset) || offset < 0) throw new Error('offset must be a whole number, 0 or more');
  const bad = p => typeof p !== 'string' || !p || p.includes('\0') || !path.isAbsolute(p);
  let list, skipped = [], extra = {};
  if (folder !== undefined) {
    if (bad(folder)) throw new Error('folder must be an absolute path');
    let st; try { st = fs.statSync(folder); } catch { throw new Error('the folder was not found'); }
    if (!st.isDirectory()) throw new Error('folder is not a folder');
    const l = listFolder(folder, { recursive, maxDepth, offset, limit: FOOTAGE.maxFiles });
    list = l.candidates; skipped = l.skipped;
    extra = { folder: path.basename(folder), recursive, filesInFolder: l.total, hiddenSkipped: l.hidden };
    if (l.more) extra.message = `${l.total} files found; ${list.length} looked at (from offset ${offset}). Call again with offset ${offset + list.length} for the next ${Math.min(FOOTAGE.maxFiles, l.more)}.`;
  } else {
    if (!Array.isArray(files) || !files.length) throw new Error('files must be a non-empty list of absolute paths');
    if (files.length > FOOTAGE.maxFiles) throw new Error(`at most ${FOOTAGE.maxFiles} files per call (${files.length} given); split the list, or give a folder and page with offset`);
    list = files.map(f => { if (bad(f)) throw new Error('every file must be an absolute path'); return { file: f, name: path.basename(f) }; });
  }
  const mediaDirs = new Set();
  for (const c of list) { try { mediaDirs.add(fs.realpathSync(path.dirname(c.file))); } catch {} }
  if (folder !== undefined) try { mediaDirs.add(fs.realpathSync(folder)); } catch {}
  const out = prepareOutput(outputFolder, { forbidden: forbidden.map(d => { try { return fs.realpathSync(d); } catch { return d; } }), mediaDirs: [...mediaDirs] });

  let tr = null;   // transcription: checked once, so the answer can say clearly why it is missing
  if (transcript) {
    try {
      if (!findProgram('whisper-cli', 'CAPCUT_WHISPER_CLI')) throw new Error('whisper-cli was not found (install whisper.cpp, for example "brew install whisper-cpp")');
      const m = findModel(model); tr = { model: m.name, left: FOOTAGE.transcriptFiles };
    } catch (e) { extra.transcriptStatus = `unavailable: ${e.message.replace(/\/[^\s:,'")]+/g, p => path.basename(p))}`; extra.transcriptStatus += '. Nothing was downloaded; ask the user, then run capcut_install_whisper_model'; }
  }

  const started = Date.now(), results = [], dirs = [...mediaDirs];
  let i = 0;
  for (const c of list) {
    const index = i++, name = c.name;
    const skip = reason => { skipped.push({ file: name, reason }); };
    if (Date.now() - started > FOOTAGE.budgetMs) { skip('not reached: the time budget of this call ran out; call again for the rest'); continue; }
    let st; try { st = fs.statSync(c.file); } catch (e) { skip(e.code === 'ENOENT' ? 'file not found' : `cannot be read (${e.code || 'error'})`); continue; }
    if (st.isDirectory()) { skip('is a folder, not a file'); continue; }
    if (!st.isFile()) { skip('not a regular file'); continue; }
    if (st.size === 0) { skip('empty file (0 bytes)'); continue; }
    try { fs.accessSync(c.file, fs.constants.R_OK); } catch { skip('cannot be read: permission denied'); continue; }
    const p = probe(c.file);
    if (p.error) { skip(p.error); continue; }
    const s = summarise(p.info);
    if (s.error) { skip(s.error); continue; }
    const r = { file: name, ...s.out, sizeBytes: st.size };
    if (s.out.hasAudio) { const l = soundLevel(c.file); if (l.sound) r.sound = l.sound; else { r.sound = null; r.soundNote = l.note; } } else r.sound = 'no audio';
    if (s.hasVideo) {
      const cs = contactSheet(c.file, name, index, s, { outDir: out, frames, thumb: thumbWidth, format });
      if (cs.sheet) { r.contactSheet = cs.sheet; r.frameTimesSec = cs.frameTimesSec; r.grid = cs.grid; } else { r.contactSheet = null; r.contactSheetNote = cs.note; }
    }
    if (tr && s.out.hasAudio) {
      if (tr.left <= 0) r.transcriptNote = `only the first ${FOOTAGE.transcriptFiles} files with sound are transcribed per call`;
      else {
        tr.left--;
        try {
          const lenUs = s.dur > 0 ? Math.min(Math.round(s.dur * US), MAX_AUDIO_SEC * US) : MAX_AUDIO_SEC * US;
          const t = await transcribeRange(c.file, 0, lenUs, { language, model });
          const text = t.words.map(w => w.text).join(' ');
          r.transcript = text.length > FOOTAGE.transcriptChars ? text.slice(0, FOOTAGE.transcriptChars) + '...' : text;
          if (text.length > FOOTAGE.transcriptChars) r.transcriptTruncated = true;
          if (!t.words.length) r.transcriptNote = 'no speech found';
          if (s.dur > MAX_AUDIO_SEC) r.transcriptNote = `only the first ${MAX_AUDIO_SEC / 60} minutes were transcribed`;
        } catch (e) { r.transcriptError = noPath(e.message, ...dirs); }
      }
    }
    results.push(r);
  }
  return { ...extra, outputFolder: out, count: results.length, skippedCount: skipped.length,
    ...(transcript && tr && { transcriptModel: tr.model }),
    files: results, skipped: skipped.slice(0, 300), ...(skipped.length > 300 && { skippedTruncated: true }) };
}
