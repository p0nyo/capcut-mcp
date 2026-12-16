// capcut_set_voice_effect / capcut_remove_voice_effect (CC-103): voice effects on audio clips and on video clips with sound.
// The layout follows one real sample on an audio clip; everything here is made up.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, findSegment, findMaterial, media } from './helpers/harness.js';
import { US, OTHER_ID, sampleContent } from './helpers/fixtures.js';
import { SQLITE, asset, byCategory, writeCatalogue } from './helpers/catalogue.js';
import { unreferencedMaterials } from '../src/core.js';
import { cloneReason, paramDefs, withSettings, showParams } from '../src/voicefx.js';

const skip = SQLITE ? false : 'the sqlite3 command line tool is not installed';
const draft = 'Sample';
const voice = (id, title, extra) => asset(id, title, 26, { extra });
const CATALOGUE = [byCategory('voice-change', voice('7001', 'Robot Test'), voice('7002', 'Two Sliders'), voice('7003', 'Never Fetched'), voice('7004', 'Twin'), voice('7005', 'Twin'), voice('7006', 'No Sliders'),
  voice('7101', 'Converted', { is_voice_conversion: true }), voice('7102', 'Spoken As', { speaker_id: 'invented_speaker' }), voice('7103', 'Modelled', { tone_model_type: 'invented' }),
  voice('7104', 'Sung', { sts_style_id: 'invented' }), voice('7105', 'Home Made', { is_ugc: true }))];
const slider = (sliderName, defaultValue, parameterIndex = 0) => ({ parameterIndex, portIndex: 0, sliderName, minValue: 0, defaultValue, maxValue: 1 });
const SLIDERS = { '7001': [slider('strength', 1)], '7002': [slider('change_voice_param_pitch', 0.8), slider('change_voice_param_timbre', 0.25, 1)], '7004': [slider('strength', 1)], '7006': null };

async function world(t, { style = 'mac', copies, content } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-vfx-test-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cat = path.join(home, 'ressdk_db'), cache = path.join(home, 'effect');
  fs.mkdirSync(cat); fs.mkdirSync(cache, { recursive: true });
  await writeCatalogue(cat, '100', { main: CATALOGUE });
  for (const id of ['7001', '7002', '7004', '7006', '7101', '7102']) {
    const dir = path.join(cache, id, `hash${id}`); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'extra.json'), JSON.stringify({ setting: SLIDERS[id] === null ? {} : { audio_effect_parameters_change: SLIDERS[id] || [slider('strength', 1)] } }));
  }
  const w = await setup(t, { style, copies, env: { CAPCUT_CATALOGUE_DIR: cat, CAPCUT_ASSET_CACHE_DIR: cache, CAPCUT_CATALOGUE_REFRESH_SEC: '0', TMPDIR: home, TEMP: home, TMP: home } });
  w.cache = cache; w.cat = cat;
  const c = sampleContent(media);
  c.materials.videos[0].has_audio = true;
  content?.(c);
  w.add(draft, c, { copies, style });
  return w;
}
const set = (w, args) => w.call('set_voice_effect', { draft, ...args });
const rem = (w, args) => w.call('remove_voice_effect', { draft, ...args });
const look = w => w.call('read_timeline', { draft, detail: 'full' });
const refuses = async (w, tool, args, pattern) => {
  const disk = w.disk(), before = await look(w);
  await w.refuses(tool, { draft, ...args }, pattern);
  assert.deepEqual(w.disk(), disk); assert.deepEqual(await look(w), before);
};
const fx = c => c.materials.audio_effects || [];
const refs = (c, id) => findSegment(c, id).extra_material_refs;
const values = m => m.audio_adjust_params.map(p => p.value);

