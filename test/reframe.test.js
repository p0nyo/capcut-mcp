// capcut_reframe (CC-123): a moving bright square on a dark picture is the test subject, so "in frame" and "not jittery" can be measured.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup, media } from './helpers/harness.js';
import { sampleContent, timelineCopies, US } from './helpers/fixtures.js';
import { followAxis, thin, thinTo, focusAt, checkFocus, subjectOf, stepFor, REFRAME } from '../src/reframe.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-reframe-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });

// 320x180, 30 fps, 6 s: a 24 px white square on black. It crosses from left to right and wobbles up and down. Its centre in file fractions:
const SQ = 24, DUR = 6;
const squareAt = t => ({ u: (20 + 260 * t / DUR + SQ / 2) / 320, v: (90 - SQ / 2 + 30 * Math.sin(t) + SQ / 2) / 180 });
const square = path.join(tmp, 'square.mp4');
ff('-f', 'lavfi', '-i', `color=c=black:s=320x180:r=30:d=${DUR}`, '-f', 'lavfi', '-i', `color=c=white:s=${SQ}x${SQ}:r=30:d=${DUR}`,
  '-filter_complex', `[0][1]overlay=x='20+260*t/${DUR}':y='90-${SQ / 2}+30*sin(t)':eval=frame:shortest=1`, '-c:v', 'mpeg4', '-q:v', '2', square);
// a square that is still for 2 s, then gone for 2 s, then back in the same place
const still = path.join(tmp, 'gone.mp4');
ff('-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=30:d=6', '-f', 'lavfi', '-i', `color=c=white:s=${SQ}x${SQ}:r=30:d=6`,
  '-filter_complex', `[0][1]overlay=x=250:y=40:enable='lt(mod(t,6),2)+gt(mod(t,6),4)':eval=frame:shortest=1`, '-c:v', 'mpeg4', '-q:v', '2', still);
const tall = path.join(tmp, 'tall.mp4');   // portrait
ff('-f', 'lavfi', '-i', 'testsrc=s=180x320:r=30:d=3', '-c:v', 'mpeg4', tall);

const draft = 'Sample';
const content = (change, { start = 1, dur = 4, speed = 1, file = square, width = 320, height = 180 } = {}) => {
  const c = sampleContent(media);
  Object.assign(c.materials.videos[0], { path: file, width, height, duration: 10 * US });
  const s = c.tracks[0].segments[0];
  Object.assign(s, { speed, source_timerange: { start: start * US, duration: dur * speed * US }, target_timerange: { start: 0, duration: dur * US } });
  c.materials.speeds[0].speed = speed; s.speed = speed;
  // the still image sits after the clip
  Object.assign(c.tracks[0].segments[1].target_timerange, { start: dur * US });
  change?.(c);
  return c;
};
const mk = async (t, style, o = {}, change) => { const w = await setup(t, { style, copies: o.copies }); w.add(draft, content(change, o)); return w; };
const seg = (c, id = 'SEG-VIDEO') => c.tracks.flatMap(t => t.segments).find(s => s.id === id);

// the value of a straight-line keyframe curve at clip time us; falls back to the clip's own setting
const kfAt = (s, type, us, fallback) => {
  const g = (s.common_keyframes || []).find(x => x.property_type === type), l = g?.keyframe_list;
  if (!l?.length) return fallback;
  if (us <= l[0].time_offset) return l[0].values[0];
  for (let i = 1; i < l.length; i++) if (us <= l[i].time_offset) { const a = l[i - 1], b = l[i], k = (us - a.time_offset) / (b.time_offset - a.time_offset); return a.values[0] + k * (b.values[0] - a.values[0]); }
  return l.at(-1).values[0];
};
// Where the subject is on the new canvas, 0..1 across (x) and down (y), at clip time sec; position unit: half a canvas, y up. Picture size: scale x (contained size).
function onCanvas(c, s, sec, { u, v }, file = { w: 320, h: 180 }) {
  const W = c.canvas_config.width, H = c.canvas_config.height, k0 = Math.min(W / file.w, H / file.h), sc = s.clip.scale.x;
  const dw = file.w * k0 * sc, dh = file.h * k0 * sc, us = Math.round(sec * US);
  const px = kfAt(s, 'KFTypePositionX', us, s.clip.transform.x), py = kfAt(s, 'KFTypePositionY', us, s.clip.transform.y);
  return { x: 0.5 + (px * W / 2 + (u - 0.5) * dw) / W, y: 0.5 + (-py * H / 2 + (v - 0.5) * dh) / H, px, py };
}
// every frame of the clip: the subject must be inside the canvas; returns the worst distance from the centre (0 = centre, 0.5 = edge)
function worstOffset(c, s, truth, o = {}) {
  let worst = 0;
  for (let f = 0; f < 4 * 30; f++) {
    const t = f / 30, p = onCanvas(c, s, t, truth(1 + t * (o.speed || 1)), o.file);
    assert.ok(p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1, `frame ${f}: subject at ${p.x.toFixed(3)}, ${p.y.toFixed(3)} is outside the frame`);
    worst = Math.max(worst, Math.abs(p.x - 0.5), Math.abs(p.y - 0.5));
  }
  return worst;
}
// frame-to-frame steps of the camera, and how often its direction flips
function movement(s, type) {
  const v = []; for (let f = 0; f < 4 * 30; f++) v.push(kfAt(s, type, Math.round(f / 30 * US), type === 'KFTypePositionX' ? s.clip.transform.x : s.clip.transform.y));
  let flips = 0, last = 0, maxStep = 0;
  for (let i = 1; i < v.length; i++) { const d = v[i] - v[i - 1]; maxStep = Math.max(maxStep, Math.abs(d)); if (Math.abs(d) > 1e-7) { if (last && Math.sign(d) !== last) flips++; last = Math.sign(d); } }
  return { maxStep, flips };
}
const syncCheck = (w, name) => {
  const files = timelineCopies(w.style, { copies: w.copies }).map(f => fs.readFileSync(path.join(w.dir(name), f), 'utf8'));
  for (const f of files) assert.equal(f, files[0], 'the saved copies of the timeline are in sync');
};

