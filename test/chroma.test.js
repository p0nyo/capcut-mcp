// capcut_set_chroma_key and capcut_suggest_chroma_color (CC-045). No real project holds a chroma key, so these tests pin the layout this tool
// builds from the installed app's schema (see src/chroma.js); the colour finder is tested on ffmpeg-made clips.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup, findSegment, media } from './helpers/harness.js';
import { sampleContent } from './helpers/fixtures.js';
import { unreferencedMaterials } from '../src/core.js';
import { parseHexColor, toStored, fromStored, dominantColor, frameArgs } from '../src/chroma.js';

const draft = 'Sample';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'chroma-test-'));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));
const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a]);

function withTop(c) {
  const top = JSON.parse(JSON.stringify(findSegment(c, 'SEG-IMAGE')));
  top.id = 'SEG-TOP'; top.extra_material_refs = ['SPEED-IMAGE']; top.target_timerange = { start: 0, duration: 2e6 };
  c.tracks.splice(1, 0, { id: 'TRACK-TOP', type: 'video', attribute: 0, flag: 0, is_default_name: true, name: '', segments: [top] });
  return c;
}
const keysOf = (c, id) => { const s = findSegment(c, id); return (c.materials.chromas || []).filter(m => s.extra_material_refs.includes(m.id)); };
const chroma = (w, args) => w.call('set_chroma_key', { draft, ...args });
const mk = async (t, style = 'mac', opts = {}) => { const w = await setup(t, { style, env, ...opts }); w.add(draft, withTop(sampleContent(media)), opts.copies ? { copies: true } : undefined); return w; };
const GREEN = '#00FF00FF';
const CHROMA_DIR = path.join(work, 'Resources', 'Chroma2'); fs.mkdirSync(CHROMA_DIR, { recursive: true });
const env = { CAPCUT_CHROMA_DIR: CHROMA_DIR };

