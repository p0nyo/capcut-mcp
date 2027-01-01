// capcut_match_color (CC-070): measured on synthetic clips with known looks. CapCut's slider scale is UNVERIFIED, so the checks are against the stated model
// (src/colormatch.js), rendered with ffmpeg: the measured difference to the reference must drop after the suggested sliders are applied to the picture.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup, media, findSegment, findMaterial } from './helpers/harness.js';
import { sampleContent } from './helpers/fixtures.js';
import { matchColor, readFrames, listFrames, chooseFrames, statsOf, applyModel, ffmpegFilter, distance, sampleRate } from '../src/colormatch.js';

const draft = 'Sample';
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-colormatch-')));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
// a scene with real spread (colour bars and gradients), then a look applied to it
const BASE = 'testsrc2=s=160x90:r=10:d=4,format=rgb24';
const clipFile = (name, vf = 'null') => { const f = path.join(dir, `${name}.mp4`); ff('-f', 'lavfi', '-i', BASE, '-vf', vf, '-c:v', 'mpeg4', '-q:v', '2', '-pix_fmt', 'yuv420p', f); return f; };
const imageFile = (name, vf = 'null') => { const f = path.join(dir, `${name}.png`); ff('-f', 'lavfi', '-i', BASE, '-vf', vf, '-frames:v', '1', f); return f; };
const V = (file, extra = {}) => ({ file, image: false, srcStartUs: 0, srcDurUs: 4e6, ...extra });
const LOOKS = {
  plain: 'null', dark: 'lutrgb=r=val*0.6:g=val*0.6:b=val*0.6', bright: 'lutrgb=r=clip(val*1.25+25\\,0\\,255):g=clip(val*1.25+25\\,0\\,255):b=clip(val*1.25+25\\,0\\,255)',
  warm: 'lutrgb=r=clip(val+30\\,0\\,255):b=clip(val-30\\,0\\,255)', cool: 'lutrgb=r=clip(val-30\\,0\\,255):b=clip(val+30\\,0\\,255)',
  grey: 'hue=s=0.2', dull: 'hue=s=0.6', vivid: 'hue=s=1.6', flat: 'lutrgb=r=val*0.5+64:g=val*0.5+64:b=val*0.5+64',
};
const files = {};
for (const [k, vf] of Object.entries(LOOKS)) files[k] = clipFile(k, vf);

// measured difference to the reference after the suggested sliders are rendered by ffmpeg onto the target
function renderedDistance(target, ref, suggested) {
  const refStats = statsOf(readFrames(ref.file, { startUs: ref.srcStartUs, durUs: ref.srcDurUs }));
  const t = readFrames(target.file, { startUs: target.srcStartUs, durUs: target.srcDurUs, vf: ffmpegFilter(suggested) });
  return distance(statsOf(t), refStats);
}
const lumaOf = (f, o) => statsOf(readFrames(f, o)).lumaMean * 255;
const lvl = i => 20 + 10 * i;
const unique = (name, ext, n, rate, extra = []) => {
  const f = path.join(dir, `${name}.${ext}`), seq = path.join(dir, `${name}-seq`); fs.mkdirSync(seq, { recursive: true });
  for (let i = 0; i < n; i++) ff('-f', 'lavfi', '-i', `color=c=0x${lvl(i).toString(16).padStart(2, '0').repeat(3)}:s=64x36`, '-frames:v', '1', path.join(seq, `f${String(i + 1).padStart(3, '0')}.png`));
  ff('-framerate', String(rate), '-i', path.join(seq, 'f%03d.png'), '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv444p', ...extra, f);
  return f;
};
const near = (v, i) => Math.abs(v - lvl(i)) < 4;
const match = (a, b) => matchColor(V(files[a]), V(files[b]));

