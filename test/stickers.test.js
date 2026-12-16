// capcut_add_sticker and the usual tools on sticker clips (CC-091). No real project holds a sticker: every material layout is UNVERIFIED.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, findSegment, findMaterial, media } from './helpers/harness.js';
import { US, OTHER_ID, sampleContent, assetContent } from './helpers/fixtures.js';
import { SQLITE, asset, byCategory, writeCatalogue } from './helpers/catalogue.js';

const skip = SQLITE ? false : 'the sqlite3 command line tool is not installed';
const draft = 'Sample';
// invented catalogue: stickers are effect_type 2; sticker_type 1 still, 2 animated
const sticker = (id, title, kind) => ({ ...asset(id, title, 2), sticker: { sticker_type: kind } });
const CATALOGUE = [byCategory('stk', sticker('7001', 'Still Star', 1), sticker('7002', 'Spinning Star', 2), sticker('7003', 'Never Fetched', 1), sticker('7004', 'Twin', 1), sticker('7005', 'Twin', 1), sticker('7006', 'Other Cache', 2), { ...asset('7007', 'Paid Star', 2, { vip: true }), sticker: { sticker_type: 1 } })];

async function world(t, { style = 'mac', copies, content } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-stk-test-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cat = path.join(home, 'ressdk_db'), cache = path.join(home, 'effect');
  fs.mkdirSync(cat); fs.mkdirSync(cache);
  await writeCatalogue(cat, '100', { main: CATALOGUE });
  for (const [root, id] of [['effect', '7001'], ['effect', '7002'], ['effect', '7004'], ['effect', '7005'], ['artistEffect', '7006'], ['effect', '7007']]) fs.mkdirSync(path.join(home, root, id, `hash${id}`), { recursive: true });
  const w = await setup(t, { style, copies, env: { CAPCUT_CATALOGUE_DIR: cat, CAPCUT_ASSET_CACHE_DIR: cache, CAPCUT_CATALOGUE_REFRESH_SEC: '0', TMPDIR: home, TEMP: home, TMP: home } });
  w.home = home;
  if (content) { const c = sampleContent(media); content(c); w.add(draft, c, { copies, style }); }
  return w;
}
const add = (w, args) => w.call('add_sticker', { draft, asset: '7001', atSec: 0, durSec: 1, ...args });
const read = w => w.call('read_timeline', { draft, detail: 'full' });
const refuses = async (w, args, pattern) => {
  const disk = w.disk(), before = await read(w);
  await w.refuses('add_sticker', { draft, asset: '7001', atSec: 0, durSec: 1, ...args }, pattern);
  assert.deepEqual(w.disk(), disk); assert.deepEqual(await read(w), before);
};
const stickers = c => c.materials.stickers || [];
const tracks = c => c.tracks.filter(x => x.type === 'sticker');