for (const style of ['mac', 'windows']) describe(`reframe (${style})`, () => {
  test('9:16 from 16:9: the subject stays in frame at every frame, the camera is smooth, the original is untouched, one undo step', async t => {
    const w = await mk(t, style, { copies: style === 'mac' });
    w.copies = style === 'mac';
    const before = w.disk();
    const r = await w.call('reframe', { draft, ratio: '9:16', newName: 'Copy' });
    assert.equal(r.draft, 'Copy'); assert.equal(r.copyOf, draft);
    assert.deepEqual(r.validation.issues ?? [], []);
    for (const [f, data] of Object.entries(before)) assert.equal(w.disk()[f], data, `the original's ${f} did not change`);
    // session edit on the copy only; saving writes it
    assert.equal((await w.call('read_timeline', { draft: 'Copy' })).unsavedEdits, true);
    await w.call('save', { draft: 'Copy' });
    syncCheck(w, 'Copy');
    const c = JSON.parse(fs.readFileSync(path.join(w.dir('Copy'), style === 'mac' ? 'draft_info.json' : 'draft_content.json'), 'utf8')), s = seg(c);
    assert.deepEqual([c.canvas_config.ratio, c.canvas_config.width, c.canvas_config.height], ['9:16', 1080, 1920]);
    assert.ok(Math.abs(s.clip.scale.x - 1920 / 607.5) < 1e-3, `fills the frame: ${s.clip.scale.x}`);
    assert.equal(s.clip.scale.x, s.clip.scale.y);
    assert.equal(s.target_timerange.duration, 4 * US, 'times are unchanged');
    const worst = worstOffset(c, s, squareAt);
    assert.ok(worst < 0.5 * REFRAME.safe + 0.02, `the subject stays inside ${REFRAME.safe} of the half frame (${worst})`);
    const px = s.common_keyframes.find(g => g.property_type === 'KFTypePositionX').keyframe_list;
    assert.ok(px.length >= 2 && px.length <= REFRAME.maxKeyframes, `keyframes are thinned (${px.length})`);
    const m = movement(s, 'KFTypePositionX');
    assert.equal(m.flips, 0, 'the camera never reverses while the subject crosses one way');
    const subjStep = 2 * (260 / 320 / DUR / 30) * (s.clip.scale.x * 320 * Math.min(1080 / 320, 1920 / 180)) / 1080;   // how far the subject itself moves per frame, in position units
    assert.ok(m.maxStep <= subjStep * 1.1, `the camera never moves faster than the subject (${m.maxStep} vs ${subjStep})`);
    // the vertical wobble is within the (zero) vertical room: no vertical movement at all on a 9:16 fill of a 16:9 picture
    assert.equal(s.common_keyframes.some(g => g.property_type === 'KFTypePositionY'), false);
    assert.equal(s.clip.transform.y, 0);
    // text, the audio clip and the other tracks are untouched
    assert.deepEqual(seg(c, 'SEG-TEXT'), seg(JSON.parse(before[`Sample/${style === 'mac' ? 'draft_info.json' : 'draft_content.json'}`]), 'SEG-TEXT'));
    // the image clip (64x48 on a 9:16 canvas) is filled too
    assert.ok(seg(c, 'SEG-IMAGE').clip.scale.x > 1);
  });

  test('the copy is a session edit: one undo step takes it all back, and discard leaves a plain copy', async t => {
    const w = await mk(t, style, { copies: style === 'mac' });
    await w.call('reframe', { draft, ratio: '1:1', newName: 'Copy' });
    const u = await w.call('undo', { draft: 'Copy' });
    assert.equal(u.undone, true); assert.equal(u.undid, 'reframe');
    assert.equal((await w.call('undo', { draft: 'Copy' })).undone, false, 'a single step');
    const c = JSON.parse(w.disk()[`Copy/${style === 'mac' ? 'draft_info.json' : 'draft_content.json'}`]);
    assert.equal(c.canvas_config.ratio, '9:16', 'the file on disk still has the old ratio');
  });

  test('dryRun reads the pictures, reports the plan and copies nothing', async t => {
    const w = await mk(t, style, { copies: style === 'mac' });
    const before = w.disk();
    const r = await w.call('reframe', { draft, ratio: '9:16', dryRun: true });
    assert.equal(r.dryRun, true); assert.equal(r.wouldCreate, 'Sample 9x16');
    assert.equal(r.clips.length, 2);
    const v = r.clips.find(c => c.segmentId === 'SEG-VIDEO');
    assert.equal(v.follow, 'detected'); assert.ok(v.samples >= 15); assert.ok(v.keyframes.positionX >= 2); assert.ok(v.path.positionX.length >= 2);
    assert.equal(r.clips.find(c => c.segmentId === 'SEG-IMAGE').kind, 'image');
    assert.ok(r.warnings.some(x => /no detection model/.test(x)));
    assert.deepEqual(w.disk(), before);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
  });

  test('trim and speed: source time maps to timeline time (speed 2, starting 1 s in)', async t => {
    const w = await mk(t, style, { speed: 2, dur: 2, start: 1, copies: style === 'mac' });
    await w.call('reframe', { draft, ratio: '9:16', newName: 'Copy', segmentIds: ['SEG-VIDEO'] });
    await w.call('save', { draft: 'Copy' });
    const c = JSON.parse(fs.readFileSync(path.join(w.dir('Copy'), style === 'mac' ? 'draft_info.json' : 'draft_content.json'), 'utf8')), s = seg(c);
    let worst = 0;
    for (let f = 0; f < 2 * 30; f++) { const t = f / 30, p = onCanvas(c, s, t, squareAt(1 + t * 2)); assert.ok(p.x >= 0 && p.x <= 1, `frame ${f}: ${p.x}`); worst = Math.max(worst, Math.abs(p.x - 0.5)); }
    assert.ok(worst < 0.5 * REFRAME.safe + 0.02, `${worst}`);
    assert.equal(seg(c, 'SEG-IMAGE').clip.scale.x, 1, 'a clip left out is not changed');
  });

  test('holds when the subject is gone, and does not jump', async t => {
    const w = await mk(t, style, { file: still, start: 0, dur: 6, copies: style === 'mac' });
    const r = await w.call('reframe', { draft, ratio: '9:16', newName: 'Copy', segmentIds: ['SEG-VIDEO'] });
    const clip = r.clips[0];
    assert.ok(clip.heldSamples >= 6, `the empty 2 s were held (${clip.heldSamples})`);
    await w.call('save', { draft: 'Copy' });
    const c = JSON.parse(fs.readFileSync(path.join(w.dir('Copy'), style === 'mac' ? 'draft_info.json' : 'draft_content.json'), 'utf8')), s = seg(c);
    // the subject sits at x = 262/320 for the whole clip: the camera is fixed (or nearly) and keeps it inside the frame
    for (let f = 0; f < 6 * 30; f += 3) { const p = onCanvas(c, s, f / 30, { u: 262 / 320, v: 52 / 180 }); assert.ok(p.x >= 0 && p.x <= 1, `frame ${f}`); }
    const px = (s.common_keyframes.find(g => g.property_type === 'KFTypePositionX')?.keyframe_list || []).map(p => p.values[0]);
    assert.ok(px.length <= 4, `a still subject needs next to no keyframes (${px.length})`);
  });

  test('a fixed focus and a hand-placed focus list', async t => {
    const w = await mk(t, style, { copies: style === 'mac' });
    const r = await w.call('reframe', { draft, ratio: '9:16', newName: 'A', segmentIds: ['SEG-VIDEO'], focus: { x: 0.6, y: 0.5 } });
    assert.equal(r.clips[0].follow, 'focus'); assert.deepEqual(r.clips[0].keyframes, { positionX: 0, positionY: 0 }, 'a fixed point does not move the camera');
    await w.call('save', { draft: 'A' });
    const a = JSON.parse(fs.readFileSync(path.join(w.dir('A'), style === 'mac' ? 'draft_info.json' : 'draft_content.json'), 'utf8')), sa = seg(a);
    const p = onCanvas(a, sa, 1, { u: 0.6, v: 0.5 });
    assert.ok(Math.abs(p.x - 0.5) < 0.01, `the focus point is centred (${p.x})`);
    const b = await w.call('reframe', { draft, ratio: '9:16', newName: 'B', segmentIds: ['SEG-VIDEO'], focus: [{ timeSec: 0, x: 0.1, y: 0.5 }, { timeSec: 4, x: 0.9, y: 0.5 }], deadZone: 0, smoothSec: 0, maxSpeed: 2 });
    assert.ok(b.clips[0].keyframes.positionX >= 2);
    await w.call('save', { draft: 'B' });
    const bb = JSON.parse(fs.readFileSync(path.join(w.dir('B'), style === 'mac' ? 'draft_info.json' : 'draft_content.json'), 'utf8')), sb = seg(bb);
    assert.ok(Math.abs(onCanvas(bb, sb, 2, { u: 0.5, v: 0.5 }).x - 0.5) < 0.05, 'half way, the middle of the picture is centred');
    assert.ok(onCanvas(bb, sb, 0, { u: 0.1, v: 0.5 }).x > 0.3 && onCanvas(bb, sb, 4, { u: 0.9, v: 0.5 }).x < 0.7);
  });

  test('stills get one fixed position; a portrait clip on a portrait canvas has nothing to follow; crop is respected', async t => {
    const w = await mk(t, style, { file: tall, width: 180, height: 320, copies: style === 'mac', start: 0, dur: 3 }, c => { c.tracks[0].segments[0].target_timerange = { start: 0, duration: 2 * US }; c.tracks[0].segments[0].source_timerange = { start: 0, duration: 2 * US }; });
    const r = await w.call('reframe', { draft, ratio: '9:16', newName: 'Copy' });
    const v = r.clips.find(c => c.segmentId === 'SEG-VIDEO'), im = r.clips.find(c => c.segmentId === 'SEG-IMAGE');
    assert.match(v.follow, /^none/); assert.ok(Math.abs(v.scale - 1080 / 607.5 * 0 - v.scale) < 1e-9 && v.scale >= 0.99 && v.scale < 1.01, `portrait fills a portrait canvas at about scale 1 (${v.scale})`);
    assert.deepEqual(v.keyframes, { positionX: 0, positionY: 0 });
    assert.equal(im.kind, 'image'); assert.deepEqual(im.keyframes, { positionX: 0, positionY: 0 }); assert.equal(im.samples, 1);
    // crop: only the right half of a 320x180 clip is shown; the subject sits there. The fill uses the cropped picture
    const w2 = await mk(t, style, { copies: false }, c => { c.materials.videos[0].crop = { upper_left_x: 0.5, upper_left_y: 0, upper_right_x: 1, upper_right_y: 0, lower_left_x: 0.5, lower_left_y: 1, lower_right_x: 1, lower_right_y: 1 }; });
    const r2 = await w2.call('reframe', { draft, ratio: '16:9', newName: 'Cropped', segmentIds: ['SEG-VIDEO'] });
    // visible 160x180 in 1920x1080: contain at 1080/180 = 6, size 960x1080; fill scale = 1920/960 = 2
    assert.ok(Math.abs(r2.clips[0].scale - 2) < 1e-6, `${r2.clips[0].scale}`);
  });

  test('refusals: compound, reversed, speed curve, unknown ids, "original"; keyframed clips are left alone unless asked', async t => {
    const w = await mk(t, style, { copies: false });
    const disk = w.disk();
    await w.refuses('reframe', { draft, ratio: 'original' }, /invalid|Invalid|ratio/);
    await w.refuses('reframe', { draft, ratio: '9:16', segmentIds: ['NOPE'] }, /not on a video track/);
    await w.refuses('reframe', { draft, ratio: '9:16', segmentIds: ['SEG-AUDIO'] }, /not on a video track/);
    await w.refuses('reframe', { draft, ratio: '9:16', newName: 'Sample' }, /already exists/);
    await w.refuses('reframe', { draft, ratio: '9:16', newName: '../x' }, /invalid draft name/);
    await w.refuses('reframe', { draft, ratio: '9:16', zoom: 0.5 }, /zoom must be/);
    await w.refuses('reframe', { draft, ratio: '9:16', focus: { x: 2, y: 0 } }, /focus x and y/);
    await w.refuses('reframe', { draft, ratio: '9:16', focus: [{ timeSec: 1, x: 0, y: 0 }, { timeSec: 1, x: 1, y: 1 }] }, /times must all differ/);
    const c = w.content(); c.materials.drafts = [{ id: 'COMBO', type: 'draft' }]; seg(c, 'SEG-IMAGE').material_id = 'COMBO'; w.add(draft, c);
    await w.refuses('reframe', { draft, ratio: '9:16' }, /compound clip/);
    const c2 = w.content(); c2.materials.drafts = []; seg(c2, 'SEG-IMAGE').material_id = 'MAT-IMAGE'; seg(c2).reverse = true; w.add(draft, c2);
    await w.refuses('reframe', { draft, ratio: '9:16' }, /plays backwards/);
    seg(c2).reverse = false; c2.materials.speeds[0].curve_speed = { speed_points: [] }; w.add(draft, c2);
    await w.refuses('reframe', { draft, ratio: '9:16' }, /speed curve/);
    assert.equal(Object.keys(w.disk()).filter(f => f.startsWith('Sample ')).length, 0, 'a refused call leaves no copy');
    assert.ok(!fs.existsSync(path.join(w.drafts, 'Sample 9x16')));
    // keyframes: left alone and listed, or replaced
    const c3 = w.content(); delete c3.materials.speeds[0].curve_speed;
    seg(c3).common_keyframes = [{ id: 'K', material_id: '', property_type: 'KFTypePositionX', keyframe_list: [{ id: 'P', curveType: 'Line', time_offset: 0, left_control: { x: 0, y: 0 }, right_control: { x: 0, y: 0 }, values: [0.5], string_value: '', graphID: '' }] }];
    w.add(draft, c3);
    const r = await w.call('reframe', { draft, ratio: '9:16', newName: 'C1' });
    assert.equal(r.skipped.length, 1); assert.match(r.skipped[0].reason, /keyframes/); assert.equal(r.clips.length, 1);
    const c4 = w.content(); seg(c4).clip.rotation = 0; w.add(draft, c4);
    const r2 = await w.call('reframe', { draft, ratio: '9:16', newName: 'C2', replaceKeyframes: true, segmentIds: ['SEG-VIDEO'] });
    assert.equal(r2.clips.length, 1);
    await w.call('save', { draft: 'C2' });
    const s2 = seg(JSON.parse(fs.readFileSync(path.join(w.dir('C2'), style === 'mac' ? 'draft_info.json' : 'draft_content.json'), 'utf8')));
    assert.ok(s2.common_keyframes.every(g => g.keyframe_list.length > 1), 'the old one-point keyframe was replaced');
    // a turn that is not a multiple of 90 is left alone
    const c5 = w.content(); seg(c5).clip.rotation = 33; seg(c5).common_keyframes = []; w.add(draft, c5);
    const r3 = await w.call('reframe', { draft, ratio: '9:16', newName: 'C3' });
    assert.match(r3.skipped[0].reason, /33 degrees/);
    void disk;
  });

  test('unsaved edits on the original are refused (a copy would miss them); dryRun still works', async t => {
    const w = await mk(t, style, { copies: false });
    await w.call('set_props', { draft, segmentId: 'SEG-VIDEO', scale: 1.2 });
    await w.refuses('reframe', { draft, ratio: '9:16' }, /unsaved edits/);
    assert.equal((await w.call('reframe', { draft, ratio: '9:16', dryRun: true })).dryRun, true);
  });

  test('a clip zoomed in beyond filling keeps its extra zoom; zoom multiplies', async t => {
    const w = await mk(t, style, { copies: false }, c => { c.canvas_config = { ratio: '16:9', width: 1920, height: 1080 }; seg(c).clip.scale = { x: 1.5, y: 1.5 }; });
    const r = await w.call('reframe', { draft, ratio: '9:16', segmentIds: ['SEG-VIDEO'], newName: 'Z', dryRun: true, zoom: 1.2 });
    // 16:9 file in a 1080 wide picture area: fill scale for 9:16 = 1920 / 607.5, extra zoom 1.5 x 1.2
    assert.ok(Math.abs(r.clips[0].scale - (1920 / 607.5) * 1.5 * 1.2) < 1e-3, `${r.clips[0].scale}`);
    assert.equal(r.clips[0].zoom, 1.8);
  });
});

