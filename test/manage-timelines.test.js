// Creating, duplicating, renaming and reordering timelines (CC-031), on Mac and Windows style projects.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup, media } from './helpers/harness.js';
import { MAIN_ID, OTHER_ID, THIRD_ID, US, addThirdTimeline, richContent, writeProject } from './helpers/fixtures.js';

const draft = 'Sample';
const UUID = /^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/;
const readJson = (w, rel) => JSON.parse(fs.readFileSync(w.file(rel), 'utf8'));
const layoutOf = ids => ({ dockItems: [{ dockIndex: 0, ratio: 1, timelineIds: ids, timelineNames: ids.map(i => ({ [MAIN_ID]: 'Timeline 01', [OTHER_ID]: 'Timeline 02', [THIRD_ID]: 'Timeline 03' })[i] || '?') }], layoutOrientation: 1 });
const putLayout = (w, ids = [MAIN_ID, OTHER_ID, THIRD_ID], name = 'timeline_layout.json') => fs.writeFileSync(w.file(name), JSON.stringify(layoutOf(ids)));
// a project with three timelines, a tab layout and per-timeline settings (like a real multi-timeline project)
async function project(t, style, env) {
  const w = await setup(t, { style, copies: true, env });
  addThirdTimeline(w.dir(), media, style);
  putLayout(w);
  fs.writeFileSync(w.file('draft_biz_config.json'), JSON.stringify({ timeline_settings: { [MAIN_ID]: { linkage_enabled: false }, [OTHER_ID]: { linkage_enabled: true }, [THIRD_ID]: { linkage_enabled: false } } }, null, 4));
  for (const id of [MAIN_ID, OTHER_ID, THIRD_ID]) { fs.writeFileSync(w.file(`Timelines/${id}/draft.extra`), 'extra-' + id); fs.mkdirSync(w.file(`Timelines/${id}/common_attachment`), { recursive: true }); fs.writeFileSync(w.file(`Timelines/${id}/common_attachment/a.json`), '{}'); }
  return w;
}
const files = w => Object.keys(w.disk()).filter(f => !f.endsWith('.mcpbak') && !f.endsWith('.mcptmp'));
// every file of the existing timelines (folders and project-level copies of the main timeline)
const originals = (w, ids = [MAIN_ID, OTHER_ID, THIRD_ID]) => Object.fromEntries(Object.entries(w.disk()).filter(([f]) => !f.endsWith('.mcpbak') && (ids.some(i => f.includes(`Timelines/${i}/`)) || /Sample\/(draft_info|draft_content|template-2|draft_meta_info)/.test(f))));
const tabs = r => r.tabs.map(x => x.name);
const layoutNames = w => readJson(w, 'timeline_layout.json').dockItems[0].timelineNames;
const layoutIds = w => readJson(w, 'timeline_layout.json').dockItems[0].timelineIds;

