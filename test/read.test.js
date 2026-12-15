// read_timeline and read_segment: what they show, unsaved edits, unknown extras, and that reading changes nothing.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setup, media } from './helpers/harness.js';
import { MAIN_ID, OTHER_ID, US, addThirdTimeline, richContent, sampleContent, writeTimeline } from './helpers/fixtures.js';

const draft = 'Sample';
const seg = (r, id) => r.tracks.flatMap(t => t.segments).find(s => s.id === id);

for (const style of ['mac', 'windows']) describe(`${style} project`, () => {
  const rich = async t => { const w = await setup(t, { style }); w.add('Rich', richContent(media)); return w; };

  test('summary: plain clips look as before, and only notable settings are added', async t => {
    const w = await rich(t);
    const disk = w.disk();
    const plain = await w.call('read_timeline', { draft });
    assert.equal('unsavedEdits' in plain, false);
    assert.deepEqual(plain.tracks[0].segments[0], { id: 'SEG-VIDEO', material: 'test clip.mp4', atSec: 0, durSec: 2, srcStartSec: 0.5, renderIndex: 0, trackRenderIndex: 0 });
    assert.deepEqual(plain.tracks[2].segments[0], { id: 'SEG-TEXT', material: 'text', text: 'Hello', atSec: 0.5, durSec: 1, srcStartSec: 0, renderIndex: 3, trackRenderIndex: 2 });
    const r = await w.call('read_timeline', { draft: 'Rich' });
    assert.deepEqual(seg(r, 'SEG-VIDEO'), {
      id: 'SEG-VIDEO', material: 'test clip.mp4', atSec: 0, durSec: 2, srcStartSec: 0.5, renderIndex: 0, trackRenderIndex: 0,
      speed: 2, volume: 0.5, keyframes: 4, missingExtras: ['GONE-1'],
      extras: ['effect: Invented Sharpen', 'animation: in Invented Fade In, out Invented Zoom Out', 'mask: Invented Circle', 'unknown: mystery_things/sparkle_dust', 'unknown: mystery_untyped/?'],
    });
    assert.equal(seg(r, 'SEG-IMAGE').visible, false);
    assert.deepEqual(seg(r, 'SEG-AUDIO').extras, ['audio_fade: in 0.5s, out 1.25s']);
    assert.equal(seg(r, 'SEG-TEXT').text, 'Hello there, this line is made up to be longer than sixty characters in total'.slice(0, 60) + '... (77 characters)');
    assert.equal('extras' in seg(r, 'SEG-TEXT'), false, 'an empty animation is not worth a line');
    assert.equal('style' in seg(r, 'SEG-TEXT'), false);
    assert.deepEqual(w.disk(), disk);
  });

  test('full detail and read_segment give the same complete clip, in seconds', async t => {
    const w = await rich(t);
    const full = seg(await w.call('read_timeline', { draft: 'Rich', detail: 'full' }), 'SEG-VIDEO');
    const one = await w.call('read_segment', { draft: 'Rich', segmentId: 'SEG-VIDEO' });
    assert.deepEqual(one, { draft: 'Rich', segment: full });
    assert.deepEqual(full.track, { index: 0, type: 'video', name: '' });
    assert.deepEqual([full.atSec, full.durSec, full.endSec, full.srcStartSec, full.srcDurSec], [0, 2, 2, 0.5, 2]);
    assert.deepEqual(full.material, { key: 'videos', id: 'MAT-VIDEO', type: 'video', name: 'test clip.mp4', path: media.video, width: 320, height: 180, durSec: 4 });
    assert.deepEqual([full.speed, full.volume, full.visible], [2, 0.5, true]);
    assert.deepEqual(full.clip, { posX: 0.1, posY: -0.2, scaleX: 1.5, scaleY: 1.25, rotation: 15, opacity: 0.75, flipH: true, flipV: false });
    assert.deepEqual(full.keyframes, [
      { property: 'PositionX', points: [{ atSec: 0, value: 0, curve: 'Line' }, { atSec: 1.5, value: 0.3, curve: 'Line' }] },
      { property: 'ScaleX', points: [{ atSec: 0, value: 1 }, { atSec: 1, value: 2 }] },
      { property: 'Alpha', points: [] },
    ]);
    const by = k => full.extras.find(e => e.key === k);
    assert.deepEqual(by('speeds'), { kind: 'speed', id: 'SPEED-VIDEO', key: 'speeds', type: 'speed', speed: 2 });
    assert.deepEqual(by('canvases').kind, 'canvas');
    assert.deepEqual(by('effects'), { kind: 'effect', id: 'FX-SHARP', key: 'effects', type: 'sharpen', name: 'Invented Sharpen', value: 0.4, params: [{ name: 'strength', value: 0.4 }] });
    assert.deepEqual(by('material_animations').animations, [{ type: 'in', name: 'Invented Fade In', durSec: 0.5 }, { type: 'out', name: 'Invented Zoom Out', durSec: 0.3 }]);
    assert.deepEqual(by('masks').settings, { resource_type: 'circle', feather: 10, invert: false, rotation: 15 }, 'long strings are left out');
    assert.deepEqual(by('mystery_things'), { kind: 'unknown', id: 'MYST-1', key: 'mystery_things', type: 'sparkle_dust', name: 'Invented Dust' });
    assert.deepEqual(by('mystery_untyped'), { kind: 'unknown', id: 'MYST-2', key: 'mystery_untyped' });
    assert.equal(full.extras.length, 7);
    assert.deepEqual(full.missingExtras, ['GONE-1']);
    assert.equal('text' in full, false);
  });

  test('audio fades, an image with no transform, and speed from the speed extra', async t => {
    const w = await rich(t);
    const a = (await w.call('read_segment', { draft: 'Rich', segmentId: 'SEG-AUDIO' })).segment;
    assert.deepEqual(a.extras.find(e => e.kind === 'audio_fade'), { kind: 'audio_fade', id: 'FADE-1', key: 'audio_fades', type: 'audio_fade', fadeInSec: 0.5, fadeOutSec: 1.25 });
    assert.equal(a.clip, null);
    assert.deepEqual(a.extras.find(e => e.kind === 'beats'), { kind: 'beats', id: 'BEATS-AUDIO', key: 'beats', type: 'beats', settings: {} });
    assert.equal(a.material.type, 'music');
    assert.equal(a.material.name, 'Invented Song');
    const i = (await w.call('read_segment', { draft: 'Rich', segmentId: 'SEG-IMAGE' })).segment;
    assert.deepEqual([i.clip, i.visible, i.material.type], [null, false, 'photo']);
    const c = richContent(media); delete c.tracks[0].segments[0].speed; c.materials.speeds[0].speed = 1.5;
    w.add('Rich', c);
    assert.equal((await w.call('read_segment', { draft: 'Rich', segmentId: 'SEG-VIDEO' })).segment.speed, 1.5);
  });

  test('text: the words and a readable style, not the raw JSON', async t => {
    const w = await rich(t);
    const r = (await w.call('read_segment', { draft: 'Rich', segmentId: 'SEG-TEXT' })).segment;
    assert.equal(r.text.text, 'Hello there, this line is made up to be longer than sixty characters in total');
    assert.deepEqual(r.text.styles, [
      { range: [0, 5], size: 12, bold: true, color: '#ff0080', font: 'Invented Sans.ttf', stroke: { color: '#000000', width: 0.1 } },
      { range: [5, 80], size: 9, color: '#ffffff' },
    ]);
    assert.deepEqual(r.text.settings, { alignment: 1, font_size: 12, border_color: '#112233', border_width: 0.08, has_shadow: true, background_alpha: 0, font: 'Invented Sans.ttf' });
    assert.equal(JSON.stringify(r).includes('\\"styles\\"'), false);
    assert.equal(r.text.type, 'text');
    // long text is cut
    const c = richContent(media);
    c.materials.texts[0].content = JSON.stringify({ text: 'y'.repeat(900), styles: [] });
    w.add('Rich', c);
    assert.match((await w.call('read_segment', { draft: 'Rich', segmentId: 'SEG-TEXT' })).segment.text.text, /^y{500}\.\.\. \(900 characters\)$/);
    // content that is not JSON does not stop the read
    c.materials.texts[0].content = 'not json';
    w.add('Rich', c);
    assert.equal((await w.call('read_segment', { draft: 'Rich', segmentId: 'SEG-TEXT' })).segment.text.text, null);
  });

  test('many keyframes are capped, and a damaged extras list does not stop a read', async t => {
    const w = await rich(t);
    const c = richContent(media);
    c.tracks[0].segments[0].common_keyframes = [{ property_type: 'KFTypeRotation', keyframe_list: Array.from({ length: 150 }, (_, i) => ({ time_offset: i * 1000, values: [i] })) }];
    c.tracks[1].segments[0].extra_material_refs = 'oops';
    w.add('Rich', c);
    const k = (await w.call('read_segment', { draft: 'Rich', segmentId: 'SEG-VIDEO' })).segment.keyframes[0];
    assert.equal(k.property, 'Rotation'); assert.equal(k.points.length, 100); assert.equal(k.pointsTotal, 150);
    assert.equal(seg(await w.call('read_timeline', { draft: 'Rich' }), 'SEG-VIDEO').keyframes, 150);
    assert.deepEqual((await w.call('read_segment', { draft: 'Rich', segmentId: 'SEG-AUDIO' })).segment.extras, []);
  });

  test('extras whose materials key looks like a built-in name are listed as unknown, not mis-read', async t => {
    const w = await rich(t);
    const c = richContent(media);
    c.materials.constructor = [{ id: 'P2', type: 'y' }];
    c.materials.toString = [{ id: 'P3', type: 'z' }];
    c.tracks[1].segments[0].extra_material_refs.push('P2', 'P3', 'P1');
    const text = JSON.stringify(c).replace('"mystery_untyped"', '"__proto__":[{"id":"P1","type":"x"}],"mystery_untyped"');
    fs.writeFileSync(w.file(style === 'mac' ? 'draft_info.json' : 'draft_content.json', 'Rich'), text);
    if (style === 'mac') for (const f of ['template-2.tmp', `Timelines/${MAIN_ID}/draft_info.json`, `Timelines/${MAIN_ID}/template-2.tmp`]) fs.writeFileSync(w.file(f, 'Rich'), text);
    const full = (await w.call('read_segment', { draft: 'Rich', segmentId: 'SEG-AUDIO' })).segment.extras;
    for (const [id, key, type] of [['P2', 'constructor', 'y'], ['P3', 'toString', 'z'], ['P1', '__proto__', 'x']]) assert.deepEqual(full.find(e => e.id === id), { kind: 'unknown', id, key, type });
    const brief = seg(await w.call('read_timeline', { draft: 'Rich' }), 'SEG-AUDIO').extras;
    assert.deepEqual(brief, ['audio_fade: in 0.5s, out 1.25s', 'unknown: constructor/y', 'unknown: toString/z', 'unknown: __proto__/x']);
  });

  test('odd data is skipped or flagged, not fatal', async t => {
    const w = await rich(t);
    const c = richContent(media);
    const v = c.tracks[0].segments[0];
    v.common_keyframes.push(null, { property_type: 'KFTypeRotation', keyframe_list: [null, 5, { time_offset: 0, values: [1] }] });
    c.materials.effects[0].adjust_params.push(null);
    c.materials.material_animations[1].animations.push(null);
    c.materials.texts[0].content = JSON.stringify({ text: 'x', styles: [null, { range: [0, 1], size: 3, strokes: [null] }] });
    c.tracks[0].segments.push(null);
    c.tracks.push(null);
    c.tracks[1].segments[0].extra_material_refs = 'oops';
    c.tracks[1].segments[0].reverse = true;
    w.add('Rich', c);
    const r = await w.call('read_timeline', { draft: 'Rich', detail: 'full' });
    assert.deepEqual(r.tracks.map(x => x.segments.length), [2, 1, 1]);
    const a = seg(r, 'SEG-AUDIO');
    assert.equal(a.extrasError, 'extra_material_refs is not a list');
    assert.equal(a.reverse, true);
    assert.deepEqual(seg(r, 'SEG-VIDEO').keyframes.at(-1), { property: 'Rotation', points: [{ atSec: 0, value: 1 }] });
    assert.deepEqual(seg(r, 'SEG-TEXT').text.styles, [{ range: [0, 1], size: 3 }]);
    const brief = seg(await w.call('read_timeline', { draft: 'Rich' }), 'SEG-AUDIO');
    assert.equal(brief.extrasError, 'extra_material_refs is not a list');
    assert.equal(brief.reverse, true);
    assert.equal((await w.call('read_segment', { draft: 'Rich', segmentId: 'SEG-VIDEO' })).segment.id, 'SEG-VIDEO');
  });

  test('speed curve, speed mode, common_mask and long names', async t => {
    const w = await rich(t);
    const c = richContent(media);
    const long = 'N'.repeat(100);
    Object.assign(c.materials.speeds[1], { mode: 1, curve_speed: { name: 'Invented Curve', speed_points: [{}, {}, {}] } });
    c.materials.common_mask = [{ id: 'CM-1', type: 'mask', name: long, config: { feather: 3 } }];
    c.materials.effects[0].name = long;
    c.materials.material_animations[1].animations[0].name = long;
    c.tracks[0].segments[1].extra_material_refs.push('CM-1');
    c.tracks[0].segments[0].extra_material_refs.push('FX-SHARP');
    c.tracks[0].segments[1].reverse = true;
    w.add('Rich', c);
    const brief = seg(await w.call('read_timeline', { draft: 'Rich' }), 'SEG-IMAGE');
    assert.deepEqual([brief.reverse, brief.extras], [true, ['speed: curve, 1x', `mask: ${'N'.repeat(59)}\u2026`]]);
    const e = (await w.call('read_segment', { draft: 'Rich', segmentId: 'SEG-IMAGE' })).segment.extras;
    assert.deepEqual(e.find(x => x.key === 'speeds'), { kind: 'speed', id: 'SPEED-IMAGE', key: 'speeds', type: 'speed', speed: 1, mode: 1, curveSpeed: { name: 'Invented Curve', points: 3 } });
    assert.deepEqual(e.find(x => x.key === 'common_mask').name, long);
    assert.equal(e.find(x => x.key === 'common_mask').kind, 'mask');
    const v = seg(await w.call('read_timeline', { draft: 'Rich' }), 'SEG-VIDEO').extras;
    assert.ok(v.includes(`effect: ${'N'.repeat(59)}\u2026`) && v.includes(`animation: in ${'N'.repeat(59)}\u2026, out Invented Zoom Out`.replace('in N', 'in N')));
    const vf = (await w.call('read_segment', { draft: 'Rich', segmentId: 'SEG-VIDEO' })).segment.extras;
    assert.equal(vf.find(x => x.kind === 'effect').name, long, 'full keeps up to 200 characters');
  });

  test('bad input is refused and nothing changes', async t => {
    const w = await rich(t);
    const disk = w.disk();
    await w.refuses('read_segment', { draft: 'Rich', segmentId: 'NOPE' }, /segment not found: NOPE/);
    await w.refuses('read_timeline', { draft: 'Rich', detail: 'everything' }, /detail/);
    // a project without a Timelines folder has one implicit timeline and accepts any name
    if (style === 'mac') await w.refuses('read_segment', { draft: 'Rich', segmentId: 'SEG-VIDEO', timeline: 'Nope' }, /no timeline "Nope".*available/);
    assert.deepEqual(w.disk(), disk);
  });

  test('unsaved edits: shown and flagged; not flagged after save, discard, or with no edits', async t => {
    const w = await setup(t, { style });
    const disk = w.disk();
    await w.call('validate', { draft });   // a session with no edits
    assert.equal('unsavedEdits' in await w.call('read_timeline', { draft }), false);
    await w.call('set_props', { draft, segmentId: 'SEG-VIDEO', volume: 0.25, speed: 2 });
    await w.call('add_text', { draft, text: 'New words', atSec: 2 });
    assert.deepEqual(w.disk(), disk, 'nothing is on disk yet');
    const r = await w.call('read_timeline', { draft });
    assert.equal(r.unsavedEdits, true);
    assert.match(r.unsavedNote, /unsaved/);
    assert.deepEqual([seg(r, 'SEG-VIDEO').volume, seg(r, 'SEG-VIDEO').speed], [0.25, 2]);
    assert.ok(r.tracks[2].segments.some(s => s.text === 'New words'));
    const one = await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' });
    assert.equal(one.unsavedEdits, true);
    assert.equal(one.segment.volume, 0.25);
    const newId = r.tracks[2].segments.find(s => s.text === 'New words').id;
    await w.call('read_segment', { draft, segmentId: newId });
    assert.deepEqual(w.disk(), disk, 'reading leaves disk alone');
    await w.save();
    const saved = await w.call('read_timeline', { draft });
    assert.equal('unsavedEdits' in saved, false);
    assert.equal(seg(saved, 'SEG-VIDEO').volume, 0.25);
    await w.call('move_segment', { draft, segmentId: 'SEG-TEXT', atSec: 2 });
    assert.equal((await w.call('read_timeline', { draft })).unsavedEdits, true);
    await w.call('discard', { draft });
    const after = await w.call('read_timeline', { draft });
    assert.equal('unsavedEdits' in after, false);
    assert.equal(seg(after, 'SEG-TEXT').atSec, 0.5);
    await w.refuses('read_segment', { draft, segmentId: 'NOPE' }, /segment not found/);
  });

  test('reading never opens a session: a change made outside is seen, and a later edit still starts clean', async t => {
    const w = await setup(t, { style });
    assert.equal(seg(await w.call('read_timeline', { draft }), 'SEG-TEXT').atSec, 0.5);
    for (const f of w.style === 'mac' ? ['draft_info.json', 'template-2.tmp', `Timelines/${MAIN_ID}/draft_info.json`, `Timelines/${MAIN_ID}/template-2.tmp`] : ['draft_content.json']) {
      const file = w.file(f);
      const c = JSON.parse(fs.readFileSync(file, 'utf8')); c.tracks[2].segments[0].target_timerange.start = 1 * US; fs.writeFileSync(file, JSON.stringify(c));
    }
    const r = await w.call('read_timeline', { draft });
    assert.equal(seg(r, 'SEG-TEXT').atSec, 1);
    assert.equal('unsavedEdits' in r, false);
    await w.call('move_segment', { draft, segmentId: 'SEG-TEXT', atSec: 2 });   // would fail as stale if a read had pinned an old copy
    await w.save();
  });
});

