// Small made-up CapCut projects, built at test time. Field names follow real projects; all values are invented.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const US = 1e6;
export const MAIN_ID = 'TIMELINE-MAIN';
export const OTHER_ID = 'TIMELINE-OTHER';
export const CONTENT_NAME = { mac: 'draft_info.json', windows: 'draft_content.json' };

// 4 s video (320x180), 3 s audio, 64x48 image
export function makeMedia(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const media = { video: path.join(dir, 'test clip.mp4'), audio: path.join(dir, 'tone.wav'), image: path.join(dir, 'card.png') };
  const ffmpeg = (...args) => {
    try { execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', ...args]); }
    catch (e) { throw new Error(`ffmpeg is needed on PATH to run the tests: ${e.message}`); }
  };
  ffmpeg('testsrc=size=320x180:rate=30:duration=4', '-c:v', 'mpeg4', media.video);
  ffmpeg('sine=frequency=440:duration=3', media.audio);
  ffmpeg('color=c=red:size=64x48', '-frames:v', '1', media.image);
  return media;
}

const range = (start, duration) => ({ start: start * US, duration: duration * US });
const clip = () => ({ alpha: 1, flip: { horizontal: false, vertical: false }, rotation: 0, scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 } });
const segment = (id, material_id, extra_material_refs, over) => ({
  id, material_id, extra_material_refs, speed: 1, volume: 1, visible: true, clip: clip(), common_keyframes: [], future_field: { keep: 'me' }, ...over,
});
const track = (id, type, segments) => ({ id, type, attribute: 0, flag: 0, is_default_name: true, name: '', segments });

// tracks: 0 video (video 0-2 s, image 2-3 s) · 1 audio (0-3 s) · 2 text (0.5-1.5 s)
export function sampleContent(media, id = MAIN_ID) {
  return {
    id, name: '', version: 360000, fps: 30, duration: 3 * US, canvas_config: { ratio: '9:16', width: 1080, height: 1920 },
    future_setting: { nested: [1, 2, 3] },
    materials: {
      videos: [
        { id: 'MAT-VIDEO', type: 'video', path: media.video, material_name: 'test clip.mp4', width: 320, height: 180, duration: 4 * US, local_material_id: 'local-1' },
        { id: 'MAT-IMAGE', type: 'photo', path: media.image, material_name: 'card.png', width: 64, height: 48, duration: 10800 * US, local_material_id: 'local-2' },
      ],
      audios: [{ id: 'MAT-AUDIO', type: 'music', path: media.audio, name: 'Invented Song', duration: 3 * US, music_id: 'song-1', effect_id: '' }],
      texts: [{ id: 'MAT-TEXT', type: 'text', content: JSON.stringify({ text: 'Hello', styles: [{ range: [0, 5], size: 12, bold: true, fill: { content: { solid: { color: [1, 1, 1] } } } }] }) }],
      speeds: [{ id: 'SPEED-VIDEO', type: 'speed', speed: 1 }, { id: 'SPEED-IMAGE', type: 'speed', speed: 1 }, { id: 'SPEED-AUDIO', type: 'speed', speed: 1 }],
      canvases: [{ id: 'CANVAS-VIDEO', type: 'canvas_color' }, { id: 'CANVAS-IMAGE', type: 'canvas_color' }],
      beats: [{ id: 'BEATS-AUDIO', type: 'beats' }],
      material_animations: [{ id: 'ANIM-TEXT', type: 'sticker_animation', animations: [] }],
    },
    tracks: [
      track('TRACK-VIDEO', 'video', [
        segment('SEG-VIDEO', 'MAT-VIDEO', ['SPEED-VIDEO', 'CANVAS-VIDEO'], { target_timerange: range(0, 2), source_timerange: range(0.5, 2), render_index: 0, track_render_index: 0 }),
        segment('SEG-IMAGE', 'MAT-IMAGE', ['SPEED-IMAGE', 'CANVAS-IMAGE'], { target_timerange: range(2, 1), source_timerange: range(0, 1), render_index: 1, track_render_index: 0 }),
      ]),
      track('TRACK-AUDIO', 'audio', [
        segment('SEG-AUDIO', 'MAT-AUDIO', ['SPEED-AUDIO', 'BEATS-AUDIO'], { clip: null, target_timerange: range(0, 3), source_timerange: range(0, 3), render_index: 2, track_render_index: 1 }),
      ]),
      track('TRACK-TEXT', 'text', [
        segment('SEG-TEXT', 'MAT-TEXT', ['ANIM-TEXT'], { target_timerange: range(0.5, 1), source_timerange: null, render_index: 3, track_render_index: 2 }),
      ]),
    ],
  };
}