describe('the pieces', () => {
  test('followAxis: a subject that jitters gives a calm camera inside the room; a leaving subject is kept inside', () => {
    const n = 120, dt = 0.25, half = 0.16;
    const vals = Array.from({ length: n }, (_, i) => 0.5 + 0.02 * Math.sin(i * 2.3) + 0.3 * Math.sin(i / 40));
    const { cam } = followAxis(vals, vals.map(() => true), { dt, half, dead: 0.05, smoothSec: 0.8, maxSpeed: 0.1 });
    assert.ok(cam.every(v => v >= half - 1e-9 && v <= 1 - half + 1e-9));
    let flips = 0, last = 0; for (let i = 1; i < n; i++) { const d = cam[i] - cam[i - 1]; if (Math.abs(d) > 1e-6) { if (last && Math.sign(d) !== last) flips++; last = Math.sign(d); } }
    assert.ok(flips <= 6, `a few turns at most (${flips})`);
    // subject jumping around: the camera never leaves it outside the safe zone
    const jump = Array.from({ length: 60 }, (_, i) => 0.5 + 0.3 * Math.sin(i / 6));
    const r = followAxis(jump, jump.map(() => true), { dt, half, dead: 0.05, smoothSec: 0.5, maxSpeed: 0.02 });
    r.cam.forEach((c, i) => assert.ok(Math.abs(jump[i] - c) <= half, `${i}`));
    // no room: the middle
    assert.deepEqual(followAxis([0.1, 0.9], [true, true], { dt, half: 0.5, dead: 0, smoothSec: 1, maxSpeed: 1 }).cam, [0.5, 0.5]);
  });
  test('followAxis: low confidence holds the last good value; a lone wrong picture is ignored', () => {
    const vals = [0.5, 0.5, 0.9, 0.5, 0.5, 0.2, 0.2, 0.2], ok = [true, true, true, true, true, false, false, false];
    const r = followAxis(vals, ok, { dt: 0.25, half: 0.2, dead: 0.03, smoothSec: 0, maxSpeed: 5 });
    assert.equal(r.held, 3);
    assert.ok(r.cam.every(v => Math.abs(v - 0.5) < 0.04), `${r.cam}`);
  });
  test('thin: straight runs collapse, corners stay, the count is bounded', () => {
    const line = Array.from({ length: 50 }, (_, i) => ({ t: i, v: i * 0.1 }));
    assert.equal(thin(line, 0.001).length, 2);
    const tri = Array.from({ length: 51 }, (_, i) => ({ t: i, v: i <= 25 ? i : 50 - i }));
    assert.equal(thin(tri, 0.1).length, 3);
    const noisy = Array.from({ length: 300 }, (_, i) => ({ t: i, v: Math.sin(i / 3) }));
    assert.ok(thinTo(noisy, 0.001, 20).length <= 20);
  });
  test('focusAt and checkFocus', () => {
    assert.deepEqual(focusAt({ x: 0.2, y: 0.3 }, [0, 1]), [{ u: 0.2, v: 0.3, conf: 1 }, { u: 0.2, v: 0.3, conf: 1 }]);
    const f = focusAt([{ timeSec: 1, x: 0, y: 0 }, { timeSec: 3, x: 1, y: 0.5 }], [0, 2, 5]);
    assert.deepEqual(f.map(p => [p.u, p.v]), [[0, 0], [0.5, 0.25], [1, 0.5]]);
    assert.throws(() => checkFocus([]), /1 to 500/);
    assert.throws(() => checkFocus([{ x: 0, y: 0 }]), /timeSec/);
    assert.throws(() => checkFocus({ x: NaN, y: 0 }), /0 to 1/);
  });
  test('subjectOf finds a bright blob, a dark blob, honours the crop, and says nothing for a flat picture', () => {
    const n = REFRAME.size, mk = (bg, fg, x0, y0, s) => { const g = new Uint8Array(n * n).fill(bg); for (let y = y0; y < y0 + s; y++) for (let x = x0; x < x0 + s; x++) g[y * n + x] = fg; return g; };
    const a = subjectOf(mk(10, 250, 90, 30, 10)); assert.ok(Math.abs(a.u - 95 / n) < 0.03 && Math.abs(a.v - 35 / n) < 0.03 && a.conf > 0.9, JSON.stringify(a));
    const b = subjectOf(mk(240, 20, 20, 80, 10)); assert.ok(Math.abs(b.u - 25 / n) < 0.03 && Math.abs(b.v - 85 / n) < 0.03 && b.conf > 0.9);
    const flat = subjectOf(new Uint8Array(n * n).fill(100)); assert.equal(flat.conf, 0);
    const g = mk(10, 250, 20, 20, 10); for (let y = 90; y < 100; y++) for (let x = 100; x < 110; x++) g[y * n + x] = 200;
    const c = subjectOf(g, { l: 0.5, r: 0, t: 0, b: 0 }); assert.ok(c.u > 0.7, 'only the right half is looked at');
    assert.equal(stepFor(0.25, 10), 0.25); assert.ok(stepFor(0.25, 1000) >= 1000 / 399);
  });
});

