// Saved text styles: one small JSON file per style in a folder of this tool's own (never inside CapCut's folders).
//
// A file holds the look of one text clip and nothing else: the visual fields of the text material (PRESET_MATERIAL_KEYS), the
// first style range without its range and text effect, the text effect (its materials under local ids "fx-1", ...) if the clip
// had one, and the font (path, CapCut resource id, file name). It never holds the text, project names, project paths or ids.
// The only paths in it are the font file and the text effect's files in CapCut's cache; a path inside the user's home folder is
// written as "~/..." and expanded again when the style is used.
// Files are read strictly: a size cap, a schema number, only known keys, and nothing in them is ever executed.
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { DRAFTS_DIR, PRESET_MATERIAL_KEYS } from './core.js';

export const SCHEMA = 1, KIND = 'capcut-mcp-text-style';
export const MAX_FILE_BYTES = 256 * 1024, MAX_STYLES = 500, MAX_NAME = 40;
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---- names ----
export function checkName(name) {
  if (typeof name !== 'string') throw new Error('the style name must be text');
  if (!/^[A-Za-z0-9][A-Za-z0-9 _-]*$/.test(name) || name.length > MAX_NAME || name.endsWith(' ') || name.includes('  ')) throw new Error(`invalid style name ${JSON.stringify(name.length > 60 ? name.slice(0, 60) + '...' : name)}: use 1 to ${MAX_NAME} letters (A-Z), digits, dash, underscore or single spaces, starting with a letter or digit`);
  if (BAD_KEYS.has(name.toLowerCase()) || RESERVED.test(name)) throw new Error(`the style name ${JSON.stringify(name)} is reserved; choose another`);
  return name;
}
// names that differ only in case are the same style (the file name is lower case, so they cannot collide on a case-insensitive disk)
const fileOf = name => `${checkName(name).toLowerCase()}.json`;

// ---- the folder ----
export function styleDir() {
  const env = process.env.CAPCUT_STYLE_DIR;
  if (env !== undefined && !path.isAbsolute(env)) throw new Error('CAPCUT_STYLE_DIR must be an absolute path');
  const dir = path.resolve(env || path.join(os.homedir(), '.capcut-mcp', 'text-styles'));
  // the real place: the nearest existing parent is resolved, so a link into a CapCut folder is seen for what it is
  let real = dir, rest = '';
  for (;;) { try { real = path.join(fs.realpathSync(real), rest); break; } catch { const up = path.dirname(real); if (up === real) break; rest = path.join(path.basename(real), rest); real = up; } }
  const inside = (a, b) => { const r = path.relative(b, a); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
  let realDrafts = path.resolve(DRAFTS_DIR); try { realDrafts = fs.realpathSync(realDrafts); } catch {}
  const bad = d => d.split(/[\\/]/).some(p => /^(capcut|com\.lveditor\.draft)$/i.test(p)) || inside(d, path.resolve(DRAFTS_DIR)) || inside(d, realDrafts);
  if (bad(dir) || bad(real)) throw new Error(`the style folder must not be inside CapCut's folders: ${dir}`);
  return dir;
}
function ensureDir() {
  const dir = styleDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`the style folder is not a folder: ${dir}`);
  if (process.platform !== 'win32') {   // a folder of ours is made private; one that is not ours and writable by others is refused
    if (st.uid === process.getuid()) { if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700); }
    else if (st.mode & 0o022) throw new Error(`the style folder belongs to someone else and others can write to it: ${dir}`);
  }
  return dir;
}

// ---- home folder token ----
const home = () => os.homedir();
const compactStr = s => { const h = home(); return h && (s.startsWith(h + '/') || s.startsWith(h + '\\')) ? '~' + s.slice(h.length) : s; };
const expandStr = s => (s.startsWith('~/') || s.startsWith('~\\') ? home() + s.slice(1) : s);
const mapStrings = (v, f) => { if (typeof v === 'string') return f(v); if (Array.isArray(v)) return v.map(x => mapStrings(x, f)); if (isObj(v)) { const o = {}; for (const k of Object.keys(v)) o[k] = mapStrings(v[k], f); return o; } return v; };

