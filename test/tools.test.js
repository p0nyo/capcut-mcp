// What each tool does to a project, on Mac and Windows style projects.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setup, media, findSegment, findMaterial, segmentsOf } from './helpers/harness.js';
import { US, blankContent, sampleContent } from './helpers/fixtures.js';

const draft = 'Sample';
const TOOLS = ['add_adjustment_layer', 'add_audio', 'add_effect', 'add_image', 'add_library_audio', 'add_shape', 'add_sticker', 'add_text', 'add_track', 'add_video', 'adjust', 'auto_caption', 'break_compound', 'check_asset', 'clear_animation',
  'clear_keyframes', 'clone_draft', 'close_gaps', 'copy_asset', 'copy_segments', 'create_compound', 'create_timeline', 'cut_to_beats', 'delete_segment', 'delete_text_style', 'delete_track',
  'detach_audio', 'detect_beats', 'detect_scenes', 'discard', 'duck_music', 'duplicate_timeline', 'edit_shape', 'edit_text', 'enhance_media', 'export_captions', 'fill_template', 'find_missing_media',
  'find_pauses', 'follow_track', 'freeze_frame', 'group_segments', 'import_captions', 'insert_gap', 'inspect_media', 'install_whisper_model', 'keep_transcript', 'level_loudness', 'list_backups',
  'list_drafts', 'list_slots', 'list_text_styles', 'list_timelines', 'list_used_assets', 'match_color', 'move_segment', 'move_track', 'preview', 'preview_frame', 'raw_patch', 'read_compound', 'read_segment', 'read_timeline', 'read_transcript',
  'reduce_noise', 'reframe', 'relink_media', 'remove_background', 'remove_effect', 'remove_filter', 'remove_ranges', 'remove_voice_effect', 'rename_timeline', 'reorder_timelines', 'replace_media',
  'replace_text', 'restore_backup', 'reverse_segment', 'ripple_delete', 'save', 'save_text_style', 'search_assets', 'search_audio', 'set_animation', 'set_background', 'set_blend', 'set_canvas', 'set_chroma_key',
  'set_cover', 'set_fade', 'set_filter', 'set_keyframes', 'set_mask', 'set_props', 'set_speed_curve', 'set_text_bubble', 'set_text_effect', 'set_track', 'set_voice_effect', 'set_volume', 'speak',
  'split_scenes', 'split_segment', 'style_text', 'style_text_range', 'suggest_chroma_color', 'track_object', 'transcribe', 'trim_segment', 'undo', 'ungroup_segments', 'update_effect', 'validate'];

// after adding clips: everything that was there before is still there, unchanged, and nothing unused was added
function assertOnlyAdded(before, after) {
  for (const s of segmentsOf(before)) assert.deepEqual(findSegment(after, s.id), s);
  for (const m of Object.values(before.materials).flat()) assert.deepEqual(findMaterial(after, m.id), m);
  const used = new Set(segmentsOf(after).flatMap(s => [s.material_id, ...s.extra_material_refs]));
  for (const m of Object.values(after.materials).flat()) assert.ok(used.has(m.id), `material ${m.id} is not used by any clip`);
  for (const k of Object.keys(before)) if (!['tracks', 'materials', 'duration'].includes(k)) assert.deepEqual(after[k], before[k]);
}
// a new clip has its own copies of the extras, not references to the ones it was modelled on
function assertOwnExtras(before, after, seg, kinds) {
  assert.equal(seg.extra_material_refs.length, kinds.length);
  seg.extra_material_refs.forEach((id, i) => {
    assert.ok(after.materials[kinds[i]].some(m => m.id === id), `${kinds[i]} extra is missing`);
    assert.equal(findMaterial(before, id), undefined, `${kinds[i]} extra is shared`);
  });
}

