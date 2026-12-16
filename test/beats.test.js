// capcut_detect_beats and capcut_cut_to_beats (CC-105), on click tracks and made-up music generated here.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { findBeats, beatsInFile, cutTimes } from '../src/beats.js';
import { setup, media, findSegment, findMaterial, segmentsOf } from './helpers/harness.js';
import { OTHER_ID, US, sampleContent } from './helpers/fixtures.js';

const RATE = 22050, draft = 'Sample';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-beats-'));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
let seed = 1; const noise = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 * 2 - 1; };

// a click every beat from `from` to the end; kick: low thumps; hiss: constant noise; pad: held tones under it
function music(bpm, { from = 0.5, sec = 20, kick = false, hats = false, hiss = 0, pad = false } = {}) {
  const x = new Float32Array(RATE * sec), truth = [];
  for (let k = 0, t = from; t < sec - 0.2; k++, t = from + k * 60 / bpm) {
    truth.push(t); const at = Math.round(t * RATE);
    for (let i = 0; i < RATE * 0.02; i++) x[at + i] += 0.6 * Math.sin(2 * Math.PI * (k % 4 ? 1000 : 1500) * i / RATE) * Math.exp(-i / (RATE * 0.004));
    if (kick) for (let i = 0; i < RATE * 0.15 && at + i < x.length; i++) x[at + i] += 0.3 * Math.sin(2 * Math.PI * 60 * i / RATE) * Math.min(1, i / 200) * Math.exp(-i / (RATE * 0.05));
    if (hats) for (let i = 0, h = Math.round((t + 30 / bpm) * RATE); i < RATE * 0.02 && h + i < x.length; i++) x[h + i] += 0.2 * noise() * Math.exp(-i / (RATE * 0.004));
  }
  for (let i = 0; i < x.length; i++) x[i] += hiss * noise() + (pad ? 0.1 * Math.sin(2 * Math.PI * 220 * i / RATE) + 0.07 * Math.sin(2 * Math.PI * 330 * i / RATE) : 0);
  return { x, truth };
}
function wav(name, x) {
  const b = Buffer.alloc(44 + x.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + x.length * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(x.length * 2, 40);
  x.forEach((v, i) => b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + i * 2));
  const f = path.join(dir, name); fs.writeFileSync(f, b); return f;
}
// every true beat in [from, to) is found within 50 ms, and nothing else is reported
function onBeat(got, truth, what) {
  for (const t of truth) assert.ok(got.some(g => Math.abs(g - t) <= 0.05), `${what}: no beat near ${t.toFixed(3)} (${got.map(g => g.toFixed(2))})`);
  for (const g of got) assert.ok(truth.some(t => Math.abs(g - t) <= 0.05), `${what}: ${g.toFixed(3)} is not a beat`);
}
const song = music(120, { from: 0.5, sec: 20 }), songFile = wav('click120.wav', song.x);

