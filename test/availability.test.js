// capcut_check_asset and the asset warnings in capcut_validate (CC-012): made-up catalogue, made-up caches, made-up projects.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { setup, media } from './helpers/harness.js';
import { sampleContent } from './helpers/fixtures.js';
import { libraryRefs } from '../src/availability.js';
import { SQLITE, SECRETS, asset, byCategory, panel, songs, writeCatalogue } from './helpers/catalogue.js';

const skip = SQLITE ? false : 'the sqlite3 command line tool is not installed';
const draft = 'Sample';
const md5 = s => crypto.createHash('md5').update(s).digest('hex');
const tree = dir => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).sort().map(f => { const p = path.join(dir, f), s = fs.statSync(p); return [f, s.isFile() ? `${s.size}:${s.mtimeMs}:${fs.readFileSync(p).toString('base64')}` : 'dir']; }));
const SONG = '7537155208578631731', PRO_SONG = '7537155208578631733', GONE_SONG = '7537155208578631735';

// 9001 downloaded effect, 9002 effect not downloaded, 9003 Pro effect not downloaded, 9004 Pro filter downloaded, 9005 downloaded filter, 9006 not downloaded transition
async function world(t, { content } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-avail-test-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cat = path.join(home, 'ressdk_db'), cache = path.join(home, 'effect'), music = path.join(home, 'music');
  for (const d of [cat, cache, music]) fs.mkdirSync(d);
  await writeCatalogue(cat, '100', { main: [
    byCategory('fx', asset('9001', 'Have Glow', 7), asset('9002', 'Missing Glow', 7), asset('9003', 'Pro Glow', 7, { vip: true }), asset('9004', 'Pro Tint', 12, { vip: true }), asset('9005', 'Soft Tint', 12), asset('9007', 'Shared Id', 7), asset('9007', 'Shared Id', 12), asset('9008', 'Dual', 7, { vip: true }), asset('9008', 'Dual', 12)),
    panel(5, 'Moves', asset('9006', 'Missing Slide', 19)),
    songs([SONG, 'Have Tune', 'Nobody', 'free'], [PRO_SONG, 'Pro Tune', 'Nobody', 'subscribe'], [GONE_SONG, 'Gone Tune', 'Nobody', 'free'])] });
  for (const id of ['9001', '9004', '9005', '9007', '5555']) { const d = path.join(cache, id, 'hash'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'config.json'), '{}'); }   // 5555 is in no catalogue
  fs.writeFileSync(path.join(music, 'song.mp3'), 'x');
  fs.mkdirSync(path.join(home, 'artistEffect', '6001', 'hash'), { recursive: true });   // a sticker folder in the second cache
  const extra = md5('7000');
  fs.writeFileSync(path.join(music, 'downLoadcfg'), JSON.stringify({ list: [{ date: '1', hex: md5(SONG), path: 'song.mp3' }, { date: '1', hex: extra, path: 'song.mp3' }, { date: '1', hex: md5(GONE_SONG), path: 'missing.mp3' }] }));
  const w = await setup(t, { env: { CAPCUT_CATALOGUE_DIR: cat, CAPCUT_ASSET_CACHE_DIR: cache, CAPCUT_MUSIC_CACHE_DIR: music, CAPCUT_CATALOGUE_REFRESH_SEC: '0', TMPDIR: home, TEMP: home, TMP: home } });
  Object.assign(w, { cat, cache, music, home });
  if (content) { const c = sampleContent(media); content(c); w.add(draft, c); }
  w.check = (assetId, type) => w.call('check_asset', { assetId, ...(type && { type }) });
  return w;
}
const fx = (id, resource, name, extra) => ({ id, effect_id: resource, resource_id: resource, name, type: 'video_effect', path: '/nowhere/' + resource, ...extra });