for (const style of ['mac', 'windows']) describe(`${style} project`, () => {
  test('create_timeline adds an empty tab with the main canvas and fps, in the list, the layout and the settings', async t => {
    const w = await project(t, style);
    const before = originals(w), main = w.content();
    const r = await w.call('create_timeline', { draft, name: '  Fresh cut  ' });
    assert.match(r.created.id, UUID);
    assert.equal(r.created.name, 'Fresh cut');
    assert.deepEqual(tabs(r), ['Timeline 01', 'Timeline 02', 'Timeline 03', 'Fresh cut']);
    const idx = readJson(w, 'Timelines/project.json');
    assert.equal(idx.main_timeline_id, MAIN_ID);
    assert.deepEqual(idx.timelines.map(x => x.name), ['Timeline 01', 'Timeline 02', 'Timeline 03', 'Fresh cut']);
    assert.equal(idx.timelines[3].is_marked_delete, false);
    assert.deepEqual(layoutIds(w), [MAIN_ID, OTHER_ID, THIRD_ID, r.created.id]);
    assert.equal(layoutNames(w)[3], 'Fresh cut');
    assert.equal(readJson(w, 'draft_biz_config.json').timeline_settings[r.created.id].linkage_enabled, false);
    const file = style === 'mac' ? 'draft_info.json' : 'draft_content.json';
    const nc = readJson(w, `Timelines/${r.created.id}/${file}`);
    assert.equal(nc.id, r.created.id); assert.equal(nc.duration, 0); assert.equal(nc.fps, main.fps);
    assert.deepEqual(nc.canvas_config, main.canvas_config);
    assert.equal(nc.tracks.length, 1); assert.equal(nc.tracks[0].type, 'video'); assert.deepEqual(nc.tracks[0].segments, []);
    assert.deepEqual(nc.materials.videos, []);
    assert.equal(fs.readFileSync(w.file(`Timelines/${r.created.id}/template-2.tmp`), 'utf8'), fs.readFileSync(w.file(`Timelines/${r.created.id}/${file}`), 'utf8'));
    // the new timeline can be listed and read
    assert.deepEqual((await w.call('list_timelines', { draft })).timelines.map(x => x.name), ['Timeline 01', 'Timeline 02', 'Timeline 03', 'Fresh cut']);
    assert.equal((await w.call('read_timeline', { draft, timeline: 'Fresh cut' })).timeline.main, false);
    assert.deepEqual(originals(w), before, 'existing timelines must be byte-identical');
  });

  test('create_timeline copies canvas and fps from copyFrom, and not its clips', async t => {
    const w = await project(t, style);
    const other = { ...richContent(media, OTHER_ID), fps: 60, canvas_config: { ratio: '16:9', width: 1920, height: 1080 } };
    fs.writeFileSync(w.file(`Timelines/${OTHER_ID}/${style === 'mac' ? 'draft_info.json' : 'draft_content.json'}`), JSON.stringify(other));
    const r = await w.call('create_timeline', { draft, name: 'Wide', copyFrom: 'Timeline 02' });
    const nc = readJson(w, `Timelines/${r.created.id}/${style === 'mac' ? 'draft_info.json' : 'draft_content.json'}`);
    assert.equal(nc.fps, 60); assert.deepEqual(nc.canvas_config, other.canvas_config);
    assert.deepEqual(nc.tracks.flatMap(x => x.segments), []);
    assert.equal(readJson(w, 'draft_biz_config.json').timeline_settings[r.created.id].linkage_enabled, true);
  });

  test('duplicate_timeline copies a timeline with fresh ids for everything and leaves the original alone', async t => {
    const w = await project(t, style);
    const file = style === 'mac' ? 'draft_info.json' : 'draft_content.json';
    const rich = richContent(media, OTHER_ID);
    rich.tracks[0].segments[0].keyframe_ref = 'TRACK-VIDEO';
    fs.writeFileSync(w.file(`Timelines/${OTHER_ID}/${file}`), JSON.stringify(rich));
    fs.writeFileSync(w.file(`Timelines/${OTHER_ID}/template-2.tmp`), JSON.stringify(rich));
    const before = originals(w);
    const r = await w.call('duplicate_timeline', { draft, timeline: 'Timeline 02' });
    assert.equal(r.created.name, 'Timeline 02(1)'); assert.match(r.created.id, UUID);
    const dup = readJson(w, `Timelines/${r.created.id}/${file}`);
    assert.equal(dup.id, r.created.id);
    const ids = c => [c.id, ...c.tracks.flatMap(x => [x.id, ...x.segments.map(s => s.id)]), ...Object.values(c.materials).flat().map(m => m.id)];
    const orig = ids(rich), copy = ids(dup);
    assert.equal(orig.length, copy.length);
    assert.deepEqual(copy.filter(i => orig.includes(i)), [], 'no id may be shared with the original');
    // references follow: every segment material and extra still resolves inside the copy (except the one dangling reference the fixture has)
    const known = new Set(copy);
    for (const s of dup.tracks.flatMap(x => x.segments)) for (const ref of [s.material_id, ...s.extra_material_refs]) if (ref !== 'GONE-1') assert.ok(known.has(ref), `${ref} dangles`);
    assert.equal(dup.tracks[0].segments[0].keyframe_ref, dup.tracks[0].id);
    // everything else is the same
    const strip = c => JSON.parse(JSON.stringify(c, (k, v) => (k === 'id' || k === 'material_id' || k === 'extra_material_refs' || k === 'keyframe_ref' ? undefined : v)));
    assert.deepEqual(strip(dup), strip(rich));
    assert.equal(fs.readFileSync(w.file(`Timelines/${r.created.id}/template-2.tmp`), 'utf8'), fs.readFileSync(w.file(`Timelines/${r.created.id}/${file}`), 'utf8'));
    assert.equal(fs.readFileSync(w.file(`Timelines/${r.created.id}/draft.extra`), 'utf8'), 'extra-' + OTHER_ID);
    assert.equal(fs.readFileSync(w.file(`Timelines/${r.created.id}/common_attachment/a.json`), 'utf8'), '{}');
    assert.equal(readJson(w, 'draft_biz_config.json').timeline_settings[r.created.id].linkage_enabled, true);
    assert.deepEqual(layoutIds(w).slice(-1), [r.created.id]);
    assert.deepEqual(originals(w), before);
  });

  test('duplicating the main timeline gives a non-main copy and leaves the project files alone', async t => {
    const w = await project(t, style);
    const before = originals(w);
    const r = await w.call('duplicate_timeline', { draft, timeline: MAIN_ID, name: 'Main copy' });
    assert.equal(r.created.main, false);
    assert.equal(readJson(w, 'Timelines/project.json').main_timeline_id, MAIN_ID);
    assert.deepEqual(originals(w), before);
    assert.equal((await w.call('list_timelines', { draft })).timelines.find(x => x.name === 'Main copy').main, false);
    // the copy can be edited and saved on its own, the main timeline stays
    const mainBefore = w.disk()[path.join('Sample', style === 'mac' ? 'draft_info.json' : 'draft_content.json')];
    await w.call('move_segment', { draft, timeline: 'Main copy', segmentId: findSeg(w, r.created.id), atSec: 1 });
    await w.call('save', { draft, timeline: 'Main copy' });
    assert.equal(w.disk()[path.join('Sample', style === 'mac' ? 'draft_info.json' : 'draft_content.json')], mainBefore);
  });

  test('rename_timeline changes the name in the list and the layout only', async t => {
    const w = await project(t, style);
    const before = originals(w);
    const r = await w.call('rename_timeline', { draft, timeline: OTHER_ID, name: ' Second ' });
    assert.deepEqual(tabs(r), ['Timeline 01', 'Second', 'Timeline 03']);
    assert.deepEqual(readJson(w, 'Timelines/project.json').timelines.map(x => x.name), ['Timeline 01', 'Second', 'Timeline 03']);
    assert.deepEqual(layoutNames(w), ['Timeline 01', 'Second', 'Timeline 03']);
    assert.deepEqual(originals(w), before);
    const same = await w.call('rename_timeline', { draft, timeline: 'Second', name: 'Second' });
    assert.equal(same.changed, false);
  });

  test('rename_timeline refuses bad names and changes nothing', async t => {
    const w = await project(t, style);
    const before = w.disk();
    for (const [name, re] of [['', /empty/], ['   ', /empty/], ['a\nb', /control/], ['a\tb', /control/], ['x'.repeat(101), /at most 100/], ['timeline 03', /already exists/], ['Timeline 03 ', /already exists/]]) await w.refuses('rename_timeline', { draft, timeline: OTHER_ID, name }, re);
    await w.refuses('rename_timeline', { draft, timeline: 'Nope', name: 'x' }, /no timeline/);
    assert.deepEqual(w.disk(), before);
  });

  test('reorder_timelines changes the tab order and keeps the main timeline where it is', async t => {
    const w = await project(t, style);
    const before = originals(w), idxBefore = fs.readFileSync(w.file('Timelines/project.json'), 'utf8');
    const r = await w.call('reorder_timelines', { draft, order: ['Timeline 01', THIRD_ID, 'Timeline 02'] });
    assert.deepEqual(tabs(r), ['Timeline 01', 'Timeline 03', 'Timeline 02']);
    assert.deepEqual(layoutIds(w), [MAIN_ID, THIRD_ID, OTHER_ID]);
    assert.deepEqual(layoutNames(w), ['Timeline 01', 'Timeline 03', 'Timeline 02']);
    assert.equal(fs.readFileSync(w.file('Timelines/project.json'), 'utf8'), idxBefore, 'the project list keeps its own order');
    assert.deepEqual(originals(w), before);
    assert.equal((await w.call('reorder_timelines', { draft, order: ['Timeline 01', 'Timeline 03', 'Timeline 02'] })).changed, false);
  });

  test('reorder_timelines refuses a main that would move, a short list, duplicates and unknown names', async t => {
    const w = await project(t, style);
    const before = w.disk();
    await w.refuses('reorder_timelines', { draft, order: [OTHER_ID, MAIN_ID, THIRD_ID] }, /main timeline sits at position 1/);
    await w.refuses('reorder_timelines', { draft, order: [MAIN_ID, OTHER_ID] }, /missing/);
    await w.refuses('reorder_timelines', { draft, order: [MAIN_ID, OTHER_ID, OTHER_ID] }, /twice/);
    await w.refuses('reorder_timelines', { draft, order: [MAIN_ID, OTHER_ID, 'Nope'] }, /no timeline/);
    assert.deepEqual(w.disk(), before);
  });

  test('a main timeline in the middle of the tabs stays in the middle', async t => {
    const w = await project(t, style);
    putLayout(w, [OTHER_ID, MAIN_ID, THIRD_ID]);
    await w.refuses('reorder_timelines', { draft, order: [MAIN_ID, OTHER_ID, THIRD_ID] }, /position 2/);
    await w.call('reorder_timelines', { draft, order: [THIRD_ID, MAIN_ID, OTHER_ID] });
    assert.deepEqual(layoutIds(w), [THIRD_ID, MAIN_ID, OTHER_ID]);
  });

  test('without a layout file the project list is reordered instead, and no layout file is made', async t => {
    const w = await project(t, style);
    fs.rmSync(w.file('timeline_layout.json'));
    const r = await w.call('reorder_timelines', { draft, order: [MAIN_ID, THIRD_ID, OTHER_ID] });
    assert.match(r.wrote, /project\.json/);
    assert.deepEqual(readJson(w, 'Timelines/project.json').timelines.map(x => x.id), [MAIN_ID, THIRD_ID, OTHER_ID]);
    assert.equal(fs.existsSync(w.file('timeline_layout.json')), false);
    const c = await w.call('create_timeline', { draft, name: 'New' });
    assert.equal(fs.existsSync(w.file('timeline_layout.json')), false);
    assert.equal(readJson(w, 'Timelines/project.json').timelines.at(-1).id, c.created.id);
  });

  test('names stay unique: create and duplicate refuse a taken name, even in other case', async t => {
    const w = await project(t, style);
    const before = w.disk();
    await w.refuses('create_timeline', { draft, name: 'TIMELINE 02' }, /already exists/);
    await w.refuses('duplicate_timeline', { draft, timeline: OTHER_ID, name: 'Timeline 03' }, /already exists/);
    await w.refuses('create_timeline', { draft, name: ' ' }, /empty/);
    await w.refuses('duplicate_timeline', { draft, timeline: 'Nope' }, /no timeline/);
    assert.deepEqual(w.disk(), before);
    const a = await w.call('duplicate_timeline', { draft, timeline: OTHER_ID });
    const b = await w.call('duplicate_timeline', { draft, timeline: OTHER_ID });
    assert.deepEqual([a.created.name, b.created.name], ['Timeline 02(1)', 'Timeline 02(2)']);
  });

  test('refused while CapCut runs; dryRun works then and writes nothing', async t => {
    const w = await project(t, style);
    w.setCapCut('open');
    const before = w.disk();
    await w.refuses('create_timeline', { draft, name: 'X' }, /CapCut is running/);
    await w.refuses('duplicate_timeline', { draft, timeline: OTHER_ID }, /CapCut is running/);
    await w.refuses('rename_timeline', { draft, timeline: OTHER_ID, name: 'X' }, /CapCut is running/);
    await w.refuses('reorder_timelines', { draft, order: [MAIN_ID, THIRD_ID, OTHER_ID] }, /CapCut is running/);
    assert.equal((await w.call('create_timeline', { draft, name: 'X', dryRun: true })).changed, false);
    assert.equal((await w.call('duplicate_timeline', { draft, timeline: OTHER_ID, dryRun: true })).wouldCreate.name, 'Timeline 02(1)');
    assert.equal((await w.call('rename_timeline', { draft, timeline: OTHER_ID, name: 'X', dryRun: true })).changed, false);
    assert.equal((await w.call('reorder_timelines', { draft, order: [MAIN_ID, THIRD_ID, OTHER_ID], dryRun: true })).changed, false);
    assert.deepEqual(w.disk(), before);
  });

  test('a stale .locked file is refused unless force is given', async t => {
    const w = await project(t, style);
    fs.writeFileSync(w.file('.locked'), '');
    await w.refuses('rename_timeline', { draft, timeline: OTHER_ID, name: 'X' }, /\.locked/);
    assert.equal((await w.call('rename_timeline', { draft, timeline: OTHER_ID, name: 'X', force: true })).changed, true);
  });

  test('undo steps the latest change back, files and folder', async t => {
    const w = await project(t, style);
    const start = files(w).map(f => [f, w.disk()[f]]);
    const snap = () => Object.fromEntries(files(w).map(f => [f, w.disk()[f]]));
    const s0 = snap();
    const c = await w.call('create_timeline', { draft, name: 'Temp' });
    assert.ok(fs.existsSync(w.file(`Timelines/${c.created.id}`)));
    assert.equal((await w.call('undo', { draft })).undone, true);
    assert.deepEqual(snap(), s0);
    await w.call('duplicate_timeline', { draft, timeline: OTHER_ID });
    await w.call('undo', { draft });
    assert.deepEqual(snap(), s0);
    await w.call('rename_timeline', { draft, timeline: OTHER_ID, name: 'Renamed' });
    await w.call('undo', { draft });
    assert.deepEqual(snap(), s0);
    await w.call('reorder_timelines', { draft, order: [MAIN_ID, THIRD_ID, OTHER_ID] });
    await w.call('undo', { draft });
    assert.deepEqual(snap(), s0);
    assert.equal((await w.call('undo', { draft })).undone, false);
    assert.equal(start.length, Object.keys(s0).length);
  });

  test('undo refuses when a file changed since, and while CapCut runs', async t => {
    const w = await project(t, style);
    await w.call('rename_timeline', { draft, timeline: OTHER_ID, name: 'Renamed' });
    w.setCapCut('open');
    await w.refuses('undo', { draft }, /CapCut is running/);
    w.setCapCut('closed');
    fs.appendFileSync(w.file('timeline_layout.json'), ' ');
    await w.refuses('undo', { draft }, /changed since/);
  });

  test('a duplicate with unsaved session edits is refused', async t => {
    const w = await project(t, style);
    await w.call('move_segment', { draft, timeline: OTHER_ID, segmentId: 'SEG-TEXT', atSec: 1 });
    await w.refuses('duplicate_timeline', { draft, timeline: OTHER_ID }, /unsaved edits/);
    await w.call('discard', { draft, timeline: OTHER_ID });
    assert.equal((await w.call('duplicate_timeline', { draft, timeline: OTHER_ID })).changed, true);
  });
});

