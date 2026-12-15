// CC-011: listing the assets a project uses, and copying one onto a clip of another project (or timeline) with fresh ids.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { setup, media, findSegment, findMaterial, segmentsOf } from './helpers/harness.js';
import { assetContent, EFFECT_PATH, MAIN_ID, OTHER_ID, US } from './helpers/fixtures.js';

const world = async (t, opts) => {
  const w = await setup(t, opts);
  w.add('Source', assetContent(media));
  w.add('Target', assetContent(media, MAIN_ID, { bare: true }));
  return w;
};
const folder = (w, name) => Object.fromEntries(Object.entries(w.disk()).filter(([f]) => f.startsWith(name + path.sep)));
const defs = (c, id) => Object.values(c.materials).flat().filter(m => m && m.id === id);
const refs = (c, segId) => findSegment(c, segId).extra_material_refs;
const idsOf = c => new Set(Object.values(c.materials).flat().map(m => m.id));
const dest = { toDraft: 'Target', toSegment: 'SEG-TEXT' };
const copy = (w, from, asset, to, extra = {}) => w.call('copy_asset', { fromDraft: 'Source', fromSegment: from, asset, toDraft: 'Target', toSegment: to, ...extra });

describe('list_used_assets', () => {
  test('lists every kind with one place to copy it from, and changes nothing', async t => {
    const w = await world(t);
    const before = w.disk();
    const r = await w.call('list_used_assets', { draft: 'Source' });
    assert.deepEqual(await w.call('list_used_assets', { draft: 'Source', type: 'text_effect' }), { ...r, total: 1, assets: r.assets.filter(a => a.type === 'text_effect') });
    const by = Object.fromEntries(r.assets.filter(a => a.type !== 'sound').map(a => [a.type + ':' + a.kind, a]));
    assert.deepEqual(Object.keys(by).sort(), ['blend_mode:mix_mode', 'effect:video_effect', 'shape:shape', 'sticker:sticker', 'text_effect:text_effect', 'text_style:text']);
    assert.equal(by['text_effect:text_effect'].name, 'Invented Grain');
    assert.deepEqual([by['text_effect:text_effect'].from.segmentId, by['text_effect:text_effect'].from.asset], ['SEG-TEXT', 'FX-TEXT']);
    assert.deepEqual([by['blend_mode:mix_mode'].from.segmentId, by['blend_mode:mix_mode'].from.asset], ['SEG-VIDEO', 'FX-BLEND']);
    assert.equal(by['shape:shape'].from.asset, 'MAT-SHAPE');
    assert.equal(by['sticker:sticker'].copyable, false); assert.match(by['sticker:sticker'].note, /not supported yet/);
    assert.ok(r.assets.some(a => a.type === 'sound' && a.name === 'Invented Click'));
    assert.deepEqual(w.disk(), before);
  });

  test('looks at every timeline: one asset used in two is listed once with a count; timeline narrows it', async t => {
    const w = await world(t);
    const all = await w.call('list_used_assets', { draft: 'Source', type: 'blend_mode' });
    assert.equal(all.assets.length, 1); assert.equal(all.assets[0].uses, 2);
    assert.equal(all.assets[0].alsoUsedIn.length, 1);
    const one = await w.call('list_used_assets', { draft: 'Source', type: 'blend_mode', timeline: OTHER_ID });
    assert.equal(one.assets[0].uses, 1); assert.equal(one.assets[0].from.timeline, OTHER_ID);
    await w.refuses('list_used_assets', { draft: 'Source', timeline: 'Nope' }, /no timeline/);
    assert.equal((await w.call('list_used_assets', { draft: 'Source', limit: 2 })).assets.length, 2);
  });

  test('shows unsaved session edits', async t => {
    const w = await world(t);
    await w.call('delete_segment', { draft: 'Source', segmentId: 'SEG-SHAPE' });
    assert.equal((await w.call('list_used_assets', { draft: 'Source', type: 'shape', timeline: MAIN_ID })).assets.length, 0);
  });
});

