// Missing media (CC-014): finding it, searching named folders, and relinking approved matches.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup, media } from './helpers/harness.js';
import { MAIN_ID, OTHER_ID, sampleContent } from './helpers/fixtures.js';
import { applyPlan, applyRelink, planRelink, searchFolders } from '../src/media.js';

const draft = 'Sample';
const write = (f, d) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, d); };
const copy = (from, to) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); return to; };
const tone = (file, sec) => { fs.mkdirSync(path.dirname(file), { recursive: true }); execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${sec}`, file]); return file; };

// A project whose media sits in `old/` (made from the shared test media), which is then deleted so every file is missing.
// `moved/` is where the files turn up again, in a sub folder.
async function world(t, opts = {}, { gone = true } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-media-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const old = path.join(tmp, 'old'), moved = path.join(tmp, 'moved');
  const m = { video: copy(media.video, path.join(old, 'test clip.mp4')), audio: copy(media.audio, path.join(old, 'tone.wav')), image: copy(media.image, path.join(old, 'card.png')) };
  const w = await setup(t, opts);
  const content = sampleContent(m);
  content.materials.videos[0].media_path = m.video;        // a second copy of the path inside the material
  content.materials.videos[0].matting = { path: m.video };
  w.add('Sample', content, { copies: opts.copies });
  const newFiles = () => ({ video: copy(media.video, path.join(moved, 'deep', 'test clip.mp4')), audio: copy(media.audio, path.join(moved, 'tone.wav')), image: copy(media.image, path.join(moved, 'card.png')) });
  if (gone) fs.rmSync(old, { recursive: true });
  return { w, tmp, old, moved, m, newFiles };
}
const byId = r => Object.fromEntries(r.missing.map(e => [e.materialId, e]));
const unsaved = async (w, timeline) => (await w.call('read_timeline', { draft, timeline })).unsavedEdits;
const allPaths = c => c.materials.videos.concat(c.materials.audios).map(x => x.path);

describe('find_missing_media', () => {
  test('nothing is listed while every file exists', async t => {
    const { w } = await world(t, {}, { gone: false });
    const r = await w.call('find_missing_media', { draft });
    assert.equal(r.totalMissing, 0); assert.deepEqual(r.missing, []); assert.equal(r.timelinesChecked, 2);
  });

  test('missing files are listed once, with kind, path, expected length and every timeline using them; nothing changes', async t => {
    const { w, m } = await world(t);
    const disk = w.disk();
    const r = await w.call('find_missing_media', { draft });
    assert.equal(r.totalMissing, 3);
    const e = byId(r);
    assert.deepEqual([e['MAT-VIDEO'].kind, e['MAT-AUDIO'].kind, e['MAT-IMAGE'].kind], ['video', 'audio', 'image']);
    assert.equal(e['MAT-VIDEO'].path, m.video); assert.equal(e['MAT-VIDEO'].name, 'test clip.mp4');
    assert.equal(e['MAT-VIDEO'].expectedDurationSec, 4); assert.equal(e['MAT-AUDIO'].expectedDurationSec, 3); assert.equal(e['MAT-IMAGE'].expectedDurationSec, null);
    assert.deepEqual(e['MAT-VIDEO'].timelines.map(x => x.id), [MAIN_ID, OTHER_ID]);
    assert.equal(e['MAT-VIDEO'].relinkable, true);
    assert.equal(r.search, undefined);
    assert.deepEqual(w.disk(), disk);
  });

  test('a material missing only in one timeline names just that timeline', async t => {
    const { w, m } = await world(t, {}, { gone: false });
    const other = JSON.parse(fs.readFileSync(w.file(`Timelines/${OTHER_ID}/draft_info.json`), 'utf8'));
    other.materials.audios[0].path = path.join(path.dirname(m.audio), 'gone.wav');
    for (const f of ['draft_info.json', 'template-2.tmp']) write(w.file(`Timelines/${OTHER_ID}/${f}`), JSON.stringify(other));
    const r = await w.call('find_missing_media', { draft });
    assert.deepEqual(r.missing.map(x => [x.materialId, x.timelines.map(y => y.id)]), [['MAT-AUDIO', [OTHER_ID]]]);
  });

  test('a compound clip is looked into, an empty path is not media, and a recording kept in the project folder counts only when its file is gone', async t => {
    const { w, m, tmp } = await world(t);
    const c = w.content();
    c.materials.videos.push({ id: 'EMPTY', type: 'video', path: '', duration: US_(2) });
    c.materials.audios.push({ id: 'REC-OK', type: 'record', path: '##_draftpath_placeholder_ABC_##/Resources/here.wav', duration: US_(1) },
      { id: 'REC-GONE', type: 'record', path: '##_draftpath_placeholder_ABC_##/Resources/gone.wav', duration: US_(1) });
    write(path.join(w.dir(), 'Resources/here.wav'), 'x');
    c.materials.drafts = [{ id: 'COMPOUND', type: 'combination', draft: { materials: { videos: [{ id: 'INNER', type: 'video', path: path.join(tmp, 'old', 'inner.mp4'), duration: US_(5) }] } } }];
    w.add('Sample', c);
    const r = await w.call('find_missing_media', { draft });
    const e = byId(r);
    assert.deepEqual(Object.keys(e).sort(), ['INNER', 'MAT-AUDIO', 'MAT-IMAGE', 'MAT-VIDEO', 'REC-GONE']);
    assert.equal(e.INNER.inCompound, true); assert.equal(e.INNER.expectedDurationSec, 5);
    assert.equal(e['REC-GONE'].pathForm, 'placeholder'); assert.equal(e['REC-GONE'].relinkable, false);
    await w.refuses('relink_media', { draft, matches: [{ materialId: 'REC-GONE', newPath: m.audio }] }, /REC-GONE.*project-relative/);
  });

  test('the search finds moved files by name and checks kind and length; sizes are reported for candidates', async t => {
    const { w, newFiles } = await world(t);
    const f = newFiles();
    const r = await w.call('find_missing_media', { draft, searchFolders: [path.dirname(f.audio)] });
    assert.equal(r.lengthCheck, 'ffprobe');
    const e = byId(r);
    for (const id of ['MAT-VIDEO', 'MAT-AUDIO', 'MAT-IMAGE']) { assert.equal(e[id].status, 'exact', id); assert.equal(e[id].candidates.length, 1); assert.equal(e[id].candidates[0].match, 'exact'); }
    assert.equal(e['MAT-VIDEO'].candidates[0].path, f.video);              // found below a sub folder
    assert.equal(e['MAT-VIDEO'].candidates[0].sizeBytes, fs.statSync(f.video).size);
    assert.ok(r.search.entries > 0);
  });

  test('a same-name file of a different length is listed as rejected, not as a candidate', async t => {
    const { w, moved } = await world(t);
    tone(path.join(moved, 'tone.wav'), 2);
    const e = byId(await w.call('find_missing_media', { draft, searchFolders: [moved] }))['MAT-AUDIO'];
    assert.equal(e.status, 'not found'); assert.deepEqual(e.candidates, []);
    assert.match(e.rejected[0].reason, /length mismatch.*3\.000 s.*2\.000 s/);
  });

  test('two files that fit make the material ambiguous, and nothing is applied', async t => {
    const { w, moved, tmp } = await world(t);
    copy(media.audio, path.join(moved, 'a', 'tone.wav')); copy(media.audio, path.join(tmp, 'elsewhere', 'tone.wav'));
    const disk = w.disk();
    const e = byId(await w.call('find_missing_media', { draft, searchFolders: [moved, path.join(tmp, 'elsewhere')] }))['MAT-AUDIO'];
    assert.equal(e.status, 'ambiguous'); assert.equal(e.candidates.length, 2);
    assert.equal(await unsaved(w), undefined); assert.deepEqual(w.disk(), disk);
  });

  test('only the named folders are searched, and a relative folder is refused', async t => {
    const { w, moved, tmp } = await world(t);
    copy(media.audio, path.join(tmp, 'unnamed', 'tone.wav')); copy(media.audio, path.join(moved, 'tone.wav'));
    const r = await w.call('find_missing_media', { draft, searchFolders: [moved, path.join(tmp, 'no-such-folder')] });
    assert.deepEqual(byId(r)['MAT-AUDIO'].candidates.map(c => c.path), [path.join(moved, 'tone.wav')]);
    assert.equal(r.search.skippedRoots.length, 1);
    await w.refuses('find_missing_media', { draft, searchFolders: ['relative/dir'] }, /absolute/);
  });

  test('symlinks are never followed: loops end, and a link to a folder or a file elsewhere finds nothing', async t => {
    const { w, moved, tmp } = await world(t);
    fs.mkdirSync(moved, { recursive: true });
    fs.symlinkSync(moved, path.join(moved, 'loop'));                        // a loop
    copy(media.audio, path.join(tmp, 'outside', 'tone.wav'));
    fs.symlinkSync(path.join(tmp, 'outside'), path.join(moved, 'link-out'));   // a link to a folder elsewhere
    fs.symlinkSync(path.join(tmp, 'outside', 'tone.wav'), path.join(moved, 'tone.wav'));   // a link to a file elsewhere
    const r = await w.call('find_missing_media', { draft, searchFolders: [moved] });
    assert.equal(byId(r)['MAT-AUDIO'].status, 'not found');
    assert.deepEqual(r.search.truncated, []);
    assert.equal(r.search.folders, 1);
  });

  test('a huge folder is cut off by the entry limit, and a deep one by the depth limit, and the answer says so', async t => {
    const { w, moved } = await world(t);
    fs.mkdirSync(moved, { recursive: true });
    for (let i = 0; i < 300; i++) fs.writeFileSync(path.join(moved, `f${i}.txt`), '');
    const r = await w.call('find_missing_media', { draft, searchFolders: [moved], maxEntries: 50 });
    assert.deepEqual(r.search.truncated, ['entries']); assert.ok(r.search.entries <= 51);
    const deep = path.join(moved, 'd1/d2/d3');
    copy(media.audio, path.join(deep, 'tone.wav'));
    const r2 = await w.call('find_missing_media', { draft, searchFolders: [moved], maxDepth: 1 });
    assert.ok(r2.search.truncated.includes('depth')); assert.equal(byId(r2)['MAT-AUDIO'].status, 'not found');
    assert.equal(byId(await w.call('find_missing_media', { draft, searchFolders: [moved] }))['MAT-AUDIO'].status, 'exact');
  });

  test('without ffprobe the length cannot be checked: candidates are only unverified and the answer says so', async t => {
    const { w, newFiles } = await world(t, { pathEnv: '/nonexistent' });
    const f = newFiles();
    const r = await w.call('find_missing_media', { draft, searchFolders: [path.dirname(f.audio)] });
    assert.equal(r.lengthCheck, 'unavailable'); assert.match(r.lengthCheckNote, /ffprobe/);
    const e = byId(r);
    assert.equal(e['MAT-AUDIO'].status, 'unverified'); assert.equal(e['MAT-AUDIO'].candidates[0].match, 'unverified');
    assert.equal(e['MAT-IMAGE'].status, 'exact');
    await w.refuses('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: f.audio }] }, /ffprobe is not installed.*acceptUnverifiedLength/);
    const ok = await w.call('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: f.audio }, { materialId: 'MAT-IMAGE', newPath: f.image }], acceptUnverifiedLength: true });
    assert.deepEqual(ok.relinked.map(x => x.lengthVerified), [false, true]);
  });
});

describe('relink_media', () => {
  test('moved files relink in every timeline, with the extra path fields, and save keeps all copies in step', async t => {
    const { w, newFiles, m } = await world(t);
    const f = newFiles();
    const found = byId(await w.call('find_missing_media', { draft, searchFolders: [path.dirname(f.audio)] }));
    const matches = Object.values(found).map(e => ({ materialId: e.materialId, newPath: e.candidates[0].path }));
    const r = await w.call('relink_media', { draft, matches });
    assert.equal(r.unsavedEdits, true);
    assert.deepEqual(r.timelinesChanged.map(x => x.id), [MAIN_ID, OTHER_ID]);
    const v = r.relinked.find(x => x.materialId === 'MAT-VIDEO');
    assert.equal(v.oldPath, m.video); assert.equal(v.newPath, f.video); assert.equal(v.fieldsChanged, 6); assert.deepEqual(v.timelines, [MAIN_ID, OTHER_ID]);   // path, media_path and matting.path, in two timelines
    assert.equal((await w.call('find_missing_media', { draft })).totalMissing, 0);   // the session already sees the change
    assert.equal(w.content().materials.videos[0].path, m.video, 'nothing is on disk before saving');
    await w.call('save', { draft }); await w.call('save', { draft, timeline: OTHER_ID });
    const disk = w.disk();
    for (const rel of ['draft_info.json', 'template-2.tmp', `Timelines/${MAIN_ID}/draft_info.json`, `Timelines/${MAIN_ID}/template-2.tmp`, `Timelines/${OTHER_ID}/draft_info.json`, `Timelines/${OTHER_ID}/template-2.tmp`]) {
      const c = JSON.parse(disk[`Sample/${rel}`]);
      assert.deepEqual(allPaths(c), [f.video, f.image, f.audio], rel);
      assert.equal(c.materials.videos[0].media_path, f.video); assert.equal(c.materials.videos[0].matting.path, f.video);
      assert.equal(c.materials.videos[0].material_name, 'test clip.mp4');
    }
    assert.equal((await w.call('find_missing_media', { draft })).totalMissing, 0);
    for (const p of Object.values(f)) assert.ok(fs.existsSync(p), 'media files are untouched');
  });

  test('a relink inside a compound clip works, and the same material elsewhere is kept in step', async t => {
    const { w, newFiles, tmp } = await world(t);
    const f = newFiles();
    const c = w.content();
    c.materials.drafts = [{ id: 'COMPOUND', draft: { materials: { audios: [{ id: 'MAT-AUDIO', type: 'music', path: path.join(tmp, 'old', 'tone.wav'), duration: 3e6 }] } } }];
    w.add('Sample', c);
    const r = await w.call('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: f.audio }] });
    assert.equal(r.relinked[0].fieldsChanged, 4);
    await w.call('save', { draft });
    const saved = w.content();
    assert.equal(saved.materials.audios[0].path, f.audio); assert.equal(saved.materials.drafts[0].draft.materials.audios[0].path, f.audio);
  });

  test('a same-name file of a different length is refused, and nothing changes', async t => {
    const { w, moved } = await world(t);
    const bad = tone(path.join(moved, 'tone.wav'), 2);
    const disk = w.disk();
    await w.refuses('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: bad }] }, /MAT-AUDIO: length mismatch.*3\.000 s.*2\.000 s/);
    assert.equal(await unsaved(w), undefined); assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('find_missing_media', { draft })).totalMissing, 3);
  });

  test('a file of the wrong kind is refused', async t => {
    const { w, newFiles } = await world(t);
    const f = newFiles();
    await w.refuses('relink_media', { draft, matches: [{ materialId: 'MAT-VIDEO', newPath: f.image }] }, /kind mismatch.*expects video, the file is image/);
    await w.refuses('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: f.image }] }, /kind mismatch.*expects audio/);
    await w.refuses('relink_media', { draft, matches: [{ materialId: 'MAT-IMAGE', newPath: f.audio }] }, /kind mismatch.*expects image/);
    await w.refuses('relink_media', { draft, matches: [{ materialId: 'MAT-VIDEO', newPath: f.audio }] }, /kind mismatch.*expects video, the file is audio/);
  });

  test('it is all or nothing: one bad match refuses the lot, and every reason is listed', async t => {
    const { w, newFiles } = await world(t);
    const f = newFiles();
    await w.refuses('relink_media', { draft, matches: [{ materialId: 'MAT-VIDEO', newPath: f.video }, { materialId: 'MAT-AUDIO', newPath: f.image }, { materialId: 'NOPE', newPath: f.audio }] }, /nothing was changed; 2 match\(es\) refused[\s\S]*MAT-AUDIO: kind mismatch[\s\S]*NOPE: no media material/);
    assert.equal(await unsaved(w), undefined);
    assert.equal(await unsaved(w, OTHER_ID), undefined);
  });

  test('unknown ids, files that do not exist, relative paths, repeated ids and materials that are not missing are refused', async t => {
    const { w, newFiles, tmp } = await world(t);
    const f = newFiles();
    await w.refuses('relink_media', { draft, matches: [{ materialId: 'NOPE', newPath: f.audio }] }, /NOPE: no media material with this id/);
    await w.refuses('relink_media', { draft, matches: [{ materialId: 'MAT-TEXT', newPath: f.audio }] }, /MAT-TEXT: no media material/);
    await w.refuses('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: path.join(tmp, 'nothing.wav') }] }, /no such file/);
    await w.refuses('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: path.join(tmp, 'moved') }] }, /no such file/);
    await w.refuses('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: 'tone.wav' }] }, /absolute/);
    await w.refuses('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: f.audio }, { materialId: 'MAT-AUDIO', newPath: f.audio }] }, /listed more than once/);
    await w.call('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: f.audio }] });
    await w.refuses('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: f.audio }] }, /not missing/);   // already fixed
    await w.refuses('relink_media', { draft, matches: [] }, /expected array to have >=1 items/);
    await w.refuses('relink_media', { draft: 'Nope', matches: [{ materialId: 'MAT-AUDIO', newPath: f.audio }] }, /draft not found/);
  });

  test('undo steps back one timeline at a time, and the project is as before', async t => {
    const { w, newFiles } = await world(t);
    const f = newFiles();
    const disk = w.disk();
    await w.call('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: f.audio }] });
    assert.equal(await unsaved(w), true); assert.equal(await unsaved(w, OTHER_ID), true);
    assert.equal((await w.call('undo', { draft })).undid, 'relink_media');
    assert.equal(await unsaved(w), undefined); assert.equal(await unsaved(w, OTHER_ID), true);
    assert.equal((await w.call('undo', { draft, timeline: OTHER_ID })).undone, true);
    assert.equal((await w.call('find_missing_media', { draft })).totalMissing, 3);
    assert.deepEqual(w.disk(), disk);
  });

  test('saving is guarded as usual: refused while CapCut is open, and nothing is written', async t => {
    const { w, newFiles } = await world(t);
    const f = newFiles();
    const disk = w.disk();
    await w.call('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: f.audio }] });   // a session edit works with CapCut open or not
    w.setCapCut('open');
    await w.refuses('save', { draft }, /CapCut is running/);
    await w.refuses('save', { draft, timeline: OTHER_ID }, /CapCut is running/);
    assert.deepEqual(w.disk(), disk);
    w.setCapCut('closed');
    await w.call('save', { draft });
    assert.equal(w.content().materials.audios[0].path, f.audio);
  });

  test('a relink with a name that differs works when the length fits, and a Windows-style project saves in step', async t => {
    const { w, moved } = await world(t, { style: 'windows', copies: true });
    const renamed = copy(media.audio, path.join(moved, 'renamed take.wav'));
    await w.call('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: renamed }] });
    await w.call('save', { draft });
    const main = w.content();
    assert.equal(main.materials.audios[0].path, renamed);
    assert.equal(fs.readFileSync(w.file('template-2.tmp'), 'utf8'), fs.readFileSync(w.file('draft_content.json'), 'utf8'));
  });
});

describe('the media list in draft_meta_info.json', () => {
  const metaWith = (w, m) => {
    const meta = w.meta();
    meta.draft_materials = [{ type: 0, value: [{ file_Path: m.video, id: 'a', extra: { keep: 1 } }, { file_Path: m.audio, id: 'b' }, { file_Path: '/some/unrelated/clip.mp4', id: 'c' }, { file_Path: m.video + '.copy', id: 'd' }, { file_Path: path.join(path.dirname(m.video), 'sub', path.basename(m.video)), id: 'e' }] }, { type: 1, value: [] }];
    fs.writeFileSync(w.file('draft_meta_info.json'), JSON.stringify(meta));
    return meta;
  };
  const metaBackups = w => fs.readdirSync(w.dir()).filter(f => /^draft_meta_info\.json\..*\.mcpbak$/.test(f));

  test('save rewrites only the file_Path values equal to a relinked path, backs the file up, and restore_backup puts it back', async t => {
    const { w, newFiles, m } = await world(t);
    const before = metaWith(w, m), rawBefore = fs.readFileSync(w.file('draft_meta_info.json'), 'utf8');
    const f = newFiles();
    await w.call('relink_media', { draft, matches: [{ materialId: 'MAT-VIDEO', newPath: f.video }] });   // audio stays missing
    assert.equal(fs.readFileSync(w.file('draft_meta_info.json'), 'utf8'), rawBefore, 'nothing is written before saving');
    const saved = await w.call('save', { draft });
    assert.equal(saved.mediaListPathsUpdated, 1);
    const after = w.meta(), expected = JSON.parse(JSON.stringify(before));
    expected.draft_materials[0].value[0].file_Path = f.video; expected.tm_duration = saved.durationSec * 1e6;
    assert.equal(after.draft_materials[0].value.length, 5);
    assert.deepEqual(after, expected);                       // the audio's path and the unrelated clip are untouched
    const mb = metaBackups(w); assert.equal(mb.length, 1);
    assert.equal(fs.readFileSync(path.join(w.dir(), mb[0]), 'utf8'), rawBefore);
    const name = path.basename(saved.backup);
    assert.equal(mb[0].split('.').slice(-2, -1)[0], name.split('.').slice(-2, -1)[0], 'same time stamp as the timeline backup');
    await w.call('restore_backup', { draft, backup: name });
    assert.equal(w.meta().draft_materials[0].value[0].file_Path, m.video);
    assert.equal(w.content().materials.videos[0].path, m.video);
  });

  test('undo drops the pending media list change, and only a main timeline save writes it', async t => {
    const { w, newFiles, m } = await world(t);
    metaWith(w, m);
    const f = newFiles();
    await w.call('relink_media', { draft, matches: [{ materialId: 'MAT-VIDEO', newPath: f.video }] });
    await w.call('undo', { draft }); await w.call('undo', { draft, timeline: OTHER_ID });
    assert.equal(await unsaved(w), undefined);
    await w.call('relink_media', { draft, matches: [{ materialId: 'MAT-VIDEO', newPath: f.video }] });
    await w.call('save', { draft, timeline: OTHER_ID });
    assert.equal(w.meta().draft_materials[0].value[0].file_Path, m.video, 'saving another timeline leaves the media list alone');
    assert.equal(metaBackups(w).length, 0);
  });

  test('save refuses, writing nothing, when the meta file changed on disk since loading', async t => {
    const { w, newFiles, m } = await world(t);
    metaWith(w, m);
    const f = newFiles();
    await w.call('relink_media', { draft, matches: [{ materialId: 'MAT-VIDEO', newPath: f.video }] });
    fs.appendFileSync(w.file('draft_meta_info.json'), ' ');
    const disk = w.disk();
    await w.refuses('save', { draft }, /draft_meta_info\.json changed on disk/);
    assert.deepEqual(w.disk(), disk);
  });

  test('a project with no draft_meta_info.json relinks and saves', async t => {
    const { w, newFiles } = await world(t);
    fs.rmSync(w.file('draft_meta_info.json'));
    const f = newFiles();
    await w.call('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: f.audio }] });
    await w.call('save', { draft });
    assert.equal(w.content().materials.audios[0].path, f.audio);
    assert.equal(fs.existsSync(w.file('draft_meta_info.json')), false);
  });
});

describe('limits and rollback', () => {
  // behaves like CapCutDraft.edit/undo: content and pending media list changes are one step
  const session = content => ({ content, history: [], metaSwaps: [], stepCount: 0,
    edit(label, fn) {
      const snap = JSON.stringify(this.content), swaps = JSON.stringify(this.metaSwaps);
      try { fn(); } catch (e) { this.content = JSON.parse(snap); this.metaSwaps = JSON.parse(swaps); throw e; }
      if (JSON.stringify(this.content) !== snap || JSON.stringify(this.metaSwaps) !== swaps) { this.history.push({ snap, swaps }); this.stepCount++; }
    },
    undo() { const h = this.history.pop(); this.content = JSON.parse(h.snap); this.metaSwaps = JSON.parse(h.swaps); } });

  test('if a later timeline fails, the ones already changed are undone', () => {
    const c = () => ({ materials: { videos: [{ id: 'V', type: 'video', path: '/old/a.mp4', duration: 1 }] } });
    const tls = [{ id: 'A', main: true, session: session(c()) }, { id: 'B', main: false, session: session(c()) }];
    const plan = [{ entry: { materialId: 'V', path: '/old/a.mp4', otherPaths: [] }, newPath: '/new/a.mp4' }];
    let calls = 0;
    assert.throws(() => applyPlan(tls, plan, '/nowhere', (...a) => { if (++calls === 2) throw new Error('boom'); return applyRelink(...a); }), /boom/);
    assert.equal(tls[0].session.content.materials.videos[0].path, '/old/a.mp4'); assert.deepEqual(tls[0].session.history, []);
    assert.deepEqual(tls[0].session.metaSwaps, []);
    const ok = applyPlan(tls, plan, '/nowhere');                         // and without the failure both change
    assert.deepEqual([...ok.changed], ['A', 'B']); assert.equal(tls[1].session.content.materials.videos[0].path, '/new/a.mp4');
    assert.deepEqual(tls[0].session.metaSwaps, [['/old/a.mp4', '/new/a.mp4']]); assert.deepEqual(tls[1].session.metaSwaps, []);
  });

  test('one overall time limit covers the walk and the checks of a relink', async t => {
    const { moved } = await world(t);
    copy(media.audio, path.join(moved, 'tone.wav'));
    const r = searchFolders([moved], new Set(['tone.wav']), { deadline: Date.now() - 1 });
    assert.deepEqual(r.stats.truncated, ['time']); assert.equal(r.hits.size, 0);
    const tl = { id: 'A', name: 'A', main: true, content: { materials: { audios: [{ id: 'X', type: 'music', path: '/gone/tone.wav', duration: 3e6 }] } } };
    const { plan, errors } = planRelink([tl], '/nowhere', [{ materialId: 'X', newPath: path.join(moved, 'tone.wav') }], { budgetSeconds: 0 });
    assert.deepEqual(plan, []); assert.match(errors[0], /time budget/);
  });

  test('a symlinked search folder is skipped with a note, and a symlink given as newPath is judged by its target', async t => {
    const { w, moved, tmp } = await world(t);
    copy(media.audio, path.join(tmp, 'real', 'tone.wav'));
    fs.mkdirSync(moved, { recursive: true });
    const link = path.join(tmp, 'linked'); fs.symlinkSync(path.join(tmp, 'real'), link);
    const r = await w.call('find_missing_media', { draft, searchFolders: [link] });
    assert.equal(byId(r)['MAT-AUDIO'].status, 'not found');
    assert.match(r.search.skippedRoots[0].reason, /symbolic link.*never followed/);
    const fileLink = path.join(moved, 'alias.wav'); fs.symlinkSync(path.join(tmp, 'real', 'tone.wav'), fileLink);
    await w.call('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: fileLink }] });
    assert.equal(await unsaved(w), true);
  });
});

describe('a session at the undo step limit', () => {
  // real sessions, in this process: point the code at a throwaway drafts folder before loading it
  // the drafts folder is fixed when the code is first loaded, so all tests here share one folder and each makes its own project
  let shared, n = 0;
  const setupReal = async t => {
    if (!shared) {
      const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-media-real-')));
      process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
      process.env.CAPCUT_DRAFTS_DIR = path.join(tmp, 'drafts');
      fs.mkdirSync(process.env.CAPCUT_DRAFTS_DIR, { recursive: true });
      shared = tmp;
    }
    const name = `Real${++n}`, old = path.join(shared, 'old'), m = { video: path.join(old, 'a.mp4'), audio: path.join(old, 'a.wav'), image: path.join(old, 'a.png') };
    const { writeProject } = await import('./helpers/fixtures.js');
    writeProject(path.join(shared, 'drafts', name), sampleContent(m), { style: 'mac' });
    const { CapCutDraft, UNDO_MAX_STEPS } = await import('../src/core.js');
    const main = new CapCutDraft(name), other = new CapCutDraft(name, OTHER_ID);
    for (let i = 0; i < UNDO_MAX_STEPS + 2; i++) main.edit('move', () => { main.content.tracks[2].segments[0].target_timerange.start = (i + 1) * 1e5; });
    assert.equal(main.history.length, UNDO_MAX_STEPS);
    const entry = { materialId: 'MAT-AUDIO', path: m.audio, otherPaths: [] };
    return { main, other, plan: [{ entry, newPath: '/new/a.wav' }], dir: path.join(shared, 'drafts', name) };
  };

  test('the timeline is still reported as changed, and still rolled back when a later one fails', async t => {
    const { main, other, plan, dir } = await setupReal(t);
    const tls = [{ id: MAIN_ID, main: true, session: main }, { id: OTHER_ID, main: false, session: other }];
    const before = JSON.stringify(main.content);
    let calls = 0;
    assert.throws(() => applyPlan(tls, plan, dir, (...a) => { if (++calls === 2) throw new Error('boom'); return applyRelink(...a); }), /boom/);
    assert.equal(JSON.stringify(main.content), before, 'the main timeline was undone');
    assert.deepEqual(main.metaSwaps, []);
    const r = applyPlan(tls, plan, dir);
    assert.deepEqual([...r.changed], [MAIN_ID, OTHER_ID]);
    assert.equal(main.content.materials.audios[0].path, '/new/a.wav');
  });

  test('over the tool, with 52 edits first, the main timeline is listed in timelinesChanged', async t => {
    const { w, newFiles } = await world(t);
    for (let i = 0; i < 52; i++) await w.call('move_segment', { draft, segmentId: 'SEG-TEXT', atSec: (i % 2) + 1 });
    const f = newFiles();
    const r = await w.call('relink_media', { draft, matches: [{ materialId: 'MAT-AUDIO', newPath: f.audio }] });
    assert.deepEqual(r.timelinesChanged.map(x => x.id), [MAIN_ID, OTHER_ID]);
  });

  test('an edit that throws after a media list change was queued leaves nothing queued', async t => {
    const { main } = await setupReal(t);
    assert.throws(() => main.edit('x', () => { main.metaSwaps.push(['/a', '/b']); main.content.id = 'CHANGED'; throw new Error('late'); }), /late/);
    assert.deepEqual(main.metaSwaps, []); assert.notEqual(main.content.id, 'CHANGED');
  });
});

function US_(s) { return s * 1e6; }
