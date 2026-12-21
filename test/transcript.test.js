// CC-122: capcut_read_transcript and capcut_keep_transcript, on generated speech-like audio (tone bursts with exact silences)
// and a fake whisper-cli that "hears" the bursts and names them from a list.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { setup, media, findSegment, segmentsOf } from './helpers/harness.js';
import { sampleContent } from './helpers/fixtures.js';
import { parseWordIds, planCuts, layoutSignature } from '../src/transcript.js';

const US = 1e6, draft = 'Sample', FRAME = 1 / 30;
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc122-')));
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
  test('parseWordIds takes ids, numbers and ranges and refuses the rest', () => {
    assert.deepEqual(parseWordIds(['w1', 3, 'w5-w7', '9-10'], 10), [1, 3, 5, 6, 7, 9, 10]);
    for (const bad of [['w0'], ['w11'], ['x'], ['w5-w3'], ['w1-w99'], [1.5], ['']]) assert.throws(() => parseWordIds(bad, 10), /unknown word id/, JSON.stringify(bad));
  });
  test('planCuts: one cut per run of removed words, padding only into silence, edges cut to the track edge', () => {
    const W = (a, b) => ({ startUs: a * US, endUs: b * US });
    const words = [W(1, 2), W(3, 4), W(4, 5), W(7, 8)], o = { padUs: 0.1 * US, trackStartUs: 0, trackEndUs: 10 * US };
    const r = planCuts(words, new Set([0, 3]), o).cuts;
    assert.deepEqual(r.map(c => [c.startUs / US, c.endUs / US, c.firstWord, c.lastWord]), [[2.1, 6.9, 2, 3]]);
    assert.deepEqual(planCuts(words, new Set([1, 2]), o).cuts.map(c => [c.startUs / US, c.endUs / US]), [[0, 2.9], [5.1, 10]].map(x => x), 'leading and trailing runs');
    assert.equal(planCuts(words, new Set([0, 1, 2, 3]), o).cuts.length, 0, 'everything kept: no cut');
    assert.deepEqual(planCuts([W(1, 2), W(2, 3), W(3, 4)], new Set([0, 2]), o).cuts.map(c => [c.startUs / US, c.endUs / US]), [[2, 3]], 'no silence: the removed word goes entirely');
  });
  test('the layout signature changes with any clip change', () => {
    const c = { segmentId: 'a', trackIndex: 0, file: 'f', srcStartUs: 0, srcDurUs: 5, speed: 1, targetStartUs: 0, targetDurUs: 5 };
    assert.equal(layoutSignature([c]), layoutSignature([{ ...c }]));
    for (const k of ['srcStartUs', 'srcDurUs', 'speed', 'targetStartUs', 'targetDurUs', 'file']) assert.notEqual(layoutSignature([c]), layoutSignature([{ ...c, [k]: 7 }]), k);
  });
});

