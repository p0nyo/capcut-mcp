// Basic picture adjustments (CC-065): the pure parts.
// What 13 real projects (669 video clips, read-only survey; mirrored copies counted twice) and the installed app show:
//  - every video / image clip carries enable_adjust: true. A slider that has been touched is ONE `materials.effects` entry whose `type` is the
//    slider's own name (sharpen 10, clear 8, particle 8, fade 2, vignetting 2 were seen), listed once in the clip's extra_material_refs, after
//    speeds / placeholder_infos / video_effects and before hsl, mix_mode and canvases. Order seen: sharpen, clear, particle and sharpen, fade, vignetting.
//    All of them share ONE effect_id / resource_id / path: the app's combined adjust bundle in its effect cache (its adjustColor / sharpen /
//    clear / particle / vignetting features take "<name>_intensity"). `name` is "", `value` is the slider, adjust_params is [].
//  - the app's own libvideoeditor lists the same slots (brightness, contrast, saturation, sharpening, highlight, shadow, white, black, clear,
//    color_temperature, hue, fade, light_sensation, vignetting, particle, hsl, ...) and the bundle folders DefaultAdjustBundle/<type>[_vN] name the types.
//  - range: the bundle's own scripts clamp brightness, contrast, saturation, temperature, tint, highlight, shadow, light_sensation to -1..1 and
//    fade to 0..1, vignetting is declared Range {-1, 1}. sharpen / clear / particle (grain) are used as 0..1 (taken as 0..1, the safe part).
//  - every real value is 0 (no real project holds a touched slider), so "UI value = stored value * 100" is NOT proven: UNVERIFIED.
// HSL (CC-067) is a separate material (`materials.hsl`, listed right after the adjust effects, segment.enable_hsl): see hsl.js.
const K = 100;   // UI unit = stored value * 100
// UI name, stored type, version string (the highest DefaultAdjustBundle/<type>_vN folder; "" when none; only sharpen v1, particle v2, vignetting v1,
// clear "" and fade "" were seen in real projects), range in UI units, seen (type found in a real project)
export const ADJUSTS = [
  { name: 'brightness', type: 'brightness', version: 'v2', min: -100, max: 100 },
  { name: 'contrast', type: 'contrast', version: 'v3', min: -100, max: 100 },
  { name: 'saturation', type: 'saturation', version: 'v1', min: -100, max: 100 },
  { name: 'temperature', type: 'temperature', version: 'v3', min: -100, max: 100 },
  { name: 'tint', type: 'tone', version: 'v3', min: -100, max: 100 },
  { name: 'highlights', type: 'highlight', version: 'v1', min: -100, max: 100 },
  { name: 'shadows', type: 'shadow', version: 'v1', min: -100, max: 100 },
  { name: 'exposure', type: 'light_sensation', version: '', min: -100, max: 100 },
  { name: 'sharpen', type: 'sharpen', version: 'v1', min: 0, max: 100, seen: true },
  { name: 'clarity', type: 'clear', version: '', min: 0, max: 100, seen: true },
  { name: 'fade', type: 'fade', version: '', min: 0, max: 100, seen: true },
  { name: 'vignette', type: 'vignetting', version: 'v1', min: -100, max: 100, seen: true },
  { name: 'grain', type: 'particle', version: 'v2', min: 0, max: 100, seen: true },
];
export const ADJUST_NAMES = ADJUSTS.map(a => a.name);
export const ADJUST_TYPES = new Set(ADJUSTS.map(a => a.type));
const ALIASES = { highlight: 'highlights', shadow: 'shadows', temp: 'temperature', vignetting: 'vignette', clear: 'clarity', particle: 'grain', color_temperature: 'temperature' };
// the app's combined adjust bundle (the resource every real adjust entry names); a project that has one entry is the better source
export const BUNDLE_ID = '7501974767453474064';

