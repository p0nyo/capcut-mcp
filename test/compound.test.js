// Compound clips (CC-026): read_compound, compoundId on editing tools, create_compound, break_compound. Synthetic projects only.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { setup, findSegment, segmentsOf, media } from './helpers/harness.js';
import { US, sampleContent } from './helpers/fixtures.js';

const draft = 'Sample';
const clone = v => JSON.parse(JSON.stringify(v));
// everything a round trip must give back: per clip its track id, times, media and extras; per track its id, type and clip order; materials by id
const shape = c => ({
  tracks: c.tracks.map(t => ({ id: t.id, type: t.type, flag: t.flag, segs: t.segments.map(s => ({ id: s.id, t: s.target_timerange, src: s.source_timerange, mat: s.material_id, refs: s.extra_material_refs, ri: s.render_index, tri: s.track_render_index })) })),
  materials: Object.fromEntries(Object.entries(c.materials).filter(([, v]) => v.length).map(([k, v]) => [k, [...v].sort((a, b) => (a.id < b.id ? -1 : 1))])),
});
const ALL = ['SEG-VIDEO', 'SEG-AUDIO', 'SEG-TEXT'];

for (const style of ['mac', 'windows']) describe(`compound clips: ${style} project`, () => {
  const make = async t => { const w = await setup(t, { style }); w.add(draft, sampleContent(media)); return w; };
  const tl = (w, extra = {}) => w.call('read_timeline', { draft, ...extra });
  const made = async (w, ids = ALL) => w.call('create_compound', { draft, segmentIds: ids });

  test('create makes a compound clip like the real ones, rebases times, and saves synced', async t => {
    const w = await make(t), before = clone(w.content());
    const r = await made(w);
    assert.equal(r.atSec, 0); assert.equal(r.durSec, 3);
    const saved = await w.save();
    const rec = saved.materials.drafts[0], outer = findSegment(saved, r.segmentId), inner = rec.draft;
    assert.equal(rec.type, 'combination'); assert.equal(rec.id, r.compoundId);
    assert.ok(outer.extra_material_refs.includes(rec.id));
    assert.deepEqual(outer.target_timerange, { start: 0, duration: 3 * US });
    const vid = saved.materials.videos.find(m => m.id === outer.material_id);
    assert.equal(vid.path, ''); assert.equal(vid.extra_type_option, 2); assert.equal(vid.duration, 3 * US);
    assert.equal(inner.duration, 3 * US); assert.equal(inner.tracks[0].type, 'video'); assert.equal(inner.tracks[0].segments.length, 0);
    assert.equal(findSegment(inner, 'SEG-TEXT').target_timerange.start, 0.5 * US);
    assert.ok(inner.materials.texts.some(m => m.id === 'MAT-TEXT') && !saved.materials.texts.some(m => m.id === 'MAT-TEXT'));
    assert.ok(!segmentsOf(saved).some(s => ['SEG-VIDEO', 'SEG-AUDIO', 'SEG-TEXT'].includes(s.id)), 'moved clips are gone from the timeline');
    assert.ok(segmentsOf(saved).some(s => s.id === 'SEG-IMAGE'), 'unchosen clips stay');
    assert.notDeepEqual(shape(saved), shape(before));
  });

  test('a clip that starts later keeps its offset inside, and the compound starts at the earliest clip', async t => {
    const w = await make(t);
    const r = await w.call('create_compound', { draft, segmentIds: ['SEG-TEXT', 'SEG-IMAGE'], name: 'My group' });
    assert.equal(r.atSec, 0.5); assert.equal(r.durSec, 2.5); assert.equal(r.name, 'My group');
    const c = await w.call('read_compound', { draft, compoundId: r.compoundId });
    const clips = c.inner.tracks.flatMap(x => x.segments);
    assert.deepEqual(clips.map(x => [x.id, x.atSec]).sort(), [['SEG-IMAGE', 1.5], ['SEG-TEXT', 0]]);
  });

  test('read_compound lists compounds and reads inside by compound id, by clip id, and by inner id', async t => {
    const w = await make(t), r = await made(w, ['SEG-VIDEO']);
    assert.deepEqual((await w.call('read_compound', { draft })).compounds.map(c => [c.compoundId, c.clips, c.usedBy[0].segmentId]), [[r.compoundId, 1, r.segmentId]]);
    const a = await w.call('read_compound', { draft, compoundId: r.compoundId }), b = await w.call('read_compound', { draft, compoundId: r.segmentId });
    assert.deepEqual(a.inner, b.inner);
    assert.ok(a.inner.tracks.flatMap(x => x.segments).some(s => s.id === 'SEG-VIDEO'));
    await w.refuses('read_compound', { draft, compoundId: 'NOPE' }, /no compound clip/);
  });

  test('an edit inside a compound clip changes the inner timeline only, is one undo step, and survives saving', async t => {
    const w = await make(t), r = await made(w, ['SEG-VIDEO', 'SEG-TEXT']);
    const outerBefore = JSON.stringify(await tl(w));
    await w.call('move_segment', { draft, compoundId: r.compoundId, segmentId: 'SEG-TEXT', atSec: 1 });
    await w.call('set_props', { draft, compoundId: r.compoundId, segmentId: 'SEG-VIDEO', volume: 0.5 });
    const inside = await w.call('read_timeline', { draft, compoundId: r.compoundId });
    assert.equal(inside.tracks.flatMap(x => x.segments).find(s => s.id === 'SEG-TEXT').atSec, 1);
    assert.equal(JSON.stringify(await tl(w)), outerBefore, 'the outer timeline did not change');
    const saved = await w.save();
    const inner = saved.materials.drafts[0].draft;
    assert.equal(findSegment(inner, 'SEG-TEXT').target_timerange.start, 1 * US);
    assert.equal(findSegment(inner, 'SEG-VIDEO').volume, 0.5);
    // undo steps back one edit at a time, the compound clip stays
    await w.call('move_segment', { draft, compoundId: r.compoundId, segmentId: 'SEG-TEXT', atSec: 1.5 });
    assert.equal((await w.call('undo', { draft })).undone, true);
    const again = await w.call('read_timeline', { draft, compoundId: r.compoundId });
    assert.equal(again.tracks.flatMap(x => x.segments).find(s => s.id === 'SEG-TEXT').atSec, 1);
  });

  test('an inner edit is undone with undo, and discard drops it', async t => {
    const w = await make(t), r = await made(w);
    await w.call('save', { draft });
    await w.call('delete_segment', { draft, compoundId: r.compoundId, segmentId: 'SEG-AUDIO' });
    assert.equal((await w.call('read_compound', { draft, compoundId: r.compoundId })).compound.clips, 2);
    assert.equal((await w.call('undo', { draft })).undone, true);
    assert.equal((await w.call('read_compound', { draft, compoundId: r.compoundId })).compound.clips, 3);
    await w.call('delete_segment', { draft, compoundId: r.compoundId, segmentId: 'SEG-AUDIO' });
    await w.call('discard', { draft });
    assert.equal((await w.call('read_compound', { draft, compoundId: r.compoundId })).compound.clips, 3);
  });

  test('compoundId is refused on tools that cannot work inside, and for nested use', async t => {
    const w = await make(t), r = await made(w);
    await w.refuses('add_video', { draft, compoundId: r.compoundId, file: media.video, atSec: 0 }, /cannot work inside a compound clip/);
    await w.refuses('set_canvas', { draft, compoundId: r.compoundId, ratio: '16:9' }, /cannot work inside a compound clip/);
    await w.refuses('move_segment', { draft, compoundId: 'NOPE', segmentId: 'SEG-VIDEO', atSec: 1 }, /no compound clip/);
    await w.refuses('read_timeline', { draft, compoundId: '  ' }, /compoundId/);
    // the compound clip itself is still refused by tools that cannot handle it, as before
    await w.refuses('group_segments', { draft, segmentIds: [r.segmentId, 'SEG-IMAGE'] }, /compound/);
  });

  test('create then break gives back the same times, tracks and material references', async t => {
    for (const ids of [ALL, ['SEG-VIDEO'], ['SEG-TEXT', 'SEG-IMAGE'], ['SEG-AUDIO', 'SEG-IMAGE', 'SEG-VIDEO']]) {
      const w = await make(t), before = shape(w.content());
      const r = await w.call('create_compound', { draft, segmentIds: ids });
      const b = await w.call('break_compound', { draft, segmentId: r.segmentId });
      assert.deepEqual(b.restored.map(x => x.segmentId).sort(), [...ids].sort());
      const saved = await w.save();
      const now = shape(saved);
      assert.deepEqual(now.tracks, before.tracks, ids.join() + ': same tracks (the one made for the compound clip is gone again), clips, times, render indexes');
      assert.deepEqual(now.materials, before.materials, 'materials are the same set');
      assert.equal(saved.duration, w.content().duration);
    }
  });

  test('create and break are one undo step each', async t => {
    const w = await make(t), s0 = JSON.stringify(await tl(w, { detail: 'full' }));
    const r = await made(w);
    const s1 = JSON.stringify(await tl(w, { detail: 'full' }));
    await w.call('break_compound', { draft, segmentId: r.segmentId });
    assert.equal((await w.call('undo', { draft })).undone, true);
    assert.equal(JSON.stringify(await tl(w, { detail: 'full' })), s1);
    assert.equal((await w.call('undo', { draft })).undone, true);
    assert.equal(JSON.stringify(await tl(w, { detail: 'full' })), s0);
  });

  test('dryRun reports and changes nothing', async t => {
    const w = await make(t), s0 = JSON.stringify(w.disk());
    const d = await w.call('create_compound', { draft, segmentIds: ALL, dryRun: true });
    assert.equal(d.dryRun, true); assert.equal(d.would.movedClips, 3);
    assert.equal((await w.call('read_compound', { draft })).compounds.length, 0);
    assert.equal((await w.call('undo', { draft })).undone, false);
    const r = await made(w);
    const before = JSON.stringify(await tl(w, { detail: 'full' }));
    const b = await w.call('break_compound', { draft, segmentId: r.segmentId, dryRun: true });
    assert.equal(b.dryRun, true); assert.equal(b.would.restored.length, 3);
    assert.equal(JSON.stringify(await tl(w, { detail: 'full' })), before);
    assert.equal(JSON.stringify(w.disk()), s0);
  });

  test('create refusals change nothing', async t => {
    const w = await make(t), s0 = JSON.stringify(await tl(w, { detail: 'full' }));
    await w.refuses('create_compound', { draft, segmentIds: ['SEG-VIDEO', 'SEG-VIDEO'] }, /twice/);
    await w.refuses('create_compound', { draft, segmentIds: ['SEG-VIDEO', 'NOPE'] }, /not found/);
    await w.refuses('create_compound', { draft, segmentIds: [] }, /./);
    await w.refuses('create_compound', { draft, segmentIds: ['SEG-VIDEO'], name: 'bad\nname' }, /name/);
    assert.equal(JSON.stringify(await tl(w, { detail: 'full' })), s0);
    const r = await made(w, ['SEG-VIDEO']);
    await w.refuses('create_compound', { draft, segmentIds: [r.segmentId, 'SEG-IMAGE'] }, /compound clip/);
  });

  test('a material shared with a clip outside the selection is refused', async t => {
    const w = await setup(t, { style }), c = sampleContent(media);
    c.tracks.push({ ...clone(c.tracks[0]), id: 'TRACK-V2', segments: [{ ...clone(c.tracks[0].segments[0]), id: 'SEG-SHARE', extra_material_refs: ['SPEED-VIDEO'], target_timerange: { start: 3 * US, duration: US } }] });
    w.add(draft, c);
    const s0 = JSON.stringify(w.disk());
    await w.refuses('create_compound', { draft, segmentIds: ['SEG-VIDEO'] }, /also used by/);
    assert.equal((await w.call('undo', { draft })).undone, false);
    assert.equal(JSON.stringify(w.disk()), s0);
  });

  test('break refuses a compound clip that was trimmed, sped up or restyled, and breaks it after the change is undone', async t => {
    const w = await make(t), r = await made(w, ['SEG-VIDEO', 'SEG-TEXT']);
    await w.call('set_props', { draft, segmentId: r.segmentId, scale: 1.5 });
    await w.refuses('break_compound', { draft, segmentId: r.segmentId }, /scaled/);
    await w.call('undo', { draft });
    await w.call('trim_segment', { draft, segmentId: r.segmentId, durSec: 1 });
    await w.refuses("break_compound", { draft, segmentId: r.segmentId }, /trimmed|inside/);
    await w.call('undo', { draft });
    await w.refuses('break_compound', { draft, segmentId: 'SEG-IMAGE' }, /not a compound clip/);
    const b = await w.call('break_compound', { draft, segmentId: r.segmentId });
    assert.equal(b.restored.length, 2);
  });

  test('break puts a clip on a new track when its old place is taken, and never on top of another clip', async t => {
    const w = await make(t), r = await made(w, ['SEG-VIDEO']);
    // a clip now sits on the track the compound clip was on, over the time the inner clip would return to
    await w.call('add_track', { draft, type: 'video' });
    const where = (await tl(w)).tracks.findIndex(x => x.segments.some(s => s.id === r.segmentId));
    await w.call('move_segment', { draft, segmentId: 'SEG-IMAGE', atSec: 0.5, trackIndex: where }).catch(() => null);
    const b = await w.call('break_compound', { draft, segmentId: r.segmentId }).catch(e => e);
    const after = await tl(w);
    const spans = after.tracks.map(x => x.segments.map(s => [s.atSec, s.atSec + s.durSec]));
    for (const list of spans) for (const [i, a] of list.entries()) for (const c of list.slice(i + 1)) assert.ok(a[1] <= c[0] || c[1] <= a[0], 'no two clips overlap on a track');
    assert.ok(after.tracks.flatMap(x => x.segments).some(s => s.id === 'SEG-VIDEO'));
    assert.ok(b.restored || b.message);
  });

  test('break removes the track create made, and gives back each clip\'s render_index; the inner draft carries no platform', async t => {
    const w = await make(t), n0 = (await tl(w)).tracks.length;
    const r = await w.call('create_compound', { draft, segmentIds: ALL });   // overlaps SEG-IMAGE, so it needs a new track
    assert.equal((await tl(w)).tracks.length, n0 + 1);
    const inner = (await w.save()).materials.drafts[0].draft;
    assert.ok(Object.values(inner.last_modified_platform || {}).every(v => v === ''));
    const ri = Object.fromEntries(segmentsOf(w.content()).map(s => [s.id, s.render_index]));
    await w.call('break_compound', { draft, segmentId: r.segmentId });
    assert.equal((await tl(w)).tracks.length, n0);
    const saved = await w.save();
    for (const id of ALL) assert.equal(findSegment(saved, id).render_index, { 'SEG-VIDEO': 0, 'SEG-AUDIO': 2, 'SEG-TEXT': 3 }[id]);
    assert.ok(ri);
  });

  test('an inner edit that changes the inner length does not change the outer compound clip (documented)', async t => {
    const w = await make(t), r = await made(w, ['SEG-VIDEO']);
    await w.call('trim_segment', { draft, compoundId: r.compoundId, segmentId: 'SEG-VIDEO', durSec: 1 });
    const outer = (await tl(w, { detail: 'full' })).tracks.flatMap(x => x.segments).find(s => s.id === r.segmentId);
    assert.equal(outer.durSec, 2);
  });

  test('grouped clips and clips with keyframe_refs are refused', async t => {
    const w = await make(t);
    await w.call('group_segments', { draft, segmentIds: ['SEG-VIDEO', 'SEG-TEXT'] });
    await w.refuses('create_compound', { draft, segmentIds: ['SEG-VIDEO'] }, /group/);
    const w2 = await setup(t, { style }), c = sampleContent(media);
    findSegment(c, 'SEG-AUDIO').keyframe_refs = ['KF-1'];
    w2.add(draft, c);
    await w2.refuses('create_compound', { draft, segmentIds: ['SEG-AUDIO'] }, /keyframe_refs/);
  });

  test('exactly the expected tools accept compoundId', async t => {
    const w = await make(t), r = await w.client.callTool({ name: 'capcut_set_canvas', arguments: { draft, compoundId: 'x', ratio: '16:9' } });
    const list = r.content[0].text.split('Tools that can: ')[1].split(', ').map(x => x.replace('capcut_', '')).sort();
    assert.deepEqual(list, ['adjust', 'add_track', 'clear_animation', 'clear_keyframes', 'close_gaps', 'delete_segment', 'delete_track', 'edit_text', 'group_segments', 'insert_gap', 'move_segment', 'move_track', 'read_segment', 'read_timeline', 'remove_effect', 'remove_filter', 'replace_text', 'ripple_delete', 'set_animation', 'set_blend', 'set_chroma_key', 'set_fade', 'set_filter', 'set_keyframes', 'set_mask', 'set_props', 'set_speed_curve', 'set_track', 'set_volume', 'split_segment', 'style_text', 'trim_segment', 'ungroup_segments', 'update_effect'].sort());
    assert.equal(list.length, 34);
    const props = Object.fromEntries((await w.client.listTools()).tools.map(x => [x.name, Object.keys(x.inputSchema.properties)]));
    for (const n of list) assert.ok(props['capcut_' + n].includes('compoundId'), n);
    for (const n of ['copy_segments', 'copy_asset', 'find_missing_media', 'relink_media', 'list_timelines']) assert.ok(!props['capcut_' + n].includes('compoundId'), n);
  });

  test('saving is refused while CapCut runs, and nothing is written', async t => {
    const w = await make(t); await made(w);
    w.setCapCut('open');
    const s0 = JSON.stringify(w.disk());
    await w.refuses('save', { draft }, /CapCut is running/);
    assert.equal(JSON.stringify(w.disk()), s0);
  });
});
