// capcut_set_animation / capcut_clear_animation: in, out and combo animations on video and image clips
// (text clips: text-animation.test.js).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, findSegment, findMaterial, media } from './helpers/harness.js';
import { US, sampleContent } from './helpers/fixtures.js';
import { SQLITE, asset, byCategory, writeCatalogue } from './helpers/catalogue.js';
import { unreferencedMaterials } from '../src/core.js';

const skip = SQLITE ? false : 'the sqlite3 command line tool is not installed';
const draft = 'Sample';
// invented catalogue: video animations (effect_type 13, sub_type 1 in / 2 out / 3 combo), a text animation (18) and an effect
const CATALOGUE = [byCategory('anim', asset('7001', 'Wobble In', 13, { subType: 1 }), asset('7002', 'Wobble Out', 13, { subType: 2 }), asset('7003', 'Spin Combo', 13, { subType: 3 }),
  asset('7004', 'Slow In', 13, { subType: 1 }), asset('7005', 'Pro Out', 13, { subType: 2, vip: true }), asset('7006', 'Text Pop', 18, { subType: 1 }), asset('7007', 'Blurry Effect', 7), asset('7008', 'Never Fetched', 13, { subType: 1 }),
  asset('7101', 'Twin', 13, { subType: 1 }), asset('7102', 'Twin', 13, { subType: 1 }))];
// the asset cache: 7001 with a default length of 0.8 s, 7002 with 0.5 s, 7003 with 3 s (longer than the 2 s video), 7004 with none, 7005 with 0.4 s
const CACHED = { 7001: 0.8, 7002: 0.5, 7003: 3, 7004: null, 7005: 0.4, 7101: 1, 7102: 1 };

async function world(t, { style = 'mac', content, boxed } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-anim-test-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cat = path.join(home, 'ressdk_db'), cache = boxed ? path.join(home, 'Movies/CapCut/User Data/Cache/effect') : path.join(home, 'effect');
  fs.mkdirSync(cat); fs.mkdirSync(cache, { recursive: true });
  if (boxed) fs.mkdirSync(path.join(home, 'Library/Containers/com.lemon.lvoverseas/Data/Movies/CapCut'), { recursive: true });
  await writeCatalogue(cat, '100', { main: CATALOGUE });
  for (const [id, dur] of Object.entries(CACHED)) {
    const dir = path.join(cache, id, `hash${id}`); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), '{}');
    if (dur != null) fs.writeFileSync(path.join(dir, 'extra.json'), JSON.stringify({ setting: { animation_duration: dur } }));
  }
  const w = await setup(t, { style, env: { CAPCUT_CATALOGUE_DIR: cat, CAPCUT_ASSET_CACHE_DIR: cache, CAPCUT_CATALOGUE_REFRESH_SEC: '0', TMPDIR: home, TEMP: home, TMP: home, HOME: home, USERPROFILE: home } });
  if (content) w.add('Sample', content(w), { style });
  w.cache = cache;
  return w;
}
const anims = (c, segId) => {
  const s = findSegment(c, segId);
  return (s.extra_material_refs || []).map(id => findMaterial(c, id)).filter(m => m?.type === 'sticker_animation').flatMap(m => m.animations);
};
const set = (w, args) => w.call('set_animation', { draft, ...args });
// a refused call changes nothing: not the files, not the session, and it leaves no undo step
const refuses = async (w, tool, args, pattern) => {
  const disk = w.disk(), look = () => w.call('read_timeline', { draft, detail: 'full' }), before = await look();
  await w.refuses(tool, { draft, ...args }, pattern);
  assert.deepEqual(w.disk(), disk); assert.deepEqual(await look(), before);
};

