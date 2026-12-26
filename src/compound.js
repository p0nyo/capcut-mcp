// Compound clips (CC-026): read, create and break them. Pure functions on parsed timeline content; core.js wires them to CapCutDraft.
//
// What real projects show (two real timelines with compound clips, read only):
//  - The compound clip is an ordinary clip on a video track. Its material_id names a video material that has no file
//    (path "", material_name = the clip's name, extra_type_option 2, size = canvas, duration = length of the inside).
//  - Its extra_material_refs hold a record of materials.drafts (type "combination") next to the usual extras of a video clip
//    (speed, placeholder, canvas, animation, channel mapping, colour, vocal separation).
//  - The record carries the WHOLE inner timeline in `draft`: a draft with its own tracks, materials and times that start at 0.
//    The inner draft's first track is an empty main video track; the clips sit on later tracks. The copy in subdraft/<id>/ is a
//    stale cache (it differs from the embedded draft in both projects), so the embedded draft is the one read and edited here.
//  - A clip trimmed or sped up as a compound plays inner time from source_timerange at `speed`; the clip itself can be scaled, moved, etc.
// Unproven in CapCut: a compound made by createCompound (nothing but the shape above), and compounds that hold sound.

const US = 1e6;
const isPlain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = v => JSON.parse(JSON.stringify(v));
const PATH_PREFIX = '##_draftpath_placeholder_0E685133-18CE-45ED-8CB8-2904A212EC80_##';   // the same in every project looked at: the app's own marker, not a user path
const MOVABLE = new Set(['video', 'audio', 'text', 'sticker']);   // track types whose clips can go inside a compound clip here
export const MAX_COMPOUND_CLIPS = 500;
const sec = us => +(us / US).toFixed(6);

export const compoundRecords = c => (Array.isArray(c?.materials?.drafts) ? c.materials.drafts : []).filter(r => isPlain(r) && isPlain(r.draft) && Array.isArray(r.draft.tracks));
// the clips of a timeline that use a compound record
export function compoundUsers(c, rec) {
  const out = [];
  (c.tracks || []).forEach((tr, ti) => (tr?.segments || []).forEach(seg => { if (isPlain(seg) && Array.isArray(seg.extra_material_refs) && seg.extra_material_refs.includes(rec.id)) out.push({ ti, seg }); }));
  return out;
}
export const isCompoundClip = (c, seg) => compoundRecords(c).some(r => Array.isArray(seg.extra_material_refs) && seg.extra_material_refs.includes(r.id)) || (typeof seg.raw_segment_id === 'string' && seg.raw_segment_id !== '');
const innerEnd = d => { let m = 0; for (const tr of d.tracks || []) for (const s of tr?.segments || []) if (isPlain(s?.target_timerange)) m = Math.max(m, s.target_timerange.start + s.target_timerange.duration); return m; };

export function describeCompounds(c) {
  return compoundRecords(c).map(rec => {
    const d = rec.draft, users = compoundUsers(c, rec);
    return { compoundId: rec.id, name: d.name || (users[0] && c.materials?.videos?.find(m => m.id === users[0].seg.material_id)?.material_name) || '', durationSec: sec(typeof d.duration === 'number' ? d.duration : innerEnd(d)), innerEndSec: sec(innerEnd(d)),
      tracks: d.tracks.length, clips: d.tracks.reduce((n, t) => n + (Array.isArray(t?.segments) ? t.segments.length : 0), 0),
      usedBy: users.map(u => ({ segmentId: u.seg.id, trackIndex: u.ti, atSec: sec(u.seg.target_timerange?.start ?? 0), durSec: sec(u.seg.target_timerange?.duration ?? 0) })) };
  });
}

