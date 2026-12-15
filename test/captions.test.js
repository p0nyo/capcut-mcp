// CC-088: SRT captions (capcut_import_captions, capcut_export_captions) on made-up projects.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup, media, findMaterial, segmentsOf } from './helpers/harness.js';
import { assetContent, sampleContent, MAIN_ID } from './helpers/fixtures.js';
import { parseSrt, wrapText, formatSrt, formatTime } from '../src/captions.js';

const draft = 'Sample';
const FAMILY = '👨‍👩‍👧';
const tmp = t => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'cc088-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const put = (dir, name, data) => { const f = path.join(dir, name); fs.writeFileSync(f, data); return f; };
const textTracks = c => c.tracks.map((tr, i) => ({ tr, i })).filter(x => x.tr.type === 'text');
const textOfSeg = (c, seg) => JSON.parse(findMaterial(c, seg.material_id).content);
// the captions of the tracks that import made (not the sample's own text track 2)
const made = c => textTracks(c).filter(x => x.i > 2).flatMap(x => x.tr.segments.map(s => ({ i: x.i, s, c: textOfSeg(c, s) })));

const SRT = [
  '﻿1', '00:00:01,000 --> 00:00:02,500', 'Hello <i>there</i>', 'second line',
  '', '2', '00:00:03.250 --> 00:00:04.999', `Emoji 😀 ${FAMILY} done`,
  '', '7', '00:01:00,001 --> 00:01:01,002', '{\\an8}Top <font color="red">red</font> and 1 < 2 and <3', ''].join('\r\n');

describe('parsing', () => {
  test('BOM, CRLF, dot milliseconds, any numbering, tags, no trailing blank line, multi-line', () => {
    const r = parseSrt(SRT);
    assert.deepEqual(r.problems, []); assert.deepEqual(r.skipped, []);
    assert.deepEqual(r.cues.map(c => [c.startUs, c.endUs]), [[1e6, 2.5e6], [3.25e6, 4.999e6], [60.001e6, 61.002e6]]);
    assert.deepEqual(r.cues.map(c => c.text), ['Hello there\nsecond line', `Emoji 😀 ${FAMILY} done`, 'Top red and 1 < 2 and <3']);
    assert.deepEqual(r.cues.map(c => c.number), ['1', '2', '7']);
    assert.equal(parseSrt('1\n00:00:00,000 --> 00:00:01,000\nlf only\nno trailing newline').cues[0].text, 'lf only\nno trailing newline');
    assert.equal(parseSrt('00:00:00,000 --> 00:00:01,000 X1:10 Y2:5\nno number').cues[0].endUs, 1e6);
  });
  test('bad times are problems with their line numbers; odd cues are skipped with reasons', () => {
    const r = parseSrt(['1', '00:00:61,000 --> 00:00:62,000', 'a', '', '2', '00:00:01,00 --> 00:00:02,000', 'b', '', '3', '100:00:00,000 --> 100:00:01,000', 'c', '', 'junk line', 'more', '',
      '5', '00:00:05,000 --> 00:00:05,000', 'zero', '', '6', '00:00:07,000 --> 00:00:06,000', 'backwards', '', '8', '00:00:08,000 --> 00:00:09,000', '<i> </i>', '', '9', '00:00:09,000 --> 00:00:10,000', 'ok'].join('\n'));
    assert.deepEqual(r.problems.map(p => p.line), [2, 6, 10, 13]);
    assert.deepEqual(r.skipped.map(s => [s.cue, s.line, s.reason.split(' ')[0]]), [['5', 17, 'zero'], ['6', 21, 'ends'], ['8', 25, 'no']]);
    assert.deepEqual(r.cues.map(c => c.text), ['ok']);
  });
  test('a spaces-only line ends a caption like an empty line', () => {
    const r = parseSrt('1\n00:00:01,000 --> 00:00:02,000\nx\n   \n2\n00:00:03,000 --> 00:00:04,000\ny\n');
    assert.deepEqual(r.problems, []); assert.deepEqual(r.cues.map(c => c.text), ['x', 'y']);
  });
  test('too many captions is refused', () => {
    const big = Array.from({ length: 3001 }, (_, i) => `${i + 1}\n00:00:00,000 --> 00:00:01,000\nx\n`).join('\n');
    assert.throws(() => parseSrt(big), /more than 3000/);
  });
});

