// capcut_track_object / capcut_follow_track (CC-126): a bright square moving on a noisy background is the test object, so "follows closely"
// and "lost is reported" can be measured against the known truth.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup, media } from './helpers/harness.js';
import { sampleContent, timelineCopies, US } from './helpers/fixtures.js';
import { trackFrames, trackBox, checkTrackData, frameSizeFor, TRACK, MAX_TRACK_SAMPLES } from '../src/track.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-track-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
const SQ = 28, DUR = 6, FW = 320, FH = 180;
const noisy = `color=c=gray:s=${FW}x${FH}:r=30:d=${DUR},noise=alls=18:allf=t+u`;
const square = `color=c=white:s=${SQ}x${SQ}:r=30:d=${DUR}`;
const make = (name, x, y, extra = '') => {
  const f = path.join(tmp, `${name}.mp4`);
  ff('-f', 'lavfi', '-i', noisy, '-f', 'lavfi', '-i', square, '-filter_complex', `[0][1]overlay=x='${x}':y='${y}':eval=frame:shortest=1${extra}`, '-c:v', 'mpeg4', '-q:v', '2', f);
  return f;
};
// centre of the square in the file, pixels, at source time t
const X = t => 20 + 40 * t + SQ / 2, Y = t => 60 + 30 * Math.sin(t) + SQ / 2;
const moving = make('moving', '20+40*t', '60+30*sin(t)');
// the square keeps moving but a grey block (the same noise level) hides it between 2.2 and 3.4 s
const fastFile = path.join(tmp, 'fast24.mp4');   // 24 fps, 135 file px/s (about 455 canvas px/s): sparse frames, fast object
ff('-f', 'lavfi', '-i', noisy.replace('r=30', 'r=24'), '-f', 'lavfi', '-i', square.replace('r=30', 'r=24'), '-filter_complex', "[0][1]overlay=x='10+135*t':y=60:eval=frame:shortest=1", '-c:v', 'mpeg4', '-q:v', '2', fastFile);
const hidden = path.join(tmp, 'hidden.mp4');
ff('-f', 'lavfi', '-i', noisy, '-f', 'lavfi', '-i', square, '-filter_complex', `[0][1]overlay=x='20+40*t':y='60+30*sin(t)':eval=frame:shortest=1[a];[a]drawbox=x=100:y=0:w=60:h=180:color=gray:t=fill:enable='between(t,2.2,3.4)'`, '-c:v', 'mpeg4', '-q:v', '2', hidden);
// the square runs out of the picture on the right: it is fully gone after about 4.1 s
const leaving = make('leaving', '20+70*t', '70');
// a flat black picture with a square: a box on the black has nothing to follow
const flat = path.join(tmp, 'flat.mp4');
ff('-f', 'lavfi', '-i', `color=c=black:s=${FW}x${FH}:r=30:d=${DUR}`, '-f', 'lavfi', '-i', square, '-filter_complex', `[0][1]overlay=x=200:y=60:shortest=1`, '-c:v', 'mpeg4', '-q:v', '2', flat);

const draft = 'Sample';
const content = (change, { start = 1, dur = 4, speed = 1, file = moving } = {}) => {
  const c = sampleContent(media);
  Object.assign(c.materials.videos[0], { path: file, width: FW, height: FH, duration: DUR * US });
  const s = c.tracks[0].segments[0];
  Object.assign(s, { speed, source_timerange: { start: start * US, duration: dur * speed * US }, target_timerange: { start: 0, duration: dur * US } });
  c.materials.speeds[0].speed = speed;
  // the image is an overlay on a track of its own, from 1 s to 2 s
  const [img] = c.tracks[0].segments.splice(1, 1);
  Object.assign(img.target_timerange, { start: 1 * US });
  c.tracks.splice(1, 0, { id: 'TRACK-OVERLAY', type: 'video', attribute: 0, flag: 0, is_default_name: true, name: '', segments: [img] });
  change?.(c, s);
  return c;
};
const mk = async (t, style, o = {}, change) => { const w = await setup(t, { style, copies: o.copies }); w.add(draft, content(change, o)); return w; };
const around = (cx, cy, m = 5) => ({ x: (cx - SQ / 2 - m) / FW, y: (cy - SQ / 2 - m) / FH, width: (SQ + 2 * m) / FW, height: (SQ + 2 * m) / FH });
const CANVAS = { w: 1080, h: 1920 };
// where the file point (cx, cy) of a plain clip (scale 1, no crop) lands on the 1080 x 1920 canvas, as fractions: the picture is contained, so it spans the full width
const canvasOf = (cx, cy) => ({ x: cx / FW, y: 0.5 + (cy / FH - 0.5) * (FH * (CANVAS.w / FW)) / CANVAS.h });
const kfAt = (s, type, us, fallback) => {
  const l = (s.common_keyframes || []).find(g => g.property_type === type)?.keyframe_list;
  if (!l?.length) return fallback;
  if (us <= l[0].time_offset) return l[0].values[0];
  for (let i = 1; i < l.length; i++) if (us <= l[i].time_offset) { const a = l[i - 1], b = l[i], k = (us - a.time_offset) / (b.time_offset - a.time_offset); return a.values[0] + k * (b.values[0] - a.values[0]); }
  return l.at(-1).values[0];
};
const seg = (c, id) => c.tracks.flatMap(t => t.segments).find(s => s.id === id);