describe('copy_asset: text effect and blend mode', () => {
  test('a text effect lands on a text clip of another project exactly as CapCut writes it, fresh ids, source untouched', async t => {
    const w = await world(t);
    const source = folder(w, 'Source');
    const r = await copy(w, 'SEG-TEXT', 'FX-TEXT', 'SEG-TEXT');
    assert.equal(r.type, 'text_effect');
    await w.call('save', { draft: 'Target' });
    const c = w.content('Target'), seg = findSegment(c, 'SEG-TEXT'), [newId] = r.newIds;
    assert.notEqual(newId, 'FX-TEXT');
    assert.equal(r.newIds.length, 1);
    assert.deepEqual(seg.extra_material_refs, ['ANIM-TEXT', newId, newId]);            // listed twice, like CapCut
    const d = defs(c, newId);
    assert.equal(d.length, 2);                                                           // and defined twice
    assert.deepEqual(d[0], d[1]);
    assert.equal(c.materials.effects.indexOf(d[1]) - c.materials.effects.indexOf(d[0]), 1, 'side by side');
    assert.deepEqual({ ...d[0], id: 'FX-TEXT' }, findMaterial(assetContent(media), 'FX-TEXT'));   // same effect, only the id differs
    const text = findMaterial(c, seg.material_id), content = JSON.parse(text.content);
    assert.equal(content.text, 'Target words');                                          // its own words
    assert.deepEqual(content.styles[0].range, [0, 12]);
    assert.deepEqual(content.styles[0].effectStyle, { path: EFFECT_PATH, id: '111' });
    assert.equal(content.styles[0].fill.content.render_type, 'texture');
    assert.equal(text.use_effect_default_color, true);
    assert.deepEqual(folder(w, 'Source'), source);                                       // the source is byte-identical
    assert.equal(w.content('Target').materials.effects.length, 2);
  });

  test('a second text effect replaces the first (a clip has one); the old materials are deleted', async t => {
    const w = await world(t);
    const first = (await copy(w, 'SEG-TEXT', 'FX-TEXT', 'SEG-TEXT')).newIds[0];
    const second = await copy(w, 'SEG-TEXT', 'FX-TEXT', 'SEG-TEXT');
    assert.deepEqual(second.replaced, [{ id: first, name: 'Invented Grain', deleted: true }]);
    await w.call('save', { draft: 'Target' });
    const c = w.content('Target');
    assert.equal(defs(c, first).length, 0);
    assert.equal(c.materials.effects.length, 2);
    assert.deepEqual(refs(c, 'SEG-TEXT'), ['ANIM-TEXT', second.newIds[0], second.newIds[0]]);
  });

  test('a blend mode goes on a video clip as one material listed once, and replaces an earlier one', async t => {
    const w = await world(t);
    const r = await copy(w, 'SEG-VIDEO', 'FX-BLEND', 'SEG-IMAGE');
    await w.call('save', { draft: 'Target' });
    const c = w.content('Target'), [id] = r.newIds;
    assert.deepEqual(refs(c, 'SEG-IMAGE'), ['SPEED-IMAGE', 'CANVAS-IMAGE', id]);
    assert.equal(defs(c, id).length, 1);
    assert.deepEqual({ ...defs(c, id)[0], id: 'FX-BLEND' }, findMaterial(assetContent(media), 'FX-BLEND'));
    const again = await copy(w, 'SEG-VIDEO', 'FX-BLEND', 'SEG-IMAGE');
    assert.equal(again.replaced.length, 1);
    await w.call('save', { draft: 'Target' });
    assert.equal(w.content('Target').materials.effects.filter(m => m.type === 'mix_mode').length, 1);
  });

  test('a video effect is added next to the others; copying it twice replaces, not stacks', async t => {
    const w = await world(t);
    await copy(w, 'SEG-VIDEO', 'FX-VFX', 'SEG-VIDEO');
    await copy(w, 'SEG-VIDEO', 'FX-VFX', 'SEG-VIDEO');
    await w.call('save', { draft: 'Target' });
    const c = w.content('Target');
    assert.equal(c.materials.video_effects.length, 1);
    assert.equal(refs(c, 'SEG-VIDEO').length, 3);
  });

  test('works across timelines of one project, and undo puts everything back', async t => {
    const w = await world(t);
    const before = await w.call('read_segment', { draft: 'Source', timeline: OTHER_ID, segmentId: 'SEG-TEXT' });
    const r = await w.call('copy_asset', { fromDraft: 'Source', fromTimeline: MAIN_ID, fromSegment: 'SEG-VIDEO', asset: 'FX-BLEND', toDraft: 'Source', toTimeline: 'Timeline 02', toSegment: 'SEG-IMAGE' });
    const seen = await w.call('read_segment', { draft: 'Source', timeline: OTHER_ID, segmentId: 'SEG-IMAGE' });
    assert.equal(seen.unsavedEdits, true);
    assert.ok(seen.segment.extras.some(e => e.id === r.newIds[0] && e.kind === 'unknown' || e.id === r.newIds[0]));
    assert.equal((await w.call('read_segment', { draft: 'Source', segmentId: 'SEG-IMAGE' })).unsavedEdits, undefined);   // the main timeline was not touched
    assert.equal((await w.call('undo', { draft: 'Source', timeline: OTHER_ID })).undone, true);
    assert.deepEqual(await w.call('read_segment', { draft: 'Source', timeline: OTHER_ID, segmentId: 'SEG-TEXT' }), before);
    assert.equal((await w.call('read_segment', { draft: 'Source', timeline: OTHER_ID, segmentId: 'SEG-IMAGE' })).unsavedEdits, undefined);
  });

  test('undo after a cross-project copy removes the copy; the saved file then equals the original', async t => {
    const w = await world(t);
    const original = w.disk();
    await copy(w, 'SEG-TEXT', 'FX-TEXT', 'SEG-TEXT');
    await w.call('undo', { draft: 'Target' });
    assert.deepEqual(w.disk(), original);
    assert.equal((await w.call('read_timeline', { draft: 'Target' })).unsavedEdits, undefined);
  });

  test('saving refuses while CapCut is running, and the source never changes', async t => {
    const w = await world(t);
    const source = folder(w, 'Source');
    await copy(w, 'SEG-TEXT', 'FX-TEXT', 'SEG-TEXT');
    w.setCapCut('open');
    await w.refuses('save', { draft: 'Target' }, /CapCut is running/);
    assert.deepEqual(folder(w, 'Source'), source);
  });
});

