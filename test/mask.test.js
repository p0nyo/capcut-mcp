// capcut_set_mask: basic masks (CC-043). No real project holds a mask, so these tests pin the layout this tool builds from the app's schema.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, findSegment, media } from './helpers/harness.js';
import { sampleContent, assetContent } from './helpers/fixtures.js';
import { unreferencedMaterials } from '../src/core.js';
import { MASK_SHAPES, findMaskShape } from '../src/mask.js';

const draft = 'Sample';
// a made-up CapCut effect cache holding a downloaded circle mask (the real cache is never read)
const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-maskcache-'));
process.on('exit', () => fs.rmSync(cache, { recursive: true, force: true }));
fs.mkdirSync(path.join(cache, '1068046517', 'abc123'), { recursive: true });
const env = { CAPCUT_ASSET_CACHE_DIR: cache };

function withTop(c) {
  const top = JSON.parse(JSON.stringify(findSegment(c, 'SEG-IMAGE')));
  top.id = 'SEG-TOP'; top.extra_material_refs = ['SPEED-IMAGE']; top.target_timerange = { start: 0, duration: 2e6 };
  c.tracks.splice(1, 0, { id: 'TRACK-TOP', type: 'video', attribute: 0, flag: 0, is_default_name: true, name: '', segments: [top] });
  return c;
}
const masksOf = (c, id) => { const s = findSegment(c, id); return (c.materials.common_mask || []).filter(m => s.extra_material_refs.includes(m.id)); };
const mask = (w, args) => w.call('set_mask', { draft, ...args });
const mk = async (t, style = 'mac', opts = {}) => { const w = await setup(t, { style, env, ...opts }); w.add(draft, withTop(sampleContent(media)), opts.copies ? { copies: true } : undefined); return w; };
const DEFAULT = { aspectRatio: 1, centerX: 0, centerY: 0, feather: 0, height: 0.5, invert: false, rotation: 0, roundCorner: 0, width: 0.5 };

describe('shape table', () => {
  test('six shapes with their own ids; star is stored as the word CapCut uses (pentagram)', () => {
    assert.deepEqual(Object.keys(MASK_SHAPES), ['line', 'mirror', 'circle', 'rectangle', 'heart', 'star']);
    assert.equal(new Set(Object.values(MASK_SHAPES).map(s => s.resourceId)).size, 6);
    assert.equal(MASK_SHAPES.star.resourceType, 'pentagram');
    assert.equal(findMaskShape(' Heart ').resourceId, MASK_SHAPES.heart.resourceId);
    assert.throws(() => findMaskShape('blob'), /unknown mask shape "blob".*none, line, mirror, circle, rectangle, heart, star/);
  });
});

