// capcut_reverse_segment (CC-029): the used part of a clip's file, played backwards. All media is generated here with ffmpeg: the
// pictures are a frame counter (every frame has its own grey level, so which frame is where can be read back), the sound a chirp.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { estimate, MAX_RATE } from '../src/enhance.js';
import { plan, make, check, renderArgs, memoryBytes, readRecord, framesIn } from '../src/reverse.js';
import { setup, findSegment, findMaterial, media } from './helpers/harness.js';
import { US, sampleContent, MAIN_ID } from './helpers/fixtures.js';

const draft = 'Sample';
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-reverse-')));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const ff = (name, ...args) => { const out = path.join(dir, name); execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, out]); return out; };
const lav = x => ['-f', 'lavfi', '-i', x];
const probe = (file, entries, extra = []) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...extra, '-show_entries', entries, '-of', 'json', file]).toString());

// frame N has grey level 16 + 3N (N < 72); sound: a chirp (so forward and backward differ everywhere), 48 kHz mono, 16-bit
const COUNTER = "geq=lum='16+3*N':cb=128:cr=128";
const chirp = lav('aevalsrc=0.5*sin(2*PI*(200*t+400*t*t)):s=48000:d=3:c=mono');
const counter = ff('counter.mov', ...lav('color=c=black:s=64x48:r=24:d=3'), ...chirp, '-vf', `${COUNTER},format=yuv420p`, '-c:v', 'libx264', '-crf', '8', '-g', '12', '-c:a', 'pcm_s16le', '-shortest');
const vfr = ff('vfr.mp4', ...lav('color=c=black:s=64x48:r=24:d=3'), ...chirp, '-vf', `${COUNTER},select='not(eq(mod(n\\,5)\\,2))',format=yuv420p`, '-fps_mode', 'vfr', '-c:v', 'libx264', '-crf', '8', '-c:a', 'aac', '-shortest');
const rotated = ff('rotated.mov', '-display_rotation', '90', '-i', counter, '-c', 'copy');
const silent = ff('silent.mp4', ...lav('color=c=black:s=64x48:r=24:d=3'), '-vf', `${COUNTER},format=yuv420p`, '-c:v', 'libx264', '-crf', '8');
const tone = ff('chirp.wav', ...chirp, '-c:a', 'pcm_s16le');
const still = ff('photo.png', ...lav('testsrc2=s=200x120'), '-frames:v', '1');

// grey level of every frame, in the order they are shown; and their times
const levels = file => { const b = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-fps_mode', 'passthrough', '-vf', 'scale=4:4:flags=area,format=gray', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 26 }); const n = b.length / 16; return Array.from({ length: n }, (_, i) => b.subarray(i * 16, i * 16 + 16).reduce((s, x) => s + x, 0) / 16); };
const times = file => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'csv=p=0', file]).toString().split('\n').map(parseFloat).filter(Number.isFinite).sort((a, b) => a - b);
// the levels of the frames a clip shows in [s, s + d) of the file: the one showing at s up to the last one before s + d
function expected(file, s, d) {
  const t = times(file), lv = levels(file);
  let f0 = 0; t.forEach((x, i) => { if (x <= s + 1e-5) f0 = i; });
  return lv.filter((_, i) => i >= f0 && t[i] < s + d - 1e-5);
}
// the copy holds the range backwards, then, possibly, the held last picture (up to a few frames; see reverse.js)
const isRev = (got, want) => got.length >= want.length && got.length <= want.length + 4 && near(got.slice(0, want.length), [...want].reverse()) && got.slice(want.length).every(x => Math.abs(x - got[want.length - 1]) < 2.5);
const near = (a, b, tol = 2.5) => a.length === b.length && a.every((x, i) => Math.abs(x - b[i]) <= tol);
const pcm = (file, from = 0, len = null) => { const b = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 's16le', '-'], { maxBuffer: 1 << 27 }); const a = new Int16Array(b.buffer, b.byteOffset, Math.floor(b.length / 2)); return len === null ? Array.from(a) : Array.from(a.subarray(Math.round(from * 48000), Math.round((from + len) * 48000))); };
const meanDiff = (a, b, shift = 0) => { let s = 0, n = 0; for (let i = 4; i < Math.min(a.length, b.length) - 4; i++) { s += Math.abs(a[i] - b[i + shift]); n++; } return s / n; };
const bestDiff = (a, b) => Math.min(...[-3, -2, -1, 0, 1, 2, 3].map(k => meanDiff(a, b, k)));

function content(vid = counter, { start = 0.5, dur = 1.5, speed = 1 } = {}) {
  const c = sampleContent(media, MAIN_ID);
  c.materials.videos[0] = { ...c.materials.videos[0], path: vid, width: 64, height: 48, has_audio: true, duration: 3 * US };
  c.materials.videos[1] = { ...c.materials.videos[1], path: still, width: 200, height: 120 };
  const v = findSegment(c, 'SEG-VIDEO');
  Object.assign(v, { speed, source_timerange: { start: Math.round(start * US), duration: Math.round(dur * US) }, target_timerange: { start: US, duration: Math.round(dur / speed * US) },
    common_keyframes: [{ id: 'KF', property_type: 'KFTypeScaleX', keyframe_list: [{ id: 'K1', time_offset: 0.25 * US, values: [1] }, { id: 'K2', time_offset: 0.75 * US, values: [2] }] }] });
  v.clip = { ...(v.clip || {}), scale: { x: 0.8, y: 0.8 }, transform: { x: 0.1, y: -0.2 } };
  return c;
}
async function world(t, opts = {}, c = content()) {
  const w = await setup(t, opts);
  w.add(draft, c);
  w.run = (segmentId, extra = {}) => w.call('reverse_segment', { draft, segmentId, ...extra });
  w.snap = async () => JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' }));
  w.outDir = w.file('Resources/mcp_reverse');
  return w;
}
const VIDEO = 'SEG-VIDEO';
const matOf = (c, id) => findMaterial(c, findSegment(c, id).material_id);

