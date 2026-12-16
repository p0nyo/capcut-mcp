// capcut_set_volume and capcut_level_loudness (CC-101).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { setup, media, findSegment } from './helpers/harness.js';
import { US, OTHER_ID, sampleContent } from './helpers/fixtures.js';
import { measureLoudness } from '../src/loudness.js';

const draft = 'Sample';
const dir = path.dirname(media.audio);
const gen = (name, ...args) => { const f = path.join(dir, name); execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, f]); return f; };
const sine = (f, d) => ['-f', 'lavfi', '-i', `sine=frequency=${f}:sample_rate=48000:duration=${d}`];
// quiet for 2 s then loud for 2 s, so the used source range matters
const stepped = gen('stepped.wav', ...sine(1000, 4), '-af', "volume='if(lt(t,2),0.2,2)':eval=frame");
const quietStereo = gen('quiet.wav', ...sine(300, 3), '-af', 'volume=0.4,aformat=channel_layouts=stereo');
const noisy = gen('noise.m4a', '-f', 'lavfi', '-i', 'anoisesrc=color=pink:amplitude=0.7:sample_rate=48000:duration=3', '-c:a', 'aac');
const silent = gen('silent.wav', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', '2');
const videoSound = gen('withsound.mp4', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=30:duration=4', ...sine(500, 4), '-af', 'volume=0.5', '-c:v', 'mpeg4', '-c:a', 'aac', '-shortest');

// independent check: cut the range, apply the gain (mono played by both speakers), measure the rendered file
function rendered(file, start, dur, gain) {
  const out = path.join(dir, 'rendered.wav');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', `${start}`, '-t', `${dur}`, '-i', file, '-vn', '-af', `aformat=sample_fmts=flt,pan=stereo|c0=c0|c1=c0,volume=${gain}:precision=float`, '-c:a', 'pcm_f32le', out]);
  const log = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', out, '-af', 'ebur128=framelog=verbose', '-f', 'null', '-']).stderr.toString();
  return +/I:\s+(-?[\d.]+) LUFS/.exec(log.slice(log.lastIndexOf('Summary:')))[1];
}

// SEG-AUDIO uses 2..4 s of the stepped file, SEG-VIDEO 0.5..2.5 s of a video with sound, SEG-B / SEG-C two more audio clips
function content() {
  const c = sampleContent(media);
  Object.assign(c.materials.videos[0], { path: videoSound });
  Object.assign(c.materials.audios[0], { path: stepped, duration: 4 * US });
  const audio = c.tracks[1].segments[0];
  Object.assign(audio, { source_timerange: { start: 2 * US, duration: 2 * US }, target_timerange: { start: 0, duration: 2 * US } });
  const add = (id, file, at) => {
    c.materials.audios.push({ id: `MAT-${id}`, type: 'extract_music', path: file, duration: 3 * US });
    c.tracks[1].segments.push({ ...structuredClone(audio), id: `SEG-${id}`, material_id: `MAT-${id}`, extra_material_refs: [], source_timerange: { start: 0, duration: 2 * US }, target_timerange: { start: at * US, duration: 2 * US } });
  };
  add('B', quietStereo, 2); add('C', noisy, 4); add('SILENT', silent, 6); add('GONE', path.join(dir, 'nope.wav'), 8);
  return c;
}
async function world(t, opts) {
  const w = await setup(t, opts);
  w.add('Sample', content(), {});
  return w;
}
const volumes = (c, ...ids) => ids.map(id => findSegment(c, id).volume);

for (const style of ['mac', 'windows']) describe(`volume: ${style} project`, () => {
  test('set_volume stores a linear factor on several clips and saves to every copy', async t => {
    const w = await world(t, { style });
    const r = await w.call('set_volume', { draft, segmentIds: ['SEG-AUDIO', 'SEG-VIDEO'], db: -6 });
    assert.deepEqual([r.changed, r.clips[0].db], [2, -6]);
    assert.match(r.warnings.join(), /UNVERIFIED/);
    const c = await w.save();
    assert.deepEqual(volumes(c, 'SEG-AUDIO', 'SEG-VIDEO'), [0.501187, 0.501187]);
    await w.call('set_volume', { draft, segmentIds: ['SEG-AUDIO'], db: 20 });
    assert.equal(findSegment(await w.save(), 'SEG-AUDIO').volume, 10);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('mute is volume 0 keeping the earlier level; mute false brings it back', async t => {
    const w = await world(t, { style });
    await w.call('set_volume', { draft, segmentIds: ['SEG-AUDIO'], db: 6 });
    await w.call('set_volume', { draft, segmentIds: ['SEG-AUDIO'], mute: true });
    await w.call('set_volume', { draft, segmentIds: ['SEG-AUDIO'], mute: true });   // again: the kept level survives
    let s = findSegment(await w.save(), 'SEG-AUDIO');
    assert.deepEqual([s.volume, s.last_nonzero_volume], [0, 1.995262]);
    await w.call('set_volume', { draft, segmentIds: ['SEG-AUDIO'], mute: false });
    s = findSegment(await w.save(), 'SEG-AUDIO');
    assert.equal(s.volume, 1.995262);
    assert.equal((await w.call('set_volume', { draft, segmentIds: ['SEG-AUDIO'], mute: false })).changed, 0);
  });

  test('level_loudness: every matched clip renders within 1 dB of the target; one undo step', async t => {
    const w = await world(t, { style });
    const ids = ['SEG-AUDIO', 'SEG-VIDEO', 'SEG-B', 'SEG-C'];
    const r = await w.call('level_loudness', { draft, segmentIds: ids, target: -18 });
    const c = await w.save();
    const src = [[stepped, 2, 2], [videoSound, 0.5, 2], [quietStereo, 0, 2], [noisy, 0, 2]];
    src.forEach(([file, start, dur], i) => {
      const got = rendered(file, start, dur, findSegment(c, ids[i]).volume);
      assert.ok(Math.abs(got - -18) <= 1, `${ids[i]} renders at ${got}`);
    });
    assert.equal(r.changed, 4);
    assert.equal((await w.call('level_loudness', { draft, segmentIds: ids, target: -18 })).changed, 0);
    await w.call('level_loudness', { draft, segmentIds: ids, target: -30 });
    await w.call('undo', { draft });
    assert.deepEqual((await w.call('level_loudness', { draft, segmentIds: ids, target: -18, dryRun: true })).changed, 0);
  });

  test('dryRun measures and changes nothing; a loud target warns about clipping', async t => {
    const w = await world(t, { style }), before = w.disk();
    const r = await w.call('level_loudness', { draft, segmentIds: ['SEG-C'], target: -5, dryRun: true });
    assert.ok(r.clips[0].peakAfterDb > 0);
    assert.match(r.warnings.join(), /clip.*above 0 dBFS/);
    assert.equal((await w.call('set_volume', { draft, segmentIds: ['SEG-C'], db: -3, dryRun: true })).changed, 1);
    assert.equal((await w.call('undo', { draft })).undone, false);
    assert.deepEqual(w.disk(), before);
    // with unsaved edits in the session, a dry run must not add to them
    await w.call('set_volume', { draft, segmentIds: ['SEG-C'], db: -6 });
    await w.call('set_volume', { draft, segmentIds: ['SEG-C'], db: -9, dryRun: true });
    await w.call('level_loudness', { draft, segmentIds: ['SEG-C'], dryRun: true });
    assert.equal((await w.call('read_segment', { draft, segmentId: 'SEG-C' })).segment.volume, 0.501187);
  });

  test('refusals name the clip and leave everything as it was', async t => {
    const w = await world(t, { style }), before = w.disk();
    const no = async (tool, a, pattern) => w.refuses(tool, { draft, ...a }, pattern);
    for (const tool of ['set_volume', 'level_loudness']) {
      const extra = tool === 'set_volume' ? { db: -6 } : {};
      await no(tool, { segmentIds: ['SEG-AUDIO', 'SEG-IMAGE'], ...extra }, /SEG-IMAGE.*without sound/);
      await no(tool, { segmentIds: ['SEG-AUDIO', 'SEG-TEXT'], ...extra }, /without sound/);
      await no(tool, { segmentIds: ['SEG-AUDIO', 'NOPE'], ...extra }, /not found/);
      await no(tool, { segmentIds: ['SEG-AUDIO', 'SEG-AUDIO'], ...extra }, /twice/);
    }
    await no('set_volume', { segmentIds: ['SEG-AUDIO'] }, /exactly one/);
    await no('set_volume', { segmentIds: ['SEG-AUDIO'], db: 0, mute: true }, /exactly one/);
    await no('set_volume', { segmentIds: ['SEG-AUDIO'], db: 20.5 }, /-60 to 20/);
    await no('level_loudness', { segmentIds: ['SEG-AUDIO'], target: 0 }, /-50 to -5/);
    await no('level_loudness', { segmentIds: ['SEG-AUDIO', 'SEG-SILENT', 'SEG-GONE'] }, /SEG-SILENT: it is silent.*SEG-GONE: its media file is missing/);
    assert.equal((await w.call('undo', { draft })).undone, false);
    assert.deepEqual(w.disk(), before);
  });

  test('keyframes, mute, reverse, short ranges and gains past +20 dB are refused; notes on speed, fades, muted tracks', async t => {
    const w = await setup(t, { style });
    const c = content();
    const [a, b, noise] = c.tracks[1].segments, video = c.tracks[0].segments[0];
    a.common_keyframes = [{ property_type: 'KFTypeVolume', keyframe_list: [{ time_offset: 0, values: [1] }] }];
    b.volume = 0; noise.reverse = true; video.source_timerange.duration = 0.3 * US;
    w.add('Sample', c, {});
    await w.refuses('set_volume', { draft, segmentIds: ['SEG-AUDIO'], db: 3 }, /volume keyframes/);
    await w.refuses('level_loudness', { draft, segmentIds: ['SEG-B', 'SEG-C', 'SEG-VIDEO'] }, /SEG-B: it is muted.*SEG-C: it is reversed.*SEG-VIDEO: .*too short/);
    b.volume = 1; delete noise.reverse; noise.speed = 1.5; noise.extra_material_refs = ['FADE-X'];
    c.materials.audio_fades = [{ id: 'FADE-X', type: 'audio_fade', fade_in_duration: US, fade_out_duration: 0 }];
    c.tracks[1].attribute = 1;
    Object.assign(c.materials.audios[1], { path: gen('faint.wav', ...sine(300, 3), '-af', 'volume=0.01') });
    w.add('Sample', c, {});
    await w.call('discard', { draft });
    await w.refuses('level_loudness', { draft, segmentIds: ['SEG-B'], target: -8 }, /would need \+.*limit is \+20/);
    const r = await w.call('level_loudness', { draft, segmentIds: ['SEG-C'] });
    assert.equal(r.targetLufs, -14);
    for (const p of [/speed 1/, /fades/, /muted track/]) assert.match(r.warnings.join(), p);
  });
});

// one audio clip (SEG-AUDIO) over `range` seconds of `file`
function single(file, start, dur) {
  const c = content();
  c.materials.audios[0].path = file;
  Object.assign(c.tracks[1].segments[0], { source_timerange: { start: start * US, duration: dur * US }, target_timerange: { start: 0, duration: dur * US } });
  c.tracks[1].segments.length = 1;
  return c;
}
const level = (w, a = {}) => w.call('level_loudness', { draft, segmentIds: ['SEG-AUDIO'], ...a });
async function project(t, c) { const w = await setup(t, {}); w.add('Sample', c, {}); return w; }

test('only the used part of the file is measured: louder sound after it does not count', async t => {
  const w = await project(t, single(stepped, 0, 2));
  const [clip] = (await level(w, { target: -20 })).clips;
  assert.ok(Math.abs(rendered(stepped, 0, 2, clip.volume) - -20) <= 1);
});

test('surround sound is measured as its stereo downmix', async t => {
  const surround = gen('surround.wav', ...sine(500, 2), '-af', 'pan=5.1|BL=c0|BR=c0');
  const stereo = gen('downmix.wav', '-i', surround, '-ac', '2', '-c:a', 'pcm_f32le');
  const w = await project(t, single(surround, 0, 2));
  const [clip] = (await level(w, { target: -30 })).clips;
  assert.ok(Math.abs(rendered(stereo, 0, 2, clip.volume) - -30) <= 1);
});

test('a playlist named like media is refused, and nothing it points at is read', async t => {
  const trap = path.join(dir, 'trap.wav');
  fs.writeFileSync(trap, `ffconcat version 1.0\nfile ${path.basename(stepped)}\n`);
  const hls = path.join(dir, 'trap.mp4');
  fs.writeFileSync(hls, `#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:4,\n${stepped}\n#EXT-X-ENDLIST\n`);
  for (const file of [trap, hls]) {
    const w = await project(t, single(file, 0, 2)), before = w.disk();
    await w.refuses('level_loudness', { draft, segmentIds: ['SEG-AUDIO'] }, /not an ordinary/);
    assert.deepEqual(w.disk(), before);
  }
});

test('placeholder and relative media paths are read from the project folder', async t => {
  for (const stored of ['##_draftpath_placeholder_ABC_##/Resources/here.wav', 'Resources/here.wav']) {
    const w = await project(t, single(stored, 0, 2));
    fs.mkdirSync(path.join(w.dir(), 'Resources'), { recursive: true });
    await w.refuses('level_loudness', { draft, segmentIds: ['SEG-AUDIO'] }, /missing/);
    fs.copyFileSync(quietStereo, path.join(w.dir(), 'Resources/here.wav'));
    const [clip] = (await level(w, { target: -20 })).clips;
    assert.ok(Math.abs(rendered(quietStereo, 0, 2, clip.volume) - -20) <= 1);
  }
});

test('a video muted by detach_audio points to the audio clip instead of asking for an unmute', async t => {
  const c = content();
  c.tracks[1].segments.length = 1;
  c.tracks[0].segments[0].volume = 0;
  c.materials.audios[0].path = videoSound;
  c.materials.audios[0].type = 'extract_music';
  c.tracks[1].segments[0].source_timerange = { start: 0.5 * US, duration: 2 * US };
  const w = await project(t, c);
  await assert.rejects(w.call('level_loudness', { draft, segmentIds: ['SEG-VIDEO'] }), e => /detached audio clip SEG-AUDIO; level that clip/.test(e.message) && !/unmute/.test(e.message));
  const r = await w.call('set_volume', { draft, segmentIds: ['SEG-VIDEO'], mute: false });
  assert.match(r.warnings.join(), /SEG-AUDIO.*plays twice/);
});

test('a gain of exactly +20 dB is allowed despite float rounding', async t => {
  // -15.2 - -35.2 is 20.000000000000004 in floating point
  const base = gen('base.wav', ...sine(1000, 2));
  const now = measureLoudness(base, 0, 2 * US).lufs;
  const faint = gen('edge.wav', '-i', base, '-af', `volume=${(-35.2 - now).toFixed(2)}dB`, '-c:a', 'pcm_f32le');
  assert.equal(measureLoudness(faint, 0, 2 * US).lufs, -35.2);
  const w = await project(t, single(faint, 0, 2));
  assert.equal((await level(w, { target: -15.2 })).clips[0].volume, 10);
  await w.refuses('level_loudness', { draft, segmentIds: ['SEG-AUDIO'], target: -15.1 }, /limit is \+20/);
});

test('a measurement that runs out of time says so', t => {
  const bin = path.join(dir, 'slow-bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'ffmpeg'), '#!/bin/sh\nexec sleep 10\n', { mode: 0o755 });
  const PATH = process.env.PATH;
  t.after(() => { process.env.PATH = PATH; });
  process.env.PATH = `${bin}${path.delimiter}${PATH}`;
  assert.throws(() => measureLoudness(stepped, 0, US, 300), /took longer than 0.3 s/);
});

test('a video without sound that does not say so is refused by both tools; an unreadable one is warned about', async t => {
  const c = content();
  c.materials.videos[0].path = media.video;
  const w = await project(t, c);
  for (const [tool, extra] of [['set_volume', { db: -6 }], ['level_loudness', {}]]) await w.refuses(tool, { draft, segmentIds: ['SEG-VIDEO'], ...extra }, /without sound/);
  c.materials.videos[0].path = path.join(dir, 'absent.mp4');
  const w2 = await project(t, c);
  assert.match((await w2.call('set_volume', { draft, segmentIds: ['SEG-VIDEO'], db: -6 })).warnings.join(), /could not be checked/);
});

test('another timeline is levelled on its own', async t => {
  const w = await setup(t, {});
  w.add('Sample', content(), { copies: true });
  const main = w.content();
  await w.call('set_volume', { draft, timeline: OTHER_ID, segmentIds: ['SEG-AUDIO'], mute: true });
  await w.call('save', { draft, timeline: OTHER_ID });
  const other = JSON.parse(fs.readFileSync(w.file(`Timelines/${OTHER_ID}/draft_info.json`), 'utf8'));
  assert.equal(findSegment(other, 'SEG-AUDIO').volume, 0);
  assert.deepEqual(w.content(), main);
});
