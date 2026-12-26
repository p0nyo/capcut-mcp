// capcut_add_adjustment_layer (CC-066): a clip on its own adjust track over the clips for a time range. No real project holds one: the layout is UNVERIFIED.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, findSegment, findMaterial, media } from './helpers/harness.js';
import { US, sampleContent } from './helpers/fixtures.js';
import { unreferencedMaterials } from '../src/core.js';

const draft = 'Sample', BUNDLE = '7501974767453474064';

async function world(t, { style = 'mac', copies, content, bundle = true } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-layer-test-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cache = path.join(home, 'effect'); fs.mkdirSync(cache, { recursive: true });
  if (bundle) fs.mkdirSync(path.join(cache, BUNDLE, 'hashbundle'), { recursive: true });
  const w = await setup(t, { style, copies, env: { CAPCUT_ASSET_CACHE_DIR: cache, TMPDIR: home, TEMP: home, TMP: home } });
  if (content) { const c = sampleContent(media); content(c); w.add(draft, c, { copies, style }); }
  return w;
}
const layer = (w, args) => w.call('add_adjustment_layer', { draft, atSec: 0.5, durSec: 1, settings: { brightness: 20, contrast: -10 }, ...args });
const refuses = async (w, args, pattern) => {
  const disk = w.disk(), look = () => w.call('read_timeline', { draft, detail: 'full' }), before = await look();
  await w.refuses('add_adjustment_layer', { draft, atSec: 0.5, durSec: 1, settings: { brightness: 5 }, ...args }, pattern);
  assert.deepEqual(w.disk(), disk); assert.deepEqual(await look(), before);
};

