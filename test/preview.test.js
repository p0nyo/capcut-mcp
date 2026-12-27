// capcut_preview and capcut_preview_frame (CC-008). Synthetic flat-colour media made with ffmpeg; the colour at sampled times is read back by decoding the result.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { setup } from './helpers/harness.js';
import { US } from './helpers/fixtures.js';
import { makePreview, PREVIEW } from '../src/preview.js';

const draft = 'Sample';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-test-'));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));
const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a]);
const lav = (src, out, ...rest) => ff('-f', 'lavfi', '-i', src, ...rest, out);
// 4 s, red / green / blue / white for one second each, no sound
const colors = path.join(work, 'colors.mp4');
ff('-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=25:d=1', '-f', 'lavfi', '-i', 'color=c=green:s=320x180:r=25:d=1', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:r=25:d=1', '-f', 'lavfi', '-i', 'color=c=white:s=320x180:r=25:d=1',
  '-filter_complex', '[0][1][2][3]concat=n=4:v=1:a=0', '-pix_fmt', 'yuv420p', colors);
// 4 s with a 440 Hz tone in the sound
const toned = path.join(work, 'toned.mp4');
ff('-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=25:d=4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-shortest', '-pix_fmt', 'yuv420p', toned);
const tone = path.join(work, 'tone.wav'); lav('sine=frequency=440:duration=4', tone);
// 2 s of tone, then 2 s of silence
const toneSilence = path.join(work, 'tone-silence.wav');
ff('-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=2', '-filter_complex', '[0][1]concat=n=2:v=0:a=1', toneSilence);
const yellow = path.join(work, 'yellow.png'); lav('color=c=yellow:s=64x48', yellow, '-frames:v', '1');
const cyan = path.join(work, 'cyan.png'); lav('color=c=0x00ffff:s=64x48', cyan, '-frames:v', '1');
const hHalves = path.join(work, 'h-halves.png');   // left yellow, right cyan
ff('-f', 'lavfi', '-i', 'color=c=yellow:s=32x48', '-f', 'lavfi', '-i', 'color=c=0x00ffff:s=32x48', '-filter_complex', 'hstack', '-frames:v', '1', hHalves);
const vHalves = path.join(work, 'v-halves.png');   // top yellow, bottom cyan
ff('-f', 'lavfi', '-i', 'color=c=yellow:s=64x24', '-f', 'lavfi', '-i', 'color=c=0x00ffff:s=64x24', '-filter_complex', 'vstack', '-frames:v', '1', vHalves);
const fontFile = ['/System/Library/Fonts/Supplemental/Arial.ttf', '/Library/Fonts/Arial.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/dejavu/DejaVuSans.ttf'].find(f => fs.existsSync(f));

