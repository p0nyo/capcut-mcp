// capcut_add_shape, capcut_edit_shape and the usual tools on shape clips (CC-092). The expected layout is that of real projects.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { setup, findSegment, findMaterial, media } from './helpers/harness.js';
import { US, OTHER_ID, sampleContent } from './helpers/fixtures.js';

const draft = 'Sample';
const add = (w, args) => w.call('add_shape', { draft, shape: 'rectangle', size: { width: 400, height: 200 }, atSec: 0, durSec: 1, ...args });
const edit = (w, segmentId, args) => w.call('edit_shape', { draft, segmentId, ...args });
const read = (w, args) => w.call('read_timeline', { draft, detail: 'full', ...args });
const refuses = async (w, tool, args, pattern) => {
  const disk = w.disk(), before = await read(w);
  await w.refuses(tool, { draft, ...args }, pattern);
  assert.deepEqual(w.disk(), disk); assert.deepEqual(await read(w), before);
};
const shapes = c => c.materials.shapes || [];
const shapeOf = (c, segmentId) => findMaterial(c, findSegment(c, segmentId).material_id);
const tracks = c => c.tracks.filter(x => x.type === 'sticker');
const KEYS = ['id', 'type', 'shape_type', 'roundness', 'custom_points', 'shape_size', 'global_alpha', 'color', 'border_line_style', 'border_width', 'border_color', 'shadow_color', 'shadow_alpha', 'shadow_distance', 'shadow_angle',
  'check_flag', 'name', 'combo_info', 'shape_scale', 'custom_points_in', 'custom_points_out', 'border_alpha', 'shadow_ambiguity', 'endpoint_left_style', 'endpoint_right_style', 'line_style', 'fill_render_style', 'constant_material_id'];

