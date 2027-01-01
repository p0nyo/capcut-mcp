// Managing the timelines of a project (CC-031): create, duplicate, rename, reorder. These change the files that LIST the
// timelines, never the content of an existing timeline. What real CapCut projects show (one project with 12 timelines, read only):
//  - Timelines/project.json holds { id, main_timeline_id, timelines: [{ id, name, is_marked_delete, create_time, update_time }], ... } in the
//    order the timelines were made. The NAME of a timeline lives only here and in the layout file (the draft file has name "").
//  - timeline_layout.json (next to the project file) holds the TAB order: dockItems[0].timelineIds and a parallel timelineNames list.
//    It differs from project.json's order in the real project, so reordering changes only this file when it exists.
//  - draft_biz_config.json has timeline_settings keyed by timeline id (linkage_enabled, ...).
//  - Timelines/<ID>/ holds the draft file, a byte-identical template-2.tmp and small extras (draft.extra, attachment_*.json,
//    common_attachment/). IDs are uppercase UUIDs. The real timelines share no ID with each other (no segment, track or material), so a
//    duplicate gets fresh ones for everything.
// UNVERIFIED in CapCut: that it accepts the new folders, shows the tabs and the order, and that no other file lists timelines.
import fs from 'node:fs';
import path from 'node:path';
import { DRAFTS_DIR, capcutRunning, resolveTimeline, listTimelines, contentFile, readIndex, writeAtomic, uid, checkDraftName } from './core.js';