// `ref` is the compound id (materials.drafts[].id, as read_compound shows it), the id of a clip that uses it, or the id of the inner draft
export function resolveRecord(c, ref) {
  const recs = compoundRecords(c);
  if (typeof ref !== 'string' || !ref.trim()) throw new Error('give a compound id');
  const hits = new Set();
  for (const r of recs) if (r.id === ref || r.draft.id === ref) hits.add(r);
  for (const r of recs) if (compoundUsers(c, r).some(u => u.seg.id === ref)) hits.add(r);
  if (hits.size === 1) return [...hits][0];
  const have = recs.map(r => r.id);
  if (!hits.size) throw new Error(`no compound clip "${ref}" in this timeline${have.length ? `; compound ids here: ${have.join(', ')}` : ' (it has none)'}`);
  throw new Error(`"${ref}" matches ${hits.size} compound clips; use a compound id: ${[...hits].map(r => r.id).join(', ')}`);
}

// ---- the pieces of a new compound clip (shapes copied from the real ones, values are neutral defaults) ----
const videoMaterial = (id, name, w, h, durationUs) => ({
  id, unique_id: '', type: 'video', duration: durationUs, path: '', media_path: '', local_id: '', has_audio: false, reverse_path: '', intensifies_path: '', reverse_intensifies_path: '', intensifies_audio_path: '', cartoon_path: '',
  width: w, height: h, category_id: '', category_name: '', material_id: '', material_name: name, material_url: '',
  crop: { upper_left_x: 0, upper_left_y: 0, upper_right_x: 1, upper_right_y: 0, lower_left_x: 0, lower_left_y: 1, lower_right_x: 1, lower_right_y: 1 }, crop_ratio: 'free', audio_fade: null, crop_scale: 1, extra_type_option: 2,
  stable: { stable_level: 0, matrix_path: '', time_range: { start: 0, duration: 0 } },
  matting: { flag: 0, path: '', interactiveTime: [], has_use_quick_brush: false, strokes: [], has_use_quick_eraser: false, expansion: 0, feather: 0, reverse: false, custom_matting_id: '', enable_matting_stroke: false, is_clould: false, mask_video_path: '', cloud_product_fps: 0 },
  source: 0, source_platform: 0, formula_id: '', check_flag: 62977983,
  video_algorithm: { algorithms: [], time_range: null, path: '', gameplay_configs: [], ai_in_painting_config: [], complement_frame_config: null, motion_blur_config: null, deflicker: null, noise_reduction: null, quality_enhance: null, super_resolution: null, ai_background_configs: [], smart_complement_frame: null, aigc_generate: null, aigc_generate_list: [], mouth_shape_driver: null, ai_expression_driven: null, ai_motion_driven: null, image_interpretation: null, story_video_modify_video_config: { task_id: '', is_overwrite_last_video: false, tracker_task_id: '', generate_id: '', generate_card_id: '' }, skip_algorithm_index: [] },
  is_unified_beauty_mode: false, is_set_beauty_mode: false, object_locked: null, smart_motion: null, multi_camera_info: null, freeze: null, picture_from: 'none', picture_set_category_id: '', picture_set_category_name: '', team_id: '', local_material_id: '', origin_material_id: '', request_id: '',
  has_sound_separated: false, is_text_edit_overdub: false, is_ai_generate_content: false, aigc_type: 'none', is_copyright: true, aigc_history_id: '', aigc_item_id: '', local_material_from: '', smart_match_info: null, beauty_face_preset_infos: [], beauty_body_preset_id: '',
  beauty_face_auto_preset: { preset_id: '', name: '', rate_map: '', scene: '' }, beauty_face_auto_preset_infos: [], beauty_body_auto_preset: null, live_photo_timestamp: -1, live_photo_cover_path: '', content_feature_info: null, corner_pin: null, surface_trackings: [],
  video_mask_stroke: { resource_id: '', path: '', type: '', color: '', size: 0, alpha: 0, distance: 0, texture: 0, horizontal_shift: 0, vertical_shift: 0 }, video_mask_shadow: { resource_id: '', path: '', color: '', alpha: 0, blur: 0, distance: 0, angle: 0 }, pre_applied_vip_materials: [], workflow_node_id: '',
});
const compoundSegment = (id, materialId, refs, startUs, durUs, renderIndex, trackRenderIndex, trackAttribute) => ({
  id, source_timerange: { start: 0, duration: durUs }, target_timerange: { start: startUs, duration: durUs }, render_timerange: { start: 0, duration: 0 }, desc: '', state: 0, speed: 1, is_loop: false, is_tone_modify: true, reverse: false, intensifies_audio: false, cartoon: false,
  volume: 1, last_nonzero_volume: 1, clip: { scale: { x: 1, y: 1 }, rotation: 0, transform: { x: 0, y: 0 }, flip: { vertical: false, horizontal: false }, alpha: 1 }, uniform_scale: { on: true, value: 1 }, material_id: materialId, extra_material_refs: refs,
  render_index: renderIndex, keyframe_refs: [], enable_lut: true, enable_adjust: true, enable_hsl: false, visible: true, group_id: '', enable_color_curves: true, enable_hsl_curves: true, track_render_index: trackRenderIndex, hdr_settings: { mode: 1, intensity: 1, nits: 1000 },
  enable_color_wheels: true, track_attribute: trackAttribute, is_placeholder: false, template_id: '', enable_smart_color_adjust: false, template_scene: 'default', common_keyframes: [], caption_info: null,
  responsive_layout: { enable: false, target_follow: '', size_layout: 0, horizontal_pos_layout: 0, vertical_pos_layout: 0 }, enable_color_match_adjust: false, enable_color_correct_adjust: false, enable_adjust_mask: false, raw_segment_id: '', lyric_keyframes: null,
  enable_video_mask: false, digital_human_template_group_id: '', color_correct_alg_result: '', source: 'segmentsourcenormal', enable_mask_stroke: false, enable_mask_shadow: false, enable_color_adjust_pro: false, segment_color_tag: '',
});
const extrasOf = ids => ({
  speeds: { id: ids.speed, type: 'speed', mode: 0, speed: 1, curve_speed: null },
  placeholder_infos: { id: ids.placeholder, type: 'placeholder_info', meta_type: 'none', res_path: '', res_text: '', error_path: '', error_text: '' },
  canvases: { id: ids.canvas, type: 'canvas_color', color: '', blur: 0, image: '', album_image: '', image_id: '', image_name: '', source_platform: 0, team_id: '' },
  material_animations: { id: ids.anim, type: 'sticker_animation', animations: [], multi_language_current: 'none' },
  sound_channel_mappings: { id: ids.channel, type: 'none', audio_channel_mapping: 0, is_config_open: false },
  material_colors: { id: ids.color, is_color_clip: false, is_gradient: false, solid_color: '', gradient_colors: [], gradient_percents: [], gradient_angle: 90, width: 0, height: 0 },
  vocal_separations: { id: ids.vocal, type: 'vocal_separation', choice: 0, removed_sounds: [], time_range: null, production_path: '', final_algorithm: '', enter_from: '' },
});

