// capcut_set_text_effect and capcut_set_text_bubble (CC-084), on synthetic projects with a made-up catalogue and asset cache.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, findSegment, findMaterial, media } from './helpers/harness.js';
import { US, OTHER_ID, sampleContent, assetContent } from './helpers/fixtures.js';
import { SQLITE, asset, byCategory, writeCatalogue } from './helpers/catalogue.js';

const skip = SQLITE ? false : 'the sqlite3 command line tool is not installed';
const draft = 'Sample';
// invented catalogue: text effects are effect_type 1
const CATALOGUE = [byCategory('te', asset('7001', 'Gold Foil', 1), asset('7002', 'Blue Wave', 1, { vip: true }), asset('7003', 'Never Fetched', 1), asset('7004', 'No Picture', 1),
  asset('7005', 'Twin', 1), asset('7006', 'Twin', 1), asset('7007', 'AI Glow', 1), asset('7008', 'Outside', 1))];
const RED = { content: { render_type: 'solid', solid: { color: [1, 0, 0] } } };
const PLAIN_STYLE = { range: [0, 5], size: 12, bold: true, fill: RED, useLetterColor: true, font: { id: '', path: '/fonts/Plain.ttf' } };
const BUBBLE = { id: 'BUB-1', effect_id: '4001', resource_id: '4001', name: 'Invented Cloud', type: 'text_shape', path: '/made/up/cache/4001', value: 1, apply_target_type: 0 };

// SEG-TEXT: a plain red text as CapCut writes one. SEG-TEXT2: a second one, with a bubble (BUB-1).
function content() {
  const c = sampleContent(media);
  const m = { id: 'MAT-TEXT', type: 'text', text_color: '#FF0000', use_effect_default_color: false, check_flag: 7, content: JSON.stringify({ text: 'Hello', styles: [PLAIN_STYLE] }) };
  c.materials.texts = [m, { ...m, id: 'MAT-TEXT2' }];
  c.materials.effects = [BUBBLE];
  const seg = c.tracks[2].segments[0];
  c.tracks[2].segments.push({ ...seg, id: 'SEG-TEXT2', material_id: 'MAT-TEXT2', extra_material_refs: ['BUB-1'], target_timerange: { start: 2 * US, duration: US } });
  return c;
}

async function world(t, { style = 'mac', edit, fixture = content } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-tfx-test-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cat = path.join(home, 'ressdk_db'), cache = path.join(home, 'effect');
  fs.mkdirSync(cat); fs.mkdirSync(cache, { recursive: true });
  await writeCatalogue(cat, '100', { main: CATALOGUE });
  const folder = id => path.join(cache, id, `hash${id}`);
  for (const id of ['7001', '7002', '7004', '7005', '7006', '7007', '7008']) {
    fs.mkdirSync(folder(id), { recursive: true });
    fs.writeFileSync(path.join(folder(id), 'skin.png'), 'png');
    const texture = { path: id === '7008' ? `../hash${id}/skin.png` : 'skin.png', range: 2, angle: 90 };
    fs.writeFileSync(path.join(folder(id), 'effectStyle.json'), JSON.stringify({ fill: { content: id === '7004' ? { render_type: 'solid', solid: {} } : { render_type: 'texture', texture } } }));
  }
  const w = await setup(t, { style, env: { CAPCUT_CATALOGUE_DIR: cat, CAPCUT_ASSET_CACHE_DIR: cache, CAPCUT_CATALOGUE_REFRESH_SEC: '0', TMPDIR: home, TEMP: home, TMP: home } });
  const c = fixture(); edit?.(c); w.add(draft, c, { style });
  w.folder = folder; w.cache = cache;
  return w;
}
const fx = (w, segmentId, a, more) => w.call('set_text_effect', { draft, segmentId, asset: a, ...more });
const bub = (w, segmentId, a, more) => w.call('set_text_bubble', { draft, segmentId, asset: a, ...more });
const refs = (c, id) => findSegment(c, id).extra_material_refs;
const textOf = (c, id) => findMaterial(c, findSegment(c, id).material_id);
const styles = (c, id) => JSON.parse(textOf(c, id).content).styles;
const extrasOf = (c, id, type) => [...new Set(refs(c, id))].map(r => findMaterial(c, r)).filter(m => m.type === type);
// materials with each text's content parsed, so key order inside the string does not matter
const parsed = c => ({ ...c.materials, texts: c.materials.texts.map(m => ({ ...m, content: JSON.parse(m.content) })) });
const full = w => w.call('read_timeline', { draft, detail: 'full' });

