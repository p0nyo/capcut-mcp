// Rough preview (CC-008): a low-resolution ffmpeg MP4 (or one PNG still) drawn from a timeline. Read-only: nothing is written to
// the draft or to CapCut's folders; the picture goes to ~/.capcut-mcp/previews/ (or an outPath outside every drafts folder).
// It is NOT CapCut's renderer. What it draws and what it cannot (and says so in `notShown`) is listed in the README.
//  - video and image clips in layer order (track order; render_index when the timeline says so), trim, constant speed, position,
//    scale, rotation, flip, rectangular crop, opacity, normal blending. A missing file becomes a grey box.
//  - text clips: one style, drawn with ffmpeg drawtext (a box when drawtext or a font is missing); size and position are approximate.
//  - audio: audio clips and the sound of video clips, mixed with volume, constant speed and fades; gaps are silence.
//  - every ffmpeg/ffprobe call goes through the argument-array + SAFE_INPUT rules of ffsafe.js (no shell, no playlists).
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFile, execFileSync } from 'child_process';
import { SAFE_INPUT } from './ffsafe.js';
import { resolveStored } from './media.js';
import { clipExtras, DRAFTS_DIR } from './core.js';

const US = 1e6;
export const PREVIEW = {
  fps: 15, maxWidth: 640, defaultWidth: 480, minWidth: 64, maxSeconds: 60, maxVisual: 40, maxAudio: 40, maxBytes: 100 * 1024 * 1024,
  ffmpegSeconds: 180, probeSeconds: 30, textPxPerSize: 4,   // text: pixels per CapCut size unit on a 1080 px wide canvas (approximate)
};
const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const CONTROL = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;
const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const sec3 = us => +(us / US).toFixed(3);
const even = n => Math.max(2, Math.round(n / 2) * 2);

export const defaultDir = () => path.join(os.homedir(), '.capcut-mcp', 'previews');

