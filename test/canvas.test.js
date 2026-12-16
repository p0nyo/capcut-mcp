// capcut_set_canvas (CC-030). Synthetic projects; what real projects show is written up above setCanvas in core.js.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setup, media, segmentsOf } from './helpers/harness.js';
import { MAIN_ID, OTHER_ID, THIRD_ID, addThirdTimeline, richContent, sampleContent } from './helpers/fixtures.js';
import { CANVAS_PRESETS } from '../src/core.js';

const draft = 'Sample';
const times = c => JSON.stringify(segmentsOf(c).map(s => [s.id, s.target_timerange, s.source_timerange, s.clip, s.common_keyframes]));
const canvas = c => ({ ...c.canvas_config, fps: c.fps });
const tlFile = id => `Timelines/${id}/draft_info.json`;
// everything but the canvas and fps
const rest = c => { const o = JSON.parse(JSON.stringify(c)); delete o.fps; o.canvas_config = { background: o.canvas_config.background }; return JSON.stringify(o); };

for (const style of ['mac', 'windows']) describe(`set_canvas: ${style} project`, () => {
  const make = async t => { const w = await setup(t, { style }); const c = richContent(media); c.canvas_config.background = null; w.add(draft, c); return w; };

  test('a preset ratio sets its standard size, nothing else changes, one undo restores it', async t => {
    const w = await make(t), before = w.content(), disk = w.disk();
    const r = await w.call('set_canvas', { draft, ratio: '16:9' });
    assert.deepEqual([r.ratio, r.width, r.height, r.fps], ['16:9', 1920, 1080, 30]);
    assert.deepEqual(r.was, { ratio: '9:16', width: 1080, height: 1920, fps: 30 });
    assert.deepEqual(r.changed, ['ratio', 'width', 'height']);
    assert.match(r.warnings.join(' '), /not repositioned/);
    assert.deepEqual(w.disk(), disk, 'nothing is written before saving');
    assert.equal((await w.call('read_timeline', { draft })).canvas.ratio, '16:9');
    const u = await w.call('undo', { draft });
    assert.equal(u.undone, true); assert.equal(u.unsavedEdits, false); assert.equal(u.undid, 'set_canvas');
    await w.call('save', { draft });
    assert.deepEqual(w.content(), before);
  });

  test('saving writes every copy; clip times and positions are byte-equal; meta and the rest are unchanged', async t => {
    const w = await make(t), before = w.content();
    await w.call('set_canvas', { draft, ratio: '1:1', fps: 60 });
    const saved = await w.save();
    assert.deepEqual(canvas(saved), { ratio: '1:1', width: 1080, height: 1080, fps: 60, background: before.canvas_config.background });
    assert.equal(times(saved), times(before));
    assert.equal(rest(saved), rest(before));
    assert.equal(saved.duration, before.duration);
  });

  test('every ratio and fps, on its own, keeps times and counts and undoes exactly', async t => {
    const w = await make(t), before = w.content();
    for (const ratio of Object.keys(CANVAS_PRESETS)) for (const fps of [24, 25, 30, 50, 60]) {
      await w.call('set_canvas', { draft, ratio, fps });
      const live = await w.call('read_timeline', { draft, detail: 'full' });
      assert.equal(live.canvas.ratio, ratio); assert.equal(live.fps, fps);
      await w.call('undo', { draft });   // no step when nothing changed would leave nothing to undo; both cases end in the original
      await w.call('discard', { draft });
    }
    await w.call('set_canvas', { draft, ratio: '4:3', fps: 25 });
    const saved = await w.save();
    assert.equal(times(saved), times(before));
    assert.equal(segmentsOf(saved).length, segmentsOf(before).length);
  });

  test('ratio original keeps the current size; width and height alone pick a matching preset or original', async t => {
    const w = await make(t);
    let r = await w.call('set_canvas', { draft, ratio: 'original' });
    assert.deepEqual([r.ratio, r.width, r.height], ['original', 1080, 1920]);
    r = await w.call('set_canvas', { draft, width: 1920, height: 1080 });
    assert.deepEqual([r.ratio, r.width, r.height], ['16:9', 1920, 1080]);
    r = await w.call('set_canvas', { draft, width: 1000, height: 600 });
    assert.deepEqual([r.ratio, r.width, r.height], ['original', 1000, 600]);
    r = await w.call('set_canvas', { draft, ratio: '16:9', width: 1280, height: 720 });
    assert.deepEqual([r.ratio, r.width, r.height], ['16:9', 1280, 720]);
    assert.equal((await w.call('undo', { draft })).stepsLeft, 3);
  });

  test('a size must match the ratio within 1% (relative); fps-only has no reposition warning; 24, 25 and 50 are flagged unconfirmed', async t => {
    const w = await make(t);
    assert.equal((await w.call('set_canvas', { draft, ratio: '9:16', width: 1082, height: 1920 })).width, 1082);   // 0.2% off: accepted
    await w.refuses('set_canvas', { draft, ratio: '9:16', width: 1100, height: 1920 }, /within 1%/);              // 1.9% off
    await w.refuses('set_canvas', { draft, ratio: '9:16', width: 1058, height: 1920 }, /within 1%/);              // 2.1% off the other way
    for (const fps of [24, 25, 50]) {
      const r = await w.call('set_canvas', { draft, fps });
      assert.match(r.warnings.join(' '), /not been confirmed/); assert.doesNotMatch(r.warnings.join(' '), /not repositioned/);
    }
    const r = await w.call('set_canvas', { draft, fps: 60 });
    assert.equal(r.warnings.length, 1); assert.doesNotMatch(r.warnings.join(' '), /not repositioned|not been confirmed/);
    for (const ratio of ['2:1', '2.35:1', '1.85:1']) assert.deepEqual((await w.call('set_canvas', { draft, ratio })).height, 1080);
  });

  test('dryRun reports old and new values and the warning, opens no session and changes nothing', async t => {
    const w = await make(t), disk = w.disk();
    const r = await w.call('set_canvas', { draft, ratio: '16:9', fps: 60, dryRun: true });
    assert.equal(r.dryRun, true); assert.deepEqual([r.width, r.height, r.fps], [1920, 1080, 60]);
    assert.deepEqual(r.was, { ratio: '9:16', width: 1080, height: 1920, fps: 30 });
    assert.match(r.warnings.join(' '), /not repositioned/);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    assert.equal((await w.call('undo', { draft })).undone, false);
    assert.deepEqual(w.disk(), disk);
  });

  test('dryRun during a session with unsaved edits does not alter the session', async t => {
    const w = await make(t);
    await w.call('move_segment', { draft, segmentId: 'SEG-TEXT', atSec: 1 });
    await w.call('set_canvas', { draft, ratio: '16:9', dryRun: true });
    assert.equal((await w.call('read_timeline', { draft })).canvas.ratio, '9:16');
    assert.equal((await w.call('undo', { draft })).undid, 'move_segment');
  });

  test('setting what is already set changes nothing and leaves no undo step', async t => {
    const w = await make(t);
    const r = await w.call('set_canvas', { draft, ratio: '9:16', width: 1080, height: 1920, fps: 30 });
    assert.deepEqual(r.changed, []);
    assert.equal((await w.call('undo', { draft })).undone, false);
  });

  test('bad input is refused with a clear message and changes nothing', async t => {
    const w = await make(t), disk = w.disk();
    for (const [a, re] of [
      [{}, /nothing to set/], [{ ratio: '5:7' }, /expected one of/], [{ width: 1920 }, /together/], [{ height: 1080 }, /together/],
      [{ width: 1921, height: 1080 }, /even whole number/], [{ width: 0, height: 0 }, /even whole number/], [{ width: -2, height: 100 }, /even whole number/],
      [{ width: 64000, height: 1080 }, /even whole number/], [{ width: 10, height: 1080 }, /even whole number/], [{ width: 1920.5, height: 1080 }, /int|even whole/],
      [{ ratio: '1:1', width: 1920, height: 1080 }, /is not 1:1/], [{ fps: 29.97 }, /fps must be one of/], [{ fps: 0 }, /fps must be one of/], [{ fps: 120 }, /fps must be one of/],
      [{ ratio: '16:9', fps: 33 }, /fps must be one of/],
    ]) await w.refuses('set_canvas', { draft, ...a }, re);
    await w.refuses('set_canvas', { draft: 'Nope', ratio: '1:1' }, /draft not found/);
    assert.equal((await w.call('undo', { draft })).undone, false);
    assert.deepEqual(w.disk(), disk);
  });

  test('a timeline without a usable canvas_config or fps is refused', async t => {
    const w = await setup(t, { style }), c = sampleContent(media); delete c.canvas_config; w.add('NoCanvas', c);
    await w.refuses('set_canvas', { draft: 'NoCanvas', ratio: '1:1' }, /no usable canvas_config/);
    const c2 = sampleContent(media); delete c2.fps; w.add('NoFps', c2);
    await w.refuses('set_canvas', { draft: 'NoFps', fps: 60 }, /no usable fps/);
    assert.equal((await w.call('set_canvas', { draft: 'NoFps', ratio: '1:1' })).ratio, '1:1');   // size alone does not need fps
  });

  test('a compound clip keeps its own canvas and the answer says so', async t => {
    const w = await setup(t, { style }), c = sampleContent(media);
    c.materials.drafts = [{ id: 'COMP-1', draft: { fps: 30, canvas_config: { ratio: '9:16', width: 1080, height: 1920 } } }]; w.add(draft, c);
    const r = await w.call('set_canvas', { draft, ratio: '16:9' });
    assert.match(r.warnings.join(' '), /compound/);
    assert.deepEqual((await w.save()).materials.drafts[0].draft.canvas_config, { ratio: '9:16', width: 1080, height: 1920 });
  });

  test('unverified presets and rates carry a warning; the ones seen in real projects do not', async t => {
    const w = await make(t);
    assert.match((await w.call('set_canvas', { draft, ratio: '2.35:1' })).warnings.join(' '), /not been confirmed/);
    assert.doesNotMatch((await w.call('set_canvas', { draft, ratio: 'original', fps: 60 })).warnings.join(' '), /not been confirmed/);
    assert.match((await w.call('set_canvas', { draft, fps: 24 })).warnings.join(' '), /between frames/);
  });
});

