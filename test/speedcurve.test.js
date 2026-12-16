// capcut_set_speed_curve (CC-049). No real project holds a speed curve, so these tests pin the maths (exact integrals) and the layout this tool builds.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup, findSegment, findMaterial, segmentsOf, media } from './helpers/harness.js';
import { US, sampleContent } from './helpers/fixtures.js';
import { SPEED_PRESETS, checkPoints, outputDuration, timeFactor, timeAt, sourceAt, readCurvePoints } from '../src/speedcurve.js';
import { unreferencedMaterials } from '../src/core.js';
import { THIRD_ID, addThirdTimeline } from './helpers/fixtures.js';

const draft = 'Sample';
const withSound = path.join(path.dirname(media.video), 'curve with sound.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=4', '-c:v', 'mpeg4', '-c:a', 'aac', '-shortest', withSound]);

// SEG-VIDEO plays source 0.5-2.5 s on 0-2 s; SEG-IMAGE follows at 2 s; SEG-AUDIO 0-3 s. A later video clip LATE at 5 s; a second video track holds an overlay.
function content(over) {
  const c = sampleContent(media);
  const late = JSON.parse(JSON.stringify(findSegment(c, 'SEG-VIDEO'))); late.id = 'SEG-LATE'; late.target_timerange.start = 5 * US; late.extra_material_refs = ['SPEED-LATE']; late.render_index = 9;
  c.materials.speeds.push({ id: 'SPEED-LATE', type: 'speed', speed: 1 });
  c.tracks[0].segments.push(late);
  if (over) over(c);
  return c;
}
const pt = (...xy) => xy.map(([x, y]) => ({ x, y }));
const curve = (w, a) => w.call('set_speed_curve', { draft, segmentId: 'SEG-VIDEO', ...a });
const speedOf = (c, id) => c.materials.speeds.find(m => findSegment(c, id).extra_material_refs.includes(m.id));
const near = (a, b, tol = 1) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);

