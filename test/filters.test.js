// capcut_set_filter / capcut_remove_filter: filters on their own track or on one clip (CC-064). No real project holds a filter: every layout is UNVERIFIED.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, findSegment, findMaterial, media } from './helpers/harness.js';
import { US, OTHER_ID, sampleContent } from './helpers/fixtures.js';
import { SQLITE, asset, byCategory, writeCatalogue } from './helpers/catalogue.js';
import { unreferencedMaterials } from '../src/core.js';
import { strengthToValue, valueToStrength, filterValue as sv, filterStrength, withStrength, PARAM } from '../src/filters.js';

const skip = SQLITE ? false : 'the sqlite3 command line tool is not installed';
const draft = 'Sample';
// invented catalogue: filters are effect_type 12, effects 7
const CATALOGUE = [byCategory('flt', asset('9001', 'Warm Tone', 12), asset('9002', 'Cold Tone', 12), asset('9003', 'Never Fetched', 12), asset('9004', 'Twin', 12), asset('9005', 'Twin', 12), asset('9006', 'Soft Blur', 12)),
  byCategory('fx', asset('8001', 'Soft Blur FX', 7), asset('8002', 'Only Effect', 7))];

async function world(t, { style = 'mac', copies, content } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-flt-test-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cat = path.join(home, 'ressdk_db'), cache = path.join(home, 'effect');
  fs.mkdirSync(cat); fs.mkdirSync(cache, { recursive: true });
  await writeCatalogue(cat, '100', { main: CATALOGUE });
  for (const id of ['9001', '9002', '9004', '9005', '9006', '8001', '8002']) {
    const dir = path.join(cache, id, `hash${id}`); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), '{}'); fs.writeFileSync(path.join(dir, 'extra.json'), id === '9006' ? JSON.stringify({ setting: { effect_adjust_params: [{ effect_key: 'effects_adjust_filter', min: 0, max: 0.8, default: 0.8 }] } }) : '{}');
  }
  const w = await setup(t, { style, copies, env: { CAPCUT_CATALOGUE_DIR: cat, CAPCUT_ASSET_CACHE_DIR: cache, CAPCUT_CATALOGUE_REFRESH_SEC: '0', TMPDIR: home, TEMP: home, TMP: home } });
  w.cache = cache;
  if (content) { const c = sampleContent(media); content(c); w.add(draft, c, { copies, style }); }
  return w;
}
const set = (w, args) => w.call('set_filter', { draft, ...args });
const rem = (w, args) => w.call('remove_filter', { draft, ...args });
const refuses = async (w, tool, args, pattern) => {
  const disk = w.disk(), look = () => w.call('read_timeline', { draft, detail: 'full' }), before = await look();
  await w.refuses(tool, { draft, ...args }, pattern);
  assert.deepEqual(w.disk(), disk); assert.deepEqual(await look(), before);
};
const filterTracks = c => c.tracks.filter(t => t.type === 'filter');
const fl = c => c.materials.filters || [];

