// The clip extras helper in src/core.js: attach, read, replace (copy-on-write) and remove, on made-up content.
import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeMedia, sampleContent, writeProject, timelineCopies, MAIN_ID, OTHER_ID } from './helpers/fixtures.js';

// Same setup as the harness, in this process: a temporary drafts folder, and CapCut's running state faked.
// Media is made first because the fake answers only for the running-app check.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-mcp-extras-')));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const media = makeMedia(path.join(root, 'media'));
const drafts = path.join(root, 'drafts');
fs.mkdirSync(drafts);
fs.writeFileSync(path.join(root, 'state'), 'closed');
Object.assign(process.env, { CAPCUT_DRAFTS_DIR: drafts, TEST_PLATFORM: 'darwin', TEST_CAPCUT_STATE: path.join(root, 'state'), HOME: root });
await import('./helpers/fake-system.js');
const core = await import('../src/core.js');
const { copyExtras, deleteMaterialIfUnreferenced, clipExtras, attachExtra, replaceExtra, removeExtra, findReferences, unreferencedMaterials, danglingExtraRefs, CapCutDraft } = core;

const fresh = () => sampleContent(media);
const blank = () => ({ id: 'OTHER', materials: {}, tracks: [] });
const seg = (c, id) => c.tracks.flatMap(t => t.segments).find(s => s.id === id);
const mat = (c, key, id) => c.materials[key].find(m => m.id === id);
const clone = o => JSON.parse(JSON.stringify(o));
// two clips that list the same speed material (as after a copy), plus a cross-reference from another material
function shared() {
  const c = fresh();
  seg(c, 'SEG-IMAGE').extra_material_refs = ['SPEED-VIDEO', 'CANVAS-IMAGE'];
  c.materials.speeds = c.materials.speeds.filter(m => m.id !== 'SPEED-IMAGE');
  return c;
}

describe('read', () => {
  test('lists key and material for each extra, in order', () => {
    const c = fresh();
    const e = clipExtras(c, 'SEG-VIDEO');
    assert.deepEqual(e.map(x => [x.id, x.key]), [['SPEED-VIDEO', 'speeds'], ['CANVAS-VIDEO', 'canvases']]);
    assert.equal(e[0].material, mat(c, 'speeds', 'SPEED-VIDEO'));
    assert.deepEqual(clipExtras(c, 'SEG-VIDEO', 'canvases').map(x => x.id), ['CANVAS-VIDEO']);
  });
  test('a missing list, a missing material and a repeated id are all fine', () => {
    const c = fresh();
    delete seg(c, 'SEG-TEXT').extra_material_refs;
    assert.deepEqual(clipExtras(c, 'SEG-TEXT'), []);
    seg(c, 'SEG-VIDEO').extra_material_refs = ['GONE', 'SPEED-VIDEO', 'SPEED-VIDEO'];
    assert.deepEqual(clipExtras(c, 'SEG-VIDEO').map(x => x.id), ['SPEED-VIDEO']);
    assert.deepEqual(danglingExtraRefs(c, 'SEG-VIDEO'), ['GONE']);
    seg(c, 'SEG-AUDIO').extra_material_refs = null;
    assert.deepEqual(clipExtras(c, 'SEG-AUDIO'), []);
  });
  test('an unknown clip or a list that is not a list is refused', () => {
    const c = fresh();
    assert.throws(() => clipExtras(c, 'NOPE'), /segment not found/);
    seg(c, 'SEG-VIDEO').extra_material_refs = 'SPEED-VIDEO';
    assert.throws(() => clipExtras(c, 'SEG-VIDEO'), /not a list/);
  });
});