// sampleContent with the kinds of detail a real clip can carry, all invented: a moved, keyframed, sped-up video with an
// effect, an animation, a mask and a kind of extra the code has never heard of; faded audio; styled text; a dangling reference.
export function richContent(media, id = MAIN_ID) {
  const c = sampleContent(media, id);
  Object.assign(c.materials, {
    effects: [{ id: 'FX-SHARP', type: 'sharpen', name: 'Invented Sharpen', value: 0.4, adjust_params: [{ name: 'strength', value: 0.4, default_value: 0.5 }] }],
    masks: [{ id: 'MASK-1', type: 'mask', name: 'Invented Circle', resource_type: 'circle', config: { feather: 10, invert: false, rotation: 15, long_text: 'x'.repeat(200) } }],
    audio_fades: [{ id: 'FADE-1', type: 'audio_fade', fade_in_duration: 0.5 * US, fade_out_duration: 1.25 * US }],
    mystery_things: [{ id: 'MYST-1', type: 'sparkle_dust', name: 'Invented Dust', secret: { deep: 1 } }],
    mystery_untyped: [{ id: 'MYST-2' }],
  });
  c.materials.material_animations = [
    { id: 'ANIM-TEXT', type: 'sticker_animation', animations: [] },
    { id: 'ANIM-VIDEO', type: 'sticker_animation', animations: [{ type: 'in', name: 'Invented Fade In', duration: 0.5 * US }, { type: 'out', name: 'Invented Zoom Out', duration: 0.3 * US }] },
  ];
  c.materials.speeds[0].speed = 2;
  c.materials.texts[0] = {
    id: 'MAT-TEXT', type: 'text', alignment: 1, font_size: 12, font_path: 'C:\\Fonts\\Invented Sans.ttf', border_width: 0.08, border_color: '#112233', has_shadow: true, background_alpha: 0,
    content: JSON.stringify({ text: 'Hello there, this line is made up to be longer than sixty characters in total', styles: [
      { range: [0, 5], size: 12, bold: true, italic: false, fill: { content: { solid: { color: [1, 0, 0.5] } } }, font: { id: 'F1', path: '/fonts/Invented Sans.ttf' }, strokes: [{ width: 0.1, content: { solid: { color: [0, 0, 0] } } }] },
      { range: [5, 80], size: 9, fill: { content: { solid: { color: [1, 1, 1] } } } },
    ] }),
  };
  const [video, image] = c.tracks[0].segments, audio = c.tracks[1].segments[0], text = c.tracks[2].segments[0];
  Object.assign(video, {
    speed: 2, volume: 0.5, clip: { alpha: 0.75, flip: { horizontal: true, vertical: false }, rotation: 15, scale: { x: 1.5, y: 1.25 }, transform: { x: 0.1, y: -0.2 } },
    extra_material_refs: ['SPEED-VIDEO', 'CANVAS-VIDEO', 'FX-SHARP', 'ANIM-VIDEO', 'MASK-1', 'MYST-1', 'MYST-2', 'GONE-1'],
    common_keyframes: [
      { property_type: 'KFTypePositionX', keyframe_list: [{ time_offset: 1.5 * US, values: [0.3], curveType: 'Line' }, { time_offset: 0, values: [0], curveType: 'Line' }] },
      { property_type: 'KFTypeScaleX', keyframe_list: [{ time_offset: 0, values: [1] }, { time_offset: 1 * US, values: [2] }] },
      { property_type: 'KFTypeAlpha', keyframe_list: [] },
    ],
  });
  image.clip = null; image.visible = false;
  audio.extra_material_refs = ['SPEED-AUDIO', 'BEATS-AUDIO', 'FADE-1'];
  text.extra_material_refs = ['ANIM-TEXT'];
  return c;
}

