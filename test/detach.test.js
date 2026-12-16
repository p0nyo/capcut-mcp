// capcut_detach_audio (CC-027): the sound of a video clip goes to an audio clip, the video clip is muted.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup, findSegment, findMaterial, segmentsOf, media } from './helpers/harness.js';
import { US, OTHER_ID, MAIN_ID, sampleContent, richContent } from './helpers/fixtures.js';

const draft = 'Sample';
// a 4 s video that has sound (the shared test video has none)
const withSound = path.join(path.dirname(media.video), 'with sound.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=4', '-c:v', 'mpeg4', '-c:a', 'aac', '-shortest', withSound]);

// sampleContent whose video clip (SEG-VIDEO: target 0-2 s, source 0.5-2.5 s) has sound
function content(id = MAIN_ID, over = {}) {
  const c = sampleContent(media, id);
  Object.assign(c.materials.videos[0], { path: withSound, has_audio: true });
  if (over.audioAt !== undefined) c.tracks[1].segments[0].target_timerange.start = over.audioAt * US;   // move the existing audio clip away
  return c;
}
const detach = (w, a = {}) => w.call('detach_audio', { draft, segmentId: 'SEG-VIDEO', ...a });
const audioOf = (c, id) => { const s = findSegment(c, id); return { s, m: findMaterial(c, s.material_id) }; };
const idsIn = c => { const out = []; const walk = v => { if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') { if (typeof v.id === 'string') out.push(v.id); Object.values(v).forEach(walk); } }; walk(c.materials); return out; };

for (const style of ['mac', 'windows']) describe(`detach_audio: ${style} project`, () => {
  test('the sound goes to a new audio track with the same timing and source range; the video is muted; saves synced; validate is clean', async t => {
    const w = await setup(t, { style }); w.add(draft, content());
    const before = w.content();
    const r = await detach(w);
    assert.equal(r.trackCreated, true); assert.equal(r.trackIndex, 3); assert.equal(r.videoVolume, 0);
    const c = await w.save();
    const { s, m } = audioOf(c, r.segmentId);
    assert.equal(c.tracks[3].type, 'audio'); assert.deepEqual(c.tracks[3].segments.map(x => x.id), [r.segmentId]);
    assert.deepEqual(s.target_timerange, { start: 0, duration: 2 * US });
    assert.deepEqual(s.source_timerange, { start: 0.5 * US, duration: 2 * US });
    assert.equal(s.speed, 1); assert.equal(s.volume, 1); assert.equal(s.clip, null); assert.equal(s.track_render_index, 3);
    assert.equal(m.type, 'extract_music'); assert.equal(m.path, withSound);
    assert.equal(c.materials.audios.filter(x => x.id === m.id).length, 1);
    assert.ok(s.extra_material_refs.every(id => findMaterial(c, id)), 'every extra exists');
    const v = findSegment(c, 'SEG-VIDEO'), v0 = findSegment(before, 'SEG-VIDEO');
    assert.equal(v.volume, 0);
    assert.deepEqual({ ...v, volume: 1 }, v0, 'only the volume of the video clip changed');
    assert.deepEqual(c.materials.videos, before.materials.videos);
    assert.equal(new Set(idsIn(c)).size, idsIn(c).length, 'no duplicate ids');
    const val = await w.call('validate', { draft });
    assert.deepEqual(val.issues, []); assert.deepEqual(val.warnings.filter(x => !/render_index/.test(x)), []);
    assert.equal(c.duration, before.duration);
  });

  test('a free audio track is used and nothing is put on top of another clip', async t => {
    const w = await setup(t, { style }); w.add(draft, content(MAIN_ID, { audioAt: 5 }));
    const r = await detach(w);
    assert.equal(r.trackCreated, false); assert.equal(r.trackIndex, 1);
    const c = await w.save();
    assert.deepEqual(c.tracks[1].segments.map(x => x.id), [r.segmentId, 'SEG-AUDIO']);
    assert.equal(c.tracks.length, 3);
  });

  test('speed, trimmed source, volume, speed material and fade are carried; the video keeps its picture and group', async t => {
    const w = await setup(t, { style }); const c0 = richContent(media);
    Object.assign(c0.materials.videos[0], { path: withSound, has_audio: true });
    const v = c0.tracks[0].segments[0]; v.volume = 0.5; v.extra_material_refs = ['SPEED-VIDEO', 'CANVAS-VIDEO', 'FADE-1', 'FX-SHARP']; v.group_id = 'GRP';
    v.source_timerange = { start: 0.5 * US, duration: 3 * US }; v.target_timerange = { start: 0.25 * US, duration: 1.5 * US };   // speed 2
    c0.group_container = { groups: [{ id: 'GRP', group_members: ['SEG-VIDEO', 'SEG-TEXT'] }] }; c0.tracks[2].segments[0].group_id = 'GRP';
    c0.tracks[1].segments[0].target_timerange.start = 9 * US;
    v.common_keyframes.push({ property_type: 'KFTypeVolume', keyframe_list: [{ time_offset: 0, values: [0.2] }, { time_offset: 1 * US, values: [0.9] }] });
    w.add(draft, c0);
    const r = await detach(w);
    assert.equal(r.speed, 2); assert.equal(r.fadeCopied, true); assert.equal(r.volumeKeyframesMoved, 2);
    assert.match(JSON.stringify(r.warnings), /picture keyframes/);
    const c = await w.save();
    const { s } = audioOf(c, r.segmentId), vv = findSegment(c, 'SEG-VIDEO');
    assert.equal(s.speed, 2); assert.equal(s.volume, 0.5);
    assert.deepEqual(s.target_timerange, v.target_timerange); assert.deepEqual(s.source_timerange, v.source_timerange);
    const sp = s.extra_material_refs.map(id => findMaterial(c, id)).find(m => m.type === 'speed');
    assert.equal(sp.speed, 2); assert.notEqual(sp.id, 'SPEED-VIDEO');
    const fade = s.extra_material_refs.map(id => findMaterial(c, id)).find(m => m.type === 'audio_fade');
    assert.equal(fade.fade_in_duration, 0.5 * US); assert.notEqual(fade.id, 'FADE-1');
    assert.ok(findMaterial(c, 'FADE-1') && vv.extra_material_refs.includes('FADE-1'), 'the video keeps its own fade');
    assert.deepEqual(s.common_keyframes.map(g => g.property_type), ['KFTypeVolume']);
    assert.deepEqual(s.common_keyframes[0].keyframe_list.map(p => p.values[0]), [0.2, 0.9]);
    assert.ok(!vv.common_keyframes.some(g => g.property_type === 'KFTypeVolume') && vv.common_keyframes.length === 3, 'volume keyframes left the video, picture keyframes stayed');
    assert.equal(vv.volume, 0); assert.equal(vv.group_id, 'GRP'); assert.equal(s.group_id, '');
    assert.deepEqual(c.group_container.groups[0].group_members, ['SEG-VIDEO', 'SEG-TEXT']);
    assert.deepEqual(vv.clip, v.clip); assert.deepEqual(vv.target_timerange, v.target_timerange);
    assert.deepEqual((await w.call('validate', { draft })).issues, []);
  });

  test('refusals change nothing: silent video (flag and file), image, text, audio, compound, reversed, unknown id', async t => {
    const w = await setup(t, { style });
    const flag = content(); flag.materials.videos[0].has_audio = false;
    const silentFile = content(); silentFile.materials.videos[0] = { ...silentFile.materials.videos[0], path: media.video, has_audio: undefined }; delete silentFile.materials.videos[0].has_audio;
    const rev = content(); rev.tracks[0].segments[0].reverse = true;
    const comp = content(); comp.tracks[0].segments[0].raw_segment_id = 'RAW';
    const cases = [[flag, 'SEG-VIDEO', /no audio stream/], [silentFile, 'SEG-VIDEO', /no audio stream \(checked the file\)/], [content(), 'SEG-IMAGE', /image/], [content(), 'SEG-TEXT', /text track/],
      [content(), 'SEG-AUDIO', /audio track/], [rev, 'SEG-VIDEO', /reversed/], [comp, 'SEG-VIDEO', /compound/], [content(), 'NOPE', /not found/]];
    for (const [c, id, re] of cases) {
      w.add(draft, c, {}); const disk = w.disk();
      await w.refuses('detach_audio', { draft, segmentId: id }, re);
      assert.deepEqual(w.disk(), disk);
      assert.equal((await w.call('undo', { draft })).undone, false, 'a refusal leaves no undo step');
      await w.call('discard', { draft });
    }
  });

  test('dryRun reports the result and changes nothing, not even the session', async t => {
    const w = await setup(t, { style }); w.add(draft, content());
    const disk = w.disk(), before = JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' }));
    const r = await detach(w, { dryRun: true });
    assert.equal(r.dryRun, true); assert.equal(r.trackCreated, true);
    assert.equal(JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' })), before);
    assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('undo', { draft })).undone, false);
    const real = await detach(w);
    assert.equal(real.trackIndex, r.trackIndex); assert.equal(real.durSec, r.durSec);
  });

  test('one undo step restores the session exactly; a second detach warns that it was detached already', async t => {
    const w = await setup(t, { style }); w.add(draft, content());
    const start = JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' }));
    await detach(w);
    const again = await detach(w);
    assert.match(JSON.stringify(again.warnings), /sound may already be detached/);
    const u1 = await w.call('undo', { draft }); assert.equal(u1.undid, 'detach_audio'); assert.equal(u1.stepsLeft, 1);
    const u2 = await w.call('undo', { draft }); assert.equal(u2.stepsLeft, 0); assert.equal(u2.unsavedEdits, false);
    assert.equal(JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' })), start);
  });

  test('muted audio tracks are skipped; an earlier clip that does not overlap does not block reuse of a free track', async t => {
    const w = await setup(t, { style }); const c0 = content(MAIN_ID, { audioAt: 5 });
    const track = c0.tracks[1], early = JSON.parse(JSON.stringify(track.segments[0]));
    early.id = 'SEG-EARLY'; early.target_timerange = { start: 0, duration: 1 * US }; early.source_timerange = { start: 0, duration: 1 * US };
    early.target_timerange.start = 2.5 * US;   // after the video clip (0-2 s): free for the span, but listed before the later clip
    track.segments.unshift(early);
    track.segments[1].target_timerange.start = 6 * US;
    const muted = JSON.parse(JSON.stringify(track)); muted.id = 'TRACK-MUTED'; muted.attribute = 1; muted.segments = [];
    c0.tracks.splice(1, 0, muted);   // a free but muted audio track comes first
    w.add(draft, c0);
    const r = await detach(w);
    assert.equal(r.trackCreated, false); assert.equal(r.trackIndex, 2, 'the muted track at index 1 is skipped');
    const c = await w.save();
    assert.equal(c.tracks[1].segments.length, 0);
    assert.deepEqual(c.tracks[2].segments.map(x => x.id), [r.segmentId, 'SEG-EARLY', 'SEG-AUDIO']);
    // only a muted audio track exists: a new one is made
    const w2 = await setup(t, { style }); const c2 = content(); c2.tracks[1].attribute = 1; c2.tracks[1].segments[0].target_timerange.start = 5 * US;
    w2.add(draft, c2);
    assert.equal((await detach(w2)).trackCreated, true);
  });

  test('an audio clip that ended before the video clip starts does not block the track', async t => {
    const w = await setup(t, { style }); const c0 = content();
    c0.tracks[0].segments[0].target_timerange.start = 3 * US; c0.duration = 5 * US;
    c0.tracks[1].segments[0].target_timerange = { start: 0, duration: 1 * US };
    w.add(draft, c0);
    const r = await detach(w);
    assert.equal(r.trackCreated, false); assert.equal(r.trackIndex, 1);
  });

  test('a muted video track is refused (main by attribute and by config.video_mute, other video track by attribute)', async t => {
    for (const make of [c => { c.tracks[0].attribute = 1; }, c => { c.config = { video_mute: true }; }, c => {
      const second = JSON.parse(JSON.stringify(c.tracks[0])); second.id = 'TRACK-V2'; second.attribute = 1; second.flag = 2;
      second.segments = [JSON.parse(JSON.stringify(c.tracks[0].segments[0]))]; second.segments[0].id = 'SEG-V2'; second.segments[0].target_timerange.start = 6 * US; c.tracks.push(second); c.__id = 'SEG-V2';
    }]) {
      const w = await setup(t, { style }), c = content(); make(c); const id = c.__id || 'SEG-VIDEO'; delete c.__id;
      w.add(draft, c); const disk = w.disk();
      await w.refuses('detach_audio', { draft, segmentId: id }, /muted video track/);
      assert.deepEqual(w.disk(), disk);
      assert.equal((await w.call('undo', { draft })).undone, false);
    }
    // an unmuted second video track works
    const w = await setup(t, { style }), c = content(); const second = JSON.parse(JSON.stringify(c.tracks[0])); second.id = 'TRACK-V2'; second.attribute = 0; second.flag = 2;
    second.segments = [JSON.parse(JSON.stringify(c.tracks[0].segments[0]))]; second.segments[0].id = 'SEG-V2'; second.segments[0].target_timerange.start = 6 * US; c.tracks.push(second);
    w.add(draft, c); assert.equal((await w.call('detach_audio', { draft, segmentId: 'SEG-V2' })).videoVolume, 0);
  });

  test('keyframes of the new clip get new ids, two fades are refused, and a stale project length is repaired', async t => {
    const w = await setup(t, { style }); const c0 = content();
    const v = c0.tracks[0].segments[0];
    v.common_keyframes = [{ id: 'KG-OLD', property_type: 'KFTypeVolume', keyframe_list: [{ id: 'KP-OLD-1', time_offset: 0, values: [0.2] }, { id: 'KP-OLD-2', time_offset: US, values: [0.9] }] }];
    c0.duration = 1 * US;   // shorter than the clip: the length must cover the new clip too
    w.add(draft, c0);
    const r = await detach(w);
    const c = await w.save();
    const g = findSegment(c, r.segmentId).common_keyframes[0];
    for (const id of [g.id, ...g.keyframe_list.map(p => p.id)]) assert.ok(id && !/-OLD/.test(id), 'fresh id');
    assert.equal(new Set([g.id, ...g.keyframe_list.map(p => p.id)]).size, 3);
    assert.equal(c.duration, 2 * US);
    const w2 = await setup(t, { style }); const c2 = content();
    c2.materials.audio_fades = [{ id: 'F1', type: 'audio_fade', fade_in_duration: 1, fade_out_duration: 0 }, { id: 'F2', type: 'audio_fade', fade_in_duration: 2, fade_out_duration: 0 }];
    c2.tracks[0].segments[0].extra_material_refs.push('F1', 'F2'); w2.add(draft, c2);
    await w2.refuses('detach_audio', { draft, segmentId: 'SEG-VIDEO' }, /2 fades/);
  });

  test('another timeline: only that timeline changes', async t => {
    const w = await setup(t, { style, copies: true });
    w.add(draft, content(), { copies: true });
    const otherId = (await w.call('list_timelines', { draft })).timelines.find(x => !x.main).id;
    const mainBefore = JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' }));
    const r = await w.call('detach_audio', { draft, timeline: otherId, segmentId: 'SEG-VIDEO' });
    assert.equal(r.trackCreated, true);
    assert.equal(JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' })), mainBefore);
    const o = await w.call('read_timeline', { draft, timeline: otherId, detail: 'full' });
    assert.equal(o.tracks.filter(x => x.type === 'audio').length, 2);
    assert.equal(o.tracks.flatMap(x => x.segments).find(s => s.id === 'SEG-VIDEO').volume, 0);
    await w.call('undo', { draft, timeline: otherId });
    assert.equal(JSON.stringify(await w.call('read_timeline', { draft, timeline: otherId, detail: 'full' })).includes(r.segmentId), false);
  });
});