describe('copy_asset: other kinds', () => {
  test('a text style changes the look and keeps the words and the clip\'s own text effect', async t => {
    const w = await world(t);
    await copy(w, 'SEG-TEXT', 'FX-TEXT', 'SEG-TEXT');                         // target gets an effect first
    const r = await copy(w, 'SEG-TEXT', 'MAT-TEXT', 'SEG-TEXT');
    assert.deepEqual(r.newIds, []);
    await w.call('save', { draft: 'Target' });
    const c = w.content('Target'), text = findMaterial(c, findSegment(c, 'SEG-TEXT').material_id), content = JSON.parse(text.content);
    assert.equal(content.text, 'Target words');
    assert.equal(content.styles.length, 1);
    assert.deepEqual(content.styles[0].range, [0, 12]);
    assert.equal(content.styles[0].bold, true);
    assert.equal(content.styles[0].font.path, '/fonts/Fancy.ttf');
    assert.equal(content.styles[0].effectStyle.id, '111');
    assert.equal(text.border_width, 0.08);
  });

  test('a text style from an effect-free clip does not carry a texture', async t => {
    const w = await world(t);
    await w.call('copy_asset', { fromDraft: 'Source', fromSegment: 'SEG-TEXT', asset: 'MAT-TEXT', toDraft: 'Target', toSegment: 'SEG-TEXT' });
    await w.call('save', { draft: 'Target' });
    const c = w.content('Target'), st = JSON.parse(findMaterial(c, findSegment(c, 'SEG-TEXT').material_id).content).styles[0];
    assert.equal(st.effectStyle, undefined);
    assert.equal(st.fill.content.render_type, undefined);
    assert.ok(st.fill.content.solid);
  });

  test('a shape replaces the target clip\'s shape under a new id, and the old one is deleted', async t => {
    const w = await world(t);
    const r = await copy(w, 'SEG-SHAPE', 'MAT-SHAPE', 'SEG-SHAPE');
    await w.call('save', { draft: 'Target' });
    const c = w.content('Target'), seg = findSegment(c, 'SEG-SHAPE');
    assert.equal(seg.material_id, r.newIds[0]); assert.notEqual(seg.material_id, 'MAT-SHAPE');
    assert.equal(findMaterial(c, seg.material_id).name, 'arrow_item');
    assert.equal(findMaterial(c, 'MAT-SHAPE-OLD'), undefined);
    assert.equal(c.materials.shapes.length, 1);
  });

  test('a sound replaces the clip\'s audio; a clip longer than the sound is cut to fit', async t => {
    const w = await world(t);
    const r = await copy(w, 'SEG-SOUND', 'MAT-SOUND', 'SEG-SOUND');
    assert.equal(r.trimmedToSec, 0.5);
    await w.call('save', { draft: 'Target' });
    const c = w.content('Target'), seg = findSegment(c, 'SEG-SOUND');
    assert.equal(findMaterial(c, seg.material_id).name, 'Invented Click');
    assert.equal(findMaterial(c, 'MAT-SOUND-OLD'), undefined);
    assert.deepEqual(seg.source_timerange, { start: 0, duration: 0.5 * US });
    assert.deepEqual(seg.target_timerange, { start: 1 * US, duration: 0.5 * US });
    assert.deepEqual(seg.extra_material_refs, ['SPEED-SOUND']);
  });

  test('every id that is new is really new, and nothing else in the target changes', async t => {
    const w = await world(t);
    const targetBefore = w.content('Target'), used = idsOf(targetBefore);
    const r = await copy(w, 'SEG-VIDEO', 'FX-BLEND', 'SEG-VIDEO');
    for (const id of r.newIds) assert.equal(used.has(id) || idsOf(assetContent(media)).has(id), false);
    await w.call('save', { draft: 'Target' });
    const after = w.content('Target');
    assert.deepEqual(segmentsOf(after).filter(s => s.id !== 'SEG-VIDEO'), segmentsOf(targetBefore).filter(s => s.id !== 'SEG-VIDEO'));
    assert.deepEqual(after.materials.texts, targetBefore.materials.texts);
  });
});

