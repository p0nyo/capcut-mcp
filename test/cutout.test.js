// capcut_remove_background (CC-124): a copy of a clip's file with a transparent background. The suite uses a stub segmenter
// (a shell script that keys out the one plain background colour) so it needs no model; one test runs the real Apple Vision helper
// when this machine can build it. All media is generated here.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { check } from '../src/cutout.js';
import { setup, findSegment, findMaterial, media } from './helpers/harness.js';
import { US, sampleContent, MAIN_ID } from './helpers/fixtures.js';

const draft = 'Sample';
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-cutout-')));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const ff = (name, ...args) => { const out = path.join(dir, name); execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, out]); return out; };
const lav = x => ['-f', 'lavfi', '-i', x];

// the stub: matte = everything that is not the plain blue background (chromakey 0x2060a0), as an 8-bit grey PNG per frame
const stub = path.join(dir, 'segment-stub.sh');
fs.writeFileSync(stub, `#!/bin/sh\nfor f in "$1"/*; do n=$(basename "$f"); n="\${n%.*}.png"; ffmpeg -nostdin -v error -y -i "$f" -vf "format=yuv420p,chromakey=0x2060a0:0.08:0.0,format=yuva420p,alphaextract,format=gray" "$2/$n" || exit 4; done\n`, { mode: 0o755 });
const nothing = path.join(dir, 'segment-none.sh');
fs.writeFileSync(nothing, `#!/bin/sh\nfor f in "$1"/*; do n=$(basename "$f"); n="\${n%.*}.png"; ffmpeg -nostdin -v error -y -i "$f" -vf "format=gray,geq=lum='0'" "$2/$n" || exit 4; done\n`, { mode: 0o755 });
const broken = path.join(dir, 'segment-broken.sh');
fs.writeFileSync(broken, `#!/bin/sh\nfor f in "$1"/*; do n=$(basename "$f"); n="\${n%.*}.png"; cp "$f" "$2/$n"; echo boom >&2; exit 1; done\n`, { mode: 0o755 });

// 320x180, 24 fps, 2 s: a red box (x 100..180, y 40..140, moving 20 px/s) on a plain blue background, with a tone
const scene = 'color=c=0x2060a0:s=320x180:r=24:d=2';
const MOVE = ['-filter_complex', "[0][1]overlay=x='100+t*20':y=40[v]", '-map', '[v]'];
const red = lav('color=c=red:s=80x100:r=24:d=2');
const clip = ff('person.mp4', ...lav(scene), ...red, ...lav('sine=f=440:d=2'), ...MOVE, '-map', '2:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac');
const still = ff('portrait.png', ...lav('color=c=0x2060a0:s=200x120'), '-vf', 'drawbox=x=60:y=20:w=80:h=80:color=red:t=fill', '-frames:v', '1');

const alphaAt = (file, sec, w, h) => {   // alpha plane scaled to w x h
  const b = execFileSync('ffmpeg', ['-v', 'error', '-ss', String(sec), '-i', file, '-frames:v', '1', '-vf', `alphaextract,scale=${w}:${h}:flags=area,format=gray`, '-f', 'rawvideo', '-'], { maxBuffer: 1 << 24 });
  return Array.from(b);
};
const probe = (file, entries) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', entries, '-of', 'json', file]).toString());
const frames = file => Number(probe(file, 'stream=nb_read_frames').streams[0].nb_read_frames);

function content(vid = clip, img = still) {
  const c = sampleContent(media, MAIN_ID);
  c.materials.videos[0] = { ...c.materials.videos[0], path: vid, width: 320, height: 180, has_audio: true, duration: 2 * US };
  c.materials.videos[1] = { ...c.materials.videos[1], path: img, width: 200, height: 120 };
  const v = findSegment(c, 'SEG-VIDEO');
  Object.assign(v, { speed: 2, source_timerange: { start: 0.25 * US, duration: 1.5 * US }, target_timerange: { start: 0, duration: 0.75 * US }, common_keyframes: [{ id: 'KF', property_type: 'KFTypeScaleX', keyframe_list: [{ id: 'K1', time_offset: 0, values: [1] }] }] });
  return c;
}
async function world(t, { vid, env = {}, ...opts } = {}) {
  const w = await setup(t, { env: { CAPCUT_MCP_SEGMENTER: stub, ...env }, ...opts });
  w.add(draft, content(vid));
  w.run = (segmentId, extra = {}) => w.call('remove_background', { draft, segmentId, ...extra });
  w.snap = async () => JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' }));
  w.outDir = w.file('Resources/mcp_cutout');
  return w;
}
const VIDEO = 'SEG-VIDEO', IMAGE = 'SEG-IMAGE';
const matPath = (c, id) => findMaterial(c, findSegment(c, id).material_id).path;

