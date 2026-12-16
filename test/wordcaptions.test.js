// CC-090: word-by-word and highlighted captions (capcut_auto_caption mode "word" / "highlight") on made-up projects and
// made-up transcripts; a fake whisper-cli answers with the transcript. One test uses the real one when a model is on disk.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup, media, findMaterial } from './helpers/harness.js';
import { sampleContent } from './helpers/fixtures.js';
import { wordCues, joinWords, findModel, findProgram, findSilence, restoreTimes, transcribeRange, NO_SILENCE_NOTE, WORD_MIN_US } from '../src/transcribe.js';
import { graphemeEdges } from '../src/textstyle.js';
import { CapCutDraft } from '../src/core.js';

const US = 1e6, draft = 'Sample', YELLOW = [1, 222 / 255, 0];
const W = (text, a, b) => ({ text, startUs: Math.round(a * US), endUs: Math.round(b * US) });
const span = c => [c.startUs, c.startUs + c.durUs];
const marked = c => Array.from(c.text).slice(...c.range).join('');
// within a line (same text) every caption ends exactly where the next starts, and nothing overlaps anywhere
function noOverlap(cues) { for (let i = 1; i < cues.length; i++) assert.ok(cues[i - 1].startUs + cues[i - 1].durUs <= cues[i].startUs, `overlap at ${i}`); }

