// capcut_search_audio and capcut_add_library_audio (CC-107): songs and sounds from made-up catalogue databases and a made-up music cache.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { setup, media, findSegment, findMaterial, segmentsOf } from './helpers/harness.js';
import { US } from './helpers/fixtures.js';
import { SQLITE, byCategory, asset, songs, writeCatalogue } from './helpers/catalogue.js';

const skip = SQLITE ? false : 'the sqlite3 command line tool is not installed';
const draft = 'Sample';
const md5 = s => crypto.createHash('md5').update(s).digest('hex');
const tree = dir => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).sort().map(f => { const p = path.join(dir, f), s = fs.statSync(p); return [f, s.isFile() ? `${s.size}:${s.mtimeMs}:${fs.readFileSync(p).toString('base64')}` : 'dir']; }));

// ids are bigger than 2^53 on purpose: they must stay exact
const SONG = '7537155208578631731', SONG2 = '7537155208578631733', SFX = '7537155208578631735', PRO = '7537155208578631737', GONE = '7537155208578631739', TWIN_A = '7537155208578631741', TWIN_B = '7537155208578631743', NOCFG = '7537155208578631745', LEN31 = '7537155208578631747', LEN20 = '7537155208578631749', DUP = '7537155208578631751';
const sql = { is_commerce: true, commercial_scope: 2 };
const LIST = [
  [SONG, 'Mumbo Tune', 'Nobody Band', 'free', { ...sql, tag: 'Dance', genres: ['Electronic'], duration: 145 }],
  [SONG2, 'Quiet Lake', 'Somebody Trio', 'free', { is_commerce: false, commercial_scope: 0, tag: '', genres: ['Jazz'], duration: 20 }],
  [SFX, 'Plink Whoosh', 'satak', 'free', { ...sql, tag: 'Sound effect', duration: 1 }],
  [PRO, 'Pro Riser', 'Pro Person', 'subscribe', { ...sql, tag: 'Sound effect', duration: 3 }],
  [GONE, 'Never Downloaded', 'Nobody Band', 'free', { ...sql, tag: 'Dance', genres: ['Pop'], duration: 100 }],
  [TWIN_A, 'Twin Name', 'First', 'free', { tag: 'Sound effect', duration: 2 }],
  [TWIN_B, 'Twin Name', 'Second', 'free', { genres: ['Pop'], duration: 90 }],
  [NOCFG, 'Listed Without File', 'Nobody Band', 'free', { tag: 'Sound effect', duration: 2 }],
  [LEN31, 'Plain Long', 'Plain', 'free', { duration: 31 }],       // no tag, no genres: the length decides
  [LEN20, 'Plain Short', 'Plain', 'free', { duration: 20 }],
  [DUP, 'Listed Twice', 'Nobody Band', 'free', { tag: 'Sound effect', duration: 2 }],
];

async function world(t, { style = 'mac', cfg = true } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-music-test-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const catalogue = path.join(home, 'ressdk_db'), effects = path.join(home, 'effect'), music = path.join(home, 'music');
  for (const d of [catalogue, effects, music]) fs.mkdirSync(d);
  await writeCatalogue(catalogue, '100', { main: [byCategory('x', asset('1001', 'Some Effect', 7)), songs(...LIST)] });
  const entries = [];
  for (const id of [SONG, SONG2, SFX, PRO, TWIN_A, TWIN_B]) {
    const name = md5('file' + id) + '.mp3';
    fs.copyFileSync(media.audio, path.join(music, name));       // a real, playable audio file under a cache name
    entries.push({ date: '1', hex: md5(id), path: name });
  }
  entries.push({ date: '1', hex: md5(GONE), path: md5('missing') + '.mp3' });       // listed, but the file is gone
  entries.push({ date: '1', hex: md5(NOCFG), path: '../escape.mp3' });                // a path that tries to leave the folder ...
  fs.copyFileSync(media.audio, path.join(home, 'escape.mp3'));                         // ... and the file it points at really exists
  for (const n of ['old', 'new']) { fs.copyFileSync(media.audio, path.join(music, `${n}-dup.mp3`)); entries.push({ date: n === 'old' ? '1' : '2', hex: md5(DUP), path: `${n}-dup.mp3` }); }   // listed twice: the newest entry (last) wins
  if (cfg) fs.writeFileSync(path.join(music, 'downLoadcfg'), JSON.stringify({ list: entries, oldList: [], thirdLink: [] }));
  const w = await setup(t, { style, env: { CAPCUT_CATALOGUE_DIR: catalogue, CAPCUT_ASSET_CACHE_DIR: effects, CAPCUT_MUSIC_CACHE_DIR: music, CAPCUT_CATALOGUE_REFRESH_SEC: '0', TMPDIR: home, TEMP: home, TMP: home } });
  return { ...w, home, catalogue, music, search: a => w.call('search_audio', a), names: async a => (await w.call('search_audio', a)).results.map(r => r.name) };
}

