// Undo of unsaved edits, and listing and restoring backups.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup, media, findSegment } from './helpers/harness.js';
import { MAIN_ID, OTHER_ID, US, addThirdTimeline, blankContent, sampleContent, timelineCopies, writeProject } from './helpers/fixtures.js';

const draft = 'Sample';
const move = (w, atSec = 1, args = {}) => w.call('move_segment', { draft, segmentId: 'SEG-TEXT', atSec, ...args });
const read = (w, args = {}) => w.call('read_timeline', { draft, detail: 'full', ...args });
const startOf = content => findSegment(content, 'SEG-TEXT').target_timerange.start;
// every kind of edit, as [tool, arguments]
const EDITS = [
  ['add_video', { file: media.video, atSec: 3 }], ['add_image', { file: media.image, atSec: 3, durSec: 1 }], ['add_audio', { file: media.audio, atSec: 3 }],
  ['add_text', { text: 'New', atSec: 0.2, durSec: 1 }], ['add_track', { type: 'audio', name: 'extra' }],
  ['move_segment', { segmentId: 'SEG-TEXT', atSec: 1 }], ['trim_segment', { segmentId: 'SEG-VIDEO', durSec: 1 }],
  ['split_segment', { segmentId: 'SEG-VIDEO', atSec: 1 }], ['delete_segment', { segmentId: 'SEG-TEXT' }],
  ['set_props', { segmentId: 'SEG-VIDEO', speed: 2, opacity: 0.5, scale: 2 }], ['raw_patch', { patch: { fps: 60, future_setting: { added: true } } }],
];

for (const style of ['mac', 'windows']) describe(`undo: ${style} project`, () => {
  for (const [tool, args] of EDITS) test(`undoing ${tool} leaves the session as it was`, async t => {
    const w = await setup(t, { style });
    const disk = w.disk(), start = await read(w);
    await w.call(tool, { draft, ...args });
    assert.notDeepEqual(await read(w), { ...start, unsavedEdits: true, unsavedNote: undefined });
    const r = await w.call('undo', { draft });
    assert.equal(r.undone, true); assert.equal(r.undid, tool); assert.equal(r.stepsLeft, 0); assert.equal(r.unsavedEdits, false);
    assert.deepEqual(await read(w), start);                        // no unsavedEdits flag: equal to the loaded file
    assert.deepEqual(w.disk(), disk);
    // and the session is really back: saving writes the original timeline
    await w.call('save', { draft });
    assert.equal(JSON.stringify(w.content()), JSON.stringify(JSON.parse(disk[`Sample/${path.basename(w.mainFile())}`])));
  });

  test('several undos step back one edit at a time; the extra one says there is nothing to undo', async t => {
    const w = await setup(t, { style });
    await move(w, 1); await move(w, 2); await move(w, 2.5);
    const at = async () => startOf(await w.call('read_timeline', { draft }).then(r => ({ tracks: r.tracks.map(x => ({ segments: x.segments.map(s => ({ id: s.id, target_timerange: { start: s.atSec * US } })) })) })));
    assert.equal(await at(), 2.5 * US);
    assert.equal((await w.call('undo', { draft })).stepsLeft, 2); assert.equal(await at(), 2 * US);
    assert.equal((await w.call('undo', { draft })).stepsLeft, 1); assert.equal(await at(), 1 * US);
    const last = await w.call('undo', { draft });
    assert.equal(last.stepsLeft, 0); assert.equal(last.unsavedEdits, false); assert.equal(await at(), 0.5 * US);
    const none = await w.call('undo', { draft });
    assert.equal(none.undone, false); assert.match(none.message, /nothing to undo/);
    assert.equal((await read(w)).unsavedEdits, undefined);
  });

  test('with no session, undo says so and neither opens one nor touches disk', async t => {
    const w = await setup(t, { style });
    const disk = w.disk();
    const r = await w.call('undo', { draft });
    assert.equal(r.undone, false); assert.match(r.message, /nothing to undo/);
    assert.deepEqual(w.disk(), disk);
    await w.refuses('undo', { draft: 'Nope' }, /draft not found/);
    await w.refuses('undo', { draft: '../x' }, /invalid draft name/);
  });

  test('a failed edit adds no step and changes nothing; the earlier step is still undone alone', async t => {
    const w = await setup(t, { style });
    await move(w, 1);
    const mid = await read(w);
    await w.refuses('move_segment', { draft, segmentId: 'NOPE', atSec: 1 }, /segment not found/);
    await w.refuses('add_video', { draft, file: '/no/such/file.mp4', atSec: 0 }, /file not found/);
    await w.refuses('trim_segment', { draft, segmentId: 'SEG-TEXT', atSec: 2, durSec: 0 }, /positive/);
    await w.refuses('split_segment', { draft, segmentId: 'SEG-TEXT', atSec: 9 }, /inside/);
    await w.refuses('move_segment', { draft, segmentId: 'SEG-TEXT', atSec: 5, trackIndex: 99 }, /no track/);
    assert.deepEqual(await read(w), mid);
    assert.equal((await w.call('undo', { draft })).stepsLeft, 0);
    assert.equal((await w.call('undo', { draft })).undone, false);
    // a failed edit on a fresh session leaves nothing to undo
    await w.call('discard', { draft });
    await w.refuses('trim_segment', { draft, segmentId: 'SEG-TEXT', atSec: 2, durSec: 0 }, /positive/);
    assert.equal((await w.call('undo', { draft })).undone, false);
    assert.equal((await read(w)).unsavedEdits, undefined);
  });

  test('an edit that changes nothing leaves no step', async t => {
    const w = await setup(t, { style });
    await w.call('set_props', { draft, segmentId: 'SEG-VIDEO' });
    assert.equal((await w.call('undo', { draft })).undone, false);
  });

  test('undo, then save: only the remaining edits are saved; after saving there is nothing to undo', async t => {
    const w = await setup(t, { style });
    await move(w, 1);
    await w.call('delete_segment', { draft, segmentId: 'SEG-AUDIO' });
    await w.call('undo', { draft });
    const saved = await w.save();
    assert.equal(startOf(saved), 1 * US);
    assert.ok(findSegment(saved, 'SEG-AUDIO'));
    assert.equal((await w.call('undo', { draft })).undone, false);
    await move(w, 2);                                     // a new session after the save has its own history
    assert.equal((await w.call('undo', { draft })).stepsLeft, 0);
    assert.equal(startOf(w.content()), 1 * US);
  });

  test('history is bounded: 50 steps are kept and the report says older ones were dropped', async t => {
    const w = await setup(t, { style });
    for (let i = 1; i <= 55; i++) await move(w, i / 10);
    const r = await w.call('undo', { draft });
    assert.equal(r.stepsLeft, 49); assert.equal(r.olderStepsDropped, 5);
    for (let i = 0; i < 49; i++) await w.call('undo', { draft });
    const end = await w.call('undo', { draft });
    assert.equal(end.undone, false); assert.match(end.message, /dropped/);
  });
});