describe('finding beats', () => {
  test('click tracks from 60 to 200 BPM, within 50 ms', () => {
    for (const bpm of [60, 72, 96, 120, 128, 150, 174, 200]) {
      const { x, truth } = music(bpm, { from: 0.37 }), r = findBeats(x);
      onBeat(r.beats, truth, `${bpm} BPM`);
      assert.ok(Math.abs(r.bpm - bpm) < 1, `${bpm}: ${r.bpm}`);
    }
  });
  test('a kick, clicks, held tones and hiss; music that starts late', () => {
    const a = music(124, { from: 0.2, sec: 30, kick: true, hats: true, pad: true, hiss: 0.02 });
    onBeat(findBeats(a.x).beats, a.truth, 'mix');
    const b = music(110, { from: 6 });
    onBeat(findBeats(b.x).beats, b.truth, 'late start');
  });
  test('quiet ticks between the beats do not double the tempo', () => {
    const { x, truth } = music(100, { hats: true, sec: 30 }), r = findBeats(x);
    onBeat(r.beats, truth, 'off-beat ticks');
  });
  test('a tune without drums: the beats are where the notes change', () => {
    const notes = [262, 330, 392, 523, 440, 349];
    for (const bpm of [90, 120]) {
      const x = new Float32Array(RATE * 20), truth = [];
      for (let t = 0.3; t < 19.8; t += 60 / bpm) truth.push(t);
      for (let i = Math.round(0.3 * RATE), ph = 0; i < x.length; i++) x[i] = 0.3 * Math.sin(ph += 2 * Math.PI * notes[Math.floor((i / RATE - 0.3) * bpm / 60) % 6] / RATE);
      const got = findBeats(x).beats;
      for (const t of truth) assert.ok(got.some(g => Math.abs(g - t) <= 0.05), `${bpm}: no beat near ${t} (${got})`);
    }
  });
  test('silence, a held tone, noise and a short sound give no beats, with a reason', () => {
    assert.equal(findBeats(new Float32Array(RATE * 10)).reason, 'silent');
    assert.equal(findBeats(Float32Array.from({ length: RATE * 10 }, (_, i) => 0.3 * Math.sin(2 * Math.PI * 440 * i / RATE))).reason, 'unsteady');
    assert.equal(findBeats(Float32Array.from({ length: RATE * 10 }, () => 0.3 * noise())).reason, 'unsteady');
    assert.equal(findBeats(new Float32Array(RATE)).reason, 'short');
  });
  test('compressed files keep their timing', () => {
    for (const name of ['c.m4a', 'c.mp3']) {
      const f = path.join(dir, name);
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', songFile, f]);
      onBeat(beatsInFile(f).beats, song.truth, name);
    }
  });
  test('sound that starts after the picture is timed from the start of the file', () => {
    const f = path.join(dir, 'late.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=s=64x64:d=22', '-itsoffset', '1.5', '-i', songFile, '-map', '0:v', '-map', '1:a', '-c:v', 'mpeg4', '-c:a', 'aac', f]);
    onBeat(beatsInFile(f).beats, song.truth.map(t => t + 1.5), 'late sound');
  });
  test('cut points: every Nth beat from a chosen one, on the nearest frame', () => {
    const beats = [1.0, 1.51, 2.0, 2.49, 3.0].map(t => t * US);
    assert.deepEqual(cutTimes(beats, { fps: 30 }), [30, 45, 60, 75, 90].map(f => Math.round(f * US / 30)));
    assert.deepEqual(cutTimes(beats, { every: 2, startBeat: 2, fps: 30 }), [45, 75].map(f => Math.round(f * US / 30)));
  });
});

// a video track of three 1.7 s clips with a gap, and the click track on the audio track
function content() {
  const c = sampleContent(media);
  const [v] = c.tracks[0].segments, a = c.tracks[1].segments[0];
  c.materials.videos[0].duration = 60 * US;
  const clip = (id, at, dur, over) => ({ ...structuredClone(v), id, target_timerange: { start: at * US, duration: dur * US }, source_timerange: { start: 0.5 * US, duration: dur * US }, ...over });
  c.tracks[0].segments = [clip('V1', 0, 1.7), clip('V2', 1.7, 1.7), clip('V3', 4, 1.7)];
  c.materials.audios[0] = { ...c.materials.audios[0], path: songFile, duration: 20 * US };
  Object.assign(a, { target_timerange: { start: 0, duration: 20 * US }, source_timerange: { start: 0, duration: 20 * US } });
  c.duration = 20 * US;
  return c;
}
async function world(t, change, opts) {
  const w = await setup(t, opts);
  const c = content(); change?.(c);
  w.add(draft, c, { copies: opts?.copies });
  return w;
}
const ranges = c => Object.fromEntries(c.tracks[0].segments.map(s => [s.id, [s.target_timerange.start / US, s.target_timerange.duration / US]]));
const beats = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5];
const cut = (w, args = {}) => w.call('cut_to_beats', { draft, trackIndex: 0, beats, ...args });
const refused = async (w, tool, args, pattern) => {
  const disk = w.disk();
  await w.refuses(tool, { draft, ...args }, pattern);
  assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
  assert.deepEqual(w.disk(), disk);
};

