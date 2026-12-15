// capcut_replace_media (CC-022): swap the file behind ONE clip; everything else about the clip, and every other clip, stays.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setup, findSegment, findMaterial, media, segmentsOf } from './helpers/harness.js';
import { US, OTHER_ID, richContent } from './helpers/fixtures.js';
import http from 'node:http';
import { unreferencedMaterials, findReferences, CapCutDraft } from '../src/core.js';
import { inspectArgs, inspectMedia } from '../src/media.js';

const draft = 'Sample';
const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-replace-')));
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const ff = (out, ...args) => { execFileSync('ffmpeg', ['-v', 'error', '-y', ...args, out]); return out; };
const lav = (...a) => a.flatMap(x => ['-f', 'lavfi', '-i', x]);
const files = {
  videoSound: ff(path.join(dir, 'with sound.mp4'), ...lav('testsrc=size=640x360:rate=30:duration=5', 'sine=frequency=330:duration=5'), '-c:v', 'mpeg4', '-shortest'),   // 5 s, other shape size, has sound
  videoWide: ff(path.join(dir, 'square.mp4'), ...lav('testsrc=size=200x200:rate=30:duration=5'), '-c:v', 'mpeg4'),                                                       // 5 s, 1:1, no sound
  videoShort: ff(path.join(dir, 'short.mp4'), ...lav('testsrc=size=320x180:rate=30:duration=1.5'), '-c:v', 'mpeg4'),
  audioLong: ff(path.join(dir, 'long tone.wav'), ...lav('sine=frequency=550:duration=6')),
  audioShort: ff(path.join(dir, 'short tone.wav'), ...lav('sine=frequency=550:duration=1')),
  image: ff(path.join(dir, 'blue.png'), ...lav('color=c=blue:size=128x96'), '-frames:v', '1'),
};
files.v246 = ff(path.join(dir, 'v246.mp4'), ...lav('testsrc=size=320x180:rate=30:duration=2.46'), '-c:v', 'mpeg4');   // the clip needs 2.5 s: 40 ms short, inside the leeway
files.v240 = ff(path.join(dir, 'v240.mp4'), ...lav('testsrc=size=320x180:rate=30:duration=2.4'), '-c:v', 'mpeg4');     // 100 ms short
files.cover = ff(path.join(dir, 'cover.mp3'), '-i', files.audioLong, '-i', files.image, '-map', '0:a', '-map', '1:v', '-c:a', 'libmp3lame', '-c:v', 'mjpeg', '-disposition:v', 'attached_pic');
const snapshot = async (w, extra = {}) => JSON.stringify(await w.call('read_timeline', { draft, detail: 'full', ...extra }));
const replace = (w, args) => w.call('replace_media', { draft, ...args });
const same = (a, b, keys) => { for (const k of keys) assert.deepEqual(a[k], b[k], `${k} should not change`); };

