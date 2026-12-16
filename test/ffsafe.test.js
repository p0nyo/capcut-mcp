// CC-SEC: a playlist file (ffconcat, HLS) that is named like media must never be followed by ffmpeg or ffprobe, in ANY tool.
// ffmpeg picks the input format from the file's content, so `-protocol_whitelist file` alone does not stop a "photo.jpg" that is
// really an ffconcat list from pulling in a sibling file or an absolute path. Every call site must also pass `-format_whitelist`.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup, media } from './helpers/harness.js';
import { sampleContent } from './helpers/fixtures.js';
import { FORMATS, SAFE_INPUT, assertPlainFormat } from '../src/ffsafe.js';
import { FORMATS as COVER_FORMATS, ffmpegArgs } from '../src/cover.js';
import { inspectArgs, inspectMedia } from '../src/media.js';

const draft = 'Sample';
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ffsafe-')));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const ff = (out, ...args) => { fs.mkdirSync(path.dirname(out), { recursive: true }); execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, out]); return out; };
const lav = (...a) => a.flatMap(x => ['-f', 'lavfi', '-i', x]);
const copy = (from, to) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); return to; };
const REAL = ['ffmpeg', 'ffprobe'].map(n => execFileSync('which', [n]).toString().trim());

// ffmpeg and ffprobe stand-ins first on PATH: they log their arguments and run the real program
function wrappers(t) {
  const dir = path.join(root, `bin-${Math.random().toString(36).slice(2)}`), log = path.join(dir, 'calls.jsonl');
  fs.mkdirSync(dir);
  ['ffmpeg', 'ffprobe'].forEach((name, i) => fs.writeFileSync(path.join(dir, name), `#!${process.execPath}\nconst fs = require('fs'), a = process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool: ${JSON.stringify(name)}, a }) + '\\n');\nconst r = require('child_process').spawnSync(${JSON.stringify(REAL[i])}, a, { stdio: 'inherit' });\nprocess.exit(r.status ?? 1);\n`, { mode: 0o755 }));
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []).filter(c => !c.a.includes('-version'));
  return { dir, calls, PATH: `${dir}${path.delimiter}${process.env.PATH}` };
}
// every call that opens a file has both whitelists, before the input
function assertSafeCalls(calls, what) {
  assert.ok(calls.length > 0, `${what}: expected ffmpeg/ffprobe calls`);
  for (const c of calls) {
    const a = c.a, p = a.indexOf('-protocol_whitelist'), f = a.indexOf('-format_whitelist'), i = a.indexOf('-i');
    assert.ok(p >= 0 && a[p + 1] === 'file', `${what}: ${c.tool} lacks -protocol_whitelist file: ${a.join(' ')}`);
    assert.ok(f >= 0 && a[f + 1] === FORMATS, `${what}: ${c.tool} lacks -format_whitelist: ${a.join(' ')}`);
    if (i >= 0) assert.ok(p < i && f < i, `${what}: whitelists must come before -i`);
    else assert.ok(p < a.length - 1 && f < a.length - 1);
  }
}

// ---- the real media of every kind we accept, and the traps ----
const V = lav('testsrc=size=160x120:rate=10:duration=1'), A = lav('sine=frequency=440:duration=1'), VA = [...V, ...lav('sine=frequency=440:duration=1'), '-shortest'];
const mk = (name, ...args) => { try { return ff(path.join(root, 'good', name), ...args); } catch { return null; } };
const good = {
  video: ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi', 'mpg', 'mts', 'flv', '3gp', 'wmv'].map(ext => [ext,
    mk(`v.${ext}`, ...VA, ...({ webm: ['-c:v', 'libvpx', '-c:a', 'libvorbis'], mkv: [], wmv: ['-c:v', 'wmv2', '-c:a', 'wmav2'], '3gp': ['-s', '176x144', '-c:v', 'h263', '-c:a', 'aac', '-ar', '8000', '-ac', '1'], flv: ['-c:v', 'flv'], mpg: ['-c:v', 'mpeg2video'], mts: ['-c:v', 'mpeg2video', '-f', 'mpegts'], m4v: ['-c:v', 'mpeg4'], mp4: ['-c:v', 'mpeg4'], mov: ['-c:v', 'mpeg4'], avi: ['-c:v', 'mpeg4'] }[ext] || []))]),
  audio: ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'aiff', 'wma'].map(ext => [ext, mk(`a.${ext}`, ...A, ...(ext === 'm4a' ? ['-c:a', 'aac'] : []))]),
  image: ['png', 'jpg', 'webp', 'gif', 'bmp', 'tiff'].map(ext => [ext, mk(`i.${ext}`, ...lav('color=c=green:size=64x48'), '-frames:v', '1')]),
};