for (const style of ['mac', 'windows']) describe(`reverse_segment: ${style} project`, () => {
  test('1x trimmed range: first and last frames swapped, length, timing, keyframes and sound', async t => {
    const w = await world(t, { style });
    const before = w.content(), want = expected(counter, 0.5, 1.5);
    assert.equal(want.length, 36);
    const r = await w.run(VIDEO);
    assert.ok(r.file.includes('/Resources/mcp_reverse/counter-reversed-') && r.file.endsWith('.mov'), r.file);
    assert.equal(r.frames, 36);
    const got = levels(r.file);
    assert.ok(isRev(got, want), `${got.length} frames`);
    assert.ok(Math.abs(got[0] - want.at(-1)) < 2 && Math.abs(got.at(-1) - want[0]) < 2, 'first and last swapped');
    // picture and sound end where the range does; the file is as long as the range (and not longer than one frame more)
    const dur = Number(probe(r.file, 'format=duration').format.duration);
    assert.ok(dur >= 1.5 - 0.02 && dur < 1.5 + 0.05, String(dur));
    // sound: the 1.5 s from 0.5 s, backwards, sample for sample
    const out = pcm(r.file), src = pcm(counter, 0.5, 1.5).reverse();
    assert.ok(Math.abs(out.length - src.length) <= 2, `${out.length} ${src.length}`);
    assert.equal(bestDiff(out, src), 0, 'exactly the original samples, backwards');
    assert.ok(meanDiff(out, pcm(counter, 0.5, 1.5)) > 3000, 'and not forwards');
    // project: same clip, new material at the start of the new file
    const c = await w.save(), s = findSegment(c, VIDEO), s0 = findSegment(before, VIDEO), m = matOf(c, VIDEO);
    assert.equal(m.path, r.file); assert.equal(m.has_audio, true); assert.equal(m.width, 64);
    assert.deepEqual(s.target_timerange, s0.target_timerange, 'same place and length');
    assert.deepEqual(s.source_timerange, { start: 0, duration: s0.source_timerange.duration });
    for (const k of ['speed', 'clip', 'common_keyframes', 'extra_material_refs', 'volume', 'reverse']) assert.deepEqual(s[k], s0[k], k);
    assert.equal(c.duration, before.duration);
    // the record and nothing else in the folder
    assert.deepEqual(fs.readdirSync(w.outDir).sort(), [path.basename(r.file), `${path.basename(r.file)}.json`]);
    assert.equal(JSON.parse(fs.readFileSync(`${r.file}.json`, 'utf8')).srcStartUs, 0.5 * US);
    assert.ok(r.warnings.some(x => /UNVERIFIED/.test(x)));
  });

  test('the range is the frames the clip shows: a start and end between two frames', async t => {
    const w = await world(t, { style }, content(counter, { start: 0.51, dur: 1.5 }));
    const want = expected(counter, 0.51, 1.5);
    const r = await w.run(VIDEO);
    assert.equal(want.length, 37);   // frame 12 (showing at 0.51) .. frame 48 (the last before 2.01)
    assert.ok(isRev(levels(r.file), want));
  });

  test('speed 2: the clip plays the same used range at the same speed, so its timeline length is unchanged', async t => {
    const w = await world(t, { style }, content(counter, { start: 0.5, dur: 2, speed: 2 }));
    const before = w.content(), want = expected(counter, 0.5, 2);
    const r = await w.run(VIDEO);
    assert.ok(isRev(levels(r.file), want));
    const c = await w.save(), s = findSegment(c, VIDEO);
    assert.equal(s.speed, 2); assert.deepEqual(s.target_timerange, findSegment(before, VIDEO).target_timerange); assert.equal(s.target_timerange.duration, US);
    assert.deepEqual(s.source_timerange, { start: 0, duration: 2 * US });
    assert.equal(r.speed, 2);
  });

  test('audio: "mute" drops the sound and the material says so', async t => {
    const w = await world(t, { style });
    const r = await w.run(VIDEO, { audio: 'mute' });
    assert.equal(probe(r.file, 'stream=codec_type').streams.some(x => x.codec_type === 'audio'), false);
    assert.equal(r.audio, 'mute');
    assert.equal(matOf(await w.save(), VIDEO).has_audio, false);
    assert.ok(isRev(levels(r.file), expected(counter, 0.5, 1.5)));
  });

  test('a variable frame rate: the frames in the range, reversed; a rotated file is turned into pixels', async t => {
    const w = await world(t, { style }, content(vfr, { start: 0.4, dur: 1.6 }));
    const want = expected(vfr, 0.4, 1.6);
    const r = await w.run(VIDEO);
    assert.ok(isRev(levels(r.file), want), 'vfr');
    assert.ok(r.warnings.some(x => /variable frame rate/.test(x)));
    // aac source: reversed, close to the original backwards
    assert.ok(bestDiff(pcm(r.file), pcm(vfr, 0.4, 1.6).reverse()) < 600);
    const w2 = await world(t, { style }, (() => { const c = content(rotated, { start: 0.5, dur: 1.5 }); Object.assign(c.materials.videos[0], { width: 48, height: 64 }); return c; })());
    const r2 = await w2.run(VIDEO);
    const info = probe(r2.file, 'stream=width,height:stream_side_data=rotation').streams.find(x => x.width);
    assert.deepEqual([info.width, info.height], [48, 64]); assert.ok(!(info.side_data_list || []).some(x => 'rotation' in x));
    assert.ok(isRev(levels(r2.file), expected(counter, 0.5, 1.5)));
    assert.ok(r2.warnings.some(x => /rotation of 90/.test(x)));
    assert.equal(matOf(await w2.save(), VIDEO).width, 48);
  });

  test('a file without sound; an audio-only clip is reversed as sound', async t => {
    const w = await world(t, { style }, content(silent));
    const r = await w.run(VIDEO);
    assert.ok(r.warnings.some(x => /no sound/.test(x))); assert.ok(isRev(levels(r.file), expected(silent, 0.5, 1.5)));
    const c0 = content(); c0.materials.audios[0] = { ...c0.materials.audios[0], path: tone, duration: 3 * US };
    Object.assign(findSegment(c0, 'SEG-AUDIO'), { source_timerange: { start: 0.25 * US, duration: US }, target_timerange: { start: 0, duration: US }, speed: 1 });
    const w2 = await world(t, { style }, c0);
    const a = await w2.run('SEG-AUDIO');
    assert.ok(a.file.endsWith('.wav')); assert.equal(a.kind, 'audio');
    assert.equal(bestDiff(pcm(a.file), pcm(tone, 0.25, 1).reverse()), 0);
    const c = await w2.save(); assert.equal(matOf(c, 'SEG-AUDIO').path, a.file);
    assert.deepEqual(findSegment(c, 'SEG-AUDIO').target_timerange, { start: 0, duration: US });
    await w2.refuses('reverse_segment', { draft, segmentId: 'SEG-AUDIO', audio: 'mute' }, /sound clip/);
  });

  test('dryRun writes nothing; the estimate is an upper bound; undo is one step; reversing twice is refused; restore returns the original range', async t => {
    const w = await world(t, { style });
    const disk = w.disk(), snap = await w.snap();
    const d = await w.run(VIDEO, { dryRun: true });
    assert.equal(d.dryRun, true); assert.equal(d.frames, 36); assert.ok(d.estimatedBytes > 1e4 && d.memoryBytes > 0 && d.freeBytes > d.estimatedBytes);
    assert.equal(fs.existsSync(w.outDir), false); assert.deepEqual(w.disk(), disk); assert.equal(await w.snap(), snap);
    const r = await w.run(VIDEO);
    assert.ok(r.bytes <= d.estimatedBytes, `${r.bytes} > ${d.estimatedBytes}`);
    const done = await w.snap();
    await w.refuses('reverse_segment', { draft, segmentId: VIDEO }, /already reversed.*restore: true/);
    await w.refuses('reverse_segment', { draft, segmentId: VIDEO, dryRun: true }, /already reversed/);
    assert.equal(await w.snap(), done);
    // restore (also when the clip was trimmed in between: the same piece of the picture is kept)
    await w.call('trim_segment', { draft, segmentId: VIDEO, srcStartSec: 0.25, durSec: 0.5 });
    const back = await w.run(VIDEO, { restore: true });
    assert.equal(back.restored, true);
    const c = await w.save(), s = findSegment(c, VIDEO);
    assert.equal(matOf(c, VIDEO).path, counter);
    // the copy's 0.25 .. 0.75 s are the original's 2.0 - 0.75 .. 2.0 - 0.25 = 1.25 .. 1.75 s
    assert.equal(s.source_timerange.start, 1.25 * US); assert.equal(s.source_timerange.duration, 0.5 * US);
    assert.equal((await w.run(VIDEO, { restore: true })).changed, false);
    // one undo step for the reverse
    await w.call('undo', { draft });
    const fresh = await w.run(VIDEO, { dryRun: true });
    assert.equal(fresh.frames, 12);
  });

  test('undo restores the project in one step', async t => {
    const w = await world(t, { style });
    const before = await w.snap();
    await w.run(VIDEO);
    assert.notEqual(await w.snap(), before);
    assert.equal((await w.call('undo', { draft })).undone, true);
    assert.equal(await w.snap(), before);
  });
});