describe('find references', () => {
  test('finds clips, effect-track clips and cross-references, and not the material itself', () => {
    const c = shared();
    c.materials.speeds.push({ id: 'SPEED-X', type: 'speed', constant_material_id: 'SPEED-VIDEO' });
    c.materials.drafts = [{ id: 'COMBO', draft: { materials: ['SPEED-VIDEO'] } }];
    c.tracks.push({ id: 'T-FX', type: 'effect', segments: [{ id: 'SEG-FX', material_id: 'SPEED-VIDEO', extra_material_refs: [], raw_segment_id: 'SEG-VIDEO' }] });
    const r = findReferences(c, 'SPEED-VIDEO');
    assert.deepEqual(r.map(x => [x.kind, x.segmentId]).sort(), [['clip-extra', 'SEG-IMAGE'], ['clip-extra', 'SEG-VIDEO'], ['clip-main', 'SEG-FX'], ['other', null], ['other', null]].sort());
    assert.ok(r.some(x => x.path === 'materials.speeds[2].constant_material_id'));
    assert.ok(r.some(x => x.path === 'materials.drafts[0].draft.materials[0]'));
    assert.deepEqual(findReferences(c, 'NOPE'), []);
  });
  test('unreferencedMaterials lists only materials nothing names', () => {
    const c = fresh();
    assert.deepEqual(unreferencedMaterials(c), []);
    c.materials.beats.push({ id: 'LOOSE', type: 'beats' });
    assert.deepEqual(unreferencedMaterials(c), [{ key: 'beats', id: 'LOOSE' }]);
  });
});

describe('attach', () => {
  test('stores a copy under a fresh id and lists it on the clip only', () => {
    const c = fresh(), input = { type: 'mask', name: 'm', inner: { a: 1 } }, before = clone(c);
    const r = attachExtra(c, 'SEG-VIDEO', 'common_mask', input);
    assert.deepEqual(input, { type: 'mask', name: 'm', inner: { a: 1 } }, 'the caller\'s object is left alone');
    assert.notEqual(r.material, input);
    assert.equal(r.material.id, r.id);
    assert.deepEqual(c.materials.common_mask, [r.material]);
    assert.deepEqual(seg(c, 'SEG-VIDEO').extra_material_refs, ['SPEED-VIDEO', 'CANVAS-VIDEO', r.id]);
    seg(c, 'SEG-VIDEO').extra_material_refs.pop(); delete c.materials.common_mask;
    assert.deepEqual(c, before, 'nothing else changed');
  });
  test('an id in the material is replaced, and a clip without a list gets one', () => {
    const c = fresh();
    delete seg(c, 'SEG-TEXT').extra_material_refs;
    const r = attachExtra(c, 'SEG-TEXT', 'hsl', { id: 'MINE', v: 1 });
    assert.notEqual(r.id, 'MINE');
    assert.deepEqual(seg(c, 'SEG-TEXT').extra_material_refs, [r.id]);
  });
  test('never reuses an id that is already in the content, even a dangling one', () => {
    const c = fresh();
    seg(c, 'SEG-TEXT').extra_material_refs.push('GONE');
    const real = crypto.randomUUID;
    const queue = ['speed-video', 'gone', 'seg-text', 'brand-new'];   // uid() upper-cases
    mock.method(crypto, 'randomUUID', () => queue.shift());
    try { assert.equal(attachExtra(c, 'SEG-VIDEO', 'hsl', { x: 1 }).id, 'BRAND-NEW'); } finally { crypto.randomUUID = real; mock.restoreAll(); }
    assert.equal(queue.length, 0);
  });
  test('bad input is refused and changes nothing', () => {
    const c = fresh(), before = clone(c);
    assert.throws(() => attachExtra(c, 'NOPE', 'hsl', {}), /segment not found/);
    assert.throws(() => attachExtra(c, 'SEG-VIDEO', '', {}), /invalid materials key/);
    assert.throws(() => attachExtra(c, 'SEG-VIDEO', '__proto__', {}), /invalid materials key/);
    assert.throws(() => attachExtra(c, 'SEG-VIDEO', 'a.b', {}), /invalid materials key/);
    assert.throws(() => attachExtra(c, 'SEG-VIDEO', 'hsl', 'text'), /must be an object/);
    assert.throws(() => attachExtra(c, 'SEG-VIDEO', 'hsl', [1]), /must be an object/);
    c.materials.hsl = {}; before.materials.hsl = {};
    assert.throws(() => attachExtra(c, 'SEG-VIDEO', 'hsl', {}), /not a list/);
    seg(c, 'SEG-VIDEO').extra_material_refs = 'x'; seg(before, 'SEG-VIDEO').extra_material_refs = 'x';
    assert.throws(() => attachExtra(c, 'SEG-VIDEO', 'beats', {}), /not a list/);
    assert.deepEqual(c, before);
  });
});

