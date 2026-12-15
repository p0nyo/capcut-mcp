// capcut-core: read/edit CapCut desktop draft projects by cloning real templates
// out of a base draft (the only reliable way to produce valid CapCut JSON).
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { execFileSync } from 'child_process';

// ---- where the drafts live (override with CAPCUT_DRAFTS_DIR) ----
const STD_WIN = path.join(os.homedir(), 'AppData/Local/CapCut/User Data/Projects/com.lveditor.draft');
const STD_MAC = path.join(os.homedir(), 'Movies/CapCut/User Data/Projects/com.lveditor.draft');
const CANDIDATES = [
  process.env.CAPCUT_DRAFTS_DIR,
  'D:/Capcut/CapCut Drafts',
  STD_WIN,
  STD_MAC,
].filter(Boolean);
// pick the first candidate that exists; otherwise fall back to the OS-standard CapCut location
export const DRAFTS_DIR =
  CANDIDATES.find(d => { try { return fs.statSync(d).isDirectory(); } catch { return false; } })
  || (process.platform === 'win32' ? STD_WIN : STD_MAC);
// a draft known to contain video/text/audio layers, used to harvest templates
const TEMPLATE_DRAFT = process.env.CAPCUT_TEMPLATE_DRAFT || '0723';

const uid = () => crypto.randomUUID().toUpperCase();
const clone = o => JSON.parse(JSON.stringify(o));
const US = 1e6;

// Windows CapCut stores the timeline in draft_content.json, macOS in draft_info.json.
function contentFile(dir) {
  const names = process.platform === 'darwin' ? ['draft_info.json', 'draft_content.json'] : ['draft_content.json', 'draft_info.json'];
  return names.map(n => path.join(dir, n)).find(f => fs.existsSync(f)) || null;
}
// Newer CapCut keeps byte-identical copies of the main timeline; all of them must be saved together.
function mirrorFiles(dir, cPath, id) {
  const raw = fs.readFileSync(cPath);
  const c = [path.join(dir, 'template-2.tmp')];
  if (id) for (const n of [path.basename(cPath), 'template-2.tmp']) c.push(path.join(dir, 'Timelines', id, n));
  const found = c.filter(f => fs.existsSync(f));
  const tl = id && path.join(dir, 'Timelines', id, path.basename(cPath));
  if (tl && fs.existsSync(tl) && !fs.readFileSync(tl).equals(raw)) throw new Error('the project file and its Timelines copy differ; open and close the project in CapCut to resync, then retry');
  return found.filter(f => fs.readFileSync(f).equals(raw));
}
// a non-main timeline's own template-2.tmp, written only if it is a copy of the timeline file
function ownMirror(cPath, raw) {
  const f = path.join(path.dirname(cPath), 'template-2.tmp');
  return fs.existsSync(f) && fs.readFileSync(f).equals(raw) ? [f] : [];
}
function writeAtomic(f, data) { const t = f + '.mcptmp'; fs.writeFileSync(t, data); fs.renameSync(t, f); }
function checkName(n) { if (!n || n !== path.basename(n) || n.startsWith('.')) throw new Error(`invalid draft name: ${n}`); return n; }


