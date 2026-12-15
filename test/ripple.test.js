// capcut_ripple_delete, capcut_insert_gap, capcut_close_gaps: moving later clips without overlaps or cuts.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setup, media, findSegment, segmentsOf } from './helpers/harness.js';
import { MAIN_ID, OTHER_ID, US, addThirdTimeline, sampleContent, writeTimeline } from './helpers/fixtures.js';

const draft = 'Sample';
const copy = o => JSON.parse(JSON.stringify(o));
// sampleContent plus more clips (seconds):
//  track 0 video: V1 0-2 · V2 2-3 · V3 4-5 (gap 3-4, V3 has keyframes, an animation and a transition ref)
//  track 1 audio: A 0-3 · A2 3.5-4
//  track 2 text: T1 0.5-1.5 · T2 2-2.5 · T3 3.2-3.7
function rippleContent() {
  const c = sampleContent(media);
  const [v1, v2] = c.tracks[0].segments, a = c.tracks[1].segments[0], t1 = c.tracks[2].segments[0];
  const mk = (src, id, start, dur) => { const s = copy(src); s.id = id; s.target_timerange = { start: start * US, duration: dur * US }; if (s.source_timerange) s.source_timerange.duration = dur * US; return s; };
  v1.id = 'V1'; v2.id = 'V2'; a.id = 'A'; t1.id = 'T1';
  const v3 = mk(v1, 'V3', 4, 1);
  v3.common_keyframes = [{ id: 'KF-1', property_type: 'KFTypePositionX', keyframe_list: [{ time_offset: 0, values: [0] }, { time_offset: 0.5 * US, values: [0.4] }] }];
  v3.extra_material_refs = [...v3.extra_material_refs, 'ANIM-V3'];
  c.materials.material_animations.push({ id: 'ANIM-V3', type: 'sticker_animation', animations: [{ type: 'in', name: 'Invented', start: 0, duration: 0.3 * US }, { type: 'out', name: 'Invented', start: 0.7 * US, duration: 0.3 * US }] });
  c.tracks[0].segments.push(v3);
  c.tracks[1].segments.push(mk(a, 'A2', 3.5, 0.5));
  c.tracks[2].segments.push(mk(t1, 'T2', 2, 0.5), mk(t1, 'T3', 3.2, 0.5));
  c.duration = 5 * US;
  return c;
}
const starts = c => Object.fromEntries(segmentsOf(c).map(s => [s.id, [s.target_timerange.start / US, s.target_timerange.duration / US]]));
const put = (w, content) => w.add(draft, content, { copies: w.style === 'mac' });
const call = (w, tool, args) => w.call(tool, { draft, ...args });
const notChanged = async (w, tool, args, pattern) => {
  const disk = w.disk();
  await w.refuses(tool, { draft, ...args }, pattern);
  assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined, 'a refused call must not leave an edit');
  assert.deepEqual(w.disk(), disk);
};

