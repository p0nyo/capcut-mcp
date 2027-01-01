// capcut-catalogue: search the effect/transition/filter/... catalogue CapCut caches on this computer.
// Read-only. CapCut keeps its server answers in SQLite files (User Data/Cache/ressdk_db/<id>/rp.db, table http_cache),
// and recent changes live in the -wal file next to each. To read both without writing into CapCut's folder, each database
// and its -wal are COPIED into a private temp folder, read there with the sqlite3 command line tool, and the copy is
// deleted again straight away. Only a small index of asset fields is kept (in memory), never a raw response.
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { needsOf } from './effects.js';

// ---- where the catalogue and the downloaded assets live (override with CAPCUT_CATALOGUE_DIR / CAPCUT_ASSET_CACHE_DIR) ----
const WIN_CACHE = path.join(os.homedir(), 'AppData/Local/CapCut/User Data/Cache');
const MAC_CACHE = path.join(os.homedir(), 'Movies/CapCut/User Data/Cache');
const DEFAULT_CACHE = process.platform === 'win32' ? WIN_CACHE : MAC_CACHE;
export const catalogueDir = () => process.env.CAPCUT_CATALOGUE_DIR || path.join(DEFAULT_CACHE, 'ressdk_db');
export const assetCacheDir = () => process.env.CAPCUT_ASSET_CACHE_DIR || path.join(DEFAULT_CACHE, 'effect');

export const MIN_FREE_BYTES = 8 * 2 ** 30;         // never copy when less than this would be left free
const MAX_DB_BYTES = 2 * 2 ** 30;                  // a database + wal bigger than this is skipped
const MAX_ITEMS = 200000;                          // size cap of the in-memory index
const REFRESH_MS = () => { const v = Number(process.env.CAPCUT_CATALOGUE_REFRESH_SEC); return (Number.isFinite(v) && v >= 0 ? v : 60) * 1000; };

// effect_type numbers seen in the cached responses, and the name this tool gives them
const TYPE_BY_EFFECT_TYPE = { 1: 'text_effect', 2: 'sticker', 6: 'text_template', 7: 'effect', 8: 'effect', 10: 'font', 11: 'tts_voice', 12: 'filter',
  13: 'animation', 18: 'text_animation', 19: 'transition', 26: 'voice_effect', 97: 'mask' };
export const TYPES = [...new Set(Object.values(TYPE_BY_EFFECT_TYPE)), 'song'];
const ANIMATION_KIND = { 1: 'in', 2: 'out', 3: 'combo' };
const TEXT_ANIMATION_KIND = { 1: 'in', 2: 'out', 3: 'loop', 4: 'caption' };

// ---- the sqlite3 command line tool ----
const sqliteCandidates = () => process.env.CAPCUT_SQLITE3 ? [process.env.CAPCUT_SQLITE3] : ['/usr/bin/sqlite3', 'sqlite3'];   // a set path is the only one tried
const children = new Set();
const MAX_OUTPUT = 512 * 2 ** 20, TIMEOUT_MS = 180000;
// spawn (not execFile, which cannot detach) so the tool runs in its own process group and a kill reaches anything it starts
const run = (cmd, args, input) => new Promise((resolve, reject) => {
  const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
  const out = [], err = [];
  let size = 0, failure = null;
  const stop = e => { failure ??= e; try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); } };
  const timer = setTimeout(() => stop(new Error('sqlite3 took too long')), TIMEOUT_MS);
  children.add(child);
  child.stdout.on('data', d => { size += d.length; if (size > MAX_OUTPUT) stop(new Error('sqlite3 output too large')); else out.push(d); });
  child.stderr.on('data', d => { if (err.length < 64) err.push(d); });
  child.stdin.on('error', () => {});
  child.on('error', e => { clearTimeout(timer); children.delete(child); reject(e); });
  child.on('close', code => {
    clearTimeout(timer); children.delete(child);
    const stderr = Buffer.concat(err).toString('utf8');
    if (failure || code !== 0) return reject(Object.assign(failure || new Error(`sqlite3 exited with code ${code}`), { stderr }));
    resolve(Buffer.concat(out).toString('utf8'));
  });
  child.stdin.end(input);
});
let sqliteCmd;
async function findSqlite() {
  if (sqliteCmd) return sqliteCmd;
  for (const c of sqliteCandidates()) { try { await run(c, ['-version'], ''); return (sqliteCmd = c); } catch { /* try the next */ } }
  throw new Error('the sqlite3 command line tool was not found (it ships with macOS at /usr/bin/sqlite3). Install it, or set CAPCUT_SQLITE3 to its path');
}

