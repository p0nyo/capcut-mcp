// Missing media: find media files a project points to that no longer exist, look for them in folders the user names,
// and rewrite the stored paths. Works on parsed timeline content; the only disk access is read-only (stat, readdir, ffprobe).
// Real projects keep the media path in `path` of each `materials.videos` / `materials.audios` entry. A compound clip
// keeps a whole nested project in `materials.drafts[].draft`, with its own `materials.videos` / `audios`. Paths are
// absolute (POSIX or Windows style), or `##_draftpath_placeholder_<id>_##/...` (relative to the project folder; used for
// recordings), and some entries have an empty path or `##_material_placeholder_<id>_##` (an empty template slot; not media). Other fields (`media_path`, ...) may repeat the path.
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { SAFE_INPUT, assertPlainFormat } from './ffsafe.js';

const US = 1e6;
export const LENGTH_TOLERANCE_US = 100000;   // a file counts as the same length within 0.1 s
export const SEARCH_LIMITS = { maxDepth: 8, maxEntries: 50000, maxSeconds: 10, maxProbes: 100 };
export const SEARCH_CAPS = { maxDepth: 20, maxEntries: 500000, maxSeconds: 60 };
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'heic', 'heif', 'webp', 'gif', 'bmp', 'tif', 'tiff']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'aif', 'aiff', 'wma']);
const VIDEO_EXT = new Set(['mp4', 'mov', 'm4v', 'mkv', 'avi', 'webm', 'mpg', 'mpeg', 'mts', 'm2ts', 'wmv', 'flv', '3gp']);
const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const extOf = f => path.extname(f).slice(1).toLowerCase();
export const baseOf = p => String(p).split(/[\\/]/).pop();

// ---- reading ----
// call fn for every material that has a media path, in this content and in compound clips (nested projects)
export function eachMedia(content, fn, nested = false, depth = 0) {
  const mats = content && content.materials;
  if (!isPlain(mats)) return;
  for (const key of ['videos', 'audios']) {
    if (!Array.isArray(mats[key])) continue;
    for (const m of mats[key]) {
      if (!isPlain(m) || typeof m.path !== 'string' || m.path === '' || typeof m.id !== 'string' || m.path.startsWith('##_material_placeholder_')) continue;   // an empty slot of a template, not a file
      fn({ material: m, kind: key === 'audios' ? 'audio' : m.type === 'photo' ? 'image' : 'video', nested });
    }
  }
  if (depth < 5 && Array.isArray(mats.drafts)) for (const d of mats.drafts) if (isPlain(d) && isPlain(d.draft)) eachMedia(d.draft, fn, true, depth + 1);
}

