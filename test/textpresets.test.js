// CC-083: saved text styles (capcut_save_text_style, list, delete, and stylePreset on add_text / style_text), on made-up projects.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, media, findSegment, findMaterial } from './helpers/harness.js';
import { assetContent, MAIN_ID } from './helpers/fixtures.js';
import { TEXT_STYLE_KEYS } from '../src/core.js';

const FONT = Buffer.from([0, 1, 0, 0, 0, 0, 0, 0]);
const parse = m => JSON.parse(m.content);
const dirOf = w => path.join(path.dirname(w.drafts), '.capcut-mcp', 'text-styles');
const homeOf = w => path.dirname(w.drafts);
const textSeg = (c, id) => { const seg = findSegment(c, id), m = findMaterial(c, seg.material_id); return { seg, m, c: parse(m) }; };
const looks = m => Object.fromEntries(TEXT_STYLE_KEYS.filter(k => k in m).map(k => [k, m[k]]));
const effectsOf = (c, seg) => seg.extra_material_refs.map(id => findMaterial(c, id)).filter(m => m && m.type === 'text_effect');

// "Source": a rich text clip (text effect, bold, font file in the fake home); "Plain": a plain one; "Sample": where styles get used
async function world(t, opts = {}) {
  const w = await setup(t, opts);
  const font = path.join(homeOf(w), 'fonts', 'Invented Fancy.ttf');
  fs.mkdirSync(path.dirname(font), { recursive: true }); fs.writeFileSync(font, FONT);
  const src = assetContent(media);
  Object.assign(src.materials.texts[0], { font_path: font, font_resource_id: '', font_id: '', font_size: 33, text_color: '#ff8800', letter_spacing: 0.1, line_spacing: 0.3, border_color: '#112233', border_width: 0.07,
    bold_width: 0.008, has_shadow: true, shadow_color: '#000000', shadow_alpha: 0.6, shadow_distance: 5, background_color: '#abcdef', background_alpha: 0.5, background_style: 1, fonts: [{ id: 'F1', title: 'Fancy' }] });
  const sc = parse(src.materials.texts[0]); sc.styles[0].font = { id: '', path: font }; sc.styles[0].strokes = [{ width: 0.07, mode: 0, content: { solid: { color: [0.1, 0.2, 0.3] } } }];
  src.materials.texts[0].content = JSON.stringify(sc);
  w.add('Source', src);
  const plain = assetContent(media, MAIN_ID, { bare: true });
  Object.assign(plain.materials.texts[0], { font_size: 20, text_color: '#00ff00' });
  w.add('Plain', plain);
  return Object.assign(w, { font, saveStyle: (name, extra = {}) => w.call('save_text_style', { name, draft: 'Source', segmentId: 'SEG-TEXT', ...extra }) });
}

