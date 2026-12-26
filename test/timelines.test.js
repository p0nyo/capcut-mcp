// Projects with several timelines: choosing one, editing one, and leaving the rest alone.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup, media, findSegment, segmentsOf } from './helpers/harness.js';
import { MAIN_ID, OTHER_ID, THIRD_ID, US, addThirdTimeline, blankContent, sampleContent, writeIndex, writeProject, writeTimeline } from './helpers/fixtures.js';

const draft = 'Sample';
const move = (w, args = {}) => w.call('move_segment', { draft, segmentId: 'SEG-TEXT', atSec: 1, ...args });
const isEdited = content => content.tracks[2].segments[0].target_timerange.start === 1 * US;
const readJson = (w, rel) => JSON.parse(fs.readFileSync(w.file(rel), 'utf8'));
const tlFile = id => `Timelines/${id}/draft_info.json`;
// files that differ between two disk snapshots (new, changed or removed)
const changed = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(f => a[f] !== b[f]).sort();
const three = async (t, opts) => { const w = await setup(t, opts); addThirdTimeline(w.dir(), media, w.style); return w; };

describe('listing timelines', () => {
  test('list_timelines shows ids, names, which is main and the length of each, and changes nothing', async t => {
    const w = await three(t);
    writeTimeline(w.dir(), 'mac', OTHER_ID, { ...sampleContent(media, OTHER_ID), duration: 7 * US });
    const disk = w.disk();
    assert.deepEqual(await w.call('list_timelines', { draft }), {
      draft, mainTimelineId: MAIN_ID, timelines: [
        { id: MAIN_ID, name: 'Timeline 01', main: true, present: true, durationSec: 3 },
        { id: OTHER_ID, name: 'Timeline 02', main: false, present: true, durationSec: 7 },
        { id: THIRD_ID, name: 'Timeline 03', main: false, present: true, durationSec: 3 },
      ],
    });
    assert.deepEqual(w.disk(), disk);
  });

  test('a timeline marked as deleted is not listed and cannot be chosen', async t => {
    const w = await three(t);
    writeIndex(w.dir(), MAIN_ID, [{ id: MAIN_ID, name: 'Timeline 01' }, { id: OTHER_ID, name: 'Timeline 02', deleted: true }, { id: THIRD_ID, name: 'Timeline 03' }]);
    assert.deepEqual((await w.call('list_timelines', { draft })).timelines.map(x => x.id), [MAIN_ID, THIRD_ID]);
    await w.refuses('read_timeline', { draft, timeline: 'Timeline 02' }, /no timeline "Timeline 02".*available/);
    await w.refuses('read_timeline', { draft, timeline: OTHER_ID }, /no timeline/);
  });

  test('a project without a Timelines folder has one implicit timeline, and any timeline value resolves to it', async t => {
    const w = await setup(t, { style: 'windows' });
    const r = await w.call('list_timelines', { draft });
    assert.deepEqual(r, { draft, implicit: true, mainTimelineId: MAIN_ID, timelines: [{ id: MAIN_ID, name: 'Sample', main: true, present: true, durationSec: 3 }] });
    for (const timeline of ['anything', MAIN_ID, 'Sample']) assert.equal((await w.call('read_timeline', { draft, timeline })).timeline.main, true);
    await move(w, { timeline: 'whatever' });
    assert.ok(isEdited(await w.save({ timeline: 'whatever' })));
  });

  test('a Windows style project that does have Timelines is handled like a Mac one', async t => {
    const w = await setup(t, { style: 'windows', copies: true });
    assert.equal((await w.call('list_timelines', { draft })).timelines.length, 2);
    const before = w.disk();
    await move(w, { timeline: 'Timeline 02' });
    await w.call('save', { draft, timeline: 'Timeline 02' });
    assert.deepEqual(changed(before, w.disk()).filter(f => !f.endsWith('.mcpbak')), [`Sample/Timelines/${OTHER_ID}/draft_content.json`, `Sample/Timelines/${OTHER_ID}/template-2.tmp`]);
  });
});