const NAME_MAX = 100;
const CONTROL = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]');
const UUID = /^[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/;
const clone = o => JSON.parse(JSON.stringify(o));
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nowUs = () => Date.now() * 1000;
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const EXTRAS = ['draft.extra', 'attachment_editing.json', 'attachment_pc_common.json', 'common_attachment'];

export function checkTimelineName(n) {
  if (typeof n !== 'string') throw new Error('name must be text');
  const t = n.trim();
  if (!t) throw new Error('a timeline name cannot be empty');
  if (CONTROL.test(t)) throw new Error('a timeline name cannot contain control characters (such as line breaks or tabs)');
  if (t.length > NAME_MAX) throw new Error(`a timeline name can be at most ${NAME_MAX} characters (this one has ${t.length})`);
  return t;
}

// everything the four tools need to know about a project, read once
function load(name) {
  const dir = path.join(DRAFTS_DIR, checkDraftName(name)), project = contentFile(dir);
  if (!project) throw new Error(`draft not found: ${name} (in ${DRAFTS_DIR})`);
  const idx = readIndex(dir);
  if (!idx) throw new Error('this project has no Timelines folder (it has one implicit timeline), so timelines cannot be listed or managed here; open and save it in CapCut once so that CapCut makes the Timelines folder');
  const indexPath = path.join(dir, 'Timelines', 'project.json');
  const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  const layoutPath = path.join(dir, 'timeline_layout.json');
  let layout = null;
  if (fs.existsSync(layoutPath)) {
    try { layout = JSON.parse(fs.readFileSync(layoutPath, 'utf8')); } catch { throw new Error('timeline_layout.json is not valid JSON, so the tab order is unknown; open and close the project in CapCut to rebuild it. Nothing was changed'); }
    const ok = isObj(layout) && Array.isArray(layout.dockItems) && layout.dockItems.every(d => isObj(d) && Array.isArray(d.timelineIds) && Array.isArray(d.timelineNames) && d.timelineIds.length === d.timelineNames.length);
    if (!ok) throw new Error('timeline_layout.json has an unexpected layout (dockItems with timelineIds and timelineNames); nothing was changed');
  }
  return { name, dir, project, idx, index, indexPath, layout, layoutPath, bizPath: path.join(dir, 'draft_biz_config.json') };
}
const visibleIds = L => L.idx.timelines.map(t => t.id);
// the tab order: the layout file's when there is one, else the order of the list
function tabOrder(L) {
  const names = new Map(L.idx.timelines.map(t => [t.id, t.name]));
  if (L.layout && L.layout.dockItems.length) {
    const ids = L.layout.dockItems.flatMap(d => d.timelineIds).filter(i => names.has(i));
    for (const i of visibleIds(L)) if (!ids.includes(i)) ids.push(i);
    return ids;
  }
  return visibleIds(L);
}
const describe = (L, ids) => ids.map(id => ({ id, name: L.idx.timelines.find(t => t.id === id)?.name ?? '', main: id === L.idx.mainId }));

function uniqueName(L, wanted, ignoreId) {
  const w = wanted.toLowerCase();
  const clash = L.idx.timelines.find(t => t.id !== ignoreId && t.name.trim().toLowerCase() === w);
  if (clash) throw new Error(`a timeline named ${JSON.stringify(clash.name)} already exists (${clash.id}); timeline names must be unique within a project`);
}

// JSON text written the way the file was: compact, or indented like the original
function dump(obj, original) {
  const m = /^\{\r?\n( +)"/.exec(original);
  const nl = /\r?\n$/.exec(original);
  return (m ? JSON.stringify(obj, null, m[1].length) : JSON.stringify(obj)) + (nl ? nl[0] : '');
}

// ---- ids ----
function collectIds(c, set) {
  const add = v => { if (typeof v === 'string' && (UUID.test(v) || v.length >= 6)) set.add(v); };
  if (!isObj(c)) return;
  add(c.id);
  for (const t of Array.isArray(c.tracks) ? c.tracks : []) if (isObj(t)) { add(t.id); for (const s of Array.isArray(t.segments) ? t.segments : []) if (isObj(s)) add(s.id); }
  for (const arr of Object.values(isObj(c.materials) ? c.materials : {})) if (Array.isArray(arr)) for (const m of arr) if (isObj(m)) { add(m.id); if (isObj(m.draft)) collectIds(m.draft, set); }
  const walk = o => {
    if (Array.isArray(o)) o.forEach(walk);
    else if (isObj(o)) { if (typeof o.id === 'string' && UUID.test(o.id)) set.add(o.id); Object.values(o).forEach(walk); }
  };
  walk(c);
}
// the same tree with every collected id swapped for a fresh one, wherever it is used (ids, references, keys)
const UUID_IN = /[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}/g;
export function remapIds(content, timelineId, mapOut) {
  const ids = new Set(); collectIds(content, ids);
  const map = mapOut instanceof Map ? mapOut : new Map(); for (const i of ids) map.set(i, uid());
  map.set(content.id, timelineId);
  // a whole value is swapped; an id inside a longer text (a compound clip's draft_file_path .../subdraft/<id>/...) is swapped in place
  const sw = s => map.get(s) ?? (s.length > 36 ? s.replace(UUID_IN, u => map.get(u) ?? u) : s);
  const walk = o => {
    if (typeof o === 'string') return sw(o);
    if (Array.isArray(o)) return o.map(walk);
    if (isObj(o)) { const r = {}; for (const [k, v] of Object.entries(o)) r[sw(k)] = walk(v); return r; }
    return o;
  };
  return walk(content);
}

// the same swap on the text of a file that belongs to the timeline (attachment mappings): UUIDs anywhere, other ids only as whole quoted values
function remapText(text, map) {
  let out = text.replace(UUID_IN, u => map.get(u) ?? u);
  for (const [o, n] of map) if (!UUID.test(o)) out = out.split(JSON.stringify(o)).join(JSON.stringify(n));
  return out;
}
function remapFiles(dir, map) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) remapFiles(f, map);
    else if (/\.json$/i.test(e.name)) fs.writeFileSync(f, remapText(fs.readFileSync(f, 'utf8'), map));
  }
}