function findSeg(w, id) { const c = JSON.parse(fs.readFileSync(w.file(`Timelines/${id}/${fs.existsSync(w.file(`Timelines/${id}/draft_info.json`)) ? 'draft_info.json' : 'draft_content.json'}`), 'utf8')); return c.tracks[2].segments[0].id; }

describe('projects that cannot be managed', () => {
  test('a project without a Timelines folder is refused with a clear reason', async t => {
    const w = await setup(t, { style: 'windows' });
    await w.refuses('create_timeline', { draft, name: 'X' }, /no Timelines folder/);
    await w.refuses('rename_timeline', { draft, timeline: 'a', name: 'X' }, /no Timelines folder/);
  });
  test('a damaged layout file is refused and nothing changes', async t => {
    const w = await project(t, 'mac');
    fs.writeFileSync(w.file('timeline_layout.json'), '{nope');
    const before = w.disk();
    await w.refuses('rename_timeline', { draft, timeline: OTHER_ID, name: 'X' }, /timeline_layout\.json/);
    fs.writeFileSync(w.file('timeline_layout.json'), JSON.stringify({ dockItems: [{ timelineIds: ['a'], timelineNames: [] }] }));
    await w.refuses('create_timeline', { draft, name: 'X' }, /unexpected layout/);
    assert.equal(Object.keys(w.disk()).length, Object.keys(before).length);
  });
  test('reorder refuses a layout that disagrees with the list', async t => {
    const w = await project(t, 'mac');
    putLayout(w, [MAIN_ID, OTHER_ID]);
    await w.refuses('reorder_timelines', { draft, order: [MAIN_ID, THIRD_ID, OTHER_ID] }, /does not list the same timelines/);
  });
  test('a timeline marked as deleted is not counted and keeps its slot', async t => {
    const w = await project(t, 'mac');
    const idx = readJson(w, 'Timelines/project.json'); idx.timelines[1].is_marked_delete = true;
    fs.writeFileSync(w.file('Timelines/project.json'), JSON.stringify(idx));
    putLayout(w, [MAIN_ID, THIRD_ID]);
    await w.call('create_timeline', { draft, name: 'Timeline 02' });   // the name of a deleted timeline is free
    assert.equal(readJson(w, 'Timelines/project.json').timelines[1].is_marked_delete, true);
  });
});

