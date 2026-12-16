// Ready-made text effects and bubbles (CC-084): the pure data side. The clip edits are in core.js (setTextEffect, setTextBubble).
// A text effect, as real projects store it: two identical materials.effects entries of type text_effect (one id), listed twice
// by the clip, and in every style range of the text an effectStyle { path, id } plus a texture fill taken from the asset's
// effectStyle.json. A bubble is a materials.effects entry of type text_shape; no real example was available, so its layout
// (one material, listed once, the text styles untouched) is UNVERIFIED.
import fs from 'node:fs';
import path from 'node:path';

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const norm = s => s.normalize('NFKC').toLowerCase();

// The effects or bubbles this timeline already has that match `query` (id, effect_id, resource_id or name), one per asset.
export function projectAssets(content, type, query) {
  const q = norm(String(query).trim()), out = new Map();
  for (const m of content.materials?.effects || []) {
    if (!isObj(m) || m.type !== type || !(m.resource_id || m.effect_id)) continue;
    if ([m.id, m.effect_id, m.resource_id, m.name].some(x => typeof x === 'string' && norm(x) === q)) out.set(m.resource_id || m.effect_id, m);
  }
  return [...out.values()];
}

// The texture fill a text of this timeline already has for effect material `m`, or null.
export function projectFill(content, m) {
  for (const t of content.materials?.texts || []) {
    let c; try { c = JSON.parse(t.content); } catch { continue; }
    for (const st of Array.isArray(c?.styles) ? c.styles : []) {
      if (st?.effectStyle?.id === m.effect_id && st.fill?.content?.render_type === 'texture') return structuredClone(st.fill);
    }
  }
  return null;
}

// The texture fill described by the effectStyle.json of a downloaded asset folder, or null when it does not describe one
// whose picture is there (only texture fills have a real example).
export function folderFill(folder) {
  if (typeof folder !== 'string' || !folder) return null;
  let c; try { c = JSON.parse(fs.readFileSync(path.join(folder, 'effectStyle.json'), 'utf8'))?.fill?.content; } catch { return null; }
  const t = c?.texture;
  if (c?.render_type !== 'texture' || !isObj(t) || typeof t.path !== 'string' || !t.path || path.isAbsolute(t.path) || t.path.split(/[\\/]/).includes('..')) return null;
  if (!fs.existsSync(path.join(folder, t.path))) return null;
  return { content: { texture: { range: typeof t.range === 'number' ? t.range : 0, angle: typeof t.angle === 'number' ? t.angle : 0, path: `${folder}/${t.path}` }, render_type: 'texture' } };
}

// A new text effect material with the fields real projects hold, for an asset found in the catalogue.
export const textEffectMaterial = ({ effectId, name, path: folder, categoryName }) => ({
  id: '', effect_id: effectId, resource_id: effectId, third_resource_id: '0', name, report_name: '', type: 'text_effect', sub_type: 'none', path: folder, value: 1,
  visible: true, item_effect_type: 0, category_id: '', category_name: categoryName || '', category_key: '', sub_category_id: '', sub_category_name: '', platform: 'all',
  apply_target_type: 0, source_platform: 1, version: '', adjust_params: [], time_range: null, formula_id: '', enable_skin_tone_correction: false, algorithm_artifact_path: '',
  intensity_key: '', face_adjust_params: [], exclusion_group: [], panel_id: '', bloom_params: null, request_id: '',
  color_match_info: { target_feature_path: '', source_feature_path: '', target_image_path: '' }, multi_language_current: '', lumi_hub_path: '', covering_relation_change: 0,
  beauty_face_auto_preset_id: '', beauty_body_auto_preset_id: '', beauty_face_auto_retouch_info: { face_id: [], beauty_face_auto_retouch_id: '' }, smart_color_mode: 0,
  is_from_intelligent_quality: false,
});
