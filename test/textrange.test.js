// capcut_style_text_range: part of a text gets its own look. Text materials are made up, with the fields CapCut writes.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setup, media, findSegment, findMaterial } from './helpers/harness.js';
import { OTHER_ID, sampleContent, writeTimeline } from './helpers/fixtures.js';

const draft = 'Sample';
const len = s => Array.from(s).length;
const fill = c => ({ content: { solid: { color: c }, render_type: 'solid' } });
const WHITE = [1, 1, 1], RED = [1, 0, 0];
const st = (a, b, extra = {}) => ({ range: [a, b], size: 12, fill: fill(WHITE), font: { path: '/Library/Fonts/Old Font.ttf', id: '' }, strokes: [], useLetterColor: true, ...extra });
const plain = (id, text, styles) => ({ id, type: 'text', content: JSON.stringify({ text, styles: styles ?? [st(0, len(text))] }),
  font_size: 12, text_color: '#ffffff', bold_width: 0, italic_degree: 0, letter_spacing: 0, line_spacing: 0.02,
  border_color: '', border_width: 0.08, background_color: '', background_alpha: 1, background_style: 0,
  font_path: '/Library/Fonts/Old Font.ttf', font_id: '', font_resource_id: '', font_source_platform: 0, fonts: [{ id: 'X' }] });

function project(specs, tweak = c => c) {
  const c = sampleContent(media), track = c.tracks[2], base = track.segments[0];
  c.materials.texts = []; track.segments = [];
  specs.forEach((s, i) => {
    if (!s.share) c.materials.texts.push(Object.assign(plain(`MAT-${s.id}`, s.text, s.styles), s.extra));
    const seg = JSON.parse(JSON.stringify(base));
    Object.assign(seg, { id: `SEG-${s.id}`, material_id: `MAT-${s.share || s.id}`, extra_material_refs: [], render_index: 10 + i, target_timerange: { start: i * 1e6, duration: 1e6 }, source_timerange: null });
    track.segments.push(seg);
  });
  return tweak(c);
}
const matOf = (disk, segId = 'SEG-A') => findMaterial(disk, findSegment(disk, segId).material_id);
const contentOf = (disk, segId = 'SEG-A') => JSON.parse(matOf(disk, segId).content);
const ranges = (disk, segId) => contentOf(disk, segId).styles.map(s => s.range);
const colours = (disk, segId) => contentOf(disk, segId).styles.map(s => s.fill.content.solid.color);
const withoutText = m => { const { content, ...rest } = m; return rest; };
async function world(t, specs, o = {}) { const w = await setup(t, { style: o.style ?? 'mac', env: o.env }); w.add('Sample', project(specs, o.tweak), o); return w; }
const hl = (w, more = {}, segmentId = 'SEG-A') => w.call('style_text_range', { draft, segmentId, style: { color: '#ff0000' }, ...more });
const UNPROVEN = 'UNVERIFIED in CapCut: no real project holds a text with differently styled parts; check the highlight there';
const EMOJI = 'UNVERIFIED in CapCut: there is an emoji (or another character outside the basic plane) before the end of the styled part. Positions are written counting it as 1; if CapCut counts it as 2, the style sits a place off';

