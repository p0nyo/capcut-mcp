// Project cover (CC-033): which clip shows at a time, and a JPEG made like the ones CapCut keeps (draft_cover.jpg).
// What real projects show (13 projects, 13 covers), and what is only inferred, is written up above setCover in core.js.
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { inspectMedia, resolveStored } from './media.js';

export const COVER_NAME = 'draft_cover.jpg';
export const COVER_FITS = ['fill', 'contain'];
export const COVER_LIMITS = { inputBytes: 64 * 1024 * 1024, side: 16384, pixels: 100e6, outputBytes: 20 * 1024 * 1024, ffmpegSeconds: 60 };
const US = 1e6;
const CONTROL = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;
const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const sec3 = us => +(us / US).toFixed(3);

// ---- which clip is on screen at a timeline time ----
// Only video tracks count (a text, sticker or audio track never gives a picture to extract). Layer order is track order
// (see "Layer order" in the README); in an older timeline without render_index_track_mode_on, render_index is the layer.
// A clip counts when it covers the time (start inclusive, end exclusive), is not switched off (visible false) and is not
// fully transparent (clip.alpha 0). `segmentId` picks one clip instead; atUs then must lie inside it (default: its first frame).
// -> { clip, trackIndex, offsetUs } or throws with the reason (nothing visible, only text, ...).
export function pickClip(content, { atUs, segmentId } = {}) {
  const tracks = Array.isArray(content.tracks) ? content.tracks : [];
  const byTrackOrder = content.render_index_track_mode_on !== false;
  const covers = (seg, t) => { const r = seg.target_timerange; return isPlain(r) && Number.isFinite(r.start) && Number.isFinite(r.duration) && t >= r.start && t < r.start + r.duration; };
  if (segmentId !== undefined) {
    for (let ti = 0; ti < tracks.length; ti++) for (const seg of Array.isArray(tracks[ti]?.segments) ? tracks[ti].segments : []) {
      if (!isPlain(seg) || seg.id !== segmentId) continue;
      if (tracks[ti].type !== 'video') throw new Error(`clip ${segmentId} is on a ${tracks[ti].type} track; a cover comes from a video or image clip (or a file)`);
      const r = seg.target_timerange;
      if (!isPlain(r) || !Number.isFinite(r.start) || !Number.isFinite(r.duration)) throw new Error(`clip ${segmentId} has no usable time range`);
      const t = atUs ?? r.start;
      if (!covers(seg, t)) throw new Error(`atSec ${sec3(t)} is outside clip ${segmentId} (it plays from ${sec3(r.start)} to ${sec3(r.start + r.duration)}); nothing was changed`);
      return { clip: seg, trackIndex: ti, offsetUs: t - r.start, atUs: t };
    }
    throw new Error(`no clip ${segmentId} in this timeline`);
  }
  const seen = [];
  let texts = 0, hidden = 0;
  for (let ti = 0; ti < tracks.length; ti++) {
    const tr = tracks[ti];
    if (!isPlain(tr)) continue;
    for (const seg of Array.isArray(tr.segments) ? tr.segments : []) {
      if (!isPlain(seg) || !covers(seg, atUs)) continue;
      if (tr.type === 'text') { texts++; continue; }
      if (tr.type !== 'video') continue;
      if (seg.visible === false || seg.clip?.alpha === 0) { hidden++; continue; }
      seen.push({ clip: seg, trackIndex: ti, offsetUs: atUs - seg.target_timerange.start, atUs, layer: byTrackOrder ? ti : (Number.isFinite(seg.render_index) ? seg.render_index : ti) });
    }
  }
  if (!seen.length) {
    const why = texts ? `only text is visible at ${sec3(atUs)} s (a text clip has no picture to extract); choose another time, a segmentId, or give a file`
      : hidden ? `the only clips at ${sec3(atUs)} s are hidden or fully transparent; choose another time, a segmentId, or give a file`
        : `no video or image clip is on screen at ${sec3(atUs)} s; choose a time inside a clip, a segmentId, or give a file`;
    throw new Error(`${why}; nothing was changed`);
  }
  seen.sort((a, b) => b.layer - a.layer);
  return seen[0];
}