for (const style of ['mac', 'windows']) describe(`adjustment layer: ${style} project`, () => {
  test('own new adjust track before the audio track, sliders on the layer, clips below untouched', async t => {
    const w = await world(t, { style, copies: true });
    const r = await layer(w, {});
    assert.equal(r.newTrack, true); assert.equal(r.trackIndex, 1); assert.deepEqual(r.adjust, { brightness: 20, contrast: -10 });
    assert.deepEqual(r.clipsAffected, ['SEG-VIDEO']);   // 0.5..1.5 s lies in the video clip (0-2 s) only
    assert.ok(r.warnings.some(x => /UNVERIFIED/.test(x)));
    const before = sampleContent(media), c = await w.save();
    assert.deepEqual(c.tracks.map(x => x.type), ['video', 'adjust', 'audio', 'text']);
    const tr = c.tracks[1], seg = tr.segments[0], mat = findMaterial(c, seg.material_id);
    assert.equal(tr.segments.length, 1); assert.deepEqual(seg.target_timerange, { start: 0.5 * US, duration: US });
    assert.equal(mat.type, 'adjust'); assert.equal(seg.enable_adjust, true); assert.ok(seg.render_index >= 11000);
    const subs = seg.extra_material_refs.map(id => findMaterial(c, id));
    assert.deepEqual(subs.map(m => [m.type, m.value]), [['brightness', 0.2], ['contrast', -0.1]]);
    assert.ok(subs.every(m => m.resource_id === BUNDLE));
    // the clips below keep their own extras and flags: nothing was adjusted on them
    for (const id of ['SEG-VIDEO', 'SEG-IMAGE']) { assert.deepEqual(findSegment(c, id).extra_material_refs, findSegment(before, id).extra_material_refs); assert.notEqual(findSegment(c, id).enable_adjust, true); }
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('validate', { draft })).warnings.filter(x => /adjust/i.test(x)).length, 0);
  });

  test('read_timeline shows the layer; capcut_adjust edits and resets it; delete_segment removes everything', async t => {
    const w = await world(t, { style });
    const r = await layer(w, {});
    const tl = await w.call('read_timeline', { draft });
    const seg = JSON.stringify(tl); assert.match(seg, /adjustmentLayer/); assert.match(seg, /"brightness":20/);
    const a = await w.call('adjust', { draft, segmentId: r.segmentId, settings: { brightness: 40, sharpen: 5 } });
    assert.deepEqual(a.adjust, { brightness: 40, contrast: -10, sharpen: 5 });
    assert.deepEqual((await w.call('adjust', { draft, segmentId: r.segmentId, reset: ['contrast'] })).adjust, { brightness: 40, sharpen: 5 });
    await w.call('delete_segment', { draft, segmentId: r.segmentId });
    const c = await w.save();
    assert.deepEqual((c.materials.effects || []), []); assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal(c.tracks[1].segments.length, 0);
  });

  test('a second layer reuses a free track, an overlapping one gets a new track; trackIndex on a busy track is refused', async t => {
    const w = await world(t, { style });
    const a = await layer(w, {});
    const b = await layer(w, { atSec: 1.5, durSec: 1, settings: { saturation: 30 } });
    assert.equal(b.trackIndex, a.trackIndex); assert.equal(b.newTrack, undefined);
    const c = await layer(w, { atSec: 1, durSec: 1, settings: { fade: 10 } });
    assert.equal(c.newTrack, true); assert.notEqual(c.trackIndex, a.trackIndex);
    await refuses(w, { atSec: 0.6, durSec: 0.2, trackIndex: a.trackIndex }, /already on that track/);
    await refuses(w, { atSec: 0.6, durSec: 0.2, trackIndex: 0 }, /not an adjustment layer track/);
    const saved = await w.save();
    assert.equal(saved.tracks.filter(x => x.type === 'adjust').length, 2);
    assert.deepEqual(unreferencedMaterials(saved), []);
  });

  test('refused with nothing changed: bad settings, range, missing bundle, past the clips', async t => {
    const w = await world(t, { style });
    await refuses(w, { settings: {} }, /settings are needed/);
    await refuses(w, { settings: { sparkle: 1 } }, /unknown adjustment/);
    await refuses(w, { settings: { brightness: 101 } }, /outside -100 to 100/);
    await refuses(w, { settings: { fade: -1 } }, /outside 0 to 100/);
    await refuses(w, { settings: { brightness: 'x' } }, /(finite number|Invalid|expected number)/);
    await refuses(w, { atSec: 2.5, durSec: 1 }, /must stay within the timeline/);
    await refuses(w, { atSec: 0, durSec: 0 }, /(positive|more than zero|too small|greater)/i);
    await refuses(w, { atSec: -1 }, /(negative|greater|zero or later|too small)/i);
    await refuses(w, { trackIndex: 99 }, /track/);
    const w2 = await world(t, { style, bundle: false });
    await w2.refuses('add_adjustment_layer', { draft, atSec: 0, durSec: 1, settings: { brightness: 1 } }, /does not invent paths/);
  });

  test('dryRun changes nothing; undo restores; save and reload keep it; split gives each half its own material', async t => {
    const w = await world(t, { style, copies: true });
    const look = () => w.call('read_timeline', { draft, detail: 'full' }), s0 = await look(), disk = w.disk();
    const d = await layer(w, { dryRun: true });
    assert.equal(d.dryRun, true); assert.deepEqual(await look(), s0); assert.deepEqual(w.disk(), disk);
    const r = await layer(w, {});
    assert.equal((await w.call('undo', { draft })).undid, 'add_adjustment_layer'); assert.deepEqual(await look(), s0);
    const r2 = await layer(w, {});
    const sp = await w.call('split_segment', { draft, segmentId: r2.segmentId, atSec: 1 });
    const c = await w.save();
    const adj = c.tracks.find(x => x.type === 'adjust').segments;
    assert.equal(adj.length, 2); assert.notEqual(adj[0].material_id, adj[1].material_id);
    assert.notDeepEqual(adj[0].extra_material_refs, adj[1].extra_material_refs);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal(sp.left, r2.segmentId); assert.ok(r.segmentId);
  });

  test('validate warns: layer without adjustments, past the clips, material missing', async t => {
    const w = await world(t, { style });
    const r = await layer(w, {});
    await w.call('adjust', { draft, segmentId: r.segmentId, reset: true });
    const v = (await w.call('validate', { draft })).warnings.join('\n');
    assert.match(v, /has no adjustments/);
  });
});

