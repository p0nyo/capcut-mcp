// CC-012: which library assets (effects, filters, transitions, animations, stickers, text effects, voice effects, songs, sounds) a project
// refers to, and whether each is downloaded, Pro or unknown on this computer. Read-only; the lookups are checkAsset (catalogue.js).
import fs from 'fs';
import { checkAsset } from './catalogue.js';

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const text = v => typeof v === 'string' && v.trim() ? v.trim() : null;
const MAX_ASSETS = 300, MAX_LISTED = 8;
const KINDS = [['video_effects', 'effect'], ['filters', 'filter'], ['transitions', 'transition'], ['audio_effects', 'voice effect'], ['stickers', 'sticker'], ['masks', 'mask']];

// The library assets the content refers to: [{ ids, kind, name, paths }] (one per distinct first id). Materials without an id of CapCut's (your own media, plain text) are skipped.
export function libraryRefs(content) {
  const out = new Map();
  const add = (kind, m, ids) => {
    ids = [...new Set(ids.map(text).filter(Boolean))];
    if (!ids.length) return;
    const e = out.get(ids[0]) || out.set(ids[0], { ids, kind, name: text(m.name) || text(m.title) || '', paths: new Set() }).get(ids[0]);
    if (text(m.path)) e.paths.add(m.path);
  };
  const mats = isObj(content?.materials) ? content.materials : {};
  for (const [key, kind] of KINDS) for (const m of Array.isArray(mats[key]) ? mats[key] : []) if (isObj(m)) add(kind, m, [m.effect_id, m.resource_id, m.sticker_id]);
  for (const m of Array.isArray(mats.effects) ? mats.effects : []) if (isObj(m) && (m.type === 'text_effect' || m.type === 'text_shape')) add(m.type === 'text_effect' ? 'text effect' : 'text bubble', m, [m.effect_id, m.resource_id]);
  for (const m of Array.isArray(mats.audios) ? mats.audios : []) if (isObj(m) && (m.type === 'music' || m.type === 'sound')) add(m.type === 'music' ? 'song' : 'sound', m, [m.music_id, m.effect_id]);
  for (const g of Array.isArray(mats.material_animations) ? mats.material_animations : []) for (const a of Array.isArray(g?.animations) ? g.animations : []) if (isObj(a)) add('animation', a, [a.id, a.resource_id]);
  return [...out.values()];
}

// Check every reference. Returns { checked, downloaded, notDownloaded, pro, unknown, warnings: [...] }. Never throws: a catalogue that cannot be read is one warning.
export async function projectAssetReport(content) {
  const refs = libraryRefs(content);
  if (!refs.length) return { checked: 0, downloaded: 0, notDownloaded: 0, pro: 0, unknown: 0, ambiguous: 0, warnings: [] };
  const rep = { checked: 0, downloaded: 0, notDownloaded: 0, pro: 0, unknown: 0, ambiguous: 0, warnings: [] }, miss = [], pro = [], unk = [], amb = [];
  const label = r => `${r.kind} "${r.name || r.ids[0]}" (${r.ids[0]})`;
  const onDisk = r => [...r.paths].some(p => { try { return fs.existsSync(p); } catch { return false; } });
  let catalogueError = null, unchecked = 0;     // a catalogue that cannot be read: assets whose own file exists are still downloaded, the rest cannot be checked
  for (const r of refs.slice(0, MAX_ASSETS)) {
    let res = null;
    if (!catalogueError) {
      try { for (const id of r.ids) { const x = await checkAsset(id); if (!res || x.found) res = x; if (x.found) break; } }
      catch (e) { catalogueError = String(e.message).split('\n')[0].slice(0, 200); }
    }
    let status = res ? res.status : 'unknown';
    if ((status === 'not_downloaded' || status === 'unknown') && onDisk(r)) status = 'downloaded';
    rep.checked++;
    if (!res && status !== 'downloaded') { unchecked++; continue; }
    if (status === 'pro') { rep.pro++; pro.push(label(r)); }
    else if (status === 'not_downloaded') { rep.notDownloaded++; miss.push(label(r)); }
    else if (status === 'ambiguous') { rep.ambiguous++; amb.push(label(r)); }
    else if (status === 'unknown') { rep.unknown++; unk.push(label(r)); }
    else rep.downloaded++;
  }
  if (unchecked) rep.warnings.push(`asset availability was not checked for ${unchecked} asset(s): ${catalogueError}`);
  const list = a => a.slice(0, MAX_LISTED).join(', ') + (a.length > MAX_LISTED ? ` and ${a.length - MAX_LISTED} more` : '');
  if (miss.length) rep.warnings.push(`${miss.length} asset(s) are not downloaded in CapCut: ${list(miss)}. Whether CapCut fetches a missing asset when it opens the project is not known (CC-013); nothing here downloads it`);
  if (pro.length) rep.warnings.push(`${pro.length} asset(s) are CapCut Pro assets: ${list(pro)}. The catalogue marks them as needing CapCut Pro (what CapCut does without it is not checked)`);
  if (amb.length) rep.warnings.push(`${amb.length} asset(s) were found in the catalogue under several kinds with different states (downloaded / Pro), so they are not judged: ${list(amb)}. Check them with capcut_check_asset`);
  if (unk.length) rep.warnings.push(`${unk.length} asset(s) could not be checked (not in the cached catalogue or CapCut's asset cache): ${list(unk)}`);
  if (refs.length > MAX_ASSETS) rep.warnings.push(`only the first ${MAX_ASSETS} of ${refs.length} assets were checked`);
  return rep;
}
