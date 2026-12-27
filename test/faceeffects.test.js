// capcut_add_effect with target face / body: effects that follow a person (CC-063). All names, ids and requirements are invented.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup } from './helpers/harness.js';
import { SQLITE, asset, byCategory, writeCatalogue } from './helpers/catalogue.js';
import { needsOf, personTargetReason, retouchWord } from '../src/effects.js';
import { localAsset } from '../src/catalogue.js';

const skip = SQLITE ? false : 'the sqlite3 command line tool is not installed';
const draft = 'Sample';
const fxAsset = (id, name, requirements) => asset(id, name, 7, { requirements });
const CATALOGUE = [byCategory('fx',
  fxAsset('9101', 'Aura Outline', ['blit', 'matting']), fxAsset('9102', 'Face Sparkle', ['blit', 'face']), fxAsset('9103', 'Big Mouth', ['blit', 'face']),
  fxAsset('9104', 'Mesh Glow', ['blit', 'face', 'face_fitting']), fxAsset('9105', 'Plain Glow'), fxAsset('9106', 'AI Aura', ['matting']),
  fxAsset('9107', 'Folder Halo'), fxAsset('9108', 'Halo Mark', ['matting']), fxAsset('9109', 'Skeleton Sparks', ['skeletonDetect', 'blit']), fxAsset('9110', 'Not Downloaded', ['matting']),
  fxAsset('9111', 'Slim Glow', ['matting']), fxAsset('9112', 'Late Matting', [...Array(40).fill('blit'), 'matting']), fxAsset('9113', 'Edge Matting', [...Array(39).fill('blit'), 'matting']))];
const ADJ = (key, def, min, max) => ({ effect_key: key, default: def, min, max });
const CACHED = {
  9101: { setting: { effect_adjust_params: [ADJ('effects_adjust_size', 0.5, 0, 1)] } }, 9102: {}, 9103: {}, 9104: {}, 9105: {}, 9106: {},
  9107: {}, 9108: { manual_beauty_face: { a: 1 } }, 9109: {}, 9111: {},
};
const ALGO = { 9107: [{ type: 'blit' }, { type: 'skeleton' }] };

async function world(t, { style = 'mac', copies } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-face-test-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cat = path.join(home, 'ressdk_db'), cache = path.join(home, 'effect');
  fs.mkdirSync(cat); fs.mkdirSync(cache, { recursive: true });
  await writeCatalogue(cat, '100', { main: CATALOGUE });
  for (const [id, extra] of Object.entries(CACHED)) {
    const dir = path.join(cache, id, `hash${id}`); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.json'), '{}'); fs.writeFileSync(path.join(dir, 'extra.json'), JSON.stringify(extra));
    if (ALGO[id]) fs.writeFileSync(path.join(dir, 'algorithmConfig.json'), JSON.stringify({ version: 1, nodes: ALGO[id] }));
  }
  const w = await setup(t, { style, copies, env: { CAPCUT_CATALOGUE_DIR: cat, CAPCUT_ASSET_CACHE_DIR: cache, CAPCUT_CATALOGUE_REFRESH_SEC: '0', TMPDIR: home, TEMP: home, TMP: home } });
  w.cache = cache;
  return w;
}
const add = (w, args) => w.call('add_effect', { draft, ...args });
const look = w => w.call('read_timeline', { draft, detail: 'full' });
const refuses = async (w, args, pattern) => {
  const disk = w.disk(), before = await look(w);
  await w.refuses('add_effect', { draft, ...args }, pattern);
  assert.deepEqual(w.disk(), disk); assert.deepEqual(await look(w), before);
};