for (const style of ['mac', 'windows']) describe(`${style} project`, () => {
  test('one word gets its own look; the rest and the material fields stay, and it survives a save', async t => {
    const w = await world(t, [{ id: 'A', text: 'say the word now' }, { id: 'B', text: 'other' }], { style });
    const before = w.content();
    const r = await hl(w, { match: 'word', style: { color: '#FF0000', size: 20, bold: true, italic: true, outline: { color: '#000000', width: 0.1 } } });
    assert.equal(r.changed, true); assert.deepEqual(r.parts, [{ text: 'word', range: [8, 12] }]); assert.equal(r.matches, 1); assert.equal(r.styleRanges, 3);
    assert.deepEqual(r.warnings, [UNPROVEN]);
    const disk = await w.save(), c = contentOf(disk);
    assert.deepEqual(ranges(disk), [[0, 8], [8, 12], [12, 16]]);
    assert.deepEqual(c.styles[0], st(0, 8)); assert.deepEqual(c.styles[2], st(12, 16));
    assert.deepEqual(c.styles[1], st(8, 12, { fill: fill(RED), size: 20, bold: true, italic: true, strokes: [{ width: 0.1, mode: 0, content: { solid: { color: [0, 0, 0] }, render_type: 'solid' } }] }));
    assert.deepEqual(withoutText(matOf(disk)), withoutText(matOf(before)));   // the mirrored fields are the look of the whole text
    assert.deepEqual(disk.materials.texts[1], before.materials.texts[1]);
    assert.equal((await w.call('validate', { draft })).warnings.filter(x => x.startsWith('text material')).length, 0);
  });

  test('after an emoji: positions count the emoji as one, and the answer says that is unproven', async t => {
    const w = await world(t, [{ id: 'A', text: 'hi \u{1F525}\u{1F525} big deal' }], { style });
    const r = await hl(w, { match: 'big' });
    assert.deepEqual(r.parts, [{ text: 'big', range: [6, 9] }]);
    assert.deepEqual(r.warnings, [UNPROVEN, EMOJI]);
    assert.deepEqual(ranges(await w.save()), [[0, 6], [6, 9], [9, 14]]);
  });
});

test('an emoji only after the part needs no emoji warning', async t => {
  const w = await world(t, [{ id: 'A', text: 'big \u{1F525}' }]);
  assert.deepEqual((await hl(w, { match: 'big' })).warnings, [UNPROVEN]);
});

test('occurrence picks one match, "all" picks each, and the default is the first', async t => {
  const w = await world(t, [{ id: 'A', text: 'no no no' }, { id: 'B', text: 'no no no' }, { id: 'C', text: 'No no NO' }]);
  assert.equal((await hl(w, { match: 'no' })).matches, 3);
  await hl(w, { match: 'no', occurrence: 3 }, 'SEG-B');
  await hl(w, { match: 'no', occurrence: 'all', caseSensitive: false }, 'SEG-C');
  const disk = await w.save();
  assert.deepEqual(ranges(disk, 'SEG-A'), [[0, 2], [2, 8]]);
  assert.deepEqual(ranges(disk, 'SEG-B'), [[0, 6], [6, 8]]);
  assert.deepEqual(ranges(disk, 'SEG-C'), [[0, 2], [2, 3], [3, 5], [5, 6], [6, 8]]);
  assert.deepEqual(colours(disk, 'SEG-C'), [RED, WHITE, RED, WHITE, RED]);
});

test('ranges split and join: overlapping highlights, then back to plain is one range again', async t => {
  const w = await world(t, [{ id: 'A', text: 'abcdefghij', styles: [st(0, 5), st(5, 10, { size: 30 })] }]);
  await hl(w, { range: [3, 7] });
  let disk = await w.save();
  assert.deepEqual(ranges(disk), [[0, 3], [3, 5], [5, 7], [7, 10]]);
  assert.deepEqual(contentOf(disk).styles.map(s => s.size), [12, 12, 30, 30]);
  await hl(w, { range: [0, 3] });                                       // the same look as its neighbour: joined
  assert.deepEqual(ranges(await w.save()), [[0, 5], [5, 7], [7, 10]]);
  await hl(w, { range: [0, 7], style: { color: '#ffffff' } });
  disk = await w.save();
  assert.deepEqual(ranges(disk), [[0, 5], [5, 10]]);
  assert.deepEqual(colours(disk), [WHITE, WHITE]);
});

test('identical neighbours that the call did not touch are not joined', async t => {
  const w = await world(t, [{ id: 'A', text: 'abcdefgh', styles: [st(0, 2), st(2, 4), st(4, 8)] }]);
  await hl(w, { range: [6, 8] });
  assert.deepEqual(ranges(await w.save()), [[0, 2], [2, 4], [4, 6], [6, 8]]);
});