// What we pull out of one database: asset fields only. effect_item_list holds effects of every kind; the panel answers hold
// them per category; collection answers hold songs. Anything else in a response (accounts, devices, urls, tokens) is never selected.
const FIELDS = `json_extract(v,'$.common_attr.id') AS id, json_extract(v,'$.common_attr.effect_id') AS eid,
  json_extract(v,'$.common_attr.effect_type') AS et, json_extract(v,'$.common_attr.sub_type') AS st, json_extract(v,'$.common_attr.title') AS name,
  COALESCE(
    CASE WHEN json_valid(json_extract(v,'$.common_attr.extra')) THEN json_extract(json_extract(v,'$.common_attr.extra'),'$.is_vip') END,
    CASE WHEN json_valid(json_extract(v,'$.common_attr.business_info.json_str')) THEN json_extract(json_extract(v,'$.common_attr.business_info.json_str'),'$.is_vip') END) AS vip,
  CASE WHEN json_extract(v,'$.common_attr.effect_type') = 26 AND json_valid(json_extract(v,'$.common_attr.extra')) THEN
    COALESCE(json_extract(json_extract(v,'$.common_attr.extra'),'$.is_voice_conversion'),0) NOT IN (0,'false','')
    OR COALESCE(json_extract(json_extract(v,'$.common_attr.extra'),'$.speaker_id'),'') <> ''
    OR COALESCE(json_extract(json_extract(v,'$.common_attr.extra'),'$.tone_model_type'),'') <> ''
    OR COALESCE(json_extract(json_extract(v,'$.common_attr.extra'),'$.sts_style_id'),'') <> ''
    OR COALESCE(json_extract(json_extract(v,'$.common_attr.extra'),'$.is_ugc'),0) NOT IN (0,'false','') END AS vc,
  json_extract(v,'$.sticker.sticker_type') AS stk,
  json_extract(v,'$.common_attr.requirements') AS req`;
const SQL = `
WITH b AS MATERIALIZED (
  SELECT url, CASE WHEN json_valid(CAST(response_body AS TEXT)) THEN CAST(response_body AS TEXT) ELSE '{}' END AS body FROM http_cache
  WHERE url LIKE '/artist/v1/effect/get_resources_by_category_id_%' OR url LIKE '/artist/v1/panel/get_panel_info_%' OR url LIKE '/lv/v1/get_collection_songs_%'),
cats AS MATERIALIZED (
  SELECT b.url AS url, CAST(json_extract(c.value, '$.category_id') AS TEXT) AS cid, json_extract(c.value, '$.category_name') AS cname
  FROM b, json_each(b.body, '$.data.categories') c WHERE b.url LIKE '/artist/v1/panel/%' AND c.type = 'object'),
songs AS MATERIALIZED (
  SELECT i.value AS value FROM b, json_each(b.body, '$.data.songs') i WHERE b.url LIKE '/lv/v1/get_collection_songs_%' AND i.type = 'object'),
items AS MATERIALIZED (
  SELECT NULL AS cat, i.value AS v FROM b, json_each(b.body, '$.data.effect_item_list') i WHERE b.url LIKE '/artist/v1/effect/%' AND i.type = 'object'
  UNION ALL
  SELECT cats.cname, i.value FROM b, json_each(b.body, '$.data.category_resources') cr JOIN json_each(CASE WHEN cr.type = 'object' THEN cr.value ELSE '{}' END, '$.effect_item_list') i
    LEFT JOIN cats ON cats.url = b.url AND cats.cid = cr.key WHERE b.url LIKE '/artist/v1/panel/%' AND i.type = 'object')
SELECT cat, ${FIELDS}, NULL AS artist, NULL AS tag, NULL AS dur, NULL AS comm, NULL AS scope, NULL AS paid, NULL AS genres FROM items
WHERE json_extract(v,'$.common_attr.effect_type') IN (${Object.keys(TYPE_BY_EFFECT_TYPE).join(',')})
UNION ALL
SELECT NULL, CAST(json_extract(i.value,'$.id') AS TEXT), json_extract(i.value,'$.web_id'), -1, NULL, json_extract(i.value,'$.title'),
  CASE json_extract(i.value,'$.paid_type') WHEN 'subscribe' THEN 1 WHEN 'free' THEN 0 END, NULL, NULL, NULL, json_extract(i.value,'$.author'),
  json_extract(i.value,'$.tag'), json_extract(i.value,'$.duration'), json_extract(i.value,'$.is_commerce'), json_extract(i.value,'$.commercial_scope'),
  json_extract(i.value,'$.paid_type'), json_extract(i.value,'$.genres')
FROM songs i;`;