describe('check_asset', { skip }, () => {
  test('a downloaded, a missing and a Pro asset are each reported correctly', async t => {
    const w = await world(t);
    const have = await w.check('9001'), gone = await w.check('9002'), pro = await w.check('9003');
    assert.deepEqual([have.status, have.downloaded, have.isPro], ['downloaded', true, false]);
    assert.deepEqual([gone.status, gone.downloaded, gone.isPro], ['not_downloaded', false, false]);
    assert.deepEqual([pro.status, pro.downloaded, pro.isPro], ['pro', false, true]);
    assert.equal(have.matches[0].name, 'Have Glow');
    assert.equal((await w.check('9004')).downloaded, true);          // a downloaded Pro asset is still Pro, and says it is here
    assert.equal((await w.check('9004')).status, 'pro');
  });

  test('unknown ids are unknown; an id only in the cache is downloaded with no Pro information', async t => {
    const w = await world(t);
    const none = await w.check('0000');
    assert.deepEqual([none.status, none.found, none.downloaded, none.isPro, none.matches], ['unknown', false, null, null, []]);
    const cached = await w.check('5555');
    assert.deepEqual([cached.status, cached.found, cached.downloaded, cached.isPro], ['downloaded', false, true, null]);
  });

  test('songs: downloaded, Pro and listed-but-file-gone', async t => {
    const w = await world(t);
    assert.equal((await w.check(SONG)).status, 'downloaded');
    assert.equal((await w.check(PRO_SONG)).status, 'pro');
    assert.equal((await w.check(GONE_SONG)).status, 'not_downloaded');
  });

  test('an id shared by two kinds is ambiguous unless a type is given', async t => {
    const w = await world(t);
    const r = await w.check('9007');
    assert.equal(r.matches.length, 2);
    assert.equal(r.status, 'downloaded');                   // both are downloaded: the same state
    assert.equal((await w.check('9007', 'filter')).matches.length, 1);
  });

  test('an id that is Pro in one kind and plain in another is ambiguous, with no single answer', async t => {
    const w = await world(t);
    const r = await w.check('9008');
    assert.deepEqual([r.status, r.isPro, r.downloaded, r.matches.length], ['ambiguous', null, false, 2]);
    assert.deepEqual([(await w.check('9008', 'effect')).status, (await w.check('9008', 'filter')).status], ['pro', 'not_downloaded']);
  });

  test('the cache fallback needs no type; song and sticker caches are probed', async t => {
    const w = await world(t);
    assert.equal((await w.check('5555', 'effect')).status, 'unknown');            // a type means "this kind in the catalogue"
    assert.equal((await w.check('7000')).status, 'downloaded');                   // a song file listed in the music cache, not in the catalogue
    assert.equal((await w.check('6001')).status, 'downloaded');                   // a folder in the sticker cache
    assert.equal((await w.check('6002')).status, 'unknown');
  });

  test('bad input is refused', async t => {
    const w = await world(t);
    await w.refuses('check_asset', { assetId: '' }, /non-empty/);
    await w.refuses('check_asset', { assetId: '9001', type: 'nope' }, /./);
    await w.refuses('check_asset', { assetId: 'x'.repeat(201) }, /non-empty/);
  });

  test('returns only asset fields and changes nothing in CapCut\'s folders', async t => {
    const w = await world(t);
    const before = [tree(w.cat), tree(w.cache), tree(w.music)];
    const texts = [];
    for (const id of ['9001', '9003', SONG]) texts.push(JSON.stringify(await w.check(id)));
    for (const s of SECRETS) for (const x of texts) assert.ok(!x.includes(s));
    assert.deepEqual([tree(w.cat), tree(w.cache), tree(w.music)], before);
  });

  test('a missing catalogue is an error, not a guess', async t => {
    const w = await world(t);
    fs.rmSync(w.cat, { recursive: true });
    await w.refuses('check_asset', { assetId: '9001' }, /catalogue folder not found/);
  });
});