describe('reverse_segment: refusals and limits', () => {
  test('refused with the project untouched', async t => {
    const c0 = content();
    const add = (id, mat, over = {}) => { c0.materials.videos.push(mat); c0.tracks[0].segments.push({ ...structuredClone(findSegment(c0, VIDEO)), id, material_id: mat.id, extra_material_refs: [], target_timerange: { start: 10 * US, duration: US }, source_timerange: { start: 0, duration: US }, ...over }); };
    add('SEG-REV', { id: 'M-REV', type: 'video', path: counter }, { reverse: true });
    add('SEG-GONE', { id: 'M-GONE', type: 'video', path: path.join(dir, 'gone.mp4') });
    add('SEG-AUDIOFILE', { id: 'M-AF', type: 'video', path: tone });
    add('SEG-PAST', { id: 'M-PAST', type: 'video', path: counter }, { source_timerange: { start: 2.5 * US, duration: US } });
    const alpha = ff('alpha.mov', ...lav('color=c=blue:s=64x64:r=5:d=1'), '-c:v', 'qtrle', '-pix_fmt', 'argb');
    add('SEG-ALPHA', { id: 'M-ALPHA', type: 'video', path: alpha });
    fs.writeFileSync(path.join(dir, 'fake.mp4'), '#EXTM3U\nfile:/etc/hosts\n');
    add('SEG-FAKE', { id: 'M-FAKE', type: 'video', path: path.join(dir, 'fake.mp4') });
    const w = await world(t, {}, c0);
    const disk = w.disk(), snap = await w.snap();
    const no = (id, pattern, extra = {}) => w.refuses('reverse_segment', { draft, segmentId: id, ...extra }, pattern);
    await no('SEG-IMAGE', /image/); await no('SEG-TEXT', /text track/); await no('nope', /nope/);
    await no('SEG-REV', /CapCut's own reverse/); await no('SEG-GONE', /missing/); await no('SEG-AUDIOFILE', /no picture/);
    await no('SEG-PAST', /only 3\.000 s long/); await no('SEG-ALPHA', /transparency/); await no('SEG-FAKE', /not an ordinary/);
    await no(VIDEO, /audio must be|Invalid/, { audio: 'loud' });
    w.setCapCut('open');
    await no(VIDEO, /CapCut is running/);
    w.setCapCut('closed');
    assert.deepEqual(w.disk(), disk); assert.equal(await w.snap(), snap); assert.equal(fs.existsSync(w.outDir), false);
    // a speed curve
    await w.call('set_speed_curve', { draft, segmentId: VIDEO, preset: 'ramp-up' });
    await no(VIDEO, /speed curve/); await no(VIDEO, /speed curve/, { dryRun: true });
  });

  test('a clip with a fade cannot be muted: refused by the swap, and nothing is left behind', async t => {
    const w = await world(t);
    await w.call('set_fade', { draft, segmentId: VIDEO, inSec: 0.2 });
    const snap = await w.snap(), disk = w.disk();
    await w.refuses('reverse_segment', { draft, segmentId: VIDEO, audio: 'mute' }, /no sound but the clip has sound settings/);
    assert.equal(await w.snap(), snap); assert.deepEqual(w.disk(), disk); assert.equal(fs.existsSync(w.outDir), false);
    assert.ok((await w.run(VIDEO)).file);   // reversing the sound too is fine
  });

  test('limits from the environment: length, memory and free disk', async t => {
    const long = await world(t, { env: { CAPCUT_MCP_REVERSE_MAX_SEC: '1' } });
    await long.refuses('reverse_segment', { draft, segmentId: VIDEO, dryRun: true }, /limited to 1 s of source.*Split/);
    const mem = await world(t, { env: { CAPCUT_MCP_REVERSE_MAX_BYTES: '1000' } });
    await mem.refuses('reverse_segment', { draft, segmentId: VIDEO }, /36 frames of 64x48.*in memory.*limited to/);
    const full = await world(t, { env: { CAPCUT_MCP_REVERSE_SPARE_BYTES: '1e18' } });
    await full.refuses('reverse_segment', { draft, segmentId: VIDEO, dryRun: true }, /not enough disk space/);
    assert.equal(fs.existsSync(full.outDir), false);
    // a non-numeric override falls back to the default
    const junk = await world(t, { env: { CAPCUT_MCP_REVERSE_MAX_SEC: 'abc' } });
    assert.equal((await junk.run(VIDEO, { dryRun: true })).frames, 36);
  });

  test('a link in place of the output folder is refused', async t => {
    const w = await world(t);
    const elsewhere = fs.mkdtempSync(path.join(dir, 'elsewhere-'));
    fs.mkdirSync(w.file('Resources'), { recursive: true });
    fs.symlinkSync(elsewhere, w.outDir);
    await w.refuses('reverse_segment', { draft, segmentId: VIDEO }, /link or not a folder/);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  });

  test('a record that is missing or does not match is not trusted', async t => {
    const w = await world(t);
    const r = await w.run(VIDEO);
    fs.rmSync(`${r.file}.json`);
    await w.refuses('reverse_segment', { draft, segmentId: VIDEO }, /record .* missing/);
    assert.equal(readRecord(r.file, w.file('.')), null);
  });
});

describe('reverse: estimate, memory, command', () => {
  test('the estimate holds a ceiling, one buffer, the sound and an overhead, and the ceiling is capped', () => {
    const info = { width: 4096, height: 2160, rate: 60, durationSec: 30, size: 1e9, frames: 1800, hasAudio: true, audioRate: 48000, audioChannels: 2 };
    const e = estimate(info, { width: 4096, height: 2160 }, 'video');
    assert.ok(e.maxrate <= MAX_RATE && e.bufsize === e.maxrate);
    assert.ok(e.estimatedBytes >= (e.maxrate * 30 + e.bufsize) / 8 + 30 * 48000 * 4);
  });
  test('memory grows with frames and pixels', () => {
    assert.ok(memoryBytes(1920, 1080, 1800) > 5e9); assert.ok(memoryBytes(64, 48, 36) < 2e8);
  });
  test('the render command: no shell, filters in order, sound only when asked', async () => {
    const p = plan(counter, fs.mkdtempSync(path.join(dir, 'proj-')), { kind: 'video', startSec: 0.5, durSec: 1.5, audio: 'reverse' });
    const args = renderArgs(p, '/x/out.mov');
    assert.ok(args.includes('-fps_mode') && args.includes('passthrough'));
    assert.equal(args[args.indexOf('-bf') + 1], '0', 'no B-frames: with them the held frames at the end corrupted other frames');
    assert.match(args[args.indexOf('-filter:v:0') + 1], /^select='gte\(t,[0-9.]+\)\*lt\(t,[0-9.]+\)',setpts=PTS-STARTPTS,format=yuv420p,reverse,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop=2,setpts='if\(gte\(N,36\),PREV_OUTPTS\+max\(1,round\([0-9.]+\/TB\)\),PTS\)'$/);
    assert.match(args[args.indexOf('-filter:a:0') + 1], /areverse/);
    assert.ok(!renderArgs({ ...p, audio: 'mute' }, '/x/out.mov').includes('-filter:a:0'));
    assert.equal(framesIn(counter, 0.5, 1.5, 0).times.length, 36);
  });
});

// ---- other containers: millisecond timebases (mkv, webm, avi) must give the exact reversed frames too ----
const proj = () => { const d = fs.mkdtempSync(path.join(dir, 'proj-')); fs.mkdirSync(path.join(d, 'Resources')); return d; };
const counterIn = (name, fps, ...enc) => ff(name, ...lav(`color=c=black:s=64x48:r=${fps}:d=2`), '-vf', `${COUNTER},format=yuv420p`, ...enc);
describe('reverse: containers', () => {
  for (const [name, fps, enc] of [['c24.mkv', 24, ['-c:v', 'libx264', '-crf', '8']], ['c30.mkv', 30, ['-c:v', 'libx264', '-crf', '8', '-bf', '0']], ['c25.webm', 25, ['-c:v', 'libvpx-vp9', '-crf', '8', '-b:v', '0']], ['c30.avi', 30, ['-c:v', 'libx264', '-crf', '8']], ['c25.avi', 25, ['-c:v', 'libx264', '-crf', '8', '-bf', '0']], ['c24.mp4', 24, ['-c:v', 'libx264', '-crf', '8']]]) {
    test(`${name}: the frames of the range come out in exactly the opposite order`, () => {
      const file = counterIn(name, fps, ...enc), want = expected(file, 0.5, 1);
      assert.ok(want.length >= fps, String(want.length));
      const d = proj(), p = plan(file, d, { kind: 'video', startSec: 0.5, durSec: 1 });
      const { bytes } = make(p);
      assert.ok(bytes > 0 && bytes <= p.estimatedBytes);
      const got = levels(p.out);
      assert.ok(isRev(got, want), `${name}: ${got.length} frames, ${want.length} wanted`);
      assert.ok(Math.abs(got[0] - want.at(-1)) < 2 && Math.abs(got[want.length - 1] - want[0]) < 2);
      assert.deepEqual(fs.readdirSync(p.dir), [path.basename(p.out)]);
    });
  }
  test('a frame rate the copy could not be read back at is refused before anything is written', () => {
    const file = counterIn('c240.mkv', 240, '-c:v', 'libx264', '-crf', '8'), d = proj();
    assert.throws(() => plan(file, d, { kind: 'video', startSec: 0.2, durSec: 0.5 }), /240 frames a second.*limited to 200/);
    assert.equal(fs.existsSync(path.join(d, 'Resources', 'mcp_reverse')), false);
    const f200 = counterIn('c200.mkv', 200, '-c:v', 'libx264', '-crf', '8'), p = plan(f200, d, { kind: 'video', startSec: 0.2, durSec: 0.5 });
    make(p); assert.ok(isRev(levels(p.out), expected(f200, 0.2, 0.5)));
  });
});

// ---- the planning and the checks, one rule at a time ----
describe('reverse: plan and check', () => {
  test('the estimate counts the sound only when it is kept, and WAV at 2 bytes a sample', () => {
    const d = proj(), a = plan(counter, d, { kind: 'video', startSec: 0.5, durSec: 1.5, audio: 'reverse' }), m = plan(counter, d, { kind: 'video', startSec: 0.5, durSec: 1.5, audio: 'mute' });
    assert.ok(a.estimatedBytes - m.estimatedBytes >= 1.5 * 48000 * 2, `${a.estimatedBytes - m.estimatedBytes}`);   // mono, 16 bit
    const pa = plan(tone, d, { kind: 'audio', startSec: 0.25, durSec: 1 }), r = make(pa);
    assert.ok(r.bytes <= pa.estimatedBytes && pa.estimatedBytes < r.bytes * 1.8, `${r.bytes} ${pa.estimatedBytes}`);
    assert.ok(pa.estimatedBytes >= 48000 * 2);
  });
  test('alpha_mode 1 is refused, alpha_mode 0 is not; HDR is refused', () => {
    const d = proj();
    const a1 = ff('a1.mkv', ...lav('color=c=red:s=64x48:r=5:d=1'), '-c:v', 'libx264', '-metadata:s:v:0', 'alpha_mode=1');
    const a0 = ff('a0.mkv', ...lav('color=c=red:s=64x48:r=5:d=1'), '-c:v', 'libx264', '-metadata:s:v:0', 'alpha_mode=0');
    assert.throws(() => plan(a1, d, { kind: 'video', startSec: 0, durSec: 0.6 }), /transparency/);
    assert.ok(plan(a0, d, { kind: 'video', startSec: 0, durSec: 0.6 }).frames.times.length >= 3);
    for (const trc of ['smpte2084', 'arib-std-b67']) {
      const hdr = ff(`hdr-${trc}.mp4`, ...lav('color=c=red:s=64x48:r=5:d=1'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-x264-params', `colorprim=bt2020:transfer=${trc}:colormatrix=bt2020nc`);
      assert.throws(() => plan(hdr, d, { kind: 'video', startSec: 0, durSec: 0.6 }), /HDR/, trc);
    }
  });
  test('a failed render leaves neither a part file nor a folder it made; an existing folder keeps what it had', () => {
    const d = proj(), p = plan(counter, d, { kind: 'video', startSec: 0.5, durSec: 1 });
    const gone = path.join(dir, 'will-vanish.mov'); fs.copyFileSync(counter, gone);
    const q = plan(gone, d, { kind: 'video', startSec: 0.5, durSec: 1 }); fs.rmSync(gone);
    assert.throws(() => make(q), /rendering/);
    assert.equal(fs.existsSync(q.dir), false, 'an empty folder it made is removed');
    fs.mkdirSync(q.dir, { recursive: true }); fs.writeFileSync(path.join(q.dir, 'keep.txt'), 'x');
    assert.throws(() => make(q), /rendering/);
    assert.deepEqual(fs.readdirSync(q.dir), ['keep.txt']);
    // a copy that fails the check is removed too
    fs.rmSync(q.dir, { recursive: true });
    assert.throws(() => make({ ...p, frames: { ...p.frames, times: [...p.frames.times, p.frames.last] } }), /pictures, expected/);
    assert.equal(fs.existsSync(p.dir), false);
    // stale part files of a dead process are cleaned up; those of a live one stay
    fs.mkdirSync(p.dir, { recursive: true });
    fs.writeFileSync(path.join(p.dir, '.part-999999999-old.mov'), 'x'); fs.writeFileSync(path.join(p.dir, `.part-${process.ppid}-other.mov`), 'x');
    make(p);
    assert.deepEqual(fs.readdirSync(p.dir).sort(), [`.part-${process.ppid}-other.mov`, path.basename(p.out)].sort());
  });
  test('check: the number of frames, the size, the length and the sound are each verified', () => {
    const d = proj(), p = plan(counter, d, { kind: 'video', startSec: 0.5, durSec: 1 }); make(p);
    assert.ok(check(p, p.out).hasAudio);
    const n = p.frames.times.length + p.frames.pad;
    assert.throws(() => check({ ...p, frames: { ...p.frames, pad: p.frames.pad - 1 } }, p.out), new RegExp(`the copy has ${n} pictures`));
    assert.throws(() => check({ ...p, frames: { ...p.frames, times: p.frames.times.slice(1) } }, p.out), /pictures, expected/);
    assert.throws(() => check({ ...p, info: { ...p.info, width: 32 } }, p.out), /not 32x48/);
    assert.throws(() => check({ ...p, durSec: 3 }, p.out), /s long/);
    assert.throws(() => check({ ...p, audio: 'mute' }, p.out), /has sound although/);
    const m = plan(counter, d, { kind: 'video', startSec: 0.5, durSec: 1, audio: 'mute' }); make(m);
    assert.throws(() => check({ ...m, audio: 'reverse' }, m.out), /lost the sound/);
    const wa = plan(tone, d, { kind: 'audio', startSec: 0, durSec: 1 }); make(wa);
    assert.throws(() => check({ ...wa, durSec: 2 }, wa.out), /s long/);
  });
  test('a link in place of the output folder is refused when planning and again when writing', () => {
    const d = proj(), elsewhere = fs.mkdtempSync(path.join(dir, 'elsewhere-')), p = plan(counter, d, { kind: 'video', startSec: 0.5, durSec: 1 });
    fs.symlinkSync(elsewhere, p.dir);
    assert.throws(() => plan(counter, d, { kind: 'video', startSec: 0.5, durSec: 1 }), /link or not a folder/);
    assert.throws(() => make(p), /link or not a folder/);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    // a link in place of Resources, too
    const d2 = fs.mkdtempSync(path.join(dir, 'proj-')); fs.symlinkSync(elsewhere, path.join(d2, 'Resources'));
    assert.throws(() => plan(counter, d2, { kind: 'video', startSec: 0.5, durSec: 1 }), /link or not a folder/);
  });
  test('records: trusted only with the right name, real files and the same project', () => {
    const d = proj(), p = plan(counter, d, { kind: 'video', startSec: 0.5, durSec: 1 }); make(p);
    const rec = { source: counter, srcStartUs: 500000, srcDurUs: 1000000, kind: 'video', audio: 'reverse', version: 1 };
    fs.writeFileSync(`${p.out}.json`, JSON.stringify(rec));
    assert.deepEqual(readRecord(p.out, d), rec);
    // another name than the one this tool gives
    const other = path.join(p.dir, 'counter-reversed-deadbeef-0123456789ab.mov'); fs.copyFileSync(p.out, other); fs.copyFileSync(`${p.out}.json`, `${other}.json`);
    assert.equal(readRecord(other, d), null, 'wrong path key');
    const other2 = path.join(p.dir, 'x-reversed-' + path.basename(p.out).split('-reversed-')[1]); fs.copyFileSync(p.out, other2); fs.copyFileSync(`${p.out}.json`, `${other2}.json`);
    assert.equal(readRecord(other2, d), null, 'wrong stem');
    const other3 = path.join(p.dir, path.basename(p.out).replace(/\.mov$/, 'zz.mov')); fs.copyFileSync(p.out, other3); fs.copyFileSync(`${p.out}.json`, `${other3}.json`);
    assert.equal(readRecord(other3, d), null, 'wrong tail');
    // a link as the record, a link as the file
    const real = path.join(dir, 'real.json'); fs.writeFileSync(real, JSON.stringify(rec));
    fs.rmSync(`${p.out}.json`); fs.symlinkSync(real, `${p.out}.json`);
    assert.equal(readRecord(p.out, d), null, 'record is a link');
    fs.rmSync(`${p.out}.json`); fs.writeFileSync(`${p.out}.json`, JSON.stringify(rec));
    const moved = `${p.out}.real`; fs.renameSync(p.out, moved); fs.symlinkSync(moved, p.out);
    assert.equal(readRecord(p.out, d), null, 'file is a link');
    fs.rmSync(p.out); fs.renameSync(moved, p.out);
    // another project, a malformed record
    assert.deepEqual(readRecord(p.out, proj()), rec, 'a clone next to the project');
    const away = fs.mkdtempSync(path.join(dir, 'away-')); fs.mkdirSync(path.join(away, 'proj'));
    assert.equal(readRecord(p.out, path.join(away, 'proj')), null, 'a project somewhere else');
    fs.writeFileSync(`${p.out}.json`, JSON.stringify({ ...rec, srcStartUs: 1.5 })); assert.equal(readRecord(p.out, d), null);
    fs.writeFileSync(`${p.out}.json`, '{'); assert.equal(readRecord(p.out, d), null);
  });
  test('a clip whose material says it has no sound stays silent and says so', async t => {
    const c = content(); c.materials.videos[0].has_audio = false;
    const w = await world(t, {}, c);
    const r = await w.run(VIDEO);
    assert.ok(r.warnings.some(x => /marked as having no sound/.test(x)));
    assert.equal(probe(r.file, 'stream=codec_type').streams.some(x => x.codec_type === 'audio'), false);
    assert.equal(matOf(await w.save(), VIDEO).has_audio, false);
  });
  test('a compound clip is refused, whichever way it is marked', async t => {
    const c = content(); findSegment(c, VIDEO).raw_segment_id = 'inner-1';
    const w = await world(t, {}, c);
    await w.refuses('reverse_segment', { draft, segmentId: VIDEO }, /compound clip/);
    assert.equal(fs.existsSync(w.outDir), false);
  });
});

// ---- variable frame rates, offsets, low frame rates, one-frame ranges (decoded frame by frame) ----
const startOf = file => Number(probe(file, 'format=start_time').format.start_time) || 0;
const secondsOf = file => Number(probe(file, 'format=duration').format.duration);
// reverse [S, S + D) of `file` (S counted from the start of the file like ffmpeg does) and compare the decoded frames with the original ones, backwards
const fpsOf = file => { const [a, b] = probe(file, 'stream=avg_frame_rate', ['-select_streams', 'v:0']).streams[0].avg_frame_rate.split('/').map(Number); return a / b; };
function reversed(file, S, D) {
  const want = expected(file, S + startOf(file), D), p = plan(file, proj(), { kind: 'video', startSec: S, durSec: D });
  make(p);
  const got = levels(p.out);
  assert.ok(want.length >= 1);
  assert.ok(isRev(got, want), `${path.basename(file)} S=${S} D=${D}: got ${got.map(x => Math.round((x - 16) / 3))}, want ${[...want].reverse().map(x => Math.round((x - 16) / 3))}`);
  const len = secondsOf(p.out);
  assert.ok(len >= D - 0.05 && len <= D + 2.01 / fpsOf(file) + 0.05, `${path.basename(file)} S=${S} D=${D}: the copy is ${len} s long`);
  return { p, got, want, len };
}
describe('reverse: variable frame rate, offsets and low frame rates', () => {
  const off0 = counterIn('off0.mp4', 24, '-c:v', 'libx264', '-crf', '8');
  const offset = (() => { const out = path.join(dir, 'offset.mp4'); execFileSync('ffmpeg', ['-v', 'error', '-y', '-itsoffset', '0.4', '-i', off0, '-c', 'copy', out]); return out; })();
  const lowfps = (name, fps, fmt = []) => ff(name, ...lav(`color=c=black:s=64x48:r=${fps}:d=${Math.round(40 / fps)}`), '-vf', `${COUNTER},format=yuv420p`, '-c:v', 'libx264', '-crf', '8', ...fmt);
  test('a variable frame rate: B-frame encodes of held last pictures no longer corrupt frames', () => {
    for (const [S, D] of [[0.776667, 0.5], [0.201, 0.433], [0.4, 1.6], [0, 0.3], [1, 1]]) reversed(vfr, S, D);
  });
  test('a file whose pictures start late (an offset of 0.4 s)', () => {
    assert.ok(startOf(offset) > 0.3);
    for (const [S, D] of [[0.18, 0.333], [0.5, 0.5], [0, 0.6]]) reversed(offset, S, D);
  });
  test('low frame rates in .ts, .mp4 and .mkv: 1, 2 and 5 frames a second', () => {
    for (const [name, fps, fmt] of [['l1.ts', 1, ['-f', 'mpegts']], ['l2.ts', 2, ['-f', 'mpegts']], ['l1.mp4', 1], ['l2.mkv', 2], ['l5.mp4', 5]]) {
      const f = lowfps(name, fps, fmt);
      for (const [S, D] of [[3, 2], [4, 1], [1.5, 3], [0, 4]]) reversed(f, S, D);
    }
  });
  test('ranges of one picture work, at 30 and at 1 frame a second', () => {
    const f30 = counterIn('one30.mp4', 30, '-c:v', 'libx264', '-crf', '8'), f1 = lowfps('one1.mp4', 1);
    assert.equal(reversed(f30, 0, 0.02).want.length, 1);
    assert.equal(reversed(f30, 0.5, 0.03).want.length, 1);
    assert.equal(reversed(f1, 3, 0.5).want.length, 1);
    assert.equal(reversed(f1, 3, 1).want.length, 1);
  });
  test('frames sharing one timestamp are refused with a message that says so; so is a hole that would push pictures out of the clip', () => {
    const dup = ff('dup.mkv', ...lav('color=c=black:s=64x48:r=24:d=2'), '-vf', `${COUNTER},setpts='floor(N/2)*2/24/TB',format=yuv420p`, '-fps_mode', 'passthrough', '-c:v', 'libx264', '-crf', '8');
    assert.throws(() => plan(dup, proj(), { kind: 'video', startSec: 0.5, durSec: 1 }), /identical timestamps/);
    const hole = ff('hole.mp4', ...lav('color=c=black:s=64x48:r=24:d=3'), '-vf', `${COUNTER},select='lt(n\\,10)+gte(n\\,34)',setpts=if(lt(N\\,10)\\,N/24/TB\\,(N+14)/24/TB),format=yuv420p`, '-fps_mode', 'vfr', '-c:v', 'libx264', '-crf', '8');
    assert.throws(() => plan(hole, proj(), { kind: 'video', startSec: 0.7, durSec: 0.5 }), /uneven frame spacing.*fall outside/);
    reversed(hole, 0, 0.35);   // a range before the hole is fine
  });
  test('speeds 0.5 and 2: the clip keeps its timeline length and plays the reversed range', async t => {
    for (const speed of [0.5, 2]) {
      const w = await world(t, {}, content(counter, { start: 0.5, dur: 1, speed }));
      const before = findSegment(w.content(), VIDEO).target_timerange, want = expected(counter, 0.5, 1);
      const r = await w.run(VIDEO);
      assert.ok(isRev(levels(r.file), want), `speed ${speed}`);
      const s = findSegment(await w.save(), VIDEO);
      assert.equal(s.speed, speed); assert.deepEqual(s.target_timerange, before); assert.deepEqual(s.source_timerange, { start: 0, duration: US });
    }
  });
});

// ---- pictures that ffprobe's interval read loses, and the guards of check() (stand-ins for ffprobe on PATH) ----
describe('reverse: the list of frames and the check of the finished copy', () => {
  const realOf = n => execFileSync('sh', ['-c', `command -v ${n}`]).toString().trim();
  const shim = body => { const d = fs.mkdtempSync(path.join(dir, 'shim-')); fs.writeFileSync(path.join(d, 'ffprobe'), `#!/bin/sh\nREAL='${realOf('ffprobe')}'\n${body}\n`, { mode: 0o755 }); return d; };
  const withPath = (d, fn) => { const old = process.env.PATH; process.env.PATH = `${d}:${old}`; try { return fn(); } finally { process.env.PATH = old; } };
  test('a picture standing over a long gap, with sound interleaved, is not lost (ffprobe stops an interval read before it)', () => {
    // 12 pictures, a hole of 6 s, 28 more; B-frames and aac sound; the range starts in the first part and ends inside the hole
    const gap = ff('gap.mp4', ...lav('color=c=black:s=64x48:r=24:d=3'), ...chirp, '-vf', `${COUNTER},setpts='if(gte(N\\,12)\\,PTS+6/TB\\,PTS)',format=yuv420p`, '-frames:v', '40', '-fps_mode', 'vfr', '-c:v', 'libx264', '-crf', '8', '-bf', '2', '-c:a', 'aac');
    for (const [S, D] of [[0.1, 2], [0.3, 3.5], [0.2, 0.8]]) {
      const r = reversed(gap, S, D), f = framesIn(gap, S, D, 0);
      assert.equal(f.times.length, r.want.length, `${S} ${D}`);
    }
  });
  test('a list that lacks a picture is refused, never turned into a copy with a repeated one', () => {
    const lacking = shim(`case "$*" in *best_effort_timestamp_time*) "$REAL" "$@" | grep -v '^1\\.4583';; *) exec "$REAL" "$@";; esac`);
    const d = proj();
    assert.throws(() => withPath(lacking, () => make(plan(counter, d, { kind: 'video', startSec: 0.5, durSec: 1 }))), /could not be verified/);
    assert.equal(fs.existsSync(path.join(d, 'Resources', 'mcp_reverse')) && fs.readdirSync(path.join(d, 'Resources', 'mcp_reverse')).length, false, 'nothing is left behind');
  });
  test('check: a copy with a picture swapped for another is refused', () => {
    const d = proj(), p = plan(counter, d, { kind: 'video', startSec: 0.5, durSec: 1 }); make(p);
    const other = plan(counter, d, { kind: 'video', startSec: 1.5, durSec: 1 }); make(other);
    assert.throws(() => check({ ...p, out: other.out }, other.out), /is not picture/);
    assert.ok(check(p, p.out));
  });
  test('check: the decode count of the copy is verified (stand-in for ffprobe that reports fewer decodable pictures)', () => {
    const d = proj(), p = plan(counter, d, { kind: 'video', startSec: 0.5, durSec: 1 }); make(p);
    const real = p.frames.times.length, packets = real + p.frames.pad;
    const report = n => shim(`case "$*" in *-count_frames*) echo '{"streams":[{"nb_read_packets":"${packets}","nb_read_frames":"${n}"}]}';; *) exec "$REAL" "$@";; esac`);
    assert.throws(() => withPath(report(real - 1), () => check(p, p.out)), new RegExp(`only ${real - 1} of the ${real} pictures of the clip can be decoded`));
    assert.ok(withPath(report(real), () => check(p, p.out)), 'as many as the clip has is enough');
    assert.ok(withPath(report(packets), () => check(p, p.out)));
  });
  test('a sound that ends before the range is refused with a reason; a short range of one picture works; a very sparse file keeps its pictures', () => {
    const shortSound = ff('shortsound.mp4', ...lav('color=c=black:s=64x48:r=24:d=3'), ...lav('aevalsrc=0.5*sin(2*PI*300*t):s=48000:d=0.5:c=mono'), '-vf', `${COUNTER},format=yuv420p`, '-c:v', 'libx264', '-crf', '8', '-c:a', 'aac');
    assert.throws(() => plan(shortSound, proj(), { kind: 'video', startSec: 1, durSec: 1 }), /sound of shortsound.mp4 ends at.*audio "mute"/);
    assert.ok(plan(shortSound, proj(), { kind: 'video', startSec: 1, durSec: 1, audio: 'mute' }).frames.times.length > 20);
    const f24 = counterIn('tiny.mp4', 24, '-c:v', 'libx264', '-crf', '8');
    assert.equal(reversed(f24, 0.019, 0.01).want.length, 1);
    const sparse = ff('sparse.mov', ...lav('color=c=black:s=64x48:r=24:d=3'), '-vf', `${COUNTER},setpts='N*3.5/TB',format=yuv420p`, '-frames:v', '5', '-fps_mode', 'vfr', '-c:v', 'libx264', '-crf', '8', '-bf', '2');
    assert.equal(reversed(sparse, 7.663, 5.988).want.length, 2);
  });
});