const str = v => (v == null || v === '') ? null : String(v);
// CC-107: what the catalogue holds about one song or sound. Whether it is a sound effect is not a field of its own: it is read from the tag
// ("Sound effect"), else from genres (only songs have them), else from the length (30 s or less). That reading is ours, not CapCut's.
function audioInfo(r) {
  const tag = str(r.tag);
  let genres = []; try { const g = typeof r.genres === 'string' ? JSON.parse(r.genres) : r.genres; if (Array.isArray(g)) genres = g.filter(x => typeof x === 'string' && x).slice(0, 5); } catch { /* none */ }
  const dur = Number(r.dur), durationSec = r.dur != null && r.dur !== '' && Number.isFinite(dur) && dur >= 0 ? dur : null;
  const kind = tag && /sound\s*effect/i.test(tag) ? 'sound' : genres.length ? 'song' : durationSec != null && durationSec <= 30 ? 'sound' : 'song';
  const flag = v => v == null || v === '' ? null : v === 1 || v === true || v === '1' || v === 'true';
  const scope = r.scope == null || r.scope === '' || !Number.isFinite(Number(r.scope)) ? null : Number(r.scope);
  return { kind, tag, genres, durationSec, paidType: str(r.paid), isCommerce: flag(r.comm), commercialScope: scope };
}
function toItem(r, label) {
  const name = str(r.name);
  if (!name) return null;
  if (r.et === -1) return { id: str(r.id), resourceId: str(r.eid), name, type: 'song', category: null, artist: str(r.artist), isPro: r.vip == null ? null : !!r.vip, dbSource: label, audio: audioInfo(r) };
  const type = TYPE_BY_EFFECT_TYPE[r.et];
  if (!type || !str(r.id) && !str(r.eid)) return null;
  const it = { id: str(r.id) || str(r.eid), resourceId: str(r.eid) || str(r.id), name, type, category: str(r.cat)?.trim() || null, isPro: r.vip == null ? null : !!r.vip, dbSource: label };
  if (r.vc) it.imitatesVoice = true;   // CC-103: AI voice conversion, speech to song or a user-made voice; never applied
  if (type === 'sticker' && (r.stk === 1 || r.stk === 2)) it.animated = r.stk === 2;
  if (type === 'effect' && r.req) { try { const w = typeof r.req === 'string' ? JSON.parse(r.req) : r.req; const needs = needsOf(Array.isArray(w) ? w.filter(x => typeof x === 'string').slice(0, 40) : []); if (needs.length) it.needs = needs; } catch { /* no requirements */ } }   // CC-063
  const kinds = type === 'animation' ? ANIMATION_KIND : type === 'text_animation' ? TEXT_ANIMATION_KIND : null;
  if (kinds?.[r.st]) it.kind = kinds[r.st];
  return it;
}

// ---- copy a database + its wal to a private temp folder, consistently, and read the asset fields ----
const statSig = f => { try { const s = fs.statSync(f); return `${s.size}:${s.mtimeMs}`; } catch { return 'none'; } };
const free = dir => { const s = fs.statfsSync(dir); return s.bavail * s.bsize; };
const minFree = () => { const v = Number(process.env.CAPCUT_MIN_FREE_GB); return Math.max(MIN_FREE_BYTES, Number.isFinite(v) ? v * 2 ** 30 : 0); };
const tidy = d => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } };
const live = new Set();
// remove every temp copy and stop any sqlite3 still running (exit, SIGTERM, SIGINT, or the client closing stdin)
export function cleanupNow() {
  for (const c of children) { try { process.kill(process.platform === 'win32' ? c.pid : -c.pid, 'SIGKILL'); } catch { try { c.kill('SIGKILL'); } catch { /* gone */ } } }
  children.clear();
  live.forEach(tidy); live.clear();
}
process.on('exit', cleanupNow);
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { cleanupNow(); process.exit(sig === 'SIGINT' ? 130 : 143); });
function sweepOld() {      // leftovers of a server that was killed in the middle of a read (SIGKILL): real folders only, older than an hour
  try {
    for (const n of fs.readdirSync(os.tmpdir())) {
      if (!n.startsWith('capcut-mcp-cat-')) continue;
      const p = path.join(os.tmpdir(), n), st = fs.lstatSync(p);
      if (st.isDirectory() && Date.now() - st.mtimeMs > 3600e3) tidy(p);
    }
  } catch { /* nothing to sweep */ }
}
async function readDb(dbFile, label) {
  const wal = dbFile + '-wal';
  const need = (fs.statSync(dbFile).size) + (fs.existsSync(wal) ? fs.statSync(wal).size : 0);
  if (need > MAX_DB_BYTES) throw new Error('database is larger than 2 GB, skipped');
  if (free(os.tmpdir()) - need < minFree()) throw new Error(`not enough free disk space to copy the database (needs ${Math.ceil(need / 2 ** 20)} MB and at least ${minFree() / 2 ** 30} GB must stay free)`);
  sweepOld();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-mcp-cat-'));
  live.add(tmp);
  try {
    const copy = path.join(tmp, 'rp.db');
    let ok = false;
    for (let attempt = 0; attempt < 4 && !ok; attempt++) {     // CapCut may be writing: copy again until db and wal did not change meanwhile
      const before = [statSig(dbFile), statSig(wal)];
      fs.copyFileSync(dbFile, copy);
      if (before[1] !== 'none') fs.copyFileSync(wal, copy + '-wal'); else fs.rmSync(copy + '-wal', { force: true });
      ok = before[0] === statSig(dbFile) && before[1] === statSig(wal);
      if (!ok) await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
    }
    if (!ok) throw new Error('the database kept changing while it was copied (CapCut is busy); try again in a moment');
    let out;
    try { out = await run(await findSqlite(), ['-json', '-cmd', '.timeout 5000', copy], SQL); }
    catch (e) {
      if (/not found|ENOENT/.test(e.message) && !e.stderr) throw e;
      const line = String(e.stderr || e.message).split('\n')[0].replace(tmp, '<temp>').slice(0, 160);
      throw new Error(`not a readable catalogue database (${line})`);
    }
    const rows = out.trim() ? JSON.parse(out) : [];
    return rows.map(r => toItem(r, label)).filter(Boolean);
  } finally { tidy(tmp); live.delete(tmp); }
}

