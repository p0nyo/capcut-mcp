// capcut_enhance_media (CC-129): a bigger and/or less flickery copy of a clip's file. All media is generated here with ffmpeg.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { measureFlicker, estimate, plan, make, probe as probeEnhance, renderArgs, MAX_RATE } from '../src/enhance.js';
import { setup, findSegment, findMaterial, media } from './helpers/harness.js';
import { US, sampleContent, MAIN_ID } from './helpers/fixtures.js';

const draft = 'Sample';
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-enhance-')));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const ff = (name, ...args) => { const out = path.join(dir, name); execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, out]); return out; };
const lav = x => ['-f', 'lavfi', '-i', x];
const probe = (file, entries, extra = []) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', ...extra, '-show_entries', entries, '-of', 'json', file]).toString());
const md5 = file => crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex');
const audioMd5 = file => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-c', 'copy', '-f', 'md5', '-']).toString().trim();
const packets = file => Number(probe(file, 'stream=nb_read_packets', ['-count_packets', '-select_streams', 'v:0']).streams[0].nb_read_packets);

// 320x180, 24 fps, 3 s, with every frame's brightness jittering (a flickering lamp), and a tone
const FLICKER = "eq=brightness='0.07*sin(n*2.1)+0.04*sin(n*5.3)':eval=frame";
const clip = ff('flicker.mp4', ...lav('testsrc2=s=320x180:r=24:d=3'), ...lav('sine=f=440:d=3'), '-vf', FLICKER, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac');
const steady = ff('steady.mp4', ...lav('testsrc2=s=320x180:r=24:d=3'), '-vf', 'format=yuv420p', '-c:v', 'libx264', '-pix_fmt', 'yuv420p');
const still = ff('photo.png', ...lav('testsrc2=s=200x120'), '-frames:v', '1');

function content(vid = clip, img = still) {
  const c = sampleContent(media, MAIN_ID);
  c.materials.videos[0] = { ...c.materials.videos[0], path: vid, width: 320, height: 180, has_audio: true, duration: 3 * US };
  c.materials.videos[1] = { ...c.materials.videos[1], path: img, width: 200, height: 120 };
  const v = findSegment(c, 'SEG-VIDEO');
  Object.assign(v, { speed: 1, source_timerange: { start: 0.25 * US, duration: 2 * US }, target_timerange: { start: 0, duration: 2 * US }, common_keyframes: [{ id: 'KF', property_type: 'KFTypeScaleX', keyframe_list: [{ id: 'K1', time_offset: 0, values: [1] }] }] });
  v.clip = { ...(v.clip || {}), scale: { x: 0.8, y: 0.8 }, transform: { x: 0.1, y: -0.2 } };
  return c;
}
async function world(t, opts = {}) {
  const w = await setup(t, opts);
  w.add(draft, content());
  w.run = (segmentId, extra = {}) => w.call('enhance_media', { draft, segmentId, ...extra });
  w.snap = async () => JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' }));
  w.outDir = w.file('Resources/mcp_enhance');
  return w;
}
const VIDEO = 'SEG-VIDEO', IMAGE = 'SEG-IMAGE';
const matOf = (c, id) => findMaterial(c, findSegment(c, id).material_id);

for (const style of ['mac', 'windows']) describe(`enhance_media: ${style} project`, () => {
  test('2x and deflicker: size, framing, timing and sound are right and the flicker measures lower', async t => {
    const w = await world(t, { style });
    const original = md5(clip), before = w.content();
    const r = await w.run(VIDEO, { upscale: 2, deflicker: true });
    assert.equal(r.changed ?? true, true);
    assert.ok(r.file.includes('/Resources/mcp_enhance/flicker-enhanced-') && r.file.endsWith('.mov'), r.file);
    assert.equal(md5(clip), original, 'the original file is not touched');
    // size and shape
    const info = probe(r.file, 'stream=codec_name,width,height,pix_fmt:stream_side_data=rotation:format=duration').streams;
    assert.equal(info[0].codec_name, 'h264'); assert.equal(info[0].width, 640); assert.equal(info[0].height, 360); assert.equal(info[0].pix_fmt, 'yuv420p');
    assert.ok(!(info[0].side_data_list || []).some(x => 'rotation' in x));
    // frames, length, sound
    assert.equal(packets(r.file), packets(clip));
    const d = f => parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString());
    assert.ok(Math.abs(d(r.file) - d(clip)) < 0.1, `${d(clip)} ${d(r.file)}`);
    assert.equal(audioMd5(r.file), audioMd5(clip), 'the sound is copied bit for bit');
    // flicker, measured here independently of the tool, and as it reports it
    const a = measureFlicker(clip).flicker, b = measureFlicker(r.file).flicker;
    assert.ok(b < a * 0.5, `${a} -> ${b}`);
    assert.equal(r.flicker.reduced, true); assert.ok(r.flicker.after < r.flicker.before * 0.5); assert.ok(Math.abs(r.flicker.before - a) < 0.01);
    assert.ok(r.warnings.some(x => /adds no real detail/.test(x)) && r.warnings.some(x => /UNVERIFIED/.test(x)));
    // the project: same clip, new material with the new size, nothing else changed
    const c = await w.save(), s = findSegment(c, VIDEO), m = matOf(c, VIDEO);
    assert.equal(m.path, r.file); assert.equal(m.width, 640); assert.equal(m.height, 360); assert.equal(m.has_audio, true);
    assert.equal(m.width / m.height, before.materials.videos[0].width / before.materials.videos[0].height, 'same shape');
    const s0 = findSegment(before, VIDEO);
    for (const k of ['speed', 'source_timerange', 'target_timerange', 'clip', 'common_keyframes', 'extra_material_refs', 'volume']) assert.deepEqual(s[k], s0[k], k);
    assert.deepEqual(fs.readdirSync(w.outDir).sort(), [path.basename(r.file), `${path.basename(r.file)}.json`]);
  });

  test('upscale alone, an image, undo in one step, restore', async t => {
    const w = await world(t, { style });
    const v = await w.run(VIDEO, { upscale: 3 });
    assert.equal(probe(v.file, 'stream=width,height').streams[0].width, 960);
    assert.equal(v.flicker, undefined);
    const i = await w.run(IMAGE, { upscale: 2.5 });
    assert.ok(i.file.endsWith('.png'));
    const png = probe(i.file, 'stream=codec_name,width,height').streams[0];
    assert.deepEqual([png.codec_name, png.width, png.height], ['png', 500, 300]);
    let c = await w.save();
    assert.equal(matOf(c, IMAGE).width, 500);
    // restore brings back the original path and size
    const back = await w.run(VIDEO, { restore: true });
    assert.equal(back.restored, true);
    c = await w.save();
    assert.equal(matOf(c, VIDEO).path, clip); assert.equal(matOf(c, VIDEO).width, 320);
    assert.equal((await w.run(VIDEO, { restore: true })).changed, false);
    // one undo step
    const before = await w.snap();
    await w.run(VIDEO, { upscale: 2 });
    assert.notEqual(await w.snap(), before);
    const u = await w.call('undo', { draft });
    assert.equal(u.undone, true);
    assert.equal(await w.snap(), before, 'one undo step undoes the whole change');
  });
});