describe('choosing a timeline', () => {
  test('without a timeline, the main one is read, and the answer has no extra fields', async t => {
    const w = await three(t);
    const r = await w.call('read_timeline', { draft });
    assert.equal('timeline' in r, false);
    assert.deepEqual(r, await w.call('read_timeline', { draft, timeline: '' }));
  });

  test('a timeline is found by name or by ID, and the answer says which one it is', async t => {
    const w = await three(t);
    const dir = w.dir();
    writeTimeline(dir, 'mac', OTHER_ID, { ...sampleContent(media, OTHER_ID), duration: 9 * US });
    for (const timeline of ['Timeline 02', OTHER_ID]) {
      const r = await w.call('read_timeline', { draft, timeline });
      assert.deepEqual(r.timeline, { id: OTHER_ID, name: 'Timeline 02', main: false });
      assert.equal(r.durationSec, 9);
    }
    assert.deepEqual((await w.call('read_timeline', { draft, timeline: 'Timeline 01' })).timeline, { id: MAIN_ID, name: 'Timeline 01', main: true });
  });

  test('duplicate names ask for an ID, listing the matches, and nothing changes', async t => {
    const w = await three(t);
    addThirdTimeline(w.dir(), media, 'mac', { name: 'Timeline 02' });
    const disk = w.disk();
    for (const tool of ['read_timeline', 'validate', 'move_segment', 'save', 'discard']) {
      await w.refuses(tool, { draft, timeline: 'Timeline 02', segmentId: 'SEG-TEXT', atSec: 1 }, new RegExp(`matches 2 timelines.*${OTHER_ID}.*${THIRD_ID}`));
    }
    assert.deepEqual(w.disk(), disk);
    assert.deepEqual((await w.call('read_timeline', { draft, timeline: THIRD_ID })).timeline, { id: THIRD_ID, name: 'Timeline 02', main: false });
    await w.call('read_timeline', { draft, timeline: OTHER_ID });
  });

  test('an unknown timeline is refused with the list of timelines, and nothing is opened', async t => {
    const w = await three(t);
    const disk = w.disk();
    for (const tool of ['read_timeline', 'validate', 'add_track', 'save', 'discard']) await w.refuses(tool, { draft, timeline: 'Nope' }, new RegExp(`no timeline "Nope".*Timeline 01.*${OTHER_ID}.*Timeline 03`));
    assert.deepEqual(w.disk(), disk);
  });

  test('every tool that works on a project accepts timeline, and the ones that do not need it do not take it', async t => {
    const { client } = await setup(t);
    const props = Object.fromEntries((await client.listTools()).tools.map(x => [x.name, Object.keys(x.inputSchema.properties)]));
    for (const [name, p] of Object.entries(props)) {
      if (name === 'capcut_copy_asset' || name === 'capcut_copy_segments') { assert.deepEqual(p.filter(k => /timeline/i.test(k)).sort(), ['fromTimeline', 'toTimeline'], name); continue; }   // two projects, so one timeline for each
      const expected = !['capcut_list_drafts', 'capcut_clone_draft', 'capcut_list_timelines', 'capcut_create_timeline', 'capcut_reorder_timelines', 'capcut_search_assets', 'capcut_check_asset', 'capcut_search_audio', 'capcut_list_text_styles', 'capcut_delete_text_style', 'capcut_find_missing_media', 'capcut_relink_media', 'capcut_install_whisper_model', 'capcut_inspect_media'].includes(name);
      assert.equal(p.includes('timeline'), expected, name);
      assert.equal(p.includes('compoundId'), (expected && !name.endsWith('_compound')) || name === 'capcut_read_compound', `${name}: compoundId is offered on every tool with timeline (it refuses where it cannot work), and read_compound`);   // CC-026
    }
  });
});