// ---- where in the clip's file that moment is ----
// -> { kind: 'image' | 'video', file, sourceUs, speed, materialId } or throws with a clear reason.
export function frameSource(content, picked, draftDir) {
  const seg = picked.clip;
  let key = null, m = null;
  for (const k of Object.keys(content.materials || {})) {
    if (!Array.isArray(content.materials[k])) continue;
    const hit = content.materials[k].find(x => isPlain(x) && x.id === seg.material_id);
    if (hit) { key = k; m = hit; break; }
  }
  if (!m) throw new Error(`clip ${seg.id} points at material ${seg.material_id}, which does not exist; nothing was changed`);
  if (key === 'drafts' || isPlain(m.draft)) throw new Error(`clip ${seg.id} is a compound clip (a nested project); a frame cannot be taken from it yet. Choose another time or clip, or give a file`);
  if (key !== 'videos') throw new Error(`clip ${seg.id} uses a "${key}" material, not a video or image file; choose another time or clip, or give a file`);
  if (typeof m.path !== 'string' || m.path === '' || m.path.startsWith('##_material_placeholder_')) throw new Error(`clip ${seg.id} has no media file (an empty slot); nothing was changed`);
  if (CONTROL.test(m.path)) throw new Error(`the media path of clip ${seg.id} contains a control character; nothing was changed`);
  const where = resolveStored(m.path, draftDir);
  if (!where.abs) throw new Error(`the media path of clip ${seg.id} is from another computer (${path.basename(m.path.replace(/\\/g, '/'))}); relink it first (capcut_find_missing_media)`);
  let st; try { st = fs.statSync(where.abs); } catch { throw new Error(`the media file of clip ${seg.id} is missing (${path.basename(where.abs)}); relink it first (capcut_find_missing_media)`); }
  if (!st.isFile()) throw new Error(`the media of clip ${seg.id} is not a regular file (${path.basename(where.abs)})`);
  assertPlainFormat(where.abs);
  const isPhoto = m.type === 'photo';
  if (isPhoto) return { kind: 'image', file: where.abs, sourceUs: 0, speed: 1, materialId: m.id };
  if (m.type !== 'video') throw new Error(`clip ${seg.id} has a material of type "${m.type}", which is not a video or a photo; nothing was changed`);
  if (seg.reverse === true) throw new Error(`clip ${seg.id} plays backwards; its frame cannot be mapped to the file yet. Choose another clip or time, or give a file`);
  let speed = seg.speed;
  if (typeof speed !== 'number') {   // some clips keep the speed only in their speeds material
    const sp = (content.materials.speeds || []).find(x => isPlain(x) && (seg.extra_material_refs || []).includes(x.id));
    speed = sp && typeof sp.speed === 'number' ? sp.speed : 1;
  }
  if (!(speed > 0)) throw new Error(`clip ${seg.id} has an unusable speed (${speed}); nothing was changed`);
  const src = seg.source_timerange, tgt = seg.target_timerange;
  if (!isPlain(src) || !Number.isFinite(src.start) || !Number.isFinite(src.duration)) throw new Error(`clip ${seg.id} has no usable source range`);
  // a constant speed makes source length = target length x speed; anything else (a speed curve) is not mapped
  if (Math.abs(src.duration - tgt.duration * speed) > Math.max(2000, tgt.duration * speed * 0.001)) throw new Error(`clip ${seg.id} does not play at one constant speed (a speed curve?); its frame cannot be mapped to the file. Choose another clip, or give a file`);
  const sourceUs = Math.round(src.start + picked.offsetUs * speed);
  if (sourceUs > src.start + src.duration) throw new Error(`clip ${seg.id}: the time is past the end of its source range; nothing was changed`);
  return { kind: 'video', file: where.abs, sourceUs, speed, materialId: m.id };
}

