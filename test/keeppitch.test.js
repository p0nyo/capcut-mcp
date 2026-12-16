// set_props keepPitch (CC-050): stored as the clip's is_tone_modify, the opposite of keepPitch (UNVERIFIED direction in CapCut).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup, findSegment, segmentsOf, media } from './helpers/harness.js';
import { CapCutDraft } from '../src/core.js';
import { US, sampleContent } from './helpers/fixtures.js';

const draft = 'Sample';
const withSound = path.join(path.dirname(media.video), 'pitch with sound.mp4');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30:duration=4', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=4', '-c:v', 'mpeg4', '-c:a', 'aac', '-shortest', withSound]);
const sound = c => Object.assign(c.materials.videos[0], { path: withSound, has_audio: true });
const pt = (...xy) => xy.map(([x, y]) => ({ x, y }));

for (const style of ['mac', 'windows']) describe(`keepPitch: ${style} project`, () => {
  const mk = async (t, over, opts) => { const w = await setup(t, { style, ...opts }); const c = sampleContent(media); if (over) over(c); w.add(draft, c, opts?.copies ? { copies: true } : undefined); return w; };
  const props = (w, a) => w.call('set_props', { draft, ...a });
  const seg = async (w, id) => (await w.call('read_segment', { draft, segmentId: id })).segment;

  test('video clip: false sets is_tone_modify true, true sets it back; read_segment shows keepPitch', async t => {
    const w = await mk(t);
    assert.equal((await seg(w, 'SEG-VIDEO')).keepPitch, true);
    const r = await props(w, { segmentId: 'SEG-VIDEO', keepPitch: false });
    assert.ok(r.applied.includes('keepPitch'));
    let c = await w.save(); assert.equal(findSegment(c, 'SEG-VIDEO').is_tone_modify, true);
    assert.equal((await seg(w, 'SEG-VIDEO')).keepPitch, false);
    await props(w, { segmentId: 'SEG-VIDEO', keepPitch: true });
    c = await w.save(); assert.equal(findSegment(c, 'SEG-VIDEO').is_tone_modify, false);
    assert.equal((await seg(w, 'SEG-VIDEO')).keepPitch, true);
  });
  test('audio clip: both values; brief read lists keepPitch false only when the pitch follows', async t => {
    const w = await mk(t);
    await props(w, { segmentId: 'SEG-AUDIO', keepPitch: false });
    let c = await w.save(); assert.equal(findSegment(c, 'SEG-AUDIO').is_tone_modify, true);
    const brief = await w.call('read_timeline', { draft });
    assert.ok(JSON.stringify(brief).includes('"keepPitch":false'));
    await props(w, { segmentId: 'SEG-AUDIO', keepPitch: true });
    c = await w.save(); assert.equal(findSegment(c, 'SEG-AUDIO').is_tone_modify, false);
    assert.ok(!JSON.stringify(await w.call('read_timeline', { draft })).includes('keepPitch'));
  });
  test('together with speed in one call: both apply, length follows speed, keepPitch only changes the flag', async t => {
    const w = await mk(t);
    const before = findSegment(await w.save(), 'SEG-VIDEO');
    await props(w, { segmentId: 'SEG-VIDEO', speed: 2, keepPitch: false });
    const c = await w.save(), s = findSegment(c, 'SEG-VIDEO');
    assert.equal(s.speed, 2); assert.equal(s.is_tone_modify, true); assert.equal(s.target_timerange.duration, before.source_timerange.duration / 2);
    assert.equal(c.materials.speeds.find(m => s.extra_material_refs.includes(m.id)).speed, 2);
    await props(w, { segmentId: 'SEG-VIDEO', keepPitch: true });
    const s2 = findSegment(await w.save(), 'SEG-VIDEO'); assert.equal(s2.speed, 2); assert.equal(s2.target_timerange.duration, s.target_timerange.duration);
  });
  test('a speed curve clip takes keepPitch; its curve and length stay', async t => {
    const w = await mk(t);
    await w.call('set_speed_curve', { draft, segmentId: 'SEG-VIDEO', preset: 'bounce', ripple: true });
    const b = findSegment(await w.save(), 'SEG-VIDEO');
    await props(w, { segmentId: 'SEG-VIDEO', keepPitch: false });
    const c = await w.save(), s = findSegment(c, 'SEG-VIDEO');
    assert.equal(s.is_tone_modify, true); assert.deepEqual(s.target_timerange, b.target_timerange); assert.equal(s.speed, b.speed);
    assert.equal(c.materials.speeds.find(m => s.extra_material_refs.includes(m.id)).mode, 1);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });
  test('split carries it to both halves', async t => {
    const w = await mk(t);
    await props(w, { segmentId: 'SEG-VIDEO', keepPitch: false });
    const r = await w.call('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 1 });
    const c = await w.save(), vs = segmentsOf(c).filter(s => c.materials.videos.some(m => m.id === s.material_id && m.id === 'MAT-VIDEO'));
    assert.equal(vs.length, 2); for (const s of vs) assert.equal(s.is_tone_modify, true);
    assert.ok(r);
  });
  test('copy_segments carries it', async t => {
    const w = await mk(t);
    await props(w, { segmentId: 'SEG-AUDIO', keepPitch: false });
    const before = await w.save();
    await w.call('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ['SEG-AUDIO'], atSec: 20 });
    const c = await w.save(), copy = segmentsOf(c).find(s => !findSegment(before, s.id));
    assert.equal(copy.is_tone_modify, true);
  });
  test('detach_audio gives the audio clip the same setting, both values', async t => {
    for (const keep of [false, true]) {
      const w = await mk(t, c => { sound(c); c.tracks[1].segments[0].target_timerange.start = 20 * US; });
      await props(w, { segmentId: 'SEG-VIDEO', speed: 1.5, keepPitch: keep });
      const r = await w.call('detach_audio', { draft, segmentId: 'SEG-VIDEO' });
      const c = await w.save(); assert.equal(findSegment(c, r.segmentId).is_tone_modify, !keep);
      assert.equal(findSegment(c, 'SEG-VIDEO').is_tone_modify, !keep);
      assert.equal((await w.call('validate', { draft })).ok, true);
    }
  });
  test('replace_media keeps it', async t => {
    const w = await mk(t);
    await props(w, { segmentId: 'SEG-VIDEO', keepPitch: false });
    await w.call('replace_media', { draft, segmentId: 'SEG-VIDEO', file: withSound });
    assert.equal(findSegment(await w.save(), 'SEG-VIDEO').is_tone_modify, true);
  });
  test('images, text, bad values and unknown clips are refused; nothing changes and no undo step', async t => {
    const w = await mk(t), disk = w.disk();
    await w.refuses('set_props', { draft, segmentId: 'SEG-IMAGE', keepPitch: false }, /keepPitch only works on video and audio/);
    await w.refuses('set_props', { draft, segmentId: 'SEG-TEXT', keepPitch: true }, /text clip; keepPitch only works/);
    await w.refuses('set_props', { draft, segmentId: 'SEG-VIDEO', keepPitch: 'no' }, /keepPitch/);
    await w.refuses('set_props', { draft, segmentId: 'SEG-VIDEO', keepPitch: 1 }, /keepPitch/);
    await w.refuses('set_props', { draft, segmentId: 'SEG-IMAGE', speed: 2, opacity: 0.5, keepPitch: false }, /keepPitch/);
    await w.refuses('set_props', { draft, segmentId: 'SEG-NOPE', keepPitch: false }, /.+/);
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, undefined);
    assert.deepEqual(w.disk(), disk);
  });
  test('compound clips and clips whose media is not a video or audio material are refused', async t => {
    const w = await mk(t, c => { c.materials.drafts = [{ id: 'COMP-1', type: 'draft' }]; findSegment(c, 'SEG-IMAGE').material_id = 'COMP-1'; findSegment(c, 'SEG-VIDEO').material_id = 'MAT-AUDIO'; });
    await w.refuses('set_props', { draft, segmentId: 'SEG-IMAGE', keepPitch: false }, /compound clip; keepPitch/);
    await w.refuses('set_props', { draft, segmentId: 'SEG-VIDEO', keepPitch: false }, /keepPitch only works/);
  });
  test('read_segment and the brief read show no keepPitch on image and text clips', async t => {
    const w = await mk(t, c => { findSegment(c, 'SEG-IMAGE').is_tone_modify = true; findSegment(c, 'SEG-TEXT').is_tone_modify = true; });
    for (const id of ['SEG-IMAGE', 'SEG-TEXT']) assert.ok(!('keepPitch' in await seg(w, id)));
    assert.ok(!JSON.stringify(await w.call('read_timeline', { draft })).includes('keepPitch'));
  });
  test('a direct setProps call refuses a non-boolean', async t => {
    const d = Object.create(CapCutDraft.prototype); d.content = sampleContent(media);
    for (const v of ['no', 1, {}]) assert.throws(() => d.setProps('SEG-VIDEO', { keepPitch: v }), /keepPitch must be true or false/);
  });
  test('new clips start at the default whatever the first clip says', async t => {
    const w = await mk(t, c => { sound(c); });
    await props(w, { segmentId: 'SEG-VIDEO', keepPitch: false }); await props(w, { segmentId: 'SEG-AUDIO', keepPitch: false });
    const before = await w.save();
    const v = await w.call('add_video', { draft, file: withSound, atSec: 30 }), a = await w.call('add_audio', { draft, file: media.audio, atSec: 40 });
    const c = await w.save();
    for (const r of [v, a]) { const s = segmentsOf(c).find(x => !findSegment(before, x.id) && (x.id === r.segmentId)); assert.ok(s, 'new clip'); assert.equal(s.is_tone_modify, false); }
    assert.equal((await seg(w, v.segmentId)).keepPitch, true);
  });
  test('detach_audio from a clip without the field gives the audio clip false, not the template value', async t => {
    const w = await mk(t, c => { sound(c); c.tracks[1].segments[0].target_timerange.start = 20 * US; delete findSegment(c, 'SEG-VIDEO').is_tone_modify; });
    await props(w, { segmentId: 'SEG-AUDIO', keepPitch: false });   // the audio template says true
    const r = await w.call('detach_audio', { draft, segmentId: 'SEG-VIDEO' });
    assert.equal(findSegment(await w.save(), r.segmentId).is_tone_modify, false);
  });
  test('undo: one step named set_props, back to the file', async t => {
    const w = await mk(t), disk = w.disk();
    await props(w, { segmentId: 'SEG-VIDEO', keepPitch: false });
    const u = await w.call('undo', { draft }); assert.deepEqual([u.undid, u.stepsLeft], ['set_props', 0]);
    assert.deepEqual(w.disk(), disk);
  });
  test('save writes the mirrored copies identically, validate is clean, and it reads back', async t => {
    const w = await mk(t, undefined, { copies: true });
    await props(w, { segmentId: 'SEG-AUDIO', keepPitch: false }); await props(w, { segmentId: 'SEG-VIDEO', speed: 1.5, keepPitch: false });
    await w.save();   // the harness checks every copy is in sync
    const v = await w.call('validate', { draft }); assert.equal(v.ok, true); assert.deepEqual(v.warnings, []);
    assert.equal((await seg(w, 'SEG-AUDIO')).keepPitch, false);
  });
});

describe('keepPitch: tool schema', () => {
  test('set_props lists keepPitch as a boolean', async t => {
    const w = await setup(t);
    const tool = (await w.client.listTools()).tools.find(x => x.name === 'capcut_set_props');
    assert.equal(tool.inputSchema.properties.keepPitch.type, 'boolean');
    assert.match(tool.description, /keepPitch/);
  });
});