for (const style of ['mac', 'windows']) describe(`ripple editing: ${style} project`, () => {
  const make = async t => { const w = await setup(t, { style }); put(w, rippleContent()); return w; };

  test('ripple_delete on the clip track moves only later clips of that track, by exactly its length', async t => {
    const w = await make(t);
    const r = await call(w, 'ripple_delete', { segmentId: 'V1' });
    assert.deepEqual([r.deleted, r.shiftedBySec, r.movedCount, r.durationBeforeSec, r.durationSec], ['V1', 2, 2, 5, 4]);
    assert.deepEqual(r.moved, [{ segmentId: 'V2', trackIndex: 0, fromSec: 2, toSec: 0 }, { segmentId: 'V3', trackIndex: 0, fromSec: 4, toSec: 2 }]);
    const c = await w.save();
    assert.deepEqual(starts(c), { V2: [0, 1], V3: [2, 1], A: [0, 3], A2: [3.5, 0.5], T1: [0.5, 1], T2: [2, 0.5], T3: [3.2, 0.5] });
    assert.equal(c.duration, 4 * US);                       // A2 now ends last
    assert.equal(w.meta().tm_duration, 4 * US);
    assert.equal((await call(w, 'validate', {})).ok, true);
  });

  test('keyframes, animations, speed and source times travel with a moved clip unchanged', async t => {
    const w = await make(t);
    const before = copy(findSegment(w.content(), 'V3'));
    await call(w, 'ripple_delete', { segmentId: 'V1' });
    const after = findSegment(await w.save(), 'V3');
    assert.equal(after.target_timerange.start, 2 * US);
    before.target_timerange.start = 2 * US;
    assert.deepEqual(after, before);
  });

  test('scope all moves every track, keeping a caption and audio in step; skipTracks leaves one alone', async t => {
    const w = await make(t);
    const r = await call(w, 'ripple_delete', { segmentId: 'V2', scope: 'all', deleteCovered: true, skipTracks: [1] });
    assert.deepEqual(r.alsoDeleted, ['T2']);
    const c = await w.save();
    assert.deepEqual(starts(c), { V1: [0, 2], V3: [3, 1], A: [0, 3], A2: [3.5, 0.5], T1: [0.5, 1], T3: [2.2, 0.5] });
  });

  test('scope all moves clips of other tracks too, and deleteCovered removes the clips of the removed span', async t => {
    const w = await make(t);
    await call(w, 'ripple_delete', { segmentId: 'A2', scope: 'all' });   // 0.5 s: only V3 starts at or after 4, so only V3 moves
    await call(w, 'ripple_delete', { segmentId: 'V1', scope: 'all', deleteCovered: true, skipTracks: [1] });
    assert.deepEqual(starts(await w.save()), { V2: [0, 1], V3: [1.5, 1], A: [0, 3], T2: [0, 0.5], T3: [1.2, 0.5] });   // T1 (0.5-1.5) lay inside V1's span and went with it
  });

  test('a collision is refused with nothing changed, and a clip that is not covered or crossing stays put', async t => {
    const w = await make(t);
    await notChanged(w, 'ripple_delete', { segmentId: 'V2', scope: 'all' }, /T3 would overlap T2|T2 would overlap T3|overlap/);
    await notChanged(w, 'ripple_delete', { segmentId: 'V1', scope: 'all', skipTracks: [2] }, /A2 would overlap A|overlap/);
  });

  test('dryRun reports exactly what would happen and changes nothing', async t => {
    const w = await make(t);
    const disk = w.disk();
    const { dryRun, ...preview } = await call(w, 'ripple_delete', { segmentId: 'V1', dryRun: true });
    assert.equal(dryRun, true);
    assert.deepEqual(w.disk(), disk);
    assert.equal((await call(w, 'read_timeline', {})).unsavedEdits, undefined);
    assert.deepEqual(await call(w, 'ripple_delete', { segmentId: 'V1' }), preview);
    const gap = await call(w, 'insert_gap', { atSec: 0, durSec: 1, trackIndex: 0, dryRun: true });
    assert.equal(gap.dryRun, true);
    assert.equal(gap.movedCount, 2);
    assert.equal(starts(w.content()).V2[0], 2);              // disk still untouched
    assert.equal((await call(w, 'read_timeline', {})).tracks[0].segments.length, 2);   // session holds the ripple_delete only
  });

  test('every ripple tool is one undo step and undo restores the project exactly', async t => {
    const w = await make(t);
    const raw = JSON.stringify(w.content());
    await call(w, 'ripple_delete', { segmentId: 'V1', scope: 'all', deleteCovered: true, skipTracks: [1] });
    assert.equal((await call(w, 'undo', {})).undone, true);
    assert.equal((await call(w, 'undo', {})).undone, false);
    await call(w, 'insert_gap', { atSec: 2, durSec: 1, splitCrossing: true });
    assert.equal((await call(w, 'undo', {})).undone, true);
    await call(w, 'close_gaps', { trackIndex: 0 });
    assert.equal((await call(w, 'undo', {})).undone, true);
    assert.equal((await call(w, 'undo', {})).undone, false);
    assert.equal(JSON.stringify((await w.save())), raw);
  });

  test('insert_gap on one track moves clips at or after the time; crossing clips are refused unless splitCrossing', async t => {
    const w = await make(t);
    const r = await call(w, 'insert_gap', { atSec: 2, durSec: 1.5, trackIndex: 0 });
    assert.deepEqual([r.movedCount, r.durationSec], [2, 6.5]);
    assert.deepEqual(starts(await w.save()).V2, [3.5, 1]);
    await notChanged(w, 'insert_gap', { atSec: 1, durSec: 1 }, /clip\(s\) cross 1s.*V1 on track 0.*A on track 1.*T1 on track 2.*splitCrossing/s);
  });

  test('splitCrossing cuts the clips playing at the time and moves only their right halves', async t => {
    const w = await make(t);
    const r = await call(w, 'insert_gap', { atSec: 1, durSec: 1, splitCrossing: true });
    assert.deepEqual(r.split.map(x => x.segmentId), ['V1', 'A', 'T1']);
    const c = await w.save();
    const s = starts(c);
    assert.deepEqual([s.V1, s.A, s.T1, s.V2, s.V3, s.A2, s.T2, s.T3], [[0, 1], [0, 1], [0.5, 0.5], [3, 1], [5, 1], [4.5, 0.5], [3, 0.5], [4.2, 0.5]]);
    const right = r.split.find(x => x.segmentId === 'V1').newRightHalf;
    assert.deepEqual(s[right], [2, 1]);
    assert.equal(findSegment(c, right).source_timerange.start, 0.5 * US + 1 * US);
    assert.equal(c.duration, 6 * US);
    assert.equal((await call(w, 'validate', {})).ok, true);
  });

  test('close_gaps pulls clips left on a track; leading space only with fromStart; small gaps with minGapSec stay', async t => {
    const w = await make(t);
    const c0 = w.content(); findSegment(c0, 'V1').target_timerange = { start: 0.5 * US, duration: 1.5 * US }; put(w, c0);
    const keep = await call(w, 'close_gaps', { trackIndex: 0, minGapSec: 1.5, dryRun: true });
    assert.equal(keep.gapsClosed, 0);                        // the gaps are 0.5 and 1
    const r = await call(w, 'close_gaps', { trackIndex: 0 });
    assert.deepEqual(r.gaps, [{ trackIndex: 0, atSec: 3, lengthSec: 1 }]);
    assert.deepEqual(starts(await w.save()).V3, [3, 1]);
    const r2 = await call(w, 'close_gaps', { trackIndex: 0, fromStart: true });
    assert.deepEqual(r2.moved.map(m => [m.segmentId, m.toSec]), [['V1', 0], ['V2', 1.5], ['V3', 2.5]]);
    const all = await call(w, 'close_gaps', { skipTracks: [0] });
    assert.deepEqual(all.moved.map(m => [m.segmentId, m.toSec]), [['A2', 3], ['T2', 1.5], ['T3', 2.0]]);
    assert.equal((await call(w, 'validate', {})).ok, true);
  });

  test('a transition into the next clip is not torn apart', async t => {
    const w = await make(t);
    const c = w.content();
    c.materials.transitions = [{ id: 'TR-1', type: 'transition', name: 'Invented', duration: 0.3 * US }];
    findSegment(c, 'V1').extra_material_refs.push('TR-1');
    put(w, c);
    await notChanged(w, 'insert_gap', { atSec: 2, durSec: 1, trackIndex: 0 }, /V1 has a transition/);
    await notChanged(w, 'ripple_delete', { segmentId: 'V2' }, /V1 has a transition/);
    await call(w, 'ripple_delete', { segmentId: 'V1' });     // the clip with the transition itself may go
    await call(w, 'insert_gap', { atSec: 0, durSec: 1, trackIndex: 0 });   // moving both together is fine
  });

  test('markers and other time-anchored data are refused with a clear message', async t => {
    const w = await make(t);
    const c = w.content();
    c.time_marks = { marks: [{ time: 1 * US }] };
    put(w, c);
    for (const [tool, args] of [['ripple_delete', { segmentId: 'V1' }], ['insert_gap', { atSec: 0, durSec: 1 }], ['close_gaps', {}]]) await notChanged(w, tool, args, /time-anchored data.*time_marks/);
  });

  test('bad input is refused and changes nothing', async t => {
    const w = await make(t);
    await notChanged(w, 'ripple_delete', { segmentId: 'NOPE' }, /segment not found/);
    await notChanged(w, 'ripple_delete', { segmentId: 'V1', scope: 'some' }, /scope/);
    await notChanged(w, 'ripple_delete', { segmentId: 'V1', scope: 'all', skipTracks: [0] }, /own track/);
    await notChanged(w, 'ripple_delete', { segmentId: 'V1', scope: 'all', skipTracks: [9] }, /no track at index 9/);
    await notChanged(w, 'insert_gap', { atSec: 1, durSec: 0 }, /./);
    await notChanged(w, 'insert_gap', { atSec: -1, durSec: 1 }, /./);
    await notChanged(w, 'insert_gap', { atSec: 1, durSec: 1, trackIndex: 7 }, /no track at index 7/);
    await notChanged(w, 'close_gaps', { trackIndex: 7 }, /no track at index 7/);
    await notChanged(w, 'close_gaps', { minGapSec: -1 }, /./);
  });

  test('the timeline argument picks the timeline; the others and the project file stay as they were', async t => {
    const w = await setup(t, { style, copies: true });
    writeTimeline(w.dir(), style, OTHER_ID, { ...rippleContent(), id: OTHER_ID });
    const mainBefore = fs.readFileSync(w.mainFile(), 'utf8');
    await call(w, 'ripple_delete', { segmentId: 'V1', timeline: OTHER_ID });
    await call(w, 'save', { timeline: OTHER_ID });
    const file = `Timelines/${OTHER_ID}/${style === 'mac' ? 'draft_info.json' : 'draft_content.json'}`;
    const saved = JSON.parse(fs.readFileSync(w.file(file), 'utf8'));
    assert.deepEqual(starts(saved).V2, [0, 1]);
    assert.equal(saved.duration, 4 * US);
    assert.equal(fs.readFileSync(w.mainFile(), 'utf8'), mainBefore);
    await w.refuses('ripple_delete', { draft, segmentId: 'V1', timeline: 'Timeline 01' }, /segment not found/);
  });
});

