// capcut_detect_scenes and capcut_split_scenes (CC-120), on videos with known cuts generated here.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { scenesInFile, keepCuts, thresholdFor, inSourceRange, frameAtOrAfter } from '../src/scenes.js';
import { setup, media } from './helpers/harness.js';
import { sampleContent, US } from './helpers/fixtures.js';

const draft = 'Sample', FPS = 30, FRAME = 1 / FPS;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-scenes-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });

// Five different looks, cut at the given frames (30 fps, 320x180, 10 s). Returns the file and the true cut times.
const LOOKS = ['testsrc=s=320x180:r=30', 'smptebars=s=320x180:r=30', 'color=c=0x2060c0:s=320x180:r=30', 'testsrc2=s=320x180:r=30', 'mandelbrot=s=320x180:r=30'];
function cutVideo(name, frames, { vfr = false, total = 300, codec = 'mpeg4' } = {}) {
  const bounds = [0, ...frames, total], inputs = [], labels = [], trims = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    inputs.push('-f', 'lavfi', '-i', LOOKS[i % LOOKS.length]);
    labels.push(`[p${i}]`); trims.push(`[${i}:v]trim=end_frame=${bounds[i + 1] - bounds[i]},setpts=PTS-STARTPTS[p${i}]`);
  }
  const file = path.join(dir, name);
  ff(...inputs, '-filter_complex', `${trims.join(';')};${labels.join('')}concat=n=${labels.length},settb=1/30,setpts=N${vfr ? ",select='not(mod(n,3))'" : ''}[o]`, '-map', '[o]', '-c:v', codec, ...(vfr ? ['-fps_mode', 'vfr'] : ['-r', '30']), file);
  return { file, truth: frames.map(f => f / FPS) };
}
// every true cut is found within one frame, and nothing else is reported
function found(got, truth, what, tol = FRAME) {
  for (const t of truth) assert.ok(got.some(g => Math.abs(g - t) <= tol + 1e-6), `${what}: no cut near ${t.toFixed(3)} (${got.map(g => g.toFixed(3))})`);
  for (const g of got) assert.ok(truth.some(t => Math.abs(g - t) <= tol + 1e-6), `${what}: ${g.toFixed(3)} is not a cut`);
  assert.equal(got.length, truth.length, what);
}
const cutsOf = (file, o) => scenesInFile(file, o).cuts.map(c => c.timeUs / US);

const hard = cutVideo('hard.mp4', [45, 121, 200, 262]);