// ---- validation (strict; used on every file that is read) ----
function deepCheck(v, what, depth = 0) {
  if (depth > 14) throw new Error(`${what} is nested too deeply`);
  if (typeof v === 'string') { if (v.length > 4000) throw new Error(`${what} has a very long text`); return; }
  if (v === null || typeof v === 'number' || typeof v === 'boolean') { if (typeof v === 'number' && !Number.isFinite(v)) throw new Error(`${what} has a number that is not finite`); return; }
  if (Array.isArray(v)) { if (v.length > 400) throw new Error(`${what} has a very long list`); v.forEach(x => deepCheck(x, what, depth + 1)); return; }
  if (isObj(v)) { for (const k of Object.keys(v)) { if (BAD_KEYS.has(k)) throw new Error(`${what} has the forbidden key ${JSON.stringify(k)}`); deepCheck(v[k], what, depth + 1); } return; }
  throw new Error(`${what} has a value of an unknown kind`);
}
const onlyKeys = (o, keys, what) => { for (const k of Object.keys(o)) if (!keys.includes(k)) throw new Error(`${what} has an unknown key ${JSON.stringify(k.slice(0, 40))}`); };
// Returns the style cleaned to its known parts (home paths expanded), or throws a short reason. `expectName` is the name the file is stored under.
export function validatePreset(o, expectName) {
  if (!isObj(o)) throw new Error('not a style file (the top level is not an object)');
  if (o.kind !== KIND) throw new Error('not a capcut-mcp text style file');
  if (o.schema !== SCHEMA) throw new Error(typeof o.schema === 'number' && o.schema > SCHEMA ? `made by a newer version (schema ${o.schema}); this version reads schema ${SCHEMA}` : `unknown schema ${JSON.stringify(o.schema)}`);
  onlyKeys(o, ['schema', 'kind', 'name', 'savedAt', 'material', 'style', 'effect', 'font'], 'the file');
  checkName(o.name);
  if (expectName !== undefined && o.name.toLowerCase() !== expectName.toLowerCase()) throw new Error('the name inside the file does not match its file name');
  if (o.savedAt !== undefined && (typeof o.savedAt !== 'string' || o.savedAt.length > 40)) throw new Error('savedAt is not a date text');
  deepCheck(o, 'the file');
  if (!isObj(o.material) || !Object.keys(o.material).length) throw new Error('material is missing');
  onlyKeys(o.material, PRESET_MATERIAL_KEYS, 'material');
  if (!isObj(o.style)) throw new Error('style is missing');
  if ('range' in o.style || 'effectStyle' in o.style) throw new Error('style must not hold a range or a text effect');
  if (o.style.fill !== undefined && !isObj(o.style.fill)) throw new Error('style.fill is not an object');
  if (!isObj(o.font)) throw new Error('font is missing');
  onlyKeys(o.font, ['path', 'resourceId', 'name'], 'font');
  for (const k of ['path', 'resourceId', 'name']) if (typeof o.font[k] !== 'string') throw new Error(`font.${k} is not text`);
  let effect = null;
  if (o.effect !== null && o.effect !== undefined) {
    const e = o.effect;
    if (!isObj(e)) throw new Error('effect is not an object');
    onlyKeys(e, ['rootId', 'uses', 'materials', 'effectStyle', 'fill', 'useDefaultColor'], 'effect');
    if (typeof e.rootId !== 'string' || !Number.isInteger(e.uses) || e.uses < 1 || e.uses > 2) throw new Error('effect.rootId or effect.uses is wrong');
    if (!isObj(e.materials)) throw new Error('effect.materials is not an object');
    let n = 0, root = false;
    for (const [k, list] of Object.entries(e.materials)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) || BAD_KEYS.has(k)) throw new Error(`effect.materials has a bad key ${JSON.stringify(k.slice(0, 40))}`);
      if (!Array.isArray(list)) throw new Error(`effect.materials.${k} is not a list`);
      for (const m of list) { if (!isObj(m) || typeof m.id !== 'string' || !/^fx-[0-9]{1,3}$/.test(m.id)) throw new Error('an effect material has no local id (fx-N)'); if (++n > 20) throw new Error('the effect has too many materials'); if (m.id === e.rootId && m.type === 'text_effect') root = true; }
    }
    if (!root) throw new Error('effect.rootId names no text_effect material');
    for (const k of ['effectStyle', 'fill']) if (e[k] !== null && e[k] !== undefined && !isObj(e[k])) throw new Error(`effect.${k} is not an object`);
    if (e.useDefaultColor !== undefined && typeof e.useDefaultColor !== 'boolean') throw new Error('effect.useDefaultColor is not true or false');
    effect = e;
  }
  const out = { name: o.name, savedAt: o.savedAt, material: o.material, style: o.style, effect, font: o.font };
  return mapStrings(out, expandStr);
}

// ---- reading one file safely: a regular file (not a link) under the size cap ----
function readFile(file) {
  const st = fs.lstatSync(file);
  if (!st.isFile()) throw new Error('not a regular file');
  if (st.size > MAX_FILE_BYTES) throw new Error(`file is too large (${st.size} bytes; the limit is ${MAX_FILE_BYTES})`);
  const text = fs.readFileSync(file, 'utf8');
  try { return JSON.parse(text); } catch { throw new Error('not valid JSON'); }
}