// ---- review round: copies that share nothing, compound clips, file formats, rollback ----
const ALLIDS = c => { const out = new Set(); JSON.stringify(c, (k, v) => { if (k === 'id' && typeof v === 'string') out.add(v); return v; }); return out; };
const IN1 = 'AAAAAAAA-1111-4111-8111-AAAAAAAAAAAA', INSEG = 'BBBBBBBB-2222-4222-8222-BBBBBBBBBBBB', INTRK = 'CCCCCCCC-3333-4333-8333-CCCCCCCCCCCC', KFID = 'DDDDDDDD-4444-4444-8444-DDDDDDDDDDDD';
const PREFIX = '##_draftpath_placeholder_TEST_##';

describe('duplicates share nothing', () => {
  test('attachment files get the new ids, byte layout kept, and the original files stay', async t => {
    const w = await project(t, 'mac');
    const rich = richContent(media, OTHER_ID);
    const segIds = rich.tracks.flatMap(x => x.segments.map(sg => sg.id));
    const mapping = JSON.stringify({ id_mapping: { mapping: [{ short_id: '1060', uuid: rich.id }, ...segIds.map((id, i) => ({ short_id: String(1100 + i), uuid: id }))] } }) + '\n';
    const editing = JSON.stringify({ editing_draft: { cover: { draft_id: rich.id, select_segment_id: segIds[0], other: 'keep' } } }, null, 2);
    fs.writeFileSync(w.file(`Timelines/${OTHER_ID}/draft_info.json`), JSON.stringify(rich));
    fs.writeFileSync(w.file(`Timelines/${OTHER_ID}/common_attachment/attachment_id_mapping.json`), mapping);
    fs.writeFileSync(w.file(`Timelines/${OTHER_ID}/attachment_editing.json`), editing);
    const before = originals(w);
    const r = await w.call('duplicate_timeline', { draft, timeline: 'Timeline 02' });
    const dir = `Timelines/${r.created.id}`;
    const known = ALLIDS(readJson(w, `${dir}/draft_info.json`));
    const m = readJson(w, `${dir}/common_attachment/attachment_id_mapping.json`);
    assert.equal(m.id_mapping.mapping.length, segIds.length + 1);
    for (const e of m.id_mapping.mapping) assert.ok(known.has(e.uuid), `${e.uuid} is not in the new draft`);
    assert.deepEqual(m.id_mapping.mapping.map(e => e.short_id), ['1060', ...segIds.map((_, i) => String(1100 + i))], 'short ids are left alone');
    assert.ok(fs.readFileSync(w.file(`${dir}/common_attachment/attachment_id_mapping.json`), 'utf8').endsWith('}\n'));
    const e = readJson(w, `${dir}/attachment_editing.json`);
    assert.equal(e.editing_draft.cover.draft_id, r.created.id);
    assert.ok(known.has(e.editing_draft.cover.select_segment_id));
    assert.equal(e.editing_draft.cover.other, 'keep');
    assert.ok(fs.readFileSync(w.file(`${dir}/attachment_editing.json`), 'utf8').startsWith('{\n  "editing_draft"'), 'indent kept');
    const text = fs.readFileSync(w.file(`${dir}/common_attachment/attachment_id_mapping.json`), 'utf8') + fs.readFileSync(w.file(`${dir}/attachment_editing.json`), 'utf8');
    for (const id of [rich.id, ...segIds]) assert.ok(!text.includes(id), `${id} of the original is still in the copy`);
    assert.deepEqual(originals(w), before);
  });

  test('nested draft ids, keyframe ids and object keys are all swapped', async t => {
    const w = await project(t, 'mac');
    const rich = richContent(media, OTHER_ID);
    const seg = rich.tracks[0].segments[0];
    rich.materials.drafts = [{ id: IN1, type: 'combination', draft: { id: IN1, tracks: [{ id: INTRK, type: 'video', segments: [{ id: INSEG, material_id: 'GONE-1', extra_material_refs: [] }] }], materials: { videos: [] } } }];
    rich.keyframes = { ...(rich.keyframes || {}), videos: [{ id: KFID, type: 'keyframe', keyframe_list: [] }] };
    seg.keyframe_ref = KFID;
    rich.extra_info = { ...(rich.extra_info || {}), by_segment: { [seg.id]: 1, [INSEG]: 2 } };
    fs.writeFileSync(w.file(`Timelines/${OTHER_ID}/draft_info.json`), JSON.stringify(rich));
    const r = await w.call('duplicate_timeline', { draft, timeline: 'Timeline 02' });
    const dup = readJson(w, `Timelines/${r.created.id}/draft_info.json`);
    const inner = dup.materials.drafts[0];
    assert.notEqual(inner.id, IN1); assert.equal(inner.draft.id, inner.id, 'record and inner draft keep pointing at each other');
    assert.notEqual(inner.draft.tracks[0].id, INTRK); assert.notEqual(inner.draft.tracks[0].segments[0].id, INSEG);
    assert.notEqual(dup.keyframes.videos[0].id, KFID);
    assert.equal(dup.tracks[0].segments[0].keyframe_ref, dup.keyframes.videos[0].id);
    const keys = Object.keys(dup.extra_info.by_segment);
    assert.deepEqual(keys, [dup.tracks[0].segments[0].id, inner.draft.tracks[0].segments[0].id], 'object keys follow the new ids');
    assert.ok(!JSON.stringify(dup).includes(IN1) && !JSON.stringify(dup).includes(KFID));
  });

  test('a compound clip: paths name the new inner draft, its cached folder is copied, mcp_restore follows, undo removes the copy', async t => {
    const w = await project(t, 'mac');
    const rich = richContent(media, OTHER_ID);
    const folder = `${PREFIX}/subdraft/${IN1}`;
    rich.materials.drafts = [{ id: 'COMBO-REC', type: 'combination', draft: { id: IN1, tracks: [{ id: INTRK, type: 'video', segments: [{ id: INSEG }] }] },
      draft_file_path: `${folder}/draft_content.json`, draft_cover_path: `${folder}/draft_cover.jpg`, draft_config_path: `${folder}/sub_draft_config.json`,
      mcp_restore: { newTrack: INTRK, renderIndex: { [INSEG]: 7 } } }];
    fs.writeFileSync(w.file(`Timelines/${OTHER_ID}/draft_info.json`), JSON.stringify(rich));
    fs.mkdirSync(w.file(`subdraft/${IN1}`), { recursive: true });
    fs.writeFileSync(w.file(`subdraft/${IN1}/draft_content.json`), '{"cached":true}');
    const before = originals(w);
    const r = await w.call('duplicate_timeline', { draft, timeline: 'Timeline 02' });
    const rec = readJson(w, `Timelines/${r.created.id}/draft_info.json`).materials.drafts[0];
    const nid = rec.draft.id;
    assert.notEqual(nid, IN1);
    for (const k of ['draft_file_path', 'draft_cover_path', 'draft_config_path']) { assert.ok(rec[k].startsWith(`${PREFIX}/subdraft/${nid}/`), rec[k]); assert.ok(!rec[k].includes(IN1)); }
    assert.equal(fs.readFileSync(w.file(`subdraft/${nid}/draft_content.json`), 'utf8'), '{"cached":true}');
    assert.ok(fs.existsSync(w.file(`subdraft/${IN1}/draft_content.json`)), 'the original cache stays');
    assert.equal(rec.mcp_restore.newTrack, rec.draft.tracks[0].id);
    assert.deepEqual(Object.keys(rec.mcp_restore.renderIndex), [rec.draft.tracks[0].segments[0].id]);
    assert.equal(rec.mcp_restore.renderIndex[rec.draft.tracks[0].segments[0].id], 7);
    assert.deepEqual(originals(w), before);
    assert.equal((await w.call('undo', { draft })).undone, true);
    assert.ok(!fs.existsSync(w.file(`subdraft/${nid}`)), 'undo removes the copied cache');
    assert.ok(fs.existsSync(w.file(`subdraft/${IN1}/draft_content.json`)));
  });
});