describe('several timelines', () => {
  const setupThree = async t => {
    const w = await setup(t, { style: 'mac' });
    addThirdTimeline(w.dir(), media, 'mac');
    writeTimeline(w.dir(), 'mac', OTHER_ID, richContent(media, OTHER_ID));
    return w;
  };

  test('any timeline can be read, in detail, by name or ID', async t => {
    const w = await setupThree(t);
    for (const timeline of ['Timeline 02', OTHER_ID]) {
      const r = await w.call('read_segment', { draft, timeline, segmentId: 'SEG-VIDEO' });
      assert.deepEqual(r.timeline, { id: OTHER_ID, name: 'Timeline 02', main: false });
      assert.equal(r.segment.speed, 2);
      assert.equal(seg(await w.call('read_timeline', { draft, timeline, detail: 'full' }), 'SEG-VIDEO').keyframes.length, 3);
    }
    assert.equal((await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' })).segment.speed, 1);
    assert.equal('timeline' in await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' }), false);
  });

  test('unsaved edits are flagged only on the timeline that has them', async t => {
    const w = await setupThree(t);
    await w.call('set_props', { draft, timeline: OTHER_ID, segmentId: 'SEG-VIDEO', volume: 0.1 });
    const other = await w.call('read_segment', { draft, timeline: 'Timeline 02', segmentId: 'SEG-VIDEO' });
    assert.equal(other.unsavedEdits, true);
    assert.equal(other.segment.volume, 0.1);
    assert.equal('unsavedEdits' in await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' }), false);
    assert.equal('unsavedEdits' in await w.call('read_timeline', { draft, timeline: 'Timeline 03' }), false);
    assert.equal((await w.call('read_timeline', { draft, timeline: OTHER_ID })).unsavedEdits, true);
  });
});
