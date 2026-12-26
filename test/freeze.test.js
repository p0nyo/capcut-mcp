// capcut_freeze_frame (CC-028). The test video is a frame counter: frame N has the grey level 16 + 2N (N = 0..99), encoded without
// loss, so a still's grey level says exactly which frame it is.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup, findSegment, findMaterial, segmentsOf, media } from './helpers/harness.js';
import { US, sampleContent, MAIN_ID } from './helpers/fixtures.js';

const draft = 'Sample';
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-freeze-')));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const ff = (name, ...args) => { const out = path.join(dir, name); execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, out]); return out; };
const lav = x => ['-f', 'lavfi', '-i', x];
const COUNTER = "geq=lum='16+2*mod(N,100)':cb=128:cr=128";
const enc = ['-c:v', 'libx264', '-crf', '0', '-pix_fmt', 'yuv420p', '-g', '12', '-bf', '2'];
const clip = ff('counter.mp4', ...lav('color=c=black:s=64x36:r=24:d=4'), ...lav('sine=f=440:d=4'), '-vf', COUNTER, ...enc, '-c:a', 'aac');
// every third frame only: a variable frame rate (frame numbers keep counting on the original clock)
const vfr = ff('vfr.mkv', ...lav('color=c=black:s=64x36:r=24:d=4'), '-vf', `${COUNTER},select='not(mod(n,3))'`, '-fps_mode', 'vfr', ...enc);
const offset = ff('offset.mp4', '-itsoffset', '0.5', ...lav('color=c=black:s=64x36:r=24:d=4'), ...lav('sine=f=440:d=4'), '-vf', COUNTER, ...enc, '-c:a', 'aac');
const rotated = (() => { const base = ff('flat.mp4', ...lav('color=c=black:s=64x36:r=24:d=4'), '-vf', COUNTER, ...enc); return ff('rot.mp4', '-display_rotation', '90', '-i', base, '-c', 'copy'); })();

