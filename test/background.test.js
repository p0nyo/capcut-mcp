// capcut_set_background (CC-042): colour, blur, image and none on a clip's canvas material. Synthetic projects only.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, findSegment, media } from './helpers/harness.js';
import { sampleContent } from './helpers/fixtures.js';
import { unreferencedMaterials } from '../src/core.js';

const draft = 'Sample';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'background-test-'));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));
const playlist = path.join(work, 'sneaky.png');   // text that ffprobe would read as an ffconcat list
fs.writeFileSync(playlist, 'ffconcat version 1.0\nfile /etc/hosts\n');
const notImage = media.video;

const canvasOf = (c, id) => { const s = findSegment(c, id); return (c.materials.canvases || []).filter(m => s.extra_material_refs.includes(m.id)); };
const bg = (w, args) => w.call('set_background', { draft, ...args });
const DEFAULT = { type: 'canvas_color', color: '', blur: 0, image: '', album_image: '', image_id: '', image_name: '', source_platform: 0, team_id: '' };
const mk = async (t, style = 'mac', opts = {}) => { const w = await setup(t, { style, ...opts }); const c = sampleContent(media); for (const m of c.materials.canvases) Object.assign(m, DEFAULT, { id: m.id }); w.add(draft, c, opts.copies ? { copies: true } : undefined); return w; };

