// capcut_adjust settings.hsl (CC-067): one materials.hsl entry per colour. No real project holds a moved slider: UNVERIFIED in CapCut.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, findSegment, findMaterial, media } from './helpers/harness.js';
import { OTHER_ID, sampleContent } from './helpers/fixtures.js';
import { unreferencedMaterials } from '../src/core.js';
import { HSL_BANDS, parseHsl, splitHsl, hslIndex } from '../src/hsl.js';

const draft = 'Sample', BUNDLE = '7501974767453474064';

async function world(t, { style = 'mac', copies, content, bundle = true } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-hsl-test-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cache = path.join(home, 'effect'); fs.mkdirSync(cache, { recursive: true });
  if (bundle) fs.mkdirSync(path.join(cache, BUNDLE, 'hashbundle'), { recursive: true });
  const w = await setup(t, { style, copies, env: { CAPCUT_ASSET_CACHE_DIR: cache, TMPDIR: home, TEMP: home, TMP: home } });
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
const entries = (c, id = 'SEG-VIDEO') => findSegment(c, id).extra_material_refs.map(r => findMaterial(c, r)).filter(m => m?.type === 'hsl');
const hsl = (color, values = { hue: 0, saturation: 0, lightness: 0 }) => ({ hsl: { [color]: values } });
const mkH = (id, type, over = {}) => ({ id, constant_material_id: `CONST-${id}`, hsl_color_type: type, hue: 0, saturation: 0, lightness: 0, interacting: true, version: '1', path: '/made/up/bundle/h', type: 'hsl', lumi_hub_path: '/made/up/bundle/h/lumi_hub_path', custom_color: '#FFE64444', resource_id: '', source_platform: 0 });
const put = (c, list, segIndex = 0) => { c.materials.hsl = [...(c.materials.hsl || []), ...list]; const s = c.tracks[0].segments[segIndex]; s.extra_material_refs.splice(1, 0, ...list.map(m => m.id)); s.enable_hsl = true; };
const MAIN = /^UNVERIFIED in CapCut: no real project holds a moved HSL slider \(every real hsl entry is red with 0, 0, 0\)\. hue, saturation and lightness are stored as whole numbers from -100 to 100 and the colour as hsl_color_type 1 to 8, as the app's engine code reads them$/;

describe('hsl: pure helpers', () => {
  test('the eight bands, numbers and swatches', () => {
    assert.deepEqual(HSL_BANDS.map(b => [b.name, b.type, b.color]), [['red', 1, '#FFE64444'], ['orange', 2, '#FFE69444'], ['yellow', 3, '#FFF2F224'], ['green', 4, '#FF45E644'],
      ['cyan', 5, '#FF45E6E6'], ['blue', 6, '#FF4595E6'], ['purple', 7, '#FF9545E6'], ['magenta', 8, '#FFE644E6']]);
  });
  test('parse and split', () => {
    assert.deepEqual(parseHsl({ Blue: { Hue: -100 } }).map(x => [x.band.type, x.values]), [[6, { hue: -100 }]]);
    const a = splitHsl({ brightness: 1, HSL: { red: { hue: 1 } } }, undefined); assert.deepEqual(a.sliders, { brightness: 1 }); assert.equal(a.sets.length, 1);
    const b = splitHsl(undefined, ['fade', 'hsl.blue', 'hsl red']); assert.deepEqual(b.sliderReset, ['fade']); assert.deepEqual(b.hslReset.bands.map(x => x.name), ['blue', 'red']);
    assert.deepEqual(splitHsl(undefined, 'hsl').hslReset, { all: true }); assert.equal(splitHsl(undefined, 'hsl').sliderReset, null);
    assert.equal(splitHsl(undefined, ['fade']).hslReset, null);
  });
  test('a colour, a setting or "hsl" given twice is refused; a repeated reset name counts once', () => {
    assert.throws(() => parseHsl({ red: { hue: 1 }, Red: { hue: 2 } }), { message: 'hsl colour "red" is given twice' });
    assert.throws(() => parseHsl({ red: { hue: 1, Hue: 2 } }), { message: 'hsl.red.hue is given twice' });
    assert.throws(() => splitHsl({ hsl: { red: { hue: 1 } }, HSL: { blue: { hue: 1 } } }), { message: '"hsl" is given twice' });
    assert.deepEqual(splitHsl(undefined, ['hsl.red', 'hsl.red']).hslReset.bands.map(b => b.name), ['red']);
  });
  test('position: after other hsl, else after speed and adjust entries', () => {
    const k = { s: 'speeds', a: 'effects', m: 'effects', h: 'hsl', c: 'canvases' }, kind = i => k[i], isA = i => i === 'a';
    assert.equal(hslIndex(['s', 'a', 'm', 'c'], kind, isA), 2); assert.equal(hslIndex(['s', 'h', 'c'], kind, isA), 2); assert.equal(hslIndex(['c'], kind, isA), 0);
  });
});

for (const style of ['mac', 'windows']) describe(`hsl: ${style} project`, () => {
  test('set: real entry layout, one per colour, order, enable_hsl; partial update leaves other colours and values alone', async t => {
    const w = await world(t, { style, copies: true });
    const r = await adj(w, { settings: { sharpen: 5, hsl: { red: { saturation: 30 }, blue: { hue: -10, lightness: 100 } } } });
    assert.deepEqual(r.adjust, { sharpen: 5, hsl: { red: { hue: 0, saturation: 30, lightness: 0 }, blue: { hue: -10, saturation: 0, lightness: 100 } } });
    assert.deepEqual(r.was, {}); assert.deepEqual(r.set, ['hsl.red', 'hsl.blue', 'sharpen']);
    let c = await w.save();
    const seg = findSegment(c, 'SEG-VIDEO'), [red, blue] = entries(c), dir = path.join(w.cache, BUNDLE, 'hashbundle');
    assert.deepEqual(Object.keys(red).filter(k => k !== 'id').sort(), ['constant_material_id', 'custom_color', 'hsl_color_type', 'hue', 'interacting', 'lightness', 'lumi_hub_path', 'path', 'resource_id', 'saturation', 'source_platform', 'type', 'version']);
    assert.deepEqual([red.hsl_color_type, red.custom_color, red.path, red.lumi_hub_path, red.version, red.interacting, red.resource_id, red.source_platform],
      [1, '#FFE64444', dir, path.join(dir, 'lumi_hub_path'), '1', true, '', 0]);
    assert.deepEqual([blue.hsl_color_type, blue.custom_color, blue.hue, blue.saturation, blue.lightness], [6, '#FF4595E6', -10, 0, 100]);
    assert.match(red.constant_material_id, /^[0-9A-F-]{36}$/); assert.notEqual(red.constant_material_id, blue.constant_material_id);
    assert.equal(c.materials.hsl.length, 2); assert.equal(seg.enable_hsl, true); assert.equal(seg.enable_adjust, true);
    const refs = seg.extra_material_refs, sharp = refs.findIndex(x => findMaterial(c, x)?.type === 'sharpen');
    assert.deepEqual(refs.slice(sharp + 1, sharp + 3), [red.id, blue.id]); assert.equal(refs.at(-1), 'CANVAS-VIDEO');
    assert.deepEqual(unreferencedMaterials(c), []);
    const r2 = await adj(w, { settings: hsl('red', { hue: 7 }) });
    assert.deepEqual(r2.adjust.hsl.red, { hue: 7, saturation: 30, lightness: 0 }); assert.deepEqual(r2.set, ['hsl.red']);
    c = await w.save();
    assert.equal(entries(c)[0].id, red.id, 'updated in place'); assert.equal(entries(c)[0].constant_material_id, red.constant_material_id);
    assert.deepEqual(entries(c)[1], blue);
    assert.equal((await adj(w, { settings: hsl('red', { hue: 7 }) })).changed, false);
  });

  test('refused: bad colour, field, value, shape, both, no source; nothing changes', async t => {
    const w = await world(t, { style });
    await refuses(w, { settings: hsl('pink', { hue: 1 }) }, /unknown hsl colour "pink"/);
    await refuses(w, { settings: hsl('red', { value: 1 }) }, /unknown hsl setting "value"/);
    await refuses(w, { settings: hsl('red', { hue: 101 }) }, /hsl\.red\.hue must be a whole number from -100 to 100/);
    await refuses(w, { settings: hsl('red', { lightness: 1.5 }) }, /whole number/);
    await refuses(w, { settings: hsl('red', {}) }, /hsl\.red must be an object/);
    await refuses(w, { settings: { hsl: {} } }, /hsl must be an object/);
    await refuses(w, { settings: { brightness: 5, hsl: { red: { hue: 500 } } } }, /whole number/);
    await refuses(w, { settings: hsl('red', { hue: 1 }), reset: ['hsl'] }, /not both/);
    await refuses(w, { reset: ['hsl.pink'] }, /unknown hsl colour "pink" in reset/);
    await w.refuses('adjust', { draft, segmentId: 'SEG-AUDIO', settings: hsl('red', { hue: 1 }) }, /only video and image/);
    const w2 = await world(t, { style, bundle: false });
    await w2.refuses('adjust', { draft, segmentId: 'SEG-VIDEO', settings: hsl('red', { hue: 1 }) }, /does not invent paths/);
  });

  test('an hsl entry of the project is the template; an adjust entry is the second source', async t => {
    const w = await world(t, { style, bundle: false, content: c => put(c, [{ ...mkH('OLD', 1), keep_me: 2 }], 1) });
    await adj(w, { settings: hsl('green', { hue: 3 }) });
    let m = entries(await w.save())[0];
    assert.deepEqual([m.path, m.keep_me, m.hsl_color_type, m.custom_color, m.hue, m.saturation], ['/made/up/bundle/h', 2, 4, '#FF45E644', 3, 0]);
    assert.notEqual(m.constant_material_id, 'CONST-OLD');
    const w2 = await world(t, { style, bundle: false, content: c => {
      c.materials.effects = [{ id: 'ADJ', type: 'sharpen', effect_id: '1', resource_id: '1', name: '', path: '/made/up/fx/h', value: 0, version: 'v1', adjust_params: [] }];
      c.tracks[0].segments[0].extra_material_refs.splice(1, 0, 'ADJ');
    } });
    await adj(w2, { settings: hsl('cyan', { hue: 3 }) });
    m = entries(await w2.save())[0];
    assert.deepEqual([m.path, m.lumi_hub_path], ['/made/up/fx/h', '/made/up/fx/h/lumi_hub_path']);
  });

  test('reset: one colour, all hsl, reset true; enable_hsl off when none is left; sliders stay unless asked', async t => {
    const w = await world(t, { style, content: c => put(c, [mkH('CUSTOM', 9)]) });
    await adj(w, { settings: { brightness: 4, hsl: { red: { hue: 1 }, green: { hue: 2 } } } });
    const r = await adj(w, { reset: ['hsl.red'] });
    assert.deepEqual(r.reset, ['hsl.red']); assert.deepEqual(Object.keys(r.adjust.hsl), ['custom #FFE64444', 'green']); assert.equal(r.adjust.brightness, 4);
    let c = await w.save(); assert.equal(c.materials.hsl.length, 2); assert.equal(findSegment(c, 'SEG-VIDEO').enable_hsl, true);
    assert.equal((await adj(w, { reset: ['hsl.blue'] })).changed, false);
    const r2 = await adj(w, { reset: ['hsl'] });
    assert.deepEqual(r2.adjust, { brightness: 4 }); c = await w.save();
    assert.deepEqual(c.materials.hsl, []); assert.equal(findSegment(c, 'SEG-VIDEO').enable_hsl, false); assert.deepEqual(unreferencedMaterials(c), []);
    await adj(w, { settings: hsl('red', { hue: 1 }) });
    const r3 = await adj(w, { reset: true });
    assert.deepEqual(r3.adjust, {}); c = await w.save(); assert.deepEqual(c.materials.hsl, []); assert.deepEqual(c.materials.effects, []);
  });

  test('a shared entry is copied on write; reset on one clip leaves the other', async t => {
    const w = await world(t, { style, content: c => { put(c, [mkH('SH', 1)]); c.tracks[0].segments[1].extra_material_refs.splice(1, 0, 'SH'); c.tracks[0].segments[1].enable_hsl = true; } });
    const r = await adj(w, { settings: hsl('red', { saturation: 50 }) });
    assert.ok(r.warnings.includes('the "hsl.red" entry was shared with another clip, so this clip got its own copy'));
    let c = await w.save();
    assert.equal(findMaterial(c, 'SH').saturation, 0);
    const mine = entries(c)[0]; assert.notEqual(mine.id, 'SH'); assert.equal(mine.saturation, 50); assert.equal(mine.constant_material_id, 'CONST-SH');
    assert.deepEqual(entries(c, 'SEG-IMAGE').map(m => m.id), ['SH']);
    await adj(w, { reset: true }); c = await w.save();
    assert.deepEqual(entries(c, 'SEG-IMAGE').map(m => m.id), ['SH']); assert.equal(findSegment(c, 'SEG-IMAGE').enable_hsl, true);
  });

  test('delete drops the entries; split gives each half its own', async t => {
    const w = await world(t, { style });
    await adj(w, { settings: hsl('red', { hue: 9 }) });
    const sp = await w.call('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 1 });
    let c = await w.save();
    assert.equal(entries(c, sp.left).length, 1); assert.notEqual(entries(c, sp.left)[0].id, entries(c, sp.right)[0].id);
    await w.call('delete_segment', { draft, segmentId: sp.left }); c = await w.save(); assert.equal(c.materials.hsl.length, 1);
    await w.call('ripple_delete', { draft, segmentId: sp.right }); c = await w.save(); assert.deepEqual(c.materials.hsl, []);
  });

  test('read shows colours and values; validate warns about bad entries only', async t => {
    const w = await world(t, { style });
    await adj(w, { settings: hsl('purple', { hue: -3, saturation: 4, lightness: 5 }) });
    const full = JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' })), brief = JSON.stringify(await w.call('read_timeline', { draft }));
    assert.ok(full.includes('"adjust":{"hsl":{"purple":{"hue":-3,"saturation":4,"lightness":5}}}'), full);
    assert.ok(brief.includes('hsl: purple -3/4/5'), brief);
    assert.ok(JSON.stringify(await w.call('read_segment', { draft, segmentId: 'SEG-VIDEO' })).includes('"band":"purple"'));
    assert.deepEqual((await w.call('validate', { draft })).warnings.filter(x => /hsl/i.test(x)), []);
    const bad = await world(t, { style, content: c => {
      put(c, [mkH('B1', 1), mkH('B2', 1), mkH('B3', 12)]);
      c.materials.hsl.push({ ...mkH('B4', 2), hue: 200 });
      c.tracks[1].segments[0].extra_material_refs.push('B4');
      c.tracks[0].segments[0].enable_hsl = false;
    } });
    const v = (await bad.call('validate', { draft })).warnings.filter(x => /hsl/i.test(x)).join('\n');
    assert.match(v, /lists 2 hsl "red" entries/); assert.match(v, /B3 has an unknown colour number 12/); assert.match(v, /B4 \(orange\) has a hue of 200/);
    assert.match(v, /only video and image/); assert.match(v, /enable_hsl is off/);
    const lone = await world(t, { style, content: c => { c.materials.hsl = [mkH('LONE', 1)]; } });
    assert.ok((await lone.call('validate', { draft })).warnings.includes('hsl entry LONE (red) is used by no clip'));
  });

  test('two entries of one colour, and HSL keyframes, are refused', async t => {
    const w = await world(t, { style, content: c => put(c, [mkH('D1', 1), mkH('D2', 1)]) });
    await refuses(w, { settings: hsl('red', { hue: 1 }) }, /lists 2 hsl "red" entries/);
    await refuses(w, { reset: true }, /lists 2 hsl "red" entries/);
    await adj(w, { settings: hsl('blue', { hue: 1 }) });
    const k = await world(t, { style, content: c => { put(c, [mkH('K', 1)]); c.tracks[0].segments[0].common_keyframes = [{ id: 'G', property_type: 'KFTypeHslHueIntensity', keyframe_list: [] }]; } });
    await refuses(k, { reset: ['hsl'] }, /has HSL keyframes/);
    const r = await adj(k, { settings: hsl('red', { hue: 2 }) });
    assert.ok(r.warnings.includes('this clip has HSL keyframes; they may override the values set here'));
  });

  test('reset names one colour twice: removed once', async t => {
    const w = await world(t, { style, content: c => put(c, [mkH('R', 1)]) });
    assert.deepEqual((await adj(w, { reset: ['hsl.red', 'hsl.red'] })).reset, ['hsl.red']);
  });

  test('reset of an entry that something else refers to is refused', async t => {
    const w = await world(t, { style, content: c => { put(c, [mkH('H', 1)]); c.relationships = [{ target: 'H' }]; } });
    await refuses(w, { reset: ['hsl.red'] }, /the \\?"hsl\.red\\?" entry H is also used by relationships\[0\]\.target; nothing changed/);
  });

  test('an HSL-only set turns enable_adjust on', async t => {
    const w = await world(t, { style, content: c => { c.tracks[0].segments[0].enable_adjust = false; } });
    await adj(w, { settings: hsl('red', { hue: 1 }) });
    assert.equal(findSegment(await w.save(), 'SEG-VIDEO').enable_adjust, true);
  });

  test('an entry listed twice on one clip is listed once after a set', async t => {
    const w = await world(t, { style, content: c => { put(c, [mkH('TW', 1)]); c.tracks[0].segments[0].extra_material_refs.push('TW'); } });
    await adj(w, { settings: hsl('red', { hue: 1 }) });
    assert.equal(findSegment(await w.save(), 'SEG-VIDEO').extra_material_refs.filter(x => x === 'TW').length, 1);
  });

  test('two hand-picked colours with one swatch are both shown', async t => {
    const w = await world(t, { style, content: c => put(c, [mkH('C1', 9), { ...mkH('C2', 9), hue: 2 }]) });
    const want = { 'custom #FFE64444': { hue: 0, saturation: 0, lightness: 0 }, 'custom #FFE64444 2': { hue: 2, saturation: 0, lightness: 0 } };
    assert.deepEqual((await adj(w, { reset: ['hsl.blue'] })).adjust.hsl, want);
    const full = JSON.stringify(await w.call('read_timeline', { draft, detail: 'full' }));
    assert.ok(full.includes(JSON.stringify({ hsl: want })), full);
  });

  test('warnings only for what changed', async t => {
    const w = await world(t, { style });
    const first = { brightness: 4, hsl: { red: { hue: 1 } } };
    assert.ok((await adj(w, { settings: first })).warnings.some(x => x.startsWith('UNVERIFIED in CapCut: no real project holds a slider that was moved')));
    assert.equal((await adj(w, { settings: first })).warnings, undefined);
    const r = await adj(w, { settings: { brightness: 4, hsl: { red: { hue: 2 } } } });
    assert.equal(r.warnings.length, 1); assert.match(r.warnings[0], MAIN);
    assert.equal((await adj(w, { reset: ['hsl'] })).warnings, undefined);
  });

  test('reset true refused by HSL keyframes names the sliders that can be reset', async t => {
    const keyed = c => { put(c, [mkH('K', 1)]); c.tracks[0].segments[0].common_keyframes = [{ id: 'G', property_type: 'KFTypeHslHueIntensity', keyframe_list: [] }]; };
    const base = 'clip SEG-VIDEO has HSL keyframes, which this tool cannot edit or remove, so its hsl entries are left as they are; nothing changed';
    const exact = (w, reset, tail = '') => w.refuses('adjust', { draft, segmentId: 'SEG-VIDEO', reset }, new RegExp(`^ERROR: ${(base + tail).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
    const w = await world(t, { style, content: keyed });
    await exact(w, true);
    await adj(w, { settings: { brightness: 4, fade: 5 } });
    await exact(w, true, '. To reset only the sliders, name them instead of reset: true: ["brightness","fade"]');
    await exact(w, ['hsl']);
    assert.deepEqual((await adj(w, { reset: ['brightness', 'fade'] })).reset.sort(), ['brightness', 'fade']);
  });

  test('warnings, exact; dryRun and undo', async t => {
    const w = await world(t, { style });
    const look = () => w.call('read_timeline', { draft, detail: 'full' }), s0 = await look(), disk = w.disk();
    const d = await adj(w, { settings: hsl('red', { hue: 1 }), dryRun: true });
    assert.equal(d.dryRun, true); assert.deepEqual(await look(), s0); assert.deepEqual(w.disk(), disk);
    assert.equal(d.warnings.length, 1); assert.match(d.warnings[0], MAIN);
    const b = await adj(w, { settings: { hsl: { red: { hue: 1 }, yellow: { hue: 1 } } } });
    assert.equal(b.warnings.length, 2); assert.match(b.warnings[0], MAIN);
    assert.equal(b.warnings[1], 'UNVERIFIED: yellow - no real project holds an hsl entry of this colour, so its number and swatch come from the app\'s code');
    await adj(w, { reset: true });
    assert.equal((await w.call('undo', { draft })).undid, 'adjust'); assert.equal((await w.call('undo', { draft })).undid, 'adjust');
    assert.deepEqual(await look(), s0);
  });
});

test('another timeline: only it changes', async t => {
  const w = await world(t, { style: 'mac', copies: true });
  const before = fs.readFileSync(w.mainFile(), 'utf8');
  const other = JSON.parse(fs.readFileSync(w.file(`Timelines/${OTHER_ID}/draft_info.json`), 'utf8'));
  const seg = other.tracks.flatMap(x => x.segments).find(s => other.materials.videos.some(m => m.id === s.material_id));
  await w.call('adjust', { draft, timeline: OTHER_ID, segmentId: seg.id, settings: hsl('magenta', { hue: 8 }) });
  await w.call('save', { draft, timeline: OTHER_ID });
  const saved = JSON.parse(fs.readFileSync(w.file(`Timelines/${OTHER_ID}/draft_info.json`), 'utf8'));
  assert.equal(saved.materials.hsl[0].hue, 8); assert.equal(saved.materials.hsl[0].hsl_color_type, 8);
  assert.equal(fs.readFileSync(w.mainFile(), 'utf8'), before);
});

test('the tool schema: a setting is a number, or { colour: { field: number } }', async t => {
  const w = await world(t);
  const p = (await w.client.listTools()).tools.find(x => x.name === 'capcut_adjust').inputSchema.properties.settings;
  assert.deepEqual(p.additionalProperties.anyOf.map(x => x.type), ['number', 'object']);
  assert.equal(p.additionalProperties.anyOf[1].additionalProperties.type, 'object');
  assert.equal(p.additionalProperties.anyOf[1].additionalProperties.additionalProperties.type, 'number');
});