describe('copy_asset: refusals change nothing', () => {
  const nothing = async w => assert.equal((await w.call('read_timeline', { draft: 'Target' })).unsavedEdits, undefined);
  test('a type mismatch is refused with a clear message', async t => {
    const w = await world(t);
    await w.refuses('copy_asset', { fromDraft: 'Source', fromSegment: 'SEG-TEXT', asset: 'FX-TEXT', toDraft: 'Target', toSegment: 'SEG-AUDIO' }, /cannot put a text effect on an audio clip.*needs a text clip/);
    await w.refuses('copy_asset', { fromDraft: 'Source', fromSegment: 'SEG-VIDEO', asset: 'FX-BLEND', toDraft: 'Target', toSegment: 'SEG-TEXT' }, /cannot put a blend mode on a text clip.*needs a video clip/);
    await w.refuses('copy_asset', { fromDraft: 'Source', fromSegment: 'SEG-SHAPE', asset: 'MAT-SHAPE', toDraft: 'Target', toSegment: 'SEG-VIDEO' }, /needs a sticker clip/);
    await w.refuses('copy_asset', { fromDraft: 'Source', fromSegment: 'SEG-SOUND', asset: 'MAT-SOUND', toDraft: 'Target', toSegment: 'SEG-TEXT' }, /needs an audio clip/);
    await w.refuses('copy_asset', { fromDraft: 'Source', fromSegment: 'SEG-VIDEO', asset: 'FX-VFX', toDraft: 'Target', toSegment: 'SEG-TEXT' }, /cannot put an effect on a text clip/);
    await nothing(w);
  });
  test('stickers are not supported yet', async t => {
    const w = await world(t);
    await w.refuses('copy_asset', { fromDraft: 'Source', fromSegment: 'SEG-STICKER', asset: 'MAT-STICKER', toDraft: 'Target', toSegment: 'SEG-SHAPE' }, /sticker.*not supported yet/);
    await nothing(w);
  });
  test('bad input: an asset the clip does not use, a plain media material, unknown clips and drafts, the same clip', async t => {
    const w = await world(t);
    await w.refuses('copy_asset', { fromDraft: 'Source', fromSegment: 'SEG-TEXT', asset: 'FX-BLEND', toDraft: 'Target', toSegment: 'SEG-TEXT' }, /does not use/);
    await w.refuses('copy_asset', { fromDraft: 'Source', fromSegment: 'SEG-VIDEO', asset: 'MAT-VIDEO', toDraft: 'Target', toSegment: 'SEG-VIDEO' }, /not an asset/);
    await w.refuses('copy_asset', { fromDraft: 'Source', fromSegment: 'NOPE', asset: 'FX-BLEND', toDraft: 'Target', toSegment: 'SEG-VIDEO' }, /segment not found/);
    await w.refuses('copy_asset', { fromDraft: 'Source', fromSegment: 'SEG-VIDEO', asset: 'FX-BLEND', toDraft: 'Target', toSegment: 'NOPE' }, /segment not found/);
    await w.refuses('copy_asset', { fromDraft: 'Nope', fromSegment: 'SEG-VIDEO', asset: 'FX-BLEND', toDraft: 'Target', toSegment: 'SEG-VIDEO' }, /draft not found/);
    await w.refuses('copy_asset', { fromDraft: 'Source', fromTimeline: 'Nope', fromSegment: 'SEG-VIDEO', asset: 'FX-BLEND', toDraft: 'Target', toSegment: 'SEG-VIDEO' }, /no timeline/);
    await w.refuses('copy_asset', { fromDraft: 'Source', fromSegment: 'SEG-VIDEO', asset: 'FX-BLEND', toDraft: 'Source', toSegment: 'SEG-VIDEO' }, /same clip/);
    await nothing(w);
    assert.equal((await w.call('read_timeline', { draft: 'Source' })).unsavedEdits, undefined);
  });
});