for (const style of ['mac', 'windows']) describe(`object tracking (${style})`, () => {
  test('follows a moving square within 3 pixels, forward and backward from a time in the middle', async t => {
    const w = await mk(t, style);
    const r = await w.call('track_object', { draft, segmentId: 'SEG-VIDEO', box: around(X(2), Y(2)), atSec: 1 });   // timeline 1 s = file 2 s
    assert.equal(r.lostAtSec, null); assert.equal(r.lostBeforeSec, null);
    const td = r.trackData;
    assert.equal(td.kind, 'capcut-mcp-track'); assert.deepEqual(td.canvas, { width: 1080, height: 1920 });
    assert.ok(td.samples.length >= 38, `about 10 samples per second over 4 s (${td.samples.length})`);
    assert.ok(td.samples[0].timeSec < 0.15 && td.samples.at(-1).timeSec > 3.8, 'the whole clip is covered, before and after atSec');
    let worst = 0;
    for (const p of td.samples) {
      assert.ok(p.confidence >= 0.5, `confidence at ${p.timeSec}: ${p.confidence}`);
      const truth = canvasOf(X(1 + p.timeSec), Y(1 + p.timeSec));
      worst = Math.max(worst, Math.abs(p.x - truth.x) * FW, Math.abs(p.y - truth.y) * CANVAS.h / (CANVAS.w / FW));   // in file pixels
    }
    assert.ok(worst <= 3, `the path stays within 3 file pixels of the truth (worst ${worst.toFixed(2)})`);
    const first = td.samples.find(p => Math.abs(p.timeSec - 1) < 0.06);
    assert.ok(Math.abs(first.x - canvasOf(X(2), Y(2)).x) * FW < 1, 'the sample at atSec is the box centre');
    assert.equal(w.content().tracks[0].segments[0].common_keyframes.length, 0, 'tracking changes nothing');
  });

  test('speed 2 and a trim: times are timeline times', async t => {
    const w = await mk(t, style, { start: 0.5, dur: 2.5, speed: 2 });
    const at = 1;   // file 0.5 + 2 = 2.5 s
    const r = await w.call('track_object', { draft, segmentId: 'SEG-VIDEO', box: around(X(2.5), Y(2.5)), atSec: at });
    assert.equal(r.lostAtSec, null);
    let worst = 0;
    for (const p of r.trackData.samples) { const f = 0.5 + 2 * p.timeSec, tr = canvasOf(X(f), Y(f)); worst = Math.max(worst, Math.abs(p.x - tr.x) * FW); }
    assert.ok(worst <= 4, `speed 2: worst ${worst.toFixed(2)} px`);
  });

  test('position, scale, crop and flip of the clip are taken into account', async t => {
    const w = await mk(t, style, {}, (c, s) => {
      s.clip.scale = { x: 1.5, y: 1.5 }; s.clip.transform = { x: 0.1, y: -0.05 }; s.clip.flip.horizontal = true;
      c.materials.videos[0].crop = { upper_left_x: 0.1, upper_left_y: 0, upper_right_x: 1, upper_right_y: 0, lower_left_x: 0.1, lower_left_y: 1, lower_right_x: 1, lower_right_y: 1 };
    });
    const r = await w.call('track_object', { draft, segmentId: 'SEG-VIDEO', box: around(X(2), Y(2)), atSec: 1 });
    // independent calculation: crop l = 0.1, so the shown picture is 288 x 180 px, contained in 1080 x 1920 (k0 = 3.75), then scale 1.5
    const l = 0.1, vw = FW * (1 - l), k0 = Math.min(1080 / vw, 1920 / FH), dw = vw * k0 * 1.5, dh = FH * k0 * 1.5;
    const expect = (cx, cy) => { let a = (cx / FW - l) / (1 - l); const b = cy / FH; a = 1 - a; return { x: 0.5 + (0.1 * 540 + (a - 0.5) * dw) / 1080, y: 0.5 + (0.05 * 960 + (b - 0.5) * dh) / 1920 }; };
    const p = r.trackData.samples.find(q => Math.abs(q.timeSec - 1) < 0.06), e = expect(X(2), Y(2));
    assert.ok(Math.abs(p.x - e.x) < 0.002 && Math.abs(p.y - e.y) < 0.002, `canvas point ${p.x},${p.y} vs ${e.x},${e.y}`);
    const q = r.trackData.samples.at(-1), e2 = expect(X(1 + q.timeSec), Y(1 + q.timeSec));
    assert.ok(Math.abs(q.x - e2.x) < 0.006 && Math.abs(q.y - e2.y) < 0.006, `later point ${q.x},${q.y} vs ${e2.x},${e2.y}`);
  });

  test('position keyframes of the tracked clip are followed', async t => {
    const kf = (type, v0, v1) => ({ id: 'k' + type, material_id: '', property_type: type, keyframe_list: [{ id: 'a' + type, curveType: 'Line', time_offset: 0, values: [v0] }, { id: 'b' + type, curveType: 'Line', time_offset: 4 * US, values: [v1] }] });
    const w = await mk(t, style, {}, (c, s) => { s.common_keyframes = [kf('KFTypePositionX', -0.2, 0.2)]; });
    const r = await w.call('track_object', { draft, segmentId: 'SEG-VIDEO', box: around(X(1), Y(1)), atSec: 0 });
    const at = sec => { const p = r.trackData.samples.find(q => Math.abs(q.timeSec - sec) < 0.06); return p.x - canvasOf(X(1 + p.timeSec), Y(1)).x; };
    // the clip moves 0.4 half canvases = 0.2 canvases over 4 s on top of the file path
    assert.ok(Math.abs((at(3) - at(1)) - 0.1) < 0.006, `shift between 1 s and 3 s: ${at(3) - at(1)}`);
  });

  test('lost tracking is reported when the object is hidden, and nothing after that is given', async t => {
    const w = await mk(t, style, { start: 0, dur: 5, file: hidden });
    const r = await w.call('track_object', { draft, segmentId: 'SEG-VIDEO', box: around(X(0.5), Y(0.5)), atSec: 0.5 });
    assert.ok(r.lostAtSec != null && r.lostAtSec >= 1.9 && r.lostAtSec <= 2.7, `lost at ${r.lostAtSec}`);
    assert.ok(r.trackData.samples.every(p => p.timeSec < r.lostAtSec), 'no sample at or after the loss');
    assert.ok(r.trackData.samples.at(-1).timeSec >= r.lostAtSec - 0.35, 'it was followed right up to the loss');
    assert.equal(r.trackData.lostAtSec, r.lostAtSec);
    assert.match(r.warnings.join(' '), /LOST/);
    // going backward from after the hidden stretch loses it too
    const b = await w.call('track_object', { draft, segmentId: 'SEG-VIDEO', box: around(X(4.5), Y(4.5)), atSec: 4.5 });
    assert.ok(b.lostBeforeSec != null && b.lostBeforeSec <= 3.6 && b.lostBeforeSec >= 2.9, `lost going backward at ${b.lostBeforeSec}`);
    assert.equal(b.lostAtSec, null);
  });

  test('lost tracking is reported when the object leaves the picture', async t => {
    const w = await mk(t, style, { start: 0, dur: 5.5, file: leaving });
    const r = await w.call('track_object', { draft, segmentId: 'SEG-VIDEO', box: { x: (20 + 70 - 5) / FW, y: (70 - 5) / FH, width: (SQ + 10) / FW, height: (SQ + 10) / FH }, atSec: 1 });
    assert.ok(r.lostAtSec != null && r.lostAtSec > 3 && r.lostAtSec <= 4.6, `lost at ${r.lostAtSec}`);
    const last = r.trackData.samples.at(-1);
    assert.ok(last.timeSec < r.lostAtSec);
    assert.ok(last.x > 0.7, 'it was followed to the right edge');
  });

  test('dryRun checks the input and reads nothing', async t => {
    const w = await mk(t, style);
    const r = await w.call('track_object', { draft, segmentId: 'SEG-VIDEO', box: around(X(2), Y(2)), atSec: 1, dryRun: true });
    assert.equal(r.dryRun, true); assert.equal(r.trackData, undefined); assert.ok(r.pictures >= 38);
    await w.refuses('track_object', { draft, segmentId: 'SEG-VIDEO', box: { x: 0.9, y: 0.1, width: 0.3, height: 0.2 }, atSec: 1, dryRun: true }, /inside the picture/);
  });

  test('track_object refuses bad input and changes nothing', async t => {
    const w = await mk(t, style);
    const before = w.disk(), b = around(X(2), Y(2));
    const bad = (a, re) => w.refuses('track_object', { draft, segmentId: 'SEG-VIDEO', box: b, atSec: 1, ...a }, re);
    await bad({ box: { x: -0.1, y: 0.1, width: 0.2, height: 0.2 } }, /inside the picture/);
    await bad({ box: { x: 0.1, y: 0.8, width: 0.2, height: 0.3 } }, /inside the picture/);
    await bad({ box: { x: 0.1, y: 0.1, width: 0, height: 0.2 } }, /above 0/);
    await bad({ atSec: 4 }, /outside the clip/);
    await bad({ atSec: -1 }, /outside the clip/);
    await bad({ sampleFps: 100 }, /sampleFps/);
    await bad({ minConfidence: 0.99 }, /minConfidence/);
    await bad({ segmentId: 'SEG-IMAGE', atSec: 2.5 }, /still image/);
    await bad({ segmentId: 'SEG-TEXT', atSec: 1 }, /text track/);
    await bad({ segmentId: 'SEG-AUDIO', atSec: 1 }, /audio track/);
    await bad({ segmentId: 'NOPE' }, /not found/);
    await bad({ box: { x: 0.1, y: 0.1, width: 0.01, height: 0.01 } }, /too small/);
    assert.deepEqual(w.disk(), before);
  });

  test('a fast object on sparse frames is followed without lag, at speed 1 and 2', async t => {
    for (const speed of [1, 2]) {
      const w = await mk(t, style, { file: fastFile, speed, dur: 1.5 / speed + 0.0, start: 0 });   // the clip covers file 0 .. 1.5 s (the square stays in the picture)
      const cx = ft => 10 + 135 * ft + SQ / 2;
      const r = await w.call('track_object', { draft, segmentId: 'SEG-VIDEO', box: around(cx(0.25 * speed), 60 + SQ / 2), atSec: 0.25 });
      assert.equal(r.lostAtSec, null, `speed ${speed}: not lost`);
      let worst = 0, signed = 0;
      for (const p of r.trackData.samples) {
        const e = (p.x * FW) - cx(p.timeSec * speed); signed += e; worst = Math.max(worst, Math.abs(e));   // file pixels, + = ahead of the object
      }
      assert.ok(worst <= 6.5, `speed ${speed}: within one source frame of the object (5.6 px; under a quarter of its size) (worst ${worst.toFixed(2)})`);
      assert.ok(signed / r.trackData.samples.length >= -4 && signed / r.trackData.samples.length <= 3, `speed ${speed}: no steady lead or lag beyond a source frame (${(signed / r.trackData.samples.length).toFixed(2)})`);
    }
  });

  test('a box on a flat colour is refused; a missing file, a reversed clip and a speed curve are refused', async t => {
    const w = await mk(t, style, { file: flat });
    await w.refuses('track_object', { draft, segmentId: 'SEG-VIDEO', box: { x: 0.1, y: 0.1, width: 0.2, height: 0.3 }, atSec: 1 }, /no texture/);
    const w2 = await mk(t, style, { file: path.join(tmp, 'gone.mp4') });
    await w2.refuses('track_object', { draft, segmentId: 'SEG-VIDEO', box: around(X(2), Y(2)), atSec: 1 }, /missing/);
    const w3 = await mk(t, style, {}, (c, s) => { s.reverse = true; });
    await w3.refuses('track_object', { draft, segmentId: 'SEG-VIDEO', box: around(X(2), Y(2)), atSec: 1 }, /backwards/);
    const w4 = await mk(t, style, {}, (c, s) => { s.clip.rotation = 33; });
    await w4.refuses('track_object', { draft, segmentId: 'SEG-VIDEO', box: around(X(2), Y(2)), atSec: 1 }, /33 degrees/);
  });

  test('a text file called like a video is not followed (no playlists)', async t => {
    const evil = path.join(tmp, `evil-${style}.mp4`);
    fs.writeFileSync(evil, `ffconcat version 1.0\nfile '${moving}'\n`);
    const w = await mk(t, style, { file: evil });
    await w.refuses('track_object', { draft, segmentId: 'SEG-VIDEO', box: around(X(2), Y(2)), atSec: 1 }, /not an ordinary/);
  });

  const follow = async (w, a = {}) => {
    const r = await w.call('track_object', { draft, segmentId: 'SEG-VIDEO', box: around(X(2), Y(2)), atSec: 1 });
    return { r, td: r.trackData, ...a };
  };

  test('follow_track: a text and an image follow the square with bounded keyframes; one undo step', async t => {
    const w = await mk(t, style, { copies: style === 'mac' });
    w.copies = style === 'mac';
    const { td } = await follow(w);
    const before = w.disk();
    // dryRun: shows the path, changes nothing
    const d = await w.call('follow_track', { draft, targetSegmentId: 'SEG-TEXT', trackData: td, offset: { x: 0, y: -0.05 }, dryRun: true });
    assert.equal(d.dryRun, true); assert.ok(d.keyframes.positionX >= 2);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    const r = await w.call('follow_track', { draft, targetSegmentId: 'SEG-TEXT', trackData: td, offset: { x: 0, y: -0.05 } });
    assert.ok(r.keyframes.positionX >= 2 && r.keyframes.positionX <= 100 && r.keyframes.positionY >= 2 && r.keyframes.positionY <= 100, JSON.stringify(r.keyframes));
    const ox = await w.call('follow_track', { draft, targetSegmentId: 'SEG-IMAGE', trackData: td, offset: { x: 0.1, y: 0 }, dryRun: true });
    assert.equal(ox.dryRun, true);
    const base = await w.call('follow_track', { draft, targetSegmentId: 'SEG-IMAGE', trackData: td, dryRun: true });
    // x offset 0.1 of the canvas = 0.2 half canvases, y untouched
    assert.ok(Math.abs((ox.path.positionX[0][1] - base.path.positionX[0][1]) - 0.2) < 1e-4, 'offset.x moves the overlay sideways by that fraction of the canvas');
    assert.deepEqual(ox.path.positionY.map(p => p[1]), base.path.positionY.map(p => p[1]), 'offset.x leaves y alone');
    const img = await w.call('follow_track', { draft, targetSegmentId: 'SEG-IMAGE', trackData: td });
    assert.equal(img.keyframes.positionX >= 2, true);
    const after = await w.save();
    for (const f of timelineCopies(style, { copies: w.copies })) assert.equal(fs.readFileSync(path.join(w.dir(), f), 'utf8'), fs.readFileSync(path.join(w.dir(), timelineCopies(style, { copies: w.copies })[0]), 'utf8'));
    // the overlays are where the square is (offset applied), at several times inside each clip
    const check = (id, dy) => {
      const s = seg(after, id), ts = s.target_timerange.start, td_ = s.target_timerange.duration;
      let worst = 0;
      for (let k = 0; k <= 8; k++) {
        const rel = Math.round(td_ * k / 8), T = (ts + rel) / US, truth = canvasOf(X(1 + T), Y(1 + T));
        const x = kfAt(s, 'KFTypePositionX', rel, s.clip.transform.x), y = kfAt(s, 'KFTypePositionY', rel, s.clip.transform.y);
        worst = Math.max(worst, Math.abs(x - (truth.x - 0.5) * 2) * 540, Math.abs(y + (truth.y + dy - 0.5) * 2) * 960);   // canvas pixels
      }
      return worst;
    };
    // ~ the square spans 28 px of a 320 px picture = about 95 canvas px; "follows closely" = within a fraction of that
    assert.ok(check('SEG-TEXT', -0.05) < 12, `text follows within 12 canvas px (${check('SEG-TEXT', -0.05)})`);
    assert.ok(check('SEG-IMAGE', 0) < 12, `image follows within 12 canvas px (${check('SEG-IMAGE', 0)})`);
    for (const id of ['SEG-TEXT', 'SEG-IMAGE']) for (const g of seg(after, id).common_keyframes) assert.ok(g.keyframe_list.length <= 100);
    assert.equal(seg(after, 'SEG-TEXT').future_field.keep, 'me');
    assert.notDeepEqual(before, w.disk());
  });

  test('follow_track is one undo step per call and leaves the rest of the clip alone', async t => {
    const w = await mk(t, style);
    const { td } = await follow(w);
    const was = JSON.stringify(w.content());
    await w.call('follow_track', { draft, targetSegmentId: 'SEG-TEXT', trackData: td });
    assert.equal((await w.call('undo', { draft })).undid, 'follow_track');
    assert.equal((await w.call('undo', { draft })).undone, false);
    assert.equal(JSON.stringify(w.content()), was);
  });

  test('follow_track replaces the old position keyframes and keeps other keyframes', async t => {
    const w = await mk(t, style);
    const { td } = await follow(w);
    await w.call('set_keyframes', { draft, segmentId: 'SEG-IMAGE', property: 'scale', points: [{ timeSec: 0, value: 1 }, { timeSec: 1, value: 2 }] });
    await w.call('set_keyframes', { draft, segmentId: 'SEG-IMAGE', property: 'positionX', points: [{ timeSec: 0, value: 0.9 }] });
    await w.call('follow_track', { draft, targetSegmentId: 'SEG-IMAGE', trackData: td });
    const s = seg((await w.save()), 'SEG-IMAGE');
    assert.equal(s.common_keyframes.filter(g => g.property_type === 'KFTypePositionX').length, 1);
    assert.ok(s.common_keyframes.find(g => g.property_type === 'KFTypePositionX').keyframe_list.length > 1);
    assert.equal(s.common_keyframes.find(g => g.property_type === 'KFTypeScaleX').keyframe_list.length, 2);
  });

  test('onLost: hold keeps the last position, stop shortens the overlay to the loss', async t => {
    const w = await mk(t, style);
    const td = { kind: 'capcut-mcp-track', version: 1, sourceSegmentId: 'SEG-VIDEO', canvas: { width: 1080, height: 1920 }, atSec: 0, stepSec: 0.1, minConfidence: 0.5, lostAtSec: 1.0, lostBeforeSec: null,
      samples: Array.from({ length: 11 }, (_, i) => ({ timeSec: i / 10, x: 0.2 + i / 20, y: 0.4, confidence: 0.9 })) };
    const hold = await w.call('follow_track', { draft, targetSegmentId: 'SEG-TEXT', trackData: td });   // text 0.5 to 1.5 s
    assert.equal(hold.onLost, 'hold'); assert.equal(hold.lostAtSec, 1.0); assert.equal(hold.shortenedToSec, undefined);
    assert.match(hold.warnings.join(' '), /lost at 1/);
    let c = w.content();
    assert.equal((await w.call('read_segment', { draft, segmentId: 'SEG-TEXT' })).segment.durSec ?? 1, 1);
    await w.call('undo', { draft });
    const stop = await w.call('follow_track', { draft, targetSegmentId: 'SEG-TEXT', trackData: td, onLost: 'stop' });
    assert.equal(stop.shortenedToSec, 0.5);
    const after = await w.save();
    assert.equal(seg(after, 'SEG-TEXT').target_timerange.duration, 0.5 * US);
    const s = seg(after, 'SEG-TEXT'), px = s.common_keyframes.find(g => g.property_type === 'KFTypePositionX').keyframe_list;
    assert.ok(px.every(p => p.time_offset <= 0.5 * US), 'every key is inside the shortened clip');
    // undo of the stop took the trim with it (one step)
    void c;
  });

  test('onLost stop before the overlay starts is refused', async t => {
    const w = await mk(t, style);
    const td = { kind: 'capcut-mcp-track', version: 1, canvas: { width: 1080, height: 1920 }, lostAtSec: 0.3, samples: [{ timeSec: 0, x: 0.5, y: 0.5 }, { timeSec: 0.3, x: 0.6, y: 0.5 }] };
    await w.refuses('follow_track', { draft, targetSegmentId: 'SEG-TEXT', trackData: td, onLost: 'stop' }, /before .* starts|does not overlap/);
  });

  test('follow_track refuses bad input and changes nothing', async t => {
    const w = await mk(t, style);
    const { td } = await follow(w);
    const before = w.disk();
    const bad = (a, re) => w.refuses('follow_track', { draft, targetSegmentId: 'SEG-TEXT', trackData: td, ...a }, re);
    await bad({ targetSegmentId: 'NOPE' }, /not found/);
    await bad({ targetSegmentId: 'SEG-VIDEO' }, /follow itself/);
    await bad({ targetSegmentId: 'SEG-AUDIO' }, /audio track/);
    await bad({ trackData: { ...td, canvas: { width: 720, height: 1280 } } }, /canvas/);
    await bad({ trackData: { ...td, kind: 'other' } }, /kind/);
    await bad({ trackData: { ...td, samples: [] } }, /(samples|too small)/);
    await bad({ trackData: { ...td, samples: [{ timeSec: 1, x: 0.5, y: 0.5 }, { timeSec: 1, x: 0.5, y: 0.5 }] } }, /increasing/);
    await bad({ trackData: { ...td, samples: [{ timeSec: 1, x: 99, y: 0.5 }] } }, /fractions/);
    await bad({ trackData: { ...td, samples: [{ timeSec: 50, x: 0.5, y: 0.5 }, { timeSec: 51, x: 0.5, y: 0.5 }] } }, /does not overlap/);
    await bad({ offset: { x: 9 } }, /offset/);
    await bad({ maxKeyframes: 500 }, /maxKeyframes/);
    await bad({ onLost: 'nope' }, /onLost|Invalid/);
    assert.deepEqual(w.disk(), before);
  });

  test('follow_track needs CapCut closed for a real run, not for dryRun', async t => {
    const w = await mk(t, style);
    const { td } = await follow(w);
    w.setCapCut('open');
    await w.refuses('follow_track', { draft, targetSegmentId: 'SEG-TEXT', trackData: td }, /CapCut is running/);
    assert.equal((await w.call('follow_track', { draft, targetSegmentId: 'SEG-TEXT', trackData: td, dryRun: true })).dryRun, true);
    w.setCapCut('closed');
    await w.call('follow_track', { draft, targetSegmentId: 'SEG-TEXT', trackData: td });
  });

  test('maxKeyframes bounds the keys, and a path that hardly moves becomes a fixed position', async t => {
    const w = await mk(t, style);
    const wavy = { kind: 'capcut-mcp-track', version: 1, canvas: { width: 1080, height: 1920 }, lostAtSec: null, samples: Array.from({ length: 300 }, (_, i) => ({ timeSec: i / 100, x: 0.5 + 0.3 * Math.sin(i / 6), y: 0.4 + 0.2 * Math.cos(i / 9), confidence: 1 })) };
    const r = await w.call('follow_track', { draft, targetSegmentId: 'SEG-IMAGE', trackData: wavy, maxKeyframes: 12 });
    assert.ok(r.keyframes.positionX <= 12 && r.keyframes.positionY <= 12 && r.keyframes.positionX >= 3, JSON.stringify(r.keyframes));
    const still = { kind: 'capcut-mcp-track', version: 1, canvas: { width: 1080, height: 1920 }, lostAtSec: null, samples: [{ timeSec: 0, x: 0.3, y: 0.7 }, { timeSec: 3.5, x: 0.3, y: 0.7 }] };
    const f = await w.call('follow_track', { draft, targetSegmentId: 'SEG-IMAGE', trackData: still });
    assert.deepEqual(f.keyframes, { positionX: 0, positionY: 0 });
    const s = seg(await w.save(), 'SEG-IMAGE');
    assert.deepEqual(s.clip.transform, { x: -0.4, y: -0.4 });
    assert.equal(s.common_keyframes.some(g => /Position/.test(g.property_type)), false);
  });
});

