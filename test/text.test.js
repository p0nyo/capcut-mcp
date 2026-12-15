// capcut_edit_text and capcut_replace_text: new words, same style, on made-up text clips.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { setup, media, findSegment, findMaterial, segmentsOf } from './helpers/harness.js';
import { sampleContent } from './helpers/fixtures.js';

const draft = 'Sample';
const FAMILY = '👨‍👩‍👧';                                  // 5 code points, 8 UTF-16 units, one visible character
const fill = c => ({ content: { solid: { color: c } } });
const st = (a, b, extra = {}) => ({ range: [a, b], size: 12, fill: fill([1, 1, 1]), ...extra });
const mat = (id, text, styles, extra = {}) => ({ id, type: 'text', content: JSON.stringify({ text, styles: styles ?? [st(0, Array.from(text).length)] }), ...extra });

// the sample project with its text clip replaced by these: { id, text, styles?, extra?, share? } (share: use that material)
function project(specs) {
  const c = sampleContent(media), track = c.tracks[2], base = track.segments[0];
  c.materials.texts = []; track.segments = [];
  specs.forEach((s, i) => {
    if (!s.share) c.materials.texts.push(mat(`MAT-${s.id}`, s.text, s.styles, s.extra));
    const seg = JSON.parse(JSON.stringify(base));
    Object.assign(seg, { id: `SEG-${s.id}`, material_id: s.share ? `MAT-${s.share}` : `MAT-${s.id}`, extra_material_refs: [], render_index: 10 + i, target_timerange: { start: i * 1e6, duration: 1e6 }, source_timerange: null });
    track.segments.push(seg);
  });
  return c;
}
const contentOf = (disk, segId) => JSON.parse(findMaterial(disk, findSegment(disk, segId).material_id).content);
// the unsaved session's view of a text clip (read_segment), same shape as the stored content
const live = async (w, id) => { const t = (await w.call('read_segment', { draft, segmentId: id })).segment.text; return { text: t.text, styles: t.styles }; };
const saveTexts = async w => { await w.call('save', { draft }); return w.content(); };

async function world(t, style, specs, o = {}) { const w = await setup(t, { style }); w.add('Sample', project(specs), o); return w; }

