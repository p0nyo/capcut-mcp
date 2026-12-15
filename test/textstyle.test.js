// capcut_style_text and the style option of capcut_add_text, on made-up text clips whose fields follow what CapCut writes.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, media, findSegment, findMaterial } from './helpers/harness.js';
import { sampleContent } from './helpers/fixtures.js';
import { SQLITE, asset, byCategory, writeCatalogue } from './helpers/catalogue.js';
import { normalizeStyle } from '../src/textstyle.js';

const draft = 'Sample';
const FONT = Buffer.from([0, 1, 0, 0, 0, 0, 0, 0]);   // the first bytes of a TrueType file
const writeFont = (f, bytes = FONT) => fs.writeFileSync(f, bytes);
const fill = c => ({ content: { solid: { color: c }, render_type: 'solid' } });
const st = (a, b, extra = {}) => ({ range: [a, b], size: 12, fill: fill([1, 1, 1]), font: { path: '/Library/Fonts/Old Font.ttf', id: '' }, strokes: [], ...extra });
// a plain text material as CapCut writes it (the fields that matter here)
const plain = (id, text, styles) => ({ id, type: 'text', content: JSON.stringify({ text, styles: styles ?? [st(0, Array.from(text).length)] }),
  font_size: 12, text_size: 30, text_color: '#ffffff', bold_width: 0, italic_degree: 0, underline: false, letter_spacing: 0, line_spacing: 0.02, alignment: 1,
  border_color: '', border_width: 0.08, border_alpha: 1, background_color: '', background_alpha: 1, background_style: 0, has_shadow: false,
  font_path: '/Library/Fonts/Old Font.ttf', font_id: '', font_resource_id: '', font_source_platform: 0, fonts: [{ id: 'X', title: 'old' }], line_max_width: 0.82, is_rich_text: false });

function project(specs, extras = c => c) {
  const c = sampleContent(media), track = c.tracks[2], base = track.segments[0];
  c.materials.texts = []; track.segments = [];
  specs.forEach((s, i) => {
    if (!s.share) c.materials.texts.push(Object.assign(plain(`MAT-${s.id}`, s.text, s.styles), s.extra));
    const seg = JSON.parse(JSON.stringify(base));
    Object.assign(seg, { id: `SEG-${s.id}`, material_id: s.share ? `MAT-${s.share}` : `MAT-${s.id}`, extra_material_refs: [], render_index: 10 + i, target_timerange: { start: i * 1e6, duration: 1e6 }, source_timerange: null });
    track.segments.push(seg);
  });
  return extras(c);
}
const matOf = (disk, segId) => findMaterial(disk, findSegment(disk, segId).material_id);
const contentOf = (disk, segId) => JSON.parse(matOf(disk, segId).content);
const same = (a, b) => assert.deepEqual(a, b);
const hexOf = c => '#' + c.map(n => Math.round(n * 255).toString(16).padStart(2, '0')).join('');
async function world(t, style, specs, o = {}) { const w = await setup(t, { style, env: o.env }); w.add('Sample', project(specs, o.extras), o); return w; }
const run = (w, segs, style, more = {}) => w.call('style_text', { draft, segmentIds: Array.isArray(segs) ? segs : [segs], style, ...more });