describe('writing', () => {
  test('files keep their layout: indent and trailing newline, compact stays compact; .mcpbak copies hold the earlier text', async t => {
    const w = await project(t, 'mac');
    const biz = fs.readFileSync(w.file('draft_biz_config.json'), 'utf8') + '\n';
    fs.writeFileSync(w.file('draft_biz_config.json'), biz);
    const lay = fs.readFileSync(w.file('timeline_layout.json'), 'utf8'), idx = fs.readFileSync(w.file('Timelines/project.json'), 'utf8');
    const r = await w.call('create_timeline', { draft, name: 'Fmt' });
    const nb = fs.readFileSync(w.file('draft_biz_config.json'), 'utf8');
    assert.ok(nb.startsWith('{\n    "timeline_settings"') && nb.endsWith('}\n') && !nb.endsWith('\n\n'), 'four-space indent and the final newline are kept');
    assert.ok(!fs.readFileSync(w.file('timeline_layout.json'), 'utf8').includes('\n'));
    assert.ok(!fs.readFileSync(w.file('Timelines/project.json'), 'utf8').includes('\n'));
    const bak = f => Object.entries(w.disk()).filter(([k]) => k.startsWith(f) && k.endsWith('.mcpbak')).map(([, v]) => String(v));
    assert.deepEqual(bak('Sample/draft_biz_config.json'), [biz]);
    assert.deepEqual(bak('Sample/timeline_layout.json'), [lay]);
    assert.deepEqual(bak('Sample/Timelines/project.json'), [idx]);
    assert.equal(r.backups.length, 3);
  });

  test('a rename in a different case of its own name is allowed; another timeline\'s name is not', async t => {
    const w = await project(t, 'mac');
    const r = await w.call('rename_timeline', { draft, timeline: 'Timeline 02', name: 'TIMELINE 02' });
    assert.equal(readJson(w, 'Timelines/project.json').timelines[1].name, 'TIMELINE 02');
    assert.ok(r);
    await w.refuses('rename_timeline', { draft, timeline: OTHER_ID, name: 'timeline 03' }, /already exists/);
  });

  test('a write that fails half way puts every file back and leaves no new folder', async t => {
    const w = await project(t, 'mac');
    const before = files(w), snap = Object.fromEntries(before.map(f => [f, w.disk()[f]]));
    fs.mkdirSync(w.file('draft_biz_config.json.mcptmp'));   // the last file cannot be written
    await w.refuses('create_timeline', { draft, name: 'Doomed' }, /./);
    fs.rmdirSync(w.file('draft_biz_config.json.mcptmp'));
    const after = files(w);
    assert.deepEqual(after.sort(), before.sort());
    for (const f of after) assert.deepEqual(w.disk()[f], snap[f], f);
    assert.ok(!Object.keys(w.disk()).some(f => f.includes('Doomed')));
    assert.equal(readJson(w, 'Timelines/project.json').timelines.length, 3);
    assert.equal(layoutIds(w).length, 3);
  });
});