describe('validate asset warnings', { skip }, () => {
  const project = c => {
    c.materials.video_effects = [fx('FX1', '9001', 'Have Glow'), fx('FX2', '9002', 'Missing Glow'), fx('FX3', '9003', 'Pro Glow'), fx('FX4', '0000', 'Mystery Glow')];
    c.materials.filters = [{ id: 'FL1', type: 'filter', effect_id: '9005', resource_id: '9005', name: 'Soft Tint', path: '' }];
    c.materials.transitions = [{ id: 'TR1', type: 'transition', effect_id: '9006', resource_id: '9006', name: 'Missing Slide', path: '' }];
    c.materials.audios = [...(c.materials.audios || []), { id: 'AU1', type: 'music', music_id: PRO_SONG, name: 'Pro Tune', path: '/nowhere/a.mp3' }, { id: 'AU2', type: 'extract_music', music_id: '', name: 'own.mp3' }];
  };

  test('warns about a missing, a Pro and an unknown asset and counts the rest', async t => {
    const w = await world(t, { content: project });
    const r = await w.call('validate', { draft });
    assert.equal(r.ok, true);                                 // availability never makes a project invalid
    assert.deepEqual(r.assets, { checked: 8, downloaded: 3, notDownloaded: 2, pro: 2, unknown: 1, ambiguous: 0 });   // the sample project's own song is found through its file
    const text = r.warnings.filter(x => /^\d+ asset\(s\)/.test(x)).join('\n');
    assert.match(text, /2 asset\(s\) are not downloaded in CapCut: effect "Missing Glow" \(9002\), transition "Missing Slide" \(9006\)/);
    assert.match(text, /2 asset\(s\) are CapCut Pro assets: effect "Pro Glow" \(9003\), song "Pro Tune"/);
    assert.match(text, /1 asset\(s\) could not be checked.*effect "Mystery Glow" \(0000\)/);
    assert.ok(!/Have Glow|Soft Tint/.test(text));
  });

  test('a file that exists at the material\'s own path counts as downloaded', async t => {
    const w = await world(t, { content: c => { c.materials.video_effects = [fx('FX2', '9002', 'Missing Glow', { path: media.audio })]; } });
    const r = await w.call('validate', { draft });
    assert.deepEqual([r.assets, r.warnings.filter(x => /asset/.test(x))], [undefined, []]);   // all downloaded: nothing to say
  });

  test('an asset found under kinds with different states has its own warning', async t => {
    const w = await world(t, { content: c => { c.materials.video_effects = [fx('FX1', '9008', 'Dual')]; } });
    const r = await w.call('validate', { draft });
    assert.deepEqual([r.assets.ambiguous, r.assets.unknown], [1, 0]);
    assert.ok(r.warnings.some(x => /^1 asset\(s\) were found in the catalogue under several kinds.*effect "Dual" \(9008\)/.test(x)));
    assert.ok(!r.warnings.some(x => /could not be checked/.test(x)));
  });

  test('a Pro asset stays Pro even when its own file exists; the second id is tried', async t => {
    const w = await world(t, { content: c => {
      c.materials.video_effects = [fx('FX3', '9003', 'Pro Glow', { path: media.audio }), fx('FX5', '0000', 'Second Id', { resource_id: '9002' })];
      c.materials.stickers = [{ id: 'ST1', type: 'sticker', effect_id: '', resource_id: '', sticker_id: '9001', name: 'Third Id', path: '' }];
    } });
    const r = await w.call('validate', { draft });
    const text = r.warnings.filter(x => /^\d+ asset\(s\)/.test(x)).join('\n');
    assert.match(text, /1 asset\(s\) are CapCut Pro assets: effect "Pro Glow"/);
    assert.match(text, /1 asset\(s\) are not downloaded in CapCut: effect "Second Id" \(0000\)/);
    assert.ok(!/could not be checked/.test(text) && !/Third Id/.test(text));   // sticker_id 9001 is found and downloaded
  });

  test('at most 300 assets are checked and at most 8 are listed per warning', async t => {
    const w = await world(t, { content: c => { c.materials.video_effects = Array.from({ length: 310 }, (_, i) => fx('FXN' + i, 'N' + i, 'Nameless ' + i)); } });
    const r = await w.call('validate', { draft });
    assert.equal(r.assets.checked, 300);
    assert.equal(r.assets.unknown, 300);
    const unk = r.warnings.find(x => /could not be checked/.test(x));
    assert.match(unk, /^300 asset\(s\)/);
    assert.equal((unk.match(/effect "Nameless/g) || []).length, 8);
    assert.match(unk, /and 292 more/);
    assert.ok(r.warnings.some(x => /only the first 300 of 311 assets were checked/.test(x)));   // 310 plus the sample's own song
  });

  test('a project without library assets is not checked, and an unreadable catalogue is one warning', async t => {
    const w = await world(t, { content: c => { for (const a of c.materials.audios) a.type = 'extract_music'; } });   // the sample's song is one of the library assets
    fs.rmSync(w.cat, { recursive: true });                    // would fail if it were read
    const r = await w.call('validate', { draft });
    assert.equal(r.assets, undefined);
    assert.ok(!r.warnings.some(x => /asset/.test(x)));
    const w2 = await world(t, { content: project });
    fs.rmSync(w2.cat, { recursive: true });
    const r2 = await w2.call('validate', { draft });
    assert.equal(r2.ok, true);
    assert.equal(r2.warnings.filter(x => /asset availability was not checked for 7 asset\(s\): catalogue folder not found/.test(x)).length, 1);   // the sample's own song is still found through its file
    assert.equal(r2.assets.checked, 8);
  });

  test('validate changes nothing on disk', async t => {
    const w = await world(t, { content: project });
    const disk = w.disk();
    await w.call('validate', { draft });
    assert.deepEqual(w.disk(), disk);
  });
});

describe('which materials count as library assets', () => {
  test('stickers, masks, text effects and bubbles, animations, songs and sounds are read by their own id fields', () => {
    const c = { materials: {
      stickers: [{ resource_id: 'S1', name: 'st' }, { sticker_id: 'S2' }, { name: 'no id' }],
      masks: [{ resource_id: 'M1', name: 'mk' }],
      effects: [{ type: 'text_shape', effect_id: 'B1' }, { type: 'text_effect', resource_id: 'T1' }, { type: 'mix_mode', effect_id: 'X1' }, { type: 'sharpen', effect_id: 'X2' }],
      audios: [{ type: 'music', music_id: 'A1' }, { type: 'sound', effect_id: 'A2' }, { type: 'extract_music', music_id: 'A3' }],
      material_animations: [{ animations: [{ id: 'N1', resource_id: 'N1R', name: 'an' }, { name: 'none' }] }],
      transitions: [{ effect_id: 'R1' }], filters: [{ resource_id: 'F1' }], audio_effects: [{ effect_id: 'V1' }], video_effects: [{ effect_id: 'E1', resource_id: 'E1' }] } };
    const got = Object.fromEntries(libraryRefs(c).map(r => [r.ids[0], r.kind]));
    assert.deepEqual(got, { S1: 'sticker', S2: 'sticker', M1: 'mask', B1: 'text bubble', T1: 'text effect', A1: 'song', A2: 'sound', N1: 'animation', R1: 'transition', F1: 'filter', V1: 'voice effect', E1: 'effect' });
    assert.deepEqual(libraryRefs(c).find(r => r.ids[0] === 'N1').ids, ['N1', 'N1R']);
  });
});
