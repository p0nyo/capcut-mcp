// capcut_list_slots / capcut_fill_template (CC-127): a project used as a template; the original must stay byte for byte the same.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup, media } from './helpers/harness.js';
import { richContent, US } from './helpers/fixtures.js';

const draft = 'Sample';
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-template-')));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const ff = (out, ...args) => { execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, out]); return out; };
const lav = (...a) => a.flatMap(x => ['-f', 'lavfi', '-i', x]);
const files = {
  video: ff(path.join(dir, 'new clip.mp4'), ...lav('testsrc=size=320x180:rate=30:duration=6', 'sine=frequency=330:duration=6'), '-c:v', 'mpeg4', '-shortest'),
  videoShort: ff(path.join(dir, 'short.mp4'), ...lav('testsrc=size=320x180:rate=30:duration=1.5'), '-c:v', 'mpeg4'),
  audio: ff(path.join(dir, 'new tone.wav'), ...lav('sine=frequency=550:duration=5')),
  audioShort: ff(path.join(dir, 'short tone.wav'), ...lav('sine=frequency=550:duration=1')),
  image: ff(path.join(dir, 'new.png'), ...lav('color=c=green:size=128x96'), '-frames:v', '1'),
};
const own = (w, name) => Object.fromEntries(Object.entries(w.disk()).filter(([k]) => k.split(path.sep)[0] === name));