for (const style of ['mac', 'windows']) describe(`beats in a project: ${style}`, () => {
  test('a trimmed, offset, sped-up clip: beats on the timeline, saved in source time', async t => {
    const w = await world(t, c => Object.assign(c.tracks[1].segments[0], { speed: 1.25, target_timerange: { start: 3 * US, duration: 8 * US }, source_timerange: { start: 2.2 * US, duration: 10 * US } }), { style });
    const disk = w.disk();
    const dry = await w.call('detect_beats', { draft, segmentId: 'SEG-AUDIO', save: true, dryRun: true });
    const truth = song.truth.filter(b => b >= 2.2 && b < 12.2);
    onBeat(dry.sourceSec, truth, 'source');
    onBeat(dry.timelineSec, truth.map(b => 3 + (b - 2.2) / 1.25), 'timeline');
    assert.ok(Math.abs(dry.bpm - 150) < 1, `bpm on the timeline: ${dry.bpm}`);
    assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined, 'dryRun saves nothing');

    const r = await w.call('detect_beats', { draft, segmentId: 'SEG-AUDIO', save: true });
    assert.equal(r.beats.saved, truth.length);
    assert.match(r.beats.warnings.join(), /UNVERIFIED/);
    assert.equal((await w.call('undo', { draft })).undone, true);
    await w.call('detect_beats', { draft, segmentId: 'SEG-AUDIO', save: true });
    const c = await w.save();
    const seg = findSegment(c, 'SEG-AUDIO'), mats = seg.extra_material_refs.map(id => c.materials.beats.find(m => m.id === id)).filter(Boolean);
    assert.equal(mats.length, 1);
    assert.ok(mats[0].user_beats.every(Number.isSafeInteger));
    onBeat(mats[0].user_beats.map(u => u / US), truth, 'saved');
    assert.equal(mats[0].ai_beats?.beats_path || '', '', 'no beat file is invented');
    // and the saved beats can be cut to
    const x = await w.call('cut_to_beats', { draft, trackIndex: 0, fromSegment: 'SEG-AUDIO', dryRun: true });
    for (const k of x.clips.filter(k => k.endsOnBeat)) assert.ok(r.timelineSec.some(b => Math.abs(b - k.endSec) <= 1 / 30));
    assert.ok(x.onBeat >= 2);
  });

  test('trim: clips are laid back to back and end on every beat, within one frame', async t => {
    const w = await world(t, null, { style });
    const found = (await w.call('detect_beats', { draft, segmentId: 'SEG-AUDIO' })).timelineSec;
    const r = await w.call('cut_to_beats', { draft, trackIndex: 0, beats: found, every: 2 });
    assert.equal(r.onBeat, 3);
    const c = await w.save(), clips = c.tracks[0].segments;
    let end = 0;
    for (const [i, s] of clips.entries()) {
      assert.equal(s.target_timerange.start, end, 'no gap, no overlap');
      end += s.target_timerange.duration;
      assert.ok(Math.abs(end / US - [0.5, 1.5, 2.5][i]) <= 1 / 30, `cut ${i} at ${end / US}`);
      assert.equal(s.source_timerange.duration, s.target_timerange.duration);
      assert.equal(s.source_timerange.start, 0.5 * US);
    }
    assert.deepEqual(findSegment(c, 'SEG-AUDIO').target_timerange, { start: 0, duration: 20 * US }, 'the music did not move');
    assert.equal(c.duration, 20 * US);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });
});

test('trim: too short and past the last beat keep their length and are reported; dryRun and undo', async t => {
  const w = await world(t, c => { c.tracks[0].segments[1].target_timerange.duration = c.tracks[0].segments[1].source_timerange.duration = 0.3 * US; });
  const before = ranges(w.content());
  const dry = await cut(w, { beats: [1, 2, 3], dryRun: true });
  assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
  const r = await cut(w, { beats: [1, 2, 3] });
  assert.deepEqual(r.clips.map(k => [k.segmentId, k.atSec, k.endSec, k.endsOnBeat]), [['V1', 0, 1, true], ['V2', 1, 1.3, false], ['V3', 1.3, 2, true]]);
  assert.deepEqual(dry.clips, r.clips);
  assert.deepEqual(r.tooShort.map(k => k.segmentId), ['V2']);
  const late = await cut(w, { beats: [0.5] });
  assert.deepEqual(late.noBeatLeft, ['V2', 'V3']);
  await w.call('undo', { draft }); await w.call('undo', { draft });
  assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
  assert.deepEqual(ranges(w.content()), before);
});

