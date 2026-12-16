// capcut_add_effect / capcut_update_effect / capcut_remove_effect: video effects on their own track or on one clip (CC-062).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, findSegment, findMaterial, media } from './helpers/harness.js';
import { US, OTHER_ID, sampleContent } from './helpers/fixtures.js';
import { SQLITE, asset, byCategory, panel, writeCatalogue } from './helpers/catalogue.js';
import { unreferencedMaterials } from '../src/core.js';
import { mergeSettings, restrictedReason } from '../src/effects.js';
import { localAsset } from '../src/catalogue.js';

const skip = SQLITE ? false : 'the sqlite3 command line tool is not installed';
const draft = 'Sample';
// invented catalogue: effects are effect_type 7
const CATALOGUE = [byCategory('fx', asset('8001', 'Soft Blur', 7), asset('8002', 'Glow Pulse', 7), asset('8003', 'Plain Flash', 7), asset('8004', 'Never Fetched', 7), asset('8005', 'Twin FX', 7), asset('8006', 'Twin FX', 7),
  asset('8007', 'Smooth Skin', 7), asset('8009', 'AI Glow', 7), asset('8010', 'Text Pop', 18, { subType: 1 }), asset('8011', 'Kinetic Spin', 7)), panel('77', 'Body and Face', asset('8008', 'Body Sparkle', 7))];
const ADJ = (key, def, min, max) => ({ effect_key: key, default: def, min, max });
const CACHED = {
  8001: { setting: { effect_adjust_params: [ADJ('effects_adjust_blur', 0.5, 0, 1), ADJ('effects_adjust_size', 50, 10, 100)] } },
  8002: { setting: { effect_adjust_params: [ADJ('effects_adjust_speed', 0.3, 0, 2)] } },
  8003: { setting: {} }, 8005: {}, 8006: {},
  8007: { manual_beauty_face: { a: 1 }, setting: { effect_adjust_params: [ADJ('effects_adjust_smooth', 0.5, 0, 1)] } },
  8008: {}, 8009: {},
  // an ordinary effect: lumiai_material_properties is the shader parameter block of ordinary effects, not a sign of a face or body effect
  8011: { setting: { lumiai_material_properties: { a: 1 }, effect_adjust_params: [ADJ('effects_adjust_blur', 0.5, 0, 1)] } },
};

async function world(t, { style = 'mac', copies, content } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-fx-test-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cat = path.join(home, 'ressdk_db'), cache = path.join(home, 'effect');
  fs.mkdirSync(cat); fs.mkdirSync(cache, { recursive: true });
  await writeCatalogue(cat, '100', { main: CATALOGUE });
  for (const [id, extra] of Object.entries(CACHED)) {
    const dir = path.join(cache, id, `hash${id}`); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), '{}'); fs.writeFileSync(path.join(dir, 'extra.json'), JSON.stringify(extra));
  }
  const w = await setup(t, { style, copies, env: { CAPCUT_CATALOGUE_DIR: cat, CAPCUT_ASSET_CACHE_DIR: cache, CAPCUT_CATALOGUE_REFRESH_SEC: '0', TMPDIR: home, TEMP: home, TMP: home } });
  w.cache = cache;
  if (content) { const c = sampleContent(media); content(c); w.add(draft, c, { copies, style }); }   // before any call, so no session holds the old file
  return w;
}
const add = (w, args) => w.call('add_effect', { draft, ...args });
const upd = (w, args) => w.call('update_effect', { draft, ...args });
const rem = (w, args) => w.call('remove_effect', { draft, ...args });
// a refused call changes nothing: not the files, not the session
const refuses = async (w, tool, args, pattern) => {
  const disk = w.disk(), look = () => w.call('read_timeline', { draft, detail: 'full' }), before = await look();
  await w.refuses(tool, { draft, ...args }, pattern);
  assert.deepEqual(w.disk(), disk); assert.deepEqual(await look(), before);
};
// hand-made project pieces in the layout of real effects (invented names and ids)
const fxMat = (id, resource, name, over) => ({ id, effect_id: resource, resource_id: resource, name, type: 'video_effect', sub_type: 0, bind_segment_id: '', path: `/cache/${resource}/h`, value: 1, category_id: '', category_name: '',
  platform: 'all', apply_target_type: 2, source_platform: 1, version: '', item_effect_type: 0, adjust_params: [], time_range: null, apply_time_range: null, render_index: 0, track_render_index: 0, common_keyframes: [], ...over });
const effectClip = (id, mat, start, dur) => ({ id, material_id: mat, extra_material_refs: [], source_timerange: null, target_timerange: { start: start * US, duration: dur * US }, clip: null, render_index: 11000, track_render_index: 0, speed: 1, volume: 1, visible: true });
const effectTrack = (id, segments) => ({ id, type: 'effect', attribute: 0, flag: 0, is_default_name: true, name: '', segments });
const effectTracks = c => c.tracks.filter(t => t.type === 'effect');
const fx = c => c.materials.video_effects || [];