describe('enhance_media: plan, limits and refusals', () => {
  test('dryRun reports size, estimate and flicker before, and writes nothing', async t => {
    const w = await world(t);
    const disk = w.disk(), snap = await w.snap();
    const r = await w.run(VIDEO, { upscale: 2, deflicker: true, dryRun: true });
    assert.equal(r.dryRun, true); assert.equal(r.size, '320x180 -> 640x360'); assert.ok(r.estimatedBytes > 1e5); assert.ok(r.freeBytes > r.estimatedBytes);
    assert.ok(r.flickerBefore > 0.5, String(r.flickerBefore));
    assert.equal(fs.existsSync(w.outDir), false); assert.deepEqual(w.disk(), disk); assert.equal(await w.snap(), snap);
    // the estimate is an upper bound of the real size
    const real = await w.run(VIDEO, { upscale: 2, deflicker: true });
    assert.ok(real.bytes <= r.estimatedBytes, `${real.bytes} > ${r.estimatedBytes}`);
  });

  test('deflicker alone keeps the size; a steady clip is reported honestly', async t => {
    const w = await world(t);
    w.add(draft, content(steady));
    const r = await w.run(VIDEO, { deflicker: true, deflickerFrames: 9 });
    assert.equal(r.size, undefined); assert.equal(r.width, 320); assert.equal(r.deflickerFrames, 9);
    assert.equal(probe(r.file, 'stream=width').streams[0].width, 320);
    assert.ok(r.flicker.before < 0.3, String(r.flicker.before));
  });

  test('refused with the project untouched', async t => {
    const w = await world(t);
    const c0 = content();
    const add = (id, mat, over = {}) => { c0.materials.videos.push(mat); c0.tracks[0].segments.push({ ...structuredClone(findSegment(c0, VIDEO)), id, material_id: mat.id, extra_material_refs: [], target_timerange: { start: 10 * US, duration: US }, ...over }); };
    add('SEG-REV', { id: 'M-REV', type: 'video', path: clip }, { reverse: true });
    add('SEG-GONE', { id: 'M-GONE', type: 'video', path: path.join(dir, 'gone.mp4') });
    add('SEG-AUDIOFILE', { id: 'M-AF', type: 'video', path: media.audio });
    const big = ff('big.mp4', ...lav('color=c=blue:s=1920x1080:r=1:d=1'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p');
    add('SEG-BIG', { id: 'M-BIG', type: 'video', path: big });
    const alpha = ff('alpha.mov', ...lav('color=c=blue:s=64x64:r=5:d=1'), '-c:v', 'qtrle', '-pix_fmt', 'argb');
    add('SEG-ALPHA', { id: 'M-ALPHA', type: 'video', path: alpha });
    fs.writeFileSync(path.join(dir, 'fake.mp4'), '#EXTM3U\nfile:/etc/hosts\n');
    add('SEG-FAKE', { id: 'M-FAKE', type: 'video', path: path.join(dir, 'fake.mp4') });
    w.add(draft, c0);
    const disk = w.disk(), snap = await w.snap();
    const no = (id, pattern, extra = { upscale: 2 }) => w.refuses('enhance_media', { draft, segmentId: id, ...extra }, pattern);
    await no(VIDEO, /at least one of upscale and deflicker/, {});
    await no(VIDEO, /upscale must be|too_small|Too small|>=1.25/, { upscale: 1 });
    await no(VIDEO, /upscale must be|too_big|Too big|<=4/, { upscale: 5 });
    await no(VIDEO, /sharpen goes with upscale/, { deflicker: true, sharpen: true });
    await no(VIDEO, /goes with deflicker/, { upscale: 2, deflickerFrames: 5 });
    await no(IMAGE, /no frames to compare/, { deflicker: true });
    await no(IMAGE, /no frames to compare/, { upscale: 2, deflicker: true });
    await no('SEG-TEXT', /text track/); await no('SEG-AUDIO', /audio track/); await no('nope', /nope/);
    await no('SEG-REV', /reversed/); await no('SEG-GONE', /missing/); await no('SEG-AUDIOFILE', /no picture/);
    await no('SEG-BIG', /limited to 3840.*largest factor for this file is 2/, { upscale: 3 });
    await no('SEG-ALPHA', /transparency/, { deflicker: true }); await no('SEG-FAKE', /not an ordinary/);
    w.setCapCut('open');
    await no(VIDEO, /CapCut is running/);
    w.setCapCut('closed');
    assert.deepEqual(w.disk(), disk); assert.equal(await w.snap(), snap); assert.equal(fs.existsSync(w.outDir), false);
    // dryRun refuses the same things
    await w.refuses('enhance_media', { draft, segmentId: 'SEG-BIG', upscale: 3, dryRun: true }, /limited to 3840/);
  });

  test('an enhanced clip is not enhanced again; a missing record is refused', async t => {
    const w = await world(t);
    const r = await w.run(VIDEO, { upscale: 2 });
    const snap = await w.snap();
    await w.refuses('enhance_media', { draft, segmentId: VIDEO, upscale: 2 }, /already plays an enhanced copy.*restore/);
    assert.equal(await w.snap(), snap);
    fs.rmSync(`${r.file}.json`);
    await w.refuses('enhance_media', { draft, segmentId: VIDEO, upscale: 2 }, /record .* missing/);
  });

  test('every run writes a new file, and a failed run leaves nothing behind', async t => {
    const w = await world(t);
    const a = await w.run(VIDEO, { upscale: 2 });
    await w.run(VIDEO, { restore: true });
    const b = await w.run(VIDEO, { upscale: 2 });
    assert.notEqual(a.file, b.file); assert.ok(fs.existsSync(a.file) && fs.existsSync(b.file));
    // a source ffmpeg cannot decode: the folder holds no half-written part
    const w2 = await world(t);
    const broken = path.join(dir, 'broken.mp4');
    fs.writeFileSync(broken, fs.readFileSync(clip).subarray(0, 6000));
    const c = content(broken); w2.add(draft, c);
    await w2.refuses('enhance_media', { draft, segmentId: VIDEO, upscale: 2 }, /.*/);
    assert.ok(!fs.existsSync(w2.outDir) || fs.readdirSync(w2.outDir).length === 0);
  });

  test('a link in place of the output folder is refused', async t => {
    const w = await world(t);
    const elsewhere = fs.mkdtempSync(path.join(dir, 'elsewhere-'));
    fs.mkdirSync(w.file('Resources'), { recursive: true });
    fs.symlinkSync(elsewhere, w.outDir);
    await w.refuses('enhance_media', { draft, segmentId: VIDEO, upscale: 2 }, /link or not a folder/);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
  });
});

describe('enhance_media: odd media', () => {
  test('a rotated file is turned into pixels; a variable frame rate keeps every frame; a second audio-less clip works', async t => {
    const rotated = ff('rotated.mov', '-display_rotation', '90', '-i', clip, '-c', 'copy');
    const vfr = ff('vfr.mp4', ...lav('testsrc2=s=160x90:r=30:d=3'), '-vf', "select='not(eq(mod(n\,5)\,2))',format=yuv420p", '-fps_mode', 'vfr', '-c:v', 'libx264');
    const mute = ff('mute.mp4', ...lav('testsrc2=s=160x90:r=24:d=2'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p');
    const w = await world(t);
    const c0 = content();
    const add = (id, mat) => { c0.materials.videos.push(mat); c0.tracks[0].segments.push({ ...structuredClone(findSegment(c0, VIDEO)), id, material_id: mat.id, extra_material_refs: [], source_timerange: { start: 0, duration: US }, target_timerange: { start: 10 * US, duration: US } }); };
    add('SEG-ROT', { id: 'M-ROT', type: 'video', path: rotated, width: 180, height: 320 });
    add('SEG-VFR', { id: 'M-VFR', type: 'video', path: vfr, width: 160, height: 90 });
    add('SEG-MUTE', { id: 'M-MUTE', type: 'video', path: mute, width: 160, height: 90, has_audio: false });
    w.add(draft, c0);
    const rot = await w.run('SEG-ROT', { upscale: 2 });
    const r = probe(rot.file, 'stream=width,height:stream_side_data=rotation').streams[0];
    assert.deepEqual([r.width, r.height], [360, 640]); assert.ok(!(r.side_data_list || []).some(x => 'rotation' in x));
    assert.ok(rot.warnings.some(x => /rotation of 90/.test(x)));
    const v = await w.run('SEG-VFR', { upscale: 2, deflicker: true });
    assert.equal(packets(v.file), packets(vfr)); assert.ok(v.warnings.some(x => /variable frame rate/.test(x)));
    const m = await w.run('SEG-MUTE', { upscale: 2 });
    assert.equal(probe(m.file, 'stream=codec_type').streams.some(x => x.codec_type === 'audio'), false);
    assert.equal(matOf(await w.save(), 'SEG-MUTE').has_audio, false);
  });
});

describe('enhance_media: estimate, limits, cleanup', () => {
  // a clip with a lot of grain: crf 14 output of such a picture is far bigger than a flat per-pixel guess
  const noisy = ff('noisy.mp4', ...lav('testsrc2=s=1280x720:r=24:d=1'), '-vf', 'noise=alls=100:allf=t+u,format=yuv420p', '-c:v', 'libx264', '-crf', '30');
  test('the size estimate is an upper bound, also for grainy footage', async t => {
    const w = await world(t);
    const c0 = content(noisy); Object.assign(c0.materials.videos[0], { width: 1280, height: 720, duration: US });
    Object.assign(findSegment(c0, VIDEO), { source_timerange: { start: 0, duration: US }, target_timerange: { start: 0, duration: US } });
    w.add(draft, c0);
    const plan = await w.run(VIDEO, { upscale: 2, dryRun: true });
    const real = await w.run(VIDEO, { upscale: 2 });
    assert.ok(real.bytes <= plan.estimatedBytes, `${real.bytes} > ${plan.estimatedBytes}`);
    assert.equal(real.estimatedBytes, plan.estimatedBytes);
  });

  test('sizes are even and keep the shape: 1.25x of 320x180 is 400x226', async t => {
    const w = await world(t);
    const r = await w.run(VIDEO, { upscale: 1.25, dryRun: true });
    assert.equal(r.size, '320x180 -> 400x226');
  });

  test('a clip that does not flicker is reported as not improved', async t => {
    const w = await world(t);
    w.add(draft, content(steady));
    const r = await w.run(VIDEO, { deflicker: true, deflickerFrames: 2 });
    assert.equal(r.flicker.reduced, false);
    assert.ok(r.warnings.some(x => /did not get lower/.test(x)));
  });

  test('transparent, HDR, compound, too long, too big, too little disk and a range outside the file are refused', async t => {
    const webm = ff('alpha.webm', ...lav('color=c=blue:s=64x64:r=5:d=1'), '-vf', 'format=yuva420p', '-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p');
    const hdr = ff('hdr.mp4', ...lav('color=c=blue:s=64x64:r=5:d=1'), '-vf', 'setparams=color_trc=smpte2084', '-c:v', 'libx264', '-pix_fmt', 'yuv420p');
    const long = ff('long.mp4', ...lav('color=c=blue:s=16x16:r=1:d=1000'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p');
    const w = await world(t);
    const c0 = content();
    const add = (id, mat, over = {}) => { c0.materials.videos.push(mat); c0.tracks[0].segments.push({ ...structuredClone(findSegment(c0, VIDEO)), id, material_id: mat.id, extra_material_refs: [], target_timerange: { start: 10 * US, duration: US }, ...over }); };
    add('SEG-WEBM', { id: 'M-WEBM', type: 'video', path: webm });
    add('SEG-HDR', { id: 'M-HDR', type: 'video', path: hdr });
    add('SEG-LONG', { id: 'M-LONG', type: 'video', path: long });
    add('SEG-SHORT', { id: 'M-SHORT', type: 'video', path: clip }, { source_timerange: { start: 0, duration: 5 * US } });
    c0.materials.drafts = [{ id: 'M-COMP', type: 'compound' }];
    add('SEG-COMP', { id: 'M-COMP2', type: 'video', path: clip }, { material_id: 'M-COMP' });
    w.add(draft, c0);
    const no = (id, pattern, extra = { upscale: 2 }) => w.refuses('enhance_media', { draft, segmentId: id, ...extra }, pattern);
    await no('SEG-WEBM', /transparency/); await no('SEG-HDR', /HDR/); await no('SEG-COMP', /compound/);
    await no('SEG-LONG', /limited to 15 minutes/);
    await w.refuses('enhance_media', { draft, segmentId: VIDEO, deflickerFrames: 1, deflicker: true }, /deflickerFrames|too_small|>=2/);
    await w.refuses('enhance_media', { draft, segmentId: VIDEO, deflickerFrames: 130, deflicker: true }, /deflickerFrames|too_big|<=129/);
    // the copy was made, the swap failed (the clip uses more of the file than it has): the copy is gone again
    const disk = w.disk(); await no('SEG-SHORT', /too short/);
    assert.deepEqual(w.disk(), disk);
    assert.ok(!fs.existsSync(w.outDir) || fs.readdirSync(w.outDir).length === 0, 'no copy or record left');
  });

  test('limits from the environment: megapixel-frames and free disk', async t => {
    const big = await world(t, { env: { CAPCUT_MCP_ENHANCE_MAX_MPF: '1' } });
    await big.refuses('enhance_media', { draft, segmentId: VIDEO, upscale: 2 }, /megapixel-frames.*limited to 1\b/);
    const full = await world(t, { env: { CAPCUT_MCP_ENHANCE_SPARE_BYTES: '1e18' } });
    await full.refuses('enhance_media', { draft, segmentId: VIDEO, upscale: 2 }, /not enough disk space/);
    await full.refuses('enhance_media', { draft, segmentId: VIDEO, upscale: 2, dryRun: true }, /not enough disk space/);
    assert.equal(fs.existsSync(full.outDir), false);
  });

  test('a render that fails leaves no part file', async t => {
    const w = await world(t);
    const bad = path.join(dir, 'truncated.mp4');
    fs.writeFileSync(bad, fs.readFileSync(clip).subarray(0, 6000));
    const c0 = content(bad); w.add(draft, c0);
    await w.refuses('enhance_media', { draft, segmentId: VIDEO, upscale: 2 }, /ffmpeg failed|not an ordinary|no readable|no usable/);
    assert.ok(!fs.existsSync(w.outDir) || fs.readdirSync(w.outDir).length === 0);
  });
});

describe('enhance_media: the size bound, in detail', () => {
  const info = { width: 640, height: 360, rate: 24, frames: 24, durationSec: 1, size: 1e6, hasAudio: false, audioRate: 0, audioChannels: 0 };
  test('the estimate holds the ceiling, one buffer, the sound and an overhead; the ceiling is capped and in the command', () => {
    const e = estimate(info, { width: 1280, height: 720 }, 'video');
    assert.ok(e.maxrate >= 1280 * 720 * 24 * 0.4 && e.bufsize === e.maxrate);
    assert.ok(e.estimatedBytes >= (e.maxrate * 1 + e.bufsize) / 8, 'ceiling x length plus one buffer');
    const audio = estimate({ ...info, hasAudio: true, audioRate: 48000, audioChannels: 2 }, { width: 1280, height: 720 }, 'video');
    assert.ok(audio.estimatedBytes - e.estimatedBytes >= 48000 * 2 * 2, 'the sound is counted');
    const fast = estimate({ ...info, size: 6e7 }, { width: 2560, height: 1440 }, 'video');   // 480 Mbit/s source at 4x
    assert.equal(fast.maxrate, MAX_RATE); assert.ok(fast.bufsize < 2 ** 31 && fast.maxrate < 2 ** 31);
    assert.ok(fast.estimatedBytes >= (fast.maxrate + fast.bufsize) / 8);
    const args = renderArgs({ source: clip, info: { ...info, tags: {} }, size: { width: 1280, height: 720 }, options: {}, kind: 'video', ...e }, '/x/y.mov');
    assert.equal(args[args.indexOf('-maxrate') + 1], String(e.maxrate)); assert.equal(args[args.indexOf('-bufsize') + 1], String(e.bufsize));
  });

  test('very grainy footage from a tiny source file stays under the estimate; a very high-rate source at 4x works', async t => {
    const grain = ff('grain.mp4', ...lav('testsrc2=s=1280x720:r=24:d=1'), '-vf', 'noise=alls=100:allf=t+u,format=yuv420p', '-c:v', 'libx264', '-crf', '51');
    const tiny = ff('tiny.mp4', ...lav('testsrc2=s=64x64:r=5:d=1'), '-vf', 'noise=alls=100:allf=t+u,format=yuv420p', '-c:v', 'libx264', '-crf', '51');
    const fast = ff('fast.mp4', ...lav('testsrc2=s=640x360:r=24:d=1'), '-vf', 'noise=alls=100:allf=t+u,format=yuv420p', '-c:v', 'libx264', '-crf', '0', '-pix_fmt', 'yuv444p');
    const w = await world(t);
    const c0 = content(grain); Object.assign(c0.materials.videos[0], { width: 1280, height: 720, duration: US });
    const add = (id, mat) => { c0.materials.videos.push(mat); c0.tracks[0].segments.push({ ...structuredClone(findSegment(c0, VIDEO)), id, material_id: mat.id, extra_material_refs: [], source_timerange: { start: 0, duration: 0.8 * US }, target_timerange: { start: 10 * US, duration: 0.8 * US } }); };
    Object.assign(findSegment(c0, VIDEO), { source_timerange: { start: 0, duration: 0.8 * US }, target_timerange: { start: 0, duration: 0.8 * US } });
    add('SEG-TINY', { id: 'M-TINY', type: 'video', path: tiny, width: 64, height: 64 });
    add('SEG-FAST', { id: 'M-FAST', type: 'video', path: fast, width: 640, height: 360 });
    w.add(draft, c0);
    for (const [id, f] of [[VIDEO, 2], ['SEG-TINY', 2], ['SEG-FAST', 4]]) {
      const r = await w.run(id, { upscale: f });
      assert.ok(r.bytes <= r.estimatedBytes, `${id}: ${r.bytes} > ${r.estimatedBytes}`);
    }
    assert.ok(probeEnhance(fast, 'video').size > 1e6);
  });

  test('the disk guard counts the estimate x 1.1 (plus spare)', t => {
    const proj = fs.mkdtempSync(path.join(dir, 'proj-'));
    process.env.CAPCUT_MCP_ENHANCE_SPARE_BYTES = '0';
    const real = fs.statfsSync, restore = () => { fs.statfsSync = real; delete process.env.CAPCUT_MCP_ENHANCE_SPARE_BYTES; };
    t.after(restore);
    fs.statfsSync = () => ({ bavail: 1e15, bsize: 1 });
    const need = plan(clip, proj, { kind: 'video', upscale: 2 }).estimatedBytes * 1.1;
    fs.statfsSync = () => ({ bavail: Math.floor(need) - 1, bsize: 1 });
    assert.throws(() => plan(clip, proj, { kind: 'video', upscale: 2 }), /not enough disk space/);
    fs.statfsSync = () => ({ bavail: Math.ceil(need) + 1, bsize: 1 });
    assert.doesNotThrow(() => plan(clip, proj, { kind: 'video', upscale: 2 }));
  });

  test('a transparent file is recognised by its alpha_mode tag in any case', () => {
    const mkv = ff('alpha-tag.mkv', ...lav('color=c=blue:s=64x64:r=5:d=1'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-metadata:s:v:0', 'ALPHA_MODE=1');
    assert.throws(() => probeEnhance(mkv, 'video'), /transparency/);
  });

  test('a render that fails removes the part file and the folder it made', () => {
    const proj = fs.mkdtempSync(path.join(dir, 'proj-'));
    const p = plan(clip, proj, { kind: 'video', upscale: 2 });
    const bad = path.join(dir, 'cut-short.mp4'); fs.writeFileSync(bad, fs.readFileSync(clip).subarray(0, 6000));
    assert.throws(() => make({ ...p, source: bad }), /ffmpeg failed/);
    assert.equal(fs.existsSync(p.dir), false);
    fs.mkdirSync(p.dir, { recursive: true });   // a folder that was there before stays
    assert.throws(() => make({ ...p, source: bad }), /ffmpeg failed/);
    assert.deepEqual(fs.readdirSync(p.dir), []);
  });
});
