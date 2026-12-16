// capcut_set_animation / capcut_clear_animation on text clips: in, out and loop, one clip or all captions of a track (CC-085).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, findSegment, findMaterial, media } from './helpers/harness.js';
import { US, OTHER_ID, sampleContent } from './helpers/fixtures.js';
import { SQLITE, asset, byCategory, writeCatalogue } from './helpers/catalogue.js';
import { unreferencedMaterials } from '../src/core.js';

const skip = SQLITE ? false : 'the sqlite3 command line tool is not installed';
const draft = 'Sample';
// invented catalogue: text animations (effect_type 18, sub_type 1 in / 2 out / 3 loop / 4 caption) and one video animation
const CATALOGUE = [byCategory('anim', asset('8001', 'Type In', 18, { subType: 1 }), asset('8002', 'Fade Away', 18, { subType: 2 }), asset('8003', 'Wiggle', 18, { subType: 3 }),
  asset('8004', 'Karaoke', 18, { subType: 4 }), asset('8005', 'Unfetched', 18, { subType: 1 }), asset('7001', 'Wobble In', 13, { subType: 1 }))];
const CACHED = { 8001: 0.3, 8002: 0.4, 8003: 0.2, 8004: null, 7001: 0.8 };   // default lengths in seconds

async function world(t, { style = 'mac', content } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-textanim-test-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cat = path.join(home, 'ressdk_db'), cache = path.join(home, 'effect');
  fs.mkdirSync(cat); fs.mkdirSync(cache);
  await writeCatalogue(cat, '100', { main: CATALOGUE });
  for (const [id, dur] of Object.entries(CACHED)) {
    const dir = path.join(cache, id, `hash${id}`); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), '{}');
    if (dur != null) fs.writeFileSync(path.join(dir, 'extra.json'), JSON.stringify({ setting: { animation_duration: dur } }));
  }
  const w = await setup(t, { style, env: { CAPCUT_CATALOGUE_DIR: cat, CAPCUT_ASSET_CACHE_DIR: cache, CAPCUT_CATALOGUE_REFRESH_SEC: '0', TMPDIR: home, TEMP: home, TMP: home, HOME: home, USERPROFILE: home } });
  if (content) w.add('Sample', content(), { style });
  w.cache = cache;
  return w;
}
// sampleContent with three captions on the text track (1 s, 0.5 s, 2 s) that all list ONE shared empty animation entry
function captions() {
  const c = sampleContent(media), track = c.tracks[2], first = track.segments[0];
  const more = (n, start, dur) => {
    c.materials.texts.push({ ...structuredClone(c.materials.texts[0]), id: `MAT-TEXT${n}` });
    track.segments.push({ ...structuredClone(first), id: `SEG-TEXT${n}`, material_id: `MAT-TEXT${n}`, target_timerange: { start: start * US, duration: dur * US } });
  };
  more(2, 1.5, 0.5); more(3, 2, 2);
  return c;
}
const CAPTIONS = ['SEG-TEXT', 'SEG-TEXT2', 'SEG-TEXT3'];
const anims = (c, segId) => (findSegment(c, segId).extra_material_refs || []).map(id => findMaterial(c, id)).filter(m => m?.type === 'sticker_animation').flatMap(m => m.animations);
const shape = (c, segId) => anims(c, segId).map(a => [a.type, a.start / US, a.duration / US]);
const set = (w, args) => w.call('set_animation', { draft, ...args });
const clear = (w, args) => w.call('clear_animation', { draft, ...args });
const look = w => w.call('read_timeline', { draft, detail: 'full' });
const refuses = async (w, tool, args, pattern) => {
  const disk = w.disk(), before = await look(w);
  await w.refuses(tool, { draft, ...args }, pattern);
  assert.deepEqual(w.disk(), disk); assert.deepEqual(await look(w), before);
};