for (const style of ['mac', 'windows']) describe(`text effects, ${style} project`, { skip }, () => {
  test('set from the catalogue, save, remove: the pair and styles as CapCut writes them, then the plain style exactly', async t => {
    const w = await world(t, { style }), before = w.content();
    const r = await fx(w, 'SEG-TEXT', 'Gold Foil');
    assert.deepEqual([r.changed, r.textEffect, r.warnings], [true, 'Gold Foil', ['UNVERIFIED in CapCut: open the project and check that the text effect shows']]);
    const saved = await w.save(), folder = w.folder('7001');
    assert.deepEqual(refs(saved, 'SEG-TEXT'), ['ANIM-TEXT', r.materialId, r.materialId]);
    const pair = saved.materials.effects.filter(m => m.id === r.materialId);
    assert.equal(pair.length, 2); assert.deepEqual(pair[0], pair[1]);
    const m = pair[0];
    assert.deepEqual([m.type, m.effect_id, m.resource_id, m.name, m.path, m.value, m.sub_type, m.third_resource_id, m.adjust_params, m.time_range, m.source_platform, m.platform],
      ['text_effect', '7001', '7001', 'Gold Foil', folder, 1, 'none', '0', [], null, 1, 'all']);
    assert.deepEqual(styles(saved, 'SEG-TEXT'), [{ range: [0, 5], size: 12, bold: true, font: PLAIN_STYLE.font,
      effectStyle: { path: folder, id: '7001' }, fill: { content: { texture: { range: 2, angle: 90, path: `${folder}/skin.png` }, render_type: 'texture' } } }]);
    assert.deepEqual([textOf(saved, 'SEG-TEXT').use_effect_default_color, textOf(saved, 'SEG-TEXT').check_flag, textOf(saved, 'SEG-TEXT').text_color], [true, 7, '#FF0000']);
    assert.deepEqual(findSegment(saved, 'SEG-TEXT2'), findSegment(before, 'SEG-TEXT2'));
    assert.deepEqual(textOf(saved, 'SEG-TEXT2'), textOf(before, 'SEG-TEXT2'));

    const off = await fx(w, 'SEG-TEXT', null);
    assert.deepEqual([off.changed, off.textEffect, off.removed, off.warnings], [true, null, ['Gold Foil'], [
      "the text is back to a plain fill in the text's own colour (white when it has none); colours of single parts from before the effect are not kept",
      'removing may not restore the text exactly: use_effect_default_color is set to false, and the colour comes from text_color, which can differ from the fill the text had',
      'UNVERIFIED in CapCut: open the project and check that the plain style is back']]);
    const back = await w.save();
    assert.deepEqual(parsed(back), parsed(before));
    assert.deepEqual(back.tracks, before.tracks);
  });
});