describe('wordCues', () => {
  const words = [W('Don\'t', 1, 1.2), W('stop,', 1.3, 1.6), W('now.', 1.7, 2.0), W('Go', 4, 4.5)];
  test('highlight: the full line per word, contiguous, the current word marked', () => {
    const r = wordCues(words, { mode: 'highlight' });
    assert.equal(r.lines, 2);
    assert.deepEqual(r.cues.map(c => c.text), ['Don\'t stop, now.', 'Don\'t stop, now.', 'Don\'t stop, now.', 'Go']);
    assert.deepEqual(r.cues.map(marked), ['Don\'t', 'stop,', 'now.', 'Go']);
    // whisper's gaps between words (1.2-1.3 and 1.6-1.7) are closed; the pause before "Go" stays
    assert.deepEqual(r.cues.map(span), [[1e6, 1.3e6], [1.3e6, 1.7e6], [1.7e6, 2e6], [4e6, 4.5e6]]);
  });
  test('word: one word each, same times', () => {
    const r = wordCues(words, { mode: 'word' });
    assert.deepEqual(r.cues.map(c => c.text), ['Don\'t', 'stop,', 'now.', 'Go']);
    assert.ok(r.cues.every(c => !('range' in c)));
    assert.deepEqual(r.cues.map(span).slice(0, 2), [[1e6, 1.3e6], [1.3e6, 1.7e6]]);
  });
  test('a short gap between lines is closed, a long one is not', () => {
    const r = wordCues([W('One.', 0, .5), W('Two.', .65, 1), W('Three.', 1.3, 2)], { mode: 'word' });
    assert.deepEqual(r.cues.map(span), [[0, .65e6], [.65e6, 1.05e6], [1.3e6, 2e6]]);   // "Two." is held to 0.4 s
  });
  test('zero-length, overlapping and out-of-order words each get their own time', () => {
    const r = wordCues([W('a', 1, 1), W('b', 1, 1.01), W('c', .9, 1.5), W('d', 1.2, 1.3)], { mode: 'highlight', fps: 30 });
    noOverlap(r.cues);
    assert.deepEqual(r.cues.map(marked), ['a', 'b', 'c', 'd']);
    assert.equal(r.cues[0].startUs, 1e6);
    for (const c of r.cues) assert.ok(c.durUs >= WORD_MIN_US, JSON.stringify(c));
    for (let i = 1; i < 4; i++) assert.equal(r.cues[i - 1].startUs + r.cues[i - 1].durUs, r.cues[i].startUs);
  });
  test('at a low frame rate a word lasts at least one frame', () => {
    const r = wordCues([W('a', 0, 0), W('b', 0, 1)], { mode: 'word', fps: 5 });
    assert.equal(r.cues[0].durUs, 200000);
  });
  test('words crowded at the end of the clip are moved earlier, not past it', () => {
    const r = wordCues([W('a', 1, 1.5), W('b', 1.99, 2), W('c', 2, 2)], { mode: 'word', endUs: 2 * US });
    noOverlap(r.cues);
    assert.deepEqual(r.cues.map(c => c.startUs), [1e6, 1.8e6, 1.9e6]);
    assert.equal(r.cues[2].startUs + r.cues[2].durUs, 2e6);
    const tiny = wordCues([W('a', 0, 0), W('b', 0, 0), W('c', 0, 0)], { mode: 'word', endUs: 90000 });   // no room for 0.1 s each
    assert.deepEqual(tiny.cues.map(span), [[0, 30000], [30000, 60000], [60000, 90000]]);
  });
  test('languages without spaces are joined without them; ranges count code points', () => {
    const r = wordCues([W('今天', 0, .5), W('天气', .5, 1), W('很好。', 1, 1.5)], { mode: 'highlight' });
    assert.equal(r.cues[0].text, '今天天气很好。');
    assert.deepEqual(r.cues.map(c => c.range), [[0, 2], [2, 4], [4, 7]]);
    assert.equal(joinWords(['안녕', '하세요']), '안녕 하세요');
    assert.equal(joinWords(['use', '東京', 'now']), 'use 東京 now');
  });
  test('highlight ranges never cut a visible character', () => {
    const family = '\u{1F468}‍\u{1F469}‍\u{1F467}';
    const r = wordCues([W(family, 0, .5), W('cafe\u0301', .5, 1), W('ok', 1, 1.5)], { mode: 'highlight' });
    assert.deepEqual(r.cues.map(marked), [family, 'cafe\u0301', 'ok']);
    assert.deepEqual(r.cues[1].range, [6, 11]);
    // a vowel mark whisper split off belongs to the word before it
    const th = wordCues([W('ก', 0, .5), W('ิน', .5, 1)], { mode: 'highlight' });
    assert.equal(th.cues.length, 1);
    // Thai SARA AM is not a mark, yet it is drawn as part of the letter before it: both ranges are widened to the whole
    const am = wordCues([W('น', 0, .5), W('ำ', .5, 1)], { mode: 'highlight' });
    assert.equal(am.cues[0].text, 'น\u0e33');
    assert.deepEqual(am.cues.map(c => c.range), [[0, 2], [0, 2]]);
  });
  test('two words heard at the same time: the later one is delayed, the earlier one is not moved back', () => {
    const r = wordCues([W('a', 1, 1.5), W('b', 2, 2.5), W('c', 2, 2.5)], { mode: 'word' });
    assert.deepEqual(r.cues.map(c => c.startUs), [1e6, 2e6, 2.1e6]);
  });
  test('the first word coming out late does not squeeze the others', () => {
    const r = wordCues([W('a', 1.9, 2), W('b', .5, .6), W('c', .6, .7)], { mode: 'word', endUs: 2 * US });
    noOverlap(r.cues);
    for (const c of r.cues) assert.ok(c.durUs >= WORD_MIN_US, JSON.stringify(r.cues.map(span)));
  });
  test('no words, no captions', () => assert.deepEqual(wordCues([], { mode: 'word' }), { cues: [], lines: 0 }));
});