describe('voice effects: the pure parts', () => {
  test('sliders map 0..100 onto their own range; several sliders are set by name', () => {
    const list = paramDefs([{ sliderName: 'strength', minValue: 0.2, maxValue: 0.6, defaultValue: 0.4 }]);
    assert.equal(withSettings(list, { strength: 50 })[0].value, 0.4);
    assert.equal(withSettings(list, { strength: 100 })[0].value, 0.6);
    assert.equal(list[0].value, 0.4, 'the input is not changed');
    assert.deepEqual(showParams(withSettings(list, { strength: 25 })), { strength: 25, params: { strength: 25 } });
    const two = paramDefs(SLIDERS['7002']);
    assert.deepEqual(values({ audio_adjust_params: withSettings(two, { params: { Pitch: 10, change_voice_param_timbre: 90 } }) }), [0.1, 0.9]);
    assert.throws(() => withSettings(two, { strength: 10 }), /no strength slider.*pitch, timbre/);
    assert.throws(() => withSettings(two, { params: { volume: 10 } }), /no slider "volume"/);
    assert.throws(() => withSettings(list, { strength: 101 }), /0 to 100/);
    assert.throws(() => withSettings(list, { strength: 1, params: { strength: 2 } }), /twice/);
  });
  test('cloned, converted, speaker and user-made voices are recognised', () => {
    for (const m of [{ is_vc_clone_tone: true }, { vc_type: 'big_vc' }, { speaker_id: 'x' }, { is_ugc: true }]) assert.ok(cloneReason(m), JSON.stringify(m));
    assert.equal(cloneReason({ is_vc_clone_tone: false, vc_type: 'none', speaker_id: '', is_ugc: false }), null);
  });
});

for (const style of ['mac', 'windows']) describe(`voice effects: ${style} project`, { skip }, () => {
  test('audio clip: layout of the material, order in the extras, saved to every copy, read back', async t => {
    const w = await world(t, { style, copies: true });
    const r = await set(w, { segmentId: 'SEG-AUDIO', asset: 'robot test', strength: 40 });
    assert.equal(r.strength, 40); assert.ok(r.warnings.some(x => /UNVERIFIED/.test(x)));
    const c = await w.save();
    const [m] = fx(c);
    assert.deepEqual(Object.keys(m).sort(), ['id', 'constant_material_id', 'type', 'name', 'path', 'production_path', 'sub_type', 'time_range', 'speaker_id', 'resource_id', 'third_resource_id', 'source_platform', 'category_id', 'category_name', 'audio_adjust_params', 'is_vc_clone_tone', 'vc_type', 'is_ugc'].sort());
    assert.deepEqual([m.type, m.resource_id, m.name, m.path, m.speaker_id, m.is_vc_clone_tone, m.vc_type], ['audio_effect', '7001', 'Robot Test', path.join(w.cache, '7001', 'hash7001'), '', false, 'none']);
    assert.notEqual(m.constant_material_id, m.id);
    assert.deepEqual(m.audio_adjust_params, [{ value: 0.4, default_value: 1, parameterIndex: 0, portIndex: 0, name: 'strength', min_value: 0, max_value: 1 }]);
    assert.deepEqual(refs(c, 'SEG-AUDIO'), ['SPEED-AUDIO', m.id, 'BEATS-AUDIO']);
    assert.deepEqual(unreferencedMaterials(c), []);
    const v = await w.call('validate', { draft });
    assert.equal(v.ok, true); assert.deepEqual(v.warnings.filter(x => /voice/.test(x)), []);
    assert.deepEqual((await w.call('read_timeline', { draft })).tracks[1].segments[0].extras, ['voice_effect: Robot Test 40']);
    const full = (await w.call('read_segment', { draft, segmentId: 'SEG-AUDIO' })).segment;
    assert.ok(JSON.stringify(full).includes('"kind":"voice_effect"'));
  });
  test('video clip with sound: the default values are used, one undo step takes it away', async t => {
    const w = await world(t, { style });
    const before = await look(w);
    const r = await set(w, { segmentId: 'SEG-VIDEO', asset: '7002' });
    assert.deepEqual(r.params, { pitch: 80, timbre: 25 }); assert.equal(r.strength, undefined);
    assert.ok(r.warnings.some(x => /video clip/.test(x)));
    await w.call('undo', { draft });
    assert.deepEqual((await look(w)).tracks, before.tracks);
    await set(w, { segmentId: 'SEG-VIDEO', asset: '7002', params: { pitch: 30 } });
    const c = await w.save();
    assert.deepEqual(values(fx(c)[0]), [0.3, 0.25]);
  });
});

