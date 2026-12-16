// capcut_adjust (CC-065): basic picture adjustments as materials.effects entries. No real project holds a touched slider: the value scale is UNVERIFIED.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, findSegment, findMaterial, media } from './helpers/harness.js';
import { OTHER_ID, sampleContent } from './helpers/fixtures.js';
import { unreferencedMaterials } from '../src/core.js';
import { SQLITE, asset, byCategory, writeCatalogue } from './helpers/catalogue.js';
import { ADJUSTS, byName, toStored, toUi, insertIndex } from '../src/adjust.js';

const draft = 'Sample', BUNDLE = '7501974767453474064';

async function world(t, { style = 'mac', copies, content, bundle = true, catalogue = false } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-adj-test-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cache = path.join(home, 'effect'); fs.mkdirSync(cache, { recursive: true });
  if (bundle) fs.mkdirSync(path.join(cache, BUNDLE, 'hashbundle'), { recursive: true });
  const env = { CAPCUT_ASSET_CACHE_DIR: cache, TMPDIR: home, TEMP: home, TMP: home };
  if (catalogue) {
    const cat = path.join(home, 'ressdk_db'); fs.mkdirSync(cat);
    await writeCatalogue(cat, '100', { main: [byCategory('flt', asset('9001', 'Warm Tone', 12)), byCategory('fx', asset('8001', 'Soft Blur', 7))] });
    for (const id of ['9001', '8001']) { const d = path.join(cache, id, `hash${id}`); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'config.json'), '{}'); fs.writeFileSync(path.join(d, 'extra.json'), '{}'); }
    Object.assign(env, { CAPCUT_CATALOGUE_DIR: cat, CAPCUT_CATALOGUE_REFRESH_SEC: '0' });
  }
  const w = await setup(t, { style, copies, env });
  w.cache = cache;
  if (content) { const c = sampleContent(media); content(c); w.add(draft, c, { copies, style }); }
  return w;
}
const adj = (w, args) => w.call('adjust', { draft, segmentId: 'SEG-VIDEO', ...args });
const refuses = async (w, args, pattern) => {
  const disk = w.disk(), look = () => w.call('read_timeline', { draft, detail: 'full' }), before = await look();
  await w.refuses('adjust', { draft, segmentId: 'SEG-VIDEO', ...args }, pattern);
  assert.deepEqual(w.disk(), disk); assert.deepEqual(await look(), before);
};
const entries = (c, id = 'SEG-VIDEO') => findSegment(c, id).extra_material_refs.map(r => findMaterial(c, r)).filter(m => m && ADJUSTS.some(a => a.type === m.type));
const types = (c, id) => entries(c, id).map(m => m.type);

describe('adjust: pure helpers', () => {
  test('names, ranges, storage scale', () => {
    assert.equal(ADJUSTS.length, 13);
    assert.equal(byName('Highlight').name, 'highlights'); assert.equal(byName('grain').type, 'particle'); assert.equal(byName('nope'), undefined);
    assert.equal(toStored(33.3), 0.333); assert.equal(toUi(0.333), 33.3); assert.equal(toStored(-100), -1); assert.equal(toUi('x'), null);
    assert.deepEqual([byName('fade').min, byName('fade').max, byName('vignette').min], [0, 100, -100]);
  });
  test('insertIndex keeps the app order', () => {
    const kinds = { s: 'speeds', a: 'effects', b: 'effects', c: 'canvases' }, tp = { a: 'sharpen', b: 'particle' };
    const k = id => kinds[id], ty = id => tp[id];
    assert.equal(insertIndex(['s', 'a', 'b', 'c'], k, ty, 'clear'), 2);
    assert.equal(insertIndex(['s', 'a', 'b', 'c'], k, ty, 'brightness'), 1);
    assert.equal(insertIndex(['s', 'c'], k, ty, 'fade'), 1);
  });
});

