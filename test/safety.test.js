// The rules that protect a project: synced copies, running app, stale files, locks and names.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { connect, media, setup } from './helpers/harness.js';
import { MAIN_ID, OTHER_ID, US, sampleContent, writeProject } from './helpers/fixtures.js';

const draft = 'Sample';
const edit = w => w.call('move_segment', { draft, segmentId: 'SEG-TEXT', atSec: 1 });
const isEdited = content => content.tracks[2].segments[0].target_timerange.start === 1 * US;

describe('synced copies', () => {
  for (const [label, opts, files] of [
    ['mac', { style: 'mac' }, 4], ['windows with copies', { style: 'windows', copies: true }, 4], ['windows without copies', { style: 'windows' }, 1],
  ]) test(`${label}: save writes ${files} matching file(s) and leaves other timelines alone`, async t => {
    const w = await setup(t, opts);
    await edit(w);
    assert.ok(isEdited(await w.save()));   // w.save() checks every file in the project
    await w.call('delete_segment', { draft, segmentId: 'SEG-TEXT' });
    await w.save();                        // and the copies are still recognised the second time
  });

  test('each copy holds the edit, and the second timeline does not', async t => {
    const w = await setup(t);
    await edit(w);
    await w.call('save', { draft });
    const read = f => JSON.parse(fs.readFileSync(w.file(f), 'utf8'));
    for (const f of ['draft_info.json', 'template-2.tmp', `Timelines/${MAIN_ID}/draft_info.json`, `Timelines/${MAIN_ID}/template-2.tmp`]) assert.ok(isEdited(read(f)), f);
    for (const f of ['draft_info.json', 'template-2.tmp']) assert.equal(isEdited(read(`Timelines/${OTHER_ID}/${f}`)), false);
  });

  test('save refuses, writing nothing, when the Timelines copy already differs', async t => {
    const w = await setup(t);
    fs.appendFileSync(w.file(`Timelines/${MAIN_ID}/draft_info.json`), ' ');
    const disk = w.disk();
    await edit(w);
    await w.refuses('save', { draft }, /Timelines copy differ/);
    await w.refuses('save', { draft, force: true }, /Timelines copy differ/);
    assert.deepEqual(w.disk(), disk);
  });

  test('a template-2.tmp holding something else is not overwritten', async t => {
    const w = await setup(t);
    fs.writeFileSync(w.file('template-2.tmp'), '{"unrelated":true}');
    await edit(w);
    assert.equal((await w.call('save', { draft })).filesWritten, 3);
    assert.equal(fs.readFileSync(w.file('template-2.tmp'), 'utf8'), '{"unrelated":true}');
  });

  test('an emptied clone is emptied in every copy', async t => {
    const w = await setup(t);
    await w.call('clone_draft', { base: draft, newName: 'Fresh', empty: true });
    const raw = fs.readFileSync(w.mainFile('Fresh'), 'utf8');
    for (const f of ['template-2.tmp', `Timelines/${MAIN_ID}/draft_info.json`, `Timelines/${MAIN_ID}/template-2.tmp`]) assert.equal(fs.readFileSync(w.file(f, 'Fresh'), 'utf8'), raw, f);
  });

  test('on a Mac, a project that only has the Windows file still opens and saves', async t => {
    const w = await setup(t);
    writeProject(w.dir('From Windows'), sampleContent(media), { style: 'windows' });
    await w.call('move_segment', { draft: 'From Windows', segmentId: 'SEG-TEXT', atSec: 1 });
    await w.call('save', { draft: 'From Windows' });
    assert.ok(isEdited(JSON.parse(fs.readFileSync(w.file('draft_content.json', 'From Windows'), 'utf8'))));
    assert.equal(fs.existsSync(w.mainFile('From Windows')), false);
  });
});