describe('saved text styles', () => {
  test('saved, then applied in a new project after the source is gone, gives the same look (text effect too)', async t => {
    const w = await world(t);
    const srcC = w.content('Source'), src = textSeg(srcC, 'SEG-TEXT');
    const r = await w.saveStyle('Gold Look');
    assert.deepEqual([r.name, r.replaced, r.summary.textEffect, r.summary.size], ['Gold Look', false, true, 15]);
    fs.rmSync(w.dir('Source'), { recursive: true });                         // the source project is gone
    const before = w.content('Sample');
    const a = await w.call('add_text', { draft: 'Sample', text: 'Fresh words', atSec: 2, stylePreset: 'gold look' });
    const disk = await w.save(), n = textSeg(disk, a.segmentId);
    assert.equal(n.c.text, 'Fresh words');
    assert.deepEqual(n.c.styles[0].range, [0, 11]);
    assert.deepEqual(looks(n.m), looks(src.m));                              // every look field of the material is equal
    const { range: _a, ...nStyle } = n.c.styles[0], { range: _b, ...sStyle } = src.c.styles[0];
    assert.deepEqual(nStyle, sStyle);                                        // including the text effect style and texture fill
    assert.equal(n.m.use_effect_default_color, true);
    const fx = effectsOf(disk, n.seg), fxSrc = effectsOf(srcC, src.seg);
    assert.equal(fx.length, 2); assert.equal(fx[0].id, fx[1].id);
    assert.deepEqual({ ...fx[0], id: 'x' }, { ...fxSrc[0], id: 'x' });
    assert.notEqual(fx[0].id, 'FX-TEXT');
    assert.equal(n.seg.extra_material_refs.filter(id => id === fx[0].id).length, 2);
    assert.deepEqual(findMaterial(disk, 'MAT-TEXT'), findMaterial(before, 'MAT-TEXT'), 'the other text is untouched');
    const v = await w.call('validate', { draft: 'Sample' }); assert.deepEqual(v.issues, []); assert.equal(v.ok, true);
  });

  test('the file holds no text, project names or ids, is private, and keeps the font path as ~ inside the home folder', async t => {
    const w = await world(t);
    await w.saveStyle('Gold');
    const f = path.join(dirOf(w), 'gold.json'), raw = fs.readFileSync(f, 'utf8');
    for (const secret of ['Hello', 'Source', 'MAT-TEXT', 'SEG-TEXT', 'FX-TEXT', homeOf(w)]) assert.ok(!raw.includes(secret), `the file must not contain ${secret}`);
    const doc = JSON.parse(raw);
    assert.equal(doc.schema, 1); assert.equal(doc.font.path, '~/fonts/Invented Fancy.ttf'); assert.equal(doc.font.name, 'Invented Fancy.ttf');
    assert.deepEqual(Object.keys(doc).sort(), ['effect', 'font', 'kind', 'material', 'name', 'savedAt', 'schema', 'style']);
    if (process.platform !== 'win32') { assert.equal(fs.statSync(f).mode & 0o777, 0o600); assert.equal(fs.statSync(dirOf(w)).mode & 0o777, 0o700); }
    assert.equal(fs.readdirSync(dirOf(w)).length, 1, 'no temporary file is left behind');
  });

  test('a plain style (no text effect) removes the effect of the clip it lands on, in add_text and style_text', async t => {
    const w = await world(t);
    await w.call('save_text_style', { name: 'plain', draft: 'Plain', segmentId: 'SEG-TEXT' });
    await w.call('copy_asset', { fromDraft: 'Source', fromSegment: 'SEG-TEXT', asset: 'FX-TEXT', toDraft: 'Sample', toSegment: 'SEG-TEXT' });
    assert.equal(effectsOf(w.content('Sample'), findSegment(w.content('Sample'), 'SEG-TEXT')).length, 0, 'nothing saved yet');
    const r = await w.call('style_text', { draft: 'Sample', segmentIds: ['SEG-TEXT'], stylePreset: 'PLAIN' });
    assert.deepEqual(r.preset, [{ segmentId: 'SEG-TEXT' }]);
    const disk = await w.save(), n = textSeg(disk, 'SEG-TEXT');
    assert.equal(effectsOf(disk, n.seg).length, 0);
    assert.equal(n.c.styles[0].effectStyle, undefined); 
    assert.notEqual(n.c.styles[0].fill.content.render_type, 'texture');
    assert.equal(n.m.font_size, 20); assert.equal(n.m.text_color, '#00ff00'); assert.equal(n.c.text, 'Hello');
  });

  test('an explicit style, fontSize and color win over the preset', async t => {
    const w = await world(t);
    await w.call('save_text_style', { name: 'plain', draft: 'Plain', segmentId: 'SEG-TEXT' });
    const a = await w.call('add_text', { draft: 'Sample', text: 'x', atSec: 0, stylePreset: 'plain', fontSize: 31, color: '#010203', style: { size: 44, bold: true } });
    const b = await w.call('add_text', { draft: 'Sample', text: 'y', atSec: 0, stylePreset: 'plain', color: '#0a0b0c' });
    const disk = await w.save(), n = textSeg(disk, a.segmentId), o = textSeg(disk, b.segmentId);
    assert.equal(n.m.font_size, 44); assert.equal(n.c.styles[0].size, 44); assert.equal(n.c.styles[0].bold, true); assert.equal(n.m.text_color, '#010203');
    assert.equal(o.m.text_color, '#0a0b0c'); assert.equal(o.m.font_size, 20);
    const c = await w.call('style_text', { draft: 'Sample', segmentIds: [a.segmentId], stylePreset: 'plain', style: { size: 9 } });
    assert.equal(textSeg(await w.save(), a.segmentId).m.font_size, 9); assert.ok(c);
  });

  test('applying to existing clips: shared text materials are copied, undo restores everything, save keeps timelines in step', async t => {
    const w = await world(t);
    await w.saveStyle('Gold');
    const before = w.content('Sample'), tl = await w.call('read_timeline', { draft: 'Sample' });
    await w.call('style_text', { draft: 'Sample', segmentIds: ['SEG-TEXT'], stylePreset: 'Gold' });
    assert.notDeepEqual(await w.call('read_timeline', { draft: 'Sample' }), tl);
    assert.equal((await w.call('undo', { draft: 'Sample' })).undone, true);
    assert.deepEqual(await w.call('read_timeline', { draft: 'Sample' }), tl);
    assert.deepEqual(w.content('Sample'), before, 'nothing was written before save');
    await w.call('add_text', { draft: 'Sample', text: 'later', atSec: 2, stylePreset: 'Gold' });
    assert.equal((await w.call('undo', { draft: 'Sample' })).undone, true);
    assert.deepEqual(await w.call('read_timeline', { draft: 'Sample' }), tl);
    await w.call('add_text', { draft: 'Sample', text: 'later', atSec: 2, stylePreset: 'Gold' });
    await w.save();                                                          // all copies identical, backup made (checked by the helper)
  });

  test('list, overwrite, delete and names', async t => {
    const w = await world(t);
    assert.deepEqual(await w.call('list_text_styles'), { dir: dirOf(w), total: 0, styles: [] });
    await w.saveStyle('Gold Look');
    await w.call('save_text_style', { name: 'Green_1', draft: 'Plain', segmentId: 'SEG-TEXT' });
    const l = await w.call('list_text_styles');
    assert.deepEqual(l.styles.map(s => s.name), ['Gold Look', 'Green_1']);
    assert.deepEqual([l.styles[0].textEffect, l.styles[0].bold, l.styles[0].font, l.styles[1].textEffect], [true, true, 'Invented Fancy.ttf', undefined]);
    await w.refuses('save_text_style', { name: 'gold look', draft: 'Plain', segmentId: 'SEG-TEXT' }, /already exists.*overwrite/);
    assert.equal((await w.call('list_text_styles')).styles[0].textEffect, true, 'refused overwrite changed nothing');
    const o = await w.call('save_text_style', { name: 'Gold Look', draft: 'Plain', segmentId: 'SEG-TEXT', overwrite: true });
    assert.equal(o.replaced, true);
    assert.equal((await w.call('list_text_styles')).styles[0].textEffect, undefined);
    assert.deepEqual(await w.call('delete_text_style', { name: 'GREEN_1' }), { name: 'GREEN_1', deleted: true });
    await w.refuses('delete_text_style', { name: 'Green_1' }, /no saved text style/);
    await w.refuses('add_text', { draft: 'Sample', text: 'x', atSec: 0, stylePreset: 'Green_1' }, /no saved text style/);
    for (const bad of ['', ' a', 'a ', 'a  b', '../x', 'a/b', 'a\\b', '.hidden', 'x'.repeat(41), 'café', '__proto__', 'constructor', 'prototype', 'NUL', 'a.json', 'a\0b'])
      await w.refuses('save_text_style', { name: bad, draft: 'Plain', segmentId: 'SEG-TEXT' }, /invalid style name|reserved/);
    for (const bad of ['../Gold Look', 'Gold Look/..']) await w.refuses('delete_text_style', { name: bad }, /invalid style name/);
    assert.deepEqual(fs.readdirSync(dirOf(w)), ['gold look.json']);
  });

  test('damaged, oversized, linked and foreign files are skipped with a reason, never used, never deleted unless ours', async t => {
    const w = await world(t);
    await w.saveStyle('Good');
    const d = dirOf(w), good = JSON.parse(fs.readFileSync(path.join(d, 'good.json'), 'utf8'));
    const put = (n, v) => fs.writeFileSync(path.join(d, n), typeof v === 'string' ? v : JSON.stringify(v));
    put('broken.json', '{ not json');
    put('huge.json', JSON.stringify({ ...good, name: 'huge', pad: 'x'.repeat(300 * 1024) }));
    put('newer.json', { ...good, name: 'newer', schema: 2 });
    put('extra.json', { ...good, name: 'extra', run: 'rm -rf /' });
    put('mismatch.json', { ...good, name: 'other' });
    put('proto.json', JSON.parse(JSON.stringify({ ...good, name: 'proto' }).replace('"font_size"', '"__proto__"')));
    put('badmat.json', { ...good, name: 'badmat', material: { evil: 1 } });
    put('badfx.json', { ...good, name: 'badfx', effect: { ...good.effect, rootId: 'nope' } });
    put('foreign.json', { hello: 'world' });
    put('Bad Name!.json', good);
    put('notes.txt', 'ignored');
    if (process.platform !== 'win32') fs.symlinkSync(path.join(d, 'good.json'), path.join(d, 'link.json'));
    const l = await w.call('list_text_styles');
    assert.deepEqual(l.styles.map(s => s.name), ['Good']);
    const why = Object.fromEntries(l.skipped.map(s => [s.file, s.reason]));
    assert.match(why['broken.json'], /not valid JSON/); assert.match(why['huge.json'], /too large/); assert.match(why['newer.json'], /newer version/);
    assert.match(why['extra.json'], /unknown key/); assert.match(why['mismatch.json'], /does not match/); assert.match(why['proto.json'], /forbidden key|unknown key/);
    assert.match(why['badmat.json'], /unknown key/); assert.match(why['badfx.json'], /text_effect/); assert.match(why['foreign.json'], /not a capcut-mcp/);
    assert.match(why['Bad Name!.json'], /file name/);
    if (process.platform !== 'win32') assert.match(why['link.json'], /not a regular file/);
    assert.equal(l.skipped.length, Object.keys(why).length);
    const before = w.content('Sample');
    for (const n of ['broken', 'huge', 'newer', 'extra', 'mismatch', 'proto', 'badmat', 'badfx'])
      await w.refuses('add_text', { draft: 'Sample', text: 'x', atSec: 0, stylePreset: n }, /cannot be used/);
    await w.refuses('add_text', { draft: 'Sample', text: 'x', atSec: 0, stylePreset: 'foreign' }, /cannot be used/);
    assert.deepEqual(w.content('Sample'), before);
    await w.refuses('delete_text_style', { name: 'broken' }, /not a file made by this tool/);
    await w.refuses('delete_text_style', { name: 'foreign' }, /not a file made by this tool/);
    if (process.platform !== 'win32') await w.refuses('delete_text_style', { name: 'link' }, /not a regular file/);
    assert.ok(fs.existsSync(path.join(d, 'broken.json')) && fs.existsSync(path.join(d, 'good.json')));
    await w.call('delete_text_style', { name: 'extra' });                     // ours (right kind), even if it would not load
    assert.ok(!fs.existsSync(path.join(d, 'extra.json')));
    await w.refuses('save_text_style', { name: 'broken', draft: 'Plain', segmentId: 'SEG-TEXT' }, /already exists/);
    assert.equal(fs.readFileSync(path.join(d, 'broken.json'), 'utf8'), '{ not json');
  });

  test('a font missing on this machine: refused with the path by default; ignoreMissingFont applies the rest and keeps the clip font', async t => {
    const w = await world(t);
    await w.saveStyle('Gold');
    fs.rmSync(w.font);
    const before = w.content('Sample');
    await w.refuses('add_text', { draft: 'Sample', text: 'x', atSec: 0, stylePreset: 'Gold' }, /font of this style is not on this computer.*Invented Fancy\.ttf.*ignoreMissingFont/);
    await w.refuses('style_text', { draft: 'Sample', segmentIds: ['SEG-TEXT'], stylePreset: 'Gold' }, /not on this computer/);
    assert.deepEqual(w.content('Sample'), before);
    const a = await w.call('add_text', { draft: 'Sample', text: 'x', atSec: 0, stylePreset: 'Gold', ignoreMissingFont: true });
    assert.match(a.fontSkipped, /Invented Fancy/);
    const disk = await w.save(), n = textSeg(disk, a.segmentId);
    assert.equal(n.m.font_size, 33); assert.equal(n.m.text_color, '#ff8800'); 
    assert.notEqual(n.m.font_path, w.font); assert.notEqual(n.c.styles[0].font?.path, w.font);
    assert.equal(effectsOf(disk, n.seg).length, 2);
  });

  test('only text clips can be saved from; nothing is written when it is refused', async t => {
    const w = await world(t);
    await w.refuses('save_text_style', { name: 'a', draft: 'Source', segmentId: 'SEG-VIDEO' }, /not a text clip/);
    await w.refuses('save_text_style', { name: 'a', draft: 'Source', segmentId: 'NOPE' }, /segment not found/);
    await w.refuses('save_text_style', { name: 'a', draft: 'Nope', segmentId: 'SEG-TEXT' }, /./);
    await w.refuses('style_text', { draft: 'Sample', segmentIds: ['SEG-TEXT'] }, /style, a stylePreset/);
    assert.ok(!fs.existsSync(dirOf(w)) || fs.readdirSync(dirOf(w)).length === 0);
  });

  test('saving takes the clip from unsaved session edits and does not open or change any project', async t => {
    const w = await world(t);
    await w.call('style_text', { draft: 'Source', segmentIds: ['SEG-TEXT'], style: { size: 77 } });
    const disk = w.disk();
    await w.saveStyle('Live');
    assert.equal((await w.call('list_text_styles')).styles[0].size, 77);
    assert.deepEqual(w.disk(), disk);
  });

  test('the style folder cannot be inside CapCut folders or be relative', async t => {
    for (const dir of [path.join(os.tmpdir(), 'x', 'CapCut', 'styles'), 'relative/dir']) {
      const w = await world(t, { env: { CAPCUT_STYLE_DIR: dir } });
      await w.refuses('list_text_styles', {}, /CAPCUT_STYLE_DIR must be absolute|must be an absolute|must not be inside CapCut/);
      await w.refuses('save_text_style', { name: 'a', draft: 'Plain', segmentId: 'SEG-TEXT' }, /absolute|CapCut/);
    }
    const custom = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'styles-')), 'mine');
    const w = await world(t, { env: { CAPCUT_STYLE_DIR: custom } });
    await w.call('save_text_style', { name: 'a', draft: 'Plain', segmentId: 'SEG-TEXT' });
    assert.deepEqual(fs.readdirSync(custom), ['a.json']);
    fs.rmSync(path.dirname(custom), { recursive: true });
  });

  test('dryRun with a preset is refused; __proto__ in a style or effect, too many materials or styles are refused; same-name creation is exclusive', async t => {
    const w = await world(t);
    await w.saveStyle('Gold');
    const before = w.content('Sample');
    await w.refuses('style_text', { draft: 'Sample', segmentIds: ['SEG-TEXT'], stylePreset: 'Gold', dryRun: true }, /dryRun does not work with stylePreset/);
    assert.deepEqual(w.content('Sample'), before);
    assert.equal((await w.call('undo', { draft: 'Sample' })).undone, false);
    const d = dirOf(w), good = JSON.parse(fs.readFileSync(path.join(d, 'gold.json'), 'utf8'));
    const put = (n, v) => fs.writeFileSync(path.join(d, n + '.json'), typeof v === 'string' ? v : JSON.stringify(v));
    put('p1', JSON.parse(JSON.stringify({ ...good, name: 'p1' }).replace('"range"', '"__proto__"').replace('"size"', '"constructor"')));
    put('p1b', { ...good, name: 'p1b', style: JSON.parse('{"__proto__":{"x":1},"size":3}') });
    put('p2', { ...good, name: 'p2', effect: { ...good.effect, effectStyle: JSON.parse('{"__proto__":{"x":1}}') } });
    put('p2b', { ...good, name: 'p2b', effect: { ...good.effect, materials: { effects: Array.from({ length: 21 }, (_, i) => ({ id: `fx-${i + 1}`, type: i ? 'x' : 'text_effect' })) } } });
    const l = await w.call('list_text_styles');
    assert.deepEqual(l.styles.map(s => s.name), ['Gold']);
    assert.equal(l.skipped.length, 4);
    assert.match(l.skipped.find(s => s.file === 'p2b.json').reason, /too many materials/);
    assert.match(l.skipped.find(s => s.file === 'p1b.json').reason, /forbidden key/);
    assert.match(l.skipped.find(s => s.file === 'p2.json').reason, /forbidden key/);
    for (const n of ['p1', 'p1b', 'p2', 'p2b']) fs.rmSync(path.join(d, n + '.json'));
    for (let i = 0; i < 499; i++) fs.writeFileSync(path.join(d, `s${i}.json`), '{}');
    await w.refuses('save_text_style', { name: 'one more', draft: 'Plain', segmentId: 'SEG-TEXT' }, /already 500 saved styles/);
    await w.call('save_text_style', { name: 'Gold', draft: 'Plain', segmentId: 'SEG-TEXT', overwrite: true });   // replacing needs no room
  });

  test('two saves of one name at once: exactly one creates it; a link into a CapCut folder is refused; an open style folder is made private', async t => {
    const w = await world(t);
    const rs = await Promise.all([1, 2, 3].map(() => w.client.callTool({ name: 'capcut_save_text_style', arguments: { name: 'Race', draft: 'Plain', segmentId: 'SEG-TEXT' } })));
    assert.equal(rs.filter(r => !r.isError).length, 1);
    assert.equal(rs.filter(r => r.isError && /already exists/.test(r.content[0].text)).length, 2);
    assert.deepEqual(fs.readdirSync(dirOf(w)), ['race.json']);
    if (process.platform === 'win32') return;
    fs.chmodSync(dirOf(w), 0o777);
    await w.call('save_text_style', { name: 'Again', draft: 'Plain', segmentId: 'SEG-TEXT' });
    assert.equal(fs.statSync(dirOf(w)).mode & 0o777, 0o700);
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'lnk-')), cap = path.join(base, 'CapCut'); fs.mkdirSync(cap);
    fs.symlinkSync(cap, path.join(base, 'link'));
    const w2 = await world(t, { env: { CAPCUT_STYLE_DIR: path.join(base, 'link', 'styles') } });
    await w2.refuses('save_text_style', { name: 'a', draft: 'Plain', segmentId: 'SEG-TEXT' }, /must not be inside CapCut/);
    assert.deepEqual(fs.readdirSync(cap), []);
    fs.rmSync(base, { recursive: true });
  });
});
