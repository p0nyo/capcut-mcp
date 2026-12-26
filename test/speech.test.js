// CC-125: capcut_speak. Most tests use a stub `say` (CAPCUT_SAY_BIN) so they do not depend on audio hardware or installed voices:
// the stub makes a tone 0.05 s long per character (at 175 wpm; scaled by -r). One test uses the real `say` and is skipped without it.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { setup, findSegment, findMaterial } from './helpers/harness.js';
import { US } from './helpers/fixtures.js';
import { cleanSpeech, languageWarning, listVoices, chooseVoice } from '../src/speech.js';

const draft = 'Sample';
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-speech-test-')));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const LOG = path.join(dir, 'say.log');
const STUB = path.join(dir, 'say-stub.mjs');
fs.writeFileSync(STUB, `#!${process.execPath}
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(LOG)}, JSON.stringify(a) + '\\n');
if (a[0] === '-v' && a[1] === '?') {
  process.stdout.write('Alex                en_US    # Hello! My name is Alex.\\nEddy (English (US))  en_US    # Hello! My name is Eddy.\\nAm\\u00e9lie             fr_CA    # Bonjour!\\nSilent              en_US    # nothing\\nBroken              en_US    # fails\\nKyoko               ja_JP    # konnichiwa\\n');
  process.exit(0);
}
const get = k => { const i = a.indexOf(k); return i < 0 ? undefined : a[i + 1]; };
const voice = get('-v'), rate = Number(get('-r') || 175), out = get('-o'), file = get('-f');
if (voice === 'Broken') { process.stderr.write('Voice not available'); process.exit(1); }
const text = fs.readFileSync(file, 'utf8').trim();
const sec = Math.max(0.2, text.length * 0.05 * 175 / rate);
const src = voice === 'Silent' ? 'anullsrc=r=22050:cl=mono' : 'sine=frequency=300:sample_rate=22050';
const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', src, '-t', String(sec), '-c:a', 'pcm_s16be', '-f', 'aiff', out]);
process.exit(r.status);
`, { mode: 0o755 });
const env = { CAPCUT_SAY_BIN: STUB };
const calls = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []);
const srtFile = (name, body) => { const f = path.join(dir, name); fs.writeFileSync(f, body); return f; };
// the level of `file` after being placed at startSec in a silent mix: [span level, level outside]
const level = (file, from, to) => {
  const r = spawnSync('ffmpeg', ['-v', 'info', '-nostdin', '-i', file, '-af', `atrim=start=${from}:end=${to},volumedetect`, '-f', 'null', '-'], { encoding: 'utf8' });
  const m = /max_volume: (-?[\d.]+|-inf) dB/.exec(r.stderr)?.[1];
  return m === undefined || m === '-inf' ? -Infinity : Number(m);
};
const durOf = f => parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString());

describe('speech helpers', () => {
  test('cleanSpeech drops emoji, speech commands, controls and extra spaces', () => {
    assert.equal(cleanSpeech('Hi 😀 there\n\n  [[volm 0.1]] you👨‍👩‍👧\u0007'), 'Hi there [ [volm 0.1] ] you');
    assert.equal(cleanSpeech('😀 🎉'), '');
    assert.equal(cleanSpeech(null), '');
  });
  test('language warning', () => {
    const v = { name: 'Amelie', lang: 'fr_CA' }, e = { name: 'Alex', lang: 'en_US' };
    assert.match(languageWarning(v, 'This is the end of the road'), /looks English/);
    assert.equal(languageWarning(v, 'Bonjour à tous'), undefined);
    assert.match(languageWarning(e, 'こんにちは世界'), /not in the Latin alphabet/);
    assert.equal(languageWarning(e, 'Hello there'), undefined);
    assert.equal(languageWarning(undefined, 'anything'), undefined);
  });
  test('voices parse (names with spaces and brackets), unknown voices are refused with the list', () => {
    process.env.CAPCUT_SAY_BIN = STUB;
    try {
      const voices = listVoices();
      assert.deepEqual(voices.map(x => x.name), ['Alex', 'Eddy (English (US))', 'Amélie', 'Silent', 'Broken', 'Kyoko']);
      assert.equal(chooseVoice(voices, 'alex').name, 'Alex');
      assert.equal(chooseVoice(voices, undefined), undefined);
      assert.throws(() => chooseVoice(voices, '-f /etc/passwd'), /unknown voice.*Alex/);
    } finally { delete process.env.CAPCUT_SAY_BIN; }
  });
});

