// Video effects (CC-062): the pure parts. Layouts below are what 7 real effect-track clips and 1 clip-attached effect looked like in the read-only
// survey (35 timeline files, mirrored copies counted twice); everything else is marked UNVERIFIED in the answers of the tools.
//  - an effect is one `materials.video_effects` entry (type "video_effect"). id differs from effect_id; resource_id equals effect_id.
//  - on its own track: a track {type "effect", flag 0, attribute 0} holds clips whose material_id is the effect, apply_target_type 2, material
//    render_index 0; the clip carries render_index (11008..11011 seen) and track_render_index = the track's index. Clips on one effect track never
//    overlapped (0 of 12 tracks); 4 timelines had several effect tracks, so effects overlap in time only across tracks.
//  - on one clip: the id is in the clip's extra_material_refs (after speeds / placeholder_infos, before the other effects, canvases and animations),
//    apply_target_type 0, material render_index 11000, time_range and apply_time_range null (it covers the whole clip), no clip of its own.
//  - settings: adjust_params [{ name, value, default_value }], names like "effects_adjust_blur". The allowed range is NOT in the project: it is in
//    the asset's own folder (extra.json setting.effect_adjust_params: effect_key, default, min, max), so an effect that is not downloaded has no known range.
export const RENDER_BASE = 11000;
const PREFIX = 'effects_adjust_';
const shortName = n => (String(n).startsWith(PREFIX) ? String(n).slice(PREFIX.length) : String(n));

// only a marker seen on real face effects: 4 of 62 cached extra.json files carry manual_beauty_face. `lumiai_material_properties` (2 of 62) is the
// shader parameter block of ordinary effects and is NOT a marker. Face or body effects without a marker are not detectable (UNVERIFIED).
const MARKER = /beauty_face|beauty_body/i;
// AI, body and face effects are CC-063. The check is by category and name words and by the markers in the asset's extra.json: a heuristic (UNVERIFIED).
export function restrictedReason({ categoryName, name, markers } = {}, { person = false } = {}) {
  // person: the caller asked for a face / body effect (CC-063), so a face or body category is the wanted kind; AI, portrait, beauty and avatar stay refused
  if (typeof categoryName === 'string' && (person ? /\bai\b|portrait|beauty|avatar/i : /\b(body|face|ai)\b|portrait|beauty|avatar/i).test(categoryName)) return `its category "${categoryName}" is for AI, body or face effects`;
  if (typeof name === 'string' && /\bAI\b/.test(name)) return 'its name says AI';
  if (Array.isArray(markers) && markers.some(k => MARKER.test(k))) return `its files mark it as a face, body or AI effect (${markers.filter(k => MARKER.test(k)).slice(0, 3).join(', ')})`;
  return null;
}