describe('failures leave nothing behind', () => {
  const strays = w => Object.keys(w.disk()).concat(fs.readdirSync(w.file('Timelines'), { recursive: true })).filter(f => f.includes('.mcptmp') && !f.endsWith('.mcpbak'));
  test('an empty draft_biz_config.json is treated as {} and written back valid', async t => {
    const w = await project(t, 'mac');
    fs.writeFileSync(w.file('draft_biz_config.json'), '');
    const a = await w.call('create_timeline', { draft, name: 'E1' });
    assert.equal(readJson(w, 'draft_biz_config.json').timeline_settings[a.created.id].linkage_enabled, false);
    fs.writeFileSync(w.file('draft_biz_config.json'), '  \n');
    const b = await w.call('duplicate_timeline', { draft, timeline: 'Timeline 02' });
    assert.ok(readJson(w, 'draft_biz_config.json').timeline_settings[b.created.id]);
    assert.deepEqual(strays(w), []);
  });
  test('a broken draft_biz_config.json refuses a duplicate and leaves no staging folder or subdraft copy', async t => {
    const w = await project(t, 'mac');
    const rich = richContent(media, OTHER_ID);
    rich.materials.drafts = [{ id: 'REC', draft: { id: IN1, tracks: [] }, draft_file_path: `${PREFIX}/subdraft/${IN1}/draft_content.json` }];
    fs.writeFileSync(w.file(`Timelines/${OTHER_ID}/draft_info.json`), JSON.stringify(rich));
    fs.mkdirSync(w.file(`subdraft/${IN1}`), { recursive: true }); fs.writeFileSync(w.file(`subdraft/${IN1}/x.json`), '{}');
    fs.writeFileSync(w.file('draft_biz_config.json'), '{ not json');
    const before = Object.keys(w.disk()).sort();
    await w.refuses('duplicate_timeline', { draft, timeline: 'Timeline 02' }, /draft_biz_config/);
    assert.deepEqual(Object.keys(w.disk()).sort(), before);
    assert.deepEqual(strays(w), []);
    assert.deepEqual(fs.readdirSync(w.file('subdraft')), [IN1]);
  });
  test('the rollback of a failed write removes the copied subdraft too', async t => {
    const w = await project(t, 'mac');
    const rich = richContent(media, OTHER_ID);
    rich.materials.drafts = [{ id: 'REC', draft: { id: IN1, tracks: [] }, draft_file_path: `${PREFIX}/subdraft/${IN1}/draft_content.json` }];
    fs.writeFileSync(w.file(`Timelines/${OTHER_ID}/draft_info.json`), JSON.stringify(rich));
    fs.mkdirSync(w.file(`subdraft/${IN1}`), { recursive: true }); fs.writeFileSync(w.file(`subdraft/${IN1}/x.json`), '{}');
    fs.mkdirSync(w.file('draft_biz_config.json.mcptmp'));
    await w.refuses('duplicate_timeline', { draft, timeline: 'Timeline 02' }, /./);
    fs.rmdirSync(w.file('draft_biz_config.json.mcptmp'));
    assert.deepEqual(fs.readdirSync(w.file('subdraft')), [IN1], 'the copy made before the failure is gone');
    assert.deepEqual(strays(w), []);
  });
  test('a subdraft folder that already has the new id is never merged into or removed', async t => {
    const fixed = Array.from({ length: 300 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const w = await project(t, 'mac', { TEST_FIXED_UUIDS: fixed.join(',') });
    const rich = richContent(media, OTHER_ID);
    rich.materials.drafts = [{ id: 'REC', draft: { id: IN1, tracks: [] }, draft_file_path: `${PREFIX}/subdraft/${IN1}/draft_content.json` }];
    fs.writeFileSync(w.file(`Timelines/${OTHER_ID}/draft_info.json`), JSON.stringify(rich));
    fs.mkdirSync(w.file(`subdraft/${IN1}`), { recursive: true }); fs.writeFileSync(w.file(`subdraft/${IN1}/x.json`), '{}');
    for (const u of fixed) { fs.mkdirSync(w.file(`subdraft/${u.toUpperCase()}`), { recursive: true }); fs.writeFileSync(w.file(`subdraft/${u.toUpperCase()}/keep.txt`), 'mine'); }
    const before = w.disk();
    await w.refuses('duplicate_timeline', { draft, timeline: 'Timeline 02' }, /subdraft\/.* already exists/);
    assert.deepEqual(w.disk(), before);
    assert.deepEqual(strays(w), []);
  });
});