function emptyContent(src, id) {
  const c = clone(src);
  c.id = id; c.duration = 0;
  for (const k of Object.keys(isObj(c.materials) ? c.materials : {})) if (Array.isArray(c.materials[k])) c.materials[k] = [];
  const t0 = Array.isArray(src.tracks) ? src.tracks.find(t => isObj(t) && t.type === 'video') : null;
  const { segments: _s, id: _i, ...shape } = t0 || { type: 'video', attribute: 0, flag: 0, name: '', is_default_name: true };
  c.tracks = [{ id: uid(), ...shape, segments: [] }];
  if (isObj(c.keyframes)) for (const k of Object.keys(c.keyframes)) if (Array.isArray(c.keyframes[k])) c.keyframes[k] = [];
  if ('keyframe_graph_list' in c) c.keyframe_graph_list = [];
  if ('relationships' in c) c.relationships = [];
  for (const k of ['group_container', 'time_marks', 'cover', 'retouch_cover']) if (k in c) c[k] = null;
  if ('static_cover_image_path' in c) c.static_cover_image_path = '';
  if (isObj(c.extra_info) && 'subtitle_fragment_info_list' in c.extra_info) c.extra_info.subtitle_fragment_info_list = [];
  if (isObj(c.config)) for (const k of ['attachment_info', 'subtitle_taskinfo', 'lyrics_taskinfo']) if (Array.isArray(c.config[k])) c.config[k] = [];
  return c;
}

// ---- writing ----
const lastChange = new Map();   // project name -> what the latest change wrote, so undo can step back (this process only)
// changes: [{ path, data }]; folder: { tmp, final } a new timeline folder built in tmp, moved into place first
function commit(L, label, changes, folder) {
  const before = changes.map(c => ({ path: c.path, before: fs.existsSync(c.path) ? fs.readFileSync(c.path) : null, after: Buffer.from(c.data) }));
  const backups = [];
  const t = stamp();
  for (const b of before) if (b.before) { const f = `${b.path}.${t}.mcpbak`; fs.writeFileSync(f, b.before); backups.push(path.relative(L.dir, f).split(path.sep).join('/')); }
  const done = [], madeSubs = [];
  try {
    if (folder) { fs.renameSync(folder.tmp, folder.final); for (const x of folder.subs || []) { fs.cpSync(x.from, x.to, { recursive: true }); madeSubs.push(x.to); } }
    for (const b of before) { writeAtomic(b.path, b.after); done.push(b); }
  } catch (e) {
    for (const b of done) { if (b.before) fs.writeFileSync(b.path, b.before); else fs.rmSync(b.path, { force: true }); }
    if (folder) fs.rmSync(folder.final, { recursive: true, force: true });
    for (const d of madeSubs) fs.rmSync(d, { recursive: true, force: true });
    throw e;
  } finally { if (folder) fs.rmSync(folder.tmp, { recursive: true, force: true }); }
  lastChange.set(L.name, { label, files: before, created: folder ? folder.final : null, subs: madeSubs });
  return backups;
}
export function undoTimelineChange(name) {
  checkDraftName(name);
  const ch = lastChange.get(name);
  if (!ch) return { undone: false, message: 'nothing to undo: no timeline change was made in this session' };
  if (capcutRunning()) throw new Error('CapCut is running. Quit it before undoing a timeline change.');
  for (const f of ch.files) {
    const now = fs.existsSync(f.path) ? fs.readFileSync(f.path) : null;
    if (!now || !now.equals(f.after)) throw new Error(`${path.basename(f.path)} changed since the timeline change was made (CapCut or another program wrote it); nothing was undone. The .mcpbak copies next to it hold the earlier version`);
  }
  for (const f of ch.files) { if (f.before) writeAtomic(f.path, f.before); else fs.rmSync(f.path, { force: true }); }
  if (ch.created) fs.rmSync(ch.created, { recursive: true, force: true });
  for (const d of ch.subs || []) fs.rmSync(d, { recursive: true, force: true });
  lastChange.delete(name);
  return { undone: true, undid: ch.label, ...(ch.created && { removedFolder: path.relative(path.dirname(path.dirname(ch.created)), ch.created).split(path.sep).join('/') }) };
}

function guard(L, { dryRun, force }) {
  if (dryRun) return;
  if (capcutRunning()) throw new Error('CapCut is running. Quit it first: this tool changes the files that list the timelines, which CapCut would overwrite.');
  if (!force && fs.existsSync(path.join(L.dir, '.locked'))) throw new Error('draft has a .locked file. CapCut is not running, so it is probably stale; pass force:true to go ahead anyway.');
}