for (const style of ['mac', 'windows']) describe(`shapes: ${style} project`, () => {
  const world = (t, opts) => setup(t, { style, copies: true, ...opts });

  test('a rectangle with fill and border: requested size and colours, real layout, saved to every copy', async t => {
    const w = await world(t);
    const a = await add(w, { fill: '#FF8800', border: { color: '#00ff00', width: 6 }, atSec: 0.5, x: 0.25, y: -0.5, scale: 1.5 });
    assert.deepEqual([a.newTrack, a.shape, a.width, a.height, a.fill.color, a.border.width, a.shadow], [true, 'rectangle', 400, 200, '#ff8800', 6, 'none']);
    assert.ok(a.warnings.some(x => /UNVERIFIED.*canvas pixels/.test(x)));
    const c = await w.save();
    const s = findSegment(c, a.segmentId), m = shapeOf(c, a.segmentId);
    assert.deepEqual(Object.keys(m).sort(), [...KEYS].sort());
    assert.deepEqual([m.type, m.shape_type, m.name, m.shape_size, m.custom_points], ['shape', 4, 'rect_item', [400, 200], [-200, 100, 200, 100, 200, -100, -200, -100]]);
    assert.deepEqual([m.fill_render_style.color.solid, m.fill_render_style.color.render_type, m.fill_render_style.alpha], [{ color: '#ff8800', alpha: 1 }, 'solid', 1]);
    assert.deepEqual([m.border_color, m.border_width, m.border_alpha, m.check_flag, m.roundness], ['#00ff00', 6, 1, 49, []]);
    assert.deepEqual([c.tracks[a.trackIndex].type, s.target_timerange, s.source_timerange, s.render_index, s.track_render_index, s.extra_material_refs],
      ['sticker', { start: 0.5 * US, duration: US }, null, 14000, a.trackIndex, []]);
    assert.deepEqual(s.clip, { alpha: 1, flip: { horizontal: false, vertical: false }, rotation: 0, scale: { x: 1.5, y: 1.5 }, transform: { x: 0.25, y: -0.5 } });
    assert.deepEqual(s.uniform_scale, { on: true, value: 1 });
    const v = await w.call('validate', { draft });
    assert.equal(v.ok, true); assert.deepEqual(v.warnings.filter(x => /shape/.test(x)), []);
    const got = await w.call('read_segment', { draft, segmentId: a.segmentId });
    assert.match(JSON.stringify(got), /"shape":\{"shape":"rectangle","width":400,"height":200/);
    const clip = (await read(w)).tracks[a.trackIndex].segments[0];
    assert.equal(clip.shape.fill.color, '#ff8800');
  });

  test('ellipse and arrow: points, handles and defaults as in real projects', async t => {
    const w = await world(t);
    const e = await add(w, { shape: 'ellipse', size: { width: 200, height: 100 } });
    const r = await add(w, { shape: 'arrow', size: { width: 300 }, atSec: 2, border: { color: '#ff0000' } });
    const c = await w.save();
    const m = shapeOf(c, e.segmentId), k = 4 * (Math.SQRT2 - 1) / 3;
    assert.deepEqual([m.name, m.shape_type, m.check_flag, m.custom_points], ['ellipse_item', 4, 1, [-100, 0, 0, 50, 100, 0, 0, -50]]);
    assert.deepEqual(m.custom_points_in, [0, -50 * k, -100 * k, 0, 0, 50 * k, 100 * k, 0]);
    assert.deepEqual(m.custom_points_out, [0, 50 * k, 100 * k, 0, 0, -50 * k, -100 * k, 0]);
    const n = shapeOf(c, r.segmentId);
    assert.deepEqual([n.name, n.shape_type, n.check_flag, n.shape_size, n.custom_points, n.endpoint_right_style, n.border_color, n.fill_render_style.color.gradient.color],
      ['arrow_item', 5, 33, [300, 0], [-150, 0, 150, 0], 1, '#ff0000', []]);
    assert.equal(tracks(c).length, 1, 'no overlap, so one track');
  });

  test('editing fill, border, shadow and size; only what is given changes; undo restores; dryRun writes nothing', async t => {
    const w = await world(t);
    const a = await add(w, {});
    let c = await w.save();
    const was = shapeOf(c, a.segmentId);
    const dry = await edit(w, a.segmentId, { fill: '#000000', dryRun: true });
    assert.deepEqual([dry.dryRun, dry.fill.color], [true, '#000000']);
    assert.equal((await read(w)).tracks[a.trackIndex].segments[0].shape.fill.color, '#ffffff');
    const r = await edit(w, a.segmentId, { size: { width: 800 }, fill: { color: '#112233', alpha: 0.5 }, border: { width: 12, alpha: 0.25 }, shadow: { color: '#AABBCC', alpha: 0.75, distance: 20, angle: -30 } });
    assert.equal(r.changed, true); assert.ok(r.warnings.some(x => /bit 64/.test(x)));
    c = await w.save();
    let m = shapeOf(c, a.segmentId);
    assert.deepEqual([m.id, m.shape_size, m.custom_points], [was.id, [800, 200], [-400, 100, 400, 100, 400, -100, -400, -100]]);
    assert.deepEqual([m.fill_render_style.color.solid, m.border_width, m.border_alpha, m.border_color, m.check_flag], [{ color: '#112233', alpha: 0.5 }, 12, 0.25, '#CCCCCC', 17 + 32 + 64]);
    assert.deepEqual([m.shadow_color, m.shadow_alpha, m.shadow_distance, m.shadow_angle], ['#aabbcc', 0.75, 20, -30]);
    await edit(w, a.segmentId, { fill: 'none', border: 'none', shadow: 'none' });
    c = await w.save(); m = shapeOf(c, a.segmentId);
    assert.deepEqual([m.fill_render_style.alpha, m.fill_render_style.color.solid.alpha, m.check_flag, m.border_width, m.shadow_distance], [0, 0, 17, 12, 20]);
    const back = await edit(w, a.segmentId, { fill: '#445566' });
    assert.deepEqual(back.fill, { color: '#445566', alpha: 1 });
    assert.equal((await edit(w, a.segmentId, { fill: '#445566' })).changed, false);
    await w.call('undo', { draft });   // takes back the colour, not the unchanged call
    assert.equal((await read(w)).tracks[a.trackIndex].segments[0].shape.fill.alpha, 0);
  });

  test('an existing gradient fill becomes solid with a warning; alpha alone is refused', async t => {
    const w = await world(t);
    const a = await add(w, {});
    await w.save();
    const c = w.content(); shapeOf(c, a.segmentId).fill_render_style.color.render_type = 'gradient';
    c.materials.shapes[0].future_field = 7;
    w.add(draft, c, { style, copies: true });
    await w.call('discard', { draft });
    assert.deepEqual((await read(w)).tracks[a.trackIndex].segments[0].shape.fill, { type: 'gradient' });
    await refuses(w, 'edit_shape', { segmentId: a.segmentId, fill: { alpha: 0.5 } }, /give fill\.color too/);
    const r = await edit(w, a.segmentId, { fill: '#123456' });
    assert.ok(r.warnings.some(x => /gradient fill was replaced/.test(x)));
    const saved = shapeOf(await w.save(), a.segmentId);
    assert.deepEqual([saved.fill_render_style.color.render_type, saved.fill_render_style.color.solid.color, saved.future_field], ['solid', '#123456', 7]);
  });

  test('a material two clips share is copied before it is edited', async t => {
    const w = await world(t);
    const a = await add(w, {}), b = await add(w, { atSec: 2 });
    await w.save();
    const c = w.content(), sb = findSegment(c, b.segmentId);
    c.materials.shapes = c.materials.shapes.filter(m => m.id !== sb.material_id);
    sb.material_id = a.shapeId;
    w.add(draft, c, { style, copies: true });
    await w.call('discard', { draft });
    const r = await edit(w, b.segmentId, { fill: '#000000' });
    const after = await w.save();
    assert.notEqual(r.shapeId, a.shapeId);
    assert.equal(shapeOf(after, a.segmentId).fill_render_style.color.solid.color, '#ffffff');
    assert.equal(shapeOf(after, b.segmentId).fill_render_style.color.solid.color, '#000000');
  });

  test('refusals change nothing', async t => {
    const w = await world(t);
    const a = await add(w, {}), arrow = await add(w, { shape: 'arrow', atSec: 2 });
    await w.save();
    const at = { atSec: 4, durSec: 1, size: { width: 10, height: 10 }, shape: 'rectangle' };
    await refuses(w, 'add_shape', { ...at, shape: 'star' }, /shape|Invalid/);
    await refuses(w, 'add_shape', { ...at, size: { width: 10 } }, /size\.height/);
    await refuses(w, 'add_shape', { ...at, size: { width: 0, height: 10 } }, /size\.width/);
    await refuses(w, 'add_shape', { ...at, fill: 'red' }, /#rrggbb/);
    await refuses(w, 'add_shape', { ...at, fill: {} }, /fill takes color, alpha/);
    await refuses(w, 'add_shape', { ...at, border: { width: 500 } }, /border\.width/);
    await refuses(w, 'add_shape', { ...at, border: { weight: 5 } }, /weight|Invalid|Unrecognized/);
    await refuses(w, 'add_shape', { ...at, shadow: { angle: 400 } }, /shadow\.angle/);
    await refuses(w, 'add_shape', { ...at, atSec: 0, trackIndex: a.trackIndex }, /another sticker/);
    await refuses(w, 'add_shape', { ...at, trackIndex: 0 }, /not a sticker track/);
    await refuses(w, 'edit_shape', { segmentId: a.segmentId }, /nothing to change/);
    await refuses(w, 'edit_shape', { segmentId: a.segmentId, size: {} }, /width, height or both/);
    await refuses(w, 'edit_shape', { segmentId: a.segmentId, size: { width: 100 }, shadow: { alpha: 2 } }, /shadow\.alpha/);
    await refuses(w, 'edit_shape', { segmentId: 'SEG-VIDEO', fill: '#000000' }, /not a shape clip/);
    await refuses(w, 'edit_shape', { segmentId: arrow.segmentId, fill: '#000000' }, /no fill/);
    await refuses(w, 'edit_shape', { segmentId: arrow.segmentId, border: 'none' }, /only a line/);
    const c = w.content(); shapeOf(c, a.segmentId).name = 'mystery_item';
    w.add(draft, c, { style, copies: true });
    await w.call('discard', { draft });
    await refuses(w, 'edit_shape', { segmentId: a.segmentId, fill: '#000000' }, /layout is not known/);
  });

  test('resizing keeps the direction of an arrow and can give a flat one a height', async t => {
    const w = await world(t);
    const a = await add(w, { shape: 'arrow', size: { width: 100 } });
    await edit(w, a.segmentId, { size: { width: 200, height: 50 } });
    let c = await w.save();
    assert.deepEqual([shapeOf(c, a.segmentId).custom_points, shapeOf(c, a.segmentId).shape_size], [[-100, -25, 100, 25], [200, 50]]);
    const m = shapeOf(c, a.segmentId); m.custom_points = [100, 25, -100, -25];
    w.add(draft, c, { style, copies: true });
    await w.call('discard', { draft });
    await edit(w, a.segmentId, { size: { width: 400, height: 100 } });
    c = await w.save();
    assert.deepEqual(shapeOf(c, a.segmentId).custom_points, [200, 50, -200, -50]);
    await edit(w, a.segmentId, { size: { height: 0 } });
    assert.deepEqual(shapeOf(await w.save(), a.segmentId).custom_points, [200, 0, -200, 0]);
  });

  test('move, trim, split, keyframes, delete: the shape stays on a sticker track and leaves nothing behind', async t => {
    const w = await world(t);
    const a = await add(w, {}), b = await add(w, {});
    assert.notEqual(a.trackIndex, b.trackIndex, 'an overlap goes to a new track');
    await refuses(w, 'move_segment', { segmentId: a.segmentId, atSec: 0, trackIndex: 0 }, /a shape clip needs a sticker track/);
    await refuses(w, 'move_segment', { segmentId: a.segmentId, atSec: 0.5, trackIndex: b.trackIndex }, /another sticker/);
    await w.call('move_segment', { draft, segmentId: a.segmentId, atSec: 1, trackIndex: b.trackIndex });
    await w.call('trim_segment', { draft, segmentId: a.segmentId, durSec: 2 });
    const k = await w.call('set_keyframes', { draft, segmentId: a.segmentId, property: 'positionX', points: [{ timeSec: 0.2, value: 0 }, { timeSec: 1.5, value: 0.5 }] });
    assert.match(k.evidence, /unverified/);
    const sp = await w.call('split_segment', { draft, segmentId: a.segmentId, atSec: 2 });
    let c = await w.save();
    const l = findSegment(c, a.segmentId), r = findSegment(c, sp.right);
    assert.equal(l.track_render_index, b.trackIndex);
    assert.deepEqual([l.target_timerange, r.target_timerange, r.source_timerange], [{ start: US, duration: US }, { start: 2 * US, duration: US }, null]);
    assert.notEqual(l.material_id, r.material_id, 'each half has its own material');
    assert.equal(shapes(c).length, 3); assert.ok(r.common_keyframes.length);
    await w.call('delete_segment', { draft, segmentId: a.segmentId });
    await w.call('ripple_delete', { draft, segmentId: sp.right });
    c = await w.save();
    assert.equal(shapes(c).length, 1);
    await w.call('delete_track', { draft, trackIndex: b.trackIndex, confirm: true });
    c = await w.save();
    assert.equal(shapes(c).length, 0);
  });

  test('copy_segments carries the shape with a fresh id and a sticker layer number', async t => {
    const w = await world(t);
    const a = await add(w, { fill: '#ff0000' });
    w.add('Target', sampleContent(media), { style });
    const r = await w.call('copy_segments', { fromDraft: draft, toDraft: 'Target', segmentIds: [a.segmentId] });
    await w.call('save', { draft: 'Target' });
    const c = w.content('Target'), s = findSegment(c, r.copied[0].to);
    assert.equal(s.render_index, 14000);
    assert.notEqual(s.material_id, a.shapeId);
    assert.equal(findMaterial(c, s.material_id).fill_render_style.color.solid.color, '#ff0000');
  });

  test('a shape on another timeline leaves the main one alone; add dryRun and undo', async t => {
    const w = await world(t);
    w.add(draft, sampleContent(media), { style, copies: true });
    const main = await read(w), disk = w.disk();
    await add(w, { timeline: OTHER_ID, dryRun: true });
    assert.deepEqual(w.disk(), disk);
    assert.equal((await read(w, { timeline: OTHER_ID })).tracks.filter(x => x.type === 'sticker').length, 0);
    const a = await add(w, { timeline: OTHER_ID });
    await edit(w, a.segmentId, { timeline: OTHER_ID, fill: '#010203' });
    assert.equal((await read(w, { timeline: OTHER_ID })).tracks[a.trackIndex].segments[0].shape.fill.color, '#010203');
    assert.deepEqual(await read(w), main);
    await w.call('undo', { draft, timeline: OTHER_ID });
    await w.call('undo', { draft, timeline: OTHER_ID });
    assert.equal((await read(w, { timeline: OTHER_ID })).tracks.filter(x => x.type === 'sticker').length, 0);
  });

  test('validate names an unused shape', async t => {
    const w = await world(t);
    const c = sampleContent(media); c.materials.shapes = [{ id: 'MAT-LOOSE', type: 'shape', name: 'rect_item' }];
    w.add(draft, c, { style, copies: true });
    const v = await w.call('validate', { draft });
    assert.ok(v.warnings.some(x => /shape MAT-LOOSE .* used by no clip/.test(x)));
  });

  test('fill off or faded is marked unverified; the opacity read is the one that shows', async t => {
    const w = await world(t);
    const a = await add(w, {});
    for (const fill of ['none', { alpha: 0.5 }]) assert.ok((await edit(w, a.segmentId, { fill })).warnings.some(x => /turned off or faded/.test(x)));
    await w.save();
    const c = w.content(); shapeOf(c, a.segmentId).fill_render_style.alpha = 0.5;
    w.add(draft, c, { style, copies: true });
    await w.call('discard', { draft });
    assert.equal((await read(w)).tracks[a.trackIndex].segments[0].shape.fill.alpha, 0.25);
    const r = await edit(w, a.segmentId, { fill: { alpha: 0.8 } });
    assert.equal(r.fill.alpha, 0.8);
    assert.equal(shapeOf(await w.save(), a.segmentId).fill_render_style.alpha, 1);
  });

  test('the shadow read carries its doubt, and "none" warns that it clears bit 64', async t => {
    const w = await world(t);
    const a = await add(w, { shadow: { alpha: 0.5 } });
    assert.match(a.shadowNote, /round corners/);
    const r = await edit(w, a.segmentId, { shadow: 'none' });
    assert.ok(r.warnings.some(x => /clears check_flag bit 64.*round corners/.test(x)));
  });

  test('upright arrows, and a height-only resize of a line thinner than 1', async t => {
    const w = await world(t);
    const a = await add(w, { shape: 'arrow', size: { height: 100 } });
    let c = await w.save();
    assert.deepEqual([shapeOf(c, a.segmentId).custom_points, shapeOf(c, a.segmentId).shape_size], [[0, -50, 0, 50], [0, 100]]);
    await edit(w, a.segmentId, { size: { width: 60 } });
    c = await w.save();
    assert.deepEqual(shapeOf(c, a.segmentId).custom_points, [-30, -50, 30, 50]);
    const m = shapeOf(c, a.segmentId); m.shape_size = [0.5, 100]; m.custom_points = [-0.25, 50, 0.25, -50];
    w.add(draft, c, { style, copies: true });
    await w.call('discard', { draft });
    await edit(w, a.segmentId, { size: { height: 200 } });
    assert.deepEqual(shapeOf(await w.save(), a.segmentId).custom_points, [-0.25, 100, 0.25, -100]);
    await refuses(w, 'edit_shape', { segmentId: a.segmentId, size: { height: 0 } }, /at least 1/);
    await refuses(w, 'add_shape', { shape: 'arrow', size: {}, atSec: 3, durSec: 1 }, /at least 1/);
  });

  test('the summary read shows the shape; a shape without check_flag is not edited', async t => {
    const w = await world(t);
    const a = await add(w, {});
    const brief = await w.call('read_timeline', { draft });
    assert.equal(brief.tracks[a.trackIndex].segments[0].shape.shape, 'rectangle');
    await w.save();
    const c = w.content(); delete shapeOf(c, a.segmentId).check_flag;
    w.add(draft, c, { style, copies: true });
    await w.call('discard', { draft });
    await refuses(w, 'edit_shape', { segmentId: a.segmentId, fill: '#000000' }, /no check_flag/);
  });

  test('shapes that differ only in check_flag or points are listed apart', async t => {
    const w = await world(t);
    await add(w, {}); await add(w, { atSec: 2 }); await add(w, { atSec: 4 });
    await w.save();
    const c = w.content();
    c.materials.shapes[1].check_flag = 81;
    c.materials.shapes[2].custom_points = c.materials.shapes[2].custom_points.map(v => -v);
    w.add(draft, c, { style, copies: true });
    await w.call('discard', { draft });
    assert.equal((await w.call('list_used_assets', { draft })).assets.filter(x => x.type === 'shape').length, 3);
  });
});

