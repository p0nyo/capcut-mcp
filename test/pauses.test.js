// CC-121: capcut_find_pauses and capcut_remove_ranges, on generated speech-like audio (tone bursts with exact silences)
// and a fake whisper-cli that "hears" the bursts and names them from a list.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { setup, media, findSegment, segmentsOf } from './helpers/harness.js';
import { sampleContent } from './helpers/fixtures.js';
import { isFiller, mergeSpans, FILLERS } from '../src/pauses.js';

const US = 1e6, draft = 'Sample', FRAME = 1 / 30;
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc121-')));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a], { stdio: ['ignore', 'ignore', 'pipe'] });

// 9 s of "speech": tone bursts (hello, um, world, uh, again) with silences between them and 2 s of silence at the end
const BURSTS = [['hello', 0, 1.0, 300], ['um', 1.8, 2.3, 400], ['world', 3.4, 4.4, 500], ['uh', 5.0, 5.4, 600], ['again', 6.0, 7.0, 700]];   // each word has its own pitch
const SILENCES = [[1.0, 1.8], [2.3, 3.4], [4.4, 5.0], [5.4, 6.0], [7.0, 9.0]];
const wav = path.join(dir, 'speech.wav'), mp4 = path.join(dir, 'picture.mp4');
ff('-f', 'lavfi', '-i', `aevalsrc=0.5*(${BURSTS.map(([, a, b, f]) => `between(t\\,${a}\\,${b})*sin(2*PI*${f}*t)`).join('+')}):s=16000:d=9`, '-c:a', 'pcm_s16le', wav);
ff('-f', 'lavfi', '-i', 'testsrc=size=160x90:rate=30:duration=9', '-c:v', 'mpeg4', mp4);

// a fake whisper-cli: finds the loud stretches of the wav it is given (20 ms frames, gaps under 150 ms joined) and names them in order
function fakeCli(d, words) {
  const f = path.join(d, 'whisper-cli');
  fs.writeFileSync(f, `#!${process.execPath}
const fs = require('fs'), path = require('path'), a = process.argv.slice(2), here = __dirname;
const b = fs.readFileSync(a[a.indexOf('-f') + 1]).subarray(44), n = b.length / 2, fr = 320, runs = [];
const at = k => b.readInt16LE(k * 2);
for (let i = 0; i + fr <= n; i += fr) { let s = 0; for (let k = i; k < i + fr; k++) s += at(k) * at(k); if (Math.sqrt(s / fr) > 800) { const t = i / 16; const l = runs[runs.length - 1]; if (l && t - l[1] < 150) { l[1] = t + 20; l[3] = i + fr; } else runs.push([t, t + 20, i, i + fr]); } }
const names = JSON.parse(fs.readFileSync(path.join(here, 'words.json'), 'utf8'));   // pitch -> word
const word = r => { let z = 0, first = -1, last = -1, prev = 0; for (let k = r[2]; k < r[3]; k++) { const v = at(k); if (Math.abs(v) < 50) continue; if (first < 0) first = k; last = k; if (prev && (v > 0) !== (prev > 0)) z++; prev = v; } const hz = z / 2 / ((last - first) / 16000); let best = null; for (const [f, w] of Object.entries(names)) if (best === null || Math.abs(f - hz) < Math.abs(best[0] - hz)) best = [f, w]; return best ? best[1] : 'word'; };
fs.writeFileSync(a[a.indexOf('-of') + 1] + '.json', JSON.stringify({ transcription: runs.map(r => ({ offsets: { from: Math.round(r[0]), to: Math.round(r[1]) }, text: ' ' + word(r) })) }));
`, { mode: 0o755 });
  fs.writeFileSync(path.join(d, 'words.json'), JSON.stringify(words));
  const m = path.join(d, 'ggml-fake.bin'); fs.writeFileSync(m, Buffer.concat([Buffer.from('lmgg'), Buffer.alloc(64)]));
  return { CAPCUT_WHISPER_CLI: f, CAPCUT_WHISPER_MODEL: m, CAPCUT_WHISPER_TIMEOUT_SEC: '60' };
}
let nWorld = 0;
const env = (names = Object.fromEntries(BURSTS.map(b => [b[3], b[0]]))) => { const d = path.join(dir, `w${++nWorld}`); fs.mkdirSync(d); return { ...fakeCli(d, names), TEMP: dir, TMP: dir, TMPDIR: dir }; };