// ---- timelines ----
// A newer project keeps Timelines/project.json (id, name per timeline, plus main_timeline_id) and one folder per
// timeline. The project-level draft file and template-2.tmp are copies of the MAIN timeline only. An older or
// Windows-style project has no Timelines folder: it has one implicit timeline.
const safeId = id => typeof id === 'string' && id !== '' && id === path.basename(id) && !id.startsWith('.');
const IDX_HELP = 'open and close the project in CapCut to rebuild it';
// null: no Timelines folder (one implicit timeline). Throws, with a clear message, if the index is missing or unusable.
function readIndex(dir) {
  const tdir = path.join(dir, 'Timelines');
  if (!fs.existsSync(tdir)) return null;
  const pj = path.join(tdir, 'project.json');
  if (!fs.existsSync(pj)) throw new Error(`Timelines/project.json is missing, so the timelines of this project cannot be listed; ${IDX_HELP}`);
  let p;
  try { p = JSON.parse(fs.readFileSync(pj, 'utf8')); } catch { throw new Error(`Timelines/project.json is not valid JSON; ${IDX_HELP}`); }
  if (!p || typeof p !== 'object' || !Array.isArray(p.timelines) || !safeId(p.main_timeline_id)) throw new Error(`Timelines/project.json is malformed (needs a timelines list and a main_timeline_id); ${IDX_HELP}`);
  const timelines = [];
  for (const t of p.timelines) {
    if (!t || typeof t !== 'object' || !safeId(t.id)) throw new Error(`Timelines/project.json is malformed (a timeline has no usable id); ${IDX_HELP}`);
    if (t.is_marked_delete) continue;   // deleted in CapCut
    timelines.push({ id: t.id, name: typeof t.name === 'string' ? t.name : '', main: t.id === p.main_timeline_id });
  }
  if (!timelines.some(t => t.main)) throw new Error(`Timelines/project.json is malformed (the main timeline is not in the list); ${IDX_HELP}`);
  return { mainId: p.main_timeline_id, timelines };
}
const fmtTl = t => `${JSON.stringify(t.name)} (${t.id})${t.main ? ' [main]' : ''}`;

// Which timeline of a project is meant. Returns { main, key, id, name, cPath, explicit, implicit }; cPath is the
// file that holds that timeline. With nothing asked for, the main timeline is chosen even when the index is unusable.
export function resolveTimeline(name, timeline) {
  checkName(name);
  const dir = path.join(DRAFTS_DIR, name), project = contentFile(dir);
  if (!project) throw new Error(`draft not found: ${name} (in ${DRAFTS_DIR})`);
  const asked = typeof timeline === 'string' && timeline.trim() !== '' ? timeline : null;
  const base = { dir, explicit: asked !== null };
  let idx;
  try { idx = readIndex(dir); } catch (e) { if (asked === null) return { ...base, main: true, key: 'main', id: null, name: null, cPath: project, implicit: true }; throw e; }
  if (!idx) return { ...base, main: true, key: 'main', id: null, name: null, cPath: project, implicit: true };   // any value resolves to the only timeline
  let t;
  if (asked === null) t = idx.timelines.find(x => x.main);
  else {
    const byId = idx.timelines.filter(x => x.id === asked);
    const hits = byId.length ? byId : idx.timelines.filter(x => x.name === asked);
    if (!hits.length) throw new Error(`no timeline "${asked}" in ${name}; available: ${idx.timelines.map(fmtTl).join(', ')}`);
    if (hits.length > 1) throw new Error(`the name "${asked}" matches ${hits.length} timelines in ${name}; pass the ID of one of them: ${hits.map(fmtTl).join(', ')}`);
    t = hits[0];
  }
  if (t.main) return { ...base, main: true, key: 'main', id: t.id, name: t.name, cPath: project, implicit: false };
  const cPath = contentFile(path.join(dir, 'Timelines', t.id));
  if (!cPath) throw new Error(`timeline ${fmtTl(t)} is listed in Timelines/project.json but its files are missing (Timelines/${t.id}); nothing was read or changed`);
  return { ...base, main: false, key: t.id, id: t.id, name: t.name, cPath, implicit: false };
}

export function listTimelines(name) {
  checkName(name);
  const dir = path.join(DRAFTS_DIR, name), project = contentFile(dir);
  if (!project) throw new Error(`draft not found: ${name} (in ${DRAFTS_DIR})`);
  const read = f => { try { const c = JSON.parse(fs.readFileSync(f, 'utf8')); return { id: c.id, name: c.name, durationSec: +(c.duration / US).toFixed(3) }; } catch { return null; } };
  const idx = readIndex(dir);
  if (!idx) { const c = read(project) || {}; return { draft: name, implicit: true, mainTimelineId: c.id ?? null, timelines: [{ id: c.id ?? null, name: c.name || name, main: true, present: true, durationSec: c.durationSec ?? null }] }; }
  return {
    draft: name, mainTimelineId: idx.mainId,
    timelines: idx.timelines.map(t => {
      const f = t.main ? project : contentFile(path.join(dir, 'Timelines', t.id));
      return { id: t.id, name: t.name, main: t.main, present: !!f, durationSec: f ? (read(f)?.durationSec ?? null) : null };
    }),
  };
}