describe('copy_asset: validate, shared text, sound extras', () => {
  const validOk = async (w, draft = 'Target') => { const v = await w.call('validate', { draft }); assert.deepEqual(v.issues, []); assert.equal(v.ok, true); };
  test('a copied text effect, blend mode and shape pass validate, also after save', async t => {
    const w = await world(t);
    await copy(w, 'SEG-TEXT', 'FX-TEXT', 'SEG-TEXT');
    await copy(w, 'SEG-VIDEO', 'FX-BLEND', 'SEG-IMAGE');
    await copy(w, 'SEG-SHAPE', 'MAT-SHAPE', 'SEG-SHAPE');
    await validOk(w);
    const saved = await w.call('save', { draft: 'Target' });
    assert.ok(!JSON.stringify(saved.validation ?? {}).includes('duplicate'));
    await validOk(w);
  });
  test('validate still reports real duplicate ids: different content, three copies, other types', async t => {
    const w = await world(t);
    const effects = [{ id: 'D1', type: 'text_effect', n: 1 }, { id: 'D1', type: 'text_effect', n: 2 }];
    await w.call('raw_patch', { draft: 'Target', patch: { materials: { effects } } });
    assert.match((await w.call('validate', { draft: 'Target' })).issues.join(), /1 duplicate material id/);
    await w.call('raw_patch', { draft: 'Target', patch: { materials: { effects: [{ id: 'D2', type: 'text_effect' }, { id: 'D2', type: 'text_effect' }, { id: 'D2', type: 'text_effect' }] } } });
    assert.match((await w.call('validate', { draft: 'Target' })).issues.join(), /2 duplicate material id/);
    await w.call('raw_patch', { draft: 'Target', patch: { materials: { effects: [{ id: 'D3', type: 'mix_mode' }, { id: 'D3', type: 'mix_mode' }] } } });
    assert.match((await w.call('validate', { draft: 'Target' })).issues.join(), /1 duplicate material id/);
    await w.call('raw_patch', { draft: 'Target', patch: { materials: { effects: [{ id: 'D4', type: 'text_effect' }, { id: 'D4', type: 'text_effect' }] } } });
    assert.deepEqual((await w.call('validate', { draft: 'Target' })).issues.filter(i => /duplicate/.test(i)), []);
  });
  test('a text effect onto a text material shared by two clips gives the target its own copy', async t => {
    const w = await world(t);
    const c = w.content('Target'), tr = c.tracks.find(x => x.type === 'text'), seg = tr.segments[0];
    const twin = { ...JSON.parse(JSON.stringify(seg)), id: 'SEG-TWIN', target_timerange: { start: 9e6, duration: 1e6 } };
    tr.segments.push(twin);
    w.add('Shared', c);
    await w.call('copy_asset', { fromDraft: 'Source', fromSegment: 'SEG-TEXT', asset: 'FX-TEXT', toDraft: 'Shared', toSegment: 'SEG-TEXT' });
    await w.call('save', { draft: 'Shared' });
    const after = w.content('Shared'), a = findSegment(after, 'SEG-TEXT'), b = findSegment(after, 'SEG-TWIN');
    assert.notEqual(a.material_id, b.material_id);
    assert.equal(JSON.parse(findMaterial(after, a.material_id).content).styles[0].effectStyle.id, '111');
    assert.equal(JSON.parse(findMaterial(after, b.material_id).content).styles[0].effectStyle, undefined);
    assert.deepEqual(b.extra_material_refs, seg.extra_material_refs);
  });
  test('a shorter sound drops keyframes and fades past the new end, and the old beats extra', async t => {
    const w = await world(t);
    const c = w.content('Target'), seg = findSegment(c, 'SEG-SOUND');
    c.materials.audio_fades = [{ id: 'FADE-1', type: 'audio_fade', fade_in_duration: 0.1 * US, fade_out_duration: 0.9 * US }];
    c.materials.beats = [{ id: 'BEATS-1', type: 'beats' }];
    seg.extra_material_refs.push('FADE-1', 'BEATS-1');
    seg.common_keyframes = [{ property_type: 'KFTypeVolume', keyframe_list: [{ time_offset: 0.2 * US, values: [1] }, { time_offset: 0.8 * US, values: [0.5] }] }, { property_type: 'KFTypeOther', keyframe_list: [{ time_offset: 0.9 * US, values: [1] }] }];
    w.add('Long', c);
    await w.call('copy_asset', { fromDraft: 'Source', fromSegment: 'SEG-SOUND', asset: 'MAT-SOUND', toDraft: 'Long', toSegment: 'SEG-SOUND' });
    await w.call('save', { draft: 'Long' });
    const after = w.content('Long'), s2 = findSegment(after, 'SEG-SOUND');
    assert.deepEqual(s2.common_keyframes.map(g => g.keyframe_list.map(p => p.time_offset)), [[0.2 * US]]);
    const fade = findMaterial(after, 'FADE-1');
    assert.deepEqual([fade.fade_in_duration, fade.fade_out_duration], [0.1 * US, 0.5 * US]);
    assert.equal(s2.extra_material_refs.includes('BEATS-1'), false);
    assert.equal(findMaterial(after, 'BEATS-1'), undefined);
  });
  test('an identical text_effect pair in two different lists is still a duplicate', async t => {
    const w = await world(t);
    const te = { id: 'X1', type: 'text_effect' };
    await w.call('raw_patch', { draft: 'Target', patch: { materials: { effects: [te], video_effects: [{ ...te }] } } });
    assert.match((await w.call('validate', { draft: 'Target' })).issues.join(), /1 duplicate material id/);
  });
  test('a half-referenced or unused text effect pair warns; a copied one does not', async t => {
    const w = await world(t);
    await copy(w, 'SEG-TEXT', 'FX-TEXT', 'SEG-TEXT');
    assert.deepEqual((await w.call('validate', { draft: 'Target' })).warnings.filter(x => /text effect/.test(x)), []);
    await w.call('raw_patch', { draft: 'Target', patch: { materials: { effects: [{ id: 'P1', type: 'text_effect' }, { id: 'P1', type: 'text_effect' }] } } });
    const v = await w.call('validate', { draft: 'Target' });
    assert.equal(v.issues.some(x => /duplicate/.test(x)), false);
    assert.ok(v.warnings.some(x => /text effect P1.*not used by any clip/.test(x)));
  });
});
