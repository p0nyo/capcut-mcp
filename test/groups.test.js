// capcut_group_segments / capcut_ungroup_segments (CC-024). Synthetic project; the record shape comes from the real-project survey in core.js.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup, findSegment, segmentsOf, media } from './helpers/harness.js';
import { US, richContent } from './helpers/fixtures.js';

const draft = 'Sample';
const seg = (id, material_id, start, over) => ({ id, material_id, extra_material_refs: [], speed: 1, volume: 1, visible: true, clip: null, common_keyframes: [], track_attribute: 0, target_timerange: { start: start * US, duration: US }, render_index: 14000, ...over });
const trk = (id, segments) => ({ id, type: 'text', attribute: 0, flag: 0, is_default_name: true, name: '', segments });
function content(nullGroups = true) {
  const c = richContent(media);
  c.materials.texts.push(...['A', 'B', 'C', 'D'].map(x => ({ id: 'MAT-' + x, type: 'text', content: '{}' })));
  c.tracks.push(trk('T-A', [seg('G-A', 'MAT-A', 0), seg('G-A2', 'MAT-A', 3)]), trk('T-B', [seg('G-B', 'MAT-B', 0)]), trk('T-C', [seg('G-C', 'MAT-C', 0)]), trk('T-D', [seg('G-D', 'MAT-D', 0)]));
  if (nullGroups) c.group_container = null;
  return c;
}
const strip = c => { const o = JSON.parse(JSON.stringify(c)); return o; };
const snap = async w => JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' }));