test('a part that is the whole text is written like a whole-text style', async t => {
  const w = await world(t, [{ id: 'A', text: 'all of it', styles: [st(0, 3), st(3, 9, { size: 30 })] }]);
  const r = await hl(w, { range: [0, 9] });
  assert.equal(r.wholeText, true); assert.equal(r.warnings, undefined);
  const disk = await w.save();
  assert.equal(matOf(disk).text_color, '#ff0000'); assert.deepEqual(colours(disk), [RED, RED]);
});

test('a single range that counted an emoji twice (older versions of this tool) is read as the whole text', async t => {
  const w = await world(t, [{ id: 'A', text: 'a \u{1F525} b', styles: [st(0, 6)] }]);
  await hl(w, { match: 'b' });
  assert.deepEqual(ranges(await w.save()), [[0, 4], [4, 5]]);
});

test('a font file goes into the part only', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc082-fonts-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'Zorp.ttf'); fs.writeFileSync(file, Buffer.from([0, 1, 0, 0, 0, 0, 0, 0]));
  const w = await world(t, [{ id: 'A', text: 'one two' }]);
  await hl(w, { match: 'two', style: { font: file } });
  const disk = await w.save();
  assert.deepEqual(contentOf(disk).styles.map(s => s.font.path), ['/Library/Fonts/Old Font.ttf', file]);
  assert.equal(matOf(disk).font_path, '/Library/Fonts/Old Font.ttf'); assert.deepEqual(matOf(disk).fonts, [{ id: 'X' }]);
});

test('a shared text is copied for this clip, base_content follows, and undo takes it all back', async t => {
  const w = await world(t, [{ id: 'A', text: 'shared words' }, { id: 'B', text: '', share: 'A' }], { tweak: c => { c.materials.texts[0].base_content = c.materials.texts[0].content; return c; } });
  const before = w.content();
  const r = await hl(w, { match: 'words' });
  assert.equal(r.ownCopyMade, true);
  const disk = await w.save();
  assert.notEqual(findSegment(disk, 'SEG-A').material_id, 'MAT-A');
  assert.equal(matOf(disk).base_content, matOf(disk).content);
  assert.deepEqual(matOf(disk, 'SEG-B'), matOf(before, 'SEG-B'));
  await hl(w, { match: 'shared' });
  await w.call('undo', { draft });
  assert.deepEqual(contentOf(await w.save()), contentOf(disk));
});

test('dryRun and a style the part already has change nothing and open no edit', async t => {
  const w = await world(t, [{ id: 'A', text: 'one two' }]);
  const before = w.disk();
  const r = await hl(w, { match: 'two', dryRun: true });
  assert.equal(r.dryRun, true); assert.equal(r.changed, true); assert.deepEqual(r.parts, [{ text: 'two', range: [4, 7] }]);
  const same = await hl(w, { match: 'two', style: { color: '#FFFFFF' } });
  assert.equal(same.changed, false); assert.equal(same.styleRanges, 1); assert.equal(same.warnings, undefined);
  assert.equal((await w.call('read_segment', { draft, segmentId: 'SEG-A' })).unsavedEdits, undefined);
  assert.deepEqual(w.disk(), before);
});

test('dryRun with an unsaved session leaves the session as it was', async t => {
  const w = await world(t, [{ id: 'A', text: 'one two' }]);
  await hl(w, { match: 'one' });
  await hl(w, { match: 'two', dryRun: true });
  assert.deepEqual(ranges(await w.save()), [[0, 3], [3, 7]]);
});

test('read_segment shows each part with its words', async t => {
  const w = await world(t, [{ id: 'A', text: 'x \u{1F525} yz' }]);
  await hl(w, { match: 'yz' });
  const s = (await w.call('read_segment', { draft, segmentId: 'SEG-A' })).segment.text.styles;
  assert.deepEqual(s.map(x => [x.part, x.range, x.color]), [['x \u{1F525} ', [0, 4], '#ffffff'], ['yz', [4, 6], '#ff0000']]);
});