// ---- review additions: each of these fails if the matching piece of the code is taken out ----
const vert = path.join(tmp, 'vert.mp4');   // portrait 180x320, the square moves DOWN
ff('-f', 'lavfi', '-i', `color=c=black:s=180x320:r=30:d=${DUR}`, '-f', 'lavfi', '-i', `color=c=white:s=${SQ}x${SQ}:r=30:d=${DUR}`,
  '-filter_complex', `[0][1]overlay=x=78:y='20+260*t/${DUR}':eval=frame:shortest=1`, '-c:v', 'mpeg4', '-q:v', '2', vert);
const vertAt = t => ({ u: 90 / 180, v: (32 + 260 * t / DUR) / 320 });

// where a picture point lands on the canvas (0..1), with the clip's flips and quarter turns (clockwise), as the tool documents them
function landing(c, s, sec, { u, v }, fw, fh, { flipH = false, flipV = false, turn = 0 } = {}) {
  let a = flipH ? 1 - u : u, b = flipV ? 1 - v : v;
  for (let i = 0; i < turn; i++) [a, b] = [1 - b, a];
  const W = c.canvas_config.width, H = c.canvas_config.height, sw = turn % 2 ? fh : fw, sh = turn % 2 ? fw : fh;
  const k0 = Math.min(W / sw, H / sh), dw = sw * k0 * s.clip.scale.x, dh = sh * k0 * s.clip.scale.x, us = Math.round(sec * US);
  const px = kfAt(s, 'KFTypePositionX', us, s.clip.transform.x), py = kfAt(s, 'KFTypePositionY', us, s.clip.transform.y);
  return { x: 0.5 + (px * W / 2 + (a - 0.5) * dw) / W, y: 0.5 + (-py * H / 2 + (b - 0.5) * dh) / H };
}
const saved = async (w, name) => JSON.parse(fs.readFileSync(path.join(w.dir(name), w.style === 'mac' ? 'draft_info.json' : 'draft_content.json'), 'utf8'));
const run = async (t, o, change, args) => {
  const w = await mk(t, 'mac', { copies: true, start: 0, dur: 4, ...o }, change);
  await w.call('reframe', { draft, newName: 'Copy', segmentIds: ['SEG-VIDEO'], ...args });
  await w.call('save', { draft: 'Copy' });
  const c = await saved(w, 'Copy');
  return { w, c, s: seg(c) };
};
const allInside = (c, s, truth, fw, fh, flags, margin = 0) => {
  for (let f = 0; f < 4 * 30; f++) { const p = landing(c, s, f / 30, truth(f / 30), fw, fh, flags); assert.ok(p.x >= margin && p.x <= 1 - margin && p.y >= margin && p.y <= 1 - margin, `frame ${f}: ${p.x.toFixed(3)}, ${p.y.toFixed(3)}`); }
};