// ---- tools ----
export function summarize(p) {
  const st = p.style || {}, m = p.material || {};
  const rgb = st.fill?.content?.solid?.color;
  const hex = Array.isArray(rgb) && rgb.length >= 3 ? '#' + rgb.slice(0, 3).map(n => Math.max(0, Math.min(255, Math.round(n * 255))).toString(16).padStart(2, '0')).join('') : (typeof m.text_color === 'string' && m.text_color) || undefined;
  const o = { name: p.name, font: p.font?.name || undefined, size: st.size ?? m.font_size, color: hex, bold: st.bold || undefined, italic: st.italic || undefined, textEffect: p.effect ? true : undefined, savedAt: p.savedAt };
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}
export function loadPreset(name) {
  const file = path.join(styleDir(), fileOf(name));
  let raw;
  try { fs.lstatSync(file); } catch { throw new Error(`no saved text style named ${JSON.stringify(name)} (see capcut_list_text_styles)`); }
  try { raw = readFile(file); return validatePreset(raw, name); } catch (e) { throw new Error(`the saved text style ${JSON.stringify(name)} cannot be used: ${e.message}`); }
}
export function listPresets() {
  const dir = styleDir(), styles = [], skipped = [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { if (e.code !== 'ENOENT') throw new Error(`the style folder cannot be read: ${e.message}`); }
  names = names.filter(n => n.toLowerCase().endsWith('.json')).sort();
  for (const n of names.slice(0, MAX_STYLES + 100)) {
    const stem = n.slice(0, -5);
    try {
      if (!/^[a-z0-9][a-z0-9 _-]*$/.test(stem)) throw new Error('not a style file name');
      styles.push(summarize(validatePreset(readFile(path.join(dir, n)), stem)));
    } catch (e) { skipped.push({ file: n.length > 80 ? n.slice(0, 77) + '...' : n, reason: e.message }); }
  }
  return { dir, total: styles.length, styles, ...(skipped.length && { skipped }), ...(names.length > MAX_STYLES + 100 && { note: `only the first ${MAX_STYLES + 100} files were read` }) };
}
// `captured` is capturePreset's result. Refuses an existing style unless overwrite is true.
export function savePreset(name, captured, { overwrite = false } = {}) {
  const dir = ensureDir(), file = path.join(dir, fileOf(name));
  const doc = { schema: SCHEMA, kind: KIND, name, savedAt: new Date().toISOString(), ...mapStrings(captured, compactStr) };
  validatePreset(JSON.parse(JSON.stringify(doc)), name);   // what is written must read back
  const data = JSON.stringify(doc, null, 2) + '\n';
  if (Buffer.byteLength(data) > MAX_FILE_BYTES) throw new Error(`the style is too large to save (${Buffer.byteLength(data)} bytes; the limit is ${MAX_FILE_BYTES})`);
  let exists = false;
  try { const st = fs.lstatSync(file); exists = true; if (!st.isFile()) throw new Error(`${path.basename(file)} in the style folder is not a regular file; it was left alone`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (exists && !overwrite) throw new Error(`a text style named ${JSON.stringify(name)} already exists; use overwrite: true to replace it, or another name`);
  if (!exists && fs.readdirSync(dir).filter(n => n.endsWith('.json')).length >= MAX_STYLES) throw new Error(`there are already ${MAX_STYLES} saved styles; delete some first`);
  const tmp = path.join(dir, `.${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
  try {
    if (overwrite) fs.renameSync(tmp, file);
    else { try { fs.linkSync(tmp, file); } catch (e) { throw e.code === 'EEXIST' ? new Error(`a text style named ${JSON.stringify(name)} already exists; use overwrite: true to replace it, or another name`) : e; } fs.unlinkSync(tmp); }   // link fails when the name exists: two creators cannot both win
  } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
  return { name, replaced: exists, summary: summarize(validatePreset(JSON.parse(data), name)) };
}
// Only a file that is one of ours (a regular file with a style name whose content says it is a capcut-mcp style) is removed.
export function deletePreset(name) {
  const file = path.join(styleDir(), fileOf(name));
  let st; try { st = fs.lstatSync(file); } catch { throw new Error(`no saved text style named ${JSON.stringify(name)}`); }
  if (!st.isFile()) throw new Error(`${path.basename(file)} is not a regular file; it was left alone`);
  let ours = false; try { ours = readFile(file).kind === KIND; } catch {}
  if (!ours) throw new Error(`${path.basename(file)} is not a file made by this tool (or is damaged), so it was left alone; delete it by hand if you want it gone`);
  fs.unlinkSync(file);
  return { name, deleted: true };
}