for (const style of ['mac', 'windows']) describe(`speak: ${style} project`, () => {
  test('text: one clip at atSec in the project folder; audible; the text never reaches argv; saved copies in sync; undo is one step', async t => {
    fs.rmSync(LOG, { force: true });
    const w = await setup(t, { style, env }), before = w.content();
    const text = '-v ?  --help; $(touch /tmp/pwned) Hello world';
    const r = await w.call('speak', { draft, text, voice: 'Alex', rate: 200, atSec: 4 });
    assert.equal(r.voice, 'Alex'); assert.equal(r.lines.length, 1);
    const l = r.lines[0];
    assert.equal(l.startSec, 4);
    assert.ok(Math.abs(l.speechSec - text.length * 0.05 * 175 / 200) < 0.1, `${l.speechSec}`);
    assert.ok(l.maxDb > -30, `max ${l.maxDb}`);
    assert.equal(r.totalSpeechSec, l.speechSec); assert.ok(Math.abs(r.endSec - (4 + l.speechSec)) < 0.002);
    assert.ok(r.files[0].startsWith(w.file('Resources/mcp_speech/')) && r.files[0].endsWith('.wav'), r.files[0]);
    assert.ok(level(r.files[0], 0, l.speechSec) > -30);
    const say = calls().filter(c => c[0] !== '-v' || c[1] !== '?');
    assert.equal(say.length, 1);
    assert.ok(!say[0].join(' ').includes('Hello') && !say[0].join(' ').includes('pwned'), 'the text is not an argument');
    assert.deepEqual(say[0].slice(0, 4), ['-v', 'Alex', '-r', '200']);
    assert.ok(!fs.existsSync('/tmp/pwned'));
    assert.deepEqual(fs.readdirSync(w.file('Resources/mcp_speech')), [path.basename(r.files[0])], 'no partial files');
    const saved = await w.save();
    const seg = findSegment(saved, r.lines[0].segmentId), m = findMaterial(saved, seg.material_id);
    assert.equal(seg.target_timerange.start, 4 * US); assert.equal(m.path, r.files[0]);
    assert.equal(saved.tracks[r.tracks[0]].type, 'audio'); assert.equal(saved.tracks[r.tracks[0]].name, 'Speech');
    assert.equal((await w.call('validate', { draft })).ok, true);
    // undo is one step
    const w2 = await setup(t, { style, env });
    const r2 = await w2.call('speak', { draft, text: 'Hello' });
    assert.equal((await w2.call('undo', { draft })).undone, true);
    assert.equal(JSON.stringify((await w2.call('read_timeline', { draft, detail: 'full' })).tracks.length), String(before.tracks.length));
    assert.ok(fs.existsSync(r2.files[0]), 'the file stays after undo');
  });

  test('captions: one clip per caption at its start; a long line is reported, never trimmed; fitRate speeds it up within bounds', async t => {
    const w = await setup(t, { style, env });
    const f = srtFile('c.srt', '1\n00:00:01,000 --> 00:00:03,000\nShort one\n\n2\n00:00:05,000 --> 00:00:06,000\nThis caption has far too many words for one second\n\n3\n00:00:09,000 --> 00:00:10,000\nTiny bit longer\n');
    const imp = await w.call('import_captions', { draft, file: f }), ti = imp.tracks[0];
    const r = await w.call('speak', { draft, captionTrack: ti, voice: 'Alex' });
    assert.deepEqual(r.lines.map(l => l.startSec), [1, 5, 9]);
    assert.equal(r.lines[0].overrunSec, undefined);
    assert.ok(r.lines[1].overrunSec >= 1.4, JSON.stringify(r.lines[1]));
    assert.ok(Math.abs(r.lines[1].speechSec - 'This caption has far too many words for one second'.length * 0.05) < 0.05, 'full length kept');
    assert.deepEqual(r.overruns.map(o => o.line), [2]);
    assert.match(r.warnings.join(' '), /longer than their caption/);
    assert.ok(Math.abs(r.totalSpeechSec - r.lines.reduce((n, l) => n + l.speechSec, 0)) < 0.01);
    // with fitRate: line 3 (0.75 s in 1 s) fits, line 2 needs 2.5x so it is sped up by the limit and still reported
    const w2 = await setup(t, { style, env });
    await w2.call('import_captions', { draft, file: f });
    const r2 = await w2.call('speak', { draft, captionTrack: ti, voice: 'Alex', fitRate: 1.5 });
    assert.equal(r2.lines[1].speedUp, 1.5);
    assert.ok(Math.abs(r2.lines[1].speechSec - r.lines[1].speechSec / 1.5) < 0.06, `${r2.lines[1].speechSec}`);
    assert.ok(r2.lines[1].overrunSec > 0.3 && r2.lines[1].overrunSec < r.lines[1].overrunSec);
    assert.match(r2.warnings.join(' '), /as far as fitRate allows/);
    const sped = await w2.call('speak', { draft, captionTrack: ti, voice: 'Alex', fitRate: 1.5 }).catch(() => null);
    assert.ok(sped, 'a second run adds more speech');
  });

  test('fitRate makes a line that is only a little long fit', async t => {
    const w = await setup(t, { style, env });
    await w.call('import_captions', { draft, file: srtFile('f.srt', '1\n00:00:01,000 --> 00:00:02,000\nTwenty four characters!!\n') });
    const r = await w.call('speak', { draft, captionTrack: 3, voice: 'Alex', fitRate: 1.5 });
    assert.equal(r.lines[0].overrunSec, undefined, JSON.stringify(r.lines[0]));
    assert.ok(r.lines[0].speedUp > 1 && r.lines[0].speedUp < 1.3);
    assert.ok(r.lines[0].speechSec <= 1.03);
    assert.ok(Math.abs(durOf(r.files[0]) - r.lines[0].speechSec) < 0.01);
  });

  test('speech that runs into the next line goes on a second track; an existing track refuses the overlap; nothing is left behind', async t => {
    const w = await setup(t, { style, env });
    await w.call('import_captions', { draft, file: srtFile('o.srt', '1\n00:00:01,000 --> 00:00:01,900\nThis is a long caption line\n\n2\n00:00:02,000 --> 00:00:06,000\nSecond\n') });
    const r = await w.call('speak', { draft, captionTrack: 3, voice: 'Alex', trackName: 'VO' });
    assert.ok(r.lines[0].overlapsNextSec > 0, JSON.stringify(r.lines[0]));
    assert.equal(r.tracks.length, 2);
    const saved = await w.save();
    assert.deepEqual(r.tracks.map(i => saved.tracks[i].name), ['VO', 'VO 2']);
    assert.ok(r.lines[0].overrunSec > 0.4 && r.overruns.length === 1);
    const before = fs.readdirSync(w.file('Resources/mcp_speech')).length;
    await w.refuses('speak', { draft, captionTrack: 3, voice: 'Alex', trackIndex: 1 }, /overlap/);
    assert.equal(fs.readdirSync(w.file('Resources/mcp_speech')).length, before, 'refused run leaves no files');
  });

  test('repeated runs make new files; an earlier file is never overwritten', async t => {
    const w = await setup(t, { style, env });
    const a = await w.call('speak', { draft, text: 'Same words' }), b = await w.call('speak', { draft, text: 'Same words' });
    assert.notEqual(a.files[0], b.files[0]);
    assert.equal(fs.readdirSync(w.file('Resources/mcp_speech')).length, 2);
  });

  test('refusals: empty, emoji-only, both or neither, huge, bad voice, bad rate/fitRate, wrong track types, atSec with captions; no files', async t => {
    const w = await setup(t, { style, env });
    await w.refuses('speak', { draft, text: '   ' }, /nothing to speak/);
    await w.refuses('speak', { draft, text: '😀🎉' }, /nothing to speak/);
    await w.refuses('speak', { draft }, /either text or captionTrack/);
    await w.refuses('speak', { draft, text: 'a', captionTrack: 2 }, /either text or captionTrack/);
    await w.refuses('speak', { draft, text: 'a'.repeat(20001) }, /too long/);
    await w.refuses('speak', { draft, text: 'a'.repeat(90000) }, /too long/);
    await w.refuses('speak', { draft, text: 'hi', voice: 'Nobody' }, /unknown voice "Nobody".*Alex/);
    await w.refuses('speak', { draft, text: 'hi', voice: '--version' }, /unknown voice/);
    await w.refuses('speak', { draft, text: 'hi', rate: 5 }, /rate must be/);
    await w.refuses('speak', { draft, text: 'hi', fitRate: 3 }, /fitRate must be/);
    await w.refuses('speak', { draft, text: 'hi', trackIndex: 0 }, /audio track/);
    await w.refuses('speak', { draft, text: 'hi', trackIndex: 1 }, /overlap/);
    await w.refuses('speak', { draft, text: 'hi', trackIndex: 99 }, /no track at index 99/);
    await w.refuses('speak', { draft, captionTrack: 0 }, /not a text track/);
    await w.refuses('speak', { draft, captionTrack: 99 }, /no track at index 99/);
    await w.refuses('speak', { draft, captionTrack: 2, atSec: 3 }, /atSec is for text/);
    await w.refuses('speak', { draft, captionTrack: 2, atSec: 0 }, /atSec is for text/);
    await w.refuses('speak', { draft, text: 'hi', voice: 'Broken' }, /say. failed.*Voice not available/);
    await w.refuses('speak', { draft, text: 'hi', voice: 'Silent' }, /silent/);
    assert.ok(!fs.existsSync(w.file('Resources/mcp_speech')), 'no folder is left behind');
    assert.equal(JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' })).includes('mcp_speech'), false);
  });

  test('CapCut running is refused, dryRun still works and writes nothing', async t => {
    const w = await setup(t, { style, env });
    w.setCapCut('open');
    await w.refuses('speak', { draft, text: 'hi' }, /CapCut is running/);
    const d = await w.call('speak', { draft, text: 'Hello there world', rate: 100, dryRun: true });
    assert.equal(d.dryRun, true); assert.equal(d.lineCount, 1);
    assert.ok(d.voices.includes('Alex (en_US)')); assert.ok(d.lines[0].estimatedSec > 0);
    assert.ok(!fs.existsSync(w.file('Resources/mcp_speech')));
  });

  test('captions with styles, emoji and several lines; empty ones are skipped and reported; non-English voice warns', async t => {
    const w = await setup(t, { style, env });
    await w.call('import_captions', { draft, file: srtFile('s.srt', '1\n00:00:01,000 --> 00:00:03,000\n<b>Bold</b> 😀\nsecond line\n\n2\n00:00:04,000 --> 00:00:05,000\n🎉\n\n3\n00:00:06,000 --> 00:00:08,000\nThis is the end\n'), style: { bold: true } });
    const r = await w.call('speak', { draft, captionTrack: 3, voice: 'Amélie' });
    assert.equal(r.lines.length, 2); assert.equal(r.skipped.length, 1); assert.match(r.skipped[0].reason, /nothing to speak/);
    assert.match(r.warnings.join(' '), /looks English/);
    assert.equal(r.lines[0].text, 'Bold second line');
    const said = calls().filter(c => c.includes('Amélie')).length; assert.ok(said >= 2);
  });

  test('the draft the sample already has: its own text track works as captionTrack', async t => {
    const w = await setup(t, { style, env });
    const r = await w.call('speak', { draft, captionTrack: 2, voice: 'Alex' });
    assert.equal(r.lines.length, 1); assert.equal(r.lines[0].startSec, 0.5);
    assert.equal(r.lines[0].text, 'Hello');
  });
});

describe('speak: limits and missing say', () => {
  test('too many captions are refused; a missing say is reported', async t => {
    const w = await setup(t, { env });
    await w.call('import_captions', { draft, file: srtFile('many.srt', Array.from({ length: 301 }, (_, i) => { const s = i * 2, h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60, p = n => String(n).padStart(2, '0'); return `${i + 1}\n${p(h)}:${p(m)}:${p(x)},000 --> ${p(h)}:${p(m)}:${p(x)},500\nx${i}\n`; }).join('\n')) });
    await w.refuses('speak', { draft, captionTrack: 3 }, /at most 300/);
    const n = await setup(t, { env: { CAPCUT_SAY_BIN: path.join(dir, 'does-not-exist') } });
    await n.refuses('speak', { draft, text: 'hi' }, /needs the `say` command/);
    await n.refuses('speak', { draft, text: 'hi', dryRun: true }, /needs the `say` command/);
  });
});

const REAL = fs.existsSync('/usr/bin/say') && process.platform === 'darwin';
describe('speak: real say', { skip: !REAL && 'macOS say is not available' }, () => {
  test('real voice: audible in the file and in the placed span of the saved timeline', async t => {
    const voices = listVoices(), en = voices.find(v => /^en[_-]/.test(v.lang));
    if (!en) return t.skip('no English voice installed');
    const w = await setup(t);
    const r = await w.call('speak', { draft, text: 'Hello. This is a test of speech.', voice: en.name, atSec: 5 });
    assert.ok(r.lines[0].speechSec > 1 && r.lines[0].speechSec < 8, `${r.lines[0].speechSec}`);
    assert.ok(r.lines[0].maxDb > -35, `${r.lines[0].maxDb}`);
    const saved = await w.save();
    const seg = findSegment(saved, r.lines[0].segmentId), file = findMaterial(saved, seg.material_id).path, start = seg.target_timerange.start / US, len = seg.target_timerange.duration / US;
    // the saved timeline's span rendered into a silent mix: loud inside the span, silent before it
    const mix = path.join(dir, 'mix.wav');
    const x = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-t', String(start + len + 1), '-i', 'anullsrc=r=44100:cl=mono', '-i', file, '-filter_complex', `[1]adelay=${Math.round(start * 1000)}[a];[0][a]amix=inputs=2:duration=first:normalize=0`, mix]);
    assert.equal(x.status, 0);
    assert.ok(level(mix, start, start + len) > -35, 'audible in the timeline span');
    assert.equal(level(mix, 0, start - 0.1) < -80, true, 'silent before it');
  });
});