describe('wrapping and formatting', () => {
  test('wraps at spaces, keeps breaks, never cuts an emoji', () => {
    assert.equal(wrapText('aaa bbb ccc ddd', 7), 'aaa bbb\nccc ddd');
    assert.equal(wrapText('one\ntwo three four', 9), 'one\ntwo three\nfour');
    assert.equal(wrapText('abcdefghij', 5), 'abcde\nfghij');
    const long = `${FAMILY}`.repeat(7) + '😀'.repeat(3);
    const out = wrapText(long, 5).split('\n');
    assert.deepEqual(out, [FAMILY.repeat(5), FAMILY.repeat(2) + '😀'.repeat(3)]);
    for (const l of out) assert.doesNotMatch(l, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    assert.throws(() => wrapText('x', 2), /5 to 200/);
  });
  test('times round to the millisecond, numbers start at 1', () => {
    assert.equal(formatTime(3661.0014 * 1e6), '01:01:01,001');
    assert.equal(formatSrt([{ startUs: 1_000_499, durUs: 1_000_000, text: 'a' }, { startUs: 5e6, durUs: 1, text: 'b' }]), '1\n00:00:01,000 --> 00:00:02,000\na\n\n2\n00:00:05,000 --> 00:00:05,001\nb\n');
    assert.equal(formatSrt([{ startUs: 1_000_500, durUs: 1_000_000, text: 'a' }]), '1\n00:00:01,001 --> 00:00:02,001\na\n');   // .5 ms rounds up, not down
    assert.equal(formatSrt([{ startUs: 1_000_000, durUs: 1_000_500, text: 'a' }]), '1\n00:00:01,000 --> 00:00:02,001\na\n');
    assert.throws(() => formatTime(100 * 3600e6), /100 hours|99 hours/);
  });
});

describe('import and export', () => {
  for (const fps of [24, 25, 30, 60]) test(`import then export gives the same text and times (${fps} fps project, odd times, emoji, multi-line, CRLF)`, async t => {
    const w = await setup(t), dir = tmp(t);
    w.add('Fps', { ...sampleContent(media), fps });
    const file = put(dir, 'in.srt', SRT);
    const r = await w.call('import_captions', { draft: 'Fps', file });
    assert.equal(r.imported, 3); assert.equal(r.skipped, 0); assert.equal(r.tracks.length, 1);
    const saved = (await w.call('save', { draft: 'Fps' }), w.content('Fps'));
    const clips = made(saved);
    assert.deepEqual(clips.map(x => [x.s.target_timerange.start, x.s.target_timerange.duration]), [[1e6, 1.5e6], [3.25e6, 1.749e6], [60.001e6, 1.001e6]]);
    for (const x of clips) { assert.equal(x.s.source_timerange.duration, x.s.target_timerange.duration); assert.deepEqual(x.c.styles[0].range, [0, Array.from(x.c.text).length]); }
    assert.equal(saved.tracks[r.tracks[0]].type, 'text'); assert.equal(saved.tracks[r.tracks[0]].name, 'Captions');
    assert.equal(saved.duration, 61.002e6);
    const v = await w.call('validate', { draft: 'Fps' }); assert.deepEqual(v.issues, []);
    const out = path.join(dir, 'out.srt');
    const e = await w.call('export_captions', { draft: 'Fps', trackIndex: r.tracks[0], file: out });
    assert.equal(e.written, 3);
    const back = parseSrt(fs.readFileSync(out, 'utf8')), orig = parseSrt(SRT);
    assert.deepEqual(back.cues.map(c => [c.startUs, c.endUs, c.text]), orig.cues.map(c => [c.startUs, c.endUs, c.text]));
    assert.deepEqual(back.cues.map(c => c.number), ['1', '2', '3']);
    assert.equal(fs.readFileSync(out, 'utf8').includes('\r'), false);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['in.srt', 'out.srt'], 'no temporary file is left');
  });

  test('one undo step removes everything; nothing reaches disk before save', async t => {
    const w = await setup(t), dir = tmp(t), before = w.content(draft), tl = await w.call('read_timeline', { draft });
    await w.call('import_captions', { draft, file: put(dir, 'a.srt', SRT) });
    assert.deepEqual(w.content(draft), before);
    assert.equal((await w.call('undo', { draft })).undone, true);
    assert.deepEqual(await w.call('read_timeline', { draft }), tl);
    assert.equal((await w.call('undo', { draft })).undone, false);
  });

  test('a bad file changes nothing and lists lines; skipInvalid imports the rest', async t => {
    const w = await setup(t), dir = tmp(t);
    const f = put(dir, 'b.srt', '1\n00:00:01,000 --> 00:00:02,000\nok\n\n2\n00:00:0x,000 --> 00:00:03,000\nbad\n');
    await w.refuses('import_captions', { draft, file: f }, /line 6: invalid time/);
    assert.equal((await w.call('undo', { draft })).undone, false, 'no session edit was made');
    const r = await w.call('import_captions', { draft, file: f, skipInvalid: true });
    assert.equal(r.imported, 1); assert.equal(r.skippedList[0].line, 6);
    await w.refuses('import_captions', { draft, file: put(dir, 'e.srt', '\n\n') }, /no usable captions/);
    await w.refuses('import_captions', { draft, file: put(dir, 'z.srt', '1\n00:00:01,000 --> 00:00:01,000\nzero\n') }, /no usable captions.*line 2: zero length/);
  });

  test('shift: later and earlier; captions that would start before 0 are dropped and reported', async t => {
    const w = await setup(t), dir = tmp(t);
    const f = put(dir, 's.srt', '1\n00:00:00,500 --> 00:00:01,000\nearly\n\n2\n00:00:02,000 --> 00:00:03,000\nlate\n');
    const r = await w.call('import_captions', { draft, file: f, shiftSec: -1.0004 });
    assert.equal(r.imported, 1); assert.equal(r.skippedList[0].line, 2); assert.match(r.skippedList[0].reason, /before 0/);
    const c = made(await (async () => { await w.save(); return w.content(); })());
    assert.equal(c[0].s.target_timerange.start, 999_600);                    // integer microseconds, no float drift
    const w2 = await setup(t);
    await w2.call('import_captions', { draft, file: f, shiftSec: 0.1 + 0.2 });
    await w2.save();
    assert.deepEqual(made(w2.content()).map(x => x.s.target_timerange.start), [800_000, 2_300_000]);
  });

  test('overlapping captions go on extra tracks; an existing track refuses overlap; validate is clean', async t => {
    const w = await setup(t), dir = tmp(t);
    const f = put(dir, 'o.srt', '1\n00:00:05,000 --> 00:00:08,000\nA\n\n2\n00:00:06,000 --> 00:00:09,000\nB\n\n3\n00:00:08,000 --> 00:00:10,000\nC\n\n4\n00:00:07,000 --> 00:00:07,500\nD\n');
    const r = await w.call('import_captions', { draft, file: f, trackName: 'Subs' });
    assert.equal(r.tracks.length, 3);
    const saved = await w.save();
    assert.deepEqual(r.tracks.map(i => saved.tracks[i].name), ['Subs', 'Subs 2', 'Subs 3']);
    assert.deepEqual(saved.tracks[r.tracks[0]].segments.map(s => textOfSeg(saved, s).text), ['A', 'C']);
    assert.deepEqual((await w.call('validate', { draft })).issues, []);
    const e = await w.call('export_captions', { draft, trackIndex: r.tracks[1], file: path.join(dir, 'lane2.srt') });
    assert.equal(e.written, 1);
    await w.refuses('import_captions', { draft, file: f, trackIndex: r.tracks[0] }, /overlap/);
    await w.refuses('import_captions', { draft, file: put(dir, 'v.srt', '1\n00:00:01,000 --> 00:00:02,000\nv\n'), trackIndex: 0 }, /not a text track/);
    await w.refuses('import_captions', { draft, file: put(dir, 'x.srt', '1\n00:00:01,000 --> 00:00:02,000\nover\n'), trackIndex: 2 }, /overlaps a clip already on track 2/);
    await w.call('import_captions', { draft, file: put(dir, 'y.srt', '1\n00:00:02,000 --> 00:00:03,000\nfits\n'), trackIndex: 2 });
    assert.equal(w.content().tracks[2].segments.length, 1);
    const many = Array.from({ length: 5 }, (_, i) => `${i}\n00:00:01,000 --> 00:00:02,000\nx${i}\n`).join('\n');
    await w.refuses('import_captions', { draft, file: put(dir, 'm.srt', many) }, /more than 4 tracks/);
  });

  test('maxLineChars wraps and reports; stylePreset gives captions the look of normal text', async t => {
    const w = await setup(t), dir = tmp(t);
    w.add('Plain', assetContent(media, MAIN_ID, { bare: true }));
    await w.call('save_text_style', { name: 'plain', draft: 'Plain', segmentId: 'SEG-TEXT' });
    const f = put(dir, 'w.srt', `1\n00:00:01,000 --> 00:00:02,000\nthis is a rather long caption line 😀😀😀😀😀😀\n`);
    const r = await w.call('import_captions', { draft, file: f, maxLineChars: 12, stylePreset: 'plain', fontSize: 31 });
    assert.equal(r.rewrapped, 1);
    const c = made(await (async () => { await w.save(); return w.content(); })())[0];
    assert.equal(c.c.text, 'this is a\nrather long\ncaption line\n😀😀😀😀😀😀');
    assert.equal(findMaterial(w.content(), c.s.material_id).font_size, 31);
    const plain = await w.call('add_text', { draft, text: 'normal', atSec: 20, stylePreset: 'plain', fontSize: 31 });
    await w.save();
    const n = segmentsOf(w.content()).find(s => s.id === plain.segmentId);
    const keep = m => { const { id, content, base_content, ...rest } = m; return rest; };
    assert.deepEqual(keep(findMaterial(w.content(), c.s.material_id)), keep(findMaterial(w.content(), n.material_id)));
    await w.refuses('import_captions', { draft, file: f, stylePreset: 'nope' }, /no saved text style/);
    await w.refuses('import_captions', { draft, file: f, maxLineChars: 3 }, /maxLineChars|>=5|too small|5/);
  });

  test('import file safety: relative path, extension, size, encoding, link, missing', async t => {
    const w = await setup(t), dir = tmp(t);
    await w.refuses('import_captions', { draft, file: 'rel.srt' }, /absolute/);
    await w.refuses('import_captions', { draft, file: put(dir, 'a.txt', 'x') }, /\.srt/);
    await w.refuses('import_captions', { draft, file: path.join(dir, 'none.srt') }, /not found/);
    await w.refuses('import_captions', { draft, file: put(dir, 'big.srt', Buffer.alloc(2 * 1024 * 1024 + 1, 0x20)) }, /too large/);
    await w.refuses('import_captions', { draft, file: put(dir, 'u16.srt', Buffer.from('﻿1\n', 'utf16le')) }, /UTF-16/);
    await w.refuses('import_captions', { draft, file: put(dir, 'bad.srt', Buffer.from([0x31, 0x0a, 0xff, 0xfe, 0xfd])) }, /UTF-8/);
    const real = put(dir, 'real.srt', '1\n00:00:01,000 --> 00:00:02,000\nx\n'); fs.symlinkSync(real, path.join(dir, 'link.srt'));
    await w.refuses('import_captions', { draft, file: path.join(dir, 'link.srt') }, /link/);
    await w.refuses('import_captions', { draft, file: path.join(dir, 'real.srt'), trackIndex: 99 }, /no track at index 99/);
    await w.refuses('import_captions', { draft: 'Missing', file: real }, /draft not found/);
    assert.equal((await w.call('undo', { draft })).undone, false);
  });

  test('export safety: path rules, no overwrite unless asked, links, CapCut folders, atomic', async t => {
    const w = await setup(t), dir = tmp(t);
    await w.call('import_captions', { draft, file: put(dir, 'i.srt', SRT) });
    const args = { draft, trackIndex: 3 };
    await w.refuses('export_captions', { ...args, file: 'rel.srt' }, /absolute/);
    await w.refuses('export_captions', { ...args, file: path.join(dir, 'o.txt') }, /\.srt/);
    await w.refuses('export_captions', { ...args, file: path.join(dir, 'nodir', 'o.srt') }, /folder does not exist/);
    await w.refuses('export_captions', { ...args, file: path.join(w.drafts, 'o.srt') }, /CapCut/);
    await w.refuses('export_captions', { ...args, file: path.join(w.dir(), 'o.srt') }, /CapCut/);
    fs.symlinkSync(w.drafts, path.join(dir, 'tolink')); await w.refuses('export_captions', { ...args, file: path.join(dir, 'tolink', 'o.srt') }, /CapCut/);
    await w.refuses('export_captions', { ...args, trackIndex: 0, file: path.join(dir, 'o.srt') }, /not a text track/);
    await w.refuses('export_captions', { ...args, trackIndex: 42, file: path.join(dir, 'o.srt') }, /no track at index/);
    const empty = await w.call('add_track', { draft, type: 'text' });
    await w.refuses('export_captions', { ...args, trackIndex: empty.trackIndex, file: path.join(dir, 'o.srt') }, /no text clips/);
    const f = path.join(dir, 'o.srt');
    const first = await w.call('export_captions', { ...args, file: f });
    assert.equal(first.unsavedEdits, true);
    fs.writeFileSync(f, 'mine');
    await w.refuses('export_captions', { ...args, file: f }, /already exists.*overwrite/);
    assert.equal(fs.readFileSync(f, 'utf8'), 'mine');
    await w.call('export_captions', { ...args, file: f, overwrite: true });
    assert.match(fs.readFileSync(f, 'utf8'), /^1\n00:00:01,000 --> 00:00:02,500\nHello there\nsecond line\n/);
    const victim = put(dir, 'victim.txt', 'keep'); fs.symlinkSync(victim, path.join(dir, 'l.srt'));
    await w.refuses('export_captions', { ...args, file: path.join(dir, 'l.srt'), overwrite: true }, /link/);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
    assert.deepEqual(fs.readdirSync(dir).filter(x => x.includes('mcptmp')), []);
  });

  test('existing track: touching clips are fine, overlapping ones are not', async t => {
    const w = await setup(t), dir = tmp(t);      // track 2 holds a clip from 0.5 s to 1.5 s
    await w.call('import_captions', { draft, file: put(dir, 'a.srt', '1\n00:00:01,500 --> 00:00:02,000\nafter\n\n2\n00:00:00,000 --> 00:00:00,500\nbefore\n'), trackIndex: 2 });
    assert.equal((await w.call('read_timeline', { draft })).tracks[2].segments.length, 3);
    await w.refuses('import_captions', { draft, file: put(dir, 'b.srt', '1\n00:00:02,000 --> 00:00:03,000\na\n\n2\n00:00:03,000 --> 00:00:04,000\nb\n\n3\n00:00:03,999 --> 00:00:05,000\nc\n'), trackIndex: 2 }, /overlap/);
    await w.call('import_captions', { draft, file: put(dir, 'c.srt', '1\n00:00:03,000 --> 00:00:04,000\na\n\n2\n00:00:04,000 --> 00:00:05,000\nb\n'), trackIndex: 2 });
    await w.refuses('import_captions', { draft, file: put(dir, 'd.srt', '1\n00:00:01,499 --> 00:00:01,600\nx\n'), trackIndex: 2 }, /overlaps a clip already/);
  });

  test('a pipe or other non-file is refused quickly instead of hanging the server', { skip: process.platform === 'win32', timeout: 20000 }, async t => {
    const w = await setup(t), dir = tmp(t), fifo = path.join(dir, 'p.srt');
    execFileSync('mkfifo', [fifo]);
    await w.refuses('import_captions', { draft, file: fifo }, /not a regular file/);
    await w.refuses('import_captions', { draft, file: dir + '.srt' }, /not found/);
    assert.equal((await w.call('list_drafts')).drafts.length > 0, true, 'the server still answers');
  });

  test('emoji captions keep code-point style ranges with a stylePreset, in import and add_text', async t => {
    const w = await setup(t), dir = tmp(t), text = `a😀${FAMILY}b`, n = Array.from(text).length;
    w.add('Plain', assetContent(media, MAIN_ID, { bare: true }));
    await w.call('save_text_style', { name: 'plain', draft: 'Plain', segmentId: 'SEG-TEXT' });
    const r = await w.call('import_captions', { draft, file: put(dir, 'e.srt', `1\n00:00:01,000 --> 00:00:02,000\n${text}\n`), stylePreset: 'plain' });
    const a = await w.call('add_text', { draft, text, atSec: 5, stylePreset: 'plain' });
    const b = await w.call('add_text', { draft, text, atSec: 6 });
    await w.save();
    const c = w.content();
    for (const id of [r.segmentIds[0], a.segmentId, b.segmentId]) {
      const seg = segmentsOf(c).find(s => s.id === id), tc = textOfSeg(c, seg);
      assert.equal(tc.text, text); assert.deepEqual(tc.styles.map(s => s.range), [[0, n]]);
    }
  });

  test('export drops NUL characters from the text', async t => {
    const w = await setup(t), dir = tmp(t), f = path.join(dir, 'n.srt');
    const a = await w.call('add_track', { draft, type: 'text' });
    await w.call('add_text', { draft, text: 'a\u0000b', atSec: 1, durSec: 1, trackIndex: a.trackIndex });
    await w.call('export_captions', { draft, trackIndex: a.trackIndex, file: f });
    assert.equal(fs.readFileSync(f, 'utf8'), '1\n00:00:01,000 --> 00:00:02,000\nab\n');
  });

  test('exporting the sample text track works on a normal project', async t => {
    const w = await setup(t), dir = tmp(t), f = path.join(dir, 's.srt');
    const r = await w.call('export_captions', { draft, trackIndex: 2, file: f });
    assert.equal(r.written, 1); assert.equal(r.unsavedEdits, undefined);
    assert.equal(fs.readFileSync(f, 'utf8'), '1\n00:00:00,500 --> 00:00:01,500\nHello\n');
  });
});