for (const style of ['mac', 'windows']) describe(`face and body effects: ${style} project`, { skip }, () => {
  test('a body effect goes on one clip with the layout of a clip effect, and says a person must be in frame', async t => {
    const w = await world(t, { style, copies: true });
    const r = await add(w, { asset: 'Aura Outline', segmentId: 'SEG-VIDEO', target: 'body', settings: { size: 0.8 } });
    assert.equal(r.target, 'body'); assert.equal(r.followsPerson, true);
    assert.match(r.note, /person in frame/); assert.match(r.note, /follows|plays/);
    assert.ok(r.warnings.some(x => /UNVERIFIED \(CC-063\)/.test(x)));
    const c = await w.save();
    const seg = c.tracks.flatMap(x => x.segments).find(x => x.id === 'SEG-VIDEO'), m = c.materials.video_effects.find(x => x.id === r.effectId);
    assert.ok(seg.extra_material_refs.includes(m.id));
    assert.deepEqual([m.type, m.apply_target_type, m.render_index, m.resource_id, m.name, m.disable_effect_faces], ['video_effect', 0, 11000, '9101', 'Aura Outline', []]);
    assert.equal(c.tracks.filter(x => x.type === 'effect').length, 0, 'no effect track is made');
    assert.deepEqual(m.adjust_params, [{ name: 'effects_adjust_size', value: 0.8, default_value: 0.5 }]);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('a face effect, and an effect whose own folder (not the catalogue) says it follows a body', async t => {
    const w = await world(t, { style });
    assert.equal((await add(w, { asset: 'Face Sparkle', segmentId: 'SEG-VIDEO', target: 'face' })).target, 'face');
    assert.equal((await add(w, { asset: 'folder halo', segmentId: 'SEG-IMAGE', target: 'body' })).followsPerson, true);
    assert.equal((await add(w, { asset: '9109', segmentId: 'SEG-IMAGE', target: 'body' })).target, 'body', 'skeleton counts as a body');
  });

  test('the wrong kind, an unmarked effect, AI, retouch and a missing download are refused and change nothing', async t => {
    const w = await world(t, { style });
    await refuses(w, { asset: 'Aura Outline', segmentId: 'SEG-VIDEO', target: 'face' }, /does not ask CapCut for a face/);
    await refuses(w, { asset: 'Face Sparkle', segmentId: 'SEG-VIDEO', target: 'body' }, /follows a face/);
    await refuses(w, { asset: 'Plain Glow', segmentId: 'SEG-VIDEO', target: 'body' }, /cannot be told from an ordinary effect/);
    await refuses(w, { asset: 'Big Mouth', segmentId: 'SEG-VIDEO', target: 'face' }, /"big mouth".*change how someone looks/i);
    await refuses(w, { asset: 'Slim Glow', segmentId: 'SEG-VIDEO', target: 'body' }, /"slim"/i);
    await refuses(w, { asset: 'Mesh Glow', segmentId: 'SEG-VIDEO', target: 'face' }, /face-mesh or skin/);
    await refuses(w, { asset: 'AI Aura', segmentId: 'SEG-VIDEO', target: 'body' }, /AI/);
    await refuses(w, { asset: 'Halo Mark', segmentId: 'SEG-VIDEO', target: 'body' }, /retouch effect/);
    await refuses(w, { asset: 'Not Downloaded', segmentId: 'SEG-VIDEO', target: 'body' }, /not downloaded/);
  });

  test('a face or body effect needs one clip: an effect track or a time range is refused; an effect clip is no target', async t => {
    const w = await world(t, { style });
    await refuses(w, { asset: 'Aura Outline', atSec: 0, durSec: 1, target: 'body' }, /set on the clip that shows the person/);
    await refuses(w, { asset: 'Aura Outline', segmentId: 'SEG-VIDEO', atSec: 0, durSec: 1, target: 'body' }, /give one place/);
    await refuses(w, { asset: 'Aura Outline', segmentId: 'SEG-AUDIO', target: 'body' }, /needs a video or image clip/);
    await refuses(w, { asset: 'Aura Outline', segmentId: 'SEG-VIDEO', target: 'torso' }, /target/);
  });

  test('the default target is an ordinary effect: no person note; dry run and undo work', async t => {
    const w = await world(t, { style });
    const plain = await add(w, { asset: 'Aura Outline', segmentId: 'SEG-IMAGE', settings: { size: 0.1 } });
    assert.equal(plain.followsPerson, undefined);
    const start = await look(w), disk = w.disk();
    const dry = await add(w, { asset: 'Face Sparkle', segmentId: 'SEG-VIDEO', target: 'face', dryRun: true });
    assert.equal(dry.dryRun, true); assert.equal(dry.followsPerson, true);
    assert.deepEqual(await look(w), start); assert.deepEqual(w.disk(), disk);
    await add(w, { asset: 'Face Sparkle', segmentId: 'SEG-VIDEO', target: 'face' });
    assert.notDeepEqual(await look(w), start);
    await w.call('undo', { draft });
    assert.deepEqual(await look(w), start);
  });

  test('CapCut running: the edit stays in the session, saving is refused', async t => {
    const w = await world(t, { style });
    await add(w, { asset: 'Aura Outline', segmentId: 'SEG-VIDEO', target: 'body' });
    w.setCapCut('open');
    const disk = w.disk();
    await w.refuses('save', { draft }, /CapCut is running/);
    assert.deepEqual(w.disk(), disk);
  });

  test('search_assets shows what an effect follows (needs), nothing raw', async t => {
    const w = await world(t, { style });
    const r = await w.call('search_assets', { query: 'Aura Outline', type: 'effect' });
    assert.deepEqual(r.results[0].needs, ['person']);
    assert.equal((await w.call('search_assets', { query: 'Plain Glow', type: 'effect' })).results[0].needs, undefined);
    assert.ok(!JSON.stringify(r).includes('requirements'));
    assert.equal((await w.call('search_assets', { query: 'Late Matting', type: 'effect' })).results[0].needs, undefined, 'only the first 40 requirement words are read');
    assert.deepEqual((await w.call('search_assets', { query: 'Edge Matting', type: 'effect' })).results[0].needs, ['person']);
  });
});

describe('face and body effects: rules (no project)', () => {
  test('needsOf reads catalogue words and node types', () => {
    assert.deepEqual(needsOf(['blit', 'matting']), ['person']);
    assert.deepEqual(needsOf(['faceDetect280', 'skeleton', 'texture_blit']), ['body', 'face']);
    assert.deepEqual(needsOf(['nh_face_align', 'nh_face_select']), ['face']);
    assert.deepEqual(needsOf(['face', 'face_fitting']), ['face', 'warp']);
    assert.deepEqual(needsOf(['skin_seg']), ['warp']);
    assert.deepEqual(needsOf(['blit', 'script', 'freid']), []);
    assert.deepEqual(needsOf(undefined), []);
  });
  test('the deny-list matches whole words only', () => {
    for (const n of ['Slim Down', 'Big Eyes', 'Skin Smooth', 'Enlarge', 'Face Lift', 'Makeup Pop', 'Retouch Pro', 'Longer Legs', 'Make Up', 'Slimming', 'Slimmer Me', 'Slender', 'Fatten', 'Thicker', 'Large Eyes', 'Bulge', 'Shrink', 'Blemish Fix', 'Acne Gone', 'Airbrush', 'Glam', 'V Face', 'Baby Face']) assert.ok(retouchWord(n), n);
    for (const n of ['Aura Outline', 'Legend Glow', 'Stage Lights', 'Chinese Lantern', 'Absolute Neon', 'Thinking Cloud', 'Skeleton Sparks', 'Slimy Watch', 'Image Pop', 'Page Turn', 'Nothing Here', 'Fate Spark', 'Lifted Glow', 'Lipstick Trace', 'Glamping']) assert.equal(retouchWord(n), null, n);
  });
  test('personTargetReason: target clip is never judged; face / body need the matching kind', () => {
    assert.equal(personTargetReason('clip', { name: 'Slim' }), null);
    assert.equal(personTargetReason('body', { name: 'Aura', needs: ['person'] }), null);
    assert.equal(personTargetReason('body', { name: 'Aura', needs: ['body'] }), null);
    assert.equal(personTargetReason('face', { name: 'Aura', needs: ['face', 'person'] }), null);
    assert.match(personTargetReason('face', { name: 'Aura', needs: ['person'] }), /body/);
    assert.match(personTargetReason('body', { name: 'Aura', needs: [] }), /ordinary/);
    assert.equal(personTargetReason('body', { name: 'Aura', categoryName: 'Body and Face', needs: ['person'] }), null, 'a body or face category is the wanted kind');
    assert.match(personTargetReason('body', { name: 'Aura', categoryName: 'Beauty', needs: ['person'] }), /Beauty|"beauty"/i);
    assert.match(personTargetReason('body', { name: 'Aura', categoryName: 'Skin Smooth', needs: ['person'] }), /"skin"/i, 'the category alone is enough');
    assert.match(personTargetReason('body', { name: 'Aura', categoryName: 'AI Effects', needs: ['person'] }), /AI/);
  });
});

describe('face and body effects: the asset folder read (no project)', () => {
  const cache = t => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-face-cache-'))); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
  const put = (root, id, file, text) => { const dir = path.join(root, id, 'h1'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'extra.json'), '{}'); if (file) fs.writeFileSync(path.join(dir, 'algorithmConfig.json'), text); return dir; };
  const algo = types => JSON.stringify({ nodes: types.map(type => ({ type })) });
  test('a normal algorithmConfig.json is read', t => {
    const root = cache(t); put(root, '1', true, algo(['blit', 'matting']));
    assert.deepEqual(localAsset('1', root).needs, ['person']);
  });
  test('a file bigger than 1 MB counts as no needs', t => {
    const root = cache(t); put(root, '1', true, algo(['matting']) + ' '.repeat(1024 * 1024 + 1));
    assert.deepEqual(localAsset('1', root).needs ?? [], []);
    put(root, '2', true, algo(['matting']) + ' '.repeat(1024 * 1024 - 100));
    assert.deepEqual(localAsset('2', root).needs, ['person'], 'just under the cap is read');
  });
  test('a link pointing outside the cache is not followed', t => {
    const root = cache(t), outside = cache(t);
    fs.writeFileSync(path.join(outside, 'secret.json'), algo(['matting']));
    const dir = put(root, '1', false); fs.symlinkSync(path.join(outside, 'secret.json'), path.join(dir, 'algorithmConfig.json'));
    assert.deepEqual(localAsset('1', root).needs ?? [], []);
    const inside = put(root, '2', true, algo(['skeleton'])); fs.renameSync(path.join(inside, 'algorithmConfig.json'), path.join(root, 'real.json')); fs.symlinkSync(path.join(root, 'real.json'), path.join(inside, 'algorithmConfig.json'));
    assert.deepEqual(localAsset('2', root).needs, ['body'], 'a link that stays inside the cache is fine');
  });
});