describe('replace', () => {
  test('an extra only this clip uses is changed in place, keeping its id and position', () => {
    const c = fresh();
    const r = replaceExtra(c, 'SEG-VIDEO', 'SPEED-VIDEO', m => { m.speed = 2; });
    assert.deepEqual([r.copied, r.id], [false, 'SPEED-VIDEO']);
    assert.deepEqual(c.materials.speeds[0], { id: 'SPEED-VIDEO', type: 'speed', speed: 2 });
    assert.equal(c.materials.speeds.length, 3);
    assert.deepEqual(seg(c, 'SEG-VIDEO').extra_material_refs, ['SPEED-VIDEO', 'CANVAS-VIDEO']);
  });
  test('an object replaces the content, and a returned object wins over edits', () => {
    const c = fresh();
    replaceExtra(c, 'SEG-VIDEO', 'SPEED-VIDEO', { id: 'WRONG', type: 'speed', speed: 3, extra: true });
    assert.deepEqual(c.materials.speeds[0], { id: 'SPEED-VIDEO', type: 'speed', speed: 3, extra: true });
    replaceExtra(c, 'SEG-VIDEO', 'SPEED-VIDEO', m => ({ type: 'speed', speed: 4 }));
    assert.deepEqual(c.materials.speeds[0], { id: 'SPEED-VIDEO', type: 'speed', speed: 4 });
  });
  test('a shared extra is copied: the other clip and the original material stay as they were', () => {
    const c = shared(), before = clone(c);
    const r = replaceExtra(c, 'SEG-VIDEO', 'SPEED-VIDEO', m => { m.speed = 2; });
    assert.equal(r.copied, true);
    assert.notEqual(r.id, 'SPEED-VIDEO');
    assert.equal(r.previousId, 'SPEED-VIDEO');
    assert.deepEqual(seg(c, 'SEG-IMAGE'), seg(before, 'SEG-IMAGE'));
    assert.deepEqual(mat(c, 'speeds', 'SPEED-VIDEO'), mat(before, 'speeds', 'SPEED-VIDEO'));
    assert.deepEqual(seg(c, 'SEG-VIDEO').extra_material_refs, [r.id, 'CANVAS-VIDEO']);
    assert.deepEqual(mat(c, 'speeds', r.id), { id: r.id, type: 'speed', speed: 2 });
    assert.deepEqual(unreferencedMaterials(c), unreferencedMaterials(before));
  });
  test('the other clip is also left alone when it is the one that changes', () => {
    const c = shared(), before = clone(c);
    const r = replaceExtra(c, 'SEG-IMAGE', 'SPEED-VIDEO', { type: 'speed', speed: 9 });
    assert.deepEqual(seg(c, 'SEG-VIDEO'), seg(before, 'SEG-VIDEO'));
    assert.deepEqual(mat(c, 'speeds', 'SPEED-VIDEO'), { id: 'SPEED-VIDEO', type: 'speed', speed: 1 });
    assert.equal(mat(c, 'speeds', r.id).speed, 9);
  });
  test('an extra named by another material is copied too, and that reference stays on the original', () => {
    const c = fresh();
    c.materials.hsl = [{ id: 'HSL-1', constant_material_id: 'SPEED-VIDEO' }];
    const r = replaceExtra(c, 'SEG-VIDEO', 'SPEED-VIDEO', m => { m.speed = 5; });
    assert.equal(r.copied, true);
    assert.equal(c.materials.hsl[0].constant_material_id, 'SPEED-VIDEO');
    assert.equal(mat(c, 'speeds', 'SPEED-VIDEO').speed, 1);
  });
  test('a repeated id is repointed everywhere in the clip', () => {
    const c = shared();
    seg(c, 'SEG-VIDEO').extra_material_refs = ['SPEED-VIDEO', 'SPEED-VIDEO'];
    const r = replaceExtra(c, 'SEG-VIDEO', 'SPEED-VIDEO', m => { m.speed = 2; });
    assert.deepEqual(seg(c, 'SEG-VIDEO').extra_material_refs, [r.id, r.id]);
  });
  test('bad input is refused and changes nothing', () => {
    const c = fresh(), before = clone(c);
    assert.throws(() => replaceExtra(c, 'SEG-VIDEO', 'SPEED-AUDIO', {}), /does not use extra/);
    seg(c, 'SEG-VIDEO').extra_material_refs.push('GONE'); seg(before, 'SEG-VIDEO').extra_material_refs.push('GONE');
    assert.throws(() => replaceExtra(c, 'SEG-VIDEO', 'GONE', {}), /no material to replace/);
    assert.throws(() => replaceExtra(c, 'SEG-VIDEO', 'SPEED-VIDEO', 'x'), /must be an object/);
    assert.throws(() => replaceExtra(c, 'SEG-VIDEO', 'SPEED-VIDEO', m => { m.speed = 7; throw new Error('boom'); }), /boom/);
    assert.deepEqual(c, before);
  });
});