for (const style of ['mac', 'windows']) describe(`text animations: ${style} project`, { skip }, () => {
  test('in, out and loop live together; the loop runs from the start up to the out', async t => {
    const w = await world(t, { style });
    const loop = await set(w, { segmentId: 'SEG-TEXT', kind: 'loop', asset: 'wiggle' });
    assert.deepEqual([loop.changed, loop.startSec, loop.durSec], [true, 0, 1]);
    assert.match(loop.warnings.join(' '), /UNVERIFIED.*start of the clip to the start of the out/);
    const out = await set(w, { segmentId: 'SEG-TEXT', kind: 'out', asset: '8002' });
    assert.deepEqual([out.startSec, out.durSec], [0.6, 0.4]);
    assert.match(out.warnings.join(' '), /UNVERIFIED/);
    assert.deepEqual(shape(await w.save(), 'SEG-TEXT'), [['out', 0.6, 0.4], ['loop', 0, 0.6]]);
    await set(w, { segmentId: 'SEG-TEXT', kind: 'in', asset: 'Type In' });
    const c = await w.save();
    assert.deepEqual(shape(c, 'SEG-TEXT'), [['in', 0, 0.3], ['out', 0.6, 0.4], ['loop', 0, 0.6]]);
    const [a] = anims(c, 'SEG-TEXT');
    assert.deepEqual([a.id, a.resource_id, a.name, a.platform, a.panel, a.material_type, a.source_platform, a.path], ['8001', '8001', 'Type In', 'all', '', 'sticker', 1, path.join(w.cache, '8001', 'hash8001')]);
    assert.deepEqual(findSegment(c, 'SEG-TEXT').extra_material_refs, ['ANIM-TEXT'], 'the clip keeps its own entry');
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.deepEqual((await w.call('validate', { draft })).warnings.filter(x => /animation/.test(x)), [], 'the loop does not count against in + out');
    const read = await w.call('read_segment', { draft, segmentId: 'SEG-TEXT' });
    assert.deepEqual(read.segment.extras.find(e => e.kind === 'animation').animations.map(x => x.type), ['in', 'out', 'loop']);
  });

  test('change and remove: the same kind is replaced; only the out takes time from the loop', async t => {
    const w = await world(t, { style });
    await set(w, { segmentId: 'SEG-TEXT', kind: 'in', asset: '8001' });
    await set(w, { segmentId: 'SEG-TEXT', kind: 'loop', asset: '8003' });
    assert.equal((await set(w, { segmentId: 'SEG-TEXT', kind: 'loop', asset: '8003' })).changed, false);
    await set(w, { segmentId: 'SEG-TEXT', kind: 'in', asset: '8001', durSec: 0.7 });
    assert.deepEqual(shape(await w.save(), 'SEG-TEXT'), [['in', 0, 0.7], ['loop', 0, 1]]);
    await set(w, { segmentId: 'SEG-TEXT', kind: 'out', asset: '8002', durSec: 0.1 });
    assert.deepEqual(shape(await w.save(), 'SEG-TEXT'), [['in', 0, 0.7], ['out', 0.9, 0.1], ['loop', 0, 0.9]]);
    assert.deepEqual((await clear(w, { segmentId: 'SEG-TEXT', kind: 'in' })).removed, [{ kind: 'in', name: 'Type In' }]);
    assert.deepEqual(shape(await w.save(), 'SEG-TEXT'), [['out', 0.9, 0.1], ['loop', 0, 0.9]]);
    await clear(w, { segmentId: 'SEG-TEXT', kind: 'out' });
    assert.deepEqual(shape(await w.save(), 'SEG-TEXT'), [['loop', 0, 1]]);
    await clear(w, { segmentId: 'SEG-TEXT' });
    const c = await w.save();
    assert.deepEqual(anims(c, 'SEG-TEXT'), []);
    assert.deepEqual(findSegment(c, 'SEG-TEXT').extra_material_refs, ['ANIM-TEXT']);
    assert.equal((await clear(w, { segmentId: 'SEG-TEXT' })).changed, false);
  });

  test('in plus out must fit; a loop takes no length; an out filling the clip leaves it none, and says so', async t => {
    const w = await world(t, { style });
    await set(w, { segmentId: 'SEG-TEXT', kind: 'in', asset: '8001', durSec: 0.8 });
    await refuses(w, 'set_animation', { segmentId: 'SEG-TEXT', kind: 'out', asset: '8002', durSec: 0.3 }, /at most 0\.2s fits/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-TEXT', kind: 'loop', asset: '8003', durSec: 0.1 }, /loop animation has no length of its own.*leave out durSec/);
    const out = await set(w, { segmentId: 'SEG-TEXT', kind: 'out', asset: '8002' });
    assert.deepEqual([out.durSec, out.defaultLength], [0.2, 'cut to fit the clip']);
    assert.equal((await set(w, { segmentId: 'SEG-TEXT', kind: 'loop', asset: '8003' })).durSec, 0.8, 'in + out filling the clip do not stop a loop');
    await clear(w, { segmentId: 'SEG-TEXT' });
    await set(w, { segmentId: 'SEG-TEXT', kind: 'loop', asset: '8003' });
    assert.doesNotMatch((await set(w, { segmentId: 'SEG-TEXT', kind: 'out', asset: '8002', durSec: 0.5 })).warnings.join(' '), /no time/);
    for (const args of [{ segmentId: 'SEG-TEXT' }, { trackIndex: 2 }]) {
      const full = await set(w, { ...args, kind: 'out', asset: '8002', durSec: 1, dryRun: true });
      assert.match(full.warnings.join(' '), /leaves the loop animation no time/);
    }
    assert.match((await set(w, { segmentId: 'SEG-TEXT', kind: 'out', asset: '8002', durSec: 1 })).warnings.join(' '), /no time/);
    assert.match((await w.call('validate', { draft })).warnings.join('\n'), /leaves no time for the loop/);
    await clear(w, { segmentId: 'SEG-TEXT', kind: 'loop' });
    await refuses(w, 'set_animation', { segmentId: 'SEG-TEXT', kind: 'loop', asset: '8003' }, /already filled by its out/);
  });

  test('a caption animation blocks in, out and loop until everything is cleared', async t => {
    const w = await world(t, { style, content: () => {
      const c = sampleContent(media);
      c.materials.material_animations[0].animations = [{ id: '8004', type: 'caption', start: 0, duration: US, name: 'Karaoke', resource_id: '8004' }];
      return c;
    } });
    for (const [kind, id] of [['in', '8001'], ['out', '8002'], ['loop', '8003']]) await refuses(w, 'set_animation', { segmentId: 'SEG-TEXT', kind, asset: id }, /has a caption animation/);
    assert.equal((await clear(w, { segmentId: 'SEG-TEXT', kind: 'in' })).changed, false);
    assert.equal((await clear(w, { segmentId: 'SEG-TEXT' })).changed, true);
    assert.equal((await set(w, { segmentId: 'SEG-TEXT', kind: 'in', asset: '8001' })).changed, true);
  });

  test('a new caption from add_text, SRT import or auto captions path starts with no animations', async t => {
    const w = await world(t, { style });
    await set(w, { segmentId: 'SEG-TEXT', kind: 'in', asset: '8001' });
    await set(w, { segmentId: 'SEG-TEXT', kind: 'out', asset: '8002' });
    const added = await w.call('add_text', { draft, text: 'New words', atSec: 3, durSec: 0.2 });
    const srt = path.join(w.drafts, '..', 'cues.srt');
    fs.writeFileSync(srt, '1\n00:00:04,000 --> 00:00:04,300\nFirst cue\n');
    await w.call('import_captions', { draft, file: srt });
    const c = await w.save();
    const fresh = c.tracks.flatMap(x => x.segments).filter(s => s.id !== 'SEG-TEXT' && c.materials.texts.some(m => m.id === s.material_id));
    assert.equal(fresh.length, 2); assert.ok(fresh.some(s => s.id === added.segmentId));
    for (const s of fresh) {
      assert.deepEqual(anims(c, s.id), []);
      assert.equal(findSegment(c, s.id).extra_material_refs.filter(id => findMaterial(c, id)?.type === 'sticker_animation').length, 1);
    }
    assert.equal(anims(c, 'SEG-TEXT').length, 2, 'the template keeps its own');
    assert.deepEqual((await w.call('validate', { draft })).warnings.filter(x => /animation/.test(x)), []);
  });

  test('refusals: video animations, combo, loop on video, caption animations, not downloaded, templates, wrong targets', async t => {
    const w = await world(t, { style });
    await refuses(w, 'set_animation', { segmentId: 'SEG-TEXT', kind: 'in', asset: 'Wobble In' }, /video animation; only text animations/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-VIDEO', kind: 'in', asset: 'Type In' }, /text animation; only video/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-TEXT', kind: 'combo', asset: '8001' }, /text clips have in, out and loop animations, not combo/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-VIDEO', kind: 'loop', asset: '7001' }, /in, out and combo animations, not loop/);
    await refuses(w, 'clear_animation', { segmentId: 'SEG-VIDEO', kind: 'loop' }, /not loop/);
    await refuses(w, 'clear_animation', { segmentId: 'SEG-TEXT', kind: 'combo' }, /not combo/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-TEXT', kind: 'in', asset: 'Karaoke' }, /is a caption animation, not in/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-TEXT', kind: 'in', asset: 'Unfetched' }, /not downloaded.*allowMissing/);
    await refuses(w, 'set_animation', { kind: 'in', asset: '8001' }, /either segmentId .* or trackIndex/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-TEXT', trackIndex: 2, kind: 'in', asset: '8001' }, /either segmentId .* or trackIndex/);
    await refuses(w, 'set_animation', { trackIndex: 0, kind: 'in', asset: '8001' }, /is a video track/);
    await refuses(w, 'set_animation', { trackIndex: 9, kind: 'in', asset: '8001' }, /no track/);
    const r = await set(w, { segmentId: 'SEG-TEXT', kind: 'in', asset: 'Unfetched', allowMissing: true });
    assert.equal(r.downloaded, false); assert.match(r.warning, /not downloaded/);
    w.add('Sample', (() => { const c = sampleContent(media); c.materials.texts[0].combo_info = { text_templates: [{ id: 'X' }] }; return c; })(), { style });
    await w.call('discard', { draft });
    await refuses(w, 'set_animation', { segmentId: 'SEG-TEXT', kind: 'in', asset: '8001' }, /text template/);
  });

  test('all captions of a track: one undo step, each clip its own copy of a shared entry, defaults cut per clip', async t => {
    const w = await world(t, { style, content: captions });
    await set(w, { segmentId: 'SEG-TEXT3', kind: 'loop', asset: '8003' });
    await refuses(w, 'set_animation', { trackIndex: 2, kind: 'combo', asset: '8001' }, /text clips have in, out and loop animations, not combo/);
    const r = await set(w, { trackIndex: 2, kind: 'in', asset: 'Type In' });
    assert.deepEqual([r.clips, r.clipsChanged, r.results.map(x => x.durSec)], [3, 3, [0.3, 0.3, 0.3]]);
    let c = await w.save();
    assert.deepEqual(CAPTIONS.map(id => shape(c, id)), [[['in', 0, 0.3]], [['in', 0, 0.3]], [['in', 0, 0.3], ['loop', 0, 2]]]);
    assert.equal(new Set(CAPTIONS.map(id => findSegment(c, id).extra_material_refs[0])).size, 3);
    assert.deepEqual(unreferencedMaterials(c), []);
    const out = await set(w, { trackIndex: 2, kind: 'out', asset: '8002' });
    assert.deepEqual(out.results.map(x => [x.startSec, x.durSec]), [[0.6, 0.4], [0.3, 0.2], [1.6, 0.4]]);
    const gone = await clear(w, { trackIndex: 2, kind: 'loop' });
    assert.deepEqual([gone.clips, gone.clipsChanged], [3, 1]);
    assert.equal((await w.call('undo', { draft })).undid, 'clear_animation');
    assert.equal((await w.call('undo', { draft })).undid, 'set_animation');
    c = await w.save();
    assert.deepEqual(CAPTIONS.map(id => anims(c, id).map(a => a.type)), [['in'], ['in'], ['in', 'loop']]);
  });

  test('one refusing caption changes nothing, and is named', async t => {
    const w = await world(t, { style, content: captions });
    await refuses(w, 'set_animation', { trackIndex: 2, kind: 'in', asset: '8001', durSec: 0.8 }, /nothing changed; 1 of 3 .*SEG-TEXT2/);
    assert.equal((await w.call('undo', { draft })).undone, false);
  });

  test('dryRun reports what would happen and leaves the files, the session and undo alone', async t => {
    const w = await world(t, { style, content: captions });
    const disk = w.disk(), before = await look(w);
    const r = await set(w, { trackIndex: 2, kind: 'in', asset: '8001', dryRun: true });
    assert.deepEqual([r.dryRun, r.clipsChanged], [true, 3]);
    assert.deepEqual(await look(w), before); assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('undo', { draft })).undone, false);
    await set(w, { segmentId: 'SEG-TEXT', kind: 'in', asset: '8001' });
    const edited = await look(w);
    assert.equal((await clear(w, { segmentId: 'SEG-TEXT', dryRun: true })).changed, true);
    await set(w, { segmentId: 'SEG-TEXT', kind: 'out', asset: '8002', dryRun: true });
    assert.deepEqual(await look(w), edited);
    assert.equal((await w.call('undo', { draft })).undid, 'set_animation');
    assert.equal((await w.call('undo', { draft })).undone, false);
  });

  test('an entry the project already uses on a text is reused as written; one used on a video is not offered', async t => {
    const w = await world(t, { style, content: () => {
      const c = sampleContent(media);
      c.materials.material_animations[0].animations = [{ id: '9901', type: 'in', start: 0, duration: 0.7 * US, name: 'Reused Pop', resource_id: '9901', panel: 'kept', material_type: 'sticker', path: '/old/9901', request_id: 'R' }];
      c.materials.material_animations.push({ id: 'ANIM-V', type: 'sticker_animation', animations: [{ id: '9902', type: 'in', start: 0, duration: 0.5 * US, name: 'Video Only', resource_id: '9902', material_type: 'video', path: '/old/9902' }] });
      findSegment(c, 'SEG-VIDEO').extra_material_refs.push('ANIM-V');
      c.materials.texts.push({ ...structuredClone(c.materials.texts[0]), id: 'MAT-B' });
      c.tracks[2].segments.push({ ...structuredClone(c.tracks[2].segments[0]), id: 'SEG-B', material_id: 'MAT-B', extra_material_refs: [], target_timerange: { start: 2 * US, duration: US } });
      return c;
    } });
    const r = await set(w, { segmentId: 'SEG-B', kind: 'in', asset: 'reused pop' });
    assert.equal(r.from, 'this project');
    const [a] = anims(await w.save(), 'SEG-B');
    assert.deepEqual([a.panel, a.path, a.request_id, a.duration], ['kept', '/old/9901', 'R', 0.7 * US]);
    await refuses(w, 'set_animation', { segmentId: 'SEG-B', kind: 'in', asset: 'Video Only' }, /no in animation/);
    await refuses(w, 'set_animation', { segmentId: 'SEG-IMAGE', kind: 'in', asset: 'Reused Pop' }, /no in animation/);
  });

  test('split keeps the in on the first half, the out on the second, the loop on both; delete leaves no animation entry', async t => {
    const w = await world(t, { style });
    await set(w, { segmentId: 'SEG-TEXT', kind: 'in', asset: '8001', durSec: 0.3 });
    await set(w, { segmentId: 'SEG-TEXT', kind: 'out', asset: '8002', durSec: 0.4 });
    await set(w, { segmentId: 'SEG-TEXT', kind: 'loop', asset: '8003' });
    const { right } = await w.call('split_segment', { draft, segmentId: 'SEG-TEXT', atSec: 0.75 });   // clip is 0.5-1.5 s: halves of 0.25 and 0.75 s
    let c = await w.save();
    assert.deepEqual(shape(c, 'SEG-TEXT'), [['in', 0, 0.25], ['loop', 0, 0.25]]);
    assert.deepEqual(shape(c, right), [['out', 0.35, 0.4], ['loop', 0, 0.35]]);
    assert.deepEqual(unreferencedMaterials(c), []);
    await w.call('delete_segment', { draft, segmentId: right });
    await w.call('delete_segment', { draft, segmentId: 'SEG-TEXT' });
    c = await w.save();
    assert.deepEqual(c.materials.material_animations, []);
  });

  test('a copied caption has its own animations; trimming moves the out to the new end and the loop with it', async t => {
    const w = await world(t, { style });
    await set(w, { segmentId: 'SEG-TEXT', kind: 'out', asset: '8002', durSec: 0.4 });
    await set(w, { segmentId: 'SEG-TEXT', kind: 'loop', asset: '8003' });
    const copy = await w.call('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ['SEG-TEXT'], atSec: 3 });
    const id = (await w.save()).tracks.flatMap(x => x.segments).find(s => s.material_id !== 'MAT-TEXT' && s.target_timerange.start === 3 * US)?.id;
    assert.ok(id, JSON.stringify(copy));
    await clear(w, { segmentId: id });
    assert.equal(anims(await w.save(), 'SEG-TEXT').length, 2);
    await w.call('trim_segment', { draft, segmentId: 'SEG-TEXT', durSec: 0.5 });
    const warnings = (await w.call('validate', { draft })).warnings.join('\n');
    assert.doesNotMatch(warnings, /animation/);
    assert.deepEqual(shape(await w.save(), 'SEG-TEXT'), [['out', 0.1, 0.4], ['loop', 0, 0.1]]);
    await w.call('trim_segment', { draft, segmentId: 'SEG-TEXT', durSec: 0.3 });   // shorter than the out: never before the clip
    assert.deepEqual(shape(await w.save(), 'SEG-TEXT'), [['out', 0, 0.4], ['loop', 0, 0]]);
    assert.match((await w.call('validate', { draft })).warnings.join('\n'), /animations last 0\.4s but the clip is 0\.3s/);
  });
});

test('mac: a text animation on another timeline changes only that timeline', { skip }, async t => {
  const w = await world(t);
  const before = w.disk(), main = await look(w);
  await set(w, { timeline: 'Timeline 02', segmentId: 'SEG-TEXT', kind: 'in', asset: '8001' });
  await w.call('save', { draft, timeline: 'Timeline 02' });
  assert.deepEqual(await look(w), main);
  const after = w.disk(), changed = Object.keys(before).filter(f => before[f] !== after[f] && !f.endsWith('draft_meta_info.json'));
  assert.ok(changed.length && changed.every(f => f.includes(OTHER_ID)), changed.join(', '));
  const saved = JSON.parse(after[changed.find(f => f.endsWith('draft_info.json'))]);
  assert.deepEqual(anims(saved, 'SEG-TEXT').map(a => a.type), ['in']);
});