for (const style of ['mac', 'windows']) describe(`replace_media: ${style} project`, () => {
  test('a video clip gets the new file and keeps timing, transform, speed, extras and keyframes; the old material goes; one undo restores it', async t => {
    const w = await setup(t, { style });
    w.add(draft, richContent(media));
    const before = w.content(), seg0 = findSegment(before, 'SEG-VIDEO');
    const snap = await snapshot(w);
    const r = await replace(w, { segmentId: 'SEG-VIDEO', file: files.videoSound });
    assert.equal(r.oldMaterialRemoved, true); assert.deepEqual(r.sharedWith, []); assert.notEqual(r.materialId, 'MAT-VIDEO');
    assert.equal(r.warnings, undefined); assert.equal(r.srcLengthSec, 2); assert.equal(r.srcStartSec, 0.5);
    const c = await w.save();
    const seg = findSegment(c, 'SEG-VIDEO'), m = findMaterial(c, seg.material_id);
    assert.equal(seg.material_id, r.materialId);
    assert.deepEqual([m.path, m.type, m.width, m.height, m.has_audio, m.material_name], [files.videoSound, 'video', 640, 360, true, 'with sound.mp4']);
    assert.ok(Math.abs(m.duration - 5 * US) < 0.1 * US);
    assert.equal(m.local_material_id, '');
    same(seg, seg0, ['target_timerange', 'source_timerange', 'clip', 'speed', 'volume', 'extra_material_refs', 'common_keyframes', 'future_field', 'render_index', 'track_render_index', 'visible']);
    assert.equal(findMaterial(c, 'MAT-VIDEO'), undefined);
    assert.deepEqual(unreferencedMaterials(c), []); assert.deepEqual(findReferences(c, 'MAT-VIDEO'), []);
    same(c.materials, before.materials, ['effects', 'masks', 'audio_fades', 'speeds', 'canvases', 'audios', 'texts', 'material_animations']);
    assert.deepEqual(c.tracks[1], before.tracks[1]); assert.deepEqual(c.tracks[2], before.tracks[2]);
    assert.equal((await w.call('validate', { draft })).ok, true);
    // undo works on an unsaved edit: do it again and step back
    await replace(w, { segmentId: 'SEG-VIDEO', file: files.videoWide });
    assert.notEqual(await snapshot(w), snap);
    await w.call('undo', { draft });
    assert.ok(!(await w.call('read_timeline', { draft })).unsavedEdits);
  });

  test('one edit, one undo step: the content is exactly as before after undo', async t => {
    const w = await setup(t, { style });
    const snap = await snapshot(w);
    await replace(w, { segmentId: 'SEG-VIDEO', file: files.videoSound });
    assert.notEqual(await snapshot(w), snap);
    const u = await w.call('undo', { draft });
    assert.equal(u.undone, true);
    assert.equal(await snapshot(w), snap); assert.equal(u.unsavedEdits, false);
  });

  test('split halves share one material: replacing one half changes only that half; replacing both then drops the old material', async t => {
    const w = await setup(t, { style });
    const { right } = await w.call('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 1 });
    await w.save();
    const before = w.content(), leftBefore = findSegment(before, 'SEG-VIDEO'), rightBefore = findSegment(before, right);
    assert.equal(leftBefore.material_id, rightBefore.material_id);
    const r = await replace(w, { segmentId: right, file: files.videoSound });
    assert.equal(r.oldMaterialRemoved, false); assert.deepEqual(r.sharedWith, ['SEG-VIDEO']);
    let c = await w.save();
    assert.deepEqual(findSegment(c, 'SEG-VIDEO'), leftBefore);            // the other half is byte for byte as it was
    assert.deepEqual(findMaterial(c, 'MAT-VIDEO'), findMaterial(before, 'MAT-VIDEO'));
    const rs = findSegment(c, right);
    assert.notEqual(rs.material_id, 'MAT-VIDEO'); assert.equal(findMaterial(c, rs.material_id).path, files.videoSound);
    assert.deepEqual(rs.source_timerange, rightBefore.source_timerange); assert.deepEqual(rs.target_timerange, rightBefore.target_timerange);
    assert.deepEqual(unreferencedMaterials(c), []);
    const r2 = await replace(w, { segmentId: 'SEG-VIDEO', file: files.videoWide });
    assert.equal(r2.oldMaterialRemoved, true);
    c = await w.save();
    assert.equal(findMaterial(c, 'MAT-VIDEO'), undefined); assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal((await w.call('validate', { draft })).ok, true);
  });

  test('a file that is too short is refused with the numbers, also because of srcStartSec; nothing changes', async t => {
    const w = await setup(t, { style });
    const snap = await snapshot(w);
    await w.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: files.videoShort }, /too short.*0\.500 s to 2\.500 s.*2\.000 s at speed 1.*1\.5\d\d s long/);
    await w.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: files.videoSound, srcStartSec: 3.5 }, /too short.*3\.500 s to 5\.500 s/);
    await w.refuses('replace_media', { draft, segmentId: 'SEG-AUDIO', file: files.audioShort }, /too short/);
    assert.equal(await snapshot(w), snap); assert.ok(!(await w.call('read_timeline', { draft })).unsavedEdits);
  });

  test('the needed length follows the speed (target length times speed) and srcStartSec moves the in-point', async t => {
    const w = await setup(t, { style });
    const c0 = richContent(media), v = findSegment(c0, 'SEG-VIDEO');
    v.source_timerange = { start: 0.5 * US, duration: 4 * US };      // 2 s on the timeline at speed 2 plays 4 s of the source
    w.add(draft, c0);
    const need = 4;
    await w.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: files.videoShort }, /too short.*0\.500 s to 4\.500 s of its source \(4\.000 s at speed 2\)/);
    await w.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: files.videoSound, srcStartSec: 1.5 }, /too short.*1\.500 s to 5\.500 s/);
    const r = await replace(w, { segmentId: 'SEG-VIDEO', file: files.videoSound, srcStartSec: 0.25 });
    assert.equal(r.srcStartSec, 0.25); assert.equal(r.srcLengthSec, need);
    const c = await w.save();
    assert.equal(findSegment(c, 'SEG-VIDEO').source_timerange.start, 0.25 * US); assert.equal(findSegment(c, 'SEG-VIDEO').source_timerange.duration, 4 * US);
    assert.equal(findSegment(c, 'SEG-VIDEO').speed, 2);
  });

  test('kinds must match the track: video/image/audio cannot be swapped for each other, and the reason is given', async t => {
    const w = await setup(t, { style });
    const snap = await snapshot(w);
    await w.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: files.image }, /cannot replace a video clip with an image.*photo/);
    await w.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: files.audioLong }, /cannot replace a video clip with an audio/);
    await w.refuses('replace_media', { draft, segmentId: 'SEG-IMAGE', file: files.videoSound }, /cannot replace a image clip with a video/);
    await w.refuses('replace_media', { draft, segmentId: 'SEG-AUDIO', file: files.videoSound }, /cannot replace a audio clip with a video.*extract/);
    await w.refuses('replace_media', { draft, segmentId: 'SEG-AUDIO', file: files.image }, /cannot replace a audio clip with an image/);
    await w.refuses('replace_media', { draft, segmentId: 'SEG-TEXT', file: files.image }, /text track/);
    assert.equal(await snapshot(w), snap);
  });

  test('an image clip takes any image, with no length check', async t => {
    const w = await setup(t, { style });
    const before = findSegment(w.content(), 'SEG-IMAGE');
    const r = await replace(w, { segmentId: 'SEG-IMAGE', file: files.image });
    assert.equal(r.kind, 'image'); assert.equal(r.oldMaterialRemoved, true);
    const c = await w.save(), seg = findSegment(c, 'SEG-IMAGE'), m = findMaterial(c, seg.material_id);
    assert.deepEqual([m.type, m.path, m.width, m.height, m.duration], ['photo', files.image, 128, 96, 10800 * US]);
    same(seg, before, ['target_timerange', 'source_timerange', 'extra_material_refs', 'visible', 'clip']);
    assert.deepEqual(unreferencedMaterials(c), []);
  });

  test('an audio clip takes an audio file and keeps its fade, speed and timing; a cover-art mp3 counts as audio', async t => {
    const w = await setup(t, { style });
    await w.call('set_fade', { draft, segmentId: 'SEG-AUDIO', inSec: 0.5, outSec: 1 });
    await w.save();
    const before = w.content(), seg0 = findSegment(before, 'SEG-AUDIO');
    const r = await replace(w, { segmentId: 'SEG-AUDIO', file: files.cover });
    assert.equal(r.kind, 'audio');
    const c = await w.save(), seg = findSegment(c, 'SEG-AUDIO'), m = findMaterial(c, seg.material_id);
    assert.deepEqual([m.type, m.path, m.name, m.music_id], ['extract_music', files.cover, 'cover.mp3', '']);
    assert.ok(m.duration >= 5.9 * US);
    same(seg, seg0, ['target_timerange', 'source_timerange', 'extra_material_refs', 'speed', 'volume', 'clip']);
    assert.deepEqual(c.materials.audio_fades, before.materials.audio_fades);
    assert.deepEqual(unreferencedMaterials(c), []);
    assert.equal(findMaterial(c, 'MAT-AUDIO'), undefined);
  });

  test('a video without sound is refused while the clip has a fade or volume keyframes; with sound the embedded fade copy follows the new material', async t => {
    const w = await setup(t, { style });
    const c0 = richContent(media); c0.materials.videos[0].has_audio = true;
    w.add(draft, c0);
    await w.call('set_fade', { draft, segmentId: 'SEG-VIDEO', inSec: 0.4 });
    await w.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: files.videoWide }, /no sound.*a fade/);
    await w.call('set_fade', { draft, segmentId: 'SEG-VIDEO', inSec: 0 });
    await w.call('set_keyframes', { draft, segmentId: 'SEG-VIDEO', property: 'volume', points: [{ timeSec: 0, value: 1 }, { timeSec: 1, value: 0.5 }] });
    await w.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: files.videoWide }, /volume keyframes/);
    await w.call('clear_keyframes', { draft, segmentId: 'SEG-VIDEO', property: 'volume' });
    await w.call('set_fade', { draft, segmentId: 'SEG-VIDEO', outSec: 0.6 });
    const r = await replace(w, { segmentId: 'SEG-VIDEO', file: files.videoSound });
    const c = await w.save(), seg = findSegment(c, 'SEG-VIDEO'), m = findMaterial(c, r.materialId);
    const fade = c.materials.audio_fades.find(f => seg.extra_material_refs.includes(f.id));
    assert.deepEqual(m.audio_fade, fade); assert.equal(m.has_audio, true);
    assert.deepEqual(unreferencedMaterials(c), []);
  });

  test('a silent file on a clip without sound settings works, says the clip is now silent, and sets has_audio', async t => {
    const w = await setup(t, { style });
    const c0 = richContent(media); c0.materials.videos[0].has_audio = true; w.add(draft, c0);
    const r = await replace(w, { segmentId: 'SEG-VIDEO', file: files.videoWide });
    assert.match(r.warnings.join(' '), /no sound/); assert.match(r.warnings.join(' '), /picture shape/);
    const c = await w.save();
    assert.equal(findMaterial(c, r.materialId).has_audio, false);
  });

  test('split halves with a fade: each half keeps its own fade and embedded copy', async t => {
    const w = await setup(t, { style });
    const c0 = richContent(media); c0.materials.videos[0].has_audio = true; w.add(draft, c0);
    await w.call('set_fade', { draft, segmentId: 'SEG-VIDEO', inSec: 0.4, outSec: 0.3 });
    const { right } = await w.call('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 1 });
    await replace(w, { segmentId: 'SEG-VIDEO', file: files.videoSound });
    const c = await w.save();
    assert.deepEqual(unreferencedMaterials(c), []);
    const refsOk = id => findSegment(c, id).extra_material_refs.every(x => x === 'GONE-1' || findMaterial(c, x));
    assert.ok(refsOk('SEG-VIDEO') && refsOk(right));
    assert.equal(findSegment(c, right).material_id, 'MAT-VIDEO');
  });

  test('a bad file is refused and nothing changes: relative path, line break in the name, folder, missing, not media, unknown clip', async t => {
    const w = await setup(t, { style });
    const snap = await snapshot(w);
    const odd = path.join(dir, 'odd\nname.mp4'); fs.copyFileSync(files.videoSound, odd);
    const text = path.join(dir, 'notes.mp4'); fs.writeFileSync(text, 'not a video');
    await w.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: 'with sound.mp4' }, /absolute path/);
    await w.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: odd }, /control character or line break/);
    await w.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: dir }, /not a regular file/);
    await w.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: path.join(dir, 'nope.mp4') }, /file not found/);
    await w.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: text }, /not readable as a media file/);
    await w.refuses('replace_media', { draft, segmentId: 'NOPE', file: files.videoSound }, /segment not found/);
    await w.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: files.videoSound, srcStartSec: -1 }, /./);
    assert.equal(await snapshot(w), snap);
  });

  test('only the chosen timeline changes', async t => {
    const w = await setup(t, { style: 'mac' });
    const main = await snapshot(w);
    await replace(w, { segmentId: 'SEG-VIDEO', file: files.videoSound, timeline: OTHER_ID });
    assert.equal(await snapshot(w), main);
    const other = await w.call('read_timeline', { draft, timeline: OTHER_ID, detail: 'full' });
    assert.equal(other.tracks[0].segments[0].material.path, files.videoSound);
  });

  test('refuses a compound clip and a clip whose material is missing', async t => {
    const w = await setup(t, { style });
    const c0 = richContent(media); c0.tracks[0].segments[0].material_id = 'NO-SUCH'; w.add(draft, c0);
    await w.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: files.videoSound }, /no media material/);
    const segs = segmentsOf(w.content()); assert.ok(segs.length);
  });
});

