// crop, flip and fit on capcut_set_props (CC-040). Synthetic projects; what real projects show is written up above _visual in core.js.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { setup, media, segmentsOf } from './helpers/harness.js';
import { sampleContent } from './helpers/fixtures.js';

const draft = 'Sample', V = 'SEG-VIDEO', I = 'SEG-IMAGE';
const near = (a, b, m) => assert.ok(Math.abs(a - b) < 1e-9, `${m || ''} ${a} != ${b}`);
const seg = (c, id) => segmentsOf(c).find(s => s.id === id);
const mat = (c, id) => c.materials.videos.find(m => m.id === seg(c, id).material_id);
const FULL = { upper_left_x: 0, upper_left_y: 0, upper_right_x: 1, upper_right_y: 0, lower_left_x: 0, lower_left_y: 1, lower_right_x: 1, lower_right_y: 1 };

// canvas and media size are set on the sample project
const build = (cw, ch, mw, mh, rot = 0) => { const c = sampleContent(media); c.canvas_config = { ratio: 'original', width: cw, height: ch }; Object.assign(c.materials.videos[0], { width: mw, height: mh }); seg(c, V).clip.rotation = rot; return c; };

for (const style of ['mac', 'windows']) describe(`crop / flip / fit: ${style} project`, () => {
  const make = async (t, c) => { const w = await setup(t, { style }); w.add(draft, c); return w; };
  const fit = async (t, c, args) => { const w = await make(t, c); const r = await w.call('set_props', { draft, segmentId: V, ...args }); return { w, r, c: await w.call('read_segment', { draft, segmentId: V }) }; };
  const live = async (w, id = V) => { await w.save(); return seg(w.content(), id); };

  test('portrait clip on a 9:16 canvas and landscape on 16:9 are already filled: fit and fill are scale 1, centred', async t => {
    for (const [cw, ch, mw, mh] of [[1080, 1920, 1080, 1920], [1920, 1080, 1920, 1080], [1080, 1920, 2160, 3840]]) for (const mode of ['fit', 'fill']) {
      const { w, r } = await fit(t, build(cw, ch, mw, mh), { fit: mode, posX: undefined });
      near(r.fit.scale, 1); assert.deepEqual(r.applied.sort(), ['fit', 'posX', 'posY', 'scale'].sort());
      const s = await live(w); assert.deepEqual([s.clip.scale, s.clip.transform], [{ x: 1, y: 1 }, { x: 0, y: 0 }]);
    }
  });

  test('landscape on 9:16: fit keeps 1, fill zooms to cover the height, no stretching (x = y)', async t => {
    let { w, r } = await fit(t, build(1080, 1920, 1920, 1080), { fit: 'fit' });
    near(r.fit.scale, 1);
    ({ w, r } = await fit(t, build(1080, 1920, 1920, 1080), { fit: 'fill' }));
    near(r.fit.scale, 1920 / 607.5);                       // contain is 1080 x 607.5; the height must reach 1920
    const s = await live(w); near(s.clip.scale.x, 1920 / 607.5); assert.equal(s.clip.scale.x, s.clip.scale.y);
  });

  test('portrait on 16:9: fill covers the width, fit stays inside', async t => {
    near((await fit(t, build(1920, 1080, 1080, 1920), { fit: 'fit' })).r.fit.scale, 1);
    near((await fit(t, build(1920, 1080, 1080, 1920), { fit: 'fill' })).r.fit.scale, 1920 / 607.5);
  });

  test('an existing scale and position are replaced; posX or posY given are kept; the other axis is centred', async t => {
    const c = build(1080, 1920, 1920, 1080); Object.assign(seg(c, V).clip, { scale: { x: 3, y: 2 }, transform: { x: 0.3, y: -0.4 } });
    const { w } = await fit(t, c, { fit: 'fill', posX: 0.25 });
    const s = await live(w); assert.deepEqual(s.clip.transform, { x: 0.25, y: 0 }); assert.equal(s.clip.scale.x, s.clip.scale.y);
    const c2 = build(1080, 1920, 1920, 1080); seg(c2, V).clip.transform = { x: 0.3, y: -0.4 };
    const w2 = await make(t, c2); await w2.call('set_props', { draft, segmentId: V, fit: 'fit', posY: 0.1 });
    assert.deepEqual((await live(w2)).clip.transform, { x: 0, y: 0.1 });
  });

  test('a phone video stored as landscape and turned 90 or 270 degrees counts as portrait; 180 as landscape', async t => {
    for (const rot of [90, 270, -90, 450]) for (const mode of ['fit', 'fill']) near((await fit(t, build(1080, 1920, 1920, 1080, rot), { fit: mode })).r.fit.scale, 1920 / 1080);
    near((await fit(t, build(1080, 1920, 1920, 1080, 180), { fit: 'fill' })).r.fit.scale, 1920 / 607.5);
    // portrait file turned 90 on a 9:16 canvas lies on its side: fit shrinks it to the width, fill covers the height
    near((await fit(t, build(1080, 1920, 1080, 1920, 90), { fit: 'fit' })).r.fit.scale, 1080 / 1920);
    near((await fit(t, build(1080, 1920, 1080, 1920, 90), { fit: 'fill' })).r.fit.scale, 1920 / 1080);
  });

  test('rotation given in the same call is used; other angles are refused', async t => {
    near((await fit(t, build(1080, 1920, 1920, 1080), { fit: 'fit', rotation: 90 })).r.fit.scale, 1920 / 1080);
    const w = await make(t, build(1080, 1920, 1920, 1080, 12)), before = w.disk();
    await w.refuses('set_props', { draft, segmentId: V, fit: 'fill' }, /0, 90, 180 or 270/);
    await w.refuses('set_props', { draft, segmentId: V, fit: 'fill', rotation: 30.5 }, /0, 90, 180 or 270/);
    assert.equal((await w.call('undo', { draft })).undone, false); assert.deepEqual(w.disk(), before);
  });

  test('crop is stored in the media material as CapCut writes it; the segment is not given a crop', async t => {
    const w = await make(t, build(1080, 1920, 1920, 1080));
    const r = await w.call('set_props', { draft, segmentId: V, crop: { left: 0.1, right: 0.2, top: 0.05 } });
    assert.deepEqual(r.applied, ['crop']);
    const c = await (async () => { await w.save(); return w.content(); })(), m = mat(c, V);
    const e = { upper_left_x: 0.1, upper_left_y: 0.05, upper_right_x: 0.8, upper_right_y: 0.05, lower_left_x: 0.1, lower_left_y: 1, lower_right_x: 0.8, lower_right_y: 1 };
    for (const [k, v] of Object.entries(e)) near(m.crop[k], v, k);
    assert.equal(m.crop_ratio, 'free'); assert.equal(m.crop_scale, 1); assert.equal('crop' in seg(c, V), false);
    assert.deepEqual(Object.keys(m.crop), Object.keys(FULL));
  });

  test('crop in CapCut corner form equals the edge form; null removes it; old crop_ratio becomes free', async t => {
    const w = await make(t, build(1080, 1920, 1920, 1080));
    await w.call('set_props', { draft, segmentId: V, crop: { upper_left_x: 0.25, upper_left_y: 0.1, upper_right_x: 0.75, upper_right_y: 0.1, lower_left_x: 0.25, lower_left_y: 0.9, lower_right_x: 0.75, lower_right_y: 0.9 } });
    let m = mat(await (async () => { await w.save(); return w.content(); })(), V);
    near(m.crop.upper_left_x, 0.25); near(m.crop.lower_right_y, 0.9);
    await w.call('set_props', { draft, segmentId: V, crop: null });
    m = mat(await (async () => { await w.save(); return w.content(); })(), V);
    assert.deepEqual(m.crop, FULL);
  });

  test('crop is the visible size for fit and fill (crop given in the same call, or already in the file)', async t => {
    // 1920x1080 cropped to the middle half = 960x1080 (8:9) on a 1920x1080 canvas: contain is 960x1080
    near((await fit(t, build(1920, 1080, 1920, 1080), { fit: 'fit', crop: { left: 0.25, right: 0.25 } })).r.fit.scale, 1);
    near((await fit(t, build(1920, 1080, 1920, 1080), { fit: 'fill', crop: { left: 0.25, right: 0.25 } })).r.fit.scale, 2);
    const c = build(1920, 1080, 1920, 1080); c.materials.videos[0].crop = { ...FULL, upper_left_x: 0.25, lower_left_x: 0.25, upper_right_x: 0.75, lower_right_x: 0.75 };
    near((await fit(t, c, { fit: 'fill' })).r.fit.scale, 2);
    // crop and rotation together: the cropped 960x1080 turned 90 covers 1080 x 960 at scale 1 on 1080x1920
    near((await fit(t, build(1080, 1920, 1920, 1080, 90), { fit: 'fill', crop: { left: 0.25, right: 0.25 } })).r.fit.scale, 1920 / 1080);   // base 1080x1215, turned 1215x1080
    near((await fit(t, build(1080, 1920, 1920, 1080, 90), { fit: 'fit', crop: { left: 0.25, right: 0.25 } })).r.fit.scale, 1080 / 1215);
  });

  test('fit is refused on a clip with scale or position keyframes (they would override it); other keyframes are fine', async t => {
    const c = build(1080, 1920, 1920, 1080); seg(c, V).common_keyframes = [{ property_type: 'KFTypeScaleX', keyframe_list: [{ time_offset: 0, values: [1] }] }];
    let w = await make(t, c), disk = w.disk();
    await w.refuses('set_props', { draft, segmentId: V, fit: 'fill' }, /keyframes.*remove them first/);
    assert.equal((await w.call('undo', { draft })).undone, false); assert.deepEqual(w.disk(), disk);
    await w.call('set_props', { draft, segmentId: V, crop: { left: 0.1 }, flipH: true });   // crop and flip are not affected
    const c2 = build(1080, 1920, 1920, 1080); seg(c2, V).common_keyframes = [{ property_type: 'KFTypePositionY', keyframe_list: [{ time_offset: 0, values: [0] }] }];
    await (await make(t, c2)).refuses('set_props', { draft, segmentId: V, fit: 'fit' }, /keyframes/);
    const c3 = build(1080, 1920, 1920, 1080); seg(c3, V).common_keyframes = [{ property_type: 'KFTypeAlpha', keyframe_list: [{ time_offset: 0, values: [1] }] }, { property_type: 'KFTypeScaleX', keyframe_list: [] }];
    await (await make(t, c3)).call('set_props', { draft, segmentId: V, fit: 'fit' });
  });

  test('crop given as edges and corners together is refused', async t => {
    const w = await make(t, build(1080, 1920, 1920, 1080));
    await w.refuses('set_props', { draft, segmentId: V, crop: { left: 0.1, upper_left_x: 0.1 } }, /edges or as corners/);
  });

  test('crop null on a clip with no crop changes nothing (no material copy, no crop fields, no undo step), even on a shared material', async t => {
    const w = await make(t, build(1080, 1920, 1920, 1080));
    const sp = await w.call('split_segment', { draft, segmentId: V, atSec: 1 });
    await w.save(); const before = w.content(), disk = w.disk();
    const r = await w.call('set_props', { draft, segmentId: sp.right, crop: null });
    assert.deepEqual(r.applied, []);
    assert.equal((await w.call('undo', { draft })).undone, false);
    await w.save(); assert.deepEqual(w.content(), before); void disk;
    // a real crop on a shared material is still reset for this clip only
    await w.call('set_props', { draft, segmentId: sp.left, crop: { left: 0.3 } });
    await w.call('set_props', { draft, segmentId: sp.left, crop: null });
    await w.save(); const c = w.content();
    assert.deepEqual(mat(c, sp.left).crop, FULL); assert.equal(mat(c, sp.right).crop, undefined);
  });

  test('read_segment shows the crop (edges, ratio) and the flip', async t => {
    const w = await make(t, build(1080, 1920, 1920, 1080));
    assert.equal((await w.call('read_segment', { draft, segmentId: V })).segment.crop, undefined);
    await w.call('set_props', { draft, segmentId: V, crop: { left: 0.1, bottom: 0.25 }, flipV: true });
    const r = (await w.call('read_segment', { draft, segmentId: V })).segment;
    near(r.crop.left, 0.1); near(r.crop.bottom, 0.25); assert.equal(r.crop.right, 0); assert.equal(r.crop.top, 0); assert.equal(r.crop.ratio, 'free');
    assert.equal(r.clip.flipV, true); assert.equal(r.clip.flipH, false);
  });

  test('flipH and flipV set clip.flip and nothing else; each can be turned off again', async t => {
    const w = await make(t, build(1080, 1920, 1080, 1920));
    const r = await w.call('set_props', { draft, segmentId: V, flipH: true });
    assert.deepEqual(r.applied, ['flipH']);
    let s = await live(w); assert.deepEqual(s.clip.flip, { horizontal: true, vertical: false });
    await w.call('set_props', { draft, segmentId: V, flipV: true });
    s = await live(w); assert.deepEqual(s.clip.flip, { horizontal: true, vertical: true });
    await w.call('set_props', { draft, segmentId: V, flipH: false, flipV: false });
    s = await live(w); assert.deepEqual(s.clip.flip, { horizontal: false, vertical: false });
    assert.deepEqual(s.clip.scale, { x: 1, y: 1 }); assert.equal(s.future_field.keep, 'me');
  });

  test('images work too; a crop on a material shared by two clips (a split) changes only that clip', async t => {
    const w = await make(t, build(1080, 1920, 1920, 1080));
    await w.call('set_props', { draft, segmentId: I, crop: { top: 0.5 }, fit: 'fill' });
    const sp = await w.call('split_segment', { draft, segmentId: V, atSec: 1 });
    const second = sp.right;
    assert.ok(second, JSON.stringify(sp));
    await w.call('set_props', { draft, segmentId: second, crop: { left: 0.5 } });
    await w.save(); const c = w.content();
    assert.equal(mat(c, I).crop.upper_left_y, 0.5);
    assert.equal(mat(c, V).crop?.upper_left_x ?? 0, 0); assert.equal(mat(c, second).crop.upper_left_x, 0.5);
    assert.notEqual(seg(c, V).material_id, seg(c, second).material_id);
    assert.equal(mat(c, second).local_material_id, mat(c, V).local_material_id);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('refusals: ranges, shapes, kinds of clip, combinations; nothing changes and no undo step is left', async t => {
    const w = await make(t, build(1080, 1920, 1920, 1080)), disk = w.disk();
    const bad = (a, re) => w.refuses('set_props', { draft, segmentId: V, ...a }, re);
    await bad({ crop: { left: 0.5, right: 0.5 } }, /left \+ right/);
    await bad({ crop: { left: 0.7, right: 0.4 } }, /left \+ right/);
    await bad({ crop: { top: 0.6, bottom: 0.4 } }, /top \+ bottom/);
    await bad({ crop: { top: 1 } }, /top \+ bottom/);
    await bad({ crop: { left: -0.1 } }, /crop left must be a number from 0 to 1/);
    await bad({ crop: { right: 1.5 } }, /crop right must be a number from 0 to 1/);
    await bad({ crop: { left: 'x' } }, /crop|Invalid/);
    await bad({ crop: { upper_left_x: 0.1, upper_left_y: 0, upper_right_x: 1, upper_right_y: 0, lower_left_x: 0.2, lower_left_y: 1, lower_right_x: 1, lower_right_y: 1 } }, /upright rectangle/);
    await bad({ crop: { upper_left_x: 0.6, upper_left_y: 0, upper_right_x: 0.4, upper_right_y: 0, lower_left_x: 0.6, lower_left_y: 1, lower_right_x: 0.4, lower_right_y: 1 } }, /left \+ right/);
    await bad({ crop: {} }, /empty|crop/);
    await bad({ fit: 'cover' }, /fit|expected/);
    await bad({ fit: 'fit', scale: 2 }, /do not give scale/);
    await bad({ fit: 'fill', scaleX: 2 }, /do not give scale/);
    await bad({ flipH: 'yes' }, /flipH|expected boolean/);
    for (const id of ['SEG-TEXT', 'SEG-AUDIO']) for (const a of [{ crop: { left: 0.1 } }, { flipH: true }, { flipV: false }, { fit: 'fit' }])
      await w.refuses('set_props', { draft, segmentId: id, ...a }, /only works on video and image clips/);
    assert.equal((await w.call('undo', { draft })).undone, false); assert.deepEqual(w.disk(), disk);
    await w.refuses('set_props', { draft, segmentId: 'nope', flipH: true }, /segment not found/);
  });

  test('a clip whose media has no size is refused for fit but still crops and flips; a broken canvas is refused', async t => {
    const c = build(1080, 1920, 1920, 1080); delete c.materials.videos[0].width;
    const w = await make(t, c);
    await w.refuses('set_props', { draft, segmentId: V, fit: 'fit' }, /no width and height/);
    await w.call('set_props', { draft, segmentId: V, flipH: true, crop: { left: 0.1 } });
    const c2 = build(1080, 1920, 1920, 1080); delete c2.canvas_config;
    const w2 = await make(t, c2); await w2.refuses('set_props', { draft, segmentId: V, fit: 'fit' }, /no usable canvas/);
  });

  test('one undo step per call restores the exact project; the save round trip validates and keeps copies in step', async t => {
    const w = await make(t, build(1080, 1920, 1920, 1080)), before = w.content();
    await w.call('set_props', { draft, segmentId: V, crop: { left: 0.1 }, flipH: true, fit: 'fill' });
    assert.equal((await w.call('validate', { draft })).ok, true);
    const u = await w.call('undo', { draft }); assert.equal(u.undone, true); assert.equal(u.unsavedEdits, false); assert.equal(u.undid, 'set_props');
    await w.save(); assert.deepEqual(w.content(), before);
    await w.call('set_props', { draft, segmentId: V, crop: { left: 0.1 }, flipH: true, fit: 'fill' });
    const saved = await w.save();
    assert.equal(seg(saved, V).clip.flip.horizontal, true); near(mat(saved, V).crop.upper_left_x, 0.1);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('existing set_props behaviour is unchanged: scale, position, text clips and audio volume still work', async t => {
    const w = await make(t, build(1080, 1920, 1080, 1920));
    const r = await w.call('set_props', { draft, segmentId: V, scale: 2, posX: 0.1, opacity: 0.5 });
    assert.deepEqual(r.applied, ['scale', 'posX', 'opacity']); assert.equal(r.fit, undefined);
    await w.call('set_props', { draft, segmentId: 'SEG-TEXT', scale: 2 });
    await w.call('set_props', { draft, segmentId: 'SEG-AUDIO', volume: 0.2 });
    const s = await live(w); assert.deepEqual(s.clip.scale, { x: 2, y: 2 }); assert.equal(s.clip.alpha, 0.5);
  });

  test('the tool lists crop, flipH, flipV and fit', async t => {
    const w = await setup(t, { style });
    const tool = (await w.client.listTools()).tools.find(x => x.name === 'capcut_set_props');
    const p = tool.inputSchema.properties;
    for (const k of ['crop', 'flipH', 'flipV', 'fit']) assert.ok(p[k], k);
    assert.deepEqual(p.fit.enum, ['fit', 'fill']); assert.equal(p.flipH.type, 'boolean');
    assert.match(tool.description, /crop/);
  });
});
