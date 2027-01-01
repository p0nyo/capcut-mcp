// capcut-core: read/edit CapCut desktop draft projects by cloning real templates
// out of a base draft (the only reliable way to produce valid CapCut JSON).
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { applyMetaSwaps, inspectMedia, resolveStored } from './media.js';
import { measureLoudness, MIN_MEASURE_US } from './loudness.js';
import { DUCK, speechInFile, mergeRanges, duckPoints, duckState, duckRecord, signPoints, keepDuckMark } from './duck.js';
import { clipFacts, toTimeline } from './transcribe.js';
import { inSourceRange, frameAtOrAfter } from './scenes.js';
import { cutTimes } from './beats.js';
import { DENOISE, plan as planDenoise, make as makeDenoised, readRecord, writeRecord, levelOf } from './denoise.js';
import { CUTOUT, plan as planCutout, make as makeCutout, readRecord as readCutoutRecord, writeRecord as writeCutoutRecord, segmenter as cutoutSegmenter, segmenterStatus } from './cutout.js';
import { ENHANCE, plan as planEnhance, make as makeEnhanced, readRecord as readEnhanceRecord, writeRecord as writeEnhanceRecord, measureFlicker } from './enhance.js';
import { REVERSE, plan as planReverse, make as makeReverse, readRecord as readReverseRecord, writeRecord as writeReverseRecord } from './reverse.js';
import { FREEZE, plan as planFreeze, make as makeFreeze, writeRecord as writeFreezeRecord } from './freeze.js';
import { SAFE_INPUT, assertPlainFormat } from './ffsafe.js';
import { SPEECH, listVoices, chooseVoice, cleanSpeech, languageWarning, synthesize, discard as discardSpeech } from './speech.js';
import { normalizeStyle, applyStyle, normalizeRangeStyle, dominantStyle, graphemeEdges } from './textstyle.js';
import { GROUP_TEMPLATE } from './grouptemplate.js';
import { MASK_RANGES, MASK_SHAPES } from './mask.js';
import { SPEED_MIN, SPEED_MAX, SPEED_PRESETS, readCurvePoints, checkPoints, outputDuration, timeAt, sourceAt } from './speedcurve.js';
import { chromaPath, CHROMA_RANGES, CHROMA_DEFAULTS, CHROMA_NAME, parseHexColor, toStored, fromStored, readFrame, dominantColor } from './chroma.js';
import { strengthToValue, valueToStrength, filterValue, filterStrength, withStrength, buildFilterMaterial } from './filters.js';
import { isAdjustMaterial, isLayerMaterial, buildLayerMaterial, byType, adjustValue, parseSettings, parseReset, showAdjust, buildAdjust, findSource, insertIndex, toStored as adjToStored, inRange } from './adjust.js';
import { splitHsl, showHsl, hslName, hslValues, findHslSource, buildHsl, hslIndex, isHslMaterial, validHsl, bandByType } from './hsl.js';
import { RENDER_BASE, mergeSettings, showSettings, paramsOfMaterial, buildMaterial, buildTrack, buildSegment } from './effects.js';
import { STICKER_RENDER_BASE, buildStickerMaterial, buildStickerSegment } from './stickers.js';
import { SHAPES, SHAPE_NAMES, shapeKind, checkSize, resizeShape, styleShape, buildShapeMaterial, describeShape } from './shapes.js';
import { cloneReason, atDefaults, withSettings, showParams, buildVoiceMaterial } from './voicefx.js';
import { REFRAME, SAMPLE_LIMITS, stepFor, framesOf, subjectOf, followAxis, thinTo, focusAt, checkFocus } from './reframe.js';
import { TRACK, TRACK_KIND, frameSizeFor, trackFrames, trackBox, checkTrackData } from './track.js';
import * as compound from './compound.js';
import { COVER_NAME, COVER_FITS, pickClip, frameSource, checkCoverImage, makeJpeg } from './cover.js';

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
export const UNDO_MAX_STEPS = 50, UNDO_MAX_CHARS = 64e6;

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
// A backup is named after its timeline file and the time. Main: <file>.<time>.mcpbak; any other timeline:
// <file>.<timeline id>.<time>.mcpbak, in the project folder. Never reuses a name, so a backup is never overwritten.
const STAMP = '\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z';
const BACKUP_RE = new RegExp(`^(draft_info\\.json|draft_content\\.json)\\.(?:(.+)\\.)?(${STAMP})\\.mcpbak$`);
const stampOf = t => new Date(t).toISOString().replace(/[:.]/g, '-');
// the meta backup that goes with a timeline backup (same time stamp); it does not match BACKUP_RE, so list_backups does not show it
const metaBackupFor = bk => path.join(path.dirname(bk), `draft_meta_info.json.${BACKUP_RE.exec(path.basename(bk))[3]}.mcpbak`);
function newBackupPath(dir, cPath, tl) {
  for (let t = Date.now(); ; t++) {
    const stamp = stampOf(t);
    const f = tl.main ? `${cPath}.${stamp}.mcpbak` : path.join(dir, `${path.basename(cPath)}.${tl.id}.${stamp}.mcpbak`);
    if (!fs.existsSync(f)) return f;
  }
}
const fileHash = f => { try { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); } catch { return null; } };
function newCoverBackup(f) {
  for (let t = Date.now(); ; t++) { const b = `${f}.${stampOf(t)}.mcpbak`; if (!fs.existsSync(b)) return b; }
}
function checkName(n) { if (!n || n !== path.basename(n) || n.startsWith('.')) throw new Error(`invalid draft name: ${n}`); return n; }

function checkNewName(n) { checkName(n); if (n !== n.trim()) throw new Error(`invalid draft name: ${JSON.stringify(n)} (leading or trailing spaces)`); return n; }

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
  try { return Math.round(parseFloat(execFileSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', `file:${file}`]).toString().trim()) * US); }
  catch { return 5 * US; }
}
function probeWH(file) {
  try { const [w, h] = execFileSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', `file:${file}`]).toString().trim().split('x').map(Number); return { w: w || 1920, h: h || 1080 }; }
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
      if (typeof t[type].seg.is_tone_modify === 'boolean') t[type].seg.is_tone_modify = false;   // a new clip has CapCut's default (pitch kept), not the setting of the clip it was cloned from (CC-050)
      t[type].seg.group_id = '';   // a new clip is never in the group of the clip it was cloned from (CC-024)
    }
  }
  return t;
}

// ---- clip extras ----
// A clip (segment) names its main material in `material_id` and its extras (speed, canvas, fades, masks, effects ...)
// in `extra_material_refs`. Each extra is an object in some array under `materials`; which array is not fixed.
// An extra may also be shared (two clips list it) or named from elsewhere (e.g. `constant_material_id`, a combo in
// `materials.drafts`, an effect-track clip's own `material_id`). Everything that edits extras goes through the
// functions below so that a shared extra is copied before it is changed, and an extra is deleted only when nothing
// refers to it any more. These functions work on the parsed content, never touch the disk, and change nothing when
// they throw. `CapCutDraft` has thin wrappers (`clipExtras`, `attachExtra`, `replaceExtra`, `removeExtra`, ...).
const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const refPath = stack => stack.reduce((p, k) => (typeof k === 'number' ? `${p}[${k}]` : p ? `${p}.${k}` : k), '');

// depth-first walk handing every string in the document to visit(string, stack), where stack is the key/index path
function walkStrings(v, stack, visit) {
  if (typeof v === 'string') visit(v, stack);
  else if (Array.isArray(v)) v.forEach((x, i) => { stack.push(i); walkStrings(x, stack, visit); stack.pop(); });
  else if (v && typeof v === 'object') for (const k of Object.keys(v)) { stack.push(k); walkStrings(v[k], stack, visit); stack.pop(); }
}
// every definition of a material id: [{ key, index, material }] (normally one)
function materialDefs(content) {
  const defs = new Map();
  for (const key of Object.keys(content.materials || {})) {
    const arr = content.materials[key];
    if (Array.isArray(arr)) arr.forEach((material, index) => { if (material && typeof material.id === 'string') (defs.get(material.id) || defs.set(material.id, []).get(material.id)).push({ key, index, material }); });
  }
  return defs;
}
// Every place that names one of the wanted ids (a Set), except the material's own `id` field. Anything in the
// document counts, so an id named by a field this code has never heard of still keeps its material alive.
// Returns Map id -> [{ path, at (the same path as keys), kind, trackIndex, segmentIndex, segmentId }]; kind is 'clip-main' (segment
// material_id), 'clip-extra' (segment extra_material_refs) or 'other'.
function scanRefs(content, want) {
  const out = new Map();
  walkStrings(content, [], (s, st) => {
    if (!want.has(s)) return;
    if (st[0] === 'materials' && st.length === 4 && st[3] === 'id') return;   // the definition itself
    const r = { path: refPath(st), at: [...st], kind: 'other', trackIndex: null, segmentIndex: null, segmentId: null };
    if (st[0] === 'tracks' && st[2] === 'segments' && typeof st[1] === 'number' && typeof st[3] === 'number') {
      r.trackIndex = st[1]; r.segmentIndex = st[3]; r.segmentId = content.tracks[st[1]].segments[st[3]].id ?? null;
      if (st[4] === 'material_id' && st.length === 5) r.kind = 'clip-main';
      else if (st[4] === 'extra_material_refs' && st.length === 6) r.kind = 'clip-extra';
    }
    (out.get(s) || out.set(s, []).get(s)).push(r);
  });
  return out;
}
// every reference to a material id anywhere in the content (see scanRefs for the shape)
export function findReferences(content, id) { return scanRefs(content, new Set([id])).get(id) || []; }
// materials nothing refers to, as [{ key, id }]
export function unreferencedMaterials(content) {
  const defs = materialDefs(content), refs = scanRefs(content, new Set(defs.keys()));
  return [...defs].filter(([id]) => !refs.has(id)).flatMap(([id, d]) => d.map(x => ({ key: x.key, id })));
}

// A source of ids that cannot clash with any string already in the content (live materials, clips, tracks, and
// dangling references alike: a new material must not silently revive an id some clip still lists).
function idMaker(content) {
  const used = new Set();
  walkStrings(content, [], s => used.add(s));
  return () => { let id; do id = uid(); while (used.has(id)); used.add(id); return id; };
}
function locate(content, clipOrId) {
  for (const [ti, tr] of (content.tracks || []).entries()) for (const [si, seg] of (tr?.segments || []).entries()) if (seg && (typeof clipOrId === 'string' ? seg.id === clipOrId : seg === clipOrId)) return { ti, si, seg };
  throw new Error(`segment not found: ${typeof clipOrId === 'string' ? clipOrId : clipOrId && clipOrId.id}`);
}
// the clip's extra_material_refs, or [] when it has none; anything else is refused
function refList(seg) {
  const l = seg.extra_material_refs;
  if (l == null) return [];
  if (!Array.isArray(l)) throw new Error(`segment ${seg.id}: extra_material_refs is not a list`);
  return l;
}
function checkKey(content, key) {
  if (typeof key !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key in Object.prototype) throw new Error(`invalid materials key: ${JSON.stringify(key)}`);
  const m = content.materials || {};
  if (Object.hasOwn(m, key) && !Array.isArray(m[key])) throw new Error(`materials.${key} is not a list`);
}
const checkMaterial = m => { if (!isPlain(m)) throw new Error('an extra material must be an object'); };
// copy `material` into materials[key] under a fresh id; the caller's object is not touched or kept
function addMaterial(content, key, material, mk) {
  const m = clone(material); m.id = mk();
  content.materials = content.materials || {};
  (content.materials[key] = content.materials[key] || []).push(m);
  return m;
}
// a text effect is two identical definitions under one id, listed twice: a copy of one must stay that way
const isEffectPair = (key, m, times) => key === 'effects' && m.type === 'text_effect' && times > 1;
function addExtraCopy(content, key, material, mk, times) {
  const m = addMaterial(content, key, material, mk);
  if (isEffectPair(key, m, times)) content.materials[key].push(clone(m));
  return m.id;
}
// the extras of a template clip (see harvest) for a new clip: entries that name one material keep naming one
function templateExtras(content, refs, mk) {
  const made = new Map();
  return refs.map(({ k, m }) => {
    if (!made.has(m.id)) made.set(m.id, addExtraCopy(content, k, m, mk, refs.filter(r => r.m.id === m.id).length));
    return made.get(m.id);
  });
}
// Give a new clip its own copy of each extra in `ids` (the template's or the original clip's), read from `source`
// and written into `target` (the same content by default; pass another project's content to copy between
// projects). An id listed twice maps to one copy. An id with no material is kept as it is within one content and
// dropped when copying between two. Returns the new list.
export function copyExtras(source, ids, target = source, mk = idMaker(target)) {
  const made = new Map();
  return ids.flatMap(id => {
    if (!made.has(id)) { const [k, m] = findMat(source, id); made.set(id, m ? addExtraCopy(target, k, m, mk, ids.filter(x => x === id).length) : (target === source ? id : null)); }
    return made.get(id) === null ? [] : [made.get(id)];
  });
}

// the extras of a clip as [{ id, key, material }] in list order. An id listed twice appears once; an id with no
// material (dangling) is left out (see danglingExtraRefs). `key` limits it to one materials array. The materials
// are the live objects, so copy before editing; use replaceExtra to change one.
export function clipExtras(content, clipOrId, key) {
  const seen = new Set(), out = [];
  for (const id of refList(locate(content, clipOrId).seg)) {
    if (seen.has(id)) continue; seen.add(id);
    const [k, material] = findMat(content, id);
    if (material && (key == null || k === key)) out.push({ id, key: k, material });
  }
  return out;
}
// ids in the clip's extra_material_refs that name no material
export function danglingExtraRefs(content, clipOrId) {
  return [...new Set(refList(locate(content, clipOrId).seg))].filter(id => !findMat(content, id)[1]);
}
// Add a new extra to a clip: a copy of `material` goes into materials[key] with a fresh id, and the id is added to
// the clip's list (which is created if missing). Returns { id, key, material } for the stored copy.
export function attachExtra(content, clipOrId, key, material) {
  const { seg } = locate(content, clipOrId);
  checkKey(content, key); checkMaterial(material); refList(seg);
  const m = addMaterial(content, key, material, idMaker(content));
  (seg.extra_material_refs = seg.extra_material_refs || []).push(m.id);
  return { id: m.id, key, material: m };
}
// Which references does this clip own, besides its own listing of the extra? The caller may claim some with
// `owns(ref)` (ref as returned by findReferences). Automatically owned: a copy of the extra embedded in the clip's
// own main material (CapCut keeps a full copy of an audio fade in materials.videos[i].audio_fade, same id) when no
// other clip uses that main material. Returns { foreign, owned }: refs that must be respected, and refs that are
// the clip's own (other than its list entries).
function splitRefs(content, loc, id, owns) {
  const { ti, si, seg } = loc, all = findReferences(content, id);
  const mainId = typeof seg.material_id === 'string' ? seg.material_id : null;
  let mainAlone = null;   // is this clip the only user of its main material? (computed on demand)
  const embedded = r => {
    if (!mainId || r.at[0] !== 'materials' || r.at.length <= 4 || r.at[r.at.length - 1] !== 'id') return false;
    const holder = content.materials[r.at[1]]?.[r.at[2]];
    if (!holder || holder.id !== mainId) return false;
    if (mainAlone === null) mainAlone = findReferences(content, mainId).every(x => x.kind === 'clip-main' && x.trackIndex === ti && x.segmentIndex === si);
    return mainAlone;
  };
  const out = { foreign: [], owned: [] };
  for (const r of all) {
    if (r.kind === 'clip-extra' && r.trackIndex === ti && r.segmentIndex === si) continue;
    (embedded(r) || (typeof owns === 'function' && owns(r)) ? out.owned : out.foreign).push(r);
  }
  return out;
}
// delete every definition of a material id if nothing refers to it (references the caller owns can be waved
// through with `owns`). Returns { deleted, stillUsedBy }.
export function deleteMaterialIfUnreferenced(content, id, { owns } = {}) {
  const blockers = findReferences(content, id).filter(r => !(typeof owns === 'function' && owns(r)));
  if (blockers.length) return { deleted: false, stillUsedBy: blockers.map(r => r.path) };
  let deleted = false;
  for (const k of Object.keys(content.materials || {})) { const arr = content.materials[k]; if (Array.isArray(arr)) for (let i = arr.length - 1; i >= 0; i--) if (arr[i] && arr[i].id === id) { arr.splice(i, 1); deleted = true; } }
  return { deleted, stillUsedBy: [] };
}
// Change an extra of this clip only. `change` is a replacement object, or a function that edits a copy of the
// material (and may return a different object instead); it is applied to every definition of the id. If anything
// else refers to the extra (another clip, a cross-reference), the clip gets its own copy under a new id and
// everything else keeps the original; otherwise it is replaced in place under the same id. References the clip owns
// (see splitRefs; `owns` adds more) do not count as sharing and, when a copy is made, are pointed at the new id.
// Returns { id, previousId, key, copied, material, repointed } (repointed: paths of owned references updated).
export function replaceExtra(content, clipOrId, id, change, { owns } = {}) {
  const loc = locate(content, clipOrId), { seg } = loc, list = refList(seg);
  if (!list.includes(id)) throw new Error(`segment ${seg.id} does not use extra ${id}`);
  const defs = materialDefs(content).get(id) || [];
  if (!defs.length) throw new Error(`extra ${id} of segment ${seg.id} has no material to replace`);
  const nexts = defs.map(d => {
    let n;
    if (typeof change === 'function') { const c = clone(d.material); const r = change(c); n = r === undefined ? c : r; } else n = clone(change);
    checkMaterial(n); return clone(n);
  });
  const { foreign, owned } = splitRefs(content, loc, id, owns), copied = foreign.length > 0;
  const mk = copied ? idMaker(content) : null, newId = copied ? mk() : id, repointed = [];
  defs.forEach((d, i) => {
    nexts[i].id = newId;
    if (copied) content.materials[d.key].push(nexts[i]); else content.materials[d.key][d.index] = nexts[i];
  });
  if (copied) {
    list.forEach((x, i) => { if (x === id) list[i] = newId; });
    for (const r of owned) { let o = content; for (const k of r.at.slice(0, -1)) o = o[k]; o[r.at[r.at.length - 1]] = newId; repointed.push(r.path); }
  }
  return { id: newId, previousId: id, key: defs[0].key, copied, material: nexts[0], repointed };
}
// Take an extra off a clip (every time it is listed), and delete its material when nothing else refers to it.
// References the clip owns (the embedded copy in its own main material, plus whatever `owns` claims) do not keep
// it alive; they are reported in `ownedLeft` and left for the caller to clear. If a reference the clip does not own
// (a cross-reference, an effect-track clip) names the extra, nothing changes: { removed: false, deleted: false,
// stillUsedBy }. If only other clips list it, the clip lets go of it and the material stays.
// Returns { id, key, removed, deleted, stillUsedBy, ownedLeft }.
export function removeExtra(content, clipOrId, id, { owns } = {}) {
  const loc = locate(content, clipOrId), { seg } = loc, list = refList(seg);
  if (!list.includes(id)) throw new Error(`segment ${seg.id} does not use extra ${id}`);
  const key = findMat(content, id)[0];
  const { foreign, owned } = splitRefs(content, loc, id, owns), ownedLeft = owned.map(r => r.path);
  // other clips that list the extra, and the embedded copies in their own main materials, count as plain sharing
  const holders = new Set();
  for (const tr of content.tracks || []) for (const sg of tr.segments || []) if (sg !== seg && Array.isArray(sg.extra_material_refs) && sg.extra_material_refs.includes(id)) holders.add(sg.material_id);
  const sharing = r => r.kind === 'clip-extra' || (r.at[0] === 'materials' && r.at.length > 4 && r.at[r.at.length - 1] === 'id' && holders.has(content.materials[r.at[1]]?.[r.at[2]]?.id));
  if (foreign.some(r => !sharing(r))) return { id, key, removed: false, deleted: false, stillUsedBy: foreign.map(r => r.path), ownedLeft };
  for (let i = list.length - 1; i >= 0; i--) if (list[i] === id) list.splice(i, 1);
  if (foreign.length) return { id, key, removed: true, deleted: false, stillUsedBy: foreign.map(r => r.path), ownedLeft };
  const d = deleteMaterialIfUnreferenced(content, id, { owns: r => ownedLeft.includes(r.path) });
  return { id, key, removed: true, deleted: d.deleted, stillUsedBy: [], ownedLeft };
}

// the animations a project already uses (one entry per distinct id and kind), as the full entries to copy from. family "video"
// or "text" keeps only the ones used by that kind of clip (an entry no clip lists is told apart by its material_type).
export function usedAnimations(content, family) {
  const users = new Map(), out = new Map();
  for (const tr of content.tracks || []) for (const sg of tr?.segments || []) for (const id of Array.isArray(sg?.extra_material_refs) ? sg.extra_material_refs : []) (users.get(id) || users.set(id, new Set()).get(id)).add(tr.type);
  for (const m of content.materials?.material_animations || []) for (const a of objs(m?.animations)) {
    if (family) { const t = users.get(m.id); if (t ? !t.has(family) : (a.material_type === 'video' || a.material_type === 'photo' ? 'video' : 'text') !== family) continue; }
    const k = `${a.type}\0${a.resource_id || a.id}`;
    if (typeof a.id === 'string' && !out.has(k)) out.set(k, clone(a));
  }
  return [...out.values()];
}
// Text animations (CC-085): "in" starts at 0, "out" ends with the clip, a "loop" starts where the in starts (0) and lasts until the out.
function loopSpan(list, dur) {
  return { start: 0, duration: Math.max(0, dur - (list.find(a => a.type === 'out')?.duration || 0)) };
}
function placeTextAnimations(list, dur) {
  for (const a of list) if (a.type === 'in') a.start = 0; else if (a.type === 'out') a.start = Math.max(0, dur - a.duration);
  for (const a of list) if (a.type === 'loop') Object.assign(a, loopSpan(list, dur));
  return list;
}
const ANIM_ORDER = { in: 0, out: 1, group: 2, loop: 3 };
const MAX_ANIM_REPORTED = 50;

// ---- reusing assets ----
// "Assets" here are the things a clip can borrow from another one: text effects, blend modes (CapCut's `mix_mode`),
// other clip effects, text styles, shapes and sounds. Stickers are recognised but cannot be copied (no real example was
// available). All of this works on parsed content and never touches the disk; copyAsset changes nothing when it throws
// (the session's edit() rolls the content back). Format notes, all from real projects:
//  - a text effect is TWO identical materials in materials.effects (same id, side by side), listed twice in the clip's
//    extra_material_refs; the text material also carries it in content.styles[].effectStyle (+ a texture fill) and
//    use_effect_default_color. A clip has at most one.
//  - a bubble is one `text_shape` material in materials.effects, listed once on a text clip (UNVERIFIED, see textfx.js).
//  - a blend mode is one `mix_mode` material in materials.effects, listed once on a video clip. A clip has at most one.
//  - a shape is the main material (materials.shapes) of a clip on a sticker track.
//  - a sound is the main material (materials.audios, type sound or music) of a clip on an audio track.
export const ASSET_TYPES = ['text_effect', 'text_bubble', 'blend_mode', 'effect', 'text_style', 'sticker', 'shape', 'sound'];
const ASSET_LABEL = { text_effect: 'text effect', text_bubble: 'text bubble', blend_mode: 'blend mode', effect: 'effect', text_style: 'text style', sticker: 'sticker', shape: 'shape', sound: 'sound' };
const ASSET_NEEDS = { text_effect: 'text', text_bubble: 'text', text_style: 'text', blend_mode: 'video', sticker: 'sticker', shape: 'sticker', sound: 'audio' };   // track type of the target clip
const STICKER_NOTE = 'not copyable: only a sticker that is a clip\'s own material can be copied';
// the visual settings of a text material (never its text, its id, or anything about speech or captions)
const TEXT_STYLE_KEYS = ['letter_spacing', 'line_spacing', 'has_shadow', 'shadow_color', 'shadow_alpha', 'shadow_smoothing', 'shadow_distance', 'shadow_point', 'shadow_angle',
  'shadow_thickness_projection_enable', 'shadow_thickness_projection_angle', 'shadow_thickness_projection_distance', 'border_alpha', 'border_color', 'border_width', 'border_mode',
  'text_color', 'text_alpha', 'font_name', 'font_title', 'font_size', 'text_size', 'font_path', 'font_id', 'font_resource_id', 'font_url', 'font_category_name', 'font_source_platform',
  'font_third_resource_id', 'font_category_id', 'fonts', 'typesetting', 'alignment', 'bold_width', 'italic_degree', 'underline', 'underline_width', 'underline_offset', 'global_alpha',
  'background_color', 'background_alpha', 'background_style', 'background_round_radius', 'background_width', 'background_height', 'background_vertical_offset', 'background_horizontal_offset',
  'background_fill', 'single_char_bg_enable', 'single_char_bg_color', 'single_char_bg_alpha', 'single_char_bg_round_radius', 'single_char_bg_width', 'single_char_bg_height',
  'single_char_bg_vertical_offset', 'single_char_bg_horizontal_offset'];
const parseJson = s => { try { const v = JSON.parse(s); return isPlain(v) ? v : null; } catch { return null; } };

// What kind of asset is material `id` for this clip? { type, material, key, main } or null (not an asset kind).
function classifyAsset(content, seg, id) {
  const [key, m] = findMat(content, id);
  if (!m) return null;
  const main = id === seg.material_id;
  if (main) {
    if (key === 'texts' && m.type === 'text') return { type: 'text_style', material: m, key, main };
    if (key === 'shapes') return { type: 'shape', material: m, key, main };
    if (key === 'stickers') return { type: 'sticker', material: m, key, main };
    if (key === 'audios' && (m.type === 'sound' || m.type === 'music')) return { type: 'sound', material: m, key, main };
    if (key === 'video_effects') return { type: 'effect', material: m, key, main, whole: true };   // an effect-track clip
    return null;
  }
  if (key === 'effects') return { type: m.type === 'text_effect' ? 'text_effect' : m.type === 'text_shape' ? 'text_bubble' : m.type === 'mix_mode' ? 'blend_mode' : 'effect', material: m, key, main };
  if (key === 'video_effects' || key === 'audio_effects') return { type: 'effect', material: m, key, main };
  if (key === 'stickers') return { type: 'sticker', material: m, key, main };
  return null;
}
const OVERLAY_TRACKS = new Set(['effect', 'filter', 'adjust']);   // tracks whose clips lie over the others and do not count as timeline length (CC-062, CC-064, CC-066)
const effectLabel = m => short(m.name, 80) || m.type || '?';
// a short label and a few facts about an asset, for lists
function assetFacts(a) {
  const m = a.material;
  switch (a.type) {
    case 'text_style': {
      const c = parseJson(m.content), st = dominantStyle(objs(c?.styles)) || {};
      return { name: `${cut(typeof c?.text === 'string' ? c.text.replace(/\s+/g, ' ') : '', 30)}`, details: prune({ font: baseName(st.font?.path) || baseName(m.font_path) || undefined, size: st.size ?? m.font_size, color: hex(st.fill?.content?.solid?.color) || (typeof m.text_color === 'string' && m.text_color) || undefined, bold: st.bold || undefined, italic: st.italic || undefined, textEffect: st.effectStyle ? true : undefined }) };
    }
    case 'shape': return { name: short(m.name, 80) || 'shape', details: prune({ shapeType: m.shape_type }) };
    case 'sound': return { name: short(m.name, 80) || m.type, details: prune({ kind: m.type, durSec: sec3(m.duration) }) };
    case 'sticker': return { name: short(m.name, 80) || 'sticker', details: {} };
    default: return { name: effectLabel(m), details: prune({ kind: m.type, value: typeof m.value === 'number' ? m.value : undefined, ...(a.whole && { onEffectTrack: true }) }) };
  }
}
// what makes two uses "the same asset" (several clips using one effect are listed once, with a count)
function assetIdentity(a) {
  const m = a.material;
  switch (a.type) {
    case 'text_style': { const c = parseJson(m.content) || {}; return JSON.stringify([TEXT_STYLE_KEYS.map(k => m[k]), objs(c.styles).map(({ range, ...r }) => r)]); }
    case 'shape': return JSON.stringify([m.shape_type, m.name, m.shape_size, m.custom_points, m.check_flag, m.fill_render_style, m.border_color, m.border_width, m.border_alpha, m.shadow_color, m.shadow_alpha, m.shadow_distance, m.shadow_angle]);
    case 'sound': return JSON.stringify([m.type, m.music_id || m.effect_id || m.resource_id || m.name]);
    default: return JSON.stringify([m.type, m.effect_id, m.resource_id, m.name]);
  }
}
// Every asset use in the content: [{ type, kind, name, details, id (the material), identity, copyable, note?, segmentId, trackIndex, trackType, atSec, durSec }]
export function usedAssets(content) {
  const out = [];
  for (const [ti, tr] of (content.tracks || []).entries()) {
    if (!isPlain(tr)) continue;
    for (const seg of objs(tr.segments)) {
      const ids = [seg.material_id, ...(Array.isArray(seg.extra_material_refs) ? seg.extra_material_refs : [])].filter(x => typeof x === 'string');
      for (const id of new Set(ids)) {
        const a = classifyAsset(content, seg, id);
        if (!a) continue;
        const { name, details } = assetFacts(a), t = seg.target_timerange || {};
        const note = a.type === 'sticker' && !a.main ? STICKER_NOTE : a.whole ? 'a whole effect-track clip; copying clips is not supported yet' : undefined;
        out.push(prune({ type: a.type, kind: a.material.type, name, details, id, identity: a.type + assetIdentity(a), copyable: !note, note, segmentId: seg.id, trackIndex: ti, trackType: tr.type, atSec: sec3(t.start), durSec: sec3(t.duration) }));
      }
    }
  }
  return out;
}

// Copy material `rootId` of `src` into `dst` with fresh ids, together with every material it names (found by looking
// for other material ids inside it), and point the copies at each other. A material that is defined twice under one
// id (a text effect) is copied twice, side by side. Returns { id, made } (made: ids of all new materials).
function copyMaterialTree(src, rootId, dst, mk) {
  const defs = materialDefs(src), order = [rootId], seen = new Set(order);
  for (let i = 0; i < order.length; i++) for (const d of defs.get(order[i]) || []) walkStrings(d.material, [], s => { if (!seen.has(s) && defs.has(s)) { seen.add(s); order.push(s); } });
  const map = new Map(order.map(id => [id, mk()]));
  const swap = v => { for (const k of Object.keys(v)) { const x = v[k]; if (typeof x === 'string') { if (map.has(x)) v[k] = map.get(x); } else if (x && typeof x === 'object') swap(x); } };
  const copies = order.flatMap(id => defs.get(id).map(d => { const m = clone(d.material); swap(m); return { key: d.key, m }; }));   // all read before anything is written (src may be dst)
  dst.materials = dst.materials || {};
  for (const { key, m } of copies) (dst.materials[key] = dst.materials[key] || []).push(m);
  return { id: map.get(rootId), made: [...map.values()] };
}
// ---- copying whole clips (CC-021) ----
// What a copy is. A clip is copied with everything it owns, and nothing the original keeps is shared with it:
//  - the main material (the media) is CLONED under a new id even inside one project, with the same file path. Real
//    projects do this: CapCut stores a copied or split clip's media as a second material with the same path and every
//    field equal but the id (57 such pairs in the projects looked at; sharing one material is rare). Cloning also keeps a
//    fade's embedded copy (materials.videos[i].audio_fade) and any later replace_media per clip.
//  - every extra (speed, canvas, animations, fades, effects, masks ...) and every material those name is cloned with a
//    new id (within one project and between projects alike); ids inside the clones that name a cloned material are
//    pointed at the clone, which also fixes the embedded fade copy. A text effect stored as a pair under one id stays a pair.
//  - keyframes (segment common_keyframes and those inside cloned materials) get new ids; their times are relative to the clip.
//  - the clip's own times, speed, source range, transform, volume ... are copied as they are.
// Not carried: group membership (group_id is cleared and group_container untouched: a copy is never grouped), the
// media list in draft_meta_info.json (like add_video, it is not touched), anything the timeline stores about time
// ranges or markers (time_marks, keyframes at project level), track settings (a new track is plain: not locked, hidden or muted).
// Refused: compound clips (CC-026), clips of kinds not verified in real projects, text templates, clips naming other clips.
const COPY_KINDS = { video: ['videos'], audio: ['audios'], text: ['texts'], sticker: ['shapes', 'stickers'], effect: ['video_effects'] };   // track type -> the main material kinds checked against real projects
export const MAX_COPY_CLIPS = 500;
const isKeyframeGroup = g => isPlain(g) && Array.isArray(g.keyframe_list);
function freshIdsIn(m, mk) { if (Array.isArray(m.common_keyframes)) keepDuckMark(m.common_keyframes, () => { for (const g of m.common_keyframes) if (isKeyframeGroup(g)) { g.id = mk(); for (const p of g.keyframe_list) if (isPlain(p)) p.id = mk(); } }); }

// Copy clips `ids` of content `src` into content `dst` (the same object is fine) so that the earliest copied clip starts
// at `atUs`. Returns what was done; throws, having changed nothing in dst, when anything is refused.
// opts: atUs (default: dst === src ? right after the latest end of the selected clips : 0), toTrackIndex (one source track only; refused rather than overlapped).
export function copySegments(src, ids, dst, { atUs, toTrackIndex } = {}) {
  const same = src === dst;
  if (!Array.isArray(ids) || !ids.length) throw new Error('give at least one segment id to copy');
  if (ids.length > MAX_COPY_CLIPS) throw new Error(`too many clips (${ids.length}); copy at most ${MAX_COPY_CLIPS} at a time`);
  if (new Set(ids).size !== ids.length) throw new Error('a segment id is listed twice');
  if (ids.some(i => typeof i !== 'string' || !i)) throw new Error('segment ids must be non-empty strings');
  const picked = [], missing = [];
  for (const id of ids) { try { const l = locate(src, id); picked.push({ ...l, id }); } catch { missing.push(id); } }
  if (missing.length) throw new Error(`segment not found: ${missing.join(', ')}`);
  const defs = materialDefs(src), segMains = new Map();
  for (const tr of src.tracks || []) for (const s of tr?.segments || []) if (s && typeof s.material_id === 'string') segMains.set(s.material_id, s);
  // ---- what may be copied
  for (const p of picked) {
    const { seg, ti } = p, tr = src.tracks[ti], what = `segment ${seg.id}`;
    const kinds = COPY_KINDS[tr.type];
    const [key, main] = findMat(src, seg.material_id);
    if (!main) throw new Error(`${what} has no main material (${seg.material_id}); nothing to copy`);
    if ((typeof seg.raw_segment_id === 'string' && seg.raw_segment_id) || clipExtras(src, seg).some(x => x.key === 'drafts')) throw new Error(`${what} is a compound clip; copying compound clips is not supported (CC-026)`);
    if (!kinds || !kinds.includes(key)) throw new Error(`${what} is ${/^[aeiou]/i.test(tr.type) ? 'an' : 'a'} ${tr.type}-track clip whose material is in materials.${key}; only ${Object.entries(COPY_KINDS).map(([t, k]) => `${t} clips (materials.${k.join('/')})`).join(', ')} are copied, other kinds are not verified`);
    if (Array.isArray(main.combo_info?.text_templates) && main.combo_info.text_templates.length) throw new Error(`${what} is a text template; copying text templates is not supported`);
    if (Array.isArray(seg.keyframe_refs) && seg.keyframe_refs.length) throw new Error(`${what} has keyframe_refs; copying that is not verified`);
    refList(seg);
    p.src = seg.source_timerange;
    const t = seg.target_timerange;
    if (!isPlain(t) || !Number.isSafeInteger(t.start) || !Number.isSafeInteger(t.duration) || !(t.duration > 0) || t.start < 0) throw new Error(`${what} has no valid time range`);
  }
  const earliest = Math.min(...picked.map(p => p.seg.target_timerange.start)), latestEnd = Math.max(...picked.map(p => p.seg.target_timerange.start + p.seg.target_timerange.duration));
  const at = atUs === undefined || atUs === null ? (same ? latestEnd : 0) : atUs;
  if (!Number.isSafeInteger(at) || at < 0) throw new Error('the time to copy to must be zero or later');
  const shift = at - earliest;
  if (!Number.isSafeInteger(latestEnd + shift)) throw new Error('that time is out of range');
  // ---- which track each source track's clips go to (planned before anything is written)
  const groups = [...new Set(picked.map(p => p.ti))].sort((a, b) => a - b).map(ti => ({ ti, type: src.tracks[ti].type, clips: picked.filter(p => p.ti === ti) }));
  if (toTrackIndex !== undefined && toTrackIndex !== null) {
    if (groups.length > 1) throw new Error('toTrackIndex needs the clips to come from one track; a selection over several tracks keeps its layout, so copy track by track');
    if (!Number.isInteger(toTrackIndex) || !dst.tracks?.[toTrackIndex]) throw new Error(`no track at index ${toTrackIndex}`);
    if (dst.tracks[toTrackIndex].type !== groups[0].type) throw new Error(`track ${toTrackIndex} is a ${dst.tracks[toTrackIndex].type} track; these are ${groups[0].type} clips`);
  }
  const span = c => [c.seg.target_timerange.start + shift, c.seg.target_timerange.start + shift + c.seg.target_timerange.duration];
  const clash = (track, g) => { for (const c of g.clips) { const [a, b] = span(c); const hit = (track.segments || []).find(x => x?.target_timerange && x.target_timerange.start < b && a < x.target_timerange.start + x.target_timerange.duration); if (hit) return { copy: c.seg.id, with: hit.id, atSec: +(a / US).toFixed(3) }; } return null; };
  const taken = new Set();
  for (const g of groups) {
    const cand = toTrackIndex != null ? [toTrackIndex] : same ? [g.ti] : (dst.tracks || []).flatMap((t, i) => (t?.type === g.type ? [i] : []));
    if (toTrackIndex != null) {
      const k = clash(dst.tracks[toTrackIndex], g);
      if (k) throw new Error(`cannot copy onto track ${toTrackIndex}: the copy of ${k.copy} at ${k.atSec} s would overlap clip ${k.with}. Pick another time or leave the track out to get a new track`);
    }
    g.to = cand.find(i => !taken.has(i) && !clash(dst.tracks[i], g)) ?? null;   // null: a new track is made
    if (g.to !== null) taken.add(g.to);
  }
  // ---- the materials of every clip are read before anything is written
  const mk = idMaker(dst);
  const reads = picked.map(p => {
    const { seg } = p, roots = [seg.material_id, ...refList(seg)].filter(id => typeof id === 'string' && defs.has(id));
    const dropped = refList(seg).filter(id => !defs.has(id));
    const order = [...new Set(roots)], seen = new Set(order);
    for (let i = 0; i < order.length; i++) for (const d of defs.get(order[i])) walkStrings(d.material, [], s => {
      if (seen.has(s) || !defs.has(s)) return;
      const other = segMains.get(s);   // the media of another clip is never pulled in by name
      if (other && other !== seg) { if (!same) throw new Error(`segment ${seg.id} names material ${s}, the media of clip ${other.id}; copying that between projects is not supported`); return; }
      seen.add(s); order.push(s);
    });
    return { p, order, dropped, copies: order.flatMap(id => { const l = defs.get(id), pair = l.length === 2 && l.every(d => d.key === 'effects' && d.material.type === 'text_effect') && JSON.stringify(l[0].material) === JSON.stringify(l[1].material); return (pair ? l : l.slice(0, 1)).map(d => ({ id, key: d.key, m: clone(d.material) })); }) };   // a text effect is a pair under one id; any other repeated id is a fault in the project and is not repeated in the copy
  });
  for (const r of reads) {
    for (const c of r.copies) if (typeof c.m.bind_segment_id === 'string' && c.m.bind_segment_id) throw new Error(`segment ${r.p.seg.id}: material ${c.id} is bound to a clip (bind_segment_id); copying that is not verified`);
  }
  // ---- write
  const made = [], warnings = [], kinds = {}, tracksCreated = [];
  dst.materials = dst.materials || {};
  const typeMax = type => { let m = -1; for (const tr of dst.tracks || []) if (tr?.type === type) for (const s of tr.segments || []) if (typeof s?.render_index === 'number' && s.render_index > m) m = s.render_index; return m; };
  const busy = (ri, a, b) => (dst.tracks || []).some(tr => (tr.segments || []).some(x => x?.render_index === ri && x.target_timerange.start < b && a < x.target_timerange.start + x.target_timerange.duration));
  for (const g of groups) {
    let track;
    if (g.to === null) {
      const o = src.tracks[g.ti];
      track = { ...clone(o), id: mk(), segments: [], attribute: 0, flag: 0 };   // a plain new track
      dst.tracks.push(track); tracksCreated.push({ index: dst.tracks.length - 1, type: g.type });
    } else track = dst.tracks[g.to];
    const ti = dst.tracks.indexOf(track), sorted = (track.segments || []).every((s, i, a) => !i || a[i - 1].target_timerange.start <= s.target_timerange.start);
    track.segments = track.segments || [];
    const tri = track.segments.find(x => typeof x?.track_render_index === 'number')?.track_render_index ?? ti;
    for (const c of g.clips) {
      const r = reads.find(x => x.p === c), map = new Map(r.order.map(id => [id, mk()]));
      const swap = v => { for (const k of Object.keys(v)) { const x = v[k]; if (typeof x === 'string') { if (map.has(x)) v[k] = map.get(x); } else if (x && typeof x === 'object') swap(x); } };
      for (const { key, m } of r.copies) { swap(m); freshIdsIn(m, mk); (dst.materials[key] = dst.materials[key] || []).push(m); kinds[key] = (kinds[key] || 0) + 1; }
      const n = clone(c.seg); n.id = mk();
      n.material_id = map.get(c.seg.material_id);
      n.extra_material_refs = refList(c.seg).filter(id => map.has(id)).map(id => map.get(id));
      if (r.dropped.length) warnings.push(`segment ${c.seg.id} listed ${r.dropped.length} extra(s) with no material (${r.dropped.join(', ')}); they are not carried to the copy`);
      for (const f of ['group_id']) if (typeof n[f] === 'string') n[f] = '';
      freshIdsIn(n, mk);
      const [a, b] = span(c);
      n.target_timerange = { start: a, duration: c.seg.target_timerange.duration };
      n.track_render_index = tri;
      const own = track.segments.filter(x => typeof x?.render_index === 'number').map(x => x.render_index);
      let ri = g.to === null ? typeMax(g.type) + 1 : same && g.to === g.ti && typeof c.seg.render_index === 'number' ? c.seg.render_index : own.length ? Math.max(...own) : typeMax(g.type) + 1;
      ri = Math.max(ri, r.copies.some(x => (x.key === 'stickers' || x.key === 'shapes') && x.id === c.seg.material_id) ? STICKER_RENDER_BASE : 0);
      while (busy(ri, a, b)) ri++;   // never the same layer as a clip it overlaps in time
      n.render_index = ri;
      if (sorted) { let i = track.segments.length; while (i > 0 && track.segments[i - 1].target_timerange.start > a) i--; track.segments.splice(i, 0, n); } else track.segments.push(n);
      made.push({ from: c.seg.id, to: n.id, trackIndex: ti, atSec: +(a / US).toFixed(6), durSec: +(n.target_timerange.duration / US).toFixed(6), materialId: n.material_id });
    }
  }
  let max = 0; for (const tr of dst.tracks) for (const s of tr.segments || []) max = Math.max(max, s.target_timerange.start + s.target_timerange.duration);
  dst.duration = Math.max(dst.duration || 0, max);
  if (!same) {
    const cs = src.canvas_config, cd = dst.canvas_config;
    if (cs && cd && (cs.width !== cd.width || cs.height !== cd.height)) warnings.push(`the canvas differs (${cs.width}x${cs.height} to ${cd.width}x${cd.height}); the clips keep their scale and position, so the framing may differ`);
    if (typeof src.fps === 'number' && typeof dst.fps === 'number' && src.fps !== dst.fps) warnings.push(`the frame rate differs (${src.fps} to ${dst.fps}); times are kept as they are`);
  }
  return { copied: made, atSec: +(at / US).toFixed(6), shiftSec: +(shift / US).toFixed(6), tracksCreated, materialsCopied: kinds, ...(warnings.length && { warnings: [...new Set(warnings)] }) };
}

// the clip's own copy of its text material, ready to edit (a text material shared with another clip is copied first)
const an = w => (/^[aeiou]/i.test(w) ? 'an ' : 'a ') + w;
// fresh: the clip was made just now, so nothing else can use its material (finding that out reads the whole project)
function ownText(content, loc, fresh) {
  const { seg } = loc, [, m] = findMat(content, seg.material_id);
  if (!m) throw new Error(`segment ${seg.id} has no text material`);
  if (fresh || !findReferences(content, m.id).some(r => !(r.kind === 'clip-main' && r.segmentId === seg.id))) return m;
  const c = clone(m); c.id = idMaker(content)();
  (content.materials.texts = content.materials.texts || []).push(c);
  seg.material_id = c.id;
  return c;
}
// can a texture fill / effect style of a text effect be read from this style?
const effectFill = st => (st.fill?.content?.render_type === 'texture' ? clone(st.fill) : null);

// where CapCut lists a voice effect among a clip's extras (one real sample): before beats, channel mapping and vocal separation
function voiceRefAt(content, refs) {
  const at = refs.findIndex(id => ['beats', 'sound_channel_mappings', 'vocal_separations'].includes(findMat(content, id)[0]));
  return at < 0 ? refs.length : at;
}

// Copy asset `assetId` (used by clip `fromSeg` of `src`) to clip `toSeg` of `dst`, with fresh ids. `src` and `dst` are parsed
// contents (the same one is fine); `src` is only read. Returns what happened.
export function copyAsset(src, fromSeg, assetId, dst, toSeg, { fresh, mk: shared } = {}) {
  const from = locate(src, fromSeg), to = locate(dst, toSeg);
  if (src === dst && from.seg === to.seg) throw new Error('the source and the target are the same clip');
  if (typeof assetId !== 'string' || ![from.seg.material_id, ...(Array.isArray(from.seg.extra_material_refs) ? from.seg.extra_material_refs : [])].includes(assetId)) throw new Error(`segment ${from.seg.id} does not use ${JSON.stringify(assetId)}`);
  const a = classifyAsset(src, from.seg, assetId);
  if (!a) throw new Error(`${JSON.stringify(assetId)} is not an asset that can be copied (text effect, blend mode, effect, text style, sticker, shape or sound)`);
  if (a.type === 'sticker' && !a.main) throw new Error(`this sticker is ${STICKER_NOTE}`);
  if (a.whole) throw new Error('this is a whole effect-track clip; copying clips is not supported yet');
  const label = ASSET_LABEL[a.type], srcTrack = src.tracks[from.ti].type, dstTrack = dst.tracks[to.ti].type, need = ASSET_NEEDS[a.type] || srcTrack;
  if (dstTrack !== need && a.key !== 'audio_effects') throw new Error(`cannot put ${an(label)} on ${an(dstTrack)} clip (${to.seg.id}): it needs ${an(need)} clip`);
  const dstMain = findMat(dst, to.seg.material_id);
  if ((a.type === 'text_effect' || a.type === 'text_style') && dstMain[0] !== 'texts') throw new Error(`cannot put a ${label} on ${to.seg.id}: it has no text material`);
  if (a.type === 'shape' && dstMain[0] !== 'shapes') throw new Error(`cannot put a shape on ${to.seg.id}: its main material is not a shape`);
  if (a.type === 'sticker' && dstMain[0] !== 'stickers') throw new Error(`cannot put a sticker on ${to.seg.id}: its main material is not a sticker`);
  if (a.type === 'sound' && dstMain[0] !== 'audios') throw new Error(`cannot put a sound on ${to.seg.id}: its main material is not audio`);
  let ids = shared; const mk = () => (ids ||= idMaker(dst))(), srcM = a.material, replaced = [];   // lazy: it reads the whole project, and a text style needs no new id (a preset on 1000s of captions)
  const result = { type: a.type, name: assetFacts(a).name, toSegment: to.seg.id };

  if (a.type === 'text_style') {
    const parts = hasParts(findMat(dst, locate(dst, to.seg).seg.material_id)[1]);
    copyTextStyle(src, from.seg, dst, to.seg, fresh);
    return { ...result, newIds: [], replaced: [], note: `the text keeps its words and its own text effect; only the look was copied${parts ? '; its differently styled parts were replaced by one style' : ''}` };
  }
  if (a.main) {   // sticker, shape, sound: the target clip's main material becomes a copy; the old one goes when nothing else uses it
    const tree = copyMaterialTree(src, assetId, dst, mk), oldId = to.seg.material_id, was = dstMain[1];
    to.seg.material_id = tree.id;
    if (a.type === 'sound') {
      const fresh = findMat(dst, tree.id)[1], tr = to.seg.source_timerange, speed = typeof to.seg.speed === 'number' && to.seg.speed > 0 ? to.seg.speed : 1;
      if (tr && typeof fresh.duration === 'number' && fresh.duration > 0) {
        const dur = Math.min(tr.duration, fresh.duration);
        if (dur < tr.duration) result.trimmedToSec = sec3(Math.round(dur / speed));
        to.seg.source_timerange = { ...tr, start: 0, duration: dur };
        to.seg.target_timerange = { ...to.seg.target_timerange, duration: Math.round(dur / speed) };
        const len = to.seg.target_timerange.duration;
        keepDuckMark(to.seg.common_keyframes, () => { for (const g of objs(to.seg.common_keyframes)) if (Array.isArray(g.keyframe_list)) g.keyframe_list = g.keyframe_list.filter(p => !(typeof p.time_offset === 'number' && p.time_offset > len)); });
        to.seg.common_keyframes = objs(to.seg.common_keyframes).filter(g => !Array.isArray(g.keyframe_list) || g.keyframe_list.length);
        for (const x of clipExtras(dst, to.seg)) if (x.key === 'audio_fades') for (const f of ['fade_in_duration', 'fade_out_duration']) if (typeof x.material[f] === 'number') x.material[f] = Math.min(x.material[f], len);
      }
      for (const x of clipExtras(dst, to.seg)) if (x.key === 'beats') removeExtra(dst, to.seg, x.id);   // beat marks belong to the old audio
    }
    if (was) replaced.push({ id: oldId, name: assetFacts({ type: a.type, material: was }).name, deleted: deleteMaterialIfUnreferenced(dst, oldId).deleted });
    return { ...result, newIds: tree.made, replaced, ...(a.type === 'sticker' && { note: 'UNVERIFIED in CapCut: no real project with a sticker was available' }) };
  }

  // an extra (text effect, blend mode, effect): replace the clip's one of the same slot, or add
  if (a.key === 'audio_effects') {   // CC-103: only a clip with sound, one voice effect per clip, and no cloned or imitated voices
    const why = cloneReason(srcM);
    if (why) throw new Error(`the voice effect "${effectLabel(srcM)}" is refused: ${why}`);
    if (dstTrack !== 'audio' && (dstMain[0] !== 'videos' || dstMain[1].type === 'photo' || dstMain[1].has_audio === false)) throw new Error(`cannot put a voice effect on ${to.seg.id}: it has no sound`);
  }
  const slot = m => m.type === srcM.type && (srcM.type === 'video_effect' ? m.effect_id === srcM.effect_id : true);
  const uses = (Array.isArray(from.seg.extra_material_refs) ? from.seg.extra_material_refs : []).filter(x => x === assetId).length || 1;
  const list = refList(to.seg);
  let at = -1;
  for (const x of clipExtras(dst, to.seg, a.key)) if (slot(x.material)) {
    const i = list.indexOf(x.id), r = removeExtra(dst, to.seg, x.id);
    if (!r.removed) throw new Error(`the existing ${label} ${x.id} is used by something else and cannot be replaced`);
    replaced.push({ id: x.id, name: effectLabel(x.material), deleted: r.deleted });
    if (at < 0) at = i;
  }
  const tree = copyMaterialTree(src, assetId, dst, mk);
  const target = refList(to.seg);
  if (at < 0 && a.key === 'audio_effects') at = voiceRefAt(dst, target);
  target.splice(at < 0 || at > target.length ? target.length : at, 0, ...Array(uses).fill(tree.id));
  if (a.type === 'text_effect') {   // the text itself carries the effect too
    const sm = findMat(src, from.seg.material_id)[1], tm = ownText(dst, to, fresh), tc = parseJson(tm.content);
    if (!tc) throw new Error(`the text of ${to.seg.id} is not valid JSON; cannot apply a text effect`);
    const sst = objs(parseJson(sm?.content)?.styles).find(s => s.effectStyle), fill = sst && effectFill(sst);
    for (const st of objs(tc.styles)) {
      delete st.effectStyle;
      if (sst) st.effectStyle = clone(sst.effectStyle);
      if (fill) st.fill = clone(fill); else if (effectFill(st)) st.fill = { content: { solid: { color: hexToRgb(typeof tm.text_color === 'string' && tm.text_color ? tm.text_color : '#ffffff') } } };
    }
    tm.content = JSON.stringify(tc);
    if (sm && typeof sm.use_effect_default_color === 'boolean') tm.use_effect_default_color = sm.use_effect_default_color;
    result.textUpdated = true;
  }
  return { ...result, newIds: tree.made, replaced };
}
// ---- saved text styles (the data side is in textpresets.js) ----
// A preset is what it takes to give a text clip a look without the project it came from: { material (TEXT_STYLE_KEYS of the text
// material), style (the first style range, without its range and text effect), effect (null, or the text effect: its materials with
// local ids, how often the clip lists it, the effectStyle and texture fill of the style, use_effect_default_color), font }.
// Capture only reads. Apply works through copyAsset on a small made-up source project, so a preset is applied exactly like a
// copied text style plus a copied text effect, with fresh ids.
const FONT_KEYS = ['font_name', 'font_title', 'font_path', 'font_id', 'font_resource_id', 'font_url', 'font_category_name', 'font_source_platform', 'font_third_resource_id', 'font_category_id', 'fonts'];
export const PRESET_MATERIAL_KEYS = TEXT_STYLE_KEYS;
const notTemplate = (m, seg) => { if (Array.isArray(m.combo_info?.text_templates) && m.combo_info.text_templates.length) throw new Error(`segment ${seg.id} is a text template; its look belongs to the template`); };
export function capturePreset(content, segId) {
  const { seg } = locate(content, segId), { m, c } = textOf(content, seg);
  notTemplate(m, seg);
  const first = dominantStyle(objs(c.styles));   // highlighted parts are not the look of the text
  if (!first) throw new Error(`segment ${seg.id} has no text style to save`);
  const material = {};
  for (const k of TEXT_STYLE_KEYS) if (k in m) material[k] = clone(m[k]);
  const style = clone(first); delete style.range; delete style.effectStyle;
  const fill = effectFill(first);
  if (fill) style.fill = { content: { solid: { color: hexToRgb(typeof m.text_color === 'string' && m.text_color ? m.text_color : '#ffffff') } } };   // a texture belongs to the text effect
  let effect = null;
  const fx = clipExtras(content, seg, 'effects').find(x => x.material.type === 'text_effect');
  if (fx) {
    let n = 0; const scratch = { materials: {} }, tree = copyMaterialTree(content, fx.id, scratch, () => `fx-${++n}`);
    effect = { rootId: tree.id, uses: Math.min(2, Math.max(1, refList(seg).filter(x => x === fx.id).length)), materials: scratch.materials,
      effectStyle: first.effectStyle === undefined ? null : clone(first.effectStyle), fill: fill ? clone(fill) : null };
    if (typeof m.use_effect_default_color === 'boolean') effect.useDefaultColor = m.use_effect_default_color;
  }
  return { material, style, effect, font: { path: typeof m.font_path === 'string' ? m.font_path : '', resourceId: typeof m.font_resource_id === 'string' ? m.font_resource_id : '', name: baseName(m.font_path) || '' } };
}
// the font of a preset that this computer does not have (or null); a preset with no font path uses CapCut's default font
export function missingPresetFont(preset) { const p = preset.material.font_path; return typeof p === 'string' && p && !fs.existsSync(p) ? p : null; }
export function applyPreset(content, segId, preset, { ignoreMissingFont = false, fresh = false, mk } = {}) {
  const { seg } = locate(content, segId), [key, tm0] = findMat(content, seg.material_id);
  if (key !== 'texts' || !tm0) throw new Error(`segment ${seg.id} is not a text clip`);
  notTemplate(tm0, seg);
  const gone = missingPresetFont(preset);
  if (gone && !ignoreMissingFont) throw new Error(`the font of this style is not on this computer: ${gone}. Install it (or let CapCut download it again), or use ignoreMissingFont: true to apply everything but the font`);
  const material = clone(preset.material), style = clone(preset.style), fx = preset.effect, parts = hasParts(tm0);
  if (gone) {   // keep the target's own font
    for (const k of FONT_KEYS) delete material[k];
    const old = dominantStyle(objs(parseJson(tm0.content)?.styles));
    if (old?.font !== undefined) style.font = clone(old.font); else delete style.font;
  }
  const source = withEffect => {
    const st = clone(style);
    if (withEffect && fx) { if (fx.effectStyle) st.effectStyle = clone(fx.effectStyle); if (fx.fill) st.fill = clone(fx.fill); }
    const tx = { id: 'P-TEXT', type: 'text', ...clone(material), content: JSON.stringify({ text: '', styles: [{ range: [0, 0], ...st }] }) };
    if (withEffect && fx && typeof fx.useDefaultColor === 'boolean') tx.use_effect_default_color = fx.useDefaultColor;
    return { tracks: [{ type: 'text', segments: [{ id: 'P-SEG', material_id: 'P-TEXT', extra_material_refs: fx ? Array(fx.uses).fill(fx.rootId) : [] }] }], materials: { ...(fx ? clone(fx.materials) : {}), texts: [tx] } };
  };
  copyAsset(source(false), 'P-SEG', 'P-TEXT', content, seg, { fresh });
  if (fx) copyAsset(source(true), 'P-SEG', fx.rootId, content, seg, { fresh, mk });
  else {   // no text effect in the style: the clip loses its own
    for (const x of clipExtras(content, seg, 'effects')) if (x.material.type === 'text_effect') removeExtra(content, seg, x.id);
    const tm = ownText(content, locate(content, seg), fresh), tc = parseJson(tm.content);
    if (tc) {
      for (const st of objs(tc.styles)) { delete st.effectStyle; if (effectFill(st)) st.fill = { content: { solid: { color: hexToRgb(typeof tm.text_color === 'string' && tm.text_color ? tm.text_color : '#ffffff') } } }; }
      tm.content = JSON.stringify(tc);
    }
  }
  const tm = findMat(content, seg.material_id)[1];
  if (typeof tm.base_content === 'string' && tm.base_content !== '') tm.base_content = tm.content;
  return { fontSkipped: gone || undefined, ...(parts && { partStylesRemoved: true }) };
}

// does a text have parts that look different from each other?
const hasParts = m => new Set(objs(parseJson(m?.content)?.styles).map(({ range, ...r }) => JSON.stringify(r))).size > 1;

// Give a text clip the look of another (font, colour, outline, shadow, background, alignment ...); its own words and its
// own text effect stay. Several styles within the target's text are flattened to the source's first style.
function copyTextStyle(src, fromSeg, dst, toSeg, fresh) {
  const from = locate(src, fromSeg), to = locate(dst, toSeg);
  const sm = findMat(src, from.seg.material_id)[1], sc = parseJson(sm.content), sst = dominantStyle(objs(sc?.styles));
  if (!sst) throw new Error('the source text has no style to copy');
  const tm = ownText(dst, to, fresh), tc = parseJson(tm.content);
  if (!tc) throw new Error(`the text of ${to.seg.id} is not valid JSON; cannot restyle it`);
  const old = objs(tc.styles).find(s => s.effectStyle) || {};
  for (const k of TEXT_STYLE_KEYS) if (k in sm) tm[k] = clone(sm[k]);
  const st = clone(sst);
  delete st.effectStyle;
  if (effectFill(st)) st.fill = { content: { solid: { color: hexToRgb(typeof tm.text_color === 'string' && tm.text_color ? tm.text_color : '#ffffff') } } };   // a texture belongs to a text effect
  if (old.effectStyle) { st.effectStyle = clone(old.effectStyle); const f = effectFill(old); if (f) st.fill = f; }   // the target keeps its own text effect
  st.range = [0, typeof tc.text === 'string' ? Array.from(tc.text).length : 0];
  tc.styles = [st];
  tm.content = JSON.stringify(tc);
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
export function capcutRunning() {
  if (process.platform === 'darwin') {
    try { execFileSync('/usr/bin/pgrep', ['-x', 'CapCut']); return true; }
    catch (e) { return e.status !== 1; }   // 1 = no match; anything else is unknown, so assume running
  }
  if (process.platform !== 'win32') return false;
  try { return /CapCut\.exe/i.test(execFileSync('tasklist', ['/FI', 'IMAGENAME eq CapCut.exe', '/NH'], { encoding: 'utf8' })); }
  catch { return false; }
}

// ---- reading a clip in detail ----
// Used by read_timeline (detail "summary" or "full") and read_segment. Pure: reads parsed content, changes nothing.
// Times are seconds (3 decimals); keyframe times are relative to the start of the clip.
const sec3 = v => (typeof v === 'number' && isFinite(v) ? +(v / US).toFixed(3) : null);
const cut = (s, n) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}... (${s.length} characters)` : s);
const baseName = p => (typeof p === 'string' ? p.split(/[\\/]/).pop() : undefined);
const hex = c => (Array.isArray(c) && c.length >= 3 && c.every(n => typeof n === 'number') ? '#' + c.slice(0, 3).map(n => Math.max(0, Math.min(255, Math.round(n * 255))).toString(16).padStart(2, '0')).join('') : undefined);
const short = (s, n) => (typeof s === 'string' && s.length > n ? s.slice(0, n - 1) + '…' : s);   // names: cut with an ellipsis
const clamp01 = v => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0.5));
const objs = l => (Array.isArray(l) ? l.filter(isPlain) : []);   // list items that are objects; anything else is skipped
const prune = o => { for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]; return o; };
// up to `max` plain values (numbers, booleans, short strings) of a material, so unfamiliar settings stay visible
function scalars(m, skip = [], max = 8) {
  const out = {};
  for (const [k, v] of Object.entries(m || {})) {
    if (Object.keys(out).length >= max) break;
    if (['id', 'type', 'name', 'path', '__proto__', ...skip].includes(k)) continue;
    if (typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v !== '' && v.length <= 40)) out[k] = v;
  }
  return out;
}
const mediaName = m => m && (m.material_name || m.name || baseName(m.path) || m.type);
const TEXT_FIELDS = ['alignment', 'font_size', 'text_size', 'font_name', 'text_color', 'text_alpha', 'letter_spacing', 'line_spacing', 'line_max_width', 'bold_width', 'italic_degree', 'underline',
  'has_shadow', 'shadow_color', 'shadow_alpha', 'border_color', 'border_width', 'background_color', 'background_alpha', 'background_style', 'typesetting'];

function describeText(m, cap) {
  const out = { type: m.type };
  let c = null;
  try { c = JSON.parse(m.content); } catch {}
  if (c && typeof c === 'object') {
    out.text = cut(typeof c.text === 'string' ? c.text : '', cap);
    const chars = Array.from(typeof c.text === 'string' ? c.text : ''), parts = objs(c.styles).length > 1 && !rangeProblem(c.text || '', c.styles);
    out.styles = objs(c.styles).slice(0, 20).map(s => prune({
      part: parts ? cut(chars.slice(...s.range).join(''), 60) : undefined,
      range: Array.isArray(s.range) ? s.range : undefined, size: s.size, bold: s.bold || undefined, italic: s.italic || undefined, underline: s.underline || undefined,
      color: hex(s.fill?.content?.solid?.color), font: baseName(s.font?.path) || s.font?.id || undefined,
      stroke: objs(s.strokes).length ? prune({ color: hex(objs(s.strokes)[0].content?.solid?.color), width: objs(s.strokes)[0].width }) : undefined,
    }));
    if (objs(c.styles).length > 20) out.stylesTruncated = objs(c.styles).length;
  } else out.text = null, out.note = 'text content is missing or not JSON';
  const s = {};
  for (const k of TEXT_FIELDS) if (m[k] !== undefined && m[k] !== '' && m[k] !== null && typeof m[k] !== 'object') s[k] = m[k];
  const font = baseName(m.font_path); if (font) s.font = font;
  if (Object.keys(s).length) out.settings = s;
  return out;
}

// One extra as { kind, key, id, ... }. Kinds the code does not know get kind "unknown" with the materials key and type.
const BORING = new Set(['speeds', 'canvases', 'beats', 'sound_channel_mappings', 'vocal_separations', 'loudnesses', 'material_colors', 'placeholder_infos']);
const GENERIC = { hsl: 'hsl', audio_effects: 'audio_effect', beats: 'beats', sound_channel_mappings: 'sound_channel_mapping', vocal_separations: 'vocal_separation', loudnesses: 'loudness', material_colors: 'material_color', placeholder_infos: 'placeholder' };
// `cap` is the longest name kept (summary 60, full 200); longer names end in an ellipsis
const own = (o, k) => Object.hasOwn(o, k);
function describeExtra({ id, key, material: m }, cap = 200) {
  const base = prune({ id, key, type: m.type }), nm = short(m.name, cap);
  switch (key) {
    case 'speeds': {
      const cs = m.curve_speed, e = { kind: 'speed', ...base, speed: m.speed };
      if (m.mode !== undefined) e.mode = m.mode;
      if (cs !== undefined && cs !== null && cs !== false) e.curveSpeed = isPlain(cs) ? prune({ name: short(cs.name, cap), points: Array.isArray(cs.curve_speed_points) ? cs.curve_speed_points.length : Array.isArray(cs.speed_points) ? cs.speed_points.length : Array.isArray(cs.points) ? cs.points.length : undefined }) : cs;
      return e;
    }
    case 'hsl': if (isHslMaterial(m)) return { kind: 'hsl', ...base, band: hslName(m), ...hslValues(m) };
      return { kind: 'hsl', ...base, settings: scalars(m) };
    case 'canvases': return { kind: 'canvas', ...base, settings: scalars(m) };
    case 'material_animations': return { kind: 'animation', ...base, animations: objs(m.animations).slice(0, 10).map(a => prune({ type: short(a.type, cap), name: short(a.name, cap), startSec: typeof a.start === 'number' ? sec3(a.start) : undefined, durSec: sec3(a.duration) })) };
    case 'audio_fades': return { kind: 'audio_fade', ...base, fadeInSec: sec3(m.fade_in_duration) ?? 0, fadeOutSec: sec3(m.fade_out_duration) ?? 0 };
    case 'effects': if (isAdjustMaterial(m)) return { kind: 'adjust', ...base, name: byType(m.type).name, value: adjustValue(m) };
    if (m.type === 'text_effect' || m.type === 'text_shape') return { kind: m.type === 'text_effect' ? 'text_effect' : 'text_bubble', ...base, name: nm };
    // falls through
    case 'video_effects': return { kind: 'effect', ...base, name: nm, ...(m.value !== undefined && { value: m.value }),
      ...(objs(m.adjust_params).length && { params: objs(m.adjust_params).slice(0, 10).map(p => prune({ name: short(p.name, cap), value: p.value })) }) };
    case 'audio_effects': return { kind: 'voice_effect', ...base, name: nm, ...showParams(m.audio_adjust_params) };
    case 'filters': return { kind: 'filter', ...base, name: nm, strength: filterStrength(m) };
    case 'chromas': return { kind: 'chroma_key', ...base, name: nm, settings: scalars(m, [], 12) };
    case 'masks': case 'common_mask': return { kind: 'mask', ...base, name: nm, settings: { ...(m.resource_type && { resource_type: m.resource_type }), ...scalars(isPlain(m.config) ? m.config : {}, [], 8) } };
    default:
      if (own(GENERIC, key)) return { kind: GENERIC[key], ...base, ...(m.name && { name: nm }), settings: scalars(m) };
      return prune({ kind: 'unknown', key, id, type: m.type, name: typeof m.name === 'string' ? short(m.name, cap) : undefined });
  }
}
// { brightness: 20, hsl: { red: { hue, saturation, lightness } } } from the described extras of a clip; undefined when there are none
function adjustOf(extras) {
  const out = Object.fromEntries(extras.filter(e => e.kind === 'adjust').map(e => [e.name, e.value])), hsl = {};
  for (const e of extras) if (e.kind === 'hsl' && e.band) { let k = e.band; for (let i = 2; k in hsl; i++) k = `${e.band} ${i}`; hsl[k] = { hue: e.hue, saturation: e.saturation, lightness: e.lightness }; }
  if (Object.keys(hsl).length) out.hsl = hsl;
  return Object.keys(out).length ? out : undefined;
}
// short one-line form for the summary; undefined = not interesting enough for a short read
function briefExtra(e, x) {
  const k = x.key;
  if (k === 'material_animations' && !e.animations.length) return undefined;
  if (k === 'speeds') return e.curveSpeed !== undefined || e.mode ? `speed: ${e.curveSpeed !== undefined ? 'curve' : 'mode ' + e.mode}, ${e.speed}x` : undefined;
  if (BORING.has(k)) return undefined;
  switch (e.kind) {
    case 'animation': return `animation: ${e.animations.map(a => `${a.type || '?'} ${a.name || ''}`.trim()).join(', ')}`;
    case 'audio_fade': return `audio_fade: in ${e.fadeInSec}s, out ${e.fadeOutSec}s`;
    case 'effect': return `effect: ${e.name || e.type || '?'}`;
    case 'adjust': return `adjust: ${e.name} ${e.value}`;
    case 'hsl': return e.band ? `hsl: ${e.band} ${e.hue}/${e.saturation}/${e.lightness}` : 'hsl';
    case 'voice_effect': return `voice_effect: ${e.name || '?'}${e.strength !== null && e.strength !== undefined ? ' ' + e.strength : ''}`;
    case 'filter': return `filter: ${e.name || '?'}${e.strength !== null && e.strength !== undefined ? ' ' + e.strength : ''}`;
    case 'mask': return `mask: ${e.name || e.type || '?'}`;
    case 'unknown': return `unknown: ${short(k, 60)}/${short(typeof e.type === 'string' ? e.type : '?', 60)}`;
    default: return `${e.kind}${e.name ? ': ' + e.name : ''}`;
  }
}

// every keyframe of a clip, grouped by property: [{ property, points: [{ atSec, value, curve? }] }]
function describeKeyframes(seg) {
  return objs(seg.common_keyframes).map(g => {
    const pts = objs(g.keyframe_list).map(p => prune({
      atSec: sec3(p.time_offset), value: Array.isArray(p.values) && p.values.length === 1 ? p.values[0] : p.values, curve: p.curveType || undefined,
    })).sort((a, b) => (a.atSec ?? 0) - (b.atSec ?? 0));
    const out = { property: String(g.property_type ?? 'unknown').replace(/^KFType/, ''), points: pts.slice(0, 100) };
    if (pts.length > 100) out.pointsTotal = pts.length;
    return out;
  });
}

const describeSticker = m => prune({ name: short(m.name, 80), resourceId: m.resource_id || m.sticker_id });

// What a clip is, in one object. mode "summary" is short (the old fields plus a few that matter only when set);
// "full" lists everything for one clip. `loc` is { ti, seg } from locate().
function describeClip(content, { ti, seg }, mode) {
  const full = mode === 'full', tr = content.tracks[ti];
  const [matKey, m] = findMat(content, seg.material_id);
  const tr0 = seg.target_timerange || { start: 0, duration: 0 }, src = seg.source_timerange;
  let extras = [], dangling = [], extrasError;
  try { extras = clipExtras(content, seg); dangling = danglingExtraRefs(content, seg); } catch { extrasError = 'extra_material_refs is not a list'; }   // a damaged list must not stop a read
  extras = extras.map(x => ({ x, e: describeExtra(x, full ? 200 : 60) }));
  const spd = extras.find(o => o.x.key === 'speeds');
  const speed = typeof seg.speed === 'number' ? seg.speed : (typeof spd?.x.material.speed === 'number' ? spd.x.material.speed : 1);
  const isText = matKey === 'texts' || m?.type === 'text';
  const hasPitch = tr.type === 'audio' ? matKey === 'audios' : tr.type === 'video' && matKey === 'videos' && m?.type !== 'photo';   // CC-050
  const kfs = describeKeyframes(seg);
  const o = {
    id: seg.id, material: m ? mediaName(m) : null,
    atSec: sec3(tr0.start), durSec: sec3(tr0.duration), srcStartSec: sec3(src?.start || 0), renderIndex: seg.render_index, trackRenderIndex: seg.track_render_index,
  };
  if (typeof seg.group_id === 'string' && seg.group_id) o.groupId = seg.group_id;
  if (!full) {
    if (isText && m) o.text = describeText(m, 60).text;
    if (speed !== 1) o.speed = speed;
    if (hasPitch && seg.is_tone_modify === true) o.keepPitch = false;
    if (typeof seg.volume === 'number' && seg.volume !== 1) o.volume = seg.volume;
    if (seg.visible === false) o.visible = false;
    if (seg.reverse === true) o.reverse = true;
    if (extrasError) o.extrasError = extrasError;
    if (tr.type === 'effect' && matKey === 'video_effects') o.effect = { name: m.name, settings: showSettings(m.adjust_params) };
    if (tr.type === 'filter' && matKey === 'filters') o.filter = { name: m.name, strength: filterStrength(m) };
    if (tr.type === 'adjust') o.adjustmentLayer = true;
    if (matKey === 'stickers') o.sticker = describeSticker(m);
    if (matKey === 'shapes') o.shape = describeShape(m);
    if (kfs.length) o.keyframes = kfs.reduce((n, g) => n + (g.pointsTotal || g.points.length), 0);
    const adj = adjustOf(extras.map(o2 => o2.e)); if (adj) o.adjust = adj;
    const brief = extras.map(({ x, e }) => briefExtra(e, x)).filter(Boolean);
    if (brief.length) o.extras = brief;
    if (dangling.length) o.missingExtras = dangling;
    return o;
  }
  o.track = { index: ti, type: tr.type, name: tr.name };
  o.endSec = sec3(tr0.start + tr0.duration);
  if (src) o.srcDurSec = sec3(src.duration);
  o.material = m ? prune({ key: matKey, id: m.id, type: m.type, name: mediaName(m), path: m.path, width: m.width, height: m.height, durSec: sec3(m.duration) }) : null;
  o.materialMissing = m ? undefined : seg.material_id;
  o.speed = speed;
  if (hasPitch) o.keepPitch = seg.is_tone_modify !== true;
  o.volume = typeof seg.volume === 'number' ? seg.volume : null;
  o.visible = seg.visible !== false;
  if (seg.reverse === true) o.reverse = true;
  if (extrasError) o.extrasError = extrasError;
  const c = seg.clip;
  o.clip = c && typeof c === 'object' ? { posX: c.transform?.x, posY: c.transform?.y, scaleX: c.scale?.x, scaleY: c.scale?.y, rotation: c.rotation, opacity: c.alpha, flipH: !!c.flip?.horizontal, flipV: !!c.flip?.vertical } : null;
  if (isText && m) o.text = describeText(m, 500);
  if (m && isPlain(m.crop) && matKey === 'videos') {   // the crop lives in the media material (shared by clips of the same material)
    const k = m.crop, num = ['upper_left_x', 'upper_left_y', 'upper_right_x', 'upper_right_y', 'lower_left_x', 'lower_left_y', 'lower_right_x', 'lower_right_y'].every(n => typeof k[n] === 'number');
    const rect = num && k.upper_left_x === k.lower_left_x && k.upper_right_x === k.lower_right_x && k.upper_left_y === k.upper_right_y && k.lower_left_y === k.lower_right_y;
    o.crop = rect ? { left: k.upper_left_x, right: 1 - k.upper_right_x, top: k.upper_left_y, bottom: 1 - k.lower_left_y, ...(m.crop_ratio !== undefined && { ratio: m.crop_ratio }) } : { corners: k };
  }
  if (tr.type === 'effect' && matKey === 'video_effects') o.effect = { name: m.name, settings: showSettings(m.adjust_params) };
  if (tr.type === 'filter' && matKey === 'filters') o.filter = { name: m.name, strength: filterStrength(m) };
  if (tr.type === 'adjust') o.adjustmentLayer = true;
  if (matKey === 'stickers') o.sticker = describeSticker(m);
  if (matKey === 'shapes') o.shape = describeShape(m);
  { const adj = adjustOf(extras.map(o2 => o2.e)); if (adj) o.adjust = adj; }
  o.keyframes = kfs;
  o.extras = extras.map(({ e }) => e);
  if (dangling.length) o.missingExtras = dangling;
  return prune(o);
}

// ---- editing text ----
// A text clip's words live in its text material's `content`, a JSON string { text, styles: [{ range: [start, end], ... }] }.
// Format notes (from real projects): the ranges count CODE POINTS, not UTF-16 units (an emoji is one, a ZWJ family is
// several), end is exclusive, and the styles tile the text. A line break is one "\n". `base_content`, `recognize_text` and
// `translate_original_text` are empty in the projects seen; `words` / `current_words` ({ start_time, end_time, text } lists)
// are empty except possibly for karaoke-style captions.
// Rule for re-mapping the ranges when a stretch [p, oldEnd) of the old text becomes `newMid` code points (what the old and
// new text share at the start and end is left out first, so "cat" -> "cats" is an insertion at the end):
//  - a range boundary at or before p stays, one at or after oldEnd moves by the change in length,
//  - a boundary strictly inside the replaced stretch moves proportionally (rounded) within the new stretch,
//  - so the style that covered the start of the replaced text keeps covering it, text inserted at a boundary takes the style
//    of the text before it (at the very start: the first style), and a style whose range becomes empty is dropped,
//  - afterwards the first range starts at 0, the last ends at the new length and no gaps are left.
// Everything else in a style (font, colour, size ...) is left as it is.
export const MAX_EDIT_TEXT = 20000;   // characters (UTF-16 units) of text, find or replacement
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function checkTextArg(v, what, { allowEmpty = false } = {}) {
  if (typeof v !== 'string') throw new Error(`${what} must be a string`);
  if (!allowEmpty && v === '') throw new Error(`${what} cannot be empty`);
  if (v.length > MAX_EDIT_TEXT) throw new Error(`${what} is too long (${v.length} characters; the limit is ${MAX_EDIT_TEXT})`);
  if (LONE_SURROGATE.test(v)) throw new Error(`${what} contains half of an emoji (a lone surrogate); send whole characters`);
  if (v.includes('\0')) throw new Error(`${what} contains a NUL character`);
  return v;
}
// the text material of a text clip and its parsed content, or throws; nothing is changed
function textOf(content, seg) {
  const [key, m] = findMat(content, seg.material_id);
  if (key !== 'texts' || !m) throw new Error(`segment ${seg.id} is not a text clip`);
  let c; try { c = JSON.parse(m.content); } catch { c = null; }
  if (!isPlain(c) || typeof c.text !== 'string') throw new Error(`segment ${seg.id}: the text content is not JSON with a text field, so it was left alone`);
  if (c.styles !== undefined && (!Array.isArray(c.styles) || c.styles.some(st => !isPlain(st)))) throw new Error(`segment ${seg.id}: the text styles are not a list of objects, so the text was left alone`);
  for (const st of c.styles || []) {
    const r = st.range;
    if (!Array.isArray(r) || r.length !== 2 || !Number.isInteger(r[0]) || !Number.isInteger(r[1]) || r[0] < 0 || r[1] < r[0]) throw new Error(`segment ${seg.id}: a style range is not [start, end] with whole numbers, so the text was left alone`);
  }
  return { m, c };
}
// move range boundaries for one change; ranges are changed in place
function mapRanges(styles, p, oldEnd, newMid) {
  const delta = newMid - (oldEnd - p), oldMid = oldEnd - p;
  const f = x => (x >= oldEnd ? x + delta : x <= p ? x : p + Math.round((x - p) * newMid / oldMid));
  for (const st of styles) st.range = [f(st.range[0]), f(st.range[1])];
}
function fixRanges(styles, newLen) {
  const keep = styles.filter(st => st.range[1] > st.range[0]);
  if (!keep.length && styles.length) { keep.push(styles[0]); keep[0].range = [0, newLen]; return keep; }
  if (!keep.length) return keep;
  keep[0].range = [0, keep[0].range[1]];
  const asc = keep.every((st, i) => !i || st.range[0] >= keep[i - 1].range[0]);
  if (asc) for (let i = 1; i < keep.length; i++) if (keep[i].range[0] > keep[i - 1].range[1]) keep[i - 1].range = [keep[i - 1].range[0], keep[i].range[0]];
  const last = keep.reduce((a, b) => (b.range[1] >= a.range[1] ? b : a));
  last.range = [last.range[0], newLen];
  return keep;
}
// the change from `a` to `b` (arrays of code points) as { p, oldEnd, newMid } with the shared start and end taken out
function trimmed(a, b, at = 0) {
  let pre = 0; while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0; while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  return { p: at + pre, oldEnd: at + a.length - suf, newMid: b.length - pre - suf };
}
// Rewrite one text: `splices` are [{ start, end, with }] in code points of the old text, not overlapping. Returns the new
// { text, length, styles } (the old content is not touched); a range past the end of the old text is cut back to it first.
function respliced(c, splices) {
  const old = Array.from(c.text), styles = clone(c.styles || []);
  for (const st of styles) st.range = [Math.min(st.range[0], old.length), Math.min(st.range[1], old.length)];
  let out = old.slice();
  for (const sp of [...splices].sort((x, y) => y.start - x.start)) {   // right to left: the positions of the ones still to do stay valid
    const w = Array.from(sp.with), t = trimmed(old.slice(sp.start, sp.end), w, sp.start);
    mapRanges(styles, t.p, t.oldEnd, t.newMid);
    out = [...out.slice(0, sp.start), ...w, ...out.slice(sp.end)];
  }
  let next = c.styles ? fixRanges(styles, out.length) : undefined;
  if (next?.length > 1) {   // an edit must not leave a range edge inside a visible character: move it to that character's end
    const edges = graphemeEdges(out.join(''));
    const snap = x => { while (x < out.length && !edges.has(x)) x++; return x; };
    for (const st of next) st.range = [snap(st.range[0]), snap(st.range[1])];
    next = fixRanges(next, out.length);
  }
  return { text: out.join(''), length: out.length, styles: next };
}
// The other places a material keeps its words, kept in step: fields that held the old text get the new one, and word
// timings (which belong to the old words) are cleared. Returns what it did.
function syncTextFields(m, oldText, newText) {
  const out = { mirrored: [], wordTimingsCleared: false };
  for (const k of ['recognize_text', 'translate_original_text']) if (typeof m[k] === 'string' && m[k] !== '' && m[k] === oldText) { m[k] = newText; out.mirrored.push(k); }
  for (const k of ['words', 'current_words']) {
    const w = m[k];
    if (isPlain(w) && Array.isArray(w.text) && w.text.length) { for (const f of ['start_time', 'end_time', 'text']) if (Array.isArray(w[f])) w[f] = []; out.wordTimingsCleared = true; }
  }
  return out;
}
// Find `find` in a text: [{ start, end }] in code points, left to right, not overlapping. A match that begins or ends inside
// one visible character (a combining mark, an emoji sequence, "\r\n") is not a match; those are counted in `partial`.
function findMatches(text, find, caseSensitive) {
  const re = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), caseSensitive ? 'gu' : 'giu');
  const hits = [...text.matchAll(re)];
  if (!hits.length) return { matches: [], partial: 0 };
  let edges = null;
  if (/[^\x00-\x7f]|\r/.test(text) && typeof Intl?.Segmenter === 'function') { edges = new Set([text.length]); for (const g of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)) edges.add(g.index); }
  const matches = []; let partial = 0, at = 0, cp = 0;   // `at`: UTF-16 offset reached, `cp`: code points before it
  for (const h of hits) {
    if (edges && !(edges.has(h.index) && edges.has(h.index + h[0].length))) { partial++; continue; }
    cp += Array.from(text.slice(at, h.index)).length; at = h.index;
    const n = Array.from(h[0]).length;
    matches.push({ start: cp, end: cp + n, found: h[0] }); cp += n; at = h.index + h[0].length;
  }
  return { matches, partial };
}

// ---- styling part of a text ----
// Ranges are code points (see "editing text"). Why a list of styles cannot be split safely, or null when it can.
function rangeProblem(text, styles) {
  const len = Array.from(text).length;
  if (!Array.isArray(styles) || !styles.length || !styles.every(s => isPlain(s) && Array.isArray(s.range) && s.range.length === 2 && s.range.every(Number.isInteger))) return 'its style ranges are missing or are not [start, end] with whole numbers';
  const sorted = [...styles].sort((a, b) => a.range[0] - b.range[0] || a.range[1] - b.range[1]);
  let at = 0;
  const tiles = sorted.every(s => { if (s.range[0] !== at || s.range[1] < at) return false; at = s.range[1]; return true; });
  if (!tiles || at !== len) return `its style ranges do not cover the text exactly once (0 to ${len})${text.length !== len && sorted.at(-1).range[1] === text.length ? '; they look counted in UTF-16 units (an emoji as 2), which this tool does not write' : ''}`;
  const edges = graphemeEdges(text);
  if (sorted.some(s => !edges.has(s.range[0]))) return 'a style range starts inside a visible character such as an emoji';
  return null;
}
// Split `styles` (tiling the text) at the edges of `spans` ([start, end], ascending, not overlapping) and run `apply` on
// copies of the pieces inside them. A piece inside a span that ends up identical to a neighbour is joined with it.
function splitStyles(styles, spans, apply) {
  const pieces = [];
  for (const st of [...styles].sort((a, b) => a.range[0] - b.range[0])) {
    const [a, b] = st.range;
    const cuts = [...new Set([a, b, ...spans.flat().filter(x => x > a && x < b)])].sort((x, y) => x - y);
    for (let i = 0; i + 1 < cuts.length; i++) {
      const st2 = { ...clone(st), range: [cuts[i], cuts[i + 1]] };
      pieces.push({ st: st2, inside: spans.some(([s, e]) => s <= cuts[i] && e >= cuts[i + 1]) });
    }
  }
  apply(pieces.filter(p => p.inside).map(p => p.st));
  const out = [];
  for (const p of pieces) {
    const last = out.at(-1), rest = ({ range, ...r }) => r;
    if (last && (p.inside || last.inside) && looseEqual(rest(last.st), rest(p.st))) { last.st.range = [last.st.range[0], p.st.range[1]]; last.inside ||= p.inside; }
    else out.push({ ...p });
  }
  return out.map(p => p.st);
}

// equal for the purpose of "did this style change anything": numbers within 1e-6 (CapCut keeps some as float32), colours
// ([r,g,b] under a `color` key, or "#rrggbb" in any case) by their 8-bit value, everything else exactly
function looseEqual(a, b, key) {
  if (typeof a === 'number' && typeof b === 'number') return Math.abs(a - b) <= 1e-6;
  if (typeof a === 'string' && typeof b === 'string') return a === b || /^#[0-9a-f]{6}$/i.test(a) && a.toLowerCase() === b.toLowerCase();
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    if (key === 'color' && a.length === 3 && a.concat(b).every(x => typeof x === 'number')) return a.every((x, i) => Math.round(x * 255) === Math.round(b[i] * 255));
    return a.every((x, i) => looseEqual(x, b[i], key));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every(k => Object.hasOwn(b, k) && looseEqual(a[k], b[k], k));
  }
  return a === b;
}

// ---- keyframes ----
// Format (from real projects, structure only): a clip's `common_keyframes` is a list of groups, one per animated
// property: { id, material_id: '', property_type: 'KFTypeXxx', keyframe_list: [point] }, and a point is
// { id, curveType: 'Line', time_offset, left_control: {x:0,y:0}, right_control: {x:0,y:0}, values: [v], string_value: '', graphID: '' }.
// `time_offset` is microseconds from the start of the clip on the timeline; `values` holds one number in the same unit
// as the clip's static setting (clip.transform.x/y, clip.scale.x). Evidence A (real examples): KFTypePositionX,
// KFTypePositionY, KFTypeScaleX. A clip's uniform scale is stored as KFTypeScaleX alone (scale.x == scale.y, no ScaleY
// group). `keyframe_refs` stays [] and no other material is involved. Evidence B (written from the documented
// structure, never seen in a real project): rotation, alpha, volume. Brightness, contrast and saturation are refused (no storage evidence).
const KF_PROPS = {
  positionX: { type: 'KFTypePositionX', min: -10, max: 10, ev: 'A', on: 'visual', unit: 'same unit as posX in capcut_set_props; 0 is the centre' },
  positionY: { type: 'KFTypePositionY', min: -10, max: 10, ev: 'A', on: 'visual', unit: 'same unit as posY in capcut_set_props; 0 is the centre' },
  scale: { type: 'KFTypeScaleX', also: ['KFTypeScaleY'], min: 0.01, max: 10, ev: 'A', on: 'visual', unit: 'uniform scale, 1 = normal size' },
  rotation: { type: 'KFTypeRotation', min: -3600, max: 3600, ev: 'B', on: 'visual', unit: 'degrees' },
  opacity: { type: 'KFTypeAlpha', min: 0, max: 1, ev: 'B', on: 'visual', unit: '0 to 1' },
  volume: { type: 'KFTypeVolume', min: 0, max: 10, ev: 'B', on: 'sound', unit: '1 = normal volume' },
};
export const KEYFRAME_PROPERTIES = Object.keys(KF_PROPS);
export const VOLUME_MIN_DB = -60, VOLUME_MAX_DB = 20, LOUDNESS_TARGET = -14;
const dbToGain = db => +(10 ** (db / 20)).toFixed(6);
const gainToDb = g => (g > 0 ? +(20 * Math.log10(g)).toFixed(2) : null);
const VOLUME_UNVERIFIED = 'UNVERIFIED in CapCut: volume is stored as a linear factor (real projects top out at 10 = +20 dB), but the dB CapCut shows and the loudness of its export have not been compared';
export const MAX_KEYFRAMES = 100;
const kfName = p => {
  if (typeof p !== 'string' || !Object.hasOwn(KF_PROPS, p)) {
    if (['brightness', 'contrast', 'saturation'].includes(p)) throw new Error(`${p} keyframes are not supported: no real example shows how CapCut stores them; needs a sample (CC-007)`);
    const hint = p === 'scaleX' || p === 'scaleY' ? ' (separate X and Y scale keyframes have no real example; use "scale")' : '';
    throw new Error(`unknown keyframe property ${JSON.stringify(p)}${hint}; use one of ${KEYFRAME_PROPERTIES.join(', ')}`);
  }
  return KF_PROPS[p];
};
const kfPoint = (timeOffset, v, curve = 'Line') => ({ id: uid(), curveType: curve, time_offset: timeOffset, left_control: { x: 0, y: 0 }, right_control: { x: 0, y: 0 }, values: [v], string_value: '', graphID: '' });
const goodPt = p => isPlain(p) && typeof p.time_offset === 'number' && Number.isFinite(p.time_offset);
// value of the curve `pts` (sorted, goodPt) at time t: straight lines between points, held flat before the first and after the last
function kfValueAt(pts, t) {
  const num = a => Array.isArray(a) && a.length > 0 && a.every(x => typeof x === 'number' && Number.isFinite(x));
  const before = [...pts].reverse().find(p => p.time_offset <= t), after = pts.find(p => p.time_offset >= t);
  const src = before || after;
  if (!num(src.values)) return null;
  if (!before || !after || before === after || before.time_offset === after.time_offset || !num(before.values) || !num(after.values) || before.values.length !== after.values.length) return { values: [...src.values], curve: src.curveType };
  const f = (t - before.time_offset) / (after.time_offset - before.time_offset);
  return { values: before.values.map((v, i) => v + (after.values[i] - v) * f), curve: before.curveType };
}
// Keep only the part of every keyframe group inside [from, to] (clip time, microseconds) and re-base it to `from`.
// Where points were cut off on a side, a boundary point with the interpolated value is added there, so the clip
// moves exactly as before. A group left with one point puts it at 0 (it was flat). Groups without points are left alone.
function cutKeyframes(seg, from, to) { keepDuckMark(seg.common_keyframes, () => cutKeyframesRaw(seg, from, to)); }
function cutKeyframesRaw(seg, from, to) {
  if (!Array.isArray(seg.common_keyframes)) return;
  for (const g of seg.common_keyframes) {
    if (!isPlain(g) || !Array.isArray(g.keyframe_list) || !g.keyframe_list.length) continue;
    const pts = g.keyframe_list.filter(goodPt).sort((a, b) => a.time_offset - b.time_offset);
    if (!pts.length) { g.keyframe_list = []; continue; }
    let out = pts.filter(p => p.time_offset >= from && p.time_offset <= to);
    const edge = (t, side) => {
      if (out.some(p => p.time_offset === t)) return;
      if (!(side < 0 ? pts.some(p => p.time_offset < t) : pts.some(p => p.time_offset > t))) return;
      const v = kfValueAt(pts, t);
      if (v) { const b = kfPoint(t, 0, v.curve || 'Line'); b.values = v.values; out.push(b); }
    };
    edge(from, -1); edge(to, 1);
    out.sort((a, b) => a.time_offset - b.time_offset);
    out = out.map(p => ({ ...p, time_offset: p.time_offset - from }));
    if (out.length === 1) out[0].time_offset = 0;
    g.keyframe_list = out;
  }
}
// a copied clip must not share keyframe ids with the original
function freshKeyframeIds(seg) { keepDuckMark(seg.common_keyframes, () => freshKeyframeIdsRaw(seg)); }
function freshKeyframeIdsRaw(seg) {
  for (const g of seg.common_keyframes || []) if (isPlain(g)) { g.id = uid(); for (const p of g.keyframe_list || []) if (isPlain(p)) p.id = uid(); }
}
// the clip got longer or shorter by `ratio` (a speed change): keyframes keep their place relative to the picture
function scaleKeyframes(seg, ratio, newDur) { keepDuckMark(seg.common_keyframes, () => scaleKeyframesRaw(seg, ratio, newDur)); }
function scaleKeyframesRaw(seg, ratio, newDur) {
  if (!Array.isArray(seg.common_keyframes) || ratio === 1) return;
  for (const g of seg.common_keyframes) {
    if (!isPlain(g) || !Array.isArray(g.keyframe_list)) continue;
    const seen = new Set();
    g.keyframe_list = g.keyframe_list.filter(p => {
      if (!goodPt(p)) return true;
      p.time_offset = Math.min(Math.round(p.time_offset * ratio), newDur);
      if (seen.has(p.time_offset)) return false;   // two points that now share a moment: the first one wins
      seen.add(p.time_offset); return true;
    });
  }
}
// canvas presets for set_canvas: ratio -> [width, height]. Only "9:16" and "original" have been seen in real projects (CC-030).
export const CANVAS_PRESETS = { 'original': null, '16:9': [1920, 1080], '9:16': [1080, 1920], '4:3': [1440, 1080], '3:4': [1080, 1440], '1:1': [1080, 1080], '2:1': [2160, 1080], '2.35:1': [2538, 1080], '1.85:1': [1998, 1080] };
export const CANVAS_FPS = [24, 25, 30, 50, 60], CANVAS_MIN = 64, CANVAS_MAX = 8192;
function presetFor(w, h) { for (const [r, d] of Object.entries(CANVAS_PRESETS)) if (d && d[0] === w && d[1] === h) return r; return null; }

// canvas backgrounds (CC-042), see setBackground
const BG_TYPES = ['none', 'color', 'blur', 'image'], BG_BLUR_LEVELS = [0.0625, 0.375, 0.75, 1], BG_AFTER = new Set(['material_animations', 'sound_channel_mappings', 'vocal_separations', 'loudnesses', 'material_colors']);
const BG_NAME = m => ({ none: 'none', canvas_color: m.color ? 'color' : 'none', canvas_blur: 'blur', canvas_image: 'image' }[m.type] || m.type) + (m.type === 'canvas_color' && m.color ? ` ${m.color}` : m.type === 'canvas_blur' ? ` ${m.blur}` : '');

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
    this.metaRaw = this.meta ? fs.readFileSync(this.metaPath, 'utf8') : null;
    this.cover = null;        // a staged project cover { bytes, source, base }, written when the project is saved; replaced as a whole, never edited in place
    this.staged = [];         // image files to copy into the project when it is saved (set_background): [{ dest, bytes, name }]; replaced as a whole, never edited in place
    this.metaSwaps = [];      // [oldPath, newPath] pairs for the media list in draft_meta_info.json, written when the main timeline is saved
    this._tpl = null;
    this.history = [];        // undo steps, oldest first: { label, snap } where snap is the content (JSON text) before that edit
    this.stepCount = 0;       // steps ever recorded; unlike history.length it still grows once the oldest steps are dropped
    this.historyLost = 0;     // steps dropped because of the bounds below
  }
  // ---------- undo ----------
  // Every editing tool runs through edit(): the content is saved as JSON text before the change. Bounds: at most
  // UNDO_MAX_STEPS steps and UNDO_MAX_CHARS characters of snapshots in total; the oldest go first, but the latest step is always kept.
  // A failed edit is rolled back and leaves no step; an edit that changes nothing leaves no step either.
  edit(label, fn) {
    const snap = JSON.stringify(this.content), swaps = JSON.stringify(this.metaSwaps), cover = this.cover, staged = this.staged;
    let r;
    try { r = fn(); } catch (e) { this.content = JSON.parse(snap); this.metaSwaps = JSON.parse(swaps); this.cover = cover; this.staged = staged; throw e; }
    if (JSON.stringify(this.content) !== snap || JSON.stringify(this.metaSwaps) !== swaps || this.cover !== cover || this.staged !== staged) {
      this.history.push({ label, snap, swaps, cover, staged }); this.stepCount++;
      let total = this.history.reduce((n, h) => n + h.snap.length, 0);
      while (this.history.length > 1 && (this.history.length > UNDO_MAX_STEPS || total > UNDO_MAX_CHARS)) { total -= this.history.shift().snap.length; this.historyLost++; }
    }
    return r;
  }
  // put the content back as it was before the latest edit
  undo() {
    const h = this.history.pop();
    if (!h) return { undone: false, message: this.historyLost ? 'nothing more to undo (older steps were dropped to save memory)' : 'nothing to undo: no unsaved edits in this session' };
    this.content = JSON.parse(h.snap);
    this.metaSwaps = JSON.parse(h.swaps ?? '[]');
    this.cover = h.cover ?? null;
    this.staged = h.staged ?? [];
    return { undone: true, undid: h.label, stepsLeft: this.history.length, ...(this.historyLost && { olderStepsDropped: this.historyLost }), unsavedEdits: this.hasUnsavedEdits() };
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

  // ---------- compound clips (CC-026) ----------
  // A compound clip holds a whole inner timeline (materials.drafts[].draft). scope() returns the session as seen from inside one:
  // every edit method works on the inner draft, while undo, save and the unsaved-edits check stay those of this session,
  // so an inner edit is one undo step and is saved with the timeline.
  scope(ref) {
    if (this._scoped) throw new Error('compound clips inside compound clips are not supported');
    const root = this, id = compound.resolveRecord(root.content, ref).id, local = { _tpl: null };
    const rec = () => { const r = compound.compoundRecords(root.content).find(x => x.id === id); if (!r) throw new Error(`compound clip ${id} is gone (undo or an edit removed it)`); return r; };
    const nested = () => { throw new Error('compound clips inside compound clips are not supported: use read_compound, create_compound and break_compound on the timeline itself'); };
    return new Proxy(root, {
      get(t, k) {
        if (k === 'content') return rec().draft;
        if (k === '_scoped') return id;
        if (k in local) return local[k];
        if (k === 'edit' || k === 'undo' || k === 'save' || k === 'hasUnsavedEdits') return t[k].bind(t);
        if (k === 'readCompound' || k === 'createCompound' || k === 'breakCompound') return nested;
        return t[k];
      },
      set(t, k, v) { if (k === 'content') rec().draft = v; else if (k in local) local[k] = v; else t[k] = v; return true; },
    });
  }
  _compoundHelpers() { return { materialDefs, scanRefs, walkStrings, idMaker, locate, refList, findMat }; }
  readCompound(ref) {
    if (this._scoped) throw new Error('compound clips inside compound clips are not supported');
    if (ref === undefined || ref === null || ref === '') return { name: this.name, compounds: compound.describeCompounds(this.content) };
    const r = compound.resolveRecord(this.content, ref), info = compound.describeCompounds(this.content).find(x => x.compoundId === r.id);
    return { name: this.name, compound: info, inner: this.scope(r.id).timeline() };
  }
  createCompound(segmentIds, { name } = {}) {
    if (this._scoped) throw new Error('compound clips inside compound clips are not supported');
    return compound.createCompound(this.content, segmentIds, this._compoundHelpers(), { name });
  }
  breakCompound(segmentId) {
    if (this._scoped) throw new Error('compound clips inside compound clips are not supported');
    return compound.breakCompound(this.content, segmentId, this._compoundHelpers());
  }

  // ---------- read ----------
  // true when the session holds changes that are not on disk yet
  hasUnsavedEdits() { return this.metaSwaps.length > 0 || this.cover !== null || JSON.stringify(this.content) !== JSON.stringify(JSON.parse(this.raw)); }
  // detail: "summary" (short, the default) or "full" (everything describeClip knows about every clip)
  timeline({ detail = 'summary' } = {}) {
    if (detail !== 'summary' && detail !== 'full') throw new Error(`detail must be "summary" or "full", not ${JSON.stringify(detail)}`);
    const c = this.content;
    return {
      name: this.name, ...(this.tl.explicit && { timeline: { id: this.tl.id ?? c.id, name: this.tl.name ?? (c.name || this.name), main: this.tl.main } }), durationSec: +(c.duration / US).toFixed(3), fps: c.fps,
      canvas: c.canvas_config && { w: c.canvas_config.width, h: c.canvas_config.height, ratio: c.canvas_config.ratio },
      locked: fs.existsSync(path.join(this.dir, '.locked')), capcutRunning: capcutRunning(),
      tracks: (c.tracks || []).flatMap((tr, ti) => !isPlain(tr) ? [] : [{
        index: ti, type: tr.type, name: tr.name, segments: (Array.isArray(tr.segments) ? tr.segments : []).filter(isPlain).map(seg => describeClip(c, { ti, seg }, detail)),
      }]),
      ...this._groupList(),
    };
  }
  // everything about one clip
  segment(segId) { const { ti, seg } = locate(this.content, segId); return describeClip(this.content, { ti, seg }, 'full'); }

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

  // ---------- track controls (CC-023) ----------
  // What real CapCut projects show (38 files, about 35 distinct timelines, about 620 tracks; mirrored copies counted twice, so counts are approximate):
  //  - name: a track has `name` and `is_default_name`. 616 tracks are unnamed (name "" and is_default_name true), 10 carry a
  //    name (non-empty, is_default_name false); those 10 are audio, text and video tracks, never the first (main) track.
  //  - the first track (index 0) is a video track with flag 0 in every surveyed timeline (38 files), also when it is empty (5 of them). Every
  //    other video track (117 of them) has flag 2, every other kind of track has flag 0. So index 0 is "the main track".
  //  - layers: in the 33 timelines with render_index_track_mode_on = true, every clip's track_render_index equals the index
  //    of its track in `tracks`, always. render_index does NOT follow track order there (video clips on overlapping tracks:
  //    338 with the lower track's number smaller, 85 larger; text 88 smaller, 601 larger, 1108 equal), so layer order is the
  //    track order and render_index stays as it is. In the 5 older timelines (flag false) render_index was the layer; no
  //    rule for rewriting it was observed, so move_track refuses those.
  //  - attribute (0, 1, 2, 5) is copied into every clip as `track_attribute` (2111 of 2111 equal). MUTE of the main track: the
  //    project-level config.video_mute equals bit 0 of the main track's attribute in every timeline that has the setting
  //    (38 of 38 files: true with attribute 1 or 5 in 19, false with 0 or 2 in 19). So `muted` is written on the main track only
  //    (bit 0 of attribute, each clip's track_attribute, config.video_mute; other bits kept). On other tracks bit 0 is only
  //    inferred from a handful of tracks (audio attribute 1 clips still have volume), so `muted` there is refused. Which bit is
  //    LOCK or HIDE is not shown by any project (CapCut's program text names track_locked and track_hide but no values), so
  //    those are refused until a sample exists (CC-007). Deleting a track does not depend on those bits, so non-main tracks of
  //    any attribute can be deleted.
  //  - group_container.groups[].group_members name clip ids; a clip in a group is refused (ungroup first).
  _trackAt(i) {
    const t = this.content.tracks;
    if (!Number.isInteger(i) || i < 0 || i >= t.length || !isPlain(t[i])) throw new Error(`no track at index ${i} (the timeline has ${t.length} tracks, numbered from 0)`);
    return t[i];
  }
  // every clip of the tracks from..to (inclusive) must carry the track's own index as track_render_index, or the layer rule is not understood
  _checkLayerIndexes(from, to) {
    for (let i = from; i <= to; i++) for (const s of this.content.tracks[i].segments || []) if (isPlain(s) && s.track_render_index !== undefined && s.track_render_index !== i) throw new Error(`clip ${s.id} on track ${i} has track_render_index ${s.track_render_index}; real projects keep it equal to the track's index, so the layer order of this timeline is not understood and tracks are not reordered or removed here`);
  }
  _renumberTracks(from) {
    this.content.tracks.forEach((t, i) => { if (i >= from) for (const s of t.segments || []) if (isPlain(s) && typeof s.track_render_index === 'number') s.track_render_index = i; });
  }
  // rename a track and/or mute the main track. locked / hidden (and muted on other tracks) are refused: no real project shows those bits
  setTrack(trackIndex, { name, locked, hidden, muted } = {}) {
    const refused = Object.entries({ locked, hidden }).filter(([, v]) => v !== undefined).map(([k]) => k);
    if (refused.length) throw new Error(`${refused.join(', ')} cannot be set yet: no real project shows which bit of a track's attribute means lock or hide (values seen: 0, 1, 2, 5), so writing one would be a guess. A sample made in CapCut is needed first (CC-007). Nothing was changed`);
    if (muted !== undefined && typeof muted !== 'boolean') throw new Error('muted must be true or false');
    if (name === undefined && muted === undefined) throw new Error('nothing to set: give a name or muted');
    if (muted !== undefined) {
      const t0 = this._trackAt(trackIndex);
      if (!(trackIndex === 0 && t0.type === 'video')) throw new Error('muted can only be set on the main track (index 0): bit 0 of the attribute is the mute switch there (it matches config.video_mute in every real project), but on other tracks it is only inferred; a sample made in CapCut is needed (CC-007). Nothing was changed');
      if (t0.attribute !== undefined && !Number.isInteger(t0.attribute)) throw new Error('the main track has an attribute that is not a whole number; not changed');
    }
    if (name !== undefined) {
      if (typeof name !== 'string') throw new Error('name must be text');
      if (/[\u0000-\u001f\u007f]/.test(name)) throw new Error('name cannot contain control characters or line breaks');
      if (name.length > 100) throw new Error('name is longer than 100 characters');
      const t1 = this._trackAt(trackIndex);
      if (trackIndex === 0 && t1.type === 'video') throw new Error('the main track (index 0) is not renamed: no real project has a named main track');
    }
    const tr = this._trackAt(trackIndex);
    const out = { trackIndex, type: tr.type };
    let changed = false;
    if (muted !== undefined) {
      const was = tr.attribute ?? 0, now = muted ? (was | 1) : (was & ~1);
      if (now !== was || tr.attribute === undefined) { tr.attribute = now; changed = changed || now !== was; }
      for (const s of tr.segments || []) if (isPlain(s) && s.track_attribute !== undefined && s.track_attribute !== now) { s.track_attribute = now; changed = true; }
      if (isPlain(this.content.config) && this.content.config.video_mute !== muted) { this.content.config.video_mute = muted; changed = true; }
      out.muted = (tr.attribute & 1) === 1;
    }
    if (name === undefined) return { ...out, changed };
    if (trackIndex === 0 && tr.type === 'video') throw new Error('the main track (index 0) is not renamed: no real project has a named main track');
    const next = name.trim();
    const before = { name: tr.name ?? '', isDefaultName: tr.is_default_name };
    if (next === '') { tr.name = ''; tr.is_default_name = true; } else { tr.name = next; tr.is_default_name = false; }   // an empty name is how CapCut stores "not renamed"
    return { ...out, name: tr.name, isDefaultName: tr.is_default_name, changed: changed || before.name !== tr.name || before.isDefaultName !== tr.is_default_name };
  }
  // put a track at another place in the list (toIndex = its index afterwards); the layer order follows because track_render_index does
  moveTrack(trackIndex, toIndex) {
    const c = this.content, n = c.tracks.length;
    const tr = this._trackAt(trackIndex);
    if (!Number.isInteger(toIndex) || toIndex < 0 || toIndex >= n) throw new Error(`toIndex must be a whole number from 0 to ${n - 1}`);
    if (trackIndex === toIndex) return { trackIndex, toIndex, type: tr.type, changed: false };
    if (c.render_index_track_mode_on !== true) throw new Error('this timeline is not in "render index track" mode (render_index_track_mode_on is not true); there the layer order lives in render_index and no real example shows how to rewrite it, so tracks are not reordered');
    if (c.tracks[0]?.type !== 'video') throw new Error('the first track is not a video track; real projects always start with the main video track, so this layout is not understood and tracks are not reordered');
    if (trackIndex === 0) throw new Error('the main track (index 0) stays first: every real project starts with it');
    if (toIndex === 0) throw new Error('nothing goes before the main track (index 0): every real project starts with it; use toIndex 1 or more');
    const lo = Math.min(trackIndex, toIndex), hi = Math.max(trackIndex, toIndex);
    this._checkLayerIndexes(lo, hi);
    c.tracks.splice(toIndex, 0, ...c.tracks.splice(trackIndex, 1));
    this._renumberTracks(lo);
    return { trackIndex, toIndex, type: tr.type, changed: true, order: c.tracks.map((t, i) => ({ index: i, type: t.type, name: t.name })) };
  }
  // remove a track. With clips it needs confirm: true; then the clips and the materials only they used go too
  deleteTrack(trackIndex, { confirm = false } = {}) {
    const c = this.content, tr = this._trackAt(trackIndex);
    if (trackIndex === c.tracks.findIndex(t => t?.type === 'video')) throw new Error(`track ${trackIndex} is the main (first video) track; every real project has one, also an empty one, so it is not deleted`);
    if (![0, 2].includes(tr.flag ?? 0)) throw new Error(`track ${trackIndex} has flag ${tr.flag}, which no real project shows; not deleted`);
    if (!Array.isArray(tr.segments)) throw new Error(`track ${trackIndex} has no clip list; not deleted`);
    const clips = tr.segments;
    if (clips.length && confirm !== true) throw new Error(`track ${trackIndex} (${tr.type}) holds ${clips.length} clip(s): ${clips.slice(0, 10).map(s => s?.id).join(', ')}${clips.length > 10 ? ', ...' : ''}. Nothing was deleted; pass confirm: true to delete the track with its clips and the materials only they use`);
    this._checkLayerIndexes(trackIndex + 1, c.tracks.length - 1);
    const defs = materialDefs(c), drafts = new Set((c.materials?.drafts || []).map(d => d?.id));
    const segIds = new Set(), cand = new Set();
    for (const s of clips) {
      if (!isPlain(s)) throw new Error(`track ${trackIndex} holds something that is not a clip; not deleted`);
      segIds.add(s.id);
      if ((typeof s.raw_segment_id === 'string' && s.raw_segment_id) || drafts.has(s.material_id) || refList(s).some(id => drafts.has(id))) throw new Error(`clip ${s.id} is a compound clip; compound clips are not deleted here`);
      walkStrings(s, [], v => { if (defs.has(v) && v !== s.id) cand.add(v); });
    }
    const trackId = tr.id;
    c.tracks.splice(trackIndex, 1);
    const named = scanRefs(c, new Set([...segIds, ...(typeof trackId === 'string' ? [trackId] : [])]));
    for (const [id, refs] of named) throw new Error(`${segIds.has(id) ? `clip ${id}` : `track ${id}`} is still named by ${refs[0].path} (a group, link or similar); undo that first. Nothing was deleted`);
    // the materials only these clips used: everything a clip names, minus whatever a surviving clip or other field still names
    // (a copy embedded inside a doomed material does not count; a text effect stored twice goes in full)
    const D = new Set(cand);
    for (let grew = true; grew;) {   // a doomed material may name more materials
      grew = false;
      for (const id of [...D]) for (const d of defs.get(id) || []) {
        const live = c.materials[d.key]?.[d.index];
        walkStrings(live, [], v => { if (v !== id && defs.has(v) && !D.has(v)) { D.add(v); grew = true; } });
      }
    }
    for (let changed = true; changed;) {
      changed = false;
      const refs = scanRefs(c, D);
      for (const id of [...D]) {
        const blocked = (refs.get(id) || []).some(r => !(r.at[0] === 'materials' && r.at.length > 3 && D.has(c.materials[r.at[1]]?.[r.at[2]]?.id)));
        if (blocked) { D.delete(id); changed = true; }
      }
    }
    const removed = {};
    for (const key of Object.keys(c.materials || {})) {
      const arr = c.materials[key]; if (!Array.isArray(arr)) continue;
      for (let i = arr.length - 1; i >= 0; i--) if (arr[i] && D.has(arr[i].id)) { arr.splice(i, 1); removed[key] = (removed[key] || 0) + 1; }
    }
    this._renumberTracks(trackIndex);
    this._recalcDuration();
    return { deleted: { trackIndex, type: tr.type, name: tr.name ?? '' }, clipsRemoved: [...segIds], materialsRemoved: removed, materialsKept: cand.size - D.size, tracksLeft: c.tracks.length };
  }

  // ---------- groups (CC-024) ----------
  // What real CapCut projects show (about 35 timelines read, counts approximate: 12 group records, 3 distinct groups, the rest mirrored copies; 12 timelines
  // have group_container {groups:[...]}, 23 have null):
  //  - a group is a record in group_container.groups[] { id, group_index (0), group_members (clip ids), material_draft (an empty
  //    "composition" draft with its own ids), group_main_id (""), is_expand (true), name ("") } AND every member clip carries
  //    group_id = the record's id. The two always agree (24 of 24 clips). The group id appears nowhere else (not in materials,
  //    extra_info, draft_meta_info; relationships is [] in every file read).
  //  - all 12 seen are two text clips on two different tracks; group_members lists the upper track first. No video, audio or
  //    same-track group exists in the sample; this code allows any non-compound clip kind but writes one clip per track.
  //  - no other link exists: no clip has a link field, and "relationships" is always empty. Linked video+audio (detach audio) leaves no
  //    trace in these projects, so links are not supported (needs a sample, CC-007).
  _groups() {
    const gc = this.content.group_container;
    if (gc === null || gc === undefined) return [];
    if (!isPlain(gc) || !Array.isArray(gc.groups)) throw new Error('group_container is not in the shape real projects use ({ groups: [...] }); groups are not edited');
    return gc.groups;
  }
  _groupList() {
    let list; try { list = this._groups(); } catch { return {}; }
    const gs = list.filter(g => isPlain(g) && typeof g.id === 'string').map(g => ({ id: g.id, members: Array.isArray(g.group_members) ? [...g.group_members] : [] }));
    return gs.length ? { groups: gs } : {};
  }
  // Take clips out of their groups (they were deleted, or ungrouped). A group left with fewer than 2 clips is dissolved: its record goes
  // and the last clip's group_id is cleared. Returns { dissolved: [group ids], changed: [group ids still there], cleared: [clip ids] }.
  _leaveGroups(ids, { clearField = false } = {}) {
    const c = this.content, out = { dissolved: [], changed: [], cleared: [] };
    let list; try { list = this._groups(); } catch { return out; }
    const clips = new Map(); for (const tr of c.tracks) for (const s of tr.segments || []) if (isPlain(s)) clips.set(s.id, s);
    if (clearField) for (const id of ids) { const s = clips.get(id); if (s && typeof s.group_id === 'string' && s.group_id) { s.group_id = ''; out.cleared.push(id); } }
    for (const g of [...list]) {
      if (!isPlain(g) || !Array.isArray(g.group_members) || !g.group_members.some(m => ids.has(m))) continue;
      const rest = g.group_members.filter(m => !ids.has(m) && clips.has(m));
      if (rest.length >= 2) { g.group_members = rest; out.changed.push(g.id); continue; }
      for (const m of rest) { const s = clips.get(m); if (s.group_id === g.id) { s.group_id = ''; out.cleared.push(m); } }
      list.splice(list.indexOf(g), 1); out.dissolved.push(g.id);
    }
    return out;
  }
  groupSegments(segmentIds) {
    if (!Array.isArray(segmentIds) || segmentIds.some(x => typeof x !== 'string' || !x)) throw new Error('segmentIds must be a list of clip ids');
    if (new Set(segmentIds).size !== segmentIds.length) throw new Error('segmentIds names a clip twice');
    if (segmentIds.length < 2) throw new Error('a group needs at least 2 clips');
    if (segmentIds.length > 500) throw new Error('a group holds at most 500 clips here');
    const c = this.content, list = this._groups();
    const drafts = new Set((c.materials?.drafts || []).map(d => d?.id));
    const picked = segmentIds.map(id => { const { ti, seg } = locate(c, id); return { id, ti, seg }; });
    const inRecord = new Map(); for (const g of list) if (isPlain(g)) for (const m of Array.isArray(g.group_members) ? g.group_members : []) inRecord.set(m, g.id);
    for (const { id, seg } of picked) {
      if ((typeof seg.raw_segment_id === 'string' && seg.raw_segment_id) || drafts.has(seg.material_id) || clipExtras(c, seg).some(x => x.key === 'drafts')) throw new Error(`clip ${id} is a compound clip; compound clips are not grouped here (CC-026)`);
      const have = (typeof seg.group_id === 'string' && seg.group_id) || inRecord.get(id);
      if (have) throw new Error(`clip ${id} is already in group ${have}; ungroup it first (capcut_ungroup_segments). Nothing was changed`);
    }
    const tracks = picked.map(p => p.ti);
    if (new Set(tracks).size !== tracks.length) throw new Error('clips on the same track are not grouped: every group in real projects has one clip per track, and no sample shows a same-track group (CC-007). Nothing was changed');
    if (c.group_container === null || c.group_container === undefined) c.group_container = { groups: [] };
    const mk = idMaker(c), g = clone(GROUP_TEMPLATE);
    g.id = mk(); g.material_draft.id = mk(); g.material_draft.draft.id = mk();
    const ordered = [...picked].sort((a, b) => b.ti - a.ti);   // the upper track first, as CapCut lists them
    g.group_members = ordered.map(p => p.id);
    for (const p of picked) p.seg.group_id = g.id;
    c.group_container.groups.push(g);
    return { groupId: g.id, members: ordered.map(p => ({ segmentId: p.id, trackIndex: p.ti })) };
  }
  // by segmentIds: those clips leave their groups (a group left with one clip is dissolved); by groupId: the whole group is dissolved
  ungroupSegments({ segmentIds, groupId } = {}) {
    if ((segmentIds === undefined) === (groupId === undefined)) throw new Error('give either segmentIds or groupId');
    const c = this.content, list = this._groups();
    const clips = new Map(); for (const tr of c.tracks) for (const s of tr.segments || []) if (isPlain(s)) clips.set(s.id, s);
    let ids;
    if (groupId !== undefined) {
      if (typeof groupId !== 'string' || !groupId) throw new Error('groupId must be a group id');
      const g = list.find(x => isPlain(x) && x.id === groupId);
      const members = [...(Array.isArray(g?.group_members) ? g.group_members : []), ...[...clips.values()].filter(s => s.group_id === groupId).map(s => s.id)];
      if (!g && !members.length) throw new Error(`no group ${groupId} (see capcut_read_timeline, groups)`);
      ids = new Set(members);
    } else {
      if (!Array.isArray(segmentIds) || !segmentIds.length || segmentIds.some(x => typeof x !== 'string' || !x)) throw new Error('segmentIds must be a non-empty list of clip ids');
      ids = new Set(segmentIds);
      const inRecord = new Set(list.flatMap(g => (isPlain(g) && Array.isArray(g.group_members) ? g.group_members : [])));
      for (const id of ids) { const s = clips.get(id); if (!s) throw new Error(`segment not found: ${id}`); if (!(typeof s.group_id === 'string' && s.group_id) && !inRecord.has(id)) throw new Error(`clip ${id} is not in a group. Nothing was changed`); }
    }
    const named = [...ids].filter(id => clips.has(id));
    const r = this._leaveGroups(ids, { clearField: true });
    const left = r.cleared.filter(id => !ids.has(id));
    return { ungrouped: named, groupsRemoved: r.dissolved, ...(r.changed.length && { groupsKept: r.changed.map(id => ({ groupId: id, members: list.find(g => g.id === id).group_members })) }), ...(left.length && { alsoUngrouped: left, note: 'a group cannot keep a single clip, so the last clip left the group too' }) };
  }

  // ---------- add media (video/image/audio) ----------

  _addMedia(kind, file, opts) {
    if (!fs.existsSync(file)) throw new Error(`file not found: ${file}`);
    assertPlainFormat(file, { ifMissing: 'skip' });   // a playlist disguised as media is refused, not followed
    const type = kind === 'audio' ? 'extract_music' : (kind === 'image' ? 'photo' : 'video');
    const tplType = kind === 'image' ? (this.templates().image ? 'image' : 'video') : kind;
    const tpl = this.templates()[tplType];
    if (!tpl) throw new Error(`no ${kind} template available; set CAPCUT_TEMPLATE_DRAFT to a draft that contains one`);
    const speed = opts.speed || 1;
    const dur = opts.durUs != null ? opts.durUs : (kind === 'image' ? 5 * US : Math.round((probeDur(file) - (opts.srcStartUs || 0)) / speed));
    if (!(dur > 0)) throw new Error('clip duration must be positive');
    const track = this._resolveTrack(opts, kind === 'audio' ? 'audio' : 'video');   // before adding anything, so a bad track leaves no trace
    if (opts.library && track.type !== 'audio') throw new Error(`track ${this.content.tracks.indexOf(track)} is a ${track.type} track; library music and sounds go on an audio track`);
    const mat = clone(tpl.mat); mat.id = uid(); mat.path = file.replace(/\\/g, '/'); mat.material_name = path.basename(file); mat.type = type;
    if (kind !== 'audio') { const { w, h } = probeWH(file); mat.width = w; mat.height = h; }
    if (kind === 'audio') { mat.name = path.basename(file); for (const k of ['music_id', 'effect_id', 'resource_id', 'source_from']) if (typeof mat[k] === 'string') mat[k] = ''; }
    if (kind !== 'image') mat.duration = probeDur(file);
    if (opts.library) {   // CC-107: a song or sound of CapCut's own library, laid out like the ones CapCut writes (type music / sound, its id in music_id / effect_id)
      const L = opts.library, song = L.type === 'music';
      Object.assign(mat, { type: L.type, name: L.name, path: L.path, category_name: song ? 'search_audio' : 'heycan_search_sound', category_id: '0', app_id: 1775,
        music_id: song ? L.id : '', effect_id: song ? '' : L.id, resource_id: '', source_from: '', music_source: '', copyright_limit_type: 'none' });
      delete mat.material_name;
    }
    ['local_material_id', 'origin_material_id', 'local_id', 'request_id', 'aigc_history_id', 'aigc_item_id'].forEach(k => { if (k in mat) mat[k] = ''; });
    const matKey = kind === 'audio' ? 'audios' : (kind === 'image' ? 'videos' : 'videos'); // CapCut stores images in videos[]
    this._mats(matKey).push(mat);
    const mk = idMaker(this.content), refs = templateExtras(this.content, tpl.refs, mk);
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
  // CC-107: library = { type: 'music' | 'sound', id, name, path } (path as it is written into the project)
  addLibraryAudio(file, library, opts = {}) { return this._addMedia('audio', file, { ...opts, library }); }

  // ---------- replace the file behind one clip (CC-022) ----------
  // Only this clip changes. A material can be shared (the halves of a split clip, a file used twice), so the clip gets a
  // NEW material (a copy of its old one with a new id, the new file's path, length, size and sound flag) and the other
  // clips keep the old one; the old material is deleted only when nothing refers to it any more. Timing, transform, speed,
  // keyframes, animations, fades and every other extra stay as they are (they are the clip's, not the file's).
  // Rules: the kind must fit the track (video -> video, photo -> photo, audio -> audio; a video clip and a photo differ in
  // type and in what "length" means, so they are never swapped into each other), the file must cover the clip's source
  // range (source start + source length, which is the target length times the speed; a photo has no length), and a clip with
  // sound-dependent extras (fades, beats, volume keyframes ...) is refused a file without sound. The path is stored as
  // add_video stores it. Like add_video, draft_meta_info.json (the project's media list) is not touched.
  // Call inside edit(): a failure leaves nothing behind.
  replaceMedia(segId, file, { srcStartUs } = {}) {
    const c = this.content, { tr, s } = this._find(segId);
    if (tr.type !== 'video' && tr.type !== 'audio') throw new Error(`segment ${segId} is on a ${tr.type} track; only video, image and audio clips have a file to replace`);
    const [key, old] = findMat(c, s.material_id);
    if (!old) throw new Error(`segment ${segId} has no media material (${s.material_id})`);
    if (key !== (tr.type === 'audio' ? 'audios' : 'videos')) throw new Error(`segment ${segId} is not a plain ${tr.type === 'audio' ? 'audio' : 'video or image'} clip (its material is in materials.${key}; compound clips and other kinds are not supported)`);
    const want = tr.type === 'audio' ? 'audio' : old.type === 'photo' ? 'image' : 'video';
    const info = inspectMedia(file);
    if (info.kind !== want) {
      const why = want === 'image' ? 'a photo clip has no length and its type is "photo"; a video or audio file would need the clip rebuilt (add it as a new clip)'
        : want === 'video' ? (info.kind === 'image' ? 'a video clip plays a source range and a photo has none, so swapping them would break speed and length (add the image as a new clip)' : 'a video clip needs a file with pictures')
          : info.kind === 'video' ? 'an audio clip needs an audio-only file; to use the sound of a video, extract it first' : 'an audio clip needs an audio file';
      throw new Error(`cannot replace a ${want} clip with ${info.kind === 'video' ? 'a video' : info.kind === 'image' ? 'an image' : 'an audio'} file: ${why}`);
    }
    const spd = typeof s.speed === 'number' && s.speed > 0 ? s.speed : 1, st = s.source_timerange;
    const srcStart = srcStartUs === undefined || srcStartUs === null ? (st?.start || 0) : srcStartUs;
    if (!Number.isSafeInteger(srcStart) || srcStart < 0) throw new Error('the source start must be a non-negative time');
    const srcDur = typeof st?.duration === 'number' ? st.duration : Math.round(s.target_timerange.duration * spd);
    if (want !== 'image') {
      if (info.durationUs === null) throw new Error('the new file has no readable length');
      const need = srcStart + srcDur, TOL = 50000;
      if (info.durationUs + TOL < need) throw new Error(`the new file is too short: the clip uses ${(srcStart / US).toFixed(3)} s to ${(need / US).toFixed(3)} s of its source (${(srcDur / US).toFixed(3)} s at speed ${spd}), but the file is only ${(info.durationUs / US).toFixed(3)} s long`);
    }
    const warnings = [];
    if (want === 'video' && !info.hasAudio) {
      const blockers = [];
      // only settings with real content count; CapCut gives nearly every clip default-valued ones (a vocal separation with choice 0, a disabled loudness ...), which are kept as they are
      const used = { audio_fades: m => m.fade_in_duration > 0 || m.fade_out_duration > 0, audio_effects: () => true,
        vocal_separations: m => (m.choice ?? 0) !== 0 || (Array.isArray(m.removed_sounds) && m.removed_sounds.length > 0) || !!m.production_path || !!m.final_algorithm,
        loudnesses: m => m.enable === true, beats: m => objs(m.user_beats).length > 0 || (Array.isArray(m.user_beats) && m.user_beats.length > 0) || !!(m.ai_beats && (m.ai_beats.beats_url || m.ai_beats.beats_path || m.ai_beats.melody_url || m.ai_beats.melody_path || (Array.isArray(m.ai_beats.beat_speed_infos) && m.ai_beats.beat_speed_infos.length))) };
      for (const x of clipExtras(c, s)) if (used[x.key] && used[x.key](x.material)) blockers.push(x.key === 'audio_fades' ? 'a fade' : x.key);
      if (objs(s.common_keyframes).some(g => g.property_type === 'KFTypeVolume' && objs(g.keyframe_list).length)) blockers.push('volume keyframes');
      if (blockers.length) throw new Error(`the new file has no sound but the clip has sound settings (${[...new Set(blockers)].join(', ')}); remove them first (e.g. capcut_set_fade with 0, capcut_clear_keyframes volume) or pick a file with sound`);
      if (old.has_audio !== false) warnings.push('the new file has no sound, so the clip is now silent');
    }
    if (want === 'video' && info.hasAudio && old.has_audio === false) warnings.push('the new file has sound; the clip now plays it');
    if (info.width && info.height && old.width && old.height && Math.abs(info.width / info.height - old.width / old.height) / (old.width / old.height) > 0.01)
      warnings.push(`the picture shape changes (${old.width}x${old.height} to ${info.width}x${info.height}); the clip keeps its scale and position, so the framing will differ`);
    // build the new material from the old one
    const mk = idMaker(c), nm = clone(old), oldPath = old.path, stored = file.replace(/\\/g, '/');
    const swap = o => { for (const k of Object.keys(o)) { if (o[k] === oldPath && typeof oldPath === 'string' && oldPath !== '') o[k] = stored; else if (o[k] && typeof o[k] === 'object') swap(o[k]); } };
    swap(nm);
    nm.id = mk(); nm.path = stored;
    if (old.material_id === old.id) nm.material_id = nm.id;   // some video materials name themselves in material_id
    if (want !== 'audio' || 'material_name' in nm) nm.material_name = path.basename(file);
    if (want === 'audio') {
      nm.name = path.basename(file); nm.type = 'extract_music';
      for (const k of ['music_id', 'effect_id', 'resource_id', 'source_from', 'music_source', 'category_id']) if (typeof nm[k] === 'string') nm[k] = '';
      if ('app_id' in nm) nm.app_id = 0;
      if ('category_name' in nm) nm.category_name = 'local';   // what CapCut stores for a file from this computer
    }
    if (want !== 'image') nm.duration = info.durationUs;
    if (want !== 'audio') { if (info.width && info.height) { nm.width = info.width; nm.height = info.height; } if ('has_audio' in nm || want === 'video') nm.has_audio = want === 'video' ? info.hasAudio : false; }
    for (const k of ['local_material_id', 'origin_material_id', 'local_id', 'request_id', 'aigc_history_id', 'aigc_item_id']) if (k in nm) nm[k] = '';
    if (typeof nm.unique_id === 'string' && nm.unique_id) nm.unique_id = mk().toLowerCase();
    const derived = ['reverse_path', 'intensifies_path', 'reverse_intensifies_path', 'intensifies_audio_path', 'cartoon_path', 'live_photo_cover_path'].filter(k => typeof nm[k] === 'string' && nm[k] !== '');
    for (const k of derived) nm[k] = '';
    // work CapCut did on the old footage (cut-out, stabilization, freeze, separated sound) does not carry over to a new file
    const reset = [];
    if (isPlain(nm.matting) && (nm.matting.flag || nm.matting.path || nm.matting.custom_matting_id || nm.matting.mask_video_path || objs(nm.matting.strokes).length || (Array.isArray(nm.matting.strokes) && nm.matting.strokes.length))) {
      Object.assign(nm.matting, { flag: 0, path: '', interactiveTime: [], strokes: [], custom_matting_id: '', mask_video_path: '', enable_matting_stroke: false }); reset.push('cut-out');
    }
    if (isPlain(nm.stable) && (nm.stable.stable_level || nm.stable.matrix_path)) { Object.assign(nm.stable, { stable_level: 0, matrix_path: '', time_range: { start: 0, duration: 0 } }); reset.push('stabilization'); }
    if (nm.freeze !== undefined && nm.freeze !== null) { nm.freeze = null; reset.push('freeze'); }
    if (nm.has_sound_separated === true) { nm.has_sound_separated = false; reset.push('separated sound'); }
    if (typeof nm.sound_separate_type === 'string' && nm.sound_separate_type) { nm.sound_separate_type = ''; reset.push('separated sound'); }
    if (reset.length) warnings.push(`processing done on the old file was reset on the new one: ${[...new Set(reset)].join(', ')}`);
    if (derived.length) warnings.push('files CapCut had made from the old media (reverse, intensify, cartoon) are no longer linked; CapCut makes them again if needed');
    // the clip's fade is copied into its video material (see setFade): the new material carries this clip's, the old one (if it stays) another user's
    const mine = new Set(Array.isArray(s.extra_material_refs) ? s.extra_material_refs : []);
    const fadeOf = seg => clipExtras(c, seg).find(x => x.key === 'audio_fades');
    if (key === 'videos' && ('audio_fade' in nm)) { const f = fadeOf(s); nm.audio_fade = f ? clone(f.material) : null; }
    const list = c.materials[key], at = list.indexOf(old);
    list.splice(at + 1, 0, nm);
    s.material_id = nm.id;
    if (st && srcStart !== st.start) st.start = srcStart;
    const others = [];
    for (const t of c.tracks || []) for (const x of t.segments || []) if (x !== s && x.material_id === old.id) others.push(x);
    if (others.length && key === 'videos' && old.audio_fade && mine.has(old.audio_fade.id)) { const f = fadeOf(others[0]); old.audio_fade = f ? clone(f.material) : null; }
    const gone = others.length ? { deleted: false } : deleteMaterialIfUnreferenced(c, old.id, { owns: r => r.at[0] === 'materials' && r.at.length === 4 && r.at[3] === 'material_id' && c.materials[r.at[1]]?.[r.at[2]] === old });
    if (!findMat(c, s.material_id)[1]) throw new Error('internal error: the clip lost its material');
    return { segmentId: segId, kind: want, previousMaterialId: old.id, materialId: nm.id, oldMaterialRemoved: gone.deleted === true, sharedWith: others.map(x => x.id),
      ...(gone.stillUsedBy?.length && { oldMaterialStillUsedBy: gone.stillUsedBy }),
      srcStartSec: +(srcStart / US).toFixed(6), srcLengthSec: +(srcDur / US).toFixed(6), ...(info.durationUs !== null && { fileLengthSec: +(info.durationUs / US).toFixed(3) }), ...(warnings.length && { warnings }) };
  }

  // ---------- text ----------
  addText(text, opts = {}) {
    const tpl = this.templates().text;
    if (!tpl) throw new Error('no text template found. Set CAPCUT_TEMPLATE_DRAFT to a draft that contains a text layer.');
    if (opts.preset && opts.style !== undefined && normalizeStyle(opts.style).font !== undefined && !opts.font) throw new Error('style.font needs the font to be looked up first (use the capcut_add_text tool)');
    if (opts.preset) { const gone = missingPresetFont(opts.preset); if (gone && !opts.ignoreMissingFont) throw new Error(`the font of this style is not on this computer: ${gone}. Install it (or let CapCut download it again), or use ignoreMissingFont: true to apply everything but the font`); }
    const track = this._resolveTrack(opts, 'text');
    const mat = clone(tpl.mat); mat.id = uid();
    try {
      const content = JSON.parse(mat.content);
      content.text = text;
      if (content.styles && content.styles[0]) {
        content.styles = [dominantStyle(content.styles)]; content.styles[0].range = [0, Array.from(text).length];   // code points, like every other text tool
        if (opts.color) content.styles[0].fill = { content: { solid: { color: hexToRgb(opts.color) } } };
        if (opts.fontSize) content.styles[0].size = opts.fontSize;
      }
      mat.content = JSON.stringify(content);
    } catch { mat.content = JSON.stringify({ text, styles: [{ range: [0, Array.from(text).length], size: opts.fontSize || 15, fill: { content: { solid: { color: hexToRgb(opts.color || '#ffffff') } } } }] }); }
    if (opts.style !== undefined && !opts.preset) {   // the full style (see textstyle.js), after fontSize and color so that it wins; nothing is added when it is refused
      const st = normalizeStyle(opts.style), c = JSON.parse(mat.content);
      if (st.font !== undefined && !opts.font) throw new Error('style.font needs the font to be looked up first (use the capcut_add_text tool)');
      applyStyle(mat, c, st, opts.font, 'new text'); mat.content = JSON.stringify(c);
      if (typeof mat.base_content === 'string' && mat.base_content !== '') mat.base_content = mat.content;
    }
    this._mats('texts').push(mat);
    const mk = opts.mk || idMaker(this.content), refs = templateExtras(this.content, tpl.refs, mk);   // mk: one id source for a whole batch of clips
    const seg = clone(tpl.seg); seg.id = uid(); seg.material_id = mat.id; seg.extra_material_refs = refs;
    const at = opts.atUs || 0, dur = opts.durUs || 3 * US;
    seg.target_timerange = { start: at, duration: dur };
    seg.source_timerange = { start: 0, duration: dur };
    this._applyProps(seg, opts);
    seg.render_index = this._nextRender();
    seg.track_render_index = opts.trackRenderIndex != null ? opts.trackRenderIndex : this.content.tracks.indexOf(track);
    track.segments.push(seg);
    this.content.duration = Math.max(this.content.duration || 0, at + dur);
    // the template caption's animations were placed for its own length; a new text starts without any (CapCut keeps the empty entry)
    for (const x of clipExtras(this.content, seg, 'material_animations')) x.material.animations = [];
    let fontSkipped;
    if (opts.preset) {   // the saved look first, then what was asked for explicitly (fontSize, color, style win over it)
      ({ fontSkipped } = applyPreset(this.content, seg.id, opts.preset, { ignoreMissingFont: opts.ignoreMissingFont, fresh: true, mk }));
      const over = {}; if (opts.fontSize) over.size = opts.fontSize; if (opts.color) over.color = opts.color;
      const st = { ...(Object.keys(over).length ? normalizeStyle(over) : {}), ...(opts.style !== undefined ? normalizeStyle(opts.style) : {}) };
      if (Object.keys(st).length) {
        const m = findMat(this.content, seg.material_id)[1], c = JSON.parse(m.content);
        applyStyle(m, c, st, opts.font, 'new text'); m.content = JSON.stringify(c);
        if (typeof m.base_content === 'string' && m.base_content !== '') m.base_content = m.content;
      }
    }
    const marked = opts.highlight && this._highlightNew(mat.id, opts.highlight);
    return { segmentId: seg.id, endUs: at + dur, ...(fontSkipped && { fontSkipped }), ...(opts.highlight && { highlighted: marked }) };
  }
  // give the characters `range` (code points) of a text just made their own look, split as capcut_style_text_range does
  // (CC-090). The material is new and used by nothing else, so it is changed in place. Returns false when nothing looks different.
  _highlightNew(materialId, { range, style, font }) {
    const m = this.content.materials.texts.findLast(x => x.id === materialId), c = JSON.parse(m.content), len = Array.from(c.text).length;
    const styles = c.styles?.length ? c.styles : [{ range: [0, len] }];
    const covers = range[0] === 0 && range[1] === len;
    try {
      // only when the part is the whole text do the material's own fields follow; otherwise a throwaway copy takes them
      c.styles = splitStyles(styles, [range], targets => applyStyle(covers ? m : clone(m), { text: c.text, styles: targets }, style, font, 'new caption'));
    } catch (e) { throw new Error(`the highlight cannot be applied to this caption style: ${e.message.replace('segment new caption', 'the caption')}. Use a highlight without a colour (for example { "size": 18 }) or another stylePreset`); }
    const wasBase = typeof m.base_content === 'string' && m.base_content !== '' && m.base_content === m.content;
    m.content = JSON.stringify(c); if (wasBase) m.base_content = m.content;
    // a fill that only gained its render_type looks the same
    const looks = list => list.map(x => JSON.stringify(x, (k, v) => (k === 'range' || (k === 'render_type' && v === 'solid') ? undefined : v)));
    const before = new Set(looks(styles));
    return looks(c.styles).some(x => !before.has(x));
  }
  // ---------- captions (SRT) ----------
  // cues: [{ startUs, durUs, text, range? }] (see captions.js; range + opts.highlight mark part of a text). One text clip per cue through addText. Cues that overlap in time go on
  // further new tracks (at most maxLanes), because clips on one track must not overlap; on an existing track (trackIndex) any
  // overlap is refused. Everything or nothing: call inside edit().
  importCaptions(cues, { trackIndex, trackName, maxLanes = 4, highlight, ...textOpts } = {}) {
    if (!Array.isArray(cues) || !cues.length) throw new Error('no captions to add');
    const sorted = cues.map((c, k) => ({ ...c, k })).sort((a, b) => a.startUs - b.startUs || a.k - b.k);
    const lanes = [];   // end of the last cue of each lane
    const laneOf = sorted.map(c => {
      const at = `${+(c.startUs / US).toFixed(3)} s`;
      if (trackIndex != null) {
        if (lanes[0] > c.startUs) throw new Error(`captions overlap in time (one at ${at} starts before the previous one ends); an existing track cannot hold overlapping clips. Leave trackIndex out to put them on extra tracks`);
        lanes[0] = c.startUs + c.durUs; return 0;
      }
      let l = lanes.findIndex(e => e <= c.startUs);
      if (l < 0) { if (lanes.length >= maxLanes) throw new Error(`captions overlap so much that they would need more than ${maxLanes} tracks (around ${at})`); l = lanes.length; lanes.push(0); }
      lanes[l] = c.startUs + c.durUs; return l;
    });
    let tracks;
    if (trackIndex != null) {
      const tr = this.content.tracks[trackIndex];
      if (!tr) throw new Error(`no track at index ${trackIndex}`);
      if (tr.type !== 'text') throw new Error(`track ${trackIndex} is a ${tr.type} track, not a text track`);
      for (const o of tr.segments || []) {
        const a = o.target_timerange.start, b = a + o.target_timerange.duration, hit = sorted.find(c => c.startUs < b && a < c.startUs + c.durUs);
        if (hit) throw new Error(`a caption at ${+(hit.startUs / US).toFixed(3)} s overlaps a clip already on track ${trackIndex}; use a new track (leave trackIndex out)`);
      }
      tracks = [trackIndex];
    } else tracks = lanes.map((_, l) => this.addTrack('text', (trackName || 'Captions') + (l ? ` ${l + 1}` : '')));
    let fontSkipped, highlighted = false;
    const mk = idMaker(this.content);
    const segmentIds = sorted.map((c, i) => {
      const r = this.addText(c.text, { ...textOpts, mk, atUs: c.startUs, durUs: c.durUs, trackIndex: tracks[laneOf[i]], ...(highlight && c.range && { highlight: { ...highlight, range: c.range } }) });
      if (r.fontSkipped) fontSkipped = r.fontSkipped;
      if (r.highlighted) highlighted = true;
      return r.segmentId;
    });
    return { tracks, segmentIds, ...(fontSkipped && { fontSkipped }), ...(highlight && { highlighted }) };
  }
  // the text clips of one text track in time order: { clips: [{ segmentId, startUs, durUs, text }], unreadable }
  captionsOf(trackIndex) {
    const tr = this.content.tracks[trackIndex];
    if (!tr) throw new Error(`no track at index ${trackIndex}`);
    if (tr.type !== 'text') throw new Error(`track ${trackIndex} is a ${tr.type} track, not a text track`);
    const clips = [], unreadable = [];
    for (const seg of tr.segments || []) {
      try { clips.push({ segmentId: seg.id, startUs: seg.target_timerange.start, durUs: seg.target_timerange.duration, text: textOf(this.content, seg).c.text }); }
      catch (e) { unreadable.push({ segmentId: seg && seg.id, reason: e.message }); }
    }
    clips.sort((a, b) => a.startUs - b.startUs);
    return { clips, unreadable };
  }

  // give existing text clips a saved look (see applyPreset); every clip or none (the session edit rolls back)
  applyTextPreset(segmentIds, preset, opts = {}) {
    if (!Array.isArray(segmentIds) || !segmentIds.length || segmentIds.length > 500 || segmentIds.some(x => typeof x !== 'string')) throw new Error('segmentIds must be a list of 1 to 500 clip IDs');
    if (new Set(segmentIds).size !== segmentIds.length) throw new Error('segmentIds lists a clip more than once');
    const out = segmentIds.map(id => ({ segmentId: id, ...applyPreset(this.content, id, preset, opts) }));
    return out;
  }
  captureTextPreset(segId) { return capturePreset(this.content, segId); }

  // ---------- style text ----------
  // The look of whole text clips (see textstyle.js for where each setting lives): `style` as checked by normalizeStyle, `font`
  // already looked up (fonts.js). Only the named clips change: a text material they share with a clip that is not named is copied
  // once for the named ones. dryRun changes nothing (it works on a copy). Several clips are all-or-nothing.
  styleText(segmentIds, style, { font, dryRun = false } = {}) {
    if (!Array.isArray(segmentIds) || !segmentIds.length) throw new Error('segmentIds must be a list with at least one clip');
    if (segmentIds.length > 500 || segmentIds.some(x => typeof x !== 'string')) throw new Error('segmentIds must be at most 500 clip IDs (strings)');
    if (new Set(segmentIds).size !== segmentIds.length) throw new Error('segmentIds lists a clip more than once');
    const st = normalizeStyle(style);
    if (st.font !== undefined && !font) throw new Error('style.font needs the font to be looked up first (use the capcut_style_text tool)');
    const content = dryRun ? clone(this.content) : this.content;
    const segs = segmentIds.map(id => locate(content, id).seg), sel = new Set(segmentIds);
    const parsed = segs.map(seg => {
      const { m, c } = textOf(content, seg);
      if (Array.isArray(m.combo_info?.text_templates) && m.combo_info.text_templates.length) throw new Error(`segment ${seg.id} is a text template; its look belongs to the template`);
      return { seg, m, c };
    });
    const byMat = new Map();
    for (const p of parsed) (byMat.get(p.m.id) || byMat.set(p.m.id, []).get(p.m.id)).push(p);
    const out = new Map();
    for (const [id, group] of byMat) {
      const orig = group[0].m, work = clone(orig), c = JSON.parse(work.content);
      applyStyle(work, c, st, font, group[0].seg.id);
      const changed = !looseEqual([{ ...orig, content: 0, base_content: 0 }, JSON.parse(orig.content)], [{ ...work, content: 0, base_content: 0 }, c]);
      let copied = false;
      if (changed) {
        const wasBase = typeof orig.base_content === 'string' && orig.base_content !== '' && orig.base_content === orig.content;
        work.content = JSON.stringify(c); if (wasBase) work.base_content = work.content;
        if (findReferences(content, id).some(r => !(r.kind === 'clip-main' && sel.has(r.segmentId)))) {   // also used by a clip that was not named: the named ones get a copy
          work.id = idMaker(content)(); copied = true;
          (content.materials.texts = content.materials.texts || []).push(work);
          for (const p of group) p.seg.material_id = work.id;
        } else Object.assign(orig, work);
      }
      for (const p of group) out.set(p.seg.id, { segmentId: p.seg.id, changed, ...(copied && { ownCopyMade: true }), text: cut(p.c.text, 60) });
    }
    const segments = segmentIds.map(id => out.get(id));
    return { dryRun: !!dryRun, changed: segments.some(x => x.changed), style: { ...st, ...(font && { font: font.name }) }, ...(font?.partial && { fontMatched: `"${font.asked}" was not an exact font name; matched "${font.partial}"` }), segments, ...(segments.some(x => x.ownCopyMade) && { note: 'a text shared with a clip that was not named was copied, so only the named clips changed' }) };
  }

  // ---------- style part of a text ----------
  // Like styleText, for one clip and only the characters picked by `match` (+ `occurrence`) or `range` (code points). The
  // style ranges are split there; the material's own fields (the look of the whole text) stay, unless the part is all of it.
  styleTextRange(segId, { match, occurrence, range, caseSensitive = true } = {}, style, { font, dryRun = false } = {}) {
    if (typeof segId !== 'string') throw new Error('segmentId must be a string');
    const st = normalizeRangeStyle(style);
    if (st.font !== undefined && !font) throw new Error('style.font needs the font to be looked up first (use the capcut_style_text_range tool)');
    if ((match === undefined) === (range === undefined)) throw new Error('give either match or range (one of them, not both)');
    if (match === undefined && occurrence !== undefined) throw new Error('occurrence goes with match, not with range');
    const content = dryRun ? clone(this.content) : this.content;
    const { seg } = locate(content, segId), { m, c } = textOf(content, seg);
    if (Array.isArray(m.combo_info?.text_templates) && m.combo_info.text_templates.length) throw new Error(`segment ${seg.id} is a text template; its look belongs to the template`);
    const chars = Array.from(c.text), len = chars.length;
    if (!len) throw new Error(`segment ${seg.id} has no text to style`);
    if (!c.styles?.length) throw new Error(`segment ${seg.id} has no style ranges to split; style the whole text with capcut_style_text first`);
    // one style is the whole text whatever its numbers say (older versions of this tool counted an emoji twice here)
    const whole = c.styles.length === 1 && c.styles[0].range[0] === 0 && c.styles[0].range[1] >= len;
    const styles = whole ? [{ ...c.styles[0], range: [0, len] }] : c.styles;
    const bad = rangeProblem(c.text, styles);
    if (bad) throw new Error(`segment ${seg.id}: ${bad}, so the text was left alone`);
    let spans, found;
    if (range !== undefined) {
      if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isInteger)) throw new Error('range must be [start, end] with whole numbers');
      const [a, b] = range;
      if (a < 0 || b <= a || b > len) throw new Error(`range [${a}, ${b}] does not fit: use 0 <= start < end <= ${len} (the text has ${len} characters; an emoji counts as one or more)`);
      const edges = graphemeEdges(c.text);
      if (!edges.has(a) || !edges.has(b)) throw new Error(`range [${a}, ${b}] would cut through one visible character (such as an emoji or an accented letter); move it to the edge of that character`);
      spans = [[a, b]];
    } else {
      checkTextArg(match, 'match');
      if (occurrence !== undefined && occurrence !== 'all' && !(Number.isInteger(occurrence) && occurrence >= 1)) throw new Error('occurrence must be a whole number from 1, or "all"');
      const { matches } = findMatches(c.text, match, caseSensitive);
      found = matches.length;
      if (!found) throw new Error(`segment ${seg.id}: ${JSON.stringify(cut(match, 60))} is not in the text (${JSON.stringify(cut(c.text, 80))}); a match may not cut through a visible character`);
      if (Number.isInteger(occurrence) && occurrence > found) throw new Error(`segment ${seg.id}: there ${found === 1 ? 'is 1 match' : `are ${found} matches`} of ${JSON.stringify(cut(match, 60))}, so there is no occurrence ${occurrence}`);
      spans = (occurrence === 'all' ? matches : [matches[(occurrence || 1) - 1]]).map(x => [x.start, x.end]);
    }
    const covers = spans.reduce((n, [a, b]) => n + b - a, 0) === len;
    const work = clone(m), next = JSON.parse(work.content);
    next.styles = splitStyles(styles, spans, targets => {
      // only when the part is the whole text do the material's own fields follow; otherwise a throwaway copy takes them
      applyStyle(covers ? work : clone(work), { text: next.text, styles: targets }, st, font, seg.id);
    });
    const changed = !looseEqual([{ ...m, content: 0, base_content: 0 }, { ...c, styles }], [{ ...work, content: 0, base_content: 0 }, next]);
    let copied = false;
    if (changed) {
      const wasBase = typeof m.base_content === 'string' && m.base_content !== '' && m.base_content === m.content;
      work.content = JSON.stringify(next); if (wasBase) work.base_content = work.content;
      const own = ownText(content, { seg });
      copied = own !== m;
      Object.assign(own, { ...work, id: own.id });
    }
    const warnings = [];
    if (changed && !covers) {
      warnings.push('UNVERIFIED in CapCut: no real project holds a text with differently styled parts; check the highlight there');
      const end = Math.max(...spans.map(x => x[1]));
      if (chars.slice(0, end).join('').length !== end) warnings.push('UNVERIFIED in CapCut: there is an emoji (or another character outside the basic plane) before the end of the styled part. Positions are written counting it as 1; if CapCut counts it as 2, the style sits a place off');
    }
    return { dryRun: !!dryRun, segmentId: segId, changed, parts: spans.map(([a, b]) => ({ text: cut(chars.slice(a, b).join(''), 60), range: [a, b] })), ...(found !== undefined && { matches: found }),
      style: { ...st, ...(font && { font: font.name }) }, ...(font?.partial && { fontMatched: `"${font.asked}" was not an exact font name; matched "${font.partial}"` }),
      styleRanges: (changed ? next.styles : styles).length, ...(covers && { wholeText: true }), ...(copied && { ownCopyMade: true }), ...(warnings.length && { warnings }) };
  }

  // ---------- ready-made text effects and bubbles (CC-084) ----------
  // Layouts: see src/textfx.js. `asset` is null (remove) or what the tool resolved: for an effect { material, fill, pro? },
  // for a bubble { material }. One of each per clip; a text or a material shared with another clip is copied first.
  _textClip(segId) {
    const loc = locate(this.content, segId), { m, c } = textOf(this.content, loc.seg);
    if (Array.isArray(m.combo_info?.text_templates) && m.combo_info.text_templates.length) throw new Error(`segment ${segId} is a text template; its look belongs to the template; nothing changed`);
    return { loc, m, c, track: this.content.tracks[loc.ti] };
  }
  // take the clip's extras of this material type off it; returns { names, at } (at = where the first one was listed)
  _takeTextExtras(seg, type, noun) {
    const names = []; let at = -1;
    for (const x of clipExtras(this.content, seg, 'effects').filter(x => x.material.type === type)) {
      const i = seg.extra_material_refs.indexOf(x.id);
      if (!removeExtra(this.content, seg, x.id).removed) throw new Error(`the ${noun} ${x.id} of segment ${seg.id} is used by something else and cannot be taken off; nothing changed`);
      names.push(short(x.material.name, 80) || x.id); if (at < 0) at = i;
    }
    return { names, at };
  }
  // add `material` under a new id, `times` identical definitions, listed `times` on the clip
  _addTextExtra(seg, material, times, at) {
    const c = this.content, id = idMaker(c)(), list = (seg.extra_material_refs = refList(seg));
    for (let i = 0; i < times; i++) (c.materials.effects = c.materials.effects || []).push({ ...clone(material), id });
    list.splice(at < 0 || at > list.length ? list.length : at, 0, ...Array(times).fill(id));
    return id;
  }
  setTextEffect(segId, { asset, dryRun = false }) {
    return this._dry(dryRun, () => {
      const { loc, m, c } = this._textClip(segId), seg = loc.seg, styles = c.styles || [];
      const mine = clipExtras(this.content, seg, 'effects').filter(x => x.material.type === 'text_effect');
      const styled = styles.some(st => st.effectStyle), warnings = [];
      const plainColour = () => hexToRgb(/^#[0-9a-f]{6}/i.test(m.text_color) ? m.text_color.slice(0, 7) : '#ffffff');
      if (!asset) {
        if (!mine.length && !styled) throw new Error(`segment ${segId} has no text effect; nothing changed`);
      } else {
        if (!styles.length) throw new Error(`segment ${segId}: the text has no style range to carry the effect; nothing changed`);
        const e = asset.material.effect_id;
        if (mine.length === 1 && mine[0].material.effect_id === e && styles.every(st => st.effectStyle?.id === e)) return { segmentId: segId, changed: false, textEffect: short(mine[0].material.name, 80) };
        if (new Set(styles.map(st => JSON.stringify(st.fill ?? null))).size > 1) warnings.push('the differently coloured parts of this text now all show the effect; removing it gives them one colour (capcut_undo brings them back)');
      }
      const wasBase = typeof m.base_content === 'string' && m.base_content !== '' && m.base_content === m.content;
      const own = ownText(this.content, loc), ownCopyMade = own !== m;
      const old = this._takeTextExtras(seg, 'text_effect', 'text effect');
      let newId;
      if (asset) {
        newId = this._addTextExtra(seg, asset.material, 2, old.at);
        for (const st of styles) {
          const alpha = st.fill?.alpha;   // the text's opacity is the text's own, not the effect's
          st.effectStyle = { path: asset.material.path, id: asset.material.effect_id }; st.fill = clone(asset.fill); delete st.useLetterColor;
          delete st.fill.alpha; if (typeof alpha === 'number') st.fill.alpha = alpha;
        }
        if (styles.some(st => typeof st.fill.alpha === 'number' && st.fill.alpha !== 1)) warnings.push('the text is partly transparent; that opacity is kept, but UNVERIFIED whether CapCut applies it to an effect');
        own.use_effect_default_color = true;
        warnings.push('UNVERIFIED in CapCut: open the project and check that the text effect shows');
        if (asset.pro) warnings.push(`"${asset.material.name}" is a Pro asset; CapCut may ask for Pro when exporting`);
      } else {
        const rgb = plainColour();
        for (const st of styles) {
          if (!st.effectStyle && st.fill?.content?.render_type !== 'texture') continue;
          const alpha = st.fill?.alpha;
          delete st.effectStyle; st.fill = { content: { render_type: 'solid', solid: { color: rgb } }, ...(typeof alpha === 'number' && { alpha }) }; st.useLetterColor = true;
        }
        own.use_effect_default_color = false;
        warnings.push("the text is back to a plain fill in the text's own colour (white when it has none); colours of single parts from before the effect are not kept");
        warnings.push('removing may not restore the text exactly: use_effect_default_color is set to false, and the colour comes from text_color, which can differ from the fill the text had');
        warnings.push('UNVERIFIED in CapCut: open the project and check that the plain style is back');
      }
      own.content = JSON.stringify(c); if (wasBase) own.base_content = own.content;
      return { segmentId: segId, changed: true, textEffect: asset ? short(asset.material.name, 80) : null, ...(newId && { materialId: newId }), ...(old.names.length && { removed: old.names }), ...(ownCopyMade && { ownCopyMade: true }), warnings };
    });
  }
  setTextBubble(segId, { asset, dryRun = false }) {
    return this._dry(dryRun, () => {
      const { loc } = this._textClip(segId), seg = loc.seg;
      const mine = clipExtras(this.content, seg, 'effects').filter(x => x.material.type === 'text_shape');
      if (!asset && !mine.length) throw new Error(`segment ${segId} has no text bubble; nothing changed`);
      if (asset && mine.length === 1 && (mine[0].material.resource_id || mine[0].material.effect_id) === (asset.material.resource_id || asset.material.effect_id)) return { segmentId: segId, changed: false, textBubble: short(mine[0].material.name, 80) || mine[0].id };
      const old = this._takeTextExtras(seg, 'text_shape', 'text bubble');
      const newId = asset ? this._addTextExtra(seg, asset.material, 1, old.at) : undefined;
      return { segmentId: segId, changed: true, textBubble: asset ? short(asset.material.name, 80) || newId : null, ...(newId && { materialId: newId }), ...(old.names.length && { removed: old.names }),
        warnings: [`UNVERIFIED: no real project with a bubble was available to copy the layout from; open the project in CapCut and check that the bubble ${asset ? 'shows' : 'is gone'}`] };
    });
  }

  // ---------- edit the words of a text clip ----------
  // Only the target clip changes: a text material shared with another clip is copied for this clip first (ownText). Length,
  // timing and every style setting stay; see "editing text" above for how the style ranges follow the new text.
  _setText(seg, c, next) {
    const before = findMat(this.content, seg.material_id)[1], own = ownText(this.content, { seg });
    const cc = JSON.parse(own.content); cc.text = next.text; if (next.styles) cc.styles = next.styles;
    const wasBase = typeof own.base_content === 'string' && own.base_content !== '' && own.base_content === own.content;
    own.content = JSON.stringify(cc);
    if (wasBase) own.base_content = own.content;
    return { copied: own !== before, ...syncTextFields(own, c.text, next.text) };
  }
  // all the text of a clip becomes `text`
  editText(segId, text) {
    if (typeof segId !== 'string') throw new Error('segmentId must be a string');
    checkTextArg(text, 'text');
    const { seg } = locate(this.content, segId), { c } = textOf(this.content, seg);
    if (c.text === text) return { segmentId: segId, changed: false, text: cut(text, 200), message: 'the text is already exactly this; nothing changed' };
    const next = respliced(c, [{ start: 0, end: Array.from(c.text).length, with: text }]);
    const r = this._setText(seg, c, next);
    return { segmentId: segId, changed: true, before: cut(c.text, 200), text: cut(text, 200), length: next.length, styles: next.styles ? next.styles.length : 0,
      ...(r.copied && { ownCopyMade: true }), ...(r.mirrored.length && { mirroredFields: r.mirrored }), ...(r.wordTimingsCleared && { wordTimingsCleared: true }) };
  }
  // replace every `find` in the text clips of this timeline (or just `segmentId`); dryRun lists what would change and changes nothing
  replaceText(find, replace, { segmentId, caseSensitive = true, dryRun = false, limit = 1000 } = {}) {
    checkTextArg(find, 'find'); checkTextArg(replace, 'replace', { allowEmpty: true });
    if (segmentId != null && typeof segmentId !== 'string') throw new Error('segmentId must be a string');
    if (!Number.isInteger(limit) || limit < 1) throw new Error('limit must be a whole number of at least 1');
    const targets = [];
    if (segmentId != null) { const { ti, seg } = locate(this.content, segmentId); targets.push({ ti, seg }); }
    else for (const [ti, tr] of this.content.tracks.entries()) for (const seg of isPlain(tr) && Array.isArray(tr.segments) ? tr.segments : []) if (isPlain(seg) && findMat(this.content, seg.material_id)[0] === 'texts') targets.push({ ti, seg });
    const plan = []; let total = 0, partial = 0, unreadable = 0;
    for (const { ti, seg } of targets) {
      let c; try { c = textOf(this.content, seg).c; } catch (e) { if (segmentId != null) throw e; unreadable++; continue; }
      const f = findMatches(c.text, find, caseSensitive); partial += f.partial;
      f.matches = f.matches.filter(x => x.found !== replace);   // already says that: not a change
      if (!f.matches.length) continue;
      total += f.matches.length;
      if (total > limit) throw new Error(`more than ${limit} matches; narrow it down (segmentId) or raise limit; nothing changed`);
      const next = respliced(c, f.matches.map(x => ({ start: x.start, end: x.end, with: replace })));
      if (!next.text) throw new Error(`replacing would leave segment ${seg.id} with no text at all; nothing changed. Delete the clip instead`);
      if (next.text.length > MAX_EDIT_TEXT) throw new Error(`segment ${seg.id} would end up with more than ${MAX_EDIT_TEXT} characters; nothing changed`);
      plan.push({ ti, seg, c, next, n: f.matches.length });
    }
    const info = { find, replace, caseSensitive, dryRun: !!dryRun, replacements: total, segmentsChanged: plan.length, ...(partial && { skippedPartialCharacter: partial }), ...(unreadable && { skippedUnreadableText: unreadable }),
      segments: plan.slice(0, 50).map(x => ({ segmentId: x.seg.id, track: x.ti, matches: x.n, before: cut(x.c.text, 120), after: cut(x.next.text, 120) })), ...(plan.length > 50 && { segmentsListed: 50 }) };
    if (!total) return { ...info, changed: false, message: `no match for ${JSON.stringify(cut(find, 60))} in ${segmentId != null ? 'that clip' : 'the text clips of this timeline'}; nothing changed${partial ? ` (${partial} match(es) skipped because they cut through one visible character)` : ''}` };
    if (dryRun) return { ...info, changed: false };
    let copies = 0; const cleared = [];
    for (const x of plan) { const r = this._setText(x.seg, x.c, x.next); if (r.copied) copies++; if (r.wordTimingsCleared) cleared.push(x.seg.id); }
    return { ...info, changed: true, ...(copies && { ownCopiesMade: copies }), ...(cleared.length && { wordTimingsCleared: cleared }) };
  }

  // ---------- templates (CC-127) ----------
  // The slots of a project used as a template: every plain video, image and audio clip, and every text clip, of this timeline.
  // Numbers run in timeline order (start, then track, then id), separately for media and for text, so they stay the same for as long as the clips do.
  templateSlots() {
    const media = [], texts = [], c = this.content;
    for (const [ti, tr] of (c.tracks || []).entries()) for (const seg of isPlain(tr) && Array.isArray(tr.segments) ? tr.segments : []) {
      if (!isPlain(seg) || !isPlain(seg.target_timerange)) continue;
      const [key, m] = findMat(c, seg.material_id);
      const at = seg.target_timerange.start || 0, dur = seg.target_timerange.duration || 0;
      if ((tr.type === 'video' && key === 'videos') || (tr.type === 'audio' && key === 'audios')) {
        const kind = tr.type === 'audio' ? 'audio' : m.type === 'photo' ? 'image' : 'video';
        const spd = typeof seg.speed === 'number' && seg.speed > 0 ? seg.speed : 1;
        media.push({ segmentId: seg.id, track: ti, kind, atSec: sec3(at), durSec: sec3(dur), ...(kind !== 'image' && { sourceDurSec: sec3(m.duration), srcStartSec: sec3(seg.source_timerange?.start || 0), srcUseSec: sec3(typeof seg.source_timerange?.duration === 'number' ? seg.source_timerange.duration : Math.round(dur * spd)), speed: spd }),
          file: path.basename(String(m.path || '').replace(/\\/g, '/')) || null, _at: at });
      } else if (tr.type === 'text' && key === 'texts') {
        let text = null; try { text = textOf(c, seg).c.text; } catch {}
        if (text !== null) texts.push({ segmentId: seg.id, track: ti, atSec: sec3(at), durSec: sec3(dur), text: cut(text, 200), _at: at });
      }
    }
    const order = (a, b) => a._at - b._at || a.track - b.track || (a.segmentId < b.segmentId ? -1 : a.segmentId > b.segmentId ? 1 : 0);
    const number = l => l.sort(order).map((x, i) => { const { _at, ...rest } = x; return { slot: i + 1, ...rest }; });
    return { mediaSlots: number(media), textSlots: number(texts) };
  }
  // Fill slots: media = [{ slot | segmentId, file }], texts = [{ slot | segmentId, text }]. Every item is checked and every problem listed;
  // nothing changes when there is one. A file longer than the clip's source range is simply cut to it (the clip keeps its length); a shorter one is refused.
  // Call inside edit().
  fillTemplate(media = [], texts = []) {
    if (!Array.isArray(media) || !Array.isArray(texts)) throw new Error('media and texts must be lists');
    const { mediaSlots, textSlots } = this.templateSlots(), problems = [], seen = new Set();
    const resolve = (item, slots, what, i) => {
      if (!isPlain(item)) { problems.push(`${what} item ${i + 1}: not an object`); return null; }
      const hasSlot = item.slot !== undefined && item.slot !== null, hasId = item.segmentId !== undefined && item.segmentId !== null;
      if (hasSlot === hasId) { problems.push(`${what} item ${i + 1}: give exactly one of slot and segmentId`); return null; }
      const s = hasSlot ? slots.find(x => x.slot === item.slot) : slots.find(x => x.segmentId === item.segmentId);
      if (!s) { problems.push(`${what} item ${i + 1}: no ${what} slot ${hasSlot ? item.slot : `for clip ${item.segmentId}`} (see list_slots)`); return null; }
      if (seen.has(`${what}:${s.segmentId}`)) { problems.push(`${what} slot ${s.slot} is given twice`); return null; }
      seen.add(`${what}:${s.segmentId}`);
      return s;
    };
    const plan = [];
    media.forEach((it, i) => { const s = resolve(it, mediaSlots, 'media', i); if (s) plan.push({ s, it, what: 'media' }); });
    texts.forEach((it, i) => { const s = resolve(it, textSlots, 'text', i); if (s) plan.push({ s, it, what: 'text' }); });
    const filled = [], warnings = [];
    for (const { s, it, what } of plan) {
      try {
        if (what === 'text') {
          if (typeof it.text !== 'string') throw new Error('text must be a string');
          const r = this.editText(s.segmentId, it.text);
          filled.push({ type: 'text', slot: s.slot, segmentId: s.segmentId, changed: r.changed, before: s.text, text: cut(it.text, 200) });
        } else {
          const info = inspectMedia(it.file);   // a missing, unreadable or unsafe file is refused here with its own message
          if (info.kind !== s.kind) throw new Error(`media slot ${s.slot} is ${s.kind === 'image' ? 'an image' : 'a ' + s.kind} clip but the file is ${info.kind === 'image' ? 'an image' : 'a ' + info.kind}; use a file of the same kind`);
          const r = this.replaceMedia(s.segmentId, it.file);
          const e = { type: s.kind, slot: s.slot, segmentId: s.segmentId, file: path.basename(it.file), slotDurSec: s.durSec };
          if (s.kind !== 'image') {
            const need = Math.round((s.srcStartSec + s.srcUseSec) * US);   // the same quantity replaceMedia checks: the clip's source range (source_timerange), not slot length x speed
            if (info.durationUs > need + 50000) { e.trimmed = true; e.fileDurSec = sec3(info.durationUs); e.note = `the file is longer than the slot; only ${s.srcUseSec} s of it from ${s.srcStartSec} s is used, the clip keeps its length`; }
          }
          filled.push(e);
          for (const w of r.warnings || []) warnings.push(`media slot ${s.slot}: ${w}`);
        }
      } catch (e) { problems.push(`${what} slot ${s.slot} (clip ${s.segmentId}): ${e.message}`); }
    }
    if (problems.length) throw new Error(`nothing was changed; ${problems.length} problem${problems.length === 1 ? '' : 's'}:\n- ${problems.join('\n- ')}`);
    if (!plan.length) throw new Error('nothing to fill: give at least one media or text item');
    const done = new Set(plan.map(p => p.s.segmentId));
    return { filled, warnings, unfilled: { media: mediaSlots.filter(x => !done.has(x.segmentId)).map(x => ({ slot: x.slot, segmentId: x.segmentId, kind: x.kind, file: x.file })),
      texts: textSlots.filter(x => !done.has(x.segmentId)).map(x => ({ slot: x.slot, segmentId: x.segmentId, text: x.text })) } };
  }

  // ---------- edit existing segments ----------
  // clip extras (see the helpers above); a clip is named by its segment id
  clipExtras(segId, key) { return clipExtras(this.content, segId, key); }
  attachExtra(segId, key, material) { return attachExtra(this.content, segId, key, material); }
  replaceExtra(segId, id, change, opts) { return replaceExtra(this.content, segId, id, change, opts); }
  removeExtra(segId, id, opts) { return removeExtra(this.content, segId, id, opts); }
  findReferences(id) { return findReferences(this.content, id); }
  danglingExtraRefs(segId) { return danglingExtraRefs(this.content, segId); }
  unreferencedMaterials() { return unreferencedMaterials(this.content); }
  deleteMaterialIfUnreferenced(id, opts) { return deleteMaterialIfUnreferenced(this.content, id, opts); }
  usedAssets() { return usedAssets(this.content); }
  // copy an asset of a clip in `source` (a CapCutDraft, only read) onto a clip of this one; fresh ids, see copyAsset
  copyAssetFrom(source, fromSeg, assetId, toSeg) {
    const r = copyAsset(source.content, fromSeg, assetId, this.content, toSeg);
    if (r.trimmedToSec !== undefined) this._recalcDuration();   // a shorter sound shortens its clip
    return r;
  }
  // Copy whole clips of `source` (another session, or this one) into this timeline; see copySegments. Call inside edit().
  copySegmentsFrom(source, segmentIds, opts = {}) {
    return copySegments(source.content, segmentIds, this.content, opts);
  }
  // ---------- detach audio (CC-027) ----------
  // Put a video clip's sound on an audio track, then mute the video clip. Evidence B: of 35 real timelines, 219 audio
  // materials are `extract_music` (CapCut's type for sound taken from a video) but none points at the file of a video clip
  // with the same source range, so no real detached pair was seen. The new clip is therefore built like add_audio builds
  // one (audio template, material type extract_music, path and length of the video file) and gets the video clip's timing,
  // source range, speed (the speed material is cloned, a speed curve with it), volume, volume keyframes and fade.
  // CapCut mutes a clip with volume 0 (126 of 209 real video clips have exactly 0, 82 have 1; no other mute flag exists on
  // a clip), so the video keeps its picture and gets volume 0; its volume keyframes move to the audio clip. The video's
  // fade is copied and left where it is (it does nothing on a muted clip). Other sound settings (beats, audio effects,
  // channel mappings, loudness, vocal separation) are not carried; a warning names them. A clip on a muted video track is refused (the
  // sound would become audible); muted audio tracks are never reused for the new clip. The video clip may be in a group
  // and stays there (only its volume changes); the new clip is never grouped. Call inside edit(), or with dryRun.
  detachAudio(segId, { dryRun = false } = {}) {
    if (typeof segId !== 'string' || !segId) throw new Error('segmentId must be a clip id');
    return this._dry(dryRun, () => {
      const c = this.content, { tr, s } = this._find(segId), what = `segment ${segId}`, warnings = [];
      if (tr.type !== 'video') throw new Error(`${what} is on a ${tr.type} track; only a video clip has sound to detach`);
      const [key, vm] = findMat(c, s.material_id);
      if ((typeof s.raw_segment_id === 'string' && s.raw_segment_id) || key === 'drafts' || clipExtras(c, s).some(x => x.key === 'drafts')) throw new Error(`${what} is a compound clip; detach the audio of the clips inside it`);
      if (!vm || key !== 'videos') throw new Error(`${what} is not a plain video clip (its material is in materials.${key ?? 'nowhere'})`);
      if (vm.type === 'photo') throw new Error(`${what} is an image; it has no sound`);
      if (s.reverse === true) throw new Error(`${what} is reversed; detaching the audio of a reversed clip is not supported (the sound would play forwards)`);
      const t = s.target_timerange, st = s.source_timerange;
      if (!isPlain(t) || !Number.isSafeInteger(t.start) || !Number.isSafeInteger(t.duration) || !(t.duration > 0) || t.start < 0) throw new Error(`${what} has no valid time range`);
      if (!Number.isSafeInteger(t.start + t.duration)) throw new Error(`${what} has a time range that is out of range`);
      // a muted video track would make the detached sound audible: refuse (bit 0 of the track attribute; for the main track also config.video_mute)
      if (((tr.attribute | 0) & 1) || (c.tracks.indexOf(tr) === 0 && c.config?.video_mute === true)) throw new Error(`${what} is on a muted video track; detaching its sound would make it audible. Unmute the track first (capcut_set_track)`);
      if (!isPlain(st) || !Number.isSafeInteger(st.start) || !Number.isSafeInteger(st.duration) || !(st.duration > 0)) throw new Error(`${what} has no valid source range`);
      if (typeof vm.path !== 'string' || !vm.path) throw new Error(`${what} has no media file path`);
      // does the file have sound? the project's own flag first, then the file
      if (vm.has_audio === false) throw new Error(`${what} has no audio stream (the project marks its media as silent), so there is no sound to detach`);
      let probed = null;
      try { probed = inspectMedia(vm.path); } catch (e) { probed = null; if (vm.has_audio !== true) throw new Error(`cannot tell whether ${what} has sound: its project entry does not say and the file could not be checked (${e.message})`); }
      if (probed && !probed.hasAudio) throw new Error(`${what} has no audio stream (checked the file), so there is no sound to detach`);
      if (!probed) warnings.push('the media file could not be checked; the project says the video has sound, so it was detached on that basis');
      // the sound pieces of the clip
      const extras = clipExtras(c, s), speedX = extras.find(x => x.key === 'speeds'), fadeX = extras.filter(x => x.key === 'audio_fades');
      if (fadeX.length > 1) throw new Error(`${what} has ${fadeX.length} fades; remove the extra ones first`);
      const notCarried = [...new Set(extras.filter(x => /^(beats|audio_effects|sound_channel_mappings|loudnesses|vocal_separations|audio_balances|voice|.*audio.*)/.test(x.key) && x.key !== 'audio_fades' && x.key !== 'speeds').map(x => x.key))];
      if (notCarried.length) warnings.push(`not carried to the audio clip: ${notCarried.join(', ')}`);
      const kfs = objs(s.common_keyframes), volKf = kfs.filter(g => g.property_type === 'KFTypeVolume');
      if (kfs.length > volKf.length) warnings.push('picture keyframes (position, scale ...) stay on the video clip; only volume keyframes go to the audio clip');
      if (s.volume === 0 && !volKf.length) warnings.push('the video clip was already muted (volume 0); the audio clip plays at the same volume (0), so it is silent too');
      // an audio clip of the same file and source range already on an audio track
      const audioMats = new Map(objs(c.materials?.audios).map(m => [m.id, m]));
      for (const tk of c.tracks) if (tk.type === 'audio') for (const o of tk.segments || []) {
        const om = audioMats.get(o?.material_id);
        if (om && om.path === vm.path && o.source_timerange?.start === st.start && o.source_timerange?.duration === st.duration) { warnings.push(`there already is an audio clip of this file with the same source range (${o.id}); the sound may already be detached`); break; }
      }
      const tpl = this.templates().audio;
      if (!tpl) throw new Error('no audio template available; set CAPCUT_TEMPLATE_DRAFT to a draft that contains one');
      // which track: the first audio track that is free for the whole span, else a new one
      const a = t.start, b = t.start + t.duration;
      let ti = c.tracks.findIndex(x => x.type === 'audio' && Array.isArray(x.segments) && !((x.attribute | 0) & 1) && !x.segments.some(o => o?.target_timerange && o.target_timerange.start < b && a < o.target_timerange.start + o.target_timerange.duration));
      const created = ti < 0;
      if (created) ti = this.addTrack('audio');
      const track = c.tracks[ti];
      // material
      const mk = idMaker(c);
      const mat = clone(tpl.mat); mat.id = mk(); mat.type = 'extract_music'; mat.path = vm.path; mat.name = path.basename(vm.path);
      mat.duration = typeof vm.duration === 'number' && vm.duration > 0 ? vm.duration : (probed?.durationUs ?? st.start + st.duration);
      for (const k of ['music_id', 'effect_id', 'resource_id', 'source_from']) if (typeof mat[k] === 'string') mat[k] = '';
      for (const k of ['local_material_id', 'origin_material_id', 'local_id', 'request_id', 'aigc_history_id', 'aigc_item_id']) if (k in mat) mat[k] = '';
      this._mats('audios').push(mat);
      // extras: the template's, with the speed material of the video clip in place of its own
      const refs = [];
      for (const { k, m } of tpl.refs) {
        if (k === 'speeds') { if (!speedX) refs.push(addMaterial(c, k, m, mk).id); continue; }
        refs.push(addMaterial(c, k, m, mk).id);
      }
      if (speedX) refs.unshift(copyMaterialTree(c, speedX.id, c, mk).id);
      else if (!tpl.refs.some(r => r.k === 'speeds')) refs.unshift(addMaterial(c, 'speeds', { type: 'speed', mode: 0, speed: typeof s.speed === 'number' ? s.speed : 1, curve_speed: null }, mk).id);
      let fadeCopied = false;
      if (fadeX.length) {
        const f = fadeX[0].material;
        if ((f.fade_in_duration || 0) > 0 || (f.fade_out_duration || 0) > 0) {
          let at = 0; while (at < refs.length && ['speeds', 'placeholder_infos'].includes(findMat(c, refs[at])[0])) at++;
          refs.splice(at, 0, copyMaterialTree(c, fadeX[0].id, c, mk).id); fadeCopied = true;
        }
      }
      const seg = clone(tpl.seg);
      seg.id = mk(); seg.material_id = mat.id; seg.extra_material_refs = refs;
      seg.target_timerange = { start: t.start, duration: t.duration }; seg.source_timerange = { start: st.start, duration: st.duration };
      seg.speed = typeof s.speed === 'number' ? s.speed : 1; seg.is_tone_modify = typeof s.is_tone_modify === 'boolean' ? s.is_tone_modify : false; seg.volume = typeof s.volume === 'number' ? s.volume : 1;
      seg.clip = null; seg.visible = true; seg.group_id = ''; delete seg.reverse;
      seg.common_keyframes = clone(volKf);
      freshIdsIn(seg, mk);
      seg.render_index = this._nextRender(); seg.track_render_index = ti;
      if (typeof track.attribute === 'number' && 'track_attribute' in seg) seg.track_attribute = track.attribute;
      track.segments.push(seg);
      track.segments.sort((x, y) => x.target_timerange.start - y.target_timerange.start);
      // mute the video clip
      const wasVolume = s.volume;
      s.volume = 0;
      if (volKf.length) s.common_keyframes = kfs.filter(g => g.property_type !== 'KFTypeVolume');
      this.content.duration = Math.max(this.content.duration || 0, b);
      return { segmentId: seg.id, videoSegmentId: segId, trackIndex: ti, trackCreated: created, atSec: +(t.start / US).toFixed(6), durSec: +(t.duration / US).toFixed(6),
        sourceStartSec: +(st.start / US).toFixed(6), speed: seg.speed, volume: seg.volume, videoVolumeWas: wasVolume ?? 1, videoVolume: 0, fadeCopied, volumeKeyframesMoved: volKf.reduce((n, g) => n + objs(g.keyframe_list).length, 0),
        ...(warnings.length && { warnings }) };
    });
  }
  // ---------- noise reduction (CC-106, see denoise.js) ----------
  // Point one clip at a cleaned copy of its file (or back at the original). Only the path changes: the sound has the same
  // timing and length and the picture is the same stream, so trim, speed, cut-out, stabilization, effects and keyframes all
  // stay, which is why this is not replaceMedia. A material another clip uses is copied first. A library sound loses its
  // library ids (CapCut would fetch the library file again); every changed field is remembered in the record beside the copy.
  // The cleaned file is written here, not at save (other tools read it in the same session); the timeline only on save.
  // Call inside edit(), or with dryRun.
  reduceNoise(segId, { strength, restore = false, dryRun = false } = {}) {
    if (typeof segId !== 'string' || !segId) throw new Error('segmentId must be a clip id');
    if (restore && strength !== undefined) throw new Error('give strength or restore, not both');
    const power = strength ?? DENOISE.strength;
    if (!restore && !(Number.isInteger(power) && power >= 1 && power <= 100)) throw new Error('strength must be a whole number from 1 to 100');
    const c = this.content, { tr, s } = this._find(segId), what = `segment ${segId}`, warnings = [];
    if (tr.type !== 'video' && tr.type !== 'audio') throw new Error(`${what} is on a ${tr.type} track; only video and audio clips have sound`);
    const [key, old] = findMat(c, s.material_id);
    if (key === 'drafts' || clipExtras(c, s).some(x => x.key === 'drafts')) throw new Error(`${what} is a compound clip; clean the clips inside it`);
    if (!old || key !== (tr.type === 'audio' ? 'audios' : 'videos')) throw new Error(`${what} is not a plain ${tr.type} clip`);
    if (old.type === 'photo') throw new Error(`${what} is an image; it has no sound`);
    if (tr.type === 'video' && old.has_audio === false) throw new Error(`${what} has no sound (the project marks its media as silent)`);
    if (s.reverse === true) throw new Error(`${what} is reversed: CapCut plays its own reversed file, which this tool cannot clean`);
    if (typeof old.path !== 'string' || !old.path) throw new Error(`${what} has no media file path`);
    const abs = resolveStored(old.path, this.dir).abs, record = readRecord(abs, this.dir);
    if (!record && abs && path.basename(path.dirname(abs)) === DENOISE.dir) throw new Error(`${what} already plays a cleaned file whose record (${path.basename(abs)}.json) is missing, unreadable or does not match it, so it is not cleaned again; restore the original with capcut_replace_media or capcut_undo`);
    const source = record ? record.source : old.path, sourceAbs = resolveStored(source, this.dir).abs;
    if (restore && !record) return { segmentId: segId, changed: false, message: `${what} already plays its original file` };
    if (!sourceAbs || !fs.existsSync(sourceAbs)) throw new Error(`the original file of ${what} is missing: ${source}; nothing was changed`);
    let target, result;
    const AUDIO_TYPES = ['music', 'extract_music', 'record', 'sound', 'video_original_sound', 'text_to_audio', 'text_reading'];
    // only the fields this tool itself changes are taken from the record, and only as text
    const fields = ['local_material_id', 'origin_material_id', 'local_id', 'request_id', ...(key === 'audios' ? ['type', 'music_id', 'effect_id', 'resource_id', 'source_from', 'music_source', 'category_id'] : [])];
    const stored = record?.materials?.[old.id] ?? Object.values(record?.materials || {})[0];
    const saved = Object.fromEntries(fields.filter(k => typeof stored?.[k] === 'string' && stored[k].length <= 500 && typeof old[k] === 'string' && (k !== 'type' || AUDIO_TYPES.includes(stored[k]))).map(k => [k, stored[k]]));
    if (restore) {
      target = source;
      result = { restored: true };
    } else {
      const p = planDenoise(sourceAbs, this.dir, { kind: tr.type === 'audio' ? 'audio' : 'video', strength: power, minSec: (old.duration || 0) / 1e6, stored: source });
      if (p.exists && p.out.replace(/\\/g, '/') === old.path) return { segmentId: segId, changed: false, strength: power, file: old.path, message: `${what} is already cleaned at strength ${power}` };
      if (!p.noise.pause) warnings.push('no pause without speech was found (at least 0.4 s, 10 dB quieter than the loud parts), so the noise could not be sampled: the reduction is weaker and may touch the voice; listen to it');
      if (p.info.dropped > 0 && tr.type === 'video') warnings.push('the cleaned video keeps the picture and the first sound stream only (other streams such as extra sound tracks or timecode are left out)');
      if (clipExtras(c, s, 'vocal_separations').some(x => (x.material.choice ?? 0) !== 0 || !!x.material.production_path)) warnings.push('the clip has CapCut\'s vocal separation on, which plays a file CapCut made from the old sound; turn it off and on again in CapCut');
      if (tr.type === 'video') {
        const det = this._detachedAudio({ tr, s, m: old });
        if (det) warnings.push(`the sound of this clip is also on audio clip ${det}; clean that clip too (this changes only the video clip)`);
        if (s.volume === 0) warnings.push('the clip is muted, so the change is not heard until its volume is raised');
      }
      target = p.out.replace(/\\/g, '/');
      result = { strength: power, noiseReductionDb: p.settings.nr, ...(record && { previousStrength: record.strength }) };
      if (dryRun) return { segmentId: segId, dryRun: true, changed: true, ...result, file: target, source, estimatedBytes: p.exists ? 0 : p.bytes, noiseBeforeDb: levelOf(p.db, p.noise.quiet), ...(warnings.length && { warnings }) };
      const measured = makeDenoised(p);
      Object.assign(result, measured, { reusedFile: p.exists });
      if (!(measured.noiseAfterDb <= measured.noiseBeforeDb - 1)) warnings.push('the measured noise is hardly lower; this file may have little steady noise');
    }
    if (dryRun) return { segmentId: segId, dryRun: true, changed: true, ...result, file: target, source, ...(warnings.length && { warnings }) };
    // the material: this clip's own, in place; a copy when another clip uses it
    const others = [];
    for (const t of c.tracks || []) for (const x of t.segments || []) if (x !== s && x.material_id === old.id) others.push(x);
    let nm = old;
    if (others.length) {
      nm = clone(old); nm.id = idMaker(c)();
      if (old.material_id === old.id) nm.material_id = nm.id;
      const fadeOf = seg => clipExtras(c, seg).find(x => x.key === 'audio_fades')?.material;
      if (key === 'videos' && 'audio_fade' in nm) {
        const mine = fadeOf(s);
        nm.audio_fade = mine ? clone(mine) : null;
        if (old.audio_fade && mine && old.audio_fade.id === mine.id) { const f = fadeOf(others[0]); old.audio_fade = f ? clone(f) : null; }
      }
      c.materials[key].splice(c.materials[key].indexOf(old) + 1, 0, nm);
      s.material_id = nm.id;
    }
    const before = old.path, swap = o => { for (const k of Object.keys(o)) { if (o[k] === before) o[k] = target; else if (o[k] && typeof o[k] === 'object') swap(o[k]); } };
    swap(nm);
    if (restore) Object.assign(nm, saved);
    else {
      const was = { ...saved };
      for (const k of fields) {
        const v = k === 'type' ? 'extract_music' : '';
        if (typeof nm[k] === 'string' && nm[k] !== v) { if (!(k in was)) was[k] = nm[k]; nm[k] = v; }
      }
      const out = resolveStored(target, this.dir).abs, cur = readRecord(out, this.dir);
      writeRecord(out, { source, strength: power, materials: { ...cur?.materials, [nm.id]: was } });
      warnings.push('UNVERIFIED in CapCut: that it plays the cleaned file from the project\'s Resources folder and keeps the path when it saves');
    }
    return { segmentId: segId, changed: true, ...result, file: nm.path, source, materialId: nm.id, sharedWith: others.map(x => x.id), ...(warnings.length && { warnings }) };
  }
  // ---------- text to speech (CC-125, see speech.js) ----------
  // One clip of speech made by macOS `say`, or one per caption of a text track (placed at that caption's start). The WAV files are
  // written here, at once (not at save), into <project>/Resources/mcp_speech with fresh names every run; capcut_undo / capcut_discard
  // leave them. A line whose speech is longer than its caption, or runs into the next line's speech, is REPORTED with the overrun;
  // with fitRate it is sped up (pitch kept) by at most that factor, and still reported if it does not fit. Speech is never cut.
  // Without trackIndex the clips go on new audio tracks (a second one only where speech overlaps); with trackIndex they go on that
  // audio track, and any overlap (with its clips or between lines) is refused. Call inside edit(), or with dryRun.
  speak({ text, captionTrack, voice, rate, atUs = 0, trackName, trackIndex, fitRate, dryRun = false } = {}) {
    const hasText = text !== undefined && text !== null, hasCaps = captionTrack !== undefined && captionTrack !== null;
    if (hasText === hasCaps) throw new Error('give either text or captionTrack (the index of a text track), not both and not neither');
    if (hasCaps && atUs) throw new Error('atSec is for text; with captionTrack each line starts where its caption starts');
    if (rate !== undefined && !(Number.isInteger(rate) && rate >= SPEECH.rateMin && rate <= SPEECH.rateMax)) throw new Error(`rate must be a whole number of words per minute from ${SPEECH.rateMin} to ${SPEECH.rateMax}`);
    if (fitRate !== undefined && !(typeof fitRate === 'number' && fitRate >= 1 && fitRate <= SPEECH.fitMax)) throw new Error(`fitRate must be a number from 1 to ${SPEECH.fitMax} (the most a line may be sped up)`);
    if (trackIndex != null) {
      const tr = this.content.tracks[trackIndex];
      if (!tr) throw new Error(`no track at index ${trackIndex}`);
      if (tr.type !== 'audio') throw new Error(`track ${trackIndex} is a ${tr.type} track; speech goes on an audio track`);
    }
    const skipped = [], warnings = [];
    let lines;
    if (hasText) {
      if (typeof text !== 'string') throw new Error('text must be a string');
      if (text.length > SPEECH.maxChars * 4) throw new Error(`the text is too long (at most ${SPEECH.maxChars} characters)`);
      const t = cleanSpeech(text);
      if (!t) throw new Error('there is nothing to speak: the text is empty (or only emoji and symbols that a voice cannot read)');
      if (t.length > SPEECH.maxChars) throw new Error(`the text is too long: ${t.length} characters, at most ${SPEECH.maxChars}; split it, or put it in captions`);
      lines = [{ text: t, startUs: atUs, durUs: null }];
    } else {
      if (!Number.isInteger(captionTrack)) throw new Error('captionTrack must be a track index');
      const { clips, unreadable } = this.captionsOf(captionTrack);
      skipped.push(...unreadable);
      lines = [];
      for (const c of clips) {
        const t = cleanSpeech(c.text);
        if (!t) { skipped.push({ segmentId: c.segmentId, reason: 'nothing to speak (empty, or only emoji and symbols)' }); continue; }
        if (t.length > SPEECH.maxLineChars) throw new Error(`the caption at ${+(c.startUs / US).toFixed(3)} s has ${t.length} characters; at most ${SPEECH.maxLineChars} per caption; nothing was changed`);
        lines.push({ text: t, startUs: c.startUs, durUs: c.durUs, segmentId: c.segmentId });
      }
      if (!lines.length) throw new Error(`track ${captionTrack} has no caption with speakable text; nothing was changed`);
      if (lines.length > SPEECH.maxLines) throw new Error(`the track has ${lines.length} captions; at most ${SPEECH.maxLines} per call; nothing was changed`);
      const total = lines.reduce((n, l) => n + l.text.length, 0);
      if (total > SPEECH.maxTotalChars) throw new Error(`the captions hold ${total} characters; at most ${SPEECH.maxTotalChars} per call; nothing was changed`);
    }
    lines.forEach((l, i) => { l.nextUs = lines.slice(i + 1).map(x => x.startUs).find(x => x > l.startUs); });
    const voices = listVoices(), v = chooseVoice(voices, voice);
    const lang = languageWarning(v, lines.map(l => l.text).join(' '));
    if (lang) warnings.push(lang);
    const secOf = us => Math.round(us / 1000) / 1000;
    const window = l => { const w = [l.durUs, l.nextUs !== undefined ? l.nextUs - l.startUs : null].filter(x => x > 0); return w.length ? Math.min(...w) / US : 0; };
    if (dryRun) {
      const wpm = rate || 175;
      return { dryRun: true, voice: v ? v.name : 'system default', rate: rate ?? 'system default', voices: voices.map(x => `${x.name} (${x.lang})`), lineCount: lines.length,
        characters: lines.reduce((n, l) => n + l.text.length, 0), ...(skipped.length && { skipped }), ...(warnings.length && { warnings }),
        lines: lines.slice(0, 50).map((l, i) => { const est = Math.round(l.text.split(' ').length / wpm * 60 * 10) / 10; return { line: i + 1, startSec: secOf(l.startUs), ...(l.durUs && { captionSec: secOf(l.durUs) }), estimatedSec: est, ...(l.durUs && est > l.durUs / US && { likelyOverrun: true }) }; }),
        note: 'estimatedSec is a guess from the word count; the real length is measured when the speech is made' };
    }
    const made = synthesize(lines.map(l => ({ text: l.text, windowSec: window(l) })), { projectDir: this.dir, voice: v, rate, fitRate });
    const files = made.map(m => m.file);
    const added = [];
    try {
      // lanes: one track, or a new one only where speech overlaps (never overlap on one track)
      const order = lines.map((l, i) => i).sort((a, b) => lines[a].startUs - lines[b].startUs || a - b), laneEnd = [], laneOf = [];
      const existing = trackIndex != null ? (this.content.tracks[trackIndex].segments || []).map(s => [s.target_timerange.start, s.target_timerange.start + s.target_timerange.duration]) : [];
      for (const i of order) {
        const a = lines[i].startUs, b = a + Math.round(made[i].durSec * US);
        if (trackIndex != null) {
          const hit = existing.find(([x, y]) => a < y && x < b);
          if (hit) throw new Error(`the speech at ${secOf(a)} s would overlap a clip on track ${trackIndex}; use another track (leave trackIndex out) or speed it up with fitRate; nothing was changed`);
          existing.push([a, b]); laneOf[i] = 0; continue;
        }
        let l = laneEnd.findIndex(e => e <= a);
        if (l < 0) { if (laneEnd.length >= SPEECH.maxLanes) throw new Error(`the speech overlaps so much that it would need more than ${SPEECH.maxLanes} tracks (around ${secOf(a)} s); speed it up with fitRate or shorten the captions; nothing was changed`); l = laneEnd.length; laneEnd.push(0); }
        laneEnd[l] = b; laneOf[i] = l;
      }
      const tracks = trackIndex != null ? [trackIndex] : laneEnd.map((_, l) => this.addTrack('audio', (trackName || 'Speech') + (l ? ` ${l + 1}` : '')));
      const results = lines.map((l, i) => {
        const durUs = Math.round(made[i].durSec * US);
        const r = this.addAudio(made[i].file, { atUs: l.startUs, durUs, trackIndex: tracks[laneOf[i]] });
        const over = l.durUs ? made[i].durSec - l.durUs / US : 0;
        const into = l.nextUs !== undefined ? (l.startUs + durUs - l.nextUs) / US : 0;
        const stripped = hasText ? undefined : l.text;
        added.push(r.segmentId);
        return { line: i + 1, segmentId: r.segmentId, ...(l.segmentId && { captionSegmentId: l.segmentId }), startSec: secOf(l.startUs), speechSec: Math.round(made[i].durSec * 1000) / 1000,
          ...(l.durUs && { captionSec: secOf(l.durUs) }), ...(made[i].fit > 1 && { speedUp: made[i].fit, unfittedSec: Math.round(made[i].rawSec * 1000) / 1000 }),
          ...(over > SPEECH.tolSec && { overrunSec: Math.round(over * 1000) / 1000 }), ...(into > SPEECH.tolSec && { overlapsNextSec: Math.round(into * 1000) / 1000 }),
          maxDb: Math.round(made[i].maxDb * 10) / 10, meanDb: Math.round(made[i].meanDb * 10) / 10, track: tracks[laneOf[i]], text: (stripped ?? l.text).slice(0, 60) };
      });
      const overruns = results.filter(r => r.overrunSec || r.overlapsNextSec).map(r => ({ line: r.line, startSec: r.startSec, ...(r.overrunSec && { overrunSec: r.overrunSec }), ...(r.overlapsNextSec && { overlapsNextSec: r.overlapsNextSec }) }));
      if (overruns.length) warnings.push(`${overruns.length} line(s) are longer than their caption or run into the next speech (see overruns); nothing was cut. Use fitRate (up to ${SPEECH.fitMax}), a faster rate, or shorter text`);
      if (made.some(m => m.fit > 1 && m.fit >= (fitRate || 0))) warnings.push('some lines were sped up as far as fitRate allows');
      warnings.push('UNVERIFIED in CapCut: that it plays these WAVs from the project\'s Resources folder');
      const last = Math.max(...results.map(r => r.startSec + r.speechSec));
      return { voice: v ? v.name : 'system default', ...(rate && { rate }), lines: results, tracks, totalSpeechSec: Math.round(made.reduce((n, m) => n + m.durSec, 0) * 1000) / 1000, endSec: Math.round(last * 1000) / 1000,
        files, ...(overruns.length && { overruns }), ...(skipped.length && { skipped }), ...(warnings.length && { warnings }) };
    } catch (e) { discardSpeech(files, path.join(this.dir, 'Resources', SPEECH.dir)); throw e; }
  }
  // ---------- background removal (CC-124, see cutout.js) ----------
  // Point one video or image clip at a copy of its file whose background is transparent (or back at the original). Only the path
  // changes: the copy has the same size, frame rate and length, so trim, speed, keyframes, effects and the sound all stay, which is
  // why this is not replaceMedia. A material another clip uses is copied first. The copy is written here, not at save; the
  // timeline only on save. Call inside edit(), or with dryRun.
  removeBackground(segId, { restore = false, dryRun = false } = {}) {
    if (typeof segId !== 'string' || !segId) throw new Error('segmentId must be a clip id');
    const c = this.content, { tr, s } = this._find(segId), what = `segment ${segId}`, warnings = [];
    if (tr.type !== 'video') throw new Error(`${what} is on a ${tr.type} track; only video and image clips have a background`);
    const [key, old] = findMat(c, s.material_id);
    if (key === 'drafts' || clipExtras(c, s).some(x => x.key === 'drafts')) throw new Error(`${what} is a compound clip; remove the background of the clips inside it`);
    if (!old || key !== 'videos') throw new Error(`${what} is not a plain video or image clip`);
    if (s.reverse === true) throw new Error(`${what} is reversed: CapCut plays its own reversed file, which this tool cannot cut out`);
    if (typeof old.path !== 'string' || !old.path) throw new Error(`${what} has no media file path`);
    const abs = resolveStored(old.path, this.dir).abs, record = readCutoutRecord(abs, this.dir);
    if (!record && abs && path.basename(path.dirname(abs)) === CUTOUT.dir) throw new Error(`${what} already plays a cut-out file whose record (${path.basename(abs)}.json) is missing, unreadable or does not match it, so it is not cut out again; restore the original with capcut_replace_media or capcut_undo`);
    const source = record ? record.source : old.path, sourceAbs = resolveStored(source, this.dir).abs;
    if (restore && !record) return { segmentId: segId, changed: false, message: `${what} already plays its original file` };
    if (!sourceAbs || !fs.existsSync(sourceAbs)) throw new Error(`the original file of ${what} is missing: ${source}; nothing was changed`);
    const kind = old.type === 'photo' ? 'image' : 'video';
    const fields = ['local_material_id', 'origin_material_id', 'local_id', 'request_id'];
    const stored = record?.materials?.[old.id] ?? Object.values(record?.materials || {})[0];
    const saved = Object.fromEntries(fields.filter(k => typeof stored?.[k] === 'string' && stored[k].length <= 500 && typeof old[k] === 'string').map(k => [k, stored[k]]));
    let target, result;
    if (restore) {
      target = source;
      result = { restored: true };
    } else {
      if (record) return { segmentId: segId, changed: false, file: old.path, source, message: `${what} already plays a copy with the background removed (use restore: true to go back)` };
      const p = planCutout(sourceAbs, this.dir, { kind, stored: source });
      if (!dryRun) cutoutSegmenter();
      else {
        const st = segmenterStatus();
        if (st === 'unavailable') warnings.push('the cut-out helper cannot be built or run on this machine (needs macOS 14 or newer and the Swift compiler from Xcode or its command line tools), so a real run would be refused');
        else if (st === 'will compile') warnings.push('the cut-out helper is not built yet; the first real run compiles it with swiftc (a few seconds, written to the tool\'s .build folder)');
      }
      if (p.info.variableRate) warnings.push('the file has a variable frame rate; the copy has a constant one, so frames are repeated or dropped where it varied');
      if (c.tracks.indexOf(tr) === 0) warnings.push('this clip is on the main track: nothing is below it, so the removed background shows black (only a clip placed above another one shows the layer below)');
      if (old.matting?.flag || clipExtras(c, s).some(x => /matting|cutout/i.test(x.key))) warnings.push('the clip already has CapCut\'s own cut-out turned on; turn it off in CapCut');
      if (kind === 'video' && s.volume === 0) warnings.push('the clip is muted; the sound in the copy is unchanged');
      target = p.out.replace(/\\/g, '/');
      result = { kind, frames: p.frames, estimatedSeconds: p.estimatedSeconds, estimatedBytes: p.exists ? 0 : p.estimatedBytes, freeBytes: p.freeBytes, ...(p.copies === 2 && { diskNote: 'the disk check counts the output size twice because the clip has sound: the picture is written first, then copied together with the sound' }), codec: kind === 'image' ? 'png (rgba)' : 'prores 4444 (ffprobe shows yuva444p12le)' };
      if (dryRun) return { segmentId: segId, dryRun: true, changed: true, ...result, file: target, source, ...(warnings.length && { warnings }) };
      const made = makeCutout(p);
      Object.assign(result, made);
      if (made.framesWithoutSubject > 0) warnings.push(`no subject was found in ${made.framesWithoutSubject} of ${made.framesCut} frames: the copy is fully transparent there`);
      if (made.framesAllSubject > 0) warnings.push(`${made.framesAllSubject} frames were judged to be all subject: the background is kept there`);
      warnings.push('the matte is made frame by frame at up to 960 px wide and scaled up, so edges are soft and can flicker; look at it in motion');
      warnings.push('UNVERIFIED in CapCut: that it plays the ProRes 4444 / PNG copy with its alpha channel and keeps the path when it saves');
    }
    if (dryRun) return { segmentId: segId, dryRun: true, changed: true, ...result, file: target, source, ...(warnings.length && { warnings }) };
    const others = [];
    for (const t of c.tracks || []) for (const x of t.segments || []) if (x !== s && x.material_id === old.id) others.push(x);
    let nm = old;
    if (others.length) {
      nm = clone(old); nm.id = idMaker(c)();
      if (old.material_id === old.id) nm.material_id = nm.id;
      if ('audio_fade' in nm) {
        const mine = clipExtras(c, s).find(x => x.key === 'audio_fades')?.material;
        nm.audio_fade = mine ? clone(mine) : null;
      }
      c.materials[key].splice(c.materials[key].indexOf(old) + 1, 0, nm);
      s.material_id = nm.id;
    }
    const before = old.path, swap = o => { for (const k of Object.keys(o)) { if (o[k] === before) o[k] = target; else if (o[k] && typeof o[k] === 'object') swap(o[k]); } };
    swap(nm);
    if (restore) Object.assign(nm, saved);
    else {
      const was = { ...saved };
      for (const k of fields) if (typeof nm[k] === 'string' && nm[k] !== '') { if (!(k in was)) was[k] = nm[k]; nm[k] = ''; }
      const out = resolveStored(target, this.dir).abs, cur = readCutoutRecord(out, this.dir);
      writeCutoutRecord(out, { source, kind, materials: { ...cur?.materials, [nm.id]: was } });
    }
    return { segmentId: segId, changed: true, ...result, file: nm.path, source, materialId: nm.id, sharedWith: others.map(x => x.id), ...(warnings.length && { warnings }) };
  }
  // ---------- upscale and flicker removal (CC-129, see enhance.js) ----------
  // A video or image clip is pointed at an ffmpeg-made copy of its file (bigger with lanczos, and/or with the brightness flicker
  // evened out) through replaceMedia, so a file shared with other clips stays as it is for them and trim, speed, effects, keyframes
  // and the sound stay. The copy has the clip's shape, and a clip's scale in CapCut is relative to the picture fitted into the
  // canvas, so it shows at the same size. UPSCALING ADDS NO REAL DETAIL. The copy is written here, not at save. Call inside
  // edit(), or with dryRun (nothing is written then).
  enhanceMedia(segId, { upscale, deflicker = false, deflickerFrames, sharpen = false, restore = false, dryRun = false } = {}) {
    if (typeof segId !== 'string' || !segId) throw new Error('segmentId must be a clip id');
    if (restore && (upscale !== undefined || deflicker || sharpen || deflickerFrames !== undefined)) throw new Error('give restore alone, or the enhancements, not both');
    if (upscale !== undefined && !(typeof upscale === 'number' && upscale >= ENHANCE.minFactor && upscale <= ENHANCE.maxFactor)) throw new Error(`upscale must be a factor from ${ENHANCE.minFactor} to ${ENHANCE.maxFactor} (2 or 3 are usual)`);
    if (deflickerFrames !== undefined && !(Number.isInteger(deflickerFrames) && deflickerFrames >= 2 && deflickerFrames <= 129)) throw new Error('deflickerFrames must be a whole number from 2 to 129');
    if (deflickerFrames !== undefined && !deflicker) throw new Error('deflickerFrames goes with deflicker');
    if (sharpen && upscale === undefined) throw new Error('sharpen goes with upscale');
    if (!restore && !deflicker && upscale === undefined) throw new Error('ask for at least one of upscale and deflicker');
    const c = this.content, { tr, s } = this._find(segId), what = `segment ${segId}`, warnings = [];
    if (tr.type !== 'video') throw new Error(`${what} is on a ${tr.type} track; only video and image clips can be enhanced`);
    const [key, old] = findMat(c, s.material_id);
    if (key === 'drafts' || clipExtras(c, s).some(x => x.key === 'drafts')) throw new Error(`${what} is a compound clip; enhance the clips inside it`);
    if (!old || key !== 'videos') throw new Error(`${what} is not a plain video or image clip`);
    if (s.reverse === true) throw new Error(`${what} is reversed: CapCut plays its own reversed file, which this tool cannot enhance`);
    if (typeof old.path !== 'string' || !old.path) throw new Error(`${what} has no media file path`);
    const kind = old.type === 'photo' ? 'image' : 'video';
    if (kind === 'image' && deflicker) throw new Error(`${what} is an image: there are no frames to compare, so deflicker is refused; use upscale`);
    const abs = resolveStored(old.path, this.dir).abs, record = readEnhanceRecord(abs, this.dir);
    if (!record && abs && path.basename(path.dirname(abs)) === ENHANCE.dir) throw new Error(`${what} already plays an enhanced file whose record (${path.basename(abs)}.json) is missing, unreadable or does not match it, so it is not enhanced again; restore the original with capcut_replace_media or capcut_undo`);
    if (restore) {
      if (!record) return { segmentId: segId, changed: false, message: `${what} already plays its original file` };
      const back = resolveStored(record.source, this.dir).abs;
      if (!back || !fs.existsSync(back)) throw new Error(`the original file of ${what} is missing: ${record.source}; nothing was changed`);
      if (dryRun) return { segmentId: segId, dryRun: true, changed: true, restored: true, file: back, source: record.source };
      return { restored: true, source: record.source, ...this.replaceMedia(segId, back) };
    }
    if (record) throw new Error(`${what} already plays an enhanced copy of ${record.source}; enhancing it again would stack the loss. Use restore: true first, then enhance the original with the settings you want`);
    if (!abs || !fs.existsSync(abs)) throw new Error(`the media file of ${what} is missing: ${old.path}; nothing was changed`);
    const p = planEnhance(abs, this.dir, { kind, upscale, deflicker, deflickerFrames, sharpen, stored: old.path });
    if (p.info.variableRate) warnings.push('the file has a variable frame rate; every frame is kept at its time, so the copy has it too');
    if (p.info.rotation) warnings.push(`the file carries a rotation of ${p.info.rotation} degrees; it is applied to the pixels of the copy (no rotation flag), so it looks the same`);
    if (kind === 'video' && p.info.hasAudio) {
      if (['aac', 'mp3', 'ac3', 'eac3', 'alac'].includes(p.info.audioCodec) || /^pcm_/.test(p.info.audioCodec || '')) warnings.push('the sound is copied unchanged');
      else warnings.push(`the sound (${p.info.audioCodec}) is re-encoded as AAC; a small start delay is possible`);
    }
    if (upscale !== undefined) warnings.push('upscaling only makes the picture bigger (lanczos resampling); it adds no real detail and is not CapCut\'s AI enhancement' + (sharpen ? '; sharpen adds a mild unsharp mask, which also raises noise' : ''));
    const sizeNote = p.size.width === p.info.width && p.size.height === p.info.height ? undefined : `${p.info.width}x${p.info.height} -> ${p.size.width}x${p.size.height}`;
    const result = { kind, ...(sizeNote && { size: sizeNote }), width: p.size.width, height: p.size.height, upscale: upscale ?? null, deflicker: !!deflicker, ...(deflicker && { deflickerFrames: p.options.deflickerFrames }),
      estimatedBytes: p.estimatedBytes, estimatedSeconds: p.estimatedSeconds, freeBytes: p.freeBytes };
    if (dryRun) {
      if (deflicker) result.flickerBefore = measureFlicker(abs).flicker;
      return { segmentId: segId, dryRun: true, changed: true, ...result, file: p.out.replace(/\\/g, '/'), source: old.path, ...(warnings.length && { warnings }) };
    }
    const made = makeEnhanced(p), target = p.out;
    let swapped;
    try { swapped = this.replaceMedia(segId, target); writeEnhanceRecord(target, { source: old.path, kind, upscale: upscale ?? null, deflicker: !!deflicker, version: ENHANCE.version }); }
    catch (e) { fs.rmSync(target, { force: true }); fs.rmSync(`${target}.json`, { force: true }); throw e; }
    if (made.flicker && !made.flicker.reduced) warnings.push('the measured flicker did not get lower; this clip may not flicker in the way ffmpeg\'s filter corrects (try a larger deflickerFrames)');
    warnings.push('UNVERIFIED in CapCut: that it plays the H.264 .mov / .png copy from the project\'s Resources folder and shows it at the same size as before');
    const { warnings: sw, ...rest } = swapped;
    return { ...rest, ...result, bytes: made.bytes, ...(made.flicker && { flicker: made.flicker }), file: target.replace(/\\/g, '/'), source: old.path, warnings: [...warnings, ...(sw || [])] };
  }
  // ---------- reverse clip (CC-029, see reverse.js) ----------
  // The part of the file a clip uses (source range S .. S+D) is rendered backwards into a copy, and the clip is pointed at the copy from 0
  // with the same D and speed (replaceMedia), so its place, length, speed, effects and keyframes (all in timeline time) stay and only
  // the content runs the other way. audio: 'reverse' (default) reverses the sound too, 'mute' drops it. restore: true points the clip
  // back at the original, mapping whatever part of the copy it uses (a trim made since) onto the original. NOT CapCut's own reverse.
  // Call inside edit(), or with dryRun (nothing is written then).
  reverseSegment(segId, { audio = 'reverse', restore = false, dryRun = false } = {}) {
    if (typeof segId !== 'string' || !segId) throw new Error('segmentId must be a clip id');
    if (audio !== 'reverse' && audio !== 'mute') throw new Error("audio must be 'reverse' or 'mute'");
    const c = this.content, { tr, s } = this._find(segId), what = `segment ${segId}`, warnings = [];
    if (tr.type !== 'video' && tr.type !== 'audio') throw new Error(`${what} is on a ${tr.type} track; only video and audio clips can be reversed`);
    const [key, old] = findMat(c, s.material_id);
    if (key === 'drafts' || clipExtras(c, s).some(x => x.key === 'drafts') || (typeof s.raw_segment_id === 'string' && s.raw_segment_id)) throw new Error(`${what} is a compound clip; reverse the clips inside it`);
    if (!old || key !== (tr.type === 'audio' ? 'audios' : 'videos')) throw new Error(`${what} is not a plain ${tr.type === 'audio' ? 'audio' : 'video'} clip`);
    if (old.type === 'photo') throw new Error(`${what} is an image; there is nothing to reverse`);
    if (s.reverse === true) throw new Error(`${what} is already reversed with CapCut's own reverse, which this tool cannot undo or combine; nothing was changed`);
    if (typeof old.path !== 'string' || !old.path) throw new Error(`${what} has no media file path`);
    const kind = tr.type === 'audio' ? 'audio' : 'video';
    if (kind === 'audio' && audio === 'mute') throw new Error(`${what} is a sound clip; muting it would leave nothing to play. Use audio: 'reverse'`);
    const abs = resolveStored(old.path, this.dir).abs, record = readReverseRecord(abs, this.dir);
    if (!record && abs && path.basename(path.dirname(abs)) === REVERSE.dir) throw new Error(`${what} already plays a reversed file whose record (${path.basename(abs)}.json) is missing, unreadable or does not match it; restore the original with capcut_replace_media or capcut_undo`);
    const spd = typeof s.speed === 'number' && s.speed > 0 ? s.speed : 1, st = s.source_timerange;
    if (!isPlain(st) || !Number.isSafeInteger(st.start) || !Number.isSafeInteger(st.duration) || st.start < 0 || st.duration <= 0) throw new Error(`${what} has no valid source range`);
    if (restore) {
      if (!record) return { segmentId: segId, changed: false, message: `${what} does not play a copy made by capcut_reverse_segment` };
      const back = resolveStored(record.source, this.dir).abs;
      if (!back || !fs.existsSync(back)) throw new Error(`the original file of ${what} is missing: ${record.source}; nothing was changed`);
      // the clip uses [a, a + d] of the reversed copy, which is [S + D - a - d, S + D - a] of the original
      const srcStartUs = record.srcStartUs + record.srcDurUs - st.start - st.duration;
      if (srcStartUs < record.srcStartUs - 50000 || st.start + st.duration > record.srcDurUs + 50000) throw new Error(`the clip uses a part of the reversed copy that is not in the original range; restore with capcut_undo or capcut_replace_media`);
      const at = Math.max(0, srcStartUs);
      if (dryRun) return { segmentId: segId, dryRun: true, changed: true, restored: true, file: back, source: record.source, srcStartSec: +(at / US).toFixed(6) };
      return { restored: true, source: record.source, ...this.replaceMedia(segId, back, { srcStartUs: at }) };
    }
    if (record) throw new Error(`${what} is already reversed (it plays ${path.basename(abs)}); reversing it again would stack the loss. Use restore: true to go back to the original`);
    if (this._speedCurveOf(s)) throw new Error(`${what} has a speed curve, which would have to be reversed with the picture; remove it first (capcut_set_speed_curve remove), reverse, and set it again afterwards`);
    if (!abs || !fs.existsSync(abs)) throw new Error(`the media file of ${what} is missing: ${old.path}; nothing was changed`);
    const startSec = st.start / US, durSec = st.duration / US;
    // a clip whose material says it has no sound stays silent (replaceMedia would otherwise set it from the file)
    const sound = audio === 'reverse' && old.has_audio !== false;
    const p = planReverse(abs, this.dir, { kind, startSec, durSec, audio: sound ? 'reverse' : 'mute', stored: old.path });
    if (kind === 'video') {
      if (audio === 'reverse' && !p.info.hasAudio) warnings.push('the file has no sound, so the copy has none');
      else if (audio === 'reverse' && old.has_audio === false) warnings.push('the clip was marked as having no sound, so the copy has none');
      if (p.info.variableRate) warnings.push('the file has a variable frame rate; the frames keep their own spacing in the copy');
      if (p.info.rotation) warnings.push(`the file carries a rotation of ${p.info.rotation} degrees; it is applied to the pixels of the copy (no rotation flag), so it looks the same`);
    }
    if (p.estimatedBytes > 200e6) warnings.push(`disk use: the reversed copy takes up to about ${Math.ceil(p.estimatedBytes / 1e6)} MB in the project's Resources/${REVERSE.dir} folder and stays there after undo; reversing holds about ${Math.ceil(p.memoryBytes / 1e6)} MB in memory while it runs`);
    const result = { kind, srcStartSec: +startSec.toFixed(6), srcLengthSec: +durSec.toFixed(6), speed: spd, audio: kind === 'audio' ? 'reverse' : p.audio, frames: p.frames?.times.length ?? null, width: p.info.width ?? null, height: p.info.height ?? null,
      estimatedBytes: p.estimatedBytes, estimatedSeconds: p.estimatedSeconds, memoryBytes: p.memoryBytes, freeBytes: p.freeBytes };
    if (dryRun) return { segmentId: segId, dryRun: true, changed: true, ...result, file: p.out.replace(/\\/g, '/'), source: old.path, ...(warnings.length && { warnings }) };
    const made = makeReverse(p), target = p.out, was = { start: st.start, duration: st.duration };   // (the swap changes the clip's range)
    let swapped;
    try { swapped = this.replaceMedia(segId, target, { srcStartUs: 0 }); writeReverseRecord(target, { source: old.path, srcStartUs: was.start, srcDurUs: was.duration, kind, audio: result.audio, version: REVERSE.version }); }
    catch (e) { fs.rmSync(target, { force: true }); fs.rmSync(`${target}.json`, { force: true }); try { fs.rmdirSync(p.dir); } catch {} throw e; }
    warnings.push('UNVERIFIED in CapCut: that it plays the H.264 .mov / .wav copy from the project\'s Resources folder and shows the same length and position');
    const { warnings: sw, ...rest } = swapped;
    return { ...rest, ...result, bytes: made.bytes, file: target.replace(/\\/g, '/'), source: old.path, warnings: [...warnings, ...(sw || [])] };
  }
  // ---------- freeze frame (CC-028, see freeze.js) ----------
  // The picture a clip shows at atUs becomes a still (PNG, written into Resources/mcp_freeze) of durUs between the two halves of the
  // clip. Steps: refuse what cannot be done exactly; cut the clip at atUs (splitSegment: keyframes, extras and fades as for a split);
  // open a gap of durUs there (insertGap: later clips of the clip's track, or of every track with rippleAllTracks); add the still
  // (an image clip, addImage) at atUs and give it the clip's framing: its visual fields (position, scale, rotation, flip, opacity,
  // adjust switches ...) and crop, with every keyframed value taken AT THE CUT, and copies of its visual extras (mask, effects, filters,
  // adjust, blend, chroma key, background). Not carried: sound and speed extras (the still is silent and at speed 1), animations (an
  // intro or outro animation would play again in the middle of the clip) and keyframes (the still is a fixed picture). The sound of the clip
  // stops at the cut and goes on in the second half. Other tracks stay where they are unless rippleAllTracks is true. Call inside edit().
  freezeFrame(segId, { atUs, durUs, rippleAllTracks = false, dryRun = false } = {}) {
    if (typeof segId !== 'string' || !segId) throw new Error('segmentId must be a clip id');
    if (!Number.isSafeInteger(atUs) || atUs < 0) throw new Error('atSec must be 0 or more');
    if (!Number.isSafeInteger(durUs) || !(durUs >= FREEZE.minSec * US) || durUs > FREEZE.maxSec * US) throw new Error(`durSec must be from ${FREEZE.minSec} to ${FREEZE.maxSec} seconds`);
    const c = this.content, { tr, s } = this._find(segId), what = `segment ${segId}`, warnings = [];
    if (tr.type !== 'video') throw new Error(`${what} is on a ${tr.type} track; only video clips can be frozen`);
    const [key, old] = findMat(c, s.material_id);
    if (key === 'drafts' || clipExtras(c, s).some(x => x.key === 'drafts') || (typeof s.raw_segment_id === 'string' && s.raw_segment_id)) throw new Error(`${what} is a compound clip; freeze a clip inside it`);
    if (!old || key !== 'videos') throw new Error(`${what} is not a plain video clip`);
    if (old.type === 'photo') throw new Error(`${what} is an image; there is nothing to freeze (an image already shows one picture; copy or lengthen it instead)`);
    if (s.reverse === true) throw new Error(`${what} is reversed: CapCut plays its own reversed file, so the picture at a time cannot be found; nothing was changed`);
    if (this._speedCurveOf(s)) throw new Error(`${what} has a speed curve, so the source time at the cut is not its length times a speed; remove the curve first (capcut_set_speed_curve remove), freeze, and set it again afterwards`);
    if (clipExtras(c, s).some(x => x.key === 'transitions')) throw new Error(`${what} has a transition; a freeze inside it would leave the transition at the wrong place. Take the transition off first; nothing was changed`);
    const t0 = s.target_timerange?.start, d = s.target_timerange?.duration, spd = typeof s.speed === 'number' && s.speed > 0 ? s.speed : 1, src = s.source_timerange;
    if (!Number.isSafeInteger(t0) || !Number.isSafeInteger(d) || !isPlain(src) || !Number.isFinite(src.start)) throw new Error(`${what} has no valid time range`);
    if (atUs <= t0 || atUs >= t0 + d) throw new Error(`atSec must be inside the clip (${t0 / US} s to ${(t0 + d) / US} s, not at its first or last moment): a freeze at the very start or end would only add a still next to the clip`);
    if (typeof old.path !== 'string' || !old.path) throw new Error(`${what} has no media file path`);
    const abs = resolveStored(old.path, this.dir).abs;
    if (!abs || !fs.existsSync(abs)) throw new Error(`the media file of ${what} is missing: ${old.path}; nothing was changed`);
    const sourceSec = (src.start + (atUs - t0) * spd) / US;
    const ti = c.tracks.indexOf(tr);
    const other = [];
    for (const [oi, ot] of c.tracks.entries()) if (oi !== ti) for (const x of ot.segments || []) { const a = x.target_timerange?.start, b = a + x.target_timerange?.duration; if (b > atUs) other.push({ segmentId: x.id, trackIndex: oi, type: ot.type, crossing: a < atUs }); }
    if (!rippleAllTracks && other.length) warnings.push(`${other.length} clip(s) on other tracks play at or after ${atUs / US} s and stay where they are, so they will be ${durUs / US} s early against the later clips of this track${other.some(o => o.crossing) ? ' (some play across the cut and are not interrupted)' : ''}; use rippleAllTracks: true to move them too (clips that play across the cut are then cut there) (${other.slice(0, 10).map(o => `${o.segmentId} on track ${o.trackIndex}`).join(', ')})`);
    const p = planFreeze(abs, this.dir, { sourceSec, stored: old.path, speed: spd });
    if (p.info.rotation) warnings.push(`the file carries a rotation of ${p.info.rotation} degrees; it is applied to the pixels of the still, so it looks the same`);
    if (Math.max(Math.abs(p.info.startTime), Math.abs(p.info.videoStart || 0)) > 0.001) warnings.push(`the file's picture starts at ${(p.info.videoStart || p.info.startTime).toFixed(3)} s (its video stream, not 0); source times are counted from there, as CapCut is assumed to do (UNVERIFIED)`);
    const result = { segmentId: segId, atSec: atUs / US, durSec: durUs / US, sourceSec: +sourceSec.toFixed(6), frameSec: +p.frame.clipTime.toFixed(6), width: p.info.width, height: p.info.height, estimatedBytes: p.estimatedBytes, rippleAllTracks: !!rippleAllTracks };
    if (dryRun) {   // the cut and the gap run on a copy, so every refusal of the real run shows here too
      const gap = this._dry(true, () => { this.splitSegment(segId, atUs); return this.insertGap(atUs, durUs, rippleAllTracks ? { splitCrossing: true } : { trackIndex: ti }); });
      return { ...result, dryRun: true, changed: true, shiftedClips: gap.movedCount, file: p.out.replace(/\\/g, '/'), ...(warnings.length && { warnings }) };
    }
    {
      const made = makeFreeze(p), target = p.out;
      try {
        const { left, right } = this.splitSegment(segId, atUs);
        const gap = this.insertGap(atUs, durUs, rippleAllTracks ? { splitCrossing: true } : { trackIndex: ti });
        const still = this._addMedia('image', target, { atUs, durUs, trackIndex: ti });
        const seg = this._find(still.segmentId).s, B = this._find(right).s, A = this._find(left).s;
        this._freezeFraming(seg, B, tr, warnings);
        const [, mat] = findMat(c, seg.material_id), [, bmat] = findMat(c, B.material_id);
        if (mat && bmat) for (const k of ['crop', 'crop_ratio', 'crop_scale']) if (k in bmat) mat[k] = clone(bmat[k]);
        tr.segments.sort((x, y) => x.target_timerange.start - y.target_timerange.start);
        this._recalcDuration();
        writeFreezeRecord(target, { source: old.path, sourceSec: result.sourceSec, frameSec: result.frameSec, version: FREEZE.version });
        if (mat && (mat.width !== p.info.width || mat.height !== p.info.height)) throw new Error(`the still is ${mat.width}x${mat.height}, not ${p.info.width}x${p.info.height}; nothing was changed`);
        warnings.push('the still has no sound: the sound of the clip stops at the cut and goes on in the second half');
        warnings.push('UNVERIFIED in CapCut: that it shows the PNG from the project\'s Resources folder and that its picture and framing match the video at the cut (colour conversion can differ slightly)');
        return { ...result, leftSegmentId: left, stillSegmentId: still.segmentId, rightSegmentId: right, trackIndex: ti, shiftedClips: gap.movedCount, ...(gap.split && { splitOnOtherTracks: gap.split }), file: target.replace(/\\/g, '/'), bytes: made.bytes, durationSec: c.duration / US, warnings };
      } catch (e) { fs.rmSync(target, { force: true }); fs.rmSync(`${target}.json`, { force: true }); try { fs.rmdirSync(p.dir); } catch {} throw e; }
    }
  }
  // copy the picture settings of `from` (the clip after the cut) onto the still `to`, as they are at the cut
  _freezeFraming(to, from, tr, warnings) {
    const SKIP = new Set(['id', 'material_id', 'extra_material_refs', 'target_timerange', 'source_timerange', 'speed', 'volume', 'last_nonzero_volume', 'render_index', 'track_render_index',
      'common_keyframes', 'keyframe_refs', 'group_id', 'reverse', 'is_tone_modify', 'caption_info', 'raw_segment_id', 'template_id', 'template_scene', 'track_attribute', 'lyric_keyframes']);
    for (const k of Object.keys(from)) if (!SKIP.has(k) && k in to) to[k] = clone(from[k]);
    to.common_keyframes = []; to.speed = 1; to.reverse = false;
    // keyframed values at the cut (the second half's curves start there, see splitSegment)
    if (to.clip && isPlain(to.clip)) {
      const at = type => { const g = objs(from.common_keyframes).find(x => x.property_type === type); const pts = g && objs(g.keyframe_list).filter(goodPt).sort((a, b) => a.time_offset - b.time_offset); const v = pts?.length ? kfValueAt(pts, 0) : null; return v ? v.values[0] : null; };
      const px = at('KFTypePositionX'), py = at('KFTypePositionY'), sx = at('KFTypeScaleX'), sy = at('KFTypeScaleY'), rot = at('KFTypeRotation'), al = at('KFTypeAlpha');
      if (px !== null) to.clip.transform = { ...to.clip.transform, x: px };
      if (py !== null) to.clip.transform = { ...to.clip.transform, y: py };
      if (sx !== null) to.clip.scale = { x: sx, y: sy ?? sx };
      else if (sy !== null) to.clip.scale = { ...to.clip.scale, y: sy };
      if (rot !== null) to.clip.rotation = rot;
      if (al !== null) to.clip.alpha = al;
    }
    // extras: the clip's visual ones are copied; the still keeps its template's own for every other kind (speed, canvas ...)
    const NOT = new Set(['speeds', 'sound_channel_mappings', 'audio_fades', 'beats', 'loudnesses', 'vocal_separations', 'audio_effects', 'material_animations', 'transitions', 'drafts', 'placeholder_infos', 'time_marks']);
    const mine = clipExtras(this.content, from).filter(x => !NOT.has(x.key));
    if (clipExtras(this.content, from).some(x => x.key === 'material_animations' && objs(x.material.animations).length)) warnings.push('the clip\'s intro / outro animation is not copied to the still (it would play again in the middle of the clip)');
    const keys = new Set(mine.map(x => x.key));
    const dropped = clipExtras(this.content, to).filter(x => keys.has(x.key)).map(x => x.id), keep = refList(to).filter(id => !dropped.includes(id));
    const copies = copyExtras(this.content, mine.map(x => x.id));
    to.extra_material_refs = [...keep, ...copies];
    for (const id of dropped) deleteMaterialIfUnreferenced(this.content, id);
  }
  // ---------- volume and loudness (CC-101) ----------
  // A clip's loudness is `volume`, a LINEAR amplitude factor (1 = unchanged). Real projects (16 timelines, read-only) hold values
  // up to exactly 10 (98 audio clips), i.e. +20 dB, the top of CapCut's slider; mute is volume 0 (198 video clips) and
  // `last_nonzero_volume` then holds the level to return to (it is otherwise left at 1 when the slider moves, so only muting writes
  // it here). No real clip had volume keyframes or "normalize loudness" on (128 `loudnesses` materials, all enable false, left alone).
  // Every clip is checked before any is changed.
  _soundClips(segIds) {
    if (!Array.isArray(segIds) || !segIds.length || segIds.some(x => typeof x !== 'string' || !x)) throw new Error('segmentIds must be a list of clip ids');
    if (new Set(segIds).size !== segIds.length) throw new Error('segmentIds lists a clip twice');
    return segIds.map(id => {
      const { tr, s } = this._find(id), mats = this.content.materials || {};
      let m = null;
      if (tr.type === 'audio') m = (mats.audios || []).find(x => x.id === s.material_id);
      else if (tr.type === 'video') {
        if ((mats.drafts || []).some(d => d.id === s.material_id) || clipExtras(this.content, s).some(x => x.key === 'drafts')) throw new Error(`segment ${id} is a compound clip; change the clips inside it`);
        m = (mats.videos || []).find(x => x.id === s.material_id);
        if (m && (m.type === 'photo' || m.has_audio === false)) m = null;
      }
      // a video whose entry does not say whether it has sound: ask the file
      let unchecked = false;
      if (m && tr.type === 'video' && m.has_audio !== true) {
        const r = typeof m.path === 'string' && m.path ? resolveStored(m.path, this.dir) : null;
        try { if (!inspectMedia(r?.abs).hasAudio) m = null; } catch { unchecked = true; }
      }
      if (!m) throw new Error(`segment ${id} is a ${tr.type} clip without sound (only audio clips and videos with sound have a volume)`);
      if (objs(s.common_keyframes).some(g => g.property_type === 'KFTypeVolume' && objs(g.keyframe_list).length)) throw new Error(`segment ${id} has volume keyframes, which override the clip's volume; remove them first (capcut_clear_keyframes with property "volume")`);
      return { id, tr, s, m, unchecked, was: typeof s.volume === 'number' ? s.volume : 1 };
    });
  }
  // the audio clip that carries a video clip's sound (capcut_detach_audio, or CapCut's "extract audio"): same file, overlapping source
  _detachedAudio({ tr, s, m }) {
    const a = s.source_timerange;
    if (tr.type !== 'video' || !a || !m.path) return null;
    const mats = new Map(objs(this.content.materials?.audios).filter(x => x.type === 'extract_music' && x.path === m.path).map(x => [x.id, x]));
    for (const t of this.content.tracks) if (t.type === 'audio') for (const o of t.segments || []) {
      const b = o.source_timerange;
      if (mats.has(o.material_id) && b && b.start < a.start + a.duration && a.start < b.start + b.duration) return o.id;
    }
    return null;
  }
  _volumeNotes(clips, warnings) {
    if (clips.some(k => k.unchecked)) warnings.push('a video file could not be checked and its project entry does not say it has sound');
    const main = this.content.tracks.find(t => t.type === 'video');
    if (clips.some(k => ((k.tr.attribute | 0) & 1) || (k.tr === main && this.content.config?.video_mute === true))) warnings.push('a listed clip is on a muted track, so it stays silent until the track is unmuted');
    if (clips.some(k => clipExtras(this.content, k.s, 'loudnesses').some(x => x.material.enable === true))) warnings.push('UNVERIFIED: a clip has CapCut\'s loudness normalisation on, which may change the level again; turn it off in CapCut');
  }
  // db: the new level (0 = the file as it is); mute true silences, false brings a muted clip back to its earlier level
  setVolume(segIds, { db, mute, dryRun = false } = {}) {
    if ((db === undefined) === (mute === undefined)) throw new Error('give exactly one of db or mute');
    if (db !== undefined && !(typeof db === 'number' && db >= VOLUME_MIN_DB && db <= VOLUME_MAX_DB)) throw new Error(`db must be from ${VOLUME_MIN_DB} to ${VOLUME_MAX_DB} (use mute for silence)`);
    return this._dry(dryRun, () => {
      const clips = this._soundClips(segIds), warnings = [];
      const out = clips.map(({ id, s, was }) => {
        let now = was;
        if (db !== undefined) now = dbToGain(db);
        else if (mute) { if (was > 0) s.last_nonzero_volume = was; now = 0; }
        else if (was === 0) now = s.last_nonzero_volume > 0 ? s.last_nonzero_volume : 1;
        if (now !== was) s.volume = now;
        const detached = was === 0 && now > 0 && this._detachedAudio(clips.find(k => k.id === id));
        if (detached) warnings.push(`segment ${id} has its sound on the detached audio clip ${detached}; with both audible it plays twice`);
        return { segmentId: id, volumeWas: was, volume: now, db: gainToDb(now), muted: now === 0, changed: now !== was };
      });
      if (out.some(x => x.volume !== 0 && x.volume !== 1)) warnings.push(VOLUME_UNVERIFIED);
      this._volumeNotes(clips, warnings);
      return { clips: out, changed: out.filter(x => x.changed).length, ...(warnings.length && { warnings }) };
    });
  }
  // Set each clip's volume so that the part of its file it uses has `target` integrated loudness (LUFS). The gain replaces the
  // clip's volume (running again changes nothing). Fades, speed and effects are not part of the measurement.
  levelLoudness(segIds, { target = LOUDNESS_TARGET, dryRun = false } = {}) {
    if (!(typeof target === 'number' && target >= -50 && target <= -5)) throw new Error('target must be from -50 to -5 LUFS');
    return this._dry(dryRun, () => {
      const clips = this._soundClips(segIds), warnings = [], problems = [], cache = new Map();
      const plan = clips.map(k => {
        const { id, s, m, was } = k, st = s.source_timerange;
        try {
          if (was === 0) {
            const detached = this._detachedAudio(k);
            throw new Error(detached ? `it is muted because its sound is on the detached audio clip ${detached}; level that clip instead` : 'it is muted; unmute it first (capcut_set_volume mute false) or leave it out');
          }
          if (s.reverse === true) throw new Error('it is reversed, which is not supported');
          if (!st || !(st.start >= 0) || !(st.duration >= MIN_MEASURE_US)) throw new Error(`it uses less than ${MIN_MEASURE_US / US} s of its file, too short to measure`);
          const r = typeof m.path === 'string' && m.path ? resolveStored(m.path, this.dir) : null;
          if (!r?.abs || !fs.existsSync(r.abs)) throw new Error('its media file is missing on this computer');
          const key = `${r.abs}\n${st.start}\n${st.duration}`;
          if (!cache.has(key)) cache.set(key, measureLoudness(r.abs, st.start, st.duration));
          const { lufs, peakDb } = cache.get(key);
          if (lufs === null) throw new Error('it is silent, so no volume can bring it to the target');
          const gainDb = target - lufs;
          if (gainDb > VOLUME_MAX_DB + 0.001) throw new Error(`it measures ${lufs} LUFS and would need +${gainDb.toFixed(1)} dB; CapCut's limit is +${VOLUME_MAX_DB} dB (target ${(lufs + VOLUME_MAX_DB).toFixed(1)} or lower would work)`);
          if (gainDb < VOLUME_MIN_DB) throw new Error(`it would need ${gainDb.toFixed(1)} dB, below ${VOLUME_MIN_DB} dB`);
          return { k, lufs, peakDb, gainDb, gain: dbToGain(Math.min(gainDb, VOLUME_MAX_DB)) };
        } catch (e) { problems.push(`segment ${id}: ${e.message}`); return null; }
      });
      if (problems.length) throw new Error(`nothing changed. ${problems.join('; ')}`);
      const out = plan.map(({ k: { id, s, was }, lufs, peakDb, gainDb, gain }) => {
        if (gain !== was) s.volume = gain;
        const peakAfterDb = peakDb === null ? null : +(peakDb + gainDb).toFixed(1);
        return { segmentId: id, measuredLufs: lufs, gainDb: +gainDb.toFixed(2), volumeWas: was, volume: gain, peakAfterDb, changed: gain !== was };
      });
      const loud = out.filter(x => x.peakAfterDb > 0);
      if (loud.length) warnings.push(`likely to clip (peak above 0 dBFS after the gain): ${loud.map(x => `${x.segmentId} +${x.peakAfterDb} dB`).join(', ')}; choose a lower target`);
      if (clips.some(k => (typeof k.s.speed === 'number' && k.s.speed !== 1) || this._speedCurveOf(k.s))) warnings.push('a clip is not at speed 1: its loudness was measured on the file at normal speed, so what plays may differ a little');
      if (clips.some(k => clipExtras(this.content, k.s).some(x => (x.key === 'audio_fades' && (x.material.fade_in_duration > 0 || x.material.fade_out_duration > 0)) || x.key === 'audio_effects' || (x.key === 'vocal_separations' && x.material.choice > 0)))) warnings.push('fades, voice effects and vocal separation are not part of the measurement');
      if (out.some(x => x.volume !== 1)) warnings.push(VOLUME_UNVERIFIED);
      this._volumeNotes(clips, warnings);
      return { targetLufs: target, clips: out, changed: out.filter(x => x.changed).length, ...(warnings.length && { warnings }) };
    });
  }
  // ---------- music under speech (CC-102) ----------
  // Volume keyframes on the music clips of one track: down by amountDb while the voice tracks speak. The values are the clip's own
  // volume times the gain, because keyframes override the volume; `volume` itself and the fades are not touched. The groups are
  // signed (duck.js), so a new run replaces its own keyframes and refuses keyframes that are the user's or were changed since.
  duckMusic({ musicTrack, voiceTracks, amountDb = DUCK.amountDb, fadeSec = DUCK.fadeSec, mergeGapSec = DUCK.mergeGapSec, thresholdDb, dryRun = false } = {}) {
    const num = (v, lo, hi) => typeof v === 'number' && v >= lo && v <= hi;
    if (!num(amountDb, VOLUME_MIN_DB, -0.5)) throw new Error(`amountDb says how far the music drops, from ${VOLUME_MIN_DB} to -0.5 (for example -12)`);
    if (!num(fadeSec, 0.05, 5)) throw new Error('fadeSec must be from 0.05 to 5');
    if (!num(mergeGapSec, 0, 30)) throw new Error('mergeGapSec must be from 0 to 30');
    if (thresholdDb !== undefined && !num(thresholdDb, -90, 0)) throw new Error('thresholdDb must be from -90 to 0 (dB below full scale)');
    // tracks are looked up inside: a dryRun works on a copy of the content
    return this._dry(dryRun, () => {
      const tracks = this.content.tracks;
      const track = (i, what) => {
        if (!Number.isInteger(i) || i < 0 || i >= tracks.length) throw new Error(`${what} must be a track index from 0 to ${tracks.length - 1} (see capcut_read_timeline)`);
        if (tracks[i].type !== 'audio' && tracks[i].type !== 'video') throw new Error(`track ${i} is a ${tracks[i].type} track; only audio and video tracks have sound`);
        return tracks[i];
      };
      const music = track(musicTrack, 'musicTrack');
      if (!Array.isArray(voiceTracks) || !voiceTracks.length) throw new Error('voiceTracks must list at least one track index');
      const voices = [...new Set(voiceTracks)].map(i => [track(i, 'voiceTracks'), i]);
      if (voiceTracks.includes(musicTrack)) throw new Error('the music track cannot also be a voice track; move speech and music to separate tracks');
      const mats = this.content.materials || {}, main = tracks.find(t => t.type === 'video'), warnings = [];
      const mutedTrack = tr => ((tr.attribute | 0) & 1) !== 0 || (tr === main && this.content.config?.video_mute === true);
      const volKf = s => objs(s.common_keyframes).filter(g => g.property_type === 'KFTypeVolume' && objs(g.keyframe_list).length);
      const compound = s => (mats.drafts || []).some(d => d.id === s.material_id) || clipExtras(this.content, s).some(x => x.key === 'drafts');
      const materialOf = (tr, s) => (tr.type === 'audio' ? mats.audios || [] : mats.videos || []).find(x => x.id === s.material_id);
      const hasSound = m => m && m.type !== 'photo' && m.has_audio !== false;

      // ---- the music clips, all checked before anything is read or changed ----
      if (!(music.segments || []).length) throw new Error(`track ${musicTrack} has no clips`);
      const targets = [];
      for (const s of music.segments) {
        if (compound(s)) throw new Error(`segment ${s.id} on the music track is a compound clip; duck the clips inside it`);
        if (!hasSound(materialOf(music, s))) { warnings.push(`segment ${s.id} on the music track has no sound and was left alone`); continue; }
        const old = volKf(s), states = old.map(duckState);
        if (states.includes('user')) throw new Error(`segment ${s.id} has volume keyframes that capcut_duck_music did not make; nothing changed. Remove them first (capcut_clear_keyframes with property "volume") or keep them and do not duck this track`);
        if (states.includes('edited')) throw new Error(`segment ${s.id}: its ducking keyframes were changed after they were made; nothing changed. Remove them first (capcut_clear_keyframes with property "volume") to duck again`);
        if (s.volume > 10) throw new Error(`segment ${s.id} has volume ${s.volume}, above CapCut's limit of 10 (+20 dB); nothing changed. Lower it first`);
        targets.push({ s, old });
      }
      if (!targets.length) throw new Error(`track ${musicTrack} has no clips with sound`);

      // ---- speech on the voice tracks ----
      const ranges = [], cache = new Map(), voiceClips = [], problems = [];
      for (const [tr, ti] of voices) for (const s of tr.segments || []) {
        if (mutedTrack(tr) || (s.volume === 0 && !volKf(s).length)) continue;   // nothing is heard from it
        if (compound(s)) { problems.push(`segment ${s.id} is a compound clip`); continue; }
        const m = materialOf(tr, s);
        if (!hasSound(m)) continue;
        if (m.type === 'music') { warnings.push(`segment ${s.id} on track ${ti} is a music clip from CapCut's library and was not counted as speech`); continue; }
        try {
          if (s.reverse === true) throw new Error('it plays backwards, so its speech cannot be placed; use a clip that is not reversed');
          const clip = clipFacts(this.content, this.dir, tr, ti, s);
          if (!fs.existsSync(clip.file)) throw new Error('its media file is missing on this computer');
          const key = `${clip.file}\n${clip.srcStartUs}\n${clip.srcDurUs}`;
          if (!cache.has(key)) {
            try { cache.set(key, speechInFile(clip.file, clip.srcStartUs, clip.srcDurUs, thresholdDb)); }
            catch (e) { if (e.message !== 'the file has no sound') throw e; cache.set(key, { ranges: [], reason: 'silent' }); }
          }
          const found = cache.get(key), end = clip.targetStartUs + clip.targetDurUs;
          for (const [a, b] of found.ranges) {
            const from = Math.round(clip.targetStartUs + a / clip.speed), to = Math.min(Math.round(clip.targetStartUs + b / clip.speed), end);
            if (to > from) ranges.push([from, to]);
          }
          if (found.reason === 'steady') warnings.push(`segment ${s.id}: only steady sound (noise, hum or a tone) was found, which is not counted as speech; thresholdDb overrides this`);
          if (found.loud) warnings.push(`segment ${s.id} has loud background sound; pauses may be counted as speech. Check the ranges, or set thresholdDb`);
          voiceClips.push(s.id);
        } catch (e) { problems.push(`segment ${s.id}: ${e.message}`); }
      }
      if (problems.length) throw new Error(`nothing changed. ${problems.join('; ')}`);
      const fadeUs = Math.round(fadeSec * US), speech = mergeRanges(ranges, Math.max(Math.round(mergeGapSec * US), 2 * fadeUs));
      if (!speech.length) warnings.push('no speech was found on the voice tracks, so the music is not lowered');

      // ---- the keyframes ----
      const low = dbToGain(amountDb);
      const clips = targets.map(({ s, old }) => {
        const t = s.target_timerange, now = typeof s.volume === 'number' ? s.volume : 1, record = old.length ? duckRecord(old[0]) : null;
        // CapCut sets a keyframed clip's volume to the value at the playhead: a value inside the ducked range is that, not a new level
        let base = now, readDucked = false;
        if (record && Math.abs(now - record.base) > 1e-5) {
          readDucked = now > 0 && now >= record.base * record.low - 5e-5 && now <= record.base + 5e-5;
          if (readDucked) base = record.base;
          warnings.push(readDucked ? `segment ${s.id}: its volume read ${+now.toFixed(4)}, a level of the earlier ducking (CapCut writes the level at the playhead), so the recorded ${record.base} was used; if you set ${+now.toFixed(4)} on purpose, clear the volume keyframes and set it again`
            : `segment ${s.id}: its volume was changed from ${record.base} to ${+now.toFixed(4)} since the ducking; the new one is used`);
        }
        if (base === 0) warnings.push(`segment ${s.id} is muted and gets no ducking`);
        const pts = base === 0 ? [] : duckPoints(speech, t.start, t.start + t.duration, fadeUs, low).map(([at, f]) => [at, +(base * f).toFixed(6)]);
        const had = old.flatMap(g => g.keyframe_list);
        const same = old.length === (pts.length ? 1 : 0) && had.length === pts.length && pts.every(([at, v], i) => had[i].time_offset === at && Math.abs(had[i].values[0] - v) < 5e-5);
        if (!same) {
          const list = Array.isArray(s.common_keyframes) ? s.common_keyframes.filter(g => !(isPlain(g) && g.property_type === 'KFTypeVolume')) : [];
          if (readDucked) s.volume = base;
          if (pts.length) {
            const group = { id: uid(), material_id: '', property_type: 'KFTypeVolume', keyframe_list: pts.map(([at, v]) => kfPoint(at, v)) };
            signPoints(group, { base, low }); list.push(group);
          }
          s.common_keyframes = list;
        }
        return { segmentId: s.id, volume: base, points: pts.length, replacedPoints: same ? 0 : had.length, changed: !same };
      });
      if (targets.some(({ s }) => s.source_timerange?.start > 0)) warnings.push('UNVERIFIED: a music clip is trimmed (it does not start at the beginning of its file); the keyframe times are counted from the start of the clip, which CapCut has not been seen to confirm for volume');
      if (targets.some(({ s }) => (typeof s.speed === 'number' && s.speed !== 1) || this._speedCurveOf(s))) warnings.push('UNVERIFIED: a music clip is not at speed 1; the keyframe times are written as time on the timeline, which CapCut has not been seen to confirm for sped clips');
      if (mutedTrack(music)) warnings.push('the music track is muted, so nothing of it is heard until it is unmuted');
      if (clips.some(k => k.points)) warnings.push('UNVERIFIED: CapCut has not been seen playing volume keyframes written here; play the project and listen', 'the ducking does not follow clips that are moved later; run capcut_duck_music again');
      return {
        musicTrack, voiceTracks, amountDb, fadeSec, voiceClips: voiceClips.length,
        speechCount: speech.length, speechSec: speech.slice(0, 200).map(([a, b]) => [+(a / US).toFixed(2), +(b / US).toFixed(2)]),
        clips, changed: clips.filter(k => k.changed).length, ...(warnings.length && { warnings }),
      };
    });
  }
  // ---------- beats (CC-105) ----------
  // What the 70 real timeline files surveyed hold (read only): audio clips list one `materials.beats` entry (all but 2 of them), no
  // other clip does. It has user_beats [], user_delete_ai_beats null, enable_ai_beats false, mode 404, gear 404, gear_count 0 and ai_beats
  // (paths of CapCut's own beat files, empty until CapCut makes them). user_beats is EMPTY in all of them, so what CapCut
  // expects in it is UNVERIFIED: written here as whole microseconds of the SOURCE file, ascending. CapCut's own .beat files
  // are never written or referenced.
  beatClip(segId) {
    const { tr, s } = this._find(segId), ti = this.content.tracks.indexOf(tr);
    try { return { ...clipFacts(this.content, this.dir, tr, ti, s), trackType: tr.type }; }
    catch (e) { throw new Error(e.message.replace('have speech', 'have sound').replace('it has no speech', 'it has no sound').replace('the speech cannot be placed exactly', 'its beats cannot be placed exactly').replace('its speech cannot be transcribed', 'its beats cannot be placed')); }
  }
  // the times in a clip's beats entries; anything but a list of numbers is a layout we must neither read nor overwrite
  _userBeats(s, segId) {
    const all = clipExtras(this.content, s, 'beats').flatMap(x => x.material.user_beats ?? []);
    if (!all.every(Number.isFinite)) throw new Error(`segment ${segId}: its saved beats are in a layout this tool does not know, so they are left as they are; pass the times to capcut_cut_to_beats as beats instead`);
    return all;
  }
  // the saved beats of an audio clip that fall inside the part it uses, as timeline times (µs)
  savedBeats(segId) {
    const clip = this.beatClip(segId), { s } = this._find(segId);
    const all = this._userBeats(s, segId);
    return all.filter(t => t >= clip.srcStartUs && t <= clip.srcStartUs + clip.srcDurUs).map(t => Math.round(clip.targetStartUs + (t - clip.srcStartUs) / clip.speed));
  }
  // put beats (source µs) on an audio clip; saved beats outside [fromUs, toUs] (parts of the file not analysed) stay
  saveBeats(segId, sourceUs, { fromUs, toUs }) {
    const { tr, s } = this._find(segId);
    if (tr.type !== 'audio') throw new Error(`beats are saved on audio clips only (no real project has them on a ${tr.type} clip); detach the sound first (capcut_detach_audio) or pass the times to capcut_cut_to_beats`);
    const had = clipExtras(this.content, s, 'beats')[0];
    this._userBeats(s, segId);
    const old = had?.material.user_beats ?? [];
    const kept = old.filter(t => t < fromUs || t > toUs), list = [...new Set([...kept, ...sourceUs])].sort((a, b) => a - b);
    const put = m => { m.user_beats = list; };
    if (had) replaceExtra(this.content, s, had.id, put);
    else attachExtra(this.content, s, 'beats', { type: 'beats', ai_beats: { beat_speed_infos: [], beats_path: '', beats_url: '', melody_path: '', melody_percents: [0], melody_url: '' },
      enable_ai_beats: false, gear: 404, gear_count: 0, mode: 404, user_beats: list, user_delete_ai_beats: null });
    return { saved: sourceUs.length, replaced: old.length - kept.length, keptOutsideClip: kept.length,
      warnings: ['UNVERIFIED in CapCut: no real project holds saved beats (user_beats); check that the marks show on the clip and sit on the beat',
        ...(had?.material.enable_ai_beats ? ['CapCut\'s automatic beats are switched on for this clip and were left as they are'] : [])] };
  }
  // split clip s at each of `cuts` (timeline µs, ascending) that leaves both pieces at least minUs long; a transition stays at the clip's
  // outer end, a fade in on the first piece and a fade out on the last (shortened to fit, with a warning). Appends to made and warnings.
  _splitClipAt(s, cuts, minUs, made, warnings) {
    const c = this.content, end = x => x.target_timerange.start + x.target_timerange.duration, fadeOf = x => clipExtras(c, x, 'audio_fades')[0]?.material;
    const mustBeCuttable = x => {
      if (x.reverse === true) throw new Error(`refused, nothing changed: clip ${x.id} is reversed, so which end of its file a cut removes is not known`);
      if ((findMat(c, x.material_id)[0] !== 'videos') || (typeof x.raw_segment_id === 'string' && x.raw_segment_id) || clipExtras(c, x).some(e => e.key === 'drafts')) throw new Error(`refused, nothing changed: clip ${x.id} is not a plain video or image clip (a compound clip?)`);
      if (this._speedCurveOf(x)) throw new Error(`refused, nothing changed: clip ${x.id} has a speed curve; remove it first (capcut_set_speed_curve remove)`);
    };
    let left = s;
    const had = { ...fadeOf(s) };
    for (const at of cuts) {
      if (at - left.target_timerange.start < minUs || end(left) - at < minUs) continue;
      mustBeCuttable(left);
      const fade = fadeOf(left), transitions = clipExtras(c, left, 'transitions');
      const { right } = this.splitSegment(left.id, at), r = this._find(right).s;
      for (const x of transitions) removeExtra(c, left, x.id);
      if (fade?.fade_in_duration > 0 || fade?.fade_out_duration > 0) {
        this.setFade(left.id, { inUs: Math.min(fade.fade_in_duration || 0, left.target_timerange.duration), outUs: 0 });
        this.setFade(right, { inUs: 0, outUs: Math.min(fade.fade_out_duration || 0, r.target_timerange.duration) });
      }
      this._splitTextAnimations(left, r);
      made.push({ atSec: at / US, segmentId: left.id, newSegmentId: right });
      left = r;
    }
    const short = [['in', had.fade_in_duration, fadeOf(s)], ['out', had.fade_out_duration, fadeOf(left)]]
      .filter(([side, was, now]) => left !== s && was > (now?.[`fade_${side}_duration`] || 0));
    for (const [side, was, now] of short) warnings.push(`the fade ${side} of clip ${s.id} was shortened from ${was / US} s to ${(now?.[`fade_${side}_duration`] || 0) / US} s to fit its piece`);
  }
  // ---------- scenes (CC-120) ----------
  // a video clip's facts for scene detection (file, source range, speed, place); video clips only
  sceneClip(segId) {
    const { tr, s } = this._find(segId), ti = this.content.tracks.indexOf(tr);
    if (tr.type !== 'video') throw new Error(`clip ${segId} is on a ${tr.type} track; scenes are found in video clips only`);
    try { return clipFacts(this.content, this.dir, tr, ti, s); }
    catch (e) { throw new Error(e.message.replace('is a still image; it has no speech', 'is a still image; it has no scenes').replace('the speech cannot be placed exactly', 'its cuts cannot be placed exactly').replace('its speech cannot be transcribed', 'its cuts cannot be placed')); }
  }
  // The picture a video or image clip shows, for colour matching (CC-070): the file and the part of it the clip uses (an image: the whole picture).
  colorClip(segId) {
    const { tr, s } = this._find(segId);
    if (tr.type !== 'video') throw new Error(`clip ${segId} is ${/^[aeiou]/.test(tr.type) ? 'an' : 'a'} ${tr.type} clip; colours are matched between video and image clips only`);
    const mats = this.content.materials || {}, mat = (mats.videos || []).find(m => m && m.id === s.material_id);
    if (!mat) throw new Error(`clip ${segId} is ${(mats.drafts || []).some(d => d.id === s.material_id) ? 'a compound clip; match the clips inside it' : 'not a plain video or image clip'}`);
    const r = typeof mat.path === 'string' && mat.path ? resolveStored(mat.path, this.dir) : null;
    if (!r || !r.abs) throw new Error(`clip ${segId}: the media path cannot be used on this computer (${mat.path || 'empty'}); relink the media first`);
    const sr = s.source_timerange, image = mat.type === 'photo';
    if (!image && !(sr && Number.isFinite(sr.start) && Number.isFinite(sr.duration) && sr.start >= 0 && sr.duration > 0)) throw new Error(`clip ${segId} has no usable source range`);
    return { segmentId: segId, file: r.abs, image, srcStartUs: image ? 0 : sr.start, srcDurUs: image ? 0 : sr.duration };
  }
  // Split clip segId at cuts given as SOURCE times (µs in the media file), mapped to the timeline (trim, position and constant speed
  // followed) and moved to the next frame of the timeline (never earlier than the cut). Same splitting as capcut_split_segment (halves own their extras, keyframes
  // are cut). A cut closer than minUs to a piece's edge, or off the clip's part of the file, is skipped.
  splitScenes(segId, sourceCutsUs, { minUs = 100000, dryRun = false } = {}) {
    if (!Array.isArray(sourceCutsUs) || !sourceCutsUs.every(t => Number.isFinite(t) && t >= 0)) throw new Error('cuts must be times in the file, zero or later');
    return this._dry(dryRun, () => {
      const clip = this.sceneClip(segId), { s } = this._find(segId), fps = typeof this.content.fps === 'number' && this.content.fps > 0 ? this.content.fps : 30;
      const cuts = [...new Set(inSourceRange(sourceCutsUs, clip.srcStartUs, clip.srcStartUs + clip.srcDurUs).map(t => frameAtOrAfter(toTimeline(clip, t), fps)))].sort((a, b) => a - b);
      const made = [], warnings = [];
      this._splitClipAt(s, cuts, minUs, made, warnings);
      this._recalcDuration();
      return { segmentId: segId, splitCount: made.length, splits: made, pieces: [segId, ...made.map(m => m.newSegmentId)], ...(warnings.length && { warnings }) };
    });
  }
  // ---------- remove silences and filler words (CC-121) ----------
  // Cut time spans out of the whole timeline and close them up (a ripple delete of a span, on every track except skipTracks).
  // ranges: [{ startUs, endUs, noPad? }] on the timeline; they may overlap or touch (merged first). Each merged span loses padUs at both ends
  // (so the edges of speech are kept; an end that comes from a noPad range, a filler word, keeps nothing), then moves inward to whole frames; one that is then shorter than a frame is skipped and reported.
  // Video and audio clips that cross a span edge are split there exactly as splitSegment does (a fade in stays on the first piece, a fade
  // out on the last; pieces after the cut are not in the group of the piece before it, as after any split); the pieces inside the span are
  // deleted. Text, sticker, effect and filter clips that cross a span edge are shortened instead of split (a caption stays one clip).
  // Everything that starts at or after the end of a span moves left by its length. Refused with nothing changed: a split of a reversed,
  // speed-curve or compound clip; a clip with a transition at a cut; a shortened clip with keyframes; time-anchored data (as rippleDelete);
  // a group that has clips on a skipped track and on a cut one (it would drift apart).
  removeRanges(ranges, { padUs = 80000, skipTracks = [], dryRun = false } = {}) {
    if (!Array.isArray(ranges) || !ranges.length) throw new Error('give at least one range');
    if (ranges.length > 2000) throw new Error('at most 2000 ranges per call');
    for (const r of ranges) if (!r || !Number.isSafeInteger(r.startUs) || !Number.isSafeInteger(r.endUs) || r.startUs < 0 || r.endUs <= r.startUs) throw new Error('every range needs startSec zero or later and endSec after it');
    if (!Number.isSafeInteger(padUs) || padUs < 0 || padUs > 2 * US) throw new Error('padSec must be from 0 to 2');
    return this._dry(dryRun, () => {
      this._rippleAnchors();
      const c = this.content, fps = typeof c.fps === 'number' && c.fps > 0 ? c.fps : 30, frame = Math.round(US / fps);
      const tracks = this._rippleTracks({ skipTracks }), media = new Set(['video', 'audio']);
      let end = 0; for (const tr of c.tracks) for (const sg of tr.segments || []) if (isPlain(sg) && isPlain(sg.target_timerange)) end = Math.max(end, sg.target_timerange.start + sg.target_timerange.duration);
      const spans = [], skipped = [], merged = [];   // merged: [start, end, padAtStart, padAtEnd]
      for (const r of [...ranges].sort((x, y) => x.startUs - y.startUs || x.endUs - y.endUs)) {
        if (r.startUs >= end) { skipped.push({ startSec: r.startUs / US, endSec: r.endUs / US, reason: 'after the end of the timeline' }); continue; }
        const e = Math.min(r.endUs, end), pad = r.noPad ? 0 : padUs, last = merged[merged.length - 1];
        if (last && r.startUs <= last[1]) { if (e > last[1]) { last[1] = e; last[3] = pad; } else if (e === last[1]) last[3] = Math.min(last[3], pad); }
        else merged.push([r.startUs, e, pad, pad]);
      }
      for (const [a0, b0, pa, pb] of merged) {
        const a = Math.round(Math.ceil((a0 + pa) * fps / US - 1e-6) * US / fps), b = Math.round(Math.floor((b0 - pb) * fps / US + 1e-6) * US / fps);
        if (b - a < frame - 1) skipped.push({ startSec: a0 / US, endSec: b0 / US, reason: 'shorter than one frame once the padding is kept' });
        else spans.push([a, b]);
      }
      if (!spans.length) return { removedCount: 0, removedSec: 0, spans: [], ...(skipped.length && { skipped }), note: 'nothing was removed' };
      if (skipTracks.length) {   // groups must not drift apart
        const kept = new Set(); c.tracks.forEach((tr, i) => { if (!tracks.includes(i)) for (const sg of tr.segments || []) kept.add(sg.id); });
        let list = []; try { list = this._groups(); } catch {}
        for (const g of list) if (isPlain(g) && Array.isArray(g.group_members) && g.group_members.some(m => kept.has(m)) && g.group_members.some(m => !kept.has(m))) throw new Error(`refused, nothing changed: group ${g.id} has clips on a skipped track and on a track that would be cut, so they would drift apart; ungroup them first or do not skip that track`);
      }
      const before = new Map(); for (const tr of c.tracks) for (const sg of tr.segments || []) if (isPlain(sg) && isPlain(sg.target_timerange)) before.set(sg.id, sg.target_timerange.start);
      const durBefore = c.duration, deleted = new Set(), warnings = [], stats = { splits: 0, shortened: 0 };
      const hasTransition = sg => refList(sg).some(id => findMat(c, id)[0] === 'transitions');
      const edgesOf = sg => [sg.target_timerange.start, sg.target_timerange.start + sg.target_timerange.duration];
      const valid = tr => (tr.segments || []).filter(sg => isPlain(sg) && isPlain(sg.target_timerange));
      const cutSpan = (a, b) => {
        const d = b - a;
        for (const ti of tracks) {   // every check before anything of this span changes
          const tr = c.tracks[ti], isMedia = media.has(tr.type), ordered = valid(tr).sort((x, y) => x.target_timerange.start - y.target_timerange.start);
          const touched = new Set(ordered.filter(sg => { const [t0, t1] = edgesOf(sg); return t0 < b && t1 > a; }).map(sg => sg.id));
          ordered.forEach((sg, i) => {
            const [t0, t1] = edgesOf(sg), nxt = ordered[i + 1];
            if (isMedia && hasTransition(sg) && (touched.has(sg.id) || (nxt && touched.has(nxt.id) && nxt.target_timerange.start === t1))) throw new Error(`refused, nothing changed: clip ${sg.id} has a transition at a place that would be cut (take the transition off first)`);
            const crosses = (t0 < a && t1 > a) || (t0 < b && t1 > b);
            if (!touched.has(sg.id) || !crosses) return;
            if (isMedia) {
              if (sg.reverse === true) throw new Error(`refused, nothing changed: clip ${sg.id} is reversed, so which end of its file a cut removes is not known`);
              if (this._speedCurveOf(sg)) throw new Error(`refused, nothing changed: clip ${sg.id} has a speed curve; remove it first (capcut_set_speed_curve remove)`);
              if ((typeof sg.raw_segment_id === 'string' && sg.raw_segment_id) || findMat(c, sg.material_id)[0] === 'drafts') throw new Error(`refused, nothing changed: clip ${sg.id} is a compound clip and cannot be cut`);
            } else if (Array.isArray(sg.common_keyframes) && sg.common_keyframes.some(g => isPlain(g) && Array.isArray(g.keyframe_list) && g.keyframe_list.length)) throw new Error(`refused, nothing changed: ${tr.type} clip ${sg.id} has keyframes and would be shortened by a cut (remove its keyframes first)`);
          });
        }
        for (const ti of tracks) {
          const tr = c.tracks[ti], isMedia = media.has(tr.type), gone = [], shift = [];
          if (isMedia) {
            for (const at of [a, b]) for (const sg of valid(tr).filter(x => edgesOf(x)[0] < at && edgesOf(x)[1] > at)) {
              const fade = clipExtras(c, sg, 'audio_fades')[0]?.material, wasFirst = edgesOf(sg)[0] >= a;
              for (const x of clipExtras(c, sg, 'transitions')) removeExtra(c, sg, x.id);
              const { right } = this.splitSegment(sg.id, at), r = this._find(right).s;
              stats.splits++;
              if (fade?.fade_in_duration > 0 || fade?.fade_out_duration > 0) {
                this.setFade(sg.id, { inUs: Math.min(fade.fade_in_duration || 0, sg.target_timerange.duration), outUs: 0 });
                this.setFade(right, { inUs: 0, outUs: Math.min(fade.fade_out_duration || 0, r.target_timerange.duration) });
                if (at === a && fade.fade_out_duration > 0 && r.target_timerange.start + r.target_timerange.duration <= b) warnings.push(`the fade out of clip ${sg.id} was in the removed part, so the piece before the cut has none`);
                if (at === b && fade.fade_in_duration > 0 && wasFirst) warnings.push(`the fade in of clip ${sg.id} was in the removed part, so the piece after the cut has none`);
              }
            }
            for (const sg of valid(tr)) { const [t0, t1] = edgesOf(sg); if (t0 >= a && t1 <= b) gone.push(sg); else if (t0 >= b) shift.push(sg); }
          } else {
            for (const sg of valid(tr)) {
              const t = sg.target_timerange, t0 = t.start, t1 = t0 + t.duration;
              if (t0 >= b) { shift.push(sg); continue; }
              if (t1 <= a) continue;
              if (t0 >= a && t1 <= b) { gone.push(sg); continue; }
              stats.shortened++;
              if (t0 < a && t1 <= b) t.duration = a - t0;       // the end is cut off
              else if (t0 < a) t.duration -= d;                 // the cut is in the middle
              else { t.start = a; t.duration = t1 - b; }        // the beginning is cut off: it now starts where the cut was
              if (tr.type !== 'text' && isPlain(sg.source_timerange) && sg.source_timerange.duration > 0) sg.source_timerange.duration = Math.max(1, Math.round(sg.source_timerange.duration * t.duration / (t1 - t0)));
              if (clipExtras(c, sg, 'material_animations').length) warnings.push(`${tr.type} clip ${sg.id} was shortened and has an animation; check that its out animation still ends the clip`);
            }
          }
          for (const g of gone) deleted.add(g.id);
          tr.segments = tr.segments.filter(sg => !gone.includes(sg));
          this._dropEffects(gone);
          for (const sg of shift) sg.target_timerange.start -= d;
        }
      };
      for (const [a, b] of [...spans].reverse()) cutSpan(a, b);
      this._leaveGroups(deleted);
      const moves = [];
      c.tracks.forEach((tr, ti) => { for (const sg of tr.segments || []) { const was = before.get(sg.id); if (was !== undefined && isPlain(sg.target_timerange) && was !== sg.target_timerange.start) moves.push({ id: sg.id, ti, from: was, to: sg.target_timerange.start }); } });
      if (skipTracks.some(i => (c.tracks[i].segments || []).length)) warnings.push(`skipped tracks (${skipTracks.join(', ')}) were not cut or moved, so they no longer line up with the rest`);
      const r = this._rippleReport(moves, { durBefore, removedCount: spans.length, removedSec: spans.reduce((n, [a, b]) => n + b - a, 0) / US, padSec: padUs / US,
        spans: spans.map(([a, b]) => ({ startSec: a / US, endSec: b / US })), ...(skipped.length && { skipped }), splitCount: stats.splits, deletedCount: deleted.size, shortenedCount: stats.shortened, tracks });
      const all = [...new Set([...(r.warnings || []), ...warnings])];
      if (all.length) r.warnings = all;
      return r;
    });
  }
  // Cut a video track to the beat. Cut points are every Nth beat, on the nearest frame.
  // mode "trim": the track's clips, in order, are laid back to back from where the first one starts (gaps are closed); each
  //   ends on the next cut point at least minUs after its start, by trimming its END. A clip is never stretched: one that
  //   ends before that point keeps its whole length (reported in tooShort; the cut after it is off the beat). Clips after
  //   the last cut point keep their length (noBeatLeft). Other tracks do not move.
  // mode "split": nothing moves; every clip is split at each cut point inside it (at least minUs from its edges).
  cutToBeats(trackIndex, beatsUs, { every = 1, startBeat = 1, mode = 'trim', minUs = 100000, dryRun = false } = {}) {
    if (!Number.isInteger(every) || every < 1) throw new Error('every must be a whole number from 1 (1 = every beat)');
    if (!Number.isInteger(startBeat) || startBeat < 1) throw new Error('startBeat must be a whole number from 1');
    if (mode !== 'trim' && mode !== 'split') throw new Error('mode must be "trim" or "split"');
    if (!(minUs > 0)) throw new Error('minClipSec must be more than 0');
    if (!Array.isArray(beatsUs) || !beatsUs.length || !beatsUs.every(t => Number.isSafeInteger(t) && t >= 0)) throw new Error('there are no beats to cut to (times must be zero or later)');
    return this._dry(dryRun, () => {
      const c = this.content, tr = this._trackAt(trackIndex), fps = typeof c.fps === 'number' && c.fps > 0 ? c.fps : 30;
      if (tr.type !== 'video') throw new Error(`track ${trackIndex} is a ${tr.type} track; only video tracks are cut to the beat`);
      const clips = [...(tr.segments || [])].sort((a, b) => a.target_timerange.start - b.target_timerange.start);
      if (!clips.length) throw new Error(`track ${trackIndex} has no clips`);
      const cuts = cutTimes(beatsUs, { every, startBeat, fps });
      if (!cuts.length) throw new Error(`there are fewer than ${startBeat} beats`);
      const end = s => s.target_timerange.start + s.target_timerange.duration;
      for (let i = 1; i < clips.length; i++) if (clips[i].target_timerange.start < end(clips[i - 1])) throw new Error(`clips ${clips[i - 1].id} and ${clips[i].id} overlap on track ${trackIndex}; nothing changed`);
      const mustBeCuttable = s => {
        if (s.reverse === true) throw new Error(`refused, nothing changed: clip ${s.id} is reversed, so which end of its file a cut removes is not known`);
        if ((findMat(c, s.material_id)[0] !== 'videos') || (typeof s.raw_segment_id === 'string' && s.raw_segment_id) || clipExtras(c, s).some(x => x.key === 'drafts')) throw new Error(`refused, nothing changed: clip ${s.id} is not a plain video or image clip (a compound clip?)`);
        if (this._speedCurveOf(s)) throw new Error(`refused, nothing changed: clip ${s.id} has a speed curve; remove it first (capcut_set_speed_curve remove)`);
      };
      const transitionUs = s => Math.max(0, ...clipExtras(c, s, 'transitions').map(x => x.material.duration || 0));
      const fadeOf = s => clipExtras(c, s, 'audio_fades')[0]?.material;
      const warnings = [], durBefore = c.duration;
      const report = { trackIndex, mode, every, ...(startBeat > 1 && { startBeat }) };
      if (mode === 'split') {
        const made = [];
        for (const s of clips) this._splitClipAt(s, cuts, minUs, made, warnings);
        if (!made.length) warnings.push('no beat falls inside a clip of this track, so nothing was split');
        this._recalcDuration();
        return { ...report, splitCount: made.length, splits: made.slice(0, 500), durationSec: c.duration / US, ...(warnings.length && { warnings }) };
      }
      this._rippleAnchors();
      const before = clips.map(s => ({ ...s.target_timerange })), halfFrame = US / fps / 2;
      let cursor = clips[0].target_timerange.start, gapsClosed = 0, prevEnd = 0;
      const result = [], tooShort = [], noBeatLeft = [];
      for (let i = 0; i < clips.length; i++) {
        const s = clips[i], was = { ...s.target_timerange };
        if (i && was.start > prevEnd) gapsClosed++;
        prevEnd = was.start + was.duration;
        const next = cuts.find(t => t - cursor >= minUs);
        const dur = next !== undefined && next - cursor <= was.duration ? next - cursor : was.duration;
        // a clip that ends half a frame or less before the cut point is on it: it shows the same frames
        const onBeat = next !== undefined && next - cursor - dur <= halfFrame;
        if (next === undefined) noBeatLeft.push(s.id); else if (!onBeat) tooShort.push({ segmentId: s.id, lengthSec: was.duration / US, nextBeatSec: next / US });
        if (dur !== was.duration) {
          mustBeCuttable(s);
          const long = [s, clips[i - 1]].filter(Boolean).find(x => transitionUs(x) > dur);
          if (long) throw new Error(`refused, nothing changed: the transition on clip ${long.id} (${transitionUs(long) / US} s) is longer than clip ${s.id} would become (${dur / US} s); take it off or use a larger every`);
          this.trimSegment(s.id, { atUs: cursor, durUs: dur });
          // an animation cannot run longer than the clip it is on
          for (const x of clipExtras(c, s, 'material_animations')) if (objs(x.material.animations).some(a => a.duration > dur))
            replaceExtra(c, s, x.id, m => { for (const a of objs(m.animations)) if (a.duration > dur) a.duration = dur; });
          this._placeTextClip(s);
          const fade = fadeOf(s);
          if (fade && Math.max(fade.fade_in_duration, fade.fade_out_duration) > dur) warnings.push(`clip ${s.id} has a fade longer than its new length`);
        } else s.target_timerange.start = cursor;
        cursor += dur;
        result.push({ segmentId: s.id, atSec: s.target_timerange.start / US, lengthSec: dur / US, endSec: cursor / US, endsOnBeat: onBeat, trimmedSec: (was.duration - dur) / US });
      }
      this._recalcDuration();
      if (tooShort.length) warnings.push(`${tooShort.length} clip(s) are too short to reach the next beat and keep their whole length, so the cut after each is not on a beat (tooShort)`);
      if (noBeatLeft.length) warnings.push(`${noBeatLeft.length} clip(s) come after the last beat and were not trimmed (noBeatLeft)`);
      if (gapsClosed) warnings.push(`${gapsClosed} gap(s) between clips on this track were closed`);
      const changed = before.filter((b, i) => b.start !== clips[i].target_timerange.start || b.duration !== clips[i].target_timerange.duration);
      const alongside = c.tracks.filter(t => t !== tr && (t.segments || []).some(x => changed.some(b => x.target_timerange.start < b.start + b.duration && end(x) > b.start)));
      if (alongside.some(t => t.type !== 'audio')) warnings.push(`only this track changed; captions, overlays and effects${alongside.some(t => t.type === 'audio') ? ', and audio,' : ''} on other tracks stay where they are`);
      else if (alongside.length) warnings.push('audio on other tracks did not move: that is right for music, but check any voice or sound effects that belong to particular clips');
      return { ...report, clips: result.slice(0, 500), onBeat: result.filter(r => r.endsOnBeat).length, ...(tooShort.length && { tooShort: tooShort.slice(0, 200) }),
        ...(noBeatLeft.length && { noBeatLeft: noBeatLeft.slice(0, 200) }), durationBeforeSec: durBefore / US, durationSec: c.duration / US, ...(warnings.length && { warnings }) };
    });
  }
  // Fade in / out on a clip that has sound. inUs / outUs: undefined keeps that side, 0 removes it, > 0 sets it.
  // Fades live in an `audio_fade` extra (materials.audio_fades: fade_in_duration / fade_out_duration, microseconds,
  // fade_type 0) in the clip's extra_material_refs. They are measured in TIMELINE time (the clip's target duration),
  // also when the clip's speed is not 1 (real clips at speed 1.53 hold round fade values, e.g. 400000, against a
  // timeline duration, not a source one). A video clip's own material also carries a full copy (materials.videos[i].audio_fade,
  // same id, null when there is no fade); it is kept in step. Both sides 0 removes the extra and the embedded copy.
  setFade(segId, { inUs, outUs } = {}) {
    const { tr, s } = this._find(segId);
    const check = (v, n) => { if (v === undefined || v === null) return undefined; if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${n} must be a finite number of seconds`); if (v < 0) throw new Error(`${n} cannot be negative (use 0 to remove a fade)`); return Math.round(v); };
    const fin = check(inUs, 'fade in'), fout = check(outUs, 'fade out');
    if (fin === undefined && fout === undefined) throw new Error('give a fade in and/or a fade out (0 removes a side)');
    let embedded = null;   // index of the clip's own video material, when it can carry the fade copy
    if (tr.type === 'audio') { if (!(this.content.materials?.audios || []).some(m => m.id === s.material_id)) throw new Error(`segment ${segId} has no audio material`); }
    else if (tr.type === 'video') {
      const i = (this.content.materials?.videos || []).findIndex(m => m.id === s.material_id), m = i < 0 ? null : this.content.materials.videos[i];
      if (i < 0 && (this.content.materials?.drafts || []).some(d => d.id === s.material_id)) throw new Error(`segment ${segId} is a compound clip; set the fade on the clips inside it`);
      if (!m || m.type === 'photo' || m.has_audio === false) throw new Error(`segment ${segId} has no sound (an image or a video without audio), so it cannot fade`);
      embedded = i;
    } else throw new Error(`segment ${segId} is a ${tr.type} clip and has no sound, so it cannot fade`);
    const dur = s.target_timerange.duration, fades = this.clipExtras(segId, 'audio_fades');
    if (fades.length > 1) throw new Error(`segment ${segId} has ${fades.length} fades; remove the extra ones first`);
    const cur = fades[0]?.material, cin = cur?.fade_in_duration || 0, cout = cur?.fade_out_duration || 0;
    const nin = fin ?? cin, nout = fout ?? cout;
    if (nin > dur) throw new Error(`fade in (${nin / US}s) is longer than the clip (${dur / US}s)`);
    if (nout > dur) throw new Error(`fade out (${nout / US}s) is longer than the clip (${dur / US}s)`);
    if (nin + nout > dur) throw new Error(`fade in (${nin / US}s) and fade out (${nout / US}s) together are longer than the clip (${dur / US}s)`);
    const vids = this.content.materials?.videos, emb = () => (embedded === null ? undefined : vids[embedded]);
    const mine = id => this.content.tracks.every(t => (t.segments || []).every(x => x === s || !(x.extra_material_refs || []).includes(id)));
    // an embedded copy is claimed only when no other clip lists the same fade (a split leaves two clips on one video material)
    const owns = id => r => embedded !== null && mine(id) && r.path === `materials.videos[${embedded}].audio_fade.id`;
    const sameAsNow = cur && nin === cin && nout === cout;
    if (!nin && !nout) {
      if (!cur) return { segmentId: segId, fadeInSec: 0, fadeOutSec: 0, changed: false };
      const r = removeExtra(this.content, s, fades[0].id, { owns: owns(fades[0].id) });
      if (!r.removed) throw new Error(`the fade is also used by ${r.stillUsedBy.join(', ')}; nothing changed`);
      const e = emb(); if (e && e.audio_fade && e.audio_fade.id === r.id && mine(r.id)) e.audio_fade = null;
      return { segmentId: segId, fadeInSec: 0, fadeOutSec: 0, changed: true, removed: true };
    }
    let id;
    if (cur) {
      if (sameAsNow) return { segmentId: segId, fadeInSec: nin / US, fadeOutSec: nout / US, changed: false };
      const r = replaceExtra(this.content, s, fades[0].id, m => { m.fade_in_duration = nin; m.fade_out_duration = nout; }, { owns: owns(fades[0].id) });
      id = r.id;
      const e = emb(); if (e && (!e.audio_fade || [r.id, r.previousId].includes(e.audio_fade.id))) e.audio_fade = clone(r.material);
    } else {
      const r = attachExtra(this.content, s, 'audio_fades', { type: 'audio_fade', fade_type: 0, fade_in_duration: nin, fade_out_duration: nout });
      id = r.id;
      // CapCut lists the fade right after speeds / placeholder_infos (before beats, canvases, animations, channel mappings)
      const list = s.extra_material_refs; list.splice(list.lastIndexOf(r.id), 1);
      let at = 0; while (at < list.length && ['speeds', 'placeholder_infos'].includes(findMat(this.content, list[at])[0])) at++;
      list.splice(at, 0, r.id);
      const e = emb(); if (e && !e.audio_fade) e.audio_fade = clone(r.material);
    }
    return { segmentId: segId, fadeInSec: nin / US, fadeOutSec: nout / US, changed: true, fadeId: id };
  }
  // ---------- blend mode (CC-041) ----------
  // A blend mode is one `mix_mode` material in materials.effects, listed once in a video / image clip's extra_material_refs (in the
  // one real example right after `hsl` and before `canvases`). Fields seen in it: effect_id, resource_id, name (the panel's label),
  // path (<app>/Contents/MacOS/../Resources/MixMode/<folder from MixMode.json>), sub_type "manual_stretch", platform "all",
  // item_effect_type 0, source_platform 0, and `value`. `value` is the strength of the blend (the real clip holds 0.23 beside a clip
  // alpha of 0.67, so it is not the clip's opacity); this code takes it as 0..1, UNVERIFIED in CapCut (CapCut's own range and default
  // are not known; a new blend starts at 1). The clip's own alpha is never touched. A clip has at most one blend: setting another
  // changes the one it has (kept in place; a shared one is copied first), extra ones (from raw edits) are removed.
  // mode: an entry of blendModes(), or null to remove. amount: 0..1, undefined keeps the current one (1 for a new blend).
  setBlend(segId, { mode, amount } = {}) {
    const { tr, s } = this._find(segId), c = this.content;
    if (tr.type !== 'video') throw new Error(`segment ${segId} is ${/^[aeiou]/.test(tr.type) ? 'an' : 'a'} ${tr.type} clip; only video and image clips can have a blend mode`);
    if (!(c.materials?.videos || []).some(m => m.id === s.material_id)) throw new Error(`segment ${segId} is ${(c.materials?.drafts || []).some(d => d.id === s.material_id) ? 'a compound clip; set the blend on the clips inside it' : 'not a video or image clip'}`);
    if (amount != null && (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || amount > 1)) throw new Error('amount must be a number from 0 to 1');
    const blends = this.clipExtras(segId, 'effects').filter(x => x.material.type === 'mix_mode');
    const warnings = [];
    if (!mode) {
      if (amount != null) throw new Error('amount only goes with a blend mode; to remove the blend leave amount out');
      if (!blends.length) return { segmentId: segId, blend: null, changed: false };
      const removed = [];
      for (const b of blends) { const r = removeExtra(c, s, b.id); if (!r.removed) throw new Error(`the blend ${b.id} is also used by ${r.stillUsedBy.join(', ')}; nothing changed`); removed.push(b.material.name || b.id); }
      return { segmentId: segId, blend: null, changed: true, removed };
    }
    if (c.tracks.indexOf(tr) === 0) warnings.push('this clip is on the main track (index 0): nothing is below it, so the blend has nothing to mix with (only a clip placed above another one blends)');
    const cur = blends[0], was = cur && { mode: cur.material.name, amount: cur.material.value };
    const val = amount ?? (typeof cur?.material.value === 'number' ? cur.material.value : 1);
    // the folder root is taken from a blend this project already has (that is how CapCut wrote it here), else from the app's list
    const known = (c.materials?.effects || []).map(m => m && m.type === 'mix_mode' && m.path).find(x => typeof x === 'string' && /[\\/]/.test(x));
    const folder = mode.path.split(/[\\/]/).pop();
    const path = known ? known.slice(0, Math.max(known.lastIndexOf('/'), known.lastIndexOf('\\')) + 1) + folder : mode.path;
    const fields = { effect_id: mode.effectId, resource_id: mode.resourceId, name: mode.name, path, value: val };
    const result = () => ({ segmentId: segId, blend: { mode: mode.name, amount: val }, ...(was && { was }), ...(warnings.length && { warnings }) });
    if (cur) {
      const m = cur.material, same = Object.keys(fields).every(k => m[k] === fields[k]);
      const listed = refList(s).filter(x => x === cur.id).length;
      for (const extra of blends.slice(1)) removeExtra(c, s, extra.id);
      if (same && blends.length === 1 && listed === 1) return { ...result(), changed: false };
      const rep = replaceExtra(c, s, cur.id, x => Object.assign(x, fields));
      const l = refList(s); for (let i = l.length - 1; i >= 0; i--) if (l[i] === rep.id && l.indexOf(rep.id) !== i) l.splice(i, 1);   // listed once
      return { ...result(), changed: true, replaced: true };
    }
    const r = attachExtra(c, s, 'effects', {
      type: 'mix_mode', sub_type: 'manual_stretch', third_resource_id: '', report_name: '', ...fields, visible: true, item_effect_type: 0, category_id: '', category_name: '', category_key: '', sub_category_id: '', sub_category_name: '',
      platform: 'all', apply_target_type: 0, source_platform: 0, version: '', adjust_params: [], time_range: null, formula_id: '', enable_skin_tone_correction: false, algorithm_artifact_path: '', intensity_key: '', face_adjust_params: [],
      exclusion_group: [], panel_id: '', bloom_params: null, request_id: '', color_match_info: { target_feature_path: '', source_feature_path: '', target_image_path: '' }, multi_language_current: '', lumi_hub_path: '',
      covering_relation_change: 0, beauty_face_auto_preset_id: '', beauty_body_auto_preset_id: '', beauty_face_auto_retouch_info: { face_id: [], beauty_face_auto_retouch_id: '' }, smart_color_mode: 0, is_from_intelligent_quality: false });
    const refs = s.extra_material_refs; refs.splice(refs.lastIndexOf(r.id), 1);
    let at = refs.length; for (let i = 0; i < refs.length; i++) if (findMat(c, refs[i])[0] === 'canvases') { at = i; break; }
    refs.splice(at, 0, r.id);
    return { ...result(), changed: true, blendId: r.id };
  }
  // ---------- basic adjustments (CC-065) ----------
  // One `materials.effects` entry per touched slider (see src/adjust.js for the layout and what is UNVERIFIED), listed once in the clip's
  // extra_material_refs. settings: { brightness: 20, ... } in the sliders' units; reset: true (every slider of the clip) or names. Only the named
  // sliders change; an entry shared with another clip is copied first (replaceExtra); a reset takes the entry off and deletes it when nothing else uses it.
  // source: where a new entry's resource comes from (findSource), null = look in this project only.
  adjust({ segmentId, settings, reset, source = null, dryRun = false } = {}) {
    return this._dry(dryRun, () => {
      const c = this.content, { tr, s } = this._find(segmentId), warnings = [];
      if (tr.type !== 'video' && tr.type !== 'adjust') throw new Error(`segment ${segmentId} is ${/^[aeiou]/.test(tr.type) ? 'an' : 'a'} ${tr.type} clip; only video and image clips and adjustment layers can be adjusted`);
      if (tr.type === 'video' && !(c.materials?.videos || []).some(m => m.id === s.material_id)) throw new Error(`segment ${segmentId} is ${(c.materials?.drafts || []).some(d => d.id === s.material_id) ? 'a compound clip; adjust the clips inside it' : 'not a video or image clip'}`);
      // HSL (CC-067): settings.hsl and the reset names "hsl" / "hsl.<colour>" are the `materials.hsl` entries (src/hsl.js)
      const split = splitHsl(settings, reset), { sets: hslSets, hslReset } = split;
      const sets = parseSettings(split.sliders), resets = parseReset(split.sliderReset);
      if (!sets.length && !resets && !hslSets.length && !hslReset) throw new Error('nothing to do: give settings ({ "brightness": 20 }) or reset (true, or a list of names)');
      const setting = sets.length + hslSets.length > 0;
      if (setting && (resets || hslReset)) throw new Error('give settings or reset, not both (reset first, then set)');
      const mine = () => this.clipExtras(segmentId, 'effects').filter(x => isAdjustMaterial(x.material));
      for (const adj of [...sets.map(x => x.adj), ...(resets || [])]) {
        const n = mine().filter(x => x.material.type === adj.type).length;
        if (n > 1) throw new Error(`clip ${segmentId} lists ${n} "${adj.name}" entries; this tool handles one per slider, so nothing changed`);
      }
      const myHsl = () => this.clipExtras(segmentId, 'hsl').filter(x => isHslMaterial(x.material));
      const bandEntry = b => myHsl().find(x => x.material.hsl_color_type === b.type);
      for (const b of [...hslSets.map(x => x.band), ...(hslReset?.bands || []), ...(hslReset?.all ? myHsl().map(x => bandByType(x.material.hsl_color_type)).filter(Boolean) : [])]) {
        const n = myHsl().filter(x => x.material.hsl_color_type === b.type).length;
        if (n > 1) throw new Error(`clip ${segmentId} lists ${n} hsl "${b.name}" entries; this tool handles one per colour, so nothing changed`);
      }
      const hslTargets = () => !hslReset ? [] : hslReset.all ? myHsl() : hslReset.bands.map(bandEntry).filter(Boolean);
      const hslKeys = objs(s.common_keyframes).some(g => typeof g.property_type === 'string' && g.property_type.startsWith('KFTypeHsl'));
      if (hslKeys && hslTargets().length) {
        const sliders = reset === true ? Object.keys(showAdjust(mine())) : [];
        throw new Error(`clip ${segmentId} has HSL keyframes, which this tool cannot edit or remove, so its hsl entries are left as they are; nothing changed${sliders.length ? `. To reset only the sliders, name them instead of reset: true: ${JSON.stringify(sliders)}` : ''}`);
      }
      const show = () => { const h = showHsl(myHsl()); return { ...showAdjust(mine()), ...(Object.keys(h).length && { hsl: h }) }; };
      const before = show();
      let changed = false;
      const setNow = [], resetNow = [];
      if (resets) {
        for (const adj of resets) {
          const cur = mine().find(x => x.material.type === adj.type);
          if (!cur) continue;
          const r = removeExtra(c, s, cur.id);
          if (!r.removed) throw new Error(`the "${adj.name}" entry ${cur.id} is also used by ${r.stillUsedBy.join(', ')}; nothing changed`);
          resetNow.push(adj.name); changed = true;
        }
      }
      for (const x of hslTargets()) {
        const name = `hsl.${hslName(x.material)}`, r = removeExtra(c, s, x.id);
        if (!r.removed) throw new Error(`the "${name}" entry ${x.id} is also used by ${r.stillUsedBy.join(', ')}; nothing changed`);
        resetNow.push(name); changed = true;
      }
      if (hslReset && resetNow.some(n => n.startsWith('hsl.')) && !myHsl().length && s.enable_hsl === true) s.enable_hsl = false;
      for (const { band, values } of hslSets) {
        const cur = bandEntry(band);
        if (cur) {
          const listed = refList(s).filter(x => x === cur.id).length;
          if (listed === 1 && Object.entries(values).every(([k, v]) => cur.material[k] === v)) continue;
          const rep = replaceExtra(c, s, cur.id, x => { Object.assign(x, values); });
          const l = refList(s); for (let i = l.length - 1; i >= 0; i--) if (l[i] === rep.id && l.indexOf(rep.id) !== i) l.splice(i, 1);
          if (rep.copied) warnings.push(`the "hsl.${band.name}" entry was shared with another clip, so this clip got its own copy`);
          setNow.push(`hsl.${band.name}`); changed = true; continue;
        }
        const src = findHslSource(c, source || findSource(c, null));
        if (!src) throw new Error('this project has no adjustment or hsl entry yet and CapCut\'s adjust bundle was not found in its effect cache on this computer, so its folder cannot be named (this tool does not invent paths); open HSL on one clip in CapCut once, then try again');
        const r = attachExtra(c, s, 'hsl', buildHsl(band, values, src));
        const refs = s.extra_material_refs; refs.splice(refs.lastIndexOf(r.id), 1);
        refs.splice(hslIndex(refs, id => findMat(c, id)[0], id => isAdjustMaterial(findMat(c, id)[1])), 0, r.id);
        setNow.push(`hsl.${band.name}`); changed = true;
      }
      if (hslSets.length && s.enable_hsl !== true) { s.enable_hsl = true; changed = true; }
      for (const { adj, ui } of sets) {
        const value = adjToStored(ui), cur = mine().find(x => x.material.type === adj.type);
        if (cur) {
          const listed = refList(s).filter(x => x === cur.id).length;
          if (cur.material.value === value && listed === 1) continue;
          const rep = replaceExtra(c, s, cur.id, x => { x.value = value; });
          const l = refList(s); for (let i = l.length - 1; i >= 0; i--) if (l[i] === rep.id && l.indexOf(rep.id) !== i) l.splice(i, 1);
          if (rep.copied) warnings.push(`the "${adj.name}" entry was shared with another clip, so this clip got its own copy`);
          setNow.push(adj.name); changed = true; continue;
        }
        const src = source || findSource(c, null);
        if (!src) throw new Error('this project has no adjustment yet and CapCut\'s adjust bundle was not found in its effect cache on this computer, so its folder cannot be named (this tool does not invent paths); adjust one clip in CapCut once, then try again');
        const r = attachExtra(c, s, 'effects', buildAdjust(adj, ui, src));
        const refs = s.extra_material_refs; refs.splice(refs.lastIndexOf(r.id), 1);
        refs.splice(insertIndex(refs, id => findMat(c, id)[0], id => findMat(c, id)[1]?.type, adj.type), 0, r.id);
        setNow.push(adj.name); changed = true;
      }
      if (setting && s.enable_adjust !== true) { s.enable_adjust = true; changed = true; }
      const now = show();
      if (hslSets.length && changed) {
        warnings.push('UNVERIFIED in CapCut: no real project holds a moved HSL slider (every real hsl entry is red with 0, 0, 0). hue, saturation and lightness are stored as whole numbers from -100 to 100 and the colour as hsl_color_type 1 to 8, as the app\'s engine code reads them');
        const unseen = hslSets.filter(x => x.band.type !== 1).map(x => x.band.name);
        if (unseen.length) warnings.push(`UNVERIFIED: ${unseen.join(', ')} - no real project holds an hsl entry of this colour, so its number and swatch come from the app's code`);
        if (hslKeys) warnings.push('this clip has HSL keyframes; they may override the values set here');
      }
      if (sets.length && setNow.some(n => !n.startsWith('hsl.'))) {
        warnings.push('UNVERIFIED in CapCut: no real project holds a slider that was moved (every real adjustment entry has value 0). The stored value is the slider / 100 (the app\'s adjust scripts clamp most to -1..1, fade to 0..1), the entry layout is copied from real untouched entries');
        const fresh = sets.filter(x => !byType(x.adj.type)?.seen && setNow.includes(x.adj.name)).map(x => x.adj.name);
        if (fresh.length) warnings.push(`UNVERIFIED: ${fresh.join(', ')} - no real project holds an entry of this type, so its type name and version string come from the app's bundle folder names`);
        if (sets.some(x => ['sharpen', 'clarity', 'grain'].includes(x.adj.name))) warnings.push('UNVERIFIED: sharpen, clarity and grain are limited to 0..100 (their scripts take 0..1); negative clarity may exist in CapCut');
      }
      return { segmentId, adjust: now, was: before, changed, ...(setNow.length && { set: setNow }), ...(resetNow.length && { reset: resetNow }), ...(warnings.length && { warnings }) };
    });
  }
  // ---------- basic masks (CC-043) ----------
  // A mask is one `common_mask` material (materials.common_mask), listed once in a video / image clip's extra_material_refs (before the
  // canvas, like the blend). NO real project holds one (13 projects, 209 clips: every common_mask list is empty), so the layout is
  // built from the app's own schema for the material (id, name, resource_type, resource_id, path, position_info, config, platform,
  // source_platform) and its command line tool's help (shapes rectangle | circle | heart | pentagram | line | mirror; fields width,
  // height, centerX, centerY, rotation (degrees), feather, roundCorner, invert; the tool only masks video and image clips). Evidence B.
  // config units, from the app's circle mask shader (read-only): centerX / centerY run -1..1 across the clip with 0 the middle,
  // width / height are fractions 0..1 of the clip, rotation is degrees, feather and roundCorner 0..1. All UNVERIFIED in CapCut:
  // the stored scale of the centre, the sign of y, aspectRatio (written as 1 for a new mask, kept afterwards) and the material's `path`.
  // shape: an entry of findMaskShape(), or null to remove the masks. The other options keep the mask's current value (new mask: x 0,
  // y 0, width 0.5, height 0.5, rotation 0, feather 0, round 0, invert false). A clip has one mask: setting another changes the one it
  // has in place (a shared one is copied first); extra ones from raw edits are removed. Every number is range checked before anything changes.
  setMask(segId, { shape, x, y, width, height, rotation, feather, round, invert } = {}) {
    const { tr, s } = this._find(segId), c = this.content;
    if (tr.type !== 'video') throw new Error(`segment ${segId} is ${/^[aeiou]/.test(tr.type) ? 'an' : 'a'} ${tr.type} clip; only video and image clips can have a mask`);
    if (!(c.materials?.videos || []).some(m => m.id === s.material_id)) throw new Error(`segment ${segId} is ${(c.materials?.drafts || []).some(d => d.id === s.material_id) ? 'a compound clip; set the mask on the clips inside it' : 'not a video or image clip'}`);
    const given = { x, y, width, height, rotation, feather, round };
    for (const [k, v] of Object.entries(given)) {
      if (v == null) continue;
      const [lo, hi] = MASK_RANGES[k];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new Error(`${k} must be a number from ${lo} to ${hi}`);
    }
    if (invert != null && typeof invert !== 'boolean') throw new Error('invert must be true or false');
    const masks = this.clipExtras(segId, 'common_mask');
    if (!shape) {
      if (Object.values(given).some(v => v != null) || invert != null) throw new Error('mask settings only go with a shape; to remove the mask leave them out');
      if (!masks.length) return { segmentId: segId, mask: null, changed: false };
      const removed = [];
      for (const m of masks) { const r = removeExtra(c, s, m.id); if (!r.removed) throw new Error(`the mask ${m.id} is also used by ${r.stillUsedBy.join(', ')}; nothing changed`); removed.push(m.material.name || m.id); }
      return { segmentId: segId, mask: null, changed: true, removed };
    }
    const cur = masks[0], old = isPlain(cur?.material.config) ? cur.material.config : {};
    const num = (v, k, d) => v ?? (typeof old[k] === 'number' ? old[k] : d);
    const config = { aspectRatio: typeof old.aspectRatio === 'number' ? old.aspectRatio : 1, centerX: num(x, 'centerX', 0), centerY: num(y, 'centerY', 0), feather: num(feather, 'feather', 0),
      height: num(height, 'height', 0.5), invert: invert ?? (typeof old.invert === 'boolean' ? old.invert : false), rotation: num(rotation, 'rotation', 0), roundCorner: num(round, 'roundCorner', 0), width: num(width, 'width', 0.5) };
    const warnings = ['masks are UNVERIFIED in CapCut: no real project holds one, so the unit of the centre and the stored layout are not confirmed'];
    if (config.roundCorner > 0 && shape.shape !== 'rectangle') warnings.push(`round only has an effect on a rectangle mask (this is ${shape.shape})`);
    const fields = { name: shape.name, resource_type: shape.resourceType, resource_id: shape.resourceId, path: shape.path, config };
    const view = { shape: shape.shape, x: config.centerX, y: config.centerY, width: config.width, height: config.height, rotation: config.rotation, feather: config.feather, round: config.roundCorner, invert: config.invert };
    const was = cur && { shape: Object.keys(MASK_SHAPES).find(k => MASK_SHAPES[k].resourceType === cur.material.resource_type) || cur.material.resource_type, x: old.centerX, y: old.centerY, width: old.width, height: old.height, rotation: old.rotation, feather: old.feather, round: old.roundCorner, invert: old.invert };
    const result = () => ({ segmentId: segId, mask: view, ...(was && { was }), warnings });
    if (cur) {
      const m = cur.material, same = Object.keys(fields).every(k => JSON.stringify(m[k]) === JSON.stringify(fields[k]));
      const listed = refList(s).filter(id => id === cur.id).length;
      for (const extra of masks.slice(1)) removeExtra(c, s, extra.id);
      if (same && masks.length === 1 && listed === 1) return { ...result(), changed: false };
      const rep = replaceExtra(c, s, cur.id, o => Object.assign(o, fields));
      const l = refList(s); for (let i = l.length - 1; i >= 0; i--) if (l[i] === rep.id && l.indexOf(rep.id) !== i) l.splice(i, 1);   // listed once
      return { ...result(), changed: true, replaced: true, maskId: rep.id };
    }
    const r = attachExtra(c, s, 'common_mask', { type: 'mask', ...fields, position_info: '', platform: 'all', source_platform: 1 });
    const refs = s.extra_material_refs; refs.splice(refs.lastIndexOf(r.id), 1);
    let at = refs.length; for (let i = 0; i < refs.length; i++) if (findMat(c, refs[i])[0] === 'canvases') { at = i; break; }
    refs.splice(at, 0, r.id);
    return { ...result(), changed: true, maskId: r.id };
  }
  // ---------- speed curves (CC-049) ----------
  // A speed curve is the `curve_speed` object of the clip's `speeds` material (mode 1; mode 0 and curve_speed null for a constant speed).
  // NO real project holds one (35 timelines, 1142 speed materials: all mode 0, curve_speed null/false), so the layout is UNVERIFIED in
  // CapCut: curve_speed = { id, name, type: 'curve_speed', speed_points: [{ x, y }] } where x is the position in the SOURCE range
  // (0..1) and y the speed (0.1..10); the app's library says "transferVideoPointXtoPlayPointX" (video point to play point), hence x in
  // source time. The speeds material's `speed` and the clip's `speed` hold the average (source length / clip length). Speed between points is
  // linear (UNVERIFIED), so the clip length is exact: the integral of 1 / speed over the source range (src/speedcurve.js), rounded to
  // a microsecond. source_timerange never changes; target_timerange.duration does. Keyframes (clip time) are moved so they stay on the
  // same picture; animations and fades are not refitted (validate warns); only video and audio clips; photos, text, compound and reversed clips are refused.
  _speedCurveOf(seg) { try { return clipExtras(this.content, seg, 'speeds').some(x => isPlain(x.material.curve_speed)); } catch { return false; } }
  setSpeedCurve(segId, { points, preset, remove = false, speed, ripple = false, dryRun = false } = {}) {
    const given = [points != null, preset != null, remove === true].filter(Boolean).length;
    if (given !== 1) throw new Error('give exactly one of points, preset or remove: true');
    if (speed != null && !remove) throw new Error('speed only goes with remove (the constant speed the clip gets back)');
    let pts = null, name = null;
    if (preset != null) { if (typeof preset !== 'string' || !Object.hasOwn(SPEED_PRESETS, preset)) throw new Error(`unknown preset ${JSON.stringify(preset)}; presets: ${Object.keys(SPEED_PRESETS).join(', ')}`); pts = checkPoints(SPEED_PRESETS[preset]); name = preset; }
    else if (points != null) { pts = checkPoints(points); name = 'Custom'; }
    const constSpeed = speed == null ? 1 : speed;
    if (remove && (typeof constSpeed !== 'number' || !Number.isFinite(constSpeed) || constSpeed < SPEED_MIN || constSpeed > 100)) throw new Error(`speed must be a number from ${SPEED_MIN} to 100`);
    return this._dry(dryRun, () => {
      const c = this.content, { tr, s } = this._find(segId), ti = c.tracks.indexOf(tr), t = s.target_timerange, st = s.source_timerange;
      if (tr.type !== 'video' && tr.type !== 'audio') throw new Error(`segment ${segId} is ${/^[aeiou]/.test(tr.type) ? 'an' : 'a'} ${tr.type} clip; only video and audio clips have a speed`);
      const main = findMat(c, s.material_id);
      if (tr.type === 'video' ? !(main[0] === 'videos' && main[1]?.type !== 'photo') : main[0] !== 'audios') throw new Error(`segment ${segId} is ${main[0] === 'drafts' ? 'a compound clip' : main[1]?.type === 'photo' ? 'a photo, which has no source range to speed up' : 'not a plain ' + tr.type + ' clip'}; speed curves are for video and audio clips`);
      if (s.reverse === true) throw new Error(`segment ${segId} is reversed; a reversed clip with a speed curve has no example, so it is refused`);
      if (!isPlain(st) || !(st.duration > 0) || !isPlain(t)) throw new Error(`segment ${segId} has no source range`);
      const sp = clipExtras(c, s, 'speeds'), cur = sp[0];
      const wasCs = cur?.material.curve_speed, had = isPlain(wasCs), oldPts = had ? readCurvePoints(wasCs) : null;
      const srcDur = st.duration, oldDur = t.duration, oldEnd = t.start + oldDur;
      const newDur = remove ? Math.round(srcDur / constSpeed) : outputDuration(pts, srcDur);
      if (!(newDur > 0)) throw new Error('the new clip length would be 0');
      if (!Number.isSafeInteger(t.start + newDur)) throw new Error('that time is out of range');
      const avg = srcDur / newDur, delta = newDur - oldDur, fps = typeof c.fps === 'number' && c.fps > 0 ? c.fps : 30;
      // keyframes sit in clip time: they follow the picture, which needs to know the old mapping
      const kfs = objs(s.common_keyframes).flatMap(g => objs(g.keyframe_list).filter(goodPt));
      const mapOld = had && !oldPts ? null : (f => oldPts ? sourceAt(oldPts, f) : f);
      if (kfs.length && !mapOld) throw new Error(`segment ${segId} has keyframes and a speed curve in a layout this tool does not know, so the keyframes cannot be moved; clear them first (capcut_clear_keyframes)`);
      // room on the track
      const others = (tr.segments || []).filter(x => x !== s && isPlain(x.target_timerange));
      if (delta > 0 && !ripple) {
        const hit = others.filter(x => x.target_timerange.start >= oldEnd && x.target_timerange.start < t.start + newDur).sort((a, b) => a.target_timerange.start - b.target_timerange.start)[0];
        if (hit) throw new Error(`refused, nothing changed: the clip would become ${newDur / US} s long and run into clip ${hit.id} on track ${ti}, which starts at ${hit.target_timerange.start / US} s; ${(t.start + newDur - hit.target_timerange.start) / US} s more room is needed (move the later clips, or pass ripple: true to shift them)`);
      }
      const warnings = [];
      if (!remove) warnings.push('the speed curve is UNVERIFIED in CapCut: no real project holds one; the field names (curve_speed.speed_points, point objects { x, y }, mode 1), the units (x 0..1 of the source range, y a speed multiplier) and x meaning source time and the straight-line speed between points are our own choice, so the length CapCut shows may differ');
      if (tr.type === 'audio' || (c.materials?.videos || []).some(m => m.id === s.material_id && m.has_audio !== false)) warnings.push('the sound follows the speed: its pitch changes with it unless the clip keeps its pitch (set keepPitch with capcut_set_props)');
      if (had && !oldPts) warnings.push('the clip already had a speed curve in a layout this tool does not know; it was replaced');
      if (clipExtras(c, s, 'audio_fades').some(x => x.material.fade_in_duration > 0 || x.material.fade_out_duration > 0) || clipExtras(c, s, 'material_animations').some(x => objs(x.material.animations).length)) if (delta !== 0) warnings.push('the clip length changed: its fades and animations are not refitted (capcut_validate says if they no longer fit)');
      if (clipExtras(c, s, 'transitions').length && delta !== 0) warnings.push('the clip has a transition and its length changed: check the join with the next clip');
      if (delta < 0 && !ripple && others.some(x => x.target_timerange.start === oldEnd)) warnings.push(`the clip is ${-delta / US} s shorter and a gap opens before the next clip (ripple: true closes it)`);
      if (remove && !had) throw new Error(`segment ${segId} has no speed curve to remove; nothing changed (use capcut_set_props speed for a constant speed)`);
      if (remove && speed == null) warnings.push('no speed was given, so the clip plays at a constant 1x (pass speed to choose another)');
      const result = { segmentId: segId, ...(remove ? { curve: null, constantSpeed: constSpeed } : { curve: { name, points: pts } }), lengthBeforeSec: oldDur / US, lengthSec: newDur / US, lengthUs: newDur, lengthFrames: +(newDur * fps / US).toFixed(2), averageSpeed: avg, changedLengthSec: delta / US, changed: true };
      // ---- apply ----
      let moved = [];
      if (kfs.length) {
        const mapNew = remove ? (f => f) : (f => timeAt(pts, f));
        keepDuckMark(s.common_keyframes, () => { for (const g of objs(s.common_keyframes)) {
          if (!Array.isArray(g.keyframe_list)) continue;
          const seen = new Set();
          g.keyframe_list = g.keyframe_list.filter(p => {
            if (!goodPt(p)) return true;
            const f = oldDur > 0 ? Math.min(1, Math.max(0, p.time_offset / oldDur)) : 0;
            p.time_offset = Math.min(Math.round(mapNew(mapOld(f)) * newDur), newDur);
            if (seen.has(p.time_offset)) return false; seen.add(p.time_offset); return true;
          });
        } });
      }
      const patch = o => { if (remove) { o.mode = 0; o.speed = constSpeed; o.curve_speed = null; } else { o.mode = 1; o.speed = avg; o.curve_speed = { id: idMaker(c)(), name, type: 'curve_speed', speed_points: pts.map(p => ({ ...p })) }; } return o; };
      if (cur) replaceExtra(c, s, cur.id, patch);
      else if (!remove) { const r = attachExtra(c, s, 'speeds', { type: 'speed', mode: 0, speed: 1, curve_speed: null }); patch(r.material); const l = s.extra_material_refs; l.splice(l.lastIndexOf(r.id), 1); l.unshift(r.id); }
      s.speed = remove ? constSpeed : avg; t.duration = newDur;
      if (ripple && delta !== 0) {
        this._rippleAnchors();
        const before = c.tracks.map(x => [...(x.segments || [])]), newStart = new Map();
        for (const x of others) if (x.target_timerange.start >= oldEnd) { newStart.set(x.id, x.target_timerange.start + delta); moved.push({ segmentId: x.id, fromSec: x.target_timerange.start / US, toSec: (x.target_timerange.start + delta) / US }); }
        if (newStart.size) this._rippleApply([ti], newStart, before);
        if (moved.length) warnings.push('only this track was shifted; clips on other tracks (captions, music) stay where they are');
      }
      this._recalcDuration();
      return { ...result, ...(moved.length && { shiftedCount: moved.length, shifted: moved.slice(0, 200) }), warnings };
    });
  }
  // ---------- chroma key (CC-045) ----------
  // A chroma key is one `chromas` material, listed once in a video / image clip's extra_material_refs (before the canvas, like the
  // mask). NO real project holds one (13 projects: every `chromas` list is empty), so the layout is Evidence B, built from the
  // installed app's schema for the material (name, color string, intensity_value, shadow_value, edge_smooth_value, spill_value,
  // should_transfer_color, version, path, resource_id, effect_id) its downgrade script (version "v2" = Chroma2) and its Chroma2 effect (INTENSITY and SHADOW sliders 0..1); the app's command line
  // tool (`draft algo chroma_color_matting`) says the colour is "#RRGGBBAA" and the values 0..1 or 0-100%. The tool takes strength and shadow as the panel shows them (0..100) and stores
  // value / 100. The colour is written as "#RRGGBBFF" (the CLI's form; alpha other than FF refused); version "v2"; path = the Chroma2 folder (project's root, else the app's; UNVERIFIED whether CapCut needs it). The clip's
  // own fields are untouched. color null / remove true removes the key and its material. A clip has one key: setting another
  // changes it in place (a shared one is copied first); extra ones from raw edits are removed. Only video and image clips.
  setChromaKey(segId, { color, strength, shadow, remove = false } = {}) {
    const { tr, s } = this._find(segId), c = this.content;
    if (tr.type !== 'video') throw new Error(`segment ${segId} is ${/^[aeiou]/.test(tr.type) ? 'an' : 'a'} ${tr.type} clip; only video and image clips can have a chroma key`);
    if (!(c.materials?.videos || []).some(m => m.id === s.material_id)) throw new Error(`segment ${segId} is ${(c.materials?.drafts || []).some(d => d.id === s.material_id) ? 'a compound clip; set the chroma key on the clips inside it' : 'not a video or image clip'}`);
    for (const [k, v] of [['strength', strength], ['shadow', shadow]]) {
      if (v == null) continue;
      const [lo, hi] = CHROMA_RANGES[k];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new Error(`${k} must be a number from ${lo} to ${hi}`);
    }
    const hexColor = color == null ? null : parseHexColor(color);
    const keys = this.clipExtras(segId, 'chromas');
    if (remove || color === null) {
      if (color != null || strength != null || shadow != null) throw new Error('chroma key settings only go with a key; to remove it leave them out');
      if (!keys.length) return { segmentId: segId, chroma: null, changed: false };
      const removed = [];
      for (const k of keys) { const r = removeExtra(c, s, k.id); if (!r.removed) throw new Error(`the chroma key ${k.id} is also used by ${r.stillUsedBy.join(', ')}; nothing changed`); removed.push(k.material.name || k.id); }
      return { segmentId: segId, chroma: null, changed: true, removed };
    }
    const cur = keys[0], old = cur?.material || {};
    if (!cur && !hexColor) throw new Error('a new chroma key needs color (for example "#00ff00"; capcut_suggest_chroma_color can find it); to remove one pass color null');
    const val = (v, d, k) => v ?? (typeof old[k] === 'number' ? fromStored(old[k]) : d);
    const view = { color: hexColor || (typeof old.color === 'string' ? old.color : ''), strength: val(strength, CHROMA_DEFAULTS.strength, 'intensity_value'), shadow: val(shadow, CHROMA_DEFAULTS.shadow, 'shadow_value') };
    const fields = { name: CHROMA_NAME, color: view.color, intensity_value: toStored(view.strength), shadow_value: toStored(view.shadow) };
    view.strength = fromStored(fields.intensity_value); view.shadow = fromStored(fields.shadow_value);   // echo what is stored
    const was = cur && { color: old.color, strength: typeof old.intensity_value === 'number' ? fromStored(old.intensity_value) : undefined, shadow: typeof old.shadow_value === 'number' ? fromStored(old.shadow_value) : undefined };
    const warnings = ['the chroma key is UNVERIFIED in CapCut: no real project holds one; the layout and the "#RRGGBBFF" colour come from the app\'s schema and command line tool, and the empty or Chroma2 path / resource_id / effect_id are unproven'];
    if (c.tracks.indexOf(tr) === 0) warnings.push('this clip is on the main track (index 0): nothing is below it, so the keyed-out area shows black (only a clip placed above another one shows it)');
    if (view.strength === 0) warnings.push('strength 0 removes nothing (the app shows the picture unchanged)');
    const result = () => ({ segmentId: segId, chroma: view, ...(was && { was }), warnings });
    if (cur) {
      const m = cur.material, same = Object.keys(fields).every(k => JSON.stringify(m[k]) === JSON.stringify(fields[k]));
      const listed = refList(s).filter(id => id === cur.id).length;
      for (const extra of keys.slice(1)) { const r = removeExtra(c, s, extra.id); if (!r.removed) throw new Error(`the chroma key ${extra.id} is also used by ${r.stillUsedBy.join(', ')}; nothing changed`); }
      if (same && keys.length === 1 && listed === 1) return { ...result(), changed: false };
      const rep = replaceExtra(c, s, cur.id, o => Object.assign(o, fields));
      const l = refList(s); for (let i = l.length - 1; i >= 0; i--) if (l[i] === rep.id && l.indexOf(rep.id) !== i) l.splice(i, 1);   // listed once
      return { ...result(), changed: true, replaced: true, chromaId: rep.id };
    }
    const r = attachExtra(c, s, 'chromas', { type: 'chroma', ...fields, edge_smooth_value: 0, spill_value: 0, should_transfer_color: false, version: 'v2', path: chromaPath(c), resource_id: '', effect_id: '' });
    const refs = s.extra_material_refs; refs.splice(refs.lastIndexOf(r.id), 1);
    let at = refs.length; for (let i = 0; i < refs.length; i++) if (findMat(c, refs[i])[0] === 'canvases') { at = i; break; }
    refs.splice(at, 0, r.id);
    return { ...result(), changed: true, chromaId: r.id };
  }
  // The colour most likely to be keyed out: reads ONE frame of the clip's own media (never a path from the caller) and returns the
  // dominant saturated colour (method: see chroma.js). Read-only: nothing is staged or changed. atSec is a TIMELINE time inside the clip.
  suggestChromaColor(segId, { atSec } = {}) {
    const { tr } = this._find(segId);
    if (tr.type !== 'video') throw new Error(`segment ${segId} is ${/^[aeiou]/.test(tr.type) ? 'an' : 'a'} ${tr.type} clip; a colour can only be suggested for a video or image clip`);
    if (atSec !== undefined && !(Number.isFinite(atSec) && atSec >= 0)) throw new Error('atSec must be 0 or more');
    const picked = pickClip(this.content, { atUs: atSec === undefined ? undefined : Math.round(atSec * US), segmentId: segId });
    const f = frameSource(this.content, picked, this.dir);
    const info = inspectMedia(f.file);
    if (info.kind !== f.kind) throw new Error(`the media file of clip ${segId} is ${info.kind === 'audio' ? 'sound only' : 'a ' + info.kind}, not ${f.kind === 'video' ? 'a video' : 'an image'}`);
    if (f.kind === 'video' && info.durationUs && f.sourceUs > info.durationUs) throw new Error(`the time maps to ${sec3(f.sourceUs)} s of the file, which is only ${sec3(info.durationUs)} s long`);
    const found = dominantColor(readFrame(f.file, f.kind === 'video' ? f.sourceUs : 0));
    return { segmentId: segId, color: found.color, share: found.share, saturated: found.saturated, atSec: sec3(picked.atUs), method: 'most common hue (12 bins, saturation >= 0.3, brightness >= 0.2) in a 64-pixel-wide frame; mean colour of that bin', ...(!found.saturated && { warnings: ['the frame has no saturated colour (grey, black or white); the most common colour is given, which is probably not a screen'] }) };
  }
  // ---------- canvas background (CC-042) ----------
  // A clip's background is its `canvases` material, listed once in extra_material_refs. Real projects (13 projects, 209 clips,
  // read-only): every clip has exactly one; 207 are the default { type "canvas_color", color "", blur 0, image "", album_image "",
  // image_id "", image_name "", source_platform 0, team_id "" }, one is `canvas_blur` with blur 0.375 (the other fields as the
  // default), one has type "none" (fields as the default). No real canvas_image and no real canvas with a colour exists, so:
  //  - colour: stored as "#RRGGBB" in `color` (UNVERIFIED in CapCut: only the empty default was seen);
  //  - blur: CapCut offers four levels; 0.375 is the one seen, the others (0.0625, 0.75, 1) are UNVERIFIED. Any 0..1 value snaps
  //    to the nearest level;
  //  - image: the file is checked like a cover image (ffsafe whitelist), staged in the session and copied to
  //    <project>/Resources/canvas_image/<id>.<ext> when the project is saved; `image` holds that absolute path and `image_name` the
  //    file's name. UNVERIFIED in CapCut (Evidence B: the real folder and fields are unknown; needs a sample);
  //  - none: back to the default (canvas_color, empty), the form 207 of 209 real clips have.
  // The canvas is changed in place (same place in the list); a shared one is copied first (replaceExtra); extra canvases of a clip
  // (raw edits) are removed; a clip without one gets one (placed before the animation / channel extras). Only video and image clips.
  setBackground(segId, { type, color, blur, file } = {}) {
    const { tr, s } = this._find(segId), c = this.content;
    if (tr.type !== 'video') throw new Error(`segment ${segId} is ${/^[aeiou]/.test(tr.type) ? 'an' : 'a'} ${tr.type} clip; only video and image clips have a background`);
    if (!(c.materials?.videos || []).some(m => m.id === s.material_id)) throw new Error(`segment ${segId} is ${(c.materials?.drafts || []).some(d => d.id === s.material_id) ? 'a compound clip; set the background on the clips inside it' : 'not a video or image clip'}`);
    if (!BG_TYPES.includes(type)) throw new Error(`type must be one of ${BG_TYPES.map(t => JSON.stringify(t)).join(', ')}`);
    for (const [k, v, t] of [['color', color, 'color'], ['blur', blur, 'blur'], ['file', file, 'image']]) if (v !== undefined && v !== null && type !== t) throw new Error(`${k} only goes with type "${t}"`);
    const canvases = this.clipExtras(segId, 'canvases'), cur = canvases[0], warnings = [];
    const fields = { color: '', blur: 0, image: '', image_name: '' };
    let stage = null;
    if (type === 'color') {
      const m = typeof color === 'string' && /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(color.trim());
      if (!m) throw new Error('color must be "#rrggbb" (or "#rgb")');
      let h = m[1].toUpperCase(); if (h.length === 3) h = [...h].map(x => x + x).join('');
      fields.color = '#' + h;
      warnings.push('the colour format is UNVERIFIED in CapCut: no real project holds a canvas colour');
    } else if (type === 'blur') {
      if (blur != null && (typeof blur !== 'number' || !Number.isFinite(blur) || blur < 0 || blur > 1)) throw new Error('blur must be a number from 0 to 1 (snapped to the nearest CapCut level: ' + BG_BLUR_LEVELS.join(', ') + ')');
      const want = blur ?? (cur?.material.type === 'canvas_blur' && BG_BLUR_LEVELS.includes(cur.material.blur) ? cur.material.blur : 0.375);
      fields.blur = BG_BLUR_LEVELS.reduce((a, b) => (Math.abs(b - want) < Math.abs(a - want) ? b : a));
      if (blur != null && fields.blur !== blur) warnings.push(`blur ${blur} snapped to the nearest level, ${fields.blur}`);
      if (fields.blur !== 0.375) warnings.push('only the level 0.375 appears in real projects; the other levels are UNVERIFIED');
    } else if (type === 'image') {
      if (typeof file !== 'string' || !file) throw new Error('type "image" needs file (absolute path of an image)');
      const info = checkCoverImage(file);
      const ext = /^\.[a-z0-9]{1,5}$/.test(path.extname(file).toLowerCase()) ? path.extname(file).toLowerCase() : '.png';
      const dest = path.join(this.dir, 'Resources', 'canvas_image', `${uid()}${ext}`);
      fields.image = dest; fields.image_name = path.basename(file);
      stage = { dest, bytes: fs.readFileSync(file), name: fields.image_name };
      warnings.push('the image background is UNVERIFIED in CapCut (no real project holds one): the file is copied to Resources/canvas_image and its path stored; needs a sample');
      if (info.width <= 0) throw new Error(`could not read the size of ${file}`);
    } else if (file != null) throw new Error('file only goes with type "image"');
    const kind = { none: 'canvas_color', color: 'canvas_color', blur: 'canvas_blur', image: 'canvas_image' }[type];
    const all = { type: kind, ...fields, album_image: '', image_id: '', source_platform: 0, team_id: '' };
    const keep = ['type', 'color', 'blur', 'image', 'image_name', 'album_image', 'image_id'];
    const out = () => ({ segmentId: segId, background: { type, ...(type === 'color' && { color: fields.color }), ...(type === 'blur' && { blur: fields.blur }), ...(type === 'image' && { image: fields.image, imageName: fields.image_name }) }, ...(cur && { was: BG_NAME(cur.material) }), ...(warnings.length && { warnings }) });
    if (cur) {
      const m = cur.material, same = !stage && keep.every(k => m[k] === all[k]) && canvases.length === 1 && refList(s).filter(x => x === cur.id).length === 1;
      const extraIds = canvases.slice(1).map(x => x.id);
      for (const id of extraIds) removeExtra(c, s, id);
      if (same) return { ...out(), changed: false };
      const rep = replaceExtra(c, s, cur.id, x => Object.assign(x, all));
      const l = refList(s); for (let i = l.length - 1; i >= 0; i--) if (l[i] === rep.id && l.indexOf(rep.id) !== i) l.splice(i, 1);   // listed once
      if (stage) this.staged = [...this.staged, stage];
      return { ...out(), changed: true, canvasId: rep.id, ...(rep.copied && { copied: true }), ...(stage && { willCopy: [{ from: file, to: path.relative(this.dir, stage.dest).split(path.sep).join('/') }] }) };
    }
    if (type === 'none') return { ...out(), changed: false };
    const r = attachExtra(c, s, 'canvases', { ...all, type: kind });
    const refs = s.extra_material_refs; refs.splice(refs.lastIndexOf(r.id), 1);
    let at = refs.length; for (let i = 0; i < refs.length; i++) if (BG_AFTER.has(findMat(c, refs[i])[0])) { at = i; break; }
    refs.splice(at, 0, r.id);
    if (stage) this.staged = [...this.staged, stage];
    return { ...out(), changed: true, canvasId: r.id, ...(stage && { willCopy: [{ from: file, to: path.relative(this.dir, stage.dest).split(path.sep).join('/') }] }) };
  }
  // staged background images that a canvas of this timeline still names (the others are never written)
  stagedImagesInUse() {
    const used = new Set((this.content.materials?.canvases || []).map(m => m?.image));
    return this.staged.filter(f => used.has(f.dest));
  }
  // ---------- clip animations (video, image and text clips) ----------
  // Format, from one real project (an "in" animation on a video clip; everything else here follows CapCut's own panel and is
  // UNVERIFIED in CapCut, see README): a clip lists one `material_animations` material (type sticker_animation,
  // multi_language_current "none") in its extra_material_refs, right after `canvases`; real clips that have no animation still
  // carry one with `animations: []` (text clips too). Its `animations` list holds one entry per animation: { id (= resource_id),
  // type "in" | "out" | "group" (group = the panel's "combo"), start, duration (microseconds, timeline time), path (the asset's
  // folder in CapCut's effect cache), platform "all", resource_id, third_resource_id "0", source_platform 1, name, category_id,
  // category_name, panel "video", material_type, anim_adjust_params null, request_id }. An "in" starts at 0; an "out" starts at
  // clip length - duration; a combo starts at 0 and replaces in/out (CapCut's panel offers either a combo or in and/or out).
  // The default length of an animation is in the asset's own extra.json (setting.animation_duration, seconds).
  // Text clips (CC-085, no real example): the same material and entry fields, types "in", "out" and "loop" (all three may be set
  // together; no combo), panel "" and material_type "sticker". A loop has no length of its own: it starts at the in's start (0)
  // and lasts until the "out" starts (the clip's end without one), so it is recomputed on set, clear, split and trim. Panel,
  // material_type and the loop's span follow pyCapCut's behaviour and are UNVERIFIED in CapCut. The panel's "caption"
  // animations (type "caption") are not handled; only clearing everything removes one.
  // Trimming a text moves its out back to the end. Other trims and speed changes do not refit animations (validate warns).
  _animationTarget(segId) {
    const { tr, s } = this._find(segId);
    if (tr.type !== 'video' && tr.type !== 'text') throw new Error(`segment ${segId} is ${/^[aeiou]/.test(tr.type) ? 'an' : 'a'} ${tr.type} clip; only video, image and text clips can have animations`);
    const text = tr.type === 'text';
    let m;
    if (text) m = this._textClip(segId).m;   // refuses templates and unreadable texts
    else {
      m = (this.content.materials?.videos || []).find(x => x.id === s.material_id);
      if (!m) throw new Error(`segment ${segId} is ${(this.content.materials?.drafts || []).some(d => d.id === s.material_id) ? 'a compound clip; animate the clips inside it' : 'not a video or image clip'}`);
    }
    if (!(s.target_timerange?.duration > 0)) throw new Error(`segment ${segId} has no length`);
    const mats = this.clipExtras(segId, 'material_animations');
    if (mats.length > 1) throw new Error(`segment ${segId} has ${mats.length} animation materials; fix that first (capcut_raw_patch)`);
    return { s, m, text, dur: s.target_timerange.duration, mat: mats[0] || null, list: objs(mats[0]?.material.animations) };
  }
  _textTrack(trackIndex) {
    const tr = this.content.tracks[trackIndex];
    if (!tr) throw new Error(`no track at index ${trackIndex}`);
    if (tr.type !== 'text') throw new Error(`track ${trackIndex} is a ${tr.type} track; trackIndex animates all captions of a text track (use segmentId for one clip)`);
    const ids = (tr.segments || []).map(s => s.id);
    if (!ids.length) throw new Error(`track ${trackIndex} has no clips`);
    return ids;
  }
  // which animations the target takes: "text" or "video". Refuses a target that cannot be animated at all.
  animationFamily({ segmentId, trackIndex, kind } = {}) {
    if ((segmentId == null) === (trackIndex == null)) throw new Error('give either segmentId (one clip) or trackIndex (every clip of a text track)');
    if (trackIndex != null) { const [first] = this._textTrack(trackIndex); if (kind != null) this._checkKind(kind, true, first); return 'text'; }
    const { text } = this._animationTarget(segmentId);
    if (kind != null) this._checkKind(kind, text, segmentId);
    return text ? 'text' : 'video';
  }
  _checkKind(kind, text, segId) {
    if (text && kind === 'combo') throw new Error(`segment ${segId} is a text clip; text clips have in, out and loop animations, not combo`);
    if (!text && kind === 'loop') throw new Error(`segment ${segId} is a video or image clip; it has in, out and combo animations, not loop`);
  }
  // run `fn(segmentId)` on every clip of a text track: all of them or none (the session edit rolls back), naming the clips that refuse
  _onTrack(trackIndex, fn) {
    const results = [], failed = [];
    for (const id of this._textTrack(trackIndex)) { try { results.push(fn(id)); } catch (e) { failed.push(`${id}: ${e.message}`); } }
    if (failed.length) throw new Error(`nothing changed; ${failed.length} of ${failed.length + results.length} clips on track ${trackIndex} refuse: ${failed.slice(0, 5).join(' | ')}${failed.length > 5 ? ' | ...' : ''}`);
    const changed = results.filter(r => r.changed);
    const noTime = results.filter(r => r.loopHasNoTime).length;
    return { trackIndex, changed: changed.length > 0, clips: results.length, clipsChanged: changed.length, ...(noTime && { loopsWithNoTime: noTime }), results: results.slice(0, MAX_ANIM_REPORTED), ...(results.length > MAX_ANIM_REPORTED && { resultsTruncated: true }) };
  }
  // one clip (segmentId) or every clip of a text track (trackIndex); dryRun works on a copy and changes nothing
  animate(op, { segmentId, trackIndex, dryRun = false, ...opts } = {}) {
    const real = this.content;
    if (dryRun) this.content = clone(real);
    try {
      this.animationFamily({ segmentId, trackIndex, kind: opts.kind });
      const one = id => op === 'set' ? this.setAnimation(id, opts) : this.clearAnimation(id, opts.kind);
      const r = trackIndex == null ? one(segmentId) : this._onTrack(trackIndex, one);
      return dryRun ? { dryRun: true, ...r } : r;
    } finally { this.content = real; }
  }
  _writeAnimations(s, mat, list) {
    if (mat) { const r = replaceExtra(this.content, s, mat.id, m => { m.animations = list; }); return { id: r.id, copied: r.copied }; }
    const r = attachExtra(this.content, s, 'material_animations', { type: 'sticker_animation', multi_language_current: 'none', animations: list });
    const refs = s.extra_material_refs; refs.splice(refs.lastIndexOf(r.id), 1);   // CapCut lists it right after the canvases
    let at = refs.length; for (let i = 0; i < refs.length; i++) if (findMat(this.content, refs[i])[0] === 'canvases') at = i + 1;
    refs.splice(at, 0, r.id);
    return { id: r.id, copied: false };
  }
  // after a text clip's length changed: in, out and loop are placed again (their lengths stay, the loop follows the out)
  _placeTextClip(s) {
    for (const x of clipExtras(this.content, s, 'material_animations')) {
      const next = placeTextAnimations(clone(objs(x.material.animations)), s.target_timerange.duration);
      if (JSON.stringify(next) !== JSON.stringify(objs(x.material.animations))) replaceExtra(this.content, s, x.id, m => { m.animations = next; });
    }
  }
  // a split text: the "in" stays with the first half, the "out" with the second, a loop with both; in and out are cut to their half and the loop fills it up to the out
  _splitTextAnimations(left, right) {
    for (const [s, gone] of [[left, 'out'], [right, 'in']]) for (const x of clipExtras(this.content, s, 'material_animations')) {
      const list = objs(x.material.animations);
      if (!list.length) continue;
      const dur = s.target_timerange.duration;
      const next = list.filter(a => a.type !== gone).map(a => ({ ...a, ...(a.duration > dur && { duration: dur }) }));
      replaceExtra(this.content, s, x.id, m => { m.animations = placeTextAnimations(next, dur); });
    }
  }
  // Set (or replace) the in, out, combo (video) or loop (text) animation of a clip. asset: { id, resourceId?, name, path?, categoryId?,
  // categoryName?, defaultDurUs?, template? } (template: a full animation entry of this project to copy the other fields from).
  // durUs omitted: the asset's default, cut down to what fits. In and out together, or a combo, must fit inside the clip. A loop
  // takes no durUs: it gets the clip up to the out. A combo removes in/out and the other way round.
  setAnimation(segId, { kind, asset, durUs } = {}) {
    if (!['in', 'out', 'combo', 'loop'].includes(kind)) throw new Error('kind must be "in", "out", "loop" (text) or "combo" (video and image)');
    if (!isPlain(asset) || typeof asset.id !== 'string' || !asset.id) throw new Error('asset needs an id');
    const type = kind === 'combo' ? 'group' : kind;
    const { s, m, text, dur, mat, list } = this._animationTarget(segId);
    this._checkKind(kind, text, segId);
    if (text && list.some(a => a.type === 'caption')) throw new Error(`segment ${segId} has a caption animation, which is not handled together with in, out or loop; remove it first (capcut_clear_animation without kind)`);
    if (kind === 'loop' && durUs != null) throw new Error('a loop animation has no length of its own: it fills the clip up to the out animation; leave out durSec');
    if (durUs != null && (typeof durUs !== 'number' || !Number.isFinite(durUs) || Math.round(durUs) < 1)) throw new Error('durSec must be a positive number');
    const dropped = list.filter(a => kind === 'combo' ? a.type === 'in' || a.type === 'out' : a.type === 'group');
    const kept = list.filter(a => !dropped.includes(a) && a.type !== type);
    const timed = kept.filter(a => kind === 'loop' ? a.type === 'out' : a.type !== 'loop');   // what shares the clip with this one
    const room = dur - timed.reduce((n, a) => n + (a.duration || 0), 0);
    if (room < 1) throw new Error(`the clip (${dur / US}s) is already filled by its ${timed.map(a => a.type).join(' and ')} animation; shorten or clear it first`);
    let d, defaulted = false, clamped = false;
    if (kind === 'loop') d = loopSpan(kept, dur).duration;
    else if (durUs != null) {
      d = Math.round(durUs);
      if (d > room) throw new Error(kind === 'combo' || !timed.length ? `a ${kind} animation of ${d / US}s is longer than the clip (${dur / US}s)` : `${kind} animation ${d / US}s plus the ${timed[0].type} animation ${(dur - room) / US}s is longer than the clip (${dur / US}s); at most ${room / US}s fits`);
    } else {
      d = Math.round(asset.defaultDurUs > 0 ? asset.defaultDurUs : (asset.template?.duration > 0 ? asset.template.duration : text ? US / 2 : US)); defaulted = true;
      if (d > room) { d = room; clamped = true; }
    }
    const t = asset.template, materialType = text ? 'sticker' : m.type === 'photo' ? 'photo' : 'video';
    const entry = isPlain(t) ? clone(t) : { id: asset.id, platform: 'all', resource_id: asset.resourceId || asset.id, third_resource_id: '0', source_platform: 1, name: asset.name || '',
      category_id: asset.categoryId || '', category_name: asset.categoryName || '', panel: text ? '' : 'video', material_type: materialType, anim_adjust_params: null, request_id: '' };
    Object.assign(entry, { type, start: kind === 'out' ? dur - d : 0, duration: d, material_type: materialType });
    if (typeof asset.path === 'string' && asset.path) entry.path = asset.path; else if (typeof entry.path !== 'string') entry.path = '';
    const next = [...clone(kept), entry].sort((a, b) => (ANIM_ORDER[a.type] ?? 9) - (ANIM_ORDER[b.type] ?? 9));
    if (text) placeTextAnimations(next, dur);
    const before = list.find(a => a.type === type);
    if (JSON.stringify(next) === JSON.stringify(list)) return { segmentId: segId, kind, name: entry.name, durSec: d / US, changed: false };
    const w = this._writeAnimations(s, mat, next);
    return { segmentId: segId, kind, assetId: entry.resource_id, name: entry.name, startSec: entry.start / US, durSec: entry.duration / US, changed: true, ...(next.some(a => a.type === 'loop' && !a.duration) && { loopHasNoTime: true }), ...(defaulted && { defaultLength: clamped ? 'cut to fit the clip' : 'asset default' }),
      ...(before && { replaced: before.name || type }), ...(dropped.length && { removed: dropped.map(a => a.type === 'group' ? 'combo' : a.type) }), ...(w.copied && { ownCopyMade: true }) };
  }
  // Remove one kind of animation of a clip (all of them without kind). CapCut keeps the empty animation material, so does this.
  clearAnimation(segId, kind) {
    if (kind != null && !['in', 'out', 'combo', 'loop'].includes(kind)) throw new Error('kind must be "in", "out", "loop" (text) or "combo" (video and image)');
    const { s, text, dur, mat, list } = this._animationTarget(segId);
    if (kind != null) this._checkKind(kind, text, segId);
    const gone = list.filter(a => kind == null || a.type === (kind === 'combo' ? 'group' : kind));
    if (!gone.length) return { segmentId: segId, ...(kind && { kind }), changed: false, message: 'nothing to remove' };
    const rest = clone(list.filter(a => !gone.includes(a)));
    const w = this._writeAnimations(s, mat, text ? placeTextAnimations(rest, dur) : rest);
    return { segmentId: segId, changed: true, removed: gone.map(a => ({ kind: a.type === 'group' ? 'combo' : a.type, name: a.name })), ...(w.copied && { ownCopyMade: true }) };
  }
  // ---------- keyframes ----------
  // Replace every keyframe of one property of a clip with straight-line points. `points` is [{ timeUs, value }], times from
  // the start of the clip (0 to its length), strictly increasing. The clip's own setting (capcut_set_props) is left as it is.
  setKeyframes(segId, property, points, { allowText = false } = {}) {
    const { tr, s } = this._find(segId), def = kfName(property);
    this._keyframeTarget(segId, tr, s, property, def, allowText);
    if (!Array.isArray(points) || !points.length) throw new Error('give at least one point: [{ timeSec, value }]');
    if (points.length > MAX_KEYFRAMES) throw new Error(`at most ${MAX_KEYFRAMES} points per property (got ${points.length})`);
    const dur = s.target_timerange.duration; let last = -1;
    const clean = points.map((p, i) => {
      if (!isPlain(p)) throw new Error(`point ${i + 1} must be { timeSec, value }`);
      const t = p.timeUs, v = p.value;
      if (typeof t !== 'number' || !Number.isFinite(t)) throw new Error(`point ${i + 1}: timeSec must be a finite number`);
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`point ${i + 1}: value must be a finite number`);
      const us = Math.round(t);
      if (us < 0 || us > dur) throw new Error(`point ${i + 1}: time ${us / US}s is outside the clip (0 to ${dur / US}s, measured from the clip's start)`);
      if (us <= last) throw new Error(`point ${i + 1}: times must be strictly increasing (${us / US}s is not after ${last / US}s)`);
      if (v < def.min || v > def.max) throw new Error(`point ${i + 1}: ${property} ${v} is outside ${def.min} to ${def.max} (${def.unit})`);
      last = us; return { us, v };
    });
    const types = [def.type, ...(def.also || [])], list = (s.common_keyframes = Array.isArray(s.common_keyframes) ? s.common_keyframes : []);
    const old = list.filter(g => isPlain(g) && types.includes(g.property_type)), group = { id: uid(), material_id: '', property_type: def.type, keyframe_list: clean.map(c => kfPoint(c.us, c.v)) };
    const at = list.findIndex(g => isPlain(g) && types.includes(g.property_type));
    s.common_keyframes = list.filter(g => !(isPlain(g) && types.includes(g.property_type)));
    s.common_keyframes.splice(at < 0 ? s.common_keyframes.length : at, 0, group);
    return { segmentId: segId, property, keyframeType: def.type, points: clean.length, replacedPoints: old.reduce((n, g) => n + (Array.isArray(g.keyframe_list) ? g.keyframe_list.length : 0), 0), evidence: def.ev === 'A' && !this._stickerKind(s) && tr.type !== 'text' ? 'seen in real CapCut projects' : 'unverified in CapCut: written from the documented structure, no real example' };
  }
  // Remove the keyframes of one property, or of every property when none is given. The clip's own setting stays.
  clearKeyframes(segId, property) {
    const { s } = this._find(segId), list = Array.isArray(s.common_keyframes) ? s.common_keyframes : [];
    const types = property == null ? null : (d => [d.type, ...(d.also || [])])(kfName(property));
    const gone = list.filter(g => !types || (isPlain(g) && types.includes(g.property_type)));
    // removing ducking puts the clip's own volume back, if it now holds a ducked level (CapCut writes the level at the playhead)
    const record = gone.filter(g => isPlain(g) && g.property_type === 'KFTypeVolume').map(duckRecord).find(Boolean);
    const ducked = record && s.volume > 0 && s.volume >= record.base * record.low - 5e-5 && s.volume <= record.base + 5e-5 && Math.abs(s.volume - record.base) > 1e-5;
    if (ducked) s.volume = record.base;
    if (gone.length) s.common_keyframes = list.filter(g => !gone.includes(g));
    const pts = gone.reduce((n, g) => n + (isPlain(g) && Array.isArray(g.keyframe_list) ? g.keyframe_list.length : 0), 0);
    return { segmentId: segId, ...(property != null && { property }), removedProperties: gone.length, removedPoints: pts, ...(ducked && { restoredVolume: record.base }), changed: gone.length > 0 };
  }
  // the list ('stickers' or 'shapes') that holds the clip's material, for clips that belong on a sticker track
  _stickerKind(s) { return ['stickers', 'shapes'].find(k => (this.content.materials?.[k] || []).some(m => m?.id === s.material_id)); }
  _keyframeTarget(segId, tr, s, property, def, allowText = false) {
    if (def.on === 'sound') {
      const mat = (this.content.materials?.videos || []).find(m => m.id === s.material_id);
      const ok = tr.type === 'audio' ? (this.content.materials?.audios || []).some(m => m.id === s.material_id) : tr.type === 'video' && mat && mat.type !== 'photo' && mat.has_audio !== false;
      if (!ok) throw new Error(`segment ${segId} has no sound (it is ${tr.type === 'video' ? 'an image, a video without audio or a compound clip' : `a ${tr.type} clip`}), so it has no volume to animate`);
      return;
    }
    const sticker = tr.type === 'sticker' && this._stickerKind(s);
    if ((tr.type !== 'video' && !sticker && !(allowText && tr.type === 'text')) || !isPlain(s.clip)) throw new Error(`${property} keyframes are supported on clips of a video track only (and on stickers and shapes); segment ${segId} is on a ${tr.type} track (no real example for other kinds)`);
    if (property === 'scale') {
      const sc = s.clip.scale;
      if (!isPlain(sc) || Math.abs(sc.x - sc.y) > 1e-9 || (isPlain(s.uniform_scale) && s.uniform_scale.on === false)) throw new Error(`segment ${segId} has separate X and Y scale; keyframes for that have no real example, so only uniform scale is supported`);
      if (objs(s.common_keyframes).some(g => g.property_type === 'KFTypeScaleY' && objs(g.keyframe_list).length)) throw new Error(`segment ${segId} already has separate ScaleY keyframes; clear them first (capcut_clear_keyframes)`);
    }
  }
  _find(segId) { for (const tr of this.content.tracks) { const s = (tr.segments || []).find(x => x.id === segId); if (s) return { tr, s }; } throw new Error(`segment not found: ${segId}`); }
  moveSegment(segId, atUs, newTrackIndex) {
    const { tr, s } = this._find(segId); const dur = s.target_timerange.duration;
    if (newTrackIndex != null && !this.content.tracks[newTrackIndex]) throw new Error(`no track at index ${newTrackIndex}`);
    if (!Number.isSafeInteger(atUs + dur)) throw new Error('that time is out of range');
    {   // an adjustment layer (CC-066) stays on an adjust track, inside the clips, without overlapping; no other clip goes onto an adjust track
      const to = newTrackIndex ?? this.content.tracks.indexOf(tr), target = this.content.tracks[to];
      if (tr.type === 'adjust') {
        if (target.type !== 'adjust') throw new Error(`track ${to} is ${/^[aeiou]/i.test(target.type) ? 'an' : 'a'} ${target.type} track; an adjustment layer needs an adjust track`);
        this._effectRange(atUs, dur, 'adjustment layer'); this._effectFree(target, atUs, dur, segId, 'adjustment layer');
      } else if (target.type === 'adjust') throw new Error(`track ${to} is an adjust track; only adjustment layers (capcut_add_adjustment_layer) go there`);
    }
    const kind = this._stickerKind(s);
    if (kind) {   // a sticker or shape stays on a sticker track, without overlapping, and its layer number follows the track
      const to = newTrackIndex ?? this.content.tracks.indexOf(tr), target = this.content.tracks[to];
      if (target.type !== 'sticker') throw new Error(`track ${to} is a ${target.type} track; a ${kind.slice(0, -1)} clip needs a sticker track`);
      this._effectFree(target, atUs, dur, segId, 'sticker or shape');   // one clip at a time on a track
      if (newTrackIndex != null) { s.track_render_index = to; s.track_attribute = target.attribute || 0; }
    }
    s.target_timerange.start = atUs;
    if (newTrackIndex != null) { tr.segments = tr.segments.filter(x => x.id !== segId); this.content.tracks[newTrackIndex].segments.push(s); }
    this._recalcDuration(); return { segmentId: segId, atSec: atUs / US, durSec: dur / US };
  }
  trimSegment(segId, { atUs, durUs, srcStartUs } = {}) {
    const { s } = this._find(segId);
    if (durUs != null && !(durUs > 0)) throw new Error('clip duration must be positive');
    if (durUs != null && this._speedCurveOf(s)) throw new Error(`segment ${segId} has a speed curve; its source range is not its length times a speed, so it cannot be trimmed by length. Remove the curve first (capcut_set_speed_curve remove) and set it again afterwards`);
    if (!Number.isSafeInteger((atUs ?? s.target_timerange.start) + (durUs ?? s.target_timerange.duration))) throw new Error('that time is out of range');
    if (atUs != null) s.target_timerange.start = atUs;
    if (durUs != null) { if (durUs < s.target_timerange.duration) cutKeyframes(s, 0, durUs); s.target_timerange.duration = durUs; if (s.source_timerange) s.source_timerange.duration = Math.round(durUs * (s.speed || 1)); }
    if (srcStartUs != null && s.source_timerange) s.source_timerange.start = srcStartUs;
    if (durUs != null && this._find(segId).tr.type === 'text') this._placeTextClip(s);
    this._recalcDuration(); return { segmentId: segId };
  }
  splitSegment(segId, atUs) {
    const { tr, s } = this._find(segId);
    if (this._speedCurveOf(s)) throw new Error(`segment ${segId} has a speed curve; splitting it would put the curve on both halves with the wrong source ranges. Remove the curve first (capcut_set_speed_curve remove), split, and set a curve on each half`);
    const t0 = s.target_timerange.start, d = s.target_timerange.duration;
    if (atUs <= t0 || atUs >= t0 + d) throw new Error('split point must be inside the segment');
    const left = atUs - t0;
    const right = clone(s); right.id = uid();
    if (typeof right.group_id === 'string') right.group_id = '';   // the new half is not in the group: group_members does not list it (CC-024)
    // clone extra_material_refs so the two halves don't share state
    right.extra_material_refs = copyExtras(this.content, s.extra_material_refs || []);
    if (tr.type === 'filter') {   // each half of a filter clip owns its filter material, so changing one strength leaves the other
      const fm = (this.content.materials?.filters || []).find(x => x && x.id === s.material_id);
      if (fm) { const copy = { ...clone(fm), id: idMaker(this.content)() }; this.content.materials.filters.push(copy); right.material_id = copy.id; }
    }
    if (tr.type === 'adjust') {   // each half of an adjustment layer owns its marker material (its sliders are copied with the extras)
      const lm = (this.content.materials?.effects || []).find(x => isLayerMaterial(x) && x.id === s.material_id);
      if (lm) { const copy = { ...clone(lm), id: idMaker(this.content)() }; this.content.materials.effects.push(copy); right.material_id = copy.id; }
    }
    const kind = this._stickerKind(s);
    if (kind) {   // each half owns its sticker or shape material, as CapCut does with a split clip's media
      const list = this.content.materials[kind], copy = { ...clone(list.find(x => x?.id === s.material_id)), id: idMaker(this.content)() };
      list.push(copy); right.material_id = copy.id;
    }
    const sl = Math.round(left * (s.speed || 1)), sd = s.source_timerange?.duration;
    s.target_timerange.duration = left; if (s.source_timerange) s.source_timerange.duration = sl;
    right.target_timerange = { start: atUs, duration: d - left };
    if (s.source_timerange) right.source_timerange = { start: (s.source_timerange.start || 0) + sl, duration: sd - sl };
    right.render_index = this._nextRender();
    // keyframes: each half keeps the part of the curve inside its range, re-based to its own start
    cutKeyframes(right, left, d); freshKeyframeIds(right); cutKeyframes(s, 0, left);
    tr.segments.push(right);
    if (tr.type === 'text') this._splitTextAnimations(s, right);
    return { left: segId, right: right.id };
  }
  // effect materials (CC-062) that only the removed clips used go with them
  _dropEffects(segs) {
    const c = this.content, fx = new Set([...(c.materials?.video_effects || []), ...(c.materials?.filters || []), ...(c.materials?.audio_effects || []), ...(c.materials?.stickers || []), ...(c.materials?.shapes || []), ...(c.materials?.effects || []).filter(m => isAdjustMaterial(m) || isLayerMaterial(m) || m?.type === 'text_effect' || m?.type === 'text_shape'), ...(c.materials?.hsl || []).filter(isHslMaterial), ...(c.materials?.material_animations || [])].map(m => m && m.id));
    for (const sg of segs) for (const id of new Set([sg.material_id, ...(Array.isArray(sg.extra_material_refs) ? sg.extra_material_refs : [])])) if (fx.has(id)) deleteMaterialIfUnreferenced(c, id);
  }
  deleteSegment(segId) {
    const { tr } = this._find(segId), gone = tr.segments.filter(x => x.id === segId); tr.segments = tr.segments.filter(x => x.id !== segId); this._dropEffects(gone);
    const g = this._leaveGroups(new Set([segId]));   // a group left with one clip is dissolved (CC-024)
    this._recalcDuration(); return { deleted: segId, ...(g.dissolved.length && { groupDissolved: g.dissolved }) };
  }

  // ---------- video effects (CC-062) ----------
  // Layouts and what is UNVERIFIED: see src/effects.js. An effect sits on its own `effect` track (a clip with the effect as its material) or is
  // listed by one video / image clip. `asset` is { effectId, resourceId, name, path, categoryId, categoryName, template?, params } (the tool resolves it).
  _timelineEnd() { let m = 0; for (const tr of this.content.tracks) if (!OVERLAY_TRACKS.has(tr.type)) for (const s of tr.segments || []) if (isPlain(s) && isPlain(s.target_timerange)) m = Math.max(m, s.target_timerange.start + s.target_timerange.duration); return m; }
  _effectRange(atUs, durUs, what, noun = what) {
    if (!Number.isSafeInteger(atUs) || atUs < 0) throw new Error(`${what}: the start must be zero or later`);
    if (!Number.isSafeInteger(durUs) || durUs <= 0) throw new Error(`${what}: the length must be more than zero`);
    if (!Number.isSafeInteger(atUs + durUs)) throw new Error('that time is out of range');
    const end = this._timelineEnd();
    if (!end) throw new Error(`the timeline has no clips yet; ${/^[aeiou]/i.test(noun) ? 'an' : 'a'} ${noun} needs something under it`);
    if (atUs + durUs > end) throw new Error(`the ${noun} would end at ${(atUs + durUs) / US}s but the clips end at ${end / US}s; it must stay within the timeline`);
  }
  _effectFree(tr, atUs, durUs, exceptId, noun = 'effect') {
    const hit = (tr.segments || []).find(s => isPlain(s) && s.id !== exceptId && isPlain(s.target_timerange) && atUs < s.target_timerange.start + s.target_timerange.duration && s.target_timerange.start < atUs + durUs);
    if (hit) throw new Error(`another ${noun} (${hit.id}) is already on that track at ${hit.target_timerange.start / US}s to ${(hit.target_timerange.start + hit.target_timerange.duration) / US}s; choose another ${noun} track or leave trackIndex out for a free one (${noun}s on different tracks may overlap)`);
  }
  // an effect or filter track for a time range: the one asked for (trackIndex), the first free one, or a new one placed before the first audio track
  _ownTrack(type, atUs, durUs, trackIndex, warnings, noun = type) {
    const c = this.content;
    this._effectRange(atUs, durUs, noun);
    let tr, ti, created = false;
    if (trackIndex != null) {
      tr = this._trackAt(trackIndex); ti = trackIndex;
      if (tr.type !== type) throw new Error(`track ${trackIndex} is a ${tr.type} track, not ${/^[aeiou]/i.test(noun) ? 'an' : 'a'} ${noun} track`);
      this._effectFree(tr, atUs, durUs, undefined, noun);
    } else {
      const free = c.tracks.map((t, i) => [t, i]).filter(([t]) => t.type === type).find(([t]) => { try { this._effectFree(t, atUs, durUs, undefined, noun); return true; } catch { return false; } });
      if (free) [tr, ti] = free;
      else {
        created = true; [tr, ti] = this._insertTrack(type, warnings);
      }
    }
    return { tr, ti, created };
  }
  // a new track of this type. Real projects put effect tracks before the audio tracks (12 of 12); the later tracks' layer numbers follow their index
  _insertTrack(type, warnings) {
    const c = this.content, tr = buildTrack(idMaker(c)(), type), firstAudio = c.tracks.findIndex(t => t.type === 'audio');
    let at = firstAudio < 0 ? c.tracks.length : firstAudio;
    try { this._checkLayerIndexes(at, c.tracks.length - 1); } catch { at = c.tracks.length; warnings.push(`UNVERIFIED: the ${type} track was added at the end, not before the audio tracks, because the layer numbers of the tracks after it are not understood`); }
    c.tracks.splice(at, 0, tr); this._renumberTracks(at + 1);
    return [tr, at];
  }
  // where a new sticker or shape clip goes: the track asked for, else the first free sticker track, else a new one; and its layer number
  _stickerSlot(atUs, durUs, trackIndex, warnings) {
    const c = this.content;
    let tr, ti, created = false;
    if (trackIndex != null) {
      tr = this._trackAt(trackIndex); ti = trackIndex;
      if (tr.type !== 'sticker') throw new Error(`track ${trackIndex} is a ${tr.type} track, not a sticker track`);
      this._effectFree(tr, atUs, durUs, undefined, 'sticker or shape');
    } else {
      const free = c.tracks.map((t, i) => [t, i]).filter(([t]) => t.type === 'sticker').find(([t]) => { try { this._effectFree(t, atUs, durUs, undefined, 'sticker or shape'); return true; } catch { return false; } });
      if (free) [tr, ti] = free; else { created = true; [tr, ti] = this._insertTrack('sticker', warnings); }
    }
    let ri = STICKER_RENDER_BASE - 1;
    for (const t of c.tracks) if (t.type === 'sticker') for (const sg of t.segments || []) if (isPlain(sg) && Number.isSafeInteger(sg.render_index) && sg.render_index > ri) ri = sg.render_index;
    return { tr, ti, created, ri: ri + 1 };
  }
  _stickerSlotWarnings(ti, created, warnings) {
    const c = this.content;
    if (c.config?.render_index_track_mode_on !== true && c.render_index_track_mode_on !== true) warnings.push('UNVERIFIED: this timeline is not in layer mode; the clip layer numbers follow the layer mode rule only');
    if (created) warnings.push(`a new sticker track was added at index ${ti}`);
  }
  // ---------- shapes (CC-092) ----------
  // Layout and what is UNVERIFIED: see src/shapes.js. Sizes are canvas pixels; x, y and scale are the clip's, as for stickers.
  addShape({ shape, size, fill, border, shadow, atUs, durUs, posX = 0, posY = 0, scale = 1, trackIndex, dryRun = false } = {}) {
    return this._dry(dryRun, () => {
      const c = this.content, warnings = [];
      if (!Object.hasOwn(SHAPES, shape)) throw new Error(`shape must be one of ${SHAPE_NAMES.join(', ')}; no real example of another shape was available`);
      const want = checkSize(shape, size);
      if (!Number.isSafeInteger(atUs) || atUs < 0) throw new Error('shape: the start must be zero or later');
      if (!Number.isSafeInteger(durUs) || durUs <= 0) throw new Error('shape: the length must be more than zero');
      if (!Number.isSafeInteger(atUs + durUs)) throw new Error('that time is out of range');
      for (const [n, v] of [['x', posX], ['y', posY], ['scale', scale]]) if (!Number.isFinite(v)) throw new Error(`${n} must be a finite number`);
      if (scale <= 0) throw new Error('scale must be more than zero');
      const { tr, ti, created, ri } = this._stickerSlot(atUs, durUs, trackIndex, warnings);
      const mk = idMaker(c), mat = buildShapeMaterial(shape, want, mk());
      warnings.push(...styleShape(mat, { fill, border, shadow }));
      c.materials = c.materials || {}; (c.materials.shapes = c.materials.shapes || []).push(mat);
      const seg = buildStickerSegment({ id: mk(), materialId: mat.id, start: atUs, duration: durUs, renderIndex: ri, trackIndex: ti, trackAttribute: tr.attribute || 0, posX, posY, scale });
      tr.segments.push(seg); tr.segments.sort((a, b) => a.target_timerange.start - b.target_timerange.start);
      this._recalcDuration();
      warnings.push('UNVERIFIED: the shape follows the layout of real projects, but CapCut has not been seen showing it; the size is taken to be in canvas pixels');
      this._stickerSlotWarnings(ti, created, warnings);
      return { segmentId: seg.id, shapeId: mat.id, trackIndex: ti, ...(created && { newTrack: true }), ...describeShape(mat), atSec: atUs / US, durSec: durUs / US, x: posX, y: posY, scale, warnings };
    });
  }
  // Change the size, fill, border or shadow of a shape clip. A material another clip also uses is copied first.
  editShape(segId, { size, fill, border, shadow, dryRun = false } = {}) {
    return this._dry(dryRun, () => {
      const c = this.content, { s } = this._find(segId);
      let m = (c.materials?.shapes || []).find(x => x?.id === s.material_id);
      if (!m) throw new Error(`segment ${segId} is not a shape clip; nothing changed`);
      if (size === undefined && fill === undefined && border === undefined && shadow === undefined) throw new Error('nothing to change: give size, fill, border or shadow');
      if (!shapeKind(m)) throw new Error(`this shape (${short(m.name, 60)}) is not one of ${SHAPE_NAMES.join(', ')}; its layout is not known, so it is not edited`);
      if (!Number.isInteger(m.check_flag)) throw new Error('this shape has no check_flag; it is not edited');
      const edited = clone(m), warnings = [];
      if (size !== undefined) {
        if (size === null || typeof size !== 'object' || (size.width === undefined && size.height === undefined)) throw new Error('size needs width, height or both');
        resizeShape(edited, size);
        warnings.push('UNVERIFIED: the size is taken to be in canvas pixels');
      }
      warnings.push(...styleShape(edited, { fill, border, shadow }));
      const changed = JSON.stringify(edited) !== JSON.stringify(m);
      if (changed) {
        if (findReferences(c, m.id).some(r => !(r.kind === 'clip-main' && r.segmentId === s.id))) {
          edited.id = idMaker(c)(); s.material_id = edited.id; c.materials.shapes.push(edited);
        } else c.materials.shapes[c.materials.shapes.indexOf(m)] = edited;
      }
      return { segmentId: segId, shapeId: edited.id, changed, ...describeShape(edited), ...(warnings.length && { warnings }) };
    });
  }
  // ---------- stickers (CC-091) ----------
  // Layout and what is UNVERIFIED: see src/stickers.js. `asset` is { resourceId, name, path, template?, animated? } (the tool resolves it).
  addSticker({ asset, atUs, durUs, posX = 0, posY = 0, scale = 1, trackIndex, dryRun = false } = {}) {
    return this._dry(dryRun, () => {
      const c = this.content, warnings = [];
      if (!isPlain(asset) || (!asset.template && (!asset.resourceId || !asset.path))) throw new Error('the sticker is not fully known (a resource id and its downloaded folder are needed); it is not invented');
      if (!Number.isSafeInteger(atUs) || atUs < 0) throw new Error('sticker: the start must be zero or later');
      if (!Number.isSafeInteger(durUs) || durUs <= 0) throw new Error('sticker: the length must be more than zero');
      if (!Number.isSafeInteger(atUs + durUs)) throw new Error('that time is out of range');
      for (const [n, v] of [['x', posX], ['y', posY], ['scale', scale]]) if (!Number.isFinite(v)) throw new Error(`${n} must be a finite number`);
      if (scale <= 0) throw new Error('scale must be more than zero');
      const { tr, ti, created, ri } = this._stickerSlot(atUs, durUs, trackIndex, warnings);
      const mk = idMaker(c), mat = buildStickerMaterial(asset, mk());
      c.materials = c.materials || {}; (c.materials.stickers = c.materials.stickers || []).push(mat);
      const seg = buildStickerSegment({ id: mk(), materialId: mat.id, start: atUs, duration: durUs, renderIndex: ri, trackIndex: ti, trackAttribute: tr.attribute || 0, posX, posY, scale });
      tr.segments.push(seg); tr.segments.sort((a, b) => a.target_timerange.start - b.target_timerange.start);
      this._recalcDuration();
      warnings.push(asset.template ? 'UNVERIFIED in CapCut: the sticker material is copied from this project, the clip layout follows real shape clips on sticker tracks'
        : 'UNVERIFIED: no real project with a sticker was available, so the new sticker material (type, resource_id, sticker_id, source_platform, name, path) is assumed and has not been seen in CapCut');
      this._stickerSlotWarnings(ti, created, warnings);
      return { segmentId: seg.id, stickerId: mat.id, trackIndex: ti, ...(created && { newTrack: true }), name: mat.name, resourceId: mat.resource_id, ...(asset.animated !== undefined && { animated: asset.animated }), atSec: atUs / US, durSec: durUs / US, x: posX, y: posY, scale, warnings };
    });
  }
  // the next render index for an effect or filter clip on its own track: one more than the highest of both kinds (11000 and up)
  _nextOverlayRender() {
    let ri = RENDER_BASE - 1;
    for (const t of this.content.tracks) if (OVERLAY_TRACKS.has(t.type)) for (const sg of t.segments || []) if (isPlain(sg) && Number.isSafeInteger(sg.render_index) && sg.render_index > ri) ri = sg.render_index;
    return ri + 1;
  }
  _effectOf(segId, effectId) {
    const { tr, s } = this._find(segId), c = this.content;
    if (tr.type === 'effect') {
      const m = (c.materials?.video_effects || []).find(x => x && x.id === s.material_id);
      if (!m) throw new Error(`effect clip ${segId} has no effect material (${s.material_id}); nothing changed`);
      if (effectId != null && effectId !== m.id) throw new Error(`effectId ${effectId} is not the effect of clip ${segId} (that is ${m.id})`);
      return { tr, s, m, onTrack: true };
    }
    const list = this.clipExtras(segId, 'video_effects');
    if (effectId == null) {
      if (list.length === 1) return { tr, s, m: list[0].material, onTrack: false };
      throw new Error(list.length ? `clip ${segId} has ${list.length} effects (${list.map(x => `${x.id} ${x.material.name}`).join(', ')}); give effectId` : `clip ${segId} has no video effect`);
    }
    const f = list.find(x => x.id === effectId);
    if (!f) throw new Error(`clip ${segId} does not use the effect ${effectId}${list.length ? ` (it has ${list.map(x => x.id).join(', ')})` : ''}`);
    return { tr, s, m: f.material, onTrack: false };
  }
  addEffect({ asset, atUs, durUs, segmentId, trackIndex, settings, target = 'clip', dryRun = false } = {}) {
    return this._dry(dryRun, () => {
      const c = this.content, warnings = [];
      if (!isPlain(asset) || !asset.effectId || !asset.resourceId) throw new Error('the effect is not fully known (id, resource id and name are needed); it is not invented');
      const onClip = segmentId != null, timed = atUs != null || durUs != null;
      if (onClip && (timed || trackIndex != null)) throw new Error('give one place: either segmentId (one clip) or atSec and durSec (its own effect track), not both');
      if (!onClip && (atUs == null || durUs == null)) throw new Error('give one place: segmentId (one clip) or both atSec and durSec (its own effect track)');
      const adjust = mergeSettings(asset.params || [], asset.template?.adjust_params, settings, { fresh: true });
      if (adjust.length === 0 && settings && Object.keys(settings).length) throw new Error('this effect has no settings');
      const person = target === 'face' || target === 'body';
      if (!person && target !== 'clip') throw new Error('target must be clip, face or body');
      if (person && !onClip) throw new Error(`target "${target}" goes on one clip: give segmentId`);
      if (asset.restricted && !person) warnings.push(`UNVERIFIED: this effect looks like an AI, body or face effect (${asset.restricted}); it was allowed because this project already uses it`);
      if (!asset.template) warnings.push('UNVERIFIED: a new effect material has category_id and category_name empty (the catalogue does not give them to this tool); CapCut may fill them in');
      warnings.push('UNVERIFIED: the effect was built from the layout of real effects in other projects; whether CapCut shows it as an effect from this tool has not been confirmed in the app');
      if (onClip) {
        const { tr, s } = this._find(segmentId);
        if (tr.type !== 'video' || !(c.materials?.videos || []).some(m => m.id === s.material_id)) throw new Error(`clip ${segmentId} is ${tr.type === 'effect' ? 'an effect clip' : 'not a video or image clip'}; an effect on one clip needs a video or image clip (use atSec and durSec for an effect on its own track)`);
        const m = buildMaterial(asset, { onClip: true, renderIndex: RENDER_BASE, adjust });
        const r = attachExtra(c, s, 'video_effects', m);
        const refs = s.extra_material_refs; refs.splice(refs.lastIndexOf(r.id), 1);
        let at = 0; while (at < refs.length && ['speeds', 'placeholder_infos', 'video_effects'].includes(findMat(c, refs[at])[0])) at++;
        refs.splice(at, 0, r.id);
        warnings.push('UNVERIFIED: an effect on one clip follows one real sample (apply_target_type 0, render index 11000, listed after the speed and before the other effects)');
        if (person) warnings.push(`UNVERIFIED (CC-063): no real project holds a ${target} effect, so nothing beyond an ordinary clip effect is written (disable_effect_faces stays empty, the effect's own files tell CapCut what to detect); whether it follows the person in CapCut has not been seen`);
        return { segmentId, effectId: r.id, name: asset.name, settings: showSettings(adjust, asset.params), ...(person && { target, followsPerson: true, note: `needs a person in frame: CapCut finds and follows the ${target === 'face' ? 'face' : 'body'} while it plays; this tool only sets the effect up on the clip` }), warnings };
      }
      this._effectRange(atUs, durUs, 'effect');
      const { tr, ti, created } = this._ownTrack('effect', atUs, durUs, trackIndex, warnings);
      if (c.config?.render_index_track_mode_on !== true && c.render_index_track_mode_on !== true) warnings.push('UNVERIFIED: this timeline is not in layer mode; the effect clip layer numbers follow the layer mode rule only');
      const mk = idMaker(c);
      const ri = this._nextOverlayRender();
      const mat = buildMaterial(asset, { onClip: false, renderIndex: 0, adjust });
      mat.id = mk(); (c.materials.video_effects = c.materials.video_effects || []).push(mat);
      const seg = buildSegment({ id: mk(), materialId: mat.id, start: atUs, duration: durUs, renderIndex: ri, trackIndex: ti });
      tr.segments.push(seg); tr.segments.sort((a, b) => a.target_timerange.start - b.target_timerange.start);
      this._recalcDuration();
      warnings.push('UNVERIFIED: the effect clip render index (11000 and up, one more than the highest effect clip) is a guess from the 11008..11011 seen');
      if (created) warnings.push(`a new effect track was added at index ${ti}`, 'UNVERIFIED: real projects always put effect tracks before the audio tracks, but among the video and text tracks their place varies (after the first video tracks, between or after later ones), so the new track is placed just before the first audio track');
      return { segmentId: seg.id, effectId: mat.id, trackIndex: ti, ...(created && { newTrack: true }), name: asset.name, atSec: atUs / US, durSec: durUs / US, settings: showSettings(adjust, asset.params), warnings };
    });
  }
  updateEffect({ segmentId, effectId, settings, params, atUs, durUs, dryRun = false } = {}) {
    return this._dry(dryRun, () => {
      const c = this.content, { tr, s, m, onTrack } = this._effectOf(segmentId, effectId), warnings = [];
      const wantSettings = settings != null && Object.keys(settings).length > 0, wantTime = atUs != null || durUs != null;
      if (!wantSettings && !wantTime) throw new Error('nothing to change: give settings, atSec or durSec');
      if (wantTime && !onTrack) throw new Error('atSec and durSec only move an effect on its own track; an effect on one clip covers the clip (remove it and add it again on another clip)');
      let adjust;
      if (wantSettings) adjust = mergeSettings(params && params.length ? params : paramsOfMaterial(m), m.adjust_params, settings);
      if (wantTime) {
        const t = s.target_timerange, a = atUs ?? t.start, d = durUs ?? t.duration;
        this._effectRange(a, d, 'effect'); this._effectFree(tr, a, d, s.id);
        s.target_timerange = { ...t, start: a, duration: d };
        tr.segments.sort((x, y) => x.target_timerange.start - y.target_timerange.start);
      }
      let id = m.id;
      if (wantSettings) {
        if (onTrack) {
          const others = findReferences(c, m.id).filter(r => !(r.kind === 'clip-main' && r.segmentId === s.id));
          if (others.length) { const copy = { ...clone(m), id: idMaker(c)(), adjust_params: adjust }; c.materials.video_effects.push(copy); s.material_id = copy.id; id = copy.id; warnings.push('the effect material was shared with another clip, so this clip got its own copy'); }
          else m.adjust_params = adjust;
        } else {
          const rep = replaceExtra(c, s, m.id, x => { x.adjust_params = adjust; });
          id = rep.id; if (rep.copied) warnings.push('the effect was shared with another clip, so this clip got its own copy');
        }
      }
      this._recalcDuration();
      const now = onTrack ? (c.materials.video_effects.find(x => x.id === id) || m) : this.clipExtras(segmentId, 'video_effects').find(x => x.id === id)?.material || m;
      return { segmentId, effectId: id, name: now.name, ...(onTrack && { atSec: s.target_timerange.start / US, durSec: s.target_timerange.duration / US }), settings: showSettings(now.adjust_params, params), ...(warnings.length && { warnings }) };
    });
  }
  removeEffect({ segmentId, effectId, dryRun = false } = {}) {
    return this._dry(dryRun, () => {
      const c = this.content, { tr, s, m, onTrack } = this._effectOf(segmentId, effectId);
      if (onTrack) {
        tr.segments = tr.segments.filter(x => x.id !== s.id);
        const d = deleteMaterialIfUnreferenced(c, m.id);
        this._recalcDuration();
        return { removed: s.id, effectId: m.id, materialDeleted: d.deleted, ...(!tr.segments.length && { note: 'the effect track is now empty and is kept (capcut_delete_track removes it)' }) };
      }
      const r = removeExtra(c, s, m.id);
      if (!r.removed) throw new Error(`the effect ${m.id} is also used by ${r.stillUsedBy.join(', ')}; nothing changed`);
      return { removed: m.id, segmentId, materialDeleted: r.deleted };
    });
  }
  // ---------- filters (CC-064) ----------
  // Layouts: see src/filters.js. No real project holds a filter, so all of it is UNVERIFIED and the answers say so. A filter sits on its own
  // `filter` track (a clip with the filter as its material) or is listed by one video / image clip (at most one filter per clip, a rule of this tool).
  // `asset` is { effectId, resourceId, name, path, categoryId, categoryName, template? } (the tool resolves it); strength is 0..100 as in the UI.
  _filterOf(segId) {
    const { tr, s } = this._find(segId), c = this.content;
    if (tr.type === 'filter') {
      const m = (c.materials?.filters || []).find(x => x && x.id === s.material_id);
      if (!m) throw new Error(`filter clip ${segId} has no filter material (${s.material_id}); nothing changed`);
      return { tr, s, m, onTrack: true };
    }
    const list = this.clipExtras(segId, 'filters');
    if (list.length > 1) throw new Error(`clip ${segId} lists ${list.length} filters (${list.map(x => x.id).join(', ')}); this tool handles one filter per clip, so nothing changed`);
    if (!list.length) return { tr, s, m: null, onTrack: false };
    return { tr, s, m: list[0].material, onTrack: false };
  }
  setFilter({ asset, strength, atUs, durUs, segmentId, trackIndex, dryRun = false } = {}) {
    return this._dry(dryRun, () => {
      const c = this.content, warnings = [];
      const value = strength === undefined || strength === null ? undefined : strengthToValue(strength);
      const timed = atUs != null || durUs != null, onClip = segmentId != null;
      if (asset != null && (!isPlain(asset) || !asset.effectId || !asset.resourceId)) throw new Error('the filter is not fully known (id, resource id and name are needed); it is not invented');
      warnings.push('UNVERIFIED: no real project on this computer holds a filter. The strength (adjust_params effects_adjust_filter, 0 to 1 for 0 to 100) follows the downloaded filter assets\' own settings file and how real effects keep their slider; materials.filters and the "filter" track follow the effect layout. None of it has been confirmed in CapCut');
      let cur = null;
      if (onClip) {
        cur = this._filterOf(segmentId);
        if (cur.tr.type !== 'filter' && (cur.tr.type !== 'video' || !(c.materials?.videos || []).some(m => m.id === cur.s.material_id))) throw new Error(`clip ${segmentId} is not a video or image clip or a filter clip; a filter on one clip needs a video or image clip (use atSec and durSec for a filter on its own track)`);
        if (trackIndex != null) throw new Error('trackIndex only applies to a filter on its own track (atSec and durSec)');
      } else if (atUs == null || durUs == null) throw new Error('give one place: segmentId (one clip) or both atSec and durSec (its own filter track)');
      if (cur?.m) {   // change the filter that is there
        const { tr, s, m, onTrack } = cur;
        if (asset && asset.resourceId !== m.resource_id) throw new Error(`clip ${segmentId} already has the filter "${m.name}"; a clip holds one filter, so remove it first (capcut_remove_filter) to use another`);
        if (timed && !onTrack) throw new Error('atSec and durSec only move a filter on its own track; a filter on one clip covers the clip');
        if (value === undefined && !timed) throw new Error('nothing to change: give strength, atSec or durSec');
        if (timed) {
          const t = s.target_timerange, a = atUs ?? t.start, d = durUs ?? t.duration;
          this._effectRange(a, d, 'filter'); this._effectFree(tr, a, d, s.id, 'filter');
          s.target_timerange = { ...t, start: a, duration: d };
          tr.segments.sort((x, y) => x.target_timerange.start - y.target_timerange.start);
        }
        let id = m.id;
        if (value !== undefined) {
          if (onTrack) {
            const others = findReferences(c, m.id).filter(r => !(r.kind === 'clip-main' && r.segmentId === s.id));
            if (others.length) { const copy = { ...clone(m), id: idMaker(c)(), adjust_params: withStrength(m.adjust_params, value) }; c.materials.filters.push(copy); s.material_id = copy.id; id = copy.id; warnings.push('the filter material was shared with another clip, so this clip got its own copy'); }
            else m.adjust_params = withStrength(m.adjust_params, value);
          } else {
            const rep = replaceExtra(c, s, m.id, x => { x.adjust_params = withStrength(x.adjust_params, value); });
            id = rep.id; if (rep.copied) warnings.push('the filter was shared with another clip, so this clip got its own copy');
          }
        }
        this._recalcDuration();
        const now = onTrack ? (c.materials.filters.find(x => x.id === id) || m) : this.clipExtras(segmentId, 'filters').find(x => x.id === id)?.material || m;
        return { segmentId, filterId: id, name: now.name, strength: filterStrength(now), ...(onTrack && { atSec: s.target_timerange.start / US, durSec: s.target_timerange.duration / US }), updated: true, warnings };
      }
      if (onClip && timed) throw new Error('atSec and durSec only move a filter on its own track; a filter on one clip covers the clip');
      if (!asset) throw new Error(onClip ? `clip ${segmentId} has no filter; give asset to add one` : 'give asset (the filter name or id)');
      const v = value === undefined ? 1 : value;
      if (value === undefined) warnings.push('UNVERIFIED: no strength was given, so 100 (CapCut\'s default, assumed) is used');
      if (!asset.template) warnings.push('UNVERIFIED: a new filter material has category_id and category_name empty (the catalogue does not give them to this tool); CapCut may fill them in');
      if (onClip) {
        const { s } = cur;
        const m = buildFilterMaterial(asset, { onClip: true, renderIndex: RENDER_BASE, value: v });
        const r = attachExtra(c, s, 'filters', m);
        const refs = s.extra_material_refs; refs.splice(refs.lastIndexOf(r.id), 1);
        let at = 0; while (at < refs.length && ['speeds', 'placeholder_infos', 'video_effects'].includes(findMat(c, refs[at])[0])) at++;
        refs.splice(at, 0, r.id);
        warnings.push('UNVERIFIED: a filter on one clip (apply_target_type 0, render index 11000, listed after the speed and the effects) is copied from the effect layout');
        return { segmentId, filterId: r.id, name: asset.name, strength: valueToStrength(v), warnings };
      }
      const { tr, ti, created } = this._ownTrack('filter', atUs, durUs, trackIndex, warnings);
      if (c.config?.render_index_track_mode_on !== true && c.render_index_track_mode_on !== true) warnings.push('UNVERIFIED: this timeline is not in layer mode; the filter clip layer numbers follow the layer mode rule only');
      const mk = idMaker(c);
      const mat = buildFilterMaterial(asset, { onClip: false, renderIndex: 0, value: v });
      mat.id = mk(); (c.materials.filters = c.materials.filters || []).push(mat);
      const seg = buildSegment({ id: mk(), materialId: mat.id, start: atUs, duration: durUs, renderIndex: this._nextOverlayRender(), trackIndex: ti });
      tr.segments.push(seg); tr.segments.sort((a, b) => a.target_timerange.start - b.target_timerange.start);
      this._recalcDuration();
      warnings.push('UNVERIFIED: the filter clip render index (11000 and up, one more than the highest effect or filter clip) is a guess');
      if (created) warnings.push(`a new filter track was added at index ${ti}`, 'UNVERIFIED: where CapCut puts a filter track among the others is not known from any project; the new track is placed just before the first audio track');
      return { segmentId: seg.id, filterId: mat.id, trackIndex: ti, ...(created && { newTrack: true }), name: asset.name, strength: valueToStrength(v), atSec: atUs / US, durSec: durUs / US, warnings };
    });
  }
  removeFilter({ segmentId, dryRun = false } = {}) {
    return this._dry(dryRun, () => {
      const c = this.content, { tr, s, m, onTrack } = this._filterOf(segmentId);
      if (!m) throw new Error(`clip ${segmentId} has no filter`);
      if (onTrack) {
        tr.segments = tr.segments.filter(x => x.id !== s.id);
        const d = deleteMaterialIfUnreferenced(c, m.id);
        this._recalcDuration();
        return { removed: s.id, filterId: m.id, materialDeleted: d.deleted, ...(!tr.segments.length && { note: 'the filter track is now empty and is kept (capcut_delete_track removes it)' }) };
      }
      const r = removeExtra(c, s, m.id);
      if (!r.removed) throw new Error(`the filter ${m.id} is also used by ${r.stillUsedBy.join(', ')}; nothing changed`);
      return { removed: m.id, segmentId, materialDeleted: r.deleted };
    });
  }
  // ---------- adjustment layers (CC-066) ----------
  // A clip on its own `adjust` track, over the clips below it, carrying the same slider entries a video clip would (see src/adjust.js; the whole layout is
  // UNVERIFIED: no real project holds a layer). Only clips below it and inside its time range are changed. `source` as for adjust().
  addAdjustmentLayer({ atUs, durUs, settings, trackIndex, source = null, dryRun = false } = {}) {
    return this._dry(dryRun, () => {
      const c = this.content, warnings = [];
      if (!isPlain(settings) || !Object.keys(settings).length) throw new Error('settings are needed: the adjustments the layer applies, like { "brightness": 20, "contrast": -10 } (see capcut_adjust for the names and ranges)');
      if (atUs == null || durUs == null) throw new Error('give atSec and durSec: where the adjustment layer starts and how long it lasts');
      if (!source) throw new Error('this project has no adjustment yet and CapCut\'s adjust bundle was not found in its effect cache on this computer, so its folder cannot be named (this tool does not invent paths); adjust one clip in CapCut once, then try again');
      parseSettings(splitHsl(settings, undefined).sliders);   // refuse bad names and values before anything is built
      this._effectRange(atUs, durUs, 'adjustment layer');
      const { tr, ti, created } = this._ownTrack('adjust', atUs, durUs, trackIndex, warnings, 'adjustment layer');
      if (c.config?.render_index_track_mode_on !== true && c.render_index_track_mode_on !== true) warnings.push('UNVERIFIED: this timeline is not in layer mode; the layer clip numbers follow the layer mode rule only');
      const mk = idMaker(c);
      const mat = { ...buildLayerMaterial(source), id: mk() };
      (c.materials.effects = c.materials.effects || []).push(mat);
      const seg = buildSegment({ id: mk(), materialId: mat.id, start: atUs, duration: durUs, renderIndex: this._nextOverlayRender(), trackIndex: ti });
      tr.segments.push(seg); tr.segments.sort((a, b) => a.target_timerange.start - b.target_timerange.start);
      const r = this.adjust({ segmentId: seg.id, settings, source });
      seg.enable_adjust = true;
      this._recalcDuration();
      const covered = this._layerCovers(seg);
      warnings.push('UNVERIFIED in CapCut: no real project holds an adjustment layer. It is built as a clip on a track of type "adjust" (a new one goes before the audio tracks) whose material is one effects entry of type "adjust", with the sliders listed in the clip like a video clip\'s (the app\'s own engine has a separate picture-adjust clip kind; its file layout was not seen), a layer number of 11000 and up, and enable_adjust on. CapCut may not open it, may ignore it, or may show it as an ordinary clip', ...(r.warnings || []));
      if (created) warnings.push(`a new adjustment track was added at index ${ti}`);
      return { segmentId: seg.id, layerId: mat.id, trackIndex: ti, ...(created && { newTrack: true }), atSec: atUs / US, durSec: durUs / US, adjust: r.adjust, clipsAffected: covered, warnings };
    });
  }
  // the video and image clips an adjustment layer reaches: the layer track sits after every video track and its layer number is above theirs, so every video clip that overlaps its time range lies below it
  _layerCovers(layer) {
    const c = this.content, t0 = layer.target_timerange.start, t1 = t0 + layer.target_timerange.duration, out = [];
    for (const tr of c.tracks) if (tr.type === 'video') for (const sg of tr.segments || []) if (isPlain(sg) && isPlain(sg.target_timerange) && sg.target_timerange.start < t1 && t0 < sg.target_timerange.start + sg.target_timerange.duration) out.push(sg.id);
    return out;
  }
  // ---------- voice effects (CC-103) ----------
  // Layout and what is UNVERIFIED: see src/voicefx.js. At most one per clip. `asset` is { resourceId, name, path, params, template? }
  // (the tool resolves it); strength and params are on the 0..100 scale of the UI.
  _voiceClip(segId) {
    const { tr, s } = this._find(segId), [key, m] = findMat(this.content, s.material_id), warnings = [];
    if (tr.type === 'audio' && key === 'audios') return { s, video: false, warnings };
    if (tr.type !== 'video' || key !== 'videos' || m.type === 'photo') throw new Error(`clip ${segId} is not an audio clip or a video clip; a voice effect needs a clip with sound`);
    if (m.has_audio === false) throw new Error(`clip ${segId} has no sound (the project marks its media as silent), so a voice effect would do nothing`);
    if (m.has_audio !== true) {
      let probed = null;
      try { probed = inspectMedia(m.path); } catch { warnings.push('the media file could not be checked; whether this video has sound is not known'); }
      if (probed && !probed.hasAudio) throw new Error(`clip ${segId} has no sound (checked the file), so a voice effect would do nothing`);
    }
    return { s, video: true, warnings };
  }
  setVoiceEffect({ segmentId, asset, strength, params, dryRun = false } = {}) {
    return this._dry(dryRun, () => {
      const c = this.content, { s, video, warnings } = this._voiceClip(segmentId);
      if (asset != null && (!isPlain(asset) || !asset.resourceId || !asset.name || !asset.path)) throw new Error('the voice effect is not fully known (name, resource id and folder are needed); it is not invented');
      const list = this.clipExtras(segmentId, 'audio_effects');
      if (list.length > 1) throw new Error(`clip ${segmentId} lists ${list.length} voice effects; this tool handles one per clip, so nothing changed (capcut_remove_voice_effect takes all of them off)`);
      const old = list[0], settings = { strength, params };
      const asked = (strength !== undefined && strength !== null) || Object.keys(params || {}).length > 0;
      warnings.push('UNVERIFIED in CapCut: how it sounds, and that the sliders\' 0 to 100 matches the stored range');
      if (video) warnings.push('UNVERIFIED: no real project holds a voice effect on a video clip; the audio clip layout is used');
      const done = (id, m, extra) => ({ segmentId, voiceEffectId: id, name: m.name, ...showParams(m.audio_adjust_params), ...extra, warnings });
      if (old && (!asset || asset.resourceId === old.material.resource_id)) {
        const why = cloneReason(old.material);
        if (why) throw new Error(`the voice effect "${old.material.name}" is refused: ${why}; it can only be removed`);
        if (!asked) throw new Error(`clip ${segmentId} already has the voice effect "${old.material.name}"; nothing to change (give strength or params)`);
        const next = withSettings(old.material.audio_adjust_params, settings, `"${old.material.name}"`);
        const r = replaceExtra(c, s, old.id, x => { x.audio_adjust_params = next; });
        if (r.copied) warnings.push('the voice effect was shared with another clip, so this clip got its own copy');
        return done(r.id, r.material, { updated: true });
      }
      if (!asset) throw new Error(`clip ${segmentId} has no voice effect; give asset to add one`);
      const next = withSettings(atDefaults(asset.params), settings, `"${asset.name}"`);
      let replaced;
      if (old) {
        const r = removeExtra(c, s, old.id);
        if (!r.removed) throw new Error(`the voice effect ${old.id} is also used by ${r.stillUsedBy.join(', ')}; nothing changed`);
        replaced = old.material.name;
        warnings.push(`a clip holds one voice effect, so "${replaced}" was replaced`);
      }
      if (!asset.template) warnings.push('UNVERIFIED: a new voice effect is filed under "Voice filters" like the one real sample, whatever its own category');
      const r = attachExtra(c, s, 'audio_effects', buildVoiceMaterial(asset, next));
      const refs = s.extra_material_refs; refs.pop();
      refs.splice(voiceRefAt(c, refs), 0, r.id);
      return done(r.id, r.material, replaced !== undefined && { replaced });
    });
  }
  removeVoiceEffect({ segmentId, dryRun = false } = {}) {
    return this._dry(dryRun, () => {
      const c = this.content, { s } = this._find(segmentId), list = this.clipExtras(segmentId, 'audio_effects');
      if (!list.length) throw new Error(`clip ${segmentId} has no voice effect`);
      const removed = list.map(x => {
        const r = removeExtra(c, s, x.id);
        if (!r.removed) throw new Error(`the voice effect ${x.id} is also used by ${r.stillUsedBy.join(', ')}; nothing changed`);
        return { voiceEffectId: x.id, name: x.material.name, materialDeleted: r.deleted };
      });
      return { segmentId, removed };
    });
  }
  // ---------- ripple editing ----------
  // Ripple tools move whole clips along the timeline and nothing else: keyframes, animations, fades, speed and
  // source times are all measured from the clip's own start, so a clip that only moves needs no other change.
  // Never cut unless asked (splitCrossing), never leave an overlap that was not there before, never reorder clips.
  // dryRun runs the very same code on a throwaway copy of the content, so the preview is exactly what would happen.
  _dry(dryRun, fn) {
    if (!dryRun) return fn();
    const keep = this.content; this.content = clone(keep);
    try { return { ...fn(), dryRun: true }; } finally { this.content = keep; }
  }
  // time-anchored data outside the clips whose format has no example here: refuse rather than leave it behind
  _rippleAnchors() {
    const c = this.content, found = [];
    const full = v => Array.isArray(v) ? v.length > 0 : isPlain(v) ? Object.keys(v).length > 0 : false;
    // real projects hold { id, mark_items: [] } here when there are no markers; only a non-empty mark_items counts
    const tm = c.time_marks;
    if (tm != null && (isPlain(tm) ? (Array.isArray(tm.mark_items) ? tm.mark_items.length > 0 : Object.keys(tm).some(k => k !== 'id')) : full(tm) || typeof tm !== 'object')) found.push('time_marks');
    if (full(c.materials?.time_marks)) found.push('materials.time_marks');
    if (full(c.keyframe_graph_list)) found.push('keyframe_graph_list');
    if (isPlain(c.keyframes)) for (const [k, v] of Object.entries(c.keyframes)) if (full(v)) found.push(`keyframes.${k}`);
    if (found.length) throw new Error(`this timeline has time-anchored data that ripple editing cannot move yet (${found.join(', ')}); nothing changed`);
  }
  _rippleTracks({ trackIndex, skipTracks = [] }) {
    const n = this.content.tracks.length;
    for (const i of skipTracks) if (!Number.isInteger(i) || i < 0 || i >= n) throw new Error(`skipTracks: no track at index ${i}`);
    if (trackIndex != null && (!Number.isInteger(trackIndex) || trackIndex < 0 || trackIndex >= n)) throw new Error(`no track at index ${trackIndex}`);
    const list = trackIndex != null ? [trackIndex] : this.content.tracks.map((_, i) => i);
    if (trackIndex != null && skipTracks.includes(trackIndex)) throw new Error(`track ${trackIndex} is in skipTracks`);
    return list.filter(i => !skipTracks.includes(i));
  }
  // apply { id: newStart } for the clips of the given tracks (deleted ids are already gone), after checking
  // that no clip overlaps another one on its track unless it did already, and no transition is torn apart
  _rippleApply(tracks, newStart, oldTracks, deleted = new Set()) {
    const c = this.content;
    const overlaps = (segs, startOf) => {
      const ss = segs.map(sg => ({ id: sg.id, a: startOf(sg), b: startOf(sg) + sg.target_timerange.duration })).sort((x, y) => x.a - y.a || x.b - y.b), out = new Set();
      for (let i = 1; i < ss.length; i++) if (ss[i].a < ss[i - 1].b) out.add(ss[i - 1].id + '|' + ss[i].id);
      return out;
    };
    const problems = [];
    for (const ti of tracks) {
      const before = oldTracks[ti], after = before.filter(sg => !deleted.has(sg.id));
      const was = overlaps(before, sg => sg.target_timerange.start), now = overlaps(after, sg => newStart.has(sg.id) ? newStart.get(sg.id) : sg.target_timerange.start);
      for (const k of now) if (!was.has(k)) { const [a, b] = k.split('|'); problems.push(`track ${ti}: ${a} would overlap ${b}`); }
      const ordered = [...before].sort((x, y) => x.target_timerange.start - y.target_timerange.start);
      for (let i = 0; i + 1 < ordered.length; i++) {
        const cur = ordered[i], nxt = ordered[i + 1];
        if (deleted.has(cur.id) || !refList(cur).some(id => findMat(c, id)[0] === 'transitions')) continue;
        if (nxt.target_timerange.start !== cur.target_timerange.start + cur.target_timerange.duration) continue;
        const at = sg => newStart.has(sg.id) ? newStart.get(sg.id) : sg.target_timerange.start;
        if (deleted.has(nxt.id) || at(nxt) !== at(cur) + cur.target_timerange.duration) problems.push(`track ${ti}: clip ${cur.id} has a transition into the next clip, which this would separate or remove (take the transition off first)`);
      }
      const startOf = sg => newStart.has(sg.id) ? newStart.get(sg.id) : sg.target_timerange.start;
      const rank = new Map([...before].sort((x, y) => x.target_timerange.start - y.target_timerange.start || before.indexOf(x) - before.indexOf(y)).map((sg, i) => [sg.id, i]));
      const byNew = after.slice().sort((x, y) => startOf(x) - startOf(y) || rank.get(x.id) - rank.get(y.id));
      for (let i = 1; i < byNew.length; i++) if (rank.get(byNew[i].id) < rank.get(byNew[i - 1].id)) { problems.push(`track ${ti}: clip ${byNew[i - 1].id} would move in front of clip ${byNew[i].id}, which stays where it is because it reaches into the moved range (skip that track with skipTracks, use scope "track", or shorten or move that clip first)`); break; }
    }
    for (const [id, st] of newStart) {
      const sg = c.tracks.flatMap(t => t.segments || []).find(x => x.id === id);
      if (st < 0 || !Number.isSafeInteger(st + sg.target_timerange.duration)) problems.push(`clip ${id}: the new time is out of range`);
    }
    if (problems.length) throw new Error(`refused, nothing changed: ${problems.slice(0, 10).join('; ')}${problems.length > 10 ? ` (and ${problems.length - 10} more)` : ''}`);
    for (const tr of c.tracks) for (const sg of tr.segments || []) if (newStart.has(sg.id)) sg.target_timerange.start = newStart.get(sg.id);
  }
  _rippleReport(moves, extra = {}) {
    const MAX = 200, durBefore = extra.durBefore;
    const { durBefore: _d, ...rest } = extra;
    this._recalcDuration();
    const sub = this.content.extra_info?.subtitle_fragment_info_list;
    const warnings = moves.length && Array.isArray(sub) && sub.length ? [`extra_info.subtitle_fragment_info_list has ${sub.length} entr${sub.length === 1 ? 'y' : 'ies'} with start_time/end_time that were NOT shifted; whether CapCut uses them is unknown`] : [];
    return { ...rest, ...(warnings.length && { warnings }), movedCount: moves.length, moved: moves.slice(0, MAX).map(m => ({ segmentId: m.id, trackIndex: m.ti, fromSec: m.from / US, toSec: m.to / US })), ...(moves.length > MAX && { movedListTruncated: true }), durationBeforeSec: durBefore / US, durationSec: this.content.duration / US };
  }
  // delete one clip and pull later clips left by its length. scope "track": only its own track; "all": every track
  // except skipTracks. Clips that start before the cut's end stay where they are. deleteCovered also deletes clips on the
  // other moved tracks that lie completely inside the removed time span (captions of the deleted clip, say).
  rippleDelete(segId, { scope = 'track', skipTracks = [], deleteCovered = false, dryRun = false } = {}) {
    if (scope !== 'track' && scope !== 'all') throw new Error('scope must be "track" or "all"');
    this._find(segId);
    return this._dry(dryRun, () => {
      const { tr: own, s: gone } = this._find(segId);      // looked up again: a dry run works on a copy of the content
      this._rippleAnchors();
      const c = this.content, ownIdx = c.tracks.indexOf(own);
      const tracks = scope === 'track' ? [ownIdx] : this._rippleTracks({ skipTracks });
      if (!tracks.includes(ownIdx)) throw new Error(`the clip's own track (${ownIdx}) is in skipTracks`);
      const a = gone.target_timerange.start, d = gone.target_timerange.duration, b = a + d, durBefore = c.duration;
      const oldTracks = c.tracks.map(t => [...(t.segments || [])]);
      const deleted = new Set([segId]), newStart = new Map(), moves = [], covered = [], leftInPlace = [];
      for (const ti of tracks) for (const sg of oldTracks[ti]) {
        if (sg.id === segId) continue;
        const t0 = sg.target_timerange.start, t1 = t0 + sg.target_timerange.duration;
        if (t0 >= b) { newStart.set(sg.id, t0 - d); moves.push({ id: sg.id, ti, from: t0, to: t0 - d }); }
        else if (ti !== ownIdx && t0 >= a && t1 <= b && d > 0) { if (deleteCovered) { deleted.add(sg.id); covered.push(sg.id); } else leftInPlace.push(sg.id); }
        else if (t1 > a && ti !== ownIdx) leftInPlace.push(sg.id);
      }
      this._rippleApply(tracks, newStart, oldTracks, deleted);
      const goneSegs = c.tracks.flatMap(t => (t.segments || []).filter(x => deleted.has(x.id)));
      for (const t of c.tracks) t.segments = (t.segments || []).filter(x => !deleted.has(x.id));
      this._dropEffects(goneSegs);
      this._leaveGroups(deleted);
      return this._rippleReport(moves, { durBefore, deleted: segId, ...(covered.length && { alsoDeleted: covered }), shiftedBySec: d / US, tracks, ...(leftInPlace.length && { leftInPlace, leftInPlaceNote: 'these clips overlap the removed time but were not moved or cut' }) });
    });
  }
  // open a gap of durUs at atUs: clips that start at or after it move right. A clip that starts before atUs and ends after
  // it is refused, or cut in two there when splitCrossing is true (then only its right half moves).
  insertGap(atUs, durUs, { trackIndex, skipTracks = [], splitCrossing = false, dryRun = false } = {}) {
    if (!(atUs >= 0)) throw new Error('atSec must be 0 or more');
    if (!(durUs > 0)) throw new Error('durSec must be more than 0');
    return this._dry(dryRun, () => {
      this._rippleAnchors();
      const c = this.content, tracks = this._rippleTracks({ trackIndex, skipTracks }), durBefore = c.duration;
      const crossing = [];
      for (const ti of tracks) for (const sg of c.tracks[ti].segments || []) { const t0 = sg.target_timerange.start; if (t0 < atUs && t0 + sg.target_timerange.duration > atUs) crossing.push({ id: sg.id, ti }); }
      if (crossing.length && !splitCrossing) throw new Error(`refused, nothing changed: ${crossing.length} clip(s) cross ${atUs / US}s (${crossing.slice(0, 10).map(x => `${x.id} on track ${x.ti}`).join(', ')}); pick a time between clips, skip those tracks, or pass splitCrossing: true to cut them there`);
      const oldTracks = c.tracks.map(t => [...(t.segments || [])]);
      const split = [];
      for (const x of crossing) { const r = this.splitSegment(x.id, atUs); split.push({ segmentId: x.id, newRightHalf: r.right, trackIndex: x.ti }); }
      const before = c.tracks.map(t => [...(t.segments || [])]);
      const newStart = new Map(), moves = [];
      for (const ti of tracks) for (const sg of before[ti]) { const t0 = sg.target_timerange.start; if (t0 >= atUs) { newStart.set(sg.id, t0 + durUs); moves.push({ id: sg.id, ti, from: t0, to: t0 + durUs }); } }
      this._rippleApply(tracks, newStart, before);
      return this._rippleReport(moves, { durBefore, atSec: atUs / US, gapSec: durUs / US, tracks, ...(split.length && { split }) });
    });
  }
  // pull clips left to close the empty space between them, on one track or on every track except skipTracks. Each track
  // is closed on its own (so tracks can drift apart; use rippleDelete with scope "all" to keep them in step). Gaps shorter
  // than minGapUs are kept. The space before the first clip is closed only with fromStart.
  closeGaps({ trackIndex, skipTracks = [], minGapUs = 0, fromStart = false, dryRun = false } = {}) {
    if (!(minGapUs >= 0)) throw new Error('minGapSec cannot be negative');
    return this._dry(dryRun, () => {
      this._rippleAnchors();
      const c = this.content, tracks = this._rippleTracks({ trackIndex, skipTracks }), durBefore = c.duration;
      const oldTracks = c.tracks.map(t => [...(t.segments || [])]), newStart = new Map(), moves = [], gaps = [];
      for (const ti of tracks) {
        let end = fromStart ? 0 : null, shift = 0;
        for (const sg of [...oldTracks[ti]].sort((x, y) => x.target_timerange.start - y.target_timerange.start)) {
          const t0 = sg.target_timerange.start, d = sg.target_timerange.duration;
          if (end !== null && t0 - shift - end > 0 && t0 - shift - end >= Math.max(minGapUs, 1)) { gaps.push({ trackIndex: ti, atSec: (end + shift) / US, lengthSec: (t0 - shift - end) / US }); shift = t0 - end; }
          if (shift > 0) { newStart.set(sg.id, t0 - shift); moves.push({ id: sg.id, ti, from: t0, to: t0 - shift }); }
          end = Math.max(end ?? 0, t0 - shift + d);
        }
      }
      this._rippleApply(tracks, newStart, oldTracks);
      return this._rippleReport(moves, { durBefore, gapsClosed: gaps.length, gaps: gaps.slice(0, 200), tracks });
    });
  }
  // CC-040 crop / flip / fit. What real projects show (1335 video and image clips in 30-odd projects, read only):
  //  - crop is in the clip's MEDIA material (materials.videos[].crop, also for photos), never on the segment: eight numbers
  //    upper_left_x/y, upper_right_x/y, lower_left_x/y, lower_right_x/y, fractions 0..1 of the picture, corners in that
  //    rectangle (uncropped = 0,0 / 1,0 / 0,1 / 1,1). Next to it: crop_ratio ("free" in 1323, "9:16" in 8) and crop_scale (always 1).
  //    Cropped examples are all axis-aligned rectangles. Written here from edges (left/right/top/bottom); crop_ratio is set to "free".
  //  - flip is clip.flip {horizontal, vertical}; every real clip has both false, so that true means mirrored is UNPROVEN (the names are real).
  //  - material.width/height are the file's size; no material has a rotation field, so only clip.rotation (user rotation) is known.
  //  - scale 1 with transform 0 shows an uncropped clip "contained" in the canvas (e.g. 3840x2160 in 1080x1920 at scale 1: 28 clips;
  //    2160x3840: 290). So the scale is relative to the contain size. That scale 1 also contains the CROPPED area (instead of the
  //    whole picture) and that a rotated clip is sized from its unrotated contain size is UNPROVEN: no real example separates them.
  _visual(segId, tr, s, p) {
    const FULL_CROP = { upper_left_x: 0, upper_left_y: 0, upper_right_x: 1, upper_right_y: 0, lower_left_x: 0, lower_left_y: 1, lower_right_x: 1, lower_right_y: 1 };
    const has = k => p[k] !== undefined && p[k] !== null;
    const wantsCrop = p.crop !== undefined, wantsFlip = has('flipH') || has('flipV'), wantsFit = p.fit !== undefined;
    if (!wantsCrop && !wantsFlip && !wantsFit) return null;
    const what = [wantsCrop && 'crop', has('flipH') && 'flipH', has('flipV') && 'flipV', wantsFit && 'fit'].filter(Boolean).join(', ');
    if (tr.type !== 'video') throw new Error(`segment ${segId} is a ${tr.type} clip; ${what} only works on video and image clips`);
    const vids = this.content.materials?.videos || [], mat = vids.find(m => m.id === s.material_id);
    if (!mat) throw new Error(`segment ${segId} is not a plain video or image clip (a compound or other clip); ${what} is refused`);
    for (const k of ['flipH', 'flipV']) if (has(k) && typeof p[k] !== 'boolean') throw new Error(`${k} must be true or false`);
    if (wantsFit && p.fit !== 'fit' && p.fit !== 'fill') throw new Error(`fit must be "fit" or "fill"; got ${JSON.stringify(p.fit)}`);
    if (wantsFit && ['scale', 'scaleX', 'scaleY'].some(has)) throw new Error('fit sets the scale itself; do not give scale, scaleX or scaleY with it');
    const W = { l: 'left', r: 'right', t: 'top', b: 'bottom' };
    const edgesOf = c => {          // CapCut's eight numbers -> edges; refuses anything that is not an axis-aligned rectangle
      const n = ['upper_left_x', 'upper_left_y', 'upper_right_x', 'upper_right_y', 'lower_left_x', 'lower_left_y', 'lower_right_x', 'lower_right_y'];
      if (!isPlain(c) || n.some(k => typeof c[k] !== 'number' || !Number.isFinite(c[k]))) throw new Error('crop corners need all eight numbers (upper_left_x ... lower_right_y)');
      if (c.upper_left_x !== c.lower_left_x || c.upper_right_x !== c.lower_right_x || c.upper_left_y !== c.upper_right_y || c.lower_left_y !== c.lower_right_y) throw new Error('crop corners must form an upright rectangle (upper_left_x = lower_left_x, upper_right_x = lower_right_x, upper_left_y = upper_right_y, lower_left_y = lower_right_y)');
      return { l: c.upper_left_x, t: c.upper_left_y, r: 1 - c.upper_right_x, b: 1 - c.lower_left_y };
    };
    let edges = null;               // the new crop, or null for none given
    if (wantsCrop) {
      if (p.crop === null) edges = { l: 0, r: 0, t: 0, b: 0 };
      else {
        if (!isPlain(p.crop)) throw new Error('crop must be an object: { left, right, top, bottom } (fractions 0 to 1 of the picture), or CapCut\'s corners (upper_left_x ... lower_right_y), or null to remove the crop');
        const ks = Object.keys(p.crop), corner = ks.some(k => /_(x|y)$/.test(k)), edge = ks.some(k => Object.values(W).includes(k));
        if (corner && edge) throw new Error('give crop as edges or as corners, not both');
        if (!ks.length) throw new Error('crop is empty; give at least one edge, or null to remove the crop');
        if (corner) edges = edgesOf(p.crop);
        else {
          for (const k of ks) if (!Object.values(W).includes(k)) throw new Error(`crop has an unknown key ${JSON.stringify(k)}; use left, right, top, bottom`);
          edges = {}; for (const [a, name] of Object.entries(W)) edges[a] = p.crop[name] === undefined ? 0 : p.crop[name];
        }
        for (const [a, name] of Object.entries(W)) if (typeof edges[a] !== 'number' || !Number.isFinite(edges[a]) || edges[a] < 0 || edges[a] > 1) throw new Error(`crop ${name} must be a number from 0 to 1; got ${JSON.stringify(edges[a])}`);
        if (!(edges.l + edges.r < 1)) throw new Error('crop left + right must be less than 1 (nothing would be left of the picture)');
        if (!(edges.t + edges.b < 1)) throw new Error('crop top + bottom must be less than 1 (nothing would be left of the picture)');
      }
    }
    let fit = null;
    if (wantsFit) {
      if (objs(s.common_keyframes).some(g => /^KFType(Scale|Position)/.test(g.property_type) && objs(g.keyframe_list).length)) throw new Error(`segment ${segId} has scale or position keyframes, which would override fit; remove them first (capcut_clear_keyframes)`);
      const cc = this.content.canvas_config;
      if (!isPlain(cc) || !(cc.width > 0) || !(cc.height > 0)) throw new Error('this timeline has no usable canvas size, so fit cannot be worked out');
      if (!(mat.width > 0) || !(mat.height > 0)) throw new Error(`segment ${segId}'s media has no width and height, so fit cannot be worked out`);
      const e = edges || (mat.crop === undefined ? { l: 0, r: 0, t: 0, b: 0 } : edgesOf(mat.crop));
      const vw = mat.width * (1 - e.l - e.r), vh = mat.height * (1 - e.t - e.b);
      const rot = has('rotation') ? p.rotation : (s.clip?.rotation ?? 0), q = ((rot % 360) + 360) % 360, turn = Math.round(q / 90);
      if (Math.abs(q - turn * 90) > 0.01 && Math.abs(q - 360) > 0.01) throw new Error(`fit works for rotations of 0, 90, 180 or 270 degrees; the clip is turned ${rot}`);
      const k0 = Math.min(cc.width / vw, cc.height / vh), bw = k0 * vw, bh = k0 * vh;     // size at scale 1 (contain)
      const sw = turn % 2 ? bh : bw, sh = turn % 2 ? bw : bh;                               // what the turned picture covers at scale 1
      const sc = (p.fit === 'fit' ? Math.min : Math.max)(cc.width / sw, cc.height / sh);
      if (!(sc > 0) || !Number.isFinite(sc)) throw new Error('fit could not be worked out for this clip');
      fit = { mode: p.fit, scale: sc, rotationQuarterTurns: turn, visibleWidth: vw, visibleHeight: vh };
    }
    const noCrop = edges && p.crop === null && (mat.crop === undefined || (isPlain(mat.crop) && Object.entries(FULL_CROP).every(([k, v]) => mat.crop[k] === v)));   // removing a crop that is not there changes nothing
    return { edges: noCrop ? null : edges, fitEdges: edges, fit, mat, flipH: has('flipH') ? p.flipH : undefined, flipV: has('flipV') ? p.flipV : undefined };
  }
  // keepPitch (CC-050): the clip's own `is_tone_modify` (video and audio segments; 4 of 17 sped-up audio and 53 of 99 sped-up video clips in real
  // projects say true, the rest false, and 11 video clips at speed 1 say true). CapCut's menu label for it is "Change audio pitch" (po key
  // pc_new_speed_keep_pitch), so true = the pitch follows the speed and keepPitch = !is_tone_modify. That polarity is read from the label, not
  // from a sample that pairs the toggle with the field: UNVERIFIED in CapCut. A clip without the field counts as keeping the pitch.
  _keepPitchCheck(segId, tr, s, v) {
    if (typeof v !== 'boolean') throw new Error('keepPitch must be true or false');
    if (tr.type !== 'video' && tr.type !== 'audio') throw new Error(`segment ${segId} is ${/^[aeiou]/.test(tr.type) ? 'an' : 'a'} ${tr.type} clip; keepPitch only works on video and audio clips`);
    const main = findMat(this.content, s.material_id);
    if (tr.type === 'video' ? !(main[0] === 'videos' && main[1]?.type !== 'photo') : main[0] !== 'audios') throw new Error(`segment ${segId} is ${main[0] === 'drafts' ? 'a compound clip' : main[1]?.type === 'photo' ? 'a photo' : 'not a plain video or audio clip'}; keepPitch only works on video and audio clips`);
  }
  setProps(segId, props = {}) { const { tr, s } = this._find(segId);
    if (props.keepPitch !== undefined && props.keepPitch !== null) this._keepPitchCheck(segId, tr, s, props.keepPitch);
    const vis = this._visual(segId, tr, s, props);
    if (vis) {
      if (vis.edges) {          // crop lives in the media material; a material another clip also uses is copied first, so only this clip changes
        let m = vis.mat;
        if (findReferences(this.content, m.id).some(r => !(r.kind === 'clip-main' && r.segmentId === s.id))) {
          m = clone(m); m.id = idMaker(this.content)(); this.content.materials.videos.push(m); s.material_id = m.id;
        }
        const { l, r, t, b } = vis.edges;
        m.crop = { upper_left_x: l, upper_left_y: t, upper_right_x: 1 - r, upper_right_y: t, lower_left_x: l, lower_left_y: 1 - b, lower_right_x: 1 - r, lower_right_y: 1 - b };
        m.crop_ratio = 'free'; if (m.crop_scale === undefined) m.crop_scale = 1;
      }
      s.clip = s.clip || { alpha: 1, flip: { horizontal: false, vertical: false }, rotation: 0, scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 } };
      s.clip.flip = { horizontal: false, vertical: false, ...(isPlain(s.clip.flip) ? s.clip.flip : {}) };
      if (vis.flipH !== undefined) s.clip.flip.horizontal = vis.flipH;
      if (vis.flipV !== undefined) s.clip.flip.vertical = vis.flipV;
      if (vis.fit) { props = { ...props, scale: vis.fit.scale, posX: props.posX ?? 0, posY: props.posY ?? 0 }; }
    }
    const { crop: _c, flipH: _h, flipV: _v, fit: _f, ...rest } = props; props = rest;
    if (props.speed != null) {
      if (!(props.speed > 0)) throw new Error('speed must be positive');
      if (this._speedCurveOf(s)) throw new Error(`segment ${segId} has a speed curve; remove it first (capcut_set_speed_curve remove, which also sets a constant speed)`);
      if (s.source_timerange) {
        const was = s.target_timerange.duration, nd = Math.round(s.source_timerange.duration / props.speed);
        if (!(nd > 0)) throw new Error('clip duration must be positive');
        if (!Number.isSafeInteger(nd + s.target_timerange.start)) throw new Error('that time is out of range');
        s.target_timerange.duration = nd;
        if (was > 0) scaleKeyframes(s, s.target_timerange.duration / was, s.target_timerange.duration);
      }
    }
    this._applyProps(s, props); this._recalcDuration();
    const applied = Object.keys(props);
    if (vis) { if (vis.edges) applied.push('crop'); if (vis.flipH !== undefined) applied.push('flipH'); if (vis.flipV !== undefined) applied.push('flipV'); if (vis.fit) applied.push('fit'); }
    return { segmentId: segId, applied, ...(vis?.fit && { fit: { mode: vis.fit.mode, scale: vis.fit.scale } }) }; }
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
    if (p.keepPitch != null) seg.is_tone_modify = !p.keepPitch;
    if (p.visible != null) seg.visible = p.visible;
    if (p.speed != null) { seg.speed = p.speed; const spId = (seg.extra_material_refs || []).find(id => findMat(this.content, id)[0] === 'speeds'); if (spId) { const [, sp] = findMat(this.content, spId); if (sp) sp.speed = p.speed; } }
  }
  _recalcDuration() { let max = 0; for (const tr of this.content.tracks) for (const s of (tr.segments || [])) max = Math.max(max, s.target_timerange.start + s.target_timerange.duration); this.content.duration = max; }

  // escape hatch: apply a JSON-merge-style patch to content (advanced/undocumented ops)
  rawPatch(patch) { deepMerge(this.content, patch); return { ok: true }; }

  // ---------- validate ----------
  validate() {
    const c = this.content; const issues = [], warnings = [];
    // CapCut itself stores a text effect as two identical materials with one id; that pair is fine, anything else is not
    const byId = new Map(); let dupMat = 0;
    for (const k of Object.keys(c.materials || {})) if (Array.isArray(c.materials[k])) for (const m of c.materials[k]) { if (!byId.has(m.id)) byId.set(m.id, []); byId.get(m.id).push({ k, m }); }
    const refCount = new Map();
    for (const tr of c.tracks || []) for (const sg of tr.segments || []) for (const r of Array.isArray(sg.extra_material_refs) ? sg.extra_material_refs : []) refCount.set(r, (refCount.get(r) || 0) + 1);
    for (const [id, list] of byId) {
      if (list.length < 2) continue;
      const pair = list.length === 2 && list[0].k === 'effects' && list[1].k === 'effects' && list[0].m.type === 'text_effect' && JSON.stringify(list[0].m) === JSON.stringify(list[1].m);
      if (!pair) dupMat += list.length - 1;
      else if (refCount.get(id) !== 2) warnings.push(`text effect ${id} is stored as a pair but ${refCount.get(id) ? 'listed by a clip ' + refCount.get(id) + ' time(s) (CapCut lists it twice)' : 'not used by any clip'}`);
    }
    if (dupMat) issues.push(`${dupMat} duplicate material id(s)`);
    for (const tr of c.tracks || []) for (const sg of tr.segments || []) for (const [type, noun] of [['text_effect', 'text effects'], ['text_shape', 'text bubbles']]) {
      const n = new Set((Array.isArray(sg.extra_material_refs) ? sg.extra_material_refs : []).filter(r => byId.get(r)?.[0].m.type === type)).size;
      if (n > 1) warnings.push(`segment ${sg.id} has ${n} ${noun}; a clip can have one`);
    }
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
    {   // groups: the record and the clips must agree, and a group needs 2 clips
      let list = []; try { list = this._groups(); } catch (e) { warnings.push(e.message); }
      const clips = new Map(); for (const tr of c.tracks || []) for (const sg of tr.segments || []) clips.set(sg.id, sg);
      const gids = new Set();
      for (const g of list) {
        if (!isPlain(g)) continue; gids.add(g.id);
        const mem = Array.isArray(g.group_members) ? g.group_members : [];
        if (mem.length < 2) warnings.push(`group ${g.id} has ${mem.length} clip(s); a group needs 2`);
        for (const m of mem) { if (!clips.has(m)) warnings.push(`group ${g.id} lists clip ${m}, which does not exist`); else if (clips.get(m).group_id !== g.id) warnings.push(`group ${g.id} lists clip ${m}, whose group_id is ${JSON.stringify(clips.get(m).group_id ?? '')}`); }
      }
      const listed = new Map(list.filter(isPlain).map(g => [g.id, new Set(Array.isArray(g.group_members) ? g.group_members : [])]));
      for (const [id, sg] of clips) if (typeof sg.group_id === 'string' && sg.group_id) { if (!gids.has(sg.group_id)) warnings.push(`clip ${id} names group ${sg.group_id}, which does not exist`); else if (!listed.get(sg.group_id).has(id)) warnings.push(`clip ${id} names group ${sg.group_id}, which does not list it`); }
    }
    for (const s of (c.materials?.videos || [])) if (s.path && !fs.existsSync(s.path)) issues.push(`missing media file: ${s.path}`);
    for (const m of objs(c.materials?.texts)) {   // texts with several style ranges: they must tile the text and keep visible characters whole
      const t = parseJson(m.content);
      if (typeof t?.text !== 'string' || !Array.isArray(t.styles) || t.styles.length < 2) continue;
      const bad = rangeProblem(t.text, t.styles);
      if (bad) warnings.push(`text material ${m.id}: ${bad}`);
    }
    // animations that no longer fit their clip (after a trim, split or speed change): CapCut may drop or distort them
    const animMats = new Map((c.materials?.material_animations || []).map(m => [m.id, m]));
    for (const tr of c.tracks || []) if (tr.type === 'video' || tr.type === 'text') for (const sg of tr.segments || []) {
      const dur = sg.target_timerange?.duration;
      for (const id of new Set(Array.isArray(sg.extra_material_refs) ? sg.extra_material_refs : [])) {
        const list = objs(animMats.get(id)?.animations);
        if (!list.length || !(dur > 0)) continue;
        const total = list.reduce((n, a) => n + (a.type === 'loop' ? 0 : a.duration || 0), 0);   // a loop fills the time between the others
        for (const a of list) if (tr.type === 'text' && a.type === 'loop') {
          const want = loopSpan(list, dur);
          if (!want.duration) warnings.push(`segment ${sg.id}: the out animation leaves no time for the loop animation; shorten it (capcut_set_animation) or remove it (capcut_clear_animation)`);
          else if (a.start !== want.start || a.duration !== want.duration) warnings.push(`segment ${sg.id}: the loop animation does not fill the clip up to the out animation; set it again (capcut_set_animation)`);
        }
        if (total > dur) warnings.push(`segment ${sg.id}: its animations last ${total / US}s but the clip is ${dur / US}s; set them again (capcut_set_animation)`);
        else for (const a of list) if (a.type === 'out' && typeof a.start === 'number' && a.start !== dur - a.duration) warnings.push(`segment ${sg.id}: the out animation does not end with the clip any more; set it again (capcut_set_animation)`);
      }
    }
    {   // stickers (CC-091): a clip on a sticker track needs its material (a sticker or a shape), and a sticker needs a user
      const used = new Set();
      for (const tr of c.tracks || []) for (const sg of tr.segments || []) {
        used.add(sg.material_id); for (const r of Array.isArray(sg.extra_material_refs) ? sg.extra_material_refs : []) used.add(r);
        if (tr.type === 'sticker' && !findMat(c, sg.material_id)[1]) warnings.push(`sticker track clip ${sg.id} names the material ${sg.material_id}, which does not exist`);
      }
      for (const kind of ['sticker', 'shape']) for (const m of c.materials?.[`${kind}s`] || []) if (isPlain(m) && !used.has(m.id)) warnings.push(`${kind} ${m.id} (${short(m.name, 60)}) is used by no clip`);
    }
    {   // video effects (CC-062): an effect clip needs its effect, and an effect material needs a user
      const fx = new Map((c.materials?.video_effects || []).filter(isPlain).map(m => [m.id, m])), used = new Set();
      for (const tr of c.tracks || []) for (const sg of tr.segments || []) {
        if (!isPlain(sg)) continue;
        for (const r of Array.isArray(sg.extra_material_refs) ? sg.extra_material_refs : []) if (fx.has(r)) used.add(r);
        if (tr.type !== 'effect') continue;
        used.add(sg.material_id);
        if (!fx.has(sg.material_id)) warnings.push(`effect clip ${sg.id} names the effect ${sg.material_id}, which does not exist`);
        for (const r of Array.isArray(sg.extra_material_refs) ? sg.extra_material_refs : []) if (!findMat(c, r)[1]) warnings.push(`effect clip ${sg.id} lists ${r}, which does not exist`);
      }
      let end = 0; for (const tr of c.tracks || []) if (!OVERLAY_TRACKS.has(tr.type)) for (const sg of tr.segments || []) if (isPlain(sg) && isPlain(sg.target_timerange)) end = Math.max(end, sg.target_timerange.start + sg.target_timerange.duration);
      for (const tr of c.tracks || []) if (tr.type === 'effect') for (const sg of tr.segments || []) if (isPlain(sg) && isPlain(sg.target_timerange) && end > 0 && sg.target_timerange.start + sg.target_timerange.duration > end) warnings.push(`effect clip ${sg.id} ends at ${(sg.target_timerange.start + sg.target_timerange.duration) / US}s, after the last clip (${end / US}s)`);
      for (const id of fx.keys()) if (!used.has(id)) warnings.push(`effect ${id} (${short(fx.get(id).name, 60)}) is used by no clip`);
    }
    {   // voice effects (CC-103): used, on a clip with sound, one per clip, sliders inside their range
      const fx = new Map((c.materials?.audio_effects || []).filter(isPlain).map(m => [m.id, m])), used = new Set();
      for (const tr of c.tracks || []) for (const sg of tr.segments || []) {
        if (!isPlain(sg)) continue;
        const mine = new Set((Array.isArray(sg.extra_material_refs) ? sg.extra_material_refs : []).filter(r => fx.has(r)));
        if (!mine.size) continue;
        for (const r of mine) used.add(r);
        if (mine.size > 1) warnings.push(`segment ${sg.id} lists ${mine.size} voice effects; this tool handles one per clip`);
        const [key, m] = findMat(c, sg.material_id);
        if (tr.type !== 'audio' && !(tr.type === 'video' && key === 'videos' && m.type !== 'photo' && m.has_audio !== false)) warnings.push(`segment ${sg.id} has a voice effect but no sound`);
      }
      for (const [id, m] of fx) {
        if (!used.has(id)) warnings.push(`voice effect ${id} (${short(m.name, 60)}) is used by no clip`);
        for (const p of objs(m.audio_adjust_params)) if (!(typeof p.value === 'number' && p.value >= (p.min_value ?? 0) && p.value <= (p.max_value ?? 1))) warnings.push(`voice effect ${id} (${short(m.name, 60)}) has ${short(p.name, 60)} ${JSON.stringify(p.value)}, outside its range`);
      }
    }
    {   // filters (CC-064): a filter clip needs its filter, a filter needs a user, strength is 0..1 in the file, a filter clip stays inside the clips, no overlap on one track
      const fl = new Map((c.materials?.filters || []).filter(isPlain).map(m => [m.id, m])), used = new Set();
      let end = 0; for (const tr of c.tracks || []) if (!OVERLAY_TRACKS.has(tr.type)) for (const sg of tr.segments || []) if (isPlain(sg) && isPlain(sg.target_timerange)) end = Math.max(end, sg.target_timerange.start + sg.target_timerange.duration);
      for (const tr of c.tracks || []) {
        const here = [];
        for (const sg of tr.segments || []) {
          if (!isPlain(sg)) continue;
          const mine = (Array.isArray(sg.extra_material_refs) ? sg.extra_material_refs : []).filter(r => fl.has(r));
          for (const r of mine) used.add(r);
          if (new Set(mine).size > 1) warnings.push(`segment ${sg.id} lists ${new Set(mine).size} filters; this tool handles one filter per clip`);
          if (tr.type !== 'filter') continue;
          used.add(sg.material_id);
          if (!fl.has(sg.material_id)) { warnings.push(`filter clip ${sg.id} names the filter ${sg.material_id}, which does not exist`); continue; }
          if (isPlain(sg.target_timerange)) {
            if (end > 0 && sg.target_timerange.start + sg.target_timerange.duration > end) warnings.push(`filter clip ${sg.id} ends at ${(sg.target_timerange.start + sg.target_timerange.duration) / US}s, after the last clip (${end / US}s)`);
            for (const o of here) if (sg.target_timerange.start < o.target_timerange.start + o.target_timerange.duration && o.target_timerange.start < sg.target_timerange.start + sg.target_timerange.duration) warnings.push(`filter clips ${o.id} and ${sg.id} overlap on one filter track`);
            here.push(sg);
          }
        }
      }
      for (const [id, m] of fl) {
        if (!used.has(id)) warnings.push(`filter ${id} (${short(m.name, 60)}) is used by no clip`);
        const fv = filterValue(m);
        if (fv === null || fv < 0 || fv > 1) warnings.push(`filter ${id} (${short(m.name, 60)}) has a strength value of ${JSON.stringify(fv)}, outside 0 to 1`);
      }
    }
    {   // adjustment layers (CC-066): a layer clip needs its material and its own adjustments, stays inside the clips, no overlap on one track
      const lm = new Map((c.materials?.effects || []).filter(isLayerMaterial).map(m => [m.id, m])), used = new Set();
      let end = 0; for (const tr of c.tracks || []) if (!OVERLAY_TRACKS.has(tr.type)) for (const sg of tr.segments || []) if (isPlain(sg) && isPlain(sg.target_timerange)) end = Math.max(end, sg.target_timerange.start + sg.target_timerange.duration);
      for (const tr of c.tracks || []) {
        const here = [];
        for (const sg of tr.segments || []) {
          if (!isPlain(sg)) continue;
          if (lm.has(sg.material_id) && tr.type !== 'adjust') warnings.push(`clip ${sg.id} (${tr.type}) uses an adjustment layer material; it belongs on an adjust track`);
          if (tr.type !== 'adjust') continue;
          used.add(sg.material_id);
          if (!lm.has(sg.material_id)) warnings.push(`adjustment layer ${sg.id} names the material ${sg.material_id}, which does not exist`);
          const sliders = (Array.isArray(sg.extra_material_refs) ? sg.extra_material_refs : []).filter(r => { const [k, m] = findMat(c, r); return k === 'hsl' || (k === 'effects' && isAdjustMaterial(m)); });
          if (!sliders.length) warnings.push(`adjustment layer ${sg.id} has no adjustments, so it changes nothing`);
          else if (sg.enable_adjust !== true && sliders.some(r => findMat(c, r)[0] === 'effects')) warnings.push(`adjustment layer ${sg.id} lists adjustments but enable_adjust is off`);
          if (isPlain(sg.target_timerange)) {
            if (end > 0 && sg.target_timerange.start + sg.target_timerange.duration > end) warnings.push(`adjustment layer ${sg.id} ends at ${(sg.target_timerange.start + sg.target_timerange.duration) / US}s, after the last clip (${end / US}s)`);
            for (const o of here) if (sg.target_timerange.start < o.target_timerange.start + o.target_timerange.duration && o.target_timerange.start < sg.target_timerange.start + sg.target_timerange.duration) warnings.push(`adjustment layers ${o.id} and ${sg.id} overlap on one adjust track`);
            here.push(sg);
          }
        }
      }
      for (const [id] of lm) if (!used.has(id)) warnings.push(`adjustment layer material ${id} is used by no layer clip`);
    }
    {   // basic adjustments (CC-065): an adjust entry needs a clip, a number in its slider's range, and one entry per slider on a clip
      const listed = new Map();
      for (const tr of c.tracks || []) for (const sg of tr.segments || []) {
        if (!isPlain(sg)) continue;
        const seen = new Map();
        for (const r of new Set(Array.isArray(sg.extra_material_refs) ? sg.extra_material_refs : [])) {
          const [k, m] = findMat(c, r);
          if (k !== 'effects' || !isAdjustMaterial(m)) continue;
          listed.set(r, (listed.get(r) || 0) + 1);
          seen.set(m.type, (seen.get(m.type) || 0) + 1);
          if (tr.type !== 'video' && tr.type !== 'adjust') warnings.push(`clip ${sg.id} (${tr.type}) lists the adjustment ${byType(m.type).name}; only video and image clips can be adjusted`);
        }
        for (const [t, n] of seen) if (n > 1) warnings.push(`segment ${sg.id} lists ${n} "${byType(t).name}" adjustments; this tool handles one per slider`);
      }
      for (const m of c.materials?.effects || []) {
        if (!isAdjustMaterial(m)) continue;
        const a = byType(m.type);
        if (!listed.has(m.id)) warnings.push(`adjustment ${m.id} (${a.name}) is used by no clip`);
        const ui = adjustValue(m);
        if (ui === null || !inRange(a, ui)) warnings.push(`adjustment ${m.id} (${a.name}) has a value of ${JSON.stringify(m.value)}, outside ${a.min / 100} to ${a.max / 100}`);
      }
    }
    {   // HSL (CC-067): an hsl entry needs a video clip with enable_hsl, a known colour, whole numbers -100..100, and one entry per colour on a clip
      const listed = new Set();
      for (const tr of c.tracks || []) for (const sg of tr.segments || []) {
        if (!isPlain(sg)) continue;
        const seen = new Map();
        for (const r of new Set(Array.isArray(sg.extra_material_refs) ? sg.extra_material_refs : [])) {
          const [k, m] = findMat(c, r);
          if (k !== 'hsl' || !isHslMaterial(m)) continue;
          listed.add(r);
          const b = bandByType(m.hsl_color_type);
          if (b) seen.set(b.name, (seen.get(b.name) || 0) + 1);
          if (tr.type !== 'video' && tr.type !== 'adjust') warnings.push(`clip ${sg.id} (${tr.type}) lists an hsl entry; only video and image clips can be adjusted`);
          else if (sg.enable_hsl !== true) warnings.push(`clip ${sg.id} lists an hsl entry but enable_hsl is off`);
        }
        for (const [n, k] of seen) if (k > 1) warnings.push(`segment ${sg.id} lists ${k} hsl "${n}" entries; this tool handles one per colour`);
      }
      for (const m of c.materials?.hsl || []) {
        if (!isHslMaterial(m)) continue;
        if (!listed.has(m.id)) warnings.push(`hsl entry ${m.id} (${hslName(m)}) is used by no clip`);
        if (!bandByType(m.hsl_color_type) && m.hsl_color_type !== 9) warnings.push(`hsl entry ${m.id} has an unknown colour number ${JSON.stringify(m.hsl_color_type)}`);
        for (const [f, v] of Object.entries(hslValues(m))) if (!validHsl(v)) warnings.push(`hsl entry ${m.id} (${hslName(m)}) has a ${f} of ${JSON.stringify(m[f])}, not a whole number from -100 to 100`);
      }
    }
    // speed curves: the clip must be as long as the curve says (within a frame)
    const fpsV = typeof c.fps === 'number' && c.fps > 0 ? c.fps : 30;
    for (const tr of c.tracks || []) for (const sg of tr.segments || []) {
      if (!isPlain(sg.source_timerange) || !isPlain(sg.target_timerange)) continue;
      for (const x of (() => { try { return clipExtras(c, sg, 'speeds'); } catch { return []; } })()) {
        if (!isPlain(x.material.curve_speed)) continue;
        const pts = readCurvePoints(x.material.curve_speed);
        if (!pts) { warnings.push(`segment ${sg.id}: its speed curve is in a layout this tool cannot read, so its length was not checked`); continue; }
        try { checkPoints(pts); } catch (e) { warnings.push(`segment ${sg.id}: its speed curve is not valid (${e.message})`); continue; }
        const want = outputDuration(pts, sg.source_timerange.duration);
        if (Math.abs(want - sg.target_timerange.duration) > US / fpsV) warnings.push(`segment ${sg.id}: its speed curve needs a clip length of ${want / US}s but the clip is ${sg.target_timerange.duration / US}s; set the curve again (capcut_set_speed_curve)`);
      }
    }
    return { ok: issues.length === 0, issues, warnings };
  }

  // ---------- project settings (CC-030) ----------
  // What real CapCut projects show (35 timeline files: 13 project files and 22 timeline folders, mirrored copies counted twice):
  //  - the picture size lives in the timeline file only: canvas_config { ratio, width, height, background } (the same four keys in all 35)
  //    and the top-level fps. draft_meta_info.json holds no ratio, fps or canvas size (only the sizes of media files), so nothing there changes.
  //  - ratio is "9:16" in 23 timelines and "original" in 12; width x height is 1080x1920 in all 35, "original" ones included. No other
  //    ratio or size has been seen, so the other preset names (16:9, 1:1, 4:3, 3:4, 2:1, 2.35:1, 1.85:1) are the ones in CapCut's bundled video_template_ratio.json (with 9:16); their strings and the standard sizes here are NOT verified in a saved project.
  //  - fps is 30 in 33 timelines and 60 in 2. Times are microseconds everywhere (target_timerange, source_timerange, keyframe time_offset,
  //    fades, animations), so a frame rate change touches no time; `is_drop_frame_timecode` is false and is left alone.
  //  - clip positions (clip.transform, scale) are fractions of the canvas, so changing the size repositions nothing: the framing changes.
  //  - a compound clip (materials.drafts[].draft) carries its own canvas_config and fps; those are not touched.
  //  - draft_agency_config.json has an export "video_resolution" (720); it is an export option, not the canvas, and is not touched.
  setCanvas({ ratio, width, height, fps, dryRun = false } = {}) {
    const c = this.content;
    if (ratio === undefined && width === undefined && height === undefined && fps === undefined) throw new Error('nothing to set: give a ratio, width and height, or fps');
    if (!isPlain(c.canvas_config) || !Number.isFinite(c.canvas_config.width) || !Number.isFinite(c.canvas_config.height)) throw new Error('this timeline has no usable canvas_config; nothing was changed');
    const cc = c.canvas_config;
    if ((width === undefined) !== (height === undefined)) throw new Error('give width and height together (or neither, to use the ratio\'s standard size)');
    if (ratio !== undefined && !(typeof ratio === 'string' && Object.hasOwn(CANVAS_PRESETS, ratio))) throw new Error(`ratio must be one of ${Object.keys(CANVAS_PRESETS).map(r => JSON.stringify(r)).join(', ')}; got ${JSON.stringify(ratio)}`);
    for (const [k, v] of [['width', width], ['height', height]]) if (v !== undefined && (!Number.isInteger(v) || v % 2 !== 0 || v < CANVAS_MIN || v > CANVAS_MAX)) throw new Error(`${k} must be an even whole number from ${CANVAS_MIN} to ${CANVAS_MAX}; got ${JSON.stringify(v)}`);
    if (fps !== undefined && !(typeof fps === 'number' && CANVAS_FPS.includes(fps))) throw new Error(`fps must be one of ${CANVAS_FPS.join(', ')}; got ${JSON.stringify(fps)}`);
    if (fps !== undefined && !Number.isFinite(c.fps)) throw new Error('this timeline has no usable fps value; nothing was changed');
    const before = { ratio: cc.ratio, width: cc.width, height: cc.height, fps: c.fps };
    const next = { ...before };
    if (width !== undefined) {
      next.width = width; next.height = height;
      if (ratio === undefined) next.ratio = presetFor(width, height) ?? 'original';
      else if (ratio !== 'original') {
        const [a, b] = ratio.split(':').map(Number);
        if (Math.abs(height * a - width * b) / (width * b) > 0.01) throw new Error(`${width}x${height} is not ${ratio} (within 1%); give a size that matches the ratio, or ratio "original" for a free size`);
        next.ratio = ratio;
      } else next.ratio = 'original';
    } else if (ratio !== undefined) {
      next.ratio = ratio;
      if (ratio !== 'original') [next.width, next.height] = CANVAS_PRESETS[ratio];   // "original" keeps the current size
    }
    if (fps !== undefined) next.fps = fps;
    const changed = Object.keys(before).filter(k => before[k] !== next[k]);
    const warnings = [];
    if (changed.some(k => k !== 'fps')) warnings.push('clips are not repositioned or rescaled: positions and scales are fractions of the canvas, so the framing changes with the new size (reframing is a later tool, CC-123)');
    if (changed.includes('fps')) warnings.push('clip times are not changed (they are in microseconds), so some clips may start or end between frames of the new rate');
    if (Array.isArray(c.materials?.drafts) && c.materials.drafts.length) warnings.push('compound clips keep their own canvas and frame rate');
    if ((changed.includes('ratio') && !['9:16', 'original'].includes(next.ratio)) || (changed.includes('fps') && ![30, 60].includes(next.fps))) warnings.push('only "9:16", "original", 30 and 60 fps appear in the real projects surveyed; the other ratio names come from CapCut\'s bundled ratio list, and the sizes, limits and other rates are my choice; they have not been confirmed by opening one in CapCut');
    const out = { ratio: next.ratio, width: next.width, height: next.height, fps: next.fps, was: before, changed, ...(dryRun && { dryRun: true }), ...(warnings.length && { warnings }) };
    if (dryRun || !changed.length) return out;
    if (width !== undefined || ratio !== undefined) { cc.ratio = next.ratio; cc.width = next.width; cc.height = next.height; }
    if (fps !== undefined) c.fps = next.fps;
    return out;
  }

  // ---------- reframe for another ratio (CC-123) ----------
  // Plan (reads the picture, changes nothing) and apply (writes) are separate so the tool can analyse the original, copy the project, then write only into the copy.
  // Each clip of a video track is scaled to FILL the new canvas (scale 1 = contained, CC-040) and moved so the subject sits in the middle of the
  // window, as far as the spare picture allows. Position units: the same as posX / posY of set_props; taken as HALF the canvas width (height) per 1,
  // y positive UP. UNVERIFIED in CapCut (no real project pairs a position with a known picture shift, and none was made at another ratio).
  // Picture mapping: the subject is found in the media file, then the clip's crop, flips (before the turn) and a turn of 0/90/180/270 degrees
  // clockwise are applied to find where it sits in the picture shown. Order of flip and turn, and the turn direction, are UNVERIFIED too.
  reframePlan(ratio, o = {}) {
    const c = this.content, cc = c.canvas_config;
    if (typeof ratio !== 'string' || ratio === 'original' || !Object.hasOwn(CANVAS_PRESETS, ratio)) throw new Error(`ratio must be one of ${Object.keys(CANVAS_PRESETS).filter(r => r !== 'original').map(r => JSON.stringify(r)).join(', ')}; got ${JSON.stringify(ratio)}`);
    if (!isPlain(cc) || !(cc.width > 0) || !(cc.height > 0)) throw new Error('this timeline has no usable canvas_config; nothing was changed');
    const opt = { sampleSec: REFRAME.sampleSec, smoothSec: REFRAME.smoothSec, deadZone: REFRAME.deadZone, maxSpeed: REFRAME.maxSpeed, maxKeyframes: REFRAME.maxKeyframes, zoom: 1, ...Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) };
    for (const [k, [lo, hi]] of Object.entries(SAMPLE_LIMITS)) if (typeof opt[k] !== 'number' || !Number.isFinite(opt[k]) || opt[k] < lo || opt[k] > hi) throw new Error(`${k} must be a number from ${lo} to ${hi}`);
    if (!Number.isInteger(opt.maxKeyframes)) throw new Error('maxKeyframes must be a whole number');
    if (opt.focus !== undefined) checkFocus(opt.focus);
    const [W, H] = CANVAS_PRESETS[ratio], oldW = cc.width, oldH = cc.height;
    const fps = typeof c.fps === 'number' && c.fps > 0 ? c.fps : 30;
    const want = opt.segmentIds ? new Set(opt.segmentIds) : null;
    const warnings = [], skipped = [], refused = [], clips = [];
    c.tracks.forEach((tr, ti) => {
      if (tr.type !== 'video') return;
      for (const s of tr.segments || []) {
        if (want && !want.has(s.id)) continue;
        want?.delete(s.id);
        const [kind, mat] = findMat(c, s.material_id), ref = `clip ${s.id}`;
        if (kind === 'drafts') { refused.push(`${ref} is a compound clip (reframe the clips inside it separately, or leave it out with segmentIds)`); continue; }
        if (kind !== 'videos' || !isPlain(mat)) { refused.push(`${ref}: its media is not in this timeline's media list`); continue; }
        if (s.reverse === true) { refused.push(`${ref} plays backwards`); continue; }
        if (this._speedCurveOf(s)) { refused.push(`${ref} has a speed curve (its source time cannot be mapped to the timeline exactly)`); continue; }
        if (!(mat.width > 0) || !(mat.height > 0)) { refused.push(`${ref}: its media has no width and height`); continue; }
        const still = mat.type === 'photo', r = typeof mat.path === 'string' && mat.path ? resolveStored(mat.path, this.dir) : null;
        if (!r?.abs || !fs.existsSync(r.abs)) { refused.push(`${ref}: its media file is missing or from another computer (relink it first)`); continue; }
        const t = s.target_timerange, sr = s.source_timerange;
        if (!t || !(t.duration > 0) || !Number.isFinite(t.start)) { refused.push(`${ref} has no usable timeline range`); continue; }
        const sp = (s.extra_material_refs || []).map(id => (c.materials?.speeds || []).find(m => m && m.id === id)).find(Boolean);
        const speed = typeof s.speed === 'number' && s.speed > 0 ? s.speed : (sp && sp.speed > 0 ? sp.speed : 1);
        const srcStart = sr && Number.isFinite(sr.start) ? sr.start : 0, srcDur = sr && sr.duration > 0 ? sr.duration : Math.round(t.duration * speed);
        const sk = why => { skipped.push({ segmentId: s.id, reason: why }); };
        const cl = isPlain(s.clip) ? s.clip : { scale: { x: 1, y: 1 }, rotation: 0, flip: {} };
        const sc = isPlain(cl.scale) ? cl.scale : { x: 1, y: 1 };
        if (Math.abs(sc.x - sc.y) > 1e-9 || (isPlain(s.uniform_scale) && s.uniform_scale.on === false)) { sk('separate X and Y scale (a stretched clip); not changed'); continue; }
        const rot = typeof cl.rotation === 'number' ? cl.rotation : 0, q = ((rot % 360) + 360) % 360, turn = Math.round(q / 90) % 4;
        if (Math.abs(q - Math.round(q / 90) * 90) > 0.01) { sk(`it is turned ${rot} degrees; only 0, 90, 180 and 270 are handled; not changed`); continue; }
        const kfs = objs(s.common_keyframes).filter(g => /^KFType(Scale|Position)/.test(g.property_type) && objs(g.keyframe_list).length);
        if (kfs.length && !opt.replaceKeyframes) { sk('it has scale or position keyframes (replaceKeyframes: true replaces them); not changed'); continue; }
        if (objs(s.common_keyframes).some(g => g.property_type === 'KFTypeRotation' && objs(g.keyframe_list).length)) { sk('it has rotation keyframes; not changed'); continue; }
        const e = isPlain(mat.crop) && ['upper_left_x', 'upper_left_y', 'upper_right_x', 'lower_left_y'].every(k => Number.isFinite(mat.crop[k]))
          ? { l: mat.crop.upper_left_x, t: mat.crop.upper_left_y, r: 1 - mat.crop.upper_right_x, b: 1 - mat.crop.lower_left_y } : { l: 0, t: 0, r: 0, b: 0 };
        if (!(e.l >= 0 && e.t >= 0 && e.r >= 0 && e.b >= 0 && e.l + e.r < 1 && e.t + e.b < 1)) { sk('its crop is not usable; not changed'); continue; }
        const vw = mat.width * (1 - e.l - e.r), vh = mat.height * (1 - e.t - e.b);
        const geo = (w, h) => { const k0 = Math.min(w / vw, h / vh), bw = k0 * vw, bh = k0 * vh, sw = turn % 2 ? bh : bw, sh = turn % 2 ? bw : bh; return { sw, sh, s0: Math.max(w / sw, h / sh) }; };
        const was = geo(oldW, oldH), now = geo(W, H);
        // a clip zoomed in beyond filling the old canvas keeps that extra zoom
        const extra = sc.x > was.s0 * 1.02 ? sc.x / was.s0 : 1, zoom = opt.zoom * extra, scale = now.s0 * zoom;
        const dw = now.sw * scale, dh = now.sh * scale, halfX = W / (2 * dw), halfY = H / (2 * dh);
        clips.push({ s, ti, mat, file: r.abs, still, speed, srcStart, srcDur, startUs: t.start, durUs: t.duration, crop: e, flipH: cl.flip?.horizontal === true, flipV: cl.flip?.vertical === true, turn, scale, zoom, dw, dh, halfX, halfY, hadKeyframes: kfs.length > 0 });
      }
    });
    if (want?.size) throw new Error(`segmentIds not on a video track: ${[...want].join(', ')}`);
    if (refused.length) throw new Error(`refused, nothing changed: ${refused.join('; ')}`);
    if (!clips.length) throw new Error(skipped.length ? `nothing to reframe: ${skipped.map(k => `${k.segmentId}: ${k.reason}`).join('; ')}` : 'no video or image clips to reframe on a video track');
    const out = [], toDisplay = (k, u, v) => {
      let a = clamp01((u - k.crop.l) / (1 - k.crop.l - k.crop.r)), b = clamp01((v - k.crop.t) / (1 - k.crop.t - k.crop.b));
      if (k.flipH) a = 1 - a;
      if (k.flipV) b = 1 - b;
      for (let i = 0; i < k.turn; i++) [a, b] = [1 - b, a];   // a quarter turn clockwise
      return [a, b];
    };
    const tolT = REFRAME.tol * 2;   // position units are half a canvas
    for (const k of clips) {
      const dur = k.durUs / US, step = k.still ? 1 : stepFor(opt.sampleSec, dur);
      let times = k.still ? [0] : Array.from({ length: Math.floor(dur / step + 1e-9) + 1 }, (_, i) => i * step), samples, mode;
      if (opt.focus !== undefined) { samples = focusAt(opt.focus, times); mode = 'focus'; }
      else {
        const frames = framesOf(k.file, { startUs: k.srcStart, durUs: k.srcDur, speed: k.speed, step, still: k.still });
        times = times.slice(0, frames.length); samples = frames.slice(0, times.length).map(f => subjectOf(f, k.crop));
        mode = 'detected';
      }
      const disp = samples.map(sm => toDisplay(k, sm.u, sm.v)), ok = samples.map(sm => sm.conf >= 0.25);
      const ax = (i, half) => followAxis(disp.map(d => d[i]), ok, { dt: step, half, dead: opt.deadZone * 2 * half, smoothSec: opt.smoothSec, maxSpeed: opt.maxSpeed * 2 * half });
      const fx = ax(0, k.halfX), fy = ax(1, k.halfY);
      const posX = fx.cam.map(v => k.halfX >= 0.5 - 1e-9 ? 0 : (1 - 2 * v) / (2 * k.halfX)), posY = fy.cam.map(v => k.halfY >= 0.5 - 1e-9 ? 0 : -(1 - 2 * v) / (2 * k.halfY));
      const kf = {}, stat = {};
      for (const [name, series] of [['positionX', posX], ['positionY', posY]]) {
        let pts = series.map((v, i) => ({ t: Math.round(times[i] * US), v }));
        if (!k.still && pts.at(-1).t < k.durUs) pts.push({ t: k.durUs, v: pts.at(-1).v });
        const lo = Math.min(...series), hi = Math.max(...series);
        if (k.still || hi - lo <= tolT) { stat[name] = +((lo + hi) / 2).toFixed(5); continue; }
        pts = thinTo(pts, tolT, opt.maxKeyframes);
        kf[name] = pts.map(p => ({ us: p.t, v: +p.v.toFixed(5) }));
        stat[name] = kf[name][0].v;
      }
      const all = Object.values(kf).flat(), speedOf = a => { let m = 0; for (let i = 1; i < a.length; i++) m = Math.max(m, Math.abs(a[i].v - a[i - 1].v) / ((a[i].us - a[i - 1].us) / US)); return m; };
      const held = Math.max(fx.held, fy.held);
      out.push({ segmentId: k.s.id, trackIndex: k.ti, kind: k.still ? 'image' : 'video', startSec: +(k.startUs / US).toFixed(3), durSec: +dur.toFixed(3), scale: +k.scale.toFixed(5), ...(k.zoom !== 1 && { zoom: +k.zoom.toFixed(4) }),
        position: { x: stat.positionX, y: stat.positionY }, follow: k.halfX >= 0.5 - 1e-9 && k.halfY >= 0.5 - 1e-9 ? 'none (the picture has no spare room at this ratio)' : mode,
        samples: samples.length, sampleEverySec: +step.toFixed(3), heldSamples: held,
        keyframes: { positionX: kf.positionX?.length || 0, positionY: kf.positionY?.length || 0 },
        ...(all.length && { fastestMoveCanvasHalvesPerSec: +Math.max(speedOf(kf.positionX || []), speedOf(kf.positionY || [])).toFixed(3) }),
        ...(k.scale > 5 && { note: `scale ${k.scale.toFixed(2)} is above 5, which CapCut's own slider may not allow (unverified)` }),
        _kf: kf, _static: stat, _replace: k.hadKeyframes });
      if (mode === 'detected' && samples.length) {
        if (held / samples.length > 0.25) warnings.push(`clip ${k.s.id}: no clear subject in ${Math.round(100 * held / samples.length)}% of the pictures, so the camera holds there; give focus to place it by hand`);
        const cuts = []; let prev = -1;
        samples.forEach((sm, i) => { if (sm.conf < 0.25) return; if (prev >= 0 && (Math.abs(sm.u - samples[prev].u) > 0.4 || Math.abs(sm.v - samples[prev].v) > 0.4)) cuts.push(+times[i].toFixed(2)); prev = i; });
        if (cuts.length) warnings.push(`clip ${k.s.id}: the subject jumps a long way between two pictures (a cut or a different object) at ${cuts.slice(0, 5).join(', ')} s; the camera pans across at the speed limit. Split the clip at cuts (capcut_split_scenes) or give focus`);
        const rivals = samples.filter(sm => sm.rival).length;
        if (rivals / samples.length > 0.3) warnings.push(`clip ${k.s.id}: in ${Math.round(100 * rivals / samples.length)}% of the pictures a second separate object stands out nearly as much (a logo, a second person), so the camera may follow the wrong one; give focus to pick the subject`);
      }
    }
    warnings.push('the subject is found by a simple contrast heuristic (no detection model), not by recognising people or faces; pictures are sampled every sampleEverySec seconds, and the camera holds from the last sample to the end of the clip', 'position units (half a canvas, y up), the turn direction and the order of flip and turn are UNVERIFIED in CapCut', 'text, stickers, effects and other overlays are not moved or resized: they keep their place as a fraction of the new canvas');
    if (Array.isArray(c.materials?.drafts) && c.materials.drafts.length) warnings.push('compound clips elsewhere on the timeline keep their own canvas');
    if (this.tl.main === false) warnings.push('this is not the main timeline');
    return { ratio, width: W, height: H, was: { ratio: cc.ratio, width: oldW, height: oldH }, fps, clips: out, ...(skipped.length && { skipped }), warnings };
  }
  // Write a plan made by reframePlan (on a project with the same clips): the canvas, then per clip the fill scale, the position and the keyframes.
  // Position keyframes replace the clip's old ones of that property; the clip's own position is the first keyframe (or the fixed value).
  reframeApply(plan) {
    for (const k of plan.clips) this._find(k.segmentId);
    this.setCanvas({ ratio: plan.ratio });
    for (const k of plan.clips) {
      const { s } = this._find(k.segmentId);
      if (k._replace) { this.clearKeyframes(k.segmentId, 'scale'); this.clearKeyframes(k.segmentId, 'positionX'); this.clearKeyframes(k.segmentId, 'positionY'); }
      s.clip = isPlain(s.clip) ? s.clip : { alpha: 1, flip: { horizontal: false, vertical: false }, rotation: 0, scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 } };
      s.clip.scale = { x: k.scale, y: k.scale };
      s.clip.transform = { ...(isPlain(s.clip.transform) ? s.clip.transform : {}), x: k.position.x, y: k.position.y };
      for (const [name, pts] of Object.entries(k._kf)) this.setKeyframes(k.segmentId, name, pts.map(p => ({ timeUs: p.us, value: p.v })));
    }
    return { ratio: plan.ratio, width: plan.width, height: plan.height, clips: plan.clips.length };
  }

  // ---------- object tracking (CC-126) ----------
  // Follow a box on a video clip and answer where it is on the CANVAS over time (trackData, see track.js). Reads the project and the
  // media file; changes nothing. box: { x, y, width, height } as 0..1 fractions of the picture in the file from the top left (before
  // crop, flip and turn); atSec: a time on the timeline inside the clip, where the box is drawn. Tracks forward to the clip's end and
  // backward to its start; each direction stops when the object is lost.
  // Canvas position: the picture point (u, v) -> display fractions (crop, flip, quarter turns as in reframePlan) -> canvas fraction
  //   cx = 0.5 + (posX * W / 2 + (a - 0.5) * dw) / W,  cy = 0.5 + (-posY * H / 2 + (b - 0.5) * dh) / H
  // with posX, posY the clip's position (keyframes followed) in half-canvas units, y up, and dw, dh the displayed size (contain size x scale).
  trackObject(segId, { box, atSec, sampleFps, minConfidence, dryRun = false } = {}) {
    const c = this.content, cc = c.canvas_config, { tr, s } = this._find(segId), ref = `clip ${segId}`;
    if (!isPlain(cc) || !(cc.width > 0) || !(cc.height > 0)) throw new Error('this timeline has no usable canvas_config; nothing was tracked');
    if (tr.type !== 'video') throw new Error(`${ref} is on a ${tr.type} track; only video clips can be tracked`);
    const fps = sampleFps ?? TRACK.sampleFps, minConf = minConfidence ?? TRACK.minConfidence;
    if (typeof fps !== 'number' || !Number.isFinite(fps) || fps < TRACK.fpsRange[0] || fps > TRACK.fpsRange[1]) throw new Error(`sampleFps must be a number from ${TRACK.fpsRange[0]} to ${TRACK.fpsRange[1]}`);
    if (typeof minConf !== 'number' || !Number.isFinite(minConf) || minConf < TRACK.confidenceRange[0] || minConf > TRACK.confidenceRange[1]) throw new Error(`minConfidence must be a number from ${TRACK.confidenceRange[0]} to ${TRACK.confidenceRange[1]}`);
    const [kind, mat] = findMat(c, s.material_id);
    if (kind === 'drafts') throw new Error(`${ref} is a compound clip; track the clips inside it`);
    if (kind !== 'videos' || !isPlain(mat)) throw new Error(`${ref}: its media is not in this timeline's media list`);
    if (mat.type === 'photo') throw new Error(`${ref} is a still image, so nothing in it moves; pick a video clip`);
    if (s.reverse === true) throw new Error(`${ref} plays backwards; tracking a reversed clip is not supported`);
    if (this._speedCurveOf(s)) throw new Error(`${ref} has a speed curve (its source time cannot be mapped to the timeline exactly)`);
    if (!(mat.width > 0) || !(mat.height > 0)) throw new Error(`${ref}: its media has no width and height`);
    const r = typeof mat.path === 'string' && mat.path ? resolveStored(mat.path, this.dir) : null;
    if (!r?.abs || !fs.existsSync(r.abs)) throw new Error(`${ref}: its media file is missing or from another computer (relink it first)`);
    const t = s.target_timerange, sr = s.source_timerange;
    if (!t || !(t.duration > 0) || !Number.isFinite(t.start)) throw new Error(`${ref} has no usable timeline range`);
    const startSec = t.start / US, endSec = (t.start + t.duration) / US;
    if (!isPlain(box) || ['x', 'y', 'width', 'height'].some(k => typeof box[k] !== 'number' || !Number.isFinite(box[k]))) throw new Error('box must be { x, y, width, height }, numbers: fractions 0 to 1 of the picture, from the top left');
    if (!(box.width > 0 && box.height > 0)) throw new Error('box width and height must be above 0');
    if (box.x < 0 || box.y < 0 || box.x + box.width > 1 + 1e-9 || box.y + box.height > 1 + 1e-9) throw new Error('the box must lie inside the picture (x, y, x + width and y + height within 0 to 1)');
    if (typeof atSec !== 'number' || !Number.isFinite(atSec)) throw new Error('atSec must be a number (seconds on the timeline)');
    if (atSec < startSec - 1e-9 || atSec >= endSec - 1e-9) throw new Error(`atSec ${atSec} is outside the clip (${+startSec.toFixed(3)} to ${+endSec.toFixed(3)} s on the timeline)`);
    const speed = (() => { const sp = (s.extra_material_refs || []).map(id => (c.materials?.speeds || []).find(m => m && m.id === id)).find(Boolean); return typeof s.speed === 'number' && s.speed > 0 ? s.speed : (sp && sp.speed > 0 ? sp.speed : 1); })();
    const srcStart = sr && Number.isFinite(sr.start) ? sr.start : 0, durSec = t.duration / US;
    const cl = isPlain(s.clip) ? s.clip : { scale: { x: 1, y: 1 }, rotation: 0, flip: {}, transform: { x: 0, y: 0 } };
    const sc = isPlain(cl.scale) ? cl.scale : { x: 1, y: 1 };
    if (Math.abs(sc.x - sc.y) > 1e-9 || (isPlain(s.uniform_scale) && s.uniform_scale.on === false)) throw new Error(`${ref} has separate X and Y scale (a stretched clip); not supported`);
    const rot = typeof cl.rotation === 'number' ? cl.rotation : 0, q = ((rot % 360) + 360) % 360, turn = Math.round(q / 90) % 4;
    if (Math.abs(q - Math.round(q / 90) * 90) > 0.01) throw new Error(`${ref} is turned ${rot} degrees; only 0, 90, 180 and 270 are handled`);
    if (objs(s.common_keyframes).some(g => g.property_type === 'KFTypeRotation' && objs(g.keyframe_list).length)) throw new Error(`${ref} has rotation keyframes; not supported`);
    const e = isPlain(mat.crop) && ['upper_left_x', 'upper_left_y', 'upper_right_x', 'lower_left_y'].every(k => Number.isFinite(mat.crop[k]))
      ? { l: mat.crop.upper_left_x, t: mat.crop.upper_left_y, r: 1 - mat.crop.upper_right_x, b: 1 - mat.crop.lower_left_y } : { l: 0, t: 0, r: 0, b: 0 };
    if (!(e.l >= 0 && e.t >= 0 && e.r >= 0 && e.b >= 0 && e.l + e.r < 1 && e.t + e.b < 1)) throw new Error(`${ref}: its crop is not usable`);
    const flipH = cl.flip?.horizontal === true, flipV = cl.flip?.vertical === true;
    const W = cc.width, H = cc.height, vw = mat.width * (1 - e.l - e.r), vh = mat.height * (1 - e.t - e.b);
    const k0 = Math.min(W / vw, H / vh), bw = k0 * vw, bh = k0 * vh, sw = turn % 2 ? bh : bw, sh = turn % 2 ? bw : bh;
    const step = Math.max(1 / fps, durSec / (TRACK.maxSamples - 1)), rel0 = atSec - startSec;
    const i0 = Math.floor(rel0 / step + 1e-9), frac = rel0 - i0 * step, count = Math.floor((durSec - frac) / step - 1e-9) + 1;
    const { W: fw, H: fh } = frameSizeFor(box.width, box.height, mat.width / mat.height);
    const plan = { segmentId: segId, atSec, clipStartSec: +startSec.toFixed(3), clipEndSec: +endSec.toFixed(3), stepSec: +step.toFixed(4), pictures: Math.min(count, TRACK.maxSamples + 2), pictureSize: `${fw}x${fh}`, boxPixels: `${Math.round(box.width * fw)}x${Math.round(box.height * fh)}`, minConfidence: minConf, canvas: { width: W, height: H } };
    if (dryRun) return { dryRun: true, ...plan, note: 'nothing was read or tracked' };
    const frames = trackFrames(r.abs, { startUs: srcStart + Math.round(frac * US * speed), durUs: Math.max(1, Math.round(t.duration * speed) - Math.round(frac * US * speed)), speed, step, W: fw, H: fh });
    if (i0 >= frames.length) throw new Error('the picture of the chosen time could not be read');
    const px = { x: box.x * fw, y: box.y * fh, w: box.width * fw, h: box.height * fh };
    const evalKf = (type, relUs, fallback) => {
      const g = objs(s.common_keyframes).find(k => k.property_type === type), pts = g ? objs(g.keyframe_list).filter(goodPt).sort((a, b) => a.time_offset - b.time_offset) : [];
      const v = pts.length ? kfValueAt(pts, relUs) : null;
      return v && Number.isFinite(v.values[0]) ? v.values[0] : fallback;
    };
    const toCanvas = (u, v, relUs) => {
      let a = clamp01((u - e.l) / (1 - e.l - e.r)), b = clamp01((v - e.t) / (1 - e.t - e.b));   // a point outside the crop is pinned to its edge
      if (flipH) a = 1 - a;
      if (flipV) b = 1 - b;
      for (let i = 0; i < turn; i++) [a, b] = [1 - b, a];
      const scale = evalKf('KFTypeScaleX', relUs, sc.x), posX = evalKf('KFTypePositionX', relUs, cl.transform?.x ?? 0), posY = evalKf('KFTypePositionY', relUs, cl.transform?.y ?? 0);
      return { x: 0.5 + (posX * W / 2 + (a - 0.5) * sw * scale) / W, y: 0.5 + (-posY * H / 2 + (b - 0.5) * sh * scale) / H };
    };
    const fwd = trackBox(frames, fw, fh, i0, px, { dir: 1, minConfidence: minConf }), back = i0 > 0 ? trackBox(frames, fw, fh, i0, px, { dir: -1, minConfidence: minConf }) : { samples: [], lostAt: null };
    const timeOf = i => startSec + frac + i * step;
    const all = [...back.samples.filter(p => p.i !== i0).reverse(), ...fwd.samples].map(p => {
      const tl = timeOf(p.i), cv = toCanvas(p.cx / fw, p.cy / fh, Math.round((tl - startSec) * US));
      return { timeSec: +tl.toFixed(4), x: +cv.x.toFixed(5), y: +cv.y.toFixed(5), confidence: +p.conf.toFixed(3) };
    }).filter(p => p.timeSec < endSec - 1e-9);
    const lostAtSec = fwd.lostAt != null ? +timeOf(fwd.lostAt).toFixed(3) : null, lostBeforeSec = back.lostAt != null ? +timeOf(back.lostAt).toFixed(3) : null;
    const held = all.filter(p => p.confidence < minConf).length;
    const warnings = ['the object is followed by its look (template matching on small grey pictures), not recognised; a turn, a big change of size, blur, a cut or a look-alike nearby can lose it or pull it away'];
    if (lostAtSec != null) warnings.push(`tracking was LOST at ${lostAtSec} s (${fwd.reason}); samples after that are not given`);
    if (lostBeforeSec != null) warnings.push(`tracking was LOST going backward at ${lostBeforeSec} s; earlier samples are not given`);
    if (held) warnings.push(`${held} sample(s) had a low confidence and hold the previous position`);
    if (step > 1 / fps + 1e-9) warnings.push(`the clip is long, so the pictures are ${+step.toFixed(3)} s apart instead of ${+(1 / fps).toFixed(3)} s`);
    if (this.tl.main === false) warnings.push('this is not the main timeline');
    warnings.push('UNVERIFIED in CapCut: the position unit (half a canvas, y up) and the direction of a turn are taken from reframe; check that an overlay follows the object');
    return { ...plan, trackData: { kind: TRACK_KIND, version: 1, sourceSegmentId: segId, canvas: { width: W, height: H }, atSec, stepSec: +step.toFixed(4), minConfidence: minConf, lostAtSec, lostBeforeSec, samples: all },
      trackedFromSec: all[0]?.timeSec ?? atSec, trackedToSec: all.at(-1)?.timeSec ?? atSec, lostAtSec, lostBeforeSec, samples: all.length, warnings };
  }
  // Make a text, image, sticker or shape clip follow a track from capcut_track_object's trackData with position keyframes (replacing its old position
  // keyframes). offset: { x, y } canvas fractions added to the tracked point (from the object's centre to where the overlay's centre goes).
  // onLost 'hold' (default): after the last tracked sample the overlay stays where the object was last seen, to its end;
  // 'stop': the overlay is shortened to end when tracking was lost (only a loss going forward). One undo step when called through edit().
  followTrack(targetId, trackData, { offset, onLost = 'hold', maxKeyframes = TRACK.maxKeyframes, dryRun = false } = {}) {
    checkTrackData(trackData);
    const c = this.content, cc = c.canvas_config, { tr, s } = this._find(targetId), ref = `clip ${targetId}`;
    if (!isPlain(cc) || !(cc.width > 0) || !(cc.height > 0)) throw new Error('this timeline has no usable canvas_config; nothing was changed');
    if (trackData.canvas.width !== cc.width || trackData.canvas.height !== cc.height) throw new Error(`the track was measured on a ${trackData.canvas.width}x${trackData.canvas.height} canvas but this timeline is ${cc.width}x${cc.height}; track again on the current canvas`);
    if (trackData.sourceSegmentId === targetId) throw new Error('an overlay cannot follow itself: pick another clip as the target');
    if (!['hold', 'stop'].includes(onLost)) throw new Error('onLost must be "hold" or "stop"');
    if (!Number.isInteger(maxKeyframes) || maxKeyframes < 2 || maxKeyframes > TRACK.maxKeyframes) throw new Error(`maxKeyframes must be a whole number from 2 to ${TRACK.maxKeyframes}`);
    const off = offset === undefined ? { x: 0, y: 0 } : offset;
    if (!isPlain(off) || [off.x ?? 0, off.y ?? 0].some(v => typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 2)) throw new Error('offset must be { x, y } numbers from -2 to 2 (fractions of the canvas)');
    const dx = off.x ?? 0, dy = off.y ?? 0;
    if (!['video', 'sticker', 'text'].includes(tr.type)) throw new Error(`${ref} is on a ${tr.type} track; only text, image, video, sticker and shape clips can follow a track`);
    if (tr.type === 'sticker' && !this._stickerKind(s)) throw new Error(`${ref} is not a sticker or shape`);
    if (!isPlain(s.clip)) throw new Error(`${ref} has no transform to animate`);
    const ts = s.target_timerange.start, td = s.target_timerange.duration, samples = trackData.samples;
    let endUs = td, trimmed = null;
    const lost = trackData.lostAtSec;
    if (onLost === 'stop' && lost != null) {
      const cut = Math.round(lost * US) - ts;
      if (cut <= 0) throw new Error(`tracking was lost at ${lost} s, before ${ref} starts; there is nothing for it to follow`);
      if (cut < td) { endUs = cut; trimmed = +(cut / US).toFixed(3); }
    }
    const inside = samples.filter(p => { const u = Math.round(p.timeSec * US) - ts; return u >= 0 && u <= endUs; });
    const firstT = Math.round(samples[0].timeSec * US), lastT = Math.round(samples.at(-1).timeSec * US);
    if (lastT < ts || firstT > ts + endUs) throw new Error(`the tracked stretch (${samples[0].timeSec} to ${samples.at(-1).timeSec} s) does not overlap ${ref} (${+(ts / US).toFixed(3)} to ${+((ts + td) / US).toFixed(3)} s)`);
    // path on the clip's own time; before the first and after the last sample the clip holds the end position
    const valueAt = us => {   // us on the timeline; straight line between samples, held outside
      const abs = us / US; if (abs <= samples[0].timeSec) return samples[0]; if (abs >= samples.at(-1).timeSec) return samples.at(-1);
      const j = samples.findIndex(p => p.timeSec >= abs), a = samples[j - 1], b = samples[j], k = (abs - a.timeSec) / (b.timeSec - a.timeSec);
      return { x: a.x + k * (b.x - a.x), y: a.y + k * (b.y - a.y) };
    };
    const times = new Set([0, endUs, ...inside.map(p => Math.round(p.timeSec * US) - ts)]);
    const ordered = [...times].filter(u => u >= 0 && u <= endUs).sort((p, q) => p - q);
    const series = { positionX: [], positionY: [] };
    for (const u of ordered) { const p = valueAt(ts + u); series.positionX.push({ t: u, v: +((p.x + dx - 0.5) * 2).toFixed(5) }); series.positionY.push({ t: u, v: +(-(p.y + dy - 0.5) * 2).toFixed(5) }); }
    for (const [name, pts] of Object.entries(series)) if (pts.some(p => Math.abs(p.v) > 10)) throw new Error(`the followed position goes beyond ${name} +-10 (half canvases); the offset or the track is out of range`);
    const tolOf = { positionX: TRACK.tolPx / (cc.width / 2), positionY: TRACK.tolPx / (cc.height / 2) }, kf = {}, fixed = {}; let moves = false;   // about tolPx canvas pixels on each axis
    for (const [name, pts] of Object.entries(series)) {
      const tolT = tolOf[name];
      const lo = Math.min(...pts.map(p => p.v)), hi = Math.max(...pts.map(p => p.v));
      if (hi - lo <= tolT) { fixed[name] = +((lo + hi) / 2).toFixed(5); continue; }
      moves = true; kf[name] = thinTo(pts, tolT, maxKeyframes).map(p => ({ us: p.t, v: p.v }));
      fixed[name] = kf[name][0].v;
    }
    const counts = { positionX: kf.positionX?.length || 0, positionY: kf.positionY?.length || 0 };
    const sourceNote = `${samples.length} tracked sample(s) from ${samples[0].timeSec} s to ${samples.at(-1).timeSec} s`;
    const warnings = [sourceNote];
    if (ts < firstT) warnings.push(`the overlay starts before the track begins (${samples[0].timeSec} s): it waits at the first position`);
    if (ts + endUs > lastT) warnings.push(lost != null && onLost === 'hold' ? `tracking was lost at ${lost} s: the overlay stays where the object was last seen until its end` : `the track ends at ${samples.at(-1).timeSec} s: the overlay stays at the last position until its end`);
    if (trackData.lostBeforeSec != null) warnings.push(`tracking was also lost going backward at ${trackData.lostBeforeSec} s: before that the overlay waits at the first position`);
    if (tr.type === 'text') warnings.push('UNVERIFIED in CapCut: keyframes on a text clip have no real example');
    if (!moves) warnings.push('the tracked point hardly moves, so the overlay got a fixed position and no keyframes');
    const out = { targetSegmentId: targetId, trackIndex: this.content.tracks.indexOf(tr), keyframes: counts, position: { x: fixed.positionX, y: fixed.positionY }, onLost, ...(lost != null && { lostAtSec: lost }), ...(trimmed != null && { shortenedToSec: trimmed }), warnings };
    if (dryRun) return { dryRun: true, ...out, path: { positionX: (kf.positionX || []).map(p => [+(p.us / US).toFixed(3), p.v]), positionY: (kf.positionY || []).map(p => [+(p.us / US).toFixed(3), p.v]) }, note: 'nothing was changed' };
    if (trimmed != null) this.trimSegment(targetId, { durUs: endUs });
    s.clip.transform = { ...(isPlain(s.clip.transform) ? s.clip.transform : {}), x: fixed.positionX, y: fixed.positionY };
    for (const name of ['positionX', 'positionY']) {
      if (kf[name]) this.setKeyframes(targetId, name, kf[name].map(p => ({ timeUs: p.us, value: p.v })), { allowText: true });
      else this.clearKeyframes(targetId, name);
    }
    return out;
  }

  // ---------- project cover ----------
  // What real projects show (13 projects, read-only): the cover is draft_cover.jpg in the project folder, and a project with a
  // Timelines folder has a byte-identical copy in Timelines/<main timeline id>/ (only the main timeline has one). It is a
  // baseline JPEG (yuvj420p, JFIF 1.01, 72x72 dpi, libjpeg quality about 75) whose size is the canvas width x height of the
  // main timeline (1080x1920 in all 13). draft_meta_info.json says "draft_cover": "draft_cover.jpg". In every sample the
  // timeline holds no custom cover (cover null, retouch_cover null, static_cover_image_path "", cover_extra_info at its
  // defaults), and the cover file's time equals draft_info.json's: CapCut seems to redraw it (frame at 0) whenever it saves.
  // Written here: those jpg files only. The cover fields in the JSON are NOT touched, because no sample shows what a custom
  // cover looks like there. So CapCut may replace this cover the next time it saves the project (unverified).
  // The cover is staged in the session (this.cover) and written by save(); undo and discard drop it; nothing is written before.
  // A frame comes only from the project's own media (a clip's material), never from a path given by the caller; a `file` is
  // an image the caller names. Not rendered: effects, filters, text, stickers and transforms of the clip, only the source frame.
  setCover({ file, atSec, segmentId, fit = 'fill', dryRun = false } = {}) {
    const given = [file !== undefined, atSec !== undefined || segmentId !== undefined];
    if (given[0] && given[1]) throw new Error('give either file, or atSec and/or segmentId, not both');
    if (!given[0] && !given[1]) throw new Error('nothing to set: give file (an image), or atSec (a time on the timeline) and/or segmentId (a clip)');
    if (!COVER_FITS.includes(fit)) throw new Error(`fit must be one of ${COVER_FITS.map(f => JSON.stringify(f)).join(', ')}`);
    if (atSec !== undefined && !(Number.isFinite(atSec) && atSec >= 0)) throw new Error('atSec must be 0 or more');
    if (segmentId !== undefined && typeof segmentId !== 'string') throw new Error('segmentId must be a string');
    if (this.meta && typeof this.meta.draft_cover === 'string' && this.meta.draft_cover !== '' && this.meta.draft_cover !== COVER_NAME) throw new Error(`draft_meta_info.json names the cover "${this.meta.draft_cover}", not ${COVER_NAME}; this tool only knows ${COVER_NAME}. Nothing was changed`);
    const cv = this.coverTargets();
    let source, input, seekUs = 0, warnings = [];
    if (file !== undefined) {
      const info = checkCoverImage(file);
      input = `file:${file}`; source = { kind: 'file', width: info.width, height: info.height };
    } else {
      const picked = pickClip(this.content, { atUs: atSec === undefined ? undefined : Math.round(atSec * US), segmentId });
      const f = frameSource(this.content, picked, this.dir);
      const info = inspectMedia(f.file);
      if (info.kind !== f.kind) throw new Error(`the media file of clip ${picked.clip.id} is ${info.kind === 'audio' ? 'sound only' : 'a ' + info.kind}, not ${f.kind === 'video' ? 'a video' : 'an image'}; nothing was changed`);
      if (f.kind === 'video' && info.durationUs && f.sourceUs > info.durationUs) throw new Error(`the time maps to ${sec3(f.sourceUs)} s of the file, which is only ${sec3(info.durationUs)} s long; nothing was changed`);
      input = `file:${f.file}`; seekUs = f.kind === 'video' ? f.sourceUs : 0;
      source = { kind: f.kind, segmentId: picked.clip.id, trackIndex: picked.trackIndex, timelineSec: sec3(picked.atUs), sourceSec: f.kind === 'video' ? sec3(f.sourceUs) : null, speed: f.speed };
      if (f.kind === 'video' && info.durationUs && f.sourceUs === info.durationUs) warnings.push('the time is at the very end of the file; the last frame may not decode');
    }
    const out = { size: { width: cv.width, height: cv.height }, fit, source, writes: cv.paths.map(p => path.relative(this.dir, p).split(path.sep).join('/')), ...(dryRun && { dryRun: true }) };
    warnings.push('CapCut has not been seen keeping a custom cover: it may redraw the cover (frame at 0) the next time it saves the project', 'only the source picture is used: effects, filters, text, stickers and transforms of the clip are not drawn');
    if (this.tl.main === false) warnings.push('this is not the main timeline; the cover belongs to the project and is written with this timeline\'s save');
    if (dryRun) return { ...out, warnings };
    const bytes = makeJpeg(input.slice(5), { w: cv.width, h: cv.height, fit, seekUs });
    this.cover = { bytes, source, base: cv.base };
    return { ...out, bytes: bytes.length, staged: true, warnings, next: 'call capcut_save to write the cover; capcut_undo or capcut_discard drops it' };
  }
  // where the cover goes and what is on disk now (to spot a change between staging and saving)
  coverTargets() {
    let mainFile = this.cPath, mainId = this.content.id;
    if (!this.tl.main) {
      const idx = readIndex(this.dir);
      mainId = idx?.mainId;
      mainFile = contentFile(this.dir);
      if (!mainFile) throw new Error('the project has no timeline file; nothing was changed');
    }
    let cc; try { cc = JSON.parse(fs.readFileSync(mainFile, 'utf8')).canvas_config; } catch { cc = null; }
    if (!isPlain(cc) || !Number.isInteger(cc.width) || !Number.isInteger(cc.height) || cc.width < 2 || cc.height < 2 || cc.width > 16384 || cc.height > 16384) throw new Error('the main timeline has no usable canvas size, so the cover size is unknown; nothing was changed');
    const paths = [path.join(this.dir, COVER_NAME)];
    const own = mainId && safeId(mainId) ? path.join(this.dir, 'Timelines', mainId, COVER_NAME) : null;
    if (own && fs.existsSync(own)) paths.push(own);
    return { width: cc.width, height: cc.height, paths, base: paths.map(p => ({ p, h: fileHash(p) })) };
  }

  // ---------- save ----------
  save({ force = false } = {}) {
    // force only overrides a stale .locked file, never a running CapCut
    if (capcutRunning()) throw new Error('CapCut is running. Quit it before saving.');
    if (!force && fs.existsSync(path.join(this.dir, '.locked'))) throw new Error('draft has a .locked file. CapCut is not running, so it is probably stale; pass force:true to save anyway.');
    if (fs.readFileSync(this.cPath, 'utf8') !== this.raw) throw new Error('draft changed on disk since it was loaded; discard and redo the edits.');
    const v = this.validate();
    // a staged cover: the cover files must still be what they were when it was staged
    if (this.cover) {
      const now = this.coverTargets();
      const same = now.paths.length === this.cover.base.length && this.cover.base.every((b, i) => b.p === now.paths[i] && b.h === now.base[i].h);
      if (!same) throw new Error('the cover file changed on disk since the cover was set (CapCut or another program wrote it); discard and set the cover again.');
    }
    const swapping = this.tl.main && this.metaSwaps.length > 0 && this.meta;
    if (swapping && fs.readFileSync(this.metaPath, 'utf8') !== this.metaRaw) throw new Error('draft_meta_info.json changed on disk since it was loaded; discard and redo the edits.');
    // the main timeline is mirrored at project level; any other timeline owns only its own folder
    const targets = [this.cPath, ...(this.tl.main ? mirrorFiles(this.dir, this.cPath, this.content.id) : ownMirror(this.cPath, fs.readFileSync(this.cPath)))];
    // backups of other timelines are named after the timeline and kept next to the project file, so none can collide
    const backup = newBackupPath(this.dir, this.cPath, this.tl);
    fs.copyFileSync(this.cPath, backup);
    // the media list in draft_meta_info.json is backed up with the same time stamp as the timeline backup; restore_backup puts it back
    if (swapping) fs.copyFileSync(this.metaPath, metaBackupFor(backup));
    // Cover first: it does not depend on the timeline, so a failure here leaves the timeline files exactly as they were.
    // The old files are backed up (draft_cover.jpg.<time>.mcpbak, not listed by list_backups) before anything is written.
    const coverBackups = [];
    let coverFiles = 0;
    if (this.cover) {
      for (const p of this.cover.base.map(b => b.p)) { let st; try { st = fs.lstatSync(p); } catch { continue; } if (st.isFile()) { const b = newCoverBackup(p); fs.copyFileSync(p, b); coverBackups.push(path.relative(this.dir, b).split(path.sep).join('/')); } }
      const done = [];
      for (const b of this.cover.base) {
        try { writeAtomic(b.p, this.cover.bytes); } catch (e) {
          try { fs.rmSync(b.p + '.mcptmp', { force: true }); } catch {}
          throw new Error(`the cover could only be partly written (${e.code || e.message}): ${done.length ? `${done.join(', ')} now hold the new cover` : 'no cover file was changed'}; ${path.relative(this.dir, b.p).split(path.sep).join('/')} was not. The timeline was not saved. Old covers are in ${coverBackups.join(', ') || 'no backup (none existed)'}. Fix the file and save again; the staged cover is still held.`);
        }
        done.push(path.relative(this.dir, b.p).split(path.sep).join('/')); b.h = fileHash(b.p); coverFiles++;
      }
      this.cover = null;
    }
    // staged background images that a canvas still names are copied into the project before the timeline is written
    const imageFiles = this.stagedImagesInUse();
    for (const f of imageFiles) { fs.mkdirSync(path.dirname(f.dest), { recursive: true }); writeAtomic(f.dest, f.bytes); }
    this.staged = [];
    const out = JSON.stringify(this.content);
    for (const f of targets) writeAtomic(f, out);
    this.raw = out;
    const metaPaths = swapping ? applyMetaSwaps(this.meta, this.metaSwaps) : 0;
    if (this.meta && this.tl.main) { this.meta.tm_duration = this.content.duration; writeAtomic(this.metaPath, JSON.stringify(this.meta)); }
    return { saved: this.name, ...(this.tl.explicit && { timeline: this.tl.id ?? this.content.id }), backup, filesWritten: targets.length, ...(coverFiles && { coverFilesWritten: coverFiles, coverBackups }), ...(imageFiles.length && { filesCopied: imageFiles.map(f => path.relative(this.dir, f.dest).split(path.sep).join('/')) }), ...(swapping && { mediaListPathsUpdated: metaPaths }), durationSec: +(this.content.duration / US).toFixed(3), validation: v };
  }
}

// ---- backups ----
// Lists the .mcpbak files that saves and restores wrote for this project, newest first. Anything else in the folder is ignored.
export function listBackups(name, timeline) {
  const want = typeof timeline === 'string' && timeline.trim() !== '' ? resolveTimeline(name, timeline) : null;
  const dir = path.join(DRAFTS_DIR, checkName(name));
  if (!contentFile(dir)) throw new Error(`draft not found: ${name} (in ${DRAFTS_DIR})`);
  let tls = [], mainId = null;
  try { const idx = readIndex(dir); if (idx) { tls = idx.timelines; mainId = idx.mainId; } } catch {}
  const mainName = (() => { try { return JSON.parse(fs.readFileSync(contentFile(dir), 'utf8')); } catch { return {}; } })();
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    const m = BACKUP_RE.exec(f);
    if (!m) continue;
    const full = path.join(dir, f);
    let st; try { st = fs.lstatSync(full); } catch { continue; }
    if (!st.isFile()) continue;
    const id = m[2] ?? mainId ?? mainName.id ?? null;     // a backup with no timeline id is the main timeline's
    if (want && (want.main ? m[2] != null && m[2] !== want.id : m[2] !== want.id)) continue;
    const t = tls.find(x => x.id === id);
    const e = { backup: f, time: m[3].replace(/T(\d+)-(\d+)-(\d+)-(\d+)Z/, 'T$1:$2:$3.$4Z'), timeline: { id, name: t ? t.name : (m[2] == null ? (mainName.name || null) : null), main: m[2] == null || id === mainId }, sizeBytes: st.size };
    if (st.size <= 5e6) { try { const c = JSON.parse(fs.readFileSync(full, 'utf8')); e.clips = (c.tracks || []).reduce((n, tr) => n + (Array.isArray(tr?.segments) ? tr.segments.length : 0), 0); e.durationSec = sec3(c.duration); } catch { e.readable = false; } }
    out.push(e);
  }
  out.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : a.backup < b.backup ? 1 : -1));
  return { draft: name, ...(want && { timeline: want.id ?? null }), backups: out };
}

// Put a backup back as the timeline: the current state is backed up first, then the backup's own bytes go to every copy
// that save would write. Refuses while CapCut is running (same guard as save). The caller drops the open session.
export function restoreBackup(name, backup, timeline, { force = false } = {}) {
  if (capcutRunning()) throw new Error('CapCut is running. Quit it before restoring.');
  const tl = resolveTimeline(name, timeline), dir = tl.dir;
  if (!force && fs.existsSync(path.join(dir, '.locked'))) throw new Error('draft has a .locked file. CapCut is not running, so it is probably stale; pass force:true to restore anyway.');
  const m = typeof backup === 'string' ? BACKUP_RE.exec(backup) : null;
  if (!m || backup !== path.basename(backup)) throw new Error(`"${backup}" is not a backup name; use a name from capcut_list_backups`);
  const bPath = path.join(dir, backup);
  let st; try { st = fs.lstatSync(bPath); } catch { throw new Error(`no backup "${backup}" in ${name}; use a name from capcut_list_backups`); }
  if (!st.isFile()) throw new Error(`"${backup}" is not a regular file`);
  if (tl.main ? m[2] != null && m[2] !== tl.id : m[2] !== tl.id) throw new Error(`backup "${backup}" belongs to ${m[2] ? `timeline ${m[2]}` : 'the main timeline'}, not ${tl.main ? 'the main timeline' : `timeline ${tl.id}`}; pass the matching timeline`);
  if (path.basename(tl.cPath) !== m[1]) throw new Error(`backup "${backup}" is of ${m[1]}, but this timeline is stored in ${path.basename(tl.cPath)}`);
  const data = fs.readFileSync(bPath);
  let c;
  try { c = JSON.parse(data.toString('utf8')); } catch { throw new Error(`backup "${backup}" is not valid JSON; nothing was changed`); }
  if (!isPlain(c) || !Array.isArray(c.tracks)) throw new Error(`backup "${backup}" is not a timeline (no tracks list); nothing was changed`);
  if (typeof c.id === 'string' && tl.id && c.id !== tl.id) throw new Error(`backup "${backup}" holds timeline ${c.id}, not ${tl.id}; nothing was changed`);
  const cur = fs.readFileSync(tl.cPath);
  let curId = tl.id; if (!curId) { try { curId = JSON.parse(cur.toString('utf8')).id; } catch {} }
  const targets = [tl.cPath, ...(tl.main ? mirrorFiles(dir, tl.cPath, curId) : ownMirror(tl.cPath, cur))];
  const metaPath = path.join(dir, 'draft_meta_info.json');
  const metaNow = tl.main && fs.existsSync(metaPath) ? fs.readFileSync(metaPath, 'utf8') : null;
  const pairedMeta = metaBackupFor(path.join(dir, backup));   // saved with this backup when media paths were relinked
  const usePaired = tl.main && metaNow !== null && fs.existsSync(pairedMeta) && fs.lstatSync(pairedMeta).isFile();
  const meta = metaNow === null ? null : JSON.parse(usePaired ? fs.readFileSync(pairedMeta, 'utf8') : metaNow);
  const backupOfCurrent = newBackupPath(dir, tl.cPath, tl);
  fs.writeFileSync(backupOfCurrent, cur);
  if (usePaired) fs.writeFileSync(metaBackupFor(backupOfCurrent), metaNow);
  for (const f of targets) writeAtomic(f, data);
  if (meta && typeof c.duration === 'number') { meta.tm_duration = c.duration; writeAtomic(metaPath, JSON.stringify(meta)); }
  return { restored: name, backup, ...(tl.explicit && { timeline: tl.id ?? c.id ?? null }), backupOfCurrent: path.basename(backupOfCurrent), filesWritten: targets.length, durationSec: sec3(c.duration) };
}

// clone a whole draft folder to a new name (valid scaffolding), optionally emptied
export function cloneDraft(base, newName, { empty = false } = {}) {
  const src = path.join(DRAFTS_DIR, checkName(base)), dst = path.join(DRAFTS_DIR, checkNewName(newName));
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

export { TEXT_STYLE_KEYS };
// for src/timelines.js (CC-031)
export { contentFile, readIndex, writeAtomic, uid, checkName as checkDraftName };
export const _us = US;