for (const style of ['mac', 'windows']) describe(`stickers: ${style} project`, { skip }, () => {
  test('a still and an animated sticker: new track before the audio track, material and clip layout, saved to every copy', async t => {
    const w = await world(t, { style, copies: true });
    const a = await add(w, { asset: 'still star', atSec: 0.5, x: 0.25, y: -0.5, scale: 1.5 });
    assert.deepEqual([a.newTrack, a.trackIndex, a.animated, a.name], [true, 1, false, 'Still Star']);
    assert.ok(a.warnings.some(x => /UNVERIFIED/.test(x)));
    const b = await add(w, { asset: '7002', atSec: 1.5 });
    assert.deepEqual([b.newTrack, b.trackIndex, b.animated], [undefined, 1, true]);
    const c = await w.save();
    assert.deepEqual(c.tracks.map(x => x.type), ['video', 'sticker', 'audio', 'text']);
    c.tracks.forEach((tr, i) => tr.segments.forEach(s => assert.equal(s.track_render_index ?? i, i)));
    const [s, s2] = tracks(c)[0].segments, m = findMaterial(c, s.material_id);
    assert.deepEqual(m, { id: a.stickerId, type: 'sticker', resource_id: '7001', sticker_id: '7001', source_platform: 1, name: 'Still Star', path: path.join(w.home, 'effect', '7001', 'hash7001') });
    assert.deepEqual(s.target_timerange, { start: 0.5 * US, duration: US });
    assert.deepEqual([s.source_timerange, s.extra_material_refs, s.render_index, s2.render_index, s.speed, s.volume], [null, [], 14000, 14001, 1, 1]);
    assert.deepEqual(s.clip, { alpha: 1, flip: { horizontal: false, vertical: false }, rotation: 0, scale: { x: 1.5, y: 1.5 }, transform: { x: 0.25, y: -0.5 } });
    assert.deepEqual(s.uniform_scale, { on: true, value: 1 });
    const v = await w.call('validate', { draft });
    assert.equal(v.ok, true); assert.deepEqual(v.warnings.filter(x => /sticker/.test(x)), []);
    const got = await w.call('read_segment', { draft, segmentId: a.segmentId });
    assert.match(JSON.stringify(got), /"resourceId":\s*"7001"/);
  });

  test('tracks and layers: an overlap goes to a new track on top, a chosen busy or wrong track is refused', async t => {
    const w = await world(t, { style });
    const a = await add(w, {}), b = await add(w, { asset: '7002' });
    assert.equal(b.newTrack, true); assert.notEqual(a.trackIndex, b.trackIndex);
    await refuses(w, { trackIndex: a.trackIndex }, /another sticker/);
    await refuses(w, { trackIndex: 0 }, /not a sticker track/);
    await refuses(w, { trackIndex: 99 }, /no track at index 99/);
    const c = await w.save();
    assert.deepEqual(tracks(c).map(x => x.segments[0].render_index).sort(), [14000, 14001]);
    c.tracks.forEach((tr, i) => tr.segments.forEach(s => assert.equal(s.track_render_index ?? i, i)));
  });

  test('refusals change nothing: unknown, ambiguous, not downloaded, bad numbers', async t => {
    const w = await world(t, { style });
    await refuses(w, { asset: 'nothing like it' }, /no sticker/);
    await refuses(w, { asset: 'twin' }, /matches several stickers/);
    await refuses(w, { asset: 'Never Fetched' }, /not downloaded/);
    await refuses(w, { asset: ' ' }, /name or an id/);
    await refuses(w, { durSec: 0 }, /durSec|greater|positive|Too small/i);
    await refuses(w, { atSec: 1e12 }, /out of range/);
    await refuses(w, { scale: 0 }, /scale|greater|positive|Too small/i);
    await refuses(w, { x: 11 }, /x|less|Too big/i);
  });

  test('both asset caches are looked at', async t => {
    const w = await world(t, { style });
    const r = await add(w, { asset: 'Other Cache' });
    const c = await w.save();
    assert.equal(findMaterial(c, r.stickerId).path, path.join(w.home, 'artistEffect', '7006', 'hash7006'));
  });

  test('a sticker the project already has is reused as written, also from another timeline, without the catalogue', async t => {
    const own = { id: 'MAT-OWN', type: 'sticker', name: 'Kept Sticker', resource_id: '555', sticker_id: '555', path: '/made/up/555', future_field: { kept: true } };
    const w = await world(t, { style, content: c => { c.materials.stickers = [own]; } });
    const r = await add(w, { asset: 'kept sticker', atSec: 1 });
    let c = await w.save();
    assert.deepEqual(findMaterial(c, r.stickerId), { ...own, id: r.stickerId });
    assert.ok(findMaterial(c, 'MAT-OWN'));
    if (style !== 'mac') return;
    const file = w.file(`Timelines/${OTHER_ID}/draft_info.json`), bare = JSON.parse(fs.readFileSync(file, 'utf8'));
    bare.materials.stickers = [];   // only the main timeline holds it now
    fs.writeFileSync(file, JSON.stringify(bare));
    const o = await add(w, { asset: '555', timeline: OTHER_ID });
    assert.equal(o.name, 'Kept Sticker');
    const mainBefore = fs.readFileSync(w.mainFile(), 'utf8');
    await w.call('save', { draft, timeline: OTHER_ID });
    const other = JSON.parse(fs.readFileSync(w.file(`Timelines/${OTHER_ID}/draft_info.json`), 'utf8'));
    assert.equal(findMaterial(other, o.stickerId).resource_id, '555');
    assert.equal(fs.readFileSync(w.mainFile(), 'utf8'), mainBefore);
  });

  test('dryRun changes nothing; undo takes the sticker, its track and material away', async t => {
    const w = await world(t, { style });
    const before = await read(w), disk = w.disk();
    const dry = await add(w, { dryRun: true });
    assert.equal(dry.dryRun, true); assert.deepEqual(await read(w), before);
    await add(w, {});
    await w.call('undo', { draft });
    assert.deepEqual(await read(w), before); assert.deepEqual(w.disk(), disk);
  });

  test('move, trim, split, resize, keyframes, delete: the usual tools work and leave no material behind', async t => {
    const w = await world(t, { style });
    const a = await add(w, {}), id = a.segmentId;
    await w.call('move_segment', { draft, segmentId: id, atSec: 0.5 });
    await w.call('trim_segment', { draft, segmentId: id, durSec: 2 });
    await w.call('set_props', { draft, segmentId: id, posX: 0.3, posY: 0.4, scale: 2, rotation: 15, opacity: 0.5 });
    const k = await w.call('set_keyframes', { draft, segmentId: id, property: 'positionX', points: [{ timeSec: 0, value: 0 }, { timeSec: 2, value: 1 }] });
    assert.match(k.evidence, /unverified/);
    const sp = await w.call('split_segment', { draft, segmentId: id, atSec: 1.5 });
    let c = await w.save();
    const l = findSegment(c, id), r = findSegment(c, sp.right);
    assert.deepEqual([l.target_timerange, r.target_timerange], [{ start: 0.5 * US, duration: US }, { start: 1.5 * US, duration: US }]);
    assert.deepEqual([r.clip.transform, r.clip.scale, r.clip.rotation, r.clip.alpha], [{ x: 0.3, y: 0.4 }, { x: 2, y: 2 }, 15, 0.5]);
    assert.notEqual(l.material_id, r.material_id, 'each half has its own material');
    assert.equal(stickers(c).length, 2); assert.equal(r.source_timerange, null); assert.ok(r.common_keyframes.length);
    await w.call('delete_segment', { draft, segmentId: id });
    await w.call('ripple_delete', { draft, segmentId: sp.right });
    c = await w.save();
    assert.equal(stickers(c).length, 0); assert.equal(tracks(c)[0].segments.length, 0);
  });

  test('moving: only to a free sticker track, and the layer number follows the track; delete_track cleans up', async t => {
    const w = await world(t, { style });
    const a = await add(w, {}), b = await add(w, { asset: '7002' });
    const disk = w.disk(), before = await read(w);
    await w.refuses('move_segment', { draft, segmentId: a.segmentId, atSec: 0, trackIndex: 0 }, /needs a sticker track/);
    await w.refuses('move_segment', { draft, segmentId: a.segmentId, atSec: 0.5, trackIndex: b.trackIndex }, /another sticker/);
    assert.deepEqual(w.disk(), disk); assert.deepEqual(await read(w), before);
    await w.call('move_segment', { draft, segmentId: a.segmentId, atSec: 1, trackIndex: b.trackIndex });
    let c = await w.save();
    assert.equal(findSegment(c, a.segmentId).track_render_index, b.trackIndex);
    await w.call('delete_track', { draft, trackIndex: b.trackIndex, confirm: true });
    c = await w.save();
    assert.equal(stickers(c).length, 0);
  });

  test('copy_segments and copy_asset carry the sticker with fresh ids', async t => {
    const w = await world(t, { style });
    const a = await add(w, {}), b = await add(w, { asset: '7002', atSec: 1 });
    const r = await w.call('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: [a.segmentId], atSec: 2 });
    await w.call('copy_asset', { fromDraft: draft, fromSegment: b.segmentId, asset: b.stickerId, toDraft: draft, toSegment: a.segmentId });
    const c = await w.save();
    const copied = findSegment(c, r.copied[0].to);
    assert.equal(findMaterial(c, copied.material_id).resource_id, '7001');
    assert.notEqual(copied.material_id, a.stickerId);
    assert.ok(copied.render_index >= 14000);
    assert.equal(findMaterial(c, findSegment(c, a.segmentId).material_id).resource_id, '7002');
    assert.equal(findMaterial(c, a.stickerId), undefined, 'the replaced material is removed');
    assert.equal(stickers(c).length, 3);
  });

  test('copy_segments into a project with no sticker clip still layers it at 14000 or above', async t => {
    const w = await world(t, { style });
    const a = await add(w, {});
    w.add('Target', sampleContent(media), { style });
    const r = await w.call('copy_segments', { fromDraft: draft, toDraft: 'Target', segmentIds: [a.segmentId] });
    await w.call('save', { draft: 'Target' });
    assert.equal(findSegment(w.content('Target'), r.copied[0].to).render_index, 14000);
  });

  test('a Pro sticker is flagged, on a dryRun too; a free one is not', async t => {
    const w = await world(t, { style });
    for (const dryRun of [true, false]) {
      const r = await add(w, { asset: 'Paid Star', dryRun });
      assert.equal(r.isPro, true); assert.match(r.note, /Pro sticker/);
    }
    const free = await add(w, { atSec: 2 });
    assert.deepEqual([free.isPro, free.note], [undefined, undefined]);
  });

  test('a sticker that is not a clip\'s own material is listed as not copyable and refused', async t => {
    const w = await world(t, { style, content: c => {
      c.materials.stickers = [{ id: 'MAT-EXTRA', type: 'sticker', name: 'Extra', resource_id: '888' }];
      c.tracks[0].segments[0].extra_material_refs.push('MAT-EXTRA');
    } });
    w.add('Target', sampleContent(media), { style });
    const used = await w.call('list_used_assets', { draft });
    const [u, ...rest] = used.assets.filter(x => x.type === 'sticker');
    assert.equal(rest.length, 0);
    assert.equal(u.copyable, false); assert.match(u.note, /not copyable/);
    const disk = w.disk('Target');
    await w.refuses('copy_asset', { fromDraft: draft, fromSegment: u.from.segmentId, asset: 'MAT-EXTRA', toDraft: 'Target', toSegment: 'SEG-VIDEO' }, /this sticker is not copyable/);
    assert.deepEqual(w.disk('Target'), disk);
  });

  test('a shape clip on a sticker track takes no keyframes', async t => {
    const w = await world(t, { style, content: c => Object.assign(c, assetContent(media)) });
    const before = await read(w);
    await w.refuses('set_keyframes', { draft, segmentId: 'SEG-SHAPE', property: 'positionX', points: [{ timeSec: 0, value: 0 }] }, /video track only/);
    assert.deepEqual(await read(w), before);
  });

  test('a name two stickers of the project share is refused', async t => {
    const w = await world(t, { style, content: c => {
      c.materials.stickers = ['901', '902'].map(id => ({ id: `MAT-${id}`, type: 'sticker', name: 'Same Name', resource_id: id, path: `/made/up/${id}` }));
    } });
    await refuses(w, { asset: 'same name' }, /matches 2 stickers this project uses/);
  });

  test('clips stay in time order and take the track\'s attribute, when added and when moved', async t => {
    const w = await world(t, { style, content: c => {
      for (const [id, attribute] of [['TRACK-S1', 1], ['TRACK-S2', 2]]) c.tracks.push({ id, type: 'sticker', attribute, flag: 0, segments: [] });
    } });
    const [one, two] = [3, 4];
    const late = await add(w, { atSec: 2, trackIndex: one }), early = await add(w, { atSec: 0, trackIndex: one });
    let c = await w.save();
    assert.deepEqual(c.tracks[one].segments.map(s => [s.id, s.track_attribute]), [[early.segmentId, 1], [late.segmentId, 1]]);
    await w.call('move_segment', { draft, segmentId: late.segmentId, atSec: 2, trackIndex: two });
    c = await w.save();
    assert.equal(findSegment(c, late.segmentId).track_attribute, 2);
  });

  test('validate names a missing and an unused sticker', async t => {
    const w = await world(t, { style, content: c => {
      c.materials.stickers = [{ id: 'MAT-LOOSE', type: 'sticker', name: 'Loose' }];
      c.tracks.push({ id: 'TRACK-S', type: 'sticker', attribute: 0, flag: 0, segments: [{ ...c.tracks[0].segments[0], id: 'SEG-BROKEN', material_id: 'GONE', extra_material_refs: [] }] });
    } });
    const v = await w.call('validate', { draft });
    assert.ok(v.warnings.some(x => /SEG-BROKEN names the material GONE/.test(x)));
    assert.ok(v.warnings.some(x => /sticker MAT-LOOSE .* used by no clip/.test(x)));
  });
});