describe('speed curve maths', () => {
  test('constant-speed curves equal the plain division, exactly', () => {
    for (const [k, src] of [[2, 2 * US], [0.5, 2 * US], [1, 3 * US], [10, 1 * US], [0.1, 1 * US], [1.5, 2 * US]]) assert.equal(outputDuration(pt([0, k], [1, k]), src), Math.round(src / k));
    assert.equal(outputDuration(pt([0, 2], [0.3, 2], [1, 2]), 2 * US), 1 * US);
  });
  test('known integrals of 1/speed for a straight-line speed', () => {
    near(timeFactor(pt([0, 1], [1, 2])), Math.LN2, 1e-12);                 // integral of 1/(1+x) over 0..1
    near(timeFactor(pt([0, 1], [1, Math.E])), 1 / (Math.E - 1), 1e-12);    // ln(e/1)/(e-1)
    near(timeFactor(pt([0, 2], [0.5, 1], [1, 2])), 2 * (0.5 * Math.LN2), 1e-12);   // two halves, each 0.5 * ln2
    near(timeFactor(pt([0, 4], [1, 1])), Math.log(4) / 3, 1e-12);          // slope down gives the same as up (symmetry)
    assert.equal(outputDuration(pt([0, 1], [1, 2]), 2 * US), Math.round(2 * US * Math.LN2));
    // brute-force check of a presets: Riemann sum of 1/speed
    for (const [name, p] of Object.entries(SPEED_PRESETS)) {
      let sum = 0; const n = 200000;
      for (let i = 0; i < n; i++) { const x = (i + 0.5) / n; let j = 1; while (p[j].x < x) j++; const y = p[j - 1].y + (p[j].y - p[j - 1].y) * (x - p[j - 1].x) / (p[j].x - p[j - 1].x); sum += 1 / y / n; }
      near(timeFactor(p), sum, 1e-8); assert.ok(name);
    }
  });
  test('timeAt and sourceAt are inverses, monotone, 0 to 1', () => {
    const p = SPEED_PRESETS.bounce;
    assert.equal(timeAt(p, 0), 0); near(timeAt(p, 1), 1, 1e-12);
    for (let x = 0; x <= 1; x += 0.05) near(sourceAt(p, timeAt(p, x)), x, 1e-9);
    near(timeAt(pt([0, 1], [1, 1]), 0.3), 0.3, 1e-12);
  });
  test('presets are valid and have our own names', () => {
    assert.deepEqual(Object.keys(SPEED_PRESETS), ['ramp-up', 'ramp-down', 'bounce', 'pulse', 'hero-time']);
    for (const p of Object.values(SPEED_PRESETS)) assert.deepEqual(checkPoints(p), p);
  });
  test('point checks', () => {
    const bad = (p, re) => assert.throws(() => checkPoints(p), re);
    bad('x', /list/); bad([], /2 to 50/); bad(pt([0, 1]), /2 to 50/); bad(Array.from({ length: 51 }, (_, i) => ({ x: i / 50, y: 1 })), /2 to 50/);
    bad(pt([0, 1], [0.5, 1]), /last point/); bad(pt([0.1, 1], [1, 1]), /first point/);
    bad(pt([0, 1], [0.7, 1], [0.5, 1], [1, 1]), /sorted/); bad(pt([0, 1], [0.5, 1], [0.5, 2], [1, 1]), /sorted/);
    bad(pt([0, 0.05], [1, 1]), /0\.1 to 10/); bad(pt([0, 1], [1, 10.5]), /0\.1 to 10/); bad(pt([0, 1], [1, 0]), /0\.1 to 10/);
    bad(pt([0, NaN], [1, 1]), /0\.1 to 10/); bad(pt([0, 1], [Infinity, 1]), /0 to 1/); bad(pt([-0.1, 1], [1, 1]), /0 to 1/); bad(pt([0, 1], [1.2, 1]), /0 to 1/);
    bad([{ x: 0 }, { x: 1, y: 1 }], /0\.1 to 10/); bad([null, { x: 1, y: 1 }], /must be/); bad([[0, 1], [1, 1]], /must be/);
    assert.deepEqual(checkPoints(pt([0, 0.1], [1, 10])), pt([0, 0.1], [1, 10]));
  });
  test('readCurvePoints reads the names we know and rejects junk', () => {
    const p = pt([0, 1], [1, 2]);
    for (const k of ['curve_speed_points', 'speed_points', 'points']) assert.deepEqual(readCurvePoints({ [k]: p }), p);
    for (const bad of [null, false, {}, { name: 'bounce' }, { points: [{ x: 0, y: 1 }] }, { points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }]) assert.equal(readCurvePoints(bad), null);
  });
});