for (const style of ['mac', 'windows']) describe(`set_background: ${style} project`, () => {
  test('colour: the clip\'s canvas becomes canvas_color "#RRGGBB" in place; #rgb and lower case are normalised', async t => {
    const w = await mk(t, style);
    let r = await bg(w, { segmentId: 'SEG-VIDEO', type: 'color', color: '#ff8000' });
    assert.deepEqual([r.changed, r.background, r.canvasId], [true, { type: 'color', color: '#FF8000' }, 'CANVAS-VIDEO']);
    r = await bg(w, { segmentId: 'SEG-IMAGE', type: 'color', color: 'abc' });
    assert.equal(r.background.color, '#AABBCC');
    const c = await w.save(), [m] = canvasOf(c, 'SEG-VIDEO');
    assert.deepEqual(m, { ...DEFAULT, id: 'CANVAS-VIDEO', color: '#FF8000' });
    assert.deepEqual(findSegment(c, 'SEG-VIDEO').extra_material_refs, ['SPEED-VIDEO', 'CANVAS-VIDEO']);
    assert.equal(c.materials.canvases.length, 2);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('validate', { draft })).ok, true);
    const seen = await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' });
    assert.ok(seen.segment.extras.some(e => e.id === 'CANVAS-VIDEO'));
  });

  test('blur snaps to the four levels; the default is 0.375 and an existing level is kept', async t => {
    const w = await mk(t, style);
    let r = await bg(w, { segmentId: 'SEG-VIDEO', type: 'blur' });
    assert.deepEqual(r.background, { type: 'blur', blur: 0.375 });
    for (const [given, level] of [[0, 0.0625], [0.2, 0.0625], [0.3, 0.375], [0.6, 0.75], [0.9, 1], [1, 1], [0.75, 0.75]]) {
      r = await bg(w, { segmentId: 'SEG-VIDEO', type: 'blur', blur: given });
      assert.equal(r.background.blur, level, `blur ${given}`);
    }
    assert.match((await bg(w, { segmentId: 'SEG-VIDEO', type: 'blur', blur: 0.6 })).warnings.join(' '), /snapped to the nearest level, 0\.75/);
    r = await bg(w, { segmentId: 'SEG-VIDEO', type: 'blur' });   // keeps 0.75
    assert.equal(r.background.blur, 0.75); assert.equal(r.changed, false);
    const c = await w.save(), [m] = canvasOf(c, 'SEG-VIDEO');
    assert.deepEqual(m, { ...DEFAULT, id: 'CANVAS-VIDEO', type: 'canvas_blur', blur: 0.75 });
  });

  test('changing between types resets the other fields, keeps one canvas in place, leaves no orphans', async t => {
    const w = await mk(t, style);
    await bg(w, { segmentId: 'SEG-VIDEO', type: 'color', color: '#112233' });
    await bg(w, { segmentId: 'SEG-VIDEO', type: 'blur', blur: 1 });
    let c = await w.save();
    assert.deepEqual(canvasOf(c, 'SEG-VIDEO')[0], { ...DEFAULT, id: 'CANVAS-VIDEO', type: 'canvas_blur', blur: 1 });
    const r = await bg(w, { segmentId: 'SEG-VIDEO', type: 'color', color: '#00ff00' });
    assert.equal(r.was, 'blur 1');
    c = await w.save();
    assert.deepEqual(canvasOf(c, 'SEG-VIDEO')[0], { ...DEFAULT, id: 'CANVAS-VIDEO', color: '#00FF00' });
    assert.equal((await bg(w, { segmentId: 'SEG-VIDEO', type: 'none' })).changed, true);
    c = await w.save();
    assert.deepEqual(canvasOf(c, 'SEG-VIDEO'), [{ ...DEFAULT, id: 'CANVAS-VIDEO' }]);
    assert.equal(c.materials.canvases.length, 2);
    assert.equal((await bg(w, { segmentId: 'SEG-VIDEO', type: 'none' })).changed, false);
    assert.deepEqual(unreferencedMaterials(c), []);
  });

  test('unknown fields of the canvas survive a change', async t => {
    const w = await mk(t, style);
    const c = w.content(); c.materials.canvases[0].future_field = { keep: 1 }; w.add(draft, c);
    await bg(w, { segmentId: 'SEG-VIDEO', type: 'color', color: '#000000' });
    assert.deepEqual(canvasOf(await w.save(), 'SEG-VIDEO')[0].future_field, { keep: 1 });
  });

  test('refusals change nothing: text, audio, unknown clip, bad type/colour/blur, parameters of another type, missing file', async t => {
    const w = await mk(t, style), disk = w.disk();
    await w.refuses('set_background', { draft, segmentId: 'SEG-TEXT', type: 'none' }, /text clip; only video and image/);
    await w.refuses('set_background', { draft, segmentId: 'SEG-AUDIO', type: 'none' }, /audio clip; only video and image/);
    await w.refuses('set_background', { draft, segmentId: 'NOPE', type: 'none' }, /segment not found/);
    await w.refuses('set_background', { draft, segmentId: 'SEG-VIDEO', type: 'sparkle' }, /./);
    await w.refuses('set_background', { draft, segmentId: 'SEG-VIDEO', type: 'color' }, /#rrggbb/);
    await w.refuses('set_background', { draft, segmentId: 'SEG-VIDEO', type: 'color', color: 'red' }, /#rrggbb/);
    await w.refuses('set_background', { draft, segmentId: 'SEG-VIDEO', type: 'color', color: '#12345' }, /#rrggbb/);
    await w.refuses('set_background', { draft, segmentId: 'SEG-VIDEO', type: 'blur', blur: 2 }, /./);
    await w.refuses('set_background', { draft, segmentId: 'SEG-VIDEO', type: 'color', color: '#fff', blur: 0.5 }, /blur only goes with type "blur"/);
    await w.refuses('set_background', { draft, segmentId: 'SEG-VIDEO', type: 'none', color: '#fff' }, /color only goes with type "color"/);
    await w.refuses('set_background', { draft, segmentId: 'SEG-VIDEO', type: 'blur', file: media.image }, /file only goes with type "image"/);
    await w.refuses('set_background', { draft, segmentId: 'SEG-VIDEO', type: 'image' }, /needs file/);
    await w.refuses('set_background', { draft, segmentId: 'SEG-VIDEO', type: 'image', file: path.join(work, 'missing.png') }, /./);
    await w.refuses('set_background', { draft, segmentId: 'SEG-VIDEO', type: 'image', file: 'relative.png' }, /./);
    await w.refuses('set_background', { draft, segmentId: 'SEG-VIDEO', type: 'image', file: notImage }, /not an image|video/);
    await w.refuses('set_background', { draft, segmentId: 'SEG-VIDEO', type: 'image', file: playlist }, /not an ordinary image or video file/);
    assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
  });

  test('a compound clip is refused', async t => {
    const w = await mk(t, style);
    const c = w.content(); c.materials.drafts = [{ id: 'COMBO', type: 'draft' }]; findSegment(c, 'SEG-IMAGE').material_id = 'COMBO'; w.add(draft, c);
    await w.refuses('set_background', { draft, segmentId: 'SEG-IMAGE', type: 'none' }, /compound clip/);
  });

  test('image: checked, staged, copied into Resources/canvas_image only at save; the result reports the copy', async t => {
    const w = await mk(t, style), disk = w.disk();
    const r = await bg(w, { segmentId: 'SEG-VIDEO', type: 'image', file: media.image });
    assert.equal(r.willCopy.length, 1);
    assert.deepEqual(w.disk(), disk, 'nothing is written before saving');
    const rel = r.willCopy[0].to;
    assert.match(rel, /^Resources\/canvas_image\/[0-9A-F-]{36}\.png$/);
    const saved = await w.call('save', { draft });
    assert.deepEqual(saved.filesCopied, [rel]);
    assert.ok(fs.readFileSync(w.file(rel)).equals(fs.readFileSync(media.image)));
    const c = w.content(), [m] = canvasOf(c, 'SEG-VIDEO');
    assert.deepEqual(m, { ...DEFAULT, id: 'CANVAS-VIDEO', type: 'canvas_image', image: path.join(w.dir(), rel), image_name: 'card.png' });
    assert.equal((await w.call('validate', { draft })).ok, true);
    assert.deepEqual(unreferencedMaterials(c), []);
  });

  test('image then colour: the staged picture is not copied, the canvas has no image path left', async t => {
    const w = await mk(t, style);
    await bg(w, { segmentId: 'SEG-VIDEO', type: 'image', file: media.image });
    await bg(w, { segmentId: 'SEG-VIDEO', type: 'color', color: '#fff' });
    const saved = await w.call('save', { draft });
    assert.equal(saved.filesCopied, undefined);
    assert.equal(fs.existsSync(w.file('Resources/canvas_image')), false);
    assert.equal(canvasOf(w.content(), 'SEG-VIDEO')[0].image, '');
  });

  test('two images in a row: only the last is copied', async t => {
    const w = await mk(t, style);
    await bg(w, { segmentId: 'SEG-VIDEO', type: 'image', file: media.image });
    const r = await bg(w, { segmentId: 'SEG-VIDEO', type: 'image', file: media.image });
    const saved = await w.call('save', { draft });
    assert.deepEqual(saved.filesCopied, [r.willCopy[0].to]);
    assert.equal(fs.readdirSync(w.file('Resources/canvas_image')).length, 1);
  });

  test('undo of an image drops the pending copy and the canvas change', async t => {
    const w = await mk(t, style), disk = w.disk();
    await bg(w, { segmentId: 'SEG-VIDEO', type: 'image', file: media.image });
    assert.equal((await w.call('undo', { draft })).undid, 'set_background');
    assert.deepEqual(w.disk(), disk);
    const saved = await w.call('save', { draft });
    assert.equal(saved.filesCopied, undefined);
    assert.equal(fs.existsSync(w.file('Resources/canvas_image')), false);
  });

  test('undo: one step per change, back to the file; a change that changes nothing leaves no step', async t => {
    const w = await mk(t, style), disk = w.disk();
    await bg(w, { segmentId: 'SEG-VIDEO', type: 'color', color: '#123456' });
    await bg(w, { segmentId: 'SEG-VIDEO', type: 'blur', blur: 1 });
    assert.equal((await bg(w, { segmentId: 'SEG-VIDEO', type: 'blur', blur: 1 })).changed, false);
    assert.equal((await w.call('undo', { draft })).stepsLeft, 1);
    await w.call('undo', { draft });
    assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
  });

  test('a canvas shared with another clip (split) is copied for this clip; the other keeps its own', async t => {
    const w = await mk(t, style);
    await bg(w, { segmentId: 'SEG-VIDEO', type: 'color', color: '#ff0000' });
    const { right } = await w.call('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 1 });
    await bg(w, { segmentId: right, type: 'blur', blur: 0.75 });
    const c = await w.save(), a = canvasOf(c, 'SEG-VIDEO'), b = canvasOf(c, right);
    assert.deepEqual([a.length, b.length, a[0].id === b[0].id, a[0].color, b[0].type, b[0].blur], [1, 1, false, '#FF0000', 'canvas_blur', 0.75]);
    assert.deepEqual(unreferencedMaterials(c), []);
  });

  test('a canvas literally shared by two clips: changing one copies it; the last holder changes it in place', async t => {
    const w = await mk(t, style);
    const c = w.content(); findSegment(c, 'SEG-IMAGE').extra_material_refs = ['SPEED-IMAGE', 'CANVAS-VIDEO']; c.materials.canvases = c.materials.canvases.filter(m => m.id !== 'CANVAS-IMAGE'); w.add(draft, c);
    await bg(w, { segmentId: 'SEG-IMAGE', type: 'color', color: '#0000ff' });
    const s = await w.save();
    assert.deepEqual(canvasOf(s, 'SEG-VIDEO').map(m => [m.id, m.color]), [['CANVAS-VIDEO', '']]);
    assert.equal(canvasOf(s, 'SEG-IMAGE')[0].color, '#0000FF');
    assert.notEqual(canvasOf(s, 'SEG-IMAGE')[0].id, 'CANVAS-VIDEO');
    assert.deepEqual(unreferencedMaterials(s), []);
  });

  test('copy_segments clones the background; changing the clone leaves the original', async t => {
    const w = await mk(t, style);
    await bg(w, { segmentId: 'SEG-VIDEO', type: 'blur', blur: 0.0625 });
    const r = await w.call('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ['SEG-VIDEO'], atSec: 10 });
    const copyId = r.copied[0].to;
    let c = await w.save();
    assert.deepEqual([canvasOf(c, copyId)[0].type, canvasOf(c, copyId)[0].blur], ['canvas_blur', 0.0625]);
    assert.notEqual(canvasOf(c, copyId)[0].id, 'CANVAS-VIDEO');
    await bg(w, { segmentId: copyId, type: 'color', color: '#010203' });
    c = await w.save();
    assert.equal(canvasOf(c, 'SEG-VIDEO')[0].blur, 0.0625);
    assert.equal(canvasOf(c, copyId)[0].color, '#010203');
    assert.deepEqual(unreferencedMaterials(c), []);
  });

  test('a clip with no canvas gets one before the animation extras; none on it changes nothing', async t => {
    const w = await mk(t, style);
    const c = w.content(); findSegment(c, 'SEG-VIDEO').extra_material_refs = ['SPEED-VIDEO', 'ANIM-X']; c.materials.material_animations = [{ id: 'ANIM-X', type: 'sticker_animation', animations: [] }]; c.materials.canvases = c.materials.canvases.filter(m => m.id !== 'CANVAS-VIDEO'); w.add(draft, c);
    assert.equal((await bg(w, { segmentId: 'SEG-VIDEO', type: 'none' })).changed, false);
    const r = await bg(w, { segmentId: 'SEG-VIDEO', type: 'color', color: '#ffffff' });
    const s = await w.save();
    assert.deepEqual(findSegment(s, 'SEG-VIDEO').extra_material_refs, ['SPEED-VIDEO', r.canvasId, 'ANIM-X']);
    assert.deepEqual(unreferencedMaterials(s), []);
  });

  test('several raw canvases on one clip end as one, listed once', async t => {
    const w = await mk(t, style);
    const c = w.content(); c.materials.canvases.push({ ...DEFAULT, id: 'C2', type: 'canvas_blur', blur: 0.75 });
    findSegment(c, 'SEG-VIDEO').extra_material_refs = ['SPEED-VIDEO', 'CANVAS-VIDEO', 'C2', 'CANVAS-VIDEO']; w.add(draft, c);
    await bg(w, { segmentId: 'SEG-VIDEO', type: 'color', color: '#abcdef' });
    const s = await w.save();
    assert.deepEqual(findSegment(s, 'SEG-VIDEO').extra_material_refs, ['SPEED-VIDEO', 'CANVAS-VIDEO']);
    assert.deepEqual(s.materials.canvases.map(m => m.id), ['CANVAS-VIDEO', 'CANVAS-IMAGE']);
    assert.deepEqual(unreferencedMaterials(s), []);
  });

  test('save writes the mirrored copies identically', async t => {
    const w = await mk(t, style, { copies: true });
    await bg(w, { segmentId: 'SEG-VIDEO', type: 'color', color: '#336699' });
    await w.save();   // the harness checks that every copy is in sync
  });
});

test('the tool is listed with its image copy note', async t => {
  const w = await setup(t);
  const tool = (await w.client.listTools()).tools.find(x => x.name === 'capcut_set_background');
  assert.match(tool.description, /COPIED into <project>\/Resources\/canvas_image/);
});