describe('voice effects: changing, replacing, removing', { skip }, () => {
  test('strength changes in place; another asset replaces it; remove leaves nothing behind', async t => {
    const w = await world(t);
    const a = await set(w, { segmentId: 'SEG-AUDIO', asset: '7001' });
    assert.equal(a.strength, 100);
    const b = await set(w, { segmentId: 'SEG-AUDIO', strength: 0 });
    assert.deepEqual([b.voiceEffectId, b.strength, b.updated], [a.voiceEffectId, 0, true]);
    const r = await set(w, { segmentId: 'SEG-AUDIO', asset: '7002' });
    assert.equal(r.replaced, 'Robot Test');
    let c = await w.save();
    assert.equal(fx(c).length, 1); assert.deepEqual(refs(c, 'SEG-AUDIO'), ['SPEED-AUDIO', r.voiceEffectId, 'BEATS-AUDIO']);
    const gone = await rem(w, { segmentId: 'SEG-AUDIO' });
    assert.equal(gone.removed[0].materialDeleted, true);
    c = await w.save();
    assert.deepEqual([fx(c), refs(c, 'SEG-AUDIO')], [[], ['SPEED-AUDIO', 'BEATS-AUDIO']]);
    assert.deepEqual(unreferencedMaterials(c), []);
  });
  test('a shared effect is copied before it is changed, and survives removal from one clip', async t => {
    const w = await world(t, { content: c => {
      c.materials.audio_effects = [{ id: 'VFX-1', type: 'audio_effect', name: 'Kept', resource_id: '555', path: '/invented', audio_adjust_params: [{ value: 1, default_value: 1, name: 'strength', min_value: 0, max_value: 1 }] }];
      for (const id of ['SEG-AUDIO', 'SEG-VIDEO']) findSegment(c, id).extra_material_refs.push('VFX-1');
    } });
    const r = await set(w, { segmentId: 'SEG-AUDIO', strength: 20 });
    assert.notEqual(r.voiceEffectId, 'VFX-1');
    let c = await w.save();
    assert.deepEqual([values(findMaterial(c, 'VFX-1')), values(findMaterial(c, r.voiceEffectId))], [[1], [0.2]]);
    assert.ok(refs(c, 'SEG-VIDEO').includes('VFX-1'));
    await set(w, { segmentId: 'SEG-VIDEO', asset: '7001' });
    c = await w.save();
    assert.equal(fx(c).some(m => m.id === 'VFX-1'), false, 'nothing uses it any more');
  });
  test('reuse from the project: same path and fields, no catalogue entry needed, defaults', async t => {
    const w = await world(t, { content: c => {
      c.materials.audio_effects = [{ id: 'VFX-1', constant_material_id: 'CONST-1', type: 'audio_effect', name: 'Project Only', resource_id: '555', path: '/invented', category_name: 'Invented', audio_adjust_params: [{ value: 0.1, default_value: 0.7, name: 'strength', min_value: 0, max_value: 1 }] }];
      findSegment(c, 'SEG-AUDIO').extra_material_refs.push('VFX-1');
    } });
    const r = await set(w, { segmentId: 'SEG-VIDEO', asset: 'project only' });
    assert.equal(r.strength, 70);
    const c = await w.save(), m = findMaterial(c, r.voiceEffectId);
    assert.equal(m.name, 'Project Only');
    assert.deepEqual([m.path, m.category_name, m.resource_id], ['/invented', 'Invented', '555']);
    assert.notEqual(m.constant_material_id, 'CONST-1');
    assert.deepEqual(values(findMaterial(c, 'VFX-1')), [0.1]);
  });
  test('dryRun changes nothing, on disk or in the session', async t => {
    const w = await world(t);
    const disk = w.disk(), before = await look(w);
    const r = await set(w, { segmentId: 'SEG-AUDIO', asset: '7001', dryRun: true });
    assert.equal(r.dryRun, true);
    assert.deepEqual(await look(w), before); assert.deepEqual(w.disk(), disk);
    await set(w, { segmentId: 'SEG-AUDIO', asset: '7001' });
    const mid = await look(w);
    assert.equal((await rem(w, { segmentId: 'SEG-AUDIO', dryRun: true })).dryRun, true);
    assert.deepEqual(await look(w), mid);
  });
  test('split gives each half its own effect; deleting the clips takes the materials along', async t => {
    const w = await world(t);
    await set(w, { segmentId: 'SEG-AUDIO', asset: '7001' });
    const { right } = await w.call('split_segment', { draft, segmentId: 'SEG-AUDIO', atSec: 1.5 });
    await set(w, { segmentId: right, strength: 30 });
    let c = await w.save();
    assert.equal(fx(c).length, 2);
    const of = id => findMaterial(c, refs(c, id).find(r => fx(c).some(m => m.id === r)));
    assert.deepEqual([values(of('SEG-AUDIO')), values(of(right))], [[1], [0.3]]);
    await w.call('delete_segment', { draft, segmentId: right });
    c = await w.save(); assert.equal(fx(c).length, 1);
    await w.call('ripple_delete', { draft, segmentId: 'SEG-AUDIO' });
    c = await w.save(); assert.equal(fx(c).length, 0); assert.deepEqual(unreferencedMaterials(c).filter(m => m.key === 'audio_effects'), []);
  });
  test('copy_asset: one voice effect per clip, only onto clips with sound, never a cloned voice', async t => {
    const w = await world(t, { content: c => {
      c.materials.audio_effects = [{ id: 'VFX-VC', type: 'audio_effect', name: 'Cloned', resource_id: '556', is_vc_clone_tone: true }];
      findSegment(c, 'SEG-VIDEO').extra_material_refs.push('VFX-VC');
    } });
    const a = await set(w, { segmentId: 'SEG-AUDIO', asset: '7001' });
    const copy = (fromSegment, asset, toSegment) => ({ fromDraft: draft, fromSegment, asset, toDraft: draft, toSegment });
    await refuses(w, 'copy_asset', copy('SEG-VIDEO', 'VFX-VC', 'SEG-AUDIO'), /refused: it is a cloned voice/);
    await refuses(w, 'copy_asset', copy('SEG-AUDIO', a.voiceEffectId, 'SEG-TEXT'), /it has no sound/);
    await refuses(w, 'copy_asset', copy('SEG-AUDIO', a.voiceEffectId, 'SEG-IMAGE'), /it has no sound/);
    await rem(w, { segmentId: 'SEG-VIDEO' });
    await set(w, { segmentId: 'SEG-VIDEO', asset: '7002' });
    await w.call('copy_asset', copy('SEG-AUDIO', a.voiceEffectId, 'SEG-VIDEO'));
    const c = await w.save(), on = refs(c, 'SEG-VIDEO').map(r => fx(c).find(m => m.id === r)).filter(Boolean);
    assert.deepEqual(on.map(m => m.name), ['Robot Test']);
    await rem(w, { segmentId: 'SEG-AUDIO' });
    await w.call('copy_asset', copy('SEG-VIDEO', on[0].id, 'SEG-AUDIO'));   // the pending id of the copy on the video clip
    const d = await w.save(), ids = refs(d, 'SEG-AUDIO');
    assert.deepEqual([ids[0], ids[2], ids.length], ['SPEED-AUDIO', 'BEATS-AUDIO', 3], 'listed before the beats, as CapCut does');
  });
  test('a non-main timeline is edited alone', async t => {
    const w = await world(t, { copies: true });
    const main = w.content();
    await set(w, { timeline: OTHER_ID, segmentId: 'SEG-AUDIO', asset: '7001' });
    await w.call('save', { draft, timeline: OTHER_ID });
    assert.deepEqual(w.content(), main);
  });
});