describe('helpers', () => {
  test('colour formats', () => {
    assert.equal(parseHexColor('#00ff00'), '#00FF00FF'); assert.equal(parseHexColor('0a0'), '#00AA00FF'); assert.equal(parseHexColor(' #AbC '), '#AABBCCFF'); assert.equal(parseHexColor('#00ff00ff'), '#00FF00FF');
    assert.throws(() => parseHexColor('#00ff0080'), /opaque/);
    for (const bad of ['green', '#00ff', '#00ff000', '#gg0000', '', null, 12, [0, 1, 0]]) assert.throws(() => parseHexColor(bad), /color must be/);
  });
  test('0..100 (panel) to 0..1 (stored) and back, tidy floats', () => {
    assert.deepEqual([0, 50, 33.3, 100].map(toStored), [0, 0.5, 0.333, 1]);
    assert.deepEqual([0, 0.5, 0.333, 1].map(fromStored), [0, 50, 33.3, 100]);
  });
  test('dominant colour: a grey frame is not saturated; the winner is the biggest hue bin, ties go to the lower hue', () => {
    const px = (r, g, b, n) => Buffer.from(Array(n).fill([r, g, b]).flat());
    assert.deepEqual(dominantColor(px(128, 128, 128, 10)), { color: '#808080', share: 1, saturated: false });
    const f = dominantColor(Buffer.concat([px(0, 200, 0, 6), px(200, 0, 0, 4)]));
    assert.deepEqual([f.color, f.share, f.saturated], ['#00C800', 0.6, true]);
    assert.equal(dominantColor(Buffer.concat([px(0, 200, 0, 5), px(200, 0, 0, 5)])).color, '#C80000');
  });
  test('thresholds: saturation 0.3 counts (0.2 does not), dark pixels do not, hue bins are 30 degrees wide', () => {
    const px = (r, g, b, n) => Buffer.from(Array(n).fill([r, g, b]).flat());
    // pale red (saturation 0.2) is the majority but not "saturated": the green minority wins
    assert.equal(dominantColor(Buffer.concat([px(200, 160, 160, 6), px(0, 200, 0, 2)])).color, '#00C800');
    // exactly 0.3 counts
    assert.equal(dominantColor(Buffer.concat([px(200, 140, 140, 6), px(0, 200, 0, 2)])).color, '#C88C8C');
    // very dark red (brightness 0.16) does not count
    assert.equal(dominantColor(Buffer.concat([px(40, 0, 0, 6), px(0, 200, 0, 2)])).color, '#00C800');
    // brightness exactly 0.2 (51/255) counts
    assert.equal(dominantColor(Buffer.concat([px(51, 0, 0, 6), px(0, 200, 0, 2)])).color, '#330000');
    // hue 20 and 40 degrees fall in different bins: the 4 greens beat each 3 of them, and the winner's mean is its own pixels only
    const f = dominantColor(Buffer.concat([px(255, 85, 0, 3), px(255, 170, 0, 3), px(0, 255, 0, 4)]));
    assert.deepEqual([f.color, f.share], ['#00FF00', 0.4]);
    assert.equal(dominantColor(Buffer.concat([px(255, 85, 0, 4), px(255, 170, 0, 3), px(0, 255, 0, 4)])).color, '#FF5500');
    // hues 5 and 25 degrees share one bin: together (6) they beat the 4 greens
    assert.equal(dominantColor(Buffer.concat([px(255, 21, 0, 3), px(255, 106, 0, 3), px(0, 255, 0, 4)])).share, 0.6);
  });
  test('ffmpeg is called with the safety options and a raw 64-wide frame', () => {
    const a = frameArgs('file:/x/in.mp4', 2e6), i = a.indexOf('-i');
    assert.deepEqual(a.slice(a.indexOf('-protocol_whitelist'), a.indexOf('-protocol_whitelist') + 4), ['-protocol_whitelist', 'file', '-format_whitelist', a[a.indexOf('-format_whitelist') + 1]]);
    assert.ok(a.indexOf('-format_whitelist') < i && a.indexOf('-ss') < i);
    assert.ok(a.includes('scale=64:64') && a.includes('rawvideo') && a.includes('rgb24') && a.includes('-frames:v'));
  });
});