for (const style of ['mac', 'windows']) describe(`${style} project`, () => {
  test('edit_text rewords a clip and keeps style, timing and everything else', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'Hello', styles: [st(0, 5, { bold: true, size: 33 })] }]);
    const before = w.content();
    const r = await w.call('edit_text', { draft, segmentId: 'SEG-A', text: 'Howdy partner' });
    assert.equal(r.changed, true); assert.equal(r.length, 13);
    const after = await saveTexts(w);
    assert.deepEqual(contentOf(after, 'SEG-A'), { text: 'Howdy partner', styles: [st(0, 13, { bold: true, size: 33 })] });
    assert.deepEqual(findSegment(after, 'SEG-A'), findSegment(before, 'SEG-A'));      // timing, clip, extras untouched
    assert.deepEqual({ ...after, tracks: 0, materials: 0 }, { ...before, tracks: 0, materials: 0, duration: after.duration });
    for (const k of Object.keys(before.materials)) if (k !== 'texts') assert.deepEqual(after.materials[k], before.materials[k]);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('read_segment shows the new text, also before saving', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'one' }]);
    await w.call('edit_text', { draft, segmentId: 'SEG-A', text: 'two\nlines' });
    const r = await w.call('read_segment', { draft, segmentId: 'SEG-A' });
    assert.equal(r.unsavedEdits, true); assert.equal(r.segment.text.text, 'two\nlines'); assert.deepEqual(r.segment.text.styles[0].range, [0, 9]);
  });

  test('mixed styles: boundaries before, at and after the edit', async t => {
    // "aa bb cc dd": A [0,3) "aa ", B [3,6) "bb ", C [6,11) "cc dd"
    const styles = [st(0, 3, { size: 1 }), st(3, 6, { size: 2 }), st(6, 11, { size: 3 })];
    const run = async (text, replaceArgs) => {
      const w = await world(t, style, [{ id: 'A', text: 'aa bb cc dd', styles }]);
      await w.call('replace_text', { draft, ...replaceArgs });
      const c = contentOf(await saveTexts(w), 'SEG-A');
      assert.equal(c.text, text);
      assert.equal(c.styles[0].range[0], 0); assert.equal(c.styles.at(-1).range[1], Array.from(text).length);
      c.styles.forEach((s, i) => { assert.ok(s.range[1] > s.range[0]); if (i) assert.equal(s.range[0], c.styles[i - 1].range[1]); });
      return c.styles.map(s => [s.size, ...s.range]);
    };
    assert.deepEqual(await run('aaaa bb cc dd', { find: 'aa ', replace: 'aaaa ' }), [[1, 0, 5], [2, 5, 8], [3, 8, 13]]);       // inside the first style: later ones shift
    assert.deepEqual(await run('aa BBBB cc dd', { find: 'bb', replace: 'BBBB' }), [[1, 0, 3], [2, 3, 8], [3, 8, 13]]);        // the middle style grows with its text
    assert.deepEqual(await run('aa bb cc d', { find: 'dd', replace: 'd' }), [[1, 0, 3], [2, 3, 6], [3, 6, 10]]);              // after: only the last changes
    assert.deepEqual(await run('aa bb dd', { find: 'cc ', replace: '' }), [[1, 0, 3], [2, 3, 6], [3, 6, 8]]);                 // text removed at a boundary
    assert.deepEqual(await run('aa cc dd', { find: 'bb ', replace: '' }), [[1, 0, 3], [3, 3, 8]]);                            // a style with no text left is dropped
    assert.deepEqual(await run('aa bb! cc dd', { find: 'bb', replace: 'bb!' }), [[1, 0, 3], [2, 3, 7], [3, 7, 12]]);          // insertion at a boundary joins the style before
  });

  test('edit_text across styles: the style at the start of the change keeps the start, ranges stay valid', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'abcdef', styles: [st(0, 2, { size: 1 }), st(2, 4, { size: 2 }), st(4, 6, { size: 3 })] }]);
    await w.call('edit_text', { draft, segmentId: 'SEG-A', text: 'abXY' });        // "cdef" becomes "XY"
    assert.deepEqual(contentOf(await saveTexts(w), 'SEG-A').styles.map(s => [s.size, ...s.range]), [[1, 0, 2], [2, 2, 3], [3, 3, 4]]);
    await w.call('edit_text', { draft, segmentId: 'SEG-A', text: 'Q' });
    const c = await live(w, 'SEG-A');
    assert.equal(c.text, 'Q'); assert.deepEqual(c.styles.map(s => s.range), [[0, 1]]);
  });

  test('ranges count code points: emoji and ZWJ sequences', async t => {
    const text = `a😀b${FAMILY}c`;                                              // code points: a 😀 b (5 for the family) c = 9
    const w = await world(t, style, [{ id: 'A', text, styles: [st(0, 2, { size: 1 }), st(2, 8, { size: 2 }), st(8, 9, { size: 3 })] }]);
    await w.call('replace_text', { draft, find: 'b', replace: 'bbb' });
    let c = contentOf(await saveTexts(w), 'SEG-A');
    assert.equal(c.text, `a😀bbb${FAMILY}c`);
    assert.deepEqual(c.styles.map(s => s.range), [[0, 2], [2, 10], [10, 11]]);
    assert.equal(Array.from(c.text).length, 11);                                  // not text.length (UTF-16)
    // replacing the emoji by a longer emoji string moves what follows by code points
    const w2 = await world(t, style, [{ id: 'A', text, styles: [st(0, 2, { size: 1 }), st(2, 8, { size: 2 }), st(8, 9, { size: 3 })] }]);
    await w2.call('replace_text', { draft, find: '😀', replace: '🎉🎉' });
    c = contentOf(await saveTexts(w2), 'SEG-A');
    assert.equal(c.text, `a🎉🎉b${FAMILY}c`); assert.deepEqual(c.styles.map(s => s.range), [[0, 3], [3, 9], [9, 10]]);
    assert.equal(c.styles.at(-1).range[1], Array.from(c.text).length);
  });

  test('edit_text with emoji changes: ranges follow, surrogate pairs are never split', async t => {
    const w = await world(t, style, [{ id: 'A', text: `go ${FAMILY}!`, styles: [st(0, 3, { size: 1 }), st(3, 9, { size: 2 })] }]);
    await w.call('edit_text', { draft, segmentId: 'SEG-A', text: `go 😀${FAMILY}!` });
    const c = await live(w, 'SEG-A');
    assert.deepEqual(c.styles.map(s => s.range), [[0, 4], [4, 10]]);               // the emoji joins the style before it
    await w.refuses('edit_text', { draft, segmentId: 'SEG-A', text: 'bad \uD83D' }, /half of an emoji/);
    await w.refuses('replace_text', { draft, find: '\uDE00', replace: 'x' }, /half of an emoji/);
    await w.refuses('replace_text', { draft, find: 'go', replace: 'x\uD83D' }, /half of an emoji/);
  });

  test('replace_text skips a match that would cut through one visible character, and says so', async t => {
    const w = await world(t, style, [{ id: 'A', text: `${FAMILY} 👨 ok` }]);
    const r = await w.call('replace_text', { draft, find: '👨', replace: 'X' });
    assert.equal(r.replacements, 1); assert.equal(r.skippedPartialCharacter, 1);
    assert.equal((await live(w, 'SEG-A')).text, `${FAMILY} X ok`);
    const none = await w.call('replace_text', { draft, find: '👩', replace: 'X' });
    assert.equal(none.changed, false); assert.equal(none.skippedPartialCharacter, 1); assert.match(none.message, /no match/);
  });

  test('line breaks are kept and counted as one character', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'one\ntwo\nthree', styles: [st(0, 4, { size: 1 }), st(4, 13, { size: 2 })] }]);
    await w.call('replace_text', { draft, find: 'two', replace: 'TWO\n2' });
    let c = contentOf(await saveTexts(w), 'SEG-A');
    assert.equal(c.text, 'one\nTWO\n2\nthree'); assert.deepEqual(c.styles.map(s => s.range), [[0, 4], [4, 15]]);
    await w.call('edit_text', { draft, segmentId: 'SEG-A', text: 'one\n\ntwo' });
    c = await live(w, 'SEG-A'); assert.equal(c.text, 'one\n\ntwo'); assert.equal(c.styles.at(-1).range[1], 8);
    const r = await w.call('replace_text', { draft, find: '\n', replace: ' ' });
    assert.equal(r.replacements, 2);
  });

  test('replace_text works on every text clip, can be limited to one, and reports counts', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'cat and cat' }, { id: 'B', text: 'no match' }, { id: 'C', text: 'CAT' }]);
    const r = await w.call('replace_text', { draft, find: 'cat', replace: 'dog', segmentId: 'SEG-A' });
    assert.equal(r.replacements, 2); assert.deepEqual(r.segments.map(s => s.segmentId), ['SEG-A']);
    await w.call('undo', { draft });
    const all = await w.call('replace_text', { draft, find: 'cat', replace: 'dog', caseSensitive: false });
    assert.equal(all.replacements, 3); assert.equal(all.segmentsChanged, 2);
    const c = await saveTexts(w);
    assert.deepEqual(['A', 'B', 'C'].map(x => contentOf(c, `SEG-${x}`).text), ['dog and dog', 'no match', 'dog']);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('dryRun lists matches and changes nothing, not even a session', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'cat cat' }]);
    const disk = w.disk();
    const r = await w.call('replace_text', { draft, find: 'cat', replace: 'dog', dryRun: true });
    assert.equal(r.dryRun, true); assert.equal(r.replacements, 2); assert.equal(r.changed, false);
    assert.deepEqual(r.segments, [{ segmentId: 'SEG-A', track: 2, matches: 2, before: 'cat cat', after: 'dog dog' }]);
    assert.equal((await w.call('undo', { draft })).undone, false);
    assert.deepEqual(w.disk(), disk);
    assert.equal((await w.call('read_segment', { draft, segmentId: 'SEG-A' })).segment.text.text, 'cat cat');
  });

  test('a text material shared with another clip is copied; only the target changes', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'same words' }, { id: 'B', share: 'A' }, { id: 'C', share: 'A' }]);
    await w.call('edit_text', { draft, segmentId: 'SEG-B', text: 'other words' });
    const c = await saveTexts(w);
    assert.equal(contentOf(c, 'SEG-A').text, 'same words'); assert.equal(contentOf(c, 'SEG-C').text, 'same words'); assert.equal(contentOf(c, 'SEG-B').text, 'other words');
    assert.notEqual(findSegment(c, 'SEG-B').material_id, 'MAT-A');
    assert.equal(findSegment(c, 'SEG-A').material_id, 'MAT-A'); assert.equal(findSegment(c, 'SEG-C').material_id, 'MAT-A');
    const ids = c.materials.texts.map(m => m.id); assert.equal(new Set(ids).size, ids.length);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('replace_text over clips that all share one material keeps them consistent without leftovers', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'x cat' }, { id: 'B', share: 'A' }]);
    const r = await w.call('replace_text', { draft, find: 'cat', replace: 'dog' });
    assert.equal(r.replacements, 2);
    const c = await saveTexts(w);
    assert.equal(contentOf(c, 'SEG-A').text, 'x dog'); assert.equal(contentOf(c, 'SEG-B').text, 'x dog');
    const used = new Set(segmentsOf(c).map(s => s.material_id));
    for (const m of c.materials.texts) assert.ok(used.has(m.id), `unused text material ${m.id}`);
  });

  test('other places that hold the words stay in step; word timings of the old words are cleared', async t => {
    const words = { start_time: [0, 500], end_time: [500, 900], text: ['old', 'text'] };
    const w = await world(t, style, [{ id: 'A', text: 'old text', extra: { recognize_text: 'old text', translate_original_text: 'other', words, current_words: JSON.parse(JSON.stringify(words)) } }]);
    const r = await w.call('edit_text', { draft, segmentId: 'SEG-A', text: 'new text' });
    assert.deepEqual(r.mirroredFields, ['recognize_text']); assert.equal(r.wordTimingsCleared, true);
    const m = findMaterial(await saveTexts(w), 'MAT-A');
    assert.equal(m.recognize_text, 'new text'); assert.equal(m.translate_original_text, 'other');
    assert.deepEqual(m.words, { start_time: [], end_time: [], text: [] }); assert.deepEqual(m.current_words, m.words);
  });

  test('empty word lists and empty mirror fields are left exactly as they are', async t => {
    const extra = { recognize_text: '', words: { start_time: [], end_time: [], text: [] }, base_content: '' };
    const w = await world(t, style, [{ id: 'A', text: 'abc', extra }]);
    const r = await w.call('edit_text', { draft, segmentId: 'SEG-A', text: 'abcd' });
    assert.equal(r.wordTimingsCleared, undefined); assert.equal(r.mirroredFields, undefined);
    const m = findMaterial(await saveTexts(w), 'MAT-A'); assert.equal(m.recognize_text, ''); assert.equal(m.base_content, '');
  });

  test('the same text again is not an edit: nothing changes and there is no undo step', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'same' }]);
    const r = await w.call('edit_text', { draft, segmentId: 'SEG-A', text: 'same' });
    assert.equal(r.changed, false);
    assert.equal((await w.call('undo', { draft })).undone, false);
  });

  test('undo puts the old text and styles back, one step per call', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'one two', styles: [st(0, 3, { size: 1 }), st(3, 7, { size: 2 })] }, { id: 'B', text: 'one' }]);
    const disk = w.disk();
    await w.call('edit_text', { draft, segmentId: 'SEG-A', text: 'uno dos tres' });
    await w.call('replace_text', { draft, find: 'one', replace: 'ONE' });
    assert.equal((await w.call('undo', { draft })).undid, 'replace_text');
        assert.equal((await w.call('read_segment', { draft, segmentId: 'SEG-B' })).segment.text.text, 'one');
    assert.equal((await w.call('undo', { draft })).undid, 'edit_text');
    const r = await w.call('read_segment', { draft, segmentId: 'SEG-A' });
    assert.equal(r.unsavedEdits, undefined); assert.equal(r.segment.text.text, 'one two'); assert.deepEqual(r.segment.text.styles.map(s => s.range), [[0, 3], [3, 7]]);
    assert.deepEqual(w.disk(), disk);
  });

  test('saving writes the new text to every synced copy', async t => {
    const w = await setup(t, { style, copies: true }); w.add('Sample', project([{ id: 'A', text: 'before' }]), { copies: true });
    await w.call('edit_text', { draft, segmentId: 'SEG-A', text: 'after' });
    const saved = await w.save();
    assert.equal(contentOf(saved, 'SEG-A').text, 'after');
  });

  test('bad input is refused with a clear message and changes nothing', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'abc' }]);
    const disk = w.disk();
    await w.refuses('edit_text', { draft, segmentId: 'SEG-A', text: '' }, /cannot be empty/);
    await w.refuses('edit_text', { draft, segmentId: 'SEG-A', text: 5 }, /text|string/i);
    await w.refuses('edit_text', { draft, segmentId: 'SEG-A', text: 'x'.repeat(20001) }, /too long/);
    await w.refuses('edit_text', { draft, segmentId: 'SEG-A', text: 'a\0b' }, /NUL/);
    await w.refuses('edit_text', { draft, segmentId: 'SEG-NOPE', text: 'x' }, /segment not found/);
    await w.refuses('edit_text', { draft, segmentId: '__proto__', text: 'x' }, /segment not found/);
    await w.refuses('edit_text', { draft, segmentId: 'SEG-VIDEO', text: 'x' }, /not a text clip/);
    await w.refuses('replace_text', { draft, find: '', replace: 'x' }, /cannot be empty/);
    await w.refuses('replace_text', { draft, find: 3, replace: 'x' }, /find|string/i);
    await w.refuses('replace_text', { draft, find: 'a', replace: null }, /replace|string/i);
    await w.refuses('replace_text', { draft, find: 'abc', replace: '' }, /no text at all/);
    await w.refuses('replace_text', { draft, find: 'a', replace: 'b', segmentId: 'SEG-NOPE' }, /segment not found/);
    await w.refuses('replace_text', { draft, find: 'a', replace: 'b', segmentId: 'SEG-VIDEO' }, /not a text clip/);
    await w.refuses('replace_text', { draft, find: 'a', replace: 'b', limit: 0 }, /limit|too_small|least/i);
    await w.refuses('replace_text', { draft, find: 'a'.repeat(20001), replace: 'x' }, /too long/);
    assert.equal((await w.call('undo', { draft })).undone, false);
    assert.deepEqual(w.disk(), disk);
  });

  test('no match says so and changes nothing; the match limit refuses before changing anything', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'a a a' }, { id: 'B', text: 'a' }]);
    const r = await w.call('replace_text', { draft, find: 'zzz', replace: 'x' });
    assert.equal(r.replacements, 0); assert.equal(r.changed, false); assert.match(r.message, /no match/);
    await w.refuses('replace_text', { draft, find: 'a', replace: 'b', limit: 3 }, /more than 3 matches/);
    assert.equal((await w.call('undo', { draft })).undone, false);
  });

  test('find is literal, not a pattern, and $ in the replacement is literal', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'a.c abc (x) $1' }]);
    await w.call('replace_text', { draft, find: 'a.c', replace: '$&$1' });
    assert.equal((await live(w, 'SEG-A')).text, '$&$1 abc (x) $1');
    await w.call('replace_text', { draft, find: '(x)', replace: '[y]' });
    assert.equal((await live(w, 'SEG-A')).text, '$&$1 abc [y] $1');
  });

  test('a clip whose text content cannot be read is refused by edit_text and skipped by replace_text', async t => {
    const c = project([{ id: 'A', text: 'abc' }, { id: 'B', text: 'abc' }]);
    c.materials.texts[1].content = 'not json';
    const w = await setup(t, { style }); w.add('Sample', c);
    await w.refuses('edit_text', { draft, segmentId: 'SEG-B', text: 'x' }, /not JSON/);
    const r = await w.call('replace_text', { draft, find: 'abc', replace: 'x' });
    assert.equal(r.replacements, 1); assert.equal(r.skippedUnreadableText, 1);
    await w.refuses('replace_text', { draft, find: 'abc', replace: 'x', segmentId: 'SEG-B' }, /not JSON/);
  });

  test('several length-changing matches in one clip all land in the right place', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'cat cat cat', styles: [st(0, 4, { size: 1 }), st(4, 11, { size: 2 })] }]);
    const r = await w.call('replace_text', { draft, find: 'cat', replace: 'doggy' });
    assert.equal(r.replacements, 3);
    const c = contentOf(await saveTexts(w), 'SEG-A');
    assert.equal(c.text, 'doggy doggy doggy'); assert.deepEqual(c.styles.map(s => [s.size, ...s.range]), [[1, 0, 6], [2, 6, 17]]);
  });

  test('replacing text with itself is no change: no step, word timings kept', async t => {
    const words = { start_time: [0], end_time: [9], text: ['cat'] };
    const w = await world(t, style, [{ id: 'A', text: 'cat Cat', extra: { words } }]);
    const r = await w.call('replace_text', { draft, find: 'cat', replace: 'cat' });
    assert.equal(r.replacements, 0); assert.equal(r.changed, false); assert.equal(r.wordTimingsCleared, undefined);
    assert.equal((await w.call('undo', { draft })).undone, false);
    assert.deepEqual(findMaterial(w.content(), 'MAT-A').words, words);
    const ci = await w.call('replace_text', { draft, find: 'CAT', replace: 'cat', caseSensitive: false });   // different case: not the same text
    assert.equal(ci.replacements, 1);
  });

  test('base_content follows content only when it held the same string', async t => {
    for (const same of [true, false]) {
      const c = project([{ id: 'A', text: 'abc' }]), m = c.materials.texts[0];
      m.base_content = same ? m.content : 'something else';
      const w = await setup(t, { style }); w.add('Sample', c);
      await w.call('edit_text', { draft, segmentId: 'SEG-A', text: 'abcd' });
      const out = findMaterial(await saveTexts(w), 'MAT-A');
      if (same) assert.equal(out.base_content, out.content); else assert.equal(out.base_content, 'something else');
    }
  });

  test('ranges that did not cover the text are made to: start at 0, end at the length, no gaps', async t => {
    const w = await world(t, style, [{ id: 'A', text: 'abcde', styles: [st(1, 2, { size: 1 }), st(3, 4, { size: 2 })] }]);
    await w.call('edit_text', { draft, segmentId: 'SEG-A', text: 'abcdeXY' });
    assert.deepEqual((await live(w, 'SEG-A')).styles.map(s => [s.size, ...s.range]), [[1, 0, 3], [2, 3, 7]]);
    const w2 = await world(t, style, [{ id: 'A', text: 'abcde', styles: [st(0, 3, { size: 1 })] }]);
    await w2.call('edit_text', { draft, segmentId: 'SEG-A', text: 'abcdeX' });
    assert.deepEqual((await live(w2, 'SEG-A')).styles.map(s => s.range), [[0, 6]]);
  });

  test('only the timeline you name is edited, and each has its own undo', { skip: style !== 'mac' && 'only the Mac layout has several timelines' }, async t => {
    const w = await setup(t, { style });                         // two timelines, each with a text clip "Hello"
    const read = async tl => (await w.call('read_segment', { draft, segmentId: 'SEG-TEXT', ...(tl && { timeline: tl }) })).segment.text.text;
    const r = await w.call('replace_text', { draft, timeline: 'Timeline 02', find: 'Hello', replace: 'Bye' });
    assert.equal(r.replacements, 1);
    assert.equal(await read('Timeline 02'), 'Bye'); assert.equal(await read(), 'Hello');
    await w.call('edit_text', { draft, segmentId: 'SEG-TEXT', text: 'Main' });
    assert.equal(await read(), 'Main'); assert.equal(await read('Timeline 02'), 'Bye');
    await w.call('undo', { draft, timeline: 'Timeline 02' });
    assert.equal(await read('Timeline 02'), 'Hello'); assert.equal(await read(), 'Main');
    await w.refuses('replace_text', { draft, timeline: 'Timeline 99', find: 'a', replace: 'b' }, /no timeline/);
  });
});