// ---- the index: built when first needed, rebuilt when the files change (not more often than every 60 s) ----
let cache = null;       // { sig, builtAt, items, dbs, skipped, truncated, newest }
let building = null;
function listDbs(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { throw new Error(`catalogue folder not found: ${dir} (open CapCut once, or set CAPCUT_CATALOGUE_DIR)`); }
  const dbs = names.map(n => path.join(dir, n, 'rp.db')).filter(f => { try { return fs.statSync(f).isFile(); } catch { return false; } })
    .map(f => ({ file: f, mtime: Math.max(fs.statSync(f).mtimeMs, fs.existsSync(f + '-wal') ? fs.statSync(f + '-wal').mtimeMs : 0) }))
    .sort((a, b) => b.mtime - a.mtime || (a.file < b.file ? -1 : 1));
  if (!dbs.length) throw new Error(`no catalogue databases (ressdk_db/<id>/rp.db) found in ${dir}`);
  return dbs;
}
const signature = dbs => dbs.map(d => `${d.file}|${statSig(d.file)}|${statSig(d.file + '-wal')}`).join('\n');

async function build(dbs, sig) {
  const items = [], seen = new Map(), skipped = [], infoDbs = [];
  let truncated = false;
  for (const [i, d] of dbs.entries()) {
    const label = `catalogue-${i + 1}/http_cache`;
    let rows;
    try { rows = await readDb(d.file, label); } catch (e) { skipped.push({ dbSource: `catalogue-${i + 1}`, reason: e.message }); continue; }
    let added = 0;
    for (const it of rows) {
      const key = `${it.type}\0${it.resourceId || it.id}`, at = seen.get(key);
      if (at !== undefined) { if (it.imitatesVoice) items[at].imitatesVoice = true; if (!items[at].category && it.category) items[at].category = it.category; continue; }
      if (items.length >= MAX_ITEMS) { truncated = true; continue; }
      seen.set(key, items.length); items.push(it); added++;
    }
    infoDbs.push({ dbSource: `catalogue-${i + 1}`, assets: added, modified: new Date(d.mtime).toISOString() });
  }
  if (!infoDbs.length) throw new Error(`could not read any catalogue database: ${skipped.map(s => s.reason).join('; ')}`);
  for (const it of items) it.lower = norm(it.name);
  return { sig, builtAt: Date.now(), items, dbs: infoDbs, skipped, truncated, newest: new Date(Math.max(...dbs.map(d => d.mtime))).toISOString() };
}
async function getIndex() {
  const dbs = listDbs(catalogueDir()), sig = signature(dbs);
  if (cache && cache.sig === sig) return cache;
  if (cache && Date.now() - cache.builtAt < REFRESH_MS()) return cache;
  if (!building) building = build(dbs, sig).then(c => (cache = c), e => { if (!cache) throw e; return cache; }).finally(() => { building = null; });
  return building;
}
export const resetCatalogueCache = () => { cache = null; };

// ---- searching ----
const norm = s => String(s).normalize('NFKC').toLowerCase();
function rank(it, q) {
  if (!q) return 5;
  if (norm(it.id) === q || (it.resourceId && norm(it.resourceId) === q)) return 0;
  if (it.lower === q) return 1;
  if (it.lower.startsWith(q)) return 2;
  if (it.lower.split(/[\s_\-.,:/()\[\]]+/).some(w => w.startsWith(q))) return 3;
  if (it.lower.includes(q)) return 4;
  return -1;
}
function downloaded(it, dir) {
  if (it.type === 'song') return null;           // song files in the cache are not named by anything in the catalogue
  for (const id of new Set([it.resourceId, it.id])) { if (!id || /[\\/]|^\.+$/.test(id)) continue; try { if (fs.statSync(path.join(dir, id)).isDirectory()) return true; } catch { /* not there */ } }
  return false;
}