describe('search_audio', { skip }, () => {
  test('finds songs and sounds by name, id and artist, with exact large ids', async t => {
    const w = await world(t);
    assert.deepEqual(await w.names({ query: 'MUMBO' }), ['Mumbo Tune']);
    assert.deepEqual(await w.names({ query: SFX }), ['Plink Whoosh']);
    assert.equal((await w.search({ query: SFX })).results[0].id, SFX);
    assert.deepEqual((await w.names({ query: 'somebody' })), ['Quiet Lake']);
    assert.deepEqual(await w.names({ query: 'no such tune' }), []);
    assert.deepEqual(await w.names({ query: 'some effect' }), [], 'video effects are not audio');
  });

  test('kind reads the tag, then genres, then length', async t => {
    const w = await world(t);
    const by = Object.fromEntries((await w.search({ query: '', kind: 'any' })).results.map(r => [r.id, r.kind]));
    assert.deepEqual(by, { [SONG]: 'song', [SONG2]: 'song', [SFX]: 'sound', [PRO]: 'sound', [GONE]: 'song', [TWIN_A]: 'sound', [TWIN_B]: 'song', [NOCFG]: 'sound', [LEN31]: 'song', [LEN20]: 'sound', [DUP]: 'sound' });
    assert.deepEqual((await w.names({ kind: 'sound' })).sort(), ['Listed Twice', 'Listed Without File', 'Plain Short', 'Plink Whoosh', 'Pro Riser', 'Twin Name']);
    assert.equal((await w.names({ kind: 'song' })).length, 5);
  });

  test('shows the licence fields as held, and the download state', async t => {
    const w = await world(t);
    const [song] = (await w.search({ query: 'Mumbo' })).results, [pro] = (await w.search({ query: 'Pro Riser' })).results, [quiet] = (await w.search({ query: 'Quiet Lake' })).results;
    assert.equal(song.downloaded, true); assert.equal(song.durationSec, 145); assert.deepEqual(song.genres, ['Electronic']); assert.equal(song.artist, 'Nobody Band');
    assert.deepEqual([song.licence.isPro, song.licence.paidType, song.licence.isCommerce, song.licence.commercialScope], [false, 'free', true, 2]);
    assert.deepEqual([pro.licence.isPro, pro.licence.paidType], [true, 'subscribe']);
    assert.deepEqual([quiet.licence.isCommerce, quiet.licence.commercialScope], [false, 0]);
    assert.match(song.licence.note, /not a ruling/);
    const r = await w.search({ query: 'Never Downloaded' });
    assert.equal(r.results[0].downloaded, false, 'listed but file missing');
    assert.equal((await w.search({ query: 'Listed Without File' })).results[0].downloaded, false, 'an escaping cache path is never followed');
  });

  test('downloadedOnly, limit, bad kind, empty request', async t => {
    const w = await world(t);
    assert.ok(!(await w.names({ kind: 'any', downloadedOnly: true })).includes('Never Downloaded'));
    assert.equal((await w.names({ downloadedOnly: true })).length, 7);
    assert.equal((await w.search({ kind: 'any', limit: 2 })).returned, 2);
    await w.refuses('search_audio', { query: 'x', kind: 'album' }, /kind|Invalid/i);
    await w.refuses('search_audio', {}, /give a query/);
  });

  test('a missing or broken download list means nothing is downloaded', async t => {
    const w = await world(t, { cfg: false });
    assert.ok((await w.search({ kind: 'any' })).results.every(r => r.downloaded === false));
    fs.writeFileSync(path.join(w.music, 'downLoadcfg'), '{not json');
    assert.ok((await w.search({ kind: 'any' })).results.every(r => r.downloaded === false));
  });

  test('returns no urls, tokens or paths, and leaves CapCut files untouched', async t => {
    const w = await world(t);
    const before = [tree(w.catalogue), tree(w.music)];
    const text = JSON.stringify(await w.search({ kind: 'any', limit: 100 }));
    assert.ok(!/https?:|token|cdn\.invalid|preview/i.test(text), 'no urls or tokens');
    assert.ok(!text.includes(w.home), 'no local paths');
    assert.deepEqual([tree(w.catalogue), tree(w.music)], before);
  });
});