// ---- reading results back ----
const probe = f => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', f]));
const durationOf = f => Number(probe(f).format.duration);
const hasAudioStream = f => probe(f).streams.some(s => s.codec_type === 'audio');
// colour at (x, y) of the video at t seconds (or of a png), each channel rounded to 0 / 128 / 255
const near = v => (v < 64 ? 0 : v < 192 ? 128 : 255);
const pixel = (f, t, x, y) => [...execFileSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', f, '-vf', `crop=4:4:${x}:${y},scale=1:1`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])].map(near);
const raw = (f, t, x, y) => [...execFileSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', f, '-vf', `crop=4:4:${x}:${y},scale=1:1`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])];
const R = [255, 0, 0], G = [0, 128, 0], B = [0, 0, 255], W = [255, 255, 255], K = [0, 0, 0], Y = [255, 255, 0], C = [0, 255, 255], GREY = [128, 128, 128];
// loudest sample (dB) of `len` s from `from`
const volume = (f, from, len) => {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-ss', String(from), '-t', String(len), '-i', f, '-vn', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  const m = /max_volume: (-?[\d.]+) dB/.exec(r.stderr);
  return m ? Number(m[1]) : -Infinity;
};

// ---- projects (canvas 640x360; a preview of width 320 is 320x180, so one canvas pixel is half an output pixel) ----
const range = (start, duration) => ({ start: Math.round(start * US), duration: Math.round(duration * US) });
const clip = (over = {}) => ({ alpha: 1, flip: { horizontal: false, vertical: false }, rotation: 0, scale: { x: 1, y: 1 }, transform: { x: 0, y: 0 }, ...over });
const seg = (id, material_id, extra, over) => ({ id, material_id, extra_material_refs: extra, speed: 1, volume: 1, visible: true, clip: clip(), common_keyframes: [], render_index: 0, track_render_index: 0, ...over });
const track = (id, type, segments, attribute = 0) => ({ id, type, attribute, flag: 0, is_default_name: true, name: '', segments });
const vmat = (id, file, type = 'video', w = 320, h = 180) => ({ id, type, path: file, material_name: path.basename(file), width: w, height: h, duration: 4 * US });
const text = (id, str, size = 15, color = [1, 1, 1], extra = {}, style = {}) => ({ id, type: 'text', ...extra, content: JSON.stringify({ text: str, styles: [{ range: [0, str.length], size, fill: { content: { solid: { color } } }, ...style }] }) });
// bright (gray > 200) area of a 320x180 png: { n, x0, x1 }
const lit = f => {
  const px = execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-vf', 'scale=320:180', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
  let n = 0, x0 = 1e9, x1 = -1; px.forEach((v, i) => { if (v > 200) { n++; x0 = Math.min(x0, i % 320); x1 = Math.max(x1, i % 320); } });
  return { n, x0, x1, width: x1 - x0 + 1 };
};

function project({ tracks, videos = [], audios = [], texts = [], extra = {}, duration = 4, canvas = { ratio: '16:9', width: 640, height: 360 } }) {
  return {
    id: 'TIMELINE-MAIN', name: '', version: 360000, fps: 30, duration: duration * US, canvas_config: canvas,
    materials: { videos, audios, texts, speeds: [{ id: 'SP-1', type: 'speed', speed: 1 }, { id: 'SP-2', type: 'speed', speed: 2 }], ...extra }, tracks,
  };
}
const preview = (w, a) => w.call('preview', { draft, outPath: path.join(work, `out-${Math.random().toString(36).slice(2)}.mp4`), width: 320, ...a });
const frame = (w, a) => w.call('preview_frame', { draft, outPath: path.join(work, `fr-${Math.random().toString(36).slice(2)}.png`), width: 320, ...a });
const names = r => r.notShown.map(x => x.feature);
const find = (r, feature) => r.notShown.find(x => x.feature === feature);

for (const style of ['mac', 'windows']) describe(`preview: ${style} project`, () => {
  // the faked Windows platform of the test server reads its temp folder from TEMP, so all three are set
  const tmpEnv = dir => ({ TMPDIR: dir, TEMP: dir, TMP: dir });
  const make = async (t, content, opts = {}) => { const w = await setup(t, { style, env: tmpEnv(opts.tmp || work), ...opts, ...(opts.tmp && { tmp: undefined }) }); w.add(draft, content); return w; };

  test('length matches the range within one frame (and a range past the end is cut to it)', async t => {
    const w = await make(t, project({ videos: [vmat('M1', colors)], tracks: [track('T1', 'video', [seg('S1', 'M1', ['SP-1'], { target_timerange: range(0, 4), source_timerange: range(0, 4) })])] }));
    for (const [from, to] of [[0, 4], [0.5, 2], [0.2, 1.01], [1.3, 3.9], [0, 0.07]]) {
      const r = await preview(w, { fromSec: from, toSec: to });
      assert.ok(Math.abs(r.durationSec - (to - from)) <= 1 / 15 + 1e-9, `${from}-${to}: ${r.durationSec}`);
      const real = durationOf(r.path), video = probe(r.path).streams.find(s => s.codec_type === 'video');
      assert.ok(Math.abs(real - (to - from)) <= 1 / 15 + 1e-6, `${from}-${to}: file ${real}`);
      assert.deepEqual([video.width, video.height, video.r_frame_rate], [320, 180, '15/1']);
    }
    const r = await preview(w, { fromSec: 3, toSec: 9 });
    assert.equal(r.clampedToTimelineEnd, true); assert.ok(Math.abs(durationOf(r.path) - 1) <= 1 / 15 + 1e-6);
  });

  test('trim offsets, speed, gaps and clip order give the right colour at sampled times', async t => {
    const w = await make(t, project({
      videos: [vmat('M1', colors), vmat('M2', colors)],
      tracks: [track('T1', 'video', [
        // timeline 0-2 plays source 1-3 s (green then blue) at normal speed
        seg('A', 'M1', ['SP-1'], { target_timerange: range(0, 2), source_timerange: range(1, 2) }),
        // 3-4 s: source 0-2 at 2x (red then green), a gap from 2 to 3
        seg('B', 'M2', ['SP-2'], { target_timerange: range(3, 1), source_timerange: range(0, 2), speed: 2 }),
      ])],
    }));
    const r = await preview(w, { fromSec: 0, toSec: 4 });
    assert.ok(Math.abs(durationOf(r.path) - 4) <= 1 / 15 + 1e-6);
    const at = t => pixel(r.path, t, 150, 80);
    assert.deepEqual([at(0.2), at(0.9), at(1.2), at(1.8)], [G, G, B, B], 'trim: source starts at 1 s');
    assert.deepEqual([at(2.2), at(2.8)], [K, K], 'gap is black');
    assert.deepEqual([at(3.2), at(3.8)], [R, G], '2x speed: the clip shows 2 s of source in 1 s (red, then green)');
    // a window that starts inside a clip seeks into it: 1.2 s of the timeline is source 2.2 s (blue)
    const part = await preview(w, { fromSec: 1.2, toSec: 2.5 });
    assert.deepEqual([pixel(part.path, 0.1, 150, 80), pixel(part.path, 1.1, 150, 80)], [B, K]);
    // the still frame agrees
    for (const [sec, want] of [[0.5, G], [1.5, B], [2.5, K], [3.25, R], [3.75, G]]) assert.deepEqual(pixel((await frame(w, { atSec: sec })).path, 0, 150, 80), want, `frame at ${sec}`);
  });

  test('layer order, position, scale, rotation, flip and opacity', async t => {
    const w = await make(t, project({
      videos: [vmat('M1', colors), vmat('Y', yellow, 'photo', 64, 48), vmat('C', cyan, 'photo', 64, 48)],
      tracks: [
        track('T1', 'video', [seg('BASE', 'M1', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1) })]),   // red, full canvas
        track('T2', 'video', [seg('YEL', 'Y', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1), clip: clip({ scale: { x: 0.5, y: 0.5 } }) })]),   // 1/2 of the fitted size, centred
        track('T3', 'video', [seg('CYAN', 'C', ['SP-1'], { target_timerange: range(0.5, 0.5), source_timerange: range(0, 0.5), clip: clip({ scale: { x: 0.25, y: 0.25 }, transform: { x: 0.5, y: 0.5 } }) })]),   // right and up of centre
      ],
    }));
    const r = await preview(w, { fromSec: 0, toSec: 1 });
    // fitted image: 64x48 in 640x360 canvas -> 480x360; at 0.5 -> 240x180 -> 120x90 in a 320x180 picture (centre 160,90)
    assert.deepEqual([pixel(r.path, 0.2, 160, 90), pixel(r.path, 0.2, 20, 20), pixel(r.path, 0.2, 110, 90), pixel(r.path, 0.2, 30, 90)], [Y, R, Y, R], 'track order: image above video; the red clip fills the rest');
    // cyan: 480x360*0.25 = 120x90 canvas = 60x45 picture, centre at x = 160+0.5*160 = 240, y = 90-0.5*90 = 45; appears at 0.5 s
    assert.deepEqual([pixel(r.path, 0.2, 240, 45), pixel(r.path, 0.8, 240, 45), pixel(r.path, 0.8, 120, 20)], [R, C, R], 'cyan is not there before 0.5 s, then on top at its position');
    // clip order inside a project with the tracks swapped: the first track is drawn first (lowest)
    const w2 = await make(t, project({
      videos: [vmat('Y', yellow, 'photo', 64, 48), vmat('C', cyan, 'photo', 64, 48)],
      tracks: [track('T1', 'video', [seg('YEL', 'Y', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1) })]), track('T2', 'video', [seg('CYAN', 'C', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1) })])],
    }));
    assert.deepEqual(pixel((await frame(w2, { atSec: 0.5 })).path, 0, 160, 90), C);
    // rotation 90 of a wide bar: 480x360 image at scale (0.5, 0.2) -> 240x72 canvas, 120x36 picture; rotated it is 36 wide and 120 tall
    const w3 = await make(t, project({ videos: [vmat('Y', yellow, 'photo', 64, 48)], tracks: [track('T1', 'video', [seg('YEL', 'Y', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1), clip: clip({ scale: { x: 0.5, y: 0.2 }, rotation: 90 }) })])] }));
    const rot = (await frame(w3, { atSec: 0.5 })).path;
    assert.deepEqual([pixel(rot, 0, 160, 90 + 45), pixel(rot, 0, 160 + 45, 90)], [Y, K], 'rotated by 90: tall, not wide');
    const w3b = await make(t, project({ videos: [vmat('Y', yellow, 'photo', 64, 48)], tracks: [track('T1', 'video', [seg('YEL', 'Y', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1), clip: clip({ scale: { x: 0.5, y: 0.2 } }) })])] }));
    const flat = (await frame(w3b, { atSec: 0.5 })).path;
    assert.deepEqual([pixel(flat, 0, 160 + 45, 90), pixel(flat, 0, 160, 90 + 45)], [Y, K], 'unrotated: wide, not tall');
    // flip: a half-and-half image (left yellow, right cyan) flipped horizontally swaps the halves
    const halves = path.join(work, 'halves.png');
    ff('-f', 'lavfi', '-i', 'color=c=yellow:s=32x48', '-f', 'lavfi', '-i', 'color=c=0x00ffff:s=32x48', '-filter_complex', 'hstack', '-frames:v', '1', halves);
    for (const [flip, want] of [[false, [Y, C]], [true, [C, Y]]]) {
      const w4 = await make(t, project({ videos: [vmat('H', halves, 'photo', 64, 48)], tracks: [track('T1', 'video', [seg('H', 'H', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1), clip: clip({ flip: { horizontal: flip, vertical: false } }) })])] }));
      const p = (await frame(w4, { atSec: 0.5 })).path;
      assert.deepEqual([pixel(p, 0, 100, 90), pixel(p, 0, 220, 90)], want, `flip ${flip}`);
    }
    // opacity 0.5 of red over black is about half
    const w5 = await make(t, project({ videos: [vmat('M1', colors)], tracks: [track('T1', 'video', [seg('A', 'M1', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1), clip: clip({ alpha: 0.5 }) })])] }));
    const [rr, gg, bb] = raw((await frame(w5, { atSec: 0.5 })).path, 0, 150, 80);
    assert.ok(rr > 100 && rr < 160 && gg < 30 && bb < 30, `half-transparent red over black: ${[rr, gg, bb]}`);
  });

  test('crop keeps the chosen part of the picture', async t => {
    const halves = path.join(work, 'halves2.png');
    ff('-f', 'lavfi', '-i', 'color=c=yellow:s=32x48', '-f', 'lavfi', '-i', 'color=c=0x00ffff:s=32x48', '-filter_complex', 'hstack', '-frames:v', '1', halves);
    const m = vmat('H', halves, 'photo', 64, 48);
    m.crop = { upper_left_x: 0.5, upper_left_y: 0, upper_right_x: 1, upper_right_y: 0, lower_left_x: 0.5, lower_left_y: 1, lower_right_x: 1, lower_right_y: 1 };   // right half only
    const w = await make(t, project({ videos: [m], tracks: [track('T1', 'video', [seg('H', 'H', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1) })])] }));
    const r = await frame(w, { atSec: 0.5 });
    assert.deepEqual([pixel(r.path, 0, 110, 90), pixel(r.path, 0, 210, 90), pixel(r.path, 0, 60, 90)], [C, C, K]);
    assert.ok(!names(r).includes('non-rectangular crop'));
  });

  test('text is drawn only while its clip plays (or as a box), and is listed as approximate', async t => {
    const w = await make(t, project({ texts: [text('TX', 'MMMMMMMM', 30)], tracks: [track('T1', 'text', [seg('TXT', 'TX', [], { target_timerange: range(1, 1), source_timerange: null, clip: clip() })])] }));
    const r = await preview(w, { fromSec: 0, toSec: 3 });
    const lit = t => Math.max(...execFileSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', r.path, '-vf', 'crop=240:60:40:60', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'])) > 200;
    assert.equal(lit(0.5), false, 'before the text');
    assert.equal(lit(1.5), true, 'text on screen');
    assert.equal(lit(2.5), false, 'after the text');
    assert.ok(names(r).includes('text fonts and styling'));
    assert.deepEqual(find(r, 'text fonts and styling').segmentIds, ['TXT']);
  });

  test('sound: present only where something plays, volume and fades follow the clip, a silent video adds none', async t => {
    const w = await make(t, project({
      videos: [vmat('M1', colors), vmat('M2', toned)], audios: [{ id: 'AU', type: 'music', path: tone, name: 'tone', duration: 4 * US }],
      extra: { audio_fades: [{ id: 'FD', type: 'audio_fade', fade_in_duration: 1 * US, fade_out_duration: 0 }] },
      tracks: [
        track('T1', 'video', [seg('SILENT', 'M1', ['SP-1'], { target_timerange: range(0, 2), source_timerange: range(0, 2) }), seg('LOUD', 'M2', ['SP-1'], { target_timerange: range(2, 1), source_timerange: range(0, 1) })]),
        track('T2', 'audio', [seg('MUSIC', 'AU', ['SP-1', 'FD'], { target_timerange: range(4, 1), source_timerange: range(0, 1), volume: 1, clip: null })]),
      ],
      duration: 5,
    }));
    const silent = await preview(w, { fromSec: 0, toSec: 1.5 });
    assert.equal(silent.hasAudio, false); assert.equal(hasAudioStream(silent.path), false, 'no sound anywhere in the range: no audio stream');
    const loud = await preview(w, { fromSec: 1, toSec: 3 });
    assert.equal(loud.hasAudio, true); assert.equal(hasAudioStream(loud.path), true);
    assert.ok(volume(loud.path, 0, 0.9) < -60, 'the silent video is silent');
    assert.ok(volume(loud.path, 1.1, 0.8) > -30, 'the clip with sound is audible');
    assert.ok(Math.abs(durationOf(loud.path) - 2) <= 1 / 15 + 1e-6);
    // an audio clip with a 1 s fade-in: quiet at first, full later
    const fade = await preview(w, { fromSec: 4, toSec: 5 });
    const early = volume(fade.path, 0, 0.15), late = volume(fade.path, 0.8, 0.2);
    assert.ok(late - early > 8, `fade-in: ${early} dB at the start, ${late} dB at the end`);
    // volume 0.5 is about 6 dB lower; volume 0 is silent (and not even a stream)
    const mk = vol => make(t, project({ audios: [{ id: 'AU', type: 'music', path: tone, name: 'tone', duration: 4 * US }], tracks: [track('T2', 'audio', [seg('MUSIC', 'AU', ['SP-1'], { target_timerange: range(0, 2), source_timerange: range(0, 2), volume: vol, clip: null })])], duration: 2 }));
    const full = volume((await preview(await mk(1), { fromSec: 0, toSec: 1 })).path, 0.2, 0.5), half = volume((await preview(await mk(0.5), { fromSec: 0, toSec: 1 })).path, 0.2, 0.5);
    assert.ok(Math.abs((full - half) - 6) < 1.5, `${full} vs ${half}`);
    assert.equal((await preview(await mk(0), { fromSec: 0, toSec: 1 })).hasAudio, false);
    // a still frame never has sound; a track with 'muted' video sound is skipped
    assert.equal(hasAudioStream((await frame(w, { atSec: 2.5 })).path), false);
    const muted = await make(t, project({ videos: [vmat('M2', toned)], tracks: [track('T1', 'video', [seg('LOUD', 'M2', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1) })], 1)], duration: 1 }));
    assert.equal((await preview(muted, { fromSec: 0, toSec: 1 })).hasAudio, false);
  });

  test('what it cannot show is listed with clip ids; missing media is a grey box and listed', async t => {
    const w = await make(t, project({
      videos: [vmat('M1', colors), vmat('GONE', path.join(work, 'does-not-exist.mp4'))],
      extra: {
        effects: [{ id: 'FX', type: 'sharpen', name: 'Invented Sharpen' }, { id: 'MIX', type: 'mix_mode', name: 'Multiply' }], transitions: [{ id: 'TR', type: 'transition', name: 'Invented Dissolve' }],
        masks: [{ id: 'MK', type: 'mask', name: 'Circle' }], material_animations: [{ id: 'AN', type: 'sticker_animation', animations: [{ type: 'in', name: 'x', duration: 5e5 }] }],
        speeds: [{ id: 'SP-1', type: 'speed', speed: 1 }, { id: 'SP-C', type: 'speed', speed: 1, curve_speed: { name: 'x', speed_points: [] } }],
        chromas: [{ id: 'CH', type: 'chroma' }], drafts: [{ id: 'DR', type: 'combination' }], mystery: [{ id: 'MY', type: 'odd', name: 'Odd' }], stickers: [{ id: 'ST', type: 'sticker' }],
      },
      tracks: [
        track('T1', 'video', [
          seg('FULL', 'M1', ['SP-C', 'FX', 'MIX', 'TR', 'MK', 'AN', 'CH', 'MY'], { target_timerange: range(0, 1), source_timerange: range(0, 1), common_keyframes: [{ property_type: 'KFTypePositionX', keyframe_list: [{ time_offset: 0, values: [0] }] }], reverse: true }),
          seg('LOST', 'GONE', ['SP-1'], { target_timerange: range(1, 1), source_timerange: range(0, 1) }),
          seg('COMP', 'DR', [], { target_timerange: range(2, 1), source_timerange: range(0, 1) }),
          seg('HIDDEN', 'M1', ['SP-1'], { target_timerange: range(3, 1), source_timerange: range(0, 1), visible: false }),
        ]),
        track('T2', 'sticker', [seg('STK', 'ST', [], { target_timerange: range(0, 1), source_timerange: null })]),
        track('T3', 'effect', [seg('EFT', 'FX', [], { target_timerange: range(0, 1), source_timerange: null })]),
        track('T4', 'adjust', [seg('ADJ', 'FX', [], { target_timerange: range(0, 1), source_timerange: null })]),
        track('T5', 'filter', [seg('FLT', 'FX', [], { target_timerange: range(0, 1), source_timerange: null })]),
      ],
    }));
    const r = await preview(w, { fromSec: 0, toSec: 4 });
    const ids = f => find(r, f)?.segmentIds;
    assert.deepEqual(ids('effects')?.sort(), ['EFT', 'FULL']);
    for (const [feature, id] of [['transitions', 'FULL'], ['masks', 'FULL'], ['animations', 'FULL'], ['chroma key', 'FULL'], ['keyframes', 'FULL'], ['speed curves', 'FULL'], ['reverse playback', 'FULL'], ['blend modes', 'FULL'], ['other: mystery', 'FULL'],
      ['stickers', 'STK'], ['adjustment layers', 'ADJ'], ['filters', 'FLT'], ['compound clips', 'COMP'], ['missing media (grey box)', 'LOST']]) assert.deepEqual(ids(feature), [id], feature);
    assert.match(r.notes.join(' '), /HIDDEN/);
    assert.equal(find(r, 'blend modes').note, 'drawn with normal blending');
    // the missing clip is a grey box; the hidden one leaves black; the compound clip leaves black
    assert.deepEqual([pixel(r.path, 1.5, 150, 80), pixel(r.path, 2.5, 150, 80), pixel(r.path, 3.5, 150, 80)], [GREY, K, K]);
  });

  test('the draft is never written, CapCut may be open, unsaved edits are shown and said so', async t => {
    const w = await make(t, project({ videos: [vmat('M1', colors)], tracks: [track('T1', 'video', [seg('A', 'M1', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1) }), seg('B', 'M1', ['SP-1'], { target_timerange: range(1, 1), source_timerange: range(1, 1) })])], duration: 2 }));
    w.setCapCut('open');
    const before = w.disk();
    const r = await frame(w, { atSec: 0.5 });
    assert.deepEqual(pixel(r.path, 0, 150, 80), R);
    assert.equal(r.unsavedEdits, undefined);
    await preview(w, { fromSec: 0, toSec: 1 });
    assert.deepEqual(w.disk(), before, 'no file of the drafts folder changed or appeared');
    w.setCapCut('closed');
    await w.call('delete_segment', { draft, segmentId: 'A' });
    const after = await frame(w, { atSec: 0.5 });
    assert.equal(after.unsavedEdits, true);
    assert.deepEqual(pixel(after.path, 0, 150, 80), K, 'the unsaved delete shows');
  });

  test('output places: default folder, never inside a project, never replacing a file, no temporary files left', async t => {
    const tmp = fs.mkdtempSync(path.join(work, 'tmpdir-'));
    const w = await make(t, project({ videos: [vmat('M1', colors)], tracks: [track('T1', 'video', [seg('A', 'M1', ['SP-1'], { target_timerange: range(0, 2), source_timerange: range(0, 2) })])], duration: 2 }), { tmp });
    const home = path.dirname(w.drafts);
    const d = await w.call('preview', { draft, fromSec: 0, toSec: 1, width: 160 });
    assert.equal(path.dirname(d.path), path.join(fs.realpathSync(home), '.capcut-mcp', 'previews'));
    assert.ok(fs.existsSync(d.path));
    const d2 = await w.call('preview', { draft, fromSec: 0, toSec: 1, width: 160 });
    assert.notEqual(d2.path, d.path, 'same request, new name');
    assert.ok(fs.existsSync(d.path) && fs.existsSync(d2.path));
    // an existing file is kept
    const mine = path.join(work, `mine-${style}.mp4`); fs.writeFileSync(mine, 'KEEP');
    const r = await w.call('preview', { draft, fromSec: 0, toSec: 1, outPath: mine });
    assert.equal(fs.readFileSync(mine, 'utf8'), 'KEEP'); assert.equal(r.path, path.join(fs.realpathSync(work), `mine-${style} (2).mp4`));
    // refusals: inside the drafts folder or a project, relative, wrong extension, missing folder
    await w.refuses('preview', { draft, fromSec: 0, toSec: 1, outPath: path.join(w.drafts, 'out.mp4') }, /drafts folder or project/);
    await w.refuses('preview', { draft, fromSec: 0, toSec: 1, outPath: path.join(w.dir(), 'out.mp4') }, /drafts folder or project/);
    await w.refuses('preview_frame', { draft, atSec: 0, outPath: path.join(w.dir(), 'sub', 'out.png') }, /does not exist/);
    await w.refuses('preview', { draft, fromSec: 0, toSec: 1, outPath: 'out.mp4' }, /absolute/);
    await w.refuses('preview', { draft, fromSec: 0, toSec: 1, outPath: path.join(work, 'x.png') }, /\.mp4/);
    await w.refuses('preview_frame', { draft, atSec: 0, outPath: path.join(work, 'x.mp4') }, /\.png/);
    await w.refuses('preview', { draft, fromSec: 0, toSec: 1, outPath: path.join(work, 'nope', 'x.mp4') }, /does not exist/);
    // limits and bad ranges
    await w.refuses('preview', { draft, fromSec: 1, toSec: 1 }, /greater than/);
    await w.refuses('preview', { draft, fromSec: 5, toSec: 6 }, /past the end|at or past/);
    await w.refuses('preview', { draft, fromSec: 0, toSec: 1, width: 641 }, /width|640|too_big|less than/i);
    await w.refuses('preview_frame', { draft, atSec: 99 }, /past the end/);
    // nothing is left behind in the output folder or the temp folder
    const left = [...fs.readdirSync(path.dirname(d.path)), ...fs.readdirSync(work)].filter(f => f.startsWith('.preview-') || f.endsWith('.part'));
    assert.deepEqual(left, []);
    assert.deepEqual(fs.readdirSync(tmp), [], 'the work folder is removed after a success');
    // ... and after a failure (too many clips on screen)
    const many = project({ videos: [vmat('M1', colors)], tracks: Array.from({ length: 41 }, (_, i) => track(`T${i}`, 'video', [seg(`S${i}`, 'M1', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1) })])), duration: 1 });
    const w2 = await make(t, many, { tmp });
    await w2.refuses('preview', { draft, fromSec: 0, toSec: 1, outPath: path.join(work, 'many.mp4') }, /more than 40/);
    assert.deepEqual(fs.readdirSync(tmp), [], 'the work folder is removed after a failure');
    assert.ok(!fs.existsSync(path.join(work, 'many.mp4')));
    // 60 s cap
    const long = await make(t, project({ videos: [vmat('M1', colors)], tracks: [track('T1', 'video', [seg('A', 'M1', ['SP-1'], { target_timerange: range(0, 100), source_timerange: range(0, 4) })])], duration: 100 }));
    await long.refuses('preview', { draft, fromSec: 0, toSec: 61 }, /at most 60/);
    assert.equal((await preview(long, { fromSec: 10, toSec: 12 })).frames, 30);
  });

  test('audio fades follow the timeline at any speed and from any start of the range', async t => {
    const mk = (speed, ref) => make(t, project({
      audios: [{ id: 'AU', type: 'music', path: tone, name: 'tone', duration: 4 * US }],
      extra: { audio_fades: [{ id: 'FD', type: 'audio_fade', fade_in_duration: 0, fade_out_duration: 1 * US }] },
      tracks: [track('T2', 'audio', [seg('MUSIC', 'AU', [ref, 'FD'], { target_timerange: range(0, 2), source_timerange: range(0, 2 * speed), speed, volume: 1, clip: null })])], duration: 2,
    }));
    for (const speed of [1, 2]) {
      const w = await mk(speed, speed === 1 ? 'SP-1' : 'SP-2');
      for (const from of [0, 1, 1.5]) {
        const r = await preview(w, { fromSec: from, toSec: 2 });
        const len = 2 - from, head = volume(r.path, 0, 0.2), tail = volume(r.path, len - 0.07, 0.05);
        assert.ok(tail < -35, `speed ${speed}, from ${from}: the last 50 ms of a 1 s fade-out are almost silent, got ${tail} dB`);
        if (from <= 1) assert.ok(head - tail > 15 && head > -25, `speed ${speed}, from ${from}: ${head} dB at the start of the range against ${tail} dB at its end`);
      }
    }
  });

  test('text: percent signs, braces, backslashes and quotes are shown as typed and never run as filter options', async t => {
    const one = async (str, extra = {}, size = 30) => {
      const w = await make(t, project({ texts: [text('TX', str, size, undefined, extra.mat)], tracks: [track('T1', 'text', [seg('TXT', 'TX', [], { target_timerange: range(0, 1), source_timerange: null, clip: clip() })])], duration: 1 }));
      return frame(w, { atSec: 0.5 });
    };
    assert.ok(lit((await one('50% done')).path).n > 100, 'a literal % shows');
    assert.ok(lit((await one('%{eif\\:5\\:d}')).path).width > 100, '%{...} is not expanded (an expanded one would be a single digit)');
    assert.ok(lit((await one('a\\b\\\\c\\n')).path).n > 100, 'backslashes show');
    const inj = await one("x',drawbox=x=0:y=0:w=400:h=400:color=white:t=fill,drawtext=text='");
    assert.deepEqual([...fs.readFileSync(inj.path).subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'a real PNG file');
    assert.deepEqual(pixel(inj.path, 0, 4, 4), K, 'quotes and commas cannot add filters');
    assert.ok(lit(inj.path).n > 100);
  });

  test('text colour is used; an odd font file name cannot add filter options', { skip: !fontFile }, async t => {
    const red = text('TX', 'MMMMMMMM', 30, [1, 0, 0]);
    const w = await make(t, project({ texts: [red], tracks: [track('T1', 'text', [seg('TXT', 'TX', [], { target_timerange: range(0, 1), source_timerange: null, clip: clip() })])], duration: 1 }));
    const f = (await frame(w, { atSec: 0.5 })).path;
    const rgb = execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-vf', 'crop=240:60:40:60', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    let best = [0, 0, 0]; for (let i = 0; i < rgb.length; i += 3) if (rgb[i] > best[0]) best = [rgb[i], rgb[i + 1], rgb[i + 2]];
    assert.ok(best[0] > 200 && best[1] < 60 && best[2] < 60, `red text: ${best}`);
    const odd = path.join(work, 'c.ttf:text=x'); fs.copyFileSync(fontFile, odd);
    const mat = text('TX', 'MMMMMMMM', 30);
    const j = JSON.parse(mat.content); j.styles[0].font = { path: odd }; mat.content = JSON.stringify(j);
    const w2 = await make(t, project({ texts: [mat], tracks: [track('T1', 'text', [seg('TXT', 'TX', [], { target_timerange: range(0, 1), source_timerange: null, clip: clip() })])], duration: 1 }));
    const r = await frame(w2, { atSec: 0.5 });
    assert.ok(lit(r.path).width > 100, 'the text is drawn');
    assert.ok(!names(r).includes('text drawn as a box'));
  });

  test('without a usable font text is a box and says so', async t => {
    const w = await make(t, project({ texts: [text('TX', 'MMMMMMMM', 30)], tracks: [track('T1', 'text', [seg('TXT', 'TX', [], { target_timerange: range(1, 1), source_timerange: null, clip: clip() })])] }), { env: { ...tmpEnv(work), CAPCUT_PREVIEW_FONT: 'none' } });
    const r = await preview(w, { fromSec: 0, toSec: 3 });
    const area = t => Math.max(...execFileSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', r.path, '-vf', 'crop=240:60:40:60', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'])) > 100;
    assert.deepEqual([area(0.5), area(1.5), area(2.5)], [false, true, false]);
    assert.deepEqual(find(r, 'text drawn as a box').segmentIds, ['TXT']);
    assert.match(find(r, 'text drawn as a box').note, /no usable font/);
  });

  test('the picture on screen is shown at the seams of the source, the clip ends and the start of the range', async t => {
    const w = await make(t, project({ videos: [vmat('M1', colors)], tracks: [track('T1', 'video', [seg('A', 'M1', ['SP-1'], { target_timerange: range(0, 4), source_timerange: range(0, 4) })])] }));
    for (const [sec, want] of [[0.99, R], [1.0, G], [1.7, G], [2.5, B], [3.3, W], [3.99, W], [0.01, R], [2.99, B]]) assert.deepEqual(pixel((await frame(w, { atSec: sec })).path, 0, 150, 80), want, `still at ${sec}`);
    // clips that end between two 1/15 s slots: no black slot at the end, no early cut
    const w2 = await make(t, project({ videos: [vmat('M1', colors), vmat('M2', colors)], tracks: [track('T1', 'video', [
      seg('A', 'M1', ['SP-1'], { target_timerange: range(0, 1.7), source_timerange: range(0, 1.7) }),
      seg('B', 'M2', ['SP-1'], { target_timerange: range(1.7, 1.6), source_timerange: range(1.7, 1.6) })])] }));
    const r = await preview(w2, { fromSec: 0, toSec: 4 });
    const slot = k => pixel(r.path, k / 15 - 0.002, 150, 80);   // the picture of 1/15 s slot k (a seek lands on the first frame at or after the time)
    for (const [k, want] of [[14, R], [15, G], [24, G], [25, G], [26, G], [37, B], [49, W], [50, K], [51, K]]) assert.deepEqual(slot(k), want, `slot ${k} (${(k / 15).toFixed(3)} s)`);
    // a range that starts between slots still shows what is on screen there
    const part = await preview(w2, { fromSec: 0.99, toSec: 1.5 });
    assert.deepEqual([pixel(part.path, 0, 150, 80), pixel(part.path, 0.2, 150, 80)], [R, G], 'a range that starts at 0.99');
  });

  test('layers follow render_index when the timeline says so; speed comes from the source range; vertical flip, scale, crop and rotation direction', async t => {
    const two = (mode, ri) => project({
      videos: [vmat('Y', yellow, 'photo', 64, 48), vmat('C', cyan, 'photo', 64, 48)],
      tracks: [track('T1', 'video', [seg('YEL', 'Y', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1), render_index: ri[0] })]), track('T2', 'video', [seg('CYAN', 'C', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1), render_index: ri[1] })])],
      extra: {}, ...(mode === undefined ? {} : {}),
    });
    const c1 = two(undefined, [5, 1]); c1.render_index_track_mode_on = false;
    assert.deepEqual(pixel((await frame(await make(t, c1), { atSec: 0.5 })).path, 0, 160, 90), Y, 'render_index decides: the higher one is on top');
    const c2 = two(undefined, [5, 1]); c2.render_index_track_mode_on = true;
    assert.deepEqual(pixel((await frame(await make(t, c2), { atSec: 0.5 })).path, 0, 160, 90), C, 'track order decides');
    // speed is the ratio of source to target length even when the speed field says 1
    const w = await make(t, project({ videos: [vmat('M1', colors)], tracks: [track('T1', 'video', [seg('A', 'M1', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 2), speed: 1 })])], duration: 1 }));
    const r = await preview(w, { fromSec: 0, toSec: 1 });
    assert.deepEqual([pixel(r.path, 0.2, 150, 80), pixel(r.path, 0.8, 150, 80)], [R, G]);
    // vertical flip swaps top and bottom
    for (const [flip, want] of [[false, [Y, C]], [true, [C, Y]]]) {
      const p = (await frame(await make(t, project({ videos: [vmat('V', vHalves, 'photo', 64, 48)], tracks: [track('T1', 'video', [seg('V', 'V', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1), clip: clip({ flip: { horizontal: false, vertical: flip } }) })])] })), { atSec: 0.5 })).path;
      assert.deepEqual([pixel(p, 0, 160, 40), pixel(p, 0, 160, 140)], want, `vertical flip ${flip}`);
    }
    // scale y alone makes the picture lower, not narrower
    const sy = (await frame(await make(t, project({ videos: [vmat('Y', yellow, 'photo', 64, 48)], tracks: [track('T1', 'video', [seg('YEL', 'Y', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1), clip: clip({ scale: { x: 1, y: 0.5 } }) })])] })), { atSec: 0.5 })).path;
    assert.deepEqual([pixel(sy, 0, 160, 90), pixel(sy, 0, 60, 90), pixel(sy, 0, 160, 30), pixel(sy, 0, 160, 150)], [Y, Y, K, K]);
    // crop of the top half and of the bottom half
    for (const [top, bottom, want] of [[0, 0.5, Y], [0.5, 1, C]]) {
      const m = vmat('V', vHalves, 'photo', 64, 48);
      m.crop = { upper_left_x: 0, upper_left_y: top, upper_right_x: 1, upper_right_y: top, lower_left_x: 0, lower_left_y: bottom, lower_right_x: 1, lower_right_y: bottom };
      const p = (await frame(await make(t, project({ videos: [m], tracks: [track('T1', 'video', [seg('V', 'V', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1) })])] })), { atSec: 0.5 })).path;
      assert.deepEqual([pixel(p, 0, 160, 60), pixel(p, 0, 160, 120)], [want, want], `crop ${top}-${bottom}`);
    }
    // rotation 90 is clockwise: the left half (yellow) goes to the top
    const p = (await frame(await make(t, project({ videos: [vmat('H', hHalves, 'photo', 64, 48)], tracks: [track('T1', 'video', [seg('H', 'H', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1), clip: clip({ rotation: 90, scale: { x: 0.5, y: 0.5 } }) })])] })), { atSec: 0.5 })).path;
    assert.deepEqual([pixel(p, 0, 160, 60), pixel(p, 0, 160, 120)], [Y, C], 'clockwise');
    const p2 = (await frame(await make(t, project({ videos: [vmat('H', hHalves, 'photo', 64, 48)], tracks: [track('T1', 'video', [seg('H', 'H', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1), clip: clip({ rotation: -90, scale: { x: 0.5, y: 0.5 } }) })])] })), { atSec: 0.5 })).path;
    assert.deepEqual([pixel(p2, 0, 160, 60), pixel(p2, 0, 160, 120)], [C, Y], 'counter-clockwise');
  });

  test('sound: speed changes the pitch and length of what plays, the source start is used, video_mute is for the main track only', async t => {
    const aw = (speed, ref, srcStart, srcLen) => make(t, project({ audios: [{ id: 'AU', type: 'music', path: toneSilence, name: 'ts', duration: 4 * US }], tracks: [track('T2', 'audio', [seg('M', 'AU', [ref], { target_timerange: range(0, 2), source_timerange: range(srcStart, srcLen), speed, volume: 1, clip: null })])], duration: 2 }));
    // 2x: the 2 s of tone take 1 s, then silence
    const fast = await preview(await aw(2, 'SP-2', 0, 4), { fromSec: 0, toSec: 2 });
    assert.ok(volume(fast.path, 0.1, 0.7) > -25 && volume(fast.path, 1.2, 0.7) < -60, `${volume(fast.path, 0.1, 0.7)} / ${volume(fast.path, 1.2, 0.7)}`);
    // source start 1 s of a 1 s tone then silence at normal speed: tone for 1 s; start 2 s: silence only
    const a1 = await preview(await aw(1, 'SP-1', 1, 2), { fromSec: 0, toSec: 2 });
    assert.ok(volume(a1.path, 0.1, 0.7) > -25 && volume(a1.path, 1.2, 0.7) < -60);
    const a2 = await preview(await aw(1, 'SP-1', 2, 2), { fromSec: 0, toSec: 2 });
    assert.ok(volume(a2.path, 0.1, 1.5) < -60, 'the silent half of the file');
    // a window starting in the middle of an audio clip seeks into it (source 1 s: still tone; a window from 1.5 s hears the silence of source 1.5 .. 2 s only after 0.5 s)
    const mid = await preview(await aw(1, 'SP-1', 0, 2), { fromSec: 1.5, toSec: 2 });
    assert.ok(mid.hasAudio);
    // video_mute on the main track silences it; on a track above the main track it does not
    const vm = (extra, attr = 0) => project({ videos: [vmat('M2', toned), vmat('M3', toned)], tracks: [track('T1', 'video', [seg('A', 'M2', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1) })], attr)], duration: 1, ...extra });
    const c = vm({}); c.config = { video_mute: true };
    assert.equal((await preview(await make(t, c), { fromSec: 0, toSec: 1 })).hasAudio, false, 'video_mute on the main track');
    const c2 = vm({}); c2.tracks.push(track('T2', 'video', [seg('B', 'M3', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1) })])); c2.tracks[0].segments[0].volume = 1; c2.config = { video_mute: true };
    c2.tracks.reverse();   // the sound-carrying clip is now on the second track, the other on the main track
    const r2 = await preview(await make(t, c2), { fromSec: 0, toSec: 1 });
    assert.equal(r2.soundClips, 1, 'only the main track is muted by video_mute');
  });

  test('more things it cannot show are listed by name', async t => {
    const w = await make(t, project({
      videos: [vmat('M1', colors)], audios: [{ id: 'AU', type: 'music', path: tone, name: 'tone', duration: 4 * US }],
      texts: [
        text('TX1', 'ring', 15, undefined, { border_width: 0.08 }),
        text('TX2', 'shade', 15, undefined, { has_shadow: true }),
        text('TX3', 'boxed', 15, undefined, { background_color: '#ff0000' }),
        text('TX4', 'bold', 15, undefined, { bold_width: 0.008, italic_degree: 10 }),
        text('TX5', '日本語 😀', 15),
        text('TX6', 'plain', 15),
      ],
      extra: {
        filters: [{ id: 'FL', type: 'filter', name: 'Invented Look' }], audio_effects: [{ id: 'VO', type: 'audio_effect', name: 'Invented Voice' }],
        canvases: [{ id: 'CB', type: 'canvas_blur', blur: 0.5 }, { id: 'CC', type: 'canvas_color', color: '#ff0000' }, { id: 'CN', type: 'none' }, { id: 'CE', type: 'canvas_color', color: '' }],
        loudnesses: [{ id: 'LD', enable: true }, { id: 'LF', enable: false }], beats: [{ id: 'BT', user_beats: [1, 2] }, { id: 'BF', user_beats: [] }],
      },
      tracks: [
        track('T1', 'video', [
          seg('FILT', 'M1', ['SP-1', 'FL', 'CB'], { target_timerange: range(0, 1), source_timerange: range(0, 1) }),
          seg('SOLID', 'M1', ['SP-1', 'CC'], { target_timerange: range(1, 1), source_timerange: range(0, 1) }),
          seg('NONE', 'M1', ['SP-1', 'CN', 'LF', 'BF'], { target_timerange: range(2, 1), source_timerange: range(0, 1) }),
          seg('LUT', 'M1', ['SP-1', 'CE'], { target_timerange: range(3, 1), source_timerange: range(0, 1), enable_lut: true }),
        ]),
        track('T2', 'audio', [seg('VOICE', 'AU', ['SP-1', 'VO', 'LD', 'BT'], { target_timerange: range(0, 1), source_timerange: range(0, 1), clip: null })]),
        ...['TX1', 'TX2', 'TX3', 'TX4', 'TX5', 'TX6'].map((id, i) => track(`TT${i}`, 'text', [seg(`S${id}`, id, [], { target_timerange: range(0, 1), source_timerange: null, clip: clip(id === 'TX6' ? { rotation: 30 } : {}) })])),
      ],
    }));
    w.disk;   // (nothing written)
    const r = await frame(w, { atSec: 0.5 });
    const full = await preview(w, { fromSec: 0, toSec: 4 });
    const ids = f => find(full, f)?.segmentIds;
    assert.deepEqual(ids('filters'), ['FILT']); assert.deepEqual(ids('voice effects'), ['VOICE']);
    assert.deepEqual(ids('clip backgrounds')?.sort(), ['FILT', 'SOLID'], 'a blurred and a solid-colour background are listed; none and an empty colour are not');
    assert.match(find(full, 'clip backgrounds').note, /solid colour #ff0000/);
    assert.deepEqual(ids('loudness normalisation'), ['VOICE']); assert.deepEqual(ids('beat markers'), ['VOICE']);
    assert.deepEqual(ids('colour LUT flag'), ['LUT']);
    for (const [f, id] of [['text outline', 'STX1'], ['text shadow', 'STX2'], ['text background', 'STX3'], ['text bold / italic', 'STX4'], ['text glyphs the stand-in font may lack', 'STX5'], ['text rotation', 'STX6']]) assert.deepEqual(ids(f), [id], f);
    assert.ok(r.notShown.length > 0);
    // stabilization on a material
    const ws = await make(t, project({ videos: [{ ...vmat('M1', colors), stable: { stable_level: 2, matrix_path: '' } }], tracks: [track('T1', 'video', [seg('A', 'M1', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1) })])], duration: 1 }));
    assert.deepEqual(find(await frame(ws, { atSec: 0.5 }), 'stabilization').segmentIds, ['A']);
  });

  test('odd widths give even sizes; the range and width limits hold; control characters and project markers are refused', async t => {
    const w = await make(t, project({ videos: [vmat('M1', colors)], tracks: [track('T1', 'video', [seg('A', 'M1', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1) })])], duration: 1 }));
    const r = await w.call('preview', { draft, fromSec: 0, toSec: 1, width: 161, outPath: path.join(work, `odd-${style}.mp4`) });
    assert.deepEqual([r.width, r.height], [162, 92]);
    assert.deepEqual([r.width % 2, r.height % 2], [0, 0]);
    await w.refuses('preview', { draft, fromSec: 0, toSec: 1, outPath: path.join(work, 'a\nb.mp4') }, /control characters/);
    for (const marker of ['draft_info.json', 'draft_content.json', 'draft_meta_info.json']) {
      const proj = path.join(work, `proj-${marker}`); fs.mkdirSync(path.join(proj, 'deeper'), { recursive: true }); fs.writeFileSync(path.join(proj, marker), '{}');
      await w.refuses('preview', { draft, fromSec: 0, toSec: 1, outPath: path.join(proj, 'deeper', 'x.mp4') }, /project folder/);
      await w.refuses('preview_frame', { draft, atSec: 0, outPath: path.join(proj, 'x.png') }, /project folder/);
    }
  });

  test('a text file named like a video is refused as a playlist, not followed', async t => {
    const sneaky = path.join(work, 'sneaky.mp4');
    fs.writeFileSync(sneaky, `ffconcat version 1.0\nfile '${colors}'\n`);
    const w = await make(t, project({ videos: [vmat('M1', sneaky)], tracks: [track('T1', 'video', [seg('A', 'M1', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1) })])], duration: 1 }));
    const r = await frame(w, { atSec: 0.5 });
    assert.deepEqual(pixel(r.path, 0, 150, 80), GREY, 'shown as a grey box, never the colours of the file it names');
    assert.deepEqual(find(r, 'missing media (grey box)').segmentIds, ['A']);
  });
});