export async function searchAssets({ query = '', type, limit = 20 } = {}) {
  if (type != null && !TYPES.includes(type)) throw new Error(`unknown type "${type}"; use one of: ${TYPES.join(', ')}`);
  const q = norm(String(query).trim());
  if (!q && !type) throw new Error('give a query, a type, or both');
  const lim = Math.min(100, Math.max(1, Math.floor(Number(limit) || 20)));
  const idx = await getIndex();
  const hits = [];
  for (const it of idx.items) { if (type && it.type !== type) continue; const r = rank(it, q); if (r >= 0) hits.push([r, it]); }
  hits.sort((a, b) => a[0] - b[0] || a[1].name.length - b[1].name.length || (a[1].lower < b[1].lower ? -1 : a[1].lower > b[1].lower ? 1 : 0));
  const dir = assetCacheDir();
  const results = hits.slice(0, lim).map(([, it]) => {
    const { lower, ...pub } = it;
    return { id: pub.id, resourceId: pub.resourceId, name: pub.name, type: pub.type, ...(pub.kind && { kind: pub.kind }), ...(pub.artist && { artist: pub.artist }),
      category: pub.category, isPro: pub.isPro, ...(pub.animated !== undefined && { animated: pub.animated }), ...(pub.imitatesVoice && { imitatesVoice: true }), ...(pub.needs && { needs: pub.needs }), downloaded: downloaded(it, dir), dbSource: pub.dbSource };
  });
  return {
    query, ...(type && { type }), total: hits.length, returned: results.length, results,
    catalogue: { note: 'Only what CapCut has cached on this computer: browse a category in CapCut to add more. Not an online search.', lastChange: idx.newest, indexedAt: new Date(idx.builtAt).toISOString(),
      assets: idx.items.length, databases: idx.dbs, ...(idx.skipped.length && { unreadable: idx.skipped }), ...(idx.truncated && { truncated: `index capped at ${MAX_ITEMS} assets` }) },
  };
}

// CapCut on macOS is sandboxed and writes paths in its container form (~/Library/Containers/<app>/Data/Movies/CapCut/...), as real entries do.
// When that container exists, a path under the plain ~/Movies/CapCut is written in that form; other locations are left alone.
function inContainer(p) {
  const plain = path.join(os.homedir(), 'Movies/CapCut'), boxed = path.join(os.homedir(), 'Library/Containers/com.lemon.lvoverseas/Data/Movies/CapCut');
  if (p.startsWith(plain + path.sep)) { try { if (fs.statSync(boxed).isDirectory()) return boxed + p.slice(plain.length); } catch { /* no container */ } }
  return p;
}
// ---- what CapCut has downloaded of one asset (read-only) ----
// The asset's folder is <cache>/<id>/<hash folder>/; an animation's own default length is setting.animation_duration (seconds) in extra.json.
// CC-063: a small cache file, read only when it really lies inside the cache folder (a link pointing outside is not followed) and is not bigger than `max` bytes
const MAX_ALGO_BYTES = 1024 * 1024;
function readInside(root, file, max) {
  const real = fs.realpathSync(file), top = fs.realpathSync(root);
  if (real !== top && !real.startsWith(top + path.sep)) throw new Error('outside the cache');
  if (fs.statSync(real).size > max) throw new Error('too large');
  return fs.readFileSync(real, 'utf8');
}
export function localAsset(id, dir = assetCacheDir()) {
  if (typeof id !== 'string' || !id || /[\\/]|^\.+$/.test(id)) return { downloaded: false };
  let subs; try { subs = fs.readdirSync(path.join(dir, id), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => ({ n: e.name, t: fs.statSync(path.join(dir, id, e.name)).mtimeMs })).sort((a, b) => b.t - a.t || (a.n < b.n ? -1 : 1)); } catch { return { downloaded: false }; }
  if (!subs.length) return { downloaded: false };
  const folder = inContainer(path.join(dir, id, subs[0].n));   // several version folders: the newest wins
  let defaultDurSec = null;
  try { const v = JSON.parse(fs.readFileSync(path.join(folder, 'extra.json'), 'utf8'))?.setting?.animation_duration; if (typeof v === 'number' && v > 0 && v < 3600) defaultDurSec = v; } catch { /* no default */ }
  const out = { downloaded: true, path: folder, defaultDurSec };
  try {   // CC-062: the settings of a video effect (effect_adjust_params: effect_key, default, min, max) and the markers of effects that need a person (face, body, AI)
    const x = JSON.parse(fs.readFileSync(path.join(dir, id, subs[0].n, 'extra.json'), 'utf8'));
    const list = Array.isArray(x?.setting?.effect_adjust_params) ? x.setting.effect_adjust_params : [];
    out.params = list.filter(p => p && typeof p.effect_key === 'string' && p.effect_key).map(p => ({ name: p.effect_key, default: typeof p.default === 'number' ? p.default : null, min: typeof p.min === 'number' ? p.min : null, max: typeof p.max === 'number' ? p.max : null }));
    out.markers = Object.keys(x || {}).concat(Object.keys(x?.setting || {}).map(k => 'setting.' + k)).filter(k => /beauty_face|beauty_body/i.test(k));
    if (Array.isArray(x?.setting?.audio_effect_parameters_change)) out.voiceParams = x.setting.audio_effect_parameters_change;   // CC-103
  } catch { /* no extra.json: the settings are unknown */ }
  try { const a = JSON.parse(readInside(dir, path.join(dir, id, subs[0].n, 'algorithmConfig.json'), MAX_ALGO_BYTES)); out.needs = needsOf((Array.isArray(a?.nodes) ? a.nodes : []).map(n => n && n.type).filter(t => typeof t === 'string')); } catch { /* no algorithm file */ }   // CC-063
  return out;
}

