// capcut_copy_segments (CC-021): copy whole clips with their extras, within a timeline, between timelines and between projects.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setup, findSegment, findMaterial, segmentsOf, media } from './helpers/harness.js';
import { US, OTHER_ID, MAIN_ID, richContent, assetContent, blankContent, sampleContent } from './helpers/fixtures.js';
import { unreferencedMaterials, findReferences } from '../src/core.js';

const draft = 'Sample';
const copy = (w, a) => w.call('copy_segments', { fromDraft: draft, toDraft: draft, ...a });
const allMaterials = c => Object.entries(c.materials).flatMap(([key, l]) => (Array.isArray(l) ? l.map(m => ({ key, m })) : []));
const idsOf = c => new Set(allMaterials(c).map(x => x.m.id));
const strings = (v, out = new Set()) => { if (typeof v === 'string') out.add(v); else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out); return out; };
// the copy of a clip equals the original once ids are mapped back (main material and extras line up by position)
function assertTwin(before, after, origId, copyId) {
  const o = findSegment(before, origId), n = findSegment(after, copyId);
  const map = new Map([[n.material_id, o.material_id]]);
  const live = n.extra_material_refs;
  const origLive = o.extra_material_refs.filter(id => idsOf(before).has(id));
  assert.equal(live.length, origLive.length, 'one new extra per original extra');
  live.forEach((id, i) => map.set(id, origLive[i]));
  const back = s => JSON.parse(JSON.stringify(s), (k, v) => (typeof v === 'string' && map.has(v) ? map.get(v) : v));
  const strip = seg => { const { id, material_id, extra_material_refs, target_timerange, render_index, track_render_index, common_keyframes, ...rest } = seg; return rest; };
  assert.deepEqual(back(strip(n)), strip(o), 'clip fields are copied as they are');
  assert.equal(n.target_timerange.duration, o.target_timerange.duration);
  assert.deepEqual(n.source_timerange, o.source_timerange);
  const kf = s => (s.common_keyframes || []).map(g => ({ t: g.property_type, p: g.keyframe_list.map(({ id, ...p }) => p) }));
  assert.deepEqual(kf(n), kf(o), 'keyframes are the same relative to the clip');
  for (const [nid, oid] of map) {
    const nm = allMaterials(after).filter(x => x.m.id === nid), om = allMaterials(before).filter(x => x.m.id === oid);
    assert.equal(nm.length, om.length, `material ${oid} kept its number of definitions`);
    const nokf = m => { const c = JSON.parse(JSON.stringify(m)); for (const g of c.common_keyframes || []) { delete g.id; for (const p of g.keyframe_list || []) delete p.id; } return c; };
    nm.forEach((x, i) => { assert.equal(x.key, om[i].key); assert.deepEqual(nokf(back(x.m)), nokf(om[i].m), `material ${oid} is copied unchanged`); });
  }
  return map;
}
// nothing the copy owns is named by the original, and the other way round
function assertIndependent(before, after, mapped) {
  const origIds = idsOf(before), copyIds = new Set([...mapped.keys()]);
  for (const { m } of allMaterials(after)) if (copyIds.has(m.id)) assert.ok(!origIds.has(m.id), `${m.id} is new`);
  for (const [nid] of mapped) { const refs = findReferences(after, nid); assert.ok(refs.length > 0, `${nid} is used`); }
}
const invariants = (c, w) => {
  assert.deepEqual(unreferencedMaterials(c).filter(x => !unreferencedMaterials(w.before).some(y => y.id === x.id)), [], 'no orphans');
};