describe('voice effects: refusals leave the project untouched', { skip }, () => {
  test('clips without sound, unknown, ambiguous and undownloaded assets, bad values', async t => {
    const w = await world(t, { content: c => { c.materials.videos.push({ ...c.materials.videos[0], id: 'MAT-SILENT', has_audio: false }); c.tracks[0].segments.push({ ...structuredClone(c.tracks[0].segments[0]), id: 'SEG-SILENT', material_id: 'MAT-SILENT', extra_material_refs: [], target_timerange: { start: 3 * US, duration: US } }); } });
    for (const [args, pattern] of [
      [{ segmentId: 'SEG-IMAGE', asset: '7001' }, /needs a clip with sound/], [{ segmentId: 'SEG-TEXT', asset: '7001' }, /needs a clip with sound/],
      [{ segmentId: 'SEG-SILENT', asset: '7001' }, /marks its media as silent/], [{ segmentId: 'nope', asset: '7001' }, /not found/],
      [{ segmentId: 'SEG-AUDIO', asset: 'nothing like this' }, /no voice effect/], [{ segmentId: 'SEG-AUDIO', asset: 'Twin' }, /matches several/],
      [{ segmentId: 'SEG-AUDIO', asset: 'Never Fetched' }, /not downloaded/], [{ segmentId: 'SEG-AUDIO' }, /give asset/], [{ segmentId: 'SEG-AUDIO', strength: 10 }, /give asset/],
      [{ segmentId: 'SEG-AUDIO', asset: '7001', strength: 101 }, /100/], [{ segmentId: 'SEG-AUDIO', asset: '7002', strength: 50 }, /no strength slider/],
      [{ segmentId: 'SEG-AUDIO', asset: '7006', strength: 50 }, /no sliders/], [{ segmentId: 'SEG-AUDIO', asset: '7001', params: { echo: 1 } }, /no slider "echo"/],
    ]) await refuses(w, 'set_voice_effect', args, pattern);
    await refuses(w, 'remove_voice_effect', { segmentId: 'SEG-AUDIO' }, /has no voice effect/);
    await set(w, { segmentId: 'SEG-AUDIO', asset: '7006' });
    await refuses(w, 'set_voice_effect', { segmentId: 'SEG-AUDIO' }, /nothing to change/);
    await refuses(w, 'set_voice_effect', { segmentId: 'SEG-AUDIO', asset: '7001', strength: -1 }, /0/);
  });
  test('a video whose project entry does not say whether it has sound is checked in the file', async t => {
    const w = await world(t, { content: c => { delete c.materials.videos[0].has_audio; } });
    await refuses(w, 'set_voice_effect', { segmentId: 'SEG-VIDEO', asset: '7001' }, /checked the file/);
  });
  test('voices the catalogue marks as AI, speech to song or user-made are refused, downloaded or not', async t => {
    const w = await world(t);
    for (const id of ['7101', '7102', '7103', '7104', '7105']) await refuses(w, 'set_voice_effect', { segmentId: 'SEG-AUDIO', asset: id }, /refused.*cloning/);
    const found = await w.call('search_assets', { type: 'voice_effect', query: 'Converted' });
    assert.equal(found.results[0].imitatesVoice, true);
    assert.equal((await w.call('search_assets', { type: 'voice_effect', query: 'Robot Test' })).results[0].imitatesVoice, undefined);
  });
  test('the same in a project: marked materials, and ones only the catalogue knows about, can be removed but not applied or changed', async t => {
    const w = await world(t, { content: c => {
      const m = (id, resource_id, more) => ({ id, type: 'audio_effect', name: `Voice ${resource_id}`, resource_id, path: '/invented', audio_adjust_params: [{ value: 1, default_value: 1, name: 'strength', min_value: 0, max_value: 1 }], ...more });
      c.materials.audio_effects = [m('VFX-SPEAKER', '601', { speaker_id: 'someone' }), m('VFX-CAT', '7101')];
      findSegment(c, 'SEG-AUDIO').extra_material_refs.push('VFX-SPEAKER'); findSegment(c, 'SEG-VIDEO').extra_material_refs.push('VFX-CAT');
    } });
    await refuses(w, 'set_voice_effect', { segmentId: 'SEG-VIDEO', asset: 'VFX-SPEAKER' }, /refused/);
    await refuses(w, 'set_voice_effect', { segmentId: 'SEG-AUDIO', asset: 'VFX-CAT' }, /refused/);
    await refuses(w, 'set_voice_effect', { segmentId: 'SEG-AUDIO', strength: 10 }, /can only be removed/);
    await rem(w, { segmentId: 'SEG-AUDIO' });
    assert.equal(fx(await w.save()).some(m => m.id === 'VFX-SPEAKER'), false);
  });
  const marked = c => {
    c.materials.audio_effects = [{ id: 'VFX-CAT', type: 'audio_effect', name: 'Looks Plain', resource_id: '7101', path: '/invented', audio_adjust_params: [{ value: 1, default_value: 1, name: 'strength', min_value: 0, max_value: 1 }] }];
    findSegment(c, 'SEG-AUDIO').extra_material_refs.push('VFX-CAT');
  };
  const copy = { fromDraft: draft, fromSegment: 'SEG-AUDIO', asset: 'VFX-CAT', toDraft: draft, toSegment: 'SEG-VIDEO' };
  test('a voice only the catalogue marks: not changed by strength alone, not copied; carried copies warn', async t => {
    const w = await world(t, { content: marked });
    await refuses(w, 'set_voice_effect', { segmentId: 'SEG-AUDIO', strength: 10 }, /refused.*can only be removed/);
    await refuses(w, 'set_voice_effect', { segmentId: 'SEG-AUDIO', strength: 10, dryRun: true }, /refused/);
    const disk = w.disk(), before = await look(w);
    await w.refuses('copy_asset', copy, /refused: CapCut's catalogue marks it/);
    assert.deepEqual([w.disk(), await look(w)], [disk, before]);
    const dup = await w.call('copy_segments', { fromDraft: draft, segmentIds: ['SEG-AUDIO'], toDraft: draft });
    assert.ok(dup.warnings.some(x => /carries the voice effect "Looks Plain"/.test(x)));
    const swap = await w.call('replace_media', { draft, segmentId: 'SEG-AUDIO', file: media.audio });
    assert.ok(swap.warnings.some(x => /carries the voice effect/.test(x)));
  });
  test('a catalogue that cannot be read is said; the project marks still refuse', async t => {
    const w = await world(t, { content: marked });
    fs.rmSync(w.cat, { recursive: true });
    const unread = r => assert.ok(r.warnings.some(x => /catalogue could not be read/.test(x)), JSON.stringify(r.warnings));
    unread(await set(w, { segmentId: 'SEG-AUDIO', strength: 10 }));
    unread(await set(w, { segmentId: 'SEG-AUDIO', asset: 'Looks Plain', strength: 20 }));
    unread(await w.call('copy_asset', { ...copy, asset: (await set(w, { segmentId: 'SEG-AUDIO', strength: 30 })).voiceEffectId }));
    unread(await w.call('copy_segments', { fromDraft: draft, segmentIds: ['SEG-AUDIO'], toDraft: draft }));
  });
  test('the mark of any catalogue database counts', async t => {
    const w = await world(t);
    await writeCatalogue(w.cat, '200', { main: [byCategory('voice-change', voice('7101', 'Converted'))] });
    const old = new Date(Date.now() - 86400e3);
    for (const f of fs.readdirSync(path.join(w.cat, '100'))) fs.utimesSync(path.join(w.cat, '100', f), old, old);   // the unmarked one is read first
    await refuses(w, 'set_voice_effect', { segmentId: 'SEG-AUDIO', asset: '7101' }, /refused.*cloning/);
  });
  test('a clip listing two voice effects is not changed', async t => {
    const w = await world(t, { content: c => {
      c.materials.audio_effects = ['A', 'B'].map(id => ({ id, type: 'audio_effect', name: id, resource_id: id, audio_adjust_params: [] }));
      findSegment(c, 'SEG-AUDIO').extra_material_refs.push('A', 'B');
    } });
    await refuses(w, 'set_voice_effect', { segmentId: 'SEG-AUDIO', asset: '7001' }, /lists 2 voice effects/);
  });
  test('validate reports a stray, doubled or out-of-range voice effect', async t => {
    const w = await world(t, { content: c => {
      const m = (id, value) => ({ id, type: 'audio_effect', name: id, audio_adjust_params: [{ value, name: 'strength', min_value: 0, max_value: 1 }] });
      c.materials.audio_effects = [m('A', 2), m('B', 1), m('STRAY', 1)];
      findSegment(c, 'SEG-AUDIO').extra_material_refs.push('A', 'B'); findSegment(c, 'SEG-IMAGE').extra_material_refs.push('B');
    } });
    const text = (await w.call('validate', { draft })).warnings.join('\n');
    for (const p of [/lists 2 voice effects/, /SEG-IMAGE has a voice effect but no sound/, /STRAY.*used by no clip/, /strength 2, outside/]) assert.match(text, p);
  });
});