// register a new timeline in the project list, the tab layout and the per-timeline settings; returns the changes to write
function registerChanges(L, id, name, settingsFrom) {
  const changes = [];
  const index = clone(L.index), t = nowUs();
  index.timelines.push({ create_time: t, id, is_marked_delete: false, name, update_time: t });
  index.update_time = t;
  changes.push({ path: L.indexPath, data: dump(index, fs.readFileSync(L.indexPath, 'utf8')) });
  if (L.layout) {
    const lay = clone(L.layout);
    if (!lay.dockItems.length) throw new Error('timeline_layout.json has no dock to put the tab in; nothing was changed');
    lay.dockItems[0].timelineIds.push(id); lay.dockItems[0].timelineNames.push(name);
    changes.push({ path: L.layoutPath, data: dump(lay, fs.readFileSync(L.layoutPath, 'utf8')) });
  }
  if (fs.existsSync(L.bizPath)) {
    const raw = fs.readFileSync(L.bizPath, 'utf8');
    let biz; try { biz = raw.trim() === '' ? { timeline_settings: {} } : JSON.parse(raw); } catch { throw new Error('draft_biz_config.json is not valid JSON; nothing was changed'); }
    if (isObj(biz) && isObj(biz.timeline_settings)) {
      biz.timeline_settings[id] = clone(biz.timeline_settings[settingsFrom] ?? { linkage_enabled: false });
      changes.push({ path: L.bizPath, data: dump(biz, raw) });
    }
  }
  return changes;
}

function buildFolder(L, id, content, srcId, map) {
  const final = path.join(L.dir, 'Timelines', id), tmp = `${final}.mcptmp`;
  if (fs.existsSync(final)) throw new Error(`a folder for timeline ${id} already exists; try again`);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  const text = JSON.stringify(content), file = path.basename(L.project);
  fs.writeFileSync(path.join(tmp, file), text);
  fs.writeFileSync(path.join(tmp, 'template-2.tmp'), text);
  if (srcId) for (const e of EXTRAS) { const from = path.join(L.dir, 'Timelines', srcId, e); if (fs.existsSync(from)) fs.cpSync(from, path.join(tmp, e), { recursive: true }); }
  // the copied files name the SOURCE's ids (attachment mappings): they get the new ones, so the copy shares none with it
  if (map) for (const e of ['attachment_editing.json', 'attachment_pc_common.json', 'common_attachment']) {
    const f = path.join(tmp, e);
    if (!fs.existsSync(f)) continue;
    if (fs.statSync(f).isDirectory()) remapFiles(f, map); else fs.writeFileSync(f, remapText(fs.readFileSync(f, 'utf8'), map));
  }
  // compound clips: the cached inner draft (subdraft/<inner id>/) is copied under the new inner id that the paths now name
  const subs = [];
  for (const [o, n] of map || []) {
    const from = path.join(L.dir, 'subdraft', o);
    if (UUID.test(o) && fs.existsSync(from) && fs.statSync(from).isDirectory()) {
      const to = path.join(L.dir, 'subdraft', n);
      if (fs.existsSync(to)) throw new Error(`subdraft/${n} already exists; try again (nothing was changed)`);
      subs.push({ from, to });
    }
  }
  return { tmp, final, subs };
}
// build the new folder and commit it; whatever fails, no staging folder is left behind
function stage(L, id, build, done) {
  try { return done(build()); }
  finally { fs.rmSync(path.join(L.dir, 'Timelines', `${id}.mcptmp`), { recursive: true, force: true }); }
}
function sourceContent(src) {
  try { const c = JSON.parse(fs.readFileSync(src.cPath, 'utf8')); if (!isObj(c)) throw 0; return c; }
  catch { throw new Error(`the timeline file of ${JSON.stringify(src.name ?? src.id)} could not be read; nothing was changed`); }
}