// the grey level at the centre of a picture, and of source frame N of the counter video (taken by frame number, not by time)
const grayOf = (file, vf = 'format=gray') => { const g = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', vf, '-frames:v', '1', '-f', 'rawvideo', '-'], { maxBuffer: 1 << 26 }); return g[Math.floor(g.length / 2)]; };
const refGray = n => grayOf(ff(`ref${n}.png`, '-i', clip, '-vf', `select=eq(n\\,${n})`, '-frames:v', '1'));   // the same route as the still: picture to PNG, then grey
// the still is frame n of the counter: the same grey as that frame, and clearly not its neighbours
const isFrame = (png, n) => {
  const g = grayOf(png);
  assert.ok(Math.abs(g - refGray(n)) <= 1, `grey ${g}, frame ${n} is ${refGray(n)}`);
  for (const k of [n - 1, n + 1]) assert.ok(Math.abs(g - refGray(k)) >= 2, `grey ${g} is also close to frame ${k}`);
};
const sizeOf = png => execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', png]).toString().trim();

function content(file = clip, { speed = 1, srcStart = 0.5, dur = 2, w = 64, h = 36 } = {}) {
  const c = sampleContent(media, MAIN_ID);
  c.materials.videos[0] = { ...c.materials.videos[0], path: file, width: w, height: h, has_audio: true, duration: 4 * US };
  c.materials.masks = [{ id: 'MASK-1', type: 'mask', name: 'Invented Circle', resource_type: 'circle', config: { feather: 10 } }];
  c.materials.audio_fades = [{ id: 'FADE-1', type: 'audio_fade', fade_in_duration: 0.1 * US, fade_out_duration: 0.1 * US }];
  c.materials.speeds[0].speed = speed;
  const v = findSegment(c, 'SEG-VIDEO');
  Object.assign(v, { speed, source_timerange: { start: srcStart * US, duration: dur * speed * US }, target_timerange: { start: 0, duration: dur * US }, extra_material_refs: ['SPEED-VIDEO', 'CANVAS-VIDEO', 'MASK-1', 'FADE-1'] });
  v.clip = { alpha: 0.9, flip: { horizontal: true, vertical: false }, rotation: 12, scale: { x: 0.8, y: 0.8 }, transform: { x: 0.1, y: -0.2 } };
  c.materials.videos[0].crop = { upper_left_x: 0.1, upper_left_y: 0, upper_right_x: 1, upper_right_y: 0, lower_left_x: 0.1, lower_left_y: 1, lower_right_x: 1, lower_right_y: 1 };
  // the image clip after it (2-3 s) and the audio / text tracks stay as in the sample
  return c;
}
async function world(t, opts = {}, c = content()) {
  const w = await setup(t, opts);
  w.add(draft, c);
  w.run = (extra, segmentId = 'SEG-VIDEO') => w.call('freeze_frame', { draft, segmentId, ...extra });
  w.snap = async () => JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' }));
  w.outDir = w.file('Resources/mcp_freeze');
  return w;
}
const pngOf = r => r.file;

for (const style of ['mac', 'windows']) describe(`freeze_frame: ${style} project`, () => {
  test('the still is exactly the frame at the cut; halves, gap and later clips are right; framing is copied', async t => {
    const w = await world(t, { style });
    const before = w.content();
    const r = await w.run({ atSec: 1.0, durSec: 0.75 });   // source time 0.5 + 1.0 = 1.5 s = frame 36 (a frame boundary)
    isFrame(pngOf(r), 36);
    assert.ok(r.file.includes('/Resources/mcp_freeze/counter-freeze-') && r.file.endsWith('.png'));
    assert.equal(sizeOf(r.file), '64,36');
    const c = await w.save();
    const [a, still, b, img] = c.tracks[0].segments.slice().sort((x, y) => x.target_timerange.start - y.target_timerange.start);
    assert.deepEqual([a.id, still.id, b.id, img.id], ['SEG-VIDEO', r.stillSegmentId, r.rightSegmentId, 'SEG-IMAGE']);
    assert.deepEqual([a.target_timerange, still.target_timerange, b.target_timerange, img.target_timerange],
      [{ start: 0, duration: 1 * US }, { start: 1 * US, duration: 0.75 * US }, { start: 1.75 * US, duration: 1 * US }, { start: 2.75 * US, duration: 1 * US }]);
    assert.deepEqual([a.source_timerange, b.source_timerange], [{ start: 0.5 * US, duration: 1 * US }, { start: 1.5 * US, duration: 1 * US }]);
    // the still: an image clip with the picture file of the right size and the clip's framing
    const sm = findMaterial(c, still.material_id);
    assert.equal(sm.type, 'photo'); assert.equal(sm.path, r.file); assert.deepEqual([sm.width, sm.height], [64, 36]);
    assert.deepEqual(still.clip, a.clip); assert.equal(still.speed, 1);
    assert.deepEqual(sm.crop, findMaterial(c, a.material_id).crop);
    assert.equal(still.source_timerange.start, 0);
    const kinds = seg => (seg.extra_material_refs || []).map(id => Object.entries(c.materials).find(([, l]) => Array.isArray(l) && l.some(m => m.id === id))?.[0]);
    assert.ok(kinds(still).includes('masks'), 'mask copied'); assert.ok(!kinds(still).includes('audio_fades'), 'no fade');
    const mask = findMaterial(c, still.extra_material_refs.find(id => findMaterial(c, id)?.type === 'mask'));
    assert.notEqual(mask.id, 'MASK-1'); assert.deepEqual(mask.config, { feather: 10 });
    // the other tracks stay, with a warning
    assert.ok(r.warnings.some(x => /other tracks/.test(x)));
    assert.deepEqual(c.tracks[1].segments[0].target_timerange, before.tracks[1].segments[0].target_timerange);
    assert.equal(c.duration, 3.75 * US);
    assert.equal(w.content().duration, c.duration);
  });

  test('which frame: between frames, with speed and in-point; one undo step', async t => {
    const w = await world(t, { style });
    const snap = await w.snap();
    const r = await w.run({ atSec: 0.9, durSec: 1 });   // 0.5 + 0.9 = 1.4 s: frame 33 (33.6 rounded down), not 34
    isFrame(r.file, 33);
    assert.equal(r.frameSec, 33 / 24);
    const u = await w.call('undo', { draft });
    assert.equal(u.undone, true);
    assert.equal(await w.snap(), snap);
  });

  test('speed 2: source time is start + time x speed', async t => {
    const w = await world(t, { style }, content(clip, { speed: 2, srcStart: 0.5, dur: 1 }));
    const r = await w.run({ atSec: 0.3, durSec: 0.5 });   // 0.5 + 0.3 * 2 = 1.1 s -> frame 26 (26.4)
    isFrame(r.file, 26);
    const c = await w.save();
    const a = findSegment(c, 'SEG-VIDEO'), b = findSegment(c, r.rightSegmentId);
    assert.equal(a.speed, 2); assert.equal(b.speed, 2); assert.equal(findSegment(c, r.stillSegmentId).speed, 1);
    assert.equal(b.source_timerange.start, 0.5 * US + Math.round(0.3 * US * 2));
  });

  test('late in the file (the quick seek before the exact one is used): frame 84 and 86 by time', async t => {
    const w = await world(t, { style }, content(clip, { srcStart: 3, dur: 1 }));
    isFrame((await w.run({ atSec: 0.5, durSec: 1 })).file, 84);      // 3.5 s
    const w2 = await world(t, { style }, content(clip, { srcStart: 3, dur: 1 }));
    isFrame((await w2.run({ atSec: 0.6, durSec: 1 })).file, 86);     // 3.6 s = 86.4
  });

  test('a variable frame rate shows the last frame at or before the time', async t => {
    const w = await world(t, { style }, content(vfr, { srcStart: 0 }));
    // frames exist at every 3rd number: 0, 3, 6 ... ; at 0.5 s (12) frame 12 itself, at 0.55 s (13.2) still 12
    isFrame((await w.run({ atSec: 0.5, durSec: 1 })).file, 12);
    const w2 = await world(t, { style }, content(vfr, { srcStart: 0 }));
    isFrame((await w2.run({ atSec: 0.55, durSec: 1 })).file, 12);
    const w3 = await world(t, { style }, content(vfr, { srcStart: 0 }));
    isFrame((await w3.run({ atSec: 0.62, durSec: 1 })).file, 12);   // 14.9: frame 15 starts at 0.625
  });

  test('a rotated file: the rotation is applied to the pixels, the frame is the same', async t => {
    const w = await world(t, { style }, content(rotated, { srcStart: 0, w: 36, h: 64 }));
    const r = await w.run({ atSec: 0.5, durSec: 1 });
    assert.equal(sizeOf(r.file), '36,64');
    isFrame(r.file, 12);
    assert.ok(r.warnings.some(x => /rotation of 90/.test(x)));
    const c = await w.save(); assert.deepEqual([findMaterial(c, findSegment(c, r.stillSegmentId).material_id).width, findMaterial(c, findSegment(c, r.stillSegmentId).material_id).height], [36, 64]);
  });

  test('keyframed values at the cut are used and the still has no keyframes; animation and sound extras stay behind', async t => {
    const c0 = content();
    const v = findSegment(c0, 'SEG-VIDEO');
    v.common_keyframes = [{ id: 'KF', property_type: 'KFTypePositionX', keyframe_list: [{ id: 'K1', time_offset: 0, values: [0] }, { id: 'K2', time_offset: 2 * US, values: [0.4] }] }];
    c0.materials.material_animations.push({ id: 'ANIM-V', type: 'sticker_animation', animations: [{ type: 'in', name: 'Invented', duration: 0.3 * US }] });
    v.extra_material_refs.push('ANIM-V');
    const w = await world(t, { style }, c0);
    const r = await w.run({ atSec: 1, durSec: 0.5 });
    assert.ok(r.warnings.some(x => /animation is not copied/.test(x)));
    const c = await w.save(), still = findSegment(c, r.stillSegmentId), b = findSegment(c, r.rightSegmentId);
    assert.ok(Math.abs(still.clip.transform.x - 0.2) < 1e-9, String(still.clip.transform.x));
    assert.deepEqual(still.common_keyframes, []);
    assert.ok(Math.abs(b.common_keyframes[0].keyframe_list[0].values[0] - 0.2) < 1e-9, 'second half starts at the same value');
    assert.ok(!still.extra_material_refs.includes('ANIM-V'));
  });

  test('rippleAllTracks moves and cuts other tracks; the default leaves them', async t => {
    const w = await world(t, { style });
    const r = await w.run({ atSec: 1, durSec: 0.5, rippleAllTracks: true });
    assert.equal(r.rippleAllTracks, true); assert.ok(r.splitOnOtherTracks.length >= 1);
    const c = await w.save();
    const audio = c.tracks[1].segments.map(s => [s.target_timerange.start / US, s.target_timerange.duration / US]).sort((x, y) => x[0] - y[0]);
    assert.deepEqual(audio, [[0, 1], [1.5, 2]]);
    const text = c.tracks[2].segments[0].target_timerange; assert.deepEqual([text.start, text.duration], [0.5 * US, 0.5 * US]);   // the text crosses 1.0 and is cut too
  });

  test('a video stream that starts after 0 is warned about; a plain file is not', async t => {
    const w = await world(t, { style }, content(offset, { srcStart: 0 }));
    assert.ok((await w.run({ atSec: 1, durSec: 1 })).warnings.some(x => /picture starts at/.test(x)));
    const w2 = await world(t, { style });
    assert.ok(!(await w2.run({ atSec: 1, durSec: 1 })).warnings.some(x => /picture starts at/.test(x)));
  });

  test('rotation, scale and alpha keyframes are baked at the cut', async t => {
    const c0 = content(), v = findSegment(c0, 'SEG-VIDEO');
    const kf = (type, a, b) => ({ id: 'KF' + type, property_type: type, keyframe_list: [{ id: 'A' + type, time_offset: 0, values: [a] }, { id: 'B' + type, time_offset: 2 * US, values: [b] }] });
    v.common_keyframes = [kf('KFTypeRotation', 0, 40), kf('KFTypeScaleX', 1, 2), kf('KFTypeScaleY', 1, 2), kf('KFTypeAlpha', 1, 0.5)];
    const w = await world(t, { style }, c0);
    const r = await w.run({ atSec: 1, durSec: 0.5 });
    const s = findSegment(await w.save(), r.stillSegmentId);
    assert.ok(Math.abs(s.clip.rotation - 20) < 1e-6, String(s.clip.rotation));
    assert.ok(Math.abs(s.clip.scale.x - 1.5) < 1e-6 && Math.abs(s.clip.scale.y - 1.5) < 1e-6, JSON.stringify(s.clip.scale));
    assert.ok(Math.abs(s.clip.alpha - 0.75) < 1e-6, String(s.clip.alpha));
    assert.deepEqual(s.common_keyframes, []);
  });

  test('a non-numeric spare-bytes setting falls back to the default guard', async t => {
    const w = await world(t, { style, env: { CAPCUT_MCP_FREEZE_SPARE_BYTES: 'lots' } });
    assert.ok((await w.run({ atSec: 1, durSec: 1 })).file);
  });

  test('refusals leave nothing behind', async t => {
    const w = await world(t, { style });
    const disk = w.disk(), no = async (extra, pattern, id) => { await w.refuses('freeze_frame', { draft, segmentId: id || 'SEG-VIDEO', ...extra }, pattern); assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined); assert.deepEqual(w.disk(), disk); };
    await no({ atSec: 0, durSec: 1 }, /inside the clip/);
    await no({ atSec: 2, durSec: 1 }, /inside the clip/);
    await no({ atSec: 3, durSec: 1 }, /inside the clip/);
    await no({ atSec: 1, durSec: 0 }, /durSec/);
    await no({ atSec: 1, durSec: 601 }, /durSec/);
    await no({ atSec: 2.5, durSec: 1 }, /image/, 'SEG-IMAGE');
    await no({ atSec: 1, durSec: 1 }, /only video clips/, 'SEG-AUDIO');
    await no({ atSec: 1, durSec: 1 }, /segment not found/, 'NOPE');
    w.setCapCut('open');
    await no({ atSec: 1, durSec: 1 }, /CapCut is running/);
    w.setCapCut('closed');
  });

  test('reversed, speed curve, transition and a missing file are refused', async t => {
    const mk = fn => { const c = content(); fn(findSegment(c, 'SEG-VIDEO'), c); return c; };
    for (const [name, fn, pattern] of [
      ['reversed', s => { s.reverse = true; }, /reversed/],
      ['curve', (s, c) => { c.materials.speeds[0].curve_speed = { id: 'C', type: 'curve_speed', speed_points: [{ x: 0, y: 1 }, { x: 1, y: 2 }] }; }, /speed curve/],
      ['transition', (s, c) => { c.materials.transitions = [{ id: 'TR', type: 'transition' }]; s.extra_material_refs.push('TR'); }, /transition/],
      ['compound', s => { s.raw_segment_id = 'X'; }, /compound/],
      ['missing', (s, c) => { c.materials.videos[0].path = path.join(dir, 'gone.mp4'); }, /missing/],
    ]) {
      const w = await world(t, { style }, mk(fn));
      await w.refuses('freeze_frame', { draft, segmentId: 'SEG-VIDEO', atSec: 1, durSec: 1 }, pattern);
      assert.equal(fs.existsSync(w.outDir), false, name);
    }
  });

  test('dryRun reports the plan, runs the cut on a copy and writes nothing', async t => {
    const w = await world(t, { style });
    const disk = w.disk(), snap = await w.snap();
    const r = await w.run({ atSec: 1, durSec: 0.5, dryRun: true });
    assert.equal(r.dryRun, true); assert.equal(r.sourceSec, 1.5); assert.equal(r.width, 64); assert.ok(r.estimatedBytes > 0);
    assert.equal(fs.existsSync(w.outDir), false); assert.deepEqual(w.disk(), disk); assert.equal(await w.snap(), snap);
    // a time-anchored thing that cannot move is found by the dry run too
    const c = content(); c.time_marks = { id: 'TM', mark_items: [{ id: 'M', time_range: { start: 1 * US, duration: 0 } }] };
    const w2 = await world(t, { style }, c);
    await w2.refuses('freeze_frame', { draft, segmentId: 'SEG-VIDEO', atSec: 1, durSec: 1, dryRun: true }, /time-anchored/);
    await w2.refuses('freeze_frame', { draft, segmentId: 'SEG-VIDEO', atSec: 1, durSec: 1 }, /time-anchored/);
    assert.equal(fs.existsSync(w2.outDir), false, 'a refused real run leaves no file');
  });

  test('not enough disk space is refused before anything is written', async t => {
    const w = await world(t, { style, env: { CAPCUT_MCP_FREEZE_SPARE_BYTES: String(1e15) } });
    await w.refuses('freeze_frame', { draft, segmentId: 'SEG-VIDEO', atSec: 1, durSec: 1 }, /not enough disk space/);
    assert.equal(fs.existsSync(w.outDir), false);
  });
});