describe('remove', () => {
  test('an extra only this clip uses is deleted from the clip and from materials', () => {
    const c = fresh(), before = clone(c);
    const r = removeExtra(c, 'SEG-VIDEO', 'CANVAS-VIDEO');
    assert.deepEqual([r.deleted, r.key, r.stillUsedBy], [true, 'canvases', []]);
    assert.deepEqual(seg(c, 'SEG-VIDEO').extra_material_refs, ['SPEED-VIDEO']);
    assert.deepEqual(c.materials.canvases.map(m => m.id), ['CANVAS-IMAGE']);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.deepEqual(unreferencedMaterials(before), []);
  });
  test('a shared extra stays for the other clip', () => {
    const c = shared();
    const r = removeExtra(c, 'SEG-VIDEO', 'SPEED-VIDEO');
    assert.equal(r.deleted, false);
    assert.deepEqual(r.stillUsedBy, ['tracks[0].segments[1].extra_material_refs[0]']);
    assert.ok(mat(c, 'speeds', 'SPEED-VIDEO'));
    assert.deepEqual(seg(c, 'SEG-IMAGE').extra_material_refs, ['SPEED-VIDEO', 'CANVAS-IMAGE']);
    removeExtra(c, 'SEG-IMAGE', 'SPEED-VIDEO');   // the last user takes it with it
    assert.equal(mat(c, 'speeds', 'SPEED-VIDEO'), undefined);
    assert.deepEqual(unreferencedMaterials(c), []);
  });
  test('an extra named by another material or a combo is kept, and said to be', () => {
    const c = fresh();
    c.materials.drafts = [{ id: 'COMBO', draft: { ref: 'CANVAS-VIDEO' } }];
    const r = removeExtra(c, 'SEG-VIDEO', 'CANVAS-VIDEO');
    assert.deepEqual([r.removed, r.deleted, r.stillUsedBy], [false, false, ['materials.drafts[0].draft.ref']]);
    assert.ok(mat(c, 'canvases', 'CANVAS-VIDEO'));
    assert.deepEqual(seg(c, 'SEG-VIDEO').extra_material_refs, ['SPEED-VIDEO', 'CANVAS-VIDEO'], 'the clip keeps it when the removal is blocked');
    assert.equal(removeExtra(c, 'SEG-VIDEO', 'CANVAS-VIDEO', { owns: ref => ref.path.startsWith('materials.drafts') }).deleted, true, 'unless the caller owns that reference');
  });
  test('a repeated id is removed everywhere, and a dangling id just leaves the list', () => {
    const c = fresh();
    seg(c, 'SEG-VIDEO').extra_material_refs = ['GONE', 'SPEED-VIDEO', 'SPEED-VIDEO'];
    assert.equal(removeExtra(c, 'SEG-VIDEO', 'SPEED-VIDEO').deleted, true);
    assert.deepEqual(seg(c, 'SEG-VIDEO').extra_material_refs, ['GONE']);
    const r = removeExtra(c, 'SEG-VIDEO', 'GONE');
    assert.deepEqual([r.deleted, r.key], [false, null]);
    assert.deepEqual(seg(c, 'SEG-VIDEO').extra_material_refs, []);
  });
  test('an extra the clip does not use is refused and nothing changes', () => {
    const c = fresh(), before = clone(c);
    assert.throws(() => removeExtra(c, 'SEG-VIDEO', 'SPEED-AUDIO'), /does not use extra/);
    assert.throws(() => removeExtra(c, 'NOPE', 'SPEED-VIDEO'), /segment not found/);
    assert.deepEqual(c, before);
  });
  test('attach then remove leaves the content as it was (the emptied array stays)', () => {
    const c = fresh(), before = clone(c);
    const { id } = attachExtra(c, 'SEG-AUDIO', 'beats', { type: 'beats', v: 1 });
    removeExtra(c, 'SEG-AUDIO', id);
    assert.deepEqual(c, before);
  });
});