// ---- face and body effects (CC-063) ----
// What marks an effect as one that follows a person. Evidence B (no real project holds one; read-only study of the catalogue and of 62 cached effect folders):
//  - the catalogue lists `requirements` for video effects: face / faceDetect* (a face), skeleton / skeletonDetect (a body) and matting (the person cut out
//    from the background, what outlines and glows use), next to blit / texture_blit / script (plain rendering). The same words are node types of the asset's
//    own algorithmConfig.json (face, skeleton, matting, nh_face_*). Retouch effects have their own catalogue type (24) and carry manual_beauty_face; they never
//    appear as video effects. Catalogue categories are only "Trending" or none, so a category cannot tell.
//  - face_fitting / facefitting_3d / skin_seg / skinunified mean a fitted face mesh or skin mask: used to reshape or smooth, so treated as retouch.
// needsOf: the person kinds a list of those words asks for, as a sorted subset of ['body', 'face', 'person', 'warp'] (warp = mesh or skin processing).
export function needsOf(words) {
  const out = new Set();
  for (const w of Array.isArray(words) ? words : []) {
    const t = String(w).toLowerCase();
    if (/face_?fitting|skin_?seg|skinunified|beauty/.test(t)) out.add('warp');
    else if (/^(nh_)?face($|_?detect|_align|_select)/.test(t)) out.add('face');
    else if (/^skeleton/.test(t)) out.add('body');
    else if (t === 'matting') out.add('person');
  }
  return [...out].sort();
}
// Conservative deny-list of effects that change how someone looks (retouching, reshaping, slimming, enlarging, ageing, skin, makeup). Matched on the name and
// the category as whole words; refusing too much is accepted, refusing too little is not.
const RETOUCH = /\b(retouch\w*|reshap\w*|beaut\w*|makeup|make[- ]?up|slim(mer|ming|med)?|slender|skinny|thin(ner)?|thicker|fat(ter|ten\w*)?|chubby|plump|enlarg\w*|bigger|smaller|(big|large) (eyes?|mouth|nose|head|lips?|ears?)|small (eyes?|mouth|nose|head)|muscle\w*|abs|waist|chest|bust|legs?|lift(ing)?|contour\w*|liquif\w*|smooth\w*|skin\w*|whiten\w*|wrinkle\w*|ag(e|ing)|older|younger|plastic|jaw\w*|chin|nose|cheek\w*|eyebrows?|lips?|teeth|tooth|stretch\w*|squash\w*|warp\w*|distort\w*|body[- ]?shape|face[- ]?shape|v[- ]?shape|v[- ]face|baby[- ]face|bulg\w*|shrink\w*|blemish\w*|acne|airbrush\w*|glam(our|orous)?)\b/i;
export const retouchWord = text => (typeof text === 'string' ? (text.match(RETOUCH) || [])[0] || null : null);
// null when the effect may be applied as a face / body effect, else the reason. target: 'face' | 'body'.
// asset: { name, categoryName, needs (from the catalogue and the asset's folder), markers (extra.json) }
export function personTargetReason(target, { name, categoryName, needs, markers } = {}) {
  if (target !== 'face' && target !== 'body') return null;
  const hit = retouchWord(name) || retouchWord(categoryName);
  if (hit) return `its name or category says "${hit}": effects that change how someone looks (retouching, reshaping, slimming, enlarging, ageing, skin, makeup) are not supported`;
  if (Array.isArray(markers) && markers.some(k => MARKER.test(k))) return 'its files mark it as a retouch effect (beauty)';
  const n = Array.isArray(needs) ? needs : [];
  if (n.includes('warp')) return 'it uses face-mesh or skin processing, which retouches or reshapes';
  const ai = restrictedReason({ categoryName, name }, { person: true });
  if (ai) return ai;
  if (!n.length) return 'nothing in the catalogue or in its own files says it follows a person, so it cannot be told from an ordinary effect';
  if (target === 'face' && !n.includes('face')) return `it does not ask CapCut for a face (it follows a ${n.includes('body') ? 'body' : 'person'}); use target "body"`;
  if (target === 'body' && !n.includes('body') && !n.includes('person')) return 'it follows a face, not a body or a person outline; use target "face"';
  return null;
}

// the settings an asset offers, as [{ name, default, min, max }] (min / max null = unknown)
export const paramsOfMaterial = m => (Array.isArray(m?.adjust_params) ? m.adjust_params : []).filter(p => p && typeof p.name === 'string')
  .map(p => ({ name: p.name, default: typeof p.default_value === 'number' ? p.default_value : null, min: null, max: null }));

// Apply `settings` ({ name: number }) to the current adjust_params of an effect and return the new list. `params` is what the asset offers.
// A name is the full name ("effects_adjust_blur") or without the prefix ("blur"). Unknown names, non-numbers and out-of-range values are refused;
// a value cannot be checked when the asset's range is unknown (not downloaded), so that is refused too.
export function mergeSettings(params, current, settings, { fresh = false } = {}) {
  const cur = Array.isArray(current) ? current.filter(p => p && typeof p.name === 'string') : [];
  const list = params.length ? params : cur.map(p => ({ name: p.name, default: typeof p.default_value === 'number' ? p.default_value : null, min: null, max: null }));
  const given = new Map();
  if (settings !== undefined && settings !== null) {
    if (typeof settings !== 'object' || Array.isArray(settings)) throw new Error('settings must be an object like { "blur": 0.5 }');
    const names = list.map(p => shortName(p.name));
    for (const [k, v] of Object.entries(settings)) {
      const p = list.find(x => x.name === k) || list.find(x => shortName(x.name).toLowerCase() === String(k).toLowerCase());
      if (!p) throw new Error(list.length ? `this effect has no setting "${k}"; its settings are: ${names.join(', ')}` : `this effect has no adjustable settings (got "${k}")`);
      if (given.has(p.name)) throw new Error(`setting "${shortName(p.name)}" is given twice`);
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`setting "${shortName(p.name)}" must be a finite number`);
      if (p.min === null || p.max === null || p.min === undefined || p.max === undefined) throw new Error(`the allowed range of "${shortName(p.name)}" is not known (the effect is not downloaded in CapCut on this computer, so its settings file cannot be read); it is not changed`);
      if (v < p.min || v > p.max) throw new Error(`setting "${shortName(p.name)}" ${v} is outside ${p.min} to ${p.max}`);
      given.set(p.name, v);
    }
  }
  return list.map(p => {
    const old = cur.find(x => x.name === p.name), def = p.default ?? (typeof old?.default_value === 'number' ? old.default_value : 0);
    // fresh (a new effect): an unnamed setting takes the asset's default, never the value of an effect already in the project
    const value = given.has(p.name) ? given.get(p.name) : (!fresh && typeof old?.value === 'number' ? old.value : def);
    return { ...(fresh ? {} : old || {}), name: p.name, value, default_value: fresh ? def : (old && typeof old.default_value === 'number' ? old.default_value : def) };
  });
}
// the settings as shown to the caller
export const showSettings = (list, params) => (Array.isArray(list) ? list : []).filter(p => p && typeof p.name === 'string').map(p => {
  const r = (params || []).find(x => x.name === p.name), o = { name: shortName(p.name), value: p.value, default: p.default_value };
  if (r && typeof r.min === 'number' && typeof r.max === 'number') { o.min = r.min; o.max = r.max; }
  return o;
});