test('bad input is refused with a clear message and changes nothing', async t => {
  const family = '\u{1F468}‍\u{1F469}‍\u{1F467}';
  const w = await world(t, [{ id: 'A', text: `a ${family} é b` },
    { id: 'G', text: 'abcd', styles: [st(0, 2), st(3, 4)] }, { id: 'O', text: 'abcd', styles: [st(0, 3), st(2, 4)] },
    { id: 'U', text: '\u{1F525} hi', styles: [st(0, 2), st(2, 5)] }, { id: 'N', text: 'abcd', styles: [] },
    { id: 'P', text: 'abcd', styles: [st(0, 2), st(2, 4), st(3, 4)] }, { id: 'D', text: 'abcd', styles: [st(0, 4), st(0, 4)] },
    { id: 'S', text: 'abcd', styles: [st(0, 2), st(2, 3)] }, { id: 'I', text: 'e\u0301x', styles: [st(0, 1), st(1, 3)] },
    { id: 'E', text: 'abcd', styles: [st(0, 4, { effectStyle: { id: '1', path: 'x' } })] },
    { id: 'T', text: 'abcd', extra: { combo_info: { text_templates: [{}] } } }]);
  const before = w.disk();
  const no = (a, re, segmentId = 'SEG-A') => w.refuses('style_text_range', { draft, segmentId, style: { bold: true }, ...a }, re);
  await no({}, /give either match or range \(one of them, not both\)/);
  await no({ match: 'b', range: [0, 1] }, /give either match or range \(one of them, not both\)/);
  await no({ range: [0, 1], occurrence: 2 }, /occurrence goes with match, not with range/);
  await no({ range: [0, 3] }, /range \[0, 3\] would cut through one visible character \(such as an emoji or an accented letter\)/);
  await no({ range: [3, 7] }, /would cut through one visible character/);
  await no({ range: [8, 9] }, /would cut through one visible character/);
  await no({ range: [0, 99] }, /range \[0, 99\] does not fit: use 0 <= start < end <= 12 /);
  await no({ range: [2, 2] }, /does not fit/);
  await no({ range: [-1, 2] }, /does not fit/);
  await no({ match: 'zz' }, /"zz" is not in the text .*a match may not cut through a visible character/);
  await no({ match: '\u{1F468}' }, /is not in the text/);
  await no({ match: 'b', occurrence: 2 }, /there is 1 match of "b", so there is no occurrence 2/);
  await no({ match: '' }, /match cannot be empty/);
  await no({ match: 'b', style: { letterSpacing: 0.1 } }, /style\.letterSpacing belongs to the whole text, not to a part of it; set it with capcut_style_text \(part of a text takes font, size, bold, italic, color, outline\)/);
  await no({ match: 'b', style: { lineSpacing: 0.1 } }, /style\.lineSpacing belongs to the whole text/);
  await no({ match: 'b', style: { background: null } }, /style\.background belongs to the whole text/);
  await no({ match: 'b', style: { underline: true } }, /style\.underline is not supported yet/);
  await no({ match: 'b', style: {} }, /style is empty/);
  await no({ match: 'b', style: { font: 'No Such Font Zq' } }, /not found\. Searched/);
  await no({ match: 'a' }, /do not cover the text exactly once \(0 to 4\), so the text was left alone/, 'SEG-G');
  await no({ match: 'a' }, /do not cover the text exactly once \(0 to 4\), so/, 'SEG-O');
  await no({ match: 'hi' }, /do not cover the text exactly once \(0 to 4\); they look counted in UTF-16 units \(an emoji as 2\), which this tool does not write/, 'SEG-U');
  await no({ match: 'a' }, /has no style ranges to split/, 'SEG-N');
  for (const id of ['P', 'D', 'S']) await no({ match: 'a' }, /do not cover the text exactly once \(0 to 4\), so the text was left alone/, `SEG-${id}`);
  await no({ match: 'x' }, /a style range starts inside a visible character such as an emoji, so the text was left alone/, 'SEG-I');
  await no({ match: 'a', style: { color: '#ff0000' } }, /has a text effect, so its colour belongs to the effect/, 'SEG-E');
  await no({ match: 'a' }, /is a text template; its look belongs to the template/, 'SEG-T');
  await no({ match: 'a' }, /not a text clip|not found/, 'SEG-NOPE');
  assert.equal((await w.call('read_segment', { draft, segmentId: 'SEG-A' })).unsavedEdits, undefined);
  assert.deepEqual(w.disk(), before);
  const warnings = (await w.call('validate', { draft })).warnings.filter(x => x.startsWith('text material'));
  assert.deepEqual(warnings.map(x => x.split(':')[0]), ['G', 'O', 'U', 'P', 'D', 'S', 'I'].map(x => `text material MAT-${x}`));
});

