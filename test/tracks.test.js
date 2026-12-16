// capcut_set_track / capcut_move_track / capcut_delete_track (CC-023). Synthetic project; layout rules come from the real-project survey in core.js.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { setup, findSegment, segmentsOf } from './helpers/harness.js';
import { US, MAIN_ID, OTHER_ID, richContent, writeIndex, writeTimeline } from './helpers/fixtures.js';
import { media } from './helpers/harness.js';
import { unreferencedMaterials } from '../src/core.js';

const draft = 'Sample';
const range = (start, duration) => ({ start: start * US, duration: duration * US });
const seg = (id, material_id, extra_material_refs, over) => ({ id, material_id, extra_material_refs, speed: 1, volume: 1, visible: true, clip: null, common_keyframes: [], track_attribute: 0, ...over });
const trk = (id, type, segments, over) => ({ id, type, attribute: 0, flag: 0, is_default_name: true, name: '', segments, ...over });

// tracks: 0 video (main) · 1 audio · 2 text · 3 text (shares ANIM-TEXT with track 2) · 4 video (flag 2, shares MAT-VIDEO with track 0) ·
//         5 audio (its main material embeds a copy of its fade) · 6 text in a group with a clip of track 2 · 7 empty text
function content() {
  const c = richContent(media);
  c.render_index_track_mode_on = true;
  c.materials.texts.push({ id: 'MAT-T3', type: 'text', content: '{}' }, { id: 'MAT-G', type: 'text', content: '{}' });
  c.materials.speeds.push({ id: 'SPEED-V4', type: 'speed', speed: 1 });
  c.materials.audio_fades.push({ id: 'FADE-A5', type: 'audio_fade', fade_in_duration: 1, fade_out_duration: 1 });
  c.materials.audios.push({ id: 'MAT-A5', type: 'music', path: media.audio, name: 'Other', duration: 3 * US, audio_fade: { id: 'FADE-A5', type: 'audio_fade', fade_in_duration: 1, fade_out_duration: 1 } });
  c.materials.effects = [...(c.materials.effects || []), { id: 'FX-T3', type: 'text_effect' }, { id: 'FX-T3', type: 'text_effect' }];
  c.group_container = { groups: [{ id: 'GROUP-1', group_members: ['SEG-G', 'SEG-TEXT'] }] };
  c.tracks[2].segments[0].group_id = 'GROUP-1';
  c.tracks.push(
    trk('TRACK-T3', 'text', [seg('SEG-T3', 'MAT-T3', ['ANIM-TEXT', 'FX-T3', 'FX-T3'], { target_timerange: range(0.5, 1), render_index: 14001, track_render_index: 3 })]),
    trk('TRACK-V4', 'video', [seg('SEG-V4', 'MAT-VIDEO', ['SPEED-V4'], { target_timerange: range(0, 1), source_timerange: range(0, 1), render_index: 4, track_render_index: 4, clip: { alpha: 1 } })], { flag: 2 }),
    trk('TRACK-A5', 'audio', [seg('SEG-A5', 'MAT-A5', ['FADE-A5'], { target_timerange: range(0, 2), render_index: 5, track_render_index: 5 })]),
    trk('TRACK-G', 'text', [seg('SEG-G', 'MAT-G', [], { target_timerange: range(2, 1), render_index: 14002, track_render_index: 6, group_id: 'GROUP-1' })]),
    trk('TRACK-EMPTY', 'text', []));
  for (const [i, t] of c.tracks.entries()) for (const s of t.segments) s.track_render_index = i;
  return c;
}
const ids = c => c.tracks.map(t => t.id);
const names = c => c.tracks.map(t => t.name);
const dangling = c => { const have = new Set(Object.values(c.materials).flat().map(m => m.id)); return segmentsOf(c).flatMap(s => [s.material_id, ...(s.extra_material_refs || [])].filter(x => !have.has(x)).map(x => `${s.id}>${x}`)); };
const orphans = c => unreferencedMaterials(c).map(x => x.id).sort();
const strip = c => { const o = JSON.parse(JSON.stringify(c)); return o; };
const snap = async w => JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' }));
const notDuration = c => { const o = strip(c); delete o.duration; return o; };