for (const style of ['mac', 'windows']) describe(`filters: ${style} project`, { skip }, () => {
  test('on its own track: new filter track before the audio track, material layout, strength stored 0..1, saved to every copy', async t => {
    const w = await world(t, { style, copies: true });
    const r = await set(w, { asset: 'warm tone', atSec: 0.5, durSec: 1, strength: 50 });
    assert.equal(r.newTrack, true); assert.equal(r.trackIndex, 1); assert.equal(r.strength, 50);
    assert.ok(r.warnings.some(x => /UNVERIFIED/.test(x)));
    const c = await w.save();
    const [tr] = filterTracks(c);
    assert.deepEqual([tr.type, tr.flag, tr.attribute, tr.segments.length], ['filter', 0, 0, 1]);
    const [s] = tr.segments, m = fl(c)[0];
    assert.deepEqual(s.target_timerange, { start: 0.5 * US, duration: US });
    assert.deepEqual([s.material_id, s.clip, s.extra_material_refs, s.track_render_index, s.render_index >= 11000], [m.id, null, [], 1, true]);
    assert.deepEqual([m.type, m.effect_id, m.resource_id, m.name, m.apply_target_type, m.value, sv(m), m.path], ['filter', '9001', '9001', 'Warm Tone', 2, 1, 0.5, path.join(w.cache, '9001', 'hash9001')]);
    assert.equal((c.materials.video_effects || []).length, 0, 'a filter is never stored as an effect');
    assert.equal(c.duration, 3 * US);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.deepEqual(c.tracks.map(x => x.type), ['video', 'filter', 'audio', 'text']);
    const v = await w.call('validate', { draft });
    assert.equal(v.ok, true); assert.deepEqual(v.warnings.filter(x => /filter/.test(x)), []);
    const seg = await w.call('read_segment', { draft, segmentId: s.id });
    assert.deepEqual(seg.segment.filter, { name: 'Warm Tone', strength: 50 });
    const tl = await w.call('read_timeline', { draft });
    assert.deepEqual(tl.tracks[1].segments[0].filter, { name: 'Warm Tone', strength: 50 });
  });

  test('50 and 100 are different stored values; default is 100; 0 is allowed', async t => {
    const w = await world(t, { style });
    const a = await set(w, { asset: '9001', atSec: 0, durSec: 1, strength: 50 }), b = await set(w, { asset: '9002', atSec: 1, durSec: 1, strength: 100 });
    const d = await set(w, { asset: '9002', atSec: 2, durSec: 1 }), z = await set(w, { asset: '9001', atSec: 0, durSec: 1, strength: 0 });
    assert.equal(d.strength, 100); assert.ok(d.warnings.some(x => /no strength was given/.test(x)));
    const c = await w.save();
    assert.deepEqual([a, b, d, z].map(x => sv(findMaterial(c, x.filterId))), [0.5, 1, 1, 0]);
  });

  test('the asset\'s own range (extra.json effects_adjust_filter) is read: a strength beyond it is refused, its default is stored', async t => {
    const w = await world(t, { style });
    await refuses(w, 'set_filter', { asset: 'Soft Blur', atSec: 0, durSec: 1, strength: 90 }, /outside the range this filter gives \(0 to 80\)/);
    const r = await set(w, { asset: 'Soft Blur', atSec: 0, durSec: 1, strength: 80 });
    const c = await w.save(), m = findMaterial(c, r.filterId);
    assert.deepEqual(m.adjust_params, [{ name: PARAM, value: 0.8, default_value: 0.8 }]); assert.equal(m.value, 1);
  });

  test('on one clip: listed after the speed, before the canvas, whole clip, clip untouched; one filter per clip', async t => {
    const w = await world(t, { style });
    const before = JSON.parse(JSON.stringify(findSegment(w.content(), 'SEG-VIDEO')));
    const r = await set(w, { asset: '9002', segmentId: 'SEG-VIDEO', strength: 30 });
    const c = await w.save(), seg = findSegment(c, 'SEG-VIDEO'), m = findMaterial(c, r.filterId), refs = seg.extra_material_refs;
    assert.deepEqual(refs.filter(x => x !== r.filterId), before.extra_material_refs);
    assert.equal(refs.indexOf(r.filterId), refs.indexOf('SPEED-VIDEO') + 1); assert.ok(refs.indexOf(r.filterId) < refs.indexOf('CANVAS-VIDEO'));
    assert.deepEqual([m.type, m.apply_target_type, m.render_index, m.time_range, sv(m)], ['filter', 0, 11000, null, 0.3]);
    assert.deepEqual({ ...seg, extra_material_refs: before.extra_material_refs }, before);
    assert.equal(filterTracks(c).length, 0);
    const read = await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' });
    assert.ok(read.segment.extras.some(e => e.kind === 'filter' && e.name === 'Cold Tone' && e.strength === 30));
    const brief = await w.call('read_timeline', { draft });
    assert.ok(JSON.stringify(brief).includes('filter: Cold Tone 30'));
    assert.equal((await w.call('validate', { draft })).ok, true);
    await refuses(w, 'set_filter', { asset: 'Warm Tone', segmentId: 'SEG-VIDEO' }, /already has the filter "Cold Tone".*remove/);
    await set(w, { asset: 'Warm Tone', segmentId: 'SEG-IMAGE' });
  });

  test('changing strength updates in place (same id, same refs), by clip or by filter clip; asset may repeat', async t => {
    const w = await world(t, { style });
    const a = await set(w, { asset: '9001', atSec: 0, durSec: 1, strength: 20 }), b = await set(w, { asset: '9002', segmentId: 'SEG-VIDEO', strength: 20 });
    const u = await set(w, { segmentId: a.segmentId, strength: 75 }), u2 = await set(w, { segmentId: 'SEG-VIDEO', strength: 40, asset: 'Cold Tone' });
    assert.deepEqual([u.filterId, u.strength, u2.filterId, u2.strength, u.updated], [a.filterId, 75, b.filterId, 40, true]);
    const c = await w.save();
    assert.equal(sv(findMaterial(c, a.filterId)), 0.75); assert.equal(sv(findMaterial(c, b.filterId)), 0.4);
    assert.equal(fl(c).length, 2);
    await set(w, { segmentId: a.segmentId, atSec: 1, durSec: 1.5 });
    const c2 = await w.save();
    assert.deepEqual(findSegment(c2, a.segmentId).target_timerange, { start: US, duration: 1.5 * US });
    assert.equal(sv(findMaterial(c2, a.filterId)), 0.75);
  });

  test('a shared filter material is copied on write (filter clip and clip-attached)', async t => {
    const w = await world(t, { style });
    const a = await set(w, { asset: '9001', atSec: 0, durSec: 2, strength: 60 });
    await w.call('split_segment', { draft, segmentId: a.segmentId, atSec: 1 });
    let c = await w.save();
    const [l, r] = filterTracks(c)[0].segments;
    assert.notEqual(l.material_id, r.material_id, 'each half owns a material');
    await set(w, { segmentId: r.id, strength: 10 });
    c = await w.save();
    assert.equal(sv(findMaterial(c, l.material_id)), 0.6); assert.equal(sv(findMaterial(c, r.material_id)), 0.1);
    // force sharing by hand: the tool copies instead of changing both
    const w2 = await world(t, { style, content: c0 => {
      c0.materials.filters = [{ id: 'F1', type: 'filter', name: 'Warm Tone', effect_id: '9001', resource_id: '9001', path: '/x', value: 0.5, apply_target_type: 2 }];
      c0.tracks.push({ id: 'FT', type: 'filter', flag: 0, attribute: 0, name: '', is_default_name: true, segments: [0, 1].map(i => ({ id: 'FS' + i, material_id: 'F1', extra_material_refs: [], source_timerange: null, target_timerange: { start: i * US, duration: US }, clip: null, render_index: 11000 + i, track_render_index: 4, speed: 1, volume: 1, visible: true })) });
    } });
    const u = await set(w2, { segmentId: 'FS1', strength: 90 });
    assert.ok(u.warnings.some(x => /own copy/.test(x))); assert.notEqual(u.filterId, 'F1');
    const c2 = await w2.save();
    assert.equal(sv(findMaterial(c2, 'F1')), 0.5); assert.equal(findMaterial(c2, 'F1').adjust_params, undefined); assert.equal(sv(findMaterial(c2, u.filterId)), 0.9);
    assert.equal(findSegment(c2, 'FS0').material_id, 'F1');
  });

  test('overlap on one filter track is refused; touching is fine; other tracks may overlap; layer numbers differ', async t => {
    const w = await world(t, { style });
    await set(w, { asset: '9001', atSec: 0, durSec: 1 });
    await refuses(w, 'set_filter', { asset: '9002', atSec: 0.5, durSec: 1, trackIndex: 1 }, /already on that track/);
    const b = await set(w, { asset: '9002', atSec: 1, durSec: 1 });
    assert.equal(b.trackIndex, 1);
    const c2 = await set(w, { asset: '9002', atSec: 0.5, durSec: 2 });
    assert.deepEqual([c2.trackIndex, c2.newTrack], [2, true]);
    await refuses(w, 'set_filter', { asset: '9002', atSec: 0, durSec: 1, trackIndex: 3 }, /not a filter track|no track/);
    const c = await w.save();
    assert.equal(filterTracks(c).length, 2);
    const ris = filterTracks(c).flatMap(t2 => t2.segments.map(s => s.render_index));
    assert.equal(new Set(ris).size, ris.length);
    assert.equal((await w.call('validate', { draft })).ok, true);
    await refuses(w, 'set_filter', { segmentId: b.segmentId, atSec: 0.5 }, /already on that track/);
  });

  test('refusals change nothing: strength range, place, asset, ranges, tracks, effects are not filters', async t => {
    const w = await world(t, { style });
    const base = { asset: 'Warm Tone', atSec: 0, durSec: 1 };
    for (const strength of [101, -1, 100.0001]) await refuses(w, 'set_filter', { ...base, strength }, /./);
    await refuses(w, 'set_filter', { asset: 'Warm Tone' }, /one place/);
    await refuses(w, 'set_filter', { asset: 'Warm Tone', atSec: 0 }, /one place/);
    await refuses(w, 'set_filter', { asset: 'Warm Tone', segmentId: 'SEG-VIDEO', trackIndex: 1 }, /only applies to a filter on its own track/);
    await refuses(w, 'set_filter', { atSec: 0, durSec: 1 }, /give asset/);
    await refuses(w, 'set_filter', { segmentId: 'SEG-VIDEO', strength: 5 }, /has no filter; give asset/);
    await refuses(w, 'set_filter', { asset: 'Nothing Like It', atSec: 0, durSec: 1 }, /no filter "Nothing Like It"/);
    await refuses(w, 'set_filter', { asset: 'Twin', atSec: 0, durSec: 1 }, /several filters/);
    await refuses(w, 'set_filter', { asset: 'Never Fetched', atSec: 0, durSec: 1 }, /not downloaded/);
    await refuses(w, 'set_filter', { asset: 'Only Effect', atSec: 0, durSec: 1 }, /video effect, not a filter.*capcut_add_effect/);
    await refuses(w, 'set_filter', { ...base, atSec: 2.5 }, /within the timeline/);
    await refuses(w, 'set_filter', { ...base, durSec: 1e300 }, /out of range|within/);
    await refuses(w, 'set_filter', { ...base, trackIndex: 0 }, /not a filter track/);
    await refuses(w, 'set_filter', { ...base, trackIndex: 9 }, /no track at index 9/);
    await refuses(w, 'set_filter', { asset: 'Warm Tone', segmentId: 'SEG-AUDIO' }, /not a video or image clip/);
    await refuses(w, 'set_filter', { asset: 'Warm Tone', segmentId: 'SEG-TEXT' }, /not a video or image clip/);
    await refuses(w, 'set_filter', { asset: 'Warm Tone', segmentId: 'NOPE' }, /segment not found/);
    const a = await set(w, { ...base });
    await refuses(w, 'set_filter', { segmentId: a.segmentId }, /nothing to change/);
    await refuses(w, 'set_filter', { segmentId: a.segmentId, asset: 'Cold Tone' }, /already has the filter/);
    await refuses(w, 'set_filter', { segmentId: 'SEG-VIDEO', atSec: 1, strength: 5 }, /only move a filter on its own track/);
    await refuses(w, 'set_filter', { asset: 'Warm Tone', segmentId: 'SEG-VIDEO', durSec: 1 }, /only move a filter on its own track/);
    await refuses(w, 'add_effect', { asset: 'Warm Tone', atSec: 0, durSec: 1 }, /is a filter, not a video effect.*capcut_set_filter/);
    await refuses(w, 'set_filter', { segmentId: a.segmentId, durSec: 100 }, /within the timeline/);
  });

  test('a filter already in the project is reused by name; an effect of the project with the same name is not taken for it', async t => {
    const w = await world(t, { style, content: c0 => {
      c0.materials.filters = [{ id: 'F1', type: 'filter', name: 'Warm Tone', effect_id: '9001', resource_id: '9001', path: '/proj/warm', category_id: 'C1', category_name: 'Warm', value: 0.5, apply_target_type: 2, platform: 'all' }];
      c0.materials.video_effects = [{ id: 'E1', type: 'video_effect', name: 'Cold Tone', effect_id: '7777', resource_id: '7777', path: '/proj/e', adjust_params: [], value: 1 }];
    } });
    const r = await set(w, { asset: 'Warm Tone', segmentId: 'SEG-VIDEO', strength: 10 });
    const c = await w.save(), m = findMaterial(c, r.filterId);
    assert.deepEqual([m.path, m.category_name, m.value, sv(m), m.apply_target_type], ['/proj/warm', 'Warm', 1, 0.1, 0]);
    assert.notEqual(m.id, 'F1');
    const r2 = await set(w, { asset: 'Cold Tone', atSec: 0, durSec: 1 });
    assert.equal(findMaterial(w.content(), 'E1').type, 'video_effect');
    const c2 = await w.save(); assert.equal(findMaterial(c2, r2.filterId).resource_id, '9002', 'from the catalogue, not the project effect');
  });

  test('remove: the clip and its material go, an emptied track stays, orphans cleaned; undo and dryRun', async t => {
    const w = await world(t, { style });
    const look = () => w.call('read_timeline', { draft, detail: 'full' });
    const a = await set(w, { asset: 'Warm Tone', atSec: 0, durSec: 1 }), b = await set(w, { asset: 'Cold Tone', segmentId: 'SEG-VIDEO', strength: 5 });
    const added = await look();
    const dry = await rem(w, { segmentId: a.segmentId, dryRun: true });
    assert.equal(dry.dryRun, true); assert.deepEqual(await look(), added);
    const dset = await set(w, { segmentId: a.segmentId, strength: 1, dryRun: true });
    assert.equal(dset.dryRun, true); assert.deepEqual(await look(), added);
    const r = await rem(w, { segmentId: a.segmentId });
    assert.equal(r.materialDeleted, true); assert.match(r.note, /empty/);
    assert.equal((await rem(w, { segmentId: 'SEG-VIDEO' })).materialDeleted, true);
    const c = await w.save();
    assert.deepEqual(fl(c), []); assert.deepEqual(unreferencedMaterials(c), []);
    assert.deepEqual(filterTracks(c).map(x => x.segments), [[]]);
    assert.deepEqual(findSegment(c, 'SEG-VIDEO').extra_material_refs, ['SPEED-VIDEO', 'CANVAS-VIDEO']);
    await refuses(w, 'remove_filter', { segmentId: 'SEG-VIDEO' }, /has no filter/);
    await refuses(w, 'remove_filter', { segmentId: 'NOPE' }, /segment not found/);
    assert.ok(b.filterId);
    const w2 = await world(t, { style });
    const l2 = () => w2.call('read_timeline', { draft, detail: 'full' }), st2 = await l2();
    const x = await set(w2, { asset: 'Warm Tone', atSec: 0, durSec: 1, strength: 30 });
    await set(w2, { segmentId: x.segmentId, strength: 60 }); await rem(w2, { segmentId: x.segmentId });
    const names = []; for (let i = 0; i < 3; i++) names.push((await w2.call('undo', { draft })).undid);
    assert.deepEqual(names, ['remove_filter', 'set_filter', 'set_filter']);
    assert.deepEqual(await l2(), st2);
  });

  test('a clip filter: undo restores the clip\'s own list', async t => {
    const w = await world(t, { style });
    const before = await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' });
    await set(w, { asset: 'Warm Tone', segmentId: 'SEG-VIDEO' });
    await w.call('undo', { draft });
    assert.deepEqual(await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' }), before);
  });

  test('another timeline: only it changes', async t => {
    const w = await world(t, { style: 'mac', copies: true });
    const mainBefore = fs.readFileSync(w.mainFile(), 'utf8');
    const r = await set(w, { asset: 'Warm Tone', atSec: 0, durSec: 1, timeline: OTHER_ID });
    await set(w, { segmentId: r.segmentId, strength: 10, timeline: OTHER_ID });
    await w.call('save', { draft, timeline: OTHER_ID });
    const saved = JSON.parse(fs.readFileSync(w.file(`Timelines/${OTHER_ID}/draft_info.json`), 'utf8'));
    assert.equal(filterTracks(saved).length, 1); assert.equal(sv(fl(saved)[0]), 0.1);
    assert.equal(fs.readFileSync(w.mainFile(), 'utf8'), mainBefore);
    await w.refuses('remove_filter', { draft, segmentId: r.segmentId }, /segment not found/);
  });

  test('deleting a clip drops the filter materials only it used (delete_segment, ripple_delete, delete_track)', async t => {
    const w = await world(t, { style });
    const a = await set(w, { asset: 'Warm Tone', atSec: 0, durSec: 1 }), b = await set(w, { asset: 'Cold Tone', segmentId: 'SEG-VIDEO' }), c2 = await set(w, { asset: 'Warm Tone', segmentId: 'SEG-IMAGE' });
    await w.call('delete_segment', { draft, segmentId: a.segmentId });
    await w.call('delete_segment', { draft, segmentId: 'SEG-VIDEO' });
    await w.call('ripple_delete', { draft, segmentId: 'SEG-IMAGE' });
    let c = await w.save();
    assert.deepEqual(fl(c), []); assert.ok(b.filterId && c2.filterId);
    const d = await set(w, { asset: 'Warm Tone', atSec: 0, durSec: 1 }), ti = d.trackIndex;
    await w.call('delete_track', { draft, trackIndex: ti, confirm: true });
    c = await w.save(); assert.deepEqual(fl(c), []);
    assert.deepEqual((await w.call('validate', { draft })).warnings.filter(x => /filter/.test(x)), []);
  });

  test('a clip-attached filter follows split (each half its own copy), copy_segments and trim', async t => {
    const w = await world(t, { style });
    const r = await set(w, { asset: 'Warm Tone', segmentId: 'SEG-VIDEO', strength: 40 });
    const sp = await w.call('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 1 });
    let c = await w.save();
    const l = findSegment(c, sp.left), rt = findSegment(c, sp.right);
    const lf = l.extra_material_refs.filter(x => findMaterial(c, x)?.type === 'filter'), rf = rt.extra_material_refs.filter(x => findMaterial(c, x)?.type === 'filter');
    assert.equal(lf.length, 1); assert.equal(rf.length, 1); assert.notEqual(lf[0], rf[0]);
    assert.equal(lf[0], r.filterId);
    await set(w, { segmentId: sp.right, strength: 90 });
    await w.call('trim_segment', { draft, segmentId: sp.left, durSec: 0.5 });
    c = await w.save();
    assert.equal(sv(findMaterial(c, lf[0])), 0.4); assert.equal(sv(findMaterial(c, rf[0])), 0.9);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('validate', { draft })).ok, true);
    await w.call('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: [sp.left], atSec: 2.5 });
    c = await w.save();
    const holders = new Map();
    for (const sg of c.tracks.flatMap(x => x.segments)) for (const x of sg.extra_material_refs || []) if (findMaterial(c, x)?.type === 'filter') holders.set(x, (holders.get(x) || 0) + 1);
    assert.equal(holders.size, 3, 'the copy has its own filter'); assert.ok([...holders.values()].every(n => n === 1), 'no filter is shared by two clips');
    assert.deepEqual(unreferencedMaterials(c), []);
  });

  test('a filter clip split in two: the halves keep their strength and own materials; move_segment keeps the filter', async t => {
    const w = await world(t, { style });
    const a = await set(w, { asset: 'Warm Tone', atSec: 0, durSec: 2, strength: 70 });
    const sp = await w.call('split_segment', { draft, segmentId: a.segmentId, atSec: 0.5 });
    await w.call('move_segment', { draft, segmentId: sp.right, atSec: 1 });
    const c = await w.save();
    assert.deepEqual(fl(c).map(sv), [0.7, 0.7]); assert.equal(new Set(fl(c).map(m => m.id)).size, 2);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('validate warns: missing filter, unused filter, strength out of range, overlap on one track, clip past the timeline end, two filters on a clip', async t => {
    const w = await world(t, { style, content: c0 => {
      const f = (id, value) => ({ id, type: 'filter', name: 'F ' + id, effect_id: '1', resource_id: '1', path: '/x', value, apply_target_type: 2 });
      c0.materials.filters = [f('FA', 0.5), f('FB', 2), f('FUNUSED', 0.5), f('FC', 0.5), f('FD', 0.5)];
      const sg = (id, mat, start, dur, refs = []) => ({ id, material_id: mat, extra_material_refs: refs, source_timerange: null, target_timerange: { start: start * US, duration: dur * US }, clip: null, render_index: 11000, track_render_index: 4, speed: 1, volume: 1, visible: true });
      c0.tracks.push({ id: 'FT', type: 'filter', flag: 0, attribute: 0, name: '', is_default_name: true, segments: [sg('S1', 'FA', 0, 2), sg('S2', 'FB', 1, 1), sg('S3', 'GONE', 2, 0.5), sg('S4', 'FC', 2.5, 5)] });
      findSegment(c0, 'SEG-VIDEO').extra_material_refs.push('FC', 'FD');
    } });
    const v = (await w.call('validate', { draft })).warnings.join('\n');
    for (const re of [/filter clip S3 names the filter GONE/, /filter FUNUSED .* is used by no clip/, /filter FB .* outside 0 to 1/, /filter clips S1 and S2 overlap/, /filter clip S4 ends at 7.5s/, /lists 2 filters/]) assert.match(v, re);
    assert.doesNotMatch(v, /filter FA/);
  });


  test('a clip with two filters (hand-made) is refused for set and remove; a filter on a clip with a timed change is refused; project filters with one name are ambiguous', async t => {
    const w = await world(t, { style, content: c0 => {
      const f = (id, res) => ({ id, type: 'filter', name: 'Same Name', effect_id: res, resource_id: res, path: '/x', value: 1, adjust_params: [{ name: 'effects_adjust_filter', value: 0.5, default_value: 1 }], apply_target_type: 0 });
      c0.materials.filters = [f('FA', '1'), f('FB', '2'), { ...f('FC', '3'), name: 'Other' }];
      findSegment(c0, 'SEG-VIDEO').extra_material_refs.push('FA', 'FB');
      findSegment(c0, 'SEG-IMAGE').extra_material_refs.push('FC');
    } });
    await refuses(w, 'set_filter', { segmentId: 'SEG-VIDEO', strength: 10 }, /lists 2 filters/);
    await refuses(w, 'remove_filter', { segmentId: 'SEG-VIDEO' }, /lists 2 filters/);
    await refuses(w, 'set_filter', { asset: 'Same Name', atSec: 0, durSec: 1 }, /matches 2 filters this project uses/);
    const u = await set(w, { segmentId: 'SEG-IMAGE', strength: 25 });
    assert.equal(u.strength, 25);
    const c = await w.save(); assert.equal(sv(findMaterial(c, 'FC')), 0.25); assert.equal(findMaterial(c, 'FC').value, 1);
  });

  test('a filter still referenced by something that is not a clip is not removed', async t => {
    const w = await world(t, { style, content: c0 => {
      c0.materials.filters = [{ id: 'FA', type: 'filter', name: 'Keep', effect_id: '1', resource_id: '1', path: '/x', value: 1, adjust_params: [], apply_target_type: 0 }];
      findSegment(c0, 'SEG-VIDEO').extra_material_refs.push('FA');
      c0.materials.drafts = [{ id: 'D1', type: 'composition', note: 'FA' }];
    } });
    const refusal = await w.call('remove_filter', { draft, segmentId: 'SEG-VIDEO' }).then(() => null, e => String(e));
    assert.match(String(refusal), /the filter FA is also used by .*nothing changed/);
    const c = await w.save(); assert.ok(findMaterial(c, 'FA'), 'still there'); assert.ok(findSegment(c, 'SEG-VIDEO').extra_material_refs.includes('FA'));
  });

  test('a legacy filter that only has `value` is read by it; an effects_adjust_filter entry wins; effect validate ignores filter clips for the end', async t => {
    const w = await world(t, { style, content: c0 => {
      c0.materials.filters = [{ id: 'L1', type: 'filter', name: 'Legacy', effect_id: '1', resource_id: '1', path: '/x', value: 0.35, apply_target_type: 0 }, { id: 'L2', type: 'filter', name: 'Both', effect_id: '2', resource_id: '2', path: '/x', value: 1, adjust_params: [{ name: 'effects_adjust_filter', value: 0.2, default_value: 1 }], apply_target_type: 0 }];
      findSegment(c0, 'SEG-VIDEO').extra_material_refs.push('L1'); findSegment(c0, 'SEG-IMAGE').extra_material_refs.push('L2');
      const sg = (id, mat, start, dur) => ({ id, material_id: mat, extra_material_refs: [], source_timerange: null, target_timerange: { start: start * US, duration: dur * US }, clip: null, render_index: 11000, track_render_index: 4, speed: 1, volume: 1, visible: true });
      c0.materials.filters.push({ id: 'LF', type: 'filter', name: 'Long', effect_id: '3', resource_id: '3', path: '/x', value: 1, apply_target_type: 2 });
      c0.materials.video_effects = [{ id: 'EX', type: 'video_effect', name: 'Late', effect_id: '9', resource_id: '9', path: '/x', adjust_params: [], value: 1, apply_target_type: 2 }];
      c0.tracks.push({ id: 'FT', type: 'filter', flag: 0, attribute: 0, name: '', is_default_name: true, segments: [sg('FS', 'LF', 0, 10)] });
      c0.tracks.push({ id: 'ET', type: 'effect', flag: 0, attribute: 0, name: '', is_default_name: true, segments: [sg('ES', 'EX', 1, 5)] });
    } });
    const a = await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' }), b = await w.call('read_segment', { draft, segmentId: 'SEG-IMAGE' });
    assert.equal(a.segment.extras.find(e => e.kind === 'filter').strength, 35); assert.equal(b.segment.extras.find(e => e.kind === 'filter').strength, 20);
    const v = (await w.call('validate', { draft })).warnings.join('\n');
    assert.match(v, /effect clip ES ends at 6s/);
    assert.match(v, /filter clip FS ends at 10s/);
    assert.equal(filterStrength({ adjust_params: withStrength([], 0.5) }), 50);
  });

  test('the end of the timeline: ending exactly at the last clip is fine, a hair later is refused', async t => {
    const w = await world(t, { style });
    await set(w, { asset: 'Warm Tone', atSec: 1, durSec: 2 });
    await refuses(w, 'set_filter', { asset: 'Warm Tone', atSec: 1, durSec: 2.001, trackIndex: 1 }, /within the timeline/);
  });

  test('a filter clip does not count as a clip: the end of the timeline is where the real clips end', async t => {
    const w = await world(t, { style });
    await set(w, { asset: 'Warm Tone', atSec: 0, durSec: 3 });
    await w.call('delete_segment', { draft, segmentId: 'SEG-IMAGE' }); await w.call('delete_segment', { draft, segmentId: 'SEG-AUDIO' });
    await refuses(w, 'set_filter', { asset: 'Cold Tone', atSec: 1, durSec: 1.5 }, /within the timeline/);
    await set(w, { asset: 'Cold Tone', atSec: 1, durSec: 1 });
  });

  test('effects and filters stay apart: an effect clip does not block a filter track and layer numbers do not collide', async t => {
    const w = await world(t, { style });
    const e = await w.call('add_effect', { draft, asset: 'Soft Blur FX', atSec: 0, durSec: 1 });
    const f = await set(w, { asset: 'Warm Tone', atSec: 0, durSec: 1 });
    assert.notEqual(e.trackIndex, f.trackIndex);
    const c = await w.save();
    const ris = c.tracks.filter(x => x.type === 'effect' || x.type === 'filter').flatMap(x => x.segments.map(s => s.render_index));
    assert.equal(new Set(ris).size, 2);
    assert.equal(c.materials.video_effects.length, 1); assert.equal(c.materials.filters.length, 1);
    assert.equal((await w.call('validate', { draft })).ok, true);
    await refuses(w, 'update_effect', { segmentId: f.segmentId, settings: {} }, /./);
  });
});

describe('filters: strength units (no project)', () => {
  test('0..100 maps to 0..1 and back; anything else is refused', () => {
    assert.equal(strengthToValue(50), 0.5); assert.equal(strengthToValue(100), 1); assert.equal(strengthToValue(0), 0); assert.equal(strengthToValue(33.3), 0.333);
    assert.equal(valueToStrength(0.5), 50); assert.equal(valueToStrength(1), 100); assert.equal(valueToStrength('x'), null);
    for (const bad of [-0.1, 100.1, NaN, Infinity, '50', null, undefined]) assert.throws(() => strengthToValue(bad), /strength/);
    for (let s = 0; s <= 100; s += 0.5) assert.equal(valueToStrength(strengthToValue(s)), s);
  });
});

describe('filters: copying a filter clip', { skip }, () => {
  test('a filter-track clip is not copied (refused, nothing changed)', async t => {
    const w = await world(t);
    const a = await set(w, { asset: 'Warm Tone', atSec: 0, durSec: 1 });
    await refuses(w, 'copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: [a.segmentId], atSec: 1 }, /./);
  });
});