for (const style of ['mac', 'windows']) describe(`remove_background: ${style} project`, () => {
  test('video: alpha copy with the same frames, length and sound; the subject is opaque and the background clear; edits and original stay', async t => {
    const w = await world(t, { style });
    const original = fs.readFileSync(clip), before = w.content();
    const r = await w.run(VIDEO);
    assert.equal(r.changed, true); assert.equal(r.kind, 'video'); assert.equal(r.reusedFile, false);
    assert.ok(r.file.includes('/Resources/mcp_cutout/person-cutout-') && r.file.endsWith('.mov'), r.file);
    assert.match(r.pixelFormat, /yuva444/); assert.equal(r.framesCut, 48);
    assert.ok(r.foregroundPercent > 10 && r.foregroundPercent < 25, `${r.foregroundPercent}% (the box covers 14%)`);
    assert.ok(r.warnings.some(x => /UNVERIFIED/.test(x)) && r.warnings.some(x => /main track/.test(x)));
    assert.deepEqual(fs.readFileSync(clip), original);
    const info = probe(r.file, 'stream=codec_name,pix_fmt,width,height,nb_read_frames:format=duration').streams;
    assert.equal(info[0].codec_name, 'prores'); assert.match(info[0].pix_fmt, /^yuva/); assert.equal(info[0].width, 320); assert.equal(frames(r.file), frames(clip));
    assert.equal(info[1].codec_name, 'pcm_s16le');
    const d = x => parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', x]).toString());
    assert.ok(Math.abs(d(r.file) - d(clip)) < 0.06, `${d(clip)} ${d(r.file)}`);
    // alpha at t = 1 s: the box has moved to x 120..200 (16 cols of 20 px), rows y 40..140
    const a = alphaAt(r.file, 1, 16, 9);
    assert.ok(a[4 * 16 + 8] > 240, `inside the box ${a[4 * 16 + 8]}`);
    assert.ok(a[0] < 15 && a[8 * 16 + 15] < 15 && a[4 * 16 + 1] < 15, 'corners and the left are clear');
    assert.deepEqual(fs.readdirSync(w.outDir).sort(), [path.basename(r.file), `${path.basename(r.file)}.json`], 'no temporary files');
    const c = await w.save(), seg = findSegment(c, VIDEO), m = findMaterial(c, seg.material_id);
    assert.equal(seg.material_id, 'MAT-VIDEO'); assert.equal(m.path, r.file);
    assert.deepEqual(seg, findSegment(before, VIDEO));
    assert.deepEqual(c.materials.speeds, before.materials.speeds);
    assert.deepEqual(c.tracks[1], before.tracks[1]);
    assert.equal(findMaterial(c, 'MAT-IMAGE').path, still);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('image: a PNG with alpha at the same size', async t => {
    const w = await world(t, { style });
    const r = await w.run(IMAGE);
    assert.equal(r.kind, 'image'); assert.ok(r.file.endsWith('.png'));
    const s = probe(r.file, 'stream=pix_fmt,width,height').streams[0];
    assert.deepEqual([s.pix_fmt, s.width, s.height], ['rgba', 200, 120]);
    const a = alphaAt(r.file, 0, 10, 6);
    assert.ok(a[3 * 10 + 5] > 240 && a[0] < 15 && a[3 * 10 + 9] < 15, a.join(','));
    assert.equal((await w.save(), matPath(await w.save(), IMAGE)), r.file);
    assert.deepEqual(fs.readdirSync(w.outDir).sort(), [path.basename(r.file), `${path.basename(r.file)}.json`]);
  });
});

describe('remove_background: plan, run again, restore, sharing, undo', () => {
  test('dryRun reports frames, seconds, bytes and free disk and writes nothing', async t => {
    const w = await world(t);
    const disk = w.disk(), snap = await w.snap();
    const r = await w.run(VIDEO, { dryRun: true });
    assert.equal(r.dryRun, true); assert.equal(r.frames, 48); assert.ok(r.estimatedSeconds >= 1); assert.ok(r.estimatedBytes > 1e6); assert.ok(r.freeBytes > r.estimatedBytes);
    assert.match(r.codec, /prores/); assert.match(r.diskNote, /twice/);
    assert.equal(fs.existsSync(w.outDir), false); assert.deepEqual(w.disk(), disk); assert.equal(await w.snap(), snap);
    // an image's plan
    assert.equal((await w.run(IMAGE, { dryRun: true })).frames, 1);
    // a machine without the helper: said in the plan
    const none = await world(t, { env: { CAPCUT_MCP_SEGMENTER: path.join(dir, 'missing') } });
    assert.ok((await none.run(VIDEO, { dryRun: true })).warnings.some(x => /cannot be built/.test(x)));
  });

  test('a second run changes nothing; restore brings back the original path and fields (also after a save); one undo step', async t => {
    const w = await world(t);
    const c0 = content();
    Object.assign(c0.materials.videos[0], { local_material_id: 'LOCAL-1', origin_material_id: 'ORIGIN-1' });
    w.add(draft, c0);
    const r = await w.run(VIDEO);
    const snap = await w.snap();
    const again = await w.run(VIDEO);
    assert.equal(again.changed, false); assert.equal(await w.snap(), snap);
    let c = await w.save();
    assert.deepEqual([findMaterial(c, 'MAT-VIDEO').local_material_id, findMaterial(c, 'MAT-VIDEO').origin_material_id], ['', '']);
    const back = await w.run(VIDEO, { restore: true });
    assert.equal(back.restored, true); assert.equal(back.file, clip);
    c = await w.save();
    assert.deepEqual(c.materials.videos, c0.materials.videos);
    assert.equal((await w.run(VIDEO, { restore: true })).changed, false);
    const third = await w.run(VIDEO);
    assert.equal(third.reusedFile, true); assert.equal(third.file, r.file);
    const u = await w.call('undo', { draft });
    assert.equal(u.undone, true); assert.equal(u.unsavedEdits, false);
    c = await w.save();
    assert.equal(findMaterial(c, 'MAT-VIDEO').path, clip, 'one undo step undoes the whole change');
  });

  test('a file used by two clips: the other clip keeps the original', async t => {
    const w = await world(t);
    const c0 = content();
    c0.tracks[0].segments.push({ ...structuredClone(findSegment(c0, VIDEO)), id: 'SEG-VIDEO-2', target_timerange: { start: 3 * US, duration: 1 * US }, extra_material_refs: [] });
    w.add(draft, c0);
    const r = await w.run(VIDEO);
    assert.deepEqual(r.sharedWith, ['SEG-VIDEO-2']);
    const c = await w.save();
    assert.equal(matPath(c, VIDEO), r.file); assert.equal(matPath(c, 'SEG-VIDEO-2'), clip);
    assert.equal((await w.call('validate', { draft })).ok, true);
    await w.run(VIDEO, { restore: true });
    assert.equal(matPath(await w.save(), VIDEO), clip);
  });

  test('discard leaves the timeline as it was', async t => {
    const w = await world(t);
    const snap = await w.snap();
    await w.run(VIDEO);
    assert.notEqual(await w.snap(), snap);
    await w.call('discard', { draft });
    assert.equal(await w.snap(), snap);
  });
});

describe('remove_background: refusals, cleanup, cancel safety', () => {
  test('refused with the project untouched', async t => {
    const w = await world(t);
    const c0 = content();
    const add = (id, mat, over = {}) => { c0.materials.videos.push(mat); c0.tracks[0].segments.push({ ...structuredClone(findSegment(c0, VIDEO)), id, material_id: mat.id, extra_material_refs: [], target_timerange: { start: 10 * US, duration: US }, ...over }); };
    add('SEG-REV', { id: 'M-REV', type: 'video', path: clip }, { reverse: true });
    add('SEG-GONE', { id: 'M-GONE', type: 'video', path: path.join(dir, 'gone.mp4') });
    add('SEG-AUDIOFILE', { id: 'M-AF', type: 'video', path: media.audio });
    const rotated = ff('rotated.mov', '-display_rotation', '90', '-i', clip, '-c', 'copy');
    const late = ff('late.mp4', '-itsoffset', '0.5', ...lav(scene), ...red, ...MOVE, '-c:v', 'libx264', '-pix_fmt', 'yuv420p');
    add('SEG-LATE', { id: 'M-LATE', type: 'video', path: late });
    add('SEG-ROT', { id: 'M-ROT', type: 'video', path: rotated });
    fs.writeFileSync(path.join(dir, 'fake.mp4'), '#EXTM3U\nfile:/etc/hosts\n');
    add('SEG-FAKE', { id: 'M-FAKE', type: 'video', path: path.join(dir, 'fake.mp4') });
    w.add(draft, c0);
    const disk = w.disk(), snap = await w.snap();
    const no = (id, pattern, extra = {}) => w.refuses('remove_background', { draft, segmentId: id, ...extra }, pattern);
    await no('SEG-TEXT', /text track/); await no('SEG-AUDIO', /audio track/); await no('nope', /nope/);
    await no('SEG-REV', /reversed/); await no('SEG-GONE', /missing/); await no('SEG-AUDIOFILE', /no picture/);
    await no('SEG-LATE', /starts .* after the start/); await no('SEG-ROT', /stored rotated/); await no('SEG-FAKE', /not an ordinary/);
    w.setCapCut('open');
    await no(VIDEO, /CapCut is running/);
    w.setCapCut('closed');
    assert.deepEqual(w.disk(), disk); assert.equal(await w.snap(), snap); assert.equal(fs.existsSync(w.outDir), false);
  });

  test('more than 9000 frames is refused before anything is written', async t => {
    const long = ff('long.mp4', ...lav('color=c=0x2060a0:s=16x16:r=120:d=76'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p');
    const w = await world(t);
    const c0 = content();
    c0.materials.videos[0].path = long;
    w.add(draft, c0);
    await w.refuses('remove_background', { draft, segmentId: VIDEO }, /limited to 9000/);
    await w.refuses('remove_background', { draft, segmentId: VIDEO, dryRun: true }, /limited to 9000/);
    assert.equal(fs.existsSync(w.outDir), false);
  });

  test('a finished copy without alpha is not kept', () => {
    const flat = ff('flat.mov', ...lav(scene), '-c:v', 'prores_ks', '-pix_fmt', 'yuv422p10le');
    assert.throws(() => check({ kind: 'video', frames: 48, info: { width: 320, height: 180, durationSec: 2, rate: 24 } }, flat), /no alpha channel/);
    const good = ff('good.mov', ...lav(scene), '-vf', 'format=yuva444p10le', '-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le');
    assert.match(check({ kind: 'video', frames: 48, info: { width: 320, height: 180, durationSec: 2, rate: 24 } }, good), /yuva/);
  });

  test('a compound clip is refused', async t => {
    const w = await world(t);
    const c0 = content();
    c0.materials.drafts = [{ id: 'DRAFT-1', type: 'combination' }];
    findSegment(c0, VIDEO).material_id = 'DRAFT-1';
    w.add(draft, c0);
    await w.refuses('remove_background', { draft, segmentId: VIDEO }, /compound|not a plain/);
  });

  test('not enough disk space: refused before anything is written', async t => {
    const w = await world(t, { env: { TEST_FREE_BYTES: '1500000000' } });
    const disk = w.disk();
    await w.refuses('remove_background', { draft, segmentId: VIDEO }, /not enough disk space/);
    assert.equal(fs.existsSync(w.outDir), false); assert.deepEqual(w.disk(), disk);
  });

  test('no subject in any frame: refused, nothing left behind', async t => {
    const w = await world(t, { env: { CAPCUT_MCP_SEGMENTER: nothing } });
    await w.refuses('remove_background', { draft, segmentId: VIDEO }, /no foreground subject/);
    assert.equal(fs.existsSync(w.outDir), false);
    assert.ok(!(await w.call('read_timeline', { draft })).unsavedEdits);
  });

  test('a helper that fails part way, or ffmpeg failing at the last step, leaves no file and no folder', async t => {
    const w = await world(t, { env: { CAPCUT_MCP_SEGMENTER: broken } });
    await w.refuses('remove_background', { draft, segmentId: VIDEO }, /failed \(boom\)/);
    assert.equal(fs.existsSync(w.outDir), false);
    const bin = fs.mkdtempSync(path.join(dir, 'bin-'));
    const real = execFileSync('/usr/bin/which', ['ffmpeg']).toString().trim();
    fs.writeFileSync(path.join(bin, 'ffmpeg'), `#!/bin/sh\nfor a; do last="$a"; done\ncase "$last" in *.part-*.mov|*.part-*.png) echo half > "\${last#file:}"; echo boom2 >&2; exit 1;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const v = await world(t, { pathEnv: `${bin}${path.delimiter}${process.env.PATH}` });
    await v.refuses('remove_background', { draft, segmentId: VIDEO }, /boom2/);
    assert.equal(fs.existsSync(v.outDir), false);
    assert.ok(!(await v.call('read_timeline', { draft })).unsavedEdits);
  });

  test('leftovers of a killed run are removed; a live process\'s are not; a cut-out whose record is gone is not cut out again', async t => {
    const w = await world(t);
    fs.mkdirSync(w.outDir, { recursive: true });
    const dead = path.join(w.outDir, '.part-2147483646-old.mov.work'), alive = path.join(w.outDir, `.part-${process.ppid}-keep.mov`);
    fs.mkdirSync(path.join(dead, 'frames'), { recursive: true }); fs.writeFileSync(path.join(dead, 'frames', 'f1.jpg'), 'x'); fs.writeFileSync(alive, 'x');
    const r = await w.run(VIDEO);
    assert.equal(fs.existsSync(dead), false); assert.equal(fs.existsSync(alive), true);
    fs.rmSync(alive);
    fs.rmSync(`${r.file}.json`);
    await w.refuses('remove_background', { draft, segmentId: VIDEO }, /record .* missing/);
  });

  test('a link in place of the output folder is refused', async t => {
    const w = await world(t);
    const elsewhere = fs.mkdtempSync(path.join(dir, 'elsewhere-'));
    fs.mkdirSync(w.file('Resources'), { recursive: true });
    fs.symlinkSync(elsewhere, w.outDir);
    await w.refuses('remove_background', { draft, segmentId: VIDEO }, /link or not a folder/);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  });
});

// the real helper: Apple Vision on a figure over a busy picture. Skipped where it cannot be built (not macOS 14+, no swiftc).
const major = Number(String(spawnSync('sw_vers', ['-productVersion']).stdout || '').split('.')[0]);
const canBuild = process.platform === 'darwin' && major >= 14 && spawnSync('swiftc', ['--version']).status === 0;
describe('remove_background: the Apple Vision helper', { skip: !canBuild && 'needs macOS 14+ and swiftc' }, () => {
  test('cuts a figure out of a busy background', async t => {
    const busy = ff('busy.mp4', ...lav('testsrc2=s=640x360:d=1:r=12'), '-vf', 'drawbox=x=200:y=60:w=160:h=260:color=0xd2691e:t=fill,drawbox=x=230:y=20:w=100:h=100:color=0xf5cba7:t=fill', '-c:v', 'libx264', '-pix_fmt', 'yuv420p');
    const w = await setup(t, { env: { CAPCUT_MCP_SEGMENTER: '' } });
    const c = content(busy);
    c.materials.videos[0] = { ...c.materials.videos[0], width: 640, height: 360, has_audio: false, duration: 1 * US };
    Object.assign(findSegment(c, VIDEO), { speed: 1, source_timerange: { start: 0, duration: 1 * US }, target_timerange: { start: 0, duration: 1 * US } });
    w.add(draft, c);
    const r = await w.call('remove_background', { draft, segmentId: VIDEO });
    assert.equal(r.framesCut, 12);
    const a = alphaAt(r.file, 0.5, 16, 9);
    assert.ok(a[4 * 16 + 7] > 230, `inside ${a[4 * 16 + 7]}`);
    assert.ok(a[0] < 20 && a[4 * 16 + 1] < 20 && a[4 * 16 + 14] < 20, 'background clear');
  });
});