// audio clip A (the voice) and video clip V (the picture), both 0-9 s; captions at the words; a long caption over most of it
const copy = o => JSON.parse(JSON.stringify(o));
function content({ srcStart = 0, srcDur = 9, speed = 1, at = 0, captions = true } = {}) {
  const c = sampleContent(media);
  c.materials.audios[0] = { id: 'MAT-AUDIO', type: 'extract_music', path: wav, name: 'voice.wav', duration: 9 * US };
  c.materials.videos[0] = { id: 'MAT-VIDEO', type: 'video', path: mp4, material_name: 'picture.mp4', width: 160, height: 90, duration: 9 * US, local_material_id: 'local-1' };
  c.materials.speeds.find(s => s.id === 'SPEED-AUDIO').speed = speed;
  c.materials.speeds.find(s => s.id === 'SPEED-VIDEO').speed = speed;
  const tl = srcDur / speed, V = c.tracks[0].segments[0], A = c.tracks[1].segments[0], T = c.tracks[2].segments[0];
  c.tracks[0].segments = [V]; V.id = 'V'; A.id = 'A';
  for (const [s, id] of [[V, 'V'], [A, 'A']]) { s.id = id; s.speed = speed; s.source_timerange = { start: srcStart * US, duration: srcDur * US }; s.target_timerange = { start: at * US, duration: tl * US }; }
  if (captions) {
    const mk = (id, a, b) => { const x = copy(T); x.id = id; x.target_timerange = { start: a * US, duration: (b - a) * US }; return x; };
    c.tracks[2].segments = [mk('C-hello', 0, 1), mk('C-um', 1.8, 2.3), mk('C-world', 3.4, 4.4), mk('C-again', 6, 7)];
    c.tracks[2].segments.forEach((x, i) => { x.render_index = 10 + i; x.track_render_index = 2; });
    const long = mk('C-long', 0.5, 8); long.render_index = 20; long.track_render_index = 3;
    c.tracks.push({ id: 'TRACK-LONG', type: 'text', attribute: 0, flag: 0, is_default_name: true, name: '', segments: [long] });
  } else c.tracks[2].segments = [];
  c.duration = (at + tl) * US;
  return c;
}
const put = (w, c, name = draft) => w.add(name, c, { copies: w.style === 'mac' });
const near = (got, want, tol, what) => assert.ok(Math.abs(got - want) <= tol, `${what}: ${got} is not within ${tol} of ${want}`);

// the timeline second of a file second in the saved project, from the pieces of clip(s) with this prefix
const pieces = (c, ti) => c.tracks[ti].segments.map(s => ({ id: s.id, t0: s.target_timerange.start / US, t1: (s.target_timerange.start + s.target_timerange.duration) / US, s0: s.source_timerange.start / US, s1: (s.source_timerange.start + s.source_timerange.duration) / US, speed: s.speed })).sort((x, y) => x.t0 - y.t0);
// render the kept parts of the voice, in timeline order, and measure what is left: [{ start, end }] of sound and the total length
function render(ps) {
  const out = path.join(dir, `r${++nWorld}.wav`);
  ff('-i', wav, '-filter_complex', ps.map((p, i) => `[0:a]atrim=${p.s0}:${p.s1},asetpts=PTS-STARTPTS[a${i}]`).join(';') + `;${ps.map((_, i) => `[a${i}]`).join('')}concat=n=${ps.length}:v=0:a=1[o]`, '-map', '[o]', out);
  const total = parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out]).toString());
  const log = String(spawnSync('ffmpeg', ['-v', 'info', '-i', out, '-af', 'silencedetect=noise=-35dB:d=0.05', '-f', 'null', '-']).stderr), silences = [];
  let open = null;
  for (const l of log.split('\n')) { const x = /silence_start: (-?[\d.]+)/.exec(l), y = /silence_end: ([\d.]+)/.exec(l); if (x) open = Math.max(0, +x[1]); else if (y && open !== null) { silences.push([open, +y[1]]); open = null; } }
  if (open !== null) silences.push([open, total]);
  return { total, silences, sound: total - silences.reduce((n, [x, y]) => n + y - x, 0) };
}
// timeline second of a source second given the pieces (source -> timeline)
const toTl = (ps, src) => { const p = ps.find(x => src >= x.s0 - 1e-6 && src <= x.s1 + 1e-6); return p ? p.t0 + (src - p.s0) / p.speed : null; };