describe('colour match: pure parts', () => {
  test('stats of known pictures', () => {
    const grey = new Uint8Array(3 * 100).fill(128), s = statsOf([grey]);
    assert.ok(Math.abs(s.lumaMean - 128 / 255) < 1e-9 && s.chroma === 0 && s.saturation === 0 && s.spread === 0);
    const red = new Uint8Array(300); for (let i = 0; i < 300; i += 3) red[i] = 255;
    const r = statsOf([red]);
    assert.ok(Math.abs(r.chroma - 1) < 1e-9 && Math.abs(r.saturation - 1) < 1e-9 && r.r === 1 && r.g === 0);
  });
  test('the sampling rate gives n slots over the used range', () => {
    assert.equal(sampleRate(6e6, 3), 0.5); assert.equal(sampleRate(0), 1);
  });
  test('the ffmpeg chain renders the same picture as the model', () => {
    const s = { brightness: 30, contrast: 40, saturation: -35, temperature: 25, tint: -20 };
    const src = readFrames(files.plain, { startUs: 1e6, durUs: 2e6 }), viaFf = readFrames(files.plain, { startUs: 1e6, durUs: 2e6, vf: ffmpegFilter(s) });
    const model = statsOf(applyModel(src, s), true), real = statsOf(viaFf);
    for (const k of ['lumaMean', 'spread', 'chroma', 'r', 'g', 'b']) assert.ok(Math.abs(model[k] - real[k]) < 0.02, `${k}: model ${model[k]} vs ffmpeg ${real[k]}`);
    const none = statsOf(applyModel(src, {}), true), orig = statsOf(src);
    for (const k of ['lumaMean', 'chroma', 'r', 'b']) assert.ok(Math.abs(none[k] - orig[k]) < 0.005);
  });
});

