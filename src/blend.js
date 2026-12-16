// The blend modes of the installed CapCut app (CC-041). The list is read from the app itself, never typed in here:
// <app>/Contents/Resources/MixMode/MixMode.json names each mode (nameId, effectId, resourceId, path of its folder) and the app's
// English strings (<app>/Contents/Resources/po/en.po) give the label the panel shows for each nameId. Read-only.
// CAPCUT_MIXMODE_DIR (the MixMode folder) replaces the standard place; CAPCUT_PO_FILE the strings file.
import fs from 'fs';
import path from 'path';

const MAC_RESOURCES = '/Applications/CapCut.app/Contents/Resources';
const norm = s => String(s).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const humanize = id => { const t = String(id).replace(/_/g, ' ').trim(); return t.charAt(0).toUpperCase() + t.slice(1); };

function poLabels(file, wanted) {
  let text; try { text = fs.readFileSync(file, 'utf8'); } catch { return new Map(); }
  const out = new Map(), re = /^msgid "([^"\n]*)"\r?\nmsgstr "([^"\n]*)"/gm;
  let m; while ((m = re.exec(text))) if (wanted.has(m[1]) && m[2] && !out.has(m[1])) out.set(m[1], m[2]);
  return out;
}

// [{ name, nameId, effectId, resourceId, path (as CapCut writes it into a mix_mode material) }] in the app's order
export function blendModes() {
  const dir = process.env.CAPCUT_MIXMODE_DIR || path.join(MAC_RESOURCES, 'MixMode');
  let list;
  try { list = JSON.parse(fs.readFileSync(path.join(dir, 'MixMode.json'), 'utf8')).resourceList; } catch (e) { throw new Error(`cannot read the blend modes of the CapCut app (${path.join(dir, 'MixMode.json')}): ${e.code || e.message}`); }
  if (!Array.isArray(list) || !list.length) throw new Error('the CapCut app lists no blend modes (MixMode.json is empty or not as expected)');
  const entries = list.filter(r => r && typeof r.nameId === 'string' && typeof r.path === 'string' && r.path);
  const po = poLabels(process.env.CAPCUT_PO_FILE || path.join(dir, '..', 'po', 'en.po'), new Set(entries.map(r => r.nameId)));
  // CapCut writes the folder as <app>/Contents/MacOS/../Resources/MixMode/<path>
  const root = process.env.CAPCUT_MIXMODE_DIR ? dir : '/Applications/CapCut.app/Contents/MacOS/../Resources/MixMode';
  return entries.map(r => ({ name: po.get(r.nameId) || humanize(r.nameId), nameId: r.nameId, effectId: String(r.effectId ?? ''), resourceId: String(r.resourceId ?? ''), path: `${root}/${r.path}` }));
}
export const blendNames = modes => modes.map(m => m.name);

// the mode the caller named (label, nameId, effect id or resource id; case, spaces and punctuation ignored), or throws listing the valid ones
export function findBlendMode(modes, query) {
  const q = norm(query);
  const hit = q && modes.find(m => [m.name, m.nameId, m.effectId, m.resourceId].some(x => x && norm(x) === q));
  if (!hit) throw new Error(`unknown blend mode ${JSON.stringify(query)}; the installed CapCut offers: ${blendNames(modes).join(', ')} (or null / "normal" to remove it)`);
  return hit;
}