// a playlist named like media, pointing at a real file next to it and at one by absolute path
const sibling = { video: copy(media.video, path.join(root, 'trap', 'secret.mp4')), audio: copy(media.audio, path.join(root, 'trap', 'secret.wav')), image: copy(media.image, path.join(root, 'trap', 'secret.png')) };
const PLAYLISTS = {
  'ffconcat, sibling': kind => `ffconcat version 1.0\nfile ${path.basename(sibling[kind])}\n`,
  'ffconcat, absolute path': kind => `ffconcat version 1.0\nfile '${sibling[kind]}'\n`,
  'hls playlist': kind => `#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:1,\n${path.basename(sibling[kind])}\n#EXT-X-ENDLIST\n`,
  'hls playlist, absolute path': kind => `#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:1,\n${sibling[kind]}\n#EXT-X-ENDLIST\n`,
};
const EXTS = ['jpg', 'png', 'mp4', 'mov', 'wav', 'mp3'];
// -> [{ label, kind, file }] for every playlist x extension; `kind` picks which real file it points at
const traps = [];
for (const [pname, body] of Object.entries(PLAYLISTS)) for (const ext of EXTS) {
  const kind = ['jpg', 'png'].includes(ext) ? 'image' : ['wav', 'mp3'].includes(ext) ? 'audio' : 'video';
  const slug = pname.replace(/\W+/g, '-');
  traps.push({ label: `${pname} named .${ext}`, ext, kind, file: (() => { const f = path.join(root, 'trap', `${slug}.${ext}`); fs.writeFileSync(f, body(kind)); return f; })() });
}
// An HLS playlist named .jpg/.png is read by ffmpeg as one (broken) image by its extension: never as a playlist, so nothing is followed.
// That is proven in its own test below; the tools may accept it like any other damaged picture.
const readAsImage = tr => ['jpg', 'png'].includes(tr.ext) && /hls/.test(tr.label);
const NOT_ORDINARY = /not an ordinary image, video or audio file|not an ordinary image or video/;

describe('the shared whitelist', () => {
  test('one list, shared with the cover; no playlist formats; both options are in SAFE_INPUT', () => {
    assert.equal(FORMATS, COVER_FORMATS);
    assert.deepEqual(SAFE_INPUT, ['-protocol_whitelist', 'file', '-format_whitelist', FORMATS]);
    for (const bad of ['concat', 'hls', 'dash', 'applehttp', 'sdp', 'rtsp', 'lavfi', 'image2pipe', 'tee']) assert.ok(!FORMATS.split(',').includes(bad), bad);
  });
  test('the argument lists of the helper functions carry both whitelists before the input', () => {
    const a = inspectArgs('/x/y.mp4');
    assert.equal(a[a.indexOf('-protocol_whitelist') + 1], 'file'); assert.equal(a[a.indexOf('-format_whitelist') + 1], FORMATS);
    assert.ok(a.indexOf('-format_whitelist') < a.indexOf('-i'));
    const b = ffmpegArgs('file:/x/in.mp4', 'pipe:1', { w: 10, h: 10, seekUs: 0 });
    assert.equal(b[b.indexOf('-format_whitelist') + 1], FORMATS);
  });
});