// every string value of the content, used to keep new ids unique
const strings = (v, out = new Set()) => { if (typeof v === 'string') out.add(v); else if (Array.isArray(v)) v.forEach(x => strings(x, out)); else if (v && typeof v === 'object') for (const k of Object.keys(v)) strings(v[k], out); return out; };
const swapStrings = (v, map) => { for (const k of Object.keys(v)) { const x = v[k]; if (typeof x === 'string') { if (map.has(x)) v[k] = map.get(x); } else if (x && typeof x === 'object') swapStrings(x, map); } };
const sortedAt = (list, a) => { let i = list.length; while (i > 0 && list[i - 1].target_timerange.start > a) i--; return i; };

// ---------- create ----------
// h: the helpers of core.js { materialDefs, scanRefs, walkStrings, idMaker, locate, refList }
export function createCompound(c, ids, h, { name } = {}) {
  if (!Array.isArray(ids) || !ids.length) throw new Error('give at least one segment id to put in a compound clip');
  if (ids.length > MAX_COMPOUND_CLIPS) throw new Error(`too many clips (${ids.length}); at most ${MAX_COMPOUND_CLIPS}`);
  if (ids.some(i => typeof i !== 'string' || !i)) throw new Error('segment ids must be non-empty strings');
  if (new Set(ids).size !== ids.length) throw new Error('a segment id is listed twice');
  if (name !== undefined && (typeof name !== 'string' || /[\u0000-\u001f\u007f]/.test(name) || name.length > 100)) throw new Error('name must be text of at most 100 characters without control characters');
  if (!Array.isArray(c.tracks)) throw new Error('the timeline has no tracks');
  const picked = ids.map(id => ({ ...h.locate(c, id), id }));
  const sel = new Set(ids);
  const groupMembers = new Set((c.group_container?.groups || []).flatMap(g => (Array.isArray(g?.group_members) ? g.group_members : [])));
  for (const p of picked) {
    const { seg, ti } = p, tr = c.tracks[ti], what = `segment ${seg.id}`;
    if (!MOVABLE.has(tr.type)) throw new Error(`${what} is on a ${tr.type} track; only video, audio, text and sticker clips go into a compound clip here`);
    if (isCompoundClip(c, seg)) throw new Error(`${what} is a compound clip; compound clips inside compound clips are not supported`);
    if ((typeof seg.group_id === 'string' && seg.group_id) || groupMembers.has(seg.id)) throw new Error(`${what} is in a group; ungroup it first`);
    if (Array.isArray(seg.keyframe_refs) && seg.keyframe_refs.length) throw new Error(`${what} has keyframe_refs; moving that is not verified`);
    const t = seg.target_timerange;
    if (!isPlain(t) || !Number.isSafeInteger(t.start) || !Number.isSafeInteger(t.duration) || !(t.duration > 0) || t.start < 0) throw new Error(`${what} has no valid time range`);
    h.refList(seg);
  }
  const T = Math.min(...picked.map(p => p.seg.target_timerange.start)), E = Math.max(...picked.map(p => p.seg.target_timerange.start + p.seg.target_timerange.duration)), L = E - T;
  // ---- the materials that go inside: each clip's media and extras, and what those name, unless another clip's media
  const defs = h.materialDefs(c), segMains = new Map();
  for (const tr of c.tracks) for (const s of tr?.segments || []) if (isPlain(s) && typeof s.material_id === 'string') segMains.set(s.material_id, s);
  const moved = new Set();
  for (const p of picked) {
    const roots = [p.seg.material_id, ...h.refList(p.seg)].filter(id => typeof id === 'string' && defs.has(id)), order = [...new Set(roots)], seen = new Set(order);
    for (let i = 0; i < order.length; i++) for (const d of defs.get(order[i])) h.walkStrings(d.material, [], s => {
      if (seen.has(s) || !defs.has(s)) return;
      const other = segMains.get(s);
      if (other && other !== p.seg) return;   // the media of another clip is never pulled in by name
      seen.add(s); order.push(s);
    });
    for (const id of order) moved.add(id);
  }
  const movedDefs = new Set();   // "key:index" of every definition that moves
  for (const id of moved) for (const d of defs.get(id)) movedDefs.add(`${d.key}:${d.index}`);
  // nothing that moves may be used from outside the selection: the clips stay exactly as they were
  for (const [id, list] of h.scanRefs(c, moved)) for (const r of list) {
    if (r.segmentId && sel.has(r.segmentId)) continue;
    if (r.at[0] === 'materials' && movedDefs.has(`${r.at[1]}:${r.at[2]}`)) continue;
    throw new Error(`material ${id} is also used by ${r.segmentId ? `clip ${r.segmentId}` : r.path}, which is not in the selection; a compound clip would have to share it, so nothing was changed. Put that clip in the selection or copy the media first`);
  }
  // ---- plan the new clip
  const mk = h.idMaker(c);
  const cfg = isPlain(c.config) ? c.config : null, n = (cfg && Number.isInteger(cfg.combination_max_index) ? cfg.combination_max_index : 0) + 1;
  const title = name === undefined || !name.trim() ? `Compound clip${n}` : name.trim();
  const kept = c.tracks.map((tr, ti) => ({ tr, ti, picked: picked.filter(p => p.ti === ti) })).filter(x => x.picked.length);
  const gone = new Set(picked.map(p => p.seg));
  // where the compound clip goes: the first picked clip's track if it is a video track and free over the span, then any free video track, else a new one
  const free = tr => !(tr.segments || []).some(s => !gone.has(s) && s.target_timerange.start < E && T < s.target_timerange.start + s.target_timerange.duration);
  const firstVideo = kept.find(x => x.tr.type === 'video')?.ti;
  let target = [firstVideo, ...c.tracks.map((t, i) => i)].find(i => i !== undefined && c.tracks[i]?.type === 'video' && free(c.tracks[i]));
  // ---- build the inner draft
  const ex = {}; for (const k of ['speed', 'placeholder', 'canvas', 'anim', 'channel', 'color', 'vocal', 'rec', 'combo', 'draft', 'video', 'seg']) ex[k] = mk();
  const inner = clone({ ...c, tracks: [], materials: {}, group_container: null });
  for (const k of ['materials', 'tracks']) delete inner[k];
  Object.assign(inner, { id: ex.draft, name: title, duration: L, create_time: 0, update_time: 0, tracks: [], materials: {}, group_container: null, cover: null, retouch_cover: null, extra_info: null, relationships: [], time_marks: null, path: '', static_cover_image_path: '', draft_type: 'video', source: 'default', mixed_track_mode_on: false });
  if (isPlain(inner.last_modified_platform)) for (const k of Object.keys(inner.last_modified_platform)) if (typeof inner.last_modified_platform[k] === 'string') inner.last_modified_platform[k] = '';   // real compound drafts carry no platform
  if (isPlain(inner.config)) Object.assign(inner.config, { maintrack_adsorb: false, combination_max_index: 1 });
  if (isPlain(inner.keyframes)) for (const k of Object.keys(inner.keyframes)) inner.keyframes[k] = [];
  for (const k of Object.keys(c.materials || {})) inner.materials[k] = Array.isArray(c.materials[k]) ? [] : clone(c.materials[k]);
  const mainTpl = c.tracks.find(t => t?.type === 'video' && (t.flag ?? 0) === 0);
  inner.tracks.push({ ...(mainTpl ? clone({ ...mainTpl, segments: [] }) : { type: 'video', attribute: 0, name: '', is_default_name: true }), id: mk(), type: 'video', flag: 0, segments: [] });   // the empty main track every real inner draft starts with
  const innerIndex = new Map();
  for (const k of kept) {
    const it = clone({ ...k.tr, segments: [] });   // same id as the track it came from, so breaking the compound clip puts the clips back on it
    innerIndex.set(k.ti, inner.tracks.length); inner.tracks.push(it);
    for (const s of k.tr.segments) if (gone.has(s)) { const m = clone(s); m.target_timerange.start -= T; if (c.render_index_track_mode_on === true && s.track_render_index === k.ti) m.track_render_index = inner.tracks.length - 1; it.segments.push(m); }
  }
  // ---- write (nothing above changed the timeline)
  for (const tr of c.tracks) if (Array.isArray(tr?.segments)) tr.segments = tr.segments.filter(s => !gone.has(s));
  for (const key of Object.keys(c.materials || {})) {
    if (!Array.isArray(c.materials[key])) continue;
    const out = [];
    c.materials[key].forEach((m, i) => { if (movedDefs.has(`${key}:${i}`)) inner.materials[key].push(m); else out.push(m); });
    c.materials[key] = out;
  }
  let madeTrack;
  if (target === undefined) {
    const base = c.tracks.find(t => t?.type === 'video' && (t.flag ?? 0) === 2) || c.tracks.find(t => t?.type === 'video');
    c.tracks.push({ ...(base ? clone({ ...base, segments: [] }) : { type: 'video', attribute: 0, name: '', is_default_name: true }), id: mk(), type: 'video', flag: 2, segments: [] });
    target = c.tracks.length - 1; madeTrack = c.tracks[target].id;
  }
  const track = c.tracks[target];
  let maxRender = -1; for (const tr of c.tracks) for (const s of tr?.segments || []) if (typeof s?.render_index === 'number') maxRender = Math.max(maxRender, s.render_index);
  const w = c.canvas_config?.width || 0, hgt = c.canvas_config?.height || 0, extras = extrasOf({ speed: ex.speed, placeholder: ex.placeholder, canvas: ex.canvas, anim: ex.anim, channel: ex.channel, color: ex.color, vocal: ex.vocal });
  c.materials = c.materials || {};
  (c.materials.videos = c.materials.videos || []).push(videoMaterial(ex.video, title, w, hgt, L));
  for (const [key, m] of Object.entries(extras)) (c.materials[key] = c.materials[key] || []).push(m);
  const folder = `${PATH_PREFIX}/subdraft/${inner.id}`;
  (c.materials.drafts = c.materials.drafts || []).push({ id: ex.rec, type: 'combination', name: '', category_id: '', category_name: '', formula_id: '', combination_id: ex.combo, combination_type: 'none', aimusic_mv_template_info: null, precompile_combination: false, draft: inner,
    draft_file_path: `${folder}/draft_content.json`, draft_cover_path: `${folder}/draft_cover.jpg`, draft_config_path: `${folder}/sub_draft_config.json`,
    mcp_restore: { ...(madeTrack && { newTrack: madeTrack }), renderIndex: Object.fromEntries(picked.map(p => [p.seg.id, p.seg.render_index])) } });   // what break_compound needs to put things back exactly; CapCut is not known to read or reject it (UNVERIFIED)
  const seg = compoundSegment(ex.seg, ex.video, [ex.rec, ex.speed, ex.placeholder, ex.canvas, ex.anim, ex.channel, ex.color, ex.vocal], T, L, maxRender + 1, c.render_index_track_mode_on === true ? target : (track.segments[0]?.track_render_index ?? target), track.attribute ?? 0);
  track.segments.splice(sortedAt(track.segments, T), 0, seg);
  if (cfg) cfg.combination_max_index = n;
  let end = 0; for (const tr of c.tracks) for (const s of tr?.segments || []) end = Math.max(end, s.target_timerange.start + s.target_timerange.duration);
  if (end > (c.duration || 0)) c.duration = end;
  return { compoundId: ex.rec, segmentId: ex.seg, name: title, trackIndex: target, newTrack: target === c.tracks.length - 1 && !kept.some(k => k.ti === target) && track.segments.length === 1, atSec: sec(T), durSec: sec(L),
    movedClips: ids.length, movedMaterials: moved.size, innerTracks: inner.tracks.map((t, i) => ({ index: i, type: t.type, clips: t.segments.length })) };
}

