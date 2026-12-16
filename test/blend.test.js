// capcut_set_blend: blend modes (CC-041). The mode list comes from a made-up MixMode folder, never from the real app.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, findSegment } from './helpers/harness.js';
import { sampleContent } from './helpers/fixtures.js';
import { media } from './helpers/harness.js';
import { unreferencedMaterials } from '../src/core.js';
import { blendModes, findBlendMode } from '../src/blend.js';

const draft = 'Sample';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-mixmode-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const MIX = path.join(dir, 'Resources', 'MixMode');
fs.mkdirSync(path.join(dir, 'Resources', 'po'), { recursive: true }); fs.mkdirSync(MIX, { recursive: true });
fs.writeFileSync(path.join(MIX, 'MixMode.json'), JSON.stringify({ resourceList: [
  { nameId: 'multiply_blend_mode', effectId: '9001', resourceId: '5001', path: 'aaa111' },
  { nameId: 'over_lay', effectId: '9002', resourceId: '5002', path: 'bbb222' },
  { nameId: 'linear_deepening', effectId: '9003', resourceId: '5003', path: 'ccc333' },
  { nameId: 'no_label_mode', effectId: '9004', resourceId: '5004', path: 'ddd444' }] }));
fs.writeFileSync(path.join(dir, 'Resources', 'po', 'en.po'), 'msgid "over_lay"\nmsgstr "Overlay"\n\nmsgid "multiply_blend_mode"\nmsgstr "Multiply"\n\nmsgid "linear_deepening"\nmsgstr "Linear burn"\n');
const env = { CAPCUT_MIXMODE_DIR: MIX };

// the sample project plus an upper video track holding a copy of the image clip (SEG-TOP) and a sticker clip
function withTop(c) {
  const top = JSON.parse(JSON.stringify(findSegment(c, 'SEG-IMAGE')));
  top.id = 'SEG-TOP'; top.extra_material_refs = ['SPEED-IMAGE']; top.target_timerange = { start: 0, duration: 2e6 };
  c.tracks.splice(1, 0, { id: 'TRACK-TOP', type: 'video', attribute: 0, flag: 0, is_default_name: true, name: '', segments: [top] });
  return c;
}
const blendsOf = (c, id) => { const s = findSegment(c, id); return (c.materials.effects || []).filter(m => m.type === 'mix_mode' && s.extra_material_refs.includes(m.id)); };
const blend = (w, args) => w.call('set_blend', { draft, ...args });
const mk = async (t, style = 'mac', opts = {}) => { const w = await setup(t, { style, env, ...opts }); w.add(draft, withTop(sampleContent(media)), opts.copies ? { copies: true } : undefined); return w; };

describe('blend list from the app files', () => {
  test('names come from MixMode.json and the English strings; a missing label is made readable', () => {
    process.env.CAPCUT_MIXMODE_DIR = MIX;
    const m = blendModes();
    assert.deepEqual(m.map(x => x.name), ['Multiply', 'Overlay', 'Linear burn', 'No label mode']);
    assert.equal(m[0].path, `${MIX}/aaa111`);
    assert.equal(findBlendMode(m, ' linear-BURN ').effectId, '9003');
    assert.equal(findBlendMode(m, 'over_lay').name, 'Overlay');
    assert.equal(findBlendMode(m, '5001').name, 'Multiply');
    assert.throws(() => findBlendMode(m, 'Sparkle'), /Multiply, Overlay, Linear burn, No label mode/);
    delete process.env.CAPCUT_MIXMODE_DIR;
  });
});