describe('undo: timelines', () => {
  test('each timeline has its own history, chosen by name or ID', async t => {
    const w = await setup(t);
    await move(w, 1, { timeline: 'Timeline 02' });
    await move(w, 2, { timeline: OTHER_ID });
    await move(w, 3);
    assert.equal((await w.call('undo', { draft, timeline: 'Timeline 02' })).stepsLeft, 1);        // name and ID share a session
    const main = await read(w); assert.equal(main.unsavedEdits, true);                              // the main edit is still there
    assert.equal(main.tracks[2].segments[0].atSec, 3);
    assert.equal((await read(w, { timeline: OTHER_ID })).tracks[2].segments[0].atSec, 1);
    assert.equal((await w.call('undo', { draft, timeline: OTHER_ID })).stepsLeft, 0);
    assert.equal((await read(w, { timeline: OTHER_ID })).unsavedEdits, undefined);
    assert.equal((await w.call('undo', { draft, timeline: OTHER_ID })).undone, false);
    assert.equal((await w.call('undo', { draft })).stepsLeft, 0);
    await w.refuses('undo', { draft, timeline: 'Timeline 99' }, /no timeline/);
  });
});

// ---------------- backups ----------------
const rel = (f, name = draft) => path.join(name, f);
const bakNames = w => Object.keys(w.disk()).filter(f => f.endsWith('.mcpbak')).map(f => path.basename(f));
const stamp = (n, y = 2026) => `${y}-01-02T03-04-0${n}-000Z`;