test('the tool takes what its description says', async t => {
  const w = await world(t, [{ id: 'A', text: 'x' }]);
  const tool = (await w.client.listTools()).tools.find(x => x.name === 'capcut_style_text_range');
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['caseSensitive', 'compoundId', 'draft', 'dryRun', 'match', 'occurrence', 'range', 'segmentId', 'style', 'timeline']);
  assert.deepEqual(tool.inputSchema.required.slice().sort(), ['draft', 'segmentId', 'style']);
  assert.equal(tool.inputSchema.properties.range.minItems, 2); assert.equal(tool.inputSchema.properties.range.maxItems, 2);
});

test('it works on a timeline that is not the main one', async t => {
  const w = await setup(t, {});
  w.add('Sample', project([{ id: 'A', text: 'main one' }]), { style: 'mac' });
  writeTimeline(w.dir(), 'mac', OTHER_ID, { ...project([{ id: 'A', text: 'second one' }]), id: OTHER_ID });
  const main = w.content();
  const list = (await w.call('list_timelines', { draft })).timelines.find(x => !x.main);
  await w.call('style_text_range', { draft, timeline: list.id, segmentId: 'SEG-A', match: 'one', style: { bold: true } });
  await w.call('save', { draft, timeline: list.id });
  assert.deepEqual(w.content(), main);
  const s = (await w.call('read_segment', { draft, timeline: list.id, segmentId: 'SEG-A' })).segment.text.styles;
  assert.deepEqual(s.map(x => x.part), ['second ', 'one']);
});

test('edit_text and replace_text keep the parts, and never leave an edge inside a visible character', async t => {
  const w = await world(t, [{ id: 'A', text: 'the big deal' }, { id: 'B', text: 'abcd', styles: [st(0, 2), st(2, 4, { fill: fill(RED) })] }]);
  await hl(w, { match: 'big' });
  await w.call('replace_text', { draft, find: 'big', replace: 'huge \u{1F525}' });
  await w.call('edit_text', { draft, segmentId: 'SEG-B', text: 'ab́cd' });        // an accent typed right at the edge
  const disk = await w.save();
  assert.deepEqual(ranges(disk), [[0, 4], [4, 10], [10, 15]]);
  assert.deepEqual(colours(disk), [WHITE, RED, WHITE]);
  assert.deepEqual(ranges(disk, 'SEG-B'), [[0, 3], [3, 5]]);
  await w.call('edit_text', { draft, segmentId: 'SEG-B', text: '\u{1F468}‍\u{1F469}' });   // one character where there were two ranges
  assert.deepEqual(ranges(await w.save(), 'SEG-B'), [[0, 3]]);
});

test('whole-text styling reaches every part and keeps the split', async t => {
  const w = await world(t, [{ id: 'A', text: 'one two' }]);
  await hl(w, { match: 'two' });
  await w.call('style_text', { draft, segmentIds: ['SEG-A'], style: { size: 40 } });
  const disk = await w.save();
  assert.deepEqual(contentOf(disk).styles.map(s => s.size), [40, 40]); assert.deepEqual(colours(disk), [WHITE, RED]);
});