export const byName = n => {
  const q = String(n).trim().toLowerCase().replace(/[\s-]+/g, '_');
  const name = ALIASES[q] || q;
  return ADJUSTS.find(a => a.name === name);
};
export const byType = t => ADJUSTS.find(a => a.type === t);
export const isAdjustMaterial = m => !!m && typeof m === 'object' && m.type !== undefined && ADJUST_TYPES.has(m.type) && !Array.isArray(m) && (m.name === '' || m.name === undefined);   // a named entry is some other effect that shares the type word
// UI value -> stored (rounded so that 33.3 is 0.333), and back
export const toStored = ui => Math.round(ui * 1e4) / (K * 1e4);
export const toUi = v => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * K * 1e6) / 1e6 : null);
export const adjustValue = m => toUi(m?.value);
export const inRange = (a, ui) => typeof ui === 'number' && Number.isFinite(ui) && ui >= a.min - 1e-9 && ui <= a.max + 1e-9;

// settings as the caller gave them -> [{ adj, ui }]; unknown names, non-numbers, out of range and doubles are refused
export function parseSettings(settings) {
  if (settings === undefined || settings === null) return [];
  if (typeof settings !== 'object' || Array.isArray(settings)) throw new Error(`settings must be an object like { "brightness": 20 }; names: ${ADJUST_NAMES.join(', ')}`);
  const out = [];
  for (const [k, v] of Object.entries(settings)) {
    const adj = byName(k);
    if (!adj) throw new Error(`unknown adjustment "${k}"; the names are: ${ADJUST_NAMES.join(', ')}`);
    if (out.some(o => o.adj === adj)) throw new Error(`"${adj.name}" is given twice`);
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`"${adj.name}" must be a finite number from ${adj.min} to ${adj.max}`);
    if (!inRange(adj, v)) throw new Error(`"${adj.name}" ${v} is outside ${adj.min} to ${adj.max}`);
    out.push({ adj, ui: v });
  }
  return out;
}
// reset: true (all), or a name / list of names -> null (nothing) or a list of adjusts (all = every one)
export function parseReset(reset) {
  if (reset === undefined || reset === null || reset === false) return null;
  if (reset === true) return ADJUSTS.slice();
  const list = Array.isArray(reset) ? reset : [reset];
  if (!list.length) throw new Error('reset must be true or a list of names');
  const out = [];
  for (const n of list) {
    if (typeof n !== 'string') throw new Error('reset must be true or a list of adjustment names');
    const adj = byName(n);
    if (!adj) throw new Error(`unknown adjustment "${n}" in reset; the names are: ${ADJUST_NAMES.join(', ')}`);
    if (!out.includes(adj)) out.push(adj);
  }
  return out;
}
// the entries of a clip as { name, value (UI) } in list order, from clipExtras(...) results
export const showAdjust = list => Object.fromEntries(list.map(x => [byType(x.material.type)?.name || x.material.type, adjustValue(x.material)]));

const BASE = { effect_id: '', resource_id: '', third_resource_id: '', name: '', report_name: '', type: '', sub_type: 'none', path: '', value: 0, visible: true, item_effect_type: 0, category_id: '', category_name: '',
  category_key: '', sub_category_id: '', sub_category_name: '', platform: 'all', apply_target_type: 0, source_platform: 1, version: '', adjust_params: [], time_range: null, formula_id: '',
  enable_skin_tone_correction: false, algorithm_artifact_path: '', intensity_key: '', face_adjust_params: [], exclusion_group: [], panel_id: '', bloom_params: null, request_id: '',
  color_match_info: { target_feature_path: '', source_feature_path: '', target_image_path: '' }, multi_language_current: '', lumi_hub_path: '', covering_relation_change: 0,
  beauty_face_auto_preset_id: '', beauty_body_auto_preset_id: '', beauty_face_auto_retouch_info: { face_id: [], beauty_face_auto_retouch_id: '' }, smart_color_mode: 0, is_from_intelligent_quality: false };