for (const style of ['mac', 'windows']) describe(`add_library_audio: ${style} project`, { skip }, () => {
  test('adds a downloaded song as a music clip written like CapCut writes one', async t => {
    const w = await setup0(t, style);
    const r = await w.call('add_library_audio', { draft, asset: 'Mumbo Tune', atSec: 2 });
    assert.equal(r.startSec, 2); assert.equal(r.endSec, 5); assert.equal(r.asset.kind, 'song'); assert.equal(r.asset.licence.isCommerce, true);
    assert.match(r.warnings.join('\n'), /UNVERIFIED/);
    const c = await w.save(), seg = findSegment(c, r.segmentId), m = findMaterial(c, seg.material_id);
    assert.deepEqual([m.type, m.music_id, m.effect_id, m.name, m.category_name, m.category_id, m.app_id], ['music', SONG, '', 'Mumbo Tune', 'search_audio', '0', 1775]);
    assert.equal(m.material_name, undefined);
    assert.equal(path.basename(m.path), md5('file' + SONG) + '.mp3');
    assert.deepEqual(seg.target_timerange, { start: 2 * US, duration: 3 * US });
    assert.equal(c.tracks[r.trackIndex].type, 'audio');
    assert.ok(segmentsOf(c).includes(seg) && c.tracks[r.trackIndex].segments.includes(seg));
    assert.ok(Math.abs(m.duration - 3 * US) < 0.1 * US);
  });

  test('adds a sound as a sound clip with effect_id, by id, with trim and speed', async t => {
    const w = await setup0(t, style);
    const r = await w.call('add_library_audio', { draft, asset: SFX, atSec: 0, durSec: 1, srcStartSec: 1, speed: 2, volume: 0.5 });
    const c = await w.save(), seg = findSegment(c, r.segmentId), m = findMaterial(c, seg.material_id);
    assert.deepEqual([m.type, m.effect_id, m.music_id, m.category_name], ['sound', SFX, '', 'heycan_search_sound']);
    assert.deepEqual([seg.volume, seg.speed, seg.source_timerange.start], [0.5, 2, US]);
    assert.equal(seg.target_timerange.duration, US);
  });

  test('warns for a Pro item, and the licence fields come back', async t => {
    const w = await setup0(t, style);
    const r = await w.call('add_library_audio', { draft, asset: 'Pro Riser', atSec: 0 });
    assert.match(r.warnings.join('\n'), /Pro/); assert.equal(r.asset.licence.isPro, true);
  });

  test('an id must match whole, and the newest download-list entry wins', async t => {
    const w = await setup0(t, style);
    await w.refuses('add_library_audio', { draft, asset: SONG.slice(0, 12), atSec: 0 }, /no song or sound/);
    await w.refuses('add_library_audio', { draft, asset: 'Mumbo', atSec: 0 }, /no song or sound/);
    const r = await w.call('add_library_audio', { draft, asset: DUP, atSec: 0 });
    const c = await w.save();
    assert.equal(path.basename(findMaterial(c, findSegment(c, r.segmentId).material_id).path), 'new-dup.mp3');
  });

  test('refusals change nothing: not downloaded, unknown, ambiguous, wrong kind, bad time, bad track', async t => {
    const w = await setup0(t, style);
    const before = w.disk();
    await w.refuses('add_library_audio', { draft, asset: 'Never Downloaded', atSec: 0 }, /not downloaded/);
    await w.refuses('add_library_audio', { draft, asset: 'Listed Without File', atSec: 0 }, /not downloaded/);
    await w.refuses('add_library_audio', { draft, asset: 'no such tune', atSec: 0 }, /no song or sound/);
    await w.refuses('add_library_audio', { draft, asset: 'Twin Name', atSec: 0 }, new RegExp(`fits several.*${TWIN_A}.*${TWIN_B}`));
    await w.refuses('add_library_audio', { draft, asset: 'Mumbo Tune', kind: 'sound', atSec: 0 }, /no song or sound/);
    await w.refuses('add_library_audio', { draft, asset: '  ', atSec: 0 }, /asset/);
    await w.refuses('add_library_audio', { draft, asset: 'Mumbo Tune', atSec: -1 }, /negative/);
    await w.refuses('add_library_audio', { draft, asset: 'Mumbo Tune', atSec: 0, trackIndex: 99 }, /no track/);
    await w.refuses('add_library_audio', { draft, asset: 'Mumbo Tune', atSec: 0, trackIndex: 0 }, /video track/);
    await w.refuses('add_library_audio', { draft: 'Nope', asset: 'Mumbo Tune', atSec: 0 }, /./);
    assert.equal((await w.call('add_library_audio', { draft, asset: 'Twin Name', kind: 'song', atSec: 0 })).asset.id, TWIN_B);
    assert.deepEqual(w.disk(), before, 'nothing is on disk until save');
    assert.equal((await w.call('undo', { draft })).undone ?? true, true);
    const c = await w.save();
    assert.ok(!c.materials.audios.some(m => m.music_id === TWIN_B));
  });

  test('dryRun changes nothing, undo removes the clip, and the catalogue is untouched', async t => {
    const w = await setup0(t, style);
    const before = [tree(w.catalogue), tree(w.music)];
    const dry = await w.call('add_library_audio', { draft, asset: 'Mumbo Tune', atSec: 1, dryRun: true });
    assert.equal(dry.dryRun, true);
    const r = await w.call('add_library_audio', { draft, asset: 'Mumbo Tune', atSec: 1 });
    await w.call('undo', { draft });
    const c = await w.save();
    assert.ok(!segmentsOf(c).some(s => s.id === r.segmentId));
    assert.ok(!c.materials.audios.some(m => m.music_id === SONG));
    assert.deepEqual([tree(w.catalogue), tree(w.music)], before);
  });

  test('the added clip is a normal audio clip for the other tools', async t => {
    const w = await setup0(t, style);
    const r = await w.call('add_library_audio', { draft, asset: 'Mumbo Tune', atSec: 0 });
    await w.call('set_volume', { draft, segmentIds: [r.segmentId], db: -6 });
    await w.call('split_segment', { draft, segmentId: r.segmentId, atSec: 1.5 });
    const v = await w.call('validate', { draft });
    assert.ok(!JSON.stringify(v).match(/error/i) || v.ok !== false, JSON.stringify(v).slice(0, 300));
    const c = await w.save();
    assert.equal(c.materials.audios.filter(m => m.music_id === SONG).length, 1, 'both halves share the material');
  });
});

async function setup0(t, style) { return world(t, { style }); }