// CapCut keeps a full copy of a clip's audio fade inside the clip's own video material, with the same id
function withFade(c = fresh()) {
  c.materials.audio_fades = [{ id: 'FADE', type: 'audio_fade', fade_in_duration: 1 }];
  c.materials.videos[0].audio_fade = clone(c.materials.audio_fades[0]);
  seg(c, 'SEG-VIDEO').extra_material_refs.push('FADE');
  return c;
}
describe('an extra that is also embedded in the clip\'s own main material', () => {
  test('removal deletes the fade, reports the embedded copy, and a second call is refused', () => {
    const c = withFade();
    const r = removeExtra(c, 'SEG-VIDEO', 'FADE');
    assert.deepEqual([r.removed, r.deleted, r.ownedLeft], [true, true, ['materials.videos[0].audio_fade.id']]);
    assert.deepEqual(c.materials.audio_fades, []);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.deepEqual(seg(c, 'SEG-VIDEO').extra_material_refs, ['SPEED-VIDEO', 'CANVAS-VIDEO']);
    assert.throws(() => removeExtra(c, 'SEG-VIDEO', 'FADE'), /does not use extra/);
  });
  test('replacement stays in place with the same id when only this clip uses the fade', () => {
    const c = withFade();
    const r = replaceExtra(c, 'SEG-VIDEO', 'FADE', m => { m.fade_in_duration = 2; });
    assert.deepEqual([r.copied, r.id, r.repointed], [false, 'FADE', []]);
    assert.equal(c.materials.audio_fades[0].fade_in_duration, 2);
    assert.equal(c.materials.videos[0].audio_fade.id, 'FADE');
  });
  test('with a second clip sharing the fade, that clip is untouched and the embedded id follows the copy', () => {
    const c = withFade();
    seg(c, 'SEG-IMAGE').extra_material_refs.push('FADE');
    c.materials.videos[1].audio_fade = clone(c.materials.audio_fades[0]);
    const before = clone(c);
    const r = replaceExtra(c, 'SEG-VIDEO', 'FADE', m => { m.fade_in_duration = 2; });
    assert.equal(r.copied, true);
    assert.deepEqual(r.repointed, ['materials.videos[0].audio_fade.id']);
    assert.equal(c.materials.videos[0].audio_fade.id, r.id);
    assert.deepEqual(c.materials.videos[1], before.materials.videos[1]);
    assert.deepEqual(seg(c, 'SEG-IMAGE'), seg(before, 'SEG-IMAGE'));
    assert.deepEqual(mat(c, 'audio_fades', 'FADE'), mat(before, 'audio_fades', 'FADE'));
    // removing it from the first clip then leaves the second clip's fade, and the second's removal clears it
    const c2 = withFade(); seg(c2, 'SEG-IMAGE').extra_material_refs.push('FADE'); c2.materials.videos[1].audio_fade = clone(c2.materials.audio_fades[0]);
    const x = removeExtra(c2, 'SEG-VIDEO', 'FADE');
    assert.deepEqual([x.removed, x.deleted], [true, false]);
    assert.ok(mat(c2, 'audio_fades', 'FADE'));
    assert.deepEqual(x.ownedLeft, ['materials.videos[0].audio_fade.id']);
    c2.materials.videos[0].audio_fade = null;   // the caller clears the embedded copy it was told about
    assert.equal(removeExtra(c2, 'SEG-IMAGE', 'FADE').deleted, true);
    assert.deepEqual(unreferencedMaterials(c2), []);
  });
  test('when another clip uses the main material too, the embedded copy is not owned', () => {
    const c = withFade();
    seg(c, 'SEG-IMAGE').material_id = 'MAT-VIDEO';
    const r = removeExtra(c, 'SEG-VIDEO', 'FADE');
    assert.deepEqual([r.removed, r.deleted], [false, false]);
    assert.ok(mat(c, 'audio_fades', 'FADE'));
  });
  test('deleteMaterialIfUnreferenced deletes only an unreferenced material', () => {
    const c = withFade();
    assert.deepEqual(deleteMaterialIfUnreferenced(c, 'FADE').stillUsedBy.length, 2);
    seg(c, 'SEG-VIDEO').extra_material_refs.pop();
    assert.equal(deleteMaterialIfUnreferenced(c, 'FADE').deleted, false);
    assert.equal(deleteMaterialIfUnreferenced(c, 'FADE', { owns: r => r.at[1] === 'videos' }).deleted, true);
    assert.equal(deleteMaterialIfUnreferenced(c, 'FADE').deleted, false, 'nothing left to delete');
  });
});