export function createTimeline(draft, name, { copyFrom, dryRun = false, force = false } = {}) {
  const L = load(draft);
  const nm = checkTimelineName(name); uniqueName(L, nm);
  const src = resolveTimeline(draft, copyFrom && copyFrom.trim() ? copyFrom : L.idx.mainId);
  const c = sourceContent(src);
  if (!isObj(c.canvas_config) || !Number.isFinite(c.fps)) throw new Error('the timeline to copy the settings from has no usable canvas_config and fps; nothing was changed');
  guard(L, { dryRun, force });
  const id = uid();
  const plan = { canvas: { width: c.canvas_config.width, height: c.canvas_config.height, ratio: c.canvas_config.ratio }, fps: c.fps, settingsFrom: { id: src.id, name: src.name } };
  const out = { draft, ...(dryRun ? { dryRun: true, wouldCreate: { name: nm } } : { created: { id, name: nm, main: false } }), ...plan };
  if (dryRun) return { ...out, changed: false };
  const changes = registerChanges(L, id, nm, src.id);
  const backups = stage(L, id, () => buildFolder(L, id, emptyContent(c, id), null), folder => commit(L, 'create_timeline', changes, folder));
  const L2 = load(draft);
  return { ...out, changed: true, tabs: describe(L2, tabOrder(L2)), backups, undo: 'capcut_undo steps this back while this server runs; nothing existing was changed' };
}

export function duplicateTimeline(draft, timeline, name, { dryRun = false, force = false } = {}) {
  const L = load(draft);
  if (typeof timeline !== 'string' || !timeline.trim()) throw new Error('say which timeline to duplicate (name or ID, see capcut_list_timelines)');
  const src = resolveTimeline(draft, timeline);
  let nm;
  if (name === undefined || name === null || name === '') {
    const base = (src.name || 'Timeline').trim();
    for (let i = 1; ; i++) { nm = `${base}(${i})`; try { uniqueName(L, nm); break; } catch { /* next */ } }
  } else { nm = checkTimelineName(name); uniqueName(L, nm); }
  const c = sourceContent(src);
  guard(L, { dryRun, force });
  const id = uid();
  const out = { draft, source: { id: src.id, name: src.name, main: src.main } };
  if (dryRun) return { ...out, dryRun: true, wouldCreate: { name: nm }, changed: false };
  const map = new Map(), fresh = remapIds(c, id, map);
  const changes = registerChanges(L, id, nm, src.id);
  const backups = stage(L, id, () => buildFolder(L, id, fresh, src.id, map), folder => commit(L, 'duplicate_timeline', changes, folder));
  const L2 = load(draft);
  return { ...out, created: { id, name: nm, main: false }, changed: true, tabs: describe(L2, tabOrder(L2)), backups, undo: 'capcut_undo steps this back while this server runs; the original timeline was not changed' };
}

export function renameTimeline(draft, timeline, name, { dryRun = false, force = false } = {}) {
  const L = load(draft);
  if (typeof timeline !== 'string' || !timeline.trim()) throw new Error('say which timeline to rename (name or ID, see capcut_list_timelines)');
  const t = resolveTimeline(draft, timeline);
  const nm = checkTimelineName(name);
  const entry = L.idx.timelines.find(x => x.id === t.id);
  if (nm === entry.name) return { draft, timeline: { id: t.id, name: nm, main: t.main }, changed: false, message: 'the timeline already has that name; nothing changed' };
  uniqueName(L, nm, t.id);
  guard(L, { dryRun, force });
  const out = { draft, timeline: { id: t.id, name: nm, main: t.main }, was: entry.name };
  if (dryRun) return { ...out, dryRun: true, changed: false };
  const index = clone(L.index), now = nowUs();
  const e = index.timelines.find(x => x.id === t.id); e.name = nm; e.update_time = now; index.update_time = now;
  const changes = [{ path: L.indexPath, data: dump(index, fs.readFileSync(L.indexPath, 'utf8')) }];
  if (L.layout) {
    const lay = clone(L.layout);
    for (const d of lay.dockItems) d.timelineIds.forEach((i, k) => { if (i === t.id) d.timelineNames[k] = nm; });
    changes.push({ path: L.layoutPath, data: dump(lay, fs.readFileSync(L.layoutPath, 'utf8')) });
  }
  const backups = commit(L, 'rename_timeline', changes, null);
  const L2 = load(draft);
  return { ...out, changed: true, tabs: describe(L2, tabOrder(L2)), backups, undo: 'capcut_undo steps this back while this server runs' };
}