// one empty video track and nothing to copy templates from
export function blankContent(id = MAIN_ID) {
  return { id, name: '', fps: 30, duration: 0, canvas_config: { ratio: '16:9', width: 1920, height: 1080 }, materials: { videos: [] }, tracks: [track('TRACK-BLANK', 'video', [])] };
}

// mac: draft_info.json with byte-identical copies, plus a second timeline. windows: draft_content.json alone,
// or with the same copies when copies is true.
export function writeProject(dir, content, { style, copies = style === 'mac', locked = false } = {}) {
  const put = (name, data) => {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  };
  const main = CONTENT_NAME[style];
  put(main, content);
  put('draft_meta_info.json', { draft_id: 'DRAFT-ID', draft_name: path.basename(dir), draft_fold_path: dir, tm_duration: content.duration, future_meta: 'keep' });
  if (locked) put('.locked', '');
  if (!copies) return;
  const other = { ...content, id: OTHER_ID, future_setting: 'other timeline' };
  put('template-2.tmp', content);
  for (const n of [main, 'template-2.tmp']) { put(`Timelines/${content.id}/${n}`, content); put(`Timelines/${OTHER_ID}/${n}`, other); }
  put('Timelines/project.json', { id: 'PROJECT-ID', main_timeline_id: content.id, timelines: [{ id: content.id, name: 'Timeline 01', is_marked_delete: false }, { id: OTHER_ID, name: 'Timeline 02', is_marked_delete: false }] });
}

// files that must hold the main timeline, relative to the project folder
export function timelineCopies(style, { copies = style === 'mac', id = MAIN_ID } = {}) {
  const main = CONTENT_NAME[style];
  return copies ? [main, 'template-2.tmp', `Timelines/${id}/${main}`, `Timelines/${id}/template-2.tmp`] : [main];
}

// ---- multi-timeline projects ----
const put = (dir, name, data) => {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
};
// write the files of one timeline folder (its draft file and a template-2.tmp copy of it)
export function writeTimeline(dir, style, id, content) {
  for (const n of [CONTENT_NAME[style], 'template-2.tmp']) put(dir, `Timelines/${id}/${n}`, content);
}
// replace Timelines/project.json; entries are { id, name, deleted? }
export function writeIndex(dir, mainId, entries) {
  put(dir, 'Timelines/project.json', { id: 'PROJECT-ID', main_timeline_id: mainId, timelines: entries.map(e => ({ id: e.id, name: e.name, is_marked_delete: !!e.deleted })) });
}
// turn a project made by writeProject into a 3-timeline one: main (Timeline 01), OTHER (Timeline 02) and a third.
// Every timeline gets its own name so files can be told apart.
export const THIRD_ID = 'TIMELINE-THIRD';
export function addThirdTimeline(dir, media, style, { name = 'Timeline 03' } = {}) {
  writeTimeline(dir, style, THIRD_ID, { ...sampleContent(media, THIRD_ID), future_setting: 'third timeline' });
  writeIndex(dir, MAIN_ID, [{ id: MAIN_ID, name: 'Timeline 01' }, { id: OTHER_ID, name: 'Timeline 02' }, { id: THIRD_ID, name }]);
}