// ---- silence ----
const RATE = 16000;
// [seconds, amplitude] parts -> samples: a square-ish tone for "speech", low values for background noise
const sound = (...parts) => Int16Array.from(parts.flatMap(([sec, amp]) => Array.from({ length: Math.round(sec * RATE) }, (_, i) => (i % 40 < 20 ? amp : -amp))));
const secs = keep => keep.map(p => [p.from, p.to, p.at, p.on, p.off].map(x => x / RATE));
describe('silence is cut before recognition and the times put back', () => {
  test('a long lead, a long pause and a long tail are cut; short ones are not', () => {
    for (const noise of [0, 60]) assert.deepEqual(secs(findSilence(sound([2, noise], [1, 8000], [4, noise], [1, 8000], [3, noise])).keep),
      [[2, 3.3, 0, 2, 3], [6.7, 8.3, 1.3, 7, 8]]);
    assert.equal(findSilence(sound([.4, 0], [1, 8000], [.9, 0], [1, 8000], [.9, 0])).keep, null);
    assert.equal(findSilence(sound([5, 0])).keep, null);
    assert.deepEqual(findSilence(sound([3, 3000], [1, 20000], [3, 3000])), { keep: null, loud: true });
    assert.equal(findSilence(new Int16Array(0)).keep, null);
  });
  test('times go back to where they were', () => {
    const { keep } = findSilence(sound([2, 0], [1, 8000], [4, 0], [1, 8000], [.5, 0]));
    const r = restoreTimes([W('a', 0, .5), W('b.', .5, 1.6), W('c', 1.2, 1.8), W('d', 1.7, 9)], keep);
    assert.deepEqual(r.map(w => [w.startUs / US, w.endUs / US]), [
      [2, 2.5],
      [2.5, 3.1],   // ran on into the pause: ends shortly after the sound does
      [7, 7.2],     // started in the quiet end of the first piece: belongs to the sound after the pause
      [7.1, 8.5],   // never past the audio
    ]);
  });
  test('speech that is a tiny part of a long quiet file is still found', () => {
    for (const noise of [0, 60]) assert.deepEqual(secs(findSilence(sound([70, noise], [1, 8000], [.5, noise])).keep), [[70, 71.5, 0, 70, 71.5]]);
    // one click in the silence does not become the level to measure against
    assert.deepEqual(secs(findSilence(sound([70, 0], [.04, 30000], [5, 0], [1, 800], [.5, 0])).keep).at(-1), [74.74, 76.54, .34, 75.04, 76.54]);
  });
  // whisper's times on the shortened audio, as measured; the first sentence ends at 1.3 s, the second starts at 4.24 s
  test('the last word before a pause is not moved past it', () => {
    const piece = (from, to, at, on, off) => Object.fromEntries(Object.entries({ from, to, at, on, off }).map(([k, v]) => [k, Math.round(v * RATE)]));
    const keep = [piece(0, 1.56, 0, 0, 1.26), piece(3.94, 6.16, 1.56, 4.24, 5.86)];
    const starts = words => restoreTimes(words.map(w => W(...w)), keep).map(w => +(w.startUs / US).toFixed(2));
    // timed after the pause: punctuated or not, it stays with its sentence
    for (const [a, b] of [[1.58, 1.58], [1.4, 1.86], [1.93, 2.08]]) assert.deepEqual(starts([['to', 1.04, 1.4], ['do.', a, b], ['Okay,', b, 2.6]]).slice(0, 2), [1.04, 1.06]);
    assert.deepEqual(starts([['color', 1, 1.56], ['is', 1.56, 1.88], ['blue.', 1.88, 2.8]]), [1, 1.06, 4.26]);
    const r = restoreTimes([W('to', 1.04, 1.58), W('do.', 1.58, 1.58), W('Okay,', 1.58, 2.42)], keep);
    assert.ok(r[0].endUs <= r[1].startUs && Math.abs(r[1].endUs / US - 1.36) < .01, JSON.stringify(r));
    // the first word after the pause stays there
    for (const before of ['do.', 'that,']) assert.equal(starts([[before, 1.04, 1.4], ['Yes', 1.6, 1.9], ['then', 1.9, 3]])[1], 4.14);
    assert.equal(starts([['about', 1, 1.4], ['it', 1.5, 1.85], ['all', 1.85, 1.9]])[1], 4.24);   // the next word is right there too
    assert.equal(starts([['is', .9, 1.4], ['Sam.', 1.7, 2.3]])[1], 4.14);   // runs well into the next sound
    assert.deepEqual(starts([['to', 1, 1.4], ['do.', 1.5, 1.6], ['Ok.', 1.6, 1.9]]), [1, 1.06, 4.14]);   // one word per pause
  });
  test('whisper hears the shortened audio; the answer is on the original times', async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc090-sil-'))); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const cli = path.join(dir, 'whisper-cli'), model = path.join(dir, 'ggml-fake.bin');
    fs.writeFileSync(cli, `#!${process.execPath}\nconst fs = require('fs'), a = process.argv, at = n => a[a.indexOf(n) + 1]; const sec = Math.round((fs.statSync(at('-f')).size - 44) / 3200) / 10; fs.writeFileSync(at('-of') + '.json', JSON.stringify({ transcription: [{ text: ' heard' + sec, offsets: { from: 0, to: 400 } }] }));\n`, { mode: 0o755 });
    fs.writeFileSync(model, Buffer.concat([Buffer.from('lmgg'), Buffer.alloc(64)]));
    const old = { ...process.env }; t.after(() => { process.env = old; });
    Object.assign(process.env, { CAPCUT_WHISPER_CLI: cli, CAPCUT_WHISPER_MODEL: model });
    const file = path.join(dir, 'a.wav');
    const make = (lavfi, filter) => execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', lavfi, '-af', filter, '-ar', '16000', '-ac', '1', file]);
    make('sine=f=300:d=1', 'adelay=5000');
    const r = await transcribeRange(file, 0, 60 * US, {});
    assert.deepEqual(r.words.map(w => [w.text, w.startUs / US]), [['heard1', 5]]);
    assert.equal(Math.round(r.audioUs / 1e5), 60);
    assert.equal(r.timingNote, undefined);
    make('sine=f=300:d=4', 'volume=4');
    assert.equal((await transcribeRange(file, 0, 60 * US, {})).timingNote, NO_SILENCE_NOTE);
    const w = await setup(t, { env: { CAPCUT_WHISPER_CLI: cli, CAPCUT_WHISPER_MODEL: model } });
    assert.equal((await w.call('transcribe', { file })).timingNote, NO_SILENCE_NOTE);
    const c = sampleContent(media); c.materials.audios[0].path = file;
    w.add('Loud', c);
    assert.equal((await w.call('auto_caption', { draft: 'Loud', segmentId: 'SEG-AUDIO', mode: 'word' })).timingNote, NO_SILENCE_NOTE);
  });
});