test('saving, copying and applying a look use what covers most of the text, not a highlighted first word', async t => {
  const styles = [st(0, 3, { fill: fill(RED), size: 30 }), st(3, 12)];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc082-styles-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const w = await world(t, [{ id: 'A', text: 'BIG and rest', styles }, { id: 'B', text: 'plain' }, { id: 'C', text: 'two parts', styles: [st(0, 3, { size: 50 }), st(3, 9)] }, { id: 'D', text: 'two parts', styles: [st(0, 3, { size: 50 }), st(3, 9)] }], { env: { CAPCUT_STYLE_DIR: dir } });
  const saved = await w.call('save_text_style', { name: 'most', draft, segmentId: 'SEG-A' });
  assert.equal(saved.summary.size, 12); assert.equal(saved.summary.color, '#ffffff');
  const used = await w.call('list_used_assets', { draft, type: 'text_style' });
  assert.ok(JSON.stringify(used).includes('"size":12')); assert.ok(!JSON.stringify(used).includes('"size":30'));
  const r = await w.call('style_text', { draft, segmentIds: ['SEG-C'], stylePreset: 'most', ignoreMissingFont: true });
  assert.equal(r.preset[0].partStylesRemoved, true);
  const asset = used.assets.find(x => x.from.segmentId === 'SEG-A').from.asset;
  const onto = toSegment => w.call('copy_asset', { fromDraft: draft, fromSegment: 'SEG-A', asset, toDraft: draft, toSegment });
  assert.equal((await onto('SEG-B')).note, 'the text keeps its words and its own text effect; only the look was copied');
  assert.equal((await onto('SEG-D')).note, 'the text keeps its words and its own text effect; only the look was copied; its differently styled parts were replaced by one style');
  const disk = await w.save();
  assert.deepEqual(contentOf(disk, 'SEG-B').styles.map(s => [s.size, s.range]), [[12, [0, 5]]]);
  assert.deepEqual(contentOf(disk, 'SEG-C').styles.map(s => s.range), [[0, 9]]);
});

test('the look that covers most of the text counts all its ranges, with a highlight in the middle', async t => {
  const styles = [st(0, 5), st(5, 11, { fill: fill(RED), size: 30 }), st(11, 16)];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc082-styles-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const w = await world(t, [{ id: 'A', text: 'abcdefghijklmnop', styles }], { env: { CAPCUT_STYLE_DIR: dir } });
  const saved = await w.call('save_text_style', { name: 'middle', draft, segmentId: 'SEG-A' });
  assert.equal(saved.summary.size, 12); assert.equal(saved.summary.color, '#ffffff');
});

test('add_text from a template whose first word is highlighted uses the look of the rest', async t => {
  const w = await setup(t, { templateDraft: 'Sample' });
  w.add('Sample', project([{ id: 'A', text: 'BIG and rest', styles: [st(0, 3, { fill: fill(RED), size: 30 }), st(3, 12)] }]));
  await w.call('add_text', { draft, text: 'new words', atSec: 5 });
  const disk = await w.save();
  const added = disk.materials.texts.map(m => JSON.parse(m.content)).find(c => c.text === 'new words');
  assert.deepEqual(added.styles, [st(0, 9)]);
});

test('a saved style with a missing font keeps the font that covers most of the target', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc082-styles-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const font = name => ({ path: `/Library/Fonts/${name}.ttf`, id: '' });
  const w = await world(t, [{ id: 'A', text: 'source' }, { id: 'B', text: 'BIG and rest', styles: [st(0, 3, { font: font('Highlight') }), st(3, 12, { font: font('Base') })] }], { env: { CAPCUT_STYLE_DIR: dir } });
  await w.call('save_text_style', { name: 'gone', draft, segmentId: 'SEG-A' });
  await w.call('style_text', { draft, segmentIds: ['SEG-B'], stylePreset: 'gone', ignoreMissingFont: true });
  assert.deepEqual(contentOf(await w.save(), 'SEG-B').styles.map(s => s.font), [font('Base')]);
});