describe('running CapCut', () => {
  // on a Mac, not being able to tell counts as running
  for (const [style, state] of [['mac', 'open'], ['mac', 'unknown'], ['windows', 'open']]) {
    test(`${style}, ${state}: save and clone are refused even with force, and the edits survive`, async t => {
      const w = await setup(t, { style });
      await edit(w);
      w.setCapCut(state);
      const disk = w.disk();
      await w.refuses('save', { draft }, /CapCut is running/);
      await w.refuses('save', { draft, force: true }, /CapCut is running/);
      await w.refuses('clone_draft', { base: draft, newName: 'Copy' }, /CapCut is running/);
      await w.refuses('clone_draft', { base: draft, newName: 'Copy', empty: true }, /CapCut is running/);
      assert.equal((await w.call('read_timeline', { draft })).capcutRunning, true);
      assert.deepEqual(w.disk(), disk);
      w.setCapCut('closed');
      assert.ok(isEdited(await w.save()));
    });
  }

  // The tests above fake the process check. This one uses the real one, read-only, and holds whether CapCut is open or not.
  test('without the fake, the server agrees with the real process list', { skip: process.platform !== 'darwin' && 'needs macOS' }, async t => {
    const w = await setup(t);
    const real = await connect(t, { env: { PATH: process.env.PATH, HOME: w.drafts, CAPCUT_DRAFTS_DIR: w.drafts } });
    const running = spawnSync('/usr/bin/pgrep', ['-x', 'CapCut']).status !== 1;
    assert.equal((await real.call('read_timeline', { draft })).capcutRunning, running);
  });
});

describe('stale files and locks', () => {
  for (const style of ['mac', 'windows']) {
    test(`${style}: save refuses when the project changed on disk after it was opened`, async t => {
      const w = await setup(t, { style });
      await edit(w);
      writeProject(w.dir(), { ...sampleContent(media), fps: 60 }, { style });   // CapCut saved a newer version
      const disk = w.disk();
      await w.refuses('save', { draft }, /changed on disk/);
      await w.refuses('save', { draft, force: true }, /changed on disk/);
      assert.deepEqual(w.disk(), disk);
      await w.call('discard', { draft });
      await edit(w);
      const after = await w.save();
      assert.ok(isEdited(after));
      assert.equal(after.fps, 60);
    });

    test(`${style}: a leftover lock blocks saving unless forced`, async t => {
      const w = await setup(t, { style, locked: true });
      await edit(w);
      const disk = w.disk();
      await w.refuses('save', { draft }, /\.locked/);
      assert.deepEqual(w.disk(), disk);
      assert.ok(isEdited(await w.save({ force: true })));
    });
  }
});

describe('project names', () => {
  const bad = ['', '.', '..', '.hidden', '../Sample', 'Sample/', 'Sample/Timelines', '/etc'];

  test('every tool that takes a project refuses invalid names', async t => {
    const w = await setup(t);
    const disk = w.disk(), segmentId = 'SEG-VIDEO', atSec = 1;
    const calls = {
      read_timeline: {}, read_segment: { segmentId }, add_video: { file: media.video, atSec }, add_image: { file: media.image, atSec }, add_audio: { file: media.audio, atSec },
      add_text: { text: 'x', atSec }, add_track: {}, move_segment: { segmentId, atSec }, trim_segment: { segmentId }, split_segment: { segmentId, atSec },
      delete_segment: { segmentId }, style_text: { segmentIds: [segmentId], style: { size: 5 } }, set_props: { segmentId }, raw_patch: { patch: {} }, validate: {}, save: {},
    };
    for (const [tool, args] of Object.entries(calls)) {
      for (const name of bad) await w.refuses(tool, { draft: name, ...args }, /invalid draft name/);
      await w.refuses(tool, { draft: 'Missing', ...args }, /draft not found/);
    }
    for (const name of bad) {
      await w.refuses('clone_draft', { base: name, newName: 'Copy' }, /invalid draft name/);
      await w.refuses('clone_draft', { base: draft, newName: name }, /invalid draft name/);
    }
    assert.deepEqual(w.disk(), disk);
  });
});