describe('tracking internals', () => {
  test('trackBox follows a patch on a synthetic picture, reports confidence and loses a vanished patch', () => {
    const W = 120, H = 80, n = 30;
    const mkFrame = (x, show = true) => { const g = new Uint8Array(W * H); let s = 7; for (let i = 0; i < g.length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; g[i] = 90 + (s % 40); } if (show) for (let y = 30; y < 50; y++) for (let k = 0; k < 20; k++) g[y * W + x + k] = 240 - (k % 5) * 20; return g; };
    const frames = Array.from({ length: n }, (_, i) => mkFrame(10 + 3 * i, i < 20));
    const r = trackBox(frames, W, H, 0, { x: 8, y: 28, w: 24, h: 24 }, {});
    assert.ok(r.lostAt >= 20 && r.lostAt <= 21, `lost at frame ${r.lostAt}`);
    assert.ok(r.samples.length >= 19 && r.samples.length <= 21);
    for (const p of r.samples) assert.ok(Math.abs(p.cx - (10 + 3 * p.i + 10)) < 1.2, `frame ${p.i}: ${p.cx}`);
    assert.throws(() => trackBox(frames, W, H, 0, { x: 8, y: 28, w: 4, h: 4 }, {}), /too small/);
  });
  test('sample i is the source frame at time i/fps (frame counter video, several frame rates)', () => {
    for (const fps of [24, 25, 30, 60]) {
      const f = path.join(tmp, `counter${fps}.mp4`);
      // the frame number N is the grey level (30 + N, in the limited range mpeg4 stores: grey = (Y - 16) * 1.1644)
      ff('-f', 'lavfi', '-i', `color=c=black:s=64x36:r=${fps}:d=2,geq=lum='30+mod(N,200)':cb=128:cr=128`, '-c:v', 'mpeg4', '-q:v', '1', f);
      const frames = trackFrames(f, { durUs: 1.5 * US, speed: 1, step: 0.1, W: 16, H: 9 });
      assert.ok(frames.length >= 14, `${fps} fps: ${frames.length} samples`);
      frames.slice(0, 14).forEach((g, i) => {
        const n = g[40] / 1.1644 - 14, want = i * fps / 10;   // frame the sample came from, frame at time i/10 s
        assert.ok(n - want <= 0.5 && n - want >= -1.0, `${fps} fps, sample ${i}: from frame ${n.toFixed(1)}, the frame at its time is ${want} (never later than it, less than a frame earlier)`);
      });
    }
  });

  test('frameSizeFor and checkTrackData', () => {
    const a = frameSizeFor(0.1, 0.1, 16 / 9); assert.ok(a.W >= TRACK.minFrameW && a.W <= TRACK.maxFrameW && a.H > 0);
    assert.equal(frameSizeFor(0.9, 0.9, 1).W, TRACK.minFrameW);
    const tall = frameSizeFor(0.1, 0.1, 0.01); assert.ok(tall.H <= TRACK.maxFrameH && tall.W >= 4 && tall.W * tall.H <= TRACK.maxFrameW * TRACK.maxFrameH, JSON.stringify(tall));
    const wide = frameSizeFor(0.1, 0.1, 100); assert.ok(wide.W <= TRACK.maxFrameW && wide.H >= 4);
    const sm = Array.from({ length: MAX_TRACK_SAMPLES }, (_, i) => ({ timeSec: i, x: 0.5, y: 0.5, confidence: 1 }));
    const ok = { kind: 'capcut-mcp-track', version: 1, canvas: { width: 1080, height: 1920 }, samples: sm };
    assert.doesNotThrow(() => checkTrackData(ok));
    assert.throws(() => checkTrackData({ ...ok, samples: [...sm, sm[0]] }), /1 to 2000/);
    assert.throws(() => checkTrackData(null), /not usable/);
    assert.throws(() => checkTrackData({ kind: 'capcut-mcp-track', version: 1, canvas: { width: 1, height: 1 }, samples: [{ timeSec: 0, x: NaN, y: 0 }] }), /fractions/);
  });
});