describe('reframe: vertical follow, flips, turns', () => {
  test('a portrait source in a 16:9 canvas is followed up and down (positionY)', async t => {
    const { s, c } = await run(t, { file: vert, width: 180, height: 320 }, c => { c.canvas_config = { ratio: '9:16', width: 1080, height: 1920 }; }, { ratio: '16:9' });
    assert.ok(s.common_keyframes.find(g => g.property_type === 'KFTypePositionY')?.keyframe_list.length >= 2, 'the camera moves vertically');
    assert.equal(s.common_keyframes.some(g => g.property_type === 'KFTypePositionX'), false, 'and not sideways: the picture fills the width exactly');
    allInside(c, s, t2 => vertAt(t2), 180, 320, {});
    assert.ok(s.clip.transform.y < -0.1, `starts looking at the top of the picture, so the picture is pushed down (${s.clip.transform.y})`);   // y is up
  });
  for (const [name, flags, truth, fw, fh, file] of [
    ['flipH', { flipH: true }, squareAt, 320, 180, square],
    ['flipV', { flipV: true }, vertAt, 180, 320, vert],
  ]) test(`${name}: the subject is followed through the flip`, async t => {
    const ratio = name === 'flipH' ? '9:16' : '16:9';
    const { s, c } = await run(t, { file, width: fw, height: fh }, c => { c.canvas_config = name === 'flipH' ? { ratio: '16:9', width: 1920, height: 1080 } : { ratio: '9:16', width: 1080, height: 1920 }; seg(c).clip.flip = { horizontal: !!flags.flipH, vertical: !!flags.flipV }; }, { ratio });
    allInside(c, s, t2 => truth(1 * 0 + t2 + (file === square ? 0 : 0)), fw, fh, flags, 0.02);
    // the flipped path must differ from the unflipped one: the subject starts on the left of the file, so on the right when flipped
    if (name === 'flipH') assert.ok(s.clip.transform.x < -0.1 || (s.common_keyframes[0]?.keyframe_list[0].values[0] ?? 0) < -0.1, 'the camera starts on the flipped (right-hand) side');
  });
  test('a clip turned 90 degrees clockwise is followed in its turned frame', async t => {
    const { s, c } = await run(t, { file: square }, c => { c.canvas_config = { ratio: '9:16', width: 1080, height: 1920 }; seg(c).clip.rotation = 90; }, { ratio: '16:9' });
    // turned, the picture is 180 x 320 and the subject runs top to bottom: positionY moves, positionX does not
    assert.ok(s.common_keyframes.find(g => g.property_type === 'KFTypePositionY')?.keyframe_list.length >= 2);
    assert.equal(s.common_keyframes.some(g => g.property_type === 'KFTypePositionX'), false);
    allInside(c, s, squareAt, 320, 180, { turn: 1 }, 0.02);
    assert.equal(s.clip.rotation, 90, 'the rotation itself is kept');
  });
});