export function reorderTimelines(draft, order, { dryRun = false, force = false } = {}) {
  const L = load(draft);
  if (!Array.isArray(order) || !order.length) throw new Error('order must list every timeline (name or ID), in the new tab order');
  const ids = [];
  for (const o of order) {
    if (typeof o !== 'string' || !o.trim()) throw new Error('every entry of order must be a timeline name or ID');
    const byId = L.idx.timelines.filter(t => t.id === o), hits = byId.length ? byId : L.idx.timelines.filter(t => t.name === o);
    if (!hits.length) throw new Error(`no timeline "${o}" in ${draft}; available: ${L.idx.timelines.map(t => `${JSON.stringify(t.name)} (${t.id})`).join(', ')}`);
    if (hits.length > 1) throw new Error(`the name "${o}" matches ${hits.length} timelines; pass the ID of one of them: ${hits.map(t => t.id).join(', ')}`);
    if (ids.includes(hits[0].id)) throw new Error(`timeline ${JSON.stringify(hits[0].name)} is listed twice in order`);
    ids.push(hits[0].id);
  }
  const all = visibleIds(L);
  const missing = all.filter(i => !ids.includes(i));
  if (missing.length) throw new Error(`order must list every timeline once; missing: ${missing.map(i => JSON.stringify(L.idx.timelines.find(t => t.id === i).name)).join(', ')}`);
  const current = tabOrder(L);
  if (L.layout) {
    if (L.layout.dockItems.length !== 1) throw new Error('timeline_layout.json has more than one dock, so the tab order cannot be changed safely here; nothing was changed');
    const have = L.layout.dockItems[0].timelineIds;
    if (have.length !== all.length || all.some(i => !have.includes(i))) throw new Error('timeline_layout.json does not list the same timelines as Timelines/project.json; open and close the project in CapCut to resync, then retry. Nothing was changed');
  }
  const out = { draft, tabs: describe(L, ids) };
  if (current.join() === ids.join()) return { ...out, changed: false, message: 'the tabs are already in that order; nothing changed' };
  if (current.indexOf(L.idx.mainId) !== ids.indexOf(L.idx.mainId)) throw new Error(`the main timeline sits at position ${current.indexOf(L.idx.mainId) + 1} and must stay there (changing which timeline is main is not done here); order the others around it. Nothing was changed`);
  guard(L, { dryRun, force });
  if (dryRun) return { ...out, dryRun: true, changed: false };
  const changes = [];
  if (L.layout) {
    const lay = clone(L.layout), d = lay.dockItems[0], names = new Map(d.timelineIds.map((i, k) => [i, d.timelineNames[k]]));
    d.timelineIds = [...ids]; d.timelineNames = ids.map(i => names.get(i));
    changes.push({ path: L.layoutPath, data: dump(lay, fs.readFileSync(L.layoutPath, 'utf8')) });
  } else {
    // no layout file: the project list is the only order. Visible entries are rearranged in the slots they hold.
    const index = clone(L.index), slots = index.timelines.map((t, k) => (L.idx.timelines.some(v => v.id === t.id) ? k : -1)).filter(k => k >= 0);
    const byId = new Map(index.timelines.map(t => [t.id, t]));
    ids.forEach((i, n) => { index.timelines[slots[n]] = byId.get(i); });
    index.update_time = nowUs();
    changes.push({ path: L.indexPath, data: dump(index, fs.readFileSync(L.indexPath, 'utf8')) });
  }
  const backups = commit(L, 'reorder_timelines', changes, null);
  return { ...out, changed: true, backups, wrote: L.layout ? 'timeline_layout.json (the tab order)' : 'Timelines/project.json (no layout file in this project)', undo: 'capcut_undo steps this back while this server runs' };
}