// Find one video effect by id or exact name. { found } or { none } or { ambiguous: [...] }. Effects of every kind share the catalogue type "effect".
export async function findEffect(query) {
  const q = norm(String(query).trim());
  const r = await searchAssets({ query, type: 'effect', limit: 100 });
  const exact = r.results.filter(a => norm(a.id) === q || (a.resourceId && norm(a.resourceId) === q) || norm(a.name) === q);
  const ids = new Map(exact.map(a => [a.resourceId || a.id, a]));
  if (ids.size === 1) return { found: [...ids.values()][0] };
  if (ids.size > 1) return { ambiguous: [...ids.values()].slice(0, 8).map(a => ({ id: a.id, name: a.name, category: a.category })) };
  return { none: true };
}

// Find one filter by id or exact name (CC-064). { found } or { none } or { ambiguous: [...] } or { isEffect: true } (the name is a video effect, not a filter).
export async function findFilter(query) {
  const q = norm(String(query).trim());
  const pick = r => r.results.filter(a => norm(a.id) === q || (a.resourceId && norm(a.resourceId) === q) || norm(a.name) === q);
  const exact = pick(await searchAssets({ query, type: 'filter', limit: 100 }));
  const ids = new Map(exact.map(a => [a.resourceId || a.id, a]));
  if (ids.size === 1) return { found: [...ids.values()][0] };
  if (ids.size > 1) return { ambiguous: [...ids.values()].slice(0, 8).map(a => ({ id: a.id, name: a.name, category: a.category })) };
  if (pick(await searchAssets({ query, type: 'effect', limit: 100 })).length) return { isEffect: true };
  return { none: true };
}

// Find one voice effect by id or exact name (CC-103). { found } or { none } or { ambiguous: [...] }.
export async function findVoiceEffect(query) {
  const q = norm(String(query).trim());
  const r = await searchAssets({ query, type: 'voice_effect', limit: 100 });
  const ids = new Map(r.results.filter(a => norm(a.id) === q || (a.resourceId && norm(a.resourceId) === q) || norm(a.name) === q).map(a => [a.resourceId || a.id, a]));
  if (ids.size === 1) return { found: [...ids.values()][0] };
  if (ids.size > 1) return { ambiguous: [...ids.values()].slice(0, 8).map(a => ({ id: a.id, name: a.name, category: a.category, imitatesVoice: !!a.imitatesVoice })) };
  return { none: true };
}

// Does the catalogue mark this voice as AI, cloned or user-made (in any of its databases)? Throws when the catalogue cannot be read.
export async function voiceImitates(resourceId) {
  return (await getIndex()).items.some(it => it.type === 'voice_effect' && it.imitatesVoice && (it.resourceId === resourceId || it.id === resourceId));
}

// Find one ready-made text effect by id or exact name (CC-084). { found } or { none } or { ambiguous: [...] }.
export async function findTextEffect(query) {
  const q = norm(String(query).trim());
  const r = await searchAssets({ query, type: 'text_effect', limit: 100 });
  const ids = new Map(r.results.filter(a => norm(a.id) === q || (a.resourceId && norm(a.resourceId) === q) || norm(a.name) === q).map(a => [a.resourceId || a.id, a]));
  if (ids.size === 1) return { found: [...ids.values()][0] };
  if (ids.size > 1) return { ambiguous: [...ids.values()].slice(0, 8).map(a => ({ id: a.id, name: a.name, category: a.category })) };
  return { none: true };
}