describe('finding hard cuts', () => {
  test('every cut of a generated video, within one frame', () => {
    found(cutsOf(hard.file), hard.truth, 'mpeg4');
  });
  test('other codecs and containers', () => {
    for (const [name, codec] of [['h.mp4', 'libx264'], ['v.webm', 'libvpx'], ['m.mkv', 'mpeg4']]) {
      const v = cutVideo(name, [45, 121, 200, 262], { codec });
      found(cutsOf(v.file), v.truth, name);
    }
  });
  test('variable frame rate: cuts are at the time of the new scene\'s first frame', () => {
    const v = cutVideo('vfr.mp4', [45, 120, 198, 261], { vfr: true });
    const n = execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', v.file]).toString().trim();
    assert.ok(+n >= 95 && +n <= 100, `about one frame in three was kept (${n})`);
    found(cutsOf(v.file), v.truth, 'vfr');
  });
  test('no cut in one scene; a fade and a dissolve are not counted; a still picture has none', () => {
    assert.deepEqual(cutsOf(cutVideo('one.mp4', []).file), []);
    const fade = path.join(dir, 'fade.mp4');
    ff('-f', 'lavfi', '-i', 'testsrc=s=320x180:r=30:d=4', '-f', 'lavfi', '-i', 'smptebars=s=320x180:r=30:d=4', '-filter_complex', '[0][1]xfade=transition=fade:duration=1.5:offset=2[o]', '-map', '[o]', '-c:v', 'mpeg4', fade);
    assert.deepEqual(cutsOf(fade), [], 'dissolve');
    const dip = path.join(dir, 'dip.mp4');
    ff('-f', 'lavfi', '-i', 'testsrc=s=320x180:r=30:d=4', '-vf', 'fade=t=out:st=1:d=2', '-c:v', 'mpeg4', dip);
    assert.deepEqual(cutsOf(dip), [], 'fade out');
    assert.deepEqual(cutsOf(media.image), []);
  });
  test('only the part asked for is analysed, with times from its start', () => {
    const r = scenesInFile(hard.file, { startUs: 3 * US, durUs: 5 * US }).cuts.map(c => c.timeUs / US);
    found(r, [121 / FPS - 3, 200 / FPS - 3], 'part');
  });
  test('sensitivity: a weak change is found only when it is high', () => {
    const weak = path.join(dir, 'weak.mp4');
    ff('-f', 'lavfi', '-i', 'testsrc=s=320x180:r=30:d=2', '-f', 'lavfi', '-i', 'testsrc=s=320x180:r=30:d=2,hue=h=60:s=1,eq=brightness=0.12', '-filter_complex', '[0][1]concat=n=2[o]', '-map', '[o]', '-c:v', 'mpeg4', weak);
    const low = cutsOf(weak, { sensitivity: 0 }), high = cutsOf(weak, { sensitivity: 1 });
    assert.ok(high.length >= low.length);
    assert.ok(thresholdFor(1) < thresholdFor(0.5) && thresholdFor(0.5) < thresholdFor(0));
    assert.equal(cutsOf(hard.file, { sensitivity: 1 }).length, 4);
    assert.equal(cutsOf(hard.file, { sensitivity: 0 }).length, 3, 'the lowest sensitivity keeps only the strongest cuts');
  });
  test('minimum scene length: the stronger of two close cuts stays, short first and last scenes go', () => {
    const k = keepCuts([{ timeUs: 1e6, score: 0.9 }, { timeUs: 1.2e6, score: 0.5 }, { timeUs: 1.35e6, score: 0.8 }, { timeUs: 5e6, score: 0.4 }, { timeUs: 0.2e6, score: 1 }, { timeUs: 9.9e6, score: 1 }], 10e6, 0.5e6);
    assert.deepEqual(k.map(c => c.timeUs), [1e6, 5e6]);
    // a one-frame flash makes two cuts one frame apart; one is reported
    const f = path.join(dir, 'flash.mp4');
    ff('-f', 'lavfi', '-i', 'testsrc=s=320x180:r=30:d=4', '-vf', "drawbox=w=iw:h=ih:t=fill:c=white:enable='eq(n,60)'", '-c:v', 'mpeg4', f);
    assert.equal(cutsOf(f).length, 1);
  });
  test('MPEG-TS: a cut just after the start of the part is found (decoding starts earlier)', () => {
    const v = cutVideo('ts.mp4', [30, 121, 200, 262], { codec: 'libx264' }), ts = path.join(dir, 'c.ts');
    ff('-i', v.file, '-c', 'copy', '-f', 'mpegts', ts);
    const r = scenesInFile(ts, { startUs: 0.6 * US, durUs: 4 * US, minSceneSec: 0.1 }).cuts.map(c => c.timeUs / US);
    found(r, [1.0 - 0.6, 121 / FPS - 0.6], 'ts');
    assert.deepEqual(scenesInFile(ts, { startUs: 1.0 * US, durUs: 2 * US }).cuts.length, 0, 'a cut at the very start is not a cut inside');
  });
  test('cuts outside the part a clip plays are dropped; times go to the next frame, never earlier', () => {
    assert.deepEqual(inSourceRange([1, 2, 3, 4, 5], 2, 4), [3]);
    assert.equal(frameAtOrAfter(3.0383e6, 30), Math.round(92 * US / 30));
    assert.equal(frameAtOrAfter(Math.round(91 * US / 30), 30), Math.round(91 * US / 30), 'a time already on a frame stays');
  });
  test('refuses what is not a picture, is a playlist, or has bad settings', () => {
    assert.throws(() => scenesInFile(media.audio), /no picture/);
    const list = path.join(dir, 'list.mp4'); fs.writeFileSync(list, `ffconcat version 1.0\nfile '${hard.file}'\n`);
    assert.throws(() => scenesInFile(list), /not an ordinary/);
    assert.throws(() => scenesInFile(hard.file, { sensitivity: 2 }), /sensitivity/);
    assert.throws(() => scenesInFile(hard.file, { durUs: 5 * 3600 * US }), /at most/);
  });
});

// a project whose video clip plays part of the generated file
function content(over = {}) {
  const c = sampleContent(media), v = c.tracks[0].segments[0];
  Object.assign(c.materials.videos[0], { path: hard.file, duration: 10 * US });
  Object.assign(v, { target_timerange: { start: 1 * US, duration: 6 * US }, source_timerange: { start: 2 * US, duration: 6 * US }, ...over });
  c.tracks[0].segments.length = 1;      // the still image goes
  c.duration = 7 * US;
  return c;
}
async function world(t, change, opts) {
  const w = await setup(t, opts), c = content(); change?.(c);
  w.add(draft, c, { copies: opts?.copies });
  return w;
}
const pieces = c => c.tracks[0].segments.filter(s => s.material_id === 'MAT-VIDEO').sort((a, b) => a.target_timerange.start - b.target_timerange.start);