for (const style of ['mac', 'windows']) describe(`${style} project`, () => {
  test('every setting is written in the material and in the style ranges, and survives a save', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Hello', styles: [st(0, 2), st(2, 5, { size: 20 })], extra: { background_style: 1, background_color: '#000000' } }]);
    const r = await run(w, 'SEG-A', { size: 44.5, bold: true, italic: true, color: '#FF8800', letterSpacing: -0.05, lineSpacing: 0.3,
      outline: { color: '#112233', width: 0.1 }, background: { color: '#abcdef', alpha: 0.5 } });
    assert.equal(r.changed, true); assert.equal(r.segments[0].changed, true);
    const disk = await w.save(), m = matOf(disk, 'SEG-A'), c = contentOf(disk, 'SEG-A');
    assert.equal(m.font_size, 44.5); assert.equal(m.bold_width, Math.fround(0.008)); assert.equal(m.italic_degree, 10); assert.equal(m.text_color, '#ff8800');
    assert.equal(m.letter_spacing, -0.05); assert.equal(m.line_spacing, 0.3);
    assert.equal(m.border_color, '#112233'); assert.equal(m.border_width, 0.1); assert.equal(m.background_color, '#abcdef'); assert.equal(m.background_alpha, 0.5);
    assert.equal(m.text_size, 30);                                   // untouched
    assert.equal(c.styles.length, 2); assert.deepEqual(c.styles.map(s => s.range), [[0, 2], [2, 5]]);
    for (const s of c.styles) {
      assert.equal(s.size, 44.5); assert.equal(s.bold, true); assert.equal(s.italic, true); assert.equal(hexOf(s.fill.content.solid.color), '#ff8800'); assert.equal(s.fill.content.render_type, 'solid');
      assert.equal(s.strokes.length, 1); assert.equal(s.strokes[0].width, 0.1); assert.equal(s.strokes[0].mode, 0); assert.equal(hexOf(s.strokes[0].content.solid.color), '#112233');
    }
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('switching off: bold, italic, outline and background go back to the plain form', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Hello', styles: [st(0, 5, { bold: true, italic: true, strokes: [{ width: 0.07, mode: 0, content: { solid: { color: [0, 0, 0] }, render_type: 'solid' } }] })],
      extra: { bold_width: 0.008, italic_degree: 10, border_color: '#000000', border_width: 0.07, background_color: '#ffffff', background_style: 2 } }]);
    await run(w, 'SEG-A', { bold: false, italic: false, outline: null, background: null });
    const disk = await w.save(), m = matOf(disk, 'SEG-A'), s = contentOf(disk, 'SEG-A').styles[0];
    assert.equal(m.bold_width, 0); assert.equal(m.italic_degree, 0); assert.equal(m.background_color, ''); assert.equal(m.background_style, 0); assert.equal(m.border_width, 0);
    assert.ok(!('bold' in s) && !('italic' in s)); assert.equal(s.strokes[0].width, 0);
  });

  test('outline on a text with no stroke makes the stroke CapCut writes; a bare colour keeps the width', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Hello' }]);
    await run(w, 'SEG-A', { outline: { color: '#ff0000' } });
    const disk = await w.save(), s = contentOf(disk, 'SEG-A').styles[0];
    assert.deepEqual(s.strokes, [{ width: 0.08, mode: 0, content: { solid: { color: [1, 0, 0] }, render_type: 'solid' } }]);
    assert.equal(matOf(disk, 'SEG-A').border_color, '#ff0000'); assert.equal(matOf(disk, 'SEG-A').border_width, 0.08);
  });

  test('a font file gives the path in the material and the styles, and clears the downloaded-font record', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc081-fonts-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    writeFont(path.join(dir, 'Zorp Display-Bold.ttf')); writeFont(path.join(dir, 'Other.otf'));
    const w = await world(t, style, [{ id: 'A', text: 'Hello' }], { env: { CAPCUT_FONT_DIRS: dir } });
    const r = await run(w, 'SEG-A', { font: 'zorp display bold' });
    assert.equal(r.style.font, 'Zorp Display-Bold.ttf'); assert.ok(!JSON.stringify(r).includes(dir));   // no folder names in the answer
    const disk = await w.save(), m = matOf(disk, 'SEG-A'), s = contentOf(disk, 'SEG-A').styles[0];
    const file = path.join(dir, 'Zorp Display-Bold.ttf');
    assert.equal(m.font_path, file); assert.deepEqual(s.font, { path: file, id: '' }); assert.equal(m.font_resource_id, ''); assert.deepEqual(m.fonts, []);
    await run(w, 'SEG-A', { font: path.join(dir, 'Other.otf') });                                  // an absolute path works too
    assert.equal(matOf(await w.save(), 'SEG-A').font_path, path.join(dir, 'Other.otf'));
  });

  test('a missing font is an error that says what was searched, and nothing changes', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc081-fonts-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    writeFont(path.join(dir, 'Real.ttf'));
    const w = await world(t, style, [{ id: 'A', text: 'Hello' }], { env: { CAPCUT_FONT_DIRS: dir, CAPCUT_CATALOGUE_DIR: path.join(dir, 'none') } });
    const before = w.disk();
    await w.refuses('style_text', { draft, segmentIds: ['SEG-A'], style: { font: 'Nonexistent Sans', size: 30 } }, /font "Nonexistent Sans" not found\. Searched: 1 font file\(s\) in .*cc081-fonts.*CapCut's font catalogue: unavailable/);
    await w.refuses('style_text', { draft, segmentIds: ['SEG-A'], style: { font: path.join(dir, 'gone.ttf') } }, /font file not found/);
    await w.refuses('style_text', { draft, segmentIds: ['SEG-A'], style: { font: path.join(dir, 'Real.txt') } }, /font file not found|must be .ttf/);
    fs.writeFileSync(path.join(dir, 'notfont.txt'), 'x');
    await w.refuses('style_text', { draft, segmentIds: ['SEG-A'], style: { font: path.join(dir, 'notfont.txt') } }, /must be \.ttf, \.otf or \.ttc/);
    await w.refuses('add_text', { draft, text: 'x', atSec: 0, style: { font: 'Nonexistent Sans' } }, /not found\. Searched/);
    assert.equal((await w.call('read_segment', { draft, segmentId: 'SEG-A' })).unsavedEdits, undefined);
    assert.deepEqual(w.disk(), before);
  });

  test('two installed fonts matching one name are not guessed between', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc081-fonts-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    writeFont(path.join(dir, 'Quux Light.ttf')); writeFont(path.join(dir, 'Quux Heavy.ttf'));
    const w = await world(t, style, [{ id: 'A', text: 'Hello' }], { env: { CAPCUT_FONT_DIRS: dir } });
    await w.refuses('style_text', { draft, segmentIds: ['SEG-A'], style: { font: 'quux' } }, /more than one installed font matches.*Quux Heavy\.ttf.*Quux Light\.ttf|more than one installed font matches.*Quux Light\.ttf.*Quux Heavy\.ttf/);
    await run(w, 'SEG-A', { font: 'Quux Light' });                                                  // an exact name is fine
  });

  test('the style stays right after edit_text moves the ranges', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'aa bb cc', styles: [st(0, 3), st(3, 8, { size: 30 })] }]);
    await run(w, 'SEG-A', { size: 50, color: '#00ff00' });
    await w.call('edit_text', { draft, segmentId: 'SEG-A', text: 'aa BIGGER cc dd' });
    await run(w, 'SEG-A', { italic: true });
    const disk = await w.save(), c = contentOf(disk, 'SEG-A');
    assert.equal(c.text, 'aa BIGGER cc dd');
    let at = 0; for (const s of c.styles) { assert.equal(s.range[0], at); at = s.range[1]; assert.equal(s.size, 50); assert.equal(s.italic, true); } assert.equal(at, Array.from(c.text).length);
    assert.equal(matOf(disk, 'SEG-A').font_size, 50); assert.equal(matOf(disk, 'SEG-A').italic_degree, 10);
  });

  test('a text shared with a clip that is not named is copied; only the named clip changes', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Shared' }, { id: 'B', text: '', share: 'A' }, { id: 'C', text: 'Alone' }]);
    const before = w.content();
    const r = await run(w, 'SEG-A', { size: 99 });
    assert.equal(r.segments[0].ownCopyMade, true);
    const disk = await w.save();
    assert.equal(matOf(disk, 'SEG-A').font_size, 99); assert.notEqual(findSegment(disk, 'SEG-A').material_id, 'MAT-A');
    same(matOf(disk, 'SEG-B'), findMaterial(before, 'MAT-A')); assert.equal(findSegment(disk, 'SEG-B').material_id, 'MAT-A');
    same(matOf(disk, 'SEG-C'), findMaterial(before, 'MAT-C'));
    assert.equal(disk.materials.texts.length, 3);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('clips that share a text and are all named are styled together without extra materials', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Shared' }, { id: 'B', text: '', share: 'A' }, { id: 'C', text: 'Alone' }]);
    const r = await run(w, ['SEG-A', 'SEG-B', 'SEG-C'], { bold: true });
    assert.ok(r.segments.every(x => x.changed && !x.ownCopyMade));
    const disk = await w.save();
    assert.equal(disk.materials.texts.length, 2);
    for (const id of ['SEG-A', 'SEG-B', 'SEG-C']) assert.equal(matOf(disk, id).bold_width, Math.fround(0.008));
  });

  test('a shared text where several clips are named but one is not gets one copy for the named ones', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Shared' }, { id: 'B', text: '', share: 'A' }, { id: 'C', text: '', share: 'A' }]);
    await run(w, ['SEG-A', 'SEG-B'], { size: 70 });
    const disk = await w.save();
    assert.equal(findSegment(disk, 'SEG-A').material_id, findSegment(disk, 'SEG-B').material_id);
    assert.equal(findSegment(disk, 'SEG-C').material_id, 'MAT-A'); assert.equal(matOf(disk, 'SEG-C').font_size, 12);
    assert.equal(disk.materials.texts.length, 2);
  });

  test('undo puts everything back, and a style that changes nothing makes no step', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Hello' }]);
    const before = w.content();
    await run(w, 'SEG-A', { size: 77, bold: true });
    const same2 = await run(w, 'SEG-A', { size: 77, bold: true });
    assert.equal(same2.changed, false); assert.equal(same2.segments[0].changed, false);
    assert.equal((await w.call('undo', { draft })).stepsLeft, 0);                                   // only one step was made
    assert.equal((await w.call('undo', { draft })).undone, false);
    const disk = await w.save(); same(matOf(disk, 'SEG-A'), findMaterial(before, 'MAT-A'));
  });

  test('dryRun reports and changes nothing, even with a shared text', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Shared' }, { id: 'B', text: '', share: 'A' }]);
    const before = w.disk();
    const r = await run(w, 'SEG-A', { size: 60 }, { dryRun: true });
    assert.equal(r.dryRun, true); assert.equal(r.changed, true); assert.equal(r.segments[0].ownCopyMade, true);
    assert.deepEqual(w.disk(), before);
    assert.equal((await w.call('read_segment', { draft, segmentId: 'SEG-A' })).unsavedEdits, undefined);
  });

  test('other data is untouched', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Hello' }]);
    const before = w.content();
    await run(w, 'SEG-A', { color: '#010203', size: 20 });
    const after = await w.save();
    same(findSegment(after, 'SEG-A'), findSegment(before, 'SEG-A'));
    for (const k of Object.keys(before.materials)) if (k !== 'texts') same(after.materials[k], before.materials[k]);
    assert.deepEqual({ ...after, materials: 0, duration: 0 }, { ...before, materials: 0, duration: 0 });
    const a = matOf(after, 'SEG-A'), b = findMaterial(before, 'MAT-A');
    for (const k of Object.keys(b)) if (!['content', 'font_size', 'text_color'].includes(k)) same(a[k], b[k]);
  });

  test('bad input is refused with a clear message and changes nothing', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Hello' }], { extras: c => { c.materials.texts.push({ id: 'MAT-TPL', type: 'text', content: JSON.stringify({ text: 't', styles: [st(0, 1)] }), combo_info: { text_templates: [{ id: 'x' }] } });
      c.tracks[2].segments.push({ ...JSON.parse(JSON.stringify(c.tracks[2].segments[0])), id: 'SEG-TPL', material_id: 'MAT-TPL' }); return c; } });
    const before = w.disk(), bad = (a, re) => w.refuses('style_text', { draft, segmentIds: ['SEG-A'], ...a }, re);
    await bad({ style: {} }, /style is empty/);
    await bad({ style: { sise: 3 } }, /unknown style key: "sise"/);
    await bad({ style: JSON.parse('{"__proto__": {"size": 3}}') }, /unknown style key: "__proto__"|style is empty/);   // a JSON parser may already drop this key
    await bad({ style: JSON.parse('{"size": 3, "constructor": 1}') }, /unknown style key: "constructor"/);
    await bad({ style: { size: 0 } }, /style\.size must be between 1 and 500/);
    await bad({ style: { size: '12' } }, /style\.size must be a number/);
    await bad({ style: { bold: 'yes' } }, /style\.bold must be true or false/);
    await bad({ style: { color: 'red' } }, /style\.color must be a hex colour/);
    await bad({ style: { color: '#fff' } }, /style\.color must be a hex colour/);
    await bad({ style: { letterSpacing: 5 } }, /style\.letterSpacing must be between/);
    await bad({ style: { outline: { width: 9 } } }, /style\.outline\.width must be between/);
    await bad({ style: { outline: {} } }, /needs a color and\/or a width/);
    await bad({ style: { outline: { colour: '#000000' } } }, /unknown key in style\.outline: "colour"/);
    await bad({ style: { outline: { __proto__x: 1, width: 0.1 } } }, /unknown key in style\.outline/);
    await bad({ style: { background: { alpha: 2 } } }, /style\.background\.alpha must be between 0 and 1/);
    await bad({ style: { background: 'black' } }, /style\.background must be an object/);
    await bad({ style: { font: '' } }, /style\.font must be a font name/);
    await bad({ style: { font: 'a\0b' } }, /style\.font must be a font name/);
    for (const k of ['underline', 'opacity', 'alignment', 'lineWidth', 'shadow', 'glow']) await bad({ style: { [k]: true } }, new RegExp(`style\\.${k} is not supported yet`));
    await w.refuses('style_text', { draft, segmentIds: ['SEG-VIDEO'], style: { size: 5 } }, /not a text clip/);
    await w.refuses('style_text', { draft, segmentIds: ['NOPE'], style: { size: 5 } }, /segment not found/);
    await w.refuses('style_text', { draft, segmentIds: ['SEG-TPL'], style: { size: 5 } }, /text template/);
    await w.refuses('style_text', { draft, segmentIds: ['SEG-A', 'SEG-A'], style: { size: 5 } }, /more than once/);
    await w.refuses('style_text', { draft, segmentIds: ['SEG-A', 'SEG-VIDEO'], style: { size: 5 } }, /not a text clip/);   // all or nothing
    await w.refuses('style_text', { draft, segmentIds: [], style: { size: 5 } }, /./);
    await w.refuses('style_text', { draft: 'Nope', segmentIds: ['SEG-A'], style: { size: 5 } }, /draft not found/);
    assert.deepEqual(w.disk(), before);
    assert.equal((await w.call('read_segment', { draft, segmentId: 'SEG-A' })).unsavedEdits, undefined);
  });

  test('a background cannot be turned on without a sample, but is changed where one exists and off means style 0', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Hello' }, { id: 'B', text: 'Boxed', extra: { background_style: 2, background_color: '#112233', background_alpha: 1 } }]);
    const before = w.disk();
    await w.refuses('style_text', { draft, segmentIds: ['SEG-A'], style: { background: { color: '#abcdef', alpha: 0.5 } } }, /turning a background on needs a sample/);
    await w.refuses('style_text', { draft, segmentIds: ['SEG-A', 'SEG-B'], style: { size: 40, background: { alpha: 0.5 } } }, /needs a sample/);   // all or nothing
    assert.deepEqual(w.disk(), before);
    assert.equal((await run(w, 'SEG-A', { background: null })).changed, false);                      // off on a text that has none: nothing to do
    await run(w, 'SEG-B', { background: { color: '#abcdef', alpha: 0.6 } });
    let m = matOf(await w.save(), 'SEG-B');
    assert.equal(m.background_color, '#abcdef'); assert.equal(m.background_alpha, 0.6); assert.equal(m.background_style, 2);   // shape untouched
    await run(w, 'SEG-B', { background: null });
    m = matOf(await w.save(), 'SEG-B'); assert.equal(m.background_color, ''); assert.equal(m.background_style, 0);
  });

  test('bold on an already bold text (CapCut float32 value) is a no-op with no undo step', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Hello', styles: [st(0, 5, { bold: true })], extra: { bold_width: 0.00800000037997961 } }]);
    const r = await run(w, 'SEG-A', { bold: true });
    assert.equal(r.changed, false);
    assert.equal((await w.call('undo', { draft })).undone, false);
    await run(w, 'SEG-A', { bold: false }); await run(w, 'SEG-A', { bold: true });
    assert.equal(matOf(await w.save(), 'SEG-A').bold_width, 0.00800000037997961);
  });

  test('dryRun with a live unsaved session writes nothing into the live content', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Hello' }, { id: 'B', text: 'Shared' }, { id: 'C', text: '', share: 'B' }]);
    await w.call('add_text', { draft, text: 'Live edit', atSec: 3 });                               // a session is open with unsaved content
    const r = await run(w, ['SEG-A', 'SEG-B'], { size: 99 }, { dryRun: true });
    assert.equal(r.dryRun, true); assert.equal(r.changed, true);
    for (const id of ['SEG-A', 'SEG-B', 'SEG-C']) { const l = await w.call('read_segment', { draft, segmentId: id }); assert.equal(l.segment.text.styles[0].size, 12); assert.equal(l.segment.text.settings.font_size, 12); }   // the live content, before any undo
    assert.equal((await w.call('undo', { draft })).undid, 'add_text');                              // the dry run made no step of its own
    await w.call('add_text', { draft, text: 'Live edit', atSec: 3 });
    const disk = await w.save();
    assert.equal(matOf(disk, 'SEG-A').font_size, 12); assert.equal(matOf(disk, 'SEG-B').font_size, 12); assert.equal(contentOf(disk, 'SEG-A').styles[0].size, 12);
    assert.equal(disk.materials.texts.length, 3);                                                   // A, B and the live edit; no copy from the dry run
  });

  test('base_content stays equal to content when it was equal, and is left alone otherwise', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Hello' }, { id: 'B', text: 'Other' }], { extras: c => {
      const [a, b] = c.materials.texts; a.base_content = a.content; b.base_content = JSON.stringify({ text: 'Other', styles: [] }); return c; } });
    await run(w, ['SEG-A', 'SEG-B'], { size: 33, bold: true });
    const disk = await w.save(), a = matOf(disk, 'SEG-A'), b = matOf(disk, 'SEG-B');
    assert.equal(a.base_content, a.content); assert.equal(JSON.parse(a.base_content).styles[0].size, 33);
    assert.equal(b.base_content, JSON.stringify({ text: 'Other', styles: [] })); assert.equal(JSON.parse(b.content).styles[0].size, 33);
  });

  test('font lookup: exact beats partial across sources, a partial match is reported, a style word is dropped only when unambiguous, non-fonts are refused', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc081-fonts-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    writeFont(path.join(dir, 'Foxtrot Extended.ttf')); writeFont(path.join(dir, 'Foxtrot.ttf')); writeFont(path.join(dir, 'Gamma Sans.ttf')); writeFont(path.join(dir, 'Delta Mono.ttf'));
    writeFont(path.join(dir, 'Delta Mono Bold.ttf')); fs.writeFileSync(path.join(dir, 'Fake.ttf'), 'not a font at all');
    const w = await world(t, style, [{ id: 'A', text: 'Hello' }], { env: { CAPCUT_FONT_DIRS: dir } });
    let r = await run(w, 'SEG-A', { font: 'foxtrot' });                                            // exact, though another file also contains the name
    assert.equal(r.style.font, 'Foxtrot.ttf'); assert.equal(r.fontMatched, undefined);
    r = await run(w, 'SEG-A', { font: 'gamma' });                                                   // partial only: reported
    assert.equal(r.style.font, 'Gamma Sans.ttf'); assert.match(r.fontMatched, /"gamma".*"Gamma Sans\.ttf"/);
    r = await run(w, 'SEG-A', { font: 'Gamma Sans Regular' });                                      // a style word dropped, one font left
    assert.equal(r.style.font, 'Gamma Sans.ttf'); assert.match(r.fontMatched, /Gamma Sans Regular/);
    await w.refuses('style_text', { draft, segmentIds: ['SEG-A'], style: { font: 'Delta' } }, /more than one installed font matches/);   // ambiguous stays an error
    await w.refuses('style_text', { draft, segmentIds: ['SEG-A'], style: { font: path.join(dir, 'Fake.ttf') } }, /not a font file/);
    await w.refuses('style_text', { draft, segmentIds: ['SEG-A'], style: { font: 'Fake' } }, /not a font file/);
  });

  test('re-applying values CapCut already stores (float noise, colour case) is a no-op with no undo step', async t => {
    const f32 = Math.fround(33.3);
    const w = await world(t, style, [{ id: 'A', text: 'Hello', styles: [st(0, 5, { size: f32, fill: fill([Math.fround(1), Math.fround(0.2), Math.fround(0.4)]),
      strokes: [{ width: Math.fround(0.1), mode: 0, content: { solid: { color: [Math.fround(0.2), 0, 0] }, render_type: 'solid' } }] })],
      extra: { font_size: 33.3, text_color: '#FF3366', border_color: '#330000', border_width: 0.1 } }]);
    const r = await run(w, 'SEG-A', { size: 33.3, color: '#ff3366', outline: { color: '#330000', width: 0.1 } });
    assert.equal(r.changed, false);
    assert.equal((await w.call('undo', { draft })).undone, false);
    const r2 = await run(w, 'SEG-A', { size: 34 });                                                 // a real change is still written exactly
    assert.equal(r2.changed, true);
    assert.equal(matOf(await w.save(), 'SEG-A').font_size, 34);
  });

  test('a difference beyond float noise still counts as a change (size 12.00002, one 8-bit colour step)', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Hello', styles: [st(0, 5, { size: 12.00002, fill: fill([1 / 255, 0, 0]) })], extra: { font_size: 12.00002, text_color: '#010000' } }]);
    assert.equal((await run(w, 'SEG-A', { size: 12 })).changed, true);
    assert.equal((await run(w, 'SEG-A', { color: '#020000' })).changed, true);
    const disk = await w.save(); assert.equal(matOf(disk, 'SEG-A').font_size, 12); assert.equal(hexOf(contentOf(disk, 'SEG-A').styles[0].fill.content.solid.color), '#020000');
  });

  test('add_text with a style keeps base_content equal to content', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Hello' }], { extras: c => { for (const m of c.materials.texts) m.base_content = m.content; return c; } });
    const r = await w.call('add_text', { draft, text: 'Fresh', atSec: 1, style: { size: 71, bold: true } });
    const m = matOf(await w.save(), r.segmentId);
    assert.equal(typeof m.base_content, 'string'); assert.equal(m.base_content, m.content); assert.equal(JSON.parse(m.base_content).styles[0].size, 71);
  });

  test('font files with fewer than 4 bytes or wrong bytes are refused, by path and by name', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc081-fonts-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const bad = { 'Zero.ttf': Buffer.alloc(0), 'Three.ttf': Buffer.from([0, 1, 0]), 'Four.ttf': Buffer.from([1, 2, 3, 4]) };
    for (const [n, b] of Object.entries(bad)) writeFont(path.join(dir, n), b);
    const w = await world(t, style, [{ id: 'A', text: 'Hello' }], { env: { CAPCUT_FONT_DIRS: dir } });
    const before = w.disk();
    for (const n of Object.keys(bad)) {
      await w.refuses('style_text', { draft, segmentIds: ['SEG-A'], style: { font: path.join(dir, n) } }, /not a font file/);
      await w.refuses('style_text', { draft, segmentIds: ['SEG-A'], style: { font: n.replace('.ttf', '') } }, /not a font file/);
    }
    assert.deepEqual(w.disk(), before);
  });

  test('a colour is refused on a text with a text effect', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Hello', styles: [st(0, 5, { effectStyle: { id: '1', path: '/x' }, fill: { content: { texture: { path: '/x/t.png' }, render_type: 'texture' } } })] }]);
    await w.refuses('style_text', { draft, segmentIds: ['SEG-A'], style: { color: '#ffffff' } }, /text effect/);
    await run(w, 'SEG-A', { size: 31 });                                                               // other settings are fine and keep the effect
    const s = contentOf(await w.save(), 'SEG-A').styles[0];
    assert.equal(s.size, 31); assert.ok(s.effectStyle); assert.equal(s.fill.content.render_type, 'texture');
  });

  test('add_text takes the same style', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Hello', styles: [st(0, 5)] }]);
    const r = await w.call('add_text', { draft, text: 'Fresh words', atSec: 0.2, fontSize: 9, color: '#111111', style: { size: 60, bold: true, color: '#abcdef', outline: { color: '#000000', width: 0.09 } } });
    const disk = await w.save(), m = matOf(disk, r.segmentId), c = contentOf(disk, r.segmentId);
    assert.equal(c.text, 'Fresh words'); assert.equal(m.font_size, 60); assert.equal(c.styles[0].size, 60); assert.equal(c.styles[0].bold, true); assert.equal(m.bold_width, Math.fround(0.008));
    assert.equal(m.text_color, '#abcdef'); assert.equal(hexOf(c.styles[0].fill.content.solid.color), '#abcdef'); assert.equal(m.border_width, 0.09); assert.equal(c.styles[0].strokes[0].width, 0.09);
    assert.deepEqual(c.styles[0].range, [0, 11]);
    await w.refuses('add_text', { draft, text: 'x', atSec: 0, style: { background: { color: '#123456' } } }, /needs a sample/);
    await w.refuses('add_text', { draft, text: 'x', atSec: 0, style: { size: -1 } }, /style\.size/);
    await w.refuses('add_text', { draft, text: 'x', atSec: 0, style: { glow: 1 } }, /not supported yet/);
    await w.call('add_text', { draft, text: 'Again', atSec: 1, style: { size: 20 } });
    assert.equal((await w.call('undo', { draft })).undid, 'add_text');
  });

  test('read_segment shows the new look before saving', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Hello' }]);
    await run(w, 'SEG-A', { size: 33, bold: true, color: '#ff0000' });
    const r = await w.call('read_segment', { draft, segmentId: 'SEG-A' });
    assert.equal(r.unsavedEdits, true); assert.equal(r.segment.text.styles[0].size, 33); assert.equal(r.segment.text.styles[0].color, '#ff0000'); assert.equal(r.segment.text.settings.font_size, 33);
  });
});