// ---------- break ----------
// Why a compound clip cannot be broken apart exactly: what the clip itself carries would be lost
function lossReasons(c, seg, rec, h) {
  const why = [], t = seg.target_timerange, s = seg.source_timerange, d = rec.draft, end = innerEnd(d);
  if ((seg.speed ?? 1) !== 1) why.push(`its speed is ${seg.speed}`);
  if (!isPlain(s) || s.start !== 0) why.push(`it is trimmed at the start (source starts at ${sec(s?.start ?? 0)} s)`);
  else if (s.duration !== end) why.push(`its length does not match the inside (trimmed or the inside changed) (it shows ${sec(s.duration)} s, the inside is ${sec(end)} s)`);
  if (isPlain(s) && isPlain(t) && s.duration !== t.duration) why.push('its source and timeline lengths differ');
  const cl = seg.clip;
  if (isPlain(cl)) {
    const near = (a, b) => Math.abs(a - b) < 1e-9;
    if (!(near(cl.scale?.x ?? 1, 1) && near(cl.scale?.y ?? 1, 1))) why.push('it is scaled');
    if (!(near(cl.transform?.x ?? 0, 0) && near(cl.transform?.y ?? 0, 0))) why.push('it is moved');
    if (!near(cl.rotation ?? 0, 0)) why.push('it is rotated');
    if (!near(cl.alpha ?? 1, 1)) why.push('its opacity is changed');
    if (cl.flip?.horizontal || cl.flip?.vertical) why.push('it is flipped');
  }
  if (typeof seg.volume === 'number' && seg.volume !== 1) why.push(`its volume is ${seg.volume}`);
  if (seg.visible === false) why.push('it is hidden');
  if (seg.reverse === true) why.push('it is reversed');
  if (Array.isArray(seg.common_keyframes) && seg.common_keyframes.length) why.push('it has keyframes');
  const mat = c.materials?.videos?.find(m => m.id === seg.material_id);
  const boring = { drafts: () => true, speeds: m => m.speed === 1 && !m.curve_speed, placeholder_infos: () => true, sound_channel_mappings: () => true, material_colors: () => true,
    canvases: m => !m.color && !m.image && !m.blur, material_animations: m => !(Array.isArray(m.animations) && m.animations.length), vocal_separations: m => !m.choice, hsl: m => !m.hue && !m.saturation && !m.lightness };
  const extras = [];
  for (const id of seg.extra_material_refs || []) { const [k, m] = h.findMat(c, id); if (m) { if (!(boring[k] && boring[k](m))) extras.push(k); } }
  if (extras.length) why.push(`it carries ${[...new Set(extras)].join(', ')}`);
  if (!mat) why.push('its own material is missing');
  return why;
}