for (const style of ['mac', 'windows']) describe(`${style} project`, () => {
  test('the server offers exactly the known tools', async t => {
    const { client } = await setup(t, { style });
    assert.deepEqual((await client.listTools()).tools.map(x => x.name).sort(), TOOLS.map(n => `capcut_${n}`));
  });

  test('add_effect offers target clip, face or body (CC-063), and no new tool was added for it', async t => {
    const { client } = await setup(t, { style });
    const tool = (await client.listTools()).tools.find(x => x.name === 'capcut_add_effect');
    assert.deepEqual(tool.inputSchema.properties.target.enum, ['clip', 'face', 'body']);
    assert.ok(!tool.inputSchema.required.includes('target'));
    assert.match(tool.description, /person/); assert.match(tool.description, /retouch/);
  });

  test('list_drafts shows projects with length and lock, and skips other folders', async t => {
    const w = await setup(t, { style, locked: true });
    w.add('Second', blankContent());
    fs.mkdirSync(w.dir('Not a project'));
    const r = await w.call('list_drafts');
    assert.equal(r.draftsDir, w.drafts);
    assert.deepEqual(r.drafts.sort((a, b) => a.name.localeCompare(b.name)), [
      { name: 'Sample', locked: true, durationSec: 3 }, { name: 'Second', locked: false, durationSec: 0 },
    ]);
  });

  test('read_timeline reports the canvas, tracks and clips in seconds, and changes nothing', async t => {
    const w = await setup(t, { style });
    const disk = w.disk();
    const r = await w.call('read_timeline', { draft });
    assert.deepEqual({ ...r, tracks: undefined }, { name: 'Sample', durationSec: 3, fps: 30, canvas: { w: 1080, h: 1920, ratio: '9:16' }, locked: false, capcutRunning: false, tracks: undefined });
    assert.deepEqual(r.tracks.map(x => [x.index, x.type, x.segments.map(s => s.id)]), [[0, 'video', ['SEG-VIDEO', 'SEG-IMAGE']], [1, 'audio', ['SEG-AUDIO']], [2, 'text', ['SEG-TEXT']]]);
    assert.deepEqual(r.tracks[0].segments[0], { id: 'SEG-VIDEO', material: 'test clip.mp4', atSec: 0, durSec: 2, srcStartSec: 0.5, renderIndex: 0, trackRenderIndex: 0 });
    assert.deepEqual(w.disk(), disk);
  });

  test('clone_draft copies a project under a new name and leaves the original alone', async t => {
    const w = await setup(t, { style, locked: true });
    const disk = w.disk();
    const r = await w.call('clone_draft', { base: draft, newName: 'Copy' });
    assert.deepEqual(r, { created: 'Copy', dir: w.dir('Copy') });
    assert.deepEqual(w.content('Copy'), w.content());
    const meta = w.meta('Copy');
    assert.equal(meta.draft_name, 'Copy');
    assert.equal(meta.draft_fold_path, w.dir('Copy'));
    assert.notEqual(meta.draft_id, 'DRAFT-ID');
    assert.equal(fs.existsSync(w.file('.locked', 'Copy')), false, 'a stale lock should not be copied');
    for (const f of Object.keys(disk)) assert.equal(w.disk()[f], disk[f]);
    await w.refuses('clone_draft', { base: draft, newName: 'Copy' }, /already exists/);
    await w.refuses('clone_draft', { base: 'Missing', newName: 'Another' }, /not found/);
  });

  test('clone_draft with empty clears clips but keeps tracks and settings', async t => {
    const w = await setup(t, { style });
    await w.call('clone_draft', { base: draft, newName: 'Fresh', empty: true });
    const c = w.content('Fresh'), base = w.content();
    assert.deepEqual(c.tracks, base.tracks.map(tr => ({ ...tr, segments: [] })));
    assert.ok(Object.values(c.materials).every(list => list.length === 0));
    assert.equal(c.duration, 0);
    assert.equal(w.meta('Fresh').tm_duration, 0);
    assert.deepEqual(c.canvas_config, base.canvas_config);
    const raw = fs.readFileSync(w.mainFile('Fresh'), 'utf8');
    if (style === 'mac') assert.equal(fs.readFileSync(w.file('template-2.tmp', 'Fresh'), 'utf8'), raw);
    assert.equal(fs.readdirSync(w.dir('Fresh')).some(f => f.endsWith('.mcpbak')), false);
  });

  test('add_video places a clip with its real size, length and settings', async t => {
    const w = await setup(t, { style });
    const before = w.content();
    const r = await w.call('add_video', { draft, file: media.video, atSec: 3, srcStartSec: 1, speed: 2, scale: 0.5, posX: 0.25, posY: -0.5, rotation: 90, opacity: 0.8, volume: 0.3 });
    const after = await w.save(), seg = findSegment(after, r.segmentId), mat = findMaterial(after, seg.material_id);
    assertOnlyAdded(before, after);
    assertOwnExtras(before, after, seg, ['speeds', 'canvases']);
    assert.ok(after.tracks[0].segments.includes(seg));
    // 3 s of source left after the in-point, played at double speed
    assert.deepEqual(seg.target_timerange, { start: 3 * US, duration: 1.5 * US });
    assert.deepEqual(seg.source_timerange, { start: 1 * US, duration: 3 * US });
    assert.deepEqual(seg.clip, { alpha: 0.8, flip: { horizontal: false, vertical: false }, rotation: 90, scale: { x: 0.5, y: 0.5 }, transform: { x: 0.25, y: -0.5 } });
    assert.equal(seg.volume, 0.3);
    assert.equal(seg.speed, 2);
    assert.equal(findMaterial(after, seg.extra_material_refs[0]).speed, 2);
    assert.equal(seg.render_index, 4);
    assert.deepEqual([mat.type, mat.path, mat.material_name, mat.width, mat.height, mat.duration, mat.local_material_id], ['video', media.video, 'test clip.mp4', 320, 180, 4 * US, '']);
    assert.equal(after.duration, 4.5 * US);
  });

  test('add_image places a still for 5 s unless told otherwise', async t => {
    const w = await setup(t, { style });
    const before = w.content();
    const a = await w.call('add_image', { draft, file: media.image, atSec: 3 });
    const b = await w.call('add_image', { draft, file: media.image, atSec: 8, durSec: 1.5, trackRenderIndex: 7 });
    const after = await w.save(), seg = findSegment(after, a.segmentId), mat = findMaterial(after, seg.material_id);
    assertOnlyAdded(before, after);
    assertOwnExtras(before, after, seg, ['speeds', 'canvases']);
    assert.deepEqual(seg.target_timerange, { start: 3 * US, duration: 5 * US });
    assert.deepEqual([mat.type, mat.path, mat.width, mat.height], ['photo', media.image, 64, 48]);
    assert.ok(after.materials.videos.includes(mat), 'CapCut keeps images with the videos');
    assert.equal(findSegment(after, b.segmentId).track_render_index, 7);
    assert.equal(after.duration, 9.5 * US);
  });

  test('add_audio places a sound on the audio track without picture settings or the old song ID', async t => {
    const w = await setup(t, { style });
    const before = w.content();
    const r = await w.call('add_audio', { draft, file: media.audio, atSec: 3, volume: 0.5 });
    const after = await w.save(), seg = findSegment(after, r.segmentId), mat = findMaterial(after, seg.material_id);
    assertOnlyAdded(before, after);
    assertOwnExtras(before, after, seg, ['speeds', 'beats']);
    assert.ok(after.tracks[1].segments.includes(seg));
    assert.deepEqual(seg.target_timerange, { start: 3 * US, duration: 3 * US });
    assert.equal(seg.clip, null);
    assert.equal(seg.volume, 0.5);
    assert.deepEqual([mat.type, mat.path, mat.name, mat.duration, mat.music_id], ['extract_music', media.audio, 'tone.wav', 3 * US, '']);
    assert.ok(after.materials.audios.includes(mat));
  });

  test('add_text writes the words, colour and size', async t => {
    const w = await setup(t, { style });
    const before = w.content();
    const a = await w.call('add_text', { draft, text: 'New title', atSec: 2, durSec: 1.5, color: '#ff0000', fontSize: 20, posY: -0.4 });
    const b = await w.call('add_text', { draft, text: 'Plain', atSec: 4 });
    const after = await w.save(), seg = findSegment(after, a.segmentId), plain = findSegment(after, b.segmentId);
    assertOnlyAdded(before, after);
    assertOwnExtras(before, after, seg, ['material_animations']);
    assert.ok(after.tracks[2].segments.includes(seg));
    assert.deepEqual(seg.target_timerange, { start: 2 * US, duration: 1.5 * US });
    assert.equal(seg.clip.transform.y, -0.4);
    assert.deepEqual(JSON.parse(findMaterial(after, seg.material_id).content), { text: 'New title', styles: [{ range: [0, 9], size: 20, bold: true, fill: { content: { solid: { color: [1, 0, 0] } } } }] });
    assert.equal(plain.target_timerange.duration, 3 * US);
    assert.equal(JSON.parse(findMaterial(after, plain.material_id).content).styles[0].size, 12);
  });

  test('add_track adds an empty named track that clips can be put on', async t => {
    const w = await setup(t, { style });
    const before = w.content();
    for (const [i, type] of ['video', 'audio', 'text', 'sticker'].entries()) assert.deepEqual(await w.call('add_track', { draft, type, name: `My ${type}` }), { trackIndex: 3 + i });
    assert.deepEqual(await w.call('add_track', { draft }), { trackIndex: 7 });
    const r = await w.call('add_video', { draft, file: media.video, atSec: 0, trackIndex: 3 });
    const after = await w.save();
    assert.deepEqual(after.tracks.slice(0, 3), before.tracks);
    assert.deepEqual(after.tracks.slice(3).map(x => [x.type, x.name, x.segments.map(s => s.id)]), [
      ['video', 'My video', [r.segmentId]], ['audio', 'My audio', []], ['text', 'My text', []], ['sticker', 'My sticker', []], ['video', 'video track', []],
    ]);
    assert.equal(new Set(after.tracks.map(x => x.id)).size, 8);
  });

  test('move_segment changes the start time, and the track when asked', async t => {
    const w = await setup(t, { style });
    const expected = w.content();
    await w.call('add_track', { draft, type: 'video' });
    assert.deepEqual(await w.call('move_segment', { draft, segmentId: 'SEG-IMAGE', atSec: 5, trackIndex: 3 }), { segmentId: 'SEG-IMAGE', atSec: 5, durSec: 1 });
    await w.call('move_segment', { draft, segmentId: 'SEG-TEXT', atSec: 1.25 });
    const after = await w.save();
    const [image] = expected.tracks[0].segments.splice(1, 1);
    image.target_timerange.start = 5 * US;
    expected.tracks[2].segments[0].target_timerange.start = 1.25 * US;
    expected.duration = 6 * US;
    expected.tracks.push({ ...after.tracks[3], segments: [image] });
    assert.deepEqual(after, expected);
  });

  test('trim_segment changes start, length and in-point', async t => {
    const w = await setup(t, { style });
    const expected = w.content();
    await w.call('trim_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 0.5, durSec: 1, srcStartSec: 2 });
    await w.call('trim_segment', { draft, segmentId: 'SEG-TEXT', durSec: 4 });
    const after = await w.save();
    Object.assign(expected.tracks[0].segments[0], { target_timerange: { start: 0.5 * US, duration: 1 * US }, source_timerange: { start: 2 * US, duration: 1 * US } });
    expected.tracks[2].segments[0].target_timerange.duration = 4 * US;
    expected.duration = 4.5 * US;
    assert.deepEqual(after, expected);
  });

  test('trim and split use the right amount of source on a sped-up clip', async t => {
    const w = await setup(t, { style });
    const { segmentId } = await w.call('add_video', { draft, file: media.video, atSec: 4, speed: 2 });
    await w.call('trim_segment', { draft, segmentId, durSec: 1.5 });
    const { right } = await w.call('split_segment', { draft, segmentId, atSec: 4.5 });
    const after = await w.save();
    assert.deepEqual(findSegment(after, segmentId).source_timerange, { start: 0, duration: 1 * US });
    assert.deepEqual(findSegment(after, right).source_timerange, { start: 1 * US, duration: 2 * US });
    assert.deepEqual(findSegment(after, right).target_timerange, { start: 4.5 * US, duration: 1 * US });
  });

  test('split_segment makes two clips that continue each other and share no extras', async t => {
    const w = await setup(t, { style });
    const before = w.content();
    const r = await w.call('split_segment', { draft, segmentId: 'SEG-VIDEO', atSec: 0.75 });
    assert.equal(r.left, 'SEG-VIDEO');
    const after = await w.save(), left = findSegment(after, r.left), right = findSegment(after, r.right), was = findSegment(before, 'SEG-VIDEO');
    assert.deepEqual(left, { ...was, target_timerange: { start: 0, duration: 0.75 * US }, source_timerange: { start: 0.5 * US, duration: 0.75 * US } });
    assert.deepEqual(right, { ...was, id: r.right, extra_material_refs: right.extra_material_refs, render_index: 4,
      target_timerange: { start: 0.75 * US, duration: 1.25 * US }, source_timerange: { start: 1.25 * US, duration: 1.25 * US } });
    assertOwnExtras(before, after, right, ['speeds', 'canvases']);
    assert.equal(after.duration, before.duration);
    assert.deepEqual(after.tracks.slice(1), before.tracks.slice(1));
  });

  test('delete_segment removes one clip and shortens the project', async t => {
    const w = await setup(t, { style });
    const before = w.content();
    await w.call('delete_segment', { draft, segmentId: 'SEG-AUDIO' });
    assert.deepEqual(await w.call('delete_segment', { draft, segmentId: 'SEG-IMAGE' }), { deleted: 'SEG-IMAGE' });
    const after = await w.save();
    assert.deepEqual(segmentsOf(after), segmentsOf(before).filter(s => ['SEG-VIDEO', 'SEG-TEXT'].includes(s.id)));
    assert.equal(after.duration, 2 * US);
  });

  test('set_props changes only the named settings', async t => {
    const w = await setup(t, { style });
    const expected = w.content();
    const r = await w.call('set_props', { draft, segmentId: 'SEG-VIDEO', scaleX: 1.5, scaleY: 0.75, posX: 0.1, posY: 0.2, rotation: 45, opacity: 0.5, volume: 0, visible: false, speed: 0.5 });
    assert.deepEqual(r.applied.sort(), ['opacity', 'posX', 'posY', 'rotation', 'scaleX', 'scaleY', 'speed', 'visible', 'volume']);
    await w.call('set_props', { draft, segmentId: 'SEG-TEXT', scale: 2 });
    await w.call('set_props', { draft, segmentId: 'SEG-AUDIO', volume: 0.2, scale: 3 });
    const after = await w.save();
    Object.assign(expected.tracks[0].segments[0], {
      clip: { alpha: 0.5, flip: { horizontal: false, vertical: false }, rotation: 45, scale: { x: 1.5, y: 0.75 }, transform: { x: 0.1, y: 0.2 } },
      volume: 0, visible: false, speed: 0.5, target_timerange: { start: 0, duration: 4 * US },
    });
    expected.materials.speeds[0].speed = 0.5;
    expected.tracks[2].segments[0].clip.scale = { x: 2, y: 2 };
    expected.tracks[1].segments[0].volume = 0.2;   // a sound has no picture to scale
    expected.duration = 4 * US;
    assert.deepEqual(after, expected);
  });

  test('raw_patch merges objects and replaces lists', async t => {
    const w = await setup(t, { style });
    const expected = w.content();
    await w.call('raw_patch', { draft, patch: { canvas_config: { width: 720 }, future_setting: { nested: [9] }, added: { a: 1 } } });
    const after = await w.save();
    expected.canvas_config.width = 720; expected.future_setting.nested = [9]; expected.added = { a: 1 };
    assert.deepEqual(after, expected);
  });

  test('validate passes a good project and names each kind of problem', async t => {
    const w = await setup(t, { style });
    assert.deepEqual(await w.call('validate', { draft }), { ok: true, issues: [], warnings: [] });
    const c = w.content();
    c.materials.videos[0].path = '/nowhere/gone.mp4';
    c.materials.beats[0].id = 'SPEED-AUDIO';
    c.tracks[0].segments[1].render_index = 0;
    await w.call('raw_patch', { draft, patch: { materials: c.materials, tracks: c.tracks } });
    const warned = await w.call('validate', { draft });
    assert.deepEqual(warned.issues, ['1 duplicate material id(s)', 'missing media file: /nowhere/gone.mp4']);
    assert.equal(warned.warnings.length, 1);
    await w.call('move_segment', { draft, segmentId: 'SEG-IMAGE', atSec: 1 });
    const broken = await w.call('validate', { draft });
    assert.equal(broken.ok, false);
    assert.equal(broken.issues.filter(i => /overlapping segment\(s\) on a single track|share a render_index/.test(i)).length, 2);
  });

  test('edits stay in memory until save, and discard drops them', async t => {
    const w = await setup(t, { style });
    const disk = w.disk();
    await w.call('delete_segment', { draft, segmentId: 'SEG-VIDEO' });
    assert.deepEqual(w.disk(), disk);
    assert.deepEqual(await w.call('discard', { draft }), { discarded: draft });
    assert.deepEqual(await w.save(), sampleContent(media));
  });

  test('bad input is refused and changes nothing', async t => {
    const w = await setup(t, { style });
    const at = { draft, atSec: 0 }, seg = { draft, segmentId: 'SEG-VIDEO' };
    for (const kind of ['video', 'image', 'audio']) {
      await w.refuses(`add_${kind}`, { ...at, file: '/nowhere/gone.bin' }, /file not found/);
      await w.refuses(`add_${kind}`, { ...at, file: media[kind], trackIndex: 99 }, /no track at index 99/);
      await w.refuses(`add_${kind}`, { ...at, file: media[kind], durSec: 0 }, /must be positive/);
      await w.refuses(`add_${kind}`, { draft, atSec: -1, file: media[kind] }, /negative/);
    }
    await w.refuses('add_text', { ...at, text: 'x', trackIndex: 99 }, /no track at index 99/);
    await w.refuses('add_text', { ...at, text: 'x', durSec: -1 }, /negative/);
    await w.refuses('add_track', { draft, type: 'hologram' }, /type/);
    await w.refuses('move_segment', { ...seg, atSec: 9, trackIndex: 99 }, /no track at index 99/);
    await w.refuses('move_segment', { ...seg, atSec: -1 }, /negative/);
    await w.refuses('trim_segment', { ...seg, atSec: 1, durSec: 0 }, /must be positive/);
    for (const atSec of [0, 2, 9]) await w.refuses('split_segment', { ...seg, atSec }, /inside the segment/);
    for (const speed of [0, -1]) await w.refuses('set_props', { ...seg, volume: 0, speed }, /speed must be positive/);
    for (const [tool, extra] of [['move_segment', { atSec: 1 }], ['trim_segment', {}], ['split_segment', { atSec: 1 }], ['delete_segment', {}], ['set_props', {}]]) {
      await w.refuses(tool, { draft, segmentId: 'NOPE', ...extra }, /segment not found/);
    }
    assert.deepEqual(await w.save(), sampleContent(media), 'a refused edit left something behind');
  });

  test('a project with nothing to copy from borrows from the template project', async t => {
    const w = await setup(t, { style, templateDraft: 'Sample' });
    w.add('Blank', blankContent());
    const ids = [
      await w.call('add_video', { draft: 'Blank', file: media.video, atSec: 0 }), await w.call('add_image', { draft: 'Blank', file: media.image, atSec: 4 }),
      await w.call('add_audio', { draft: 'Blank', file: media.audio, atSec: 0 }), await w.call('add_text', { draft: 'Blank', text: 'Hi', atSec: 0 }),
    ].map(r => r.segmentId);
    await w.call('save', { draft: 'Blank' });
    assert.deepEqual(w.content('Blank').tracks.map(x => [x.type, x.segments.map(s => s.id)]), [['video', ids.slice(0, 2)], ['audio', [ids[2]]], ['text', [ids[3]]]]);
  });

  test('without a template project, adding clips to a blank project explains what is needed', async t => {
    const w = await setup(t, { style });
    w.add('Blank', blankContent());
    await w.refuses('add_video', { draft: 'Blank', file: media.video, atSec: 0 }, /CAPCUT_TEMPLATE_DRAFT/);
    await w.refuses('add_text', { draft: 'Blank', text: 'Hi', atSec: 0 }, /CAPCUT_TEMPLATE_DRAFT/);
  });
});