describe('editing a timeline other than the main one', () => {
  test('editing and saving the second of three changes only its own files, the project file and the meta stay as they were', async t => {
    const w = await three(t);
    const before = w.disk();
    await move(w, { timeline: 'Timeline 02' });
    assert.deepEqual(w.disk(), before, 'nothing is written before saving');
    const r = await w.call('save', { draft, timeline: 'Timeline 02' });
    assert.equal(r.timeline, OTHER_ID);
    assert.equal(r.filesWritten, 2);
    const after = w.disk();
    const backup = path.relative(w.drafts, r.backup);
    assert.deepEqual(changed(before, after), [backup, `Sample/Timelines/${OTHER_ID}/draft_info.json`, `Sample/Timelines/${OTHER_ID}/template-2.tmp`].sort());
    assert.ok(isEdited(readJson(w, tlFile(OTHER_ID))));
    assert.deepEqual(readJson(w, `Timelines/${OTHER_ID}/template-2.tmp`), readJson(w, tlFile(OTHER_ID)));
    assert.equal(path.dirname(r.backup), w.dir(), 'the backup sits next to the project file');
    assert.ok(path.basename(r.backup).includes(OTHER_ID), 'and is named after the timeline');
    assert.equal(after[backup], before[`Sample/${tlFile(OTHER_ID)}`]);
    for (const f of ['draft_info.json', 'template-2.tmp', tlFile(MAIN_ID), `Timelines/${MAIN_ID}/template-2.tmp`, tlFile(THIRD_ID), 'draft_meta_info.json', 'Timelines/project.json']) assert.equal(after[`Sample/${f}`], before[`Sample/${f}`], f);
  });

  test('a longer second timeline leaves the meta length (the main timeline length) alone', async t => {
    const w = await three(t);
    await w.call('add_video', { draft, timeline: OTHER_ID, file: media.video, atSec: 3 });
    await w.call('save', { draft, timeline: OTHER_ID });
    assert.equal(readJson(w, tlFile(OTHER_ID)).duration, 7 * US);
    assert.equal(w.meta().tm_duration, 3 * US);
    assert.equal(readJson(w, 'draft_info.json').duration, 3 * US);
  });

  test('every edit tool works on the chosen timeline and none of them touch the main one', async t => {
    const w = await three(t);
    const before = w.disk();
    const tl = { draft, timeline: THIRD_ID };
    await w.call('add_video', { ...tl, file: media.video, atSec: 3, trackIndex: 0 });
    await w.call('add_image', { ...tl, file: media.image, atSec: 7 });
    await w.call('add_audio', { ...tl, file: media.audio, atSec: 4 });
    await w.call('add_text', { ...tl, text: 'Third', atSec: 0 });
    await w.call('add_track', { ...tl, type: 'text' });
    await w.call('trim_segment', { ...tl, segmentId: 'SEG-VIDEO', durSec: 1 });
    await w.call('split_segment', { ...tl, segmentId: 'SEG-AUDIO', atSec: 1 });
    await w.call('set_props', { ...tl, segmentId: 'SEG-IMAGE', opacity: 0.5 });
    await w.call('raw_patch', { ...tl, patch: { fps: 24 } });
    await w.call('delete_segment', { ...tl, segmentId: 'SEG-TEXT' });
    assert.equal((await w.call('validate', tl)).ok, true);
    await w.call('save', tl);
    const c = readJson(w, tlFile(THIRD_ID));
    assert.equal(c.fps, 24);
    assert.equal(findSegment(c, 'SEG-TEXT'), undefined);
    assert.equal(findSegment(c, 'SEG-IMAGE').clip.alpha, 0.5);
    assert.equal(c.tracks.length, 4);
    assert.equal(segmentsOf(c).length, 8);
    assert.deepEqual(changed(before, w.disk()).filter(f => !f.endsWith('.mcpbak')), [`Sample/${tlFile(THIRD_ID)}`, `Sample/Timelines/${THIRD_ID}/template-2.tmp`]);
  });

  test('a template-2.tmp inside the timeline folder that holds something else is not overwritten', async t => {
    const w = await three(t);
    fs.writeFileSync(w.file(`Timelines/${OTHER_ID}/template-2.tmp`), '{"unrelated":true}');
    await move(w, { timeline: OTHER_ID });
    assert.equal((await w.call('save', { draft, timeline: OTHER_ID })).filesWritten, 1);
    assert.equal(fs.readFileSync(w.file(`Timelines/${OTHER_ID}/template-2.tmp`), 'utf8'), '{"unrelated":true}');
  });

  test('editing the main timeline by name still writes every synced copy and the meta, and no other timeline', async t => {
    const w = await three(t);
    const before = w.disk();
    await w.call('add_video', { draft, timeline: 'Timeline 01', file: media.video, atSec: 3 });
    const r = await w.call('save', { draft, timeline: 'Timeline 01' });
    assert.equal(r.filesWritten, 4);
    assert.equal(w.meta().tm_duration, 7 * US);
    assert.deepEqual(path.basename(r.backup).startsWith('draft_info.json.20'), true, 'the main backup keeps its usual name');
    assert.deepEqual(changed(before, w.disk()).filter(f => !f.endsWith('.mcpbak')), ['draft_info.json', 'template-2.tmp', tlFile(MAIN_ID), `Timelines/${MAIN_ID}/template-2.tmp`].map(f => `Sample/${f}`).concat('Sample/draft_meta_info.json').sort());
    assert.equal(readJson(w, tlFile(OTHER_ID)).duration, 3 * US);
  });

  test('saving refuses while CapCut is running, for any timeline', async t => {
    const w = await three(t);
    await move(w, { timeline: OTHER_ID });
    w.setCapCut('open');
    const disk = w.disk();
    await w.refuses('save', { draft, timeline: OTHER_ID, force: true }, /CapCut is running/);
    assert.deepEqual(w.disk(), disk);
    w.setCapCut('closed');
    await w.call('save', { draft, timeline: OTHER_ID });
  });

  test('a stale lock blocks saving another timeline unless forced', async t => {
    const w = await three(t, { locked: true });
    await move(w, { timeline: OTHER_ID });
    await w.refuses('save', { draft, timeline: OTHER_ID }, /\.locked/);
    await w.call('save', { draft, timeline: OTHER_ID, force: true });
  });
});