function probeDur(file) {
  try { return Math.round(parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file]).toString().trim()) * US); }
  catch { return 5 * US; }
}
function probeWH(file) {
  try { const [w, h] = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', file]).toString().trim().split('x').map(Number); return { w: w || 1920, h: h || 1080 }; }
  catch { return { w: 1920, h: 1080 }; }
}

// ---- template harvesting: pull one segment (+its material +extra_material_refs +a track) per type ----
function findMat(content, id) {
  for (const k of Object.keys(content.materials || {})) {
    if (Array.isArray(content.materials[k])) { const m = content.materials[k].find(x => x && x.id === id); if (m) return [k, m]; }
  }
  return [null, null];
}
function harvest(content) {
  const t = { tracks: {} };
  for (const track of content.tracks || []) {
    if (!t.tracks[track.type]) { const tk = clone(track); tk.segments = []; t.tracks[track.type] = tk; }
    for (const seg of (track.segments || [])) {
      const [, mat] = findMat(content, seg.material_id);
      const type = track.type === 'video' ? (mat && mat.type === 'photo' ? 'image' : 'video') : track.type;
      if (t[type]) continue;
      if (!mat) continue;
      const refs = (seg.extra_material_refs || []).map(id => { const [k, m] = findMat(content, id); return m ? { k, m: clone(m) } : null; }).filter(Boolean);
      t[type] = { seg: clone(seg), mat: clone(mat), refs };
    }
  }
  return t;
}

export function listDrafts() {
  let names = [];
  try { names = fs.readdirSync(DRAFTS_DIR).filter(n => { try { return fs.statSync(path.join(DRAFTS_DIR, n)).isDirectory() && !n.startsWith('.') && !!contentFile(path.join(DRAFTS_DIR, n)); } catch { return false; } }); } catch {}
  return names.map(name => {
    const dir = path.join(DRAFTS_DIR, name);
    let dur = null;
    try { dur = JSON.parse(fs.readFileSync(contentFile(dir), 'utf8')).duration / US; } catch {}
    return { name, locked: fs.existsSync(path.join(dir, '.locked')), durationSec: dur };
  });
}

// is CapCut running? (writing while open gets clobbered by autosave)
function capcutRunning() {
  if (process.platform === 'darwin') {
    try { execFileSync('/usr/bin/pgrep', ['-x', 'CapCut']); return true; }
    catch (e) { return e.status !== 1; }   // 1 = no match; anything else is unknown, so assume running
  }
  if (process.platform !== 'win32') return false;
  try { return /CapCut\.exe/i.test(execFileSync('tasklist', ['/FI', 'IMAGENAME eq CapCut.exe', '/NH'], { encoding: 'utf8' })); }
  catch { return false; }
}

export class CapCutDraft {
  constructor(name, timeline) {
    this.name = checkName(name);
    this.dir = path.join(DRAFTS_DIR, name);
    this.tl = resolveTimeline(name, timeline);   // which timeline of the project; the main one by default
    this.cPath = this.tl.cPath;
    this.raw = fs.readFileSync(this.cPath, 'utf8');
    this.content = JSON.parse(this.raw);
    this.metaPath = path.join(this.dir, 'draft_meta_info.json');   // describes the project; its length is the main timeline's
    this.meta = fs.existsSync(this.metaPath) ? JSON.parse(fs.readFileSync(this.metaPath, 'utf8')) : null;
    this._tpl = null;
  }
  templates() {
    if (this._tpl) return this._tpl;
    let t = harvest(this.content);
    // fill any missing segment type from the other timelines of this project, then from the template draft
    if (!t.video || !t.text || !t.audio) {
      try {
        for (const e of listTimelines(this.name).timelines) {
          if (e.id === this.tl.id && !this.tl.implicit) continue;
          const f = e.main ? contentFile(this.dir) : contentFile(path.join(this.dir, 'Timelines', e.id));
          if (!f || f === this.cPath) continue;
          try { const bt = harvest(JSON.parse(fs.readFileSync(f, 'utf8')));
            for (const k of ['video', 'audio', 'text', 'image']) if (!t[k] && bt[k]) t[k] = bt[k];
            for (const k of Object.keys(bt.tracks)) if (!t.tracks[k]) t.tracks[k] = bt.tracks[k];
          } catch {}
        }
      } catch {}
    }
    if (!t.video || !t.text || !t.audio) {
      try { const base = JSON.parse(fs.readFileSync(contentFile(path.join(DRAFTS_DIR, TEMPLATE_DRAFT)), 'utf8')); const bt = harvest(base);
        for (const k of ['video', 'audio', 'text', 'image']) if (!t[k] && bt[k]) t[k] = bt[k];
        for (const k of Object.keys(bt.tracks)) if (!t.tracks[k]) t.tracks[k] = bt.tracks[k];
      } catch {}
    }
    this._tpl = t; return t;
  }
  _mats(key) { this.content.materials[key] = this.content.materials[key] || []; return this.content.materials[key]; }
  _nextRender() { let m = -1; for (const tr of this.content.tracks) for (const s of (tr.segments || [])) if ((s.render_index || 0) > m) m = s.render_index; return m + 1; }

  // ---------- read ----------
  timeline() {
    const c = this.content;
    return {
      name: this.name, ...(this.tl.explicit && { timeline: { id: this.tl.id ?? c.id, name: this.tl.name ?? (c.name || this.name), main: this.tl.main } }), durationSec: +(c.duration / US).toFixed(3), fps: c.fps,
      canvas: c.canvas_config && { w: c.canvas_config.width, h: c.canvas_config.height, ratio: c.canvas_config.ratio },
      locked: fs.existsSync(path.join(this.dir, '.locked')), capcutRunning: capcutRunning(),
      tracks: (c.tracks || []).map((tr, ti) => ({
        index: ti, type: tr.type, name: tr.name, segments: (tr.segments || []).map(s => {
          const [, m] = findMat(c, s.material_id);
          return {
            id: s.id, material: m ? (m.material_name || m.name || (m.path || '').split(/[\\/]/).pop() || m.type) : null,
            atSec: +(s.target_timerange.start / US).toFixed(3), durSec: +(s.target_timerange.duration / US).toFixed(3),
            srcStartSec: +((s.source_timerange?.start || 0) / US).toFixed(3), renderIndex: s.render_index, trackRenderIndex: s.track_render_index,
          };
        }),
      })),
    };
  }

  // ---------- tracks ----------
  addTrack(type = 'video', name) {
    const tpl = this.templates().tracks[type] || this.templates().tracks.video;
    if (!tpl) throw new Error(`no track template for type ${type}`);
    const tk = clone(tpl); tk.id = uid(); tk.type = type; tk.segments = []; tk.name = name || `${type} track`; tk.is_default_name = false;
    this.content.tracks.push(tk);
    return this.content.tracks.length - 1;
  }
  _resolveTrack(opts, type) {
    if (opts.trackIndex != null) { const tr = this.content.tracks[opts.trackIndex]; if (!tr) throw new Error(`no track at index ${opts.trackIndex}`); return tr; }
    if (opts.trackId) { const tr = this.content.tracks.find(t => t.id === opts.trackId); if (!tr) throw new Error(`no track ${opts.trackId}`); return tr; }
    let tr = this.content.tracks.find(t => t.type === type); if (tr) return tr;
    return this.content.tracks[this.addTrack(type)];
  }

  // ---------- add media (video/image/audio) ----------
  _addMedia(kind, file, opts) {
    if (!fs.existsSync(file)) throw new Error(`file not found: ${file}`);
    const type = kind === 'audio' ? 'extract_music' : (kind === 'image' ? 'photo' : 'video');
    const tplType = kind === 'image' ? (this.templates().image ? 'image' : 'video') : kind;
    const tpl = this.templates()[tplType];
    if (!tpl) throw new Error(`no ${kind} template available; set CAPCUT_TEMPLATE_DRAFT to a draft that contains one`);
    const speed = opts.speed || 1;
    const dur = opts.durUs != null ? opts.durUs : (kind === 'image' ? 5 * US : Math.round((probeDur(file) - (opts.srcStartUs || 0)) / speed));
    if (!(dur > 0)) throw new Error('clip duration must be positive');
    const track = this._resolveTrack(opts, kind === 'audio' ? 'audio' : 'video');   // before adding anything, so a bad track leaves no trace
    const mat = clone(tpl.mat); mat.id = uid(); mat.path = file.replace(/\\/g, '/'); mat.material_name = path.basename(file); mat.type = type;
    if (kind !== 'audio') { const { w, h } = probeWH(file); mat.width = w; mat.height = h; }
    if (kind === 'audio') { mat.name = path.basename(file); for (const k of ['music_id', 'effect_id', 'resource_id', 'source_from']) if (typeof mat[k] === 'string') mat[k] = ''; }
    if (kind !== 'image') mat.duration = probeDur(file);
    ['local_material_id', 'origin_material_id', 'local_id', 'request_id', 'aigc_history_id', 'aigc_item_id'].forEach(k => { if (k in mat) mat[k] = ''; });
    const matKey = kind === 'audio' ? 'audios' : (kind === 'image' ? 'videos' : 'videos'); // CapCut stores images in videos[]
    this._mats(matKey).push(mat);
    const refs = tpl.refs.map(({ k, m }) => { const c = clone(m); c.id = uid(); this._mats(k).push(c); return c.id; });
    const seg = clone(tpl.seg); seg.id = uid(); seg.material_id = mat.id; seg.extra_material_refs = refs;
    const at = opts.atUs || 0;
    seg.target_timerange = { start: at, duration: dur };
    seg.source_timerange = { start: opts.srcStartUs || 0, duration: Math.round(dur * speed) };
    this._applyProps(seg, { ...opts, speed });
    if (kind === 'audio') seg.clip = null;   // CapCut leaves clip empty on audio
    seg.render_index = this._nextRender();
    seg.track_render_index = opts.trackRenderIndex != null ? opts.trackRenderIndex : (this.content.tracks.indexOf(track));
    track.segments.push(seg);
    this.content.duration = Math.max(this.content.duration || 0, at + dur);
    return { segmentId: seg.id, endUs: at + dur };
  }
  addVideo(file, opts = {}) { return this._addMedia('video', file, opts); }
  addImage(file, opts = {}) { return this._addMedia('image', file, opts); }
  addAudio(file, opts = {}) { return this._addMedia('audio', file, opts); }

  // ---------- text ----------
  addText(text, opts = {}) {
    const tpl = this.templates().text;
    if (!tpl) throw new Error('no text template found. Set CAPCUT_TEMPLATE_DRAFT to a draft that contains a text layer.');
    const track = this._resolveTrack(opts, 'text');
    const mat = clone(tpl.mat); mat.id = uid();
    try {
      const content = JSON.parse(mat.content);
      content.text = text;
      if (content.styles && content.styles[0]) {
        content.styles = [content.styles[0]]; content.styles[0].range = [0, text.length];
        if (opts.color) content.styles[0].fill = { content: { solid: { color: hexToRgb(opts.color) } } };
        if (opts.fontSize) content.styles[0].size = opts.fontSize;
      }
      mat.content = JSON.stringify(content);
    } catch { mat.content = JSON.stringify({ text, styles: [{ range: [0, text.length], size: opts.fontSize || 15, fill: { content: { solid: { color: hexToRgb(opts.color || '#ffffff') } } } }] }); }
    this._mats('texts').push(mat);
    const refs = tpl.refs.map(({ k, m }) => { const c = clone(m); c.id = uid(); this._mats(k).push(c); return c.id; });
    const seg = clone(tpl.seg); seg.id = uid(); seg.material_id = mat.id; seg.extra_material_refs = refs;
    const at = opts.atUs || 0, dur = opts.durUs || 3 * US;
    seg.target_timerange = { start: at, duration: dur };
    seg.source_timerange = { start: 0, duration: dur };
    this._applyProps(seg, opts);
    seg.render_index = this._nextRender();
    seg.track_render_index = opts.trackRenderIndex != null ? opts.trackRenderIndex : this.content.tracks.indexOf(track);
    track.segments.push(seg);
    this.content.duration = Math.max(this.content.duration || 0, at + dur);
    return { segmentId: seg.id, endUs: at + dur };
  }

  // ---------- edit existing segments ----------
  _find(segId) { for (const tr of this.content.tracks) { const s = (tr.segments || []).find(x => x.id === segId); if (s) return { tr, s }; } throw new Error(`segment not found: ${segId}`); }
  moveSegment(segId, atUs, newTrackIndex) {
    const { tr, s } = this._find(segId); const dur = s.target_timerange.duration;
    if (newTrackIndex != null && !this.content.tracks[newTrackIndex]) throw new Error(`no track at index ${newTrackIndex}`);
    s.target_timerange.start = atUs;
    if (newTrackIndex != null) { tr.segments = tr.segments.filter(x => x.id !== segId); this.content.tracks[newTrackIndex].segments.push(s); }
    this._recalcDuration(); return { segmentId: segId, atSec: atUs / US, durSec: dur / US };
  }
  trimSegment(segId, { atUs, durUs, srcStartUs } = {}) {
    const { s } = this._find(segId);
    if (durUs != null && !(durUs > 0)) throw new Error('clip duration must be positive');
    if (atUs != null) s.target_timerange.start = atUs;
    if (durUs != null) { s.target_timerange.duration = durUs; if (s.source_timerange) s.source_timerange.duration = Math.round(durUs * (s.speed || 1)); }
    if (srcStartUs != null && s.source_timerange) s.source_timerange.start = srcStartUs;
    this._recalcDuration(); return { segmentId: segId };
  }
  splitSegment(segId, atUs) {
    const { tr, s } = this._find(segId);
    const t0 = s.target_timerange.start, d = s.target_timerange.duration;
    if (atUs <= t0 || atUs >= t0 + d) throw new Error('split point must be inside the segment');
    const left = atUs - t0;
    const right = clone(s); right.id = uid();
    // clone extra_material_refs so the two halves don't share state
    right.extra_material_refs = (s.extra_material_refs || []).map(id => { const [k, m] = findMat(this.content, id); if (!m) return id; const c = clone(m); c.id = uid(); this._mats(k).push(c); return c.id; });
    const sl = Math.round(left * (s.speed || 1)), sd = s.source_timerange?.duration;
    s.target_timerange.duration = left; if (s.source_timerange) s.source_timerange.duration = sl;
    right.target_timerange = { start: atUs, duration: d - left };
    if (s.source_timerange) right.source_timerange = { start: (s.source_timerange.start || 0) + sl, duration: sd - sl };
    right.render_index = this._nextRender();
    tr.segments.push(right);
    return { left: segId, right: right.id };
  }
  deleteSegment(segId) { const { tr } = this._find(segId); tr.segments = tr.segments.filter(x => x.id !== segId); this._recalcDuration(); return { deleted: segId }; }
  setProps(segId, props = {}) { const { s } = this._find(segId);
    if (props.speed != null) { if (!(props.speed > 0)) throw new Error('speed must be positive'); if (s.source_timerange) s.target_timerange.duration = Math.round(s.source_timerange.duration / props.speed); }
    this._applyProps(s, props); this._recalcDuration(); return { segmentId: segId, applied: Object.keys(props) }; }
  _applyProps(seg, p) {
    const isAudio = this.content.tracks.some(t => t.type === 'audio' && (t.segments || []).includes(seg));
    if (!isAudio) seg.clip = seg.clip || { alpha: 1, flip: { horizontal: false, vertical: false }, rotation: 0, scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 } };
    if (seg.clip) {
    if (p.scale != null) { seg.clip.scale = { x: p.scale, y: p.scale }; }
    if (p.scaleX != null) seg.clip.scale.x = p.scaleX;
    if (p.scaleY != null) seg.clip.scale.y = p.scaleY;
    if (p.posX != null) seg.clip.transform.x = p.posX;
    if (p.posY != null) seg.clip.transform.y = p.posY;
    if (p.rotation != null) seg.clip.rotation = p.rotation;
    if (p.opacity != null) seg.clip.alpha = p.opacity;
    }
    if (p.volume != null) seg.volume = p.volume;
    if (p.visible != null) seg.visible = p.visible;
    if (p.speed != null) { seg.speed = p.speed; const spId = (seg.extra_material_refs || []).find(id => findMat(this.content, id)[0] === 'speeds'); if (spId) { const [, sp] = findMat(this.content, spId); if (sp) sp.speed = p.speed; } }
  }
  _recalcDuration() { let max = 0; for (const tr of this.content.tracks) for (const s of (tr.segments || [])) max = Math.max(max, s.target_timerange.start + s.target_timerange.duration); this.content.duration = max; }

  // escape hatch: apply a JSON-merge-style patch to content (advanced/undocumented ops)
  rawPatch(patch) { deepMerge(this.content, patch); return { ok: true }; }

  // ---------- validate ----------
  validate() {
    const c = this.content; const issues = [], warnings = [];
    const ids = new Set(); let dupMat = 0;
    for (const k of Object.keys(c.materials || {})) if (Array.isArray(c.materials[k])) for (const m of c.materials[k]) { if (ids.has(m.id)) dupMat++; ids.add(m.id); }
    if (dupMat) issues.push(`${dupMat} duplicate material id(s)`);
    let overlaps = 0;
    const ris = new Map();                                   // render_index -> [ {start,end} ] across all tracks
    for (const tr of c.tracks) {
      const ss = [...(tr.segments || [])].sort((a, b) => a.target_timerange.start - b.target_timerange.start);
      for (const s of ss) { const e = { a: s.target_timerange.start, b: s.target_timerange.start + s.target_timerange.duration }; (ris.get(s.render_index) || ris.set(s.render_index, []).get(s.render_index)).push(e); }
      for (let i = 1; i < ss.length; i++) if (ss[i].target_timerange.start < ss[i - 1].target_timerange.start + ss[i - 1].target_timerange.duration) overlaps++;
    }
    // a duplicate render_index only matters if those two segments actually overlap in time
    let riClash = 0;
    for (const arr of ris.values()) for (let i = 0; i < arr.length; i++) for (let j = i + 1; j < arr.length; j++) if (arr[i].a < arr[j].b && arr[j].a < arr[i].b) riClash++;
    if (overlaps) issues.push(`${overlaps} overlapping segment(s) on a single track`);
    if (riClash) issues.push(`${riClash} overlapping segment pair(s) share a render_index (ambiguous layer order)`);
    else if (ris.size < [...ris.values()].reduce((n, a) => n + a.length, 0)) warnings.push('some non-overlapping segments share a render_index (harmless; CapCut does this for sequential clips)');
    for (const s of (c.materials?.videos || [])) if (s.path && !fs.existsSync(s.path)) issues.push(`missing media file: ${s.path}`);
    return { ok: issues.length === 0, issues, warnings };
  }

  // ---------- save ----------
  save({ force = false } = {}) {
    // force only overrides a stale .locked file, never a running CapCut
    if (capcutRunning()) throw new Error('CapCut is running. Quit it before saving.');
    if (!force && fs.existsSync(path.join(this.dir, '.locked'))) throw new Error('draft has a .locked file. CapCut is not running, so it is probably stale; pass force:true to save anyway.');
    if (fs.readFileSync(this.cPath, 'utf8') !== this.raw) throw new Error('draft changed on disk since it was loaded; discard and redo the edits.');
    const v = this.validate();
    // the main timeline is mirrored at project level; any other timeline owns only its own folder
    const targets = [this.cPath, ...(this.tl.main ? mirrorFiles(this.dir, this.cPath, this.content.id) : ownMirror(this.cPath, fs.readFileSync(this.cPath)))];
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    // backups of other timelines are named after the timeline and kept next to the project file, so none can collide
    const backup = this.tl.main ? `${this.cPath}.${stamp}.mcpbak` : path.join(this.dir, `${path.basename(this.cPath)}.${this.tl.id}.${stamp}.mcpbak`);
    fs.copyFileSync(this.cPath, backup);
    const out = JSON.stringify(this.content);
    for (const f of targets) writeAtomic(f, out);
    this.raw = out;
    if (this.meta && this.tl.main) { this.meta.tm_duration = this.content.duration; writeAtomic(this.metaPath, JSON.stringify(this.meta)); }
    return { saved: this.name, ...(this.tl.explicit && { timeline: this.tl.id ?? this.content.id }), backup, filesWritten: targets.length, durationSec: +(this.content.duration / US).toFixed(3), validation: v };
  }
}