describe('an id defined twice', () => {
  const dup = () => { const c = fresh(); c.materials.effects = [{ id: 'E', v: 1 }]; c.materials.video_effects = [{ id: 'E', v: 1 }]; seg(c, 'SEG-VIDEO').extra_material_refs.push('E'); return c; };
  test('replace changes every definition, and remove deletes every definition', () => {
    const c = dup();
    replaceExtra(c, 'SEG-VIDEO', 'E', m => { m.v = 2; });
    assert.deepEqual([c.materials.effects[0].v, c.materials.video_effects[0].v], [2, 2]);
    assert.equal(removeExtra(c, 'SEG-VIDEO', 'E').deleted, true);
    assert.deepEqual([c.materials.effects.length, c.materials.video_effects.length], [0, 0]);
  });
  test('a copy-on-write copy has a definition in each array too', () => {
    const c = dup(); seg(c, 'SEG-IMAGE').extra_material_refs.push('E');
    const r = replaceExtra(c, 'SEG-VIDEO', 'E', m => { m.v = 2; });
    assert.deepEqual([mat(c, 'effects', r.id).v, mat(c, 'video_effects', r.id).v, mat(c, 'effects', 'E').v], [2, 2, 1]);
  });
});

describe('copyExtras', () => {
  test('copies between two contents, once per id, leaving the source alone and dropping dangling ids', () => {
    const src = fresh(), dst = blank(), before = clone(src);
    const out = copyExtras(src, ['SPEED-VIDEO', 'SPEED-VIDEO', 'GONE', 'CANVAS-VIDEO'], dst);
    assert.deepEqual(src, before);
    assert.equal(out.length, 3); assert.equal(out[0], out[1]);
    assert.ok(!['SPEED-VIDEO', 'CANVAS-VIDEO'].includes(out[0]) && !['SPEED-VIDEO', 'CANVAS-VIDEO'].includes(out[2]));
    assert.deepEqual(dst.materials.speeds, [{ id: out[0], type: 'speed', speed: 1 }]);
    assert.deepEqual(dst.materials.canvases.map(m => m.id), [out[2]]);
  });
});