describe('sessions', () => {
  test('edits to two timelines of one project are kept apart, and saving one writes nothing of the other', async t => {
    const w = await three(t);
    await move(w);                                                              // main: text to 1 s
    await move(w, { timeline: OTHER_ID, atSec: 2 });                            // second: text to 2 s
    await w.call('delete_segment', { draft, timeline: THIRD_ID, segmentId: 'SEG-TEXT' });   // third: text deleted
    const before = w.disk();
    await w.call('save', { draft, timeline: 'Timeline 02' });                   // saved by name, edited by ID
    assert.equal(readJson(w, tlFile(OTHER_ID)).tracks[2].segments[0].target_timerange.start, 2 * US);
    assert.deepEqual(changed(before, w.disk()).filter(f => !f.endsWith('.mcpbak')), [`Sample/${tlFile(OTHER_ID)}`, `Sample/Timelines/${OTHER_ID}/template-2.tmp`]);
    // the other two sessions still hold their unsaved edits
    await w.call('save', { draft });
    assert.ok(isEdited(readJson(w, 'draft_info.json')));
    assert.ok(isEdited(readJson(w, tlFile(MAIN_ID))));
    assert.equal(readJson(w, tlFile(OTHER_ID)).tracks[2].segments[0].target_timerange.start, 2 * US, 'saving main did not undo the second');
    assert.equal(findSegment(readJson(w, tlFile(THIRD_ID)), 'SEG-TEXT') !== undefined, true, 'the third is still unsaved');
    await w.call('save', { draft, timeline: THIRD_ID });
    assert.equal(findSegment(readJson(w, tlFile(THIRD_ID)), 'SEG-TEXT'), undefined);
  });

  test('discarding one timeline drops only its edits', async t => {
    const w = await three(t);
    await move(w);
    await move(w, { timeline: OTHER_ID });
    assert.deepEqual(await w.call('discard', { draft, timeline: 'Timeline 02' }), { discarded: draft, timeline: 'Timeline 02' });
    await w.call('save', { draft, timeline: OTHER_ID });
    assert.equal(readJson(w, tlFile(OTHER_ID)).tracks[2].segments[0].target_timerange.start, 0.5 * US, 'the discarded edit never reached disk');
    await w.call('save', { draft });
    assert.ok(isEdited(readJson(w, 'draft_info.json')));
  });

  test('the name and the ID of a timeline are one session, and so is leaving the timeline out for the main one', async t => {
    const w = await three(t);
    await move(w, { timeline: 'Timeline 01' });
    await w.call('discard', { draft });          // default = main = the same session
    await w.call('save', { draft, timeline: MAIN_ID });
    assert.equal(isEdited(readJson(w, 'draft_info.json')), false);
  });

  test('saving the main timeline does not make an open session on another timeline stale', async t => {
    const w = await three(t);
    await move(w, { timeline: OTHER_ID });
    await move(w);
    await w.call('save', { draft });
    await w.call('save', { draft, timeline: OTHER_ID });
  });

  test('save refuses when a timeline changed on disk after it was opened, and the other timelines are not affected', async t => {
    const w = await three(t);
    await move(w, { timeline: OTHER_ID });
    await move(w);
    writeTimeline(w.dir(), 'mac', OTHER_ID, { ...sampleContent(media, OTHER_ID), fps: 60 });   // CapCut saved a newer second timeline
    const disk = w.disk();
    await w.refuses('save', { draft, timeline: OTHER_ID }, /changed on disk/);
    await w.refuses('save', { draft, timeline: OTHER_ID, force: true }, /changed on disk/);
    assert.deepEqual(w.disk(), disk);
    await w.call('save', { draft });                                           // the main timeline is unaffected
    await w.call('discard', { draft, timeline: OTHER_ID });
    await move(w, { timeline: OTHER_ID });
    await w.call('save', { draft, timeline: OTHER_ID });
    assert.equal(readJson(w, tlFile(OTHER_ID)).fps, 60);
  });

  test('a stale second timeline is not mistaken for a stale main one', async t => {
    const w = await three(t);
    await move(w);
    writeTimeline(w.dir(), 'mac', OTHER_ID, { ...sampleContent(media, OTHER_ID), fps: 60 });
    await w.call('save', { draft });
  });
});