describe('reframe: smoothing pieces', () => {
  const dt = 0.25, ok = n => Array.from({ length: n }, () => true);
  test('the speed limit holds the camera back (and without it the camera would jump)', () => {
    const vals = Array.from({ length: 40 }, (_, i) => (i < 20 ? 0.4 : 0.6));
    const r = followAxis(vals, ok(40), { dt, half: 0.3, dead: 0, smoothSec: 0, maxSpeed: 0.02 });
    let step = 0; for (let i = 1; i < 40; i++) step = Math.max(step, Math.abs(r.cam[i] - r.cam[i - 1]));
    assert.ok(step <= 0.02 * dt + 1e-9, `${step}`);
    const free = followAxis(vals, ok(40), { dt, half: 0.3, dead: 0, smoothSec: 0, maxSpeed: 50 });
    let fstep = 0; for (let i = 1; i < 40; i++) fstep = Math.max(fstep, Math.abs(free.cam[i] - free.cam[i - 1]));
    assert.ok(fstep > 0.1, `an unlimited camera jumps (${fstep})`);
  });
  test('the final window clamp keeps the subject inside the window at the end of a fast run', () => {
    const n = 20, vals = Array.from({ length: n }, (_, i) => 0.2 + 0.6 * i / (n - 1)), half = 0.15;
    const r = followAxis(vals, ok(n), { dt, half, dead: 0, smoothSec: 0, maxSpeed: 0.05 });
    r.cam.forEach((c, i) => assert.ok(Math.abs(vals[i] - c) <= (REFRAME.safe + (1 - REFRAME.safe) / 2) * half + 1e-9, `sample ${i}: ${Math.abs(vals[i] - c)}`));
  });
  test('the final smoothing rounds the corners of a path that the dead zone made stepped', () => {
    const vals = Array.from({ length: 60 }, (_, i) => 0.5 + 0.25 * Math.sin(i / 9));
    const r = followAxis(vals, ok(60), { dt, half: 0.3, dead: 0.06, smoothSec: 1.2, maxSpeed: 5 });
    const acc = a => { let m = 0; for (let i = 2; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - 2 * a[i - 1] + a[i - 2])); return m; };
    // a path that only follows the dead zone edge (no final smoothing) bends sharply where the subject turns round
    assert.ok(acc(r.cam) < 0.012, `smooth turns (${acc(r.cam)})`);
  });
});