for (const style of ['mac', 'windows']) describe(`effects: ${style} project`, { skip }, () => {
  test('on its own track: new effect track, real field layout, settings in the effect\'s units, saved to every copy', async t => {
    const w = await world(t, { style, copies: true });
    const r = await add(w, { asset: 'soft blur', atSec: 0.5, durSec: 1, settings: { blur: 0.8 } });
    assert.equal(r.newTrack, true); assert.equal(r.trackIndex, 1, 'before the audio track, as in real projects');
    assert.deepEqual(r.settings, [{ name: 'blur', value: 0.8, default: 0.5, min: 0, max: 1 }, { name: 'size', value: 50, default: 50, min: 10, max: 100 }]);
    assert.ok(r.warnings.some(x => /UNVERIFIED/.test(x)));
    const c = await w.save();
    const [tr] = effectTracks(c);
    assert.deepEqual([tr.type, tr.flag, tr.attribute, tr.name, tr.is_default_name, tr.segments.length], ['effect', 0, 0, '', true, 1]);
    const [s] = tr.segments, m = fx(c)[0];
    assert.deepEqual(s.target_timerange, { start: 0.5 * US, duration: US });
    assert.deepEqual([s.material_id, s.source_timerange, s.clip, s.extra_material_refs, s.render_index, s.track_render_index, s.speed, s.visible], [m.id, null, null, [], 11000, 1, 1, true]);
    assert.deepEqual([m.type, m.effect_id, m.resource_id, m.name, m.apply_target_type, m.render_index, m.track_render_index, m.path, m.bind_segment_id, m.value],
      ['video_effect', '8001', '8001', 'Soft Blur', 2, 0, 0, path.join(w.cache, '8001', 'hash8001'), '', 1]);
    assert.notEqual(m.id, m.effect_id);
    assert.deepEqual(m.adjust_params, [{ name: 'effects_adjust_blur', value: 0.8, default_value: 0.5 }, { name: 'effects_adjust_size', value: 50, default_value: 50 }]);
    assert.equal(c.duration, 3 * US, 'the timeline does not get longer');
    assert.deepEqual(unreferencedMaterials(c), []);
    const v = await w.call('validate', { draft });
    assert.equal(v.ok, true); assert.deepEqual(v.warnings.filter(x => /effect/.test(x)), []);
    const seg = await w.call('read_segment', { draft, segmentId: s.id });
    assert.deepEqual(seg.segment.effect, { name: 'Soft Blur', settings: [{ name: 'blur', value: 0.8, default: 0.5 }, { name: 'size', value: 50, default: 50 }] });
    const tl = await w.call('read_timeline', { draft });
    assert.equal(tl.tracks[1].segments[0].effect.name, 'Soft Blur');
    assert.deepEqual(c.tracks.map(x => x.type), ['video', 'effect', 'audio', 'text']);
  });

  test('on one clip: listed after the speed and before the canvas, whole clip, the clip itself is untouched', async t => {
    const w = await world(t, { style });
    const before = JSON.parse(JSON.stringify(findSegment(w.content(), 'SEG-VIDEO')));
    const r = await add(w, { asset: '8002', segmentId: 'SEG-VIDEO', settings: { effects_adjust_speed: 1.5 } });
    assert.equal(r.segmentId, 'SEG-VIDEO');
    const c = await w.save(), seg = findSegment(c, 'SEG-VIDEO'), m = findMaterial(c, r.effectId);
    const refs = seg.extra_material_refs;
    assert.deepEqual(refs.filter(x => x !== r.effectId), before.extra_material_refs);
    assert.equal(refs.indexOf(r.effectId), refs.indexOf('SPEED-VIDEO') + 1); assert.ok(refs.indexOf(r.effectId) < refs.indexOf('CANVAS-VIDEO'));
    assert.deepEqual([m.type, m.apply_target_type, m.render_index, m.time_range, m.name], ['video_effect', 0, 11000, null, 'Glow Pulse']);
    assert.deepEqual(m.adjust_params, [{ name: 'effects_adjust_speed', value: 1.5, default_value: 0.3 }]);
    assert.deepEqual({ ...seg, extra_material_refs: before.extra_material_refs }, before);
    assert.equal(effectTracks(c).length, 0);
    assert.equal(c.materials.video_effects.length, 1);
    const read = await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' });
    assert.ok(read.segment.extras.some(e => e.kind === 'effect' && e.name === 'Glow Pulse'));
    assert.equal((await w.call('validate', { draft })).ok, true);
    // an image clip works too
    await add(w, { asset: 'Plain Flash', segmentId: 'SEG-IMAGE' });
  });

  test('overlap: same track refused, a free track is reused, a busy one gets a new track; different tracks may overlap', async t => {
    const w = await world(t, { style });
    await add(w, { asset: '8001', atSec: 0, durSec: 1 });
    await refuses(w, 'add_effect', { asset: '8002', atSec: 0.5, durSec: 1, trackIndex: 1 }, /already on that track/);
    const b = await add(w, { asset: '8002', atSec: 1, durSec: 1 });
    assert.equal(b.trackIndex, 1, 'touching ends do not overlap, so the same track is used');
    const c2 = await add(w, { asset: '8002', atSec: 0.5, durSec: 2 });
    assert.deepEqual([c2.trackIndex, c2.newTrack], [2, true]);
    await refuses(w, 'add_effect', { asset: '8003', atSec: 0.5, durSec: 0.5, trackIndex: 2 }, /already on that track/);
    const c = await w.save();
    assert.equal(effectTracks(c).length, 2);
    assert.equal((await w.call('validate', { draft })).ok, true);
    const ris = effectTracks(c).flatMap(x => x.segments.map(s => s.render_index));
    assert.equal(new Set(ris).size, ris.length, 'every effect clip has its own layer number');
  });

  test('refusals change nothing: place, asset, ranges, names, timeline', async t => {
    const w = await world(t, { style });
    const base = { asset: 'Soft Blur' };
    await refuses(w, 'add_effect', { ...base }, /one place/);
    await refuses(w, 'add_effect', { ...base, atSec: 0 }, /one place/);
    await refuses(w, 'add_effect', { ...base, segmentId: 'SEG-VIDEO', atSec: 0, durSec: 1 }, /one place/);
    await refuses(w, 'add_effect', { ...base, segmentId: 'SEG-VIDEO', trackIndex: 3 }, /one place/);
    await refuses(w, 'add_effect', { asset: 'Nothing Like It', atSec: 0, durSec: 1 }, /no effect "Nothing Like It"/);
    await refuses(w, 'add_effect', { asset: 'Twin FX', atSec: 0, durSec: 1 }, /several effects/);
    await refuses(w, 'add_effect', { asset: 'Never Fetched', atSec: 0, durSec: 1 }, /not downloaded/);
    await refuses(w, 'add_effect', { asset: 'Text Pop', atSec: 0, durSec: 1 }, /no effect/);
    await refuses(w, 'add_effect', { ...base, atSec: 0, durSec: 1, settings: { blur: 1.01 } }, /outside 0 to 1/);
    await refuses(w, 'add_effect', { ...base, atSec: 0, durSec: 1, settings: { size: 9 } }, /outside 10 to 100/);
    await refuses(w, 'add_effect', { ...base, atSec: 0, durSec: 1, settings: { sharpness: 1 } }, /no setting "sharpness".*blur, size/);
    await refuses(w, 'add_effect', { asset: 'Plain Flash', atSec: 0, durSec: 1, settings: { blur: 1 } }, /no (adjustable )?settings|no setting/);
    await refuses(w, 'add_effect', { ...base, atSec: 2.5, durSec: 1 }, /within the timeline/);
    await refuses(w, 'add_effect', { ...base, atSec: 0, durSec: 0 }, /./);
    await refuses(w, 'add_effect', { ...base, atSec: 0, durSec: 1e300 }, /out of range|within/);
    await refuses(w, 'add_effect', { ...base, atSec: 0, durSec: 1, trackIndex: 0 }, /not an effect track/);
    await refuses(w, 'add_effect', { ...base, atSec: 0, durSec: 1, trackIndex: 9 }, /no track at index 9/);
    await refuses(w, 'add_effect', { ...base, segmentId: 'SEG-AUDIO' }, /not a video or image clip/);
    await refuses(w, 'add_effect', { ...base, segmentId: 'SEG-TEXT' }, /not a video or image clip/);
    await refuses(w, 'add_effect', { ...base, segmentId: 'NOPE' }, /segment not found/);
  });

  test('AI, body and face effects are refused (CC-063)', async t => {
    const w = await world(t, { style });
    await refuses(w, 'add_effect', { asset: 'Smooth Skin', atSec: 0, durSec: 1 }, /face, body or AI/);
    await refuses(w, 'add_effect', { asset: 'Body Sparkle', atSec: 0, durSec: 1 }, /AI, body or face/);
    await refuses(w, 'add_effect', { asset: 'AI Glow', atSec: 0, durSec: 1 }, /AI/);
    assert.match(restrictedReason({ categoryName: 'Face' }), /category/);
    assert.equal(restrictedReason({ categoryName: 'Basic', name: 'Blur' }), null);
  });

  test('update: settings by name inside the range, time on its own track, clip effects by effectId', async t => {
    const w = await world(t, { style });
    const a = await add(w, { asset: 'Soft Blur', atSec: 0, durSec: 1, settings: { blur: 0.2 } });
    const u = await upd(w, { segmentId: a.segmentId, settings: { size: 80 } });
    assert.deepEqual(u.settings.map(x => x.value), [0.2, 80]);
    await upd(w, { segmentId: a.segmentId, atSec: 1, durSec: 1.5 });
    const c = await w.save(), s = findSegment(c, a.segmentId), m = findMaterial(c, a.effectId);
    assert.deepEqual(s.target_timerange, { start: US, duration: 1.5 * US });
    assert.deepEqual(m.adjust_params.map(p => [p.name, p.value, p.default_value]), [['effects_adjust_blur', 0.2, 0.5], ['effects_adjust_size', 80, 50]]);
    assert.equal(c.duration, 3 * US);
    // a clip effect
    const b = await add(w, { asset: 'Glow Pulse', segmentId: 'SEG-IMAGE' }), b2 = await add(w, { asset: 'Plain Flash', segmentId: 'SEG-IMAGE' });
    await refuses(w, 'update_effect', { segmentId: 'SEG-IMAGE', settings: { speed: 1 } }, /has 2 effects/);
    await upd(w, { segmentId: 'SEG-IMAGE', effectId: b.effectId, settings: { speed: 2 } });
    assert.equal(findMaterial(w.content(), b.effectId), undefined, 'not saved yet');
    const c2 = await w.save();
    assert.equal(findMaterial(c2, b.effectId).adjust_params[0].value, 2);
    assert.ok(findMaterial(c2, b2.effectId));
  });

  test('update refusals change nothing', async t => {
    const w = await world(t, { style });
    const a = await add(w, { asset: 'Soft Blur', atSec: 0, durSec: 1 }), b = await add(w, { asset: 'Soft Blur', atSec: 1, durSec: 1 });
    const clip = await add(w, { asset: 'Glow Pulse', segmentId: 'SEG-VIDEO' });
    await refuses(w, 'update_effect', { segmentId: a.segmentId }, /nothing to change/);
    await refuses(w, 'update_effect', { segmentId: a.segmentId, settings: { blur: 2 } }, /outside 0 to 1/);
    await refuses(w, 'update_effect', { segmentId: a.segmentId, settings: { nope: 0.5 } }, /no setting "nope"/);
    await refuses(w, 'update_effect', { segmentId: a.segmentId, atSec: 0.5 }, /already on that track/);
    await refuses(w, 'update_effect', { segmentId: a.segmentId, atSec: 2.5 }, /within the timeline/);
    await refuses(w, 'update_effect', { segmentId: a.segmentId, durSec: 100 }, /within the timeline/);
    await refuses(w, 'update_effect', { segmentId: 'SEG-VIDEO', atSec: 1 }, /only move an effect on its own track/);
    await refuses(w, 'update_effect', { segmentId: 'SEG-IMAGE', settings: { blur: 1 } }, /no video effect/);
    await refuses(w, 'update_effect', { segmentId: 'SEG-VIDEO', effectId: 'NOPE', settings: { speed: 1 } }, /does not use the effect/);
    await refuses(w, 'update_effect', { segmentId: a.segmentId, effectId: b.effectId, settings: { blur: 1 } }, /not the effect of clip/);
    assert.ok(clip.effectId);
  });

  test('a setting cannot be checked without the effect\'s folder: reused from the project, then refused', async t => {
    const w = await world(t, { style });
    const a = await add(w, { asset: 'Soft Blur', atSec: 0, durSec: 1 });
    fs.rmSync(path.join(w.cache, '8001'), { recursive: true });
    // the project still holds the effect: reused as written, the path is the project's
    const b = await add(w, { asset: 'Soft Blur', atSec: 1, durSec: 1 });
    await refuses(w, 'update_effect', { segmentId: b.segmentId, settings: { blur: 0.3 } }, /range of "blur" is not known/);
    const c = await w.save();
    assert.equal(findMaterial(c, b.effectId).path, findMaterial(c, a.effectId).path);
    assert.deepEqual(findMaterial(c, b.effectId).adjust_params.map(p => p.value), [0.5, 50]);
    await refuses(w, 'add_effect', { asset: 'Soft Blur', atSec: 0, durSec: 1, settings: { blur: 0.3 } }, /not known/);
  });

  test('remove: the clip and its material go, orphans are cleaned, an emptied track stays', async t => {
    const w = await world(t, { style });
    const a = await add(w, { asset: 'Soft Blur', atSec: 0, durSec: 1 }), b = await add(w, { asset: 'Glow Pulse', segmentId: 'SEG-VIDEO' });
    const r = await rem(w, { segmentId: a.segmentId });
    assert.equal(r.materialDeleted, true); assert.match(r.note, /empty/);
    const r2 = await rem(w, { segmentId: 'SEG-VIDEO' });
    assert.equal(r2.materialDeleted, true);
    const c = await w.save();
    assert.deepEqual(fx(c), []); assert.deepEqual(unreferencedMaterials(c), []);
    assert.deepEqual(effectTracks(c).map(x => x.segments), [[]]);
    assert.deepEqual(findSegment(c, 'SEG-VIDEO').extra_material_refs, ['SPEED-VIDEO', 'CANVAS-VIDEO']);
    assert.equal((await w.call('validate', { draft })).ok, true);
    await refuses(w, 'remove_effect', { segmentId: 'SEG-VIDEO' }, /no video effect/);
    await refuses(w, 'remove_effect', { segmentId: 'NOPE' }, /segment not found/);
    assert.ok(b.effectId);
  });

  test('undo steps back over each effect edit; dryRun changes nothing', async t => {
    const w = await world(t, { style });
    const disk = w.disk(), look = () => w.call('read_timeline', { draft, detail: 'full' }), start = await look();
    const dry = await add(w, { asset: 'Soft Blur', atSec: 0, durSec: 1, dryRun: true });
    assert.equal(dry.dryRun, true); assert.deepEqual(await look(), start);
    const a = await add(w, { asset: 'Soft Blur', atSec: 0, durSec: 1 });
    const added = await look();
    const d2 = await upd(w, { segmentId: a.segmentId, settings: { blur: 0.9 }, dryRun: true });
    assert.equal(d2.dryRun, true); assert.equal(d2.settings[0].value, 0.9); assert.deepEqual(await look(), added);
    const d3 = await rem(w, { segmentId: a.segmentId, dryRun: true });
    assert.equal(d3.dryRun, true); assert.deepEqual(await look(), added);
    await upd(w, { segmentId: a.segmentId, settings: { blur: 0.9 } });
    await rem(w, { segmentId: a.segmentId });
    const names = [];
    for (let i = 0; i < 3; i++) names.push((await w.call('undo', { draft })).undid);
    assert.deepEqual(names, ['remove_effect', 'update_effect', 'add_effect']);
    assert.deepEqual(await look(), start); assert.deepEqual(w.disk(), disk);
  });

  test('a clip effect: undo restores the clip\'s own list', async t => {
    const w = await world(t, { style });
    const before = await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' });
    await add(w, { asset: 'Soft Blur', segmentId: 'SEG-VIDEO' });
    await w.call('undo', { draft });
    assert.deepEqual(await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' }), before);
  });

  test('another timeline: only it changes', async t => {
    const w = await world(t, { style: 'mac', copies: true });
    const mainBefore = fs.readFileSync(w.mainFile(), 'utf8');
    const r = await add(w, { asset: 'Soft Blur', atSec: 0, durSec: 1, timeline: OTHER_ID });
    await upd(w, { segmentId: r.segmentId, settings: { blur: 0.1 }, timeline: OTHER_ID });
    await w.call('save', { draft, timeline: OTHER_ID });
    const saved = JSON.parse(fs.readFileSync(w.file(`Timelines/${OTHER_ID}/draft_info.json`), 'utf8'));
    assert.equal(effectTracks(saved).length, 1); assert.equal(fx(saved)[0].adjust_params[0].value, 0.1);
    assert.equal(fs.readFileSync(w.mainFile(), 'utf8'), mainBefore);
    await w.refuses('remove_effect', { draft, segmentId: r.segmentId }, /segment not found/);
  });

  test('validate warns about an effect clip without its effect, and about an effect nobody uses', async t => {
    const w = await world(t, { style });
    const a = await add(w, { asset: 'Soft Blur', atSec: 0, durSec: 1 });
    const c = await w.save();
    const bad = JSON.parse(JSON.stringify(c));
    bad.materials.video_effects = [];
    bad.materials.video_effects.push({ ...c.materials.video_effects[0], id: 'FX-UNUSED' });
    w.add(draft, bad, { copies: false, style });
    const v = await w.call('validate', { draft });
    assert.ok(v.warnings.some(x => x.includes(`effect clip ${a.segmentId} names the effect ${a.effectId}, which does not exist`)), JSON.stringify(v.warnings));
    assert.ok(v.warnings.some(x => /effect FX-UNUSED .* is used by no clip/.test(x)));
  });
  test('a catalogue effect with lumiai_material_properties is ordinary and allowed; a body/face category is refused', async t => {
    const w = await world(t, { style });
    const r = await add(w, { asset: 'Kinetic Spin', atSec: 0, durSec: 1 });
    assert.ok(r.effectId);
    await refuses(w, 'add_effect', { asset: 'Body Sparkle', atSec: 0, durSec: 1 }, /category "Body and Face"/);
  });

  test('an effect already used in the project is allowed even if it looks restricted, with a warning', async t => {
    const w = await world(t, { style, content: c => {
      c.materials.video_effects = [fxMat('FX-OLD', '8008', 'Body Sparkle', { category_name: 'Body and Face' })];
      c.tracks.splice(1, 0, effectTrack('TRACK-FX', [effectClip('FXSEG-OLD', 'FX-OLD', 0, 1)]));
    } });
    const r = await add(w, { asset: 'body sparkle', atSec: 1, durSec: 1 });
    assert.ok(r.warnings.some(x => /UNVERIFIED: this effect looks like an AI, body or face effect/.test(x)));
  });

  test('a plain add takes the effect\'s default, never the value of an effect already in the project', async t => {
    const w = await world(t, { style });
    await add(w, { asset: 'Soft Blur', atSec: 0, durSec: 1, settings: { blur: 0.9 } });
    const b = await add(w, { asset: 'Soft Blur', atSec: 1, durSec: 1 });
    assert.deepEqual(b.settings.map(x => x.value), [0.5, 50]);
    const u = await upd(w, { segmentId: b.segmentId, settings: { size: 20 } });
    assert.deepEqual(u.settings.map(x => x.value), [0.5, 20], 'an update changes only the named setting');
    // the folder is gone: the project's effect gives the names and defaults, and again the value is the default
    fs.rmSync(path.join(w.cache, '8001'), { recursive: true });
    const d = await add(w, { asset: 'Soft Blur', segmentId: 'SEG-IMAGE' });
    assert.deepEqual(d.settings.map(x => x.value), [0.5, 50]);
  });

  test('the end of the timeline: ending exactly at the last clip is fine, a hair later is refused; validate warns when clips move under an effect', async t => {
    const w = await world(t, { style });
    const e = await add(w, { asset: 'Soft Blur', atSec: 2, durSec: 1 });
    await refuses(w, 'add_effect', { asset: 'Soft Blur', atSec: 2, durSec: 1.000001, trackIndex: 1 }, /within the timeline/);
    await refuses(w, 'update_effect', { segmentId: e.segmentId, durSec: 1.000001 }, /within the timeline/);
    assert.deepEqual((await w.call('validate', { draft })).warnings.filter(x => /effect/.test(x)), []);
    await w.call('delete_segment', { draft, segmentId: 'SEG-IMAGE' }); await w.call('delete_segment', { draft, segmentId: 'SEG-AUDIO' });
    const v = await w.call('validate', { draft });
    assert.ok(v.warnings.some(x => x.includes(`effect clip ${e.segmentId} ends at 3s, after the last clip (2s)`)), JSON.stringify(v.warnings));
  });

  test('deleting a clip also drops the effect materials only it used (delete_segment, ripple_delete)', async t => {
    const w = await world(t, { style });
    const a = await add(w, { asset: 'Soft Blur', atSec: 0, durSec: 1 }), b = await add(w, { asset: 'Glow Pulse', segmentId: 'SEG-VIDEO' }), c2 = await add(w, { asset: 'Plain Flash', segmentId: 'SEG-IMAGE' });
    await w.call('delete_segment', { draft, segmentId: a.segmentId });
    await w.call('delete_segment', { draft, segmentId: 'SEG-VIDEO' });
    await w.call('ripple_delete', { draft, segmentId: 'SEG-IMAGE' });
    const c = await w.save();
    assert.deepEqual(fx(c), []); assert.ok(b.effectId && c2.effectId);
    assert.deepEqual((await w.call('validate', { draft })).warnings.filter(x => /effect/.test(x)), []);
  });

  test('update: an effect may move inside its own old range; a shared effect-track material is copied; a still-used effect is not removed', async t => {
    const w = await world(t, { style, content: c => {
      c.materials.video_effects = [fxMat('FX-A', '8001', 'Soft Blur', { adjust_params: [{ name: 'effects_adjust_blur', value: 0.5, default_value: 0.5 }, { name: 'effects_adjust_size', value: 50, default_value: 50 }] })];
      c.tracks.splice(1, 0, effectTrack('TRACK-FX1', [effectClip('FXSEG-1', 'FX-A', 0, 1)]), effectTrack('TRACK-FX2', [effectClip('FXSEG-2', 'FX-A', 1, 1)]));
      c.tracks[0].segments[0].extra_material_refs.splice(1, 0, 'FX-A');   // also listed by a video clip
    } });
    await upd(w, { segmentId: 'FXSEG-1', atSec: 0.5 });   // 0.5-1.5 overlaps its own old 0-1: not an overlap with itself
    const u = await upd(w, { segmentId: 'FXSEG-1', settings: { blur: 0.9 } });
    assert.ok(u.warnings.some(x => /shared/.test(x)));
    assert.notEqual(u.effectId, 'FX-A');
    await refuses(w, 'remove_effect', { segmentId: 'SEG-VIDEO' }, /also used by/);
    const c = await w.save();
    assert.equal(findMaterial(c, 'FX-A').adjust_params[0].value, 0.5, 'the other clips keep theirs');
    assert.equal(findSegment(c, 'FXSEG-2').material_id, 'FX-A');
    assert.equal(findSegment(c, 'FXSEG-1').material_id, u.effectId);
    assert.equal(fx(c).length, 2);
  });

  test('on one clip: after speeds and placeholder_infos, before other effects; a second effect goes after the first', async t => {
    const w = await world(t, { style, content: c => {
      c.materials.placeholder_infos = [{ id: 'PH-1', type: 'placeholder_info' }];
      c.materials.effects = [{ id: 'EFFECT-X', type: 'sharpen', name: 'Invented Sharpen', value: 0.4 }];
      c.tracks[0].segments[0].extra_material_refs = ['SPEED-VIDEO', 'PH-1', 'EFFECT-X', 'CANVAS-VIDEO'];
    } });
    const a = await add(w, { asset: 'Soft Blur', segmentId: 'SEG-VIDEO' }), b = await add(w, { asset: 'Glow Pulse', segmentId: 'SEG-VIDEO' });
    const c = await w.save();
    assert.deepEqual(findSegment(c, 'SEG-VIDEO').extra_material_refs, ['SPEED-VIDEO', 'PH-1', a.effectId, b.effectId, 'EFFECT-X', 'CANVAS-VIDEO']);
  });

  test('finding the effect: any case, exact names only, project effects ambiguous, only video_effect materials count', async t => {
    const w = await world(t, { style, content: c => {
      c.materials.video_effects = [fxMat('FX-P1', '8002', 'Dup Name', {}), fxMat('FX-P2', '8003', 'Dup Name', {}), fxMat('FX-NOT', '9999', 'Soft Blur', { type: 'not_an_effect' })];
    } });
    await add(w, { asset: 'SOFT BLUR', atSec: 0, durSec: 1 });
    const c = await w.save();
    assert.equal(c.materials.video_effects.find(m => m.name === 'Soft Blur' && m.type === 'video_effect').resource_id, '8001', 'the catalogue effect, not the other kind of material');
    await refuses(w, 'add_effect', { asset: 'Soft', atSec: 1, durSec: 1 }, /no effect "Soft"/);
    await refuses(w, 'add_effect', { asset: 'dup name', atSec: 1, durSec: 1 }, /matches 2 effects this project uses/);
    await add(w, { asset: 'FX-P1', atSec: 1, durSec: 1 });   // by the project's material id: one effect
  });
  test('deleting clips: an effect material still used by another effect clip stays; other materials are untouched', async t => {
    for (const how of ['delete_segment', 'ripple_delete']) {
      const w = await world(t, { style, content: c => {
        c.materials.video_effects = [fxMat('FX-A', '8001', 'Soft Blur', {})];
        c.tracks.splice(1, 0, effectTrack('TRACK-FX1', [effectClip('FXSEG-1', 'FX-A', 0, 1)]), effectTrack('TRACK-FX2', [effectClip('FXSEG-2', 'FX-A', 1, 1)]));
      } });
      await w.call(how, { draft, segmentId: 'FXSEG-1' });
      let c = await w.save();
      assert.deepEqual(fx(c).map(m => m.id), ['FX-A'], how);
      await w.call(how, { draft, segmentId: 'FXSEG-2' });
      assert.deepEqual(fx(await w.save()), [], how);
      await w.call(how, { draft, segmentId: 'SEG-VIDEO' });
      c = await w.save();
      for (const id of ['MAT-VIDEO', 'SPEED-VIDEO', 'CANVAS-VIDEO']) assert.ok(findMaterial(c, id), `${how}: ${id} stays as before`);
    }
  });

  test('a new effect track: later tracks are renumbered; with layer numbers that do not match, it goes last and nothing is renumbered', async t => {
    const w = await world(t, { style, content: c => c.tracks.forEach((tr, i) => tr.segments.forEach(s => { s.track_render_index = i; })) });
    const a = await add(w, { asset: 'Soft Blur', atSec: 0, durSec: 1 });
    const c = await w.save();
    assert.deepEqual(c.tracks.map(x => x.type), ['video', 'effect', 'audio', 'text']);
    assert.deepEqual(c.tracks.map(x => x.segments.map(s => s.track_render_index)), [[0, 0], [1], [2], [3]]);
    assert.equal(a.warnings.filter(x => /added at the end/.test(x)).length, 0);
    const w2 = await world(t, { style, content: c2 => { c2.tracks[2].segments[0].track_render_index = 7; } });
    const b = await add(w2, { asset: 'Soft Blur', atSec: 0, durSec: 1 });
    const d = await w2.save();
    assert.deepEqual(d.tracks.map(x => x.type), ['video', 'audio', 'text', 'effect']);
    assert.equal(b.trackIndex, 3);
    assert.ok(b.warnings.some(x => /UNVERIFIED: the effect track was added at the end/.test(x)));
    assert.equal(d.tracks[2].segments[0].track_render_index, 7, 'not renumbered');
    assert.equal(d.tracks[3].segments[0].track_render_index, 3);
  });

  test('a new effect takes the asset\'s default, not the default_value an old project entry carries', async t => {
    const w = await world(t, { style, content: c => {
      c.materials.video_effects = [fxMat('FX-A', '8001', 'Soft Blur', { adjust_params: [{ name: 'effects_adjust_blur', value: 0.2, default_value: 0.9 }, { name: 'effects_adjust_size', value: 70 }] })];
      c.tracks.splice(1, 0, effectTrack('TRACK-FX', [effectClip('FXSEG-1', 'FX-A', 0, 1)]));
    } });
    const r = await add(w, { asset: 'Soft Blur', atSec: 1, durSec: 1 });
    const m = findMaterial(await w.save(), r.effectId);
    assert.deepEqual(m.adjust_params, [{ name: 'effects_adjust_blur', value: 0.5, default_value: 0.5 }, { name: 'effects_adjust_size', value: 50, default_value: 50 }]);
  });
});

describe('effects: restricted kinds and settings rules (no project)', () => {
  test('category and name rules; unmarked face and body effects are not detectable', () => {
    for (const categoryName of ['Face', 'Body effects', 'AI Effects', 'Portrait', 'Beauty', 'Avatar']) assert.match(restrictedReason({ categoryName }), /category/, categoryName);
    for (const categoryName of ['Basic', 'Trending', 'Fairy', 'Airy', 'Facade', 'Embody']) assert.equal(restrictedReason({ categoryName, name: 'Soft Blur' }), null, categoryName);
    assert.match(restrictedReason({ name: 'AI Glow' }), /AI/);
    assert.match(restrictedReason({ markers: ['manual_beauty_face'] }), /manual_beauty_face/);
    assert.match(restrictedReason({ markers: ['setting.beauty_body_preset'] }), /beauty_body_preset/);
    assert.equal(restrictedReason({ markers: ['setting.lumiai_material_properties'] }), null);
    assert.equal(restrictedReason({ categoryName: 'Basic', name: 'Smooth Skin' }), null, 'a face effect without a marker or category word cannot be told');
  });
  test('the asset folder reader names markers with their place (top level, or setting.)', t => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-fx-cache-')));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const was = process.env.CAPCUT_ASSET_CACHE_DIR; process.env.CAPCUT_ASSET_CACHE_DIR = home;
    t.after(() => { if (was === undefined) delete process.env.CAPCUT_ASSET_CACHE_DIR; else process.env.CAPCUT_ASSET_CACHE_DIR = was; });
    const put = (id, extra) => { const d = path.join(home, id, 'h'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'extra.json'), JSON.stringify(extra)); };
    put('1', { manual_beauty_face: {} }); put('2', { setting: { beauty_body_x: 1, lumiai_material_properties: {} } }); put('3', { setting: { effect_adjust_params: [] } });
    assert.deepEqual(localAsset('1').markers, ['manual_beauty_face']);
    assert.deepEqual(localAsset('2').markers, ['setting.beauty_body_x']);
    assert.deepEqual(localAsset('3').markers, []);
  });
  test('settings must be an object', () => {
    const params = [{ name: 'effects_adjust_blur', default: 0.5, min: 0, max: 1 }];
    assert.throws(() => mergeSettings(params, [], [['blur', 1]]), /must be an object/);
    assert.throws(() => mergeSettings(params, [], 'blur'), /must be an object/);
  });
});

describe('effects: settings rules', () => {
  const params = [{ name: 'effects_adjust_blur', default: 0.5, min: 0, max: 1 }];
  test('names with or without the prefix, range edges, unknown and twice', () => {
    assert.deepEqual(mergeSettings(params, [], { blur: 0 })[0].value, 0);
    assert.deepEqual(mergeSettings(params, [], { effects_adjust_blur: 1 })[0].value, 1);
    assert.throws(() => mergeSettings(params, [], { blur: -0.001 }), /outside 0 to 1/);
    assert.throws(() => mergeSettings(params, [], { blur: NaN }), /finite number/);
    assert.throws(() => mergeSettings(params, [], { zoom: 1 }), /no setting "zoom"/);
    assert.throws(() => mergeSettings(params, [], { blur: 1, effects_adjust_blur: 0.5 }), /twice/);
    assert.deepEqual(mergeSettings(params, [{ name: 'effects_adjust_blur', value: 0.7, default_value: 0.5 }], {})[0].value, 0.7);
  });
});
