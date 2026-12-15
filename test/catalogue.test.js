// search_assets: reads CapCut's cached catalogue (including the -wal file) from copies, and returns asset fields only.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { SERVER } from './helpers/harness.js';
import { connect } from './helpers/harness.js';
import { SQLITE, SECRETS, asset, byCategory, panel, songs, writeCatalogue } from './helpers/catalogue.js';

const skip = SQLITE ? false : 'the sqlite3 command line tool is not installed';
const tree = dir => Object.fromEntries(fs.readdirSync(dir, { recursive: true }).sort().map(f => { const p = path.join(dir, f), s = fs.statSync(p); return [f, s.isFile() ? `${s.size}:${s.mtimeMs}:${fs.readFileSync(p).toString('base64')}` : 'dir']; }));

// a world with catalogue "100" (main + wal rows), a second catalogue "200", an asset cache, and a server pointed at them
async function world(t, { dbs, env = {} } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-cat-test-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const catalogue = path.join(home, 'ressdk_db'), cache = path.join(home, 'effect'), tmp = path.join(home, 'tmp');
  for (const d of [catalogue, cache, tmp]) fs.mkdirSync(d);
  for (const [name, spec] of Object.entries(dbs ?? defaultDbs())) await writeCatalogue(catalogue, name, spec);
  const server = await connect(t, { env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, CAPCUT_DRAFTS_DIR: path.join(home, 'drafts'),
    CAPCUT_CATALOGUE_DIR: catalogue, CAPCUT_ASSET_CACHE_DIR: cache, CAPCUT_CATALOGUE_REFRESH_SEC: '0', ...env } });
  return { ...server, home, catalogue, cache, tmp, search: a => server.call('search_assets', a), names: async a => (await server.call('search_assets', a)).results.map(r => r.name) };
}
const defaultDbs = () => ({
  100: {
    main: [
      byCategory('flower', asset('1001', 'Quibbly Zorp', 1), asset('1002', 'Zorp', 1), asset('1003', 'Plink Zorp Pop', 1, { vip: true }), asset('1004', 'Moonzorp', 1), asset('1005', '甲乙丙丁戊己庚辛', 1)),
      byCategory('video', asset('2001', 'Wobble Fwip', 13, { subType: 1 }), asset('2002', 'Blorp Fwip', 13, { subType: 2 }), asset('2003', 'Snorf', 7)),
      panel(77, 'Hot Pile ', asset('3001', 'Klonk Brum', 7), asset('3002', 'Vexil Murmur', 19, { vip: true }), asset('3003', 'Tarnu', 12), asset('3004', 'Gorble Ring', 97), asset('3005', 'Plenk Heading', 6)),
      songs([9001, 'Mumbo Tune', 'Nobody', 'free'], [9002, 'Yarble Zorp', 'Somebody', 'subscribe']),
      byCategory('ignored', asset('4001', 'Hollow Zorp Person', 58)),
    ],
    wal: [byCategory('flower', asset('1100', 'Fresh Zorp From Wal', 1)), panel(88, 'New', asset('3100', 'Recent Murmur', 19))],
  },
  200: { main: [byCategory('flower', asset('1001', 'Quibbly Zorp', 1, { vip: true }), asset('5001', 'Other Account Zorp', 1))] },
});
const KEYS = ['category', 'dbSource', 'downloaded', 'id', 'isPro', 'name', 'resourceId', 'type'];