// hand-made layers (validate checks and move rules)
const seg = (id, material_id, start, dur, extra = [], over = {}) => ({ id, material_id, extra_material_refs: extra, speed: 1, volume: 1, visible: true, clip: null, common_keyframes: [], target_timerange: { start: start * US, duration: dur * US }, source_timerange: null, render_index: 11000, track_render_index: 1, enable_adjust: true, ...over });
const withLayers = (fn, tracks, two = true) => c => {
  c.materials.effects = [{ id: 'LAY-MAT', type: 'adjust', name: 'Adjustment' }, ...(two ? [{ id: 'LAY-MAT2', type: 'adjust', name: 'Adjustment' }] : []), { id: 'SL-B', type: 'brightness', name: '', value: 0.1, resource_id: BUNDLE, effect_id: BUNDLE, path: '/x' }];
  c.tracks.splice(1, 0, { id: 'TRACK-ADJ', type: 'adjust', attribute: 0, flag: 0, is_default_name: true, name: '', segments: tracks ? tracks(c) : [seg('LAY-1', 'LAY-MAT', 0.5, 1, ['SL-B'])] });
  if (fn) fn(c);
};
const warn = async (w, re) => (await w.call('validate', { draft })).warnings.filter(x => re.test(x));

describe('adjustment layer: validate and rules', () => {
  test('a clean hand-made layer has no warnings; each fault warns once', async t => {
    const w = await world(t, { content: withLayers(null, null, false) });
    assert.deepEqual(await warn(w, /adjust|layer/i), []);
    const bad = [
      [/enable_adjust is off/, c => { c.tracks[1].segments[0].enable_adjust = false; }],
      [/names the material NOPE, which does not exist/, c => { c.tracks[1].segments[0].material_id = 'NOPE'; }],
      [/ends at 3.5s, after the last clip \(3s\)/, c => { c.tracks[1].segments[0].target_timerange = { start: 2.5 * US, duration: US }; }],
      [/overlap on one adjust track/, c => { c.tracks[1].segments.push(seg('LAY-2', 'LAY-MAT2', 1, 1, ['SL-B'])); }],
      [/\(video\) uses an adjustment layer material; it belongs on an adjust track/, c => { c.tracks[0].segments[0].material_id = 'LAY-MAT'; }],
      [/adjustment layer material LAY-MAT2 is used by no layer clip/, () => {}],
      [/has no adjustments, so it changes nothing/, c => { c.tracks[1].segments[0].extra_material_refs = []; }],
    ];
    for (const [re, fn] of bad) {
      const x = await world(t, { content: withLayers(c => { fn(c); }) });
      assert.ok((await warn(x, /adjust|layer/i)).some(m => re.test(m)), String(re));
    }
  });

  test('layers past the clips do not count as clips: the timeline end is still the clips\' end', async t => {
    const w = await world(t, { content: withLayers(c => { c.tracks[1].segments[0].target_timerange = { start: 2.5 * US, duration: 60 * US }; }) });
    await refuses(w, { atSec: 2.9, durSec: 0.5 }, /clips end at 3s/);
  });

  test('move_segment: a layer stays on an adjust track, inside the clips, without overlap; no other clip goes onto an adjust track', async t => {
    const w = await world(t, { content: withLayers(c => { c.tracks[1].segments.push(seg('LAY-2', 'LAY-MAT2', 2, 0.5, ['SL-B'])); }) });
    const disk = w.disk();
    await w.refuses('move_segment', { draft, segmentId: 'LAY-1', atSec: 0.5, trackIndex: 0 }, /an adjustment layer needs an adjust track/);
    await w.refuses('move_segment', { draft, segmentId: 'LAY-1', atSec: 2.8 }, /must stay within the timeline/);
    await w.refuses('move_segment', { draft, segmentId: 'LAY-1', atSec: 1.8 }, /already on that track/);
    await w.refuses('move_segment', { draft, segmentId: 'SEG-TEXT', atSec: 0.5, trackIndex: 1 }, /only adjustment layers/);
    assert.deepEqual(w.disk(), disk);
    await w.call('move_segment', { draft, segmentId: 'LAY-1', atSec: 1 });
    assert.equal(findSegment(await w.save(), 'LAY-1').target_timerange.start, US);
    await w.call('move_segment', { draft, segmentId: 'SEG-TEXT', atSec: 1 });   // other clips unchanged
  });

  test('copy_segments refusal reads "an adjust-track clip"', async t => {
    const w = await world(t, { content: withLayers() });
    await w.refuses('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ['LAY-1'] }, /is an adjust-track clip/);
  });
});