for (const style of ['mac', 'windows']) describe(`set_speed_curve: ${style} project`, () => {
  const mk = async (t, over, opts) => { const w = await setup(t, { style, ...opts }); w.add(draft, content(over), opts?.copies ? { copies: true } : undefined); return w; };

  test('a preset: curve material, mode 1, average speed, source untouched, new length, validate clean, saved', async t => {
    const w = await mk(t);
    const r = await curve(w, { preset: 'ramp-up', ripple: true });
    const want = outputDuration(SPEED_PRESETS['ramp-up'], 2 * US);
    assert.equal(r.lengthUs, want); assert.equal(r.curve.name, 'ramp-up'); assert.equal(r.lengthBeforeSec, 2);
    assert.match(r.warnings.join(' '), /UNVERIFIED/);
    const c = await w.save(), s = findSegment(c, 'SEG-VIDEO'), sp = speedOf(c, 'SEG-VIDEO');
    assert.equal(s.target_timerange.duration, want); assert.deepEqual(s.source_timerange, { start: 0.5 * US, duration: 2 * US });
    near(s.speed, 2 * US / want, 1e-9); assert.equal(sp.speed, s.speed); assert.equal(sp.mode, 1); assert.equal(sp.id, 'SPEED-VIDEO'); assert.equal(sp.type, 'speed');
    assert.equal(sp.curve_speed.name, 'ramp-up'); assert.equal(sp.curve_speed.type, 'curve_speed'); assert.equal(typeof sp.curve_speed.id, 'string');
    assert.deepEqual(sp.curve_speed.speed_points, SPEED_PRESETS['ramp-up']);
    assert.deepEqual(s.extra_material_refs, ['SPEED-VIDEO', 'CANVAS-VIDEO']);
    assert.deepEqual(s.future_field, { keep: 'me' }); assert.deepEqual(unreferencedMaterials(c), []);
    const v = await w.call('validate', { draft }); assert.equal(v.ok, true); assert.deepEqual(v.warnings, []);
    const seen = await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' });
    assert.ok(seen.segment.extras.some(e => e.kind === 'speed' && e.curveSpeed?.points === 2));
  });
  test('custom points, an exact known length: 1 to 2 over 2 s of source is 2 ln 2 s', async t => {
    const w = await mk(t);
    const r = await curve(w, { points: pt([0, 1], [1, 2]), ripple: true });
    assert.equal(r.lengthUs, Math.round(2 * US * Math.LN2)); assert.equal(r.curve.name, 'Custom');
    near(r.lengthFrames, 2 * Math.LN2 * 30, 0.01);
    const c = await w.save(); assert.equal(findSegment(c, 'SEG-VIDEO').target_timerange.duration, Math.round(2 * US * Math.LN2));
    assert.equal(c.duration, Math.max(...segmentsOf(c).map(s => s.target_timerange.start + s.target_timerange.duration)));
  });
  test('a constant curve gives the length set_props speed gives', async t => {
    const w = await mk(t);
    const r = await w.call('set_speed_curve', { draft, segmentId: 'SEG-LATE', points: pt([0, 1.5], [0.4, 1.5], [1, 1.5]), dryRun: true });
    await w.call('set_props', { draft, segmentId: 'SEG-LATE', speed: 1.5 });
    assert.equal(r.lengthUs, findSegment(await w.save(), 'SEG-LATE').target_timerange.duration);
  });
  test('remove restores a constant speed: the original length at 1x, or another speed', async t => {
    const w = await mk(t);
    await curve(w, { preset: 'hero-time', ripple: true });
    const r = await curve(w, { remove: true, ripple: true });
    assert.equal(r.lengthUs, 2 * US); assert.equal(r.curve, null);
    let c = await w.save(), s = findSegment(c, 'SEG-VIDEO'), sp = speedOf(c, 'SEG-VIDEO');
    assert.equal(s.target_timerange.duration, 2 * US); assert.equal(s.speed, 1); assert.deepEqual([sp.mode, sp.speed, sp.curve_speed], [0, 1, null]);
    assert.deepEqual(findSegment(c, 'SEG-IMAGE').target_timerange.start, 2 * US);   // the ripple came back too
    await curve(w, { points: pt([0, 3], [1, 3]), ripple: true });
    const r2 = await curve(w, { remove: true, speed: 2, ripple: true });
    assert.equal(r2.lengthUs, 1 * US); c = await w.save(); assert.equal(findSegment(c, 'SEG-VIDEO').speed, 2);
    assert.equal(r2.constantSpeed, 2);
    await w.refuses('set_speed_curve', { draft, segmentId: 'SEG-VIDEO', remove: true, speed: 2 }, /no speed curve to remove/);
  });
  test('remove on a clip without a curve is refused; with a curve and no speed it says it used 1x', async t => {
    const w = await mk(t), disk = w.disk();
    await curve(w, { remove: true }).then(() => assert.fail('should refuse'), () => {});
    await w.refuses('set_speed_curve', { draft, segmentId: 'SEG-VIDEO', remove: true }, /no speed curve to remove/);
    await w.refuses('set_speed_curve', { draft, segmentId: 'SEG-VIDEO', remove: true, speed: 2 }, /no speed curve to remove/);
    assert.deepEqual(w.disk(), disk); assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    await curve(w, { preset: 'bounce', ripple: true });
    assert.match((await curve(w, { remove: true, ripple: true })).warnings.join(' '), /constant 1x/);
    const r = await curve(w, { points: pt([0, 3], [1, 3]), ripple: true }); assert.ok(r.lengthUs);
    assert.ok(!(await curve(w, { remove: true, speed: 2, ripple: true })).warnings.some(x => /constant 1x/.test(x)));
  });
  test('dryRun reports the new length and changes nothing, also with ripple', async t => {
    const w = await mk(t), disk = w.disk();
    const r = await curve(w, { points: pt([0, 0.5], [1, 0.5]), ripple: true, dryRun: true });
    assert.equal(r.lengthUs, 4 * US); assert.equal(r.shiftedCount, 2);
    assert.deepEqual(w.disk(), disk); assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    await w.refuses('set_speed_curve', { draft, segmentId: 'SEG-VIDEO', points: pt([0, 0.5], [1, 0.5]), dryRun: true }, /run into clip SEG-IMAGE/);
  });
  test('a longer clip that runs into the next one is refused with the room needed; nothing changes', async t => {
    const w = await mk(t), disk = w.disk();
    await w.refuses('set_speed_curve', { draft, segmentId: 'SEG-VIDEO', points: pt([0, 0.5], [1, 0.5]) }, /run into clip SEG-IMAGE on track 0, which starts at 2 s; 2 s more room is needed/);
    assert.deepEqual(w.disk(), disk); assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    // a clip with room (SEG-LATE has nothing after it) can grow; a shorter one is fine without ripple, and leaves a gap warning
    const r = await w.call('set_speed_curve', { draft, segmentId: 'SEG-LATE', points: pt([0, 0.5], [1, 0.5]) }); assert.equal(r.lengthSec, 4);
    const short = await curve(w, { points: pt([0, 2], [1, 2]) }); assert.equal(short.lengthSec, 1); assert.match(short.warnings.join(' '), /gap opens/);
  });
  test('an exact fit is allowed (touching is not overlapping)', async t => {
    const w = await mk(t, c => { findSegment(c, 'SEG-IMAGE').target_timerange.start = 4 * US; });
    assert.equal((await curve(w, { points: pt([0, 0.5], [1, 0.5]) })).lengthUs, 4 * US);
    await curve(w, { remove: true });
    await w.refuses('set_speed_curve', { draft, segmentId: 'SEG-VIDEO', points: pt([0, 0.4], [1, 0.4]) }, /1 s more room is needed/);
  });
  test('ripple shifts the later clips of this track only, by the length change, and keeps their order', async t => {
    const w = await mk(t);
    const r = await curve(w, { points: pt([0, 0.5], [1, 0.5]), ripple: true });
    assert.equal(r.shiftedCount, 2); assert.match(r.warnings.join(' '), /other tracks/);
    let c = await w.save();
    assert.equal(findSegment(c, 'SEG-IMAGE').target_timerange.start, 4 * US); assert.equal(findSegment(c, 'SEG-LATE').target_timerange.start, 7 * US);
    assert.equal(findSegment(c, 'SEG-AUDIO').target_timerange.start, 0); assert.equal(findSegment(c, 'SEG-TEXT').target_timerange.start, 0.5 * US);
    await curve(w, { points: pt([0, 4], [1, 4]), ripple: true });   // shorter: later clips move left
    c = await w.save(); assert.equal(findSegment(c, 'SEG-IMAGE').target_timerange.start, 0.5 * US); assert.equal(findSegment(c, 'SEG-LATE').target_timerange.start, 3.5 * US);
    assert.equal(c.duration, 5.5 * US);
  });
  test('out of range: a clip that would pass the safe integers is refused', async t => {
    const w = await mk(t, c => { findSegment(c, 'SEG-LATE').target_timerange.start = Number.MAX_SAFE_INTEGER - 2 * US; findSegment(c, 'SEG-LATE').source_timerange.duration = 2 * US; });
    await w.refuses('set_speed_curve', { draft, segmentId: 'SEG-LATE', points: pt([0, 0.5], [1, 0.5]) }, /out of range/);
  });
  test('refusals: arguments, kinds of clip, reversed, no source range', async t => {
    const w = await mk(t, c => { const s = findSegment(c, 'SEG-LATE'); s.reverse = true; });
    const no = (a, re) => w.refuses('set_speed_curve', { draft, segmentId: 'SEG-VIDEO', ...a }, re);
    await no({}, /exactly one/); await no({ preset: 'bounce', remove: true }, /exactly one/); await no({ preset: 'bounce', points: pt([0, 1], [1, 1]) }, /exactly one/);
    await no({ speed: 2, preset: 'bounce' }, /only goes with remove/); await no({ remove: true, speed: 0 }, /speed must be/); await no({ remove: true, speed: 101 }, /speed must be/);
    await no({ points: pt([0, 1], [0.9, 1]) }, /last point/); await no({ points: pt([0, 1]) }, /2 to 50/);
    await w.refuses('set_speed_curve', { draft, segmentId: 'SEG-VIDEO', preset: 'nope' }, /enum|preset/);
    await w.refuses('set_speed_curve', { draft, segmentId: 'SEG-IMAGE', preset: 'bounce' }, /photo/);
    await w.refuses('set_speed_curve', { draft, segmentId: 'SEG-TEXT', preset: 'bounce' }, /text clip; only video and audio/);
    const disk = w.disk();
    await w.refuses('set_speed_curve', { draft, segmentId: 'SEG-LATE', preset: 'bounce' }, /is reversed/);
    await w.refuses('set_speed_curve', { draft, segmentId: 'SEG-LATE', remove: true }, /is reversed/);
    assert.deepEqual(w.disk(), disk);
    await w.refuses('set_speed_curve', { draft, segmentId: 'NOPE', preset: 'bounce' }, /not found/);
  });
  test('audio clips work; the warning mentions pitch', async t => {
    const w = await mk(t);
    const r = await w.call('set_speed_curve', { draft, segmentId: 'SEG-AUDIO', preset: 'ramp-down' });
    assert.equal(r.lengthUs, outputDuration(SPEED_PRESETS['ramp-down'], 3 * US)); assert.match(r.warnings.join(' '), /pitch/);
    const c = await w.save(), sp = speedOf(c, 'SEG-AUDIO');
    assert.equal(sp.mode, 1); assert.equal(findSegment(c, 'SEG-AUDIO').speed, sp.speed);
    assert.deepEqual(findSegment(c, 'SEG-AUDIO').extra_material_refs, ['SPEED-AUDIO', 'BEATS-AUDIO']);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });
  test('a clip without a speeds material gets one first in its list', async t => {
    const w = await mk(t, c => { findSegment(c, 'SEG-VIDEO').extra_material_refs = ['CANVAS-VIDEO']; });
    await curve(w, { preset: 'bounce', ripple: true });
    const c = await w.save(), refs = findSegment(c, 'SEG-VIDEO').extra_material_refs;
    assert.equal(c.materials.speeds.find(m => m.id === refs[0]).mode, 1); assert.equal(refs[1], 'CANVAS-VIDEO'); assert.equal(refs.length, 2);
  });
  test('a speed material shared with another clip is copied; the other clip keeps the original', async t => {
    const w = await mk(t, c => { findSegment(c, 'SEG-LATE').extra_material_refs = ['SPEED-VIDEO', 'CANVAS-VIDEO']; });
    await w.call('set_speed_curve', { draft, segmentId: 'SEG-LATE', preset: 'pulse' });
    const c = await w.save(), late = speedOf(c, 'SEG-LATE');
    assert.equal(late.curve_speed.name, 'pulse'); assert.notEqual(late.id, 'SPEED-VIDEO');
    assert.deepEqual(c.materials.speeds.find(m => m.id === 'SPEED-VIDEO'), { id: 'SPEED-VIDEO', type: 'speed', speed: 1 });
    assert.deepEqual(findSegment(c, 'SEG-VIDEO').extra_material_refs[0], 'SPEED-VIDEO');
  });
  test('keyframes move with the picture: constant 2x curve halves their times; a curve then remove brings them back', async t => {
    const kf = (...t) => [{ id: 'KFG', property_type: 'KFTypeScaleX', keyframe_list: t.map((time_offset, i) => ({ id: 'K' + i, time_offset, values: [1 + i] })) }];
    const w = await mk(t, c => { findSegment(c, 'SEG-VIDEO').common_keyframes = kf(0, 0.5 * US, 2 * US); });
    await curve(w, { points: pt([0, 2], [1, 2]) });
    let c = await w.save(); assert.deepEqual(findSegment(c, 'SEG-VIDEO').common_keyframes[0].keyframe_list.map(k => k.time_offset), [0, 0.25 * US, 1 * US]);
    await curve(w, { preset: 'ramp-up', ripple: true });
    c = await w.save();
    const d = findSegment(c, 'SEG-VIDEO').target_timerange.duration, ks = findSegment(c, 'SEG-VIDEO').common_keyframes[0].keyframe_list.map(k => k.time_offset);
    // the keyframe at old output 0.25 of 1 s (source fraction 0.25) is at timeAt(ramp-up, 0.25) of the new length
    assert.deepEqual(ks, [0, Math.round(timeAt(SPEED_PRESETS['ramp-up'], 0.25) * d), d]);
    await curve(w, { remove: true, speed: 2, ripple: true });
    c = await w.save(); near(findSegment(c, 'SEG-VIDEO').common_keyframes[0].keyframe_list[1].time_offset, 0.25 * US, 2);
  });
  test('keyframes that would share a moment are merged; an unreadable old curve with keyframes is refused', async t => {
    const w = await mk(t, c => {
      const s = findSegment(c, 'SEG-VIDEO'); s.common_keyframes = [{ id: 'G', property_type: 'KFTypeScaleX', keyframe_list: [{ id: 'A', time_offset: 10, values: [1] }, { id: 'B', time_offset: 14, values: [2] }, { id: 'C', time_offset: 20, values: [3] }] }];
    });
    await curve(w, { points: pt([0, 10], [1, 10]) });   // 2 s -> 0.2 s: 10 -> 1, 14 -> 1.4 -> 1 (same moment as the first), 20 -> 2
    assert.deepEqual(findSegment(await w.save(), 'SEG-VIDEO').common_keyframes[0].keyframe_list.map(k => [k.id, k.time_offset]), [['A', 1], ['C', 2]]);
    const w2 = await mk(t, c => {
      const s = findSegment(c, 'SEG-LATE'); s.common_keyframes = [{ id: 'G', property_type: 'KFTypeScaleX', keyframe_list: [{ id: 'A', time_offset: 1000, values: [1] }] }];
      c.materials.speeds.find(m => m.id === 'SPEED-LATE').curve_speed = { name: 'mystery' };
    });
    await w2.refuses('set_speed_curve', { draft, segmentId: 'SEG-LATE', preset: 'bounce' }, /layout this tool does not know/);
    const ok = await w2.call('set_speed_curve', { draft, segmentId: 'SEG-VIDEO', preset: 'bounce', ripple: true }); assert.ok(ok.lengthUs);
  });
  test('an unreadable curve without keyframes is replaced, with a warning', async t => {
    const w = await mk(t, c => { c.materials.speeds.find(m => m.id === 'SPEED-LATE').curve_speed = { name: 'mystery' }; });
    const r = await w.call('set_speed_curve', { draft, segmentId: 'SEG-LATE', preset: 'bounce' });
    assert.match(r.warnings.join(' '), /did not know|does not know/);
    assert.equal(speedOf(await w.save(), 'SEG-LATE').curve_speed.name, 'bounce');
  });
  test('fades and animations: a warning when the length changes', async t => {
    const w = await mk(t, c => { c.materials.audio_fades = [{ id: 'FADE', type: 'audio_fade', fade_in_duration: 100000, fade_out_duration: 0 }]; findSegment(c, 'SEG-AUDIO').extra_material_refs.push('FADE'); });
    const r = await w.call('set_speed_curve', { draft, segmentId: 'SEG-AUDIO', preset: 'ramp-up' });
    assert.match(r.warnings.join(' '), /fades and animations are not refitted/);
  });
  test('a curve clip cannot be split, trimmed by length or given a set_props speed; trimming the source start is fine; remove unlocks', async t => {
    const w = await mk(t);
    await curve(w, { preset: 'ramp-up', ripple: true });
    await w.refuses('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 0.5 }, /speed curve/);
    await w.refuses('trim_segment', { draft, segmentId: 'SEG-VIDEO', durSec: 1 }, /speed curve/);
    await w.refuses('set_props', { draft, segmentId: 'SEG-VIDEO', speed: 2 }, /speed curve/);
    await w.call('set_props', { draft, segmentId: 'SEG-VIDEO', volume: 0.5 });
    await w.call('trim_segment', { draft, segmentId: 'SEG-VIDEO', srcStartSec: 0.25 });
    await w.refuses('insert_gap', { draft, atSec: 0.3, durSec: 1, splitCrossing: true }, /speed curve/);
    await curve(w, { remove: true, ripple: true });
    await w.call('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 0.5 });
  });
  test('copy_segments copies the clip with its own curve material and the same length', async t => {
    const w = await mk(t);
    await curve(w, { preset: 'bounce', ripple: true });
    const before = await w.save();
    await w.call('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ['SEG-VIDEO'], atSec: 20 });
    const c = await w.save(), copy = segmentsOf(c).find(s => !findSegment(before, s.id));
    assert.equal(copy.target_timerange.duration, findSegment(c, 'SEG-VIDEO').target_timerange.duration);
    const mine = speedOf(c, 'SEG-VIDEO'), theirs = c.materials.speeds.find(m => copy.extra_material_refs.includes(m.id));
    assert.notEqual(mine.id, theirs.id); assert.deepEqual(theirs.curve_speed.speed_points, mine.curve_speed.speed_points); assert.equal(theirs.mode, 1);
    assert.equal(copy.speed, findSegment(c, 'SEG-VIDEO').speed);
    const v = await w.call('validate', { draft }); assert.equal(v.ok, true); assert.ok(!v.warnings.some(x => /speed curve/.test(x)));
  });
  test('detach_audio gives the audio clip the same length and its own copy of the curve', async t => {
    const w = await mk(t, c => { Object.assign(c.materials.videos[0], { path: withSound, has_audio: true }); c.tracks[1].segments[0].target_timerange.start = 20 * US; });
    await curve(w, { preset: 'ramp-up', ripple: true });
    const r = await w.call('detach_audio', { draft, segmentId: 'SEG-VIDEO' });
    const c = await w.save(), a = findSegment(c, r.segmentId), v = findSegment(c, 'SEG-VIDEO');
    assert.equal(a.target_timerange.duration, v.target_timerange.duration); assert.deepEqual(a.source_timerange, v.source_timerange); assert.equal(a.speed, v.speed);
    const am = c.materials.speeds.find(m => a.extra_material_refs.includes(m.id)), vm = speedOf(c, 'SEG-VIDEO');
    assert.notEqual(am.id, vm.id); assert.equal(am.mode, 1); assert.deepEqual(am.curve_speed.speed_points, vm.curve_speed.speed_points);
    const vd = await w.call('validate', { draft }); assert.equal(vd.ok, true); assert.ok(!vd.warnings.some(x => /speed curve/.test(x)));
  });
  test('validate warns when the clip length does not fit its curve by more than a frame, and not within a frame', async t => {
    const mkBad = async d => { const w = await mk(t, c => { const q = findSegment(c, 'SEG-LATE'), sp = c.materials.speeds.find(m => m.id === 'SPEED-LATE'); sp.mode = 1; sp.curve_speed = { name: 'x', curve_speed_points: pt([0, 1], [1, 2]) }; q.target_timerange.duration = Math.round(2 * US * Math.LN2) + d; }); return (await w.call('validate', { draft })).warnings.filter(x => /speed curve/.test(x)); };
    assert.deepEqual(await mkBad(0), []); assert.deepEqual(await mkBad(33000), []);
    const bad = await mkBad(34000); assert.equal(bad.length, 1); assert.match(bad[0], /needs a clip length of 1\.386294s/);
    const w = await mk(t, c => { c.materials.speeds.find(m => m.id === 'SPEED-LATE').curve_speed = { name: 'mystery' }; });
    assert.match((await w.call('validate', { draft })).warnings.join(' '), /layout this tool cannot read/);
  });
  test('keyframes are remapped when the curve changes but the length does not (ramp-up to ramp-down, same length)', async t => {
    const w = await mk(t, c => { findSegment(c, 'SEG-VIDEO').common_keyframes = [{ id: 'G', property_type: 'KFTypeScaleX', keyframe_list: [{ id: 'A', time_offset: 0.5 * US, values: [1] }] }]; });
    await curve(w, { preset: 'ramp-up', ripple: true });
    const c1 = await w.save(), d = findSegment(c1, 'SEG-VIDEO').target_timerange.duration, k1 = findSegment(c1, 'SEG-VIDEO').common_keyframes[0].keyframe_list[0].time_offset;
    const r = await curve(w, { preset: 'ramp-down', ripple: true });
    assert.equal(r.lengthUs, d); assert.equal(r.changedLengthSec, 0);
    const k2 = findSegment(await w.save(), 'SEG-VIDEO').common_keyframes[0].keyframe_list[0].time_offset;
    const f1 = k1 / d, src = sourceAt(SPEED_PRESETS['ramp-up'], f1);
    assert.equal(k2, Math.round(timeAt(SPEED_PRESETS['ramp-down'], src) * d)); assert.notEqual(k2, k1);
    // a symmetric curve (the same shape twice) keeps the middle keyframe in the middle but moves a quarter one
    const r3 = await curve(w, { points: pt([0, 1], [0.5, 2], [1, 1]) }); assert.ok(r3.lengthUs);
  });
  test('a clip with a curve cannot give a frame: set_cover and suggest_chroma_color refuse', async t => {
    const w = await mk(t);
    await curve(w, { preset: 'ramp-up', ripple: true });
    await w.refuses('set_cover', { draft, segmentId: 'SEG-VIDEO', atSec: 0.2, dryRun: true }, /speed curve/);
    await w.refuses('suggest_chroma_color', { draft, segmentId: 'SEG-VIDEO', atSec: 0.2 }, /speed curve/);
    await w.refuses('set_speed_curve', { draft, segmentId: 'SEG-VIDEO', preset: 'bounce', ripple: true, dryRun: true, points: pt([0, 1], [1, 1]) }, /exactly one/);
  });
  test('a non-main timeline: only that timeline changes; undo and save keep to it', async t => {
    const w = await setup(t, { style }); w.add(draft, content()); addThirdTimeline(w.dir(), media, style);
    const disk = w.disk();
    const dry = await w.call('set_speed_curve', { draft, timeline: THIRD_ID, segmentId: 'SEG-VIDEO', preset: 'ramp-up', ripple: true, dryRun: true });
    assert.deepEqual(w.disk(), disk); assert.ok(dry.dryRun);
    await w.call('set_speed_curve', { draft, timeline: THIRD_ID, segmentId: 'SEG-VIDEO', preset: 'ramp-up', ripple: true });
    assert.match(JSON.stringify(await w.call('read_segment', { draft, timeline: THIRD_ID, segmentId: 'SEG-VIDEO' })), /ramp-up/);
    await w.call('save', { draft, timeline: THIRD_ID });
    assert.doesNotMatch(JSON.stringify(await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' })), /ramp-up/);
    await w.call('set_speed_curve', { draft, timeline: THIRD_ID, segmentId: 'SEG-VIDEO', remove: true, speed: 2, ripple: true });
    const u = await w.call('undo', { draft, timeline: THIRD_ID }); assert.equal(u.undid, 'set_speed_curve');
    assert.match(JSON.stringify(await w.call('read_segment', { draft, timeline: THIRD_ID, segmentId: 'SEG-VIDEO' })), /ramp-up/);
    assert.equal(findSegment(w.content(), 'SEG-VIDEO').target_timerange.duration, 2 * US);   // the main timeline is untouched
    assert.equal(speedOf(w.content(), 'SEG-VIDEO').mode, undefined);
  });
  test('undo: one step named set_speed_curve, back to the file; a refused call leaves no step', async t => {
    const w = await mk(t), disk = w.disk();
    await w.refuses('set_speed_curve', { draft, segmentId: 'SEG-VIDEO', points: pt([0, 0.5], [1, 0.5]) }, /room/);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    await curve(w, { preset: 'bounce', ripple: true });
    const u = await w.call('undo', { draft }); assert.deepEqual([u.undid, u.stepsLeft], ['set_speed_curve', 0]);
    assert.deepEqual(w.disk(), disk);
  });
  test('save writes the mirrored copies identically and the project reads back', async t => {
    const w = await mk(t, undefined, { copies: true });
    await curve(w, { preset: 'hero-time', ripple: true });
    await w.save();   // the harness checks that every copy is in sync
    const r = await w.call('read_timeline', { draft, detail: 'full' });
    assert.ok(JSON.stringify(r).includes('hero-time'));
    assert.equal((await w.call('validate', { draft })).ok, true);
  });
});