describe('colour match: measured clips', () => {
  test('a clip matched to itself suggests nothing', () => {
    const r = match('plain', 'plain');
    assert.deepEqual(r.suggested, {}); assert.equal(r.differenceBefore, 0); assert.equal(r.differenceAfter, 0);
  });
  test('dark target, bright reference: positive brightness, and the opposite', () => {
    const up = match('dark', 'bright'), down = match('bright', 'dark');
    assert.ok(up.suggested.brightness > 0, JSON.stringify(up.suggested)); assert.ok(down.suggested.brightness < 0, JSON.stringify(down.suggested));
  });
  test('warm vs cool: opposite temperature', () => {
    const a = match('warm', 'cool'), b = match('cool', 'warm');
    assert.ok(a.suggested.temperature < 0 && b.suggested.temperature > 0, JSON.stringify([a.suggested, b.suggested]));
  });
  test('tint follows the green-magenta difference', () => {
    const g = clipFile('green', 'lutrgb=g=clip(val+30\\,0\\,255)'), m = clipFile('magenta', 'lutrgb=g=clip(val-30\\,0\\,255)');
    assert.ok(matchColor(V(g), V(m)).suggested.tint > 0); assert.ok(matchColor(V(m), V(g)).suggested.tint < 0);
  });
  test('saturation and contrast follow the reference', () => {
    assert.ok(match('grey', 'vivid').suggested.saturation > 0); assert.ok(match('vivid', 'grey').suggested.saturation < 0);
    assert.ok(match('flat', 'plain').suggested.contrast > 0); assert.ok(match('plain', 'flat').suggested.contrast < 0);
  });
  for (const [a, b] of [['dark', 'bright'], ['bright', 'dark'], ['warm', 'cool'], ['cool', 'plain'], ['dull', 'plain'], ['flat', 'plain'], ['dark', 'warm']]) {
    test(`the difference drops: ${a} -> ${b} (predicted and rendered by ffmpeg)`, () => {
      const r = match(a, b);
      assert.ok(r.differenceBefore > 3, `the clips differ (${r.differenceBefore})`);
      assert.ok(r.differenceAfter < r.differenceBefore * 0.5, `predicted ${r.differenceBefore} -> ${r.differenceAfter}`);
      const real = renderedDistance(V(files[a]), V(files[b]), r.suggested);
      assert.ok(real < r.differenceBefore * 0.6, `rendered ${r.differenceBefore} -> ${real}`);
    });
  }
  test('a match beyond the slider range is clamped and still gets closer', () => {
    const r = match('grey', 'vivid');
    assert.equal(r.suggested.saturation, 100); assert.ok(r.differenceAfter < r.differenceBefore);
  });
  test('sliders are whole numbers inside -100..100; the used part of the file is what is measured', () => {
    const r = matchColor(V(files.dark), V(files.bright));
    for (const v of Object.values(r.suggested)) assert.ok(Number.isInteger(v) && Math.abs(v) <= 100 && v !== 0);
    assert.ok(r.framesMeasured.target >= 4 && r.framesMeasured.target <= 6);
    // a clip whose first half is dark and second half bright: the part used decides
    const mixed = path.join(dir, 'mixed.mp4');
    ff('-f', 'lavfi', '-i', `color=c=0x202020:s=160x90:r=10:d=2`, '-f', 'lavfi', '-i', `color=c=0xe0e0e0:s=160x90:r=10:d=2`, '-filter_complex', '[0][1]concat=n=2:v=1:a=0', '-c:v', 'mpeg4', '-q:v', '2', mixed);
    const first = matchColor(V(mixed, { srcDurUs: 1.5e6 }), V(files.plain)), second = matchColor(V(mixed, { srcStartUs: 2.4e6, srcDurUs: 1.5e6 }), V(files.plain));
    assert.ok(first.target.lumaMean < 0.2 && second.target.lumaMean > 0.8, JSON.stringify([first.target, second.target]));
  });
  // clips whose frames are flat greys of known level (30 fps), so what was measured can be compared with an independent value
  const greys = (name, levels, rate = 30) => {
    const f = path.join(dir, `${name}.mp4`), seq = path.join(dir, `${name}-frames`); fs.mkdirSync(seq, { recursive: true });
    levels.forEach((g, i) => ff('-f', 'lavfi', '-i', `color=c=0x${g.toString(16).padStart(2, '0').repeat(3)}:s=64x36`, '-frames:v', '1', path.join(seq, `f${String(i + 1).padStart(3, '0')}.png`)));
    ff('-framerate', String(rate), '-i', path.join(seq, 'f%03d.png'), '-c:v', 'libx264', '-qp', '0', '-pix_fmt', 'yuv444p', f);
    assert.equal(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', f]).toString().trim(), String(levels.length));
    return f;
  };
  test('short clips and ranges at the ends of a file are measured on the right frames', () => {
    const fr = 1e6 / 30;
    const one = greys('g1', [180]), two = greys('g2', [60, 200]), five = greys('g5', [40, 80, 120, 160, 200]);
    assert.ok(Math.abs(lumaOf(one, { startUs: 0, durUs: fr }) - 180) < 4);
    assert.ok(Math.abs(lumaOf(one, { startUs: 0, durUs: 5e6 }) - 180) < 4);
    assert.equal(readFrames(one, { startUs: 0, durUs: fr }).length >= 1, true);
    { const v = lumaOf(two, { startUs: 0, durUs: 2 * fr }); assert.ok(v > 100 && v < 175, `a two-frame clip: both frames count (${v})`); }
    assert.ok(Math.abs(lumaOf(two, { startUs: fr, durUs: fr }) - 200) < 4, 'the last frame only');
    assert.ok(Math.abs(lumaOf(two, { startUs: 0, durUs: fr / 4 }) - 60) < 4, 'a sub-frame range at 0 is frame 0');
    { const v = lumaOf(five, { startUs: 3 * fr, durUs: 2 * fr }); assert.ok(v >= 155 && v <= 205, `two frames at the end of the file (${v})`); }
    for (let k = 1; k <= 5; k++) assert.ok(readFrames(five, { startUs: 0, durUs: k * fr }).length >= 1, `${k} frames read`);
    const tail = greys('g30', Array.from({ length: 30 }, (_, i) => (i < 20 ? 50 : 220)));
    assert.ok(Math.abs(lumaOf(tail, { startUs: 20 * fr, durUs: 10 * fr }) - 220) < 6, 'the last 0.33 s of a 30 fps file');
    { const v = lumaOf(tail, { startUs: 0, durUs: 20 * fr }); assert.ok(Math.abs(v - 50) < 6, `the first 20 frames (${v})`); }
  });
  // flat clips with a unique level per frame in other containers / rates / GOPs
  test('frame choice is exact in mov 29.97, ts with a long GOP, whole-file and past-the-end ranges', () => {
    const mov = unique('u-mov', 'mov', 8, 30000 / 1001), ts = unique('u-ts', 'ts', 12, 25, ['-g', '600', '-bf', '2']);
    const fr = 1e6 * 1001 / 30000;
    assert.ok(near(lumaOf(mov, { startUs: Math.round(3 * fr + 1000), durUs: Math.round(fr * 0.5) }), 3), 'a one-frame range reads that frame, not the next');
    assert.ok(near(lumaOf(mov, { startUs: Math.round(7 * fr + 1000), durUs: Math.round(fr * 0.5) }), 7), 'the last frame');
    const whole = readFrames(mov, { startUs: 0, durUs: 8 * fr });
    assert.equal(whole.length, 6); assert.ok(near(statsOf([whole[0]]).lumaMean * 255, 0), 'slot 0 is frame 0');
    assert.ok(near(statsOf([whole[5]]).lumaMean * 255, 6), 'slot 5 (6/6 of 8 frames = frame 6)');
    assert.ok(near(lumaOf(ts, { startUs: 4e6 / 25 * 1 + 1000, durUs: 4e6 / 25 * 0.5 }), 4), 'ts, long GOP, mid-file one-frame range');
    assert.ok(near(lumaOf(ts, { startUs: 11 * 1e6 / 25 + 1000, durUs: 1e6 / 25 / 2 }), 11), 'ts last frame');
    assert.throws(() => readFrames(ts, { startUs: 5e6, durUs: 1e6 }), /no picture/, 'a range past the end is refused, not read from frame 0');
    assert.throws(() => readFrames(mov, { startUs: 8 * fr + 5e5, durUs: 1e5 }), /no picture/);
  });
  test('a part that starts between frames says so, and fewer distinct frames are reported honestly', () => {
    const mov = unique('u-note', 'mov', 5, 10);
    const fr = readFrames(mov, { startUs: 150000, durUs: 30000 });
    assert.equal(fr.distinct, 1); assert.ok(near(statsOf([fr[0]]).lumaMean * 255, 1));
    assert.ok(fr.notes.length >= 1 && /between frames/.test(fr.notes.join(' ')), JSON.stringify(fr.notes));
  });
  test('an image is measured as one picture', () => {
    const r = matchColor({ file: imageFile('img-dark', LOOKS.dark), image: true }, V(files.bright));
    assert.equal(r.framesMeasured.target, 1); assert.ok(r.suggested.brightness > 0);
  });
  test('a playlist disguised as a picture is refused', () => {
    const f = path.join(dir, 'fake.png'); fs.writeFileSync(f, `ffconcat version 1.0\nfile '${files.plain}'\n`);
    assert.throws(() => matchColor({ file: f, image: true }, V(files.plain)), /not an ordinary image or video/);
  });
});

// ffprobe / ffmpeg stand-ins on PATH: they run the real tool, but can log the arguments, fake the output, or break a call, so failure paths that real files rarely reach are checked
describe('colour match: frame picking guards', () => {
  const realOf = n => execFileSync('sh', ['-c', `command -v ${n}`]).toString().trim();
  const shim = (name, body) => {
    const d = fs.mkdtempSync(path.join(dir, 'shim-')), log = path.join(d, 'log');
    fs.writeFileSync(path.join(d, name), `#!/bin/sh\necho "$*" >> '${log}'\n${body}\n`, { mode: 0o755 });
    return { d, log, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []) };
  };
  const withPath = (d, fn) => { const old = process.env.PATH; process.env.PATH = `${d}:${old}`; try { return fn(); } finally { process.env.PATH = old; } };
  const fakeProbe = text => shim('ffprobe', `cat <<'EOF'\n${text}\nEOF`);
  const fr = (...t) => t.map((pts, i) => ({ pts, end: t[i + 1] ?? pts + 0.1 }));

  test('an AVI with B-frames has packets without a display time: refused, never measured on a wrong frame', () => {
    const f = path.join(dir, 'bframes.avi');
    ff('-f', 'lavfi', '-i', 'testsrc2=s=64x36:r=25:d=0.48', '-c:v', 'mpeg4', '-bf', '2', '-f', 'avi', f);
    const pts = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', f]).toString();
    assert.ok(/N\/A/.test(pts), 'the test file really has packets with no pts');
    assert.throws(() => listFrames(f), /without a display time/);
    assert.throws(() => readFrames(f, { startUs: 0, durUs: 4.8e5 }), /without a display time/);
    assert.throws(() => matchColor(V(f, { srcDurUs: 4.8e5 }), V(files.plain)), /without a display time/);
  });
  test('an ordinary mp4 with B-frames (out-of-order pts) is measured on the right frames', () => {
    const f = unique('u-bf', 'mp4', 8, 50, ['-bf', '2']);
    const fr50 = 1e6 / 50, v = lumaOf(f, { startUs: 5 * fr50 + 500, durUs: fr50 / 2 });
    assert.ok(near(v, 5), `frame 5 (${v})`);
  });
  test('a file whose start time is unknown is refused', () => {
    const f = path.join(dir, 'nostart.mpg');
    ff('-f', 'lavfi', '-i', 'testsrc2=s=64x36:r=25', '-frames:v', '1', '-c:v', 'mpeg2video', f);
    const r = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=start_time', '-of', 'csv=p=0', f]).toString().trim();
    if (r === 'N/A') assert.throws(() => listFrames(f), /no start time/);
    else assert.ok(listFrames(f).frames.length === 1);   // this ffmpeg reports a start time: nothing to refuse
  });
  test('packets are sorted by time, and two with the same time are refused', () => {
    const s = fakeProbe('0.08,0.04\n0.00,0.04\n0.04,0.04\n0.5'), got = withPath(s.d, () => listFrames('x.mp4'));
    assert.deepEqual(got.frames.map(f => f.pts), [0, 0.04, 0.08]); assert.equal(got.start, 0.5);
    assert.deepEqual(got.frames.map(f => f.end), [0.04, 0.08, 0.12]);
    const dup = fakeProbe('0.00,0.04\n0.04,0.04\n0.04,0.04\n0');
    assert.throws(() => withPath(dup.d, () => listFrames('x.mp4')), /same time/);
    const close = fakeProbe('0.04,0.04\n0.0400001,0.04\n0');
    assert.throws(() => withPath(close.d, () => listFrames('x.mp4')), /same time/);
    const empty = fakeProbe('0');
    assert.throws(() => withPath(empty.d, () => listFrames('x.mp4')), /no picture/);
  });
  test('the end of the last frame uses its duration, or the step before it, or its own time', () => {
    const a = withPath(fakeProbe('0.0,0.04\n0.04,N/A\n0').d, () => listFrames('x.mp4')).frames;
    assert.equal(a[1].end, 0.08);   // no duration: the step
    const b = withPath(fakeProbe('2.0,N/A\n0').d, () => listFrames('x.mp4')).frames;
    assert.equal(b[0].end, 2.0);    // a single frame of unknown length is shown for no time
    assert.throws(() => chooseFrames(b, 2.5, 3), /no picture/);
    assert.deepEqual(chooseFrames(b, 1.5, 2.5).picks, [0, 0, 0, 0, 0, 0]);
  });
  test('chooseFrames: each boundary', () => {
    const f = fr(0, 1, 2, 3, 4, 5, 6, 7);
    assert.throws(() => chooseFrames(fr(10, 11), 0, 5), /no picture/, 'frames all after the range end');
    assert.throws(() => chooseFrames(fr(0, 1), 5, 6), /no picture/, 'frames all before the range');
    assert.throws(() => chooseFrames([{ pts: 0, end: 1 }, { pts: 1, end: 2 }, { pts: 5, end: 6 }], 2, 5), /no picture/, 'a frame starting exactly at the range end is outside it');
    assert.deepEqual(chooseFrames(f, 0, 6).picks, [0, 1, 2, 3, 4, 5]);
    // a frame that starts a tiny amount after the slot start still counts as the slot's frame only within the tolerance (pts <= slot start + EPS)
    const sk = 1, eps = 2e-6, edge = fr(0, sk + eps, 2);
    assert.deepEqual(chooseFrames(edge, 0, 6, 6).picks.slice(0, 2), [0, 1], 'at the tolerance it is the frame of the slot');
    assert.deepEqual(chooseFrames(fr(0, sk + 2 * eps, 2), 0, 6, 6).picks.slice(0, 2), [0, 0], 'beyond the tolerance it is not');
    // the part starts inside a frame that began before it: that frame, with a note; a frame that ended exactly at the start is not used
    const mid = chooseFrames(fr(0, 1, 2), 1.5, 1.9, 2);
    assert.deepEqual(mid.picks, [1, 1]); assert.match(mid.notes.join(' '), /between frames/);
    const endsAtA = chooseFrames([{ pts: 0, end: 1 }, { pts: 1, end: 2 }], 1, 1.5, 2);
    assert.deepEqual(endsAtA.picks, [1, 1]); assert.equal(endsAtA.notes.length, 0);
    const shortEnd = chooseFrames([{ pts: 0, end: 1 }, { pts: 1.2, end: 2 }], 1, 1.5, 2);   // the frame before ended at 1 (= a): next frame
    assert.deepEqual(shortEnd.picks[0], 1);
  });
  test('chooseFrames refuses a NaN or missing start instead of taking frame 0', () => {
    for (const [a, b] of [[NaN, 1], [0, NaN], [undefined, 1], [0, undefined], [NaN, NaN]]) assert.throws(() => chooseFrames(fr(0, 1, 2), a, b), /no valid start or length/);
    assert.throws(() => readFrames(files.plain, { startUs: NaN, durUs: 1e6 }), /no valid start or length/);
  });
  test('an empty or negative used part is refused', () => {
    for (const durUs of [0, -5, NaN, undefined]) assert.throws(() => readFrames(files.plain, { startUs: 0, durUs }), /no length/);
  });
  test('the frames are read from 3 s before the first one chosen, and from the start when that comes back short', () => {
    const f = unique('u-seek', 'mp4', 8, 1);   // 1 frame per second: frame k at k s
    const real = realOf('ffmpeg'), pass = shim('ffmpeg', `exec '${real}' "$@"`);
    const got = withPath(pass.d, () => readFrames(f, { startUs: 6e6, durUs: 1.5e6, n: 2 }));
    assert.ok(near(statsOf([got[0]]).lumaMean * 255, 6));
    const c = pass.calls();
    assert.equal(c.length, 1); assert.match(c[0], /-ss 3\.000000 /, c[0]);
    // the seeking call returns nothing: the retry from the start gets the frames
    const flaky = shim('ffmpeg', `case "$*" in *" -ss "*) exit 0;; esac\nexec '${real}' "$@"`);
    const again = withPath(flaky.d, () => readFrames(f, { startUs: 6e6, durUs: 1.5e6, n: 2 }));
    assert.ok(near(statsOf([again[0]]).lumaMean * 255, 6));
    const fc = flaky.calls(); assert.equal(fc.length, 2); assert.ok(/ -ss /.test(fc[0]) && !/ -ss /.test(fc[1]), JSON.stringify(fc));
    // a first frame under 3 s into the file is read without a seek
    const early = shim('ffmpeg', `exec '${real}' "$@"`);
    withPath(early.d, () => readFrames(f, { startUs: 2e6, durUs: 1.5e6, n: 2 }));
    assert.ok(!/ -ss /.test(early.calls()[0]), early.calls()[0]);
  });
  test('when the wrong number of frames comes back both times, nothing is measured', () => {
    const f = unique('u-count', 'mp4', 8, 1), real = realOf('ffmpeg');
    // every call loses its last frame
    const lossy = shim('ffmpeg', `'${real}' "$@" | head -c 13824`);   // one 64x36x3 frame = 6912 bytes; two frames wanted, two sent... so send one
    const one = shim('ffmpeg', `'${real}' "$@" | head -c 6912`);
    assert.throws(() => withPath(one.d, () => readFrames(f, { startUs: 0, durUs: 8e6, n: 2 })), /could not be picked out exactly \(1 of 2 came back/);
    assert.equal(one.calls().length, 2, 'the retry happened before giving up');
    const ok = withPath(lossy.d, () => readFrames(f, { startUs: 0, durUs: 8e6, n: 2 }));
    assert.equal(ok.length, 2);
    // more frames than chosen is just as wrong
    const extra = shim('ffmpeg', `'${real}' "$@" | (cat; cat /dev/zero | head -c 6912)`);
    assert.throws(() => withPath(extra.d, () => readFrames(f, { startUs: 0, durUs: 8e6, n: 2 })), /could not be picked out exactly \(3 of 2/);
  });
});

describe('colour match: tool', () => {
  async function world(t) {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-cm-test-'))), cache = path.join(home, 'effect');
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    fs.mkdirSync(path.join(cache, '7501974767453474064', 'hashbundle'), { recursive: true });
    const w = await setup(t, { env: { CAPCUT_ASSET_CACHE_DIR: cache, TMPDIR: home, TEMP: home, TMP: home } });
    const c = sampleContent(media);
    c.materials.videos.find(m => m.id === 'MAT-VIDEO').path = files.dark;
    c.materials.videos.find(m => m.id === 'MAT-IMAGE').path = imageFile('ref-bright', LOOKS.bright);
    w.add(draft, c, {});
    return w;
  }
  const adjusts = (c, id = 'SEG-VIDEO') => findSegment(c, id).extra_material_refs.map(r => findMaterial(c, r)).filter(m => m && ['brightness', 'contrast', 'saturation', 'temperature', 'tone'].includes(m.type));
  test('report only changes nothing; apply writes ordinary adjustments and can be undone; dryRun changes nothing', async t => {
    const w = await world(t), disk = w.disk();
    const r = await w.call('match_color', { draft, segmentId: 'SEG-VIDEO', referenceSegmentId: 'SEG-IMAGE' });
    assert.equal(r.applied, false); assert.ok(r.suggested.brightness > 0); assert.ok(r.differenceAfter < r.differenceBefore); assert.match(r.limits, /UNVERIFIED/);
    assert.deepEqual(w.disk(), disk);
    const dry = await w.call('match_color', { draft, segmentId: 'SEG-VIDEO', referenceSegmentId: 'SEG-IMAGE', apply: true, dryRun: true });
    assert.equal(dry.applied, false); assert.ok(dry.wouldApply); assert.deepEqual(w.disk(), disk);
    const done = await w.call('match_color', { draft, segmentId: 'SEG-VIDEO', referenceSegmentId: 'SEG-IMAGE', apply: true });
    assert.equal(done.applied, true);
    const read = await w.call('adjust', { draft, segmentId: 'SEG-VIDEO', dryRun: true, settings: { brightness: r.suggested.brightness } });   // the same tool and names
    assert.ok(read);
    await w.call('save', { draft });
    const saved = w.content(), mine = adjusts(saved);
    const bri = mine.find(m => m.type === 'brightness');
    assert.ok(bri && Math.abs(bri.value * 100 - r.suggested.brightness) < 1e-6, JSON.stringify(mine.map(m => [m.type, m.value])));
    assert.equal(findSegment(saved, 'SEG-VIDEO').enable_adjust, true);
    assert.deepEqual(adjusts(saved, 'SEG-IMAGE'), []);   // the reference is untouched
    await w.call('undo', { draft });
  });
  test('undo after apply removes the sliders again', async t => {
    const w = await world(t);
    await w.call('match_color', { draft, segmentId: 'SEG-VIDEO', referenceSegmentId: 'SEG-IMAGE', apply: true });
    await w.call('undo', { draft });
    const saved = await w.save();
    assert.deepEqual(adjusts(saved), []);
  });
  test('the used part of the file (trim) is what the tool measures', async t => {
    const w = await world(t), mixed = path.join(dir, 'mixed2.mp4');
    ff('-f', 'lavfi', '-i', 'color=c=0x202020:s=160x90:r=10:d=2', '-f', 'lavfi', '-i', 'color=c=0xe0e0e0:s=160x90:r=10:d=2', '-filter_complex', '[0][1]concat=n=2:v=1:a=0', '-c:v', 'mpeg4', '-q:v', '2', mixed);
    const c = sampleContent(media);
    c.materials.videos.find(m => m.id === 'MAT-VIDEO').path = mixed;
    c.materials.videos.find(m => m.id === 'MAT-IMAGE').path = imageFile('ref-mid', LOOKS.plain);
    const seg = c.tracks.flatMap(x => x.segments).find(x => x.id === 'SEG-VIDEO');
    w.add(draft, c, {});
    const full = (a, b) => w.call('match_color', { draft, segmentId: 'SEG-VIDEO', referenceSegmentId: 'SEG-IMAGE' });
    seg.source_timerange = { start: 0, duration: 1.5e6 };
    w.add(draft, c, {}); const first = await full();
    seg.source_timerange = { start: 2.4e6, duration: 1.5e6 };
    w.add(draft, c, {}); const second = await full();
    assert.ok(first.target.lumaMean < 0.2 && second.target.lumaMean > 0.8, JSON.stringify([first.target, second.target]));
  });
  test('the target note counts only the sliders that would be overwritten', async t => {
    const w = await world(t);
    await w.call('adjust', { draft, segmentId: 'SEG-VIDEO', settings: { sharpen: 20 } });
    const r = await w.call('match_color', { draft, segmentId: 'SEG-VIDEO', referenceSegmentId: 'SEG-IMAGE' });
    assert.ok(!(r.notes || []).some(n => /already has/.test(n)), JSON.stringify(r.notes));
    await w.call('adjust', { draft, segmentId: 'SEG-VIDEO', settings: { brightness: 10 } });
    const r2 = await w.call('match_color', { draft, segmentId: 'SEG-VIDEO', referenceSegmentId: 'SEG-IMAGE' });
    assert.ok((r2.notes || []).some(n => /already has 1 adjustment/.test(n)), JSON.stringify(r2.notes));
  });
  test('refusals', async t => {
    const w = await world(t), a = { draft, segmentId: 'SEG-VIDEO', referenceSegmentId: 'SEG-IMAGE' }, disk = w.disk();
    await w.refuses('match_color', { ...a, referenceSegmentId: 'SEG-VIDEO' }, /same clip/);
    await w.refuses('match_color', { ...a, referenceSegmentId: 'SEG-TEXT' }, /text clip/);
    await w.refuses('match_color', { ...a, segmentId: 'SEG-AUDIO' }, /audio clip/);
    await w.refuses('match_color', { ...a, referenceSegmentId: 'NOPE' }, /not found/);
    fs.renameSync(files.dark, files.dark + '.gone');
    try { await w.refuses('match_color', a, /missing/); await w.refuses('match_color', { ...a, apply: true }, /missing/); }
    finally { fs.renameSync(files.dark + '.gone', files.dark); }
    assert.deepEqual(w.disk(), disk);
  });
});