for (const [label, opts] of [['mac', { style: 'mac' }], ['windows with copies', { style: 'windows', copies: true }], ['windows without copies', { style: 'windows' }]]) describe(`backups: ${label}`, () => {
  const copies = w => timelineCopies(w.style, { copies: opts.copies ?? w.style === 'mac' }).map(f => rel(f));

  test('edit, save, restore returns the exact earlier timeline in every synced copy; restoring the restore brings the edit back', async t => {
    const w = await setup(t, opts);
    const original = w.disk(), files = copies(w);
    await move(w, 1);
    await w.save();
    const edited = w.disk();
    const list = (await w.call('list_backups', { draft })).backups;
    assert.equal(list.length, 1);
    assert.equal(list[0].timeline.id, MAIN_ID); assert.equal(list[0].timeline.main, true);
    assert.deepEqual([list[0].clips, list[0].durationSec, list[0].sizeBytes], [4, 3, fs.statSync(w.file(list[0].backup)).size]);
    const r1 = await w.call('restore_backup', { draft, backup: list[0].backup });
    assert.equal(r1.filesWritten, files.length); assert.equal(r1.droppedSession, false);
    const restored = w.disk();
    for (const f of files) assert.equal(restored[f], original[f], `${f} should be the earlier state, byte for byte`);
    assert.equal(w.meta().tm_duration, 3 * US);
    // the current state was backed up first, under a new name, holding the edited timeline
    const after = (await w.call('list_backups', { draft })).backups;
    assert.equal(after.length, 2);
    assert.equal(r1.backupOfCurrent, after[0].backup);
    assert.equal(restored[rel(r1.backupOfCurrent)], edited[files[0]]);
    // everything else is unchanged
    for (const f of Object.keys(original)) if (!files.includes(f) && f !== rel('draft_meta_info.json')) assert.equal(restored[f], original[f], f);
    assert.deepEqual(Object.keys(restored).filter(f => !(f in original)).sort(), [...Object.keys(edited).filter(f => !(f in original)), rel(r1.backupOfCurrent)].sort());
    // restore the restore
    await w.call('restore_backup', { draft, backup: r1.backupOfCurrent });
    for (const f of files) assert.equal(w.disk()[f], edited[files[0]], f);
    assert.equal(startOf(w.content()), 1 * US);
    assert.equal(bakNames(w).length, 3);
  });

  test('the meta length follows the restored timeline', async t => {
    const w = await setup(t, opts);
    await w.call('add_video', { draft, file: media.video, atSec: 3 });
    await w.save();
    assert.equal(w.meta().tm_duration, 7 * US);
    const b = (await w.call('list_backups', { draft })).backups[0].backup;
    await w.call('restore_backup', { draft, backup: b });
    assert.equal(w.meta().tm_duration, 3 * US);
    assert.equal(w.meta().future_meta, 'keep');
  });

  test('restoring drops an open session for that draft; nothing else is disturbed', async t => {
    const w = await setup(t, opts);
    await move(w, 1); await w.save();
    const b = (await w.call('list_backups', { draft })).backups[0].backup;
    await move(w, 2);
    assert.equal((await read(w)).unsavedEdits, true);
    const r = await w.call('restore_backup', { draft, backup: b });
    assert.equal(r.droppedSession, true);
    const after = await read(w);
    assert.equal(after.unsavedEdits, undefined); assert.equal(after.tracks[2].segments[0].atSec, 0.5);
    assert.equal((await w.call('undo', { draft })).undone, false);
    await move(w, 2); await w.save();                     // and a new session starts clean from the restored file
  });

  test('a project that changed since listing is still restored, after backing up what is there now', async t => {
    const w = await setup(t, opts);
    await move(w, 1); await w.save();
    const b = (await w.call('list_backups', { draft })).backups[0].backup;
    writeProject(w.dir(), { ...sampleContent(media), fps: 60 }, { style: w.style, copies: opts.copies });   // CapCut saved in between
    const nowRaw = fs.readFileSync(w.mainFile(), 'utf8');
    const r = await w.call('restore_backup', { draft, backup: b });
    assert.equal(w.content().fps, 30);
    assert.equal(fs.readFileSync(w.file(r.backupOfCurrent), 'utf8'), nowRaw);
  });

  test('refused while CapCut is running, with or without force, and nothing changes', async t => {
    const w = await setup(t, opts);
    await move(w, 1); await w.save();
    const b = (await w.call('list_backups', { draft })).backups[0].backup;
    for (const state of w.style === 'mac' ? ['open', 'unknown'] : ['open']) {
      w.setCapCut(state);
      const disk = w.disk();
      await w.refuses('restore_backup', { draft, backup: b }, /CapCut is running/);
      await w.refuses('restore_backup', { draft, backup: b, force: true }, /CapCut is running/);
      assert.deepEqual(w.disk(), disk);
    }
    w.setCapCut('closed');
    await w.call('restore_backup', { draft, backup: b });
  });

  test('a stale .locked blocks a restore unless forced', async t => {
    const w = await setup(t, opts);
    await move(w, 1); await w.save();
    const b = (await w.call('list_backups', { draft })).backups[0].backup;
    fs.writeFileSync(w.file('.locked'), '');
    const disk = w.disk();
    await w.refuses('restore_backup', { draft, backup: b }, /\.locked/);
    assert.deepEqual(w.disk(), disk);
    await w.call('restore_backup', { draft, backup: b, force: true });
    assert.equal(startOf(w.content()), 0.5 * US);
  });

  test('bad names and paths are refused and change nothing', async t => {
    const w = await setup(t, opts);
    await move(w, 1); await w.save();
    const good = (await w.call('list_backups', { draft })).backups[0].backup;
    fs.writeFileSync(path.join(w.drafts, 'outside.json'), JSON.stringify(sampleContent(media)));
    const disk = w.disk();
    for (const bad of ['', 'nope', `../${good}`, `${w.dir()}/${good}`, path.join(w.dir(), good), '../outside.json', 'draft_meta_info.json', w.mainFile().split('/').pop(), `x/${good}`, `${good}/`, `.${good}`, `${good}.tmp`,
      `draft_info.json.${stamp(1)}.mcpbak`.replace('draft_info', 'other_file'), `draft_content.json.${stamp(1)}.mcpbak`.replace('draft_content.json', 'draft_content.json/../draft_info.json')]) {
      await w.refuses('restore_backup', { draft, backup: bad }, /not a backup name|no backup/);
    }
    // a well-formed name that is not in the folder
    await w.refuses('restore_backup', { draft, backup: `${path.basename(w.mainFile())}.${stamp(1, 2020)}.mcpbak` }, /no backup/);
    await w.refuses('restore_backup', { draft: 'Nope', backup: good }, /draft not found/);
    await w.refuses('restore_backup', { draft: '../Sample', backup: good }, /invalid draft name/);
    assert.deepEqual(w.disk(), disk);
  });

  test('a malformed backup is refused and nothing changes; list_backups marks it unreadable', async t => {
    const w = await setup(t, opts);
    const name = path.basename(w.mainFile());
    const junk = { [`${name}.${stamp(1)}.mcpbak`]: '{not json', [`${name}.${stamp(2)}.mcpbak`]: '[]', [`${name}.${stamp(3)}.mcpbak`]: '{"tracks":"x"}', [`${name}.${stamp(4)}.mcpbak`]: '' };
    for (const [n, c] of Object.entries(junk)) fs.writeFileSync(w.file(n), c);
    const disk = w.disk();
    for (const n of Object.keys(junk)) await w.refuses('restore_backup', { draft, backup: n }, /not valid JSON|not a timeline/);
    assert.deepEqual(w.disk(), disk);
    const l = (await w.call('list_backups', { draft })).backups;
    assert.equal(l.length, 4); assert.equal(l.find(x => x.backup.includes(stamp(1))).readable, false);
  });

  test('a backup that is a symlink or a folder is refused and not listed', async t => {
    const w = await setup(t, opts);
    const name = path.basename(w.mainFile());
    fs.writeFileSync(path.join(w.drafts, 'real.json'), JSON.stringify(sampleContent(media)));
    fs.symlinkSync(path.join(w.drafts, 'real.json'), w.file(`${name}.${stamp(1)}.mcpbak`));
    fs.mkdirSync(w.file(`${name}.${stamp(2)}.mcpbak`));
    assert.deepEqual((await w.call('list_backups', { draft })).backups, []);
    const disk = w.disk();
    await w.refuses('restore_backup', { draft, backup: `${name}.${stamp(1)}.mcpbak` }, /regular file/);
    await w.refuses('restore_backup', { draft, backup: `${name}.${stamp(2)}.mcpbak` }, /regular file/);
    assert.deepEqual(w.disk(), disk);
  });

  test('backups of another project are not offered or accepted', async t => {
    const w = await setup(t, opts);
    w.add('Second', blankContent('SECOND-ID'), { copies: opts.copies });
    await move(w, 1); await w.save();
    const name = path.basename(w.mainFile());
    const b = (await w.call('list_backups', { draft })).backups[0].backup;
    assert.deepEqual((await w.call('list_backups', { draft: 'Second' })).backups, []);
    await w.refuses('restore_backup', { draft: 'Second', backup: b }, /no backup/);
    // a file copied in from the other project holds another timeline's content
    fs.writeFileSync(w.file(`${name}.${stamp(1)}.mcpbak`, 'Second'), JSON.stringify(sampleContent(media)));
    if (w.style === 'mac' || opts.copies) await w.refuses('restore_backup', { draft: 'Second', backup: `${name}.${stamp(1)}.mcpbak` }, /holds timeline/);
    assert.equal(w.content('Second').duration, 0);
  });

  test('list_backups: newest first, only real backups of this project, with size and clip count', async t => {
    const w = await setup(t, opts);
    const name = path.basename(w.mainFile());
    const mk = (n, c) => fs.writeFileSync(w.file(n), typeof c === 'string' ? c : JSON.stringify(c));
    mk(`${name}.${stamp(2)}.mcpbak`, { ...sampleContent(media), duration: 5 * US });
    mk(`${name}.${stamp(5)}.mcpbak`, blankContent());
    mk(`${name}.${stamp(3, 2025)}.mcpbak`, sampleContent(media));
    for (const n of ['notes.mcpbak', 'draft_meta_info.json.2026-01-02T03-04-05-000Z.mcpbak', `${name}.bak`, `${name}.${stamp(1)}.mcptmp`, `${name}.2026-1-2.mcpbak`, `${name}.${stamp(1)}.mcpbak.old`, 'template-2.tmp.2026-01-02T03-04-05-000Z.mcpbak']) mk(n, '{}');
    const r = await w.call('list_backups', { draft });
    assert.deepEqual(r.backups.map(b => b.backup), [`${name}.${stamp(5)}.mcpbak`, `${name}.${stamp(2)}.mcpbak`, `${name}.${stamp(3, 2025)}.mcpbak`]);
    assert.deepEqual(r.backups.map(b => [b.time, b.clips, b.durationSec]), [['2026-01-02T03:04:05.000Z', 0, 0], ['2026-01-02T03:04:02.000Z', 4, 5], ['2025-01-02T03:04:03.000Z', 4, 3]]);
    assert.equal(r.backups[1].sizeBytes, fs.statSync(w.file(r.backups[1].backup)).size);
    assert.ok(r.backups.every(b => b.timeline.main));
    const disk = w.disk();
    await w.call('list_backups', { draft });
    assert.deepEqual(w.disk(), disk);
  });

  test('two saves in a row make two backups; none is overwritten', async t => {
    const w = await setup(t, opts);
    await move(w, 1); await w.save();
    await move(w, 2); await w.save();
    await move(w, 3); await w.save();
    const l = (await w.call('list_backups', { draft })).backups;
    assert.equal(l.length, 3); assert.equal(new Set(l.map(b => b.backup)).size, 3);
    assert.deepEqual(l.map(b => b.time), [...l.map(b => b.time)].sort().reverse());
  });
});