for (const style of ['mac', 'windows']) describe(`edit by transcript: ${style} project`, () => {
  const make = async (t, c = content(), e = env()) => { const w = await setup(t, { style, env: e }); put(w, c); return w; };
  const read = (w, extra = {}) => w.call('read_transcript', { draft, trackIndex: 1, ...extra });

  test('read_transcript numbers the words on the timeline and changes nothing', async t => {
    const w = await make(t), disk = w.disk();
    const r = await read(w);
    assert.equal(r.wordCount, 5); assert.equal(r.trackIndex, 1);
    const words = r.passages.flatMap(p => p.words);
    assert.deepEqual(words.map(x => [x.id, x.text]), [['w1', 'hello'], ['w2', 'um'], ['w3', 'world'], ['w4', 'uh'], ['w5', 'again']]);
    BURSTS.forEach(([, a, b], i) => { near(words[i].startSec, a, 0.15, `word ${i + 1} start`); near(words[i].endSec, b, 0.15, `word ${i + 1} end`); });
    assert.equal(r.passages.length, 5, 'every pause here is over 0.6 s or more');
    assert.deepEqual((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    assert.deepEqual(w.disk(), disk);
    const again = await read(w); assert.equal(again.transcriptId, r.transcriptId);
  });

  test('read_transcript pages, and defaults to the first track with clips', async t => {
    const w = await make(t);
    const p1 = await read(w, { limit: 2 });
    assert.deepEqual([p1.shown, p1.nextOffset, p1.wordCount], [2, 2, 5]);
    const p2 = await read(w, { offset: 2, limit: 2 });
    assert.deepEqual(p2.passages.flatMap(p => p.words).map(x => x.id), ['w3', 'w4']);
    const p3 = await read(w, { offset: 4, limit: 2 }); assert.equal(p3.nextOffset, undefined); assert.equal(p3.shown, 1);
    await w.refuses('read_transcript', { draft }, /no audio track/);   // the default is the first track, here the silent picture
    await w.refuses('read_transcript', { draft, trackIndex: 2 }, /text track/);
    await w.refuses('read_transcript', { draft, trackIndex: 9 }, /no track 9/);
  });

  test('keep: the cut matches the chosen words, measured on the sound, and captions line up', async t => {
    const w = await make(t);
    await read(w);
    const dry = await w.call('keep_transcript', { draft, wordIds: ['w1', 'w3', 'w5'], dryRun: true });
    assert.equal(dry.dryRun, true); assert.deepEqual([dry.keptCount, dry.removedWordCount], [3, 2]);
    assert.ok(dry.cutsSec.some(c => c.text === 'um') && dry.cutsSec.some(c => c.text === 'uh'));
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    const r = await w.call('keep_transcript', { draft, wordIds: ['w1', 'w3', 'w5'] });
    for (const k of ['cutsSec', 'removedSec', 'durationSec', 'splitCount', 'deletedCount']) assert.deepEqual(r[k], dry[k], k);
    const c = await w.save();
    const a = pieces(c, 1), v = pieces(c, 0);
    assert.deepEqual(a.map(p => [p.t0, p.t1, p.s0, p.s1]), v.map(p => [p.t0, p.t1, p.s0, p.s1]), 'picture and voice stay in sync');
    a.forEach((p, i) => { if (i) assert.equal(p.t0, a[i - 1].t1, 'no gap'); });
    const m = render(a);
    near(m.total, c.duration / US, 0.05, 'timeline length');
    near(m.sound, 3.0, 0.08, 'sound left: hello, world, again and nothing else');
    for (const [name, x, y] of BURSTS) {
      const got = a.reduce((n, p) => n + Math.max(0, Math.min(p.s1, y) - Math.max(p.s0, x)), 0);
      if (name === 'um' || name === 'uh') assert.ok(got <= 0.06, `${name} is gone (${got} s left)`);
      else assert.ok(got >= y - x - 1e-6, `${name} is whole`);
    }
    const caps = Object.fromEntries(c.tracks.filter(x => x.type === 'text').flatMap(x => x.segments).map(s => [s.id, s.target_timerange.start / US]));
    assert.ok(!('C-um' in caps)); near(caps['C-world'], toTl(a, 3.4), FRAME + 1e-6, 'world caption'); near(caps['C-again'], toTl(a, 6.0), FRAME + 1e-6, 'again caption');
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('one keep is one undo step', async t => {
    const w = await make(t);
    await read(w);
    const before = await w.call('read_timeline', { draft, detail: 'full' });
    await w.call('keep_transcript', { draft, wordIds: ['w1', 'w3', 'w5'] });
    const u = await w.call('undo', { draft }); assert.equal(u.undone, true); assert.equal(u.unsavedEdits, false);
    assert.deepEqual(await w.call('read_timeline', { draft, detail: 'full' }), before);
  });

  test('keeping the middle word removes the start and the end of the track', async t => {
    const w = await make(t);
    await read(w);
    const r = await w.call('keep_transcript', { draft, wordIds: ['w3'] });
    assert.deepEqual(r.cutsSec.map(x => x.removesWords), ['w1-w2', 'w4-w5']);
    near(r.cutsSec[0].startSec, 0, 1e-9, 'from the start'); near(r.cutsSec[1].endSec, 9, 1e-9, 'to the end');
    const c = await w.save(), a = pieces(c, 1), m = render(a);
    near(m.sound, 1.0, 0.08, 'only world is left'); near(m.total, 1 + 0.16, 0.12, 'world plus its padding');
    near(c.duration / US, m.total, 0.05, 'timeline length');
  });

  test('keeping everything, ranges, repeated ids and nothing-to-cut', async t => {
    const w = await make(t), disk = w.disk();
    await read(w);
    const all = await w.call('keep_transcript', { draft, wordIds: ['w1-w5'] });
    assert.equal(all.removedCount, 0); assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    const dup = await w.call('keep_transcript', { draft, wordIds: ['w1', 'w1', 'w2-w5'], dryRun: true });
    assert.equal(dup.removedWordCount, 0); assert.match(dup.warnings.join(), /repeated/);
    const fromNumbers = await w.call('keep_transcript', { draft, wordIds: [1, 2], dryRun: true });
    assert.equal(fromNumbers.keptCount, 2);
  });

  test('refusals change nothing: no read, unknown ids, empty, out of order, wrong transcriptId', async t => {
    const w = await make(t), disk = w.disk();
    await w.refuses('keep_transcript', { draft, wordIds: ['w1'] }, /call capcut_read_transcript first/);
    const r = await read(w);
    await w.refuses('keep_transcript', { draft, wordIds: ['w1', 'w9'] }, /unknown word id: w9/);
    await w.refuses('keep_transcript', { draft, wordIds: ['hello'] }, /unknown word id/);
    await w.refuses('keep_transcript', { draft, wordIds: [] }, /./);
    await w.refuses('keep_transcript', { draft, wordIds: ['w3', 'w1'] }, /not in transcript order/);
    await w.refuses('keep_transcript', { draft, wordIds: ['w1'], transcriptId: 'old' }, /stale/);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined); assert.deepEqual(w.disk(), disk);
    await w.call('keep_transcript', { draft, wordIds: ['w1'], transcriptId: r.transcriptId, dryRun: true });
  });

  test('a transcript is stale after the track changes, and reading again gives new ids', async t => {
    const w = await make(t);
    const r = await read(w);
    await w.call('trim_segment', { draft, segmentId: 'A', atSec: 0, durSec: 8 });
    await w.refuses('keep_transcript', { draft, wordIds: ['w1'] }, /stale/);
    const r2 = await read(w); assert.notEqual(r2.transcriptId, r.transcriptId);
    await w.call('keep_transcript', { draft, wordIds: ['w1', 'w3'], dryRun: true });
    await w.call('keep_transcript', { draft, wordIds: ['w1', 'w3', 'w5'] });
    await w.refuses('keep_transcript', { draft, wordIds: ['w1'] }, /stale/);   // a keep changes the clips
  });

  test('a word across two clips is two pieces, and keeping both keeps the sound whole', async t => {
    const w = await make(t);
    for (const id of ['A', 'V']) await w.call('split_segment', { draft, segmentId: id, atSec: 4.0 });
    const r = await read(w);
    assert.equal(r.clips.length, 2);
    const words = r.passages.flatMap(p => p.words);
    assert.deepEqual(words.map(x => x.text), ['hello', 'um', 'world', 'world', 'uh', 'again'], 'world is heard in both clips');
    assert.notEqual(words[2].id, words[3].id);
    assert.deepEqual([words[2].endSec, words[3].startSec], [4, 4]);
    await w.call('keep_transcript', { draft, wordIds: ['w1', 'w3', 'w4', 'w6'] });
    const c = await w.save(), a = pieces(c, 1), m = render(a);
    near(m.sound, 3.0, 0.1, 'hello, world, again');
    const world = a.reduce((n, p) => n + Math.max(0, Math.min(p.s1, 4.4) - Math.max(p.s0, 3.4)), 0);
    near(world, 1.0, 1e-6, 'world is whole across the join');
  });

  test('trimmed clip at speed 2: timeline times are followed and the cut matches', async t => {
    const w = await make(t, content({ srcStart: 1, srcDur: 6, speed: 2, at: 1 }));
    const r = await read(w);
    const words = r.passages.flatMap(p => p.words);
    assert.deepEqual(words.map(x => x.text), ['um', 'world', 'uh', 'again'], 'hello is outside the trim');
    near(words[1].startSec, 1 + (3.4 - 1) / 2, 0.15, 'world on the timeline');
    await w.call('keep_transcript', { draft, wordIds: ['w2', 'w4'] });
    const c = await w.save(), a = pieces(c, 1), m = render(a);
    near(m.sound, 2.0, 0.1, 'world and again, in file seconds');
    const um = a.reduce((n, p) => n + Math.max(0, Math.min(p.s1, 2.3) - Math.max(p.s0, 1.8)), 0); assert.ok(um <= 0.06, `um is gone (${um})`);
    assert.ok(a.every(p => p.speed === 2));
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('clips that cannot be transcribed are listed; media missing is refused', async t => {
    const c = content(), extra = copy(c.tracks[1].segments[0]); extra.id = 'A2'; extra.target_timerange = { start: 9 * US, duration: US }; extra.source_timerange = { start: 0, duration: US };
    c.tracks[1].segments.push(extra); c.materials.audios.push({ ...copy(c.materials.audios[0]), id: 'MAT-GONE', path: path.join(dir, 'gone.wav') }); extra.material_id = 'MAT-GONE'; c.duration = 10 * US;
    const w = await make(t, c);
    await w.refuses('read_transcript', { draft, trackIndex: 1 }, /missing/);
  });

  test('a track that starts later: removing its first word leaves everything before the track alone', async t => {
    const c = content({ at: 2 });
    for (const sg of c.tracks[2].segments) sg.target_timerange.start += 2 * US;   // captions follow the voice
    const early = copy(c.tracks[2].segments[0]); early.id = 'C-early'; early.target_timerange = { start: 0, duration: 1.5 * US };
    c.tracks[2].segments.unshift(early);
    const w = await make(t, c);
    await read(w);
    const r = await w.call('keep_transcript', { draft, wordIds: ['w2-w5'] });
    near(r.cutsSec[0].startSec, 2, 1e-9, 'the cut starts at the track start, not at 0');
    const out = await w.save(), caps = out.tracks[2].segments;
    const e = caps.find(x => x.id === 'C-early');
    assert.deepEqual([e.target_timerange.start, e.target_timerange.duration], [0, 1.5 * US], 'the caption before the track is untouched');
    assert.equal(pieces(out, 1)[0].t0, 2, 'the voice still starts at 2 s');
  });

  test('skipTracks keeps a track still, with a warning', async t => {
    const w = await make(t);
    await read(w);
    const r = await w.call('keep_transcript', { draft, wordIds: ['w1', 'w3', 'w5'], skipTracks: [2] });
    assert.match((r.warnings || []).join(), /skipped tracks/);
  });
});