describe('discarding and saving', () => {
  test('discard without a timeline never touches the disk: missing and odd-looking names are accepted', async t => {
    const w = await setup(t);
    for (const name of ['Nope', '../x']) assert.deepEqual(await w.call('discard', { draft: name }), { discarded: name });
  });

  test('a session for a project that was deleted afterwards can still be discarded, and does not linger', async t => {
    const w = await three(t);
    await move(w);
    fs.rmSync(w.dir(), { recursive: true });
    assert.deepEqual(await w.call('discard', { draft }), { discarded: draft });
    writeProject(w.dir(), sampleContent(media), { style: 'mac' });   // the project comes back, unedited
    await w.call('save', { draft });
    assert.equal(isEdited(readJson(w, 'draft_info.json')), false);
  });

  test('when a timeline name equals another timeline ID, the ID wins', async t => {
    const w = await three(t);
    writeIndex(w.dir(), MAIN_ID, [{ id: MAIN_ID, name: THIRD_ID }, { id: OTHER_ID, name: 'Timeline 02' }, { id: THIRD_ID, name: OTHER_ID }]);
    assert.equal((await w.call('read_timeline', { draft, timeline: THIRD_ID })).timeline.id, THIRD_ID);
    assert.equal((await w.call('read_timeline', { draft, timeline: OTHER_ID })).timeline.id, OTHER_ID);
  });

  test('after saving a non-default timeline the session is dropped: the next edit starts from what is on disk', async t => {
    const w = await three(t);
    await move(w, { timeline: OTHER_ID });
    await w.call('save', { draft, timeline: OTHER_ID });
    writeTimeline(w.dir(), 'mac', OTHER_ID, { ...sampleContent(media, OTHER_ID), fps: 60 });   // CapCut saved a newer version
    await w.call('validate', { draft, timeline: OTHER_ID });
    await w.call('add_track', { draft, timeline: OTHER_ID });
    await w.call('save', { draft, timeline: OTHER_ID });   // a lingering session would refuse as stale or write fps 30
    const c = readJson(w, tlFile(OTHER_ID));
    assert.equal(c.fps, 60);
    assert.equal(c.tracks.length, 4);
  });
});

describe('damaged projects', () => {
  const broken = {
    'missing project.json': w => fs.rmSync(w.file('Timelines/project.json')),
    'project.json that is not JSON': w => fs.writeFileSync(w.file('Timelines/project.json'), '{ nope'),
    'project.json with no timelines list': w => fs.writeFileSync(w.file('Timelines/project.json'), '{"main_timeline_id":"X"}'),
    'project.json with no main timeline': w => fs.writeFileSync(w.file('Timelines/project.json'), JSON.stringify({ timelines: [{ id: OTHER_ID, name: 'a' }] })),
    'project.json with an ID that points outside the project': w => fs.writeFileSync(w.file('Timelines/project.json'), JSON.stringify({ main_timeline_id: MAIN_ID, timelines: [{ id: MAIN_ID, name: 'a' }, { id: '../Sample', name: 'b' }] })),
  };
  for (const [label, damage] of Object.entries(broken)) test(`${label}: listing and choosing a timeline are refused clearly; the default still works`, async t => {
    const w = await three(t);
    damage(w);
    const disk = w.disk();
    await w.refuses('list_timelines', { draft }, /Timelines\/project\.json/);
    for (const tool of ['read_timeline', 'validate', 'save', 'discard']) await w.refuses(tool, { draft, timeline: 'Timeline 02' }, /Timelines\/project\.json/);
    await w.refuses('add_text', { draft, timeline: OTHER_ID, text: 'x', atSec: 0 }, /Timelines\/project\.json/);
    assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('read_timeline', { draft })).durationSec, 3);   // as before
    await move(w);
    assert.ok(isEdited(await w.save()));                                      // main still saves with all copies
  });

  test('a timeline listed in project.json whose folder is missing: shown as not present, refused clearly, and the others work', async t => {
    const w = await three(t);
    fs.rmSync(w.file(`Timelines/${OTHER_ID}`), { recursive: true });
    const list = (await w.call('list_timelines', { draft })).timelines;
    assert.deepEqual(list.map(x => [x.id, x.present, x.durationSec]), [[MAIN_ID, true, 3], [OTHER_ID, false, null], [THIRD_ID, true, 3]]);
    const disk = w.disk();
    for (const tool of ['read_timeline', 'validate', 'save', 'discard']) await w.refuses(tool, { draft, timeline: 'Timeline 02' }, /listed in Timelines\/project\.json but its files are missing/);
    await w.refuses('add_track', { draft, timeline: OTHER_ID }, /files are missing/);
    assert.deepEqual(w.disk(), disk);
    await move(w, { timeline: THIRD_ID });
    await w.call('save', { draft, timeline: THIRD_ID });
    await move(w);
    assert.ok(isEdited(await w.save()));
  });

  test('a missing main timeline folder still lets the project file be edited, as before', async t => {
    const w = await three(t);
    fs.rmSync(w.file(`Timelines/${MAIN_ID}`), { recursive: true });
    await move(w);
    assert.equal((await w.call('save', { draft })).filesWritten, 2);
  });
});