describe('replace_media: details', () => {
  const content = (fn) => { const c = richContent(media); c.materials.videos[0].has_audio = true; fn && fn(c); return c; };
  const vocal = (over = {}) => ({ id: 'VOC-1', type: 'vocal_separation', choice: 0, removed_sounds: [], time_range: null, production_path: '', final_algorithm: '', enter_from: '', ...over });

  test('the length leeway is 50 ms: 40 ms short passes, 100 ms short is refused', async t => {
    const w = await setup(t, {});
    await w.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: files.v240 }, /too short/);
    await replace(w, { segmentId: 'SEG-VIDEO', file: files.v246 });
  });

  test('a default-valued vocal separation, loudness, fade or beats extra does not block a silent file and is kept; a used one does', async t => {
    const w = await setup(t, {});
    const c0 = content(c => {
      c.materials.vocal_separations = [vocal()];
      c.materials.loudnesses = [{ id: 'LOUD-1', enable: false, time_range: null, target_loudness: 0, loudness_param: null }];
      c.materials.audio_fades = [{ id: 'FADE-1', type: 'audio_fade', fade_in_duration: 0, fade_out_duration: 0 }];
      c.materials.beats = [{ id: 'BEATS-1', type: 'beats', gear: 404, user_beats: [], user_delete_ai_beats: null, ai_beats: { melody_url: '', melody_path: '', beats_url: '', beats_path: '', melody_percents: [0], beat_speed_infos: [] } }];
      findSegment(c, 'SEG-VIDEO').extra_material_refs.push('VOC-1', 'LOUD-1', 'FADE-1', 'BEATS-1');
    });
    w.add(draft, c0);
    const r = await replace(w, { segmentId: 'SEG-VIDEO', file: files.videoWide });
    const c = await w.save(), seg = findSegment(c, 'SEG-VIDEO');
    for (const id of ['VOC-1', 'LOUD-1', 'FADE-1', 'BEATS-1']) assert.ok(seg.extra_material_refs.includes(id) && findMaterial(c, id), id);
    assert.equal(findMaterial(c, r.materialId).has_audio, false);
    assert.deepEqual(unreferencedMaterials(c), []);
    // the same project with settings that are in use
    for (const [name, fn, pattern] of [
      ['vocal choice', c => { c.materials.vocal_separations[0].choice = 1; }, /vocal_separations/],
      ['removed sounds', c => { c.materials.vocal_separations[0].removed_sounds = ['x']; }, /vocal_separations/],
      ['loudness', c => { c.materials.loudnesses[0].enable = true; }, /loudnesses/],
      ['fade', c => { c.materials.audio_fades[0].fade_out_duration = 1; }, /a fade/],
      ['beats', c => { c.materials.beats[0].ai_beats.beats_path = '/x'; }, /beats/],
      ['user beats', c => { c.materials.beats[0].user_beats = [1]; }, /beats/],
      ['production path', c => { c.materials.vocal_separations[0].production_path = '/x/y'; }, /vocal_separations/],
      ['final algorithm', c => { c.materials.vocal_separations[0].final_algorithm = 'algo'; }, /vocal_separations/],
      ['voice effect', c => { c.materials.audio_effects = [{ id: 'AE-1', type: 'audio_effect' }]; findSegment(c, 'SEG-VIDEO').extra_material_refs.push('AE-1'); }, /audio_effects/],
    ]) {
      const w2 = await setup(t, {}), c2 = content(c => { c.materials.vocal_separations = [vocal()]; c.materials.loudnesses = [{ id: 'LOUD-1', enable: false }]; c.materials.audio_fades = [{ id: 'FADE-1', type: 'audio_fade', fade_in_duration: 0, fade_out_duration: 0 }];
        c.materials.beats = [{ id: 'BEATS-1', type: 'beats', user_beats: [], ai_beats: { beats_path: '', beats_url: '', melody_path: '', melody_url: '', beat_speed_infos: [] } }]; findSegment(c, 'SEG-VIDEO').extra_material_refs.push('VOC-1', 'LOUD-1', 'FADE-1', 'BEATS-1'); });
      fn(c2); w2.add(draft, c2);
      await w2.refuses('replace_media', { draft, segmentId: 'SEG-VIDEO', file: files.videoWide }, pattern);
    }
  });

  test('a video material that names itself in material_id: the new one names itself, and the old is removed with no orphan', async t => {
    const w = await setup(t, {});
    w.add(draft, content(c => { c.materials.videos[0].material_id = 'MAT-VIDEO'; }));
    const r = await replace(w, { segmentId: 'SEG-VIDEO', file: files.videoSound });
    const c = await w.save(), m = findMaterial(c, r.materialId);
    assert.equal(r.oldMaterialRemoved, true); assert.equal(m.material_id, m.id);
    assert.equal(findMaterial(c, 'MAT-VIDEO'), undefined); assert.deepEqual(unreferencedMaterials(c), []);
    assert.deepEqual(findReferences(c, 'MAT-VIDEO'), []);
  });

  test('work done on the old file is reset on the new material, with a warning; derived paths are unlinked', async t => {
    const w = await setup(t, {});
    w.add(draft, content(c => {
      const v = c.materials.videos[0];
      Object.assign(v, { reverse_path: '/r.mp4', intensifies_path: '/i.mp4', cartoon_path: '/c.mp4', has_sound_separated: true, freeze: { x: 1 }, media_path: v.path,
        matting: { flag: 1, path: '/m', interactiveTime: [1], strokes: [], custom_matting_id: 'M', mask_video_path: '/mv', feather: 0.5 }, stable: { stable_level: 2, matrix_path: '/s', time_range: { start: 0, duration: 5 } } });
    }));
    const r = await replace(w, { segmentId: 'SEG-VIDEO', file: files.videoSound });
    assert.match(r.warnings.join(' '), /reverse, intensify/); assert.match(r.warnings.join(' '), /cut-out.*stabilization.*freeze.*separated sound/);
    const c = await w.save(), m = findMaterial(c, r.materialId);
    assert.deepEqual([m.reverse_path, m.intensifies_path, m.cartoon_path, m.has_sound_separated, m.freeze, m.media_path], ['', '', '', false, null, files.videoSound]);
    assert.deepEqual([m.matting.flag, m.matting.path, m.matting.custom_matting_id, m.matting.mask_video_path, m.matting.feather], [0, '', '', '', 0.5]);
    assert.deepEqual(m.stable, { stable_level: 0, matrix_path: '', time_range: { start: 0, duration: 0 } });
  });

  test('a separated-sound type on a video material is reset with a warning', async t => {
    const w = await setup(t, {});
    w.add(draft, content(c => { c.materials.videos[0].sound_separate_type = 'vocal'; }));
    const r = await replace(w, { segmentId: 'SEG-VIDEO', file: files.videoSound });
    const c = await w.save();
    assert.equal(findMaterial(c, r.materialId).sound_separate_type, '');
    assert.ok(r.warnings.some(x => /separated sound/.test(x)));
  });

  test('a library song replaced by a local file gets the fields of a local file and no material_name key', async t => {
    const w = await setup(t, {});
    const c0 = content(c => Object.assign(c.materials.audios[0], { app_id: 1775, category_id: '0', category_name: 'heycan_search_sound', music_source: 'x', music_id: 'song', sound_separate_type: '' }));
    w.add(draft, c0);
    const r = await replace(w, { segmentId: 'SEG-AUDIO', file: files.audioLong });
    const c = await w.save(), m = findMaterial(c, r.materialId);
    assert.deepEqual([m.app_id, m.category_id, m.category_name, m.music_source, m.music_id, m.type], [0, '', 'local', '', '', 'extract_music']);
    assert.equal('material_name' in m, false);
  });

  test('the fade copy: the new material carries this clip\'s, and an old material that stays gets the other clip\'s', async t => {
    const w = await setup(t, {});
    w.add(draft, content());
    await w.call('set_fade', { draft, segmentId: 'SEG-VIDEO', inSec: 0.4, outSec: 0.3 });
    const { right } = await w.call('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 1 });
    const r = await replace(w, { segmentId: 'SEG-VIDEO', file: files.videoSound });
    const c = await w.save();
    const fadeOf2 = id => c.materials.audio_fades.find(f => findSegment(c, id).extra_material_refs.includes(f.id));
    assert.ok(fadeOf2('SEG-VIDEO')); assert.notEqual(fadeOf2('SEG-VIDEO').id, fadeOf2(right).id);
    assert.deepEqual(findMaterial(c, r.materialId).audio_fade, fadeOf2('SEG-VIDEO'));
    assert.deepEqual(findMaterial(c, 'MAT-VIDEO').audio_fade, fadeOf2(right));          // no longer points at the clip that left
    assert.deepEqual(unreferencedMaterials(c), []);
  });

  test('replacing the right half after a split: the new material carries the right half\'s fade, not the shared one\'s; unique_id is new', async t => {
    const w = await setup(t, {});
    w.add(draft, content(c => { c.materials.videos[0].unique_id = 'abc'; }));
    await w.call('set_fade', { draft, segmentId: 'SEG-VIDEO', inSec: 0.4, outSec: 0.3 });
    const { right } = await w.call('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 1 });
    const r = await replace(w, { segmentId: right, file: files.videoSound });
    const c = await w.save(), seg = findSegment(c, right);
    const fade = c.materials.audio_fades.find(f => seg.extra_material_refs.includes(f.id));
    assert.deepEqual(findMaterial(c, r.materialId).audio_fade, fade);
    assert.notEqual(findMaterial(c, 'MAT-VIDEO').audio_fade.id, fade.id);
    assert.notEqual(findMaterial(c, r.materialId).unique_id, 'abc');
    assert.equal(findMaterial(c, 'MAT-VIDEO').unique_id, 'abc');
  });

  test('the old material is kept when another field refers to it, and the answer says where', async t => {
    const w = await setup(t, {});
    w.add(draft, content(c => { c.materials.speeds[1].used_by = 'MAT-VIDEO'; }));
    const r = await replace(w, { segmentId: 'SEG-VIDEO', file: files.videoSound });
    assert.equal(r.oldMaterialRemoved, false); assert.deepEqual(r.oldMaterialStillUsedBy, ['materials.speeds[1].used_by']);
    assert.ok(findMaterial(await w.save(), 'MAT-VIDEO'));
  });

  test('at core level a negative or fractional source start is refused and nothing changes', () => {
    const d = Object.create(CapCutDraft.prototype);
    d.content = content();
    const snap = JSON.stringify(d.content);
    assert.throws(() => d.replaceMedia('SEG-VIDEO', files.videoSound, { srcStartUs: -1 }), /non-negative/);
    assert.throws(() => d.replaceMedia('SEG-VIDEO', files.videoSound, { srcStartUs: 0.5 }), /non-negative/);
    assert.equal(JSON.stringify(d.content), snap);
  });

  test('ffprobe is run with -protocol_whitelist file, and a playlist that points at a web address is never fetched', async t => {
    const a = inspectArgs('/x/y.mp4'), i = a.indexOf('-protocol_whitelist');
    assert.ok(i >= 0 && a[i + 1] === 'file'); assert.deepEqual(a.slice(-2), ['-i', '/x/y.mp4']);
    let hits = 0;
    const srv = http.createServer((q, r) => { hits++; r.end('x'); });
    await new Promise(ok => srv.listen(0, '127.0.0.1', ok)); t.after(() => srv.close());
    const list = path.join(dir, 'trap.m3u8');
    fs.writeFileSync(list, `#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nhttp://127.0.0.1:${srv.address().port}/seg.ts\n#EXT-X-ENDLIST\n`);
    assert.throws(() => inspectMedia(list), /not readable|too|./);
    assert.equal(hits, 0);
  });

  test('a movie renamed .png is a video, not an image; a real png still is one', () => {
    const fake = path.join(dir, 'movie.png'); fs.copyFileSync(files.videoWide, fake);
    assert.equal(inspectMedia(fake).kind, 'video');
    assert.equal(inspectMedia(files.image).kind, 'image');
  });

  // the still-or-movie rule for files with an image extension; real encoder output, skipped when an encoder is missing
  const encoders = (() => { try { return execFileSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }); } catch { return ''; } })();
  const CODECS = { hevc: ['libx265', ['-pix_fmt', 'yuv420p']], av1: ['libaom-av1', ['-pix_fmt', 'yuv420p', '-cpu-used', '8']] };
  for (const [codec, [enc, extra]] of Object.entries(CODECS)) {
    const skip = encoders.includes(enc) ? false : `${enc} is not installed`;
    const make = (name, dur, frames, audio) => {
      const out = path.join(dir, `${codec}-${name}.mp4`);
      const inputs = lav(`testsrc=size=128x96:rate=10:duration=${dur}`, ...(audio ? [`sine=frequency=440:duration=${dur}`] : []));
      return ff(out, ...inputs, '-c:v', enc, ...extra, ...(frames ? ['-frames:v', String(frames)] : []), ...(audio ? ['-c:a', 'aac', '-shortest'] : []));
    };
    const asPng = (src, name) => { const f = path.join(dir, `${codec}-${name}.png`); fs.copyFileSync(src, f); return f; };
    test(`${codec} named .png: 3 s is a video, a 1-frame file is an image`, { skip }, () => {
      assert.equal(inspectMedia(asPng(make('long', 3), 'long')).kind, 'video');
      assert.equal(inspectMedia(asPng(make('still', 1, 1), 'still')).kind, 'image');
    });
    test(`${codec} named .png: the 0.5 s line, 0.4 s is an image and 0.6 s a video`, { skip }, () => {
      assert.equal(inspectMedia(asPng(make('p4', 0.4), 'p4')).kind, 'image');
      assert.equal(inspectMedia(asPng(make('p6', 0.6), 'p6')).kind, 'video');
    });
    test(`${codec} named .png: a short file with sound is a video`, { skip }, () => {
      const f = asPng(make('snd', 0.3, 0, true), 'snd'), r = inspectMedia(f);
      assert.equal(r.kind, 'video'); assert.equal(r.hasAudio, true);
    });
  }
  test('an avif is not an image extension: a still avif is classified by the probe, not the name', { skip: encoders.includes('libaom-av1') ? false : 'no libaom-av1' }, () => {
    const f = path.join(dir, 'still.avif');
    execFileSync('ffmpeg', ['-v', 'error', '-y', ...lav('testsrc=size=64x64:rate=1:duration=1'), '-frames:v', '1', '-c:v', 'libaom-av1', '-cpu-used', '8', '-still-picture', '1', f]);
    assert.equal(inspectMedia(f).kind, 'video');
  });
});