for (const style of ['mac', 'windows']) describe(`template: ${style} project`, () => {
  const mk = async t => { const w = await setup(t, { style }); w.add(draft, richContent(media)); return w; };

  test('list_slots numbers media and text clips in timeline order', async t => {
    const w = await mk(t);
    const r = await w.call('list_slots', { draft });
    assert.deepEqual(r.mediaSlots.map(s => [s.slot, s.segmentId, s.kind]), [[1, 'SEG-VIDEO', 'video'], [2, 'SEG-AUDIO', 'audio'], [3, 'SEG-IMAGE', 'image']]);
    assert.equal(r.mediaSlots[0].file, path.basename(media.video));
    assert.equal(r.mediaSlots[0].durSec, 2);
    assert.equal(r.mediaSlots[2].sourceDurSec, undefined);
    assert.equal(r.textSlots.length, 1);
    assert.match(r.textSlots[0].text, /^Hello there/);
    assert.equal(r.textSlots[0].atSec, 0.5);
    assert.ok(!JSON.stringify(r).includes(os.tmpdir()), 'no folder paths in the listing');
  });

  test('fill makes a copy with new media and text, keeps timing and extras, leaves the original byte for byte alone; one undo step', async t => {
    const w = await mk(t);
    const before = own(w, draft), beforeContent = w.content();
    const r = await w.call('fill_template', { draft, newName: 'Copy', media: [{ slot: 1, file: files.video }, { segmentId: 'SEG-IMAGE', file: files.image }, { slot: 2, file: files.audio }], texts: [{ slot: 1, text: 'Brand new\ntitle' }] });
    assert.equal(r.copyOf, draft);
    assert.equal(r.filled.length, 4);
    assert.deepEqual(r.unfilled, { media: [], texts: [] });
    assert.deepEqual(own(w, draft), before, 'the original must be unchanged');
    // the copy is a session edit until saved
    const saved = await w.call('save', { draft: 'Copy' });
    assert.ok(saved);
    const copy = JSON.parse(fs.readFileSync(path.join(w.dir('Copy'), path.basename(w.mainFile())), 'utf8'));
    const segs = Object.fromEntries(copy.tracks.flatMap(t => t.segments).map(s => [s.id, s]));
    const orig = Object.fromEntries(beforeContent.tracks.flatMap(t => t.segments).map(s => [s.id, s]));
    const mat = id => Object.values(copy.materials).flat().find(m => m && m.id === id);
    assert.equal(mat(segs['SEG-VIDEO'].material_id).path, files.video);
    assert.equal(mat(segs['SEG-IMAGE'].material_id).path, files.image);
    assert.equal(mat(segs['SEG-AUDIO'].material_id).path, files.audio);
    for (const id of ['SEG-VIDEO', 'SEG-IMAGE', 'SEG-AUDIO', 'SEG-TEXT']) {
      assert.deepEqual(segs[id].target_timerange, orig[id].target_timerange, `${id} timing`);
      assert.deepEqual(segs[id].extra_material_refs, orig[id].extra_material_refs, `${id} extras`);
    }
    assert.deepEqual(segs['SEG-VIDEO'].common_keyframes, orig['SEG-VIDEO'].common_keyframes);
    assert.equal(segs['SEG-VIDEO'].speed, 2);
    assert.deepEqual(segs['SEG-VIDEO'].clip, orig['SEG-VIDEO'].clip);
    const tc = JSON.parse(mat(segs['SEG-TEXT'].material_id).content);
    assert.equal(tc.text, 'Brand new\ntitle');
    assert.ok(tc.styles.length >= 1 && tc.styles[0].bold === true, 'text style kept');
    assert.deepEqual(own(w, draft), before, 'the original is still unchanged after saving the copy');
  });

  test('one undo step on the copy puts the template back', async t => {
    const w = await mk(t);
    await w.call('fill_template', { draft, newName: 'Copy', media: [{ slot: 1, file: files.video }], texts: [{ slot: 1, text: 'x' }] });
    const u = await w.call('undo', { draft: 'Copy' });
    assert.equal(u.undone, true);
    const tl = await w.call('read_timeline', { draft: 'Copy' });
    assert.equal(tl.unsavedEdits, undefined);
    const again = await w.call('undo', { draft: 'Copy' });
    assert.equal(again.undone, false);
  });

  test('unfilled slots stay and are reported; a longer file is cut to the slot, and a shorter one is refused', async t => {
    const w = await mk(t);
    const r = await w.call('fill_template', { draft, newName: 'Copy', media: [{ slot: 1, file: files.video }] });
    assert.equal(r.filled[0].trimmed, true);
    assert.equal(r.filled[0].slotDurSec, 2);
    assert.deepEqual(r.unfilled.media.map(x => x.slot), [2, 3]);
    assert.deepEqual(r.unfilled.texts.map(x => x.slot), [1]);
    await w.call('save', { draft: 'Copy' });
    const copy = JSON.parse(fs.readFileSync(path.join(w.dir('Copy'), path.basename(w.mainFile())), 'utf8'));
    assert.equal(copy.tracks[0].segments[0].target_timerange.duration, 2 * US);
    const drafts = fs.readdirSync(w.drafts).sort();
    await w.refuses('fill_template', { draft, newName: 'Copy2', media: [{ slot: 1, file: files.videoShort }] }, /too short/);
    assert.deepEqual(fs.readdirSync(w.drafts).sort(), drafts, 'a refused fill makes nothing');
  });

  test('refusals list every problem and make nothing', async t => {
    const w = await mk(t);
    const drafts = fs.readdirSync(w.drafts).sort(), before = own(w, draft);
    const bad = async (args, re) => { await w.refuses('fill_template', { draft, newName: 'Nope', ...args }, re); assert.deepEqual(fs.readdirSync(w.drafts).sort(), drafts); assert.deepEqual(own(w, draft), before); };
    await bad({ media: [{ slot: 1, file: files.image }] }, /is a video clip but the file is an image/);
    await bad({ media: [{ slot: 3, file: files.video }] }, /is an image clip but the file is a video/);
    await bad({ media: [{ slot: 2, file: files.video }] }, /audio clip but the file is a video/);
    await bad({ media: [{ slot: 2, file: files.audioShort }] }, /too short/);
    await bad({ media: [{ slot: 1, file: path.join(dir, 'missing.mp4') }] }, /file not found/);
    await bad({ media: [{ slot: 1, file: 'relative.mp4' }] }, /absolute/);
    await bad({ media: [{ slot: 9, file: files.video }] }, /no media slot 9/);
    await bad({ media: [{ segmentId: 'NOPE', file: files.video }] }, /no media slot for clip NOPE/);
    await bad({ media: [{ slot: 1, segmentId: 'SEG-VIDEO', file: files.video }] }, /exactly one of slot and segmentId/);
    await bad({ media: [{ file: files.video }] }, /exactly one of slot and segmentId/);
    await bad({ media: [{ slot: 1, file: files.video }, { segmentId: 'SEG-VIDEO', file: files.video }] }, /given twice/);
    await bad({ texts: [{ slot: 2, text: 'x' }] }, /no text slot 2/);
    await bad({ texts: [{ slot: 1, text: '' }] }, /text/i);
    await bad({}, /nothing to fill/);
    await w.refuses('fill_template', { draft, newName: 'Nope', media: [{ slot: 1, file: files.image }, { slot: 2, file: files.audioShort }], texts: [{ slot: 4, text: 'x' }] }, /3 problems/);
    await bad({ media: [{ slot: 1, file: files.video }], newName: '../escape' }, /invalid draft name/);
    await bad({ media: [{ slot: 1, file: files.video }], newName: '   ' }, /invalid draft name/);
    await bad({ media: [{ slot: 1, file: files.video }], newName: ' Copy' }, /invalid draft name/);
    await bad({ media: [{ slot: 1, file: files.video }], newName: 'Copy ' }, /invalid draft name/);
    await w.refuses('clone_draft', { base: draft, newName: 'Copy ' }, /invalid draft name/);
    await w.refuses('clone_draft', { base: draft, newName: '  ' }, /invalid draft name/);
    assert.deepEqual(fs.readdirSync(w.drafts).sort(), drafts);
    await bad({ media: [{ slot: 1, file: files.video }], newName: draft }, /already exists/);
  });

  test('refused while CapCut is running; dryRun still works and copies nothing; refused with unsaved edits', async t => {
    const w = await mk(t);
    const drafts = fs.readdirSync(w.drafts).sort();
    w.setCapCut('open');
    await w.refuses('fill_template', { draft, newName: 'Copy', media: [{ slot: 1, file: files.video }] }, /CapCut is running/);
    const r = await w.call('fill_template', { draft, newName: 'Copy', media: [{ slot: 1, file: files.video }], texts: [{ slot: 1, text: 'Hi' }], dryRun: true });
    assert.equal(r.dryRun, true);
    assert.equal(r.filled.length, 2);
    assert.deepEqual(fs.readdirSync(w.drafts).sort(), drafts);
    w.setCapCut('closed');
    await w.call('set_props', { draft, segmentId: 'SEG-VIDEO', scale: 1.1 });
    await w.refuses('fill_template', { draft, newName: 'Copy', texts: [{ slot: 1, text: 'Hi' }] }, /unsaved edits/);
    await w.call('discard', { draft });
    await w.call('fill_template', { draft, newName: 'Copy', texts: [{ slot: 1, text: 'Hi' }] });
  });

  test('a clip at speed 2 needs speed x length of source: a file shorter than that is refused (source_timerange based), a long enough one is accepted', async t => {
    const w = await setup(t, { style });
    const c = richContent(media), v = c.tracks[0].segments[0];
    v.speed = 2; c.materials.speeds[0].speed = 2;
    v.target_timerange = { start: 0, duration: 2 * US }; v.source_timerange = { start: 1 * US, duration: 4 * US };   // plays 4 s of source from 1 s: needs a 5 s file
    w.add(draft, c);
    const f4 = ff(path.join(dir, 'four.mp4'), ...lav('testsrc=size=320x180:rate=30:duration=4'), '-c:v', 'mpeg4');   // longer than the 2 s slot, shorter than 5 s
    await w.refuses('fill_template', { draft, newName: 'Copy', media: [{ slot: 1, file: f4 }] }, /too short/);
    const r = await w.call('fill_template', { draft, newName: 'Copy', media: [{ slot: 1, file: files.video }] });   // 6 s
    assert.equal(r.filled[0].trimmed, true);
    assert.match(r.filled[0].note, /only 4 s of it from 1 s/);
  });
});