test('trim: a beat closer than the shortest clip is passed over; the next one is used', async t => {
  const w = await world(t);
  const r = await cut(w, { beats: [0.05, 1, 1.02, 2] });
  assert.deepEqual(r.clips.map(k => k.endSec), [1, 2, 3.7]);
});

test('trim: speed scales the source, keyframes and the out animation follow the new end', async t => {
  const w = await world(t, c => {
    const v = c.tracks[0].segments[0];
    v.speed = 2; v.source_timerange.duration = 3.4 * US;
    v.common_keyframes = [{ id: 'KF', property_type: 'KFTypePositionX', keyframe_list: [{ id: 'P1', time_offset: 0, values: [0] }, { id: 'P2', time_offset: 1.6 * US, values: [1] }] }];
    c.materials.material_animations.push({ id: 'ANIM-V', type: 'sticker_animation', animations: [{ type: 'out', start: 1.4 * US, duration: 0.3 * US }, { type: 'group', start: 0, duration: 1.7 * US }] });
    v.extra_material_refs.push('ANIM-V');
  });
  await cut(w, { beats: [1] });
  const c = await w.save(), v = findSegment(c, 'V1');
  assert.deepEqual(v.source_timerange, { start: 0.5 * US, duration: 2 * US });
  assert.ok(v.common_keyframes[0].keyframe_list.every(p => p.time_offset <= US));
  const anim = v.extra_material_refs.map(id => c.materials.material_animations.find(m => m.id === id)).find(Boolean);
  assert.deepEqual(anim.animations.map(a => [a.start, a.duration]), [[0.7 * US, 0.3 * US], [0, US]]);
});

test('split: cuts at the beats without moving anything; ends keep their fade, animation and transition', async t => {
  const w = await world(t, c => {
    c.materials.material_animations.push({ id: 'ANIM-V', type: 'sticker_animation', animations: [{ type: 'in', start: 0, duration: 0.2 * US }, { type: 'out', start: 1.5 * US, duration: 0.2 * US }] });
    c.materials.audio_fades = [{ id: 'FADE', type: 'audio_fade', fade_in_duration: 0.2 * US, fade_out_duration: 0.2 * US }];
    c.materials.transitions = [{ id: 'TRANS', type: 'transition', name: 'Invented', duration: 0.2 * US }];
    c.tracks[0].segments[0].extra_material_refs.push('ANIM-V', 'FADE', 'TRANS');
  });
  const r = await cut(w, { mode: 'split', beats: [0.51, 1.01, 1.68] });
  assert.equal(r.splitCount, 2, 'a beat within 0.1 s of an edge is left out');
  const c = await w.save(), parts = c.tracks[0].segments.filter(s => s.target_timerange.start < 1.7 * US).sort((a, b) => a.target_timerange.start - b.target_timerange.start);
  assert.deepEqual(parts.map(s => s.target_timerange.start), [0, 500000, 1000000]);
  assert.deepEqual(parts.map(s => s.source_timerange.start), [500000, 1000000, 1500000]);
  assert.equal(c.tracks[0].segments.length, 5);
  const of = (s, key) => s.extra_material_refs.map(id => (c.materials[key] || []).find(m => m.id === id)).find(Boolean);
  assert.deepEqual(parts.map(s => !!of(s, 'transitions')), [false, false, true]);
  assert.deepEqual(parts.map(s => (of(s, 'material_animations')?.animations || []).map(a => a.type)), [['in'], [], ['out']]);
  assert.deepEqual(parts.map(s => [of(s, 'audio_fades')?.fade_in_duration || 0, of(s, 'audio_fades')?.fade_out_duration || 0]), [[200000, 0], [0, 0], [0, 200000]]);
  assert.equal((await w.call('validate', { draft })).ok, true);
});

test('saved beats in a layout this tool does not know are neither overwritten nor read', async t => {
  for (const user_beats of [[1000, { time: 2000 }], { 0: 1000 }]) {
    const w = await world(t, c => { c.materials.beats[0] = { id: 'BEATS-AUDIO', type: 'beats', user_beats }; });
    await refused(w, 'detect_beats', { segmentId: 'SEG-AUDIO', save: true }, /layout/);
    await refused(w, 'detect_beats', { segmentId: 'SEG-AUDIO', save: true, dryRun: true }, /layout/);
    await refused(w, 'cut_to_beats', { trackIndex: 0, fromSegment: 'SEG-AUDIO' }, /layout/);
  }
});