const MAT_BASE = { type: 'video_effect', sub_type: 0, bind_segment_id: '', transparent_params: '', value: 1, platform: 'all', source_platform: 1, version: '', item_effect_type: 0, time_range: null, formula_id: '',
  apply_time_range: null, common_keyframes: [], request_id: '', algorithm_artifact_path: '', disable_effect_faces: [], covering_relation_change: 0, enable_mask: true, effect_mask: [], enable_video_mask_stroke: true,
  enable_video_mask_shadow: true, aigc_current_artifact_path: '', aigc_current_artifact_cnt: 0, aigc_current_artifact_freeze_time: -1, aigc_current_artifact_freeze_progress: 0, sdk_extra: '' };
// the material of a new effect. `template`: a video_effects material of this project (same effect) whose other fields are kept.
export function buildMaterial(asset, { onClip, renderIndex, adjust }) {
  const base = asset.template ? JSON.parse(JSON.stringify(asset.template)) : { ...JSON.parse(JSON.stringify(MAT_BASE)), effect_id: asset.effectId, resource_id: asset.resourceId, name: asset.name, path: asset.path,
    category_id: asset.categoryId || '', category_name: asset.categoryName || '' };
  return { ...base, bind_segment_id: '', apply_target_type: onClip ? 0 : 2, render_index: onClip ? renderIndex : 0, track_render_index: 0, adjust_params: adjust };
}
export const buildTrack = (id, type = 'effect') => ({ id, type, flag: 0, attribute: 0, name: '', is_default_name: true, segments: [] });
export function buildSegment({ id, materialId, start, duration, renderIndex, trackIndex }) {
  return { id, source_timerange: null, target_timerange: { start, duration }, render_timerange: { start: 0, duration: 0 }, desc: '', state: 0, speed: 1, is_loop: false, is_tone_modify: false, reverse: false,
    intensifies_audio: false, cartoon: false, volume: 1, last_nonzero_volume: 1, clip: null, uniform_scale: null, material_id: materialId, extra_material_refs: [], render_index: renderIndex,
    keyframe_refs: [], enable_lut: false, enable_adjust: false, enable_hsl: false, visible: true, group_id: '', enable_color_curves: true, enable_hsl_curves: true, track_render_index: trackIndex,
    hdr_settings: null, enable_color_wheels: true, track_attribute: 0, is_placeholder: false, template_id: '', enable_smart_color_adjust: false, template_scene: 'default', common_keyframes: [],
    caption_info: null, responsive_layout: { enable: false, target_follow: '', size_layout: 0, horizontal_pos_layout: 0, vertical_pos_layout: 0 }, enable_color_match_adjust: false,
    enable_color_correct_adjust: false, enable_adjust_mask: false, raw_segment_id: '', lyric_keyframes: null, enable_video_mask: true, digital_human_template_group_id: '', color_correct_alg_result: '',
    source: 'segmentsourcenormal', enable_mask_stroke: false, enable_mask_shadow: false, enable_color_adjust_pro: false, segment_color_tag: '' };
}