// ---- where the file may go ----
const real = p => { try { return fs.realpathSync(p); } catch { return null; } };
const inside = (p, dir) => { const r = path.relative(dir, p); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
// refuses a place inside the drafts folder or any folder that is (or sits in) a CapCut project
export function checkOutDir(dir, draftDir) {
  const r = real(dir);
  if (!r) throw new Error(`the folder ${dir} does not exist; create it first`);
  const roots = [DRAFTS_DIR, draftDir].filter(Boolean).map(real).filter(Boolean);
  if (roots.some(x => inside(r, x))) throw new Error('the preview cannot be written inside a CapCut drafts folder or project; choose another folder (default ~/.capcut-mcp/previews)');
  for (let d = r; ; d = path.dirname(d)) {
    if (['draft_info.json', 'draft_content.json', 'draft_meta_info.json'].some(f => fs.existsSync(path.join(d, f)))) throw new Error('the preview cannot be written inside a CapCut project folder; choose another folder');
    if (path.dirname(d) === d) break;
  }
  return r;
}
// a new name that does not exist yet: `file`, else `file (2)` ... The file is hard-linked into place, so an existing file is never replaced (even by a race).
function placeUnique(tmp, wanted) {
  const ext = path.extname(wanted), stem = wanted.slice(0, wanted.length - ext.length);
  for (let i = 1; i < 1000; i++) {
    const cand = i === 1 ? wanted : `${stem} (${i})${ext}`;
    try { fs.linkSync(tmp, cand); return cand; } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  throw new Error('could not find an unused file name');
}

// ---- ffmpeg helpers ----
let filterList;
const hasFilter = name => {
  if (filterList === undefined) { try { filterList = String(execFileSync('ffmpeg', ['-hide_banner', '-filters'], { timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 20 })); } catch { filterList = ''; } }
  return new RegExp(`^\\s*\\S+\\s+${name}\\s`, 'm').test(filterList);
};
const FONTS = ['/System/Library/Fonts/Supplemental/Arial.ttf', '/System/Library/Fonts/Helvetica.ttc', '/Library/Fonts/Arial.ttf', 'C:/Windows/Fonts/arial.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/dejavu/DejaVuSans.ttf'];
const fallbackFont = () => process.env.CAPCUT_PREVIEW_FONT === 'none' ? null : (process.env.CAPCUT_PREVIEW_FONT ? [process.env.CAPCUT_PREVIEW_FONT, ...FONTS] : FONTS).find(f => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || null;

function probe(file, cache) {
  if (cache.has(file)) return cache.get(file);
  let r = null;
  try {
    const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-show_streams', '-show_format', '-of', 'json', `file:${file}`], { timeout: PREVIEW.probeSeconds * 1000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 22 }));
    const v = (j.streams || []).find(s => s.codec_type === 'video');
    const a = (j.streams || []).some(s => s.codec_type === 'audio');
    let w = num(v?.width, 0), h = num(v?.height, 0);
    const rot = Math.abs(Math.round(num(v?.side_data_list?.find(x => x.rotation !== undefined)?.rotation, num(Number(v?.tags?.rotate), 0)))) % 180;
    if (rot === 90) [w, h] = [h, w];
    r = { w, h, video: !!v && w > 0 && h > 0, audio: a, durSec: num(Number(j.format?.duration), null) };
  } catch (e) { if (e.code === 'ENOENT') throw new Error('ffprobe is not installed, so a preview cannot be made; install ffmpeg first'); }
  cache.set(file, r);
  return r;
}

// ---- reading the timeline ----
const BORING = new Set(['speeds', 'beats', 'sound_channel_mappings', 'loudnesses', 'material_colors', 'placeholder_infos', 'time_marks', 'audio_fades', 'canvases', 'material_animations', 'vocal_separations']);
const trackLayer = (c, ti, seg) => (c.render_index_track_mode_on !== false ? ti : (Number.isFinite(seg.render_index) ? seg.render_index : ti));

function findMaterial(c, id) {
  for (const k of Object.keys(c.materials || {})) { const list = c.materials[k]; if (Array.isArray(list)) { const m = list.find(x => isPlain(x) && x.id === id); if (m) return [k, m]; } }
  return [null, null];
}

// features of one clip that the preview cannot draw -> add(feature, segId, note)
function unsupportedOf(c, seg, trType, add) {
  let extras = [];
  try { extras = clipExtras(c, seg); } catch { add('unreadable extras', seg.id, 'the clip\'s extra_material_refs could not be read'); }
  for (const { key, material: m } of extras) {
    if (key === 'canvases') { if (m.type && m.type !== 'none' && !(m.type === 'canvas_color' && !m.color)) add('clip backgrounds', seg.id, m.type === 'canvas_color' ? `solid colour ${m.color} (the area behind a clip is black in the preview)` : `${m.type} (the area behind a clip is black in the preview)`); continue; }
    if (key === 'material_animations') { if (Array.isArray(m.animations) && m.animations.length) add('animations', seg.id, 'in / out / loop animations are not drawn'); continue; }
    if (key === 'vocal_separations') { if (num(m.choice, 0) > 0) add('vocal separation', seg.id, 'the original sound is played'); continue; }
    if (key === 'speeds') { if (isPlain(m.curve_speed)) add('speed curves', seg.id, 'drawn at the average speed of the whole clip'); continue; }
    if (key === 'loudnesses') { if (m.enable === true) add('loudness normalisation', seg.id, 'the level is not changed in the preview'); continue; }
    if (key === 'beats') { if ((Array.isArray(m.user_beats) && m.user_beats.length) || (isPlain(m.ai_beats) && (m.ai_beats.beats_url || m.ai_beats.beats_path || m.ai_beats.melody_url || m.ai_beats.melody_path))) add('beat markers', seg.id, 'have no effect on the picture or sound'); continue; }
    if (BORING.has(key)) continue;
    if (key === 'effects') add(m.type === 'mix_mode' ? 'blend modes' : m.type === 'text_effect' ? 'text effects' : m.type === 'text_shape' ? 'text bubbles' : 'effects', seg.id, m.type === 'mix_mode' ? 'drawn with normal blending' : (m.name || m.type || ''));
    else if (key === 'video_effects') add('effects', seg.id, m.name || '');
    else if (key === 'filters') add('filters', seg.id, m.name || '');
    else if (key === 'transitions') add('transitions', seg.id, m.name || '');
    else if (key === 'masks') add('masks', seg.id, m.name || '');
    else if (key === 'chromas') add('chroma key', seg.id, '');
    else if (key === 'audio_effects') add('voice effects', seg.id, m.name || '');
    else if (key === 'drafts') add('compound clips', seg.id, 'not drawn');
    else add(`other: ${key}`, seg.id, m.name || m.type || '');
  }
  if (Array.isArray(seg.common_keyframes) && seg.common_keyframes.some(g => isPlain(g) && Array.isArray(g.keyframe_list) && g.keyframe_list.length)) add('keyframes', seg.id, 'the clip\'s stored (base) position, scale, rotation and opacity are used');
  const vm = trType === 'video' ? findMaterial(c, seg.material_id)[1] : null;
  if ((isPlain(vm?.stable) && num(vm.stable.stable_level, 0) > 0) || (isPlain(seg.stable) && num(seg.stable.stable_level, 0) > 0)) add('stabilization', seg.id, 'not applied');
  if (seg.enable_lut === true && trType === 'video') add('colour LUT flag', seg.id, 'enable_lut is on; a colour look, if any, is not applied');
  if (seg.reverse === true) add('reverse playback', seg.id, 'played forward');
  if (trType === 'text' && isPlain(seg.clip) && num(seg.clip.rotation, 0) !== 0) add('text rotation', seg.id, 'drawn level');
}

// ---- building the picture ----
const hex = v => Math.max(0, Math.min(255, Math.round(v * 255))).toString(16).padStart(2, '0');
function textStyle(m) {
  let j = {}; try { j = JSON.parse(m.content); } catch { /* plain string or damaged */ }
  const text = typeof j.text === 'string' ? j.text : (typeof m.content === 'string' && !m.content.startsWith('{') ? m.content : '');
  const st = Array.isArray(j.styles) && isPlain(j.styles[0]) ? j.styles[0] : {};
  const col = st.fill?.content?.solid?.color;
  const strokeW = [num(m.border_width, 0), ...(Array.isArray(st.strokes) ? st.strokes.map(k => num(k?.width, 0)) : [])];
  return { outline: strokeW.some(v => v > 0), shadow: m.has_shadow === true || (Array.isArray(st.shadows) && st.shadows.length > 0), background: typeof m.background_color === 'string' && m.background_color !== '', boldItalic: num(m.bold_width, 0) > 0 || num(m.italic_degree, 0) > 0 || st.bold === true || st.italic === true, text, size: num(st.size, num(m.font_size, 15)), color: Array.isArray(col) && col.length >= 3 ? col.map(v => num(v, 1)) : [1, 1, 1], fontPath: st.font?.path || m.font_path || '' };
}

// Build everything ffmpeg needs. -> { args (without output), outFrames, notShown, ... }
function plan(content, draftDir, o) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-preview-'));
  try { return planIn(work, content, draftDir, o); } catch (e) { fs.rmSync(work, { recursive: true, force: true }); throw e; }
}
function planIn(work, content, draftDir, { fromUs, frames, width, mode }) {
  const fps = PREVIEW.fps, frameUs = US / fps, winUs = Math.round(frames * frameUs), toUs = fromUs + winUs, dur = frames / fps;
  const cv = isPlain(content.canvas_config) ? content.canvas_config : {};
  const W0 = num(cv.width, 1080) > 0 ? num(cv.width, 1080) : 1080, H0 = num(cv.height, 1920) > 0 ? num(cv.height, 1920) : 1920;
  const outW = even(width), outH = even(outW * H0 / W0), f = outW / W0;
  const cache = new Map(), notShown = new Map(), notes = [], hidden = [];
  const add = (feature, id, note) => {
    let e = notShown.get(feature); if (!e) notShown.set(feature, e = { feature, segmentIds: new Set(), notes: new Set() });
    if (id) e.segmentIds.add(id); if (note) e.notes.add(note);
  };
  const tracks = Array.isArray(content.tracks) ? content.tracks : [];
  const inputs = [], filters = [];   // inputs: arrays of ffmpeg args for one -i
  const nIn = () => inputs.length;
  inputs.push(['-f', 'lavfi', '-t', dur.toFixed(6), '-i', `color=c=black:s=${outW}x${outH}:r=${fps}:d=${dur.toFixed(6)}`]);
  let cur = '0:v', nVisual = 0, nLayerOut = 0;
  const audioJobs = [];
  const drawtext = hasFilter('drawtext'), fallback = fallbackFont();
  let fontCount = 0, textCount = 0;
  const textFiles = [], fontLinks = new Map();

  // layers in drawing order
  const layers = [];
  tracks.forEach((tr, ti) => {
    if (!isPlain(tr) || !Array.isArray(tr.segments)) return;
    for (const seg of tr.segments) {
      if (!isPlain(seg) || !isPlain(seg.target_timerange)) continue;
      const s = num(seg.target_timerange.start, NaN), d = num(seg.target_timerange.duration, NaN);
      if (!(s >= 0) || !(d > 0)) continue;
      const a = Math.max(s, fromUs), b = Math.min(s + d, toUs);
      if (b <= a) continue;
      layers.push({ tr, ti, seg, start: s, dur: d, ovS: a, ovE: b, layer: trackLayer(content, ti, seg) });
    }
  });
  const missing = new Map();   // material id -> { name, ids }
  const noteMissing = (kind, name, id) => { const k = `${kind}\0${name}`; let e = missing.get(k); if (!e) missing.set(k, e = { kind, name, ids: [] }); e.ids.push(id); };

  const resolveFile = (m, id) => {
    if (typeof m.path !== 'string' || m.path === '' || m.path.startsWith('##_material_placeholder_') || CONTROL.test(m.path)) return { err: 'no media file (empty slot)' };
    const where = resolveStored(m.path, draftDir);
    if (!where.abs) return { err: 'media path is from another computer' };
    let st; try { st = fs.statSync(where.abs); } catch { return { err: 'file not found' }; }
    if (!st.isFile()) return { err: 'not a regular file' };
    return { abs: where.abs };
  };

  const visual = layers.filter(l => ['video', 'text'].includes(l.tr.type)).sort((x, y) => x.layer - y.layer || x.start - y.start);
  for (const l of layers) {   // everything that is not drawn or mixed
    const t = l.tr.type;
    if (t === 'video' || t === 'text' || t === 'audio') continue;
    const label = { sticker: 'stickers', effect: 'effects', filter: 'filters', adjust: 'adjustment layers' }[t] || `other tracks: ${t}`;
    add(label, l.seg.id, 'not drawn');
  }

  for (const l of visual) {
    const { seg, tr, ovS, ovE } = l;
    if (tr.type === 'video' && (seg.visible === false || num(seg.clip?.alpha, 1) <= 0)) { hidden.push(seg.id); continue; }
    if (tr.type === 'text' && seg.visible === false) { hidden.push(seg.id); continue; }
    unsupportedOf(content, seg, tr.type, add);
    const [mk, m] = findMaterial(content, seg.material_id);
    const ovLen = (ovE - ovS) / US, offset = (ovS - fromUs) / US;
    const clip = isPlain(seg.clip) ? seg.clip : {};
    const alpha = Math.max(0, Math.min(1, num(clip.alpha, 1)));
    const sx = Math.abs(num(clip.scale?.x, 1)) || 1, sy = Math.abs(num(clip.scale?.y, 1)) || 1;
    const cx = outW / 2 + num(clip.transform?.x, 0) * outW / 2, cy = outH / 2 - num(clip.transform?.y, 0) * outH / 2;
    const gate = `gte(t\\,${(offset - 1e-4).toFixed(4)})*lt(t\\,${(offset + ovLen - 1e-4).toFixed(4)})`;
    if (nVisual >= PREVIEW.maxVisual) throw new Error(`more than ${PREVIEW.maxVisual} picture or text clips are on screen in this range; choose a shorter range`);
    nVisual++;

    if (tr.type === 'text') {
      if (!m || mk !== 'texts') { add('missing material', seg.id, 'text material not found'); continue; }
      const st = textStyle(m);
      if (!st.text) continue;
      const px = Math.max(8, Math.round(st.size * PREVIEW.textPxPerSize * outW / 1080 * Math.max(sx, sy)));
      add('text fonts and styling', seg.id, 'one style, a stand-in font, approximate size');
      if (st.outline) add('text outline', seg.id, 'not drawn');
      if (st.shadow) add('text shadow', seg.id, 'not drawn');
      if (st.background) add('text background', seg.id, 'not drawn');
      if (st.boldItalic) add('text bold / italic', seg.id, 'drawn in the regular stand-in font');
      if (/[^\u0000-\u024F\u2000-\u206F\u20A0-\u20CF\s]/u.test(st.text)) add('text glyphs the stand-in font may lack', seg.id, 'non-Latin letters, symbols or emoji may show as empty boxes or nothing');
      const lines = st.text.split('\n');
      let fontFile = null;
      if (drawtext) {
        let font = st.fontPath && /\.(ttf|otf|ttc|otc)$/i.test(st.fontPath) && !CONTROL.test(st.fontPath) && path.isAbsolute(st.fontPath) && fs.existsSync(st.fontPath) && fs.statSync(st.fontPath).isFile() ? st.fontPath : fallback;
        if (font) { if (!fontLinks.has(font)) { const ln = `f${fontCount++}${(path.extname(font).match(/^\.[A-Za-z0-9]{1,5}$/) || ['.ttf'])[0]}`; fs.symlinkSync(font, path.join(work, ln)); fontLinks.set(font, ln); } fontFile = fontLinks.get(font); }
      }
      const col = `0x${hex(st.color[0])}${hex(st.color[1])}${hex(st.color[2])}@${alpha.toFixed(3)}`;
      const nxt = `c${++nLayerOut}`;
      if (drawtext && fontFile) {
        const tf = `t${textCount++}.txt`; fs.writeFileSync(path.join(work, tf), st.text); textFiles.push(tf);
        filters.push(`[${cur}]drawtext=fontfile=${fontFile}:textfile=${tf}:reload=0:expansion=none:fontsize=${px}:fontcolor=${col}:x=${cx.toFixed(1)}-text_w/2:y=${cy.toFixed(1)}-text_h/2:enable=${gate}[${nxt}]`);
      } else {
        const w = Math.round(Math.max(...lines.map(x => [...x].length), 1) * px * 0.6), h = Math.round(lines.length * px * 1.25);
        add('text drawn as a box', seg.id, !drawtext ? 'this ffmpeg has no drawtext filter' : 'no usable font file was found');
        filters.push(`[${cur}]drawbox=x=${Math.round(cx - w / 2)}:y=${Math.round(cy - h / 2)}:w=${w}:h=${h}:color=white@0.5:t=fill:enable=${gate}[${nxt}]`);
      }
      cur = nxt;
      continue;
    }

    // video or image clip
    let src = null, grey = false, why = '';
    if (!m || mk !== 'videos') {
      if (mk === 'drafts') { add('compound clips', seg.id, 'not drawn'); continue; }
      add('missing material', seg.id, mk ? `material kind ${mk}` : 'material not found'); grey = true; why = 'material not found';
    } else {
      const r = resolveFile(m, seg.id);
      if (r.err) { grey = true; why = r.err; } else {
        const p = probe(r.abs, cache);
        if (!p || !p.video) { grey = true; why = p ? 'file has no picture' : 'file cannot be read as an ordinary image or video'; } else src = { file: r.abs, p };
      }
    }
    if (grey) noteMissing('picture', m ? (m.material_name || m.name || path.basename(String(m.path || '')) || m.id) : seg.material_id, seg.id);
    const isPhoto = !grey && m.type === 'photo';
    const sw0 = grey ? num(m?.width, 0) || W0 : src.p.w, sh0 = grey ? num(m?.height, 0) || H0 : src.p.h;
    // crop (rectangle only)
    let crop = null, sw = sw0, sh = sh0;
    if (!grey && isPlain(m.crop)) {
      const k = m.crop, ks = ['upper_left_x', 'upper_left_y', 'upper_right_x', 'upper_right_y', 'lower_left_x', 'lower_left_y', 'lower_right_x', 'lower_right_y'];
      if (ks.every(n => typeof k[n] === 'number')) {
        const rect = k.upper_left_x === k.lower_left_x && k.upper_right_x === k.lower_right_x && k.upper_left_y === k.upper_right_y && k.lower_left_y === k.lower_right_y;
        if (!rect) add('non-rectangular crop', seg.id, 'drawn uncropped');
        else if (k.upper_left_x !== 0 || k.upper_right_x !== 1 || k.upper_left_y !== 0 || k.lower_left_y !== 1) {
          const l = Math.max(0, k.upper_left_x), r = Math.min(1, k.upper_right_x), t = Math.max(0, k.upper_left_y), b = Math.min(1, k.lower_left_y);
          if (r > l && b > t) { crop = { w: Math.max(1, Math.round(sw0 * (r - l))), h: Math.max(1, Math.round(sh0 * (b - t))), x: Math.round(sw0 * l), y: Math.round(sh0 * t) }; sw = crop.w; sh = crop.h; }
        }
      }
    }
    const fit = Math.min(W0 / sw, H0 / sh);
    const bw = Math.max(1, Math.round(sw * fit * sx * f)), bh = Math.max(1, Math.round(sh * fit * sy * f));
    const ang = num(clip.rotation, 0) * Math.PI / 180;
    const rw = ang ? Math.ceil(Math.abs(bw * Math.cos(ang)) + Math.abs(bh * Math.sin(ang))) : bw, rh = ang ? Math.ceil(Math.abs(bw * Math.sin(ang)) + Math.abs(bh * Math.cos(ang))) : bh;
    if (rw > 8192 || rh > 8192) { add('oversized clip', seg.id, 'scaled beyond the preview limit; not drawn'); continue; }
    // speed (source seconds per timeline second)
    let speed = num(seg.speed, NaN);
    if (!(speed > 0)) { const sp = clipExtras(content, seg, 'speeds')[0]?.material; speed = num(sp?.speed, 1); }
    const sr = seg.source_timerange;
    if (isPlain(sr) && num(sr.duration, 0) > 0 && !isPhoto) { const avg = sr.duration / l.dur; if (Math.abs(avg - speed) > 0.001 * speed) speed = avg; }
    const idx = nIn();
    let pad = 0;
    if (grey) inputs.push(['-f', 'lavfi', '-t', ovLen.toFixed(6), '-i', `color=c=gray:s=${even(Math.min(sw, 4096))}x${even(Math.min(sh, 4096))}:r=${fps}:d=${ovLen.toFixed(6)}`]);
    else if (isPhoto) inputs.push([...SAFE_INPUT, '-loop', '1', '-framerate', String(fps), '-t', ovLen.toFixed(6), '-i', `file:${src.file}`]);
    else {
      // start a little early so the picture that is on screen at the start is decoded (a seek lands on the NEXT frame), then fps picks it
      const ss = (num(sr?.start, 0) + (ovS - l.start) * speed) / US;
      pad = Math.min(ss, 0.25);
      inputs.push([...SAFE_INPUT, '-ss', (ss - pad).toFixed(6), '-t', (ovLen * speed + pad).toFixed(6), '-i', `file:${src.file}`]);
    }
    const chain = [];
    // the frame shown in each 1/15 s slot is the one on screen at the start of the slot (round=up, 1 ms of slack against float noise); a still or grey box has one frame that overlay repeats, so it needs no timing
    chain.push(grey || isPhoto ? 'setpts=PTS-STARTPTS' : `settb=AVTB,setpts=(PTS-${pad.toFixed(6)}/TB-0.001/TB)/${speed.toFixed(8)}+${offset.toFixed(6)}/TB`, `fps=${fps}:round=up:start_time=0`, 'format=rgba');
    if (crop) chain.push(`crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}`);
    chain.push(`scale=${bw}:${bh}:flags=bilinear`);
    if (clip.flip?.horizontal) chain.push('hflip');
    if (clip.flip?.vertical) chain.push('vflip');
    if (alpha < 1) chain.push(`colorchannelmixer=aa=${alpha.toFixed(4)}`);
    if (ang) chain.push(`rotate=a=${ang.toFixed(6)}:ow=${rw}:oh=${rh}:c=none`);
    const lab = `l${nLayerOut + 1}`, nxt = `c${++nLayerOut}`;
    filters.push(`[${idx}:v]${chain.join(',')}[${lab}]`);
    filters.push(`[${cur}][${lab}]overlay=x=${Math.round(cx - rw / 2)}:y=${Math.round(cy - rh / 2)}:eof_action=repeat:enable=${gate}[${nxt}]`);
    cur = nxt;
  }

  // ---- sound ----
  let hasAudio = false;
  if (mode === 'video') {
    const mainMuted = content.config?.video_mute === true;
    for (const l of layers) {
      const t = l.tr.type;
      if (t !== 'audio' && t !== 'video') continue;
      const { seg, tr } = l;
      if (t === 'video' && (((tr.attribute | 0) & 1) || (mainMuted && tracks.indexOf(tr) === 0))) continue;
      const [mk, m] = findMaterial(content, seg.material_id);
      if (!m || !(mk === 'audios' || (mk === 'videos' && m.type === 'video'))) { if (t === 'audio') { add('missing material', seg.id, 'audio material not found'); noteMissing('sound', seg.material_id, seg.id); } continue; }
      if (t === 'audio') unsupportedOf(content, seg, 'audio', add);
      const r = resolveFile(m, seg.id);
      const p = r.abs ? probe(r.abs, cache) : null;
      if (!p) { noteMissing('sound', m.material_name || m.name || path.basename(String(m.path || '')) || m.id, seg.id); continue; }
      if (!p.audio) continue;
      const vol = num(seg.volume, 1);
      if (vol <= 0) continue;
      if (audioJobs.length >= PREVIEW.maxAudio) throw new Error(`more than ${PREVIEW.maxAudio} sounds are playing in this range; choose a shorter range`);
      let speed = num(seg.speed, NaN);
      if (!(speed > 0)) { const sp = clipExtras(content, seg, 'speeds')[0]?.material; speed = num(sp?.speed, 1); }
      const sr = seg.source_timerange;
      if (isPlain(sr) && num(sr.duration, 0) > 0) { const avg = sr.duration / l.dur; if (Math.abs(avg - speed) > 0.001 * speed) speed = avg; }
      const fade = clipExtras(content, seg, 'audio_fades')[0]?.material;
      audioJobs.push({ l, file: r.abs, speed, vol, fi: num(fade?.fade_in_duration, 0) / US, fo: num(fade?.fade_out_duration, 0) / US, srcStart: num(sr?.start, 0) });
    }
  }
  let audioLabel = null;
  if (audioJobs.length) {
    hasAudio = true;
    const base = nIn();
    inputs.push(['-f', 'lavfi', '-t', dur.toFixed(6), '-i', `anullsrc=r=44100:cl=stereo`]);
    const labs = [`${base}:a`];
    audioJobs.forEach((j, i) => {
      const idx = nIn(), { l } = j, ovLen = (l.ovE - l.ovS) / US, t0 = (l.ovS - l.start) / US, cdur = l.dur / US;
      inputs.push([...SAFE_INPUT, '-ss', ((j.srcStart + (l.ovS - l.start) * j.speed) / US).toFixed(6), '-t', (ovLen * j.speed).toFixed(6), '-i', `file:${j.file}`]);
      const ch = ['aresample=44100', 'aformat=sample_fmts=fltp:channel_layouts=stereo'];
      if (Math.abs(j.speed - 1) > 1e-6) { let s = j.speed; while (s < 0.5) { ch.push('atempo=0.5'); s /= 0.5; } ch.push(`atempo=${Math.min(s, 100).toFixed(6)}`); }
      let env = j.vol.toFixed(6);
      if (j.fi > 0) env += `*clip((t+${t0.toFixed(6)})/${j.fi.toFixed(6)}\\,0\\,1)`;
      if (j.fo > 0) env += `*clip((${cdur.toFixed(6)}-${t0.toFixed(6)}-t)/${j.fo.toFixed(6)}\\,0\\,1)`;
      ch.push(`volume='${env}':eval=frame`);
      const ms = Math.round((l.ovS - fromUs) / 1000);
      ch.push(`adelay=${ms}|${ms}`);
      filters.push(`[${idx}:a]${ch.join(',')}[a${i}]`);
      labs.push(`a${i}`);
    });
    filters.push(`${labs.map(x => `[${x}]`).join('')}amix=inputs=${labs.length}:duration=first:normalize=0:dropout_transition=0[aout]`);
    audioLabel = 'aout';
  }
  filters.push(`[${cur}]format=yuv420p[vout]`);

  const ns = [...notShown.values()].map(e => ({ feature: e.feature, segments: e.segmentIds.size, segmentIds: [...e.segmentIds].slice(0, 20), ...(e.segmentIds.size > 20 && { moreSegments: e.segmentIds.size - 20 }), ...(e.notes.size && { note: [...e.notes].slice(0, 3).join('; ') }) }));
  for (const e of missing.values()) ns.push({ feature: `missing ${e.kind === 'picture' ? 'media (grey box)' : 'sound (silent)'}`, segments: e.ids.length, segmentIds: e.ids.slice(0, 20), note: e.name });
  if (hidden.length) notes.push(`${hidden.length} hidden or fully transparent clip(s) were left out of the picture: ${hidden.slice(0, 10).join(', ')}; the sound of a hidden clip still plays (the stored visible flag is a picture flag; UNVERIFIED for sound)`);
  return { work, inputs, filters, vLabel: 'vout', audioLabel, notShown: ns, notes, outW, outH, hasAudio, visual: nVisual, audioSources: audioJobs.length, dur, frames };
}

const run = (args, cwd) => new Promise((resolve, reject) => {
  execFile('ffmpeg', args, { cwd, timeout: PREVIEW.ffmpegSeconds * 1000, killSignal: 'SIGKILL', maxBuffer: 1 << 20 }, (e, _o, stderr) => {
    if (!e) return resolve();
    if (e.code === 'ENOENT') return reject(new Error('ffmpeg is not installed, so a preview cannot be made; install ffmpeg first'));
    const tail = String(stderr || '').trim().split('\n').slice(-3).join(' ').slice(0, 400);
    reject(new Error(`ffmpeg could not make the preview${e.killed ? ` (stopped after ${PREVIEW.ffmpegSeconds} s)` : ''}${tail ? `: ${tail}` : ''}`));
  });
});

// mode 'video': fromSec..toSec as an MP4. mode 'frame': the picture at fromSec as a PNG.
export async function makePreview(content, draftDir, { fromSec, toSec, atSec, outPath, width, draftName, mode }) {
  const durUs = num(content.duration, 0) || Math.max(0, ...(content.tracks || []).flatMap(t => (t?.segments || []).map(s => num(s?.target_timerange?.start, 0) + num(s?.target_timerange?.duration, 0))));
  const fps = PREVIEW.fps;
  let fromUs, frames, clamped = false;
  if (mode === 'frame') {
    if (!Number.isFinite(atSec) || atSec < 0) throw new Error('atSec must be a number of seconds, 0 or more');
    fromUs = Math.round(atSec * US); frames = 1;
    if (fromUs > durUs) throw new Error(`atSec ${atSec} is past the end of the timeline (${sec3(durUs)} s)`);
  } else {
    if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || fromSec < 0) throw new Error('fromSec and toSec must be numbers of seconds, fromSec 0 or more');
    if (toSec <= fromSec) throw new Error('toSec must be greater than fromSec');
    if (Math.round(fromSec * US) >= durUs) throw new Error(`fromSec ${fromSec} is at or past the end of the timeline (${sec3(durUs)} s)`);
    let to = toSec;
    if (Math.round(to * US) > durUs) { to = durUs / US; clamped = true; }
    if (to - fromSec > PREVIEW.maxSeconds) throw new Error(`a preview can cover at most ${PREVIEW.maxSeconds} s; ask for a shorter range`);
    fromUs = Math.round(fromSec * US); frames = Math.max(1, Math.round((to - fromSec) * fps));
  }
  const w = width === undefined ? PREVIEW.defaultWidth : width;
  if (!Number.isInteger(w) || w < PREVIEW.minWidth || w > PREVIEW.maxWidth) throw new Error(`width must be a whole number from ${PREVIEW.minWidth} to ${PREVIEW.maxWidth}`);
  const ext = mode === 'frame' ? '.png' : '.mp4';
  let outDir, wanted;
  if (outPath !== undefined) {
    if (typeof outPath !== 'string' || !path.isAbsolute(outPath) || CONTROL.test(outPath)) throw new Error('outPath must be an absolute path without control characters');
    if (path.extname(outPath).toLowerCase() !== ext) throw new Error(`outPath must end in ${ext}`);
    outDir = checkOutDir(path.dirname(outPath), draftDir); wanted = path.join(outDir, path.basename(outPath));
  } else {
    fs.mkdirSync(defaultDir(), { recursive: true, mode: 0o700 });
    outDir = checkOutDir(defaultDir(), draftDir);
    const safe = String(draftName || 'draft').replace(/[^\p{L}\p{N}_-]+/gu, '_').slice(0, 40) || 'draft';
    wanted = path.join(outDir, `preview-${safe}-${mode === 'frame' ? `frame-${sec3(fromUs)}s` : `${sec3(fromUs)}-${sec3(fromUs + frames / fps * US)}s`}${ext}`);
  }
  const p = plan(content, draftDir, { fromUs, frames, width: w, mode });
  const tmp = path.join(outDir, `.preview-${crypto.randomBytes(6).toString('hex')}.part`);
  try {
    const args = ['-nostdin', '-v', 'error', '-y', ...p.inputs.flat(), '-filter_complex', p.filters.join(';'), '-map', `[${p.vLabel}]`];
    if (mode === 'frame') args.push('-frames:v', '1', '-an', '-c:v', 'png', '-pix_fmt', 'rgb24', '-f', 'image2', '-update', '1', tmp);
    else {
      args.push(...(p.audioLabel ? ['-map', `[${p.audioLabel}]`, '-c:a', 'aac', '-b:a', '64k', '-t', p.dur.toFixed(6)] : ['-an']),
        '-r', String(fps), '-frames:v', String(frames), '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '32', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-fs', String(PREVIEW.maxBytes), '-f', 'mp4', tmp);
    }
    await run(args, p.work);
    const st = fs.statSync(tmp);
    if (!st.size) throw new Error('ffmpeg produced an empty file');
    if (st.size >= PREVIEW.maxBytes) throw new Error(`the preview would be larger than ${Math.round(PREVIEW.maxBytes / 1048576)} MB (the size limit), so it was cut short and discarded; choose a shorter range or a smaller width`);
    if (mode === 'video') {   // the answer's length must be the real file's
      const real = probe(tmp, new Map());
      if (!real || !Number.isFinite(real.durSec) || Math.abs(real.durSec - frames / fps) > 0.25) throw new Error(`the preview file came out ${real && Number.isFinite(real.durSec) ? `${real.durSec.toFixed(2)} s long instead of ${(frames / fps).toFixed(2)} s` : 'unreadable'} and was discarded; try a shorter range`);
    }
    const final = placeUnique(tmp, wanted);
    return {
      path: final, kind: mode === 'frame' ? 'png' : 'mp4', fromSec: sec3(fromUs), ...(mode === 'video' && { toSec: sec3(fromUs + frames / fps * US), durationSec: +(frames / fps).toFixed(4)}), ...(clamped && { clampedToTimelineEnd: true }),
      frames, fps, width: p.outW, height: p.outH, hasAudio: p.hasAudio, sizeBytes: st.size, pictureClips: p.visual, soundClips: p.audioSources,
      notShown: p.notShown, ...(p.notes.length && { notes: p.notes }),
    };
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmSync(p.work, { recursive: true, force: true });
  }
}