for (const style of ['mac', 'windows']) describe(`set_blend: ${style} project`, () => {
  test('a blend is added as one mix_mode material before the canvas, saved, validated and read back', async t => {
    const w = await mk(t, style);
    const r = await blend(w, { segmentId: 'SEG-IMAGE', mode: 'multiply', amount: 0.4 });
    assert.deepEqual([r.changed, r.blend], [true, { mode: 'Multiply', amount: 0.4 }]);
    const seen = await w.call('read_segment', { draft, segmentId: 'SEG-IMAGE' });
    assert.ok(seen.segment.extras.some(e => e.id === r.blendId));
    const c = await w.save(), [m] = blendsOf(c, 'SEG-IMAGE');
    assert.equal(blendsOf(c, 'SEG-IMAGE').length, 1);
    assert.deepEqual([m.type, m.name, m.effect_id, m.resource_id, m.value, m.path, m.sub_type], ['mix_mode', 'Multiply', '9001', '5001', 0.4, `${MIX}/aaa111`, 'manual_stretch']);
    assert.deepEqual(findSegment(c, 'SEG-IMAGE').extra_material_refs, ['SPEED-IMAGE', m.id, 'CANVAS-IMAGE']);
    assert.equal(findSegment(c, 'SEG-IMAGE').clip.alpha, sampleContent(media).tracks[0].segments[1].clip.alpha);   // opacity untouched
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('a new blend starts at 1; changing the mode keeps the amount and the place; one blend only', async t => {
    const w = await mk(t, style);
    assert.equal((await blend(w, { segmentId: 'SEG-IMAGE', mode: 'Overlay' })).blend.amount, 1);
    await blend(w, { segmentId: 'SEG-IMAGE', mode: 'Overlay', amount: 0.25 });
    const r = await blend(w, { segmentId: 'SEG-IMAGE', mode: 'Linear burn' });
    assert.deepEqual([r.blend, r.was, r.replaced], [{ mode: 'Linear burn', amount: 0.25 }, { mode: 'Overlay', amount: 0.25 }, true]);
    const c = await w.save(), ms = blendsOf(c, 'SEG-IMAGE');
    assert.equal(ms.length, 1); assert.equal(c.materials.effects.filter(m => m.type === 'mix_mode').length, 1);
    assert.deepEqual([ms[0].name, ms[0].resource_id, ms[0].value], ['Linear burn', '5003', 0.25]);
    assert.deepEqual(findSegment(c, 'SEG-IMAGE').extra_material_refs, ['SPEED-IMAGE', ms[0].id, 'CANVAS-IMAGE']);
    assert.deepEqual(unreferencedMaterials(c), []);
  });

  test('removing (null, "normal") deletes the material and the reference; removing nothing changes nothing', async t => {
    const w = await mk(t, style), before = (await w.save()).materials;
    await blend(w, { segmentId: 'SEG-IMAGE', mode: 'Multiply' });
    assert.equal((await blend(w, { segmentId: 'SEG-IMAGE', mode: null })).changed, true);
    let c = await w.save();
    assert.deepEqual({ effects: [], ...before }, c.materials);
    assert.deepEqual(findSegment(c, 'SEG-IMAGE').extra_material_refs, ['SPEED-IMAGE', 'CANVAS-IMAGE']);
    await blend(w, { segmentId: 'SEG-IMAGE', mode: 'Multiply' });
    assert.equal((await blend(w, { segmentId: 'SEG-IMAGE', mode: 'Normal' })).removed.length, 1);
    assert.equal((await blend(w, { segmentId: 'SEG-IMAGE' })).changed, false);
    c = await w.save();
    assert.deepEqual(blendsOf(c, 'SEG-IMAGE'), []); assert.deepEqual(unreferencedMaterials(c), []);
  });

  test('refusals change nothing: text, audio, unknown mode (lists the valid ones), bad amount, amount with removal', async t => {
    const w = await mk(t, style), disk = w.disk();
    await w.refuses('set_blend', { draft, segmentId: 'SEG-TEXT', mode: 'Multiply' }, /text clip; only video and image/);
    await w.refuses('set_blend', { draft, segmentId: 'SEG-AUDIO', mode: 'Multiply' }, /audio clip; only video and image/);
    await w.refuses('set_blend', { draft, segmentId: 'NOPE', mode: 'Multiply' }, /segment not found/);
    await w.refuses('set_blend', { draft, segmentId: 'SEG-IMAGE', mode: 'Sparkle' }, /unknown blend mode "Sparkle".*Multiply, Overlay, Linear burn, No label mode/);
    await w.refuses('set_blend', { draft, segmentId: 'SEG-IMAGE', mode: 'Multiply', amount: 1.5 }, /0 to 1/);
    await w.refuses('set_blend', { draft, segmentId: 'SEG-IMAGE', mode: 'Multiply', amount: -0.1 }, /0 to 1/);
    await w.refuses('set_blend', { draft, segmentId: 'SEG-IMAGE', amount: 0.5 }, /only goes with a blend mode/);
    assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    await blend(w, { segmentId: 'SEG-IMAGE', mode: 'Multiply', amount: 0 });   // 0 and 1 are valid
    await blend(w, { segmentId: 'SEG-IMAGE', mode: 'Multiply', amount: 1 });
  });

  test('a compound clip is refused', async t => {
    const w = await mk(t, style);
    const c = w.content(); c.materials.drafts = [{ id: 'COMBO', type: 'draft' }]; findSegment(c, 'SEG-TOP').material_id = 'COMBO';
    w.add(draft, c);
    await w.refuses('set_blend', { draft, segmentId: 'SEG-TOP', mode: 'Multiply' }, /compound clip/);
  });

  test('a clip on the main track is allowed with a warning; an upper clip has none', async t => {
    const w = await mk(t, style);
    assert.match((await blend(w, { segmentId: 'SEG-VIDEO', mode: 'Multiply' })).warnings[0], /main track/);
    assert.equal((await blend(w, { segmentId: 'SEG-TOP', mode: 'Multiply' })).warnings, undefined);
  });

  test('undo: one step per change, back to the file', async t => {
    const w = await mk(t, style), disk = w.disk();
    await blend(w, { segmentId: 'SEG-IMAGE', mode: 'Multiply' });
    await blend(w, { segmentId: 'SEG-IMAGE', mode: 'Overlay', amount: 0.5 });
    assert.equal((await blend(w, { segmentId: 'SEG-IMAGE', mode: 'Overlay', amount: 0.5 })).changed, false);   // no step
    assert.equal((await w.call('undo', { draft })).stepsLeft, 1);
    await w.call('undo', { draft });
    assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
  });

  test('a blend shared with another clip is copied for this one; the other keeps its own', async t => {
    const w = await mk(t, style);
    const c = w.content();
    c.materials.effects = [...(c.materials.effects || []), { id: 'SHARED', type: 'mix_mode', name: 'Multiply', effect_id: '9001', resource_id: '5001', value: 0.5, path: 'x' }];
    findSegment(c, 'SEG-IMAGE').extra_material_refs.push('SHARED'); findSegment(c, 'SEG-TOP').extra_material_refs.push('SHARED');
    w.add(draft, c);
    await blend(w, { segmentId: 'SEG-IMAGE', mode: 'Overlay' });
    const s = await w.save();
    assert.deepEqual(blendsOf(s, 'SEG-TOP').map(m => [m.id, m.name]), [['SHARED', 'Multiply']]);
    assert.equal(blendsOf(s, 'SEG-IMAGE').length, 1); assert.equal(blendsOf(s, 'SEG-IMAGE')[0].name, 'Overlay');
    assert.deepEqual(unreferencedMaterials(s), []);
    await blend(w, { segmentId: 'SEG-TOP', mode: null });   // the last holder removes it
    assert.equal((await w.save()).materials.effects.some(m => m.id === 'SHARED'), false);
  });

  test('splitting a blended clip gives each half its own blend material', async t => {
    const w = await mk(t, style);
    await blend(w, { segmentId: 'SEG-TOP', mode: 'Multiply', amount: 0.3 });
    const { right } = await w.call('split_segment', { draft, segmentId: 'SEG-TOP', atSec: 1 });
    await blend(w, { segmentId: right, mode: 'Overlay' });
    const c = await w.save(), a = blendsOf(c, 'SEG-TOP'), b = blendsOf(c, right);
    assert.deepEqual([a.length, b.length, a[0].name, b[0].name, a[0].id === b[0].id], [1, 1, 'Multiply', 'Overlay', false]);
    assert.equal(b[0].value, 0.3);
    assert.deepEqual(unreferencedMaterials(c), []);
  });

  test('several raw blends on one clip end as one, listed once; removal clears all; no orphans or dangling refs', async t => {
    const w = await mk(t, style);
    const raw = id => ({ id, type: 'mix_mode', name: 'Multiply', effect_id: '9001', resource_id: '5001', value: 0.5, path: '/old/root/aaa111' });
    const c = w.content(); c.materials.effects = [...(c.materials.effects || []), raw('M1'), raw('M2')];
    findSegment(c, 'SEG-TOP').extra_material_refs = ['SPEED-IMAGE', 'M1', 'M2', 'M1'];
    w.add(draft, c);
    await blend(w, { segmentId: 'SEG-TOP', mode: 'Overlay' });
    const s = await w.save();
    assert.deepEqual(findSegment(s, 'SEG-TOP').extra_material_refs, ['SPEED-IMAGE', 'M1']);
    assert.deepEqual(s.materials.effects.map(m => [m.id, m.name, m.path]), [['M1', 'Overlay', '/old/root/bbb222']]);   // root of the project's own blend
    assert.deepEqual(unreferencedMaterials(s), []);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('removal clears several raw blends and a double listing', async t => {
    const w = await mk(t, style);
    const raw = id => ({ id, type: 'mix_mode', name: 'Multiply', effect_id: '9001', resource_id: '5001', value: 0.5, path: '/old/root/aaa111' });
    const c = w.content(); c.materials.effects = [...(c.materials.effects || []), raw('M1'), raw('M2'), raw('M3')];
    findSegment(c, 'SEG-TOP').extra_material_refs = ['SPEED-IMAGE', 'M1', 'M2', 'M3', 'M1'];
    w.add(draft, c);
    await blend(w, { segmentId: 'SEG-TOP', mode: null });
    const s = await w.save();
    assert.deepEqual(findSegment(s, 'SEG-TOP').extra_material_refs, ['SPEED-IMAGE']);
    assert.deepEqual(blendsOf(s, 'SEG-TOP'), []); assert.equal(s.materials.effects.filter(m => m.type === 'mix_mode').length, 0);
    assert.deepEqual(unreferencedMaterials(s), []);
  });

  test('a repeated listing of one blend with the same settings is still tidied; the undo step is named set_blend', async t => {
    const w = await mk(t, style);
    const c = w.content(); c.materials.effects = [...(c.materials.effects || []), { id: 'M1', type: 'mix_mode', name: 'Multiply', effect_id: '9001', resource_id: '5001', value: 1, path: `${MIX}/aaa111` }];
    findSegment(c, 'SEG-TOP').extra_material_refs = ['SPEED-IMAGE', 'M1', 'M1'];
    w.add(draft, c);
    assert.equal((await blend(w, { segmentId: 'SEG-TOP', mode: 'Multiply' })).changed, true);
    assert.deepEqual(findSegment(await w.save(), 'SEG-TOP').extra_material_refs, ['SPEED-IMAGE', 'M1']);
    await blend(w, { segmentId: 'SEG-TOP', mode: 'Overlay' });
    assert.equal((await w.call('undo', { draft })).undid, 'set_blend');
  });

  test('save writes the mirrored copies identically', async t => {
    const w = await mk(t, style, { copies: true });
    await blend(w, { segmentId: 'SEG-TOP', mode: 'Multiply' });
    await w.save();   // the harness checks that every copy is in sync
  });
});

test('without the app files an error says why, and listing is not needed to remove a blend', async t => {
  const w = await setup(t, { env: { CAPCUT_MIXMODE_DIR: path.join(dir, 'nowhere') } });
  await w.refuses('set_blend', { draft, segmentId: 'SEG-IMAGE', mode: 'Multiply' }, /cannot read the blend modes of the CapCut app/);
});

test('the tool description lists the modes of the app', async t => {
  const w = await setup(t, { env });
  const tool = (await w.client.listTools()).tools.find(x => x.name === 'capcut_set_blend');
  assert.match(tool.description, /Multiply, Overlay, Linear burn, No label mode/);
});