// ---- through the server ----
const say = (text, from, to) => ({ offsets: { from, to }, text });
const ENTRIES = [say(' Hello', 0, 400), say(' \u{1F600}ok', 500, 700), say(' world', 700, 800), say('.', 800, 900), say(' later', 1500, 1900)];
const LIMIT_MS = 3500;   // about 1.1 s here; several times that when each clip reads the whole project
async function world(t, answer = ENTRIES, opts = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc090-'))); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, 'whisper-cli'), model = path.join(dir, 'ggml-fake.bin');
  fs.writeFileSync(cli, `#!${process.execPath}\nconst fs = require('fs'), a = process.argv; fs.writeFileSync(a[a.indexOf('-of') + 1] + '.json', ${JSON.stringify(JSON.stringify({ transcription: answer }))});\n`, { mode: 0o755 });
  fs.writeFileSync(model, Buffer.concat([Buffer.from('lmgg'), Buffer.alloc(64)]));
  return setup(t, { ...opts, env: { CAPCUT_WHISPER_CLI: cli, CAPCUT_WHISPER_MODEL: model, CAPCUT_WHISPER_TIMEOUT_SEC: '60', TEMP: dir, TMP: dir, TMPDIR: dir, CAPCUT_STYLE_DIR: path.join(dir, 'styles') } });
}
const clips = (c, r) => r.tracks.flatMap(i => c.tracks[i].segments);
const textOf = (c, seg) => JSON.parse(findMaterial(c, seg.material_id).content);
const colored = (c, seg) => { const x = textOf(c, seg); return x.styles.filter(s => JSON.stringify(s.fill?.content?.solid?.color) === JSON.stringify(YELLOW)).map(s => Array.from(x.text).slice(...s.range).join('')); };
const run = (w, a = {}) => w.call('auto_caption', { draft, segmentId: 'SEG-AUDIO', ...a });