test('trim warns about what stays put beside the clips it moved, music included', async t => {
  const alone = c => { c.tracks = c.tracks.filter(k => k.type !== 'text'); };
  const music = await cut(await world(t, alone));
  assert.match(music.warnings.join(), /audio on other tracks did not move/);
  const both = await cut(await world(t));
  assert.match(both.warnings.join(), /captions, overlays and effects, and audio,/);
  const late = await cut(await world(t, c => { alone(c); Object.assign(c.tracks[1].segments[0].target_timerange, { start: 30 * US }); }));
  assert.doesNotMatch(late.warnings.join(), /other tracks/);
});

test('split shortens a fade that is longer than its piece, and says so', async t => {
  const w = await world(t, c => {
    c.materials.audio_fades = [{ id: 'FADE', type: 'audio_fade', fade_in_duration: 0.8 * US, fade_out_duration: 0.9 * US }];
    c.tracks[0].segments[0].extra_material_refs.push('FADE');
  });
  const r = await cut(w, { mode: 'split', beats: [0.5, 1.2] });
  const c = await w.save(), parts = c.tracks[0].segments.filter(s => s.target_timerange.start < 1.7 * US).sort((a, b) => a.target_timerange.start - b.target_timerange.start);
  const fades = parts.map(s => s.extra_material_refs.map(id => c.materials.audio_fades.find(m => m.id === id)).find(Boolean));
  assert.deepEqual(fades.map(f => [f?.fade_in_duration || 0, f?.fade_out_duration || 0]), [[500000, 0], [0, 0], [0, 500000]]);
  assert.match(r.warnings.join(), /fade in of clip V1 was shortened from 0.8 s to 0.5 s/);
  assert.match(r.warnings.join(), /fade out of clip V1 was shortened from 0.9 s to 0.5 s/);
});

test('trim: a clip half a frame short of the beat is on it, one more than that is not', async t => {
  for (const [short, onBeat] of [[15000, true], [20000, false]]) {
    const w = await world(t, c => { const v = c.tracks[0].segments[0]; v.target_timerange.duration = v.source_timerange.duration = US - short; });
    const r = await cut(w, { beats: [1, 2, 3] });
    assert.equal(r.clips[0].endsOnBeat, onBeat);
    assert.equal(r.clips[0].lengthSec, (US - short) / US, 'not stretched');
    assert.equal(!!r.tooShort, !onBeat);
  }
});

test('split leaves out a beat too close to a clip\'s start', async t => {
  const r = await cut(await world(t), { mode: 'split', beats: [0.05, 1] });
  assert.deepEqual(r.splits.map(k => k.atSec), [1]);
});

test('overlaps, compound clips and timeline markers are refused', async t => {
  const base = { trackIndex: 0, beats };
  await refused(await world(t, c => { c.tracks[0].segments[1].target_timerange.start = US; }), 'cut_to_beats', base, /overlap/);
  const compound = await world(t, c => { c.tracks[0].segments[0].raw_segment_id = 'INNER'; });
  await refused(compound, 'cut_to_beats', base, /compound/);
  await refused(compound, 'cut_to_beats', { ...base, mode: 'split' }, /compound/);
  await refused(await world(t, c => { c.time_marks = { id: 'T', mark_items: [{ id: 'MARK' }] }; }), 'cut_to_beats', base, /time_marks/);
});

