// capcut_set_fade: fade in / out on audio clips and on video clips with sound.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { setup, findSegment, findMaterial } from './helpers/harness.js';
import { US } from './helpers/fixtures.js';
import { unreferencedMaterials } from '../src/core.js';

const draft = 'Sample';
const fadeOf = (c, segId) => { const s = findSegment(c, segId); return (c.materials.audio_fades || []).filter(f => s.extra_material_refs.includes(f.id)); };
const fade = (w, args) => w.call('set_fade', { draft, ...args });

for (const style of ['mac', 'windows']) describe(`set_fade: ${style} project`, () => {
  test('an audio clip gets a fade; it saves to every copy and reads back', async t => {
    const w = await setup(t, { style });
    const r = await fade(w, { segmentId: 'SEG-AUDIO', inSec: 0.5, outSec: 1.25 });
    assert.deepEqual([r.fadeInSec, r.fadeOutSec, r.changed], [0.5, 1.25, true]);
    const seg = await w.call('read_segment', { draft, segmentId: 'SEG-AUDIO' });
    assert.equal(seg.segment.extras.find(e => e.kind === 'audio_fade').fadeInSec, 0.5);
    const c = await w.save();
    const [f] = fadeOf(c, 'SEG-AUDIO');
    assert.deepEqual([f.type, f.fade_type, f.fade_in_duration, f.fade_out_duration], ['audio_fade', 0, 0.5 * US, 1.25 * US]);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('omitting a side keeps it, 0 removes it, both 0 removes the material and its reference', async t => {
    const w = await setup(t, { style });
    await fade(w, { segmentId: 'SEG-AUDIO', inSec: 0.5, outSec: 1 });
    await fade(w, { segmentId: 'SEG-AUDIO', outSec: 2 });
    let [f] = fadeOf(await w.save(), 'SEG-AUDIO');
    assert.deepEqual([f.fade_in_duration, f.fade_out_duration], [0.5 * US, 2 * US]);
    await fade(w, { segmentId: 'SEG-AUDIO', inSec: 0 });
    [f] = fadeOf(await w.save(), 'SEG-AUDIO');
    assert.deepEqual([f.fade_in_duration, f.fade_out_duration], [0, 2 * US]);
    assert.equal((await fade(w, { segmentId: 'SEG-AUDIO', outSec: 0 })).removed, true);
    const c = await w.save();
    assert.deepEqual(c.materials.audio_fades, []);
    assert.deepEqual(findSegment(c, 'SEG-AUDIO').extra_material_refs, ['SPEED-AUDIO', 'BEATS-AUDIO']);
    assert.deepEqual(unreferencedMaterials(c), []);
  });

  test('a video with sound: the fade is mirrored in the video material, and removal clears it', async t => {
    const w = await setup(t, { style });
    await fade(w, { segmentId: 'SEG-VIDEO', inSec: 0.5 });
    let c = await w.save();
    assert.deepEqual(findMaterial(c, 'MAT-VIDEO').audio_fade, fadeOf(c, 'SEG-VIDEO')[0]);
    await fade(w, { segmentId: 'SEG-VIDEO', outSec: 1 });
    c = await w.save();
    assert.deepEqual(findMaterial(c, 'MAT-VIDEO').audio_fade, fadeOf(c, 'SEG-VIDEO')[0]);
    assert.equal(findMaterial(c, 'MAT-VIDEO').audio_fade.fade_out_duration, US);
    await fade(w, { segmentId: 'SEG-VIDEO', inSec: 0, outSec: 0 });
    c = await w.save();
    assert.equal(findMaterial(c, 'MAT-VIDEO').audio_fade, null);
    assert.deepEqual(c.materials.audio_fades, []);
    assert.deepEqual(unreferencedMaterials(c), []);
  });

  test('clips without sound, and bad values, are refused with a clear message and change nothing', async t => {
    const w = await setup(t, { style });
    const disk = w.disk();
    await w.refuses('set_fade', { draft, segmentId: 'SEG-IMAGE', inSec: 0.5 }, /no sound/);
    await w.refuses('set_fade', { draft, segmentId: 'SEG-TEXT', inSec: 0.5 }, /text clip and has no sound/);
    await w.refuses('set_fade', { draft, segmentId: 'NOPE', inSec: 0.5 }, /segment not found/);
    await w.refuses('set_fade', { draft, segmentId: 'SEG-AUDIO' }, /give a fade in/);
    await w.refuses('set_fade', { draft, segmentId: 'SEG-AUDIO', inSec: -1 }, /cannot be negative/);
    await w.refuses('set_fade', { draft, segmentId: 'SEG-AUDIO', inSec: 3.5 }, /fade in \(3.5s\) is longer than the clip \(3s\)/);
    await w.refuses('set_fade', { draft, segmentId: 'SEG-AUDIO', outSec: 3.5 }, /fade out \(3.5s\) is longer/);
    await w.refuses('set_fade', { draft, segmentId: 'SEG-AUDIO', inSec: 2, outSec: 1.5 }, /together are longer/);
    await w.refuses('set_fade', { draft, segmentId: 'SEG-AUDIO', inSec: 1e999 }, /./);
    assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    // an existing fade counts when only one side is given
    await fade(w, { segmentId: 'SEG-AUDIO', inSec: 2 });
    await w.refuses('set_fade', { draft, segmentId: 'SEG-AUDIO', outSec: 1.5 }, /together are longer/);
    await fade(w, { segmentId: 'SEG-AUDIO', inSec: 1.5, outSec: 1.5 });   // exactly the clip length is allowed
  });

  test('a video without audio is refused', async t => {
    const w = await setup(t, { style });
    const c = w.content(); c.materials.videos[0].has_audio = false;
    w.add('Sample', c);
    await w.refuses('set_fade', { draft, segmentId: 'SEG-VIDEO', inSec: 0.5 }, /no sound/);
  });

  test('fades follow the timeline length of a sped-up clip, not the source length', async t => {
    const w = await setup(t, { style });
    await w.call('set_props', { draft, segmentId: 'SEG-VIDEO', speed: 2 });   // 2 s of source now takes 1 s
    await w.refuses('set_fade', { draft, segmentId: 'SEG-VIDEO', outSec: 1.5 }, /longer than the clip \(1s\)/);
    await fade(w, { segmentId: 'SEG-VIDEO', outSec: 1 });
    assert.equal(fadeOf(await w.save(), 'SEG-VIDEO')[0].fade_out_duration, US);
  });

  test('values round to a microsecond; the same values again change nothing and leave no undo step', async t => {
    const w = await setup(t, { style });
    await fade(w, { segmentId: 'SEG-AUDIO', inSec: 0.1234567 });
    assert.equal(fadeOf(await w.save(), 'SEG-AUDIO')[0].fade_in_duration, 123457);
    assert.equal((await fade(w, { segmentId: 'SEG-AUDIO', inSec: 0.1234567 })).changed, false);
    assert.equal((await w.call('undo', { draft })).undone, false);
    assert.equal((await fade(w, { segmentId: 'SEG-AUDIO', inSec: 0, outSec: 0 })).changed, true);
    assert.equal((await fade(w, { segmentId: 'SEG-AUDIO', inSec: 0, outSec: 0 })).changed, false);
  });

  test('one undo step per call', async t => {
    const w = await setup(t, { style });
    const disk = w.disk();
    await fade(w, { segmentId: 'SEG-VIDEO', inSec: 0.5, outSec: 0.5 });
    await fade(w, { segmentId: 'SEG-VIDEO', inSec: 0.25 });
    assert.equal((await w.call('undo', { draft })).stepsLeft, 1);
    await w.call('undo', { draft });
    assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
  });

  test('a fade shared with another clip is copied, not changed for both', async t => {
    const w = await setup(t, { style });
    const c = w.content();
    c.materials.audio_fades = [{ id: 'SHARED', type: 'audio_fade', fade_type: 0, fade_in_duration: 0.5 * US, fade_out_duration: 0 }];
    findSegment(c, 'SEG-AUDIO').extra_material_refs.push('SHARED');
    findSegment(c, 'SEG-VIDEO').extra_material_refs.push('SHARED');
    c.materials.videos[0].audio_fade = JSON.parse(JSON.stringify(c.materials.audio_fades[0]));
    w.add('Sample', c);
    await fade(w, { segmentId: 'SEG-VIDEO', inSec: 1 });
    let s = await w.save();
    assert.deepEqual(fadeOf(s, 'SEG-AUDIO').map(f => [f.id, f.fade_in_duration]), [['SHARED', 0.5 * US]]);
    const [mine] = fadeOf(s, 'SEG-VIDEO');
    assert.notEqual(mine.id, 'SHARED'); assert.equal(mine.fade_in_duration, US);
    assert.equal(findMaterial(s, 'MAT-VIDEO').audio_fade.id, mine.id);
    await fade(w, { segmentId: 'SEG-VIDEO', inSec: 0 });   // removing it from the video leaves the audio clip's fade
    s = await w.save();
    assert.equal(fadeOf(s, 'SEG-VIDEO').length, 0);
    assert.equal(findMaterial(s, 'MAT-VIDEO').audio_fade, null);
    assert.equal(fadeOf(s, 'SEG-AUDIO')[0].fade_in_duration, 0.5 * US);
    assert.deepEqual(unreferencedMaterials(s), []);
    await fade(w, { segmentId: 'SEG-AUDIO', inSec: 0 });
    assert.deepEqual((await w.save()).materials.audio_fades, []);
  });

  test('a fade still shared when removed stays for the other clip', async t => {
    const w = await setup(t, { style });
    const c = w.content();
    c.materials.audio_fades = [{ id: 'SHARED', type: 'audio_fade', fade_type: 0, fade_in_duration: 0.5 * US, fade_out_duration: 0 }];
    for (const id of ['SEG-AUDIO', 'SEG-VIDEO']) findSegment(c, id).extra_material_refs.push('SHARED');
    w.add('Sample', c);
    await fade(w, { segmentId: 'SEG-VIDEO', inSec: 0 });
    const s = await w.save();
    assert.equal(fadeOf(s, 'SEG-AUDIO')[0].id, 'SHARED');
    assert.equal(fadeOf(s, 'SEG-VIDEO').length, 0);
  });

  test('after a split both halves fade on their own', async t => {
    const w = await setup(t, { style });
    await fade(w, { segmentId: 'SEG-VIDEO', inSec: 0.5, outSec: 0.5 });
    const { right } = await w.call('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 1 });
    await fade(w, { segmentId: 'SEG-VIDEO', outSec: 0 });
    await fade(w, { segmentId: right, inSec: 0 });
    let s = await w.save();
    assert.deepEqual(fadeOf(s, 'SEG-VIDEO').map(f => [f.fade_in_duration, f.fade_out_duration]), [[0.5 * US, 0]]);
    assert.deepEqual(fadeOf(s, right).map(f => [f.fade_in_duration, f.fade_out_duration]), [[0, 0.5 * US]]);
    await fade(w, { segmentId: 'SEG-VIDEO', inSec: 0 });
    await fade(w, { segmentId: right, outSec: 0 });
    s = await w.save();
    assert.deepEqual(s.materials.audio_fades, []);
    assert.equal(findMaterial(s, 'MAT-VIDEO').audio_fade, null);
    assert.deepEqual(unreferencedMaterials(s), []);
  });

  test('one side alone may equal the clip length, one microsecond more is refused', async t => {
    const w = await setup(t, { style });
    await w.refuses('set_fade', { draft, segmentId: 'SEG-AUDIO', inSec: 3.000001 }, /longer than the clip/);
    await w.refuses('set_fade', { draft, segmentId: 'SEG-AUDIO', outSec: 3.000001 }, /longer than the clip/);
    await fade(w, { segmentId: 'SEG-AUDIO', inSec: 3 });
    await fade(w, { segmentId: 'SEG-AUDIO', inSec: 0, outSec: 3 });
  });

  test('a clip with two fades is refused', async t => {
    const w = await setup(t, { style });
    const c = w.content();
    c.materials.audio_fades = [1, 2].map(n => ({ id: `F${n}`, type: 'audio_fade', fade_type: 0, fade_in_duration: 1, fade_out_duration: 0 }));
    findSegment(c, 'SEG-AUDIO').extra_material_refs.push('F1', 'F2');
    w.add('Sample', c);
    await w.refuses('set_fade', { draft, segmentId: 'SEG-AUDIO', inSec: 1 }, /has 2 fades/);
  });

  test('a compound clip is refused with its own message', async t => {
    const w = await setup(t, { style });
    const c = w.content();
    c.materials.drafts = [{ id: 'COMP', type: 'combination' }];
    findSegment(c, 'SEG-VIDEO').material_id = 'COMP';
    w.add('Sample', c);
    await w.refuses('set_fade', { draft, segmentId: 'SEG-VIDEO', inSec: 0.5 }, /compound clip/);
  });

  test('the new fade is listed after speeds and before the other extras', async t => {
    const w = await setup(t, { style });
    await fade(w, { segmentId: 'SEG-VIDEO', inSec: 0.5 });
    const c = await w.save(), refs = findSegment(c, 'SEG-VIDEO').extra_material_refs;
    assert.equal(refs[0], 'SPEED-VIDEO'); assert.equal(refs[1], fadeOf(c, 'SEG-VIDEO')[0].id); assert.equal(refs[2], 'CANVAS-VIDEO');
  });

  test('split halves: the right half (not owning the embedded copy) removing its fade leaves the left half\'s embedded copy', async t => {
    const w = await setup(t, { style });
    await fade(w, { segmentId: 'SEG-VIDEO', inSec: 0.5 });
    const { right } = await w.call('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 1 });
    await fade(w, { segmentId: right, inSec: 0 });
    const s = await w.save();
    assert.equal(findMaterial(s, 'MAT-VIDEO').audio_fade.id, fadeOf(s, 'SEG-VIDEO')[0].id);
  });
});