describe('capcut_auto_caption modes', () => {
  for (const style of ['mac', 'windows']) test(`highlight, ${style} layout: one caption per word, contiguous, default yellow`, async t => {
    const w = await world(t, ENTRIES, { style });
    const r = await run(w, { mode: 'highlight' });
    assert.deepEqual([r.mode, r.captions, r.lines, r.tracks.length], ['highlight', 4, 2, 1]);
    assert.deepEqual(r.list.map(x => x.highlighted), ['Hello', '\u{1F600}ok', 'world.', 'later']);
    assert.ok(r.warnings.some(x => /UNVERIFIED/.test(x)));
    assert.ok(r.warnings.some(x => /emoji/.test(x)));
    const c = await w.save(), segs = clips(c, r);
    assert.deepEqual(segs.map(s => colored(c, s)), [['Hello'], ['\u{1F600}ok'], ['world.'], ['later']]);
    assert.deepEqual(segs.map(s => textOf(c, s).text), [...Array(3).fill('Hello \u{1F600}ok world.'), 'later']);
    for (const s of segs) { const x = textOf(c, s), len = Array.from(x.text).length; let at = 0; for (const st of x.styles) { assert.equal(st.range[0], at); at = st.range[1]; } assert.equal(at, len); }
    for (let i = 1; i < 3; i++) assert.equal(segs[i - 1].target_timerange.start + segs[i - 1].target_timerange.duration, segs[i].target_timerange.start);
    assert.equal(new Set(segs.map(s => s.material_id)).size, 4);
    // the material's own colour is left alone on a partly styled text
    assert.notEqual(findMaterial(c, segs[0].material_id).text_color, '#ffde00');
    assert.equal(new Set(c.tracks.flatMap(x => x.segments).map(s => s.id)).size, c.tracks.flatMap(x => x.segments).length);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('word mode: one word each, no highlight, no warnings', async t => {
    const w = await world(t);
    const r = await run(w, { mode: 'word' });
    assert.deepEqual(r.list.map(x => x.text), ['Hello', '\u{1F600}ok', 'world.', 'later']);
    assert.equal(r.warnings, undefined);
    const c = await w.save();
    assert.deepEqual(clips(c, r).map(s => textOf(c, s).styles.length), [1, 1, 1, 1]);
  });

  test('the default mode is unchanged: whole lines', async t => {
    const w = await world(t);
    const r = await run(w);
    assert.deepEqual(r.list.map(x => x.text), ['Hello \u{1F600}ok world.', 'later']);
    assert.equal(r.mode, undefined);
  });

  test('a chosen highlight, on top of a saved style', async t => {
    const w = await world(t);
    await w.call('add_text', { draft, text: 'look', atSec: 20, style: { color: '#00ff00', size: 21 } });
    const read = await w.call('read_timeline', { draft });
    const id = read.tracks.flatMap(x => x.segments).find(s => s.text === 'look').id;
    await w.call('save_text_style', { name: 'green', draft, segmentId: id });
    const r = await run(w, { mode: 'highlight', stylePreset: 'green', highlight: { color: '#ff0000', italic: true } });
    const c = await w.save(), x = textOf(c, clips(c, r)[0]);
    assert.deepEqual(x.styles.map(s => [s.range, s.fill.content.solid.color, s.size, !!s.italic]), [[[0, 5], [1, 0, 0], 21, true], [[5, 16], [0, 1, 0], 21, false]]);
  });

  test('a highlight that looks like the rest is reported', async t => {
    const w = await world(t);
    const r = await run(w, { mode: 'highlight', color: '#ffde00' });
    assert.ok(r.warnings.some(x => /no word stands out/.test(x)));
  });

  test('one undo step removes everything; dryRun changes nothing', async t => {
    const w = await world(t);
    const before = w.disk(), tracks = (await w.call('read_timeline', { draft })).tracks;
    const dry = await run(w, { mode: 'highlight', dryRun: true });
    assert.equal(dry.captions, 4);
    assert.equal(dry.list[2].highlighted, 'world.');
    assert.deepEqual((await w.call('read_timeline', { draft })).tracks, tracks);
    assert.deepEqual(w.disk(), before);
    await run(w, { mode: 'highlight' });
    await w.call('undo', { draft });
    assert.deepEqual((await w.call('read_timeline', { draft })).tracks, tracks);
    await w.refuses('undo', { draft: 'Nope' }, /./);
  });

  test('refusals leave the project alone', async t => {
    const w = await world(t);
    const tracks = (await w.call('read_timeline', { draft })).tracks;
    const same = async () => assert.deepEqual((await w.call('read_timeline', { draft })).tracks, tracks);
    await w.refuses('auto_caption', { draft, segmentId: 'SEG-AUDIO', mode: 'word', highlight: { bold: true } }, /highlight goes with mode "highlight"/);
    await w.refuses('auto_caption', { draft, segmentId: 'SEG-AUDIO', highlight: { bold: true } }, /highlight goes with/);
    await w.refuses('auto_caption', { draft, segmentId: 'SEG-AUDIO', mode: 'highlight', highlight: { letterSpacing: 0.1 } }, /whole text/);
    await w.refuses('auto_caption', { draft, segmentId: 'SEG-AUDIO', mode: 'karaoke' }, /./);
    await same();
    // an existing caption track that already holds a clip in that time
    const r = await w.call('add_text', { draft, text: 'in the way', atSec: 0, durSec: 30 });
    const read = await w.call('read_timeline', { draft });
    const ti = read.tracks.find(x => x.segments.some(s => s.id === r.segmentId)).index;
    for (const dryRun of [true, false]) await w.refuses('auto_caption', { draft, segmentId: 'SEG-AUDIO', mode: 'highlight', captionTrackIndex: ti, dryRun }, /overlaps/);
    assert.deepEqual((await w.call('read_timeline', { draft })).tracks, read.tracks);
  });

  test('more than 3000 words is refused before anything is added', async t => {
    const w = await world(t, Array.from({ length: 3001 }, (_, i) => say(' a', Math.floor(i / 2), Math.floor(i / 2) + 1)));
    const tracks = (await w.call('read_timeline', { draft })).tracks;
    await w.refuses('auto_caption', { draft, segmentId: 'SEG-AUDIO', mode: 'word' }, /more than 3000 captions/);
    assert.deepEqual((await w.call('read_timeline', { draft })).tracks, tracks);
  });

  test('3000 words with a saved style are added quickly and undone in one step', async t => {
    const w = await world(t, Array.from({ length: 3000 }, (_, i) => say(' a', Math.floor(i / 2), Math.floor(i / 2) + 1)));
    await w.call('add_text', { draft, text: 'look', atSec: 20, style: { color: '#00ff00', size: 21 } });
    const read = await w.call('read_timeline', { draft });
    await w.call('save_text_style', { name: 'plain', draft, segmentId: read.tracks.flatMap(x => x.segments).find(s => s.text === 'look').id });
    const c = sampleContent(media), seg = c.tracks[1].segments[0];
    c.materials.audios[0].duration = c.duration = 600 * US; seg.source_timerange = seg.target_timerange = { start: 0, duration: 600 * US };
    w.add('Long', c);
    const before = (await w.call('read_timeline', { draft: 'Long' })).tracks.length;
    const t0 = Date.now();
    const r = await w.call('auto_caption', { draft: 'Long', segmentId: 'SEG-AUDIO', mode: 'highlight', stylePreset: 'plain' });
    assert.equal(r.captions, 3000);
    const took = Date.now() - t0;
    assert.ok(took < LIMIT_MS, `took ${took} ms`);
    await w.call('undo', { draft: 'Long' });
    assert.equal((await w.call('read_timeline', { draft: 'Long' })).tracks.length, before);
  });

  test('highlighting keeps the spare copy of the text in step', () => {
    const text = JSON.stringify({ text: 'hi all', styles: [{ range: [0, 6], size: 15 }] });
    const content = { materials: { texts: [{ id: 'T', content: text, base_content: text }, { id: 'U', content: text, base_content: 'something else' }] } };
    for (const id of ['T', 'U']) assert.equal(CapCutDraft.prototype._highlightNew.call({ content }, id, { range: [0, 2], style: { size: 20 } }), true);
    const [a, b] = content.materials.texts;
    assert.notEqual(a.content, text);
    assert.equal(a.base_content, a.content);
    assert.equal(b.base_content, 'something else');
  });

  test('clips cut from one another: no flicker across the cut', async t => {
    const w = await world(t, [say(' one', 0, 900)]);
    const c = sampleContent(media), a = c.tracks[1].segments[0];
    a.source_timerange = { start: 0, duration: US }; a.target_timerange = { start: 0, duration: US };
    c.tracks[1].segments.push({ ...structuredClone(a), id: 'SEG-B', source_timerange: { start: US, duration: US }, target_timerange: { start: US, duration: US } });
    w.add('Cut', c);
    const r = await w.call('auto_caption', { draft: 'Cut', trackIndex: 1, mode: 'word' });
    assert.deepEqual(r.list.map(x => [x.startSec, x.endSec]), [[0, 1], [1, 1.9]]);
  });

  test('silence gives zero captions', async t => {
    const w = await world(t, []);
    assert.equal((await run(w, { mode: 'highlight' })).captions, 0);
  });

  test('a timeline that is not the main one', async t => {
    const w = await world(t);
    const list = await w.call('list_timelines', { draft });
    const other = list.timelines.find(x => !x.main);
    assert.ok(other, JSON.stringify(list));
    const mainBefore = (await w.call('read_timeline', { draft })).tracks;
    const audio = (await w.call('read_timeline', { draft, timeline: other.id })).tracks.flatMap(x => x.type === 'audio' ? x.segments : [])[0];
    const r = await w.call('auto_caption', { draft, timeline: other.id, segmentId: audio.id, mode: 'highlight' });
    assert.equal(r.captions, 4);
    assert.deepEqual((await w.call('read_timeline', { draft })).tracks, mainBefore);
    const read = await w.call('read_timeline', { draft, timeline: other.id });
    assert.equal(read.tracks.at(-1).segments.length, 4);
  });
});

// ---- the real thing: needs whisper-cli, a speech model on disk, and macOS `say` ----
const realCli = (() => { try { return findProgram('whisper-cli', 'CAPCUT_WHISPER_CLI'); } catch { return null; } })();
const realModel = (() => { try { return findModel().file; } catch { return null; } })();
const hasSay = (() => { try { execFileSync('say', ['-v', '?'], { stdio: 'ignore' }); return true; } catch { return false; } })();
describe('real speech', { skip: !(realCli && realModel && hasSay) && 'needs whisper-cli, a speech model and `say`' }, () => {
  test('speech that starts 6 s into the clip is timed from where it is', async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc090-lead-'))); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const aiff = path.join(dir, 'a.aiff'), wav = path.join(dir, 'a.wav');
    execFileSync('say', ['-o', aiff, 'Today we are building captions. Highlights should follow the voice.']);
    // 6 s of faint hiss before the speech, and faint hiss under it
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', aiff, '-f', 'lavfi', '-i', 'anoisesrc=r=16000:a=0.003:d=30:seed=1', '-filter_complex', '[0:a]aresample=16000,adelay=6000[s];[s][1:a]amix=inputs=2:duration=first:normalize=0', '-ar', '16000', '-ac', '1', wav]);
    const log = execFileSync('sh', ['-c', 'ffmpeg -i "$1" -af silencedetect=n=-40dB:d=2 -f null - 2>&1', 'sh', wav]).toString();
    const onset = Number(/silence_end: ([\d.]+)/.exec(log)[1]);
    const { words } = await transcribeRange(wav, 0, 60 * US, { model: undefined });
    assert.ok(Math.abs(words[0].startUs / US - onset) < 0.25, `speech at ${onset}, first word at ${words[0].startUs / US}`);
    const later = words.find(x => /highlights/i.test(x.text));
    assert.ok(later && later.startUs / US > onset + 1.2, JSON.stringify(words));
  });

  test('words after a pause are highlighted when they are spoken', async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc090-say-'))); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const aiff = path.join(dir, 'a.aiff'), wav = path.join(dir, 'a.wav');
    execFileSync('say', ['-o', aiff, 'Today we are building captions. [[slnc 1200]] Highlights should follow the voice.']);
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', aiff, '-ar', '16000', '-ac', '1', wav]);
    const log = execFileSync('sh', ['-c', 'ffmpeg -i "$1" -af silencedetect=n=-45dB:d=0.8 -f null - 2>&1', 'sh', wav]).toString();
    const onset = Number(/silence_end: ([\d.]+)/.exec(log)[1]), total = (fs.statSync(wav).size - 44) / 32000;
    const c = sampleContent(media), seg = c.tracks[1].segments[0];
    c.materials.audios[0].path = wav; c.materials.audios[0].duration = Math.round(total * US);
    seg.source_timerange = seg.target_timerange = { start: 0, duration: Math.round(total * US) }; c.duration = seg.target_timerange.duration;
    const w = await setup(t, { env: { CAPCUT_WHISPER_CLI: realCli, CAPCUT_WHISPER_MODEL: realModel, CAPCUT_WHISPER_TIMEOUT_SEC: '300' } });
    w.add('Voice', c);
    const r = await w.call('auto_caption', { draft: 'Voice', segmentId: 'SEG-AUDIO', mode: 'highlight' });
    const second = r.list.find(x => /highlights/i.test(x.highlighted));
    assert.ok(second && Math.abs(second.startSec - onset) < 0.25, `spoken at ${onset}: ${JSON.stringify(r.list)}`);
    for (let i = 1; i < r.list.length; i++) if (r.list[i].text === r.list[i - 1].text) assert.equal(r.list[i].startSec, r.list[i - 1].endSec);
  });

  test('the last word of a sentence before a long pause stays before it', async t => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc090-tail-'))); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const wav = path.join(dir, 'a.wav');
    // each sentence trimmed to its sound, 3 s of silence between
    const trimmed = 'silenceremove=start_periods=1:start_threshold=-45dB,areverse,silenceremove=start_periods=1:start_threshold=-45dB,areverse';
    for (const [first, second, last] of [['It was fun to do.', 'Okay, moving on.', /^do\b/i], ['Thank you for watching me.', 'Goodbye everyone.', /^me\b/i]]) {
      for (const [i, text] of [first, second].entries()) execFileSync('say', ['-o', path.join(dir, `${i}.aiff`), text]);
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', path.join(dir, '0.aiff'), '-i', path.join(dir, '1.aiff'), '-filter_complex',
        `[0:a]aresample=16000,${trimmed},adelay=300,apad=pad_dur=3[a];[1:a]aresample=16000,${trimmed},apad=pad_dur=0.5[b];[a][b]concat=n=2:v=0:a=1`, '-ac', '1', '-c:a', 'pcm_s16le', wav]);
      const { words } = await transcribeRange(wav, 0, 60 * US, {});
      const i = words.findIndex(x => last.test(x.text)), off = words[i + 1].startUs / US - 3;
      assert.ok(i > 0 && words[i].startUs / US < off + 0.15, `${first} ${JSON.stringify(words)}`);
    }
  });
});
