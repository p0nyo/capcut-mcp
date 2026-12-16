// capcut_set_cover (CC-033). Synthetic projects and ffmpeg-made media; what real projects show is written up above setCover in core.js.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { setup, media } from './helpers/harness.js';
import { ffmpegArgs, FORMATS } from '../src/cover.js';
import { MAIN_ID, OTHER_ID, US, sampleContent, addThirdTimeline } from './helpers/fixtures.js';

const draft = 'Sample';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cover-test-'));
process.on('exit', () => fs.rmSync(work, { recursive: true, force: true }));
const ff = (...a) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...a]);
// 4 s video that is red, green, blue, white for one second each
const colors = path.join(work, 'colors.mp4');
ff('-f', 'lavfi', '-i', 'color=c=red:s=160x90:r=30:d=1', '-f', 'lavfi', '-i', 'color=c=green:s=160x90:r=30:d=1', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=30:d=1', '-f', 'lavfi', '-i', 'color=c=white:s=160x90:r=30:d=1', '-filter_complex', 'concat=n=4:v=1:a=0', '-c:v', 'mpeg4', '-q:v', '2', colors);
const blue = path.join(work, 'blue wide.png');   // 200x100, a space in the name
ff('-f', 'lavfi', '-i', 'color=c=0x0000ff:s=200x100', '-frames:v', '1', blue);
const red = path.join(work, 'red.png');
ff('-f', 'lavfi', '-i', 'color=c=red:s=64x48', '-frames:v', '1', red);

const info = (f, entries) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', entries, '-of', 'json', f]).toString());
const dims = f => { const s = info(f, 'stream=width,height,pix_fmt,codec_name').streams[0]; return [s.width, s.height, s.pix_fmt, s.codec_name]; };
// the colour at a point of a jpg: [r, g, b], each rounded to 0, 128 or 255
const pixel = (f, x, y) => [...execFileSync('ffmpeg', ['-v', 'error', '-i', f, '-vf', `crop=4:4:${x}:${y},scale=1:1`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])].map(v => (v < 64 ? 0 : v < 192 ? 128 : 255));
const R = [255, 0, 0], G = [0, 128, 0], B = [0, 0, 255], W = [255, 255, 255], K = [0, 0, 0];
const centre = f => pixel(f, 540, 960);

// density (JFIF units, x, y) of a jpg
const jfif = b => ({ version: [b[11], b[12]], units: b[13], x: b.readUInt16BE(14), y: b.readUInt16BE(16) });

const oldCover = Buffer.from('OLD COVER BYTES');
// a project with the colour video and an image on other tracks; track order is layer order
function content(over = {}) {
  const c = sampleContent(media);
  c.materials.videos[0] = { ...c.materials.videos[0], path: colors, duration: 4 * US };
  const seg = c.tracks[0].segments[0];
  Object.assign(seg, { id: 'SEG-VIDEO', target_timerange: { start: 0, duration: 1.5 * US }, source_timerange: { start: 1 * US, duration: 3 * US }, speed: 2 });
  c.tracks[0].segments.length = 1;
  c.duration = 3 * US;
  return over.fn ? (over.fn(c), c) : c;
}

for (const style of ['mac', 'windows']) describe(`set_cover: ${style} project`, () => {
  const make = async (t, fn, opts) => {
    const w = await setup(t, { style, ...opts });
    w.add(draft, content({ fn }), opts);
    for (const f of w.coverFiles = style === 'mac' ? ['draft_cover.jpg', `Timelines/${MAIN_ID}/draft_cover.jpg`] : ['draft_cover.jpg']) fs.writeFileSync(w.file(f), oldCover);
    return w;
  };
  const covers = w => w.coverFiles.map(f => fs.readFileSync(w.file(f)));
  const backups = w => fs.readdirSync(w.dir(), { recursive: true }).filter(f => /draft_cover\.jpg\..*\.mcpbak$/.test(f)).sort();

  test('a frame at atSec uses the clip start and speed: green at 0.25 s, blue at 0.75 s', async t => {
    const w = await make(t);
    const before = w.disk();
    let r = await w.call('set_cover', { draft, atSec: 0.25 });
    assert.deepEqual([r.source.kind, r.source.segmentId, r.source.sourceSec, r.source.speed], ['video', 'SEG-VIDEO', 1.5, 2]);
    assert.deepEqual(w.disk(), before, 'nothing is written before saving');
    await w.call('save', { draft });
    assert.deepEqual(centre(w.file('draft_cover.jpg')), G);
    r = await w.call('set_cover', { draft, atSec: 0.75 });
    assert.equal(r.source.sourceSec, 2.5);
    await w.call('save', { draft });
    assert.deepEqual(centre(w.file('draft_cover.jpg')), B);
  });

  test('the picture is a JPEG of the canvas size with CapCut\'s JFIF density; every copy is identical; the old files are backed up', async t => {
    const w = await make(t);
    const r = await w.call('set_cover', { draft, atSec: 0.25 });
    assert.deepEqual(r.size, { width: 1080, height: 1920 });
    assert.equal(r.staged, true);
    const jsonBefore = w.disk()[path.join(draft, style === 'mac' ? 'draft_info.json' : 'draft_content.json')];
    const saved = await w.call('save', { draft });
    assert.equal(saved.coverFilesWritten, w.coverFiles.length);
    const [a, ...rest] = covers(w);
    assert.deepEqual(dims(w.file('draft_cover.jpg')), [1080, 1920, 'yuvj420p', 'mjpeg']);
    assert.deepEqual(jfif(a), { version: [1, 1], units: 1, x: 72, y: 72 });
    for (const o of rest) assert.ok(o.equals(a), 'the Timelines copy must equal the project cover');
    const bk = backups(w);
    assert.equal(bk.length, w.coverFiles.length);
    for (const b of bk) assert.ok(fs.readFileSync(w.file(b)).equals(oldCover), 'the backup holds the old cover');
    assert.equal(saved.coverBackups.length, w.coverFiles.length);
    // the timeline JSON is the session's content, the meta only gets tm_duration
    assert.deepEqual(w.meta().draft_cover, undefined);
    assert.equal(w.content().tracks[0].segments[0].id, 'SEG-VIDEO');
    assert.ok(JSON.stringify(jsonBefore).length > 0);
    assert.equal(fs.existsSync(w.file('draft_cover.jpg.mcptmp')), false);
  });

  test('a canvas that is not 9:16 sets the size; the main timeline decides, also from another timeline', async t => {
    const w = await make(t, c => { c.canvas_config = { ratio: '1:1', width: 800, height: 800 }; });
    await w.call('set_cover', { draft, atSec: 0.25 }); await w.call('save', { draft });
    assert.deepEqual(dims(w.file('draft_cover.jpg')).slice(0, 2), [800, 800]);
    if (style === 'mac') {
      await w.call('set_cover', { draft, timeline: OTHER_ID, file: red });
      await w.call('save', { draft, timeline: OTHER_ID });
      assert.deepEqual(dims(w.file('draft_cover.jpg')).slice(0, 2), [800, 800], 'size follows the main timeline');
      assert.ok(covers(w)[0].equals(covers(w)[1]));
    }
  });

  test('file: an image is scaled to fill (crop) or contain (bars)', async t => {
    const w = await make(t);
    let r = await w.call('set_cover', { draft, file: blue });
    assert.deepEqual([r.source.kind, r.source.width, r.source.height], ['file', 200, 100]);
    await w.call('save', { draft });
    assert.deepEqual([centre(w.file('draft_cover.jpg')), pixel(w.file('draft_cover.jpg'), 5, 5)], [B, B], 'fill covers everything');
    await w.call('set_cover', { draft, file: blue, fit: 'contain' }); await w.call('save', { draft });
    assert.deepEqual([centre(w.file('draft_cover.jpg')), pixel(w.file('draft_cover.jpg'), 5, 5)], [B, K], 'contain leaves bars');
  });

  test('an image clip gives its picture; the top-most visible track wins; hidden and transparent clips are skipped', async t => {
    const w = await make(t, c => {
      const base = sampleContent(media);
      const img = base.tracks[0].segments[1];
      img.target_timerange = { start: 0, duration: 1.5 * US };
      const top = JSON.parse(JSON.stringify(base.tracks[0])); top.id = 'TRACK-TOP'; top.segments = [{ ...img, id: 'SEG-TOP' }];
      c.materials.videos.push(base.materials.videos[1]);
      c.tracks.splice(1, 0, top);   // above the colour clip
    });
    let r = await w.call('set_cover', { draft, atSec: 0.5 });
    assert.deepEqual([r.source.kind, r.source.segmentId], ['image', 'SEG-TOP']);
    await w.call('save', { draft });
    assert.deepEqual(centre(w.file('draft_cover.jpg')), R);
    // hidden or transparent top clip: the clip below shows
    for (const hide of [seg => { seg.visible = false; }, seg => { seg.clip.alpha = 0; }]) {
      const w2 = await make(t, c => {
        const base = sampleContent(media);
        const img = { ...base.tracks[0].segments[1], id: 'SEG-TOP', target_timerange: { start: 0, duration: 1.5 * US } }; hide(img);
        const top = JSON.parse(JSON.stringify(base.tracks[0])); top.id = 'TRACK-TOP'; top.segments = [img];
        c.materials.videos.push(base.materials.videos[1]); c.tracks.splice(1, 0, top);
      });
      assert.equal((await w2.call('set_cover', { draft, atSec: 0.5, dryRun: true })).source.segmentId, 'SEG-VIDEO');
    }
    // a segmentId picks a clip whatever its layer
    r = await w.call('set_cover', { draft, segmentId: 'SEG-VIDEO', dryRun: true });
    assert.equal(r.source.timelineSec, 0);
    assert.equal(r.source.sourceSec, 1);
  });

  test('dryRun reports the choice, extracts nothing and opens no change', async t => {
    const w = await make(t);
    const r = await w.call('set_cover', { draft, atSec: 0.75, dryRun: true });
    assert.equal(r.dryRun, true); assert.equal(r.source.sourceSec, 2.5); assert.equal(r.staged, undefined);
    assert.equal((await w.call('save', { draft }).catch(e => ({ e }))).coverFilesWritten, undefined);
    assert.deepEqual(covers(w).map(b => b.equals(oldCover)), w.coverFiles.map(() => true));
  });

  test('undo and discard drop the staged cover; nothing is written', async t => {
    const w = await make(t), before = w.disk();
    await w.call('set_cover', { draft, atSec: 0.25 });
    const u = await w.call('undo', { draft });
    assert.equal(u.undone, true); assert.equal(u.undid, 'set_cover'); assert.equal(u.unsavedEdits, false);
    await w.call('discard', { draft });
    await w.call('set_cover', { draft, atSec: 0.25 });
    await w.call('discard', { draft });
    assert.deepEqual(w.disk(), before);
    // an undone cover is not written by a later save
    await w.call('set_cover', { draft, atSec: 0.25 }); await w.call('undo', { draft });
    await w.call('set_canvas', { draft, fps: 60 });
    const r = await w.call('save', { draft });
    assert.equal(r.coverFilesWritten, undefined);
    assert.ok(covers(w).every(b => b.equals(oldCover)));
  });

  test('a second set_cover replaces the first; undo goes back to the first', async t => {
    const w = await make(t);
    await w.call('set_cover', { draft, atSec: 0.25 });
    await w.call('set_cover', { draft, atSec: 0.75 });
    await w.call('undo', { draft });
    await w.call('save', { draft });
    assert.deepEqual(centre(w.file('draft_cover.jpg')), G);
  });

  test('save refuses while CapCut runs, with a stale lock, or when the cover changed on disk; nothing is written', async t => {
    const w = await make(t);
    await w.call('set_cover', { draft, atSec: 0.25 });
    let before = w.disk();
    w.setCapCut('open');
    await w.refuses('save', { draft }, /CapCut is running/);
    assert.deepEqual(w.disk(), before);
    w.setCapCut('closed');
    fs.writeFileSync(w.file('.locked'), '');
    await w.refuses('save', { draft }, /\.locked/);
    fs.rmSync(w.file('.locked'));
    fs.writeFileSync(w.file('draft_cover.jpg'), 'CapCut wrote this');
    before = w.disk();
    await w.refuses('save', { draft }, /cover file changed on disk/);
    assert.deepEqual(w.disk(), before);
    assert.equal(backups(w).length, 0);
  });

  test('a mirror that changed on disk is also noticed', async t => {
    if (style !== 'mac') return;
    const w = await make(t);
    await w.call('set_cover', { draft, atSec: 0.25 });
    fs.writeFileSync(w.file(`Timelines/${MAIN_ID}/draft_cover.jpg`), 'other');
    await w.refuses('save', { draft }, /cover file changed on disk/);
  });

  test('a project with no cover file gets one at the project level', async t => {
    const w = await make(t);
    for (const f of w.coverFiles) fs.rmSync(w.file(f));
    await w.call('set_cover', { draft, atSec: 0.25 });
    const r = await w.call('save', { draft });
    assert.equal(r.coverFilesWritten, 1);
    assert.deepEqual(dims(w.file('draft_cover.jpg')).slice(0, 2), [1080, 1920]);
    assert.deepEqual(r.coverBackups, []);
  });

  test('the cover name in draft_meta_info.json must be draft_cover.jpg', async t => {
    const w = await make(t);
    const m = w.meta(); m.draft_cover = 'cover.png'; fs.writeFileSync(w.file('draft_meta_info.json'), JSON.stringify(m));
    await w.refuses('set_cover', { draft, atSec: 0.25 }, /names the cover "cover\.png"/);
  });

  describe('refusals change nothing', () => {
    const none = async (t, a, pattern, fn) => {
      const w = await make(t, fn), before = w.disk();
      await w.refuses('set_cover', { draft, ...a }, pattern);
      assert.equal((await w.call('undo', { draft })).undone, false);
      assert.deepEqual(w.disk(), before);
    };
    test('no source, both sources, bad numbers and fit', async t => {
      await none(t, {}, /nothing to set/);
      await none(t, { file: blue, atSec: 1 }, /either file/);
      await none(t, { atSec: -1 }, /0 or more|>=0|too_small|Too small/i);
      await none(t, { atSec: 0.5, fit: 'stretch' }, /fit|invalid/i);
    });
    test('a time with nothing, only text, or only hidden clips', async t => {
      await none(t, { atSec: 2.5 }, /no video or image clip is on screen/);
      await none(t, { atSec: 0.25 }, /only text is visible/, c => {
        c.tracks[0].segments[0].visible = false;
        c.tracks[0].segments[0].visible = undefined; c.tracks[0].segments.length = 0;
        c.tracks.push({ ...c.tracks[2], id: 'T2', segments: [{ ...c.tracks[2].segments[0], id: 'TXT2', target_timerange: { start: 0, duration: US } }] });
      });
      await none(t, { atSec: 0.25 }, /hidden or fully transparent/, c => { c.tracks[0].segments[0].visible = false; });
      await none(t, { atSec: 0.25 }, /hidden or fully transparent/, c => { c.tracks[0].segments[0].clip.alpha = 0; });
    });
    test('segmentId problems', async t => {
      await none(t, { segmentId: 'NOPE' }, /no clip NOPE/);
      await none(t, { segmentId: 'SEG-TEXT' }, /text track/);
      await none(t, { segmentId: 'SEG-VIDEO', atSec: 2 }, /outside clip/);
    });
    test('reversed, speed-curve, compound, missing and placeholder media', async t => {
      await none(t, { atSec: 0.25 }, /plays backwards/, c => { c.tracks[0].segments[0].reverse = true; });
      await none(t, { atSec: 0.25 }, /constant speed/, c => { c.tracks[0].segments[0].source_timerange.duration = 1 * US; });
      await none(t, { atSec: 0.25 }, /compound clip/, c => { c.materials.drafts = [{ id: 'MAT-VIDEO', type: 'compound', draft: { tracks: [] } }]; c.materials.videos.shift(); });
      await none(t, { atSec: 0.25 }, /media file of clip SEG-VIDEO is missing/, c => { c.materials.videos[0].path = path.join(work, 'gone.mp4'); });
      await none(t, { atSec: 0.25 }, /no media file/, c => { c.materials.videos[0].path = ''; });
      await none(t, { atSec: 0.25 }, /does not exist/, c => { c.tracks[0].segments[0].material_id = 'MISSING'; });
      await none(t, { atSec: 0.25 }, /another computer/, c => { c.materials.videos[0].path = 'C:\\Users\\x\\a.mp4'; });
    });
    test('a media file that is not what the material says', async t => {
      await none(t, { atSec: 0.25 }, /sound only/, c => { c.materials.videos[0].path = media.audio; });
      await none(t, { atSec: 0.25 }, /not a regular file/, c => { c.materials.videos[0].path = work; });
    });
    test('bad file input: relative, control character, folder, text, video, sound, too large, missing', async t => {
      const txt = path.join(work, 'note.png'); fs.writeFileSync(txt, 'not an image');
      const huge = path.join(work, 'huge.png'); fs.closeSync(fs.openSync(huge, 'w')); fs.truncateSync(huge, 65 * 1024 * 1024);
      await none(t, { file: 'rel/pic.png' }, /absolute/);
      await none(t, { file: path.join(work, 'bad\nname.png') }, /control character/);
      await none(t, { file: work }, /not a regular file/);
      await none(t, { file: txt }, /not readable as a media file|could not read the size/);
      await none(t, { file: colors }, /is a video/);
      await none(t, { file: media.audio }, /audio file/);
      await none(t, { file: huge }, /the limit is 64 MB/);
      await none(t, { file: path.join(work, 'missing.png') }, /file not found/);
    });
  });

  test('atSec on the last frame boundary of a clip uses that clip; the start is inclusive and the end exclusive', async t => {
    const w = await make(t);
    assert.equal((await w.call('set_cover', { draft, atSec: 0, dryRun: true })).source.sourceSec, 1);
    await w.refuses('set_cover', { draft, atSec: 1.5 }, /no video or image clip/);
  });

  test('a media file that is really a playlist is never followed to other files', async t => {
    const dir = fs.mkdtempSync(path.join(work, 'concat-'));
    fs.copyFileSync(red, path.join(dir, 'sibling.png'));
    for (const name of ['list.jpg', 'list.png', 'list.mp4']) fs.writeFileSync(path.join(dir, name), 'ffconcat version 1.0\nfile sibling.png\n');
    const w = await make(t);
    for (const name of ['list.jpg', 'list.png']) await w.refuses('set_cover', { draft, file: path.join(dir, name) }, /not an ordinary image or video/);
    const w2 = await make(t, c => { c.materials.videos[0].path = path.join(dir, 'list.mp4'); });
    await w2.refuses('set_cover', { draft, atSec: 0.25 }, /not an ordinary image or video/);
    assert.equal((await w2.call('undo', { draft })).undone, false);
  });

  test('image limits: 16384 px a side and 100 megapixels', async t => {
    const w = await make(t);
    const wide = path.join(work, 'wide.png'), big = path.join(work, 'big.png'), edge = path.join(work, 'edge.png');
    ff('-f', 'lavfi', '-i', 'color=c=red:s=16385x2', '-frames:v', '1', wide);
    ff('-f', 'lavfi', '-i', 'color=c=red:s=12000x9000', '-frames:v', '1', big);
    ff('-f', 'lavfi', '-i', 'color=c=red:s=16384x2', '-frames:v', '1', edge);
    await w.refuses('set_cover', { draft, file: wide }, /limit is 16384 on a side/);
    await w.refuses('set_cover', { draft, file: big }, /100 megapixels/);
    await w.call('set_cover', { draft, file: edge, dryRun: true });
  });

  test('a time that maps past the end of the media file is refused', async t => {
    const w = await make(t, c => { const s = c.tracks[0].segments[0]; s.source_timerange = { start: 3.5 * US, duration: 3 * US }; });
    await w.refuses('set_cover', { draft, atSec: 0.75 }, /only 4 s long/);
    assert.equal((await w.call('undo', { draft })).undone, false);
  });

  test('the output holds exactly one picture', async t => {
    const w = await make(t);
    await w.call('set_cover', { draft, atSec: 0.25 }); await w.call('save', { draft });
    const b = fs.readFileSync(w.file('draft_cover.jpg'));
    const count = m => { let n = 0; for (let i = 0; i + 1 < b.length; i++) if (b[i] === 0xff && b[i + 1] === m) n++; return n; };
    assert.deepEqual([count(0xd8), count(0xd9)], [1, 1]);
  });

  test('a missing or invalid canvas in the main timeline refuses and changes nothing', async t => {
    for (const bad of [c => { delete c.canvas_config; }, c => { c.canvas_config.width = 0; }, c => { c.canvas_config.height = 1.5; }]) {
      const w = await make(t, bad), before = w.disk();
      await w.refuses('set_cover', { draft, atSec: 0.25 }, /no usable canvas size/);
      assert.deepEqual(w.disk(), before);
    }
    if (style === 'mac') {   // the main timeline decides even when another timeline is open
      const w = await make(t, c => { c.canvas_config.width = 0; });
      await w.refuses('set_cover', { draft, timeline: OTHER_ID, file: red }, /no usable canvas size/);
    }
  });

  test('a staged cover counts as an unsaved edit on its own', async t => {
    const w = await make(t);
    await w.call('set_cover', { draft, atSec: 0.25 });
    await w.call('set_canvas', { draft, fps: 60 });
    const u = await w.call('undo', { draft });
    assert.equal(u.undid, 'set_canvas'); assert.equal(u.unsavedEdits, true);
    const u2 = await w.call('undo', { draft });
    assert.equal(u2.unsavedEdits, false);
  });

  test('a cover file that appeared after staging is noticed', async t => {
    if (style !== 'mac') return;
    const w = await make(t);
    fs.rmSync(w.file(`Timelines/${MAIN_ID}/draft_cover.jpg`));
    await w.call('set_cover', { draft, atSec: 0.25 });
    fs.writeFileSync(w.file(`Timelines/${MAIN_ID}/draft_cover.jpg`), oldCover);
    await w.refuses('save', { draft }, /cover file changed on disk/);
  });

  test('a write failure after the first cover file says what was written; the timeline stays unsaved', async t => {
    if (style !== 'mac') return;
    const w = await make(t);
    const mirror = w.file(`Timelines/${MAIN_ID}/draft_cover.jpg`);
    fs.rmSync(mirror); fs.mkdirSync(mirror);   // a folder where the file should be: the rename fails
    await w.call('set_cover', { draft, atSec: 0.25 });
    const timelineBefore = fs.readFileSync(w.file('draft_info.json'), 'utf8');
    const r = await w.refuses('save', { draft }, /partly written[^]*draft_cover\.jpg now hold the new cover[^]*Timelines\/[^ ]*draft_cover\.jpg was not[^]*timeline was not saved/);
    assert.equal(fs.readFileSync(w.file('draft_info.json'), 'utf8'), timelineBefore);
    assert.equal(fs.existsSync(mirror + '.mcptmp'), false);
    assert.notDeepEqual(fs.readFileSync(w.file('draft_cover.jpg')), oldCover);
    fs.rmSync(mirror, { recursive: true }); fs.writeFileSync(mirror, oldCover);   // fixed: saving again works from the still-staged cover
    await w.refuses('save', { draft }, /cover file changed on disk/);   // the project cover is now new, as the message said
  });
});

test('ffmpeg is given the safety options and one frame', () => {
  const a = ffmpegArgs('file:/x/in.mp4', 'pipe:1', { w: 10, h: 10, fit: 'fill', seekUs: 1e6 });
  assert.equal(a[a.indexOf('-protocol_whitelist') + 1], 'file');
  assert.equal(a[a.indexOf('-format_whitelist') + 1], FORMATS);
  assert.equal(a[a.indexOf('-frames:v') + 1], '1');
  assert.ok(a.indexOf('-protocol_whitelist') < a.indexOf('-i') && a.indexOf('-format_whitelist') < a.indexOf('-i'));
  assert.ok(!/(^|,)concat(,|$)/.test(FORMATS) && !/hls|dash/.test(FORMATS));
});
