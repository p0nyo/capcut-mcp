// capcut_set_keyframes / capcut_clear_keyframes, and keyframes after trim, split and speed changes.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { setup, findSegment } from './helpers/harness.js';
import { US } from './helpers/fixtures.js';
import { unreferencedMaterials } from '../src/core.js';

const draft = 'Sample';
const kf = (c, id, type) => (findSegment(c, id).common_keyframes.find(g => g.property_type === type) || { keyframe_list: [] }).keyframe_list;
const pts = (c, id, type) => kf(c, id, type).map(p => [p.time_offset / US, p.values[0]]);
const set = (w, a) => w.call('set_keyframes', { draft, segmentId: 'SEG-VIDEO', ...a });
const ids = c => { const out = []; for (const s of c.tracks.flatMap(t => t.segments)) for (const g of s.common_keyframes || []) { out.push(g.id); for (const p of g.keyframe_list) out.push(p.id); } return out; };

for (const style of ['mac', 'windows']) describe(`keyframes: ${style} project`, () => {
  test('a slow zoom is written in CapCut\'s own shape, saved to every copy, and read back', async t => {
    const w = await setup(t, { style });
    const r = await set(w, { property: 'scale', points: [{ timeSec: 0, value: 1 }, { timeSec: 2, value: 1.2 }] });
    assert.deepEqual([r.points, r.keyframeType, r.replacedPoints], [2, 'KFTypeScaleX', 0]);
    const c = await w.save();
    const g = findSegment(c, 'SEG-VIDEO').common_keyframes;
    assert.equal(g.length, 1);
    assert.deepEqual(Object.keys(g[0]).sort(), ['id', 'keyframe_list', 'material_id', 'property_type']);
    assert.equal(g[0].material_id, '');
    assert.deepEqual(Object.keys(g[0].keyframe_list[0]).sort(), ['curveType', 'graphID', 'id', 'left_control', 'right_control', 'string_value', 'time_offset', 'values']);
    assert.deepEqual(g[0].keyframe_list.map(p => [p.curveType, p.time_offset, p.values, p.left_control, p.right_control]),
      [['Line', 0, [1], { x: 0, y: 0 }, { x: 0, y: 0 }], ['Line', 2 * US, [1.2], { x: 0, y: 0 }, { x: 0, y: 0 }]]);
    assert.equal(new Set(ids(c)).size, ids(c).length);
    assert.deepEqual(findSegment(c, 'SEG-VIDEO').clip.scale, { x: 1, y: 1 });   // the static setting is left alone
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.deepEqual(findSegment(c, 'SEG-VIDEO').keyframe_refs, undefined);
    const seg = (await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' })).segment;
    assert.deepEqual(seg.keyframes, [{ property: 'ScaleX', points: [{ atSec: 0, value: 1, curve: 'Line' }, { atSec: 2, value: 1.2, curve: 'Line' }] }]);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('a volume change on an audio clip and on a video with sound; position X and Y', async t => {
    const w = await setup(t, { style });
    await w.call('set_keyframes', { draft, segmentId: 'SEG-AUDIO', property: 'volume', points: [{ timeSec: 0, value: 1 }, { timeSec: 1, value: 0.2 }, { timeSec: 3, value: 0.2 }] });
    await set(w, { property: 'volume', points: [{ timeSec: 1, value: 0 }] });
    await set(w, { property: 'positionX', points: [{ timeSec: 0, value: -1 }, { timeSec: 1, value: 0.5 }] });
    await set(w, { property: 'positionY', points: [{ timeSec: 0, value: 0 }] });
    const c = await w.save();
    assert.deepEqual(pts(c, 'SEG-AUDIO', 'KFTypeVolume'), [[0, 1], [1, 0.2], [3, 0.2]]);
    assert.deepEqual(pts(c, 'SEG-VIDEO', 'KFTypeVolume'), [[1, 0]]);
    assert.deepEqual(pts(c, 'SEG-VIDEO', 'KFTypePositionX'), [[0, -1], [1, 0.5]]);
    assert.deepEqual(pts(c, 'SEG-VIDEO', 'KFTypePositionY'), [[0, 0]]);
  });

  test('setting again replaces every keyframe of that property only; clearing removes one property or all', async t => {
    const w = await setup(t, { style });
    await set(w, { property: 'opacity', points: [{ timeSec: 0, value: 0 }, { timeSec: 1, value: 1 }] });
    await set(w, { property: 'rotation', points: [{ timeSec: 0, value: 0 }, { timeSec: 2, value: 90 }] });
    const r = await set(w, { property: 'opacity', points: [{ timeSec: 0.5, value: 0.5 }] });
    assert.equal(r.replacedPoints, 2);
    let c = await w.save();
    assert.deepEqual(findSegment(c, 'SEG-VIDEO').common_keyframes.map(g => g.property_type), ['KFTypeAlpha', 'KFTypeRotation']);   // the group keeps its place
    assert.deepEqual(pts(c, 'SEG-VIDEO', 'KFTypeAlpha'), [[0.5, 0.5]]);
    const one = await w.call('clear_keyframes', { draft, segmentId: 'SEG-VIDEO', property: 'opacity' });
    assert.deepEqual([one.removedProperties, one.removedPoints, one.changed], [1, 1, true]);
    c = await w.save();
    assert.deepEqual(findSegment(c, 'SEG-VIDEO').common_keyframes.map(g => g.property_type), ['KFTypeRotation']);
    const none = await w.call('clear_keyframes', { draft, segmentId: 'SEG-VIDEO', property: 'opacity' });
    assert.equal(none.changed, false);
    assert.equal((await w.call('clear_keyframes', { draft, segmentId: 'SEG-VIDEO' })).removedPoints, 2);
    c = await w.save();
    assert.deepEqual(findSegment(c, 'SEG-VIDEO').common_keyframes, []);
  });

  test('undo takes a keyframe edit back, one step at a time', async t => {
    const w = await setup(t, { style });
    await set(w, { property: 'scale', points: [{ timeSec: 0, value: 1 }, { timeSec: 1, value: 2 }] });
    await w.call('clear_keyframes', { draft, segmentId: 'SEG-VIDEO' });
    assert.equal((await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' })).segment.keyframes.length, 0);
    await w.call('undo', { draft });
    assert.equal((await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' })).segment.keyframes.length, 1);
    await w.call('undo', { draft });
    assert.equal((await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' })).segment.keyframes.length, 0);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
  });

  test('bad input is refused with a clear message and changes nothing', async t => {
    const w = await setup(t, { style });
    const disk = w.disk(), bad = (a, re) => w.refuses('set_keyframes', { draft, segmentId: 'SEG-VIDEO', property: 'scale', points: [{ timeSec: 0, value: 1 }], ...a }, re);
    await bad({ points: [] }, /at least one point/);
    await bad({ points: Array.from({ length: 101 }, (_, i) => ({ timeSec: i * 0.01, value: 1 })) }, /at most 100/);
    await bad({ points: [{ timeSec: 0, value: 1 }, { timeSec: 0, value: 2 }] }, /strictly increasing/);
    await bad({ points: [{ timeSec: 1, value: 1 }, { timeSec: 0.5, value: 2 }] }, /strictly increasing/);
    await bad({ points: [{ timeSec: 2.5, value: 1 }] }, /outside the clip \(0 to 2s/);
    await bad({ points: [{ timeSec: -0.1, value: 1 }] }, /outside the clip/);
    await bad({ points: [{ timeSec: 0, value: 50 }] }, /outside 0.01 to 10/);
    await bad({ property: 'opacity', points: [{ timeSec: 0, value: 1.5 }] }, /outside 0 to 1/);
    await bad({ property: 'volume', points: [{ timeSec: 0, value: -1 }] }, /outside 0 to 10/);
    await bad({ points: [{ timeSec: 0, value: 1e999 }] }, /./);
    await bad({ property: 'scaleX' }, /separate X and Y scale keyframes have no real example/);
    await bad({ property: 'KFTypeScaleX' }, /unknown keyframe property/);
    await bad({ property: 'blur' }, /unknown keyframe property/);
    for (const p of ['brightness', 'contrast', 'saturation']) await bad({ property: p, points: [{ timeSec: 0, value: 0 }] }, /needs a sample \(CC-007\)/);
    await bad({ segmentId: 'NOPE' }, /segment not found/);
    await bad({ segmentId: 'SEG-AUDIO' }, /video track only/);
    await bad({ segmentId: 'SEG-TEXT' }, /video track only/);
    await bad({ segmentId: 'SEG-IMAGE', property: 'volume' }, /no sound/);
    await bad({ segmentId: 'SEG-TEXT', property: 'volume' }, /no sound/);
    await w.refuses('clear_keyframes', { draft, segmentId: 'SEG-VIDEO', property: 'blur' }, /unknown keyframe property/);
    await w.refuses('clear_keyframes', { draft, segmentId: 'NOPE' }, /segment not found/);
    assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    // a clip with separate X and Y scale cannot take a uniform scale animation
    const c = w.content(); findSegment(c, 'SEG-VIDEO').clip.scale = { x: 1.5, y: 1 };
    w.add('Split', c);
    await w.refuses('set_keyframes', { draft: 'Split', segmentId: 'SEG-VIDEO', property: 'scale', points: [{ timeSec: 0, value: 1 }] }, /separate X and Y scale/);
    const c2 = w.content(); findSegment(c2, 'SEG-VIDEO').uniform_scale = { on: false, value: 1 };
    w.add('NoUni', c2);
    await w.refuses('set_keyframes', { draft: 'NoUni', segmentId: 'SEG-VIDEO', property: 'scale', points: [{ timeSec: 0, value: 1 }] }, /separate X and Y scale/);
    const c3 = w.content(); findSegment(c3, 'SEG-VIDEO').common_keyframes = [{ id: 'G', material_id: '', property_type: 'KFTypeScaleY', keyframe_list: [{ id: 'P', curveType: 'Line', time_offset: 0, values: [1] }] }];
    w.add('HasY', c3);
    await w.refuses('set_keyframes', { draft: 'HasY', segmentId: 'SEG-VIDEO', property: 'scale', points: [{ timeSec: 0, value: 1 }] }, /already has separate ScaleY/);
  });

  test('split: each half keeps its part of the curve, re-based, with an interpolated boundary point', async t => {
    const w = await setup(t, { style });
    await set(w, { property: 'scale', points: [{ timeSec: 0, value: 1 }, { timeSec: 1.5, value: 1.3 }, { timeSec: 2, value: 1.4 }] });
    await set(w, { property: 'positionX', points: [{ timeSec: 1, value: 0.2 }] });   // before the cut only: flat afterwards
    await set(w, { property: 'rotation', points: [{ timeSec: 1.5, value: 10 }] });    // after the cut only
    const { right } = await w.call('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 0.5 });
    let c = await w.save();
    const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
    const L = pts(c, 'SEG-VIDEO', 'KFTypeScaleX'), R = pts(c, right, 'KFTypeScaleX');
    assert.deepEqual(L.map(p => p[0]), [0, 0.5]); near(L[1][1], 1 + 0.3 * (0.5 / 1.5));
    assert.deepEqual(R.map(p => p[0]), [0, 1, 1.5]); near(R[0][1], L[1][1]); assert.deepEqual(R.slice(1).map(p => p[1]), [1.3, 1.4]);
    assert.deepEqual(pts(c, 'SEG-VIDEO', 'KFTypePositionX'), [[0, 0.2]]);   // held value, constant (second half of the clip is unchanged by the earlier point)
    assert.deepEqual(pts(c, right, 'KFTypePositionX'), [[0, 0.2]]);
    assert.deepEqual(pts(c, 'SEG-VIDEO', 'KFTypeRotation'), [[0, 10]]);
    assert.deepEqual(pts(c, right, 'KFTypeRotation'), [[1, 10]].map(([, v]) => [0, v]));
    assert.equal(findSegment(c, right).target_timerange.duration, 1.5 * US);
    assert.equal(new Set(ids(c)).size, ids(c).length);   // no shared ids between the halves
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('a split exactly on a point keeps that point in both halves, with no extra points', async t => {
    const w = await setup(t, { style });
    await set(w, { property: 'scale', points: [{ timeSec: 0, value: 1 }, { timeSec: 1, value: 2 }, { timeSec: 2, value: 3 }] });
    const s2 = await w.call('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 1 });
    const c = await w.save();
    assert.deepEqual(pts(c, 'SEG-VIDEO', 'KFTypeScaleX'), [[0, 1], [1, 2]]);
    assert.deepEqual(pts(c, s2.right, 'KFTypeScaleX'), [[0, 2], [1, 3]]);
  });

  test('trim: points past the new end are dropped and the end gets the interpolated value; lengthening and moving change nothing', async t => {
    const w = await setup(t, { style });
    await set(w, { property: 'scale', points: [{ timeSec: 0, value: 1 }, { timeSec: 1, value: 2 }, { timeSec: 2, value: 4 }] });
    await w.call('trim_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 0.25, srcStartSec: 0.75 });
    let c = await w.save();
    assert.deepEqual(pts(c, 'SEG-VIDEO', 'KFTypeScaleX'), [[0, 1], [1, 2], [2, 4]]);
    await w.call('trim_segment', { draft, segmentId: 'SEG-VIDEO', durSec: 1.5 });
    c = await w.save();
    assert.deepEqual(pts(c, 'SEG-VIDEO', 'KFTypeScaleX'), [[0, 1], [1, 2], [1.5, 3]]);
    await w.call('trim_segment', { draft, segmentId: 'SEG-VIDEO', durSec: 0.5 });
    c = await w.save();
    assert.deepEqual(pts(c, 'SEG-VIDEO', 'KFTypeScaleX'), [[0, 1], [0.5, 1.5]]);
    await w.call('trim_segment', { draft, segmentId: 'SEG-VIDEO', durSec: 1 });   // longer again: the end value is held
    c = await w.save();
    assert.deepEqual(pts(c, 'SEG-VIDEO', 'KFTypeScaleX'), [[0, 1], [0.5, 1.5]]);
  });

  test('speed change scales the keyframe times with the clip length', async t => {
    const w = await setup(t, { style });
    await set(w, { property: 'scale', points: [{ timeSec: 0, value: 1 }, { timeSec: 1, value: 2 }, { timeSec: 2, value: 3 }] });
    await w.call('set_props', { draft, segmentId: 'SEG-VIDEO', speed: 2 });
    let c = await w.save();
    assert.equal(findSegment(c, 'SEG-VIDEO').target_timerange.duration, 1 * US);
    assert.deepEqual(pts(c, 'SEG-VIDEO', 'KFTypeScaleX'), [[0, 1], [0.5, 2], [1, 3]]);
    await w.call('set_props', { draft, segmentId: 'SEG-VIDEO', speed: 0.5 });
    c = await w.save();
    assert.deepEqual(pts(c, 'SEG-VIDEO', 'KFTypeScaleX'), [[0, 1], [2, 2], [4, 3]].map(([a, b]) => [a, b]));
    await w.call('set_props', { draft, segmentId: 'SEG-VIDEO', volume: 0.5 });   // other props leave keyframes alone
    c = await w.save();
    assert.deepEqual(pts(c, 'SEG-VIDEO', 'KFTypeScaleX').length, 3);
  });

  test('speed up: two points that land on the same microsecond become one (the first wins)', async t => {
    const w = await setup(t, { style });
    const c0 = w.content(), s = findSegment(c0, 'SEG-VIDEO');
    s.common_keyframes = [{ id: 'G1', material_id: '', property_type: 'KFTypePositionX', keyframe_list: [
      { id: 'P1', time_offset: 1000000, values: [1] }, { id: 'P2', time_offset: 1000001, values: [2] }, { id: 'P3', time_offset: 2000000, values: [3] }] }];
    w.add('Dup', c0);
    await w.call('set_props', { draft: 'Dup', segmentId: 'SEG-VIDEO', speed: 1000000 });
    await w.call('save', { draft: 'Dup' });
    const g = findSegment(w.content('Dup'), 'SEG-VIDEO').common_keyframes[0].keyframe_list;
    assert.deepEqual(g.map(p => p.id), ['P1', 'P3']);
    assert.equal(new Set(g.map(p => p.time_offset)).size, g.length);
    assert.equal(g[0].values[0], 1);
  });

  test('keyframes that CapCut wrote itself survive a split with ids and extra fields intact', async t => {
    const w = await setup(t, { style });
    const c0 = w.content(), s = findSegment(c0, 'SEG-VIDEO');
    s.common_keyframes = [{ id: 'G1', material_id: '', property_type: 'KFTypePositionX', future_group: 1, keyframe_list: [
      { id: 'P1', curveType: 'Line', time_offset: 0, left_control: { x: 0, y: 0 }, right_control: { x: 0, y: 0 }, values: [0], string_value: '', graphID: '' },
      { id: 'P2', curveType: 'Line', time_offset: 2 * US, left_control: { x: 0, y: 0 }, right_control: { x: 0, y: 0 }, values: [1], string_value: '', graphID: '' }] }];
    w.add('Real', c0);
    const { right } = await w.call('split_segment', { draft: 'Real', segmentId: 'SEG-VIDEO', atSec: 1 });
    await w.call('save', { draft: 'Real' });
    const c = w.content('Real');
    assert.equal(findSegment(c, 'SEG-VIDEO').common_keyframes[0].id, 'G1');
    assert.equal(findSegment(c, 'SEG-VIDEO').common_keyframes[0].future_group, 1);
    assert.deepEqual(pts(c, 'SEG-VIDEO', 'KFTypePositionX'), [[0, 0], [1, 0.5]]);
    assert.deepEqual(pts(c, right, 'KFTypePositionX'), [[0, 0.5], [1, 1]]);
    assert.equal(kf(c, 'SEG-VIDEO', 'KFTypePositionX')[0].id, 'P1');
  });
});
