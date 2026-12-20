// capcut_reduce_noise (CC-106): a cleaned copy of one clip's sound. All media is generated here: a "voice" (bursts of
// harmonics with pauses between them) plus steady noise.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup, findSegment, findMaterial, media } from './helpers/harness.js';
import { US, OTHER_ID, sampleContent, MAIN_ID } from './helpers/fixtures.js';
import { findNoise, filterSettings } from '../src/denoise.js';

const draft = 'Sample';
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-denoise-')));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const ff = (name, ...args) => { const out = path.join(dir, name); execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, out]); return out; };
const lav = x => ['-f', 'lavfi', '-i', x];
const RATE = 48000;

// speech-like: 0.6 s bursts every 1.4 s, starting at 0.9 s, with a changing pitch so that each burst is different
const VOICE = `aevalsrc='if(between(mod(t+0.5\\,1.4)\\,0\\,0.6)*gte(t\\,0.9)\\,0.25*sin(2*PI*(200+37*floor((t+0.5)/1.4))*t)+0.12*sin(2*PI*(610+91*floor((t+0.5)/1.4))*t)\\,0)':s=${RATE}:d=6`;
const noise = `anoisesrc=color=pink:r=${RATE}:amplitude=0.04:seed=7:d=6`;
const mix = ['-filter_complex', '[0][1]amix=inputs=2:duration=first:normalize=0'];
const wav = ff('noisy voice.wav', ...lav(VOICE), ...lav(noise), ...mix, '-c:a', 'pcm_s16le');
const picture = lav('testsrc=size=320x180:rate=30:duration=6');
const video = ff('noisy.mp4', ...picture, '-i', wav, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k');

// decoded mono sound, sample 0 = the file's time 0 (the way the file plays)
function pcm(file, rate = RATE) {
  const copyts = /\.(mp4|mov|m4a)$/.test(file) ? ['-copyts'] : [];
  const b = execFileSync('ffmpeg', ['-v', 'error', ...copyts, '-i', file, '-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', String(rate), '-f', 's16le', '-'], { maxBuffer: 1 << 26 });
  return Int16Array.from({ length: b.length / 2 }, (_, i) => b.readInt16LE(i * 2));
}
// samples by which b is late against a (cross-correlation)
function lag(a, b, max = 6000) {
  let best = 0, top = -Infinity;
  for (let L = -max; L <= max; L++) {
    let sum = 0;
    for (let i = max; i < a.length - max; i += 3) sum += a[i] * (b[i + L] || 0);
    if (sum > top) { top = sum; best = L; }
  }
  return best;
}
const db = (x, from, to) => { let s = 0; for (let i = Math.round(from * RATE); i < Math.round(to * RATE); i++) s += x[i] * x[i]; return 10 * Math.log10(s / ((to - from) * RATE) / 32768 ** 2 + 1e-20); };
const videoPackets = file => execFileSync('ffmpeg', ['-v', 'error', '-copyts', '-i', file, '-map', '0:v:0', '-c', 'copy', '-f', 'framemd5', '-']).toString()
  .split('\n').filter(l => l && !l.startsWith('#')).map(l => { const f = l.split(',').map(x => x.trim()); return [f[2], f[5]]; });
const videoTimes = file => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,data_hash', '-show_data_hash', 'md5', '-of', 'csv=p=0', file]).toString().trim().split('\n');
const duration = file => parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).toString());

// sampleContent with its audio clip on `audio` and its video clip on `vid`, both 0-3 s
function content(audio = wav, vid = video, id = MAIN_ID) {
  const c = sampleContent(media, id);
  c.materials.videos[0] = { ...c.materials.videos[0], path: vid, has_audio: true, duration: 6 * US };
  c.materials.audios[0] = { ...c.materials.audios[0], path: audio, duration: 6 * US };
  return c;
}
async function world(t, { audio, vid, ...opts } = {}) {
  const w = await setup(t, opts);
  w.add(draft, content(audio, vid));
  w.run = (segmentId, extra = {}) => w.call('reduce_noise', { draft, segmentId, ...extra });
  w.snap = async (extra = {}) => JSON.stringify(await w.call('read_timeline', { draft, detail: 'full', ...extra }));
  w.cleanDir = w.file('Resources/mcp_denoise');
  return w;
}
const AUDIO = 'SEG-AUDIO', VIDEO = 'SEG-VIDEO';
const audioPath = c => findMaterial(c, findSegment(c, AUDIO).material_id).path;
const videoPath = c => findMaterial(c, findSegment(c, VIDEO).material_id).path;