describe('backups: timelines', () => {
  const three = async t => { const w = await setup(t); addThirdTimeline(w.dir(), media, 'mac'); return w; };
  const tlFiles = id => ['draft_info.json', 'template-2.tmp'].map(n => rel(`Timelines/${id}/${n}`));

  test('restoring a non-main timeline writes only its own files, backs up first, and leaves the rest alone', async t => {
    const w = await three(t);
    await move(w, 1, { timeline: 'Timeline 02' });
    const r = await w.call('save', { draft, timeline: OTHER_ID });
    const disk = w.disk();
    assert.match(r.backup, new RegExp(`draft_info\\.json\\.${OTHER_ID}\\.`));
    const b = path.basename(r.backup);
    const listed = await w.call('list_backups', { draft, timeline: 'Timeline 02' });
    assert.deepEqual(listed.backups.map(x => [x.backup, x.timeline]), [[b, { id: OTHER_ID, name: 'Timeline 02', main: false }]]);
    assert.deepEqual((await w.call('list_backups', { draft, timeline: 'Timeline 01' })).backups, []);
    assert.deepEqual((await w.call('list_backups', { draft })).backups.map(x => x.backup), [b]);
    const res = await w.call('restore_backup', { draft, backup: b, timeline: OTHER_ID });
    assert.equal(res.timeline, OTHER_ID); assert.equal(res.filesWritten, 2);
    const after = w.disk();
    const changed = [...new Set([...Object.keys(disk), ...Object.keys(after)])].filter(f => disk[f] !== after[f]).sort();
    assert.deepEqual(changed, [rel(`Timelines/${OTHER_ID}/draft_info.json`), rel(`Timelines/${OTHER_ID}/template-2.tmp`), rel(res.backupOfCurrent)].sort());
    assert.equal(after[tlFiles(OTHER_ID)[0]], after[tlFiles(OTHER_ID)[1]]);
    assert.equal(startOf(JSON.parse(after[tlFiles(OTHER_ID)[0]])), 0.5 * US);
    assert.equal(after[rel(res.backupOfCurrent)], disk[tlFiles(OTHER_ID)[0]]);
    assert.match(res.backupOfCurrent, new RegExp(`\\.${OTHER_ID}\\.`));
    assert.equal(w.meta().tm_duration, 3 * US);
    // and the restore itself can be restored
    await w.call('restore_backup', { draft, backup: res.backupOfCurrent, timeline: 'Timeline 02' });
    assert.deepEqual(Object.fromEntries(tlFiles(OTHER_ID).map(f => [f, w.disk()[f]])), Object.fromEntries(tlFiles(OTHER_ID).map(f => [f, disk[f]])));
  });

  test('a backup is only restored onto the timeline it belongs to', async t => {
    const w = await three(t);
    await move(w, 1, { timeline: OTHER_ID }); await w.call('save', { draft, timeline: OTHER_ID });
    await move(w, 2); await w.call('save', { draft });
    const all = (await w.call('list_backups', { draft })).backups;
    assert.equal(all.length, 2);
    const ofOther = all.find(b => b.timeline.id === OTHER_ID).backup, ofMain = all.find(b => b.timeline.main).backup;
    const disk = w.disk();
    await w.refuses('restore_backup', { draft, backup: ofOther }, /belongs to timeline TIMELINE-OTHER/);
    await w.refuses('restore_backup', { draft, backup: ofOther, timeline: 'Timeline 03' }, /belongs to timeline/);
    await w.refuses('restore_backup', { draft, backup: ofOther, timeline: MAIN_ID }, /belongs to timeline/);
    await w.refuses('restore_backup', { draft, backup: ofMain, timeline: OTHER_ID }, /belongs to the main timeline/);
    await w.refuses('restore_backup', { draft, backup: ofMain, timeline: 'Timeline 99' }, /no timeline/);
    assert.deepEqual(w.disk(), disk);
    // a renamed copy that claims the wrong timeline in its content is refused too
    const name = 'draft_info.json';
    fs.writeFileSync(w.file(`${name}.${THIRD}.${stamp(1)}.mcpbak`), fs.readFileSync(w.file(ofOther)));
    await w.refuses('restore_backup', { draft, backup: `${name}.${THIRD}.${stamp(1)}.mcpbak`, timeline: THIRD }, /holds timeline TIMELINE-OTHER/);
  });

  test('restoring the main timeline writes the project-level copies; the other timelines and their backups are not touched', async t => {
    const w = await three(t);
    const original = w.disk();
    await move(w, 1); await w.save();
    await move(w, 1.5, { timeline: THIRD }); await w.call('save', { draft, timeline: THIRD });
    const main = (await w.call('list_backups', { draft, timeline: MAIN_ID })).backups;
    assert.equal(main.length, 1);
    const before = w.disk();
    const r = await w.call('restore_backup', { draft, backup: main[0].backup, timeline: 'Timeline 01' });
    assert.equal(r.filesWritten, 4);
    const after = w.disk();
    for (const f of timelineCopies('mac')) assert.equal(after[rel(f)], original[rel(f)], f);
    for (const f of [...tlFiles(OTHER_ID), ...tlFiles(THIRD)]) assert.equal(after[f], before[f], f);
    // listing everything shows the third timeline's backup too, newest first
    const l = (await w.call('list_backups', { draft })).backups;
    assert.equal(l.length, 3); assert.deepEqual(l.map(b => b.timeline.id).sort(), [MAIN_ID, MAIN_ID, THIRD].sort());
  });
});
const THIRD = 'TIMELINE-THIRD';