for (const style of ['mac', 'windows']) describe(`set_animation: ${style} project`, { skip }, () => {
  test('an in animation: its own default length, the real field layout, saved to every copy', async t => {
    const w = await world(t, { style });
    const r = await set(w, { segmentId: 'SEG-VIDEO', kind: 'in', asset: 'wobble in' });
    assert.deepEqual([r.changed, r.startSec, r.durSec, r.downloaded], [true, 0, 0.8, true]);
    const c = await w.save();
    const [a] = anims(c, 'SEG-VIDEO');
    assert.deepEqual([a.type, a.start, a.duration, a.id, a.resource_id, a.name, a.platform, a.panel, a.material_type, a.third_resource_id, a.source_platform], ['in', 0, 0.8 * US, '7001', '7001', 'Wobble In', 'all', 'video', 'video', '0', 1]);
    assert.equal(a.path, path.join(w.cache, '7001', 'hash7001'));
    const refs = findSegment(c, 'SEG-VIDEO').extra_material_refs;
    assert.equal(findMaterial(c, refs[refs.indexOf('CANVAS-VIDEO') + 1]).type, 'sticker_animation', 'listed right after the canvas, as CapCut does');
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('validate', { draft })).ok, true);
    const seg = await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' });
    assert.deepEqual(seg.segment.extras.find(e => e.kind === 'animation').animations, [{ type: 'in', name: 'Wobble In', startSec: 0, durSec: 0.8 }]);
  });

  test('an out animation ends with the clip; an image clip works too; an explicit length wins', async t => {
    const w = await world(t, { style });
    const r = await set(w, { segmentId: 'SEG-VIDEO', kind: 'out', asset: '7002', durSec: 0.75 });
    assert.deepEqual([r.startSec, r.durSec], [1.25, 0.75]);
    await set(w, { segmentId: 'SEG-IMAGE', kind: 'out', asset: 'Wobble Out' });
    const c = await w.save();
    assert.deepEqual([anims(c, 'SEG-VIDEO')[0].start, anims(c, 'SEG-VIDEO')[0].duration], [1.25 * US, 0.75 * US]);
    const [b] = anims(c, 'SEG-IMAGE');
    assert.deepEqual([b.type, b.start, b.duration, b.material_type], ['out', 0.5 * US, 0.5 * US, 'photo']);
  });

  test('in plus out can never exceed the clip: refused when asked for, cut when it is only a default', async t => {
    const w = await world(t, { style });
    await set(w, { segmentId: 'SEG-VIDEO', kind: 'in', asset: '7001', durSec: 1.5 });
    await refuses(w, 'set_animation', { segmentId: 'SEG-VIDEO', kind: 'out', asset: '7002', durSec: 0.6 }, /at most 0\.5s fits/);
    await w.call('undo', { draft });                                       // (the refused call left nothing; this undoes the "in")
    await set(w, { segmentId: 'SEG-VIDEO', kind: 'in', asset: '7001', durSec: 1.8 });
    const r = await set(w, { segmentId: 'SEG-VIDEO', kind: 'out', asset: '7002' });   // default 0.5 s, only 0.2 s left
    assert.deepEqual([r.durSec, r.startSec, r.defaultLength], [0.2, 1.8, 'cut to fit the clip']);
    const c = await w.save();
    const [i, o] = anims(c, 'SEG-VIDEO');
    assert.ok(i.duration + o.duration <= 2 * US && o.start + o.duration === 2 * US);
    await refuses(w, 'set_animation', { segmentId: 'SEG-VIDEO', kind: 'in', asset: '7001', durSec: 2.1 }, /longer than the clip|at most/);
    await set(w, { segmentId: 'SEG-VIDEO', kind: 'in', asset: '7001', durSec: 1.8 });      // same again: nothing to do
  });

  test('a default longer than the clip is cut; a combo needs its own length to fit', async t => {
    const w = await world(t, { style });
    const r = await set(w, { segmentId: 'SEG-VIDEO', kind: 'combo', asset: 'Spin Combo' });
    assert.deepEqual([r.durSec, r.defaultLength], [2, 'cut to fit the clip']);
    await refuses(w, 'set_animation', { segmentId: 'SEG-IMAGE', kind: 'combo', asset: '7003', durSec: 1.5 }, /longer than the clip/);
    assert.equal(anims(await w.save(), 'SEG-VIDEO')[0].type, 'group');
  });

  test('a combo replaces in and out, and an in or out replaces the combo; the same kind is replaced', async t => {
    const w = await world(t, { style });
    await set(w, { segmentId: 'SEG-VIDEO', kind: 'in', asset: '7001' });
    await set(w, { segmentId: 'SEG-VIDEO', kind: 'out', asset: '7002' });
    const r = await set(w, { segmentId: 'SEG-VIDEO', kind: 'combo', asset: '7003', durSec: 1 });
    assert.deepEqual(r.removed, ['in', 'out']);
    assert.deepEqual(anims(await w.save(), 'SEG-VIDEO').map(a => a.type), ['group']);
    const r2 = await set(w, { segmentId: 'SEG-VIDEO', kind: 'in', asset: '7004' });
    assert.deepEqual([r2.removed, r2.durSec], [['combo'], 1]);
    const r3 = await set(w, { segmentId: 'SEG-VIDEO', kind: 'in', asset: '7001', durSec: 0.4 });
    assert.equal(r3.replaced, 'Slow In');
    const c = await w.save();
    assert.deepEqual(anims(c, 'SEG-VIDEO').map(a => [a.type, a.name, a.duration]), [['in', 'Wobble In', 0.4 * US]]);
    assert.deepEqual(unreferencedMaterials(c), []);
  });

  test('clear removes one kind or all, keeps the empty entry as CapCut does, and is one undo step', async t => {
    const w = await world(t, { style });
    await set(w, { segmentId: 'SEG-VIDEO', kind: 'in', asset: '7001' });
    await set(w, { segmentId: 'SEG-VIDEO', kind: 'out', asset: '7002' });
    const r = await w.call('clear_animation', { draft, segmentId: 'SEG-VIDEO', kind: 'in' });
    assert.deepEqual(r.removed, [{ kind: 'in', name: 'Wobble In' }]);
    assert.deepEqual(anims(await w.save(), 'SEG-VIDEO').map(a => a.type), ['out']);
    await w.call('clear_animation', { draft, segmentId: 'SEG-VIDEO' });
    const c = await w.save();
    assert.deepEqual(anims(c, 'SEG-VIDEO'), []);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('clear_animation', { draft, segmentId: 'SEG-VIDEO' })).changed, false);
    assert.equal((await w.call('clear_animation', { draft, segmentId: 'SEG-IMAGE' })).changed, false);
    // undo: one step each
    await set(w, { segmentId: 'SEG-VIDEO', kind: 'in', asset: '7001' });
    await w.call('clear_animation', { draft, segmentId: 'SEG-VIDEO' });
    assert.equal((await w.call('undo', { draft })).undid, 'clear_animation');
    assert.equal((await w.call('undo', { draft })).undid, 'set_animation');
    assert.equal((await w.call('undo', { draft })).undone, false);
    assert.deepEqual(anims(await w.save(), 'SEG-VIDEO'), []);
  });

  test('a clip with no animation entry gets one; others stay untouched', async t => {
    const w = await world(t, { style });
    const before = await w.save();
    assert.equal(findSegment(before, 'SEG-IMAGE').extra_material_refs.length, 2);
    await set(w, { segmentId: 'SEG-IMAGE', kind: 'in', asset: '7001', durSec: 0.5 });
    const c = await w.save();
    assert.equal(findSegment(c, 'SEG-IMAGE').extra_material_refs.length, 3);
    assert.deepEqual(findSegment(c, 'SEG-VIDEO'), findSegment(before, 'SEG-VIDEO'));
    assert.deepEqual(findSegment(c, 'SEG-TEXT'), findSegment(before, 'SEG-TEXT'));
    assert.deepEqual(c.materials.videos, before.materials.videos);
  });

  test('an animation entry shared with another clip is copied, never changed for both', async t => {
    const w = await world(t, { style, content: () => {
      const c = sampleContent(media);
      c.materials.material_animations.push({ id: 'ANIM-SHARED', type: 'sticker_animation', multi_language_current: 'none', animations: [{ id: '7001', type: 'in', start: 0, duration: 0.5 * US, name: 'Wobble In', resource_id: '7001', path: 'x' }] });
      for (const id of ['SEG-VIDEO', 'SEG-IMAGE']) findSegment(c, id).extra_material_refs.push('ANIM-SHARED');
      return c;
    } });
    await set(w, { segmentId: 'SEG-VIDEO', kind: 'out', asset: '7002', durSec: 0.5 });
    await w.call('clear_animation', { draft, segmentId: 'SEG-IMAGE', kind: 'in' });
    const c = await w.save();
    assert.deepEqual(anims(c, 'SEG-VIDEO').map(a => a.type), ['in', 'out']);
    assert.deepEqual(anims(c, 'SEG-IMAGE'), []);
    const mine = findSegment(c, 'SEG-VIDEO').extra_material_refs;
    assert.ok(!mine.includes('ANIM-SHARED'), 'the video got its own copy');
    assert.ok(findSegment(c, 'SEG-IMAGE').extra_material_refs.includes('ANIM-SHARED'), 'the image keeps the original (now emptied, nothing else uses it)');
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('an animation this project already uses is reused as written, even when CapCut has not downloaded it', async t => {
    const w = await world(t, { style, content: () => {
      const c = sampleContent(media);
      c.materials.material_animations.push({ id: 'ANIM-V', type: 'sticker_animation', multi_language_current: 'none', animations: [{ id: '9901', type: 'in', start: 0, duration: 0.7 * US, name: 'Reused Spin', resource_id: '9901', category_id: 'C9', category_name: 'Mine', path: '/old/cache/9901/h', platform: 'all', request_id: 'R' }] });
      findSegment(c, 'SEG-VIDEO').extra_material_refs.push('ANIM-V');
      return c;
    } });
    const r = await set(w, { segmentId: 'SEG-IMAGE', kind: 'in', asset: 'reused spin', durSec: 0.6 });
    assert.equal(r.from, 'this project');
    const [a] = anims(await w.save(), 'SEG-IMAGE');
    assert.deepEqual([a.category_id, a.category_name, a.path, a.request_id, a.duration], ['C9', 'Mine', '/old/cache/9901/h', 'R', 0.6 * US]);
  });

  test('refusals change nothing: text, audio, text animations, wrong kind, unknown, ambiguous, not downloaded, bad length', async t => {
    const w = await world(t, { style });
    await refuses(w, 'set_animation', { segmentId: 'SEG-TEXT', kind: 'in', asset: '7001' }, /video animation; only text animations work on text clips/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-AUDIO', kind: 'in', asset: '7001' }, /an audio clip/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-VIDEO', kind: 'in', asset: 'Text Pop' }, /text animation/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-VIDEO', kind: 'in', asset: 'Blurry Effect' }, /no in animation/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-VIDEO', kind: 'out', asset: 'Wobble In' }, /is an in animation, not out/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-VIDEO', kind: 'in', asset: 'No Such Thing' }, /no in animation/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-VIDEO', kind: 'in', asset: 'Twin' }, /matches several.*7101.*7102/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-VIDEO', kind: 'in', asset: 'Never Fetched' }, /not downloaded.*allowMissing/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-VIDEO', kind: 'in', asset: '7001', durSec: -1 }, /./);
    await refuses(w, 'set_animation', { segmentId: 'SEG-VIDEO', kind: 'sideways', asset: '7001' }, /./);
    await refuses(w, 'set_animation', { segmentId: 'NOPE', kind: 'in', asset: '7001' }, /segment not found/);
  });

  test('allowMissing writes an animation CapCut has not downloaded, and says so; Pro is flagged', async t => {
    const w = await world(t, { style });
    const r = await set(w, { segmentId: 'SEG-VIDEO', kind: 'in', asset: 'Never Fetched', allowMissing: true, durSec: 1 });
    assert.equal(r.downloaded, false); assert.match(r.warning, /not downloaded/);
    const [a] = anims(await w.save(), 'SEG-VIDEO');
    assert.deepEqual([a.id, a.path, a.duration], ['7008', '', US]);
    const p = await set(w, { segmentId: 'SEG-VIDEO', kind: 'out', asset: 'Pro Out' });
    assert.equal(p.isPro, true);
  });

  test('the new entry is listed right after the canvas even when the canvas is not last', async t => {
    const w = await world(t, { style, content: () => { const c = sampleContent(media); findSegment(c, 'SEG-IMAGE').extra_material_refs = ['SPEED-IMAGE', 'CANVAS-IMAGE', 'BEATS-AUDIO']; return c; } });
    await set(w, { segmentId: 'SEG-IMAGE', kind: 'in', asset: '7001', durSec: 0.5 });
    const refs = findSegment(await w.save(), 'SEG-IMAGE').extra_material_refs;
    assert.deepEqual([refs[0], refs[1], refs[3]], ['SPEED-IMAGE', 'CANVAS-IMAGE', 'BEATS-AUDIO']);
    assert.equal(refs.length, 4);
  });

  test('validate warns when an out no longer ends with its clip, even if the total still fits', async t => {
    const w = await world(t, { style });
    await set(w, { segmentId: 'SEG-VIDEO', kind: 'out', asset: '7002', durSec: 0.5 });
    await w.call('trim_segment', { draft, segmentId: 'SEG-VIDEO', durSec: 1.5 });
    assert.match((await w.call('validate', { draft })).warnings.join('\n'), /out animation does not end with the clip/);
  });

  test('a length that rounds to under a microsecond is refused; a compound clip is refused', async t => {
    const w = await world(t, { style, content: () => {
      const c = sampleContent(media);
      c.materials.drafts = [{ id: 'COMP-1', type: 'draft' }];
      findSegment(c, 'SEG-IMAGE').material_id = 'COMP-1';
      return c;
    } });
    await refuses(w, 'set_animation', { segmentId: 'SEG-VIDEO', kind: 'in', asset: '7001', durSec: 1e-9 }, /positive|durSec/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-IMAGE', kind: 'in', asset: '7001' }, /compound clip/);
  });

  test('an id with path characters never reaches the cache; with several version folders the newest is used', async t => {
    const w = await world(t, { style, content: () => {
      const c = sampleContent(media);
      c.materials.material_animations.push({ id: 'ANIM-V', type: 'sticker_animation', animations: [{ id: '../7001', type: 'in', start: 0, duration: 0.3 * US, name: 'Odd Id', resource_id: '../7001', path: 'kept' }] });
      findSegment(c, 'SEG-VIDEO').extra_material_refs.push('ANIM-V');
      return c;
    } });
    const r = await set(w, { segmentId: 'SEG-IMAGE', kind: 'in', asset: 'Odd Id' });
    assert.deepEqual([r.downloaded, r.durSec], [false, 0.3]);                       // 7001's 0.8 s default was not read
    const old = path.join(w.cache, '7004', 'hash7004'), fresh = path.join(w.cache, '7004', 'newer');
    fs.mkdirSync(fresh); fs.writeFileSync(path.join(fresh, 'extra.json'), JSON.stringify({ setting: { animation_duration: 0.4 } }));
    fs.utimesSync(old, new Date(2020, 1, 1), new Date(2020, 1, 1));
    const r2 = await set(w, { segmentId: 'SEG-VIDEO', kind: 'out', asset: 'Slow In' }).catch(() => null);
    assert.equal(r2, null);                                                         // Slow In is an "in", not an out
    const r3 = await set(w, { segmentId: 'SEG-VIDEO', kind: 'in', asset: 'Slow In' });
    assert.equal(r3.durSec, 0.4);
    assert.equal(anims(await w.save(), 'SEG-VIDEO')[0].path, fresh);
  });

  test('on macOS the path is written in CapCut\'s container form when that folder exists', async t => {
    const w = await world(t, { style, boxed: true });
    await set(w, { segmentId: 'SEG-VIDEO', kind: 'in', asset: '7001' });
    const [a] = anims(await w.save(), 'SEG-VIDEO');
    assert.match(a.path, /\/Library\/Containers\/com\.lemon\.lvoverseas\/Data\/Movies\/CapCut\/User Data\/Cache\/effect\/7001\/hash7001$/);
  });

  test('after a trim the animations no longer fit; validate says so, and setting one again fixes it', async t => {
    const w = await world(t, { style });
    await set(w, { segmentId: 'SEG-VIDEO', kind: 'in', asset: '7001', durSec: 1 });
    await set(w, { segmentId: 'SEG-VIDEO', kind: 'out', asset: '7002', durSec: 0.5 });
    assert.deepEqual((await w.call('validate', { draft })).warnings.filter(x => /animation/.test(x)), []);
    await w.call('trim_segment', { draft, segmentId: 'SEG-VIDEO', durSec: 1.2 });
    assert.match((await w.call('validate', { draft })).warnings.join('\n'), /animations last 1\.5s but the clip is 1\.2s/);
    await set(w, { segmentId: 'SEG-VIDEO', kind: 'in', asset: '7001', durSec: 0.6 });
    await set(w, { segmentId: 'SEG-VIDEO', kind: 'out', asset: '7002', durSec: 0.5 });
    assert.deepEqual((await w.call('validate', { draft })).warnings.filter(x => /animation/.test(x)), []);
  });

  test('a split gives each half its own copy of the animations', async t => {
    const w = await world(t, { style });
    await set(w, { segmentId: 'SEG-VIDEO', kind: 'in', asset: '7001', durSec: 0.5 });
    await w.call('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 1 });
    const c = await w.save();
    const ids = c.tracks[0].segments.filter(s => s.material_id === 'MAT-VIDEO').map(s => s.extra_material_refs.find(r => findMaterial(c, r)?.type === 'sticker_animation'));
    assert.equal(ids.length, 2); assert.notEqual(ids[0], ids[1]);
    assert.deepEqual(unreferencedMaterials(c), []);
  });
});