// ---- projects for asset reuse (CC-011) ----
// sampleContent plus the asset kinds, with the layout real projects use (all values invented):
//  - SEG-TEXT carries a text effect: two identical `text_effect` materials with one id, listed twice, and the effect
//    also written into the text's styles (effectStyle and a texture fill);
//  - SEG-VIDEO carries a blend mode (`mix_mode`) and a video effect;
//  - SEG-SHAPE (sticker track) has a shape as its main material, SEG-SOUND (audio track) a 0.5 s sound,
//    SEG-STICKER (sticker track) a sticker.
// bare: true gives the same clips without the effects, with another shape, another (1 s) sound and no sticker, as a target.
export const EFFECT_PATH = '/made/up/cache/effect/111';
export function assetContent(media, id = MAIN_ID, { bare = false } = {}) {
  const c = sampleContent(media, id), [video] = c.tracks[0].segments, text = c.tracks[2].segments[0];
  const effect = { id: 'FX-TEXT', effect_id: '111', resource_id: '111', name: 'Invented Grain', type: 'text_effect', path: EFFECT_PATH, value: 1, category_name: 'Invented', adjust_params: [] };
  const blend = { id: 'FX-BLEND', effect_id: '222', resource_id: '222', name: 'Invented Burn', type: 'mix_mode', sub_type: 'manual_stretch', path: '/made/up/MixMode/222', value: 0.23, adjust_params: [] };
  c.materials.effects = bare ? [] : [effect, { ...effect }, blend];
  c.materials.video_effects = bare ? [] : [{ id: 'FX-VFX', effect_id: '333', resource_id: '333', name: 'Invented Blur', type: 'video_effect', path: '/made/up/cache/effect/333', value: 1, adjust_params: [{ name: 'blur', value: 0.5, default_value: 0.5 }] }];
  c.materials.texts[0] = {
    id: 'MAT-TEXT', type: 'text', use_effect_default_color: !bare, text_color: '#FFFFFF', font_size: 15, border_width: bare ? 0 : 0.08, alignment: 1,
    content: JSON.stringify({ text: bare ? 'Target words' : 'Hello', styles: [bare
      ? { range: [0, 12], size: 15, fill: { content: { solid: { color: [1, 1, 1] } } }, font: { id: '', path: '/fonts/Plain.ttf' } }
      : { range: [0, 5], size: 15, fill: { content: { texture: { range: 2, angle: 90, path: EFFECT_PATH + '/grain.png' }, render_type: 'texture' } }, effectStyle: { path: EFFECT_PATH, id: '111' }, font: { id: '', path: '/fonts/Fancy.ttf' }, bold: true }] }),
  };
  if (!bare) { text.extra_material_refs = ['ANIM-TEXT', 'FX-TEXT', 'FX-TEXT']; video.extra_material_refs.push('FX-BLEND', 'FX-VFX'); }
  c.materials.shapes = [{ id: bare ? 'MAT-SHAPE-OLD' : 'MAT-SHAPE', type: 'shape', shape_type: bare ? 2 : 5, name: bare ? 'old_item' : 'arrow_item', border_width: 4, fill_render_style: { alpha: 1 }, constant_material_id: '' }];
  c.materials.audios.push({ id: bare ? 'MAT-SOUND-OLD' : 'MAT-SOUND', type: 'sound', name: bare ? 'Invented Long Sound' : 'Invented Click', duration: (bare ? 1 : 0.5) * US, effect_id: bare ? '556' : '555', resource_id: '', path: '/made/up/cache/sound' });
  c.materials.audios.at(-1).music_id = '';
  c.materials.speeds.push({ id: 'SPEED-SOUND', type: 'speed', speed: 1 });
  const base = { speed: 1, volume: 1, visible: true, clip: null, common_keyframes: [], future_field: { keep: 'me' } };
  c.tracks.push(
    track('TRACK-STICKER', 'sticker', [{ ...base, id: 'SEG-SHAPE', material_id: c.materials.shapes[0].id, extra_material_refs: [], clip: clip(), target_timerange: range(0, 2), source_timerange: null, render_index: 4, track_render_index: 3 }]),
    track('TRACK-SOUND', 'audio', [{ ...base, id: 'SEG-SOUND', material_id: c.materials.audios.at(-1).id, extra_material_refs: ['SPEED-SOUND'], target_timerange: range(1, bare ? 1 : 0.5), source_timerange: range(0, bare ? 1 : 0.5), render_index: 5, track_render_index: 4 }]),
  );
  if (!bare) {
    c.materials.stickers = [{ id: 'MAT-STICKER', type: 'sticker', name: 'Invented Sticker', sticker_id: '777' }];
    c.tracks.push(track('TRACK-STICKER-2', 'sticker', [{ ...base, id: 'SEG-STICKER', material_id: 'MAT-STICKER', extra_material_refs: [], clip: clip(), target_timerange: range(2, 1), source_timerange: null, render_index: 6, track_render_index: 5 }]));
  }
  return c;
}