describe('reframe: warnings and focus order', () => {
  test('a cut in the picture, many held samples and a rival object each give a warning; a clean clip gives none of them', async t => {
    const cut = path.join(tmp, 'cutsq.mp4');
    ff('-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=30:d=6', '-f', 'lavfi', '-i', `color=c=white:s=${SQ}x${SQ}:r=30:d=6`,
      '-filter_complex', `[0][1]overlay=x='if(lt(t,3),30,270)':y=80:eval=frame:shortest=1`, '-c:v', 'mpeg4', '-q:v', '2', cut);
    const two = path.join(tmp, 'two.mp4');
    ff('-f', 'lavfi', '-i', 'color=c=black:s=320x180:r=30:d=6', '-f', 'lavfi', '-i', `color=c=white:s=${SQ}x${SQ}:r=30:d=6`, '-f', 'lavfi', '-i', 'color=c=white:s=30x30:r=30:d=6',
      '-filter_complex', `[0][1]overlay=x='20+260*t/${DUR}':y=80:eval=frame:shortest=1[a];[a][2]overlay=x=285:y=10`, '-c:v', 'mpeg4', '-q:v', '2', two);
    const flat = path.join(tmp, 'flat.mp4'); ff('-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=30:d=6', '-c:v', 'mpeg4', flat);
    const warn = async file => { const w = await mk(t, 'mac', { copies: false, file, start: 0, dur: 4 }); return (await w.call('reframe', { draft, ratio: '9:16', dryRun: true, segmentIds: ['SEG-VIDEO'] })).warnings.join('\n'); };
    assert.match(await warn(cut), /jumps a long way/);
    assert.match(await warn(flat), /no clear subject in \d+% of the pictures/);
    assert.match(await warn(two), /second separate object/);
    const clean = await warn(square);
    assert.doesNotMatch(clean, /jumps a long way|no clear subject|second separate object/);
    assert.match(clean, /sampleEverySec/);
  });
  test('an unsorted focus list is refused; a sorted one is fine', async t => {
    const w = await mk(t, 'mac', { copies: false });
    await w.refuses('reframe', { draft, ratio: '9:16', focus: [{ timeSec: 3, x: 0.1, y: 0.5 }, { timeSec: 1, x: 0.9, y: 0.5 }] }, /sorted by timeSec/);
    assert.throws(() => checkFocus([{ timeSec: 2, x: 0, y: 0 }, { timeSec: 1, x: 0, y: 0 }]), /sorted/);
    checkFocus([{ timeSec: 1, x: 0, y: 0 }, { timeSec: 2, x: 0, y: 0 }]);
  });
});
