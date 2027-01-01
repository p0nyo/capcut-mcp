// scripts/compare-projects.js (CC-007): shows a known change, shows nothing for identical projects, and writes nothing.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { media } from './helpers/harness.js';
import { US, sampleContent, writeProject, writeTimeline, OTHER_ID } from './helpers/fixtures.js';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../scripts/compare-projects.js');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-mcp-compare-')));
const drafts = path.join(root, 'drafts');   // CAPCUT_DRAFTS_DIR for the runs; projects made by make() live here
fs.mkdirSync(drafts);
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;
const make = (change, style = 'windows') => {
  const dir = path.join(drafts, `p${++n}`), c = sampleContent(media);
  if (change) change(c);
  writeProject(dir, c, { style, copies: false });
  return dir;
};
const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { ...process.env, CAPCUT_DRAFTS_DIR: drafts } });
const snapshot = () => {
  const out = {};
  const walk = p => { for (const e of fs.readdirSync(p, { withFileTypes: true })) { const f = path.join(p, e.name); if (e.isSymbolicLink()) continue; if (e.isDirectory()) walk(f); else { const s = fs.statSync(f); out[f] = [s.mtimeMs, s.size, crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')]; } } };
  walk(root); return out;
};
const U = i => `${String(i).padStart(8, '0')}-AAAA-BBBB-CCCC-DDDDDDDDDDDD`;
const manySegs = (c, count) => { c.tracks[0].segments = Array.from({ length: count }, (_, i) => ({ id: U(i + 1), material_id: 'MAT-VIDEO', speed: 1, target_timerange: { start: i * US, duration: US } })); };

describe('compare-projects', () => {
  const before = make();
  test('identical projects show no differences', () => {
    const r = run(before, make());
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /No structural differences/);
  });
  test('volatile fields are counted; a renamed id and references following it are not differences', () => {
    const a = make(c => { c.markers = [{ id: U(1), some_ref: U(1) }]; c.update_time = 1; });
    const b = make(c => { c.markers = [{ id: U(2), some_ref: U(2) }]; c.update_time = 2; });
    const r = run(a, b);
    assert.match(r.stdout, /No structural differences/);
    assert.match(r.stdout, /ignored volatile fields.*ids renamed x1.*update_time x1/);
  });
  test('a reference pointing at a different id shows as changed, with ids shortened', () => {
    const a = make(c => { c.tracks[0].segments[0].material_id = U(7); }), b = make(c => { c.tracks[0].segments[0].material_id = U(8); });
    const r = run(a, b);
    assert.match(r.stdout, /~ tracks\[TRACK-VIDEO\]\.segments\[SEG-VIDEO\]\.material_id {2}"00000007" -> "00000008"/);
    assert.match(run(a, b, '--all-ids').stdout, /material_id/);
  });
  test('version and platform are volatile only at the top level', () => {
    const r = run(make(c => { c.version = 1; c.platform = { os: 'a' }; c.materials.videos[0].version = 'v1'; }), make(c => { c.version = 2; c.platform = { os: 'b' }; c.materials.videos[0].version = 'v2'; }));
    assert.match(r.stdout, /~ materials\.videos\[MAT-VIDEO\]\.version/);
    assert.doesNotMatch(r.stdout, /~ version|~ platform/);
    assert.match(r.stdout, /version x1, platform x1/);
  });
  test('an added marker is shown in full, with path and nested data', () => {
    const r = run(before, make(c => { c.markers = [{ title: 'beat', time: 1.5 * US, color: 3, extra: { deep: [1, 2] } }]; }));
    assert.match(r.stdout, /^\+ markers$/m);
    assert.match(r.stdout, /title: "beat"/);
    assert.match(r.stdout, /deep: \[1, 2\]/);
  });
  test('a speed change is shown as one changed value, with summary counts first', () => {
    const r = run(before, make(c => { c.tracks[0].segments[0].speed = 2; }));
    assert.match(r.stdout.split('\n')[0], /1 difference\(s\): 0 added, 0 removed, 1 changed, 0 moved/);
    assert.match(r.stdout, /~ tracks\[TRACK-VIDEO\]\.segments\[SEG-VIDEO\]\.speed {2}1 -> 2/);
  });
  test('an added filter shows its path and nested curve; keyframe controls appear; --full lifts the caps', () => {
    const after = make(c => {
      c.materials.filters = [{ id: 'F-1', type: 'filter', path: 'invented/lut.cube', version: 'v9', platform: 'all', curve: { points: Array.from({ length: 30 }, (_, i) => [i, i * 2]) }, long: 'x'.repeat(200) }];
      c.tracks[0].segments[0].common_keyframes = [{ property_type: 'KFTypePositionX', keyframe_list: [{ time_offset: 0, left_control: { x: 0.1, y: 0 }, right_control: { x: 0.9, y: 1 } }] }];
    });
    const r = run(before, after);
    assert.match(r.stdout, /path: "invented\/lut\.cube"/);
    assert.match(r.stdout, /version: "v9"/);
    assert.match(r.stdout, /platform: "all"/);
    assert.match(r.stdout, /left_control: \{/);
    assert.match(r.stdout, /right_control: \{/);
    assert.match(r.stdout, /\[30 items\]/);
    assert.match(r.stdout, /more items/);
    assert.ok(!r.stdout.includes('x'.repeat(100)));
    const f = run(before, after, '--full');
    assert.ok(f.stdout.includes('x'.repeat(200)));
    assert.doesNotMatch(f.stdout, /more items|more lines/);
  });
  test('an added effect shows the new material and its clip reference', () => {
    const r = run(before, make(c => { c.materials.video_effects = [{ id: 'FX-1', type: 'video_effect', name: 'Invented Glow', value: 0.5 }]; c.tracks[0].segments[0].extra_material_refs.push('FX-1'); }));
    assert.match(r.stdout, /^\+ materials\.video_effects$/m);
    assert.match(r.stdout, /name: "Invented Glow"/);
    assert.doesNotMatch(r.stdout, /length 2 -> 3/);   // the + line says it already
    assert.match(r.stdout, /\+ tracks\[TRACK-VIDEO\]\.segments\[SEG-VIDEO\]\.extra_material_refs\[2\]/);
  });
  test('removed keys and removed array items show as - lines with their content', () => {
    const a = make(c => { c.markers = [{ title: 'one' }, { title: 'two' }]; c.gone = { was: 'here' }; }), b = make(c => { c.markers = [{ title: 'one' }]; });
    const r = run(a, b);
    assert.match(r.stdout, /^- gone$/m);
    assert.match(r.stdout, /was: "here"/);
    assert.match(r.stdout, /^- markers\[1\]$/m);
    assert.match(r.stdout, /title: "two"/);
  });
  test('arrays with ids are paired by id: removing, adding or moving one of 200 reports that one change', () => {
    const base = make(c => manySegs(c, 200));
    const removed = run(base, make(c => { manySegs(c, 200); c.tracks[0].segments.splice(50, 1); }));
    assert.match(removed.stdout.split('\n')[0], /1 difference\(s\): 0 added, 1 removed/);
    assert.match(removed.stdout, /^- tracks\[TRACK-VIDEO\]\.segments\[00000051\] {2}\(was index 50\)$/m);
    const added = run(base, make(c => { manySegs(c, 200); c.tracks[0].segments.splice(10, 0, { id: U(999), speed: 3 }); }));
    assert.match(added.stdout.split('\n')[0], /1 difference\(s\): 1 added, 0 removed/);
    const moved = run(base, make(c => { manySegs(c, 200); const [s] = c.tracks[0].segments.splice(5, 1); c.tracks[0].segments.push(s); }));
    assert.match(moved.stdout.split('\n')[0], /1 difference\(s\): 0 added, 0 removed, 0 changed, 1 moved/);
    assert.match(moved.stdout, /> tracks\[TRACK-VIDEO\]\.segments\[00000006\] {2}moved: index 5 -> 199/);
  });
  test('a small --max cannot hide removals and additions behind changes', () => {
    const a = make(c => { manySegs(c, 20); }), b = make(c => { manySegs(c, 20); c.tracks[0].segments.forEach(s => { s.speed = 2; }); c.tracks[0].segments.splice(3, 1); });
    const r = run(a, b, '--max', '3');
    assert.match(r.stdout, /^- tracks\[TRACK-VIDEO\]\.segments\[00000004\]/m);
    assert.match(r.stdout, /more difference\(s\) not shown/);
    assert.ok(r.stdout.split('\n').length <= 14);
  });
  test('an added or removed array is not also reported as a length change', () => {
    const r = run(make(c => { c.markers = []; }), make(c => { c.markers = [{ t: 1 }]; }));
    assert.doesNotMatch(r.stdout, /length 0 -> 1/);
    assert.match(r.stdout, /^\+ markers\[0\]$/m);
    assert.match(run(make(c => { c.markers = [{ t: 1 }]; }), make(c => { c.markers = []; })).stdout, /^- markers\[0\]$/m);
  });
  test('removals come first, then additions, then moves, then changes', () => {
    const a = make(c => manySegs(c, 30)), b = make(c => {
      manySegs(c, 30);
      const sg = c.tracks[0].segments;
      sg[19].speed = 2;
      sg.splice(2, 1);
      const [m] = sg.splice(9, 1); sg.push(m);
      sg.splice(15, 0, { id: U(777), speed: 1 });
    });
    const out = run(a, b).stdout, at = re => out.search(re);
    const order = [/^- tracks.*00000003/m, /^\+ tracks.*00000777/m, /^> tracks.*0000001[01]/m, /^~ tracks.*speed/m].map(at);
    assert.ok(order.every(i => i >= 0), out);
    assert.deepEqual([...order].sort((x, y) => x - y), order, out);
  });
  test('--max never cuts a removal or addition, only moves and changes', () => {
    const a = make(c => manySegs(c, 30)), b = make(c => {
      manySegs(c, 30);
      c.tracks[0].segments.forEach(s => { s.speed = 2; });
      c.tracks[0].segments.splice(4, 2);
      c.tracks[0].segments.push({ id: U(555), speed: 1 });
    });
    const r = run(a, b, '--max', '1').stdout;
    assert.match(r, /^- tracks.*00000005/m);
    assert.match(r, /^- tracks.*00000006/m);
    assert.match(r, /^\+ tracks.*00000555/m);
    assert.doesNotMatch(r, /^~ /m);
    assert.match(r, /more difference\(s\) not shown/);
  });
  test('one added object is capped per item at 40 lines, and --full lifts the cap', () => {
    const big = {}; for (let i = 0; i < 100; i++) big[`k${String(i).padStart(3, '0')}`] = i;
    const after = make(c => { c.big = big; });
    const r = run(before, after).stdout.trimEnd().split('\n');
    assert.equal(r.length, 1 + 1 + 40 + 1, r.join('\n'));   // summary, path, 40 lines, the "more lines" note
    assert.match(r.at(-1), /more lines \(use --full\)/);
    assert.ok(r.some(l => l.includes('k000')) && !r.some(l => l.includes('k090')));
    const f = run(before, after, '--full').stdout.trimEnd().split('\n');
    assert.equal(f.length, 1 + 1 + 102, f.join('\n'));   // summary, path, { + 100 keys + }
    assert.ok(f.some(l => l.includes('k099')));
  });
  test('ids that are duplicated or empty are not used for pairing: index order is used', () => {
    const dup = run(make(c => { c.markers = [{ id: 'a', v: 1 }, { id: 'a', v: 2 }]; }), make(c => { c.markers = [{ id: 'a', v: 1 }, { id: 'a', v: 3 }]; }));
    assert.match(dup.stdout, /^~ markers\[1\]\.v {2}2 -> 3$/m);
    const empty = run(make(c => { c.markers = [{ id: '', v: 1 }]; }), make(c => { c.markers = [{ id: '', v: 2 }]; }));
    assert.match(empty.stdout, /^~ markers\[0\]\.v {2}1 -> 2$/m);
    const mixed = run(make(c => { c.markers = [{ id: 'a', v: 1 }, { v: 2 }]; }), make(c => { c.markers = [{ id: 'a', v: 1 }, { v: 5 }]; }));
    assert.match(mixed.stdout, /^~ markers\[1\]\.v {2}2 -> 5$/m);
  });
  test('pairing by id needs at least half of the shorter array in common', () => {
    const list = ids => c => { c.markers = ids.map(id => ({ id, v: 1 })); };
    const half = run(make(list(['A1', 'A2', 'A3', 'A4'])), make(list(['A3', 'A4', 'A5', 'A6']))).stdout;   // 2 of 4 in common: paired
    assert.match(half, /^- markers\[A1\]/m);
    assert.match(half, /^\+ markers\[A6\]/m);
    assert.doesNotMatch(half, /^~ /m);
    const less = run(make(list(['A1', 'A2', 'A3', 'A4'])), make(list(['A4', 'A5', 'A6', 'A7']))).stdout;   // 1 of 4: index order
    assert.match(less, /^~ markers\[0\]\.id {2}"A1" -> "A4"$/m);
    assert.doesNotMatch(less, /^[-+] /m);
  });
  test('path and media_path are volatile only under materials', () => {
    const r = run(make(c => { c.extra = { path: 'a', media_path: 'm1' }; c.materials.videos[0].path = 'x'; c.materials.videos[0].media_path = 'm1'; }),
      make(c => { c.extra = { path: 'b', media_path: 'm2' }; c.materials.videos[0].path = 'y'; c.materials.videos[0].media_path = 'm2'; }));
    assert.match(r.stdout, /^~ extra\.path {2}"a" -> "b"$/m);
    assert.match(r.stdout, /^~ extra\.media_path {2}"m1" -> "m2"$/m);
    assert.doesNotMatch(r.stdout, /materials/);
    assert.match(r.stdout, /ignored volatile fields that differ: .*path x1.*media_path x1|media_path x1.*path x1/);
  });
  test('an array, an object, null and a plain value changing into each other is one changed line', () => {
    const r = run(make(c => { c.m1 = []; c.m2 = {}; c.m3 = null; c.m4 = 5; }), make(c => { c.m1 = {}; c.m2 = []; c.m3 = { a: 1 }; c.m4 = { b: 2 }; })).stdout;
    assert.match(r, /^~ m1 {2}\[0 items\] -> \{0 keys\}$/m);
    assert.match(r, /^~ m2 {2}\{0 keys\} -> \[0 items\]$/m);
    assert.match(r, /^~ m3 {2}null -> \{1 keys\}$/m);
    assert.match(r, /^~ m4 {2}5 -> \{1 keys\}$/m);
  });
  test('arrays without ids fall back to index order', () => {
    const r = run(make(c => { c.markers = [{ t: 1 }, { t: 2 }]; }), make(c => { c.markers = [{ t: 1 }, { t: 5 }]; }));
    assert.match(r.stdout, /~ markers\[1\]\.t {2}2 -> 5/);
  });
  test('output is capped and long strings are shortened', () => {
    const mk = t => c => { c.markers = Array.from({ length: 50 }, (_, i) => ({ title: t.repeat(200), i })); };
    const r = run(make(mk('a')), make(mk('m')), '--max', '5');
    assert.match(r.stdout, /more difference\(s\) not shown/);
    assert.ok(r.stdout.split('\n').length <= 9);
    assert.ok(!r.stdout.includes('m'.repeat(60)));
  });
  test('draft names are looked up in the drafts folder; paths (with a slash or leading dot) are used as is', () => {
    const a = path.join(drafts, 'ByNameA'), b = path.join(drafts, 'ByNameB');
    writeProject(a, sampleContent(media), { style: 'mac' });
    writeProject(b, Object.assign(sampleContent(media), { fps: 60 }), { style: 'mac' });
    assert.match(run('ByNameA', 'ByNameB').stdout, /~ fps {2}30 -> 60/);
    assert.match(run(a, b).stdout, /~ fps {2}30 -> 60/);
    const rel = spawnSync(process.execPath, [SCRIPT, './ByNameA', './ByNameB'], { encoding: 'utf8', cwd: drafts });
    assert.match(rel.stdout, /~ fps {2}30 -> 60/);
    const tl = run(a, 'ByNameB', '--timeline', 'x');   // --timeline is for names only
    assert.equal(tl.status, 1);
    assert.match(tl.stderr, /--timeline only works with a draft name/);
    assert.equal(spawnSync(process.execPath, [SCRIPT, 'ByNameA', 'NoSuchDraft'], { encoding: 'utf8', env: { ...process.env, CAPCUT_DRAFTS_DIR: drafts } }).status, 1);
  });
  test('--timeline picks another timeline of a project', () => {
    const a = path.join(drafts, 'MultiA'), b = path.join(drafts, 'MultiB');
    writeProject(a, sampleContent(media), { style: 'mac' });
    writeProject(b, sampleContent(media), { style: 'mac' });
    assert.match(run('MultiA', 'MultiB').stdout, /No structural differences/);
    writeTimeline(b, 'mac', OTHER_ID, { ...sampleContent(media, OTHER_ID), future_setting: 'other timeline', fps: 60 });
    assert.match(run('MultiA', 'MultiB').stdout, /No structural differences/);   // main timelines are still equal
    const r = run('MultiA', 'MultiB', '--timeline', 'Timeline 02');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /~ fps {2}30 -> 60/);
    assert.equal(run('MultiA', 'MultiB', '--timeline', 'Nope').status, 1);
  });
  test('bad input fails with a message, not a stack trace; a corrupt file is named', () => {
    assert.equal(run(before).status, 2);
    const r2 = run(before, path.join(root, 'missing-folder'));
    assert.equal(r2.status, 1);
    assert.doesNotMatch(r2.stderr, /\n\s+at /);
    const bad = make();
    const file = fs.readdirSync(bad).find(f => /^draft_(info|content)\.json$/.test(f));
    fs.writeFileSync(path.join(bad, file), '{ not json');
    const r3 = run(before, bad);
    assert.equal(r3.status, 1);
    assert.match(r3.stderr, new RegExp(`cannot read .*${file.replace('.', '\\.')}`));
  });
  test('a draft name that is a symlink out of the drafts folder is refused', () => {
    const outside = make(), link = path.join(drafts, 'LinkOut');
    fs.mkdirSync(path.join(root, 'elsewhere'), { recursive: true });
    fs.cpSync(outside, path.join(root, 'elsewhere', 'real'), { recursive: true });
    fs.symlinkSync(path.join(root, 'elsewhere', 'real'), link);
    const r = run('LinkOut', before);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /outside the drafts folder/);
  });
  test('a symlink to a sibling folder whose name starts like the drafts folder is refused too', () => {
    const evil = path.join(root, 'drafts-evil');
    fs.mkdirSync(evil, { recursive: true });
    fs.cpSync(make(), path.join(evil, 'real'), { recursive: true });
    fs.symlinkSync(path.join(evil, 'real'), path.join(drafts, 'SiblingLink'));
    const r = run('SiblingLink', before);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /outside the drafts folder/);
  });
  test('it writes nothing: every file in the drafts folder keeps its time, size and hash, and no file appears', () => {
    const a = make(c => manySegs(c, 5)), b = make(c => { manySegs(c, 5); c.tracks[0].segments[0].speed = 3; c.markers = [{ title: 'x' }]; });
    const old = new Date(Date.now() - 86400e3);
    for (const f of Object.keys(snapshot())) fs.utimesSync(f, old, old);
    const s1 = snapshot();
    run(a, b); run(path.basename(a), path.basename(b)); run(a, a, '--max', '3'); run(a, b, '--full', '--all-ids');
    assert.deepEqual(snapshot(), s1);
  });
});
