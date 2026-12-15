// Find the font file for style.font: an absolute path, or a name looked up in (1) the font files of this computer and the
// CapCut app, then (2) CapCut's font catalogue (type "font", capcut_search_assets) where CapCut has downloaded the font.
// Read-only. Returns { path, id, name, source } (id is CapCut's resource id for a downloaded font, "" otherwise), or throws an
// error that says everything that was searched.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { searchAssets, assetCacheDir } from './catalogue.js';

const EXT = /\.(ttf|otf|ttc)$/i;
const MAX_FILES = 30000, MAX_DEPTH = 4;
// CAPCUT_FONT_DIRS (folders separated like PATH) replaces the standard places
export function fontDirs() {
  if (process.env.CAPCUT_FONT_DIRS) return process.env.CAPCUT_FONT_DIRS.split(path.delimiter).filter(Boolean);
  if (process.platform === 'win32') return [path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts'), path.join(os.homedir(), 'AppData/Local/Microsoft/Windows/Fonts')];
  return ['/System/Library/Fonts', '/System/Library/Fonts/Supplemental', '/Library/Fonts', path.join(os.homedir(), 'Library/Fonts'), '/Applications/CapCut.app/Contents/Resources/Font'];
}
const norm = s => String(s).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
function listFonts(dir, out = [], depth = 0) {
  if (out.length >= MAX_FILES || depth > MAX_DEPTH) return out;
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) listFonts(p, out, depth + 1);
    else if (e.isFile() && EXT.test(e.name)) out.push(p);
  }
  return out;
}
// the one match among `names` ([{ key (normalised), label, value }]) for `want`: exact, or (exact=false) a single partial match
function pick(names, want, what, exact) {
  const hit = names.filter(n => exact ? n.key === want : n.key.includes(want));
  return hit.length ? unique(hit, what, want) : null;
}
function unique(list, what, want) {
  const byValue = [...new Map(list.map(n => [n.value, n])).values()];
  if (byValue.length === 1) return byValue[0];
  throw new Error(`more than one ${what} matches the font name; use the exact file name or an absolute path. Matches: ${byValue.slice(0, 8).map(n => n.label).join(', ')}${byValue.length > 8 ? `, ... (${byValue.length} in all)` : ''}`);
}
// a trailing style word of a file-style name ("Montserrat-Regular" -> "montserrat")
const STYLE_TAIL = /(regular|bold|italic|oblique|light|medium|semibold|extrabold|black|thin|book|roman|mt|ps)+$/;
// the first bytes of a font file: TrueType, "true", TrueType collection or OpenType (CFF)
function checkMagic(p) {
  let fd, b = Buffer.alloc(4), n = 0;
  try { fd = fs.openSync(p, 'r'); n = fs.readSync(fd, b, 0, 4, 0); } catch { throw new Error(`font file cannot be read: ${p}`); } finally { if (fd !== undefined) fs.closeSync(fd); }
  const t = b.toString('latin1');
  if (n !== 4 || !(b.equals(Buffer.from([0, 1, 0, 0])) || ['true', 'ttcf', 'OTTO'].includes(t))) throw new Error(`not a font file (its first bytes are not TrueType/OpenType): ${p}`);
  return p;
}
function checkFile(p) {
  let st; try { st = fs.statSync(p); } catch { throw new Error(`font file not found: ${p}`); }
  if (!st.isFile()) throw new Error(`font path is not a file: ${p}`);
  if (!EXT.test(p)) throw new Error(`font file must be .ttf, .otf or .ttc: ${p}`);
  return checkMagic(p);
}

export async function resolveFont(name) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('font must be a name or an absolute file path');
  if (path.isAbsolute(name) || /^[a-z]:[\\/]/i.test(name)) { const p = checkFile(name); return { path: p, id: '', name: path.basename(p), source: 'file' }; }
  const want = norm(name);
  if (!want) throw new Error(`font name has no letters or digits: ${JSON.stringify(name)}`);
  const searched = [];
  // 1. font files of this computer and the CapCut app
  const dirs = fontDirs(), files = dirs.flatMap(d => listFonts(d));
  searched.push(`${files.length} font file(s) in ${dirs.join(', ')}`);
  const localList = files.map(f => ({ key: norm(path.basename(f).replace(EXT, '')), label: path.basename(f), value: f }));
  // 2. CapCut's catalogue: only fonts it has downloaded can be used
  let catList = [], listedList = [], catErr = null, catInfo = '';
  try {
    const r = await searchAssets({ query: name, type: 'font', limit: 100 });
    const have = r.results.map(h => { const id = h.resourceId || h.id; return { h, id, file: /[\\/]|^\.+$/.test(id) ? null : listFonts(path.join(assetCacheDir(), id))[0] }; });
    const keyed = list => list.map(x => ({ key: norm(x.h.name), label: `${x.h.name} (${x.id})`, value: x.id, x }));
    catList = keyed(have.filter(x => x.file)); listedList = keyed(have);
    catInfo = r.results.length ? `${r.total} font(s) mention it but none matches` : 'no font with that name';
  } catch (e) { catErr = e; }
  const L = (n, partial) => ({ path: n.value, id: '', name: path.basename(n.value), source: 'computer', ...(partial && { partial: path.basename(n.value) }) });
  const C = (n, partial) => ({ path: n.x.file, id: n.x.id, name: n.x.h.name, source: 'catalogue', ...(partial && { partial: n.x.h.name }) });
  // an exact name beats a partial one, whichever source it is in; a partial or style-stripped match is reported ("matched")
  const stages = [
    () => { const n = pick(localList, want, 'installed font', true); return n && L(n); },
    () => { const n = pick(catList, want, 'downloaded catalogue font', true); return n && C(n); },
    () => { const n = pick(localList, want, 'installed font', false); return n && L(n, true); },
    () => { const n = pick(catList, want, 'downloaded catalogue font', false); return n && C(n, true); },
    () => { const w2 = want.replace(STYLE_TAIL, ''); if (!w2 || w2 === want) return null; const n = pick(localList, w2, 'installed font', true); if (n) return L(n, true); const m = pick(catList, w2, 'downloaded catalogue font', true); return m && C(m, true); },
  ];
  for (const st of stages) { const f = st(); if (f) { checkMagic(f.path); return { ...f, asked: name }; } }
  if (catErr) { searched.push(`CapCut's font catalogue: unavailable (${catErr.message})`); }
  else {
    let listed = null; try { listed = pick(listedList, want, 'catalogue font', true) || pick(listedList, want, 'catalogue font', false); } catch (e) { throw e; }
    searched.push(listed ? `CapCut's font catalogue: "${listed.x.h.name}" is listed but not downloaded (open it once in CapCut's text panel to download it)` : `CapCut's font catalogue: ${catInfo}`);
  }
  throw new Error(`font ${JSON.stringify(name)} not found. Searched: ${searched.join('; ')}. Use the exact name of an installed font or a downloaded CapCut font, or give an absolute path to a .ttf/.otf file`);
}