for (const style of ['mac', 'windows']) describe(`set_mask: ${style} project`, () => {
  for (const shape of Object.keys(MASK_SHAPES)) test(`${shape}: one common_mask material before the canvas, defaults, saved, validated, read back`, async t => {
    const w = await mk(t, style), info = MASK_SHAPES[shape];
    const r = await mask(w, { segmentId: 'SEG-IMAGE', shape });
    assert.equal(r.changed, true);
    assert.deepEqual(r.mask, { shape, x: 0, y: 0, width: 0.5, height: 0.5, rotation: 0, feather: 0, round: 0, invert: false });
    assert.match(r.warnings[0], /UNVERIFIED/);
    const seen = await w.call('read_segment', { draft, segmentId: 'SEG-IMAGE' });
    assert.ok(seen.segment.extras.some(e => e.id === r.maskId && e.kind === 'mask' && e.name === info.name));
    const c = await w.save(), ms = masksOf(c, 'SEG-IMAGE'), [m] = ms;
    assert.equal(ms.length, 1); assert.equal(c.materials.common_mask.length, 1);
    assert.deepEqual([m.type, m.name, m.resource_type, m.resource_id, m.position_info, m.platform, m.source_platform], ['mask', info.name, info.resourceType, info.resourceId, '', 'all', 1]);
    assert.deepEqual(m.config, DEFAULT);
    assert.deepEqual(findSegment(c, 'SEG-IMAGE').extra_material_refs, ['SPEED-IMAGE', m.id, 'CANVAS-IMAGE']);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('every setting is stored in its config field; the path is the downloaded folder when there is one', async t => {
    const w = await mk(t, style);
    await mask(w, { segmentId: 'SEG-IMAGE', shape: 'circle', x: -0.25, y: 0.4, width: 0.8, height: 0.6, rotation: 45, feather: 0.3, round: 0.2, invert: true });
    const c = await w.save(), [m] = masksOf(c, 'SEG-IMAGE');
    assert.deepEqual(m.config, { aspectRatio: 1, centerX: -0.25, centerY: 0.4, feather: 0.3, height: 0.6, invert: true, rotation: 45, roundCorner: 0.2, width: 0.8 });
    assert.ok(m.path.endsWith('/1068046517/abc123') || m.path.endsWith('\\1068046517\\abc123'), m.path);
    await mask(w, { segmentId: 'SEG-TOP', shape: 'heart' });
    assert.equal(masksOf(await w.save(), 'SEG-TOP')[0].path, '');   // not downloaded here
  });

  test('changing keeps the place and id; omitted settings are kept; a new shape keeps the geometry; one mask only', async t => {
    const w = await mk(t, style);
    const first = await mask(w, { segmentId: 'SEG-IMAGE', shape: 'rectangle', width: 0.7, rotation: 10, invert: true });
    const r = await mask(w, { segmentId: 'SEG-IMAGE', shape: 'heart', feather: 0.5 });
    assert.deepEqual([r.changed, r.replaced, r.maskId], [true, true, first.maskId]);
    assert.deepEqual(r.was, { shape: 'rectangle', x: 0, y: 0, width: 0.7, height: 0.5, rotation: 10, feather: 0, round: 0, invert: true });
    assert.deepEqual(r.mask, { shape: 'heart', x: 0, y: 0, width: 0.7, height: 0.5, rotation: 10, feather: 0.5, round: 0, invert: true });
    const c = await w.save(), ms = masksOf(c, 'SEG-IMAGE');
    assert.equal(ms.length, 1); assert.equal(c.materials.common_mask.length, 1);
    assert.deepEqual([ms[0].resource_type, ms[0].name, ms[0].config.feather, ms[0].config.invert], ['heart', 'Heart', 0.5, true]);
    assert.deepEqual(findSegment(c, 'SEG-IMAGE').extra_material_refs, ['SPEED-IMAGE', ms[0].id, 'CANVAS-IMAGE']);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await mask(w, { segmentId: 'SEG-IMAGE', shape: 'heart', feather: 0.5 })).changed, false);
    const r2 = await mask(w, { segmentId: 'SEG-IMAGE', shape: 'heart', invert: false });
    assert.deepEqual([r2.changed, r2.mask.invert], [true, false]);
  });

  test('none removes the material and the reference (no orphans); removing nothing changes nothing; settings with none are refused', async t => {
    const w = await mk(t, style), before = (await w.save()).materials;
    await mask(w, { segmentId: 'SEG-IMAGE', shape: 'star' });
    const r = await mask(w, { segmentId: 'SEG-IMAGE', shape: 'none' });
    assert.deepEqual([r.changed, r.mask, r.removed], [true, null, ['Stars']]);
    const c = await w.save();
    assert.deepEqual({ common_mask: [], ...before }, c.materials);
    assert.deepEqual(findSegment(c, 'SEG-IMAGE').extra_material_refs, ['SPEED-IMAGE', 'CANVAS-IMAGE']);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await mask(w, { segmentId: 'SEG-IMAGE', shape: 'none' })).changed, false);
    await w.refuses('set_mask', { draft, segmentId: 'SEG-IMAGE', shape: 'none', feather: 0.2 }, /only go with a shape/);
    await w.refuses('set_mask', { draft, segmentId: 'SEG-IMAGE', shape: 'none', invert: false }, /only go with a shape/);
  });

  test('refusals change nothing: text, audio, compound, unknown clip, unknown shape, every range edge, non-numbers', async t => {
    const w = await mk(t, style), disk = w.disk();
    await w.refuses('set_mask', { draft, segmentId: 'SEG-TEXT', shape: 'circle' }, /text clip; only video and image/);
    await w.refuses('set_mask', { draft, segmentId: 'SEG-AUDIO', shape: 'circle' }, /audio clip; only video and image/);
    await w.refuses('set_mask', { draft, segmentId: 'NOPE', shape: 'circle' }, /segment not found/);
    await w.refuses('set_mask', { draft, segmentId: 'SEG-IMAGE', shape: 'blob' }, /expected one of.*heart/);
    for (const [k, bad] of [['x', 1.01], ['x', -1.01], ['y', 2], ['width', 1.01], ['width', -0.1], ['height', 2], ['rotation', 361], ['rotation', -361], ['feather', 1.1], ['feather', -0.1], ['round', 1.1], ['round', -1]])
      await w.refuses('set_mask', { draft, segmentId: 'SEG-IMAGE', shape: 'rectangle', [k]: bad }, new RegExp(`${k} must be a number from`));
    await w.refuses('set_mask', { draft, segmentId: 'SEG-IMAGE', shape: 'rectangle', feather: 'soft' }, /feather|invalid/i);
    assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    // the edges themselves are valid
    await mask(w, { segmentId: 'SEG-IMAGE', shape: 'rectangle', x: -1, y: 1, width: 0, height: 1, rotation: -360, feather: 1, round: 1 });
    await mask(w, { segmentId: 'SEG-IMAGE', shape: 'rectangle', x: 1, y: -1, rotation: 360, feather: 0, round: 0 });
  });

  test('a compound clip is refused', async t => {
    const w = await mk(t, style);
    const c = w.content(); c.materials.drafts = [{ id: 'COMBO', type: 'draft' }]; findSegment(c, 'SEG-TOP').material_id = 'COMBO';
    w.add(draft, c);
    await w.refuses('set_mask', { draft, segmentId: 'SEG-TOP', shape: 'circle' }, /compound clip/);
  });

  test('a sticker clip is refused', async t => {
    const w = await setup(t, { style, env }); w.add(draft, assetContent(media));
    const sticker = w.content().tracks.find(x => x.type === 'sticker');
    assert.ok(sticker, 'the asset sample has a sticker track');
    await w.refuses('set_mask', { draft, segmentId: sticker.segments[0].id, shape: 'circle' }, /sticker clip; only video and image/);
  });

  test('the main track is fine, without a warning about it', async t => {
    const w = await mk(t, style);
    const r = await mask(w, { segmentId: 'SEG-VIDEO', shape: 'circle' });
    assert.equal(r.changed, true); assert.ok(r.warnings.every(x => !/main track/.test(x)));
    assert.equal(masksOf(await w.save(), 'SEG-VIDEO').length, 1);
  });

  test('a round value on a shape other than a rectangle is kept with a warning', async t => {
    const w = await mk(t, style);
    assert.match((await mask(w, { segmentId: 'SEG-IMAGE', shape: 'circle', round: 0.4 })).warnings.join(' '), /round only has an effect on a rectangle/);
    assert.equal((await mask(w, { segmentId: 'SEG-TOP', shape: 'rectangle', round: 0.4 })).warnings.length, 1);
  });

  test('undo: one step per change, named set_mask, back to the file', async t => {
    const w = await mk(t, style), disk = w.disk();
    await mask(w, { segmentId: 'SEG-IMAGE', shape: 'circle' });
    await mask(w, { segmentId: 'SEG-IMAGE', shape: 'heart', feather: 0.5 });
    assert.equal((await mask(w, { segmentId: 'SEG-IMAGE', shape: 'heart', feather: 0.5 })).changed, false);   // no step
    const u = await w.call('undo', { draft });
    assert.deepEqual([u.undid, u.stepsLeft], ['set_mask', 1]);
    await w.call('undo', { draft });
    assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
  });

  test('a mask shared with another clip is copied for this one; the other keeps its own; the last holder deletes it', async t => {
    const w = await mk(t, style);
    const c = w.content();
    c.materials.common_mask = [{ id: 'SHARED', type: 'mask', name: 'Circle', resource_type: 'circle', resource_id: '1068046517', path: '', position_info: '', platform: 'all', source_platform: 1, config: { ...DEFAULT, width: 0.9 } }];
    findSegment(c, 'SEG-IMAGE').extra_material_refs.push('SHARED'); findSegment(c, 'SEG-TOP').extra_material_refs.push('SHARED');
    w.add(draft, c);
    await mask(w, { segmentId: 'SEG-IMAGE', shape: 'heart' });
    const s = await w.save();
    assert.deepEqual(masksOf(s, 'SEG-TOP').map(m => [m.id, m.name, m.config.width]), [['SHARED', 'Circle', 0.9]]);
    assert.equal(masksOf(s, 'SEG-IMAGE').length, 1); assert.deepEqual([masksOf(s, 'SEG-IMAGE')[0].name, masksOf(s, 'SEG-IMAGE')[0].config.width], ['Heart', 0.9]);
    assert.deepEqual(unreferencedMaterials(s), []);
    await mask(w, { segmentId: 'SEG-TOP', shape: 'none' });
    assert.equal((await w.save()).materials.common_mask.some(m => m.id === 'SHARED'), false);
  });

  test('splitting a masked clip gives each half its own mask material; they change independently', async t => {
    const w = await mk(t, style);
    await mask(w, { segmentId: 'SEG-TOP', shape: 'circle', feather: 0.3 });
    const { right } = await w.call('split_segment', { draft, segmentId: 'SEG-TOP', atSec: 1 });
    await mask(w, { segmentId: right, shape: 'star' });
    const c = await w.save(), a = masksOf(c, 'SEG-TOP'), b = masksOf(c, right);
    assert.deepEqual([a.length, b.length, a[0].name, b[0].name, a[0].id === b[0].id], [1, 1, 'Circle', 'Stars', false]);
    assert.equal(b[0].config.feather, 0.3);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('copy_segments clones the mask with a fresh id; editing the copy leaves the original', async t => {
    const w = await mk(t, style);
    await mask(w, { segmentId: 'SEG-TOP', shape: 'heart', width: 0.9 });
    const r = await w.call('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ['SEG-TOP'], atSec: 5, toTrackIndex: 1 });
    const to = r.copied[0].to;
    await mask(w, { segmentId: to, shape: 'circle' });
    const c = await w.save(), a = masksOf(c, 'SEG-TOP'), b = masksOf(c, to);
    assert.deepEqual([a.length, b.length, a[0].id === b[0].id], [1, 1, false]);
    assert.deepEqual([a[0].name, b[0].name, b[0].config.width], ['Heart', 'Circle', 0.9]);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('several raw masks and a double listing end as one; none clears all; no orphans', async t => {
    const w = await mk(t, style);
    const raw = id => ({ id, type: 'mask', name: 'Circle', resource_type: 'circle', resource_id: '1068046517', path: '', position_info: '', platform: 'all', source_platform: 1, config: { ...DEFAULT, rotation: 5 } });
    const c = w.content(); c.materials.common_mask = [raw('M1'), raw('M2'), raw('M3')];
    findSegment(c, 'SEG-TOP').extra_material_refs = ['SPEED-IMAGE', 'M1', 'M2', 'M1']; findSegment(c, 'SEG-IMAGE').extra_material_refs.push('M3');
    w.add(draft, c);
    await mask(w, { segmentId: 'SEG-TOP', shape: 'rectangle' });
    let s = await w.save();
    assert.deepEqual(findSegment(s, 'SEG-TOP').extra_material_refs, ['SPEED-IMAGE', 'M1']);
    assert.deepEqual(s.materials.common_mask.map(m => [m.id, m.name, m.config.rotation]), [['M1', 'Rectangle', 5], ['M3', 'Circle', 5]]);
    assert.equal((await mask(w, { segmentId: 'SEG-TOP', shape: 'none' })).removed.length, 1);
    s = await w.save();
    assert.deepEqual(s.materials.common_mask.map(m => m.id), ['M3']);
    assert.deepEqual(unreferencedMaterials(s), []);
  });

  test('a repeated listing of one mask with the same settings is still tidied', async t => {
    const w = await mk(t, style);
    const m = findMaskShape('circle');
    const c = w.content(); c.materials.common_mask = [{ id: 'M1', type: 'mask', name: m.name, resource_type: m.resourceType, resource_id: m.resourceId, path: m.path, position_info: '', platform: 'all', source_platform: 1, config: { ...DEFAULT } }];
    findSegment(c, 'SEG-TOP').extra_material_refs = ['SPEED-IMAGE', 'M1', 'M1'];
    w.add(draft, c);
    assert.equal((await mask(w, { segmentId: 'SEG-TOP', shape: 'circle' })).changed, true);
    assert.deepEqual(findSegment(await w.save(), 'SEG-TOP').extra_material_refs, ['SPEED-IMAGE', 'M1']);
  });

  test('save writes the mirrored copies identically', async t => {
    const w = await mk(t, style, { copies: true });
    await mask(w, { segmentId: 'SEG-TOP', shape: 'mirror', rotation: 90 });
    await w.save();   // the harness checks that every copy is in sync
  });
});

test('the tool description states the units and the unverified status', async t => {
  const w = await setup(t, { env });
  const tool = (await w.client.listTools()).tools.find(x => x.name === 'capcut_set_mask');
  assert.match(tool.description, /UNVERIFIED/); assert.match(tool.description, /-1 to 1/); assert.match(tool.description, /heart/);
});