describe('style check (no server)', () => {
  test('NaN, Infinity and odd values never get through', () => {
    for (const v of [NaN, Infinity, -Infinity, null, undefined, {}, [], '5']) assert.throws(() => normalizeStyle({ size: v }), /style\.size/);
    for (const v of [NaN, 'x']) assert.throws(() => normalizeStyle({ letterSpacing: v }), /style\.letterSpacing/);
    assert.throws(() => normalizeStyle(JSON.parse('{"__proto__": {"size": 3}}')), /unknown style key: "__proto__"/); assert.throws(() => normalizeStyle({ outline: JSON.parse('{"__proto__": 1}') }), /unknown key in style\.outline: "__proto__"/);
    assert.throws(() => normalizeStyle(null), /must be an object/); assert.throws(() => normalizeStyle([]), /must be an object/); assert.throws(() => normalizeStyle('size'), /must be an object/);
    assert.deepEqual(normalizeStyle({ color: '#ABCDEF', size: 1 }), { color: '#abcdef', size: 1 });
  });
});

describe('fonts CapCut downloaded', { skip: SQLITE ? false : 'the sqlite3 command line tool is not installed' }, () => {
  async function fontWorld(t, { download, localPartial = false }) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cc081-cat-')); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const cat = path.join(home, 'ressdk_db'), cache = path.join(home, 'effect'), empty = path.join(home, 'nofonts');
    for (const d of [cat, cache, empty]) fs.mkdirSync(d);
    await writeCatalogue(cat, '100', { main: [byCategory('fonts', asset('7001', 'Blorb Script', 10), asset('7002', 'Undownloaded Face', 10))] });
    if (download) { fs.mkdirSync(path.join(cache, '7001', 'abc123'), { recursive: true }); fs.writeFileSync(path.join(cache, '7001', 'abc123', 'BlorbScript-Bold.otf'), FONT); }
    if (localPartial) writeFont(path.join(empty, 'Blorb Script Extended.ttf'));
    const w = await world(t, 'mac', [{ id: 'A', text: 'Hello' }], { env: { CAPCUT_FONT_DIRS: empty, CAPCUT_CATALOGUE_DIR: cat, CAPCUT_ASSET_CACHE_DIR: cache, CAPCUT_CATALOGUE_REFRESH_SEC: '0' } });
    return { w, cache };
  }
  test('a downloaded font is found through the catalogue and written with its resource id', async t => {
    const { w, cache } = await fontWorld(t, { download: true });
    const r = await run(w, 'SEG-A', { font: 'Blorb Script' });
    assert.equal(r.style.font, 'Blorb Script');
    const disk = await w.save(), m = matOf(disk, 'SEG-A'), s = contentOf(disk, 'SEG-A').styles[0], file = path.join(cache, '7001', 'abc123', 'BlorbScript-Bold.otf');
    assert.equal(m.font_path, file); assert.equal(m.font_resource_id, '7001'); assert.deepEqual(s.font, { path: file, id: '7001' }); assert.deepEqual(m.fonts, []);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });
  test('a font that is listed but not downloaded says so', async t => {
    const { w } = await fontWorld(t, { download: false });
    await w.refuses('style_text', { draft, segmentIds: ['SEG-A'], style: { font: 'Undownloaded Face' } }, /"Undownloaded Face" is listed but not downloaded/);
    await w.refuses('style_text', { draft, segmentIds: ['SEG-A'], style: { font: 'Blorb Script' } }, /listed but not downloaded/);
    await w.refuses('style_text', { draft, segmentIds: ['SEG-A'], style: { font: 'Nothing Like It' } }, /Searched: 0 font file\(s\).*no font with that name/);
  });
  test('an exact catalogue font beats a partial installed one', async t => {
    const { w, cache } = await fontWorld(t, { download: true, localPartial: true });
    const r = await run(w, 'SEG-A', { font: 'Blorb Script' });
    assert.equal(r.style.font, 'Blorb Script'); assert.equal(r.fontMatched, undefined);
    assert.equal(matOf(await w.save(), 'SEG-A').font_resource_id, '7001'); assert.ok(cache);
  });
});
