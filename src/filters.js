// Filters (CC-064): the pure parts. UNLIKE effects, NO real project on this computer holds a filter (53 timeline files read-only: no
// `materials.filters` entry, no track of type "filter", no clip-attached filter; 98 filters are in the catalogue and none is downloaded).
// Every layout below therefore follows the app's own schema and the effect layout (CC-062) and is UNVERIFIED in CapCut:
//  - a filter is one `materials.filters` entry, type "filter" (an effect is `video_effects`, type "video_effect": the two are never mixed).
//  - on its own track: a track {type "filter", flag 0, attribute 0} holds clips whose material_id is the filter, material apply_target_type 2.
//  - on one clip: the id is in the clip's extra_material_refs, material apply_target_type 0, render_index 11000, no clip of its own.
//  - strength: the UI shows 0..100. Evidence: real video effects keep their slider in `adjust_params` [{ name, value, default_value }] and the material's own `value` stays 1;
//    the 5 downloaded filter assets in CapCut's effect cache have extra.json setting.effect_adjust_params [{ effect_key "effects_adjust_filter", min 0, max 1, default 1 }].
//    So the strength is written as adjust_params [{ name "effects_adjust_filter", value strength / 100, default_value 1 }] and `value` stays 1. No real project holds a filter,
//    so this is still UNVERIFIED in CapCut. A legacy filter with only `value` (no such adjust_params entry) is read by its `value`. 100 is used when none is given (the asset's default).
import { buildSegment } from './effects.js';
export { buildSegment };
export const RENDER_BASE = 11000;
export const PARAM = 'effects_adjust_filter';

// strength as the caller gives it (0..100) -> the stored `value` (0..1); anything else is refused
export function strengthToValue(strength) {
  if (typeof strength !== 'number' || !Number.isFinite(strength)) throw new Error('strength must be a number from 0 to 100');
  if (strength < 0 || strength > 100) throw new Error(`strength ${strength} is outside 0 to 100`);
  return Math.round(strength * 1e6) / 1e8;
}
// the stored value -> strength 0..100 (null when the stored value is not a number)
export const valueToStrength = v => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100 * 1e6) / 1e6 : null);

// the stored strength (0..1) of a filter material: its adjust_params entry, else (an older layout) its own `value`; null when neither is a number
export function filterValue(m) {
  const p = (Array.isArray(m?.adjust_params) ? m.adjust_params : []).find(x => x && x.name === PARAM);
  if (p) return typeof p.value === 'number' && Number.isFinite(p.value) ? p.value : null;
  return typeof m?.value === 'number' && Number.isFinite(m.value) ? m.value : null;
}
export const filterStrength = m => valueToStrength(filterValue(m));
// adjust_params with the strength entry set (other entries kept); `def` is the asset's default for a new entry
export function withStrength(list, value, def = 1) {
  const cur = Array.isArray(list) ? list.filter(p => p && typeof p.name === 'string') : [];
  if (cur.some(p => p.name === PARAM)) return cur.map(p => (p.name === PARAM ? { ...p, value } : p));
  return [...cur, { name: PARAM, value, default_value: def }];
}

const MAT_BASE = { type: 'filter', sub_type: 0, bind_segment_id: '', value: 1, platform: 'all', source_platform: 1, version: '', item_effect_type: 0, time_range: null, apply_time_range: null,
  formula_id: '', request_id: '', common_keyframes: [], algorithm_artifact_path: '', sdk_extra: '' };
// the material of a new filter. `template`: a materials.filters entry of this project (same filter) whose other fields are kept.
export function buildFilterMaterial(asset, { onClip, renderIndex, value }) {
  const range = (asset.params || []).find(p => p.name === PARAM);
  if (range && ((typeof range.min === 'number' && value < range.min) || (typeof range.max === 'number' && value > range.max))) throw new Error(`strength ${valueToStrength(value)} is outside the range this filter gives (${range.min * 100} to ${range.max * 100})`);
  const base = asset.template ? JSON.parse(JSON.stringify(asset.template)) : { ...JSON.parse(JSON.stringify(MAT_BASE)), effect_id: asset.effectId, resource_id: asset.resourceId, name: asset.name, path: asset.path,
    category_id: asset.categoryId || '', category_name: asset.categoryName || '' };
  return { ...base, type: 'filter', bind_segment_id: '', apply_target_type: onClip ? 0 : 2, render_index: onClip ? renderIndex : 0, track_render_index: 0, value: 1,
    adjust_params: withStrength(base.adjust_params, value, typeof range?.default === 'number' ? range.default : 1) };
}