for (const style of ['mac', 'windows']) describe(`tracks: ${style} project`, () => {
  const make = async t => { const w = await setup(t, { style }); w.add(draft, content()); return w; };

  test('set_track renames, trims, restores the default, and one undo restores everything', async t => {
    const w = await make(t), before = w.content(), s0 = await snap(w);
    const r = await w.call('set_track', { draft, trackIndex: 2, name: '  Captions ' });
    assert.deepEqual([r.name, r.isDefaultName, r.changed, r.type], ['Captions', false, true, 'text']);
    assert.equal(JSON.parse(await snap(w)).tracks[2].name, 'Captions');
    assert.equal((await w.call('set_track', { draft, trackIndex: 2, name: 'Captions' })).changed, false);
    const back = await w.call('set_track', { draft, trackIndex: 2, name: '' });
    assert.deepEqual([back.name, back.isDefaultName], ['', true]);
    await w.call('set_track', { draft, trackIndex: 1, name: 'Music' });
    // undo: three steps (the repeated name changed nothing and is no step) -> the project is as it was
    let n = 0; while ((await w.call('undo', { draft })).undone) n++;
    assert.equal(n, 3); assert.equal(await snap(w), s0);
    await w.call('set_track', { draft, trackIndex: 1, name: 'Music' });
    const saved = await w.save();
    assert.deepEqual(names(saved), ['', 'Music', '', '', '', '', '', '']);
    assert.equal(saved.tracks[1].is_default_name, false);
    assert.deepEqual({ ...saved, tracks: 0 }, { ...before, tracks: 0 });
  });

  test('set_track refuses locked, hidden and muted (no real evidence), a name on the main track, and bad input; nothing changes', async t => {
    const w = await make(t), s0 = await snap(w);
    for (const k of ['locked', 'hidden']) await w.refuses('set_track', { draft, trackIndex: 1, [k]: true }, /no real project shows which bit.*CC-007/s);
    await w.refuses('set_track', { draft, trackIndex: 0, locked: true, muted: true }, /locked cannot be set/);
    for (const i of [1, 4]) await w.refuses('set_track', { draft, trackIndex: i, muted: true }, /only be set on the main track.*CC-007/s);
    await w.refuses('set_track', { draft, trackIndex: 1 }, /nothing to set/);
    await w.refuses('set_track', { draft, trackIndex: 0, name: 'Main' }, /main track/);
    await w.refuses('set_track', { draft, trackIndex: 8, name: 'x' }, /no track at index 8/);
    await w.refuses('set_track', { draft, trackIndex: 1, name: 'a\nb' }, /control characters/);
    await w.refuses('set_track', { draft, trackIndex: 1, name: 'x'.repeat(101) }, /longer than 100/);
    assert.equal(await snap(w), s0);
    assert.equal((await w.call('undo', { draft })).undone, false);
  });

  test('move_track puts tracks in the new order, track_render_index follows, render_index and everything else stay; undo is exact', async t => {
    const w = await make(t), before = w.content(), s0 = await snap(w), v0 = await w.call('validate', { draft });
    const r = await w.call('move_track', { draft, trackIndex: 6, toIndex: 2 });
    assert.equal(r.changed, true); assert.deepEqual(r.order.map(o => o.index), [0, 1, 2, 3, 4, 5, 6, 7]);
    await w.call('move_track', { draft, trackIndex: 2, toIndex: 7 }); await w.call('move_track', { draft, trackIndex: 7, toIndex: 1 });
    for (let i = 0; i < 3; i++) assert.equal((await w.call('undo', { draft })).undid, 'move_track');
    assert.equal(await snap(w), s0);
    await w.call('move_track', { draft, trackIndex: 6, toIndex: 2 });
    const c = await w.save();
    assert.deepEqual(ids(c), ['TRACK-VIDEO', 'TRACK-AUDIO', 'TRACK-G', 'TRACK-TEXT', 'TRACK-T3', 'TRACK-V4', 'TRACK-A5', 'TRACK-EMPTY']);
    for (const [i, tr] of c.tracks.entries()) for (const s of tr.segments) assert.equal(s.track_render_index, i, `${s.id} follows its track`);
    const ri = x => Object.fromEntries(segmentsOf(x).map(s => [s.id, s.render_index]));
    assert.deepEqual(ri(c), ri(before));
    const strip2 = x => JSON.stringify(segmentsOf(x).map(s => ({ ...s, track_render_index: 0 })).sort((a, b) => a.id < b.id ? -1 : 1));
    assert.equal(strip2(c), strip2(before));
    assert.deepEqual(c.materials, before.materials); assert.equal(c.duration, before.duration);
    assert.deepEqual(await w.call('validate', { draft }), v0);
  });

  test('move_track refusals: main track fixed, nothing before it, bad index, mode off, mismatching track_render_index; a no-op is no step', async t => {
    const w = await make(t), s0 = await snap(w);
    await w.refuses('move_track', { draft, trackIndex: 0, toIndex: 3 }, /main track.*stays first/);
    await w.refuses('move_track', { draft, trackIndex: 3, toIndex: 0 }, /nothing goes before the main track/);
    await w.refuses('move_track', { draft, trackIndex: 3, toIndex: 8 }, /toIndex must be/);
    await w.refuses('move_track', { draft, trackIndex: 9, toIndex: 2 }, /no track at index 9/);
    assert.equal((await w.call('move_track', { draft, trackIndex: 3, toIndex: 3 })).changed, false);
    assert.equal(await snap(w), s0); assert.equal((await w.call('undo', { draft })).undone, false);
    const c = content(); delete c.render_index_track_mode_on; w.add('Old', c);
    await w.refuses('move_track', { draft: 'Old', trackIndex: 3, toIndex: 2 }, /render index track.*mode/);
    const d = content(); d.tracks[3].segments[0].track_render_index = 0; w.add('Odd', d);
    await w.refuses('move_track', { draft: 'Odd', trackIndex: 5, toIndex: 2 }, /SEG-T3.*not understood/);
    await w.call('move_track', { draft: 'Odd', trackIndex: 5, toIndex: 4 });   // outside the odd track: fine
    const e = content(); e.tracks.unshift(trk('TRACK-A0', 'audio', [])); w.add('NoMain', e);
    await w.refuses('move_track', { draft: 'NoMain', trackIndex: 2, toIndex: 3 }, /first track is not a video track/);
  });

  test('delete_track: an empty track goes without confirm, later tracks are renumbered, undo is exact', async t => {
    const w = await make(t), s0 = await snap(w);
    const r = await w.call('delete_track', { draft, trackIndex: 7 });
    assert.deepEqual([r.clipsRemoved, r.materialsRemoved, r.tracksLeft], [[], {}, 7]);
    await w.call('undo', { draft }); assert.equal(await snap(w), s0);
    await w.call('delete_track', { draft, trackIndex: 3, confirm: true }); await w.call('delete_track', { draft, trackIndex: 1, confirm: true });
    const c = await w.save();
    assert.deepEqual(ids(c), ['TRACK-VIDEO', 'TRACK-TEXT', 'TRACK-V4', 'TRACK-A5', 'TRACK-G', 'TRACK-EMPTY']);
    for (const [i, tr] of c.tracks.entries()) for (const s of tr.segments) assert.equal(s.track_render_index, i);
  });

  test('delete_track with clips needs confirm; then clips, their own materials and extras go, shared ones stay, nothing is orphaned or left dangling', async t => {
    const w = await make(t), s0 = await snap(w), before = w.content();
    await w.refuses('delete_track', { draft, trackIndex: 4 }, /holds 1 clip\(s\): SEG-V4.*confirm: true/s);
    await w.refuses('delete_track', { draft, trackIndex: 4, confirm: false }, /confirm: true/);
    assert.equal(await snap(w), s0);
    // track 4: its speed goes, the main material (also used by track 0) stays
    const r4 = await w.call('delete_track', { draft, trackIndex: 4, confirm: true });
    assert.deepEqual(r4.clipsRemoved, ['SEG-V4']); assert.deepEqual(r4.materialsRemoved, { speeds: 1 }); assert.equal(r4.materialsKept, 1);
    // track 3: the effect pair goes whole, MAT-T3 goes, ANIM-TEXT (also on track 2) stays
    const r3 = await w.call('delete_track', { draft, trackIndex: 3, confirm: true });
    assert.deepEqual(r3.materialsRemoved, { texts: 1, effects: 2 }); assert.equal(r3.materialsKept, 1);
    // the audio track whose main material embeds a copy of its fade: material and both fade copies go
    const r5 = await w.call('delete_track', { draft, trackIndex: 3, confirm: true });
    assert.deepEqual(r5.clipsRemoved, ['SEG-A5']); assert.deepEqual(r5.materialsRemoved, { audios: 1, audio_fades: 1 });
    for (let i = 0; i < 3; i++) assert.equal((await w.call('undo', { draft })).undid, 'delete_track');
    assert.equal(await snap(w), s0);
    for (const i of [4, 3, 3]) await w.call('delete_track', { draft, trackIndex: i, confirm: true });
    const c = await w.save();
    assert.equal(c.tracks.length, 5);
    for (const k of ['MAT-VIDEO', 'ANIM-TEXT', 'MAT-TEXT']) assert.ok(Object.values(c.materials).flat().some(m => m.id === k), `${k} stays`);
    assert.deepEqual(dangling(c), dangling(before));   // only the made-up GONE-1 of the rich fixture
    assert.deepEqual(orphans(c), orphans(before));
    assert.equal(findSegment(c, 'SEG-V4'), undefined);
    assert.equal(c.duration, 3 * US);
    for (const k of Object.keys(before)) if (!['tracks', 'materials', 'duration'].includes(k)) assert.deepEqual(c[k], before[k], `${k} is untouched`);
  });

  test('delete_track refuses the main track, a clip in a group, unknown flag or attribute, a compound clip; nothing changes', async t => {
    const w = await make(t), s0 = await snap(w);
    await w.refuses('delete_track', { draft, trackIndex: 0, confirm: true }, /main \(first video\) track/);
    await w.refuses('delete_track', { draft, trackIndex: 6, confirm: true }, /clip SEG-G is still named by group_container.*group/s);
    await w.refuses('delete_track', { draft, trackIndex: 9 }, /no track at index 9/);
    assert.equal(await snap(w), s0);
    const c = content(); c.tracks[1].attribute = 1; c.tracks[2].flag = 7; c.materials.drafts = [{ id: 'MAT-A5' }];
    w.add('Odd', c);
    await w.refuses('delete_track', { draft: 'Odd', trackIndex: 2, confirm: true }, /flag 7/);
    await w.refuses('delete_track', { draft: 'Odd', trackIndex: 5, confirm: true }, /compound clip/);
    const e = content(); e.materials.drafts = [{ id: 'CMP-1' }]; e.tracks[5].segments[0].extra_material_refs.push('CMP-1'); w.add('ViaExtra', e);   // a combination named only in the extras
    await w.refuses('delete_track', { draft: 'ViaExtra', trackIndex: 5, confirm: true }, /compound clip/);
    const f = content(); f.tracks[5].segments[0].raw_segment_id = 'RAW-1'; w.add('ViaRaw', f);
    await w.refuses('delete_track', { draft: 'ViaRaw', trackIndex: 5, confirm: true }, /compound clip/);
    const h = content(); h.tracks[5].segments[0].track_render_index = 2; w.add('BadLayer', h);   // a later track whose layer number does not match
    await w.refuses('delete_track', { draft: 'BadLayer', trackIndex: 3, confirm: true }, /track_render_index/);
    const g = content(); g.materials.mystery_things[0].link = 'TRACK-A5'; w.add('TrackNamed', g);
    await w.refuses('delete_track', { draft: 'TrackNamed', trackIndex: 5, confirm: true }, /track TRACK-A5 is still named by materials/);
    const d = content(); d.materials.mystery_things[0].link = 'SEG-A5'; w.add('Linked', d);
    await w.refuses('delete_track', { draft: 'Linked', trackIndex: 5, confirm: true }, /SEG-A5 is still named by materials/);
  });

  test('a field the code has never heard of that names a doomed material keeps that material', async t => {
    const w = await make(t);
    const c = content(); c.mystery_top = { keep: 'MAT-A5' }; w.add('Keep', c);
    const r = await w.call('delete_track', { draft: 'Keep', trackIndex: 5, confirm: true });
    assert.deepEqual(r.materialsRemoved, {}); assert.equal(r.materialsKept, 2);   // the audio and its fade (named from inside it) stay
    assert.equal((await w.call('read_timeline', { draft: 'Keep' })).tracks.length, 7);
  });

  test('sweep: every track to every place, every track deleted: checks hold, undo is exact, copies stay in sync', async t => {
    const w = await make(t), s0 = await snap(w), base = w.content(), v0 = await w.call('validate', { draft });
    const n = base.tracks.length;
    for (let from = 1; from < n; from++) for (let to = 1; to < n; to++) {
      const r = await w.call('move_track', { draft, trackIndex: from, toIndex: to });
      const c = JSON.parse(JSON.stringify((await w.call('read_timeline', { draft })).tracks));
      assert.equal(c.length, n);
      assert.equal(c[to].index, to); assert.equal(r.changed, from !== to);
      assert.deepEqual((await w.call('validate', { draft })).issues, v0.issues);
      if (from !== to) await w.call('undo', { draft });
    }
    assert.equal(await snap(w), s0);
    await w.call('move_track', { draft, trackIndex: 3, toIndex: 5 });
    const c = await w.save();   // mirrors and the backup are checked by save
    assert.equal(c.tracks[5].id, 'TRACK-T3');
    const s1 = await snap(w);
    for (let i = 1; i < n; i++) {
      let r;
      try { r = await w.call('delete_track', { draft, trackIndex: i, confirm: true }); }
      catch (e) { assert.match(String(e.message || e), /still named|group/); assert.equal(await snap(w), s1); continue; }   // clips named by a group are refused
      assert.ok(r.deleted);
      assert.equal(JSON.stringify((await w.call('validate', { draft })).issues.filter(x => !/overlapping segment pair/.test(x))), JSON.stringify(v0.issues.filter(x => !/overlapping segment pair/.test(x))));
      await w.call('undo', { draft });
      assert.equal(await snap(w), s1);
    }
  });

  test('set_track mutes the main track: bit 0 of attribute, the clips copy it, config.video_mute follows, other bits stay, one undo step', async t => {
    const w = await setup(t, { style }); const c = content(); c.config = { video_mute: false, other: 1 }; c.tracks[0].attribute = 2; c.tracks[0].segments[0].track_attribute = 2; w.add(draft, c);
    const before = w.content();
    const r = await w.call('set_track', { draft, trackIndex: 0, muted: true });
    assert.deepEqual([r.muted, r.changed, r.type], [true, true, 'video']);
    assert.equal((await w.call('set_track', { draft, trackIndex: 0, muted: true })).changed, false);   // no second step
    let n = 0; { const x = await w.call('undo', { draft }); n += x.undone ? 1 : 0; assert.equal((await w.call('undo', { draft })).undone, false); }
    assert.equal(n, 1);
    await w.call('set_track', { draft, trackIndex: 0, muted: true });
    let m = await w.save();
    assert.deepEqual([m.tracks[0].attribute, m.tracks[0].segments[0].track_attribute, m.config.video_mute, m.config.other], [3, 3, true, 1]);   // bit 1 kept
    assert.deepEqual({ ...m, tracks: 0, config: 0 }, { ...before, tracks: 0, config: 0 });
    for (const i of [1, 2, 3]) assert.deepEqual(m.tracks[i], before.tracks[i]);
    await w.call('set_track', { draft, trackIndex: 0, muted: false });
    m = await w.save();
    assert.deepEqual([m.tracks[0].attribute, m.tracks[0].segments[0].track_attribute, m.config.video_mute], [2, 2, false]);
    assert.deepEqual(m, before);
    await w.refuses('set_track', { draft, trackIndex: 0, name: 'Main', muted: true }, /main track \(index 0\) is not renamed/);   // checked before anything is written
    assert.deepEqual(await w.call('undo', { draft }).then(x => x.undone), false);
    const odd = content(); odd.tracks[0].attribute = 5; odd.tracks[0].segments[0].track_attribute = 5; odd.config = { video_mute: true }; w.add('Five', odd);
    await w.call('set_track', { draft: 'Five', trackIndex: 0, muted: false });
    const five = await w.call('save', { draft: 'Five' }).then(() => w.content('Five'));
    assert.deepEqual([five.tracks[0].attribute, five.config.video_mute], [4, false]);
  });

  test('delete_track: a non-main track with attribute 2 can be deleted; the timeline length shrinks; a material named only by a doomed material goes', async t => {
    const w = await setup(t, { style }); const c = content();
    c.tracks[3].attribute = 2; c.tracks[3].segments[0].track_attribute = 2;
    c.tracks[4].segments[0].target_timerange = range(5, 1); c.duration = 6 * US;
    c.materials.speeds.find(x => x.id === 'SPEED-V4').next = 'CHAIN-1'; c.materials.mystery_things.push({ id: 'CHAIN-1', type: 'x' });
    w.add(draft, c); const before = w.content();
    const r = await w.call('delete_track', { draft, trackIndex: 4, confirm: true });
    assert.ok(r.materialsRemoved.speeds === 1 && r.materialsRemoved.mystery_things === 1, JSON.stringify(r.materialsRemoved));
    const d = await w.save();
    assert.equal(d.duration, 3 * US);
    assert.ok(!Object.values(d.materials).flat().some(m => m.id === 'CHAIN-1'));
    assert.deepEqual(orphans(d), orphans(before));
    const w2 = await setup(t, { style }); w2.add(draft, c);
    assert.equal((await w2.call('delete_track', { draft, trackIndex: 3, confirm: true })).deleted.type, 'text');   // attribute 2 is no obstacle
  });

  test('timeline: moves and deletes work on a non-main timeline and leave the main one alone', async t => {
    const w = await setup(t, { style }); w.add(draft, content());
    writeTimeline(w.dir(), style, OTHER_ID, { ...content(), id: OTHER_ID });
    writeIndex(w.dir(), MAIN_ID, [{ id: MAIN_ID, name: 'Timeline 01' }, { id: OTHER_ID, name: 'Timeline 02' }]);
    const main0 = await snap(w);
    await w.call('move_track', { draft, timeline: 'Timeline 02', trackIndex: 2, toIndex: 6 });
    await w.call('set_track', { draft, timeline: OTHER_ID, trackIndex: 1, name: 'Music' });
    await w.call('delete_track', { draft, timeline: OTHER_ID, trackIndex: 7, confirm: true });
    const o = await w.call('read_timeline', { draft, timeline: OTHER_ID });
    assert.equal(o.tracks.length, 7); assert.equal(o.tracks[1].name, 'Music'); assert.equal(o.tracks[6].segments[0].id, 'SEG-TEXT');
    assert.equal(await snap(w), main0);
    await w.refuses('move_track', { draft, timeline: 'Nope', trackIndex: 1, toIndex: 2 }, /no timeline "Nope"/);
  });
});