// Where a stored path points: { form, abs } (abs is null when it cannot be resolved on this computer).
export function resolveStored(p, draftDir) {
  const ph = /^##_draftpath_placeholder_[^#]*_##[\\/]?/.exec(p);
  if (ph) return { form: 'placeholder', abs: path.join(draftDir, p.slice(ph[0].length)) };
  if (path.isAbsolute(p)) return { form: 'absolute', abs: p };
  if (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\')) return { form: 'windows', abs: null };   // another computer's path
  return { form: 'relative', abs: path.resolve(draftDir, p) };
}
const isFile = f => { try { return fs.statSync(f).isFile(); } catch { return false; } };

// timelines: [{ id, name, main, content }]. One entry per material id that is missing in at least one timeline.
export function findMissing(timelines, draftDir) {
  const found = new Map();
  for (const tl of timelines) {
    eachMedia(tl.content, ({ material: m, kind, nested }) => {
      const r = resolveStored(m.path, draftDir);
      if (r.abs && isFile(r.abs)) return;
      let e = found.get(m.id);
      if (!e) {
        const dur = typeof m.duration === 'number' && m.duration > 0 ? m.duration : null;
        e = { materialId: m.id, kind, type: m.type ?? null, name: baseOf(m.path), path: m.path, pathForm: r.form, relinkable: r.form === 'absolute' || r.form === 'windows',
          expectedDurationSec: kind === 'image' || dur === null ? null : +(dur / US).toFixed(3), expectedDurationUs: kind === 'image' ? null : dur,
          timelines: [], inCompound: false, otherPaths: [] };
        found.set(m.id, e);
      }
      if (m.path !== e.path && !e.otherPaths.includes(m.path)) e.otherPaths.push(m.path);
      if (!e.timelines.some(t => t.id === tl.id)) e.timelines.push({ id: tl.id, name: tl.name, main: tl.main });
      if (nested) e.inCompound = true;
    });
  }
  return [...found.values()];
}

// ---- probing ----
let ffprobeOk;
export const hasFfprobe = () => {
  if (ffprobeOk === undefined) { try { execFileSync('ffprobe', ['-version'], { stdio: 'ignore', timeout: 10000 }); ffprobeOk = true; } catch { ffprobeOk = false; } }
  return ffprobeOk;
};
function probe(file, timeout = 15000) {
  try {
    const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', '-i', file], { timeout, maxBuffer: 1 << 20 }).toString());
    const types = (j.streams || []).map(s => s.codec_type), d = parseFloat(j.format?.duration);
    return { ok: types.length > 0, hasVideo: types.includes('video'), hasAudio: types.includes('audio'), durationUs: Number.isFinite(d) ? Math.round(d * US) : null };
  } catch { return { ok: false }; }
}
// what a file is: size, kind, length. `lengthChecked` is false when ffprobe is not installed.
export function describeFile(file, timeout = 15000) {
  const size = fs.statSync(file).size, ext = extOf(file);
  if (!hasFfprobe()) {
    const kind = IMAGE_EXT.has(ext) ? 'image' : VIDEO_EXT.has(ext) ? 'video' : AUDIO_EXT.has(ext) ? 'audio' : null;
    return { size, kind, canBeAudio: kind === 'audio' || kind === 'video', durationUs: null, lengthChecked: false, readable: kind !== null };
  }
  if (IMAGE_EXT.has(ext)) { try { assertPlainFormat(file); } catch { return { size, kind: null, canBeAudio: false, durationUs: null, lengthChecked: true, readable: false }; } return { size, kind: 'image', canBeAudio: false, durationUs: null, lengthChecked: true, readable: true }; }
  const p = probe(file, timeout);
  if (!p.ok) return { size, kind: null, canBeAudio: false, durationUs: null, lengthChecked: true, readable: false };
  return { size, kind: p.hasVideo ? 'video' : 'audio', canBeAudio: p.hasAudio, durationUs: p.durationUs, lengthChecked: true, readable: true };
}
// does this file fit the missing material? { ok, verified, reason }
export function judge(entry, info) {
  if (!info.readable) return { ok: false, reason: info.lengthChecked ? 'not readable as a media file' : 'cannot tell what kind of file this is (unknown extension and ffprobe is not installed)' };
  const fits = entry.kind === 'audio' ? info.canBeAudio : info.kind === entry.kind;
  if (!fits) return { ok: false, reason: `kind mismatch: the project expects ${entry.kind}, the file is ${info.kind}` };
  if (entry.kind === 'image') return { ok: true, verified: true };
  if (entry.expectedDurationUs === null) return { ok: true, verified: false, reason: 'the project stores no length for this material, so the length could not be compared' };
  if (!info.lengthChecked) return { ok: true, verified: false, reason: 'ffprobe is not installed, so the length could not be checked' };
  if (info.durationUs === null) return { ok: false, reason: 'the file has no readable length' };
  if (Math.abs(info.durationUs - entry.expectedDurationUs) > LENGTH_TOLERANCE_US)
    return { ok: false, reason: `length mismatch: the project expects ${(entry.expectedDurationUs / US).toFixed(3)} s, the file is ${(info.durationUs / US).toFixed(3)} s` };
  return { ok: true, verified: true };
}

// ---- searching ----
// Read-only and bounded. Walks only the named folders; symlinks (to files or folders) are never followed.
// names: lower-case file names to look for. Returns { hits: Map(name -> [paths]), stats }.
export function searchFolders(roots, names, limits = {}) {
  const L = { ...SEARCH_LIMITS };
  for (const k of Object.keys(SEARCH_CAPS)) if (Number.isFinite(limits[k])) L[k] = Math.max(1, Math.min(limits[k], SEARCH_CAPS[k]));
  const deadline = limits.deadline ?? Date.now() + L.maxSeconds * 1000;
  const hits = new Map(), stats = { folders: 0, entries: 0, truncated: [], unreadable: 0, skippedRoots: [] };
  const real = [];
  for (const r of roots) {
    try {
      if (fs.lstatSync(r).isSymbolicLink()) { stats.skippedRoots.push({ path: r, reason: 'a symbolic link; symlinks are never followed, name the real folder instead' }); continue; }
      if (!fs.statSync(r).isDirectory()) throw 0;
      real.push(fs.realpathSync(r));
    } catch { stats.skippedRoots.push({ path: r, reason: 'not a readable folder' }); }
  }
  const uniq = [...new Set(real)].filter(a => !real.some(b => b !== a && a.startsWith(b + path.sep)));   // a folder inside another named folder is walked once
  const queue = uniq.map(r => [r, 0]);
  const seen = new Set(), trunc = new Set();
  for (let i = 0; i < queue.length; i++) {
    const [dir, depth] = queue[i];
    if (Date.now() > deadline) { trunc.add('time'); break; }
    let items;
    try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { stats.unreadable++; continue; }
    stats.folders++;
    for (const it of items) {
      if (++stats.entries > L.maxEntries) { trunc.add('entries'); break; }
      if (it.isSymbolicLink()) continue;
      const full = path.join(dir, it.name);
      if (it.isDirectory()) { if (depth < L.maxDepth) queue.push([full, depth + 1]); else trunc.add('depth'); }
      else if (it.isFile()) {
        const k = it.name.toLowerCase();
        if (names.has(k) && !seen.has(full)) { seen.add(full); if (!hits.has(k)) hits.set(k, []); hits.get(k).push(full); }
      }
    }
    if (trunc.has('entries')) break;
  }
  stats.truncated = [...trunc];
  stats.limits = L;
  return { hits, stats };
}

// find the missing media and look for candidates in `folders`
export function findWithCandidates(timelines, draftDir, folders, limits = {}) {
  const missing = findMissing(timelines, draftDir);
  const lengthCheck = hasFfprobe() ? 'ffprobe' : 'unavailable';
  if (!folders || !folders.length) return { missing, lengthCheck, search: null };
  const names = new Set(missing.filter(e => e.relinkable).map(e => e.name.toLowerCase()));
  const deadline = Date.now() + (Number.isFinite(limits.maxSeconds) ? Math.min(limits.maxSeconds, SEARCH_CAPS.maxSeconds) : SEARCH_LIMITS.maxSeconds) * 1000;   // one budget for walking and probing
  const { hits, stats } = searchFolders(folders, names, { ...limits, deadline });
  let probes = 0;
  const maxProbes = Number.isFinite(limits.maxProbes) ? limits.maxProbes : SEARCH_LIMITS.maxProbes;
  const info = new Map();
  for (const e of missing) {
    e.candidates = []; e.rejected = [];
    if (!e.relinkable) continue;
    for (const f of hits.get(e.name.toLowerCase()) || []) {
      if (!info.has(f)) {
        if (probes >= maxProbes) { e.rejected.push({ path: f, reason: 'not checked: probe limit reached' }); stats.truncated.includes('probes') || stats.truncated.push('probes'); continue; }
        const left = deadline - Date.now();
        if (left <= 0) { e.rejected.push({ path: f, reason: 'not checked: time limit reached' }); stats.truncated.includes('time') || stats.truncated.push('time'); continue; }
        probes++; info.set(f, describeFile(f, Math.min(15000, left)));
      }
      const i = info.get(f), j = judge(e, i);
      if (j.ok) e.candidates.push({ path: f, sizeBytes: i.size, durationSec: i.durationUs === null ? null : +(i.durationUs / US).toFixed(3), match: j.verified ? 'exact' : 'unverified', ...(j.reason && { note: j.reason }) });
      else e.rejected.push({ path: f, sizeBytes: i.size, reason: j.reason });
    }
    const n = e.candidates.length, exact = e.candidates.filter(c => c.match === 'exact').length;
    e.status = n === 0 ? 'not found' : n > 1 ? 'ambiguous' : exact === 1 ? 'exact' : 'unverified';
  }
  return { missing, lengthCheck, search: stats };
}

// ---- relinking ----
// Check explicit matches against the missing media. Returns { plan, errors }; nothing is changed.
export const RELINK_BUDGET_SECONDS = 60;   // total time for checking all matches
export function planRelink(timelines, draftDir, matches, { acceptUnverifiedLength = false, budgetSeconds = RELINK_BUDGET_SECONDS } = {}) {
  const deadline = Date.now() + budgetSeconds * 1000;
  const missing = new Map(findMissing(timelines, draftDir).map(e => [e.materialId, e]));
  const errors = [], plan = [], seen = new Set();
  for (const m of matches) {
    const id = m.materialId, say = r => errors.push(`${id}: ${r}`);
    if (seen.has(id)) { say('listed more than once'); continue; }
    seen.add(id);
    const e = missing.get(id);
    if (!e) {
      let exists = false;
      for (const tl of timelines) eachMedia(tl.content, ({ material }) => { if (material.id === id) exists = true; });
      say(exists ? 'this material is not missing (its file exists), so it was not changed' : 'no media material with this id in any timeline');
      continue;
    }
    if (!e.relinkable) { say(`the stored path is ${e.pathForm === 'placeholder' ? 'project-relative (a recording CapCut keeps in the project folder)' : 'relative'}, which this tool does not rewrite`); continue; }
    const np = m.newPath;
    if (typeof np !== 'string' || !path.isAbsolute(np)) { say('newPath must be an absolute path'); continue; }
    if (!isFile(np)) { say(`no such file: ${np}`); continue; }
    const left = deadline - Date.now();
    if (left <= 0) { say(`not checked: the ${budgetSeconds} s time budget for checking matches ran out; relink fewer at once`); continue; }
    const j = judge(e, describeFile(np, Math.min(15000, left)));
    if (!j.ok) { say(`${j.reason} (${np})`); continue; }
    if (!j.verified && !acceptUnverifiedLength) { say(`${j.reason}; pass acceptUnverifiedLength: true to relink anyway (${np})`); continue; }
    plan.push({ entry: e, newPath: np, verified: !!j.verified });
  }
  return { plan, errors };
}

// replace the old path in every instance of the material (same id) that is missing, in this content and its compound clips
export function applyRelink(content, draftDir, item) {
  const changed = { fields: 0, instances: 0 };
  eachMedia(content, ({ material: m }) => {
    if (m.id !== item.entry.materialId) return;
    const r = resolveStored(m.path, draftDir);
    if (r.abs && isFile(r.abs)) return;
    const old = m.path;
    const swap = o => { for (const k of Object.keys(o)) { if (o[k] === old) { o[k] = item.newPath; changed.fields++; } else if (o[k] && typeof o[k] === 'object') swap(o[k]); } };
    swap(m); changed.instances++;
  });
  return changed;
}

// Apply a plan to every timeline session as one edit each, and to the project's media pool list (draft_meta_info.json
// `draft_materials[].value[].file_Path`, written when the main timeline is saved). All or nothing: if any session fails,
// the ones already changed are undone. tls: [{ id, main, session }].
export function applyPlan(tls, plan, draftDir, apply = applyRelink) {
  const counts = new Map(plan.map(p => [p.entry.materialId, { fields: 0, timelines: [] }])), done = [], changed = new Set();
  try {
    for (const tl of tls) {
      const n = tl.session.stepCount;
      tl.session.edit('relink_media', () => {
        for (const p of plan) {
          const c = apply(tl.session.content, draftDir, p);
          if (c.instances) { const k = counts.get(p.entry.materialId); k.fields += c.fields; k.timelines.push(tl.id); }
          if (tl.main) for (const old of [p.entry.path, ...p.entry.otherPaths]) if (old !== p.newPath) tl.session.metaSwaps.push([old, p.newPath]);
        }
      });
      if (tl.session.stepCount > n) { done.push(tl); changed.add(tl.id); }
    }
  } catch (e) { for (const tl of done) tl.session.undo(); throw e; }
  return { counts, changed };
}
// replace file_Path values equal to a swapped path; anything else (including unrelated media) is left alone
export function applyMetaSwaps(meta, swaps) {
  let n = 0;
  if (!isPlain(meta) || !Array.isArray(meta.draft_materials)) return n;
  for (const g of meta.draft_materials) if (isPlain(g) && Array.isArray(g.value)) for (const v of g.value) {
    if (!isPlain(v) || typeof v.file_Path !== 'string') continue;
    for (const [from, to] of swaps) if (v.file_Path === from) { v.file_Path = to; n++; break; }
  }
  return n;
}

// ---- replacing the file behind one clip (CC-022) ----
// Checks a file named by a tool call and says what it is. Absolute path, no control characters (a newline in a name is
// refused), a regular file (a symlink is judged by its target). Probed with ffprobe: no shell, an argument list, and
// `-protocol_whitelist file` so the file can never make ffprobe open a network address or another protocol.
// Returns { kind: 'video' | 'image' | 'audio', hasAudio, durationUs (null for an image), width, height }.
// A video stream marked as attached picture (cover art in an mp3) is not video.
export const inspectArgs = file => ['-v', 'error', ...SAFE_INPUT, '-show_entries', 'format=duration:stream=codec_type,codec_name,width,height:stream_disposition=attached_pic', '-of', 'json', '-i', file];
const VIDEO_CODECS = new Set(['h264', 'mpeg4', 'mpeg2video', 'mpeg1video', 'vp8', 'vp9', 'prores', 'msmpeg4v3', 'wmv3', 'theora', 'dnxhd', 'cfhd']);
export function inspectMedia(file) {
  if (typeof file !== 'string' || file === '') throw new Error('file must be a path');
  if (/[\u0000-\u001f\u007f\u0085\u2028\u2029]/.test(file)) throw new Error('file name contains a control character or line break; rename the file first');
  if (!path.isAbsolute(file)) throw new Error(`file must be an absolute path: ${file}`);
  let st; try { st = fs.statSync(file); } catch { throw new Error(`file not found: ${file}`); }
  if (!st.isFile()) throw new Error(`not a regular file: ${file}`);
  if (!hasFfprobe()) throw new Error('ffprobe is not installed, so the new file cannot be checked (its kind and length are needed); install ffmpeg first');
  let j;
  try {
    j = JSON.parse(execFileSync('ffprobe', inspectArgs(file), { timeout: 30000, maxBuffer: 1 << 20, stdio: ['ignore', 'pipe', 'ignore'] }).toString());
  } catch { throw new Error(`not readable as a media file: ${file}`); }
  const streams = Array.isArray(j.streams) ? j.streams : [];
  const vid = streams.find(s => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic === 1)), hasAudio = streams.some(s => s.codec_type === 'audio');
  if (!vid && !hasAudio) throw new Error(`not readable as a media file: ${file}`);
  const d = parseFloat(j.format?.duration), durationUs = Number.isFinite(d) && d > 0 ? Math.round(d * US) : null;
  // an image extension alone is not trusted: a movie renamed .png is a video. Real video codecs mean video; hevc/av1 (also used for heic/avif stills) only when it runs longer than half a second.
  const movie = vid && (VIDEO_CODECS.has(vid.codec_name) || ((vid.codec_name === 'hevc' || vid.codec_name === 'av1') && durationUs !== null && durationUs > 500000) || hasAudio);
  if (vid && IMAGE_EXT.has(extOf(file)) && !movie) return { kind: 'image', hasAudio: false, durationUs: null, width: vid.width || null, height: vid.height || null };
  if (vid) return { kind: 'video', hasAudio, durationUs, width: vid.width || null, height: vid.height || null };
  return { kind: 'audio', hasAudio: true, durationUs, width: null, height: null };
}