// Find one sticker by id or exact name (CC-091). { found } or { none } or { ambiguous: [...] }.
export async function findSticker(query) {
  const q = norm(String(query).trim());
  const r = await searchAssets({ query, type: 'sticker', limit: 100 });
  const ids = new Map(r.results.filter(a => norm(a.id) === q || (a.resourceId && norm(a.resourceId) === q) || norm(a.name) === q).map(a => [a.resourceId || a.id, a]));
  if (ids.size === 1) return { found: [...ids.values()][0] };
  if (ids.size > 1) return { ambiguous: [...ids.values()].slice(0, 8).map(a => ({ id: a.id, name: a.name, category: a.category })) };
  return { none: true };
}
// A downloaded sticker's folder. Which of CapCut's two asset caches holds stickers is not known (none was downloaded here): both are looked at.
export function localSticker(id) {
  const dir = assetCacheDir(), main = localAsset(id, dir);
  return main.downloaded ? main : localAsset(id, path.join(dir, '..', 'artistEffect'));
}

// Find one animation by id or exact name, optionally of one kind, among video animations or (family "text") text animations.
// { found } or { none } or { ambiguous: [...] } or { wrongKind } or { otherFamily } (only the other family has it).
export async function findAnimation(query, kind, family = 'video') {
  const q = norm(String(query).trim());
  const [mine, other] = family === 'text' ? ['text_animation', 'animation'] : ['animation', 'text_animation'];
  const matches = async type => (await searchAssets({ query, type, limit: 100 })).results.filter(a => norm(a.id) === q || (a.resourceId && norm(a.resourceId) === q) || norm(a.name) === q);
  const exact = await matches(mine);
  const right = kind ? exact.filter(a => a.kind === kind) : exact;
  if (right.length === 1) return { found: right[0] };
  if (right.length > 1) return { ambiguous: right.slice(0, 8).map(a => ({ id: a.id, name: a.name, kind: a.kind, category: a.category })) };
  if (exact.length) return { wrongKind: [...new Set(exact.map(a => a.kind))] };
  if ((await matches(other)).length) return { otherFamily: true };
  return { none: true };
}

// ---- songs and sounds (CC-107) ----
export const AUDIO_KINDS = ['song', 'sound'];
export const musicCacheDir = () => process.env.CAPCUT_MUSIC_CACHE_DIR || path.join(path.dirname(assetCacheDir()), 'music');
const publicAudio = (it, dir) => {
  const a = it.audio || {}, local = localSong(it.id, dir);
  return { id: it.id, name: it.name, kind: a.kind || 'song', ...(it.artist && { artist: it.artist }), ...(a.durationSec != null && { durationSec: a.durationSec }), ...(a.genres?.length && { genres: a.genres }), ...(a.tag && { tag: a.tag }),
    downloaded: local.downloaded,
    licence: { isPro: it.isPro, paidType: a.paidType, isCommerce: a.isCommerce, commercialScope: a.commercialScope,
      note: 'As the catalogue holds it: isPro is the paid_type (subscribe = CapCut Pro); isCommerce and commercialScope are CapCut\'s own flags and what their numbers mean is not documented. This is not a ruling on whether the music is safe to post.' },
    dbSource: it.dbSource };
};
// Symlinks: a cache file that is a symlink is followed (statSync), as CapCut itself would; only a listed path with a separator or dots is refused. The list is CapCut's own file and is trusted no further than that.
// Is the file of this song or sound in CapCut's music cache? CapCut lists it in <cache>/music/downLoadcfg under hex = md5(id) (read-only).
export function localSong(id, dir = musicCacheDir()) {
  if (typeof id !== 'string' || !id) return { downloaded: false };
  try {
    const list = JSON.parse(fs.readFileSync(path.join(dir, 'downLoadcfg'), 'utf8'))?.list;
    const hex = crypto.createHash('md5').update(id).digest('hex');
    const hits = (Array.isArray(list) ? list : []).filter(e => e && e.hex === hex && typeof e.path === 'string' && e.path && !/[\\/]|^\.+$/.test(e.path));
    for (const e of hits.reverse()) { const f = path.join(dir, e.path); if (fs.statSync(f).isFile()) return { downloaded: true, file: f, writtenPath: inContainer(f) }; }
  } catch { /* no list, or no file */ }
  return { downloaded: false };
}
export async function searchAudio({ query = '', kind, downloadedOnly = false, limit = 20 } = {}) {
  if (kind != null && kind !== 'any' && !AUDIO_KINDS.includes(kind)) throw new Error(`unknown kind "${kind}"; use song, sound or any`);
  const q = norm(String(query).trim());
  if (!q && kind == null && !downloadedOnly) throw new Error('give a query, a kind (song or sound), or downloadedOnly');
  const lim = Math.min(100, Math.max(1, Math.floor(Number(limit) || 20)));
  const idx = await getIndex(), dir = musicCacheDir();
  const hits = [];
  for (const it of idx.items) {
    if (it.type !== 'song') continue;
    if (kind && kind !== 'any' && it.audio?.kind !== kind) continue;
    let r = rank(it, q);
    if (r < 0 && it.artist && norm(it.artist).includes(q)) r = 6;
    if (r < 0) continue;
    if (downloadedOnly && !localSong(it.id, dir).downloaded) continue;
    hits.push([r, it]);
  }
  hits.sort((a, b) => a[0] - b[0] || a[1].name.length - b[1].name.length || (a[1].lower < b[1].lower ? -1 : a[1].lower > b[1].lower ? 1 : 0));
  const results = hits.slice(0, lim).map(([, it]) => publicAudio(it, dir));
  return { query, kind: kind || 'any', ...(downloadedOnly && { downloadedOnly: true }), total: hits.length, returned: results.length, results,
    catalogue: { note: 'Only what CapCut has cached on this computer: browse a category in CapCut to add more. Not an online search. Songs and sounds share one list; kind is our reading of the tag, genres and length.', lastChange: idx.newest, indexedAt: new Date(idx.builtAt).toISOString() } };
}
// One song or sound by id or exact name, for adding it. { found } or { none } or { ambiguous }. `found` has the public fields plus `file` and `writtenPath` when downloaded.
export async function findAudio(query, kind) {
  const q = norm(String(query).trim());
  const idx = await getIndex(), dir = musicCacheDir();
  const exact = idx.items.filter(it => it.type === 'song' && (!kind || kind === 'any' || it.audio?.kind === kind) && (norm(it.id) === q || (it.resourceId && norm(it.resourceId) === q) || it.lower === q));
  const ids = new Map(exact.map(it => [it.id, it]));
  if (ids.size === 1) { const it = [...ids.values()][0]; return { found: { ...publicAudio(it, dir), ...localSong(it.id, dir) } }; }
  if (ids.size > 1) return { ambiguous: [...ids.values()].slice(0, 8).map(it => ({ id: it.id, name: it.name, kind: it.audio?.kind, artist: it.artist })) };
  return { none: true };
}