for (const style of ['mac', 'windows']) describe(`groups: ${style} project`, () => {
  const make = async t => { const w = await setup(t, { style }); w.add(draft, content()); return w; };

  test('group writes the record and group_id, shows in read_timeline, saves synced, and one undo restores exactly', async t => {
    const w = await make(t), s0 = await snap(w);
    const r = await w.call('group_segments', { draft, segmentIds: ['G-A', 'G-C', 'G-B'] });
    assert.deepEqual(r.members.map(m => m.segmentId), ['G-C', 'G-B', 'G-A'], 'upper track first');
    const tl = await w.call('read_timeline', { draft });
    assert.deepEqual(tl.groups, [{ id: r.groupId, members: ['G-C', 'G-B', 'G-A'] }]);
    const clips = tl.tracks.flatMap(t => t.segments);
    assert.deepEqual(clips.filter(s => s.groupId).map(s => s.id).sort(), ['G-A', 'G-B', 'G-C']);
    assert.ok((await w.call('validate', { draft })).warnings.every(x => !/group/.test(x)));
    const s1 = await snap(w);
    assert.equal((await w.call('undo', { draft })).undone, true);
    assert.equal(await snap(w), s0);
    const r2 = await w.call('group_segments', { draft, segmentIds: ['G-A', 'G-C', 'G-B'] });
    const saved = await w.save();
    const g = saved.group_container.groups[0];
    assert.equal(g.id, r2.groupId); assert.equal(g.material_draft.type, 'composition'); assert.equal(g.is_expand, true);
    assert.ok(new Set([g.id, g.material_draft.id, g.material_draft.draft.id]).size === 3);
    assert.equal(findSegment(saved, 'G-B').group_id, g.id);
    assert.ok(!findSegment(saved, 'G-D').group_id);
  });

  test('group refusals change nothing', async t => {
    const w = await make(t), s0 = await snap(w);
    await w.refuses('group_segments', { draft, segmentIds: ['G-A'] }, /Too small|at least 2/);
    await w.refuses('group_segments', { draft, segmentIds: ['G-A', 'G-A'] }, /twice/);
    await w.refuses('group_segments', { draft, segmentIds: ['G-A', 'G-A2'] }, /same track/);
    await w.refuses('group_segments', { draft, segmentIds: ['G-A', 'NOPE'] }, /not found/);
    await w.call('group_segments', { draft, segmentIds: ['G-A', 'G-B'] });
    const s1 = await snap(w);
    await w.refuses('group_segments', { draft, segmentIds: ['G-B', 'G-C'] }, /already in group/);
    await w.refuses('ungroup_segments', { draft, segmentIds: ['G-C'] }, /not in a group/);
    await w.refuses('ungroup_segments', { draft, segmentIds: ['G-A'], groupId: 'x' }, /either/);
    await w.refuses('ungroup_segments', { draft, groupId: 'NOPE' }, /no group/);
    assert.equal(await snap(w), s1);
    assert.notEqual(s0, s1);
  });

  test('compound clips are refused', async t => {
    const w = await setup(t, { style }), c = content();
    c.tracks[c.tracks.length - 1].segments[0].raw_segment_id = 'RAW';
    w.add(draft, c);
    await w.refuses('group_segments', { draft, segmentIds: ['G-A', 'G-D'] }, /compound/);
  });

  test('ungroup by groupId dissolves; by segmentIds keeps a group of 2+ and dissolves a singleton; undo exact', async t => {
    const w = await make(t), s0 = await snap(w);
    const g = await w.call('group_segments', { draft, segmentIds: ['G-A', 'G-B', 'G-C'] });
    const s1 = await snap(w);
    const r1 = await w.call('ungroup_segments', { draft, segmentIds: ['G-A'] });
    assert.deepEqual(r1.groupsKept.map(x => x.groupId), [g.groupId]);
    assert.equal(findSegment(JSON.parse(await snap(w)), 'G-A').groupId, undefined);
    const r2 = await w.call('ungroup_segments', { draft, segmentIds: ['G-B'] });
    assert.deepEqual(r2.groupsRemoved, [g.groupId]); assert.deepEqual(r2.alsoUngrouped, ['G-C']);
    const tl = await w.call('read_timeline', { draft });
    assert.equal(tl.groups, undefined);
    assert.ok(!tl.tracks.flatMap(t => t.segments).some(s => s.groupId));
    await w.call('undo', { draft }); await w.call('undo', { draft });
    assert.equal(await snap(w), s1);
    const r3 = await w.call('ungroup_segments', { draft, groupId: g.groupId });
    assert.deepEqual(r3.ungrouped.sort(), ['G-A', 'G-B', 'G-C']);
    const saved = await w.save();
    assert.deepEqual(saved.group_container, { groups: [] });
    assert.ok(segmentsOf(saved).every(s => !s.group_id));
    await w.call('undo', { draft }); await w.call('undo', { draft });
    assert.equal(await snap(w), s0);
  });

  test('delete, ripple delete and split keep groups consistent', async t => {
    const w = await make(t);
    const mk = async () => (await w.call('group_segments', { draft, segmentIds: ['G-A', 'G-B', 'G-C'] })).groupId;
    let gid = await mk();
    const d1 = await w.call('delete_segment', { draft, segmentId: 'G-C' });
    assert.equal(d1.groupDissolved, undefined);
    assert.deepEqual((await w.call('read_timeline', { draft })).groups[0].members, ['G-B', 'G-A']);
    const d2 = await w.call('delete_segment', { draft, segmentId: 'G-B' });
    assert.deepEqual(d2.groupDissolved, [gid]);
    let tl = await w.call('read_timeline', { draft });
    assert.equal(tl.groups, undefined); assert.ok(!tl.tracks.flatMap(t => t.segments).some(s => s.groupId));
    assert.ok((await w.call('validate', { draft })).warnings.every(x => !/group/.test(x)));
    await w.call('undo', { draft }); await w.call('undo', { draft });
    // ripple delete dissolves too
    await w.call('ripple_delete', { draft, segmentId: 'G-C' });
    await w.call('ripple_delete', { draft, segmentId: 'G-B' });
    tl = await w.call('read_timeline', { draft });
    assert.equal(tl.groups, undefined); assert.ok(!tl.tracks.flatMap(t => t.segments).some(s => s.groupId));
    await w.call('undo', { draft }); await w.call('undo', { draft });
    // split: right half is not grouped
    const s2 = await w.call('split_segment', { draft, segmentId: 'G-B', atSec: 0.5 });
    tl = await w.call('read_timeline', { draft });
    const by = Object.fromEntries(tl.tracks.flatMap(t => t.segments).map(s => [s.id, s]));
    assert.equal(by['G-B'].groupId, gid); assert.equal(by[s2.right].groupId, undefined);
    assert.deepEqual(tl.groups[0].members.sort(), ['G-A', 'G-B', 'G-C'].sort());
    assert.ok((await w.call('validate', { draft })).warnings.every(x => !/group/.test(x)));
  });

  test('clips added after grouping the template clip are never in a group (add_text, add_video, add_image, add_audio, import_captions)', async t => {
    const w = await setup(t, { style }); w.add(draft, richContent(media));
    await w.call('group_segments', { draft, segmentIds: ['SEG-VIDEO', 'SEG-AUDIO'] });
    await w.call('group_segments', { draft, segmentIds: ['SEG-IMAGE', 'SEG-TEXT'] });
    const srt = path.join(w.drafts, 'c.srt'); fs.writeFileSync(srt, '1\n00:00:00,000 --> 00:00:01,000\nhi\n\n2\n00:00:01,000 --> 00:00:02,000\nyo\n');
    const before = new Set(JSON.parse(await snap(w)).tracks.flatMap(t => t.segments.map(s => s.id)));
    await w.call('add_text', { draft, text: 'new', atSec: 10 });
    await w.call('add_video', { draft, file: media.video, atSec: 20 });
    await w.call('add_image', { draft, file: media.image, atSec: 30 });
    await w.call('add_audio', { draft, file: media.audio, atSec: 40 });
    await w.call('import_captions', { draft, file: srt, shiftSec: 50 });
    const tl = await w.call('read_timeline', { draft });
    const added = tl.tracks.flatMap(t => t.segments).filter(s => !before.has(s.id));
    assert.ok(added.length >= 6);
    assert.deepEqual(added.filter(s => s.groupId), []);
    assert.equal(tl.groups.length, 2);
    assert.ok((await w.call('validate', { draft })).warnings.every(x => !/group/.test(x)));
  });

  test('validate warns about a clip whose group_id names a group that does not list it', async t => {
    const w = await setup(t, { style }), c = content(false);
    c.group_container = { groups: [{ id: 'GX', group_members: ['G-A', 'G-B'] }] };
    for (const id of ['G-A', 'G-B', 'G-C']) c.tracks.flatMap(t => t.segments).find(s => s.id === id).group_id = 'GX';
    w.add(draft, c);
    const v = await w.call('validate', { draft });
    assert.ok(v.warnings.some(x => /G-C/.test(x) && /does not list it/.test(x)), JSON.stringify(v.warnings));
  });

  test('validate warns about a dangling group', async t => {
    const w = await setup(t, { style }), c = content(false);
    c.group_container = { groups: [{ id: 'GX', group_members: ['G-A', 'GONE'] }] };
    c.tracks[c.tracks.length - 1].segments[0].group_id = 'OTHER';
    w.add(draft, c);
    const v = await w.call('validate', { draft });
    assert.ok(v.warnings.some(x => /GONE/.test(x)) && v.warnings.some(x => /OTHER/.test(x)) && v.warnings.some(x => /whose group_id/.test(x)));
  });
});