export function breakCompound(c, segId, h) {
  const { ti, seg } = h.locate(c, segId), recs = compoundRecords(c).filter(r => Array.isArray(seg.extra_material_refs) && seg.extra_material_refs.includes(r.id));
  if (!recs.length) throw new Error(`segment ${segId} is not a compound clip`);
  if (recs.length > 1) throw new Error(`segment ${segId} names ${recs.length} compound records; not understood`);
  const rec = recs[0], d = rec.draft, others = compoundUsers(c, rec).filter(u => u.seg !== seg);
  if (others.length) throw new Error(`the compound clip is also used by clip ${others[0].seg.id}; breaking one of two users is not supported`);
  const why = lossReasons(c, seg, rec, h);
  if (why.length) throw new Error(`cannot break compound clip ${segId} apart exactly: ${why.join('; ')}. Breaking it would lose that, so nothing was changed. Undo those changes on the clip first`);
  if (compoundRecords({ materials: d.materials }).length || (d.materials?.drafts || []).length) throw new Error('the compound clip holds another compound clip; compound clips inside compound clips are not supported');
  if (isPlain(d.group_container) && Array.isArray(d.group_container.groups) && d.group_container.groups.length) throw new Error('the compound clip holds grouped clips; ungroup them inside it first (compoundId on capcut_ungroup_segments)');
  const T = seg.target_timerange.start, canvas = [];
  if (c.canvas_config && d.canvas_config && (c.canvas_config.width !== d.canvas_config.width || c.canvas_config.height !== d.canvas_config.height) && d.canvas_config.width) canvas.push(`the compound clip's canvas (${d.canvas_config.width}x${d.canvas_config.height}) differs from the timeline's (${c.canvas_config.width}x${c.canvas_config.height}); positions are fractions of the canvas, so the framing may differ`);
  if (typeof d.fps === 'number' && typeof c.fps === 'number' && d.fps !== c.fps) canvas.push(`the frame rate differs (${d.fps} to ${c.fps}); times are kept as they are`);
  // ---- plan: ids of the inner draft that clash with the timeline get new ones; the compound clip's own record is not "the timeline"
  const mk = h.idMaker(c);
  const saved = rec.draft; rec.draft = null;
  const taken = strings(c); rec.draft = saved;
  const trackById = new Map(c.tracks.map((t, i) => [t?.id, i]));
  const innerIds = new Set();
  for (const k of Object.keys(d.materials || {})) if (Array.isArray(d.materials[k])) for (const m of d.materials[k]) if (typeof m?.id === 'string') innerIds.add(m.id);
  for (const tr of d.tracks) for (const s of tr?.segments || []) if (typeof s?.id === 'string') innerIds.add(s.id);
  const remap = new Map();
  for (const id of innerIds) if (taken.has(id)) remap.set(id, mk());
  const work = clone(d);   // the inner draft is read from this copy, so the plan can still be abandoned
  if (remap.size) { for (const k of Object.keys(work.materials || {})) swapStrings({ k: work.materials[k] }, remap); for (const tr of work.tracks) swapStrings({ s: tr.segments || [] }, remap); }
  // remove the compound clip itself first, so its span is free
  const track0 = c.tracks[ti];
  const used = new Set(), landing = [];
  const clashes = (tr, items) => items.some(s => (tr.segments || []).some(x => x !== seg && x.target_timerange.start < s.target_timerange.start + T + s.target_timerange.duration && s.target_timerange.start + T < x.target_timerange.start + x.target_timerange.duration));
  const fresh = [];
  for (const it of work.tracks) {
    const items = (it.segments || []).filter(isPlain);
    if (!items.length) continue;
    let to = null;
    const idx = trackById.get(it.id);
    if (idx !== undefined && c.tracks[idx].type === it.type && !used.has(idx) && !clashes(c.tracks[idx], items)) to = idx;
    else if (it.type === track0.type && !used.has(ti) && !clashes(track0, items)) to = ti;
    if (to === null) { to = c.tracks.length + fresh.length; fresh.push(it); }
    used.add(to); landing.push({ it, items, to, innerIdx: work.tracks.indexOf(it) });
  }
  if (!landing.length) throw new Error('the compound clip is empty; delete it instead of breaking it apart');
  // ---- write
  track0.segments = track0.segments.filter(s => s !== seg);
  const dropIds = [seg.material_id, ...(seg.extra_material_refs || [])];
  for (const key of Object.keys(c.materials || {})) if (Array.isArray(c.materials[key])) c.materials[key] = c.materials[key].filter(m => !(m && dropIds.includes(m.id)));
  for (const f of fresh) {
    const base = clone({ ...f, segments: [] });
    if (remap.has(base.id) || trackById.has(base.id)) base.id = mk();
    if (base.type === 'video') base.flag = 2;   // a video track inside a compound clip may carry the main track's flag 0; in the timeline only the first one does
    c.tracks.push(base);
  }
  for (const key of Object.keys(work.materials || {})) {
    if (!Array.isArray(work.materials[key]) || !work.materials[key].length) continue;
    (c.materials[key] = Array.isArray(c.materials[key]) ? c.materials[key] : []).push(...work.materials[key]);
  }
  const busy = (ri, a, b) => c.tracks.some(tr => (tr?.segments || []).some(x => x.render_index === ri && x.target_timerange.start < b && a < x.target_timerange.start + x.target_timerange.duration));
  const restored = [];
  for (const l of landing) {
    const target = c.tracks[l.to], sorted = (target.segments || []).every((s, i, a) => !i || a[i - 1].target_timerange.start <= s.target_timerange.start);
    target.segments = target.segments || [];
    for (const s of l.items) {
      s.target_timerange.start += T;
      if (c.render_index_track_mode_on === true && s.track_render_index === l.innerIdx) s.track_render_index = l.to;
      const want = rec.mcp_restore?.renderIndex?.[s.id]; if (typeof want === 'number' && typeof s.render_index === 'number') s.render_index = want;
      if (typeof s.render_index === 'number') { const a = s.target_timerange.start, b = a + s.target_timerange.duration; while (busy(s.render_index, a, b)) s.render_index++; }
      if (typeof target.attribute === 'number' && s.track_attribute !== undefined) s.track_attribute = target.attribute;
      if (sorted) target.segments.splice(sortedAt(target.segments, s.target_timerange.start), 0, s); else target.segments.push(s);
      restored.push({ segmentId: s.id, trackIndex: l.to, atSec: sec(s.target_timerange.start), durSec: sec(s.target_timerange.duration) });
    }
  }
  let end = 0; for (const tr of c.tracks) for (const s of tr?.segments || []) end = Math.max(end, s.target_timerange.start + s.target_timerange.duration);
  if (end > (c.duration || 0)) c.duration = end;
  c.materials.drafts = (c.materials.drafts || []).filter(r => r !== rec);
  // the track create_compound made for the compound clip goes again when nothing else is on it
  const mt = rec.mcp_restore?.newTrack, at = mt === undefined ? -1 : c.tracks.findIndex(t => t.id === mt);
  if (at >= 0 && !(c.tracks[at].segments || []).length) {
    c.tracks.splice(at, 1);
    if (c.render_index_track_mode_on === true) for (let i = at; i < c.tracks.length; i++) for (const x of c.tracks[i].segments || []) if (x.track_render_index === i + 1) x.track_render_index = i;
  }
  return { brokenCompoundId: rec.id, restored, newTracks: fresh.length, ...(remap.size && { renamedIds: remap.size }), ...(canvas.length && { warnings: canvas }) };
}