describe('search_assets', { skip }, () => {
  test('finds assets by name, case-insensitively, including non-English names', async t => {
    const w = await world(t);
    assert.ok((await w.names({ query: 'QUIBBLY zorp' })).includes('Quibbly Zorp'));
    assert.deepEqual(await w.names({ query: '甲乙' }), ['甲乙丙丁戊己庚辛']);
    assert.deepEqual(await w.names({ query: 'no such asset anywhere' }), []);
  });

  test('also finds assets by id', async t => {
    const w = await world(t);
    const r = await w.search({ query: '3002' });
    assert.deepEqual(r.results.map(x => x.name), ['Vexil Murmur']);
  });

  test('recent changes that exist only in the -wal file are found', async t => {
    const w = await world(t);
    assert.ok(fs.existsSync(path.join(w.catalogue, '100', 'rp.db-wal')));
    const mainOnly = path.join(w.tmp, 'main-only.db');      // the same database without its -wal does not have the row
    fs.copyFileSync(path.join(w.catalogue, '100', 'rp.db'), mainOnly);
    assert.equal(execFileSync(SQLITE, [mainOnly, "select count(*) from http_cache where response_body like '%Fresh Zorp%'"]).toString().trim(), '0');
    fs.rmSync(mainOnly);
    assert.deepEqual(await w.names({ query: 'from wal' }), ['Fresh Zorp From Wal']);
    assert.deepEqual(await w.names({ query: 'recent murmur', type: 'transition' }), ['Recent Murmur']);
  });

  test('type filter covers every kind and keeps out unsupported ones', async t => {
    const w = await world(t);
    const one = async (type, q) => (await w.names({ type, query: q }));
    assert.deepEqual(await one('text_effect', 'quibbly'), ['Quibbly Zorp']);
    assert.deepEqual(await one('transition', 'vexil'), ['Vexil Murmur']);
    assert.deepEqual(await one('filter', 'tarnu'), ['Tarnu']);
    assert.deepEqual(await one('effect', 'klonk'), ['Klonk Brum']);
    assert.deepEqual(await one('mask', 'gorble'), ['Gorble Ring']);
    assert.deepEqual(await one('text_template', 'plenk'), ['Plenk Heading']);
    assert.deepEqual(await one('song', 'mumbo'), ['Mumbo Tune']);
    assert.deepEqual(await one('animation', 'wobble'), ['Wobble Fwip']);
    assert.deepEqual(await one('transition', 'zorp'), []);
    assert.deepEqual(await w.names({ query: 'hollow zorp person' }), [], 'unsupported kinds are not indexed');
    assert.deepEqual((await w.search({ type: 'mask' })).results.map(r => r.name), ['Gorble Ring'], 'a type alone lists that kind');
    const anim = (await w.search({ type: 'animation', query: '' })).results;
    assert.deepEqual(anim.map(r => [r.name, r.kind]).sort(), [['Blorp Fwip', 'out'], ['Wobble Fwip', 'in']]);
  });

  test('results are ranked: id, exact name, prefix, word start, then anywhere', async t => {
    const w = await world(t);
    const names = await w.names({ query: 'zorp', type: 'text_effect' });
    assert.equal(names[0], 'Zorp', 'exact name first');
    assert.ok(names.indexOf('Moonzorp') === names.length - 1 || names.indexOf('Moonzorp') > names.indexOf('Plink Zorp Pop'), 'a match inside a word ranks last');
    for (const word of ['Quibbly Zorp', 'Fresh Zorp From Wal', 'Plink Zorp Pop']) assert.ok(names.indexOf(word) < names.indexOf('Moonzorp'));
    assert.equal((await w.names({ query: 'zor', type: 'text_effect' }))[0], 'Zorp', 'prefix beats word match');
    assert.equal((await w.names({ query: '1002' }))[0], 'Zorp', 'an exact id ranks first');
  });

  test('limit: default 20, the given number, never more than 100', async t => {
    const many = Array.from({ length: 130 }, (_, i) => asset(String(7000 + i), `Zibble ${i}`, 1));
    const w = await world(t, { dbs: { 1: { main: [byCategory('flower', ...many)] } } });
    const all = await w.search({ query: 'zibble' });
    assert.equal(all.results.length, 20); assert.equal(all.total, 130);
    assert.equal((await w.search({ query: 'zibble', limit: 3 })).results.length, 3);
    assert.equal((await w.search({ query: 'zibble', limit: 100 })).results.length, 100);
    await w.refuses('search_assets', { query: 'zibble', limit: 101 }, /too_big|100|less than or equal/i);
    await w.refuses('search_assets', { query: 'zibble', limit: 0 }, /too_small|1|greater than or equal/i);
  });

  test('a result holds only asset fields and the data never leaks accounts, devices, urls or tokens', async t => {
    const w = await world(t);
    const r = await w.search({ query: 'zorp', limit: 100 });
    assert.ok(r.results.length > 3);
    for (const x of r.results) assert.deepEqual(Object.keys(x).filter(k => k !== 'kind' && k !== 'artist').sort(), KEYS);
    const text = JSON.stringify(r) + JSON.stringify(await w.search({ type: 'transition' })) + JSON.stringify(await w.search({ type: 'song', query: '' }));
    for (const s of SECRETS) assert.ok(!text.includes(s), `${s} leaked`);
    assert.ok(!/https?:|token|md5|item_urls|author|uid/i.test(text.replace(/"note":"[^"]*"/g, '')), 'no urls, tokens or account fields');
    assert.ok(!text.includes(w.home), 'no local paths in a successful result');
  });

  test('isPro says what the data says, downloaded checks the asset folder, songs are marked unknown', async t => {
    const w = await world(t);
    fs.mkdirSync(path.join(w.cache, '1002', 'md51002'), { recursive: true });
    const find = async (q, type) => (await w.search({ query: q, type })).results[0];
    const zorp = await find('1002'), neon = await find('plink zorp');
    assert.equal(zorp.downloaded, true); assert.equal(zorp.isPro, false);
    assert.equal(neon.downloaded, false); assert.equal(neon.isPro, true);
    assert.equal((await find('Mumbo', 'song')).isPro, false);
    assert.equal((await find('Yarble Zorp', 'song')).isPro, true);
    assert.equal((await find('Mumbo', 'song')).downloaded, null);
    assert.equal(neon.category, null); assert.equal((await find('vexil')).category, 'Hot Pile', 'category from the panel, trimmed');
  });

  test('the same asset in two catalogues appears once, from the newest catalogue; the answer says how recent it is', async t => {
    const w = await world(t);
    const r = await w.search({ query: 'quibbly zorp', type: 'text_effect' });
    assert.equal(r.results.length, 1);
    assert.match(r.results[0].dbSource, /^catalogue-\d\/http_cache$/);
    assert.equal(r.catalogue.databases.length, 2);
    assert.match(r.catalogue.lastChange, /^\d{4}-\d\d-\d\dT/);
    assert.match(r.catalogue.note, /only what CapCut has cached/i);
    assert.ok(!/"(100|200)"|ressdk|rp\.db"/.test(JSON.stringify(r.catalogue)), 'folder ids and paths are not shown');
  });

  test('CapCut\'s files are not changed and nothing is created beside them; copies are removed', async t => {
    const w = await world(t);
    const before = tree(w.catalogue), cacheBefore = tree(w.cache);
    await new Promise(r => setTimeout(r, 30));
    await w.search({ query: 'zorp' }); await w.search({ type: 'song' }); await w.search({ query: 'zzz' });
    assert.deepEqual(tree(w.catalogue), before, 'bytes, sizes, mtimes and the list of files must be identical');
    assert.deepEqual(tree(w.cache), cacheBefore);
    assert.deepEqual(fs.readdirSync(w.tmp), [], 'temp copies are deleted again');
  });

  test('picks up new changes after the files change', async t => {
    const w = await world(t);
    assert.deepEqual(await w.names({ query: 'brand new' }), []);
    await writeCatalogue(w.catalogue, '300', { main: [byCategory('flower', asset('8001', 'Brand New Zibbo', 1))] });
    assert.deepEqual(await w.names({ query: 'brand new' }), ['Brand New Zibbo']);
  });

  test('a damaged database is reported, and the readable ones still work', async t => {
    const w = await world(t);
    fs.mkdirSync(path.join(w.catalogue, '999')); fs.writeFileSync(path.join(w.catalogue, '999', 'rp.db'), 'this is not a database'.repeat(50));
    const r = await w.search({ query: 'quibbly' });
    assert.equal(r.results.length, 1);
    assert.equal(r.catalogue.unreadable.length, 1);
    assert.match(r.catalogue.unreadable[0].reason, /not a readable catalogue database/);
  });

  test('clear errors: no catalogue folder, no databases, only damaged databases, bad type, nothing to search', async t => {
    const w = await world(t, { dbs: { 1: { main: [] } } });
    fs.rmSync(path.join(w.catalogue, '1'), { recursive: true });
    await w.refuses('search_assets', { query: 'x' }, /no catalogue databases/);
    fs.rmSync(w.catalogue, { recursive: true });
    await w.refuses('search_assets', { query: 'x' }, /catalogue folder not found/);
    fs.mkdirSync(path.join(w.catalogue, '5'), { recursive: true }); fs.writeFileSync(path.join(w.catalogue, '5', 'rp.db'), 'junk'.repeat(100));
    await w.refuses('search_assets', { query: 'x' }, /could not read any catalogue database/);
    await w.refuses('search_assets', { query: 'x', type: 'banana' }, /type|Invalid/i);
    await w.refuses('search_assets', {}, /query, a type, or both/);
    assert.deepEqual(fs.readdirSync(w.tmp), []);
  });

  test('refuses to copy when the disk would be left too full, and says so', async t => {
    const w = await world(t, { env: { CAPCUT_MIN_FREE_GB: '99999999' } });
    await w.refuses('search_assets', { query: 'zorp' }, /free disk space/);
    assert.deepEqual(fs.readdirSync(w.tmp), []);
  });

  test('hostile query strings are plain text: no error, no effect, nothing created', async t => {
    const w = await world(t);
    const before = tree(w.catalogue);
    const queries = ["'", "\"", "'; DROP TABLE http_cache; --", '`id`', '$(touch /tmp/capcut-mcp-pwned)', '${HOME}', 'a\nb', 'nul\u0000byte', '%', '_', '%_%', '\\', 'x'.repeat(100000),
      '😀 émoji ünï ✓', '../../etc/passwd', '--help', '-version', '.shell id'];
    for (const query of queries) {
      const r = await w.client.callTool({ name: 'capcut_search_assets', arguments: { query } });
      assert.ok(!r.isError, `query ${JSON.stringify(query.slice(0, 20))}: ${r.content[0].text.slice(0, 200)}`);
      assert.deepEqual(JSON.parse(r.content[0].text).results, []);
    }
    assert.ok(!fs.existsSync('/tmp/capcut-mcp-pwned'));
    assert.deepEqual(tree(w.catalogue), before);
    assert.ok((await w.names({ query: 'zorp' })).length > 0, 'the server still works afterwards');
  });

  test('old leftover temp copies are swept; young ones, other folders and symlinks are left alone', async t => {
    const w = await world(t);
    const old = path.join(w.tmp, 'capcut-mcp-cat-old'), young = path.join(w.tmp, 'capcut-mcp-cat-young'), other = path.join(w.tmp, 'other-old'), link = path.join(w.tmp, 'capcut-mcp-cat-link');
    const target = path.join(w.home, 'precious'); fs.mkdirSync(target); fs.writeFileSync(path.join(target, 'keep.txt'), 'keep');
    for (const d of [old, young, other]) { fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'rp.db'), 'x'); }
    fs.symlinkSync(target, link);
    const past = new Date(Date.now() - 2 * 3600e3);
    for (const d of [old, other, target]) fs.utimesSync(d, past, past);
    fs.lutimesSync(link, past, past);
    await w.search({ query: 'zorp' });
    assert.ok(!fs.existsSync(old), 'an old copy is removed');
    assert.ok(fs.existsSync(young), 'a young one may belong to another running server');
    assert.ok(fs.existsSync(other), 'folders with other names are not touched');
    assert.ok(fs.lstatSync(link).isSymbolicLink() && fs.existsSync(path.join(target, 'keep.txt')), 'a symlink is neither followed nor removed');
  });

  test('a change in only the -wal file triggers a rebuild; no change does not', async t => {
    const w = await world(t);
    const first = (await w.search({ query: 'zorp' })).catalogue.indexedAt;
    await new Promise(r => setTimeout(r, 15));
    assert.equal((await w.search({ query: 'zorp' })).catalogue.indexedAt, first, 'unchanged files are not read again');
    fs.appendFileSync(path.join(w.catalogue, '100', 'rp.db-wal'), Buffer.alloc(64));      // a partial frame: SQLite ignores it, but the size changed
    const second = (await w.search({ query: 'zorp' })).catalogue.indexedAt;
    assert.notEqual(second, first);
  });

  test('malformed items and bodies are skipped, the rest of the database is still read', async t => {
    const bad = (url, body) => ({ url, body });
    const good = byCategory('flower', asset('6001', 'Survivor Zing', 1));
    const w = await world(t, { dbs: { 1: { main: [
      bad('/artist/v1/effect/get_resources_by_category_id_X_flower_App Store', JSON.stringify({ data: { effect_item_list: ['plain text', 12, null, [1], { common_attr: 'oops' }, { common_attr: { id: '6002', effect_id: '6002', effect_type: 1, title: 'Odd Extra', extra: '{not json', business_info: 5 } }, asset('6003', 'Fine Zing', 1)] } })),
      bad('/artist/v1/panel/get_panel_info_Y__App Store', JSON.stringify({ data: { categories: ['x', { category_id: 9, category_name: 'Group Nine' }], category_resources: { 9: { effect_item_list: ['str', asset('6004', 'Panel Zing', 19)] }, 10: 'text', 11: null } } })),
      bad('/artist/v1/effect/get_resources_by_category_id_Z_flower_App Store', 'this is not json {'),
      bad('/lv/v1/get_collection_songs_Q', JSON.stringify({ data: { songs: ['str', null, { id: 5, title: 'Song Zing', paid_type: 'weird' }] } })),
      good] } } });
    const r = await w.search({ query: 'zing', limit: 100 });
    assert.deepEqual(r.results.map(x => x.name).sort(), ['Fine Zing', 'Odd Extra'.replace('Odd Extra', 'Panel Zing'), 'Song Zing', 'Survivor Zing'].sort());
    assert.equal(r.catalogue.unreadable, undefined);
    assert.equal((await w.search({ query: 'odd extra' })).results[0].isPro, null, 'unreadable flags give null, not a guess');
    assert.equal((await w.search({ query: 'panel zing' })).results[0].category, 'Group Nine');
  });

  for (const how of ['SIGTERM', 'SIGINT', 'stdin closed']) test(`stopping the server (${how}) in the middle of a search removes the temp copy and stops sqlite3`, async t => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-cat-sig-')));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const catalogue = path.join(home, 'ressdk_db'), tmp = path.join(home, 'tmp');
    fs.mkdirSync(catalogue); fs.mkdirSync(tmp);
    await writeCatalogue(catalogue, '1', { main: [byCategory('flower', asset('1', 'Slow Zing', 1))] });
    // a stand-in sqlite3 that answers -version and otherwise hangs, in a script that is not replaced by sleep (so only a process-group kill reaches it)
    const wrapper = path.join(home, 'slow-sqlite3');
    fs.writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = "-version" ]; then echo 3.0; exit 0; fi\necho $$ > "${home}/wrapper.pid"\nsleep 120 &\necho $! > "${home}/sleep.pid"\nwait\n`, { mode: 0o755 });
    const server = spawn(process.execPath, [SERVER], { env: { PATH: process.env.PATH, HOME: home, TMPDIR: tmp, CAPCUT_DRAFTS_DIR: path.join(home, 'd'), CAPCUT_CATALOGUE_DIR: catalogue, CAPCUT_SQLITE3: wrapper }, stdio: ['pipe', 'ignore', 'ignore'] });
    t.after(() => { try { server.kill('SIGKILL'); } catch { /* gone */ } for (const f of ['wrapper.pid', 'sleep.pid']) try { process.kill(Number(fs.readFileSync(path.join(home, f), 'utf8')), 'SIGKILL'); } catch { /* gone */ } });
    const exited = new Promise(r => server.on('exit', r));
    const send = o => server.stdin.write(JSON.stringify(o) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'capcut_search_assets', arguments: { query: 'zing' } } });
    for (let i = 0; i < 100 && !(fs.existsSync(path.join(home, 'sleep.pid')) && fs.readdirSync(tmp).length); i++) await new Promise(r => setTimeout(r, 100));
    assert.equal(fs.readdirSync(tmp).length, 1, 'the copy exists while sqlite3 runs');
    const pids = ['wrapper.pid', 'sleep.pid'].map(f => Number(fs.readFileSync(path.join(home, f), 'utf8')));
    if (how === 'stdin closed') server.stdin.end(); else server.kill(how);
    await exited;
    const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 50 && pids.some(alive); i++) await new Promise(r => setTimeout(r, 100));      // a killed process may linger briefly until it is reaped
    assert.deepEqual(fs.readdirSync(tmp), [], 'the temp copy is gone');
    for (const pid of pids) assert.throws(() => process.kill(pid, 0), /ESRCH/, `process ${pid} is still running`);
  });

  test('says clearly when the sqlite3 tool is missing', async t => {
    const w = await world(t, { env: { CAPCUT_SQLITE3: '/nonexistent/sqlite3' } });
    await w.refuses('search_assets', { query: 'zorp' }, /sqlite3 command line tool was not found/);
    assert.deepEqual(fs.readdirSync(w.tmp), []);
  });
});

// opt-in: run against the real catalogue, read-only, and print counts only
test('smoke: real catalogue (set CAPCUT_CATALOGUE_SMOKE=1)', { skip: process.env.CAPCUT_CATALOGUE_SMOKE ? false : 'set CAPCUT_CATALOGUE_SMOKE=1 to run against the real catalogue' }, async () => {
  const { searchAssets, TYPES } = await import('../src/catalogue.js');
  const counts = {};
  for (const type of TYPES) counts[type] = (await searchAssets({ type, query: '', limit: 1 })).total;
  const r = await searchAssets({ query: 'a', limit: 1 });
  console.log('catalogue smoke counts:', JSON.stringify({ perType: counts, total: r.catalogue.assets, databases: r.catalogue.databases.length, unreadable: r.catalogue.unreadable?.length ?? 0 }));
  assert.ok(Object.values(counts).some(n => n > 0));
});