// a small project built from the clips of rippleContent: spec[track] = [[id, startSec, durSec], ...] (tracks 0 video, 1 audio, 2 text)
function built(spec, edit = () => {}) {
  const base = rippleContent(), c = copy(base);
  c.tracks.forEach((tr, i) => { const proto = base.tracks[i].segments[0]; tr.segments = (spec[i] || []).map(([id, st, du]) => { const s = copy(proto); s.id = id; s.target_timerange = { start: Math.round(st * US), duration: Math.round(du * US) }; if (s.source_timerange) s.source_timerange.duration = Math.round(du * US); s.common_keyframes = []; return s; }); });
  c.duration = Math.max(0, ...segmentsOf(c).map(s => s.target_timerange.start + s.target_timerange.duration));
  edit(c);
  return c;
}

for (const style of ['mac', 'windows']) describe(`ripple editing, edge cases: ${style} project`, () => {
  const make = async (t, spec, edit) => { const w = await setup(t, { style }); put(w, built(spec, edit)); return w; };

  test('a clip left in place must not end up behind a clip that moved past it', async t => {
    const w = await make(t, { 0: [['R', 0, 1]], 2: [['X', 0.5, 0.6], ['Y', 1.1, 0.3]] });
    await notChanged(w, 'ripple_delete', { segmentId: 'R', scope: 'all' }, /Y would move in front of clip X/);
    await notChanged(w, 'ripple_delete', { segmentId: 'R', scope: 'all', deleteCovered: true }, /Y would move in front of clip X/);
    await call(w, 'ripple_delete', { segmentId: 'R', scope: 'all', skipTracks: [2] });          // skipping that track is the way out
  });

  test('deleteCovered is off unless asked, and a clip exactly filling the removed span counts as covered', async t => {
    const w = await make(t, { 0: [['R', 2, 1], ['N', 3, 1]], 2: [['T', 2, 1]] });
    const kept = await call(w, 'ripple_delete', { segmentId: 'R', scope: 'all', dryRun: true });
    assert.equal(kept.alsoDeleted, undefined);
    assert.deepEqual(kept.leftInPlace, ['T']);
    assert.match(kept.leftInPlaceNote, /not moved or cut/);
    const r = await call(w, 'ripple_delete', { segmentId: 'R', scope: 'all', deleteCovered: true });
    assert.deepEqual(r.alsoDeleted, ['T']);
    assert.equal(r.leftInPlace, undefined);
    assert.deepEqual(starts(await w.save()), { N: [2, 1] });
  });

  test('a clip of another track that crosses the removed span is listed as left in place', async t => {
    const w = await make(t, { 0: [['R', 2, 1], ['N', 4, 1]], 1: [['M', 0, 3]] });
    const r = await call(w, 'ripple_delete', { segmentId: 'R', scope: 'all' });
    assert.deepEqual(r.leftInPlace, ['M']);
    assert.deepEqual(starts(await w.save()), { N: [3, 1], M: [0, 3] });
  });

  test('close_gaps ignores an overlap that was already there and keeps measuring from the furthest end', async t => {
    const w = await make(t, { 2: [['P', 0, 2], ['Q', 1, 0.5], ['W', 3, 1]] });
    const r = await call(w, 'close_gaps', { trackIndex: 2 });
    assert.deepEqual(r.moved.map(m => [m.segmentId, m.toSec]), [['W', 2]]);
    assert.deepEqual(starts(await w.save()), { P: [0, 2], Q: [1, 0.5], W: [2, 1] });
  });

  test('close_gaps: a gap exactly minGapSec long is closed, a shorter one is kept', async t => {
    const w = await make(t, { 2: [['P', 0, 1], ['Q', 2, 1]] });
    assert.equal((await call(w, 'close_gaps', { trackIndex: 2, minGapSec: 1.000001, dryRun: true })).gapsClosed, 0);
    assert.equal((await call(w, 'close_gaps', { trackIndex: 2, minGapSec: 1, dryRun: true })).gapsClosed, 1);
  });

  test('the list of moved clips is capped at 200 and says so', async t => {
    const w = await make(t, { 0: Array.from({ length: 250 }, (_, i) => [`C${i}`, i * 0.2, 0.1]) });
    const r = await call(w, 'close_gaps', { trackIndex: 0, dryRun: true });
    assert.deepEqual([r.movedCount, r.moved.length, r.movedListTruncated, r.gaps.length, r.gapsClosed], [249, 200, true, 200, 249]);
    const small = await call(w, 'insert_gap', { atSec: 49, durSec: 1, dryRun: true });
    assert.equal(small.movedListTruncated, undefined);
  });

  test('each kind of time-anchored data is refused, but an empty markers object is fine', async t => {
    const cases = [['keyframe_graph_list', c => { c.keyframe_graph_list = [{ id: 'G' }]; }], ['keyframes.videos', c => { c.keyframes = { videos: [{ id: 'K' }], audios: [] }; }],
      ['materials.time_marks', c => { c.materials.time_marks = [{ id: 'M' }]; }], ['time_marks', c => { c.time_marks = { id: 'X', mark_items: [{ time: 1 }] }; }],
      ['time_marks', c => { c.time_marks = { id: 'X', other: 1 }; }]];
    for (const [name, edit] of cases) {
      const w = await make(t, { 0: [['R', 0, 1], ['N', 1, 1]] }, edit);
      await notChanged(w, 'ripple_delete', { segmentId: 'R' }, new RegExp(`time-anchored data.*${name.replace('.', '\\.')}`));
    }
    const ok = await make(t, { 0: [['R', 0, 1], ['N', 1, 1]] }, c => { c.time_marks = { id: 'X', mark_items: [] }; c.keyframe_graph_list = []; c.keyframes = { videos: [], texts: [] }; c.materials.time_marks = []; });
    assert.equal((await call(ok, 'ripple_delete', { segmentId: 'R' })).movedCount, 1);
  });

  test('a transition only matters when the next clip touches the clip that has it', async t => {
    const w = await make(t, { 0: [['V1', 0, 1.5], ['V2', 2, 1]] }, c => { c.materials.transitions = [{ id: 'TR-1', type: 'transition' }]; findSegment(c, 'V1').extra_material_refs.push('TR-1'); });
    assert.equal((await call(w, 'insert_gap', { atSec: 2, durSec: 1, trackIndex: 0 })).movedCount, 1);
  });

  test('skipTracks cannot hold the track the call is about', async t => {
    const w = await make(t, { 0: [['R', 0, 1], ['N', 1, 1]] });
    await notChanged(w, 'insert_gap', { atSec: 0, durSec: 1, trackIndex: 0, skipTracks: [0] }, /track 0 is in skipTracks/);
    await notChanged(w, 'close_gaps', { trackIndex: 0, skipTracks: [0] }, /track 0 is in skipTracks/);
  });

  test('insert_gap after the last clip moves nothing', async t => {
    const w = await make(t, { 0: [['R', 0, 1]] });
    const r = await call(w, 'insert_gap', { atSec: 5, durSec: 1 });
    assert.deepEqual([r.movedCount, r.durationSec], [0, 1]);
  });

  test('a warning says the subtitle fragment times are not shifted', async t => {
    const w = await make(t, { 0: [['R', 0, 1], ['N', 1, 1]] }, c => { c.extra_info = { subtitle_fragment_info_list: [{ start_time: 0, end_time: 5 }] }; });
    const r = await call(w, 'ripple_delete', { segmentId: 'R' });
    assert.match(r.warnings[0], /subtitle_fragment_info_list.*NOT shifted/);
    assert.deepEqual((await w.save()).extra_info.subtitle_fragment_info_list, [{ start_time: 0, end_time: 5 }]);
    const none = await make(t, { 0: [['R', 0, 1]] }, c => { c.extra_info = { subtitle_fragment_info_list: [{ start_time: 0, end_time: 5 }] }; });
    assert.equal((await call(none, 'ripple_delete', { segmentId: 'R' })).warnings, undefined);   // nothing moved: nothing to warn about
  });

  test('absurdly large or non-finite times are refused everywhere and change nothing', async t => {
    const w = await make(t, { 0: [['R', 0, 1], ['N', 1, 1]] });
    for (const big of [1e12, 1e303, 9007199254]) {
      await notChanged(w, 'insert_gap', { atSec: 0, durSec: big }, /out of range|absurdly/);
      if (big >= 1e12) await notChanged(w, 'insert_gap', { atSec: big, durSec: 1 }, /out of range|absurdly/);
      if (big >= 1e12) await notChanged(w, 'close_gaps', { minGapSec: big }, /out of range|absurdly/);
      await notChanged(w, 'move_segment', { segmentId: 'N', atSec: big }, /out of range/);
      await notChanged(w, 'trim_segment', { segmentId: 'N', durSec: big }, /out of range/);
      await notChanged(w, 'trim_segment', { segmentId: 'N', atSec: big }, /out of range/);
    }
    await notChanged(w, 'insert_gap', { atSec: 0, durSec: 9007199253 }, /out of range/);   // the new start fits, start + length does not
    await notChanged(w, 'move_segment', { segmentId: 'N', atSec: 9007199254 }, /out of range/);   // start fits, start + length does not
  });

  test('set_props refuses a speed that leaves the clip with no length or an unusable one', async t => {
    const w = await make(t, { 0: [['R', 0, 1]] });
    for (const speed of [1e7, 1e303]) await notChanged(w, 'set_props', { segmentId: 'R', speed }, /clip duration must be positive/);
    await notChanged(w, 'set_props', { segmentId: 'R', speed: 1e-300 }, /out of range/);
    assert.equal((await call(w, 'set_props', { segmentId: 'R', speed: 2 })).applied[0], 'speed');
  });

  test('time_marks shapes: id-only and empty arrays are fine, anything with content or of another type is refused', async t => {
    const okShapes = [{ id: 'X' }, [], null];
    for (const tm of okShapes) {
      const w = await make(t, { 0: [['R', 0, 1], ['N', 1, 1]] }, c => { c.time_marks = tm; });
      assert.equal((await call(w, 'ripple_delete', { segmentId: 'R' })).movedCount, 1);
    }
    for (const tm of [[{ time: 1 }], 'marks', 5, true]) {
      const w = await make(t, { 0: [['R', 0, 1], ['N', 1, 1]] }, c => { c.time_marks = tm; });
      await notChanged(w, 'ripple_delete', { segmentId: 'R' }, /time-anchored data.*time_marks/);
    }
  });

  test('an empty subtitle list gives no warning, and a negative atSec is refused', async t => {
    const w = await make(t, { 0: [['R', 0, 1], ['N', 1, 1]] }, c => { c.extra_info = { subtitle_fragment_info_list: [] }; });
    await notChanged(w, 'insert_gap', { atSec: -1, durSec: 1 }, /atSec|0 or more|too small/i);
    assert.equal((await call(w, 'ripple_delete', { segmentId: 'R' })).warnings, undefined);
  });
});