describe('text effects', { skip }, () => {
  test('read output, validate, one per clip, the same again is no change, undo and dryRun', async t => {
    const w = await world(t), start = await full(w);
    const dry = await fx(w, 'SEG-TEXT', '7001', { dryRun: true });
    assert.deepEqual([dry.dryRun, dry.changed], [true, true]);
    assert.deepEqual(await full(w), start);
    const first = await fx(w, 'SEG-TEXT', 'gold foil');
    const seg = await w.call('read_segment', { draft, segmentId: 'SEG-TEXT' });
    assert.ok(JSON.stringify(seg).includes('"kind":"text_effect"'), JSON.stringify(seg));
    assert.deepEqual((await w.call('validate', { draft })).warnings.filter(x => /text effect/.test(x)), []);
    assert.equal((await fx(w, 'SEG-TEXT', 'Gold Foil')).changed, false);
    const second = await fx(w, 'SEG-TEXT', 'Blue Wave');
    assert.deepEqual([second.removed, second.warnings[1]], [['Gold Foil'], '"Blue Wave" is a Pro asset; CapCut may ask for Pro when exporting']);
    await w.call('undo', { draft });
    let c = await w.save();
    assert.deepEqual(extrasOf(c, 'SEG-TEXT', 'text_effect').map(m => m.name), ['Gold Foil']);
    await fx(w, 'SEG-TEXT', 'Blue Wave');
    c = await w.save();
    assert.equal(findMaterial(c, first.materialId), undefined);
    assert.deepEqual(extrasOf(c, 'SEG-TEXT', 'text_effect').map(m => m.name), ['Blue Wave']);
    assert.equal(c.materials.effects.length, 3);
  });

  test('several styled parts all take the effect; base_content follows; a shared text is copied first', async t => {
    const w = await world(t, { edit: c => {
      const m = c.materials.texts[0];
      m.content = m.base_content = JSON.stringify({ text: 'Hello', styles: [{ ...PLAIN_STYLE, range: [0, 2] }, { ...PLAIN_STYLE, range: [2, 5], fill: { content: { render_type: 'solid', solid: { color: [0, 1, 0] } } } }] });
      c.tracks[2].segments[1].material_id = 'MAT-TEXT';
    } });
    const before = w.content();
    const r = await fx(w, 'SEG-TEXT', 'Gold Foil');
    assert.equal(r.ownCopyMade, true);
    assert.equal(r.warnings[0], 'the differently coloured parts of this text now all show the effect; removing it gives them one colour (capcut_undo brings them back)');
    const c = await w.save();
    assert.deepEqual(styles(c, 'SEG-TEXT').map(s => [s.range, s.effectStyle.id]), [[[0, 2], '7001'], [[2, 5], '7001']]);
    assert.equal(textOf(c, 'SEG-TEXT').base_content, textOf(c, 'SEG-TEXT').content);
    assert.deepEqual(textOf(c, 'SEG-TEXT2'), findMaterial(before, 'MAT-TEXT'));
    await fx(w, 'SEG-TEXT', 'none');
    const off = await w.save();
    assert.deepEqual(styles(off, 'SEG-TEXT').map(s => [s.fill, s.effectStyle]), [[RED, undefined], [RED, undefined]]);
  });

  // every clip with an effect: one id listed twice, two identical definitions, and validate has nothing to say
  const assertPairs = async (w, ids) => {
    const c = await w.save(), seen = new Set();
    for (const id of ids) {
      const fxRefs = refs(c, id).filter(r => findMaterial(c, r)?.type === 'text_effect');
      assert.equal(fxRefs.length, 2, id); assert.equal(fxRefs[0], fxRefs[1], id);
      const defs = c.materials.effects.filter(m => m.id === fxRefs[0]);
      assert.equal(defs.length, 2, id); assert.deepEqual(defs[0], defs[1]);
      seen.add(fxRefs[0]);
    }
    assert.equal(seen.size, ids.length, 'each clip has its own');
    assert.equal(c.materials.effects.filter(m => m.type === 'text_effect').length, 2 * ids.length);
    assert.deepEqual((await w.call('validate', { draft })).warnings.filter(x => /text effect/.test(x)), []);
  };

  test('split keeps the pair on both halves', async t => {
    const w = await world(t);
    await fx(w, 'SEG-TEXT', 'Gold Foil');
    await w.call('split_segment', { draft, segmentId: 'SEG-TEXT', atSec: 1 });
    const c = await w.save(), other = c.tracks[2].segments.find(s => !['SEG-TEXT', 'SEG-TEXT2'].includes(s.id)).id;
    await assertPairs(w, ['SEG-TEXT', other]);
  });

  test('a text added from a template with an effect gets its own pair', async t => {
    const w = await world(t);
    await fx(w, 'SEG-TEXT', 'Gold Foil');
    const r = await w.call('add_text', { draft, text: 'New', atSec: 4, durSec: 1 });
    await assertPairs(w, ['SEG-TEXT', r.segmentId]);
  });

  test('captions imported from a template with an effect each get their own pair', async t => {
    const w = await world(t);
    await fx(w, 'SEG-TEXT', 'Gold Foil');
    const file = path.join(path.dirname(w.cache), 'in.srt');
    fs.writeFileSync(file, '1\n00:00:04,000 --> 00:00:05,000\none\n\n2\n00:00:06,000 --> 00:00:07,000\ntwo\n');
    await w.call('import_captions', { draft, file });
    const made = (await w.save()).tracks.flatMap(tr => tr.type === 'text' ? tr.segments : []).filter(s => !['SEG-TEXT', 'SEG-TEXT2'].includes(s.id)).map(s => s.id);
    assert.equal(made.length, 2);
    await assertPairs(w, ['SEG-TEXT', ...made]);
  });

  test("the text's opacity stays through setting and removing", async t => {
    const w = await world(t, { edit: c => { c.materials.texts[0].content = JSON.stringify({ text: 'Hello', styles: [{ ...PLAIN_STYLE, fill: { ...RED, alpha: 0.4 } }] }); } });
    const r = await fx(w, 'SEG-TEXT', 'Gold Foil');
    assert.ok(r.warnings.includes('the text is partly transparent; that opacity is kept, but UNVERIFIED whether CapCut applies it to an effect'));
    assert.equal(styles(await w.save(), 'SEG-TEXT')[0].fill.alpha, 0.4);
    await fx(w, 'SEG-TEXT', 'off');
    assert.deepEqual(styles(await w.save(), 'SEG-TEXT')[0].fill, { ...RED, alpha: 0.4 });
  });

  test('an effect shared by two clips stays on the other one; deleting the last user removes the pair', async t => {
    const w = await world(t, { fixture: () => {
      const c = assetContent(media), seg = c.tracks[2].segments[0];
      c.materials.texts.push({ ...c.materials.texts[0], id: 'MAT-B' });
      c.tracks[2].segments.push({ ...seg, id: 'SEG-B', material_id: 'MAT-B', target_timerange: { start: 2 * US, duration: US } });
      return c;
    } });
    await fx(w, 'SEG-TEXT', null);
    let c = await w.save();
    assert.deepEqual(refs(c, 'SEG-TEXT'), ['ANIM-TEXT']);
    assert.deepEqual(refs(c, 'SEG-B'), ['ANIM-TEXT', 'FX-TEXT', 'FX-TEXT']);
    assert.equal(c.materials.effects.filter(m => m.id === 'FX-TEXT').length, 2);
    assert.equal(styles(c, 'SEG-B')[0].effectStyle.id, '111');
    await w.call('delete_segment', { draft, segmentId: 'SEG-B' });
    c = await w.save();
    assert.deepEqual(c.materials.effects.filter(m => m.type === 'text_effect'), []);
  });

  test('delete and ripple_delete take the effect pair and the bubble with the clip', async t => {
    const w = await world(t);
    await fx(w, 'SEG-TEXT', 'Gold Foil');
    await w.call('delete_segment', { draft, segmentId: 'SEG-TEXT' });
    await w.call('ripple_delete', { draft, segmentId: 'SEG-TEXT2' });
    assert.deepEqual((await w.save()).materials.effects, []);
  });

  test('an effect this project already uses is reused as stored, without the catalogue', async t => {
    const w = await world(t, { fixture: () => {
      const c = assetContent(media), seg = c.tracks[2].segments[0];
      c.materials.texts.push({ id: 'MAT-P', type: 'text', content: JSON.stringify({ text: 'Plain', styles: [PLAIN_STYLE] }) });
      c.tracks[2].segments.push({ ...seg, id: 'SEG-P', material_id: 'MAT-P', extra_material_refs: [], target_timerange: { start: 2 * US, duration: US } });
      return c;
    } });
    const r = await fx(w, 'SEG-P', 'Invented Grain');
    const c = await w.save(), source = findMaterial(c, 'FX-TEXT');
    assert.deepEqual({ ...extrasOf(c, 'SEG-P', 'text_effect')[0], id: 'FX-TEXT' }, source);
    assert.notEqual(r.materialId, 'FX-TEXT');
    assert.deepEqual([styles(c, 'SEG-P')[0].fill, styles(c, 'SEG-P')[0].effectStyle], [styles(c, 'SEG-TEXT')[0].fill, styles(c, 'SEG-TEXT')[0].effectStyle]);
  });

  test('another timeline: only it changes', async t => {
    const w = await world(t), main = w.content();
    w.add(draft, content());
    await fx(w, 'SEG-TEXT', 'Gold Foil', { timeline: OTHER_ID });
    await bub(w, 'SEG-TEXT2', null, { timeline: OTHER_ID });
    await w.call('save', { draft, timeline: OTHER_ID });
    const saved = JSON.parse(fs.readFileSync(w.file(`Timelines/${OTHER_ID}/draft_info.json`), 'utf8'));
    assert.equal(extrasOf(saved, 'SEG-TEXT', 'text_effect').length, 1);
    assert.deepEqual(refs(saved, 'SEG-TEXT2'), []);
    assert.deepEqual(w.content().materials, main.materials);
  });

  test('refusals change nothing and say why', async t => {
    const w = await world(t, { edit: c => {
      c.materials.texts.push({ id: 'MAT-TPL', type: 'text', combo_info: { text_templates: [{}] }, content: JSON.stringify({ text: 'x', styles: [] }) });
      c.materials.texts.push({ id: 'MAT-BARE', type: 'text', content: JSON.stringify({ text: 'x', styles: [] }) });
      const seg = c.tracks[2].segments[0];
      for (const [id, material_id, s] of [['SEG-TPL', 'MAT-TPL', 4], ['SEG-BARE', 'MAT-BARE', 6]]) c.tracks[2].segments.push({ ...seg, id, material_id, extra_material_refs: [], target_timerange: { start: s * US, duration: US } });
    } });
    const before = await full(w), disk = w.disk();
    const no = async (segmentId, a, re, tool = 'set_text_effect') => w.refuses(tool, { draft, segmentId, asset: a }, re);
    await no('SEG-VIDEO', 'Gold Foil', /segment SEG-VIDEO is not a text clip/);
    await no('SEG-TPL', 'Gold Foil', /segment SEG-TPL is a text template; its look belongs to the template; nothing changed/);
    await no('SEG-BARE', 'Gold Foil', /segment SEG-BARE: the text has no style range to carry the effect; nothing changed/);
    await no('SEG-TEXT', null, /segment SEG-TEXT has no text effect; nothing changed/);
    for (const tool of ['set_text_effect', 'set_text_bubble']) for (const empty of ['', '   ']) await no('SEG-TEXT2', empty, /asset is empty; give a name or an id, or null, "none" or "off" to remove; nothing changed/, tool);
    await no('SEG-NONE', 'Gold Foil', /segment not found: SEG-NONE/);
    await no('SEG-TEXT', 'Nothing Like It', /no text effect "Nothing Like It" in this project or in CapCut's cached catalogue \(see capcut_search_assets with type text_effect\)/);
    await no('SEG-TEXT', 'Twin', /"Twin" matches several text effects \(Twin \[7005\].*Twin \[7006\].*\); use the id/);
    await no('SEG-TEXT', 'Never Fetched', /"Never Fetched" is not downloaded in CapCut on this computer \(this tool does not download anything and does not invent its folder\)\. Click it in CapCut's Text > Effects panel once, then try again/);
    for (const name of ['No Picture', 'Outside']) await no('SEG-TEXT', name, /has no picture fill in its folder that this tool knows how to write \(only that kind has a real example\); nothing changed/);
    await no('SEG-TEXT', 'AI Glow', /"AI Glow" is refused: .*AI text effects are not supported .*nothing changed/);
    await no('SEG-VIDEO', 'Invented Cloud', /segment SEG-VIDEO is not a text clip/, 'set_text_bubble');
    await no('SEG-TEXT', null, /segment SEG-TEXT has no text bubble; nothing changed/, 'set_text_bubble');
    await no('SEG-TEXT', 'Gold Foil', /no text bubble "Gold Foil" on this timeline, and CapCut's cached catalogue does not say which items are bubbles, so none is invented; nothing changed\. Add the bubble in CapCut once, or copy one from another project \(capcut_list_used_assets type text_bubble, then capcut_copy_asset\)/, 'set_text_bubble');
    assert.deepEqual(await full(w), before);
    assert.deepEqual(w.disk(), disk);
  });
});

describe('text bubbles', { skip }, () => {
  const warn = what => [`UNVERIFIED: no real project with a bubble was available to copy the layout from; open the project in CapCut and check that the bubble ${what}`];
  test('set one the project already has, replace, remove: listed once, the text untouched', async t => {
    const w = await world(t, { edit: c => c.materials.effects.push({ ...BUBBLE, id: 'BUB-2', effect_id: '4002', resource_id: '4002', name: 'Invented Box' }) });
    const before = w.content();
    const r = await bub(w, 'SEG-TEXT', 'Invented Cloud');
    assert.deepEqual([r.changed, r.textBubble, r.warnings], [true, 'Invented Cloud', warn('shows')]);
    let c = await w.save();
    assert.deepEqual(refs(c, 'SEG-TEXT'), ['ANIM-TEXT', r.materialId]);
    assert.deepEqual(findMaterial(c, r.materialId), { ...BUBBLE, id: r.materialId });
    assert.deepEqual(textOf(c, 'SEG-TEXT'), textOf(before, 'SEG-TEXT'));
    assert.ok(JSON.stringify(await w.call('read_segment', { draft, segmentId: 'SEG-TEXT' })).includes('"kind":"text_bubble"'));
    assert.equal((await bub(w, 'SEG-TEXT', '4001')).changed, false);
    const other = await bub(w, 'SEG-TEXT', 'Invented Box');
    assert.deepEqual(other.removed, ['Invented Cloud']);
    c = await w.save();
    assert.equal(findMaterial(c, r.materialId), undefined);
    assert.deepEqual(extrasOf(c, 'SEG-TEXT', 'text_shape').map(m => m.name), ['Invented Box']);
    const off = await bub(w, 'SEG-TEXT', null);
    assert.deepEqual([off.textBubble, off.warnings], [null, warn('is gone')]);
    await w.call('undo', { draft });
    assert.equal(extrasOf(await w.save(), 'SEG-TEXT', 'text_shape').length, 1);
    await bub(w, 'SEG-TEXT', null);
    c = await w.save();
    assert.deepEqual(c.materials, before.materials);
    assert.deepEqual(c.tracks, before.tracks);
  });

  test('a bubble from another project: listed, copied, then removed', async t => {
    const w = await world(t, { fixture: () => { const c = content(); c.materials.effects = []; c.tracks[2].segments[1].extra_material_refs = []; return c; } });
    w.add('Source', content());
    const listed = await w.call('list_used_assets', { draft: 'Source', type: 'text_bubble' });
    assert.deepEqual(listed.assets.map(a => [a.type, a.name, a.from.asset]), [['text_bubble', 'Invented Cloud', 'BUB-1']]);
    await w.refuses('copy_asset', { fromDraft: 'Source', fromSegment: 'SEG-TEXT2', asset: 'BUB-1', toDraft: draft, toSegment: 'SEG-VIDEO' }, /cannot put a text bubble on a video clip.*needs a text clip/);
    const r = await w.call('copy_asset', { fromDraft: 'Source', fromSegment: 'SEG-TEXT2', asset: 'BUB-1', toDraft: draft, toSegment: 'SEG-TEXT' });
    assert.equal(r.type, 'text_bubble');
    let c = await w.save();
    assert.deepEqual(refs(c, 'SEG-TEXT'), ['ANIM-TEXT', ...r.newIds]);
    await bub(w, 'SEG-TEXT', 'off');
    c = await w.save();
    assert.deepEqual(c.materials.effects, []);
  });

  test('validate warns about two bubbles on one clip, and setting one leaves one', async t => {
    const w = await world(t, { edit: c => { c.materials.effects.push({ ...BUBBLE, id: 'BUB-2', resource_id: '4002', name: 'Invented Box' }); c.tracks[2].segments[1].extra_material_refs.push('BUB-2'); } });
    assert.ok((await w.call('validate', { draft })).warnings.includes('segment SEG-TEXT2 has 2 text bubbles; a clip can have one'));
    await bub(w, 'SEG-TEXT2', 'Invented Box');
    assert.equal(extrasOf(await w.save(), 'SEG-TEXT2', 'text_shape').length, 1);
  });

  test('the tools ask for a draft, a clip and an asset (null removes)', async t => {
    const w = await world(t);
    const tools = (await w.client.listTools()).tools;
    for (const name of ['capcut_set_text_effect', 'capcut_set_text_bubble']) {
      const s = tools.find(x => x.name === name).inputSchema;
      assert.deepEqual(Object.keys(s.properties).sort(), ['asset', 'compoundId', 'draft', 'dryRun', 'segmentId', 'timeline']);
      assert.deepEqual([...s.required].sort(), ['asset', 'draft', 'segmentId']);
      assert.ok(JSON.stringify(s.properties.asset).includes('null'), JSON.stringify(s.properties.asset));
    }
  });
});