describe('through a saved project', () => {
  test('add, replace and remove leave the project as it started, except where intended', () => {
    const dir = path.join(drafts, 'Sample'), original = sampleContent(media);
    writeProject(dir, original, { style: 'mac' });
    const files = timelineCopies('mac'), read = f => fs.readFileSync(path.join(dir, f), 'utf8');
    const other = ['Timelines/' + OTHER_ID + '/draft_info.json', 'Timelines/' + OTHER_ID + '/template-2.tmp'];
    const untouched = other.map(read);
    const saved = () => { const t = read(files[0]); for (const f of files) assert.equal(read(f), t, `${f} is out of sync`); return JSON.parse(t); };

    // session 1: add a shared-looking setup: attach to one clip, share it with another, replace on one of them
    let d = new CapCutDraft('Sample');
    const { id } = d.attachExtra('SEG-VIDEO', 'beats', { type: 'beats', gain: 1 });
    d.save();
    let now = saved(), want = clone(original);
    want.materials.beats.push({ id, type: 'beats', gain: 1 });
    want.tracks[0].segments[0].extra_material_refs.push(id);
    assert.deepEqual(now, want, 'only the new extra and its reference were added');

    // session 2: another clip comes to share it, then the first clip changes its copy
    d = new CapCutDraft('Sample');
    d.content.tracks[1].segments[0].extra_material_refs.push(id);
    const r = d.replaceExtra('SEG-VIDEO', id, m => { m.gain = 2; });
    assert.equal(r.copied, true);
    d.save();
    now = saved();
    assert.deepEqual(now.materials.beats.find(m => m.id === id), { id, type: 'beats', gain: 1 }, 'the other clip still has the old content');
    assert.equal(now.materials.beats.find(m => m.id === r.id).gain, 2);

    // session 3: remove both; nothing may be left behind
    d = new CapCutDraft('Sample');
    assert.equal(d.removeExtra('SEG-VIDEO', r.id).deleted, true);
    assert.equal(d.removeExtra('SEG-AUDIO', id).deleted, true);
    d.save();
    assert.deepEqual(saved(), original);
    assert.deepEqual(other.map(read), untouched, 'the second timeline was not touched');
    assert.deepEqual(unreferencedMaterials(saved()), []);
  });
});

describe('clips that already clone their extras', () => {
  test('a split gives each half its own copy, once per distinct id, and keeps dangling ids', () => {
    const dir = path.join(drafts, 'Split');
    writeProject(dir, sampleContent(media), { style: 'mac' });
    const d = new CapCutDraft('Split');
    d.content.tracks[0].segments[0].extra_material_refs = ['SPEED-VIDEO', 'SPEED-VIDEO', 'GONE', 'CANVAS-VIDEO'];
    const { left, right } = d.splitSegment('SEG-VIDEO', 1 * 1e6);
    const l = d.content.tracks[0].segments.find(s => s.id === left).extra_material_refs, rr = d.content.tracks[0].segments.find(s => s.id === right).extra_material_refs;
    assert.equal(rr[0], rr[1]);
    assert.equal(rr[2], 'GONE');
    assert.ok(!l.includes(rr[0]) && !l.includes(rr[3]));
    assert.deepEqual(d.content.materials.speeds.find(m => m.id === rr[0]), { id: rr[0], type: 'speed', speed: 1 });
  });
});