test('refusals leave the project and the session untouched', async t => {
  const w = await world(t, c => {
    c.materials.speeds.push({ id: 'CURVE', type: 'speed', mode: 1, speed: 1, curve_speed: { speed_points: [{ x: 0, y: 1 }, { x: 1, y: 2 }] } });
    c.tracks[0].segments[2].extra_material_refs = ['CURVE'];   // the third clip: the first two are already cut when it is reached
    c.tracks[1].segments.push({ ...structuredClone(c.tracks[1].segments[0]), id: 'REV', reverse: true, target_timerange: { start: 21 * US, duration: US } });
  });
  const base = { trackIndex: 0, beats };
  const back = await world(t, c => { c.tracks[0].segments[0].reverse = true; });
  await refused(back, 'cut_to_beats', base, /reversed/);
  await refused(w, 'cut_to_beats', base, /speed curve/);
  await refused(w, 'cut_to_beats', { ...base, mode: 'split', beats: [0.5, 4.5] }, /speed curve/);
  await refused(w, 'cut_to_beats', { ...base, trackIndex: 1 }, /only video tracks/);
  await refused(w, 'cut_to_beats', { ...base, trackIndex: 9 }, /no track/);
  await refused(w, 'cut_to_beats', { trackIndex: 0 }, /either beats or fromSegment/);
  await refused(w, 'cut_to_beats', { trackIndex: 0, fromSegment: 'SEG-AUDIO' }, /no saved beats/);
  await refused(w, 'cut_to_beats', { ...base, startBeat: 99 }, /fewer than 99/);
  await refused(w, 'detect_beats', { segmentId: 'V1', save: true }, /audio clips only/);
  await refused(w, 'detect_beats', { segmentId: 'REV' }, /backwards/);
  await refused(w, 'detect_beats', { segmentId: 'SEG-TEXT' }, /text track/);
  await refused(w, 'detect_beats', { file: songFile }, /go with segmentId|either file/);
});

test('a transition longer than the new clip, and a playlist posing as sound, are refused', async t => {
  const w = await world(t, c => { c.materials.transitions = [{ id: 'TRANS', type: 'transition', duration: 0.8 * US }]; c.tracks[0].segments[0].extra_material_refs.push('TRANS'); });
  await refused(w, 'cut_to_beats', { trackIndex: 0, beats: [0.5] }, /transition/);
  const fake = path.join(dir, 'fake.wav');
  fs.writeFileSync(fake, `ffconcat version 1.0\nfile '${songFile}'\n`);
  await w.refuses('detect_beats', { file: fake }, /not an ordinary/);
});

test('a file on its own, and silence', async t => {
  const w = await world(t);
  const r = await w.call('detect_beats', { file: songFile });
  onBeat(r.beatsSec, song.truth, 'file');
  const quiet = await w.call('detect_beats', { file: wav('quiet.wav', new Float32Array(RATE * 5)) });
  assert.deepEqual([quiet.beatCount, quiet.reason], [0, 'the sound is silent']);
});

test('saving keeps a shared beats entry of another clip and beats outside the analysed part', async t => {
  const w = await world(t, c => {
    c.materials.beats[0] = { id: 'BEATS-AUDIO', type: 'beats', user_beats: [1000, 15 * US] };
    const a = c.tracks[1].segments[0];
    a.target_timerange.duration = a.source_timerange.duration = 10 * US;
    c.tracks[1].segments.push({ ...structuredClone(a), id: 'OTHER', target_timerange: { start: 10 * US, duration: 10 * US } });
  });
  const r = await w.call('detect_beats', { draft, segmentId: 'SEG-AUDIO', save: true });
  assert.equal(r.beats.keptOutsideClip, 1);
  const c = await w.save();
  const of = id => findSegment(c, id).extra_material_refs.map(x => c.materials.beats.find(m => m.id === x)).find(Boolean);
  assert.deepEqual(of('OTHER').user_beats, [1000, 15 * US]);
  assert.equal(of('SEG-AUDIO').user_beats.at(-1), 15 * US);
  assert.ok(!of('SEG-AUDIO').user_beats.includes(1000));
});

test('another timeline is cut on its own', async t => {
  const w = await world(t, null, { copies: 'timelines' });
  const other = w.file(`Timelines/${OTHER_ID}/draft_info.json`);
  const c = content(); c.id = OTHER_ID; fs.writeFileSync(other, JSON.stringify(c));
  const main = w.content();
  await w.call('detect_beats', { draft, timeline: OTHER_ID, segmentId: 'SEG-AUDIO', save: true });
  await w.call('cut_to_beats', { draft, timeline: OTHER_ID, trackIndex: 0, fromSegment: 'SEG-AUDIO' });
  await w.call('save', { draft, timeline: OTHER_ID });
  assert.equal(segmentsOf(JSON.parse(fs.readFileSync(other, 'utf8')))[1].target_timerange.start, 0.5 * US);
  assert.deepEqual(w.content(), main);
});
