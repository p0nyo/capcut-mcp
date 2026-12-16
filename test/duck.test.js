// capcut_duck_music (CC-102).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup, media, findSegment } from './helpers/harness.js';
import { US, OTHER_ID, sampleContent } from './helpers/fixtures.js';
import { findSpeech, mergeRanges, duckPoints, speechInFile } from '../src/duck.js';

const draft = 'Sample';
const dir = path.dirname(media.audio);
const gen = (name, ...args) => { const f = path.join(dir, name); execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, f]); return f; };
// bursts of a warbling tone where `spans` say, over very faint noise
const bursts = (name, len, spans) => gen(name, '-f', 'lavfi', '-i',
  `aevalsrc=exprs='(${spans.map(([a, b]) => `between(t\\,${a}\\,${b})`).join('+') || '0'})*0.3*sin(2*PI*220*t)+0.0005*(random(0)*2-1)':s=16000:d=${len}`);
// speech at 2-3, 3.4-4 (a short pause), 4.6-5.4 (across the two music clips) and 9-10 s
const voice = bursts('voice.wav', 12, [[2, 3], [3.4, 4], [4.6, 5.4], [9, 10]]);
const music = gen('music.wav', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=16000:duration=12');
const hum = gen('hum.wav', '-f', 'lavfi', '-i', 'sine=frequency=120:sample_rate=16000:duration=4');
const talk = bursts('talk.wav', 4, [[1, 2]]);
const talkVideo = gen('talk.mp4', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=30:duration=4', '-i', talk, '-c:v', 'mpeg4', '-c:a', 'aac', '-shortest');

const clip = (id, mat, start, len, over = {}) => ({ id, material_id: mat, extra_material_refs: [], speed: 1, volume: 1, visible: true, common_keyframes: [], target_timerange: { start: start * US, duration: len * US }, source_timerange: { start: 0, duration: len * US }, ...over });
const audioMat = (id, file, len) => ({ id, type: 'extract_music', path: file, duration: len * US });
const audioTrack = (id, segments) => ({ id, type: 'audio', attribute: 0, flag: 0, name: '', is_default_name: true, segments });
// tracks: 0 video (silent here) · 1 music (M1 0-5 s at volume 0.5, M2 5-12 s) · 2 text · 3 voice (V 0-12 s)
function content() {
  const c = sampleContent(media);
  c.materials.videos[0].has_audio = false;
  c.materials.audios = [audioMat('MAT-AUDIO', music, 12), audioMat('MAT-V', voice, 12)];
  c.tracks[1].segments = [clip('M1', 'MAT-AUDIO', 0, 5, { volume: 0.5 }), clip('M2', 'MAT-AUDIO', 5, 7, { source_timerange: { start: 5 * US, duration: 7 * US } })];
  c.tracks.push(audioTrack('TRACK-VOICE', [clip('V', 'MAT-V', 0, 12)]));
  c.duration = 12 * US;
  return c;
}
async function world(t, change, opts) {
  const w = await setup(t, opts);
  const c = content();
  change?.(c);
  w.add('Sample', c, {});
  return w;
}
const args = { draft, musicTrack: 1, voiceTracks: [3], amountDb: -20, fadeSec: 0.5 };
const volGroups = (c, id) => findSegment(c, id).common_keyframes.filter(g => g.property_type === 'KFTypeVolume');
const points = (c, id) => volGroups(c, id).flatMap(g => g.keyframe_list);

// the level CapCut would play at time t (s): keyframes override the volume, linear between points, flat outside
function levelAt(c, ids, t) {
  for (const id of ids) {
    const s = findSegment(c, id), { start, duration } = s.target_timerange, us = t * US - start;
    if (us < 0 || us >= duration) continue;
    const p = points(c, id);
    if (!p.length) return s.volume;
    if (us <= p[0].time_offset) return p[0].values[0];
    const i = p.findIndex(q => q.time_offset >= us);
    if (i < 0) return p.at(-1).values[0];
    const a = p[i - 1], b = p[i];
    return a.values[0] + (b.values[0] - a.values[0]) * (us - a.time_offset) / (b.time_offset - a.time_offset);
  }
  return null;
}
// the whole envelope as a fraction of each clip's own volume, every 10 ms
const gainAt = (c, t) => levelAt(c, ['M1', 'M2'], t) / (t < 5 ? 0.5 : 1);
function assertSmooth(c, maxStep) {
  for (let i = 1; i < 1200; i++) assert.ok(Math.abs(gainAt(c, i / 100) - gainAt(c, (i - 1) / 100)) <= maxStep, `jump at ${i / 100} s: ${gainAt(c, (i - 1) / 100)} -> ${gainAt(c, i / 100)}`);
}
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} is not within ${tol} of ${b}`);
const rangesNear = (got, want, tol = 0.06) => { assert.equal(got.length, want.length, JSON.stringify(got)); got.forEach((r, i) => r.forEach((v, k) => near(v, want[i][k], tol, `range ${i}`))); };

describe('finding speech', () => {
  const tone = (len, spans, amp = 8000, noise = 0) => Int16Array.from({ length: len * 16000 }, (_, i) => {
    const t = i / 16000;
    return (spans.some(([a, b]) => t >= a && t < b) ? amp * Math.sin(2 * Math.PI * 220 * t) : 0) + noise * Math.sin(i * 12.9898) * Math.cos(i * 4.1414);
  });
  const secs = r => r.ranges.map(x => x.map(v => v / US));
  test('bursts are found, short gaps joined, clicks dropped', () => {
    rangesNear(secs(findSpeech(tone(8, [[1, 2], [2.1, 3], [5, 5.04], [6, 7]], 8000, 20))), [[1, 3], [6, 7]]);
  });
  test('a little speech in a long quiet clip is found', () => rangesNear(secs(findSpeech(tone(60, [[30, 31]]))), [[30, 31]]));
  test('silence and steady sound are not speech, and a threshold overrides that', () => {
    assert.equal(findSpeech(new Int16Array(16000)).reason, 'silent');
    assert.equal(findSpeech(tone(3, [[0, 3]])).reason, 'steady');
    rangesNear(secs(findSpeech(tone(3, [[0, 3]]), -40)), [[0, 3]]);
  });
  test('speech over background noise is separated from it', () => rangesNear(secs(findSpeech(tone(4, [[1, 2]], 12000, 800))), [[1, 2]]));
  test('a clip too long to hold in memory is refused with a reason', () => assert.throws(() => speechInFile(voice, 0, 7201 * US), /7201 s of its file.*at most 7200 s/));
  test('ramps reach the low level as speech starts and leave it as it ends', () => {
    assert.deepEqual(duckPoints([[3, 4]], 0, 10, 1, 0.1), [[0, 1], [2, 1], [3, 0.1], [4, 0.1], [5, 1], [10, 1]]);
    assert.deepEqual(duckPoints([[3, 4]], 6, 10, 1, 0.1), []);
    assert.deepEqual(duckPoints([[0, 4]], 2, 6, 2, 0.5), [[0, 0.5], [2, 0.5], [4, 1]]);
    assert.deepEqual(mergeRanges([[5, 6], [0, 1], [2, 3]], 1), [[0, 3], [5, 6]]);
  });
});

for (const style of ['mac', 'windows']) describe(`${style} project`, () => {
  test('music drops under speech and returns smoothly, across two clips, at each clip\'s own volume', async t => {
    const w = await world(t, null, { style });
    const r = await w.call('duck_music', args);
    rangesNear(r.speechSec, [[2, 5.4], [9, 10]]);
    assert.deepEqual([r.changed, r.voiceClips], [2, 1]);
    assert.ok(r.warnings.some(x => /UNVERIFIED/.test(x)));
    const c = await w.save();
    for (const [at, gain] of [[0, 1], [1.4, 1], [2.05, 0.1], [3.2, 0.1], [4.3, 0.1], [4.99, 0.1], [5.01, 0.1], [5.35, 0.1], [7, 1], [8.4, 1], [9.5, 0.1], [10.7, 1], [11.9, 1]]) near(gainAt(c, at), gain, 1e-6, `gain at ${at} s`);
    near(gainAt(c, 1.75), 0.55, 0.06, 'half way down');
    near(gainAt(c, 5.65), 0.55, 0.06, 'half way back');
    assertSmooth(c, 0.9 / 0.5 / 100 + 1e-6);   // no 10 ms step is larger than the ramp's slope
    // values are the clip's volume times the gain; volume, and everything else, is as before
    near(Math.min(...points(c, 'M1').map(p => p.values[0])), 0.05, 1e-6, 'M1 low');
    const was = content();
    for (const id of ['M1', 'M2', 'V']) { const s = findSegment(c, id); assert.deepEqual({ ...s, common_keyframes: [] }, findSegment(was, id)); }
    assert.deepEqual(c.materials, was.materials);
    assert.deepEqual(points(c, 'V'), []);
  });

  test('the gain rendered onto the music file drops and returns', async t => {
    const w = await world(t, null, { style });
    await w.call('duck_music', args);
    const c = await w.save();
    const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', music, '-f', 's16le', '-ac', '1', '-ar', '16000', '-'], { maxBuffer: 1 << 24 });
    const out = Buffer.alloc(raw.length);
    for (let i = 0; i < raw.length / 2; i++) out.writeInt16LE(Math.round(raw.readInt16LE(i * 2) * levelAt(c, ['M1', 'M2'], i / 16000)), i * 2);
    const rms = at => { let sum = 0; for (let i = at * 16000; i < at * 16000 + 1600; i++) sum += out.readInt16LE(i * 2) ** 2; return 10 * Math.log10(sum / 1600); };
    near(rms(2.5) - rms(0.5), -20, 0.3, 'under speech in the first clip');
    near(rms(9.5) - rms(7), -20, 0.3, 'under speech in the second clip');
    near(rms(11) - rms(7), 0, 0.3, 'back afterwards');
  });

  test('running again does not stack, and new settings replace the earlier ducking', async t => {
    const w = await world(t, null, { style });
    await w.call('duck_music', args);
    const first = await w.save();
    const again = await w.call('duck_music', args);
    assert.equal(again.changed, 0);
    assert.deepEqual(await w.save(), first);
    const other = await w.call('duck_music', { ...args, amountDb: -6, fadeSec: 0.2 });
    assert.ok(other.clips.every(k => k.changed && k.replacedPoints > 0));
    const c = await w.save();
    assert.equal(volGroups(c, 'M1').length, 1);
    near(gainAt(c, 2.5), 10 ** (-6 / 20), 1e-5, 'the new amount, from the clip\'s volume, not from the earlier duck');
    near(gainAt(c, 1.75), 1, 1e-6, 'the shorter fade');
    const reread = await w.call('duck_music', args);
    assert.equal(reread.changed, 2);
    const back = await w.save();
    assert.deepEqual(points(back, 'M1').map(p => [p.time_offset, p.values[0]]), points(first, 'M1').map(p => [p.time_offset, p.values[0]]));
  });

  test('when the voice is gone, the earlier ducking is taken away', async t => {
    const w = await world(t, null, { style });
    await w.call('duck_music', args);
    await w.call('set_volume', { draft, segmentIds: ['V'], mute: true });
    const r = await w.call('duck_music', args);
    assert.deepEqual([r.speechCount, r.changed, r.voiceClips], [0, 2, 0]);
    const c = await w.save();
    assert.deepEqual([...points(c, 'M1'), ...points(c, 'M2')], []);
  });

  test('keyframes of the user, or changed since, are never overwritten', async t => {
    const mine = { id: 'G', material_id: '', property_type: 'KFTypeVolume', keyframe_list: [{ id: 'P1', curveType: 'Line', time_offset: 0, values: [0.3] }] };
    const w = await world(t, c => { c.tracks[1].segments[1].common_keyframes = [mine]; }, { style });
    const before = w.disk();
    await w.refuses('duck_music', args, /M2 has volume keyframes that capcut_duck_music did not make/);
    assert.deepEqual(w.disk(), before);

    for (const edit of [c => { points(c, 'M1')[2].values[0] = 0.2; }, c => { points(c, 'M1')[2].time_offset += 1000; }, c => { volGroups(c, 'M1')[0].keyframe_list.push({ id: 'NEW', time_offset: 4.9 * US, values: [1] }); }]) {
      const w2 = await world(t, null, { style });
      await w2.call('duck_music', args);
      const c = await w2.save();
      edit(c);
      w2.add('Sample', c, {});
      await w2.call('discard', { draft });
      const disk = w2.disk();
      await w2.refuses('duck_music', args, /M1: its ducking keyframes were changed/);
      assert.deepEqual(w2.disk(), disk);
      await w2.call('clear_keyframes', { draft, segmentId: 'M1', property: 'volume' });
      assert.equal((await w2.call('duck_music', args)).clips[0].changed, true);
    }
  });

  test('deleting a point or changing a curve or handle counts as the user\'s edit', async t => {
    for (const change of [
      list => list.splice(2, 1), list => list.pop(), list => { list[1].curveType = 'Bezier'; },
      list => { list[1].right_control = { x: 100000, y: 0 }; }, list => { list[1].left_control = { x: -100000, y: 0.01 }; }, list => { list[1].graphID = 'G1'; },
    ]) {
      const w = await world(t, null, { style });
      await w.call('duck_music', args);
      const c = await w.save();
      change(volGroups(c, 'M1')[0].keyframe_list);
      w.add('Sample', c, {});
      await w.call('discard', { draft });
      const disk = w.disk();
      await w.refuses('duck_music', args, /M1: its ducking keyframes were changed/);
      assert.deepEqual(w.disk(), disk);
    }
  });

  // what a CapCut save does to a keyframed clip: its static volume becomes the level at the playhead
  const capcutSave = async (w, volumes) => {
    const c = await w.save();
    for (const [id, v] of Object.entries(volumes)) findSegment(c, id).volume = v;
    w.add('Sample', c, {});
    await w.call('discard', { draft });
    return c;
  };

  test('the volume CapCut rewrites to the level at the playhead does not stack', async t => {
    const w = await world(t, null, { style });
    await w.call('duck_music', args);
    await capcutSave(w, { M1: 0.05, M2: 0.55 });   // fully ducked, and half way up a ramp
    const same = await w.call('duck_music', args);
    assert.deepEqual([same.changed, same.clips.map(k => k.volume)], [0, [0.5, 1]]);
    assert.ok(same.warnings.some(x => /M1: its volume read 0.05.*recorded 0.5/.test(x)));
    await w.call('duck_music', { ...args, amountDb: -6 });
    const c = await w.save();
    assert.deepEqual(['M1', 'M2'].map(id => findSegment(c, id).volume), [0.5, 1]);
    near(levelAt(c, ['M1'], 2.5), 0.5 * 10 ** (-6 / 20), 1e-5, 'from the recorded volume');
    near(levelAt(c, ['M1'], 0.5), 0.5, 1e-6, 'level outside speech');
  });

  test('a volume outside the ducked range is taken as the new level; muting removes the ducking', async t => {
    const w = await world(t, null, { style });
    await w.call('duck_music', args);
    await capcutSave(w, { M1: 0.8, M2: 0 });
    const r = await w.call('duck_music', args);
    assert.deepEqual(r.clips.map(k => [k.volume, k.points > 0]), [[0.8, true], [0, false]]);
    assert.ok(r.warnings.some(x => /changed from 0.5 to 0.8/.test(x)));
    const c = await w.save();
    near(levelAt(c, ['M1'], 2.5), 0.08, 1e-6, 'new level, ducked');
    assert.equal(findSegment(c, 'M2').volume, 0);
  });

  test('taking the ducking away, by either route, leaves the clip at its own volume', async t => {
    const w = await world(t, null, { style });
    await w.call('duck_music', args);
    await capcutSave(w, { M1: 0.05, M2: 0.1 });
    assert.equal((await w.call('clear_keyframes', { draft, segmentId: 'M1', property: 'volume' })).restoredVolume, 0.5);
    await w.call('set_volume', { draft, segmentIds: ['V'], mute: true });
    await w.call('duck_music', args);
    const c = await w.save();
    assert.deepEqual(['M1', 'M2'].map(id => [findSegment(c, id).volume, points(c, id).length]), [[0.5, 0], [1, 0]]);
  });

  test('copied clips keep the ducking replaceable', async t => {
    const w = await world(t, null, { style });
    await w.call('duck_music', args);
    await w.call('copy_segments', { fromDraft: draft, segmentIds: ['M2'], toDraft: draft, atSec: 12, toTrackIndex: 1 });
    const ids = (await w.save()).tracks[1].segments.flatMap(s => s.common_keyframes.flatMap(g => g.keyframe_list.map(p => p.id)));
    assert.equal(new Set(ids).size, ids.length, 'the copy has its own keyframe ids');
    const r = await w.call('duck_music', { ...args, amountDb: -6 });
    assert.equal(r.clips.length, 3);
  });

  test('a speed curve on the music keeps the ducking replaceable', async t => {
    const w = await world(t, null, { style });
    await w.call('duck_music', args);
    await w.call('set_speed_curve', { draft, segmentId: 'M2', preset: 'ramp-up' });
    assert.equal((await w.call('duck_music', { ...args, amountDb: -6 })).clips.length, 2);
  });

  test('a sound copied onto a ducked clip and cut short keeps the ducking replaceable', async t => {
    const w = await world(t, null, { style });
    const source = content();
    Object.assign(source.materials.audios[0], { type: 'music', duration: 3 * US });
    source.tracks[1].segments = [clip('SHORT', 'MAT-AUDIO', 0, 3)];
    w.add('Source', source, {});
    await w.call('duck_music', args);
    const copied = await w.call('copy_asset', { fromDraft: 'Source', fromSegment: 'SHORT', asset: 'MAT-AUDIO', toDraft: draft, toSegment: 'M2' });
    assert.equal(copied.trimmedToSec, 3);
    assert.equal((await w.call('duck_music', { ...args, amountDb: -6 })).clips.length, 2);
  });

  test('a ramp never starts before the last one ended, whatever mergeGapSec says; trimmed music is flagged', async t => {
    const w = await world(t, null, { style });
    const r = await w.call('duck_music', { ...args, mergeGapSec: 0, fadeSec: 0.5, dryRun: true });
    rangesNear(r.speechSec, [[2, 5.4], [9, 10]]);
    assert.ok(r.warnings.some(x => /music clip is trimmed/.test(x)));
  });

  test('a change that alters nothing leaves the keyframes and makes no undo step', async t => {
    const w = await world(t, null, { style });
    await w.call('duck_music', args);
    await w.save();
    await w.call('set_props', { draft, segmentId: 'M1', speed: 1 });
    assert.equal((await w.call('undo', { draft })).undone, false);
  });

  test('a volume above the limit is refused', async t => {
    const w = await world(t, c => { c.tracks[1].segments[1].volume = 17; }, { style });
    const disk = w.disk();
    await w.refuses('duck_music', args, /M2 has volume 17, above CapCut's limit of 10/);
    assert.deepEqual(w.disk(), disk);
  });

  test('ducking that was split, trimmed or sped up can still be replaced', async t => {
    const w = await world(t, null, { style });
    await w.call('duck_music', args);
    await w.call('split_segment', { draft, segmentId: 'M2', atSec: 9.5 });
    await w.call('trim_segment', { draft, segmentId: 'M1', durSec: 2.2 });
    await w.call('set_props', { draft, segmentId: 'M1', speed: 0.5 });
    const r = await w.call('duck_music', args);
    assert.equal(r.clips.length, 3);
    assert.ok(r.warnings.some(x => /not at speed 1/.test(x)));
    const c = await w.save();
    for (const s of c.tracks[1].segments) assert.ok(volGroups(c, s.id).length <= 1);
    near(levelAt(c, c.tracks[1].segments.map(s => s.id), 9.7), 0.1, 1e-6, 'after the split');
    near(levelAt(c, ['M1'], 3), 0.05, 1e-6, 'slowed clip, in timeline time');
  });

  test('voice speed and trim are mapped to the timeline; video clips count', async t => {
    const w = await world(t, c => {
      // trimmed to 8.5 s onwards and played at half speed from 1 s: the 9-10 s burst lands at 2-4 s
      c.tracks[3].segments = [clip('V', 'MAT-V', 1, 4, { speed: 0.5, source_timerange: { start: 8.5 * US, duration: 2 * US } })];
      Object.assign(c.materials.videos[0], { path: talkVideo, has_audio: true });
      Object.assign(c.tracks[0].segments[0], { target_timerange: { start: 7 * US, duration: 3 * US }, source_timerange: { start: 0, duration: 3 * US } });
      c.tracks[0].segments.splice(1);
    }, { style });
    const r = await w.call('duck_music', { ...args, voiceTracks: [0, 3] });
    rangesNear(r.speechSec, [[2, 4], [8, 9]], 0.1);
  });

  test('what is not heard, or is not speech, lowers nothing', async t => {
    for (const [change, warning] of [
      [c => { c.tracks[3].attribute = 1; }],
      [c => { c.tracks[3].segments[0].volume = 0; }],
      [c => { c.materials.audios[1].type = 'music'; }, /library and was not counted/],
      [c => { c.materials.audios[1].path = hum; c.tracks[3].segments = [clip('V', 'MAT-V', 0, 4)]; }, /only steady sound/],
    ]) {
      const w = await world(t, change, { style });
      const r = await w.call('duck_music', args);
      assert.deepEqual([r.speechCount, r.changed], [0, 0]);
      if (warning) assert.ok(r.warnings.some(x => warning.test(x)), r.warnings.join());
      assert.deepEqual(points(await w.save().catch(() => w.content()), 'M2'), []);
    }
  });

  test('a muted music clip gets none', async t => {
    const w = await world(t, c => { c.tracks[1].segments[0].volume = 0; }, { style });
    const r = await w.call('duck_music', args);
    assert.deepEqual(r.clips.map(k => k.points > 0), [false, true]);
    assert.ok(r.warnings.some(x => /M1 is muted/.test(x)));
  });

  test('a close pause keeps the music down, a long one lets it back', async t => {
    const w = await world(t, null, { style });
    rangesNear((await w.call('duck_music', { ...args, mergeGapSec: 0, fadeSec: 0.1, dryRun: true })).speechSec, [[2, 3], [3.4, 4], [4.6, 5.4], [9, 10]]);
    rangesNear((await w.call('duck_music', { ...args, mergeGapSec: 5, dryRun: true })).speechSec, [[2, 10]]);
  });

  test('dryRun changes nothing; one undo takes the whole ducking away', async t => {
    const w = await world(t, null, { style });
    const before = w.disk();
    const dry = await w.call('duck_music', { ...args, dryRun: true });
    assert.equal(dry.changed, 2);
    const was = w.content();
    assert.deepEqual(w.disk(), before);
    assert.deepEqual(await w.save(), was, 'the session holds no edit after a dryRun');
    await w.call('duck_music', args);
    await w.call('undo', { draft });
    const read = await w.call('read_segment', { draft, segmentId: 'M1' });
    assert.ok(!JSON.stringify(read).includes('KFTypeVolume'));
    assert.deepEqual(await w.save(), was);
  });

  test('refusals leave the project untouched', async t => {
    const w = await world(t, c => {
      c.materials.speeds.push({ id: 'CURVE', type: 'speed', curve_speed: { name: 'x', speed_points: [] } });
      c.tracks.push(audioTrack('TRACK-CURVE', [clip('CV', 'MAT-V', 0, 4, { extra_material_refs: ['CURVE'] })]));
      c.tracks.push(audioTrack('TRACK-REV', [clip('RV', 'MAT-V', 0, 4, { reverse: true })]));
      c.materials.audios.push(audioMat('MAT-GONE', path.join(dir, 'nope.wav'), 4));
      c.tracks.push(audioTrack('TRACK-GONE', [clip('GV', 'MAT-GONE', 0, 4)]));
    }, { style });
    const before = w.disk();
    for (const [over, pattern] of [
      [{ voiceTracks: [1] }, /cannot also be a voice track/],
      [{ voiceTracks: [2] }, /text track/],
      [{ musicTrack: 9 }, /musicTrack must be a track index/],
      [{ voiceTracks: [3, 4] }, /CV uses a speed curve/],
      [{ voiceTracks: [5] }, /RV: it plays backwards/],
      [{ voiceTracks: [6] }, /GV: its media file is missing/],
      [{ amountDb: 3 }, /amountDb/],
      [{ fadeSec: 0 }, /fadeSec/],
      [{ musicTrack: 0 }, /no clips with sound/],
    ]) await w.refuses('duck_music', { ...args, ...over }, pattern);
    assert.deepEqual(w.disk(), before);
    const was = w.content();
    assert.deepEqual(await w.save(), was, 'the session holds no edit after a refusal');
  });
});

test('another timeline is ducked on its own', async t => {
  const w = await setup(t, { copies: 'timelines' });
  w.add('Sample', content(), { copies: 'timelines' });
  const other = w.file(`Timelines/${OTHER_ID}/draft_info.json`);
  const c = content(); c.id = OTHER_ID; fs.writeFileSync(other, JSON.stringify(c));
  const main = w.content();
  await w.call('duck_music', { ...args, timeline: OTHER_ID });
  await w.call('save', { draft, timeline: OTHER_ID });
  assert.ok(points(JSON.parse(fs.readFileSync(other, 'utf8')), 'M1').length);
  assert.deepEqual(w.content(), main);
});

const hasSay = (() => { try { execFileSync('say', ['-v', '?'], { stdio: 'ignore' }); return true; } catch { return false; } })();
test('spoken sentences with pauses are found', { skip: !hasSay && 'needs `say`' }, async t => {
  const aiff = path.join(dir, 'said.aiff');
  execFileSync('say', ['-o', aiff, '[[slnc 2000]] The first sentence is about the weather today. [[slnc 3000]] And here is the second one, after a long pause. [[slnc 2000]]']);
  const said = gen('said.wav', '-i', aiff, '-ar', '16000', '-ac', '1');
  const len = +execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', said]).toString();
  const w = await world(t, c => { c.materials.audios[1].path = said; c.tracks[3].segments = [clip('V', 'MAT-V', 0, Math.floor(len))]; });
  const r = await w.call('duck_music', args);
  assert.equal(r.speechSec.length, 2, JSON.stringify(r.speechSec));
  near(r.speechSec[0][0], 2, 0.3, 'first start');
  near(r.speechSec[1][0] - r.speechSec[0][1], 3, 0.6, 'the long pause');
});