// clone a whole draft folder to a new name (valid scaffolding), optionally emptied
export function cloneDraft(base, newName, { empty = false } = {}) {
  const src = path.join(DRAFTS_DIR, checkName(base)), dst = path.join(DRAFTS_DIR, checkName(newName));
  if (!contentFile(src)) throw new Error(`base draft not found: ${base}`);
  if (fs.existsSync(dst)) throw new Error(`draft already exists: ${newName}`);
  if (capcutRunning()) throw new Error('CapCut is running. Quit it before cloning.');
  fs.cpSync(src, dst, { recursive: true, filter: f => path.basename(f) !== '.locked' && !f.endsWith('.mcpbak') });
  const d = new CapCutDraft(newName);
  if (d.meta) { d.meta.draft_id = uid(); d.meta.draft_name = newName; d.meta.draft_fold_path = dst; writeAtomic(d.metaPath, JSON.stringify(d.meta)); }
  if (empty) {
    for (const k of Object.keys(d.content.materials)) if (Array.isArray(d.content.materials[k])) d.content.materials[k] = [];
    for (const tr of d.content.tracks) tr.segments = [];
    d.content.duration = 0;
    const r = d.save(); fs.unlinkSync(r.backup);
    // the other timelines are emptied too, so no old clips hide in another tab
    let others = [];
    try { others = listTimelines(newName).timelines.filter(t => !t.main && t.present); } catch {}
    for (const t of others) {
      const o = new CapCutDraft(newName, t.id);
      for (const k of Object.keys(o.content.materials || {})) if (Array.isArray(o.content.materials[k])) o.content.materials[k] = [];
      for (const tr of o.content.tracks || []) tr.segments = [];
      o.content.duration = 0;
      fs.unlinkSync(o.save().backup);
    }
  }
  return { created: newName, dir: dst };
}

function hexToRgb(hex) { const h = hex.replace('#', ''); return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255]; }
function deepMerge(t, s) { for (const k of Object.keys(s)) { if (s[k] && typeof s[k] === 'object' && !Array.isArray(s[k]) && t[k] && typeof t[k] === 'object') deepMerge(t[k], s[k]); else t[k] = s[k]; } return t; }

export const _us = US;