for (const style of ['mac', 'windows']) describe(`reduce_noise: ${style} project`, () => {
  test('audio clip: a quieter copy of the same length with no shift; only the path changes; the original is untouched', async t => {
    const w = await world(t, { style });
    const original = fs.readFileSync(wav), before = w.content();
    const r = await w.run(AUDIO);
    assert.equal(r.changed, true); assert.equal(r.strength, 50); assert.equal(r.reusedFile, false);
    assert.ok(r.noiseAfterDb < r.noiseBeforeDb - 10, `${r.noiseBeforeDb} -> ${r.noiseAfterDb}`);
    assert.ok(r.file.includes('/Resources/mcp_denoise/noisy voice-clean-') && r.file.endsWith('.wav'), r.file);
    assert.deepEqual(fs.readFileSync(wav), original);
    const a = pcm(wav), b = pcm(r.file);
    assert.equal(b.length, a.length);
    assert.equal(lag(a, b), 0);
    assert.deepEqual(fs.readdirSync(w.cleanDir).sort(), [path.basename(r.file), `${path.basename(r.file)}.json`], 'no temporary files are left');
    assert.ok(db(b, 0.1, 0.8) < db(a, 0.1, 0.8) - 10, 'noise before the voice');
    assert.ok(db(b, 5.75, 5.98) < db(a, 5.75, 5.98) - 10, 'the end is cleaned too, not cut');
    assert.ok(Math.abs(db(b, 1, 1.4) - db(a, 1, 1.4)) < 1, 'the voice keeps its level');
    const c = await w.save(), seg = findSegment(c, AUDIO), m = findMaterial(c, seg.material_id);
    assert.equal(seg.material_id, 'MAT-AUDIO'); assert.equal(m.path, r.file); assert.equal(m.duration, 6 * US);
    assert.deepEqual(seg, findSegment(before, AUDIO));
    assert.deepEqual(c.materials.videos, before.materials.videos);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('video clip: the picture stream is copied bit for bit, the sound stays in step; trim, speed and effects stay', async t => {
    const w = await world(t, { style });
    const c0 = content();
    Object.assign(findSegment(c0, VIDEO), { speed: 2, source_timerange: { start: 1 * US, duration: 4 * US } });
    Object.assign(c0.materials.videos[0], { matting: { flag: 1, path: '/made/up/cutout' }, stable: { stable_level: 2 } });
    w.add(draft, c0);
    const r = await w.run(VIDEO);
    assert.ok(r.file.endsWith('.mov'), r.file);
    assert.ok(r.noiseAfterDb < r.noiseBeforeDb - 10);
    assert.deepEqual(videoPackets(r.file).map(x => x[1]), videoPackets(video).map(x => x[1]));
    assert.deepEqual(videoTimes(r.file), videoTimes(video));
    const a = pcm(video), b = pcm(r.file);
    assert.equal(lag(a, b), 0);
    assert.ok(Math.abs(b.length - a.length) <= 1100, `${a.length} ${b.length}`);
    assert.ok(Math.abs(duration(r.file) - duration(video)) < 0.03);
    const c = await w.save(), m = findMaterial(c, findSegment(c, VIDEO).material_id);
    assert.deepEqual(findSegment(c, VIDEO), findSegment(c0, VIDEO));
    assert.deepEqual(m, { ...c0.materials.videos[0], path: r.file, ...('local_material_id' in c0.materials.videos[0] && { local_material_id: '' }) });
  });
});

describe('reduce_noise: timing', () => {
  const offsetAudio = ff('late sound.mp4', ...picture, '-itsoffset', '0.4', '-i', wav, '-map', '0:v', '-map', '1:a', '-c:v', 'mpeg4', '-c:a', 'aac');
  const offsetVideo = ff('late picture.mp4', '-itsoffset', '0.25', ...picture, '-i', wav, '-map', '0:v', '-map', '1:a', '-c:v', 'mpeg4', '-c:a', 'aac');
  const vfr = ff('vfr.mp4', ...picture, '-i', wav, '-vf', "select='not(mod(n\\,3))+lt(n\\,40)'", '-fps_mode', 'vfr', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac');
  const mkv = ff('other container.mkv', ...picture, '-i', wav, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'libopus');
  const hevc = ff('phone.mov', ...picture, '-i', wav, '-c:v', 'libx265', '-x265-params', 'log-level=none', '-tag:v', 'hvc1', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', '-ar', '44100', '-ac', '2');
  for (const [name, file] of [['audio that starts late', offsetAudio], ['a picture that starts late', offsetVideo], ['variable frame rate', vfr], ['an mkv with opus', mkv], ['hevc, 44.1 kHz stereo', hevc]]) {
    test(`video clip with ${name}: picture times unchanged, no sound shift`, async t => {
      const w = await world(t, { vid: file });
      const r = await w.run(VIDEO);
      assert.deepEqual(videoPackets(r.file).map(x => x[1]), videoPackets(file).map(x => x[1]));
      if (!file.endsWith('.mkv')) assert.deepEqual(videoTimes(r.file), videoTimes(file));
      const a = pcm(file), b = pcm(r.file);
      assert.ok(Math.abs(lag(a, b, 24000)) <= 1, `lag ${lag(a, b, 24000)}`);
      assert.ok(Math.abs(duration(r.file) - duration(file)) < 0.05, `${duration(file)} ${duration(r.file)}`);
      assert.ok(r.noiseAfterDb < r.noiseBeforeDb - 6, `${r.noiseBeforeDb} -> ${r.noiseAfterDb}`);
    });
  }
  // a file whose clock starts above 0 (the noise is only at the two ends, so sampling the wrong place shows)
  test('video clip whose timestamps start late: the noise is sampled at the right place and nothing moves', async t => {
    const talk = ff('talk.wav', ...lav(`aevalsrc='if(between(t\\,1.6\\,6)\\,0.3*sin(2*PI*(200+40*floor(t*3))*t)\\,0)':s=${RATE}:d=6`), ...lav(noise), ...mix, '-c:a', 'pcm_s16le');
    const zero = ff('zero.mp4', ...picture, '-i', talk, '-c:v', 'mpeg4', '-c:a', 'aac', '-b:a', '192k');
    const file = ff('shifted.mp4', '-i', zero, '-c', 'copy', '-output_ts_offset', '0.7');
    const w = await world(t, { vid: file });
    const r = await w.run(VIDEO);
    assert.ok(r.noiseAfterDb < r.noiseBeforeDb - 10, `${r.noiseBeforeDb} -> ${r.noiseAfterDb}`);
    assert.deepEqual(videoTimes(r.file), videoTimes(file));
    assert.equal(lag(pcm(file), pcm(r.file)), 0);
  });
  for (const [name, args] of [['mp3', ['-c:a', 'libmp3lame']], ['m4a', ['-c:a', 'aac']]]) {
    test(`audio clip from ${name}: no encoder delay is added`, async t => {
      const file = ff(`song.${name}`, '-i', wav, ...args);
      const w = await world(t, { audio: file });
      const r = await w.run(AUDIO);
      const a = pcm(file), b = pcm(r.file);
      assert.equal(lag(a, b), 0);
      assert.equal(lag(pcm(wav), b), 0);
      assert.ok(Math.abs(b.length - a.length) <= 1100);
    });
  }
  test('a detached audio clip (an audio clip that names a video file) gets a WAV', async t => {
    const w = await world(t, { audio: video });
    const r = await w.run(AUDIO);
    assert.ok(r.file.endsWith('.wav'));
    assert.equal(lag(pcm(video), pcm(r.file)), 0);
  });
});

describe('reduce_noise: restore, run again, sharing, undo', () => {
  test('running again never stacks: the same strength does nothing, another one starts from the original', async t => {
    const w = await world(t);
    const first = await w.run(AUDIO, { strength: 30 });
    const snap = await w.snap();
    const same = await w.run(AUDIO, { strength: 30 });
    assert.equal(same.changed, false); assert.equal(await w.snap(), snap);
    const second = await w.run(AUDIO, { strength: 80 });
    assert.equal(second.source, wav); assert.equal(second.previousStrength, 30);
    assert.notEqual(second.file, first.file);
    assert.equal(path.basename(second.file).split('-clean-').length, 2, 'named after the original, not the cleaned file');
    // the same bytes as cleaning the original directly at 80
    const direct = await world(t);
    const d = await direct.run(AUDIO, { strength: 80 });
    assert.deepEqual(fs.readFileSync(second.file), fs.readFileSync(d.file));
    assert.ok(second.noiseReductionDb > first.noiseReductionDb);
    const third = await w.run(AUDIO, { strength: 30 });
    assert.equal(third.reusedFile, true); assert.equal(third.file, first.file);
  });

  test('restore brings back the original path and fields, also after a save; undo steps back', async t => {
    const w = await world(t);
    const c0 = content();
    Object.assign(c0.materials.audios[0], { type: 'music', music_id: 'M1', effect_id: '', local_material_id: 'LOCAL-1' });
    w.add(draft, c0);
    await w.run(AUDIO);
    let c = await w.save();
    let m = findMaterial(c, 'MAT-AUDIO');
    assert.deepEqual([m.type, m.music_id, m.local_material_id], ['extract_music', '', '']);
    await w.run(AUDIO, { strength: 90 });
    const r = await w.run(AUDIO, { restore: true });
    assert.equal(r.restored, true); assert.equal(r.file, wav);
    c = await w.save();
    assert.deepEqual(c.materials.audios, c0.materials.audios);
    assert.equal((await w.run(AUDIO, { restore: true })).changed, false);
    await w.run(AUDIO);
    const u = await w.call('undo', { draft });
    assert.equal(u.undone, true); assert.equal(u.unsavedEdits, false);
  });

  test('a material shared by two clips: the other clip keeps the original, restore of one leaves the other', async t => {
    const w = await world(t);
    const c0 = content();
    c0.tracks[1].segments.push({ ...structuredClone(c0.tracks[1].segments[0]), id: 'SEG-AUDIO-2', target_timerange: { start: 3 * US, duration: 3 * US }, extra_material_refs: [] });
    w.add(draft, c0);
    const r = await w.run(AUDIO);
    assert.deepEqual(r.sharedWith, ['SEG-AUDIO-2']);
    let c = await w.save();
    assert.equal(audioPath(c), r.file);
    assert.equal(findSegment(c, 'SEG-AUDIO-2').material_id, 'MAT-AUDIO');
    assert.equal(findMaterial(c, 'MAT-AUDIO').path, wav);
    assert.equal((await w.call('validate', { draft })).ok, true);
    await w.run(AUDIO, { restore: true });
    c = await w.save();
    assert.equal(audioPath(c), wav); assert.equal(findMaterial(c, 'MAT-AUDIO').path, wav);
  });

  test('dryRun writes nothing and changes nothing; discard leaves the timeline as it was', async t => {
    const w = await world(t);
    const disk = w.disk(), snap = await w.snap();
    const r = await w.run(VIDEO, { dryRun: true });
    assert.equal(r.dryRun, true); assert.ok(r.estimatedBytes > 500000); assert.ok(r.noiseBeforeDb < -30);
    assert.equal(fs.existsSync(w.cleanDir), false);
    assert.deepEqual(w.disk(), disk); assert.equal(await w.snap(), snap);
    await w.run(VIDEO);
    assert.notEqual(await w.snap(), snap);
    await w.call('discard', { draft });
    assert.equal(await w.snap(), snap);
  });

  test('a non-main timeline: only that timeline changes', async t => {
    const w = await world(t);
    w.add(draft, content());
    const other = content(wav, video, OTHER_ID);
    for (const n of ['draft_info.json', 'template-2.tmp']) fs.writeFileSync(w.file(`Timelines/${OTHER_ID}/${n}`), JSON.stringify(other));
    const main = fs.readFileSync(w.mainFile(), 'utf8');
    const r = await w.run(AUDIO, { timeline: OTHER_ID });
    await w.call('save', { draft, timeline: OTHER_ID });
    assert.equal(fs.readFileSync(w.mainFile(), 'utf8'), main);
    for (const n of ['draft_info.json', 'template-2.tmp']) assert.equal(audioPath(JSON.parse(fs.readFileSync(w.file(`Timelines/${OTHER_ID}/${n}`)))), r.file);
  });
});

describe('reduce_noise: refusals and warnings', () => {
  test('refused with the project untouched', async t => {
    const vp9 = ff('vp9.webm', ...picture, '-i', wav, '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-c:a', 'libopus');
    const silent = ff('silent.wav', ...lav('anullsrc=r=48000:d=3'));
    const mute = ff('mute.mp4', ...picture, '-c:v', 'mpeg4');
    const w = await world(t);
    const c0 = content();
    const add = (id, type, mat) => { c0.materials[type].push(mat); c0.tracks[type === 'videos' ? 0 : 1].segments.push({ ...structuredClone(c0.tracks[type === 'videos' ? 0 : 1].segments[0]), id, material_id: mat.id, target_timerange: { start: (c0.tracks[0].segments.length + 3) * 10 * US, duration: US } }); };
    add('SEG-VP9', 'videos', { id: 'M-VP9', type: 'video', path: vp9 });
    add('SEG-MUTE', 'videos', { id: 'M-MUTE', type: 'video', path: mute });
    add('SEG-SILENT', 'audios', { id: 'M-SILENT', type: 'extract_music', path: silent });
    add('SEG-GONE', 'audios', { id: 'M-GONE', type: 'extract_music', path: path.join(dir, 'gone.wav') });
    add('SEG-REV', 'videos', { id: 'M-REV', type: 'video', path: video });
    c0.tracks[0].segments.at(-1).reverse = true;
    w.add(draft, c0);
    const disk = w.disk(), snap = await w.snap();
    const no = (id, pattern, extra = {}) => w.refuses('reduce_noise', { draft, segmentId: id, ...extra }, pattern);
    await no('SEG-TEXT', /text track/); await no('SEG-IMAGE', /image/); await no('nope', /nope/);
    await no('SEG-VP9', /vp9.*cannot be carried/); await no('SEG-MUTE', /no sound/); await no('SEG-SILENT', /completely silent/);
    await no('SEG-GONE', /missing/); await no('SEG-REV', /reversed/);
    await no(AUDIO, /strength/, { strength: 0 }); await no(AUDIO, /101|100/, { strength: 101 }); await no(AUDIO, /not both/, { restore: true, strength: 5 });
    w.setCapCut('open');
    await no(AUDIO, /CapCut is running/);
    w.setCapCut('closed');
    assert.deepEqual(w.disk(), disk); assert.equal(await w.snap(), snap);
    assert.equal(fs.existsSync(w.cleanDir), false);
  });

  test('not enough disk space: refused before anything is written', async t => {
    const w = await world(t, { env: { TEST_FREE_BYTES: '150000000' } });
    const disk = w.disk();
    await w.refuses('reduce_noise', { draft, segmentId: AUDIO }, /not enough disk space/);
    assert.equal(fs.existsSync(w.cleanDir), false); assert.deepEqual(w.disk(), disk);
  });

  test('ffmpeg failing part way leaves no file and no folder', async t => {
    const bin = fs.mkdtempSync(path.join(dir, 'bin-'));
    const real = execFileSync('/usr/bin/which', ['ffmpeg']).toString().trim();
    // works for measuring, fails when asked for the cleaned file (after writing part of it)
    fs.writeFileSync(path.join(bin, 'ffmpeg'), `#!/bin/sh\nfor a; do last="$a"; done\ncase "$last" in *.q.wav|*.a.wav) ;; *.part-*) echo half > "\${last#file:}"; echo boom >&2; exit 1;; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const w = await world(t, { pathEnv: `${bin}${path.delimiter}${process.env.PATH}` });
    await w.refuses('reduce_noise', { draft, segmentId: VIDEO }, /ffmpeg failed \(boom\)/);   // the last step, after the sound was made
    assert.equal(fs.existsSync(w.cleanDir), false);
    assert.ok(!(await w.call('read_timeline', { draft })).unsavedEdits);
  });

  test('a cleaned file whose record is gone is not cleaned a second time', async t => {
    const w = await world(t);
    const r = await w.run(AUDIO);
    fs.rmSync(`${r.file}.json`);
    await w.refuses('reduce_noise', { draft, segmentId: AUDIO, strength: 80 }, /record .* missing/);
  });

  test('sound without a pause is warned about and treated gently', async t => {
    const steady = ff('no pause.wav', ...lav(`sine=frequency=300:sample_rate=${RATE}:duration=4`), ...lav(noise), ...mix, '-c:a', 'pcm_s16le');
    const w = await world(t, { audio: steady });
    const r = await w.run(AUDIO);
    assert.ok(r.warnings.some(x => /no pause/.test(x)), JSON.stringify(r.warnings));
    assert.equal(lag(pcm(steady), pcm(r.file), 70), 0);
    assert.ok(Math.abs(db(pcm(r.file), 1, 3) - db(pcm(steady), 1, 3)) < 3);
  });

  test('where the noise is, and how hard to filter', () => {
    const frames = [...Array(50).fill(-50), ...Array(100).fill(-15), ...Array(10).fill(-120)];
    const n = findNoise(frames);
    assert.equal(n.floor, -50);
    assert.ok(n.pause.startSec > 0 && n.pause.startSec + n.pause.lengthSec < 1);
    assert.equal(findNoise(Array(100).fill(-30)).pause, null);
    assert.throws(() => findNoise(Array(100).fill(-120)), /silent/);
    assert.deepEqual(filterSettings(n, 50), { nr: 21, nf: -40 });
    assert.deepEqual(filterSettings({ floor: -20, pause: null }, 100), { nr: 36, nf: -35 });
  });
});

describe('reduce_noise: review regressions', () => {
  // ffmpeg behind a hard time limit, so that a deadlock fails the test instead of hanging it (and leaves no process behind)
  const limited = () => {
    const bin = fs.mkdtempSync(path.join(dir, 'limit-'));
    const real = execFileSync('/usr/bin/which', ['ffmpeg']).toString().trim();
    fs.writeFileSync(path.join(bin, 'ffmpeg'), `#!/bin/sh\nexec perl -e 'alarm 30; exec @ARGV' "${real}" "$@"\n`, { mode: 0o755 });
    return `${bin}${path.delimiter}${process.env.PATH}`;
  };
  const talk = seconds => ff(`talk${seconds}.wav`, ...lav(VOICE.replace(':d=6', `:d=${seconds}`)), ...lav(noise.replace(':d=6', `:d=${seconds}`)), ...mix, '-c:a', 'pcm_s16le');
  const mux = (name, sound, late = 0, ...more) => ff(name, ...picture, ...(late ? ['-itsoffset', String(late)] : []), '-i', talk(sound), '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', ...more);
  for (const [name, make] of [['sound 2 s longer than the picture', () => mux('longer.mp4', 8)], ['sound that starts 1.5 s late', () => mux('late15.mp4', 6, 1.5)], ['a .ts whose sound starts 0.4 s late', () => mux('late.ts', 6, 0.4)]]) {
    test(`no deadlock with ${name}`, { skip: process.platform === 'win32' }, async t => {
      const file = make();
      const w = await world(t, { vid: file, pathEnv: limited() });
      const r = await w.run(VIDEO);
      assert.equal(videoPackets(r.file).length, videoPackets(file).length);
      // (read without -copyts, the sound of a .ts starts at 0: the cleaned copy has to start it where the file does)
      const starts = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=start_time:stream=codec_type,start_time', '-of', 'json', file]);
      const j = JSON.parse(starts), late = file.endsWith('.ts') ? Math.round((j.streams.find(x => x.codec_type === 'audio').start_time - j.format.start_time) * RATE) : 0;
      assert.ok(Math.abs(lag(pcm(file), pcm(r.file), 24000) - late) <= 2);
      assert.ok(r.noiseAfterDb < r.noiseBeforeDb - 6);
      assert.equal(execFileSync('ps', ['-ax', '-o', 'command']).toString().split('\n').filter(l => /^\S*ffmpeg /.test(l) && l.includes(w.cleanDir)).length, 0);
    });
  }

  // the sound placed by each packet's own time stamp, without any of ffmpeg's resampling filters
  function byStamps(file) {
    const frames = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'frame=pts_time,nb_samples', '-of', 'csv=p=0', file]).toString().trim().split('\n').map(l => l.split(',').map(Number));
    const b = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-f', 's16le', '-'], { maxBuffer: 1 << 26 });
    const last = frames.at(-1), out = new Int16Array(Math.round(last[0] * RATE) + last[1]);
    let at = 0;
    for (const [sec, n] of frames) for (let i = 0; i < n; i++, at++) out[Math.round(sec * RATE) + i] = b.readInt16LE(at * 2);
    return out;
  }
  // when the first video frame and the first loud sample are shown, one against the other
  const firstPts = (file, stream) => parseFloat(execFileSync('ffprobe', ['-v', 'error', '-select_streams', stream, '-read_intervals', '%+#3', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', file]).toString());
  const offset = file => {
    const b = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-'], { maxBuffer: 1 << 26 });
    let on = 0; while (on < b.length / 2 && Math.abs(b.readInt16LE(on * 2)) < 5000) on++;
    return firstPts(file, 'a:0') + on / RATE - firstPts(file, 'v:0');
  };
  for (const ext of ['ts', 'mpg']) for (const which of ['picture', 'sound']) {
    test(`late ${which} in .${ext}: the offset between them stays`, async t => {
      const file = ff(`late-${which}.${ext}`, ...(which === 'picture' ? ['-itsoffset', '0.8'] : []), ...picture, ...(which === 'sound' ? ['-itsoffset', '0.8'] : []), '-i', talk(6),
        '-map', '0:v', '-map', '1:a', '-c:v', 'mpeg4', '-c:a', ext === 'ts' ? 'aac' : 'mp2');
      const w = await world(t, { vid: file });
      const r = await w.run(VIDEO);
      assert.ok(Math.abs(offset(r.file) - offset(file)) < 0.03, `${offset(file)} -> ${offset(r.file)}`);
    });
  }

  test('a result that is out of step is deleted and refused', { skip: process.platform === 'win32' }, async t => {
    const bin = fs.mkdtempSync(path.join(dir, 'shift-'));
    const real = execFileSync('/usr/bin/which', ['ffmpeg']).toString().trim();
    // the last step, altered to move the picture by half a second
    fs.writeFileSync(path.join(bin, 'ffmpeg'), `#!/bin/sh\nfor a; do last="$a"; done\ncase "$last" in *.a.wav|*.q.wav) ;; *.part-*.mov) exec "${real}" -itsoffset 0.5 "$@";; esac\nexec "${real}" "$@"\n`, { mode: 0o755 });
    const w = await world(t, { pathEnv: `${bin}${path.delimiter}${process.env.PATH}` });
    await w.refuses('reduce_noise', { draft, segmentId: VIDEO }, /would not be in step/);
    assert.ok(!fs.existsSync(w.cleanDir));
  });

  test('part files of a run that was killed are removed by the next run; those of a running one stay', async t => {
    const w = await world(t);
    fs.mkdirSync(w.cleanDir, { recursive: true });
    const gone = execFileSync(process.execPath, ['-p', 'process.pid']).toString().trim();
    for (const pid of [gone, process.ppid]) fs.writeFileSync(path.join(w.cleanDir, `.part-${pid}-x.wav`), 'half');
    await w.run(AUDIO);
    assert.deepEqual(fs.readdirSync(w.cleanDir).filter(f => f.startsWith('.part-')), [`.part-${process.ppid}-x.wav`]);
  });

  test('restore does not follow a record to another file of the same name, or to an unknown type', async t => {
    const w = await world(t);
    const r = await w.run(AUDIO);
    fs.mkdirSync(path.join(dir, 'other'), { recursive: true });
    const twin = ff(path.join('other', path.basename(wav)), ...lav('sine=d=2'));
    const record = JSON.parse(fs.readFileSync(`${r.file}.json`, 'utf8'));
    fs.writeFileSync(`${r.file}.json`, JSON.stringify({ ...record, source: twin }));
    await w.refuses('reduce_noise', { draft, segmentId: AUDIO, restore: true }, /does not match/);
    fs.writeFileSync(`${r.file}.json`, JSON.stringify({ ...record, materials: { 'MAT-AUDIO': { type: 'nonsense' } } }));
    await w.run(AUDIO, { restore: true });
    assert.equal(findMaterial(await w.save(), 'MAT-AUDIO').type, 'extract_music');
  });

  test('small gaps in the time stamps do not add up to a drift', async t => {
    // bursts of noise, not tones: a tone lines up just as well one period off
    const bursts = ff('bursts.wav', ...lav(`aevalsrc='if(between(mod(t\\,0.7)\\,0.2\\,0.5)\\,0.5*(random(0)-0.5)\\,0)+0.01*(random(1)-0.5)':s=${RATE}:d=6`), '-c:a', 'pcm_s16le');
    const file = ff('gaps.mkv', ...picture, '-i', bursts, '-map', '0:v', '-map', '1:a', '-af', 'asetnsamples=1024,asetpts=PTS+floor(N/48000)*0.04/TB', '-c:v', 'mpeg4', '-c:a', 'pcm_s16le');
    const w = await world(t, { vid: file });
    const r = await w.run(VIDEO);
    const truth = byStamps(file), out = pcm(r.file);
    // second by second, so that a drift anywhere shows (time stamps in mkv are whole milliseconds, hence the slack)
    for (let k = 0; k < 5; k++) {
      let late = 0, top = -Infinity;
      for (let L = -12000; L <= 12000; L++) {
        let sum = 0;
        for (let i = k * RATE; i < (k + 1) * RATE; i += 3) sum += truth[i] * (out[i + L] || 0);
        if (sum > top) { top = sum; late = L; }
      }
      assert.ok(Math.abs(late) <= 100, `second ${k}: ${late} samples`);
    }
  });

  test('an audio clip\'s cleaned file is not shorter than the length the project has for it', async t => {
    const w = await world(t);
    const c = content(); c.materials.audios[0].duration = 6.5 * US;
    w.add(draft, c);
    const r = await w.run(AUDIO);
    assert.equal(pcm(r.file).length, 6.5 * RATE);
  });

  test('the camera\'s own tags stay on a video', async t => {
    const file = ff('tagged.mov', ...picture, '-i', wav, '-c:v', 'mpeg4', '-c:a', 'aac', '-movflags', 'use_metadata_tags', '-metadata', 'com.apple.quicktime.model=Made Up Camera');
    const w = await world(t, { vid: file });
    const r = await w.run(VIDEO);
    assert.match(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format_tags', r.file]).toString(), /Made Up Camera/);
  });

  for (const linked of ['Resources', 'Resources/mcp_denoise']) {
    test(`${linked} as a link: refused, nothing is written outside the project`, async t => {
      const w = await world(t);
      const outside = fs.mkdtempSync(path.join(dir, 'outside-'));
      fs.mkdirSync(path.dirname(w.file(linked)), { recursive: true });
      fs.rmSync(w.file(linked), { recursive: true, force: true });
      fs.symlinkSync(outside, w.file(linked), 'junction');
      await w.refuses('reduce_noise', { draft, segmentId: AUDIO }, /is a link or not a folder/);
      assert.deepEqual(fs.readdirSync(outside), []);
    });
  }

  test('a forged record can set only the fields the tool changes, as text', async t => {
    const w = await world(t);
    const c0 = content();
    Object.assign(c0.materials.audios[0], { type: 'music', music_id: 'M1' });
    w.add(draft, c0);
    const r = await w.run(AUDIO);
    fs.writeFileSync(`${r.file}.json`, JSON.stringify({ source: wav, strength: 1, materials: { 'MAT-AUDIO': { id: 'HIJACK', duration: 1, path: '/made/up', extra: { a: 1 }, music_id: { a: 1 }, type: 'music' } } }));
    await w.run(AUDIO, { restore: true });
    const c = await w.save();
    assert.deepEqual(c.materials.audios[0], { ...c0.materials.audios[0], music_id: '' });
  });

  test('a record that names another file, or that lies outside the drafts folder, is not believed', async t => {
    const w = await world(t);
    const r = await w.run(AUDIO);
    const other = ff('unrelated.wav', ...lav('sine=d=2'));
    fs.writeFileSync(`${r.file}.json`, JSON.stringify({ source: other, strength: 1 }));
    await w.refuses('reduce_noise', { draft, segmentId: AUDIO, restore: true }, /does not match/);
    const away = path.join(fs.mkdtempSync(path.join(dir, 'away-')), 'Resources', 'mcp_denoise');
    fs.mkdirSync(away, { recursive: true });
    const copy = path.join(away, path.basename(r.file));
    fs.copyFileSync(r.file, copy); fs.writeFileSync(`${copy}.json`, JSON.stringify({ source: wav, strength: 1 }));
    w.add(draft, content(copy));
    await w.call('discard', { draft });
    await w.refuses('reduce_noise', { draft, segmentId: AUDIO, restore: true }, /does not match/);
  });
});