for (const style of ['mac', 'windows']) describe(`scenes in a project: ${style}`, () => {
  test('a trimmed clip: cuts on the timeline and in the file, on frames; split matches', async t => {
    const w = await world(t, null, { style });
    const disk = w.disk();
    const r = await w.call('detect_scenes', { draft, segmentId: 'SEG-VIDEO' });
    // the clip plays 2 s .. 8 s of the file placed at 1 s: cuts at 4.033 s, 6.667 s (file) are inside
    assert.deepEqual(r.cuts.map(c => c.sourceSec), [121 / FPS, 200 / FPS].map(x => +x.toFixed(3)));
    found(r.cuts.map(c => c.timelineSec), [121 / FPS - 1, 200 / FPS - 1], 'timeline');
    assert.equal(r.sceneCount, 3);
    assert.deepEqual(w.disk(), disk);
    const dry = await w.call('split_scenes', { draft, segmentIds: ['SEG-VIDEO'], dryRun: true });
    assert.equal(dry.splitCount, 2);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    assert.deepEqual(w.disk(), disk);
    const s = await w.call('split_scenes', { draft, segmentIds: ['SEG-VIDEO'] });
    assert.equal(s.splitCount, 2);
    // one undo step for the whole split
    assert.equal((await w.call('undo', { draft })).undone, true);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    await w.call('split_scenes', { draft, segmentIds: ['SEG-VIDEO'] });
    const c = await w.save(), p = pieces(c);
    assert.equal(p.length, 3);
    // each piece starts on a frame, and its source start is where the cut is in the file
    for (const x of p) assert.ok(Math.abs(x.target_timerange.start * FPS / US - Math.round(x.target_timerange.start * FPS / US)) < 1e-3);
    found([p[1].target_timerange.start / US, p[2].target_timerange.start / US], [121 / FPS, 200 / FPS].map(x => x - 1), 'split places');
    found([p[1].source_timerange.start / US, p[2].source_timerange.start / US], hard.truth.slice(1, 3), 'split sources');
    assert.equal(p[0].target_timerange.start, US);
    assert.equal(p.reduce((n, x) => n + x.target_timerange.duration, 0), 6 * US, 'no time lost');
    assert.equal(p[0].source_timerange.start, 2 * US);
    const v = await w.call('validate', { draft }); assert.equal(v.ok, true, JSON.stringify(v));
  });

  test('a clip off the frame grid: the new piece never starts before the cut', async t => {
    const w = await world(t, c => { c.tracks[0].segments[0].target_timerange.start = 1005000; }, { style });
    const cuts = (await w.call('detect_scenes', { draft, segmentId: 'SEG-VIDEO' })).cuts;
    await w.call('split_scenes', { draft, segmentIds: ['SEG-VIDEO'] });
    const p = pieces(await w.save());
    assert.equal(p.length, 3);
    for (const [i, x] of p.slice(1).entries()) {
      const at = x.target_timerange.start, cut = cuts[i].timelineSec * US;
      assert.ok(at >= cut - 1 && at < cut + US / FPS, `piece ${i + 1} starts at ${at}, cut at ${cut}`);
      assert.equal(p[i].target_timerange.start + p[i].target_timerange.duration, at, 'contiguous');
    }
  });

  test('speed 2 and a later start: source time maps to timeline time', async t => {
    const w = await world(t, c => {
      c.materials.speeds[0].speed = 2;
      Object.assign(c.tracks[0].segments[0], { speed: 2, target_timerange: { start: 2 * US, duration: 3 * US }, source_timerange: { start: 2 * US, duration: 6 * US } });
    }, { style });
    const r = await w.call('detect_scenes', { draft, segmentId: 'SEG-VIDEO' });
    assert.equal(r.speed, 2);
    found(r.cuts.map(c => c.timelineSec), [2 + (121 / FPS - 2) / 2, 2 + (200 / FPS - 2) / 2], 'timeline at speed 2');
    await w.call('split_scenes', { draft, segmentIds: ['SEG-VIDEO'] });
    const p = pieces(await w.save());
    assert.equal(p.length, 3);
    found(p.slice(1).map(x => x.target_timerange.start / US), [2 + (121 / FPS - 2) / 2, 2 + (200 / FPS - 2) / 2], 'split at speed 2');
    found(p.slice(1).map(x => x.source_timerange.start / US), [121 / FPS, 200 / FPS], 'source at speed 2 (a timeline frame is two source frames)', 2 * FRAME);
    assert.ok(p.every(x => x.speed === 2));
    assert.equal(p.reduce((n, x) => n + x.source_timerange.duration, 0), 6 * US);
  });

  test('several clips, one of them sharing the file; fades and keyframes follow the split', async t => {
    const w = await world(t, c => {
      const v = c.tracks[0].segments[0];
      c.materials.audio_fades = [{ id: 'FADE', type: 'audio_fade', fade_in_duration: 0.3 * US, fade_out_duration: 0.4 * US }];
      v.extra_material_refs.push('FADE');
      v.common_keyframes = [{ id: 'KF', property_type: 'KFTypePositionX', keyframe_list: [{ id: 'P1', time_offset: 0, values: [0] }, { id: 'P2', time_offset: 5 * US, values: [1] }] }];
      c.tracks.push({ id: 'TRACK-V2', type: 'video', attribute: 0, flag: 0, is_default_name: true, name: '', segments: [{ ...structuredClone(v), id: 'SEG-V2', extra_material_refs: ['SPEED-VIDEO'], common_keyframes: [], render_index: 9, track_render_index: 3,
        target_timerange: { start: 0, duration: 4 * US }, source_timerange: { start: 0, duration: 4 * US } }] });
    }, { style });
    const r = await w.call('split_scenes', { draft, segmentIds: ['SEG-VIDEO', 'SEG-V2'] });
    assert.deepEqual(r.clips.map(c => c.splitCount), [2, 1]);
    assert.equal(r.splitCount, 3);
    const c = await w.save(), p = pieces(c).filter(x => x.id === 'SEG-VIDEO' || x.target_timerange.start >= US), second = c.tracks.find(k => k.id === 'TRACK-V2').segments.sort((a, b) => a.target_timerange.start - b.target_timerange.start);
    assert.equal(second.length, 2);
    found([second[1].target_timerange.start / US], [45 / FPS], 'second clip');
    const fade = s => s.extra_material_refs.map(id => (c.materials.audio_fades || []).find(m => m.id === id)).find(Boolean);
    const first = c.tracks[0].segments.sort((a, b) => a.target_timerange.start - b.target_timerange.start);
    assert.deepEqual(first.map(s => [fade(s)?.fade_in_duration || 0, fade(s)?.fade_out_duration || 0]), [[0.3 * US, 0], [0, 0], [0, 0.4 * US]]);
    assert.ok(first.every(s => (s.common_keyframes[0]?.keyframe_list || []).every(k => k.time_offset <= s.target_timerange.duration)));
    const v = await w.call('validate', { draft }); assert.equal(v.ok, true, JSON.stringify(v));
    assert.equal(p.length, 3);
  });

  test('no cuts, a still image, a hidden track type, reversed and curve clips: nothing changes', async t => {
    const w = await world(t, c => { c.materials.videos[0].path = cutVideo('flat.mp4', []).file; }, { style });
    const r = await w.call('split_scenes', { draft, segmentIds: ['SEG-VIDEO'] });
    assert.equal(r.splitCount, 0); assert.match(r.note, /no hard cut/);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    const refused = async (change, tool, args, pattern) => {
      const w2 = await world(t, change, { style }), disk = w2.disk();
      await w2.refuses(tool, { draft, ...args }, pattern);
      assert.deepEqual(w2.disk(), disk); assert.equal((await w2.call('read_timeline', { draft })).unsavedEdits, undefined);
    };
    await refused(c => { c.tracks[0].segments[0].reverse = true; }, 'split_scenes', { segmentIds: ['SEG-VIDEO'] }, /plays backwards/);
    await refused(c => { c.materials.speeds[0].curve_speed = { speed_points: [] }; }, 'split_scenes', { segmentIds: ['SEG-VIDEO'] }, /speed curve/);
    await refused(null, 'split_scenes', { segmentIds: ['SEG-AUDIO'] }, /video clips only/);
    await refused(null, 'detect_scenes', { segmentId: 'SEG-TEXT' }, /video clips only/);
    await refused(null, 'split_scenes', { segmentIds: ['SEG-VIDEO', 'SEG-VIDEO'] }, /twice/);
    await refused(null, 'split_scenes', { segmentIds: ['NOPE'] }, /not found/);
    await refused(c => { c.materials.videos[0].path = path.join(dir, 'gone.mp4'); }, 'split_scenes', { segmentIds: ['SEG-VIDEO'] }, /missing/);
    await refused(null, 'detect_scenes', {}, /either file/);
    await refused(null, 'detect_scenes', { file: hard.file, segmentId: 'SEG-VIDEO' }, /either file/);
  });
});

test('detect_scenes on a file', async t => {
  const w = await setup(t);
  const r = await w.call('detect_scenes', { file: hard.file });
  found(r.cuts.map(c => c.sec), hard.truth, 'tool');
  assert.equal(r.sceneCount, 5);
  await w.refuses('detect_scenes', { file: path.join(dir, 'missing.mp4') }, /no file/);
  await w.refuses('detect_scenes', { file: hard.file, sensitivity: 3 }, /sensitivity|too_big|less than or equal/i);
});