// a new entry. `source`: { effectId, resourceId, path, lumiHubPath, template? } (template: an adjust entry of this project, whose other fields are kept)
export function buildAdjust(adj, ui, source) {
  const base = source.template ? JSON.parse(JSON.stringify(source.template)) : { ...JSON.parse(JSON.stringify(BASE)), effect_id: source.effectId, resource_id: source.resourceId, path: source.path, lumi_hub_path: source.lumiHubPath || '' };
  delete base.id;
  return { ...base, type: adj.type, name: '', sub_type: 'none', version: adj.version, value: toStored(ui), adjust_params: [], apply_target_type: 0, time_range: null, bloom_params: null };
}
// Adjustment layer (CC-066): the material a layer clip names as its own. NO real project holds an adjustment layer (40 timeline files read-only: only video,
// audio, text, sticker and effect tracks), so this is UNVERIFIED. The app's own engine knows a `segment_picture_adjust` clip kind beside `segment_filter` and
// `segment_video_effect`, which says the layer is a clip of its own, not a clip effect; its JSON layout is not in any project here. It is built as a clip on a track of
// type "adjust" whose material is one `materials.effects` entry of type "adjust" (not one of the slider types, so isAdjustMaterial is false for it) and whose
// sliders are listed in the clip's own extra_material_refs, exactly like a video clip's sliders, with enable_adjust on.
export const LAYER_TYPE = 'adjust';
export const isLayerMaterial = m => !!m && typeof m === 'object' && !Array.isArray(m) && m.type === LAYER_TYPE;
export function buildLayerMaterial(source) {
  const base = source.template ? JSON.parse(JSON.stringify(source.template)) : { ...JSON.parse(JSON.stringify(BASE)), effect_id: source.effectId, resource_id: source.resourceId, path: source.path, lumi_hub_path: source.lumiHubPath || '' };
  delete base.id;
  return { ...base, type: LAYER_TYPE, name: 'Adjustment', sub_type: 'none', version: '', value: 1, adjust_params: [], apply_target_type: 2, time_range: null, bloom_params: null };
}
// the resource to copy: an adjust entry this project already has (reused as written), else the app's bundle in its effect cache (localAsset), else null
export function findSource(content, local) {
  const t = (content.materials?.effects || []).find(m => isAdjustMaterial(m) && m.resource_id && m.path);
  if (t) return { template: t, effectId: t.effect_id, resourceId: t.resource_id, path: t.path };
  const a = typeof local === 'function' ? local(BUNDLE_ID) : null;
  if (a && a.downloaded && a.path) return { effectId: BUNDLE_ID, resourceId: BUNDLE_ID, path: a.path, lumiHubPath: a.path.replace(/[\\/]+$/, '') + (a.path.includes('\\') ? '\\' : '/') + 'lumi_hub_path' };
  return null;
}
// where a new entry goes in the clip's extra_material_refs: among the adjust entries in the app's order, else before hsl / blend / canvas / animations
const ORDER = ['brightness', 'contrast', 'saturation', 'temperature', 'tone', 'highlight', 'shadow', 'light_sensation', 'sharpen', 'clear', 'fade', 'vignetting', 'particle'];
export function insertIndex(refs, kindOf, typeOf, type) {
  const mine = ORDER.indexOf(type);
  let lastAdjust = -1;
  for (let i = 0; i < refs.length; i++) {
    const t = typeOf(refs[i]);
    if (t && ADJUST_TYPES.has(t) && kindOf(refs[i]) === 'effects') { if (ORDER.indexOf(t) > mine) return i; lastAdjust = i; }
  }
  if (lastAdjust >= 0) return lastAdjust + 1;
  let at = 0; while (at < refs.length && ['speeds', 'placeholder_infos', 'video_effects', 'filters'].includes(kindOf(refs[at]))) at++;
  return at;
}