// ---- is one asset usable here? (CC-012) ----
// Looks an id up (either id the catalogue holds: id or resourceId) and says what this computer knows: downloaded (its folder is in CapCut's cache,
// or for a song its file is listed in the music cache), Pro (the catalogue's is_vip / paid_type), or nothing. Read-only; nothing is downloaded.
// status: "pro" when the catalogue marks it Pro (downloaded says whether it is on this computer), else "downloaded", "not_downloaded", or "unknown" (neither in the catalogue nor in the cache).
// An asset whose folder is in the cache but that the catalogue does not list is "downloaded" with isPro null (the cache cannot say).
const probeCache = id => (localAsset(id).downloaded || localSticker(id).downloaded || localSong(id).downloaded);
function matchStatus(it, dir) {
  const dl = it.type === 'song' ? localSong(it.id).downloaded : it.type === 'sticker' ? localSticker(it.resourceId || it.id).downloaded || downloaded(it, dir) : downloaded(it, dir);
  return { id: it.id, resourceId: it.resourceId, name: it.name, type: it.type, category: it.category, isPro: it.isPro, downloaded: dl, status: it.isPro === true ? 'pro' : dl ? 'downloaded' : 'not_downloaded', dbSource: it.dbSource };
}
export async function checkAsset(assetId, { type } = {}) {
  if (typeof assetId !== 'string' || !assetId.trim() || assetId.length > 200) throw new Error('assetId must be a non-empty text (an asset id, as capcut_search_assets shows it)');
  if (type != null && !TYPES.includes(type)) throw new Error(`unknown type "${type}"; use one of: ${TYPES.join(', ')}`);
  const q = norm(assetId.trim()), idx = await getIndex(), dir = assetCacheDir();
  const matches = idx.items.filter(it => (!type || it.type === type) && (norm(it.id) === q || (it.resourceId && norm(it.resourceId) === q))).slice(0, 10).map(it => matchStatus(it, dir));
  const catalogue = { note: 'Only what CapCut has cached on this computer; an asset missing here may still exist online.', lastChange: idx.newest };
  if (matches.length) {
    const same = matches.every(m => m.status === matches[0].status);
    return { assetId, found: true, status: same ? matches[0].status : 'ambiguous', downloaded: matches.every(m => m.downloaded === matches[0].downloaded) ? matches[0].downloaded : null,
      isPro: matches.every(m => m.isPro === matches[0].isPro) ? matches[0].isPro : null, matches, catalogue };
  }
  const inCache = !type && probeCache(assetId.trim());
  return { assetId, found: false, status: inCache ? 'downloaded' : 'unknown', downloaded: inCache ? true : null, isPro: null, matches: [],
    note: inCache ? 'Not in the cached catalogue, but its folder is in CapCut\'s cache; whether it is Pro is not known.' : 'Not in the cached catalogue and not in CapCut\'s cache: browse its category in CapCut and check again.', catalogue };
}