for (const style of ['mac', 'windows']) describe(`set_chroma_key: ${style} project`, () => {
  test('a new key: one chromas material before the canvas, defaults, saved, validated, read back', async t => {
    const w = await mk(t, style);
    const r = await chroma(w, { segmentId: 'SEG-IMAGE', color: '#00ff00' });
    assert.equal(r.changed, true);
    assert.deepEqual(r.chroma, { color: GREEN, strength: 50, shadow: 0 });
    assert.match(r.warnings[0], /UNVERIFIED/);
    assert.equal((await chroma(w, { segmentId: 'SEG-IMAGE', color: '#00ff00ff' })).changed, false);   // the app's own form is accepted
    await w.refuses('set_chroma_key', { draft, segmentId: 'SEG-IMAGE', color: '#00ff0080' }, /opaque/);
    const seen = await w.call('read_segment', { draft, segmentId: 'SEG-IMAGE' });
    assert.ok(seen.segment.extras.some(e => e.id === r.chromaId && e.kind === 'chroma_key' && e.name === 'Chroma key'));
    const c = await w.save(), ks = keysOf(c, 'SEG-IMAGE'), [m] = ks;
    assert.equal(ks.length, 1); assert.equal(c.materials.chromas.length, 1);
    assert.deepEqual({ ...m, id: undefined }, { id: undefined, type: 'chroma', name: 'Chroma key', color: GREEN, intensity_value: 0.5, shadow_value: 0, edge_smooth_value: 0, spill_value: 0, should_transfer_color: false, version: 'v2', path: CHROMA_DIR, resource_id: '', effect_id: '' });
    assert.deepEqual(findSegment(c, 'SEG-IMAGE').extra_material_refs, ['SPEED-IMAGE', m.id, 'CANVAS-IMAGE']);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('strength and shadow are stored as 0..1; the video clip on the main track works too', async t => {
    const w = await mk(t, style);
    await chroma(w, { segmentId: 'SEG-VIDEO', color: '#0f0', strength: 80, shadow: 25.5 });
    const [m] = keysOf(await w.save(), 'SEG-VIDEO');
    assert.deepEqual([m.color, m.intensity_value, m.shadow_value], [GREEN, 0.8, 0.255]);
    assert.match((await chroma(w, { segmentId: 'SEG-VIDEO', shadow: 26 })).warnings.join(' '), /main track/);
    assert.ok((await chroma(w, { segmentId: 'SEG-TOP', color: GREEN })).warnings.every(x => !/main track/.test(x)));
  });

  test('changing keeps the place and id; omitted settings are kept; the clip itself is untouched', async t => {
    const w = await mk(t, style), before = JSON.parse(JSON.stringify(findSegment(await w.save(), 'SEG-IMAGE')));
    const first = await chroma(w, { segmentId: 'SEG-IMAGE', color: GREEN, strength: 70, shadow: 10 });
    const r = await chroma(w, { segmentId: 'SEG-IMAGE', strength: 90 });
    assert.deepEqual([r.changed, r.replaced, r.chromaId], [true, true, first.chromaId]);
    assert.deepEqual(r.was, { color: GREEN, strength: 70, shadow: 10 });
    assert.deepEqual(r.chroma, { color: GREEN, strength: 90, shadow: 10 });
    const r2 = await chroma(w, { segmentId: 'SEG-IMAGE', color: '#0000ff' });
    assert.deepEqual(r2.chroma, { color: '#0000FFFF', strength: 90, shadow: 10 });
    const c = await w.save(), ks = keysOf(c, 'SEG-IMAGE');
    assert.equal(ks.length, 1); assert.equal(c.materials.chromas.length, 1);
    assert.deepEqual([ks[0].color, ks[0].intensity_value, ks[0].shadow_value], ['#0000FFFF', 0.9, 0.1]);
    assert.deepEqual(findSegment(c, 'SEG-IMAGE').extra_material_refs, ['SPEED-IMAGE', ks[0].id, 'CANVAS-IMAGE']);
    const after = findSegment(c, 'SEG-IMAGE');
    assert.deepEqual({ ...after, extra_material_refs: 0 }, { ...before, extra_material_refs: 0 });
    assert.equal((await chroma(w, { segmentId: 'SEG-IMAGE', color: '#0000ff', strength: 90 })).changed, false);
    assert.equal((await chroma(w, { segmentId: 'SEG-IMAGE', shadow: 10 })).changed, false);
  });

  test('a key can be changed without a colour, but a new one needs a colour; strength 0 warns', async t => {
    const w = await mk(t, style);
    await w.refuses('set_chroma_key', { draft, segmentId: 'SEG-IMAGE', strength: 10 }, /needs color/);
    const r = await chroma(w, { segmentId: 'SEG-IMAGE', color: GREEN, strength: 0 });
    assert.match(r.warnings.join(' '), /strength 0 removes nothing/);
  });

  test('color null and remove true both remove the material and the reference (no orphans); removing nothing changes nothing', async t => {
    const w = await mk(t, style), before = (await w.save()).materials;
    for (const how of [{ color: null }, { remove: true }]) {
      await chroma(w, { segmentId: 'SEG-IMAGE', color: GREEN });
      const r = await chroma(w, { segmentId: 'SEG-IMAGE', ...how });
      assert.deepEqual([r.changed, r.chroma, r.removed], [true, null, ['Chroma key']]);
      const c = await w.save();
      assert.deepEqual({ chromas: [], ...before }, c.materials);
      assert.deepEqual(findSegment(c, 'SEG-IMAGE').extra_material_refs, ['SPEED-IMAGE', 'CANVAS-IMAGE']);
      assert.deepEqual(unreferencedMaterials(c), []);
      assert.equal((await chroma(w, { segmentId: 'SEG-IMAGE', ...how })).changed, false);
    }
    await w.refuses('set_chroma_key', { draft, segmentId: 'SEG-IMAGE', remove: true, strength: 20 }, /only go with a key/);
    await w.refuses('set_chroma_key', { draft, segmentId: 'SEG-IMAGE', remove: true, color: GREEN }, /only go with a key/);
    await w.refuses('set_chroma_key', { draft, segmentId: 'SEG-IMAGE', color: null, shadow: 20 }, /only go with a key/);
  });

  test('refusals change nothing: text, audio, sticker-less unknown clip, compound, bad colour, every range edge', async t => {
    const w = await mk(t, style), disk = w.disk();
    await w.refuses('set_chroma_key', { draft, segmentId: 'SEG-TEXT', color: GREEN }, /text clip; only video and image/);
    await w.refuses('set_chroma_key', { draft, segmentId: 'SEG-AUDIO', color: GREEN }, /audio clip; only video and image/);
    await w.refuses('set_chroma_key', { draft, segmentId: 'NOPE', color: GREEN }, /segment not found/);
    for (const bad of ['green', '#12', '#00ff008', 'rgb(0,255,0)'])
      await w.refuses('set_chroma_key', { draft, segmentId: 'SEG-IMAGE', color: bad }, /color must be/);
    for (const [k, bad] of [['strength', 100.01], ['strength', -1], ['shadow', 101], ['shadow', -0.01]])
      await w.refuses('set_chroma_key', { draft, segmentId: 'SEG-IMAGE', color: GREEN, [k]: bad }, new RegExp(`${k} must be a number from 0 to 100`));
    await w.refuses('set_chroma_key', { draft, segmentId: 'SEG-IMAGE', color: GREEN, strength: 'high' }, /strength|invalid/i);
    assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    await chroma(w, { segmentId: 'SEG-IMAGE', color: GREEN, strength: 0, shadow: 100 });
    await chroma(w, { segmentId: 'SEG-IMAGE', strength: 100, shadow: 0 });
  });

  test('compound and sticker clips are refused', async t => {
    const w = await mk(t, style);
    const c = w.content(); c.materials.drafts = [{ id: 'COMBO', type: 'draft' }]; findSegment(c, 'SEG-TOP').material_id = 'COMBO';
    c.tracks.push({ id: 'TRACK-STICKER', type: 'sticker', attribute: 0, flag: 0, segments: [{ ...JSON.parse(JSON.stringify(findSegment(c, 'SEG-TEXT'))), id: 'SEG-STK' }] });
    w.add(draft, c);
    await w.refuses('set_chroma_key', { draft, segmentId: 'SEG-TOP', color: GREEN }, /compound clip/);
    await w.refuses('set_chroma_key', { draft, segmentId: 'SEG-STK', color: GREEN }, /sticker clip; only video and image/);
  });

  test('undo: one step per change, named set_chroma_key, back to the file', async t => {
    const w = await mk(t, style), disk = w.disk();
    await chroma(w, { segmentId: 'SEG-IMAGE', color: GREEN });
    await chroma(w, { segmentId: 'SEG-IMAGE', strength: 10 });
    assert.equal((await chroma(w, { segmentId: 'SEG-IMAGE', strength: 10 })).changed, false);   // no step
    const u = await w.call('undo', { draft });
    assert.deepEqual([u.undid, u.stepsLeft], ['set_chroma_key', 1]);
    await w.call('undo', { draft });
    assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
  });

  test('a key shared with another clip is copied for this one; the other keeps its own; the last holder deletes it', async t => {
    const w = await mk(t, style);
    const c = w.content();
    c.materials.chromas = [{ id: 'SHARED', type: 'chroma', name: 'Chroma key', color: '#00FF00FF', intensity_value: 0.9, shadow_value: 0.2 }];
    findSegment(c, 'SEG-IMAGE').extra_material_refs.push('SHARED'); findSegment(c, 'SEG-TOP').extra_material_refs.push('SHARED');
    w.add(draft, c);
    await chroma(w, { segmentId: 'SEG-IMAGE', color: '#0000ff' });
    const s = await w.save();
    assert.deepEqual(keysOf(s, 'SEG-TOP').map(m => [m.id, m.color, m.intensity_value]), [['SHARED', '#00FF00FF', 0.9]]);
    assert.deepEqual([keysOf(s, 'SEG-IMAGE').length, keysOf(s, 'SEG-IMAGE')[0].color, keysOf(s, 'SEG-IMAGE')[0].intensity_value], [1, '#0000FFFF', 0.9]);
    assert.deepEqual(unreferencedMaterials(s), []);
    await chroma(w, { segmentId: 'SEG-TOP', remove: true });
    assert.equal((await w.save()).materials.chromas.some(m => m.id === 'SHARED'), false);
  });

  test('splitting a keyed clip gives each half its own key; they change independently', async t => {
    const w = await mk(t, style);
    await chroma(w, { segmentId: 'SEG-TOP', color: GREEN, shadow: 30 });
    const { right } = await w.call('split_segment', { draft, segmentId: 'SEG-TOP', atSec: 1 });
    await chroma(w, { segmentId: right, color: '#0000ff' });
    const c = await w.save(), a = keysOf(c, 'SEG-TOP'), b = keysOf(c, right);
    assert.deepEqual([a.length, b.length, a[0].color, b[0].color, a[0].id === b[0].id], [1, 1, GREEN, '#0000FFFF', false]);
    assert.equal(b[0].shadow_value, 0.3);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('copy_segments clones the key with a fresh id; editing the copy leaves the original', async t => {
    const w = await mk(t, style);
    await chroma(w, { segmentId: 'SEG-TOP', color: GREEN, strength: 90 });
    const r = await w.call('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ['SEG-TOP'], atSec: 5, toTrackIndex: 1 });
    const to = r.copied[0].to;
    await chroma(w, { segmentId: to, color: '#0000ff' });
    const c = await w.save(), a = keysOf(c, 'SEG-TOP'), b = keysOf(c, to);
    assert.deepEqual([a.length, b.length, a[0].id === b[0].id], [1, 1, false]);
    assert.deepEqual([a[0].color, b[0].color, b[0].intensity_value], [GREEN, '#0000FFFF', 0.9]);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('several raw keys and a double listing end as one; remove clears all; no orphans', async t => {
    const w = await mk(t, style);
    const raw = (id, color) => ({ id, type: 'chroma', name: 'Chroma key', color, intensity_value: 0.4, shadow_value: 0 });
    const c = w.content(); c.materials.chromas = [raw('K1', '#00FF00'), raw('K2', '#0000FFFF'), raw('K3', '#FF0000')];
    findSegment(c, 'SEG-TOP').extra_material_refs = ['SPEED-IMAGE', 'K1', 'K2', 'K1']; findSegment(c, 'SEG-IMAGE').extra_material_refs.push('K3');
    w.add(draft, c);
    await chroma(w, { segmentId: 'SEG-TOP', strength: 60 });
    let s = await w.save();
    assert.deepEqual(findSegment(s, 'SEG-TOP').extra_material_refs, ['SPEED-IMAGE', 'K1']);
    assert.deepEqual(s.materials.chromas.map(m => [m.id, m.intensity_value]), [['K1', 0.6], ['K3', 0.4]]);
    assert.equal((await chroma(w, { segmentId: 'SEG-TOP', remove: true })).removed.length, 1);
    s = await w.save();
    assert.deepEqual(s.materials.chromas.map(m => m.id), ['K3']);
    assert.deepEqual(unreferencedMaterials(s), []);
  });

  test('setting the same values on a raw clip that lists its key twice is still a change and tidies the listing', async t => {
    const w = await mk(t, style);
    const c = w.content(); c.materials.chromas = [{ id: 'K1', type: 'chroma', name: 'Chroma key', color: GREEN, intensity_value: 0.5, shadow_value: 0 }];
    findSegment(c, 'SEG-TOP').extra_material_refs = ['SPEED-IMAGE', 'K1', 'K1']; w.add(draft, c);
    const r = await chroma(w, { segmentId: 'SEG-TOP', color: GREEN, strength: 50, shadow: 0 });
    assert.equal(r.changed, true);
    assert.deepEqual(findSegment(await w.save(), 'SEG-TOP').extra_material_refs, ['SPEED-IMAGE', 'K1']);
  });

  test('a key that something other than a clip refers to is not silently dropped: remove and the extras clean-up refuse, nothing changes', async t => {
    const w = await mk(t, style);
    const raw = id => ({ id, type: 'chroma', name: 'Chroma key', color: GREEN, intensity_value: 0.4, shadow_value: 0 });
    const c = w.content(); c.materials.chromas = [raw('K1'), raw('K2')]; c.future_link = { uses: 'K2' };
    findSegment(c, 'SEG-TOP').extra_material_refs = ['SPEED-IMAGE', 'K2']; w.add(draft, c);
    await w.refuses('set_chroma_key', { draft, segmentId: 'SEG-TOP', remove: true }, /also used by future_link/);
    assert.deepEqual(findSegment(w.content(), 'SEG-TOP').extra_material_refs, ['SPEED-IMAGE', 'K2']);
  });

  test('the extras clean-up of a changed key refuses when a stray key is used elsewhere', async t => {
    const w = await mk(t, style);
    const raw = id => ({ id, type: 'chroma', name: 'Chroma key', color: GREEN, intensity_value: 0.4, shadow_value: 0 });
    const c = w.content(); c.materials.chromas = [raw('K1'), raw('K2')]; c.future_link = { uses: 'K2' };
    findSegment(c, 'SEG-TOP').extra_material_refs = ['SPEED-IMAGE', 'K1', 'K2']; w.add(draft, c);
    await w.refuses('set_chroma_key', { draft, segmentId: 'SEG-TOP', strength: 10 }, /also used by future_link/);
    assert.deepEqual(findSegment(w.content(), 'SEG-TOP').extra_material_refs, ['SPEED-IMAGE', 'K1', 'K2']);
  });

  test('a chroma already in the project decides the Chroma2 folder root of a new one', async t => {
    const w = await mk(t, style);
    const c = w.content(); c.materials.chromas = [{ id: 'K1', type: 'chroma', name: 'Chroma key', color: GREEN, intensity_value: 0.4, shadow_value: 0, path: '/Some/App/Contents/MacOS/../Resources/Chroma2' }];
    findSegment(c, 'SEG-IMAGE').extra_material_refs.push('K1'); w.add(draft, c);
    await chroma(w, { segmentId: 'SEG-TOP', color: GREEN });
    assert.equal(keysOf(await w.save(), 'SEG-TOP')[0].path, '/Some/App/Contents/MacOS/../Resources/Chroma2');
  });

  test('save writes the mirrored copies identically', async t => {
    const w = await mk(t, style, { copies: true });
    await chroma(w, { segmentId: 'SEG-TOP', color: GREEN, strength: 75 });
    await w.save();   // the harness checks that every copy is in sync
  });
});

// ---- suggest_chroma_color ----
const mkMedia = () => {
  const m = {};
  // 4 s video: green for 2 s, blue for 2 s (the sample clip plays source 0.5 s to 2.5 s)
  m.video = path.join(work, 'two colours.mp4');
  ff('-f', 'lavfi', '-i', 'color=c=0x00b140:s=160x90:r=30:d=2', '-f', 'lavfi', '-i', 'color=c=0x0047bb:s=160x90:r=30:d=2', '-filter_complex', 'concat=n=2:v=1:a=0', '-c:v', 'libx264', '-crf', '10', '-pix_fmt', 'yuv420p', m.video);
  // an image: a blue screen with a small red square
  m.image = path.join(work, 'blue screen.png');
  ff('-f', 'lavfi', '-i', 'color=c=0x0047bb:s=200x100', '-vf', 'drawbox=x=0:y=0:w=30:h=30:color=red:t=fill', '-frames:v', '1', m.image);
  m.grey = path.join(work, 'grey.png');
  ff('-f', 'lavfi', '-i', 'color=c=0x808080:s=64x48', '-frames:v', '1', m.grey);
  return m;
};
const near = (hex, want, tol = 24) => { const v = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)); return v.every((x, i) => Math.abs(x - want[i]) <= tol); };

for (const style of ['mac', 'windows']) describe(`suggest_chroma_color: ${style} project`, () => {
  const m = mkMedia();
  const mkc = async (t, over = {}) => {
    const w = await setup(t, { style, env, ...over }), c = withTop(sampleContent(media));
    c.materials.videos[0].path = m.video; c.materials.videos[1].path = m.image;
    w.add(draft, c); return w;
  };
  const suggest = (w, a) => w.call('suggest_chroma_color', { draft, ...a });

  test('a green clip: the green, at a time inside it; later in the clip the blue', async t => {
    const w = await mkc(t), disk = w.disk();
    const r = await suggest(w, { segmentId: 'SEG-VIDEO' });
    assert.ok(near(r.color, [0, 177, 64]), r.color); assert.equal(r.saturated, true); assert.ok(r.share > 0.9);
    assert.equal(r.atSec, 0);
    const late = await suggest(w, { segmentId: 'SEG-VIDEO', atSec: 1.9 });
    assert.ok(near(late.color, [0, 71, 187]), late.color); assert.equal(late.atSec, 1.9);
    assert.deepEqual(w.disk(), disk);   // read only
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
  });

  test('an image: the screen colour wins over a small patch of another colour', async t => {
    const w = await mkc(t);
    const r = await suggest(w, { segmentId: 'SEG-IMAGE' });
    assert.ok(near(r.color, [0, 71, 187]), r.color); assert.ok(r.share > 0.8 && r.share < 1, r.share);
  });

  test('a grey picture has no saturated colour: saturated false and a warning', async t => {
    const w = await setup(t, { style }), c = sampleContent(media); c.materials.videos[1].path = m.grey; w.add(draft, c);
    const r = await suggest(w, { segmentId: 'SEG-IMAGE' });
    assert.ok(near(r.color, [128, 128, 128], 4), r.color); assert.equal(r.saturated, false); assert.match(r.warnings[0], /no saturated colour/);
  });

  test('the suggestion feeds set_chroma_key', async t => {
    const w = await mkc(t);
    const { color } = await suggest(w, { segmentId: 'SEG-VIDEO' });
    await chroma(w, { segmentId: 'SEG-VIDEO', color });
    assert.equal(keysOf(await w.save(), 'SEG-VIDEO')[0].color, color + 'FF');
  });

  test('refusals: text, audio, unknown clip, time outside the clip, bad time, missing media, compound', async t => {
    const w = await mkc(t);
    await w.refuses('suggest_chroma_color', { draft, segmentId: 'SEG-TEXT' }, /text clip; a colour can only be suggested/);
    await w.refuses('suggest_chroma_color', { draft, segmentId: 'SEG-AUDIO' }, /audio clip; a colour can only be suggested/);
    await w.refuses('suggest_chroma_color', { draft, segmentId: 'NOPE' }, /segment not found/);
    await w.refuses('suggest_chroma_color', { draft, segmentId: 'SEG-VIDEO', atSec: 2.5 }, /outside clip/);
    await w.refuses('suggest_chroma_color', { draft, segmentId: 'SEG-VIDEO', atSec: -1 }, /too_small|>=0|0 or more|Too small/i);
    const c = w.content(); c.materials.videos[0].path = path.join(work, 'gone.mp4'); c.materials.drafts = [{ id: 'COMBO', type: 'draft' }]; findSegment(c, 'SEG-TOP').material_id = 'COMBO';
    w.add(draft, c);
    await w.refuses('suggest_chroma_color', { draft, segmentId: 'SEG-VIDEO' }, /media file of clip SEG-VIDEO is missing/);
    await w.refuses('suggest_chroma_color', { draft, segmentId: 'SEG-TOP' }, /compound clip/);
  });

  test('a playlist disguised as a clip is refused by the format whitelist', async t => {
    const w = await mkc(t), fake = path.join(work, 'fake.mp4');
    fs.writeFileSync(fake, `ffconcat version 1.0\nfile '${m.image}'\n`);
    const c = w.content(); c.materials.videos[0].path = fake; w.add(draft, c);
    await w.refuses('suggest_chroma_color', { draft, segmentId: 'SEG-VIDEO' }, /not an ordinary image or video file/);
  });

  test('a sound-only file under a video clip, a time past the end of a short file, and a non-number time are refused', async t => {
    const w = await mkc(t);
    const short = path.join(work, 'short.mp4');
    ff('-f', 'lavfi', '-i', 'color=c=red:s=64x48:r=30:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', short);
    const c = w.content(); c.materials.videos[0].path = media.audio; w.add(draft, c);
    await w.refuses('suggest_chroma_color', { draft, segmentId: 'SEG-VIDEO' }, /sound only/);
    c.materials.videos[0].path = short; w.add(draft, c);
    await w.refuses('suggest_chroma_color', { draft, segmentId: 'SEG-VIDEO', atSec: 1.9 }, /only 1 s long/);
    await w.refuses('suggest_chroma_color', { draft, segmentId: 'SEG-VIDEO', atSec: null }, /atSec|invalid|expected number/i);
  });

  test('a very tall or wide picture works (it is squeezed to 64x64)', async t => {
    const w = await mkc(t), tall = path.join(work, 'tall.png'), wide = path.join(work, 'wide.png');
    ff('-f', 'lavfi', '-i', 'color=c=0x00b140:s=4x2000', '-frames:v', '1', tall);
    ff('-f', 'lavfi', '-i', 'color=c=0x00b140:s=3000x2', '-frames:v', '1', wide);
    for (const f of [tall, wide]) {
      const c = w.content(); c.materials.videos[1].path = f; w.add(draft, c);
      assert.ok(near((await suggest(w, { segmentId: 'SEG-IMAGE' })).color, [0, 177, 64]));
    }
  });

  test('ffmpeg that returns the wrong amount of picture data is refused', async t => {
    const bin = fs.mkdtempSync(path.join(work, 'bin-'));
    fs.symlinkSync(execFileSync('which', ['ffprobe']).toString().trim(), path.join(bin, 'ffprobe'));
    fs.writeFileSync(path.join(bin, 'ffmpeg'), '#!/bin/sh\nprintf abcdef\n', { mode: 0o755 });
    const w = await mkc(t, { pathEnv: bin });
    await w.refuses('suggest_chroma_color', { draft, segmentId: 'SEG-VIDEO' }, /no usable frame/);
  });

  test('ffmpeg missing: a clear message, nothing changed', async t => {
    const bin = fs.mkdtempSync(path.join(work, 'bin-'));
    fs.symlinkSync(execFileSync('which', ['ffprobe']).toString().trim(), path.join(bin, 'ffprobe'));
    const w = await mkc(t, { pathEnv: bin }), disk = w.disk();
    await w.refuses('suggest_chroma_color', { draft, segmentId: 'SEG-VIDEO' }, /ffmpeg is not installed/);
    assert.deepEqual(w.disk(), disk);
  });
});

test('the tool descriptions state the units, the unverified status and the method', async t => {
  const w = await setup(t);
  const tools = (await w.client.listTools()).tools, set = tools.find(x => x.name === 'capcut_set_chroma_key'), sug = tools.find(x => x.name === 'capcut_suggest_chroma_color');
  assert.match(set.description, /UNVERIFIED/); assert.match(set.description, /0 to 100/); assert.match(set.description, /color null/);
  assert.match(sug.description, /64x64/); assert.match(sug.description, /Read-only/);
});