test('limits checked inside the code: width, number of sounds, and the size of the file', async t => {
  const proj = project({ audios: [{ id: 'AU', type: 'music', path: tone, name: 'tone', duration: 4 * US }], videos: [vmat('M1', colors)],
    tracks: [track('V', 'video', [seg('A', 'M1', ['SP-1'], { target_timerange: range(0, 2), source_timerange: range(0, 2) })]),
      ...Array.from({ length: 41 }, (_, i) => track(`T${i}`, 'audio', [seg(`S${i}`, 'AU', ['SP-1'], { target_timerange: range(0, 1), source_timerange: range(0, 1), clip: null })]))], duration: 2 });
  const out = n => path.join(work, `direct-${n}.mp4`), dd = fs.mkdtempSync(path.join(work, 'dd-'));
  const base = { fromSec: 0, toSec: 1, draftName: 'D', mode: 'video' };
  for (const bad of [641, 63, 300.5, 0, NaN]) await assert.rejects(makePreview(proj, dd, { ...base, width: bad, outPath: out('w') }), /width must be/, String(bad));
  await assert.rejects(makePreview(proj, dd, { ...base, width: 160, outPath: out('a') }), /more than 40 sounds/);
  proj.tracks.pop();
  const ok = await makePreview(proj, dd, { ...base, width: 160, outPath: out('ok') });
  assert.equal(ok.soundClips, 40);
  // the size cap: a preview that would be cut short is refused and nothing is left behind
  const noise = path.join(work, 'noise.mp4');
  ff('-f', 'lavfi', '-i', 'nullsrc=s=320x180:r=25:d=3,geq=random(1)*255:128:128', '-pix_fmt', 'yuv420p', noise);
  const nproj = project({ videos: [vmat('N', noise)], tracks: [track('V', 'video', [seg('A', 'N', ['SP-1'], { target_timerange: range(0, 3), source_timerange: range(0, 3) })])], duration: 3 });
  const was = PREVIEW.maxBytes;
  try {
    PREVIEW.maxBytes = 20000;
    await assert.rejects(makePreview(nproj, dd, { ...base, toSec: 3, width: 640, outPath: out('cap') }), /size limit/);
    assert.ok(!fs.existsSync(out('cap')) && !fs.readdirSync(work).some(f => f.startsWith('.preview-')));
  } finally { PREVIEW.maxBytes = was; }
  const whole = await makePreview(nproj, dd, { ...base, toSec: 3, width: 160, outPath: out('whole') });
  assert.ok(Math.abs(durationOf(whole.path) - whole.durationSec) <= 1 / 15 + 1e-6);
});

test('the tools describe their limits and the unverified parts', async t => {
  const { client } = await setup(t, {});
  const tools = (await client.listTools()).tools, byName = n => tools.find(x => x.name === n);
  for (const n of ['capcut_preview', 'capcut_preview_frame']) {
    const tool = byName(n);
    assert.match(tool.description, /notShown/); assert.match(tool.description, /UNVERIFIED/); assert.match(tool.description, /Read-only/);
    assert.deepEqual(tool.inputSchema.properties.width.maximum, 640);
    assert.ok(tool.inputSchema.required.includes('draft'));
  }
  assert.deepEqual(byName('capcut_preview').inputSchema.required.sort(), ['draft', 'fromSec', 'toSec']);
  assert.deepEqual(byName('capcut_preview_frame').inputSchema.required.sort(), ['atSec', 'draft']);
});