for (const style of ['mac', 'windows']) describe(`copy_segments: ${style} project`, () => {
  test('a whole selection is copied within the timeline: after the selection by default, layout and spacing kept, nothing shared', async t => {
    const w = await setup(t, { style });
    const c0 = richContent(media);
    c0.tracks[0].segments[0].common_keyframes.forEach((g, i) => { g.id = `KG-${i}`; g.keyframe_list.forEach((p, j) => { p.id = `KP-${i}-${j}`; }); });
    w.add(draft, c0);
    const before = w.content();
    const ids = ['SEG-VIDEO', 'SEG-IMAGE', 'SEG-AUDIO', 'SEG-TEXT'];
    const r = await copy(w, { segmentIds: ids });
    assert.equal(r.atSec, 3); assert.deepEqual(r.tracksCreated, []);
    assert.equal(r.copied.length, 4);
    assert.match(JSON.stringify(r.warnings), /GONE-1/);
    const c = await w.save();
    assert.equal(segmentsOf(c).length, segmentsOf(before).length + 4);
    const maps = r.copied.map(x => assertTwin(before, c, x.from, x.to));
    maps.forEach(m => assertIndependent(before, c, m));
    const ts = Object.fromEntries(r.copied.map(x => [x.from, findSegment(c, x.to)]));
    assert.equal(ts['SEG-VIDEO'].target_timerange.start, 3 * US); assert.equal(ts['SEG-IMAGE'].target_timerange.start, 5 * US);
    assert.equal(ts['SEG-AUDIO'].target_timerange.start, 3 * US); assert.equal(ts['SEG-TEXT'].target_timerange.start, 3.5 * US);
    // same tracks as the originals (free there), appended in time order
    for (const [i, tr] of c.tracks.entries()) assert.equal(tr.segments.length, before.tracks[i].segments.length * 2);
    assert.equal(c.tracks.length, before.tracks.length);
    // the media is cloned with the same path; the originals are untouched
    const v = findMaterial(c, ts['SEG-VIDEO'].material_id), v0 = findMaterial(before, 'MAT-VIDEO');
    assert.notEqual(v.id, 'MAT-VIDEO'); assert.equal(v.path, v0.path);
    for (const s of segmentsOf(before)) assert.deepEqual(findSegment(c, s.id), s, `${s.id} is unchanged`);
    for (const { m } of allMaterials(before)) assert.deepEqual(findMaterial(c, m.id), m);
    assert.equal(c.duration, 6 * US);
    assert.equal((await w.call('validate', { draft })).ok, true);
    assert.deepEqual(unreferencedMaterials(c), unreferencedMaterials(before));   // the fixture's own unused materials only
    // keyframe ids are new, speed and source range as they were
    const kids = s => (s.common_keyframes || []).flatMap(g => [g.id, ...g.keyframe_list.map(p => p.id)]).filter(Boolean);
    const orig = findSegment(c, 'SEG-VIDEO'); assert.equal(ts['SEG-VIDEO'].speed, 2);
    assert.ok(kids(orig).length >= 5); assert.equal(kids(ts['SEG-VIDEO']).length, kids(orig).length);
    assert.deepEqual(kids(orig).filter(i => kids(ts['SEG-VIDEO']).includes(i)), []);
    assert.equal(findSegment(c, 'SEG-VIDEO').target_timerange.start, 0);
  });

  test('atSec puts the earliest clip there and keeps the distance between clips; one undo step restores everything', async t => {
    const w = await setup(t, { style });
    w.add(draft, richContent(media));
    const snap = JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' }));
    const r = await copy(w, { segmentIds: ['SEG-AUDIO', 'SEG-TEXT'], atSec: 10 });
    assert.deepEqual(r.copied.map(x => x.atSec), [10, 10.5]);
    const t2 = await w.call('read_timeline', { draft });
    assert.equal(t2.durationSec, 13);
    const u = await w.call('undo', { draft }); assert.equal(u.undone, true); assert.equal(u.unsavedEdits, false);
    assert.equal(JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' })), snap);
    await w.call('undo', { draft }).then(x => assert.equal(x.undone, false));
  });

  test('a busy track gets a new track of the same type; an explicit busy track is refused and nothing changes', async t => {
    const w = await setup(t, { style });
    w.add(draft, richContent(media));
    const snap = JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' }));
    await w.refuses('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ['SEG-VIDEO'], atSec: 0.5, toTrackIndex: 0 }, /overlap/);
    assert.equal(JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' })), snap);
    const r = await copy(w, { segmentIds: ['SEG-VIDEO'], atSec: 0.5 });
    assert.deepEqual(r.tracksCreated, [{ index: 3, type: 'video' }]);
    const c = await w.save();
    assert.equal(c.tracks[3].type, 'video'); assert.equal(c.tracks[3].segments.length, 1);
    assert.equal(c.tracks[3].attribute, 0); assert.notEqual(c.tracks[3].id, c.tracks[0].id);
    assert.equal(c.tracks[3].segments[0].track_render_index, 3);
    assert.equal((await w.call('validate', { draft })).ok, true);
    // an explicit free track of the right type works, a wrong type or several source tracks do not
    await w.refuses('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ['SEG-VIDEO'], atSec: 20, toTrackIndex: 1 }, /audio track/);
    await w.refuses('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ['SEG-VIDEO', 'SEG-AUDIO'], atSec: 20, toTrackIndex: 0 }, /one track/);
    await w.refuses('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ['SEG-VIDEO'], atSec: 20, toTrackIndex: 9 }, /no track at index 9/);
    const ok = await copy(w, { segmentIds: ['SEG-VIDEO'], atSec: 20, toTrackIndex: 3 });
    assert.equal(ok.copied[0].trackIndex, 3);
  });

  test('editing the copy leaves the original alone (props, text, keyframes, fade, extras)', async t => {
    const w = await setup(t, { style });
    const c0 = richContent(media);
    c0.materials.videos[0].audio_fade = { ...c0.materials.audio_fades[0] };   // CapCut keeps a full copy of the fade in the media material
    c0.tracks[0].segments[0].extra_material_refs.push('FADE-1');
    c0.tracks[1].segments[0].extra_material_refs = ['SPEED-AUDIO', 'BEATS-AUDIO'];
    w.add(draft, c0);
    const before = w.content();
    const r = await copy(w, { segmentIds: ['SEG-VIDEO', 'SEG-TEXT'], atSec: 30 });
    const [v, tx] = r.copied.map(x => x.to);
    const mid = await w.save();
    // the embedded fade of the copied media names the copy's own fade
    const nv = findSegment(mid, v), nm = findMaterial(mid, nv.material_id);
    const fadeId = nv.extra_material_refs.find(id => mid.materials.audio_fades.some(f => f.id === id));
    assert.ok(fadeId && fadeId !== 'FADE-1'); assert.equal(nm.audio_fade.id, fadeId);
    assert.equal(findMaterial(mid, 'MAT-VIDEO').audio_fade.id, 'FADE-1');
    // edit the copy in every way
    await w.call('set_props', { draft, segmentId: v, scale: 3, posX: 0.7, volume: 0.1, speed: 1 });
    await w.call('set_fade', { draft, segmentId: v, inSec: 0.1, outSec: 0.2 });
    await w.call('set_keyframes', { draft, segmentId: v, property: 'opacity', points: [{ timeSec: 0, value: 0 }, { timeSec: 1, value: 1 }] });
    await w.call('edit_text', { draft, segmentId: tx, text: 'Changed text' });
    const after = await w.save();
    for (const s of segmentsOf(before)) assert.deepEqual(findSegment(after, s.id), s, `${s.id} is unchanged`);
    for (const { m } of allMaterials(before)) assert.deepEqual(findMaterial(after, m.id), m, `${m.id} is unchanged`);
    assert.notDeepEqual(findSegment(after, v).clip, findSegment(before, 'SEG-VIDEO').clip);
    assert.match(findMaterial(after, findSegment(after, tx).material_id).content, /Changed text/);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('every kind of clip with its extras: text effect pair, shape, effect clip data; sticker and compound clips are refused', async t => {
    const w = await setup(t, { style });
    const c0 = assetContent(media);
    w.add(draft, c0);
    const before = w.content();
    await w.refuses('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ['SEG-STICKER'] }, /materials\.stickers.*not verified/);
    const r = await copy(w, { segmentIds: ['SEG-TEXT', 'SEG-VIDEO', 'SEG-SHAPE', 'SEG-SOUND'], atSec: 40 });
    const c = await w.save();
    const maps = r.copied.map(x => assertTwin(before, c, x.from, x.to));
    maps.forEach(m => assertIndependent(before, c, m));
    const text = findSegment(c, r.copied.find(x => x.from === 'SEG-TEXT').to);
    const pair = text.extra_material_refs.filter(id => c.materials.effects.some(e => e.id === id));
    assert.equal(pair.length, 2); assert.equal(pair[0], pair[1], 'the text effect is still listed twice under one id');
    assert.equal(c.materials.effects.filter(e => e.id === pair[0]).length, 2, 'and stored as a pair');
    assert.notEqual(pair[0], 'FX-TEXT');
    assert.equal(c.materials.shapes.length, 2); assert.equal(c.tracks.find(tr => tr.type === 'sticker').segments.length, 2);
    assert.equal((await w.call('validate', { draft })).ok, true);
    assert.deepEqual(w.content().materials.stickers, before.materials.stickers);
  });

  test('refusals change nothing: unknown or repeated ids, compound, text template, other kinds, bad times', async t => {
    const w = await setup(t, { style });
    const c0 = richContent(media);
    c0.materials.drafts = [{ id: 'COMBO', type: 'combination', name: 'Compound' }];
    c0.tracks[0].segments[1].extra_material_refs.push('COMBO');
    c0.materials.texts.push({ id: 'MAT-TPL', type: 'text', content: '{"text":"a","styles":[]}', combo_info: { text_templates: [{ id: 'tpl' }] } });
    c0.tracks[2].segments.push({ ...c0.tracks[2].segments[0], id: 'SEG-TPL', material_id: 'MAT-TPL', extra_material_refs: [], target_timerange: { start: 5 * US, duration: US } });
    c0.tracks.push({ id: 'TRACK-F', type: 'filter', attribute: 0, flag: 0, is_default_name: true, name: '', segments: [{ ...c0.tracks[2].segments[0], id: 'SEG-F', material_id: 'MAT-TEXT', extra_material_refs: [], target_timerange: { start: 8 * US, duration: US } }] });
    c0.tracks[0].segments.push({ ...c0.tracks[0].segments[0], id: 'SEG-RAW', raw_segment_id: 'something', extra_material_refs: [], target_timerange: { start: 9 * US, duration: US } });
    w.add(draft, c0);
    const snap = JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' }));
    const no = async (ids, re, more = {}) => { await w.refuses('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ids, ...more }, re); assert.equal(JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' })), snap); };
    await no(['NOPE'], /segment not found: NOPE/);
    await no(['SEG-VIDEO', 'NOPE', 'NOPE2'], /NOPE, NOPE2/);
    await no(['SEG-VIDEO', 'SEG-VIDEO'], /listed twice/);
    await no([], /./);
    await no(['SEG-IMAGE'], /compound/);
    await no(['SEG-RAW'], /compound/);
    await no(['SEG-TPL'], /text template/);
    await no(['SEG-F'], /filter-track.*not verified/);
    await no(['SEG-VIDEO'], /negative|zero|>=|least/, { atSec: -1 });
    if (style === 'mac') await no(['SEG-VIDEO'], /timeline/i, { toTimeline: 'nonexistent-timeline' });
    await w.refuses('copy_segments', { fromDraft: draft, toDraft: 'NoSuchProject', segmentIds: ['SEG-VIDEO'] }, /./);
    await w.refuses('copy_segments', { fromDraft: 'NoSuchProject', toDraft: draft, segmentIds: ['SEG-VIDEO'] }, /./);
  });

  test('between projects: materials land in the target with new ids and the same paths; the source stays byte-equal', async t => {
    const w = await setup(t, { style });
    w.add(draft, richContent(media));
    const target = blankContent(); target.canvas_config = { ratio: '16:9', width: 1920, height: 1080 };
    w.add('Other', target);
    const srcBefore = Object.fromEntries(Object.entries(w.disk()).filter(([f]) => f.startsWith(draft + '/')));
    const before = w.content(draft);
    const targetBefore = w.content('Other');
    const r = await w.call('copy_segments', { fromDraft: draft, toDraft: 'Other', segmentIds: ['SEG-VIDEO', 'SEG-IMAGE', 'SEG-AUDIO', 'SEG-TEXT'], atSec: 1 });
    assert.match(JSON.stringify(r.warnings), /canvas differs/);
    // layout: both video clips share the empty video track, audio and text each get a new track, in source order
    assert.deepEqual(r.tracksCreated.map(x => x.type), ['audio', 'text']);
    assert.deepEqual(r.copied.map(x => [x.from, x.trackIndex, x.atSec]), [['SEG-VIDEO', 0, 1], ['SEG-IMAGE', 0, 3], ['SEG-AUDIO', 1, 1], ['SEG-TEXT', 2, 1.5]]);
    assert.equal(w.content('Other').tracks.length, 1, 'nothing is written before saving');
    await w.call('save', { draft: 'Other' });
    const c = w.content('Other');
    const maps = r.copied.map(x => assertTwin(before, c, x.from, x.to));
    for (const m of maps) for (const [nid] of m) assert.ok(findReferences(c, nid).length > 0);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal(c.tracks[0].id, targetBefore.tracks[0].id);
    assert.equal(c.duration, 4 * US);
    assert.equal(c.materials.videos.length, 2); assert.equal(c.materials.videos[0].path, before.materials.videos[0].path);
    // the target's own data is kept, and the source project did not change at all
    assert.deepEqual({ ...c, tracks: undefined, materials: undefined, duration: 0 }, { ...targetBefore, tracks: undefined, materials: undefined, duration: 0 });
    const srcAfter = Object.fromEntries(Object.entries(w.disk()).filter(([f]) => f.startsWith(draft + '/')));
    assert.deepEqual(srcAfter, srcBefore);
    assert.equal((await w.call('validate', { draft: 'Other' })).ok, true);
    // the copy can be edited without touching the source
    await w.call('set_props', { draft: 'Other', segmentId: r.copied[0].to, scale: 2 });
    assert.equal((await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' })).segment.clip.scaleX, 1.5);
  });

  test('into a project that has a free track of the type it is used; a track already taken is not shared by two source tracks', async t => {
    const w = await setup(t, { style });
    w.add(draft, richContent(media));
    const other = sampleContent(media); other.id = MAIN_ID; other.future_setting = 'x';
    w.add('Other', other);
    // Other has a video track with clips 0-3 s: a copy at 5 s fits there; a copy at 1 s does not and gets a new track
    const r1 = await w.call('copy_segments', { fromDraft: draft, toDraft: 'Other', segmentIds: ['SEG-VIDEO'], atSec: 5 });
    assert.equal(r1.copied[0].trackIndex, 0); assert.deepEqual(r1.tracksCreated, []);
    const r2 = await w.call('copy_segments', { fromDraft: draft, toDraft: 'Other', segmentIds: ['SEG-VIDEO', 'SEG-IMAGE'], atSec: 10 });
    assert.equal(r2.copied[0].trackIndex, 0);
    const r3 = await w.call('copy_segments', { fromDraft: draft, toDraft: 'Other', segmentIds: ['SEG-VIDEO'], atSec: 1 });
    assert.equal(r3.tracksCreated.length, 1);
    await w.call('save', { draft: 'Other' });
    assert.equal((await w.call('validate', { draft: 'Other' })).ok, true);
    assert.deepEqual(unreferencedMaterials(w.content('Other')).map(x => x.id).sort(), unreferencedMaterials(sampleContent(media)).map(x => x.id).sort());
  });

  test('another timeline of the same project is a source like any other; the source timeline is not changed', async t => {
    const w = await setup(t, { style, copies: true });
    const other = sampleContent(media, OTHER_ID); other.future_setting = 'other timeline';
    other.tracks[0].segments[0].target_timerange.start = 7 * US;
    w.add(draft, sampleContent(media), { copies: true });
    const timelines = (await w.call('list_timelines', { draft })).timelines;
    const otherId = timelines.find(x => !x.main).id;
    const fromBefore = JSON.stringify(await w.call('read_timeline', { draft, timeline: otherId, detail: 'full' }));
    const r = await w.call('copy_segments', { fromDraft: draft, fromTimeline: otherId, toDraft: draft, segmentIds: ['SEG-VIDEO', 'SEG-TEXT'], atSec: 6 });
    assert.deepEqual(r.copied.map(x => x.atSec), [6, 6.5]);
    assert.equal(JSON.stringify(await w.call('read_timeline', { draft, timeline: otherId, detail: 'full' })), fromBefore);
    const saved = await w.save();
    assert.equal(segmentsOf(saved).length, 6);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });
});

test('copy_segments: real-looking edge cases keep their data (speed, groups, shared extras, unsorted track, render layers)', async t => {
  const w = await setup(t, { style: 'mac' });
  const c0 = richContent(media);
  c0.tracks[2].segments[0].group_id = 'GROUP-1';
  c0.tracks[2].segments.push({ ...c0.tracks[2].segments[0], id: 'SEG-TEXT-2', target_timerange: { start: 2 * US, duration: US }, extra_material_refs: ['ANIM-TEXT'], render_index: 3 });
  c0.tracks[0].segments.reverse();   // a track that is not in time order stays as it is, copies are appended
  w.add(draft, c0);
  const before = w.content();
  const r = await copy(w, { segmentIds: ['SEG-TEXT', 'SEG-TEXT-2'], atSec: 20 });
  const c = await w.save();
  const [a, b] = r.copied.map(x => findSegment(c, x.to));
  assert.equal(a.group_id, ''); assert.equal(b.group_id, '');
  assert.equal(findSegment(c, 'SEG-TEXT').group_id, 'GROUP-1');
  assert.notEqual(a.extra_material_refs[0], b.extra_material_refs[0], 'an extra the originals shared is not shared by the copies');
  assert.equal(findMaterial(c, a.extra_material_refs[0]).type, 'sticker_animation');
  // no two overlapping clips share a layer
  assert.equal((await w.call('validate', { draft })).ok, true);
  // the unsorted video track keeps its order
  const sp = await copy(w, { segmentIds: ['SEG-VIDEO'], atSec: 30 });
  const c2 = await w.save();
  assert.deepEqual(c2.tracks[0].segments.slice(0, 2).map(s => s.id), before.tracks[0].segments.map(s => s.id));
  assert.equal(findSegment(c2, sp.copied[0].to).speed, 2);
  assert.equal(findMaterial(c2, findSegment(c2, sp.copied[0].to).extra_material_refs[0]).speed, 2);
  // an effect-track clip: its main material is a video effect
  const e = JSON.parse(JSON.stringify(c2));
  e.materials.video_effects = [{ id: 'VFX-MAIN', effect_id: '9', name: 'Invented Glow', type: 'video_effect', bind_segment_id: '', adjust_params: [{ name: 'a', value: 1 }], common_keyframes: [{ id: 'VK', keyframe_list: [{ id: 'VKP', time_offset: 0 }] }] }];
  e.tracks.push({ id: 'TRACK-FX', type: 'effect', attribute: 0, flag: 0, is_default_name: true, name: '', segments: [{ id: 'SEG-FX', material_id: 'VFX-MAIN', extra_material_refs: [], speed: 1, volume: 1, visible: true, clip: null, common_keyframes: [], target_timerange: { start: 4 * US, duration: US }, source_timerange: null, render_index: 11000, track_render_index: 3 }] });
  w.add(draft, e);
  const before2 = w.content();
  const fx = await copy(w, { segmentIds: ['SEG-FX'], atSec: 8 });
  const c3 = await w.save();
  assertTwin(before2, c3, 'SEG-FX', fx.copied[0].to);
  assert.equal(c3.tracks.at(-1).type, 'effect'); assert.equal(c3.tracks.at(-1).segments[0].render_index, 11000);
  const vm = findMaterial(c3, findSegment(c3, fx.copied[0].to).material_id);
  assert.notEqual(vm.common_keyframes[0].id, 'VK'); assert.notEqual(vm.common_keyframes[0].keyframe_list[0].id, 'VKP');
  // a clip bound to another clip is refused
  e.materials.video_effects[0].bind_segment_id = 'SEG-VIDEO'; w.add(draft, e);
  await w.refuses('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ['SEG-FX'] }, /bind_segment_id/);

  // a repeated id in the project (a fault CapCut itself can leave) is not repeated in the copy; a source track's flags are not carried to a new track
  const f = JSON.parse(JSON.stringify(c2));
  f.materials.videos.push(JSON.parse(JSON.stringify(f.materials.videos[0])));   // two identical materials with one id
  f.tracks[0].attribute = 1; f.tracks[0].flag = 3;
  await w.call('discard', { draft });
  w.add(draft, f);
  const dr = await copy(w, { segmentIds: ['SEG-VIDEO'], atSec: 0.5 });
  const c4 = await w.save(), made = findSegment(c4, dr.copied[0].to);
  assert.equal(c4.materials.videos.filter(m => m.id === made.material_id).length, 1);
  assert.deepEqual([c4.tracks[dr.copied[0].trackIndex].attribute, c4.tracks[dr.copied[0].trackIndex].flag], [0, 0]);
  // copies are put in time order on a track that is in time order
  const o1 = await copy(w, { segmentIds: ['SEG-TEXT'], atSec: 20 }), o2 = await copy(w, { segmentIds: ['SEG-TEXT'], atSec: 10 });
  const c5 = await w.save(), txt = c5.tracks.find(tr => tr.type === 'text').segments;
  assert.ok([10, 20].every(v => txt.some(x => x.target_timerange.start / US === v)));
  assert.ok(txt.every((x, i, a) => !i || a[i - 1].target_timerange.start <= x.target_timerange.start));
  assert.ok(o1 && o2);
});

test('copy_segments: two source tracks of one type keep two tracks in the target', async t => {
  const w = await setup(t, { style: 'mac' });
  const a = sampleContent(media), vt = a.tracks[0];
  const second = JSON.parse(JSON.stringify(vt)); second.id = 'TRACK-VIDEO-2';
  second.segments = [{ ...JSON.parse(JSON.stringify(vt.segments[0])), id: 'SEG-V2', extra_material_refs: [], target_timerange: { start: 5 * US, duration: US }, render_index: 7, track_render_index: 1 }];
  a.tracks.push(second);
  w.add(draft, a); w.add('Other', blankContent());
  const r = await w.call('copy_segments', { fromDraft: draft, toDraft: 'Other', segmentIds: ['SEG-VIDEO', 'SEG-V2'], atSec: 0 });
  assert.deepEqual(r.copied.map(x => x.trackIndex), [0, 1]);
  assert.deepEqual(r.tracksCreated, [{ index: 1, type: 'video' }]);
});

describe('copy_segments: more refusals and warnings', () => {
  test('a frame rate that differs is a warning; keyframe_refs and another clip\'s media named by an extra are refused; huge times are refused', async t => {
    const w = await setup(t, { style: 'mac' });
    const c = richContent(media);
    const other = blankContent(); other.fps = c.fps === 24 ? 30 : 24;
    w.add(draft, c); w.add('Other', other);
    const ok = await w.call('copy_segments', { fromDraft: draft, toDraft: 'Other', segmentIds: ['SEG-TEXT'], atSec: 0 });
    assert.match(JSON.stringify(ok.warnings), /frame rate differs/);
    await w.call('discard', { draft: 'Other' });
    // keyframe_refs
    const k = JSON.parse(JSON.stringify(c)); findSegment(k, 'SEG-TEXT').keyframe_refs = ['KF-X'];
    w.add(draft, k);
    await w.refuses('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ['SEG-TEXT'] }, /keyframe_refs/);
    // an extra that names the media of another clip: fine inside the project, refused between projects
    const n = JSON.parse(JSON.stringify(c)), vid = findSegment(n, 'SEG-VIDEO'), img = findSegment(n, 'SEG-IMAGE');
    n.materials.speeds.find(s => s.id === 'SPEED-VIDEO').mentions = img.material_id;
    w.add(draft, n); w.add('Other', blankContent());
    const same = await copy(w, { segmentIds: ['SEG-VIDEO'], atSec: 30 });
    assert.equal(same.copied.length, 1);
    assert.ok(vid && same.copied[0].to !== 'SEG-VIDEO');
    await w.call('discard', { draft });
    w.add(draft, n);
    await w.refuses('copy_segments', { fromDraft: draft, toDraft: 'Other', segmentIds: ['SEG-VIDEO'] }, /media of clip.*between projects/);
    // a time past what a number can hold exactly
    await w.refuses('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ['SEG-VIDEO'], atSec: 1e13 }, /out of range/);
    // the start itself fits but the end of the copy would not
    await w.refuses('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: ['SEG-VIDEO'], atSec: 9007199254.5 }, /out of range/);
  });

  test('editing the original afterwards leaves the copy unchanged', async t => {
    const w = await setup(t, { style: 'mac' });
    w.add(draft, richContent(media));
    const r = await copy(w, { segmentIds: ['SEG-VIDEO', 'SEG-AUDIO', 'SEG-TEXT'], atSec: 40 });
    await w.save();
    const ids = r.copied.map(x => x.to);
    const pick = c => ids.map(id => { const s = findSegment(c, id); return [s, s.extra_material_refs.map(e => allMaterials(c).filter(m => m.m.id === e)), allMaterials(c).filter(m => m.m.id === s.material_id)]; });
    const before = JSON.stringify(pick(w.content()));
    await w.call('set_props', { draft, segmentId: 'SEG-VIDEO', opacity: 0.2, scale: 2 });
    await w.call('set_fade', { draft, segmentId: 'SEG-AUDIO', inSec: 0.1, outSec: 0.1 });
    await w.call('edit_text', { draft, segmentId: 'SEG-TEXT', text: 'changed later' });
    await w.call('set_keyframes', { draft, segmentId: 'SEG-VIDEO', property: 'opacity', points: [{ timeSec: 0, value: 0.5 }] });
    const after = await w.save();
    assert.equal(JSON.stringify(pick(after)), before);
  });
});