for (const style of ['mac', 'windows']) describe(`adjust: ${style} project`, () => {
  test('set: entry layout from the bundle, value = slider / 100, listed once before the canvas, enable_adjust; partial update keeps the rest', async t => {
    const w = await world(t, { style, copies: true });
    const r = await adj(w, { settings: { brightness: 25, sharpen: 40 } });
    assert.deepEqual(r.adjust, { brightness: 25, sharpen: 40 }); assert.deepEqual(r.was, {}); assert.equal(r.changed, true);
    assert.ok(r.warnings.some(x => /UNVERIFIED/.test(x)));
    let c = await w.save();
    const seg = findSegment(c, 'SEG-VIDEO'), [b, sh] = entries(c);
    assert.deepEqual(types(c), ['brightness', 'sharpen']); assert.equal(seg.enable_adjust, true);
    assert.deepEqual([b.value, sh.value, b.name, b.adjust_params, b.resource_id, b.effect_id], [0.25, 0.4, '', [], BUNDLE, BUNDLE]);
    assert.equal(b.path, path.join(w.cache, BUNDLE, 'hashbundle')); assert.equal(typeof b.resource_id, 'string');
    assert.deepEqual(seg.extra_material_refs.slice(0, 2), ['SPEED-VIDEO', b.id]);
    assert.equal(seg.extra_material_refs.at(-1), 'CANVAS-VIDEO');
    assert.equal(seg.extra_material_refs.filter(x => x === b.id).length, 1);
    assert.deepEqual(unreferencedMaterials(c), []);
    const r2 = await adj(w, { settings: { contrast: -10, brightness: 30 } });
    assert.deepEqual(r2.adjust, { brightness: 30, contrast: -10, sharpen: 40 }); assert.deepEqual(r2.set.sort(), ['brightness', 'contrast']);
    c = await w.save();
    assert.deepEqual(types(c), ['brightness', 'contrast', 'sharpen']);   // app order
    assert.equal(entries(c)[0].id, b.id, 'updated in place'); assert.equal(entries(c)[2].value, 0.4);
    const same = await adj(w, { settings: { sharpen: 40 } }); assert.equal(same.changed, false);
  });

  test('refused: unknown name, out of range, non-number, nothing, both, wrong clip, no bundle; nothing changes', async t => {
    const w = await world(t, { style });
    await refuses(w, { settings: { sparkle: 1 } }, /unknown adjustment "sparkle"/);
    await refuses(w, { settings: { brightness: 100.5 } }, /outside -100 to 100/);
    await refuses(w, { settings: { fade: -1 } }, /outside 0 to 100/);
    await refuses(w, { settings: { brightness: 10, contrast: 101 } }, /outside/);
    await refuses(w, { settings: { brightness: 'x' } }, /(finite number|Invalid|expected number)/);
    await refuses(w, { settings: { highlights: 1, highlight: 2 } }, /twice/);
    await refuses(w, {}, /nothing to do/);
    await refuses(w, { settings: { brightness: 1 }, reset: true }, /not both/);
    await refuses(w, { settings: {}, reset: ['bogus'] }, /unknown adjustment/);
    await w.refuses('adjust', { draft, segmentId: 'SEG-AUDIO', settings: { brightness: 1 } }, /only video and image/);
    await w.refuses('adjust', { draft, segmentId: 'NOPE', settings: { brightness: 1 } }, /segment not found/);
    const w2 = await world(t, { style, bundle: false });
    await w2.refuses('adjust', { draft, segmentId: 'SEG-VIDEO', settings: { brightness: 1 } }, /does not invent paths/);
    await w2.refuses('adjust', { draft, segmentId: 'SEG-VIDEO', settings: { brightness: 1 }, dryRun: true }, /does not invent paths/);
  });

  test('a project that already has an adjust entry is the template; ids above 2^53 stay strings', async t => {
    const big = '7501974767453474064';
    const w = await world(t, { style, bundle: false, content: c => {
      c.materials.effects = [{ id: 'ADJ-OLD', type: 'sharpen', effect_id: big, resource_id: big, name: '', path: '/made/up/effect/' + big + '/h', value: 0, version: 'v1', adjust_params: [], source_platform: 1, keep_me: { a: 1 } }];
      c.tracks[0].segments[0].extra_material_refs.splice(1, 0, 'ADJ-OLD');
    } });
    await adj(w, { settings: { clarity: 5 } });
    const c = await w.save(); const m = entries(c).find(x => x.type === 'clear');
    assert.deepEqual([m.resource_id, m.effect_id, m.path, m.keep_me, m.value, m.version], [big, big, '/made/up/effect/' + big + '/h', { a: 1 }, 0.05, '']);
    assert.deepEqual(types(c), ['sharpen', 'clear']);
    assert.ok(JSON.stringify(c).includes(`"resource_id": "${big}"`) || JSON.stringify(c).includes(`"resource_id":"${big}"`));
  });

  test('reset: all, or named; removes the entry and its material, other extras stay', async t => {
    const w = await world(t, { style });
    const look = () => w.call('read_timeline', { draft, detail: 'full' });
    await adj(w, { settings: { brightness: 1, sharpen: 2, grain: 3 } });
    const r = await adj(w, { reset: ['Sharpen'] });
    assert.deepEqual(r.adjust, { brightness: 1, grain: 3 }); assert.deepEqual(r.reset, ['sharpen']);
    let c = await w.save(); assert.deepEqual(types(c), ['brightness', 'particle']); assert.equal(c.materials.effects.length, 2);
    assert.equal((await adj(w, { reset: ['fade'] })).changed, false);
    const r2 = await adj(w, { reset: true });
    assert.deepEqual(r2.adjust, {}); c = await w.save();
    assert.deepEqual(c.materials.effects || [], []); assert.deepEqual(findSegment(c, 'SEG-VIDEO').extra_material_refs, ['SPEED-VIDEO', 'CANVAS-VIDEO']);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.deepEqual((await look()).tracks?.length ?? 1, (await look()).tracks?.length ?? 1);
  });

  test('a shared entry is copied on write (set), and reset on one clip leaves the other alone', async t => {
    const w = await world(t, { style, content: c => {
      c.materials.effects = [{ id: 'ADJ-S', type: 'sharpen', effect_id: '1', resource_id: '1', name: '', path: '/x/1/h', value: 0.1, version: 'v1', adjust_params: [] }];
      for (const s of c.tracks[0].segments) s.extra_material_refs.splice(1, 0, 'ADJ-S');
    } });
    const r = await adj(w, { settings: { sharpen: 50 } });
    assert.ok(r.warnings.some(x => /own copy/.test(x)));
    let c = await w.save();
    assert.equal(findMaterial(c, 'ADJ-S').value, 0.1);
    const mine = entries(c)[0]; assert.notEqual(mine.id, 'ADJ-S'); assert.equal(mine.value, 0.5);
    assert.deepEqual(entries(c, 'SEG-IMAGE').map(m => m.id), ['ADJ-S']);
    await adj(w, { reset: true }); c = await w.save();
    assert.deepEqual(entries(c, 'SEG-IMAGE').map(m => m.value), [0.1]); assert.deepEqual(unreferencedMaterials(c), []);
  });

  test('delete_segment, ripple_delete, delete_track drop the entries; split gives each half its own; copy_segments copies them', async t => {
    const w = await world(t, { style });
    await adj(w, { settings: { brightness: 10, vignette: -20 } });
    await adj(w, { segmentId: 'SEG-IMAGE', settings: { contrast: 5 } });
    const sp = await w.call('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 1 });
    let c = await w.save();
    const l = entries(c, sp.left), rt = entries(c, sp.right);
    assert.deepEqual([l.length, rt.length], [2, 2]); assert.ok(l.every((m, i) => m.id !== rt[i].id && m.value === rt[i].value));
    await w.call('copy_segments', { fromDraft: draft, toDraft: draft, segmentIds: [sp.left], atSec: 2.5 });
    c = await w.save();
    const ids = new Map();
    for (const s of c.tracks.flatMap(x => x.segments)) for (const x of s.extra_material_refs) if (ADJUSTS.some(a => a.type === findMaterial(c, x)?.type)) ids.set(x, (ids.get(x) || 0) + 1);
    assert.equal(ids.size, 7); assert.ok([...ids.values()].every(n => n === 1));
    assert.deepEqual(unreferencedMaterials(c), []);
    await w.call('delete_segment', { draft, segmentId: sp.left });
    await w.call('ripple_delete', { draft, segmentId: sp.right });
    await w.call('delete_segment', { draft, segmentId: 'SEG-IMAGE' });
    c = await w.save();
    assert.deepEqual(unreferencedMaterials(c).filter(x => x.key === 'effects'), []);
    assert.equal((c.materials.effects || []).length, 2, 'only the copy keeps its two');
    assert.equal((await w.call('validate', { draft })).warnings.filter(x => /adjust/.test(x)).length, 0);
    const trk = c.tracks.findIndex(x => x.segments.some(s => entries(c, s.id).length));
    await w.call('delete_track', { draft, trackIndex: trk, confirm: true });
    c = await w.save(); assert.deepEqual(c.materials.effects || [], []);
  });

  test('read_timeline and read_segment show the adjustments, in UI units', async t => {
    const w = await world(t, { style });
    await adj(w, { settings: { saturation: -15, grain: 12.5 } });
    const full = await w.call('read_timeline', { draft, detail: 'full' }), brief = await w.call('read_timeline', { draft });
    assert.ok(JSON.stringify(full).includes('"adjust":{"saturation":-15,"grain":12.5}'));
    assert.ok(JSON.stringify(brief).includes('adjust: saturation -15'));
    const seg = await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' });
    assert.ok(JSON.stringify(seg).includes('"saturation":-15') || JSON.stringify(seg).includes('"value":-15'));
    assert.equal(JSON.stringify(await w.call('read_segment', { draft, segmentId: 'SEG-IMAGE' })).includes('adjust'), false);
  });

  test('validate warns: orphan entry, out-of-range value, listed on an audio clip, two of one slider', async t => {
    const mk = (id, type, value) => ({ id, type, effect_id: '1', resource_id: '1', name: '', path: '/x', value, version: '', adjust_params: [] });
    const w = await world(t, { style, content: c => {
      c.materials.effects = [mk('A1', 'sharpen', 0), mk('A2', 'tone', 2), mk('A3', 'fade', -0.5), mk('A4', 'shadow', 0.2), mk('A5', 'clear', 0.1), mk('A6', 'clear', 0.2)];
      c.tracks[0].segments[0].extra_material_refs.splice(1, 0, 'A2', 'A3', 'A5', 'A6');
      c.tracks[1].segments[0].extra_material_refs.push('A4');
    } });
    const v = (await w.call('validate', { draft })).warnings.filter(x => /adjust/i.test(x)).join('\n');
    assert.match(v, /A1/); assert.match(v, /A2.*outside/); assert.match(v, /A3.*outside/); assert.match(v, /shadows/); assert.match(v, /lists 2 "clarity"/);
    const clean = await world(t, { style }); await adj(clean, { settings: { fade: 100, vignette: -100 } });
    assert.deepEqual((await clean.call('validate', { draft })).warnings.filter(x => /adjust/i.test(x)), []);
  });

  test('dryRun changes nothing; undo restores; a refused set rolls back', async t => {
    const w = await world(t, { style });
    const look = () => w.call('read_timeline', { draft, detail: 'full' }), s0 = await look(), disk = w.disk();
    const d = await adj(w, { settings: { brightness: 9 }, dryRun: true });
    assert.equal(d.dryRun, true); assert.deepEqual(d.adjust, { brightness: 9 }); assert.deepEqual(await look(), s0); assert.deepEqual(w.disk(), disk);
    await adj(w, { settings: { brightness: 9 } }); await adj(w, { settings: { brightness: 12, contrast: 1 } }); await adj(w, { reset: true });
    const names = []; for (let i = 0; i < 3; i++) names.push((await w.call('undo', { draft })).undid);
    assert.deepEqual(names, ['adjust', 'adjust', 'adjust']); assert.deepEqual(await look(), s0);
    assert.deepEqual(w.disk(), disk);
  });
});

const mkE = (id, type, value = 0, name = '') => ({ id, type, effect_id: '1', resource_id: '1', name, path: '/x/1/h', value, version: '', adjust_params: [] });
const UNV = /^UNVERIFIED in CapCut: no real project holds a slider that was moved/;

for (const style of ['mac', 'windows']) describe(`adjust: review gaps, ${style}`, () => {
  test('a named entry with an adjust type word is another effect: ignored by adjust, survives reset: true, not shown', async t => {
    const w = await world(t, { style, content: c => {
      c.materials.effects = [mkE('NAMED', 'sharpen', 0.3, 'Invented Sharpen')];
      c.tracks[0].segments[0].extra_material_refs.splice(1, 0, 'NAMED');
    } });
    const r = await adj(w, { settings: { sharpen: 10 } });
    assert.deepEqual(r.was, {}); assert.deepEqual(r.adjust, { sharpen: 10 });
    await adj(w, { reset: true });
    const c = await w.save();
    assert.equal(findMaterial(c, 'NAMED').value, 0.3); assert.ok(findSegment(c, 'SEG-VIDEO').extra_material_refs.includes('NAMED'));
    assert.deepEqual(entries(c).map(m => m.id), ['NAMED']); assert.equal(c.materials.effects.length, 1);
    assert.deepEqual((await w.call('validate', { draft })).warnings.filter(x => /adjust/i.test(x)), []);
  });

  test('a clip listing two entries of one slider is refused by set and by reset; nothing changes', async t => {
    const w = await world(t, { style, content: c => {
      c.materials.effects = [mkE('D1', 'clear', 0.1), mkE('D2', 'clear', 0.2)];
      c.tracks[0].segments[0].extra_material_refs.splice(1, 0, 'D1', 'D2');
    } });
    await refuses(w, { settings: { clarity: 5 } }, /lists 2 "clarity" entries/);
    await refuses(w, { reset: ['clarity'] }, /lists 2 "clarity" entries/);
    await refuses(w, { reset: true }, /lists 2 "clarity" entries/);
    await adj(w, { settings: { sharpen: 5 } });   // other sliders are fine
  });

  test('a reset is refused when something other than a clip still names the entry', async t => {
    const w = await world(t, { style, content: c => {
      c.materials.effects = [mkE('KEEP', 'fade', 0.2)];
      c.tracks[0].segments[0].extra_material_refs.splice(1, 0, 'KEEP');
      c.keeper_note = { points_at: 'KEEP' };
    } });
    await refuses(w, { reset: ['fade'] }, /also used by .*nothing changed/);
  });

  test('warnings: the base UNVERIFIED text, and the never-seen type names text, each on its own', async t => {
    const w = await world(t, { style });
    const a = await adj(w, { settings: { sharpen: 5 } });   // a type real projects hold: only the base and the range warnings
    assert.ok(a.warnings.some(x => UNV.test(x))); assert.equal(a.warnings.some(x => /no real project holds an entry of this type/.test(x)), false);
    assert.ok(a.warnings.some(x => /^UNVERIFIED: sharpen, clarity and grain are limited to 0\.\.100/.test(x)));
    const b = await adj(w, { settings: { brightness: 5, tint: 1, fade: 3 } });
    const fresh = b.warnings.find(x => /^UNVERIFIED: brightness, tint - no real project holds an entry of this type, so its type name and version string come from the app's bundle folder names$/.test(x));
    assert.ok(fresh, JSON.stringify(b.warnings));
    assert.ok(b.warnings.some(x => UNV.test(x) && /slider \/ 100/.test(x)));
    const none = await adj(w, { settings: { brightness: 5 } });   // nothing changed: no warnings
    assert.equal(none.changed, false); assert.equal(none.warnings, undefined);
  });

  test('set_filter, add_effect and remove_effect on the same clip leave the adjust entries alone', { skip: SQLITE ? false : 'no sqlite3' }, async t => {
    const w = await world(t, { style, catalogue: true });
    await adj(w, { settings: { brightness: 10, grain: 20 } });
    const before = entries(await w.save()).map(m => JSON.stringify(m));
    await w.call('set_filter', { draft, asset: 'Warm Tone', segmentId: 'SEG-VIDEO', strength: 50 });
    const fx = await w.call('add_effect', { draft, asset: '8001', segmentId: 'SEG-VIDEO' });
    let c = await w.save();
    assert.deepEqual(entries(c).map(m => JSON.stringify(m)), before);
    assert.equal((await adj(w, { reset: ['grain'] })).adjust.brightness, 10);
    await w.call('remove_effect', { draft, segmentId: 'SEG-VIDEO' });
    await w.call('remove_filter', { draft, segmentId: 'SEG-VIDEO' });
    c = await w.save();
    assert.deepEqual(types(c), ['brightness']); assert.ok(fx);
    assert.equal(findSegment(c, 'SEG-VIDEO').extra_material_refs.filter(x => findMaterial(c, x)?.type === 'brightness').length, 1);
    assert.deepEqual(unreferencedMaterials(c).filter(x => x.key === 'effects' || x.key === 'filters' || x.key === 'video_effects'), []);
    await w.refuses('remove_effect', { draft, segmentId: 'SEG-VIDEO' }, /no video effect/);
    assert.deepEqual(types(await w.save()), ['brightness']);
  });
});

test('another timeline: only it changes', async t => {
  const w = await world(t, { style: 'mac', copies: true });
  const before = fs.readFileSync(w.mainFile(), 'utf8');
  const other = JSON.parse(fs.readFileSync(w.file(`Timelines/${OTHER_ID}/draft_info.json`), 'utf8'));
  const seg = other.tracks.flatMap(x => x.segments).find(s => other.materials.videos.some(m => m.id === s.material_id));
  const r = await w.call('adjust', { draft, timeline: OTHER_ID, segmentId: seg.id, settings: { exposure: 7 } });
  assert.deepEqual(r.adjust, { exposure: 7 });
  await w.call('save', { draft, timeline: OTHER_ID });
  const saved = JSON.parse(fs.readFileSync(w.file(`Timelines/${OTHER_ID}/draft_info.json`), 'utf8'));
  assert.equal(saved.materials.effects.find(m => m.type === 'light_sensation').value, 0.07);
  assert.equal(fs.readFileSync(w.mainFile(), 'utf8'), before);
  assert.equal(JSON.parse(fs.readFileSync(w.mainFile(), 'utf8')).materials.effects, undefined);
});

test('mutation checks: the tests above fail without the behaviour', () => {
  assert.notEqual(toStored(10), 10);                            // storing the UI value unscaled would break every value assertion
  assert.equal(byName('fade').min, 0);                          // fade below 0 must stay refused
  assert.equal(insertIndex(['x'], () => 'effects', () => 'particle', 'brightness'), 0);   // order is by the app's list, not append
});