// ---- making the JPEG ----
// ffmpeg: an argument list, no shell, `-protocol_whitelist file`, one frame, no sound or other streams, no metadata.
// Output: baseline JPEG, yuvj420p, JFIF 1.01 with 72x72 dpi, quality close to the real covers (same first quantization values).
// pixels that are not square (a sample aspect ratio) are stretched to square first, so the picture is not squeezed
const SQUARE = 'scale=trunc(iw*sar/2)*2:ih,setsar=1,';
export function scaleFilter(w, h, fit) {
  return SQUARE + (fit === 'contain'
    ? `scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:black,setsar=1`
    : `scale=${w}:${h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${w}:${h},setsar=1`);
}
// Input formats that may be opened. A playlist-like format (concat, hls, ...) is refused whatever the file is called:
// ffmpeg picks the format from the file's content, so a .jpg that is really an ffconcat list would otherwise pull in sibling files.
export const FORMATS = 'mov,mp4,matroska,webm,avi,mpegts,mpeg,flv,asf,gif,image2,png_pipe,jpeg_pipe,webp_pipe,bmp_pipe,tiff_pipe,wav,mp3,aac,flac,ogg,mpegvideo,h264,hevc';
export function assertPlainFormat(file) {
  try { execFileSync('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', FORMATS, '-show_entries', 'format=format_name', '-of', 'csv=p=0', `file:${file}`], { timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 16 }); }
  catch (e) { if (e.code === 'ENOENT') throw new Error('ffprobe is not installed, so the file cannot be checked; install ffmpeg first'); throw new Error(`${path.basename(file)} is not an ordinary image or video file (playlists and unknown formats are refused); nothing was changed`); }
}
export function ffmpegArgs(input, out, { w, h, fit = 'fill', seekUs }) {
  return ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', FORMATS, ...(seekUs > 0 ? ['-ss', (seekUs / US).toFixed(6)] : []), '-i', input,
    '-frames:v', '1', '-an', '-sn', '-dn', '-map_metadata', '-1', '-vf', scaleFilter(w, h, fit), '-pix_fmt', 'yuvj420p', '-q:v', '3',
    '-fflags', '+bitexact', '-flags:v', '+bitexact', '-c:v', 'mjpeg', '-f', 'image2pipe', '-y', out];
}
// make the bytes look like CapCut's own: JFIF 1.01, density in dots per inch, 72 x 72
function jfifLikeCapCut(b) {
  if (b.length > 20 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff && b[3] === 0xe0 && b.toString('latin1', 6, 11) === 'JFIF\0') { b[11] = 1; b[12] = 1; b[13] = 1; b.writeUInt16BE(72, 14); b.writeUInt16BE(72, 16); }
  return b;
}
export function isJpeg(b) { return b.length > 4 && b[0] === 0xff && b[1] === 0xd8 && b[b.length - 2] === 0xff && b[b.length - 1] === 0xd9; }

// Check an image file named by the caller: absolute, regular, not too big. -> the probe result.
export function checkCoverImage(file) {
  // the size is checked first, so an enormous file is never handed to ffprobe
  try { const st = typeof file === 'string' && path.isAbsolute(file) && !CONTROL.test(file) ? fs.statSync(file) : null; if (st?.isFile() && st.size > COVER_LIMITS.inputBytes) throw new Error(`the image is ${(st.size / 1048576).toFixed(1)} MB; the limit is ${COVER_LIMITS.inputBytes / 1048576} MB`); } catch (e) { if (/the limit is/.test(e.message)) throw e; }
  if (typeof file === 'string' && path.isAbsolute(file) && !CONTROL.test(file) && fs.existsSync(file) && fs.statSync(file).isFile()) assertPlainFormat(file);
  const info = inspectMedia(file);   // absolute path, no control characters, regular file, readable by ffprobe
  if (info.kind !== 'image') throw new Error(`${file} is ${info.kind === 'video' ? 'a video' : 'an audio file'}, not an image; for a frame of a clip use atSec (or segmentId)`);
  const size = fs.statSync(file).size;
  if (size > COVER_LIMITS.inputBytes) throw new Error(`the image is ${(size / 1048576).toFixed(1)} MB; the limit is ${COVER_LIMITS.inputBytes / 1048576} MB`);
  if (!(info.width > 0 && info.height > 0)) throw new Error(`could not read the size of ${file}`);
  if (info.width > COVER_LIMITS.side || info.height > COVER_LIMITS.side || info.width * info.height > COVER_LIMITS.pixels) throw new Error(`the image is ${info.width}x${info.height}; the limit is ${COVER_LIMITS.side} on a side and ${COVER_LIMITS.pixels / 1e6} megapixels`);
  return info;
}

// Run ffmpeg on one input and return the JPEG bytes. The picture comes back on stdout, so no temporary file exists.
export function makeJpeg(input, { w, h, fit, seekUs = 0 }) {
  let bytes;
  try { bytes = execFileSync('ffmpeg', ffmpegArgs(input, 'pipe:1', { w, h, fit, seekUs }), { timeout: COVER_LIMITS.ffmpegSeconds * 1000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: COVER_LIMITS.outputBytes }); }
  catch (e) {
    if (e.code === 'ENOENT') throw new Error('ffmpeg is not installed, so the cover cannot be made; install ffmpeg first');
    if (e.code === 'ENOBUFS') throw new Error('the cover picture came out too large; nothing was changed');
    const tail = String(e.stderr || '').trim().split('\n').slice(-2).join(' ').slice(0, 300);
    throw new Error(`ffmpeg could not make the cover picture${e.killed ? ' (timed out)' : ''}${tail ? `: ${tail}` : ''}`);
  }
  if (!bytes.length) throw new Error('ffmpeg returned no frame (the time may be past the end of the file)');
  bytes = jfifLikeCapCut(Buffer.from(bytes));
  if (!isJpeg(bytes)) throw new Error('ffmpeg did not produce a JPEG; nothing was changed');
  return bytes;
}