describe('set_canvas: several timelines', () => {
  for (const style of ['mac']) {
    const three = async t => { const w = await setup(t, { style }); addThirdTimeline(w.dir(), media, style); return w; };
    const read = (w, id) => JSON.parse(fs.readFileSync(w.file(tlFile(id)), 'utf8'));

    test('each timeline is set on its own: the main one with its copies, the others only themselves', async t => {
      const w = await three(t);
      const disk = w.disk(), o0 = read(w, OTHER_ID), th0 = read(w, THIRD_ID);
      await w.call('set_canvas', { draft, timeline: 'Timeline 02', ratio: '4:3', fps: 50 });
      assert.equal(w.mainFile && JSON.stringify(w.content()), JSON.stringify(JSON.parse(disk[`Sample/${style === 'mac' ? 'draft_info.json' : 'draft_content.json'}`])), 'the main timeline is untouched while editing another');
      await w.call('save', { draft, timeline: 'Timeline 02' });
      const o1 = read(w, OTHER_ID);
      assert.deepEqual(canvas(o1), { ...canvas(o0), ratio: '4:3', width: 1440, height: 1080, fps: 50 });
      assert.equal(times(o1), times(o0));
      assert.equal(rest(o1), rest(o0));
      assert.deepEqual(read(w, THIRD_ID), th0);
      assert.equal(w.content().canvas_config.ratio, '9:16');
      assert.equal(JSON.stringify(read(w, MAIN_ID)), JSON.stringify(w.content()));
      // now the main one: all four copies agree, the other timelines stay
      await w.call('set_canvas', { draft, ratio: '16:9' });
      const saved = await w.save();
      assert.equal(saved.canvas_config.width, 1920);
      assert.deepEqual(read(w, OTHER_ID), o1);
      assert.deepEqual(read(w, THIRD_ID), th0);
    });
  }
});