describe('ordinary media still works', () => {
  for (const [kind, list] of Object.entries(good)) for (const [ext, file] of list) test(`${kind} .${ext} is accepted`, t => {
    if (!file) return t.skip(`this ffmpeg cannot make .${ext}`);
    assertPlainFormat(file);
    const info = inspectMedia(file);
    assert.equal(info.kind, kind === 'audio' && ext === 'wma' ? 'audio' : kind);
  });
  test('add_video, add_audio and add_image take the usual file types through the tools', async t => {
    const w = await setup(t);
    for (const ext of ['mp4', 'mov', 'm4v', 'mkv', 'webm', 'avi']) if (good.video.find(x => x[0] === ext)[1]) await w.call('add_video', { draft, file: good.video.find(x => x[0] === ext)[1], atSec: 5 });
    for (const ext of ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg']) await w.call('add_audio', { draft, file: good.audio.find(x => x[0] === ext)[1], atSec: 5 });
    for (const ext of ['png', 'jpg', 'webp', 'gif']) await w.call('add_image', { draft, file: good.image.find(x => x[0] === ext)[1], atSec: 5 });
  });
});

describe('a playlist named like media is refused by every tool', () => {
  const real = { video: media.video, audio: media.audio, image: media.image };
  const formatOf = (file, ...extra) => execFileSync('ffprobe', ['-v', 'quiet', '-protocol_whitelist', 'file', ...extra, '-show_entries', 'format=format_name', '-of', 'csv=p=0', `file:${file}`], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  test('control: without -format_whitelist the playlists really are followed (the attack is real)', () => {
    for (const tr of traps.filter(x => /^ffconcat, sibling/.test(x.label))) assert.match(formatOf(tr.file), /concat/, tr.label);
  });
  test('an HLS playlist named .jpg/.png is only ever read as a plain image, never as a playlist', () => {
    for (const tr of traps.filter(readAsImage)) assert.equal(formatOf(tr.file, '-format_whitelist', FORMATS), 'image2', tr.label);
  });
  test('control: the real files the playlists point at are fine', () => { for (const f of Object.values(sibling)) assertPlainFormat(f); });

  for (const tr of traps.filter(x => !readAsImage(x))) test(`add_video / add_audio / add_image: ${tr.label}`, async t => {
    const w = await setup(t), before = JSON.stringify(w.content());
    for (const tool of ['add_video', 'add_audio', 'add_image']) {
      await w.refuses(tool, { draft, file: tr.file, atSec: 5 }, NOT_ORDINARY);
      assert.equal((await w.call('undo', { draft })).undone, false, `${tool} left an edit behind`);
    }
    assert.equal(JSON.stringify(w.content()), before);
  });

  for (const tr of traps.filter(x => !readAsImage(x))) test(`replace_media: ${tr.label}`, async t => {
    const w = await setup(t);
    const seg = { video: 'SEG-VIDEO', audio: 'SEG-AUDIO', image: 'SEG-IMAGE' }[tr.kind];
    await w.refuses('replace_media', { draft, segmentId: seg, file: tr.file }, /not readable as a media file/);
    assert.equal((await w.call('undo', { draft })).undone, false);
  });

  for (const tr of traps.filter(x => !readAsImage(x))) test(`relink_media and find_missing_media: ${tr.label}`, async t => {
    const w = await setup(t);
    const c = sampleContent(media), gone = path.join(root, 'gone');
    const mat = { video: ['videos', 0, 'v.mp4'], audio: ['audios', 0, 'a.wav'], image: ['videos', 1, 'i.png'] }[tr.kind];
    c.materials[mat[0]][mat[1]].path = path.join(gone, mat[2]);
    w.add(draft, c);
    const id = c.materials[mat[0]][mat[1]].id;
    await w.refuses('relink_media', { draft, matches: [{ materialId: id, newPath: tr.file }], acceptUnverifiedLength: true }, /not readable|kind mismatch|not an ordinary/);
    // a search folder holding the playlist under the missing file's name: it is never a candidate
    const folder = path.join(root, 'search', tr.label.replace(/\W+/g, '-')), name = path.basename(path.join(gone, mat[2]));
    fs.mkdirSync(folder, { recursive: true }); fs.copyFileSync(tr.file, path.join(folder, name));
    const r = await w.call('find_missing_media', { draft, searchFolders: [folder] });
    const e = r.missing.find(x => x.materialId === id);
    assert.ok(!(e.candidates || []).some(x => x.status === 'exact' || x.status === 'unverified'), JSON.stringify(e));
    assert.equal((await w.call('undo', { draft })).undone, false);
  });

  describe('transcribe and auto_caption', () => {
    async function world(t, extra = {}) {
      const dir = path.join(root, `whisper-${Math.random().toString(36).slice(2)}`); fs.mkdirSync(dir);
      const cli = path.join(dir, 'whisper-cli'), ran = path.join(dir, 'ran');
      fs.writeFileSync(cli, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(ran)}, 'x');\nprocess.exit(3);\n`, { mode: 0o755 });
      const model = path.join(dir, 'ggml-fake.bin'); fs.writeFileSync(model, Buffer.concat([Buffer.from('lmgg'), Buffer.alloc(64)]));
      const w = await setup(t, { env: { CAPCUT_WHISPER_CLI: cli, CAPCUT_WHISPER_MODEL: model, ...extra } });
      return { w, ran: () => fs.existsSync(ran) };
    }
    for (const tr of traps.filter(x => x.kind !== 'image')) test(`transcribe a file: ${tr.label}`, async t => {
      const { w, ran } = await world(t);
      await w.refuses('transcribe', { file: tr.file }, /cannot be read|could not|no audio/);
      assert.equal(ran(), false, 'whisper must never be reached');
    });
    for (const tr of traps.filter(x => x.kind !== 'image')) test(`auto_caption and transcribe on a clip whose media is: ${tr.label}`, async t => {
      const { w, ran } = await world(t);
      const c = sampleContent(media); c.materials.audios[0].path = tr.file; c.materials.videos[0].path = tr.file;
      w.add('Bad', c);
      for (const segmentId of ['SEG-AUDIO', 'SEG-VIDEO']) {
        await w.refuses('auto_caption', { draft: 'Bad', segmentId }, /cannot be read|could not|no audio|damaged/);
        await w.refuses('transcribe', { draft: 'Bad', segmentId }, /cannot be read|could not|no audio|damaged/);
      }
      assert.equal(ran(), false);
      assert.equal((await w.call('undo', { draft: 'Bad' })).undone, false);
    });
  });
});

describe('every ffmpeg / ffprobe call carries both whitelists (arguments seen by wrapper programs)', () => {
  test('add_video, add_audio, add_image', async t => {
    const wr = wrappers(t), w = await setup(t, { pathEnv: wr.PATH });
    await w.call('add_video', { draft, file: media.video, atSec: 5 }); await w.call('add_audio', { draft, file: media.audio, atSec: 5 }); await w.call('add_image', { draft, file: media.image, atSec: 5 });
    const calls = wr.calls(); assert.ok(calls.length >= 9, 'format check, duration and size for the video; and the others');
    assertSafeCalls(calls.filter(c => c.a.some(x => /duration/.test(x)) || c.a.some(x => /width/.test(x))), 'add probes');
    assertSafeCalls(calls, 'add_*');
  });
  test('replace_media', async t => {
    const wr = wrappers(t), w = await setup(t, { pathEnv: wr.PATH });
    await w.call('replace_media', { draft, segmentId: 'SEG-VIDEO', file: media.video });
    assertSafeCalls(wr.calls(), 'replace_media');
  });
  test('find_missing_media, relink_media', async t => {
    const wr = wrappers(t), w = await setup(t, { pathEnv: wr.PATH });
    const c = sampleContent(media), gone = path.join(root, 'gone2'); c.materials.videos[0].path = path.join(gone, 'test clip.mp4'); c.materials.audios[0].path = path.join(gone, 'tone.wav'); c.materials.videos[1].path = path.join(gone, 'card.png');
    w.add(draft, c);
    const folder = path.join(root, 'found2'); for (const f of Object.values(media)) copy(f, path.join(folder, path.basename(f)));
    const r = await w.call('find_missing_media', { draft, searchFolders: [folder] });
    assertSafeCalls(wr.calls(), 'find_missing_media');
    await w.call('relink_media', { draft, matches: r.missing.map(e => ({ materialId: e.materialId, newPath: e.candidates[0].path })) });
    assertSafeCalls(wr.calls(), 'relink_media');
    assert.ok(wr.calls().some(x => x.tool === 'ffprobe' && x.a.includes('format=duration:stream=codec_type')), 'the length probe ran');
  });
  test('transcribe: the audio probe and the extraction', async t => {
    const wr = wrappers(t), dir = path.join(root, 'w3'); fs.mkdirSync(dir, { recursive: true });
    const cli = path.join(dir, 'whisper-cli');
    fs.writeFileSync(cli, `#!${process.execPath}\nconst a = process.argv.slice(2); require('fs').writeFileSync(a[a.indexOf('-of') + 1] + '.json', '{"transcription":[]}');\n`, { mode: 0o755 });
    const model = path.join(dir, 'ggml-fake.bin'); fs.writeFileSync(model, Buffer.concat([Buffer.from('lmgg'), Buffer.alloc(64)]));
    const w = await setup(t, { pathEnv: wr.PATH, env: { CAPCUT_WHISPER_CLI: cli, CAPCUT_WHISPER_MODEL: model } });
    await w.call('transcribe', { file: media.audio });
    const calls = wr.calls(); assert.deepEqual(calls.map(c => c.tool).sort(), ['ffmpeg', 'ffprobe']);
    assertSafeCalls(calls, 'transcribe');
  });
  test('set_cover with a clip frame and with an image', async t => {
    const wr = wrappers(t), w = await setup(t, { pathEnv: wr.PATH });
    await w.call('set_cover', { draft, atSec: 0.25 }); await w.call('set_cover', { draft, file: media.image });
    assertSafeCalls(wr.calls(), 'set_cover');
  });
});