describe('templates and cloning', () => {
  test('a blank second timeline borrows clip templates from the other timelines of the same project', async t => {
    const w = await three(t);
    writeTimeline(w.dir(), 'mac', OTHER_ID, blankContent(OTHER_ID));
    const before = w.disk();
    await w.call('add_text', { draft, timeline: OTHER_ID, text: 'Borrowed', atSec: 0 });
    await w.call('add_video', { draft, timeline: OTHER_ID, file: media.video, atSec: 1, trackIndex: 0 });
    await w.call('save', { draft, timeline: OTHER_ID });
    const c = readJson(w, tlFile(OTHER_ID));
    assert.equal(segmentsOf(c).length, 2);
    assert.match(JSON.parse(c.materials.texts[0].content).text, /Borrowed/);
    assert.deepEqual(changed(before, w.disk()).filter(f => !f.endsWith('.mcpbak')), [`Sample/${tlFile(OTHER_ID)}`, `Sample/Timelines/${OTHER_ID}/template-2.tmp`]);
  });

  test('a blank main timeline can borrow from the second one', async t => {
    const w = await three(t);
    const blank = blankContent(MAIN_ID);
    writeProject(w.dir(), blank, { style: 'mac', copies: false });
    writeTimeline(w.dir(), 'mac', MAIN_ID, blank);
    fs.writeFileSync(w.file('template-2.tmp'), JSON.stringify(blank));
    await w.call('add_text', { draft, text: 'From a sibling', atSec: 0 });
    await w.call('save', { draft });
  });

  test('clone_draft copies every timeline and leaves no backups; empty:true empties every timeline', async t => {
    const w = await three(t);
    await w.call('clone_draft', { base: draft, newName: 'Copy' });
    for (const id of [MAIN_ID, OTHER_ID, THIRD_ID]) assert.equal(fs.readFileSync(w.file(tlFile(id), 'Copy'), 'utf8'), fs.readFileSync(w.file(tlFile(id)), 'utf8'));
    await w.call('clone_draft', { base: draft, newName: 'Fresh', empty: true });
    for (const id of [MAIN_ID, OTHER_ID, THIRD_ID]) {
      const c = JSON.parse(fs.readFileSync(w.file(tlFile(id), 'Fresh'), 'utf8'));
      assert.equal(segmentsOf(c).length, 0, id);
      assert.equal(c.duration, 0);
      assert.equal(c.tracks.length, 3);
      assert.equal(fs.readFileSync(w.file(`Timelines/${id}/template-2.tmp`, 'Fresh'), 'utf8'), fs.readFileSync(w.file(tlFile(id), 'Fresh'), 'utf8'));
    }
    assert.deepEqual((await w.call('list_timelines', { draft: 'Fresh' })).timelines.map(x => x.durationSec), [0, 0, 0]);
    assert.equal(fs.readdirSync(w.dir('Fresh'), { recursive: true }).some(f => f.endsWith('.mcpbak')), false);
    assert.ok(segmentsOf(readJson(w, tlFile(OTHER_ID))).length > 0, 'the original is untouched');
  });
});