describe('helpers', () => {
  test('filler words', () => {
    for (const w of ['um', 'Um,', 'UH', 'erm...', 'Hmm']) assert.ok(isFiller(w), w);
    for (const w of ['hum', 'umbrella', 'a', '', 'like', undefined]) assert.ok(!isFiller(w), String(w));
    assert.ok(isFiller('Like,', ['like']) && !isFiller('so', ['like']));
    assert.ok(FILLERS.every(f => f === f.toLowerCase()));
  });
  test('mergeSpans joins overlapping and touching spans', () => {
    assert.deepEqual(mergeSpans([[5, 6], [1, 3], [3, 4], [2, 2.5]]), [[1, 4], [5, 6]]);
  });
});

for (const style of ['mac', 'windows']) describe(`find and remove pauses: ${style} project`, () => {
  const make = async (t, c = content(), e = env()) => { const w = await setup(t, { style, env: e }); put(w, c); return w; };

  test('find_pauses lists the silences and the fillers on the timeline and changes nothing', async t => {
    const w = await make(t), disk = w.disk();
    const r = await w.call('find_pauses', { draft, segmentId: 'A', minSec: 0.5 });
    assert.deepEqual(r.items.filter(i => i.kind === 'silence').map(i => i.id), ['s1', 's2', 's3', 's4', 's5']);
    r.items.filter(i => i.kind === 'silence').forEach((i, k) => { near(i.startSec, SILENCES[k][0], 0.06, `silence ${k} start`); near(i.endSec, SILENCES[k][1], 0.06, `silence ${k} end`); });
    const fill = r.items.filter(i => i.kind === 'filler');
    assert.deepEqual(fill.map(i => [i.id, i.text]), [['f1', 'um'], ['f2', 'uh']]);
    near(fill[0].startSec, 1.8, 0.15, 'um start'); near(fill[0].endSec, 2.3, 0.15, 'um end'); near(fill[1].startSec, 5.0, 0.15, 'uh start');
    assert.deepEqual([r.silenceCount, r.fillerCount], [5, 2]);
    assert.deepEqual(r.items.map(i => i.startSec), r.items.map(i => i.startSec).sort((a, b) => a - b), 'sorted by time');
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    assert.deepEqual(w.disk(), disk);
  });

  test('minSec, kinds and extra fillers', async t => {
    const w = await make(t, content(), env({ 300: 'hello', 400: 'um', 500: 'like', 600: 'uh', 700: 'again' }));
    const long = await w.call('find_pauses', { draft, segmentId: 'A', minSec: 1.0, kinds: ['silence'] });
    assert.deepEqual(long.items.map(i => i.id), ['s1', 's2'], 'only the silences of 1 s or more (2.3-3.4 and 7-9)');
    assert.equal(long.fillerCount, 0); assert.equal(long.wordsHeard, undefined);
    const f = await w.call('find_pauses', { draft, segmentId: 'A', kinds: ['filler'], fillers: ['like'] });
    assert.deepEqual(f.items.map(i => i.text), ['um', 'like', 'uh']);
  });

  test('approved silences and fillers are gone, speech is whole, every track stays in step', async t => {
    const w = await make(t);
    const found = await w.call('find_pauses', { draft, segmentId: 'A' });
    const ranges = found.items.map(i => ({ id: i.id, kind: i.kind, startSec: i.startSec, endSec: i.endSec }));
    const r = await w.call('remove_ranges', { draft, ranges });
    assert.equal(r.durationBeforeSec, 9);
    assert.ok(r.removedCount >= 3, JSON.stringify(r.spans));
    const c = await w.save();
    // pieces of the voice and of the picture cover the same source seconds at the same timeline places
    const a = pieces(c, 1), v = pieces(c, 0);
    assert.deepEqual(a.map(p => [p.t0, p.t1, p.s0, p.s1]), v.map(p => [p.t0, p.t1, p.s0, p.s1]), 'picture and voice stay in sync');
    a.forEach((p, i) => { if (i) assert.equal(p.t0, a[i - 1].t1, 'no gap between pieces'); });
    assert.equal(a[0].t0, 0);
    // speech is not clipped: every burst lies inside the kept source ranges, with a little to spare on the outer edges
    for (const [name, x, y] of BURSTS) {
      const kept = a.some(p => p.s0 <= x + 1e-6 && p.s1 >= y - 1e-6) || a.filter(p => p.s1 > x && p.s0 < y).reduce((n, p) => n + Math.min(p.s1, y) - Math.max(p.s0, x), 0) >= y - x - 1e-6;
      if (name === 'um' || name === 'uh') assert.ok(!a.some(p => p.s1 > x + 0.1 && p.s0 < y - 0.1), `${name} is gone`);
      else assert.ok(kept, `${name} is whole`);
    }
    // measured on the sound itself: only the three words are left, and the remaining quiet is the padding
    const m = render(a);
    near(m.total, c.duration / US, 0.05, 'timeline length');
    near(m.sound, 3.0, 0.08, 'sound left (hello, world, again)');
    for (const [x, y] of m.silences) assert.ok(y - x <= 0.4, `quiet stretch ${x}-${y} is only padding`);
    // captions follow their words; the caption of an um is deleted; the long caption is shortened
    const caps = Object.fromEntries(c.tracks.filter(t => t.type === 'text').flatMap(t => t.segments).map(s => [s.id, [s.target_timerange.start / US, s.target_timerange.duration / US]]));
    assert.ok(!caps['C-um'], 'caption of the um is gone');
    near(caps['C-world'][0], toTl(a, 3.4), FRAME + 1e-6, 'world caption'); near(caps['C-again'][0], toTl(a, 6.0), FRAME + 1e-6, 'again caption');
    near(caps['C-hello'][0], 0, 1e-6, 'hello caption'); near(caps['C-world'][1], 1, 1e-6, 'caption length kept');
    assert.ok(caps['C-long'][1] < 7.5 - 2, 'the long caption is shorter');
    const val = await w.call('validate', { draft }); assert.equal(val.ok, true, JSON.stringify(val));
    assert.equal(c.duration, Math.max(...segmentsOf(c).map(s => s.target_timerange.start + s.target_timerange.duration)));
  });

  test('dryRun reports the same and changes nothing; one undo step brings everything back', async t => {
    const w = await make(t), disk = w.disk();
    const ranges = [{ startSec: 1.0, endSec: 1.8 }, { startSec: 4.4, endSec: 5.0 }, { startSec: 7.0, endSec: 9.0 }];
    const dry = await w.call('remove_ranges', { draft, ranges, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    assert.deepEqual(w.disk(), disk);
    const before = await w.call('read_timeline', { draft, detail: 'full' });
    const real = await w.call('remove_ranges', { draft, ranges });
    for (const k of ['spans', 'removedSec', 'durationSec', 'splitCount', 'deletedCount', 'shortenedCount', 'movedCount']) assert.deepEqual(real[k], dry[k], k);
    assert.ok(real.durationSec < 9 - 2.5 && real.durationSec > 9 - 3.2);
    const u = await w.call('undo', { draft });
    assert.equal(u.undone, true); assert.equal(u.unsavedEdits, false, 'a single undo step restores the file');
    assert.deepEqual(await w.call('read_timeline', { draft, detail: 'full' }), before);
  });

  test('overlapping and touching ranges are merged; ranges at the clip edges, past the end, and tiny ones', async t => {
    const w = await make(t);
    const r = await w.call('remove_ranges', { draft, padSec: 0, ranges: [
      { startSec: 0, endSec: 0.5 }, { startSec: 0.3, endSec: 1.2 }, { startSec: 1.2, endSec: 1.5 },       // 0 - 1.5 (touches the start of every clip)
      { startSec: 3.0, endSec: 3.01 },                                                                   // under a frame
      { startSec: 8.0, endSec: 12 },                                                                     // reaches past the end
      { startSec: 20, endSec: 21 } ] });                                                                 // after the end
    assert.deepEqual(r.spans, [{ startSec: 0, endSec: 1.5 }, { startSec: 8, endSec: 9 }]);
    assert.deepEqual(r.skipped.map(x => x.reason.replace(/ once.*/, '')).sort(), ['after the end of the timeline', 'shorter than one frame']);
    near(r.durationSec, 6.5, 1e-9, 'length');
    const c = await w.save();
    assert.deepEqual(pieces(c, 1).map(p => [p.t0, p.t1, p.s0, p.s1]), [[0, 6.5, 1.5, 8]]);
    assert.deepEqual(pieces(c, 0).map(p => [p.t0, p.t1, p.s0, p.s1]), [[0, 6.5, 1.5, 8]]);
    assert.equal(c.tracks[2].segments.find(s => s.id === 'C-hello'), undefined, 'a caption inside the first range is gone');
    near(c.tracks[2].segments.find(s => s.id === 'C-um').target_timerange.start / US, 0.3, 1e-6, 'caption moved by 1.5 s');
  });

  test('captions that a range cuts into are shortened, not split', async t => {
    const w = await make(t);
    const r = await w.call('remove_ranges', { draft, padSec: 0, ranges: [{ startSec: 0.8, endSec: 1.2 }, { startSec: 3.0, endSec: 3.6 }] });
    assert.equal(r.shortenedCount, 4);   // hello (end cut), world (start cut), and the long caption twice
    const c = await w.save(), caps = Object.fromEntries(c.tracks.filter(x => x.type === 'text').flatMap(x => x.segments).map(x => [x.id, [x.target_timerange.start / US, x.target_timerange.duration / US]]));
    near(caps['C-hello'][1], 0.8, 1e-6, 'end cut'); near(caps['C-hello'][0], 0, 1e-6, 'hello start');
    near(caps['C-um'][0], 1.4, 0.034, 'um moved by 0.4'); near(caps['C-um'][1], 0.5, 1e-6, 'um length kept');
    near(caps['C-world'][1], 0.8, 0.034, 'start cut: length'); near(caps['C-world'][0], 3.0 - 0.4, 0.034, 'start cut: it starts where the cut was');
    near(caps['C-long'][1], 7.5 - 1.0, 0.07, 'long caption loses both ranges');
    assert.equal(c.tracks.filter(x => x.type === 'text').flatMap(x => x.segments).length, 5, 'no caption was duplicated');
  });

  test('padding keeps the edges of speech; the filler word itself goes', async t => {
    const w = await make(t);
    const r = await w.call('remove_ranges', { draft, dryRun: true, ranges: [{ startSec: 1.0, endSec: 1.8, kind: 'silence' }, { startSec: 1.8, endSec: 2.3, kind: 'filler' }, { startSec: 2.3, endSec: 3.4, kind: 'silence' }] });
    assert.equal(r.padSec, 0.08);
    assert.deepEqual(r.spans.map(s => [s.startSec, s.endSec]), [[1.1, 3.3]], 'padding of 0.08 s rounded inward to frames at the outer ends only');
    const r2 = await w.call('remove_ranges', { draft, dryRun: true, padSec: 0.2, ranges: [{ startSec: 1.0, endSec: 1.8 }] });
    assert.deepEqual(r2.spans.map(s => [s.startSec, s.endSec]), [[1.2, 1.6]]);
  });

  test('a filler at the outer edge of a span keeps no padding on that side', async t => {
    const w = await make(t);
    const spans = async ranges => (await w.call('remove_ranges', { draft, dryRun: true, ranges })).spans.map(x => [x.startSec, x.endSec]);
    assert.deepEqual(await spans([{ startSec: 1.0, endSec: 1.8, kind: 'silence' }, { startSec: 1.8, endSec: 2.3, kind: 'filler' }]), [[1.1, 2.3]], 'the filler ends the span: no padding there');
    assert.deepEqual(await spans([{ startSec: 1.8, endSec: 2.3, kind: 'filler' }, { startSec: 2.3, endSec: 3.4, kind: 'silence' }]), [[1.8, 3.3]], 'the filler starts the span: no padding there');
    assert.deepEqual(await spans([{ startSec: 1.8, endSec: 2.3, kind: 'filler' }]), [[1.8, 2.3]], 'a filler alone loses nothing');
  });

  test('clips removed whole take their effect materials and leave their groups', async t => {
    const c = content();
    c.materials.video_effects = [{ id: 'FX1', type: 'video_effect', name: 'fx' }];
    const um = c.tracks[2].segments.find(x => x.id === 'C-um'); um.extra_material_refs = [...(um.extra_material_refs || []), 'FX1'];
    const w = await make(t, c);
    await w.call('group_segments', { draft, segmentIds: ['C-um', 'C-long'] });
    assert.equal((await w.call('read_timeline', { draft })).groups.length, 1);
    await w.call('remove_ranges', { draft, padSec: 0, ranges: [{ startSec: 1.7, endSec: 2.4, kind: 'filler' }] });
    const saved = await w.save();
    assert.ok(!saved.tracks.flatMap(x => x.segments).some(x => x.id === 'C-um'), 'the caption is gone');
    assert.ok(!(saved.materials.video_effects || []).some(m => m.id === 'FX1'), 'its effect material went with it');
    assert.equal(((await w.call('read_timeline', { draft })).groups || []).length, 0, 'a group left with one clip is dissolved');
  });

  test('trimmed and sped-up clips: times follow the source and the speed', async t => {
    // the voice from 2.3 s to 8.0 s of the file, played at 2x from 1 s on the timeline: file second s is at 1 + (s - 2.3) / 2
    const w = await make(t, content({ srcStart: 2.3, srcDur: 5.7, speed: 2, at: 1, captions: false }));
    const r = await w.call('find_pauses', { draft, segmentId: 'A', minSec: 0.25 });
    const sil = r.items.filter(i => i.kind === 'silence');
    assert.deepEqual(sil.map(i => i.id), ['s1', 's2', 's3', 's4'], '2.3-3.4, 4.4-5.0, 5.4-6.0 and 7.0-8.0 of the file');
    [[2.3, 3.4], [4.4, 5.0], [5.4, 6.0], [7.0, 8.0]].forEach(([a, b], k) => { near(sil[k].startSec, 1 + (a - 2.3) / 2, 0.06, `s${k + 1} start`); near(sil[k].endSec, 1 + (b - 2.3) / 2, 0.06, `s${k + 1} end`); near(sil[k].sourceStartSec, a, 0.1, 'source start'); });
    const fill = r.items.filter(i => i.kind === 'filler');
    assert.deepEqual(fill.map(i => i.text), ['uh'], 'the um is before the in-point');
    near(fill[0].startSec, 1 + (5.0 - 2.3) / 2, 0.15, 'uh');
    assert.equal(r.speed, 2);
    const rr = await w.call('remove_ranges', { draft, ranges: r.items.map(i => ({ kind: i.kind, startSec: i.startSec, endSec: i.endSec })) });
    const c = await w.save();
    const a = pieces(c, 1), v = pieces(c, 0);
    assert.deepEqual(a.map(p => [p.t0, p.t1, p.s0, p.s1]), v.map(p => [p.t0, p.t1, p.s0, p.s1]));
    assert.ok(a.every(p => p.speed === 2));
    a.forEach((p, i) => { near((p.t1 - p.t0) * 2, p.s1 - p.s0, 2e-6, 'source length is timeline length x speed'); if (i) near(p.t0, a[i - 1].t1, 1e-9, 'contiguous'); });
    assert.equal(a[0].t0, 1);
    // the words that are left are whole: world (3.4-4.4) and again (6-7)
    for (const [x, y] of [[3.4, 4.4], [6.0, 7.0]]) assert.ok(a.some(p => p.s0 <= x + 0.001 && p.s1 >= y - 0.001), `${x}-${y} kept whole`);
    near(rr.durationSec, c.duration / US, 1e-9, 'duration');
    near(render(a).sound, 2.0, 0.08, 'sound left: world and again');
  });

  test('fades: a fade in stays on the first piece, a fade out on the last', async t => {
    const w = await make(t);
    await w.call('set_fade', { draft, segmentId: 'A', inSec: 0.3, outSec: 0.4 });
    await w.call('remove_ranges', { draft, ranges: [{ startSec: 1.0, endSec: 1.8 }, { startSec: 4.4, endSec: 5.0 }] });
    const c = await w.save(), a = c.tracks[1].segments.slice().sort((x, y) => x.target_timerange.start - y.target_timerange.start);
    const fade = s => { const id = s.extra_material_refs.find(x => (c.materials.audio_fades || []).some(f => f.id === x)); const f = (c.materials.audio_fades || []).find(f => f.id === id); return f ? [f.fade_in_duration / US, f.fade_out_duration / US] : [0, 0]; };
    assert.equal(a.length, 3);
    assert.deepEqual(a.map(fade), [[0.3, 0], [0, 0], [0, 0.4]]);
  });

  test('the whole thing is refused, with nothing changed, when it would damage something', async t => {
    const bad = async (c, args, pattern) => {
      const w = await make(t, c), disk = w.disk();
      await w.refuses('remove_ranges', { draft, ranges: [{ startSec: 1.0, endSec: 1.8 }], ...args }, pattern);
      assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined); assert.deepEqual(w.disk(), disk);
      return w;
    };
    const rev = content(); findSegment(rev, 'A').reverse = true;
    await bad(rev, {}, /reversed/);
    const curve = content(); curve.materials.speeds.find(s => s.id === 'SPEED-VIDEO').curve_speed = { name: 'bounce' };
    await bad(curve, {}, /speed curve/);
    const tr = content(); tr.materials.transitions = [{ id: 'TR-1', type: 'transition', name: 'Invented' }]; findSegment(tr, 'V').extra_material_refs.push('TR-1');
    await bad(tr, {}, /transition/);
    const kf = content(); findSegment(kf, 'C-long').common_keyframes = [{ id: 'K1', property_type: 'KFTypeScaleX', keyframe_list: [{ time_offset: 0, values: [1] }] }];
    await bad(kf, {}, /keyframes/);
    const mk = content(); mk.time_marks = { id: 'tm', mark_items: [{ id: 'm1', time_range: { start: 1 * US, duration: 0 } }] };
    await bad(mk, {}, /time-anchored/);
    await bad(content(), { skipTracks: [99] }, /no track at index 99/);
    await bad(content(), { ranges: [{ startSec: 2, endSec: 1 }] }, /endSec must be after startSec/);
  });

  test('skipped tracks are listed and not moved; a group across a skipped track is refused; groups of cut clips keep working', async t => {
    const c = content(); const m = copy(c.tracks[1].segments[0]); m.id = 'M'; m.render_index = 99; m.track_render_index = 4; m.target_timerange = { start: 0, duration: 9 * US };
    c.tracks.push({ id: 'TRACK-MUSIC', type: 'audio', attribute: 0, flag: 0, is_default_name: true, name: '', segments: [m] });
    const w = await make(t, c);
    const r = await w.call('remove_ranges', { draft, skipTracks: [4], ranges: [{ startSec: 1.0, endSec: 1.8 }] });
    assert.ok(r.warnings.some(x => /skipped tracks \(4\)/.test(x)), JSON.stringify(r.warnings));
    const saved = await w.save();
    assert.deepEqual(pieces(saved, 4).map(p => [p.t0, p.t1]), [[0, 9]], 'the skipped track is untouched');
    assert.ok(Math.abs(saved.duration / US - 9) < 1e-9, 'the skipped track still ends at 9 s');
    // a group of V and A
    await w.call('group_segments', { draft, segmentIds: ['V', 'A'] });
    const err = await w.call('read_timeline', { draft });
    assert.equal(err.groups.length, 1);
    await w.call('remove_ranges', { draft, ranges: [{ startSec: 4.4, endSec: 5.0 }] });   // still fine: both tracks are cut
    const val = await w.call('validate', { draft }); assert.equal(val.ok, true, JSON.stringify(val));
    const g = await w.call('read_timeline', { draft });
    assert.ok(g.groups.length >= 1 && g.groups[0].members.includes('V') && g.groups[0].members.includes('A'));
    // skipping one of them would pull the pair apart
    await w.refuses('remove_ranges', { draft, skipTracks: [1], ranges: [{ startSec: 1.0, endSec: 1.8 }] }, /drift apart/);
  });
});

describe('without a speech model', () => {
  test('silences are still listed, and a filler-only request says why it cannot work', async t => {
    const w = await setup(t, { env: { CAPCUT_WHISPER_CLI: path.join(dir, 'nope') } });
    put(w, content());
    const r = await w.call('find_pauses', { draft, segmentId: 'A' });
    assert.equal(r.silenceCount, 5); assert.match(r.fillersSkipped, /CAPCUT_WHISPER_CLI/);
    await w.refuses('find_pauses', { draft, segmentId: 'A', kinds: ['filler'] }, /CAPCUT_WHISPER_CLI/);
  });
  test('a clip that cannot be read is refused', async t => {
    const w = await setup(t, { env: env() });
    const c = content(); c.materials.audios[0].path = path.join(dir, 'gone.wav'); put(w, c);
    await w.refuses('find_pauses', { draft, segmentId: 'A' }, /missing|not found/);
    await w.refuses('find_pauses', { draft, segmentId: 'C-um' }, /text track|only video and audio/);
    await w.refuses('find_pauses', { draft, segmentId: 'NOPE' }, /not found/);
  });
});
