// capcut_inspect_media (CC-128): contact sheet, length, size, rotation, sound level and transcript, on generated media.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { inspectMedia, rotationOf, FOOTAGE } from '../src/footage.js';
import { setup } from './helpers/harness.js';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc128-')));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a], { stdio: ['ignore', 'ignore', 'pipe'] });
const names = r => r.files.map(f => f.file);
const skippedBy = (r, n) => r.skipped.find(s => s.file === n)?.reason;
const entries = d => fs.readdirSync(d, { recursive: true }).sort();
const sheetSize = (r, f) => { const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', path.join(r.outputFolder, f.contactSheet)]).toString().trim().split(','); return out.map(Number); };

// a mixed folder
const media = path.join(root, 'media'); fs.mkdirSync(path.join(media, 'sub'), { recursive: true });
const m = n => path.join(media, n);
ff('-f', 'lavfi', '-i', 'testsrc=s=320x180:r=30:d=4', '-f', 'lavfi', '-i', 'sine=f=440:d=4', '-c:v', 'mpeg4', '-c:a', 'aac', m('talk.mp4'));
ff('-display_rotation', '90', '-i', m('talk.mp4'), '-c', 'copy', m('turned.mp4'));
ff('-f', 'lavfi', '-i', 'testsrc=s=160x90:r=30:d=2', '-c:v', 'mpeg4', m('silent picture.mp4'));
ff('-f', 'lavfi', '-i', 'testsrc=s=160x90:r=30:d=6', '-vf', "select='not(mod(n,3))',setpts=N/(10*TB)", '-fps_mode', 'vfr', '-c:v', 'mpeg4', m('vfr.mp4'));
ff('-f', 'lavfi', '-i', 'sine=f=300:d=2', '-c:a', 'pcm_s16le', m('tone.wav'));
ff('-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono:d=1', '-c:a', 'pcm_s16le', m('quiet.wav'));
ff('-f', 'lavfi', '-i', 'smptebars=s=200x100', '-frames:v', '1', m('still.png'));
ff('-f', 'lavfi', '-i', 'testsrc=s=64x64:r=5:d=2', m('moving.gif'));
ff('-f', 'lavfi', '-i', 'testsrc=s=64x64', '-frames:v', '1', m('one frame.gif'));
fs.writeFileSync(m('notes.txt'), 'just some notes\n');
fs.writeFileSync(m('fake.mp4'), 'this is text, not a video\n'.repeat(50));
fs.writeFileSync(m('hls.mp4'), '#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:1,\n/etc/hosts\n');   // a playlist in disguise must not be followed
fs.writeFileSync(m('empty.mov'), '');
fs.writeFileSync(m('.hidden.mp4'), fs.readFileSync(m('talk.mp4')));
fs.writeFileSync(m('cut off.mp4'), fs.readFileSync(m('talk.mp4')).subarray(0, 30000));
fs.writeFileSync(m('-dash "quote" \'q\' é.mp4'), fs.readFileSync(m('talk.mp4')));
fs.copyFileSync(m('tone.wav'), path.join(media, 'sub', 'deep.wav'));
fs.copyFileSync(m('talk.mp4'), m('tape: 1.mp4'));
const outside = path.join(root, 'outside'); fs.mkdirSync(outside); fs.copyFileSync(m('tone.wav'), path.join(outside, 'elsewhere.wav'));
fs.symlinkSync(path.join(outside, 'elsewhere.wav'), m('escape.wav'));
fs.symlinkSync(m('tone.wav'), m('inside link.wav'));
const before = entries(media);

describe('a mixed folder', () => {
  let r;
  test('every readable file is described, the rest are skipped with a reason', async () => {
    r = await inspectMedia({ folder: media });
    assert.equal(r.folder, 'media');
    assert.deepEqual(names(r).sort(), ['-dash "quote" \'q\' é.mp4', 'inside link.wav', 'moving.gif', 'one frame.gif', 'quiet.wav', 'silent picture.mp4', 'still.png', 'tape: 1.mp4', 'talk.mp4', 'tone.wav', 'turned.mp4', 'vfr.mp4'].sort().concat(names(r).filter(n => n === 'cut off.mp4')).sort());
    assert.match(skippedBy(r, 'notes.txt'), /not a media file/);
    assert.match(skippedBy(r, 'fake.mp4'), /not a media file/);
    assert.match(skippedBy(r, 'hls.mp4'), /not a media file/);
    assert.match(skippedBy(r, 'empty.mov'), /empty file/);
    assert.match(skippedBy(r, 'escape.wav'), /outside the folder/);
    assert.equal(r.hiddenSkipped, 1);
    assert.ok(!names(r).includes('.hidden.mp4') && !r.skipped.some(s => s.file === '.hidden.mp4'));
    assert.ok(!names(r).includes('deep.wav'), 'not recursive by default');
  });
  test('only names are reported, no paths', () => {
    const text = JSON.stringify({ ...r, folder: undefined, outputFolder: undefined });
    assert.ok(!text.includes(root) && !text.includes(os.tmpdir()), text.slice(0, 300));
  });
  test('the media folder is untouched', () => { assert.deepEqual(entries(media), before); });
  test('video: length, size, fps, sound, and a contact sheet that exists', () => {
    const f = r.files.find(x => x.file === 'talk.mp4');
    assert.equal(f.kind, 'video'); assert.equal(f.width, 320); assert.equal(f.height, 180); assert.equal(f.rotationDeg, 0);
    assert.ok(Math.abs(f.durationSec - 4) < 0.1); assert.equal(f.fps, 30);
    assert.equal(f.sizeBytes, fs.statSync(m('talk.mp4')).size);
    assert.equal(f.hasAudio, true); assert.ok(f.sound.meanDb < -10 && f.sound.meanDb > -40 && f.sound.peakDb > f.sound.meanDb, JSON.stringify(f.sound));
    assert.equal(f.frameTimesSec.length, 8); assert.equal(f.grid, '4x2');
    assert.ok(f.frameTimesSec.every((t, i, a) => t > 0 && t < 4 && (!i || t > a[i - 1])));
    assert.ok(fs.statSync(path.join(r.outputFolder, f.contactSheet)).size > 500);
    const [w, h] = sheetSize(r, f); assert.ok(w >= 4 * 240 && w < 4 * 240 + 30 && h >= 2 * 135 && h < 2 * 135 + 30, `${w}x${h}`);
  });
  test('a turned video reports the displayed size, the rotation, and an upright sheet', () => {
    const f = r.files.find(x => x.file === 'turned.mp4');
    assert.equal(f.rotationDeg, 270); assert.equal(f.width, 180); assert.equal(f.height, 320); assert.equal(f.codedWidth, 320);
    const [w, h] = sheetSize(r, f); assert.ok(w < h * 4 / 2 * 1.0 + 40 && h > 2 * 200, `${w}x${h}: frames are portrait, 4 across and 2 down`);
  });
  test('no audio, silent audio, audio only', () => {
    assert.equal(r.files.find(x => x.file === 'silent picture.mp4').sound, 'no audio');
    const q = r.files.find(x => x.file === 'quiet.wav'); assert.equal(q.sound.silent, true); assert.equal(q.kind, 'audio'); assert.equal(q.contactSheet, undefined);
    const t = r.files.find(x => x.file === 'tone.wav'); assert.equal(t.kind, 'audio'); assert.ok(Math.abs(t.durationSec - 2) < 0.1); assert.ok(t.sound.meanDb > -40);
  });
  test('variable frame rate is flagged', () => {
    assert.equal(r.files.find(x => x.file === 'vfr.mp4').variableFrameRate, true);
    assert.equal(r.files.find(x => x.file === 'talk.mp4').variableFrameRate, undefined);
  });
  test('images and gifs', () => {
    const p = r.files.find(x => x.file === 'still.png'); assert.equal(p.kind, 'image'); assert.equal(p.width, 200); assert.equal(p.height, 100); assert.equal(p.durationSec, undefined); assert.equal(p.sound, 'no audio'); assert.equal(p.frameTimesSec.length, 1);
    const g = r.files.find(x => x.file === 'moving.gif'); assert.equal(g.kind, 'video'); assert.equal(g.animated, true); assert.ok(g.frameTimesSec.length > 1);
    assert.equal(r.files.find(x => x.file === 'one frame.gif').kind, 'image');
  });
  test('a truncated file is skipped or described without failing the call', () => {
    const f = r.files.find(x => x.file === 'cut off.mp4'), s = skippedBy(r, 'cut off.mp4');
    assert.ok(f || s, 'listed one way or the other');
    if (s) assert.match(s, /not a media file/);
  });
  test('odd file names work (leading dash, quotes, accents)', () => { assert.ok(r.files.some(x => x.file === '-dash "quote" \'q\' é.mp4' && x.contactSheet)); });
  test('a name with a colon or a leading dash still gets its sound level (file: prefix)', () => {
    for (const n of ['tape: 1.mp4', '-dash "quote" \'q\' é.mp4']) assert.ok(r.files.find(x => x.file === n).sound.meanDb < 0, n);
  });
  test('recursive looks into sub folders, only as deep as asked', async () => {
    const d = await inspectMedia({ folder: media, recursive: true, maxDepth: 2 }); assert.ok(names(d).includes('deep.wav'));
    const one = await inspectMedia({ folder: media, recursive: true, maxDepth: 1 }); assert.ok(!names(one).includes('deep.wav'));
  });
});

describe('explicit files and options', () => {
  test('a list of files, with missing ones, folders and text skipped', async () => {
    const r = await inspectMedia({ files: [m('talk.mp4'), path.join(media, 'nope.mp4'), path.join(media, 'sub'), m('notes.txt')], frames: 3, thumbWidth: 100, format: 'png' });
    assert.deepEqual(names(r), ['talk.mp4']); assert.equal(r.files[0].frameTimesSec.length, 3); assert.match(r.files[0].contactSheet, /\.png$/);
    assert.equal(skippedBy(r, 'nope.mp4'), 'file not found'); assert.match(skippedBy(r, 'sub'), /folder/); assert.ok(skippedBy(r, 'notes.txt'));
    const [w] = sheetSize(r, r.files[0]); assert.ok(w >= 300 && w < 330, String(w));
  });
  test('a short clip gets fewer frames; a sheet is never overwritten', async () => {
    const out = path.join(root, 'sheets');
    const a = await inspectMedia({ files: [m('silent picture.mp4')], frames: 12, outputFolder: out }), b = await inspectMedia({ files: [m('silent picture.mp4')], frames: 12, outputFolder: out });
    assert.equal(a.outputFolder, out); assert.equal(a.files[0].frameTimesSec.length, 8); assert.notEqual(a.files[0].contactSheet, b.files[0].contactSheet);
    assert.equal(fs.readdirSync(out).length, 2);
  });
  test('arguments are checked', async () => {
    await assert.rejects(inspectMedia({}), /either files/);
    await assert.rejects(inspectMedia({ files: [m('talk.mp4')], folder: media }), /either files/);
    await assert.rejects(inspectMedia({ files: ['relative.mp4'] }), /absolute/);
    await assert.rejects(inspectMedia({ files: [m('talk.mp4')], frames: 13 }), /frames/);
    await assert.rejects(inspectMedia({ files: [m('talk.mp4')], thumbWidth: 5000 }), /thumbWidth/);
    await assert.rejects(inspectMedia({ folder: path.join(root, 'missing') }), /not found/);
    await assert.rejects(inspectMedia({ folder: m('talk.mp4') }), /not a folder/);
  });
  test('rotation: display matrix and the old rotate tag', () => {
    assert.equal(rotationOf({ side_data_list: [{ rotation: -90 }] }), 90);
    assert.equal(rotationOf({ side_data_list: [{ rotation: 90 }] }), 270);
    assert.equal(rotationOf({ side_data_list: [{ rotation: -180 }] }), 180);
    assert.equal(rotationOf({ tags: { rotate: '90' } }), 90);
    assert.equal(rotationOf({ tags: { rotate: '-90' } }), 270);
    assert.equal(rotationOf({}), 0);
  });
});

describe('limits and the output folder', () => {
  test('more than 100 files in a list is refused; a folder is paged', async () => {
    await assert.rejects(inspectMedia({ files: Array.from({ length: 101 }, (_, i) => `/x/${i}.mp4`) }), /at most 100/);
    const big = path.join(root, 'big'); fs.mkdirSync(big);
    for (let i = 0; i < 105; i++) fs.writeFileSync(path.join(big, `f${String(i).padStart(3, '0')}.txt`), 'x');
    const r = await inspectMedia({ folder: big });
    assert.equal(r.skippedCount, 100); assert.equal(r.filesInFolder, 105); assert.match(r.message, /offset 100/);
    const r2 = await inspectMedia({ folder: big, offset: 100 }); assert.equal(r2.skippedCount, 5); assert.equal(r2.message, undefined);
  });
  test('outputFolder inside the media folder, inside a project folder or a bad path is refused', async () => {
    await assert.rejects(inspectMedia({ files: [m('talk.mp4')], outputFolder: path.join(media, 'sheets') }), /must not be inside/);
    await assert.rejects(inspectMedia({ folder: media, outputFolder: path.join(media, 'sub') }), /must not be inside/);
    const drafts = path.join(root, 'drafts'); fs.mkdirSync(drafts);
    await assert.rejects(inspectMedia({ files: [m('talk.mp4')], outputFolder: path.join(drafts, 'x'), forbidden: [drafts] }), /must not be inside/);
    assert.deepEqual(fs.readdirSync(drafts), []);
    const proj = path.join(root, 'proj'); fs.mkdirSync(proj); fs.writeFileSync(path.join(proj, 'draft_content.json'), '{}');
    await assert.rejects(inspectMedia({ files: [m('talk.mp4')], outputFolder: proj }), /CapCut project/);
    await assert.rejects(inspectMedia({ files: [m('talk.mp4')], outputFolder: 'relative' }), /absolute/);
    await assert.rejects(inspectMedia({ files: [m('talk.mp4')], outputFolder: path.join(outside, 'elsewhere.wav') }), /not a folder/);
    await assert.rejects(inspectMedia({ files: [m('talk.mp4')], outputFolder: path.join(root, 'no', 'such', 'dir') }), /does not exist/);
    assert.deepEqual(entries(media), before);
  });
  test('the free-space guard refuses, and the call budget leaves the rest for another call', async () => {
    const old = { ...FOOTAGE };
    try {
      FOOTAGE.minFreeBytes = Number.MAX_SAFE_INTEGER;
      await assert.rejects(inspectMedia({ files: [m('talk.mp4')] }), /MB free/);
      FOOTAGE.minFreeBytes = old.minFreeBytes; FOOTAGE.budgetMs = -1;
      const r = await inspectMedia({ files: [m('talk.mp4'), m('tone.wav')] });
      assert.equal(r.count, 0); assert.equal(r.skippedCount, 2); assert.match(r.skipped[0].reason, /time budget/);
      fs.rmSync(r.outputFolder, { recursive: true, force: true });
    } finally { Object.assign(FOOTAGE, old); }
  });
  test('without outputFolder a fresh temp folder is used', async () => {
    const r = await inspectMedia({ files: [m('still.png')] });
    assert.ok(r.outputFolder.startsWith(fs.realpathSync(os.tmpdir())) && path.basename(r.outputFolder).startsWith('capcut-mcp-footage-'));
    fs.rmSync(r.outputFolder, { recursive: true, force: true });
  });
});

describe('transcript', () => {
  const fake = path.join(root, 'fake'); fs.mkdirSync(fake);
  fs.writeFileSync(path.join(fake, 'whisper-cli'), `#!${process.execPath}
const fs = require('fs'), a = process.argv.slice(2);
fs.writeFileSync(a[a.indexOf('-of') + 1] + '.json', JSON.stringify({ transcription: [{ offsets: { from: 100, to: 500 }, text: ' hello' }, { offsets: { from: 600, to: 900 }, text: ' there' }] }));
`, { mode: 0o755 });
  fs.writeFileSync(path.join(fake, 'ggml-fake.bin'), Buffer.concat([Buffer.from('lmgg'), Buffer.alloc(64)]));
  const withEnv = async (env, fn) => { const old = {}; for (const k in env) { old[k] = process.env[k]; process.env[k] = env[k]; } try { return await fn(); } finally { for (const k in old) old[k] === undefined ? delete process.env[k] : process.env[k] = old[k]; } };
  test('asked for, with a model: the text of files with sound; files without sound have none', async () => {
    const r = await withEnv({ CAPCUT_WHISPER_CLI: path.join(fake, 'whisper-cli'), CAPCUT_WHISPER_MODEL: path.join(fake, 'ggml-fake.bin'), CAPCUT_WHISPER_TIMEOUT_SEC: '60' },
      () => inspectMedia({ files: [m('talk.mp4'), m('silent picture.mp4'), m('still.png')], transcript: true }));
    assert.equal(r.files.find(f => f.file === 'talk.mp4').transcript, 'hello there');
    assert.equal(r.files.find(f => f.file === 'silent picture.mp4').transcript, undefined);
    assert.equal(r.transcriptStatus, undefined);
  });
  test('the transcript is cut at the limit and says so', async () => {
    const old = FOOTAGE.transcriptChars; FOOTAGE.transcriptChars = 7;
    try {
      const r = await withEnv({ CAPCUT_WHISPER_CLI: path.join(fake, 'whisper-cli'), CAPCUT_WHISPER_MODEL: path.join(fake, 'ggml-fake.bin') }, () => inspectMedia({ files: [m('talk.mp4')], transcript: true }));
      assert.equal(r.files[0].transcript, 'hello t...'); assert.equal(r.files[0].transcriptTruncated, true);
    } finally { FOOTAGE.transcriptChars = old; }
  });
  test('not asked for: no transcript at all', async () => {
    const r = await withEnv({ CAPCUT_WHISPER_CLI: path.join(fake, 'whisper-cli'), CAPCUT_WHISPER_MODEL: path.join(fake, 'ggml-fake.bin') }, () => inspectMedia({ files: [m('talk.mp4')] }));
    assert.equal(r.files[0].transcript, undefined); assert.equal(r.transcriptStatus, undefined);
  });
  test('asked for without a model: says so clearly, still describes the files, downloads nothing', async () => {
    const r = await withEnv({ CAPCUT_WHISPER_CLI: path.join(fake, 'whisper-cli'), CAPCUT_WHISPER_MODEL: path.join(root, 'ggml-missing.bin') }, () => inspectMedia({ files: [m('talk.mp4')], transcript: true }));
    assert.match(r.transcriptStatus, /^unavailable: .*not a whisper\.cpp model/); assert.ok(!r.transcriptStatus.includes(root)); assert.equal(r.files.length, 1); assert.equal(r.files[0].transcript, undefined);
  });
  test('a failing whisper-cli is reported for that file only', async () => {
    const bad = path.join(fake, 'bad-cli'); fs.writeFileSync(bad, `#!/bin/sh\nexit 3\n`, { mode: 0o755 });
    const r = await withEnv({ CAPCUT_WHISPER_CLI: bad, CAPCUT_WHISPER_MODEL: path.join(fake, 'ggml-fake.bin') }, () => inspectMedia({ files: [m('talk.mp4'), m('tone.wav')], transcript: true }));
    assert.equal(r.files.length, 2); assert.match(r.files[0].transcriptError, /whisper-cli failed/); assert.ok(!r.files[0].transcriptError.includes(root));
  });
});

describe('through the server', () => {
  test('the tool is listed, works on files, and refuses an output folder in the drafts folder', async t => {
    const w = await setup(t);
    assert.ok((await w.client.listTools()).tools.some(x => x.name === 'capcut_inspect_media'));
    const r = await w.call('inspect_media', { files: [m('talk.mp4')], frames: 2 });
    assert.equal(r.files[0].frameTimesSec.length, 2); fs.rmSync(r.outputFolder, { recursive: true, force: true });
    await w.refuses('inspect_media', { files: [m('talk.mp4')], outputFolder: path.join(w.drafts, 'sheets') }, /must not be inside/);
    await w.refuses('inspect_media', { files: [m('talk.mp4')], folder: media }, /either files/);
    const tr = await w.call('inspect_media', { files: [m('talk.mp4')], transcript: true, frames: 1 });
    assert.match(tr.transcriptStatus, /^unavailable/); fs.rmSync(tr.outputFolder, { recursive: true, force: true });
    assert.deepEqual(entries(w.drafts).filter(f => f.includes('sheets')), []);
  });
  test('without ffprobe the whole call says so', async t => {
    const w = await setup(t, { pathEnv: '/nonexistent' });
    await w.refuses('inspect_media', { files: [m('talk.mp4')] }, /ffprobe is not installed/);
  });
});
