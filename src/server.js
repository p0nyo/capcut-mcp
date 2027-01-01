#!/usr/bin/env node
// capcut-mcp: MCP stdio server exposing CapCut draft-editing tools.
// Editing tools accumulate in an in-memory session (open -> edit -> edit -> save);
// nothing touches disk until capcut_save. All times are in SECONDS at the tool boundary.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import fs from 'fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'path';
import { CapCutDraft, KEYFRAME_PROPERTIES, MAX_KEYFRAMES, ASSET_TYPES as USED_TYPES, usedAssets, usedAnimations, cloneDraft, listBackups, restoreBackup, listDrafts, listTimelines, resolveTimeline, DRAFTS_DIR, CANVAS_PRESETS, capcutRunning } from './core.js';
import { findWithCandidates, planRelink, applyPlan, SEARCH_CAPS } from './media.js';
import { resolveFont } from './fonts.js';
import { blendModes, findBlendMode, blendNames } from './blend.js';
import { findMaskShape, MASK_SHAPE_NAMES } from './mask.js';
import { SHAPE_NAMES } from './shapes.js';
import { normalizeStyle, normalizeRangeStyle } from './textstyle.js';
import { loadPreset, savePreset, listPresets, deletePreset, checkName } from './textpresets.js';
import { readSrtFile, parseSrt, wrapText, formatSrt, cleanForSrt, writeSrtFile, MAX_REPORTED, MAX_PROBLEMS, MAX_CUES, MAX_SRT_BYTES, MAX_LANES } from './captions.js';
import { clipAudioSource, clipFacts, transcribeRange, transcribeClip, groupWords, wordCues, LINE_GAP_US, GROUP_DEFAULTS, MAX_AUDIO_SEC } from './transcribe.js';
import { installModel, MODELS } from './modelinstall.js';
import { restrictedReason, paramsOfMaterial, personTargetReason } from './effects.js';
import { projectAssets, projectFill, folderFill, textEffectMaterial } from './textfx.js';
import { cloneReason, paramDefs } from './voicefx.js';
import { findSource, ADJUSTS, isAdjustMaterial } from './adjust.js';
import { matchColor } from './colormatch.js';
import { HSL_BANDS } from './hsl.js';
import { projectAssetReport } from './availability.js';
import { searchAssets, cleanupNow, localAsset, findAnimation, findEffect, findFilter, findTextEffect, findVoiceEffect, voiceImitates, TYPES as ASSET_TYPES, findSticker, localSticker, searchAudio, findAudio, checkAsset } from './catalogue.js';
import { stickersNamed } from './stickers.js';
import { beatsInFile, BEATS } from './beats.js';
import { scenesInFile, SCENES } from './scenes.js';
import { inspectMedia, FOOTAGE } from './footage.js';
import { REFRAME, SAMPLE_LIMITS } from './reframe.js';
import { TRACK } from './track.js';
import { makePreview, PREVIEW } from './preview.js';
import { createTimeline, duplicateTimeline, renameTimeline, reorderTimelines, undoTimelineChange } from './timelines.js';
import { silencesInFile, isFiller, PAUSES } from './pauses.js';
import { TRANSCRIPT, layoutSignature, parseWordIds, planCuts, passagesOf, remember, recall } from './transcript.js';

const US = 1e6;
const open = new Map();                       // project + timeline -> live CapCutDraft (unsaved edits)
const keyOf = (name, timeline) => `${name}\0${resolveTimeline(name, timeline).key}`;   // name and ID of one timeline share a session
// compoundId (CC-026): a tool call that names a compound clip runs with that id in `inside`; get() and view() then hand the tool the session as seen from inside the compound clip
const inside = new AsyncLocalStorage();
const scoped = d => { const id = inside.getStore(); return id ? d.scope(id) : d; };
const get = (name, timeline) => { const k = keyOf(name, timeline); if (!open.has(k)) open.set(k, new CapCutDraft(name, timeline)); return scoped(open.get(k)); };
// every tool that changes session content goes through this, so undo can step back over it (a failed edit is rolled back, no step)
const edit = (a, label, fn) => { const d = get(a.draft, a.timeline); return d.edit(label, () => fn(d)); };
const tlArg = { timeline: z.string().optional().describe('timeline name or ID; default is the main timeline (see capcut_list_timelines). Duplicate names need the ID') };
const ok = obj => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });
const err = e => ({ content: [{ type: 'text', text: 'ERROR: ' + (e && e.message || e) }], isError: true });
const wrap = fn => async (a) => { try { return ok(await fn(a)); } catch (e) { return err(e); } };
const sec = v => { if (v < 0) throw new Error('times cannot be negative'); if (v == null) return undefined; const u = Math.round(v * US); if (!Number.isSafeInteger(u)) throw new Error('that time is out of range'); return u; };

// media-placement option shape shared by add_video/image/audio
const placeOpts = {
  atSec: z.number().describe('start time on the timeline, seconds'),
  durSec: z.number().optional().describe('duration (default: full media length)'),
  srcStartSec: z.number().optional().describe('in-point inside the source file, seconds'),
  trackIndex: z.number().int().optional().describe('target track (index in the tracks list); a new track is made if omitted'),
  trackRenderIndex: z.number().int().optional().describe('layer order; higher = on top'),
  scale: z.number().optional(), posX: z.number().optional(), posY: z.number().optional(),
  rotation: z.number().optional(), opacity: z.number().optional(), volume: z.number().optional(), speed: z.number().optional(),
};
const optsFrom = a => ({ atUs: sec(a.atSec), durUs: sec(a.durSec), srcStartUs: sec(a.srcStartSec),
  trackIndex: a.trackIndex, trackRenderIndex: a.trackRenderIndex, scale: a.scale, posX: a.posX, posY: a.posY,
  rotation: a.rotation, opacity: a.opacity, volume: a.volume, speed: a.speed });

const s = new McpServer({ name: 'capcut', version: '0.1.0' });

// compoundId (CC-026): offered on every tool that takes a timeline, so it is never silently ignored; only the tools listed here act inside a
// compound clip (they work on one timeline's content alone), the others refuse. Done here once, not tool by tool.
const COMPOUND_TOOLS = new Set(['read_timeline', 'read_segment', 'move_segment', 'trim_segment', 'split_segment', 'delete_segment', 'ripple_delete', 'insert_gap', 'close_gaps',
  'set_props', 'set_fade', 'set_volume', 'edit_text', 'replace_text', 'style_text', 'set_blend', 'set_mask', 'set_chroma_key', 'set_speed_curve', 'set_animation', 'clear_animation',
  'update_effect', 'remove_effect', 'set_filter', 'remove_filter', 'adjust', 'set_keyframes', 'clear_keyframes', 'add_track', 'set_track', 'move_track', 'delete_track', 'group_segments', 'ungroup_segments'].map(n => 'capcut_' + n));
const compoundArg = { compoundId: z.string().optional().describe('work inside a compound clip: its id, or the id of the clip that uses it (see capcut_read_compound); times are then the compound clip\'s own, starting at 0. Only some tools accept it (see the README); the others refuse') };
const registerTool = s.tool.bind(s);
s.tool = (name, desc, schema, handler) => {
  if (!schema || !schema.timeline || name.endsWith('_compound')) return registerTool(name, desc, schema, handler);
  return registerTool(name, desc, { ...schema, ...compoundArg }, (a, ...rest) => {
    if (a.compoundId === undefined) return handler(a, ...rest);
    if (!COMPOUND_TOOLS.has(name)) return err(new Error(`${name} cannot work inside a compound clip (compoundId). Tools that can: ${[...COMPOUND_TOOLS].join(', ')}`));
    if (typeof a.compoundId !== 'string' || !a.compoundId.trim()) return err(new Error('compoundId must be a non-empty string'));
    return inside.run(a.compoundId, () => handler(a, ...rest));
  });
};

s.tool('capcut_list_drafts', `List CapCut drafts in ${DRAFTS_DIR} with duration and lock status.`, {}, wrap(async () => ({ draftsDir: DRAFTS_DIR, drafts: listDrafts() })));

s.tool('capcut_search_assets', `Search names and IDs of the effects, transitions, filters, text effects, text templates, masks, songs (and a few more kinds) CapCut has cached on this computer. Read-only, offline: it only sees what CapCut has downloaded a list of, not the whole online library. Types: ${ASSET_TYPES.join(', ')}. Matches are case-insensitive; an exact ID, then exact name, name start, word start, and any part of a name rank in that order. Returns id, resourceId, name, type, category, isPro (null when the data does not say), downloaded (is the asset folder already in CapCut's cache; null for songs) and which catalogue it came from.`,
  { query: z.string().optional().describe('text to look for in names, or an ID; may be empty when type is given'), type: z.enum(ASSET_TYPES).optional().describe('only this kind of asset'),
    limit: z.number().int().min(1).max(100).optional().describe('how many results, default 20, at most 100') },
  wrap(async ({ query, type, limit }) => searchAssets({ query, type, limit })));

s.tool('capcut_check_asset', 'Is one library asset usable on this computer (CC-012)? assetId: an id as capcut_search_assets shows it (id or resourceId; a song id works too); type narrows it. status: "downloaded" (its folder is in CapCut\'s cache, or a song\'s file is in its music cache), "not_downloaded" (in the catalogue, not on this computer), "pro" (the catalogue marks it as needing CapCut Pro; downloaded says whether it is here) or "unknown" (neither in the cached catalogue nor in CapCut\'s cache: it may still exist online). "ambiguous" when the id belongs to several kinds of asset with different states (see matches). Read-only and offline: nothing is downloaded, and nothing gets around Pro. Only asset fields are returned. capcut_validate runs the same check on a project.',
  { assetId: z.string().describe('the asset id'), type: z.enum(ASSET_TYPES).optional().describe('only this kind of asset') },
  wrap(async ({ assetId, type }) => checkAsset(assetId, { type })));

s.tool('capcut_search_audio', 'Search the songs and sounds CapCut has cached on this computer (CC-107). Read-only, offline: only what CapCut has listed, not its whole online library. query matches a name, an ID or an artist (case-insensitive; exact ID, exact name, name start, word start, part of a name, artist, in that order). kind: song, sound or any (default). downloadedOnly: only those whose file is already on this computer (found through CapCut\'s music cache list; nothing is downloaded). Each result has id, name, kind, artist, durationSec (whole seconds), genres, downloaded (true or false) and licence: isPro (CapCut Pro), paidType, isCommerce and commercialScope as the catalogue holds them, with a note. The catalogue has no field for song versus sound effect: kind is our reading of its tag, genres and length (UNVERIFIED). The licence fields are shown, not interpreted, and say nothing about whether the music is safe to post.',
  { query: z.string().optional().describe('name, ID or artist; may be empty when kind or downloadedOnly is given'), kind: z.enum(['song', 'sound', 'any']).optional().describe('default any'),
    downloadedOnly: z.boolean().optional().describe('only items whose file is already on this computer'), limit: z.number().int().min(1).max(100).optional().describe('default 20, at most 100') },
  wrap(async ({ query, kind, downloadedOnly, limit }) => searchAudio({ query, kind, downloadedOnly, limit })));

s.tool('capcut_add_library_audio', 'Put a song or sound of CapCut\'s own library, already downloaded on this computer, on an audio track (CC-107). asset: an id or exact name from capcut_search_audio (an ambiguous name lists the ids; kind narrows it). Nothing is downloaded: an item whose file is not in CapCut\'s music cache is refused. The clip is built like the audio clips of add_audio (atSec, durSec, srcStartSec, trackIndex, volume, speed), and the material is written the way CapCut writes library music (type music with music_id for a song, type sound with effect_id for a sound effect, the file in CapCut\'s music cache). The answer repeats the licence fields (see capcut_search_audio) and warns for a Pro item. dryRun: true shows what would be added and changes nothing. Session edit: capcut_save keeps it, capcut_undo steps back. UNVERIFIED in CapCut: that it opens and plays, and that a library item written like this is not flagged or asked to download again.',
  { draft: z.string(), ...tlArg, asset: z.string().describe('song or sound id, or exact name'), kind: z.enum(['song', 'sound', 'any']).optional().describe('narrows a name that fits both'),
    atSec: z.number(), durSec: z.number().optional().describe('default: the whole file'), srcStartSec: z.number().optional(), trackIndex: z.number().int().optional().describe('an audio track (index in the tracks list); default: the first audio track, or a new one'),
    trackRenderIndex: z.number().int().optional(), volume: z.number().optional(), speed: z.number().optional(), dryRun: z.boolean().optional() },
  wrap(async a => {
    if (typeof a.asset !== 'string' || !a.asset.trim()) throw new Error('asset must be a song or sound id or name');
    const r = await findAudio(a.asset, a.kind);
    if (r.ambiguous) throw new Error(`"${a.asset}" fits several: ${r.ambiguous.map(x => `${x.id} (${x.name}${x.artist ? ', ' + x.artist : ''}, ${x.kind})`).join('; ')}. Give the id`);
    if (!r.found) throw new Error(`no song or sound "${a.asset}" in the catalogue (capcut_search_audio shows what CapCut has cached; browse the category in CapCut to add more)`);
    const f = r.found, warnings = [];
    if (!f.downloaded) throw new Error(`"${f.name}" (${f.id}) is not downloaded: its file is not in CapCut's music cache. Download it in CapCut first; nothing is downloaded here`);
    if (f.licence.isPro) warnings.push('this item is marked Pro (paid_type subscribe): CapCut may require a subscription to export it');
    if (f.licence.isPro == null) warnings.push('the catalogue does not say whether this item is free or Pro');
    if (f.licence.isCommerce == null) warnings.push('the catalogue holds no commercial-use flag for this item');
    warnings.push('UNVERIFIED in CapCut: that this clip opens and plays, and that the licence flags mean what they seem to; nothing here says the music is safe to post');
    const o = optsFrom(a), library = { type: f.kind === 'sound' ? 'sound' : 'music', id: f.id, name: f.name, path: f.writtenPath };
    const item = { id: f.id, name: f.name, kind: f.kind, ...(f.artist && { artist: f.artist }), licence: f.licence };
    if (a.dryRun) { view(a.draft, a.timeline); return withWarnings({ draft: a.draft, dryRun: true, wouldAdd: item, atSec: a.atSec, note: 'nothing was changed' }, warnings); }
    const out = edit(a, 'add_library_audio', d => d.addLibraryAudio(f.file, library, o));
    const trackIndex = view(a.draft, a.timeline).d.content.tracks.findIndex(t => (t.segments || []).some(x => x.id === out.segmentId));
    return withWarnings({ draft: a.draft, segmentId: out.segmentId, trackIndex, startSec: a.atSec, endSec: out.endUs / US, asset: item }, warnings);
  }));

// Reading never opens a session or changes anything. If a session for this project and timeline holds unsaved edits,
// the read comes from it and says so; otherwise it comes from disk, so it also sees changes made outside.
const view = (draft, timeline) => {
  const live = open.get(keyOf(draft, timeline));
  return live && live.hasUnsavedEdits() ? { d: scoped(live), unsaved: true } : { d: scoped(new CapCutDraft(draft, timeline)), unsaved: false };
};
const UNSAVED_NOTE = 'This shows unsaved edits from the current session; call capcut_save to keep them or capcut_discard to drop them.';

s.tool('capcut_read_timeline', 'Read a draft: canvas, fps, tracks and every segment (id, media, times, layer). Read-only. Includes unsaved session edits (unsavedEdits: true). detail "summary" (default) adds only what is set: text, speed, volume, keyframe count, notable extras. detail "full" lists everything for every clip; use capcut_read_segment for one clip.',
  { draft: z.string(), ...tlArg, detail: z.enum(['summary', 'full']).optional() },
  wrap(async ({ draft, timeline, detail }) => { const { d, unsaved } = view(draft, timeline); const r = d.timeline({ detail }); return unsaved ? { ...r, unsavedEdits: true, unsavedNote: UNSAVED_NOTE } : r; }));

s.tool('capcut_read_compound', 'Read compound clips (CC-026). Without compoundId: lists the compound clips of the timeline (compoundId, name, length, number of inner tracks and clips, and the clips that use each). With compoundId (a compound id from that list, or the id of a clip that uses it): the inner timeline, read like capcut_read_timeline (ids, times starting at 0, tracks), plus the compound\'s entry. Pass the same compoundId to the editing tools listed in the README to edit inside it; an inner edit that changes the inner length does not change the compound clip\'s own length. Read-only; includes unsaved session edits. A compound clip inside another compound clip is not supported.',
  { draft: z.string(), ...tlArg, compoundId: z.string().optional().describe('which compound clip; omit to list them') },
  wrap(async ({ draft, timeline, compoundId }) => { const { d, unsaved } = view(draft, timeline); const r = d.readCompound(compoundId); return unsaved ? { ...r, unsavedEdits: true, unsavedNote: UNSAVED_NOTE } : r; }));

s.tool('capcut_create_compound', 'Group clips into one compound clip (CC-026). segmentIds: clips of one timeline, on any tracks (video, audio, text, sticker). They move into an inner timeline with their times shifted so the earliest starts at 0; the compound clip is put on a video track at the earliest start with the length of the whole span (the first chosen clip\'s track if it is a video track and free, else the first free video track, else a new one). Media and extras (effects, animations, fades...) move with the clips; the tracks the clips left stay, empty, so capcut_break_compound can put them back. name defaults to "Compound clipN". Refused with nothing changed: a missing or repeated id, a compound clip or grouped clip in the selection (compound inside compound is out of scope; ungroup first), clips with keyframe_refs, track types other than video/audio/text/sticker, and a clip whose media or extra is also used by a clip outside the selection (it would have to be shared; copy it first). dryRun: true shows the result and changes nothing. Session edit: capcut_save keeps it, capcut_undo steps back. UNVERIFIED in CapCut: that a compound clip made here opens and plays; its shape is copied from compound clips CapCut wrote (read only), but none made here has been opened in CapCut. The preview picture and CapCut\'s sub-draft folder files are not written.',
  { draft: z.string(), ...tlArg, segmentIds: z.array(z.string()).min(1), name: z.string().optional(), dryRun: z.boolean().optional() },
  wrap(async a => {
    if (a.dryRun) { const probe = new CapCutDraft(a.draft, a.timeline); const live = view(a.draft, a.timeline).d; probe.content = JSON.parse(JSON.stringify(live.content)); return { draft: a.draft, dryRun: true, would: probe.createCompound(a.segmentIds, { name: a.name }), note: 'nothing was changed' }; }
    return { draft: a.draft, ...edit(a, 'create_compound', d => d.createCompound(a.segmentIds, { name: a.name })) };
  }));

s.tool('capcut_break_compound', 'Break a compound clip apart again (CC-026): its clips go back to the timeline with their times shifted back (inner time 0 = the compound clip\'s start), on their original tracks where those are free (same track id, then the compound clip\'s own track), otherwise on new tracks. Their media and extras come back with them and the compound clip is removed. capcut_create_compound followed by this gives the same clip times, tracks and material references. EXACT ONLY: it is refused, with nothing changed, when the compound clip itself carries anything that would be lost: a trim (source range not the whole inside), a speed other than 1, a changed scale, position, rotation, opacity, flip, volume, hidden or reversed, keyframes, effects/animations/filters/masks on it, or a compound record used by two clips. Undo those on the clip first, or delete it. Also refused: a compound clip holding another compound clip or grouped clips. A warning is given when the inner canvas or fps differs from the timeline\'s. dryRun: true shows what would come back and changes nothing. Session edit: capcut_save keeps it, capcut_undo steps back. UNVERIFIED in CapCut: breaking a compound clip that CapCut itself made (the shape is read from real files, but nothing was opened in CapCut).',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the compound clip (see capcut_read_compound, usedBy)'), dryRun: z.boolean().optional() },
  wrap(async a => {
    if (a.dryRun) { const probe = new CapCutDraft(a.draft, a.timeline); const live = view(a.draft, a.timeline).d; probe.content = JSON.parse(JSON.stringify(live.content)); return { draft: a.draft, dryRun: true, would: probe.breakCompound(a.segmentId), note: 'nothing was changed' }; }
    return { draft: a.draft, ...edit(a, 'break_compound', d => d.breakCompound(a.segmentId)) };
  }));

s.tool('capcut_read_segment', 'Read everything about one clip: times, track, media, speed, volume, transform, keyframes, text and style, and every extra (effects, animations, fades, masks ...; unknown kinds are listed by key and type). Read-only. Includes unsaved session edits (unsavedEdits: true).',
  { draft: z.string(), ...tlArg, segmentId: z.string() },
  wrap(async ({ draft, timeline, segmentId }) => { const { d, unsaved } = view(draft, timeline); const segment = d.segment(segmentId); return { draft, ...(d.tl.explicit && { timeline: { id: d.tl.id ?? d.content.id, name: d.tl.name ?? (d.content.name || draft), main: d.tl.main } }), ...(unsaved && { unsavedEdits: true, unsavedNote: UNSAVED_NOTE }), segment }; }));

const previewCommon = 'Rough preview (CC-008), NOT CapCut\'s renderer: a small ffmpeg picture drawn from the timeline to check cuts, order, timing and sound. Drawn: video and image clips in layer order with trim, constant speed, position, scale, rotation, flip, rectangular crop, opacity and normal blending; plain text (one style, stand-in font, approximate size and position; a box when ffmpeg has no drawtext or no font is found); audio (audio clips and video sound, volume, constant speed, fades; gaps are silent). Missing media is a grey box. Everything else is listed in the answer\'s notShown (effects, filters, transitions, animations, masks, chroma key, keyframes, speed curves, stickers, compound clips, adjustment layers, blend modes other than normal, exact fonts), each with clip ids; nothing is dropped silently. Read-only: nothing is written to the project, so it works while CapCut is open, and it includes unsaved session edits (unsavedEdits: true). The file goes to ~/.capcut-mcp/previews/ or outPath (an absolute path ending in the right extension in an existing folder outside every CapCut drafts folder; an existing file is never replaced, a numbered name is used instead). Position, scale, rotation and text size follow CapCut\'s stored values by inference and are UNVERIFIED against CapCut. Needs ffmpeg.';
s.tool('capcut_preview', `Make a low-resolution MP4 (15 fps, at most ${PREVIEW.maxWidth} px wide, with sound) of fromSec to toSec of the timeline. At most ${PREVIEW.maxSeconds} s and ${PREVIEW.maxVisual} picture clips at once; toSec past the end is cut to the end. The length is whole frames of 1/15 s (within one frame of the range). ` + previewCommon,
  { draft: z.string(), ...tlArg, fromSec: z.number().min(0), toSec: z.number().min(0), outPath: z.string().optional().describe('absolute path ending in .mp4'), width: z.number().int().min(PREVIEW.minWidth).max(PREVIEW.maxWidth).optional().describe(`picture width in pixels, default ${PREVIEW.defaultWidth}`) },
  wrap(async ({ draft, timeline, fromSec, toSec, outPath, width }) => { const { d, unsaved } = view(draft, timeline); const r = await makePreview(d.content, d.dir, { fromSec, toSec, outPath, width, draftName: draft, mode: 'video' }); return { draft, ...r, ...(unsaved && { unsavedEdits: true, unsavedNote: UNSAVED_NOTE }) }; }));

s.tool('capcut_preview_frame', 'Make one PNG still of the timeline at atSec (the frame that plays at that time; a time after the last frame of a clip shows nothing of it). ' + previewCommon,
  { draft: z.string(), ...tlArg, atSec: z.number().min(0), outPath: z.string().optional().describe('absolute path ending in .png'), width: z.number().int().min(PREVIEW.minWidth).max(PREVIEW.maxWidth).optional().describe(`picture width in pixels, default ${PREVIEW.defaultWidth}`) },
  wrap(async ({ draft, timeline, atSec, outPath, width }) => { const { d, unsaved } = view(draft, timeline); const r = await makePreview(d.content, d.dir, { atSec, outPath, width, draftName: draft, mode: 'frame' }); return { draft, ...r, ...(unsaved && { unsavedEdits: true, unsavedNote: UNSAVED_NOTE }) }; }));

s.tool('capcut_list_used_assets', `List the assets a project already uses, on every timeline unless one is named: effects, text effects, text bubbles, blend modes, text styles, shapes, stickers and sounds. Read-only; includes unsaved session edits. Types: ${USED_TYPES.join(', ')}; leave type out for all. The same asset used by several clips is listed once with a count (uses) and one place to copy it from (from: timeline, segmentId, asset). Pass those to capcut_copy_asset.`,
  { draft: z.string(), ...tlArg, type: z.enum(USED_TYPES).optional().describe('only this kind of asset'), limit: z.number().int().min(1).max(500).optional().describe('how many, default 50, at most 500') },
  wrap(async ({ draft, timeline, type, limit }) => {
    const asked = timeline && timeline.trim() ? [{ id: timeline }] : listTimelines(draft).timelines.filter(t => t.present).map(t => ({ id: t.id, name: t.name }));
    const groups = new Map(); let unsaved = false;
    for (const tl of asked) {
      const { d, unsaved: u } = view(draft, tl.id ?? undefined); unsaved ||= u;
      const info = { id: d.tl.id ?? d.content.id, name: d.tl.name ?? (d.content.name || draft), main: d.tl.main };
      for (const a of usedAssets(d.content)) {
        if (type && a.type !== type) continue;
        const { identity, id, segmentId, trackIndex, trackType, atSec, durSec, ...rest } = a;
        const here = { timeline: info.id, segmentId, asset: id };
        const g = groups.get(identity);
        if (g) { g.uses++; if (g.alsoUsedIn.length < 5) g.alsoUsedIn.push(here); }
        else groups.set(identity, { ...rest, uses: 1, from: { ...here, timelineName: info.name, track: trackIndex, trackType, atSec, durSec }, alsoUsedIn: [] });
      }
    }
    const all = [...groups.values()], max = limit ?? 50;
    return { draft, ...(unsaved && { unsavedEdits: true, unsavedNote: UNSAVED_NOTE }), total: all.length, ...(all.length > max && { truncated: true }), assets: all.slice(0, max) };
  }));

s.tool('capcut_copy_asset', 'Copy one asset of a clip (see capcut_list_used_assets) onto a clip of another project, or of the same one, with fresh ids for the copied materials. Session edit on the target (call capcut_save for toDraft); the source is only read and never changed. A text effect, text bubble or text style goes on a text clip, a blend mode on a video clip, a shape on a shape clip, a sound on an audio clip, a voice effect on any clip with sound (it replaces the clip\'s own; cloned, AI-converted, speaker and user-made voices are refused), another effect on a clip of the same track type; a clip already holding one of that kind has it replaced. A wrong match is refused. A sticker goes on a sticker clip that holds a sticker (UNVERIFIED in CapCut). The clip keeps its time and place; whole clips cannot be copied yet.',
  { fromDraft: z.string(), fromTimeline: z.string().optional().describe('timeline name or ID of the source; default is the main timeline'), fromSegment: z.string().describe('the clip that uses the asset'), asset: z.string().describe('the asset id from capcut_list_used_assets (from.asset)'),
    toDraft: z.string(), toTimeline: z.string().optional().describe('timeline name or ID of the target; default is the main timeline'), toSegment: z.string().describe('the clip that gets the asset') },
  wrap(async a => {
    const read = view(a.fromDraft, a.fromTimeline).d, warnings = [];
    const voice = (read.content.materials?.audio_effects || []).find(m => m?.id === a.asset);
    if (voice) {
      const { why, warning } = await voiceRefusal(voice, read.content, view(a.toDraft, a.toTimeline).d.content);
      if (why) throw refuseVoice(voice.name, why);
      if (warning) warnings.push(warning);
    }
    return withWarnings(edit({ draft: a.toDraft, timeline: a.toTimeline }, 'copy_asset', d => {
      const source = keyOf(a.fromDraft, a.fromTimeline) === keyOf(a.toDraft, a.toTimeline) ? d : read;   // one timeline: the target session itself, so "same clip" is caught
      return { draft: a.toDraft, ...d.copyAssetFrom(source, a.fromSegment, a.asset, a.toSegment) };
    }), warnings);
  }));

s.tool('capcut_copy_segments', 'Copy whole clips with everything they carry (speed, effects, animations, fades, masks, keyframes, text and its style), within one timeline or into another timeline or project. The earliest copied clip starts at atSec and the others keep their distance in time and their track layout (clips from several tracks go to several tracks, in order). atSec defaults to right after the end of the latest copied clip when copying within one timeline, and to 0 when copying elsewhere. Each source track goes to a track of the same type: within one timeline the same track when the span is free, otherwise a new track; into another timeline the first free track of that type, otherwise a new one. Nothing is ever put on top of an existing clip: with toTrackIndex (one source track only) a clash is refused instead of moved to a new track. The copy never shares anything with the original: the media material is cloned (same file path, new id, as CapCut does for a copy; no media file is copied) and so are all extras, with new ids, and keyframes get new ids. Not carried: group membership (copies are never grouped), the media list in draft_meta_info.json, track settings (a new track is plain). Refused with nothing changed: compound clips (CC-026), text templates, clip kinds not checked against real projects (video, image, audio, text, shape, video effect clips are supported), unknown segment ids, a time or track that does not fit. Session edit on the target (one undo step on toDraft; call capcut_save for it); the source is only read and never changed.',
  { fromDraft: z.string(), fromTimeline: z.string().optional().describe('timeline name or ID of the source; default is the main timeline'), segmentIds: z.array(z.string()).min(1).max(500),
    toDraft: z.string(), toTimeline: z.string().optional().describe('timeline name or ID of the target; default is the main timeline'),
    atSec: z.number().min(0).optional().describe('where the earliest copied clip starts; default: just after the selection (same timeline) or 0 (elsewhere)'),
    toTrackIndex: z.number().int().min(0).optional().describe('put the copies on this track of the target (needs clips from one track, same track type); refused if it would overlap') },
  wrap(async a => {
    const same = keyOf(a.fromDraft, a.fromTimeline) === keyOf(a.toDraft, a.toTimeline);
    const read = same ? null : view(a.fromDraft, a.fromTimeline).d;
    const warnings = await carriedVoiceWarnings((read || view(a.toDraft, a.toTimeline).d).content, a.segmentIds);
    return withWarnings(edit({ draft: a.toDraft, timeline: a.toTimeline }, 'copy_segments', d => ({ draft: a.toDraft, ...d.copySegmentsFrom(same ? d : read, a.segmentIds, { atUs: sec(a.atSec), toTrackIndex: a.toTrackIndex }) })), warnings);
  }));

s.tool('capcut_detach_audio', 'Put the sound of a video clip on an audio track and mute the video clip (CC-027). The new audio clip has the same position, length, source range, speed (a speed curve too), volume and volume keyframes, and the video clip\'s fade is copied. It goes on the first audio track that is free for that whole span, otherwise on a new audio track; it is never put on top of another clip. The video clip keeps its picture and its place (also in a group) and is muted the way CapCut mutes a clip: volume 0; its volume keyframes move to the audio clip. Not carried: beats, audio effects, channel mappings, loudness and vocal separation (a warning names them). Refused with nothing changed: a video without an audio stream (checked in the project and in the file), images, text, stickers, compound clips, reversed clips, clips on other kinds of track. A warning is given when an audio clip of the same file and source range already exists (detached before). The answer gives the new clip as segmentId. The audio material is built like capcut_add_audio builds one (type extract_music, path of the video file); no real CapCut example of a detached clip was available, so this is unconfirmed in CapCut. dryRun: true shows what would happen and changes nothing. Session edit: capcut_save keeps it, capcut_undo steps back.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the video clip (see capcut_read_timeline)'), dryRun: z.boolean().optional().describe('only report what would change') },
  wrap(async a => {
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.detachAudio(a.segmentId, { dryRun: true }) };
    return edit(a, 'detach_audio', d => ({ draft: a.draft, ...d.detachAudio(a.segmentId) }));
  }));

s.tool('capcut_reduce_noise', 'Reduce steady background noise (hiss, hum, fan, room noise) in ONE audio clip or video clip with sound (CC-106), locally with ffmpeg\'s FFT denoiser; CapCut\'s own AI voice enhancement is not used. A cleaned COPY of the whole source file is written into the project folder (Resources/mcp_denoise) and the clip is pointed at it; the original file is never changed. An audio clip gets a WAV; a video clip gets a MOV with the picture stream copied unchanged and the sound as PCM (no encoder delay, so sound and picture stay in step). Everything else about the clip stays (trim, speed, effects, keyframes, cut-out, stabilization), and other clips using the same file keep the original. strength 1-100 (default 50, roughly 10 to 30 dB less noise at 50 on made-up speech, about 5 dB at 1); running it again starts from the original, so it never stacks. restore: true points the clip back at the original. The noise is sampled from a pause without speech; without one the result is weaker and a warning says so. The answer gives the measured noise level before and after. The cleaned file is written immediately (not at save) and needs CapCut closed and enough free disk space; capcut_undo or capcut_discard restore the clip but leave the file, which a later run reuses. dryRun: true writes nothing and reports what would happen. Refused with nothing changed: no sound, images, text, compound or reversed clips, a missing file, files over 2 hours, video codecs a MOV cannot carry. A cloned project still points at the files of the project they were made in. Needs ffmpeg. UNVERIFIED in CapCut. Session edit: capcut_save keeps it.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the clip (see capcut_read_timeline)'), strength: z.number().int().min(1).max(100).optional(), restore: z.boolean().optional().describe('go back to the original file (not with strength)'), dryRun: z.boolean().optional() },
  wrap(async a => {
    const opts = { strength: a.strength, restore: !!a.restore };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.reduceNoise(a.segmentId, { ...opts, dryRun: true }) };
    if (capcutRunning()) throw new Error('CapCut is running. Quit it first: this tool writes a file into the project folder.');
    return edit(a, 'reduce_noise', d => ({ draft: a.draft, ...d.reduceNoise(a.segmentId, opts) }));
  }));

s.tool('capcut_speak', 'Make speech from text with the voices built into macOS (`say`, CC-125) and put it on an audio track. Either `text` (one clip at atSec, default 0) or `captionTrack` (the index of a text track, see capcut_read_timeline): one clip per caption, starting where that caption starts. Everything is local: no download, no installed voice, no account; CapCut\'s own voices and cloned voices are not used. voice: a name `say -v ?` lists (an unknown name is refused and the installed ones are listed; default is the system voice); rate: words per minute 80-400. The speech is rendered by ffmpeg to a WAV in the project folder (Resources/mcp_speech, new names every run, nothing is overwritten), checked to be audible, and placed on new audio tracks named trackName (default Speech; an extra track only where speech overlaps) or on an existing audio track (trackIndex; any overlap is refused). A line whose speech is longer than its caption, or runs into the next speech, is REPORTED with overrunSec / overlapsNextSec and is never trimmed; fitRate (1-1.5) speeds such lines up (pitch kept) by at most that factor, and any that still do not fit are reported. The answer gives each line\'s start, length, loudness (maxDb/meanDb), the total speech length and the end of the last clip. Emoji and embedded speech commands in the text are not spoken; line breaks become spaces; an English text with a non-English voice (or the reverse) gives a warning. Limits: 20000 characters of text, 300 captions of up to 5000 characters and 60000 in total. dryRun: true writes nothing and lists the voices, the lines and estimated lengths. Needs macOS, ffmpeg and CapCut closed (a real run writes files). capcut_undo or capcut_discard remove the clips but leave the WAVs. The environment variable CAPCUT_SAY_BIN replaces the `say` path and exists for tests only. UNVERIFIED in CapCut. Session edit: capcut_save keeps it.',
  { draft: z.string(), ...tlArg, text: z.string().optional().describe('the text to speak (or captionTrack)'), captionTrack: z.number().int().min(0).optional().describe('index of a text track whose captions are spoken'),
    voice: z.string().optional(), rate: z.number().int().optional().describe('words per minute, 80-400'), atSec: z.number().min(0).optional().describe('start of the speech for text (default 0); not with captionTrack'),
    trackIndex: z.number().int().optional().describe('an existing audio track; default is new tracks'), trackName: z.string().max(60).optional(),
    fitRate: z.number().optional().describe('speed up lines that are longer than their caption by at most this factor, 1-1.5'), dryRun: z.boolean().optional() },
  wrap(async a => {
    if (a.captionTrack !== undefined && a.atSec !== undefined) throw new Error('atSec is for text; with captionTrack each line starts where its caption starts');
    const opts = { text: a.text, captionTrack: a.captionTrack, voice: a.voice, rate: a.rate, atUs: sec(a.atSec) ?? 0, trackName: a.trackName, trackIndex: a.trackIndex, fitRate: a.fitRate };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.speak({ ...opts, dryRun: true }) };
    if (capcutRunning()) throw new Error('CapCut is running. Quit it first: this tool writes files into the project folder.');
    return edit(a, 'speak', d => ({ draft: a.draft, ...d.speak(opts) }));
  }));

s.tool('capcut_remove_background', 'Remove the background of ONE video clip or image clip (CC-124), locally: Apple\'s own Vision foreground mask (macOS 14+, part of the operating system: nothing is downloaded or installed, no account) cuts out the people, animals and objects that stand out, frame by frame. A COPY of the whole source file with a transparent background is written into the project folder (Resources/mcp_cutout) and the clip is pointed at it; the original file is never changed. A video gets a ProRes 4444 MOV with an alpha channel (large: roughly 1 to 2 bytes per pixel and frame) and its sound as PCM, an image gets a PNG with alpha. Everything else about the clip stays (trim, speed, keyframes, effects, position and scale), and other clips using the same file keep the original. The layer below shows through only if the clip is on an overlay track above another clip (on the main track the hole is black; a warning says so). dryRun: true writes nothing and reports the frames, the estimated seconds and bytes, the free disk space and the file; always run it first on a long clip, and a run is refused when the disk cannot hold the copy plus 2 GB spare. restore: true points the clip back at the original. The first real run compiles a small Swift helper with the machine\'s own swiftc (Xcode command line tools; nothing is installed for you) into the tool\'s .build folder. Limits: up to 9000 frames (about 5 minutes), no rotated files, pictures that start late, reversed or compound clips; the matte is made at up to 960 px wide frame by frame, so edges are soft and can flicker; a clip with no subject found in any frame is refused. The copy is written immediately (not at save), needs CapCut closed; capcut_undo or capcut_discard restore the clip but leave the file, which a later run reuses. Needs ffmpeg. UNVERIFIED in CapCut (that it plays the alpha). Session edit: capcut_save keeps it.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the clip (see capcut_read_timeline)'), restore: z.boolean().optional().describe('go back to the original file'), dryRun: z.boolean().optional() },
  wrap(async a => {
    const opts = { restore: !!a.restore };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.removeBackground(a.segmentId, { ...opts, dryRun: true }) };
    if (capcutRunning()) throw new Error('CapCut is running. Quit it first: this tool writes a file into the project folder.');
    return edit(a, 'remove_background', d => ({ draft: a.draft, ...d.removeBackground(a.segmentId, opts) }));
  }));

s.tool('capcut_freeze_frame', 'Freeze the picture a video clip shows at atSec for durSec (CC-028): the clip is cut at atSec into two halves, a still of that exact frame is put between them on the same track, and every later clip on that track moves later by durSec. The frame is the one the clip shows at that moment (source start + time into the clip x speed; the last frame at or before it, so a variable frame rate, B-frames and an offset at the start of the file are handled), taken exactly with ffmpeg (never a neighbouring key frame) and written as a PNG into the project folder (Resources/mcp_freeze, a new name each run, beside a small record). The still has the picture size of the file as shown (rotation in the file is applied to the pixels). It gets the clip\'s framing so the picture does not jump: position, scale, rotation, flip, opacity and crop, with any keyframed value taken at the cut, and copies of its mask, effects, filters, adjust, blend, chroma key and background. NOT carried: sound (the still is silent: the sound of the clip stops at the cut and goes on in the second half), speed, keyframes, and the intro / outro animation. Other tracks stay where they are by default, which puts clips there out of step with the later clips of this track (a warning lists them; clips that play across the cut are not interrupted); rippleAllTracks: true moves every track and cuts clips that play across the cut. durSec 0.001 to 600. atSec must be inside the clip, not at its first or last moment. dryRun: true checks everything (the cut, the gap, the frame, the disk space) and writes nothing. Needs CapCut closed for a real run, ffmpeg, and free disk space. Refused with nothing changed: images, audio, text and compound clips, reversed clips, clips with a speed curve (remove it first), a transition on the clip, HDR or non-square-pixel files, a missing file, markers or other time-anchored data in the timeline. capcut_undo undoes it in one step (the PNG stays on disk). UNVERIFIED in CapCut. Session edit: capcut_save keeps it.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the video clip (see capcut_read_timeline)'), atSec: z.number().min(0).describe('timeline time of the frame, inside the clip'), durSec: z.number().min(0.001).max(600).describe('how long the still lasts'),
    rippleAllTracks: z.boolean().optional().describe('also move (and cut where needed) the clips of every other track; default only the clip\'s own track'), dryRun: z.boolean().optional() },
  wrap(async a => {
    const o = { atUs: sec(a.atSec), durUs: sec(a.durSec), rippleAllTracks: !!a.rippleAllTracks };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.freezeFrame(a.segmentId, { ...o, dryRun: true }) };
    if (capcutRunning()) throw new Error('CapCut is running. Quit it first: this tool writes a file into the project folder.');
    return edit(a, 'freeze_frame', d => ({ draft: a.draft, ...d.freezeFrame(a.segmentId, o) }));
  }));

s.tool('capcut_enhance_media', 'Make ONE video or image clip bigger and/or steadier in brightness (CC-129), locally with ffmpeg, and play the improved COPY instead. IMPORTANT: upscaling is plain lanczos resampling. It makes the picture larger and adds NO real detail (a soft clip stays soft); it is not CapCut\'s AI enhancement and does not match it. upscale: a factor from 1.25 to 4 (2 or 3 are usual); the longest side of the result is limited to 3840 px, and the shape stays the same (sizes are even, so within one pixel), so the clip shows at the same size and position as before (a clip\'s scale in CapCut is relative to the picture fitted into the canvas; UNVERIFIED in CapCut). sharpen: true adds a mild unsharp mask (off by default; it also raises noise). deflicker: true evens out the brightness of each frame against its neighbours (ffmpeg deflicker over deflickerFrames frames, 2-129, default 15; video only, an image is refused); the answer gives the flicker measured before and after (grey levels 0-255: the rms difference of each frame\'s mean brightness to the mean of its two neighbours over the first 600 frames), and warns if it did not drop. Give upscale, deflicker or both. The copy (H.264 .mov for video, .png for an image) is written into the project folder (Resources/mcp_enhance, a new name each run) and the clip is pointed at it through the same swap as capcut_replace_media; the original file is never changed. Timing, speed, effects, keyframes and fades stay; the sound is copied unchanged when a MOV can carry it, otherwise made AAC; picture timing is kept frame for frame (variable frame rate included); rotation is applied to the pixels. restore: true points the clip back at the original; a clip that already plays an enhanced copy is refused (it would stack the loss), restore first. dryRun: true writes nothing and reports the new size, the estimated output size and time, and the flicker before. Needs CapCut closed for a real run, ffmpeg, and 500 MB more than the estimate free on disk. Refused with nothing changed: neither option, reversed, compound or audio clips, HDR or transparent video, files over 15 minutes or 150000 megapixel-frames of output, results over 3840 px. Cut-out, stabilization and freeze done in CapCut on the old file are reset (a warning says so). capcut_undo undoes the swap in one step (the copy stays on disk). UNVERIFIED in CapCut. Session edit: capcut_save keeps it.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the clip (see capcut_read_timeline)'),
    upscale: z.number().min(1.25).max(4).optional().describe('size factor, 1.25 to 4; adds no real detail'), sharpen: z.boolean().optional().describe('mild unsharp mask after upscaling'),
    deflicker: z.boolean().optional().describe('even out brightness flicker (video only)'), deflickerFrames: z.number().int().min(2).max(129).optional().describe('frames averaged by deflicker, default 15'),
    restore: z.boolean().optional().describe('go back to the original file'), dryRun: z.boolean().optional() },
  wrap(async a => {
    const opts = { upscale: a.upscale, sharpen: !!a.sharpen, deflicker: !!a.deflicker, deflickerFrames: a.deflickerFrames, restore: !!a.restore };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.enhanceMedia(a.segmentId, { ...opts, dryRun: true }) };
    if (capcutRunning()) throw new Error('CapCut is running. Quit it first: this tool writes a file into the project folder.');
    return edit(a, 'enhance_media', d => ({ draft: a.draft, ...d.enhanceMedia(a.segmentId, opts) }));
  }));

s.tool('capcut_reverse_segment', 'Play ONE clip backwards (CC-029): the part of its file the clip uses is rendered backwards with ffmpeg into a copy and the clip is pointed at it through the same swap as capcut_replace_media. Not CapCut\'s own reverse. The clip keeps its place, length, speed, effects and keyframes (they are in timeline time, so keyframes stay at the same times and only the picture runs the other way); its first frame is now the last frame it showed and the other way round. audio: "reverse" (default) reverses the sound too (exact 16-bit samples), "mute" drops it (refused when the clip has fades or other sound settings, remove them first); an audio-only clip is reversed as sound (.wav). The copy (H.264 .mov crf 14, 8-bit; rotation applied to the pixels) is written into the project folder (Resources/mcp_reverse, a new name each run, beside a record); the original file is never changed. Reversing holds every frame in memory, so the used part of the file is limited to 60 s and about 3 GB of pictures; the answer warns when the copy may take more than 200 MB of disk (estimate is an upper bound; it stays on disk after undo). restore: true points the clip back at the original (a trim made since is kept); a clip that already plays a copy made here is refused (go back with restore). dryRun: true writes nothing and reports the estimate, frames and memory. Needs CapCut closed for a real run, ffmpeg, and 500 MB more than the estimate free on disk. Refused with nothing changed: images, text, compound clips, clips reversed with CapCut\'s own reverse, speed curves, HDR or transparent video, missing files, ranges that are too long or too big. capcut_undo undoes the swap in one step. UNVERIFIED in CapCut. Session edit: capcut_save keeps it.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the clip (see capcut_read_timeline)'), audio: z.enum(['reverse', 'mute']).optional().describe('what happens to the sound, default reverse'),
    restore: z.boolean().optional().describe('go back to the original file'), dryRun: z.boolean().optional() },
  wrap(async a => {
    const opts = { audio: a.audio ?? 'reverse', restore: !!a.restore };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.reverseSegment(a.segmentId, { ...opts, dryRun: true }) };
    if (capcutRunning()) throw new Error('CapCut is running. Quit it first: this tool writes a file into the project folder.');
    return edit(a, 'reverse_segment', d => ({ draft: a.draft, ...d.reverseSegment(a.segmentId, opts) }));
  }));

// Media tools work on every timeline of the project (a material can be used by several), so they take no `timeline`.
const mediaTimelines = (draft, live) => listTimelines(draft).timelines.filter(t => t.present).map(t => {
  const id = t.id ?? undefined, { d, unsaved } = live ? { d: get(draft, id), unsaved: false } : view(draft, id);
  return { id: t.id, name: t.name, main: t.main, content: d.content, session: d, unsaved: unsaved || d.hasUnsavedEdits() };
});
const lim = (cap, what) => z.number().int().min(1).max(cap).optional().describe(`search bound: ${what}; at most ${cap}`);

s.tool('capcut_find_missing_media', 'List the video, audio and image files the project uses that no longer exist on disk, across ALL timelines and compound clips: material id, kind, stored path, expected length, which timelines use it. With searchFolders it also looks in those folders (and only those; read-only, never following symlinks, including a symlinked search folder, bounded by depth, entries and one time budget for walking and probing) for files with the same name, and checks kind and length with ffprobe: a candidate is "exact" only when name, kind and length all match; several candidates make the material "ambiguous" and nothing is chosen for you. The project stores no file size, so size is only reported for candidates. Without ffprobe, lengths cannot be checked (lengthCheck: "unavailable") and candidates are only "unverified". Includes unsaved session edits. Pass matches to capcut_relink_media.',
  { draft: z.string(), searchFolders: z.array(z.string()).max(20).optional().describe('absolute folders to search, e.g. where you moved the media; nothing else is searched'),
    maxDepth: lim(SEARCH_CAPS.maxDepth, "folder depth below each searchFolder, default 8"), maxEntries: lim(SEARCH_CAPS.maxEntries, "files and folders looked at, default 50000"), maxSeconds: lim(SEARCH_CAPS.maxSeconds, "time spent walking, default 10"), limit: z.number().int().min(1).max(500).optional().describe('how many missing materials to list, default 200') },
  wrap(async ({ draft, searchFolders, maxDepth, maxEntries, maxSeconds, limit }) => {
    const tls = mediaTimelines(draft, false);
    const bad = (searchFolders || []).filter(f => !path.isAbsolute(f));
    if (bad.length) throw new Error(`searchFolders must be absolute paths: ${bad.join(', ')}`);
    const r = findWithCandidates(tls, path.join(DRAFTS_DIR, draft), searchFolders, { maxDepth, maxEntries, maxSeconds });
    const max = limit ?? 200, list = r.missing.slice(0, max).map(({ expectedDurationUs, ...e }) => e);
    return { draft, ...(tls.some(t => t.unsaved) && { unsavedEdits: true, unsavedNote: UNSAVED_NOTE }), lengthCheck: r.lengthCheck, ...(r.lengthCheck === 'unavailable' && { lengthCheckNote: 'ffprobe was not found, so file lengths cannot be compared; install ffmpeg to get exact matches' }),
      timelinesChecked: tls.length, totalMissing: r.missing.length, ...(r.missing.length > max && { truncated: true }), ...(r.search && { search: r.search }), missing: list };
  }));

s.tool('capcut_relink_media', 'Point missing media at the files you approve: matches is a list of { materialId, newPath } (ids from capcut_find_missing_media). Every match is re-checked first (the material is still missing, the file exists, its kind and length fit; the name may differ) and if ANY is refused nothing changes and each reason is listed. Otherwise the path is rewritten, with any copy of it in the same material, in every timeline and compound clip that uses that material; saving the main timeline also updates the same path in the media list of draft_meta_info.json (file_Path, exact match, backed up first), while the caches of CapCut (mini_draft.json, patch.json, subdraft, draft_agency_config.json, .bak files) are left as they are. A newPath symlink is judged by its target. Session edit on each timeline that changed (reported in timelinesChanged): call capcut_save for each, and capcut_undo (with timeline) for each to step back. No media file is moved or written. Without ffprobe lengths cannot be checked and the match is refused unless acceptUnverifiedLength is true.',
  { draft: z.string(), matches: z.array(z.object({ materialId: z.string(), newPath: z.string().describe('absolute path of the file') })).min(1).max(200), acceptUnverifiedLength: z.boolean().optional() },
  wrap(async ({ draft, matches, acceptUnverifiedLength }) => {
    const dir = path.join(DRAFTS_DIR, draft), tls = mediaTimelines(draft, true);
    const { plan, errors } = planRelink(tls, dir, matches, { acceptUnverifiedLength: !!acceptUnverifiedLength });
    if (errors.length) throw new Error(`nothing was changed; ${errors.length} match(es) refused:\n${errors.join('\n')}`);
    const { counts, changed } = applyPlan(tls, plan, dir);
    return { draft, relinked: plan.map(p => ({ materialId: p.entry.materialId, kind: p.entry.kind, oldPath: p.entry.path, newPath: p.newPath, lengthVerified: p.verified, fieldsChanged: counts.get(p.entry.materialId).fields, timelines: counts.get(p.entry.materialId).timelines })),
      timelinesChanged: tls.filter(t => changed.has(t.id)).map(t => ({ id: t.id, name: t.name, main: t.main })), unsavedEdits: true,
      next: 'Session edit only: call capcut_save once per timeline in timelinesChanged (timeline: its id) to keep it, or capcut_undo per timeline to step back.' };
  }));

s.tool('capcut_list_timelines', 'List the timelines of a draft (id, name, which is main, length). Only the main timeline is mirrored at project level; others are edited in place.',
  { draft: z.string() }, wrap(async ({ draft }) => listTimelines(draft)));

// Timeline management (CC-031): these write the files that LIST the timelines straight to disk (like capcut_clone_draft), never the content of an existing timeline.
const tmCommon = 'Changes only the project list (Timelines/project.json), the tab layout (timeline_layout.json) and the per-timeline settings, and adds a new timeline folder; no existing timeline is touched. Refused while CapCut is open (force:true only overrides a stale .locked file); dryRun:true reports without writing (also while CapCut is open). capcut_undo steps the latest timeline change of the draft back (while this server runs; .mcpbak copies of the changed files stay next to them). UNVERIFIED in CapCut: that the tabs show up as described; see CHECKS.md.';
s.tool('capcut_create_timeline', `Add an EMPTY timeline (a new tab) to a project: one empty video track, the canvas size, ratio and fps of the main timeline (or of copyFrom). The new timeline is last in the tab order and never the main one. Names are trimmed, unique in the project (ignoring case), 1-100 characters, no control characters. ${tmCommon}`,
  { draft: z.string(), name: z.string().describe('name of the new timeline'), copyFrom: z.string().optional().describe('timeline (name or ID) to take canvas and fps from; default the main one. Its clips are NOT copied (use capcut_duplicate_timeline)'), dryRun: z.boolean().optional(), force: z.boolean().optional() },
  wrap(async a => createTimeline(a.draft, a.name, { copyFrom: a.copyFrom, dryRun: !!a.dryRun, force: !!a.force })));

s.tool('capcut_duplicate_timeline', `Copy a whole timeline (also the main one) as a new tab, last in the tab order, never the main one. Every timeline, track, clip and material in the copy gets a fresh ID, so the copy shares nothing with the original, and the original is not changed. name defaults to "<name>(1)" (then (2) and so on). Refused if the source has unsaved edits in this session (save or discard them first: the copy is made from disk). ${tmCommon}`,
  { draft: z.string(), timeline: z.string().describe('the timeline to copy (name or ID)'), name: z.string().optional(), dryRun: z.boolean().optional(), force: z.boolean().optional() },
  wrap(async a => {
    const live = open.get(keyOf(a.draft, a.timeline));
    if (live && live.hasUnsavedEdits()) throw new Error('that timeline has unsaved edits in this session; capcut_save or capcut_discard first (the copy is made from the saved file)');
    return duplicateTimeline(a.draft, a.timeline, a.name, { dryRun: !!a.dryRun, force: !!a.force });
  }));

s.tool('capcut_rename_timeline', `Rename a timeline (name or ID, see capcut_list_timelines): the project list and the tab layout change together; the timeline's own files are not touched. ${tmCommon}`,
  { draft: z.string(), timeline: z.string(), name: z.string().describe('the new name'), dryRun: z.boolean().optional(), force: z.boolean().optional() },
  wrap(async a => renameTimeline(a.draft, a.timeline, a.name, { dryRun: !!a.dryRun, force: !!a.force })));

s.tool('capcut_reorder_timelines', `Set the tab order: order lists EVERY timeline once (names or IDs). The main timeline must keep its place in the order (changing which timeline is main is not done here). Writes timeline_layout.json (the tab order); only a project without one gets its project list reordered instead. ${tmCommon}`,
  { draft: z.string(), order: z.array(z.string()).min(1).max(500).describe('every timeline, in the new order'), dryRun: z.boolean().optional(), force: z.boolean().optional() },
  wrap(async a => reorderTimelines(a.draft, a.order, { dryRun: !!a.dryRun, force: !!a.force })));

s.tool('capcut_clone_draft', 'Copy a draft folder to a new name (valid scaffolding). empty:true clears all clips/tracks for a fresh build.',
  { base: z.string(), newName: z.string(), empty: z.boolean().optional() },
  wrap(async ({ base, newName, empty }) => cloneDraft(base, newName, { empty: !!empty })));

s.tool('capcut_add_video', 'Add a video clip at a time on a track. Session edit; call capcut_save to persist.',
  { draft: z.string(), ...tlArg, file: z.string(), ...placeOpts },
  wrap(async (a) => edit(a, 'add_video', d => d.addVideo(a.file, optsFrom(a)))));

s.tool('capcut_add_image', 'Add an image at a time on a track.',
  { draft: z.string(), ...tlArg, file: z.string(), ...placeOpts },
  wrap(async (a) => edit(a, 'add_image', d => d.addImage(a.file, optsFrom(a)))));

s.tool('capcut_add_audio', 'Add an audio clip at a time on a track.',
  { draft: z.string(), ...tlArg, file: z.string(), ...placeOpts },
  wrap(async (a) => edit(a, 'add_audio', d => d.addAudio(a.file, optsFrom(a)))));

const STYLE_DOC = 'style: { font?, size?, bold?, italic?, color?, letterSpacing?, lineSpacing?, outline?, background? }. font: a name (an installed font, or a font CapCut downloaded: see capcut_search_assets type font) or an absolute .ttf/.otf/.ttc path; size 1-500; color "#rrggbb"; letterSpacing and lineSpacing -1..1 in the units CapCut stores; outline { color?, width? (0-0.5) } or null to switch it off; background { color?, alpha? (0-1) } or null to switch it off. Unknown keys, and underline, opacity, alignment, lineWidth, shadow and glow (no real example to copy the format from), are refused.';
const styleArg = z.record(z.string(), z.any()).describe(STYLE_DOC);
// check the style and look the font up (async) before any session edit
const prepareStyle = async (style, normalize = normalizeStyle) => { const st = normalize(style); return { st, font: st.font !== undefined ? await resolveFont(st.font) : undefined }; };

const PRESET_DOC = 'stylePreset: the name of a style saved with capcut_save_text_style (see capcut_list_text_styles). It is applied first; an explicit style (and fontSize and color) wins over it. If the preset font is not on this computer the call is refused, unless ignoreMissingFont is true (then the font stays as it is and everything else is applied).';
const presetArgs = { stylePreset: z.string().optional().describe('name of a saved text style'), ignoreMissingFont: z.boolean().optional().describe('apply the saved style even if its font is missing on this computer (the font is left as it is)') };

s.tool('capcut_add_text', 'Add a text overlay. Requires a text template (a draft with a text layer; see CAPCUT_TEMPLATE_DRAFT). The optional style (same as capcut_style_text) sets the look in one go; it wins over fontSize and color. ' + PRESET_DOC,
  { draft: z.string(), ...tlArg, text: z.string(), atSec: z.number(), durSec: z.number().optional(),
    fontSize: z.number().optional(), color: z.string().optional().describe('hex e.g. #ffffff'), style: styleArg.optional(),
    ...presetArgs,
    posX: z.number().optional(), posY: z.number().optional(), trackIndex: z.number().int().optional() },
  wrap(async (a) => {
    const p = a.style !== undefined ? await prepareStyle(a.style) : null;
    const preset = a.stylePreset !== undefined ? loadPreset(a.stylePreset) : undefined;
    return edit(a, 'add_text', d => d.addText(a.text, { atUs: sec(a.atSec), durUs: sec(a.durSec), fontSize: a.fontSize, color: a.color, posX: a.posX, posY: a.posY, trackIndex: a.trackIndex, ...(p && { style: p.st, font: p.font }), ...(preset && { preset, ignoreMissingFont: a.ignoreMissingFont }) }));
  }));

s.tool('capcut_save_text_style', 'Save the look of one text clip as a named style in a local folder (CAPCUT_STYLE_DIR, default ~/.capcut-mcp/text-styles), to reuse with the stylePreset option of capcut_add_text and capcut_style_text. Reads the clip (including unsaved session edits) and changes no project. It keeps the look that covers most of the clip\'s text (font, size, colour, outline, shadow, background ...) and its text effect if it has one, so highlighted words are not saved; never the words, the project name or ids. The font file path (and the text effect\'s cache paths) are stored, with your home folder written as ~. Names: letters, digits, spaces, dash, underscore, up to 40; names that differ only in case are one name. An existing name is refused unless overwrite is true. Text animations are not part of a style.',
  { name: z.string(), draft: z.string(), ...tlArg, segmentId: z.string().describe('the text clip to take the look from'), overwrite: z.boolean().optional() },
  wrap(async a => {
    checkName(a.name);
    const captured = view(a.draft, a.timeline).d.captureTextPreset(a.segmentId);
    return savePreset(a.name, captured, { overwrite: a.overwrite === true });
  }));

s.tool('capcut_list_text_styles', 'List the saved text styles (name, font, size, colour, bold, italic, text effect). Read-only. A file in the folder that is damaged, too large, from a newer version or not a style is skipped, with the reason listed under skipped.',
  {}, wrap(async () => listPresets()));

s.tool('capcut_delete_text_style', 'Delete one saved text style by name. Only files made by this tool are removed; no project is touched.',
  { name: z.string() }, wrap(async a => deletePreset(a.name)));

s.tool('capcut_style_text', 'Set the look of whole text clips: font, size, bold, italic, colour, letter and line spacing, outline and background (for only some words of a text use capcut_style_text_range). ' + STYLE_DOC + ' ' + PRESET_DOC + ' A missing font gives an error that lists what was searched. Only the named clips change: a text material shared with a clip that is not named is copied first. Settings are kept in step in the text material and in every style range of its content. Refuses a clip that is not text or is a text template, and a text effect when setting a colour; nothing changes then (several clips are all or nothing). dryRun: true shows what would change and changes nothing. Session edit: capcut_save keeps it, capcut_undo steps back.',
  { draft: z.string(), ...tlArg, segmentIds: z.array(z.string()).min(1).max(500).describe('the text clips (see capcut_read_timeline)'), style: styleArg.optional().describe(STYLE_DOC + ' Give style, stylePreset or both.'), ...presetArgs, dryRun: z.boolean().optional().describe('only report what would change (not with stylePreset)') },
  wrap(async a => {
    if (a.style === undefined && a.stylePreset === undefined) throw new Error('give a style, a stylePreset, or both');
    const p = a.style !== undefined ? await prepareStyle(a.style) : null;
    if (a.stylePreset !== undefined) {   // the saved look first, then the explicit style on top of it (it wins); one session edit
      if (a.dryRun) throw new Error('dryRun does not work with stylePreset');
      const preset = loadPreset(a.stylePreset);
      return edit(a, 'style_text', d => ({ draft: a.draft, stylePreset: a.stylePreset, preset: d.applyTextPreset(a.segmentIds, preset, { ignoreMissingFont: a.ignoreMissingFont }), ...(p && d.styleText(a.segmentIds, p.st, { font: p.font })) }));
    }
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.styleText(a.segmentIds, p.st, { font: p.font, dryRun: true }) };   // a read: no session is opened
    return edit(a, 'style_text', d => ({ draft: a.draft, ...d.styleText(a.segmentIds, p.st, { font: p.font }) }));
  }));

s.tool('capcut_style_text_range', 'Highlight part of one text clip: give some of its characters their own font, size, bold, italic, colour or outline (letterSpacing, lineSpacing and background belong to the whole text: capcut_style_text). Pick the part with match (literal text; occurrence says which one, default 1, or "all") or with range [start, end], counted in characters from 0, end not included (an emoji is one, a family emoji with joiners several, a line break one). A part is never allowed to cut through an emoji or an accented letter. The rest of the text keeps its look. To remove a highlight, style the same part with the values of the rest. A text material shared with another clip is copied, so only this clip changes. Refuses a clip that is not text or is a text template, a missing font, and a colour on a text with a text effect; nothing changes then. No real project has a partly styled text, so the result is UNVERIFIED in CapCut (warnings). dryRun: true shows the part and changes nothing. Session edit: capcut_save keeps it, capcut_undo steps back.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the text clip (see capcut_read_timeline)'),
    match: z.string().optional().describe('the text to highlight; give match or range'), occurrence: z.union([z.number().int().min(1), z.literal('all')]).optional().describe('which match, from 1 (default 1), or "all"'),
    range: z.array(z.number().int()).length(2).optional().describe('[start, end] in characters instead of match'), caseSensitive: z.boolean().optional().describe('for match; default true'),
    style: styleArg.describe('any of font, size, bold, italic, color, outline; same values as capcut_style_text'), dryRun: z.boolean().optional() },
  wrap(async a => {
    const p = await prepareStyle(a.style, normalizeRangeStyle);
    const where = { match: a.match, occurrence: a.occurrence, range: a.range, caseSensitive: a.caseSensitive ?? true };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.styleTextRange(a.segmentId, where, p.st, { font: p.font, dryRun: true }) };   // a read: no session is opened
    return edit(a, 'style_text_range', d => ({ draft: a.draft, ...d.styleTextRange(a.segmentId, where, p.st, { font: p.font }) }));
  }));

s.tool('capcut_import_captions', `Add the captions of an .srt file as text clips: one clip per caption, made the same way as capcut_add_text (so they look like your normal text; stylePreset, style, fontSize, color, posX, posY work as there). Absolute path ending in .srt, UTF-8 (a BOM is fine), at most ${MAX_SRT_BYTES / 1048576} MB and ${MAX_CUES} captions; only read, never run. Comma or dot before the milliseconds (exactly 3 digits), hours up to 99, LF or CRLF, numbering ignored (any order). Tags such as <i>, <b>, <font ..> and {\\an8} are removed; position text after the end time is ignored. Captions go on a NEW text track (trackName, default "Captions"); captions that overlap in time go on extra new tracks ("Captions 2" ...; refused beyond ${MAX_LANES} tracks). With trackIndex (an existing text track) any overlap with its clips or among the captions is refused. Captions with zero length, an end before the start, no text or over 2000 characters are skipped and listed with their line numbers. A badly formed time line refuses the whole import (up to ${MAX_PROBLEMS} problems listed with line numbers) unless skipInvalid is true. shiftSec moves every caption (negative = earlier); captions that would start before 0 are skipped and listed. maxLineChars (5-200) re-wraps long lines at spaces, never inside a visible character such as an emoji. All or nothing, one session edit (capcut_undo removes all of it); capcut_save keeps it.`,
  { draft: z.string(), ...tlArg, file: z.string().describe('absolute path of the .srt file'),
    shiftSec: z.number().min(-360000).max(360000).optional(), maxLineChars: z.number().int().min(5).max(200).optional(), skipInvalid: z.boolean().optional(),
    trackIndex: z.number().int().optional().describe('an existing text track; default is a new track'), trackName: z.string().max(60).optional(),
    fontSize: z.number().optional(), color: z.string().optional().describe('hex e.g. #ffffff'), style: styleArg.optional(), ...presetArgs,
    posX: z.number().optional(), posY: z.number().optional() },
  wrap(async a => {
    const parsed = parseSrt(readSrtFile(a.file));
    const skipped = [...parsed.skipped];
    if (parsed.problems.length) {
      if (!a.skipInvalid) throw new Error(`the file has ${parsed.problems.length} badly formed caption(s); nothing was changed. ` + parsed.problems.slice(0, MAX_PROBLEMS).map(p => `line ${p.line}: ${p.problem}`).join('; ') + (parsed.problems.length > MAX_PROBLEMS ? '; ...' : '') + '. Fix the file, or use skipInvalid: true to leave those out');
      for (const p of parsed.problems) skipped.push({ line: p.line, reason: p.problem });
    }
    const shiftUs = a.shiftSec ? Math.round(a.shiftSec * US) : 0, cues = []; let wrapped = 0;
    for (const c of parsed.cues) {
      const startUs = c.startUs + shiftUs;
      if (startUs < 0) { skipped.push({ cue: c.number, line: c.line, reason: `would start before 0 after the shift (${+(startUs / US).toFixed(3)} s)` }); continue; }
      let text = c.text;
      if (a.maxLineChars) { const w = wrapText(text, a.maxLineChars); if (w !== text) wrapped++; text = w; }
      cues.push({ startUs, durUs: c.endUs - c.startUs, text });
    }
    if (!cues.length) throw new Error(`no usable captions in the file (${skipped.length} skipped${skipped[0] ? `, e.g. line ${skipped[0].line}: ${skipped[0].reason}` : ''}); nothing was changed`);
    const p = a.style !== undefined ? await prepareStyle(a.style) : null;
    const preset = a.stylePreset !== undefined ? loadPreset(a.stylePreset) : undefined;
    const r = edit(a, 'import_captions', d => d.importCaptions(cues, { trackIndex: a.trackIndex, trackName: a.trackName, maxLanes: MAX_LANES, fontSize: a.fontSize, color: a.color, posX: a.posX, posY: a.posY,
      ...(p && { style: p.st, font: p.font }), ...(preset && { preset, ignoreMissingFont: a.ignoreMissingFont }) }));
    const last = Math.max(...cues.map(c => c.startUs + c.durUs));
    return { draft: a.draft, imported: cues.length, tracks: r.tracks, firstSec: Math.min(...cues.map(c => c.startUs)) / US, lastEndSec: last / US, ...(a.shiftSec ? { shiftSec: a.shiftSec } : {}), ...(wrapped && { rewrapped: wrapped }),
      skipped: skipped.length, ...(skipped.length && { skippedList: skipped.slice(0, MAX_REPORTED), ...(skipped.length > MAX_REPORTED && { skippedTruncated: true }) }),
      segmentIds: r.segmentIds.slice(0, 20), ...(r.segmentIds.length > 20 && { segmentIdsTruncated: true }), ...(r.fontSkipped && { fontSkipped: r.fontSkipped }) };
  }));

const sec3 = us => +(us / US).toFixed(3);
const LOCAL_NOTE = 'The speech is recognised on this Mac by the installed whisper-cli (whisper.cpp); no audio is sent anywhere and nothing is downloaded by this tool.';
const speechArgs = { language: z.string().max(8).optional().describe('"en", "de", ... or "auto"; default "en" for an English-only model, otherwise auto-detect'), model: z.string().max(40).optional().describe('speech model name such as "base.en" (default: the best one already on disk)') };

s.tool('capcut_transcribe', `Turn speech into words with times. Give either a media file (absolute path; startSec/durSec pick a part, at most ${MAX_AUDIO_SEC / 60} minutes) or a clip of a draft (draft + segmentId). For a clip the times are TIMELINE seconds: the clip's source in-point (trim) and its speed are taken into account (timeline = clip start + (time in the source - source in-point) / speed), and speech outside the trimmed part is dropped. For a file the times are seconds in that file. Returns the words, short caption-sized segments (maxChars, maxSec as in capcut_auto_caption) and the plain text. Long silent stretches are skipped before recognition so that they do not shift the times; timingNote says when the background is too loud for that. Word times are approximate (usually within a few tenths of a second, now and then about 1 s; a word next to a long pause can land on the wrong side of it). Silent audio gives zero words, not an error. Changes nothing (no project, no media). ${LOCAL_NOTE} Without a speech model on disk it says so and points at capcut_install_whisper_model.`,
  { file: z.string().optional().describe('absolute path of an audio or video file'), startSec: z.number().min(0).optional(), durSec: z.number().positive().optional(),
    draft: z.string().optional(), ...tlArg, segmentId: z.string().optional(), ...speechArgs,
    maxChars: z.number().int().min(5).max(200).optional(), maxSec: z.number().min(0.5).max(30).optional() },
  wrap(async a => {
    if ((a.file === undefined) === (a.draft === undefined)) throw new Error('give either file, or draft and segmentId');
    let words, r, scope;
    if (a.file !== undefined) {
      if (a.segmentId !== undefined || a.timeline !== undefined) throw new Error('segmentId and timeline go with draft, not file');
      const startUs = Math.round((a.startSec || 0) * US), durUs = Math.round(Math.min(a.durSec ?? MAX_AUDIO_SEC, MAX_AUDIO_SEC) * US);
      r = await transcribeRange(a.file, startUs, durUs, a);
      words = r.words.map(w => ({ text: w.text, startUs: w.startUs + startUs, endUs: w.endUs + startUs }));
      scope = { file: a.file, timesAre: 'seconds in the file' };
      if (a.durSec === undefined && r.audioUs >= (MAX_AUDIO_SEC - 1) * US) scope.note = `only the first ${MAX_AUDIO_SEC / 60} minutes were transcribed; use startSec for the rest`;
    } else {
      if (!a.segmentId) throw new Error('give segmentId with draft');
      const { d } = view(a.draft, a.timeline), clip = clipAudioSource(d.content, d.dir, a.segmentId);
      r = await transcribeClip(clip, a); words = r.words;
      scope = { draft: a.draft, segmentId: a.segmentId, timesAre: 'seconds on the timeline (trim and speed applied)', clipStartSec: sec3(clip.targetStartUs), speed: clip.speed, sourceStartSec: sec3(clip.srcStartUs), outsideTheClip: r.outside };
    }
    const segs = groupWords(words, { maxChars: a.maxChars, maxSec: a.maxSec });
    const LIMIT = 3000;
    return { ...scope, model: r.model, language: r.language, ...(r.timingNote && { timingNote: r.timingNote }), words: words.length, ...(r.dropped && { badEntriesDropped: r.dropped }),
      text: words.map(w => w.text).join(' '),
      segments: segs.slice(0, 500).map(c => ({ startSec: sec3(c.startUs), endSec: sec3(c.startUs + c.durUs), text: c.text })), ...(segs.length > 500 && { segmentsTruncated: true }),
      wordList: words.slice(0, LIMIT).map(w => ({ text: w.text, startSec: sec3(w.startUs), endSec: sec3(w.endUs) })), ...(words.length > LIMIT && { wordListTruncated: true }),
      ...(words.length === 0 && { message: 'no speech was found (the audio is silent or has no recognisable words)' }) };
  }));

s.tool('capcut_auto_caption', `Make captions from the speech of a clip (segmentId) or of every video/audio clip on a track (trackIndex), and add them as text clips the same way capcut_import_captions does (same text track, style options, overlap and track rules, one undo step). The clip's audio is read from its media from the source in-point on, at the clip's own speed: words are placed at timeline = clip start + (time in the source - source in-point) / speed, and words outside the trimmed part are dropped. Words are grouped into short captions: a caption ends at maxChars (default ${GROUP_DEFAULTS.maxChars}), maxSec (default ${GROUP_DEFAULTS.maxSec}), a pause of ${GROUP_DEFAULTS.pauseSec} s or more, a sentence end, or a comma when half full. Long silent stretches are skipped before recognition so that they do not shift the times; timingNote says when the background is too loud for that. No speech gives zero captions and no change (not an error). mode "word" shows one word at a time, mode "highlight" shows the whole line with the current word highlighted (one caption per word in both; lines are grouped as above, captions within a line follow each other with no gap, each lasts at least 0.1 s; at most ${MAX_CUES} captions; word times come from the speech recogniser: usually within a few tenths of a second, now and then about 1 s off, and a word next to a long pause can land on the wrong side of it, so play it to check). The highlight is UNVERIFIED in CapCut. dryRun: true lists the captions and changes nothing. Refuses a still image, a clip without audio, a speed curve, a reversed clip, missing or damaged media. ${LOCAL_NOTE} Without a speech model it says so and points at capcut_install_whisper_model. All or nothing; capcut_undo removes all of it; capcut_save keeps it.`,
  { draft: z.string(), ...tlArg, segmentId: z.string().optional(), trackIndex: z.number().int().min(0).optional().describe('a video or audio track: every clip on it is captioned'), ...speechArgs,
    maxChars: z.number().int().min(5).max(200).optional(), maxSec: z.number().min(0.5).max(30).optional(), dryRun: z.boolean().optional(),
    mode: z.enum(['line', 'word', 'highlight']).optional().describe('default "line": short captions; "word": one word at a time; "highlight": the line with the current word highlighted'),
    highlight: styleArg.optional().describe('mode "highlight" only: the look of the current word, any of font, size, bold, italic, color, outline; default { "color": "#ffde00" }'),
    captionTrackIndex: z.number().int().optional().describe('an existing text track to put the captions on; default is a new track'), trackName: z.string().max(60).optional(),
    fontSize: z.number().optional(), color: z.string().optional().describe('hex e.g. #ffffff'), style: styleArg.optional(), ...presetArgs, posX: z.number().optional(), posY: z.number().optional() },
  wrap(async a => {
    if ((a.segmentId === undefined) === (a.trackIndex === undefined)) throw new Error('give either segmentId or trackIndex');
    const mode = a.mode || 'line';
    if (a.highlight !== undefined && mode !== 'highlight') throw new Error('highlight goes with mode "highlight"');
    const d0 = get(a.draft, a.timeline);
    let clips;
    if (a.segmentId !== undefined) clips = [clipAudioSource(d0.content, d0.dir, a.segmentId)];
    else {
      const tr = d0.content.tracks[a.trackIndex];
      if (!tr) throw new Error(`no track at index ${a.trackIndex}`);
      if (tr.type !== 'video' && tr.type !== 'audio') throw new Error(`track ${a.trackIndex} is a ${tr.type} track; give a video or audio track`);
      const segs = (tr.segments || []).filter(Boolean);
      if (segs.length > 60) throw new Error(`the track has ${segs.length} clips; caption at most 60 at a time (use segmentId)`);
      clips = segs.map(seg => { try { return clipFacts(d0.content, d0.dir, tr, a.trackIndex, seg); } catch (e) { return { skip: seg.id, reason: e.message }; } });
    }
    const p = a.style !== undefined ? await prepareStyle(a.style) : null;
    const preset = a.stylePreset !== undefined ? loadPreset(a.stylePreset) : undefined;
    const hl = mode === 'highlight' ? await prepareStyle(a.highlight ?? { color: '#ffde00' }, normalizeRangeStyle) : null;
    const cues = [], per = [], skippedClips = []; let model, language, timingNote, dropped = 0, lines = 0;
    for (const clip of clips) {
      if (clip.skip) { skippedClips.push({ segmentId: clip.skip, reason: clip.reason }); continue; }
      let r;
      try { r = await transcribeClip(clip, a); }
      catch (e) { if (a.trackIndex !== undefined && /no audio track|still image/.test(e.message)) { skippedClips.push({ segmentId: clip.segmentId, reason: e.message }); continue; } throw e; }
      model = r.model; language = r.language; dropped += r.dropped; timingNote ||= r.timingNote;
      let caps;
      if (mode === 'line') caps = groupWords(r.words, { maxChars: a.maxChars, maxSec: a.maxSec });
      else {
        const w = wordCues(r.words, { mode, fps: d0.content.fps, endUs: clip.targetStartUs + clip.targetDurUs, maxChars: a.maxChars, maxSec: a.maxSec });
        caps = w.cues; lines += w.lines;
      }
      cues.push(...caps); per.push({ segmentId: clip.segmentId, words: r.words.length, captions: caps.length });
      if (mode !== 'line' && cues.length > MAX_CUES) throw new Error(`that would be more than ${MAX_CUES} captions (one per word); nothing was changed. Caption fewer or shorter clips`);
    }
    if (a.segmentId === undefined && !per.length) throw new Error(`no clip on the track could be transcribed: ${skippedClips.slice(0, 3).map(x => x.reason).join('; ') || 'the track is empty'}`);
    const base = { draft: a.draft, ...(mode !== 'line' && { mode, lines }), ...(model && { model, language }), ...(timingNote && { timingNote }), clips: per, ...(skippedClips.length && { skippedClips: skippedClips.slice(0, 20) }), ...(dropped && { badEntriesDropped: dropped }) };
    if (!cues.length) return { ...base, captions: 0, message: 'no speech was found, so no captions were added and nothing changed' };
    cues.sort((x, y) => x.startUs - y.startUs);
    if (mode !== 'line') cues.forEach((c, i) => { const gap = i + 1 < cues.length ? cues[i + 1].startUs - c.startUs - c.durUs : 0; if (gap > 0 && gap < LINE_GAP_US) c.durUs += gap; });   // neighbouring clips too
    const preview = cues.slice(0, MAX_REPORTED).map(c => ({ startSec: sec3(c.startUs), endSec: sec3(c.startUs + c.durUs), text: c.text, ...(c.range && { highlighted: Array.from(c.text).slice(...c.range).join('') }) }));
    const warnings = [];
    if (hl) {
      warnings.push('UNVERIFIED in CapCut: no real project holds a text with differently styled parts; check the highlight there');
      if (cues.some(c => Array.from(c.text).slice(0, c.range[1]).join('').length !== c.range[1])) warnings.push('UNVERIFIED in CapCut: there is an emoji (or another character outside the basic plane) before the end of a highlighted word. Positions are written counting it as 1; if CapCut counts it as 2, the highlight sits a place off');
    }
    if (mode !== 'line' && cues.some(c => c.text.includes('\ufffd'))) warnings.push('some words hold a broken character (\ufffd): the speech recogniser split a character between two words; check the captions');
    const add = d => d.importCaptions(cues, { trackIndex: a.captionTrackIndex, trackName: a.trackName, maxLanes: MAX_LANES, fontSize: a.fontSize, color: a.color, posX: a.posX, posY: a.posY,
      ...(p && { style: p.st, font: p.font }), ...(preset && { preset, ignoreMissingFont: a.ignoreMissingFont }), ...(hl && { highlight: { style: hl.st, font: hl.font } }) });
    const notes = r => { if (hl && r && !r.highlighted) warnings.push('the highlight looks the same as the rest of the text, so no word stands out; choose another highlight'); return warnings.length ? { warnings } : {}; };
    if (a.dryRun) {
      const tried = mode === 'line' ? null : d0._dry(true, () => add(d0));   // on a copy, so a refusal shows now
      return { ...base, dryRun: true, captions: cues.length, list: preview, ...(cues.length > MAX_REPORTED && { listTruncated: true }), ...notes(tried) };
    }
    const r = edit(a, 'auto_caption', add);
    const last = Math.max(...cues.map(c => c.startUs + c.durUs));
    return { ...base, captions: cues.length, tracks: r.tracks, firstSec: sec3(cues[0].startUs), lastEndSec: sec3(last), list: preview, ...(cues.length > MAX_REPORTED && { listTruncated: true }),
      segmentIds: r.segmentIds.slice(0, 20), ...(r.segmentIds.length > 20 && { segmentIdsTruncated: true }), ...(r.fontSkipped && { fontSkipped: r.fontSkipped }), ...notes(r) };
  }));

s.tool('capcut_install_whisper_model', `Download ONE speech model for capcut_transcribe / capcut_auto_caption. Only call this after the user agrees: it downloads a file (${Object.entries(MODELS).map(([n, [b]]) => `${n} ${Math.round(b / 1048576)} MB`).join(', ')}). Source: the official whisper.cpp repository on Hugging Face (ggerganov/whisper.cpp), HTTPS only, redirects only to Hugging Face's own servers. The size and the SHA-256 are pinned in this tool and checked before the file is kept; it is saved to ~/.capcut-mcp/models/ggml-<name>.bin (via a temporary file, never replacing a file) and at least 8 GB of disk stay free. "base.en" (English) is a good start; use "base" or "small" for other languages. Already installed and correct: nothing is downloaded. Nothing in any project changes.`,
  { name: z.string().max(40).optional().describe('default "base.en"') },
  wrap(async a => ({ ...(await installModel(a.name ?? 'base.en')) })));

s.tool('capcut_export_captions', 'Write the text clips of one text track as an .srt file (capcut_read_timeline lists the track indexes). Clips come in time order, numbered from 1, times rounded to the millisecond, line breaks kept (empty lines inside a clip are dropped; they would end the caption in SRT). Overlapping clips cannot be on one track, so one track gives a clean file. Reads the session if it has unsaved edits (unsavedEdits: true). The file must be an absolute path ending in .srt, outside CapCut\'s folders, in an existing folder; an existing file is refused unless overwrite is true; a link is never followed. Written as UTF-8 with LF line ends, in one step (a temporary file is renamed). Changes no project.',
  { draft: z.string(), ...tlArg, trackIndex: z.number().int(), file: z.string().describe('absolute path ending in .srt'), overwrite: z.boolean().optional() },
  wrap(async a => {
    const { d, unsaved } = view(a.draft, a.timeline), { clips, unreadable } = d.captionsOf(a.trackIndex);
    const skipped = [], out = [];
    for (const c of clips) { const text = cleanForSrt(c.text); if (!text) skipped.push({ segmentId: c.segmentId, reason: 'no text' }); else out.push({ ...c, text }); }
    skipped.push(...unreadable);
    if (!out.length) throw new Error(`track ${a.trackIndex} has no text clips to write; nothing was written`);
    const w = writeSrtFile(a.file, formatSrt(out), { overwrite: a.overwrite === true });
    return { draft: a.draft, ...(unsaved && { unsavedEdits: true, unsavedNote: UNSAVED_NOTE }), file: a.file, written: out.length, bytes: w.bytes, ...(skipped.length && { skipped }) };
  }));

s.tool('capcut_add_track', 'Add a new track (video | audio | text | sticker).',
  { draft: z.string(), ...tlArg, type: z.enum(['video', 'audio', 'text', 'sticker']).optional(), name: z.string().optional() },
  wrap(async (a) => ({ trackIndex: edit(a, 'add_track', d => d.addTrack(a.type || 'video', a.name)) })));

s.tool('capcut_set_track', 'Rename a track (name; an empty name restores the default) and/or mute the MAIN track (index 0): muted sets bit 0 of its attribute, the track_attribute of each clip and config.video_mute, keeping the other bits. locked, hidden, and muted on other tracks are refused for now: no real project shows how CapCut stores them (needs a sample, CC-007), so nothing is guessed. The main track is not renamed. Track numbers are positions in the tracks list of capcut_read_timeline.',
  { draft: z.string(), ...tlArg, trackIndex: z.number().int().min(0), name: z.string().optional(), locked: z.boolean().optional(), hidden: z.boolean().optional(), muted: z.boolean().optional() },
  wrap(async (a) => ({ draft: a.draft, ...edit(a, 'set_track', d => d.setTrack(a.trackIndex, { name: a.name, locked: a.locked, hidden: a.hidden, muted: a.muted })) })));

s.tool('capcut_move_track', 'Move a track to another place in the tracks list; toIndex is its index afterwards. A higher index is drawn above a lower one. The main track (index 0) stays first and nothing is placed before it. Every track after the gap changes number, so read the timeline again before using track numbers (capcut_copy_segments, trackIndex arguments).',
  { draft: z.string(), ...tlArg, trackIndex: z.number().int().min(0), toIndex: z.number().int().min(0) },
  wrap(async (a) => ({ draft: a.draft, ...edit(a, 'move_track', d => d.moveTrack(a.trackIndex, a.toIndex)) })));

s.tool('capcut_delete_track', 'Delete a track. A track with clips is refused unless confirm is true; then its clips go too, with the materials, effects, animations and other extras that only those clips used (anything another clip uses stays). The main (first video) track, compound clips and clips in a group are refused. Later tracks change number, so read the timeline again. Undo with capcut_undo until saved.',
  { draft: z.string(), ...tlArg, trackIndex: z.number().int().min(0), confirm: z.boolean().optional().describe('required when the track has clips') },
  wrap(async (a) => ({ draft: a.draft, ...edit(a, 'delete_track', d => d.deleteTrack(a.trackIndex, { confirm: a.confirm === true })) })));

s.tool('capcut_set_canvas', 'Set the picture size, aspect ratio and/or frame rate of a timeline (CC-030). ratio is "original", "16:9", "9:16", "4:3", "3:4", "1:1", "2:1", "2.35:1" or "1.85:1"; a preset ratio alone uses its standard size (16:9 1920x1080, 9:16 1080x1920, 4:3 1440x1080, 3:4 1080x1440, 1:1 1080x1080, 2:1 2160x1080, 2.35:1 2538x1080, 1.85:1 1998x1080; the sizes are my choice), "original" keeps the current size. width and height (even whole numbers, 64 to 8192, given together) set a size: with a ratio they must match it, without one the ratio becomes the matching preset or "original". fps is 24, 25, 30, 50 or 60. Clip times and positions are NOT changed (positions are fractions of the canvas, so the framing changes; reframing is a later tool). Other timelines and compound clips are not changed: set each timeline you want. The answer gives the new and previous values. dryRun: true shows them and changes nothing. Only "9:16" / "original" and 30 / 60 fps appear in the real projects surveyed; others are accepted but unconfirmed in CapCut (a warning says so). Session edit: capcut_save keeps it, capcut_undo steps back.',
  { draft: z.string(), ...tlArg, ratio: z.enum(Object.keys(CANVAS_PRESETS)).optional(), width: z.number().int().optional(), height: z.number().int().optional(), fps: z.number().optional(), dryRun: z.boolean().optional().describe('only report old and new values') },
  wrap(async a => {
    const o = { ratio: a.ratio, width: a.width, height: a.height, fps: a.fps };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.setCanvas({ ...o, dryRun: true }) };   // a read: no session is opened
    return edit(a, 'set_canvas', d => ({ draft: a.draft, ...d.setCanvas(o) }));
  }));

s.tool('capcut_set_cover', 'Set the project cover (CC-033): from an image file, or from the frame on screen at a time of the timeline. Give file (absolute path of an image), or atSec (timeline seconds; the top-most visible video or image clip is used, its source time follows the clip\'s start and speed) and/or segmentId (a clip; alone it uses the clip\'s first frame). Text-only or empty times are refused: pick another time, a segmentId or a file. Reversed, speed-curve and compound clips and missing media are refused. The picture is a JPEG the size of the main timeline\'s canvas (fit "fill" crops to fill, "contain" adds black bars). Only the source picture is used: effects, text and transforms are not drawn. Nothing is written until capcut_save (CapCut closed); it writes draft_cover.jpg (and the main timeline copy), backing up the old files as .mcpbak; capcut_undo or capcut_discard drops it. CapCut may redraw its own cover on its next save (unverified). dryRun only reports the chosen clip and time.',
  { draft: z.string(), ...tlArg, file: z.string().optional().describe('absolute path of an image'), atSec: z.number().min(0).optional().describe('timeline time in seconds'), segmentId: z.string().optional(), fit: z.enum(['fill', 'contain']).optional(), dryRun: z.boolean().optional().describe('only report what would be used; extracts nothing and stages nothing') },
  wrap(async a => {
    const o = { file: a.file, atSec: a.atSec, segmentId: a.segmentId, fit: a.fit };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.setCover({ ...o, dryRun: true }) };
    return edit(a, 'set_cover', d => ({ draft: a.draft, ...d.setCover(o) }));
  }));

s.tool('capcut_move_segment', 'Move a segment to a new start time and optionally another track.',
  { draft: z.string(), ...tlArg, segmentId: z.string(), atSec: z.number(), trackIndex: z.number().int().optional() },
  wrap(async (a) => edit(a, 'move_segment', d => d.moveSegment(a.segmentId, sec(a.atSec), a.trackIndex))));

s.tool('capcut_edit_text', 'Reword one text clip and keep its style: font, size, colour, effects, animations, position and the clip length all stay. Style ranges follow the new text (emoji and other characters count as the editor counts them; line breaks are "\n"): the style at the start of what changed keeps covering it, text added at a style boundary takes the style before it, a style left with no text is dropped. A text material shared with another clip is copied, so only this clip changes. Word timings of karaoke captions are cleared (reported). Refuses empty text, text over 20000 characters, a clip that is not text; nothing changes then. Session edit: capcut_save keeps it, capcut_undo steps back.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the text clip (see capcut_read_timeline)'), text: z.string().describe('the new text in full; \\n for a line break') },
  wrap(async a => edit(a, 'edit_text', d => ({ draft: a.draft, ...d.editText(a.segmentId, a.text) }))));

s.tool('capcut_replace_text', 'Replace every occurrence of text in the text clips of a timeline (or only in segmentId), keeping each clip\'s style; the same rules as capcut_edit_text. find is literal (not a pattern), case-sensitive unless caseSensitive is false; a match that would cut through one visible character (part of an emoji sequence) is skipped and counted. Returns the number of replacements and which clips changed. dryRun: true lists the matches and changes nothing. No match, or a result with no text at all, changes nothing and says so. Session edit: capcut_save keeps it, capcut_undo steps back.',
  { draft: z.string(), ...tlArg, find: z.string().describe('the text to look for (not empty)'), replace: z.string().describe('what to put there (may be empty to delete it)'),
    segmentId: z.string().optional().describe('only this clip; default is every text clip of the timeline'), caseSensitive: z.boolean().optional().describe('default true'),
    dryRun: z.boolean().optional().describe('only list the matches'), limit: z.number().int().min(1).max(10000).optional().describe('refuse if there are more matches than this; default 1000') },
  wrap(async a => {
    const o = { segmentId: a.segmentId, caseSensitive: a.caseSensitive ?? true, dryRun: !!a.dryRun, limit: a.limit };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.replaceText(a.find, a.replace, o) };   // a read: no session is opened
    return edit(a, 'replace_text', d => ({ draft: a.draft, ...d.replaceText(a.find, a.replace, o) }));
  }));

s.tool('capcut_trim_segment', 'Change a segment start / duration / source in-point (seconds).',
  { draft: z.string(), ...tlArg, segmentId: z.string(), atSec: z.number().optional(), durSec: z.number().optional(), srcStartSec: z.number().optional() },
  wrap(async (a) => edit(a, 'trim_segment', d => d.trimSegment(a.segmentId, { atUs: sec(a.atSec), durUs: sec(a.durSec), srcStartUs: sec(a.srcStartSec) }))));

s.tool('capcut_replace_media', 'Swap the file behind ONE clip and keep everything else: timing, position and scale, speed, effects, animations, fades and keyframes. A file shared with other clips (the halves of a split clip, a file used twice) stays as it is for them: this clip gets its own new material, and the old one is removed only when no other clip uses it. The new file must be the same kind as the clip (video for a video clip, image for an image clip, audio-only file for an audio clip; swapping video and image is refused) and long enough for the part of the source the clip plays (srcStartSec plus the clip source length, which is its length times its speed); a too-short file is refused with the numbers (50 ms leeway). Images have no length limit. srcStartSec defaults to the clip\'s current in-point. A video without sound is refused while the clip has a fade, beats, voice effects, vocal separation, loudness or volume keyframes in use (remove those first). If the picture shape changes the clip keeps its scale and position and a warning says so. Needs ffprobe. file must be an absolute path to a regular file without line breaks in its name. Session edit, one undo step; capcut_save keeps it.',
  { draft: z.string(), ...tlArg, segmentId: z.string(), file: z.string().describe('absolute path of the new media file'), srcStartSec: z.number().min(0).optional().describe('in-point inside the new file, seconds; default keeps the clip\'s current one') },
  wrap(async (a) => {
    const warnings = await carriedVoiceWarnings(view(a.draft, a.timeline).d.content, [a.segmentId]);
    return withWarnings(edit(a, 'replace_media', d => d.replaceMedia(a.segmentId, a.file, { srcStartUs: sec(a.srcStartSec) })), warnings);
  }));

s.tool('capcut_split_segment', 'Split a segment into two at a timeline time.',
  { draft: z.string(), ...tlArg, segmentId: z.string(), atSec: z.number() },
  wrap(async (a) => edit(a, 'split_segment', d => d.splitSegment(a.segmentId, sec(a.atSec)))));

s.tool('capcut_delete_segment', 'Remove a segment.',
  { draft: z.string(), ...tlArg, segmentId: z.string() }, wrap(async (a) => edit(a, 'delete_segment', d => d.deleteSegment(a.segmentId))));

s.tool('capcut_group_segments', 'Group 2 or more clips so CapCut selects and moves them together. Written the way CapCut stores a group: a record in the timeline plus a group id on each clip. Refused with nothing changed: fewer than 2 clips, a clip already in a group (ungroup it first; groups are never merged), two clips on the same track (every real group has one clip per track), compound clips, unknown ids. Links (video with its detached audio) are not supported: real projects show no data for them. One undo step; call capcut_save. Read the result with capcut_read_timeline (groups, groupId on clips).',
  { draft: z.string(), ...tlArg, segmentIds: z.array(z.string()).min(2).max(500) },
  wrap(async (a) => ({ draft: a.draft, ...edit(a, 'group_segments', d => d.groupSegments(a.segmentIds)) })));

s.tool('capcut_ungroup_segments', 'Undo a group. Give segmentIds (those clips leave their groups; a group left with one clip is dissolved too, because a group needs 2) or groupId (the whole group is dissolved). A clip that is not in a group is refused with nothing changed. One undo step; call capcut_save. Deleting a grouped clip also removes it from its group (and dissolves a group left with one clip); a split clip keeps the group on its left half only.',
  { draft: z.string(), ...tlArg, segmentIds: z.array(z.string()).min(1).max(500).optional(), groupId: z.string().optional() },
  wrap(async (a) => ({ draft: a.draft, ...edit(a, 'ungroup_segments', d => d.ungroupSegments({ segmentIds: a.segmentIds, groupId: a.groupId })) })));

const rippleArgs = { skipTracks: z.array(z.number().int().min(0)).max(200).optional().describe('track indexes that must not move (e.g. a locked track; the project file does not say which tracks are locked)'), dryRun: z.boolean().optional().describe('only report what would move and change nothing') };
const RIPPLE_NOTE = ' Only whole clips move (their keyframes, animations, fades and speed travel with them); no clip is ever cut unless splitCrossing says so. Refused, with nothing changed, if a move would make clips overlap on a track, would separate a clip from the transition into its next clip, or if the timeline holds markers or other time-anchored data this tool cannot move. Order never changes; the timeline length is recalculated. Session edit, one undo step; capcut_save keeps it. dryRun previews exactly what would happen.';
s.tool('capcut_ripple_delete', 'Delete a clip and pull the clips after it left by its length. scope "track" (default) moves only later clips on the same track; "all" also moves clips of every other track except skipTracks (keeps captions, audio and overlays in step). Clips that start before the end of the removed span stay where they are, and are listed under leftInPlace; a clip of another moved track that lies inside the removed span would collide with what moves, so it is refused unless deleteCovered is true (then it is deleted too).' + RIPPLE_NOTE,
  { draft: z.string(), ...tlArg, segmentId: z.string(), scope: z.enum(['track', 'all']).optional(), deleteCovered: z.boolean().optional().describe('with scope "all": also delete clips on other tracks that lie completely inside the removed span'), ...rippleArgs },
  wrap(async a => {
    const o = { scope: a.scope, skipTracks: a.skipTracks, deleteCovered: !!a.deleteCovered, dryRun: !!a.dryRun };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.rippleDelete(a.segmentId, o) };
    return edit(a, 'ripple_delete', d => ({ draft: a.draft, ...d.rippleDelete(a.segmentId, o) }));
  }));

s.tool('capcut_insert_gap', 'Open an empty gap of durSec at atSec: clips starting at or after atSec move later by durSec, on every track (default) or on one track (trackIndex), except skipTracks. A clip that is playing at atSec on a moved track is refused, or with splitCrossing true cut in two there (only its right half moves).' + RIPPLE_NOTE,
  { draft: z.string(), ...tlArg, atSec: z.number().min(0), durSec: z.number().positive(), trackIndex: z.number().int().min(0).optional().describe('move only this track; default every track'), splitCrossing: z.boolean().optional(), ...rippleArgs },
  wrap(async a => {
    const o = { trackIndex: a.trackIndex, skipTracks: a.skipTracks, splitCrossing: !!a.splitCrossing, dryRun: !!a.dryRun };
    const at = sec(a.atSec), dur = sec(a.durSec);
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.insertGap(at, dur, o) };
    return edit(a, 'insert_gap', d => ({ draft: a.draft, ...d.insertGap(at, dur, o) }));
  }));

s.tool('capcut_close_gaps', 'Pull clips left to close the empty space between them, on one track (trackIndex) or on every track except skipTracks. Each track is closed on its own, so tracks can drift apart from each other: to keep tracks in step use capcut_ripple_delete with scope "all". Gaps shorter than minGapSec are kept (default: every gap is closed). The space before a track\'s first clip is kept unless fromStart is true.' + RIPPLE_NOTE,
  { draft: z.string(), ...tlArg, trackIndex: z.number().int().min(0).optional(), minGapSec: z.number().min(0).optional(), fromStart: z.boolean().optional().describe('also close the space before the first clip'), ...rippleArgs },
  wrap(async a => {
    const o = { trackIndex: a.trackIndex, skipTracks: a.skipTracks, minGapUs: sec(a.minGapSec) ?? 0, fromStart: !!a.fromStart, dryRun: !!a.dryRun };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.closeGaps(o) };
    return edit(a, 'close_gaps', d => ({ draft: a.draft, ...d.closeGaps(o) }));
  }));

s.tool('capcut_set_props', 'Set transform / opacity / volume / speed / visibility on a segment. keepPitch (video and audio clips, CC-050): true keeps the pitch when the speed is not 1, false lets it follow the speed; stored in the clip\'s is_tone_modify (the opposite of keepPitch; real projects hold both values, but which one the menu switch "Change audio pitch" writes is read from its label only, so the direction is unverified in CapCut); images, text and compound clips are refused; read it back with capcut_read_segment. Video and image clips also take crop, flipH, flipV and fit. crop: { left, right, top, bottom } as fractions 0 to 1 of the picture (each left out = 0; left + right and top + bottom must each be below 1), or CapCut\'s upright-rectangle corners (upper_left_x ... lower_right_y), or null to remove it; it is stored in the clip\'s media material (a material shared with another clip is copied first). flipH / flipV mirror the picture (clip.flip; the field names are from real projects, but no real project had one set, so that true means mirrored is unverified in CapCut). fit: "fit" (whole picture inside the canvas) or "fill" (canvas covered, edges cut) sets an even scale from the canvas size, the media size, the crop and the clip rotation (0, 90, 180, 270 only) and centres the clip unless posX / posY are given; do not combine it with scale, scaleX or scaleY. Fit and fill assume scale 1 contains the cropped area; unverified in CapCut. Text, audio and compound clips are refused.',
  { draft: z.string(), ...tlArg, segmentId: z.string(), scale: z.number().optional(), scaleX: z.number().optional(), scaleY: z.number().optional(),
    posX: z.number().optional(), posY: z.number().optional(), rotation: z.number().optional(), opacity: z.number().optional(),
    volume: z.number().optional(), speed: z.number().optional(), keepPitch: z.boolean().optional().describe('video and audio clips: true keeps the pitch when the speed is not 1, false lets the pitch follow the speed'), visible: z.boolean().optional(),
    crop: z.union([z.null(), z.record(z.string(), z.number())]).optional().describe('edges as fractions 0-1, or CapCut corners, or null to remove'),
    flipH: z.boolean().optional(), flipV: z.boolean().optional(), fit: z.enum(['fit', 'fill']).optional() },
  wrap(async ({ draft, timeline, segmentId, ...props }) => edit({ draft, timeline }, 'set_props', d => d.setProps(segmentId, props))));

s.tool('capcut_set_fade', 'Set, change or remove the fade in and/or fade out of a clip that has sound (an audio clip, or a video clip with audio; images, text, stickers and silent videos are refused). Seconds, measured on the timeline (so a sped-up clip fades over the time you hear). Leave a side out to keep it, 0 to remove that side; both ending at 0 removes the fade completely. Each side and their sum must fit inside the clip. Values are rounded to a microsecond. Session edit, one undo step; call capcut_save to persist.',
  { draft: z.string(), ...tlArg, segmentId: z.string(), inSec: z.number().optional().describe('fade in length, seconds (0 removes it, omit to keep)'), outSec: z.number().optional().describe('fade out length, seconds (0 removes it, omit to keep)') },
  wrap(async (a) => edit(a, 'set_fade', d => d.setFade(a.segmentId, { inUs: a.inSec == null ? undefined : a.inSec * US, outUs: a.outSec == null ? undefined : a.outSec * US }))));

const soundIds = z.array(z.string()).min(1).max(500).describe('audio clips, or video clips with sound (see capcut_read_timeline)');
const volumeTool = (label, run) => wrap(async a => {
  if (a.dryRun) return { draft: a.draft, ...run(view(a.draft, a.timeline).d, a) };
  return edit(a, label, d => ({ draft: a.draft, ...run(d, a) }));
});
s.tool('capcut_set_volume', 'Set the volume of one or more clips in decibels (0 = the file as it is, -60 to +20), or mute / unmute them. Give exactly one of db or mute. Stored as CapCut does (CC-101): volume is a linear factor, mute is volume 0 with the earlier level kept for mute: false. Fades stay. Refused with nothing changed: images, silent videos, text and other clips without sound, compound clips, clips with volume keyframes (clear them first). dryRun: true changes nothing. Session edit, one undo step; call capcut_save to persist.',
  { draft: z.string(), ...tlArg, segmentIds: soundIds, db: z.number().optional().describe('new level in dB, -60 to 20'), mute: z.boolean().optional().describe('true mutes; false restores a muted clip'), dryRun: z.boolean().optional().describe('only report what would change') },
  volumeTool('set_volume', (d, a) => d.setVolume(a.segmentIds, { db: a.db, mute: a.mute, dryRun: a.dryRun === true })));

s.tool('capcut_level_loudness', 'Make clips equally loud (CC-101): ffmpeg measures the integrated loudness (LUFS, EBU R128; mono counts as both speakers) of the part of the file each clip uses, and each clip\'s volume is SET to the gain that brings it to target (default -14 LUFS), replacing its earlier volume. Returns the measured loudness, gain and peak after the gain (a warning says when it would clip; there is no limiter). Not measured: fades, speed changes, effects, and how CapCut mixes overlapping clips. Refused with nothing changed, naming every problem clip: no sound, silent, muted, under 0.4 s, reversed, compound, missing file, volume keyframes, or a gain above +20 dB. dryRun: true measures and changes nothing. Session edit, one undo step; call capcut_save to persist. No compression or EQ.',
  { draft: z.string(), ...tlArg, segmentIds: soundIds, target: z.number().optional().describe('LUFS, -50 to -5, default -14'), dryRun: z.boolean().optional().describe('only measure and report') },
  volumeTool('level_loudness', (d, a) => d.levelLoudness(a.segmentIds, { target: a.target, dryRun: a.dryRun === true })));

s.tool('capcut_duck_music', 'Lower the music while people speak (CC-102). Finds speech on the voice tracks by loudness, locally (ffmpeg), and writes volume keyframes on every clip of the music track: down by amountDb as speech starts, back afterwards, with fadeSec ramps; speech closer together than mergeGapSec (at least twice fadeSec) is one stretch, so the music does not pump. The keyframes are the clip\'s own volume times the gain; volume and fades stay. Voice clips may be audio or video; muted and silent ones are ignored, and the music is never analysed. Running it again replaces the earlier ducking. Refused with nothing changed: volume keyframes on a music clip that this tool did not make (or that were edited since), a voice clip with a speed curve, reverse playback, compound or missing media. Does not follow later moves. Whatever sounds on a voice track counts, so keep music and effects off the voice tracks. UNVERIFIED in CapCut. To remove the ducking use capcut_clear_keyframes (property "volume"). dryRun: true changes nothing. Session edit, one undo step; call capcut_save to persist.',
  { draft: z.string(), ...tlArg, musicTrack: z.number().int().describe('track index of the music (capcut_read_timeline)'), voiceTracks: z.array(z.number().int()).min(1).max(50).describe('track indexes with speech'), amountDb: z.number().optional().describe('how far the music drops, -60 to -0.5, default -12'), fadeSec: z.number().optional().describe('length of each ramp, 0.05 to 5, default 0.4'), mergeGapSec: z.number().optional().describe('pauses up to this long keep the music down, 0 to 30, default 1'), thresholdDb: z.number().optional().describe('count anything louder than this (dBFS, -90 to 0) as speech; default: from the noise in each clip'), dryRun: z.boolean().optional().describe('only report what would change') },
  volumeTool('duck_music', (d, a) => d.duckMusic({ musicTrack: a.musicTrack, voiceTracks: a.voiceTracks, amountDb: a.amountDb, fadeSec: a.fadeSec, mergeGapSec: a.mergeGapSec, thresholdDb: a.thresholdDb, dryRun: a.dryRun === true })));

const BEAT_WHY = { silent: 'the sound is silent', short: `there is less than ${BEATS.minSec} s of sound`, unsteady: 'no steady beat was found (speech, noise or free rhythm)' };
s.tool('capcut_detect_beats', `Find the beats of music, locally (ffmpeg and our own analysis; CapCut's beat detection is not used). Give file, or draft and segmentId (an audio or video clip: only the part it uses is analysed, and times are also given on the timeline, following trim, position and constant speed). Answers bpm, confidence (0..1) and the beat times. Works best with a steady pulse; on a click track the times are within 50 ms. It can pick half or double the tempo you would tap: narrow minBpm / maxBpm, or use every in capcut_cut_to_beats. Which beat is the first of a bar is not found. Silence or no steady beat gives an empty list with a reason. save: true also stores the beats on the clip in CapCut's beat data (audio clips only; a session edit: capcut_save keeps it, capcut_undo steps back), UNVERIFIED in CapCut; dryRun: true with save shows what would be saved. Refused: speed curves, reversed clips, images, sound over ${BEATS.maxSec / 60} minutes.`,
  { file: z.string().optional().describe('a sound or video file (instead of draft and segmentId)'), draft: z.string().optional(), ...tlArg, segmentId: z.string().optional(), save: z.boolean().optional().describe('store the beats on the clip'), dryRun: z.boolean().optional(),
    minBpm: z.number().min(30).max(300).optional().describe(`default ${BEATS.minBpm}`), maxBpm: z.number().min(40).max(400).optional().describe(`default ${BEATS.maxBpm}`) },
  wrap(async a => {
    if (!a.file === !a.segmentId) throw new Error('give either file, or draft and segmentId');
    if ((a.minBpm ?? BEATS.minBpm) * 1.2 > (a.maxBpm ?? BEATS.maxBpm)) throw new Error('maxBpm must be at least 1.2 times minBpm');
    const range = { minBpm: a.minBpm, maxBpm: a.maxBpm }, ms = t => +t.toFixed(3);
    if (a.file) {
      if (a.draft || a.save) throw new Error('draft and save go with segmentId, not with file');
      const file = path.resolve(a.file);
      if (!fs.existsSync(file)) throw new Error(`there is no file ${a.file}`);
      const r = beatsInFile(file, range);
      return { bpm: r.bpm, confidence: r.confidence, beatCount: r.beats.length, ...(r.reason && { reason: BEAT_WHY[r.reason] }), beatsSec: r.beats.map(ms) };
    }
    if (!a.draft) throw new Error('segmentId needs a draft');
    const writing = a.save && !a.dryRun, d = writing ? get(a.draft, a.timeline) : view(a.draft, a.timeline).d, clip = d.beatClip(a.segmentId);
    if (a.save && clip.trackType !== 'audio') d.saveBeats(a.segmentId, [], { fromUs: 0, toUs: 0 });   // refuses before the analysis
    if (!fs.existsSync(clip.file)) throw new Error('the clip\'s media file is missing on this computer');
    const r = beatsInFile(clip.file, { startUs: clip.srcStartUs, durUs: clip.srcDurUs, ...range });
    const inClip = r.beats.filter(t => t * US < clip.srcDurUs);
    const sourceUs = inClip.map(t => Math.round(clip.srcStartUs + t * US));
    const span = { fromUs: clip.srcStartUs, toUs: clip.srcStartUs + clip.srcDurUs };
    let saved;
    if (a.save) {
      if (!sourceUs.length) throw new Error(`nothing was saved: ${BEAT_WHY[r.reason] ?? 'no beats were found'}`);
      if (writing) saved = d.edit('detect_beats', () => d.saveBeats(a.segmentId, sourceUs, span));
      else saved = { ...d._dry(true, () => d.saveBeats(a.segmentId, sourceUs, span)) };
    }
    return { segmentId: a.segmentId, speed: clip.speed, bpm: r.bpm === null ? null : +(r.bpm * clip.speed).toFixed(1), confidence: r.confidence, beatCount: inClip.length, ...(r.reason && { reason: BEAT_WHY[r.reason] }),
      timelineSec: inClip.map(t => ms((clip.targetStartUs + t * US / clip.speed) / US)), sourceSec: sourceUs.map(t => ms(t / US)), ...(saved && { beats: saved }) };
  }));

s.tool('capcut_cut_to_beats', 'Make the cuts of a video track fall on beats. Give beats (timeline seconds, e.g. timelineSec from capcut_detect_beats) or fromSegment (an audio clip with saved beats). every: 2 uses every 2nd beat, startBeat says which beat to count from (1 = first). Cuts go on the frame nearest the beat. mode "trim" (default): the clips keep their order and are laid back to back from where the first starts (gaps on this track are closed); each is shortened at its END so that it ends on the next chosen beat at least minClipSec after its start, so one clip per beat interval. Clips are never stretched or removed: one too short to reach the next beat keeps its whole length (listed in tooShort; that one cut is off the beat) and clips after the last beat keep theirs (noBeatLeft). Other tracks (music, captions) do not move. mode "split": nothing moves; clips are split at every chosen beat inside them, with transitions, fades and in/out animations kept at the outer ends only. Refused with nothing changed: a track that is not video, and a clip that would have to be cut and is reversed, has a speed curve or is a compound clip. dryRun: true shows the result and changes nothing. Session edit, one undo step: capcut_save keeps it.',
  { draft: z.string(), ...tlArg, trackIndex: z.number().int(), beats: z.array(z.number().min(0).max(1e6)).min(1).max(10000).optional().describe('beat times on the timeline, seconds'), fromSegment: z.string().optional().describe('audio clip whose saved beats to use (instead of beats)'),
    every: z.number().int().min(1).optional(), startBeat: z.number().int().min(1).optional(), mode: z.enum(['trim', 'split']).optional(), minClipSec: z.number().min(0.04).optional().describe('shortest clip a cut may leave, default 0.1'), dryRun: z.boolean().optional() },
  wrap(async a => {
    if (!a.beats === !a.fromSegment) throw new Error('give either beats or fromSegment');
    const run = d => {
      const beats = a.beats ? a.beats.map(sec) : d.savedBeats(a.fromSegment);
      if (!beats.length) throw new Error(`segment ${a.fromSegment} has no saved beats inside the part it uses; run capcut_detect_beats with save: true first, or pass beats`);
      return { draft: a.draft, ...d.cutToBeats(a.trackIndex, beats, { every: a.every, startBeat: a.startBeat, mode: a.mode, minUs: sec(a.minClipSec), dryRun: a.dryRun }) };
    };
    return a.dryRun ? run(view(a.draft, a.timeline).d) : edit(a, 'cut_to_beats', run);
  }));

// capcut_detect_scenes / capcut_split_scenes (CC-120)
const sceneOpts = {
  sensitivity: z.number().min(0).max(1).optional().describe(`0 to 1, default ${SCENES.defaultSensitivity}: higher finds more (weaker) cuts`),
  minSceneSec: z.number().min(0.04).max(3600).optional().describe(`shortest scene, default ${SCENES.minSceneSec} s: of two cuts closer than this only the stronger stays`),
};
const sceneRange = (a, clip) => ({ ...(clip && { startUs: clip.srcStartUs, durUs: clip.srcDurUs }), sensitivity: a.sensitivity, minSceneSec: a.minSceneSec });
s.tool('capcut_detect_scenes', `Find the hard cuts of a video, locally (ffmpeg; nothing is sent). Give file, or draft and segmentId (a video clip: only the part it uses is analysed; times are also given on the timeline, following trim, position and constant speed). Answers each cut as the time of the first frame of the new scene (file seconds, and timeline seconds for a clip), with a score from 0 to 1. Variable frame rate is fine (every frame's own time is used). Fades, dissolves and other soft transitions are not counted, only abrupt changes, so a fast flash or a very gradual cut-like change can be missed or doubled; raise sensitivity if cuts are missing, lower it if scenes are split by action or camera moves. Scenes shorter than minSceneSec are merged (the stronger cut stays). Reads at most ${SCENES.maxSec / 3600} hours of picture and stops after ${SCENES.timeoutMs / 60000} minutes (then analyse a shorter part). No cuts gives an empty list. Changes nothing; use capcut_split_scenes to split.`,
  { file: z.string().optional().describe('a video file (instead of draft and segmentId)'), draft: z.string().optional(), ...tlArg, segmentId: z.string().optional(), ...sceneOpts },
  wrap(async a => {
    if (!a.file === !a.segmentId) throw new Error('give either file, or draft and segmentId');
    const ms = t => +t.toFixed(3);
    if (a.file) {
      if (a.draft) throw new Error('draft goes with segmentId, not with file');
      const file = path.resolve(a.file);
      if (!fs.existsSync(file)) throw new Error(`there is no file ${a.file}`);
      const r = scenesInFile(file, sceneRange(a));
      return { cutCount: r.cuts.length, sceneCount: r.cuts.length + 1, cuts: r.cuts.map(c => ({ sec: ms(c.timeUs / US), score: +c.score.toFixed(3) })) };
    }
    if (!a.draft) throw new Error('segmentId needs a draft');
    const d = view(a.draft, a.timeline).d, clip = d.sceneClip(a.segmentId);
    if (!fs.existsSync(clip.file)) throw new Error('the clip\'s media file is missing on this computer');
    const r = scenesInFile(clip.file, sceneRange(a, clip));
    return { segmentId: a.segmentId, speed: clip.speed, cutCount: r.cuts.length, sceneCount: r.cuts.length + 1,
      cuts: r.cuts.map(c => ({ sourceSec: ms((clip.srcStartUs + c.timeUs) / US), timelineSec: ms((clip.targetStartUs + c.timeUs / clip.speed) / US), score: +c.score.toFixed(3) })) };
  }));

s.tool('capcut_split_scenes', 'Split video clips at their hard cuts (CC-120): finds the cuts as capcut_detect_scenes does, then splits each clip there exactly as capcut_split_segment does (each piece keeps trim, speed, keyframes and extras; a fade in stays on the first piece and a fade out on the last, transitions at the outer ends only). Cuts are placed on the first frame of the timeline at or after the cut, following trim, position and constant speed. Give segmentIds (one or several video clips; a file used by several clips is analysed for the part each uses). Refused with nothing changed: a clip that is reversed, has a speed curve, is a compound clip, or a still image. No cuts is not an error: nothing is split and the answer says so. dryRun: true shows the pieces and changes nothing. Session edit, one undo step for all the clips: capcut_save keeps it. Soft transitions (fades, dissolves) are not found.',
  { draft: z.string(), ...tlArg, segmentIds: z.array(z.string()).min(1).max(200), ...sceneOpts, dryRun: z.boolean().optional() },
  wrap(async a => {
    if (new Set(a.segmentIds).size !== a.segmentIds.length) throw new Error('segmentIds has a clip twice');
    const d = a.dryRun ? view(a.draft, a.timeline).d : get(a.draft, a.timeline), fps = d.content?.fps > 0 ? d.content.fps : 30, found = new Map();
    for (const id of a.segmentIds) {
      const clip = d.sceneClip(id);
      if (!fs.existsSync(clip.file)) throw new Error(`the media file of clip ${id} is missing on this computer`);
      found.set(id, scenesInFile(clip.file, sceneRange(a, clip)).cuts.map(c => clip.srcStartUs + c.timeUs));
    }
    const run = dd => ({ draft: a.draft, clips: a.segmentIds.map(id => ({ ...dd.splitScenes(id, found.get(id), { minUs: Math.round(US / fps) }), cutsFound: found.get(id).length })) });
    const out = a.dryRun ? run(d) : d.edit('split_scenes', () => run(d));
    const total = out.clips.reduce((n, c) => n + c.splitCount, 0);
    return { ...out, splitCount: total, ...(total === 0 && { note: 'no hard cut was found inside the clips, so nothing was split (try a higher sensitivity)' }) };
  }));

// capcut_reframe (CC-123)
const REFRAME_RATIOS = Object.keys(CANVAS_PRESETS).filter(r => r !== 'original');
const rl = k => `${SAMPLE_LIMITS[k][0]} to ${SAMPLE_LIMITS[k][1]}`;
s.tool('capcut_reframe', `Make a COPY of a project at another aspect ratio and reframe it (CC-123): the copy gets the new ratio and its standard size (as capcut_set_canvas: ${REFRAME_RATIOS.join(', ')}), every video and image clip of the video tracks is scaled to FILL the frame (no bars), and the picture is moved to keep the main subject near the middle, with smooth position keyframes. The original project is never changed. The copy is made with capcut_clone_draft's rules (CapCut must be closed; the original must have no unsaved edits) and named newName (default "<draft> <ratio>", e.g. "Trip 9x16"); the reframe is then a session edit on the copy (one undo step): call capcut_save with draft = the copy's name to keep it. Only the named timeline (default the main one) is reframed; the copy's other timelines are copies of the original's. WHAT FINDS THE SUBJECT: no detection model is downloaded or used. ffmpeg shrinks pictures taken every sampleSec seconds (default ${REFRAME.sampleSec}) to 128x128 grey, and plain code finds the most standing-out blob of local contrast (a bright or dark thing against a calmer background). It does not know people or faces; a busy background or several competing things can mislead it, a flat picture holds the camera still, and the answer reports how many pictures were held for lack of a clear subject. A real detector is a possible later ticket. focus overrides it: { x, y } (fixed) or [{ timeSec, x, y }] (hand-placed, straight lines between, timeSec from the clip's start on the timeline); x and y are 0 to 1 of the picture in the file from the top left, before crop, flip and turn. focus applies to every clip reframed in the call, so give segmentIds for one clip. SMOOTHING (no jitter): low-confidence pictures hold the last good position; a lone wrong picture is dropped (median of three); smoothSec (${rl('smoothSec')}, default ${REFRAME.smoothSec}) smooths the path both ways without lag; the dead zone (deadZone ${rl('deadZone')}, default ${REFRAME.deadZone}, a share of the window width) means the camera only moves when the subject strays from the middle, and then only as far as needed; maxSpeed (${rl('maxSpeed')}, default ${REFRAME.maxSpeed}, window widths per second) limits the move; the subject is never allowed past ${Math.round(REFRAME.safe * 100)}% of the way to the frame edge (this wins over the speed limit); keyframes are then thinned to at most maxKeyframes (${rl('maxKeyframes')}, default ${REFRAME.maxKeyframes}) per property, and a path that hardly moves becomes a fixed position with no keyframes. Respected: the clip's crop (the cropped picture is what fills the frame), flips, a turn of 0, 90, 180 or 270 degrees, a trim, constant speed (source time is mapped to timeline time), clips of another shape than the project, still images (one fixed position), and zoom (${rl('zoom')}, default 1) is an extra zoom on top of the fill; a clip already zoomed in beyond filling its old canvas keeps that extra zoom. Clips with scale or position keyframes are left alone and listed under skipped, unless replaceKeyframes is true (their scale and position keyframes are removed); clips with separate X and Y scale, other turns or rotation keyframes are skipped. Refused with nothing made: compound clips, reversed clips, speed curves, missing or other-computer media (use segmentIds to reframe only some clips; clips on other video tracks, e.g. picture-in-picture overlays, are reframed too unless left out). Text, stickers, effects and other overlays are NOT rearranged or resized (out of scope; they stay at the same fraction of the canvas). dryRun: true reads the pictures and returns the plan (scale, position, keyframe counts, held pictures per clip) and changes and copies nothing. UNVERIFIED in CapCut: the unit of position (taken as half the canvas width or height, y up), the direction of a turn and the order of flip and turn, and whether CapCut shows the result as computed; check the copy in CapCut. Limits: at most ${REFRAME.maxSamples} pictures per clip (the interval grows), ${REFRAME.maxSec / 3600} hours of picture per clip, ffmpeg stops after ${REFRAME.timeoutMs / 60000} minutes.`,
  { draft: z.string(), ...tlArg, ratio: z.enum(REFRAME_RATIOS), newName: z.string().optional().describe('name of the copy; default "<draft> <ratio>" with ":" replaced by "x"'),
    segmentIds: z.array(z.string()).min(1).max(500).optional().describe('only these clips (video tracks); default every clip of every video track'),
    focus: z.union([z.object({ x: z.number(), y: z.number() }), z.array(z.object({ timeSec: z.number(), x: z.number(), y: z.number() })).min(1).max(500)]).optional(),
    sampleSec: z.number().optional(), smoothSec: z.number().optional(), deadZone: z.number().optional(), maxSpeed: z.number().optional(), maxKeyframes: z.number().int().optional(), zoom: z.number().optional(),
    replaceKeyframes: z.boolean().optional(), dryRun: z.boolean().optional() },
  wrap(async a => {
    const name = a.newName ?? `${a.draft} ${a.ratio.replace(':', 'x')}`, dst = path.join(DRAFTS_DIR, name);
    const { d, unsaved } = view(a.draft, a.timeline);
    if (name !== path.basename(name) || !name || name.startsWith('.')) throw new Error(`invalid draft name: ${name}`);
    if (fs.existsSync(dst)) throw new Error(`draft already exists: ${name}; give another newName`);
    if (unsaved && !a.dryRun) throw new Error('the project has unsaved edits in this session, which a copy would not contain; call capcut_save or capcut_discard first');
    const { dryRun, newName: _n, draft: _d, timeline: _t, ratio: _r, ...opts } = a;
    const plan = d.reframePlan(a.ratio, opts);
    const shown = { ...plan, clips: plan.clips.map(({ _kf, _static, _replace, ...c }) => ({ ...c, ...(dryRun && { path: { positionX: (_kf.positionX || []).map(p => [+(p.us / US).toFixed(3), p.v]), positionY: (_kf.positionY || []).map(p => [+(p.us / US).toFixed(3), p.v]) } }) })) };
    if (dryRun) return { draft: a.draft, wouldCreate: name, dryRun: true, ...shown, note: 'nothing was copied or changed' };
    cloneDraft(a.draft, name);
    try {
      const copy = get(name, a.timeline);
      copy.edit('reframe', () => copy.reframeApply(plan));
      const problems = copy.validate();
      return { draft: name, copyOf: a.draft, ...shown, validation: problems, next: `the reframe is a session edit on "${name}": call capcut_save with draft "${name}" to write it (capcut_undo steps back)` };
    } catch (e) {
      open.delete(keyOf(name, a.timeline));
      try { fs.rmSync(dst, { recursive: true, force: true }); } catch {}   // the copy made a moment ago, so a failed reframe leaves nothing behind
      throw e;
    }
  }));

// capcut_list_slots / capcut_fill_template (CC-127)
s.tool('capcut_list_slots', 'List what a project offers as a template (CC-127), for capcut_fill_template. Read-only; includes unsaved session edits. mediaSlots: every video, image and audio clip of the timeline in timeline order (start, then track), each with a stable number (slot), segmentId, track, kind (video, image, audio), atSec, durSec, sourceDurSec (length of the file now used), srcStartSec, speed and file (the current file name only). textSlots: every text clip with slot, segmentId, track, atSec, durSec and its current text. Slot numbers count separately for media and text and stay the same while the clips do. Compound clips, stickers, effects and other things are not slots.',
  { draft: z.string(), ...tlArg },
  wrap(async a => { const { d, unsaved } = view(a.draft, a.timeline); return { draft: a.draft, ...d.templateSlots(), ...(unsaved && { unsavedEdits: true, unsavedNote: UNSAVED_NOTE }) }; }));

s.tool('capcut_fill_template', 'Use a project as a template (CC-127): make a COPY named newName and swap its clips and text for yours, keeping timing, position, scale, speed, effects, animations, fades, keyframes and text style. The original project is never changed. media is a list of { slot or segmentId (exactly one), file (absolute path) } and texts a list of { slot or segmentId, text } (numbers and ids from capcut_list_slots; slots you leave out stay as they are and are listed under unfilled). Media follows capcut_replace_media: the file must be the same kind as the slot (video for video, image for image, audio-only for audio; a mismatch is refused), a missing or unreadable file is refused, a file SHORTER than the part the clip plays is refused with the numbers (50 ms leeway; nothing is looped or stretched), a LONGER file is cut to the slot (the clip keeps its length; the part used starts at the clip\'s current in-point, and the answer says trimmed: true). Text follows capcut_edit_text (style kept). Every problem is checked before anything is copied and all are listed; if there is one, nothing is made. The copy is made with capcut_clone_draft\'s rules (CapCut must be closed; the original must have no unsaved edits in this session) and only the named timeline (default the main one) is filled; the copy\'s other timelines are copies of the original\'s. The fill is one session edit on the copy (one undo step): call capcut_save with draft = newName to keep it. dryRun: true checks everything and reports what would change, and copies nothing. Needs ffprobe. UNVERIFIED in CapCut: that the copy plays with the new media; check it.',
  { draft: z.string(), ...tlArg, newName: z.string().describe('name of the copy'),
    media: z.array(z.object({ slot: z.number().int().optional(), segmentId: z.string().optional(), file: z.string() })).max(500).optional(),
    texts: z.array(z.object({ slot: z.number().int().optional(), segmentId: z.string().optional(), text: z.string() })).max(500).optional(),
    dryRun: z.boolean().optional() },
  wrap(async a => {
    const name = a.newName, dst = path.join(DRAFTS_DIR, name);
    if (!name || name !== path.basename(name) || name !== name.trim() || name.startsWith('.')) throw new Error(`invalid draft name: ${JSON.stringify(name)}`);
    const { unsaved } = view(a.draft, a.timeline);
    if (fs.existsSync(dst)) throw new Error(`draft already exists: ${name}; give another newName`);
    if (unsaved) throw new Error('the project has unsaved edits in this session, which a copy would not contain; call capcut_save or capcut_discard first');
    if (!a.dryRun && capcutRunning()) throw new Error('CapCut is running. Quit it first: this tool makes a new project folder.');
    const media = a.media || [], texts = a.texts || [];
    // rehearse on a private in-memory copy of the saved original (never saved, never kept): every problem shows before anything is made
    const trial = new CapCutDraft(a.draft, a.timeline);
    const plan = trial.edit('fill_template', () => trial.fillTemplate(media, texts));
    const warnings = await carriedVoiceWarnings(trial.content, plan.filled.filter(f => f.type !== 'text').map(f => f.segmentId));
    if (a.dryRun) return { draft: a.draft, wouldCreate: name, dryRun: true, ...withWarnings(plan, warnings), note: 'nothing was copied or changed' };
    cloneDraft(a.draft, name);
    try {
      const copy = get(name, a.timeline);
      const r = copy.edit('fill_template', () => copy.fillTemplate(media, texts));
      const problems = copy.validate();
      return { draft: name, copyOf: a.draft, ...withWarnings(r, warnings), validation: problems, next: `the fill is a session edit on "${name}": call capcut_save with draft "${name}" to write it (capcut_undo steps back)` };
    } catch (e) {
      open.delete(keyOf(name, a.timeline));
      try { fs.rmSync(dst, { recursive: true, force: true }); } catch {}
      throw e;
    }
  }));

// capcut_track_object / capcut_follow_track (CC-126)
const trackSample = z.object({ timeSec: z.number(), x: z.number(), y: z.number(), confidence: z.number().optional() });
s.tool('capcut_track_object', `Follow a chosen area of a video clip and answer where it is on the canvas over time (CC-126), all local: ffmpeg shrinks the pictures to small grey frames and plain code follows the box by its look (template matching with a search window around the last position; no model, no download). Changes NOTHING. Give draft, segmentId (a clip on a video track; still images are refused), box and atSec. box: { x, y, width, height } as fractions 0 to 1 of the picture in the file, from the top left (before crop, flip and turn), drawn around the object as it looks at atSec, with some detail or edge inside (a flat colour is refused). atSec: seconds on the timeline, inside the clip. Tracking runs forward to the clip's end and backward to its start, sampled sampleFps pictures per second (${TRACK.fpsRange[0]} to ${TRACK.fpsRange[1]}, default ${TRACK.sampleFps}; at most ${TRACK.maxSamples} pictures, so a long clip is sampled less often). Each sample has a confidence from 0 to 1 (the correlation with the box's look). When the confidence stays below minConfidence (${TRACK.confidenceRange[0]} to ${TRACK.confidenceRange[1]}, default ${TRACK.minConfidence}) for ${TRACK.lostRun} samples in a row, tracking STOPS and is reported as lostAtSec (forward) or lostBeforeSec (backward); a single bad sample is ridden out by holding the last position. The answer's trackData (kind capcut-mcp-track) gives x and y as fractions of the CANVAS from the top left, already corrected for the clip's position, scale (keyframes are followed), crop, flips and quarter turns; pass it unchanged to capcut_follow_track. Refused: not a video clip, reversed or speed-curve clips, stretched (separate X/Y scale) or freely rotated clips, rotation keyframes, missing media, a box outside the picture, atSec outside the clip. Works on a copy of nothing: the media file is only read, no temp files are written (frames are piped from ffmpeg, which stops after ${TRACK.timeoutMs / 60000} minutes). Limits: it follows by appearance only (no recognition); a turn, a big change of size, blur, a cut or a look-alike nearby can lose it or pull it away; something faster than about ${Math.round(TRACK.searchFrac * 100)}% of the picture width per sample is lost. dryRun: true checks the input and shows the plan (picture count, sizes) without reading the media. Includes unsaved session edits.`,
  { draft: z.string(), ...tlArg, segmentId: z.string(), box: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }), atSec: z.number(),
    sampleFps: z.number().optional(), minConfidence: z.number().optional(), dryRun: z.boolean().optional() },
  wrap(async a => {
    const { d, unsaved } = view(a.draft, a.timeline);
    const r = d.trackObject(a.segmentId, { box: a.box, atSec: a.atSec, sampleFps: a.sampleFps, minConfidence: a.minConfidence, dryRun: a.dryRun });
    return { draft: a.draft, ...r, ...(unsaved && { unsavedEdits: true, unsavedNote: UNSAVED_NOTE }) };
  }));

s.tool('capcut_follow_track', `Make a text, image, video, sticker or shape clip follow what capcut_track_object tracked (CC-126), with position keyframes (capcut_set_keyframes' mechanism). Give draft, targetSegmentId (the overlay; on the timeline, not the tracked clip itself) and trackData (as returned). The overlay's centre goes to the tracked point plus offset ({ x, y } fractions of the canvas, e.g. y -0.1 puts it a tenth of the canvas height above). Its old positionX and positionY keyframes are replaced and its own position becomes the first key; its scale and other keyframes are untouched. The path is thinned to at most maxKeyframes (default ${TRACK.maxKeyframes}, at most ${TRACK.maxKeyframes}) per property within about 2 px on a 1080 canvas; a path that hardly moves becomes a fixed position with no keyframes. Before the first tracked sample and after the last one the overlay holds the nearest position. LOST TRACKING: if trackData has lostAtSec, onLost "hold" (default) keeps the overlay where the object was last seen until its end, and "stop" shortens the overlay so that it ends at lostAtSec (the only change besides the keys; one undo step); the answer repeats lostAtSec and says what was done. The track must have been measured on the current canvas size (refused otherwise) and must overlap the overlay in time. Text clips: keyframes on text have no real example (UNVERIFIED in CapCut). Refused while CapCut is running (unless dryRun). dryRun: true shows the keyframes that would be written and changes nothing. Session edit, one undo step; capcut_save keeps it.`,
  { draft: z.string(), ...tlArg, targetSegmentId: z.string(), trackData: z.object({ kind: z.string(), version: z.number(), sourceSegmentId: z.string().optional(), canvas: z.object({ width: z.number(), height: z.number() }), atSec: z.number().optional(), stepSec: z.number().optional(), minConfidence: z.number().optional(),
      lostAtSec: z.number().nullable().optional(), lostBeforeSec: z.number().nullable().optional(), samples: z.array(trackSample).min(1).max(2000) }),
    offset: z.object({ x: z.number().optional(), y: z.number().optional() }).optional(), onLost: z.enum(['hold', 'stop']).optional(), maxKeyframes: z.number().int().optional(), dryRun: z.boolean().optional() },
  wrap(async a => {
    const opts = { offset: a.offset, onLost: a.onLost, maxKeyframes: a.maxKeyframes };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.followTrack(a.targetSegmentId, a.trackData, { ...opts, dryRun: true }) };
    if (capcutRunning()) throw new Error('CapCut is running. Quit it first: this tool changes the project, which CapCut would overwrite.');
    return { draft: a.draft, ...edit(a, 'follow_track', d => d.followTrack(a.targetSegmentId, a.trackData, opts)) };
  }));

// capcut_find_pauses / capcut_remove_ranges (CC-121)
s.tool('capcut_find_pauses', `List the silences and the filler words (um, uh, er, hmm ...) of a video or audio clip, so that you can pick what to cut. Changes nothing. Give draft and segmentId. Silences come from the sound itself (ffmpeg silencedetect: quieter than noiseDb, ${PAUSES.noiseDb} dB by default, at least minSec long on the timeline, default ${PAUSES.minSec} s); filler words come from the transcript (needs the whisper tool of capcut_transcribe; word times are approximate, so give a filler a little room). kinds picks "silence", "filler" or both (default both; without a speech model the silences are still listed, with fillersSkipped saying why). Extra filler words (single words) can be given in fillers. Every item has an id (s1, s2 ... and f1, f2 ...), kind, startSec and endSec on the TIMELINE (the clip's trim and speed are followed: timeline = clip start + (time in the file - source in-point) / speed), sourceStartSec/sourceEndSec in the file, and for a filler its text. Pass the ones you approve, as { kind, startSec, endSec }, to capcut_remove_ranges. Reversed clips and clips with a speed curve are refused. ${LOCAL_NOTE}`,
  { draft: z.string(), ...tlArg, segmentId: z.string(), minSec: z.number().min(0.05).max(60).optional().describe(`shortest silence listed, default ${PAUSES.minSec}`),
    noiseDb: z.number().min(-90).max(0).optional().describe(`sound below this level is silence, default ${PAUSES.noiseDb}; raise it (for example -30) when a quiet background hum hides the silences`),
    kinds: z.array(z.enum(['silence', 'filler'])).min(1).max(2).optional(), fillers: z.array(z.string().min(1).max(30)).max(50).optional().describe('more filler words, one word each'), ...speechArgs },
  wrap(async a => {
    const kinds = new Set(a.kinds || ['silence', 'filler']), minSec = a.minSec ?? PAUSES.minSec;
    const { d } = view(a.draft, a.timeline), clip = clipAudioSource(d.content, d.dir, a.segmentId);
    if (!fs.existsSync(clip.file)) throw new Error(`the media file of clip ${a.segmentId} is missing on this computer`);
    const items = [], out = { draft: a.draft, segmentId: a.segmentId, timesAre: 'seconds on the timeline (trim and speed applied)', clipStartSec: sec3(clip.targetStartUs), clipEndSec: sec3(clip.targetStartUs + clip.targetDurUs), speed: clip.speed };
    const tl = rel => clip.targetStartUs + rel / clip.speed;
    if (kinds.has('silence')) {
      silencesInFile(clip.file, { startUs: clip.srcStartUs, durUs: clip.srcDurUs, minSrcSec: minSec * clip.speed, noiseDb: a.noiseDb })
        .forEach(([x, y], i) => items.push({ id: `s${i + 1}`, kind: 'silence', startSec: sec3(tl(x)), endSec: sec3(tl(y)), durSec: sec3((y - x) / clip.speed), sourceStartSec: sec3(clip.srcStartUs + x), sourceEndSec: sec3(clip.srcStartUs + y) }));
    }
    if (kinds.has('filler')) {
      try {
        const r = await transcribeClip(clip, a), extra = a.fillers || [];
        r.words.filter(w => isFiller(w.text, extra)).forEach((w, i) => items.push({ id: `f${i + 1}`, kind: 'filler', text: w.text, startSec: sec3(w.startUs), endSec: sec3(w.endUs), durSec: sec3(w.endUs - w.startUs),
          sourceStartSec: sec3(clip.srcStartUs + (w.startUs - clip.targetStartUs) * clip.speed), sourceEndSec: sec3(clip.srcStartUs + (w.endUs - clip.targetStartUs) * clip.speed) }));
        out.wordsHeard = r.words.length; if (r.timingNote) out.timingNote = r.timingNote;
      } catch (e) { if (kinds.size === 1) throw e; out.fillersSkipped = e.message; }
    }
    items.sort((x, y) => x.startSec - y.startSec || x.endSec - y.endSec);
    return { ...out, silenceCount: items.filter(i => i.kind === 'silence').length, fillerCount: items.filter(i => i.kind === 'filler').length, items: items.slice(0, 1000), ...(items.length > 1000 && { itemsTruncated: true }),
      note: 'nothing was changed; pass the items you approve to capcut_remove_ranges' };
  }));

s.tool('capcut_remove_ranges', `Remove the approved time ranges from the timeline and close the gaps (CC-121; the ranges come from capcut_find_pauses, startSec/endSec on the timeline). A ripple delete of each range on EVERY track except skipTracks: video and audio clips that cross a range edge are split there like capcut_split_segment (a fade in stays on the first piece, a fade out on the last), the parts inside are deleted, text/sticker/effect/filter clips (captions) that cross an edge are shortened and the ones fully inside are deleted, and everything after moves left by the range's length, so the tracks stay in step. Ranges that overlap or touch are merged first. Each merged range keeps padSec (default ${PAUSES.padSec}) at both ends, so the edges of speech are not clipped (an end that belongs to a range with kind "filler" keeps no padding: the word is what goes), and is moved inward to whole frames; a range shorter than a frame after that is skipped (listed under skipped). Ranges past the end of the timeline are skipped. Refused with nothing changed: a split of a reversed, speed-curve or compound clip; a clip with a transition at a cut; a shortened caption with keyframes; markers or other time-anchored data in the timeline (as capcut_ripple_delete); a group with clips on a skipped track and on a cut one. skipTracks (for example music that should not be cut) are not moved, so they drift out of step: listed in warnings. Split-off pieces are not in the group of the piece before the cut (as after capcut_split_segment). dryRun true shows the result and changes nothing. One session edit, one undo step: capcut_save keeps it, capcut_undo takes it back.`,
  { draft: z.string(), ...tlArg, ranges: z.array(z.object({ id: z.string().max(40).optional(), kind: z.enum(['silence', 'filler']).optional().describe('as in capcut_find_pauses; a filler keeps no padding at its own edge, because the word itself is what is removed'), startSec: z.number().min(0), endSec: z.number().positive() })).min(1).max(PAUSES.maxRanges),
    padSec: z.number().min(0).max(2).optional().describe(`kept on each side of a range, default ${PAUSES.padSec}`), skipTracks: rippleArgs.skipTracks, dryRun: z.boolean().optional() },
  wrap(async a => {
    const o = { padUs: a.padSec === undefined ? Math.round(PAUSES.padSec * US) : sec(a.padSec), skipTracks: a.skipTracks, dryRun: !!a.dryRun };
    const rs = a.ranges.map(r => { if (!(r.endSec > r.startSec)) throw new Error(`range ${r.id || ''}: endSec must be after startSec`); return { startUs: sec(r.startSec), endUs: sec(r.endSec), noPad: r.kind === 'filler' }; });
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.removeRanges(rs, o) };
    return edit(a, 'remove_ranges', d => ({ draft: a.draft, ...d.removeRanges(rs, o) }));
  }));

// capcut_read_transcript / capcut_keep_transcript (CC-122)
// The clips of one video/audio track whose speech is read, and the words of each as ids w1, w2 ... in timeline order.
const transcriptClips = (d, trackIndex) => {
  const tracks = d.content.tracks || [];
  let ti = trackIndex;
  if (ti === undefined) { ti = tracks.findIndex(t => (t.type === 'video' || t.type === 'audio') && (t.segments || []).length); if (ti < 0) throw new Error('there is no video or audio clip on this timeline'); }
  const tr = tracks[ti];
  if (!tr) throw new Error(`there is no track ${ti}`);
  if (tr.type !== 'video' && tr.type !== 'audio') throw new Error(`track ${ti} is a ${tr.type} track; only video and audio tracks have speech`);
  const clips = [], skipped = [];
  for (const seg of (tr.segments || []).filter(x => x && x.target_timerange).sort((x, y) => x.target_timerange.start - y.target_timerange.start)) {
    try { clips.push(clipFacts(d.content, d.dir, tr, ti, seg)); } catch (e) { skipped.push({ segmentId: seg.id, reason: e.message }); }
  }
  if (!clips.length) throw new Error(`no clip on track ${ti} can be transcribed${skipped.length ? ': ' + skipped[0].reason : ''}`);
  for (let i = 1; i < clips.length; i++) if (clips[i].targetStartUs < clips[i - 1].targetStartUs + clips[i - 1].targetDurUs) throw new Error(`clips ${clips[i - 1].segmentId} and ${clips[i].segmentId} overlap on track ${ti}; a transcript needs clips one after the other`);
  return { ti, clips, skipped, hasTracks: tracks.map((t, i) => ({ i, t })).filter(x => (x.t.type === 'video' || x.t.type === 'audio') && (x.t.segments || []).length).map(x => x.i) };
};
const wordView = w => ({ id: w.id, text: w.text, startSec: sec3(w.startUs), endSec: sec3(w.endUs) });

s.tool('capcut_read_transcript', `Read the speech of one video or audio track as numbered words, so that you can choose what to keep with capcut_keep_transcript (CC-122). Changes nothing. trackIndex picks the track (default: the first video or audio track with clips; a voice that exists on two tracks is read from one only); every clip on it is transcribed with the local whisper tool (as capcut_transcribe; trim, position and constant speed are followed) and the words are numbered w1, w2 ... in timeline order across clips, with startSec/endSec on the TIMELINE. The answer lists passages (runs of words with no pause of ${TRANSCRIPT.passageGapUs / US} s or more inside one clip) and is paged: offset (word number to start at, default 0) and limit (default ${TRANSCRIPT.pageWords}, at most ${TRANSCRIPT.maxPageWords}); nextOffset says where the next page starts. The transcript is remembered by this server for capcut_keep_transcript: reading again after nothing changed gives the same ids without transcribing again; capcut_keep_transcript applies its ids to the latest read of this timeline, so pass the transcriptId from this answer to be sure they come from this read; the staleness check only fingerprints the clip layout and media paths, so read again after replacing the contents of a media file; if the clips of the track change (a cut, a move, a trim, a speed change), the ids are stale and the track must be read again. Clips that cannot be transcribed (images, reversed, speed curve, missing media) are listed in skipped. Word times from whisper are approximate. ${LOCAL_NOTE}`,
  { draft: z.string(), ...tlArg, trackIndex: z.number().int().min(0).optional(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(TRANSCRIPT.maxPageWords).optional(), ...speechArgs },
  wrap(async a => {
    const { d } = view(a.draft, a.timeline), { ti, clips, skipped, hasTracks } = transcriptClips(d, a.trackIndex);
    for (const c of clips) if (!fs.existsSync(c.file)) throw new Error(`the media file of clip ${c.segmentId} is missing on this computer`);
    const key = keyOf(a.draft, a.timeline), signature = layoutSignature(clips), want = `${a.language || ''}\0${a.model || ''}`;
    let t = recall(key);
    if (!t || t.signature !== signature || t.want !== want) {
      const words = []; let timingNote;
      for (const c of clips) {
        const r = await transcribeClip(c, a); if (r.timingNote) timingNote = r.timingNote;
        for (const w of r.words) words.push({ text: w.text, startUs: w.startUs, endUs: w.endUs, segmentId: c.segmentId });
      }
      words.sort((x, y) => x.startUs - y.startUs || x.endUs - y.endUs);
      if (words.length > TRANSCRIPT.maxIds) throw new Error(`more than ${TRANSCRIPT.maxIds} words; read a shorter track`);
      words.forEach((w, i) => { w.id = `w${i + 1}`; });
      t = { signature, want, trackIndex: ti, words, clips, skipped, timingNote };
      remember(key, t);
    }
    const total = t.words.length, offset = Math.min(a.offset ?? 0, total), limit = a.limit ?? TRANSCRIPT.pageWords, end = Math.min(total, offset + limit);
    return { draft: a.draft, trackIndex: ti, ...(hasTracks.length > 1 && { otherTracksWithClips: hasTracks.filter(i => i !== ti) }), timesAre: 'seconds on the timeline',
      transcriptId: signature, wordCount: total, offset, shown: end - offset, ...(end < total && { nextOffset: end }),
      clips: clips.map(c => ({ segmentId: c.segmentId, startSec: sec3(c.targetStartUs), endSec: sec3(c.targetStartUs + c.targetDurUs), speed: c.speed })),
      ...(t.skipped.length && { skipped: t.skipped }), ...(t.timingNote && { timingNote: t.timingNote }),
      passages: passagesOf(t.words, offset, end).map(p => ({ segmentId: p.segmentId, firstId: p.firstId, lastId: p.lastId, startSec: sec3(p.startUs), endSec: sec3(p.endUs), text: p.words.map(w => w.text).join(' '), words: p.words.map(wordView) })),
      note: 'pass the ids to keep (w3, or ranges like "w5-w9") to capcut_keep_transcript; everything else on this track is removed' };
  }));

s.tool('capcut_keep_transcript', `Keep only the chosen words of a transcript and remove the rest, closing the gaps (CC-122; ids from capcut_read_transcript of the same project, timeline and track, which must be read first). wordIds lists the words to keep: ids such as "w3" or ranges such as "w5-w9" (kept in transcript order, a repeated id counts once with a warning). Every run of removed words becomes one cut, and the cutting is capcut_remove_ranges: a ripple delete on EVERY track except skipTracks (clips are split at the cut, captions and other clips that cross it are shortened or removed, everything later moves left), so captions and other tracks stay in step. Silence next to a kept word keeps padSec (default ${TRANSCRIPT.padSec}) so speech is not clipped; cuts are moved inward to whole frames, so up to one frame of a removed word can remain. A run of removed words at the start or end of the track is cut out up to the track's edge; pauses between kept words that follow each other are NOT cut (use capcut_find_pauses for those). Refused with nothing changed: no earlier read, or the clips of the track changed since the read (stale ids; read again), an unknown id, an empty list, ids not in transcript order (reordering passages is not supported: moving passages would need every track cut at every passage edge and put back together, and a caption that spans two passages has no right place), and everything capcut_remove_ranges refuses (reversed, speed-curve or compound clips at a cut, a transition at a cut, keyframed captions that would be shortened, markers, a group spanning skipped and cut tracks). Whisper's word times are approximate: dryRun true shows the cuts (cutsSec with the words each removes) and changes nothing, so check them first. Without transcriptId the ids apply to the latest read of this timeline (recommended: pass transcriptId from that read). The stale check only fingerprints the clip layout and media paths, not the contents of a media file: read again after replacing a file. One session edit, one undo step.`,
  { draft: z.string(), ...tlArg, wordIds: z.array(z.union([z.string().max(30), z.number().int()])).min(1).max(TRANSCRIPT.maxIds), transcriptId: z.string().max(40).optional().describe('the transcriptId of the read these ids come from; refused if the track has changed since'),
    padSec: z.number().min(0).max(2).optional().describe(`silence kept next to each kept word, default ${TRANSCRIPT.padSec}`), skipTracks: rippleArgs.skipTracks, dryRun: z.boolean().optional() },
  wrap(async a => {
    const key = keyOf(a.draft, a.timeline), t = recall(key);
    if (!t) throw new Error('there is no transcript of this project and timeline in this session; call capcut_read_transcript first; nothing changed');
    const { d } = view(a.draft, a.timeline), now = transcriptClips(d, t.trackIndex);
    if (layoutSignature(now.clips) !== t.signature || (a.transcriptId && a.transcriptId !== t.signature)) throw new Error('the transcript is stale: the clips of the track changed since capcut_read_transcript (or the ids come from an older read); read it again and choose the ids again; nothing changed');
    const nums = parseWordIds(a.wordIds, t.words.length), warnings = [];
    for (let i = 1; i < nums.length; i++) if (nums[i] < nums[i - 1]) throw new Error(`the ids are not in transcript order (w${nums[i]} comes after w${nums[i - 1]}); reordering passages is not supported, so give the ids in the order of the transcript; nothing changed`);
    const kept = new Set(nums.map(n => n - 1));
    if (kept.size < nums.length) warnings.push(`${nums.length - kept.size} repeated id(s) were counted once`);
    const padUs = a.padSec === undefined ? Math.round(TRANSCRIPT.padSec * US) : sec(a.padSec);
    const first = t.clips[0], last = t.clips[t.clips.length - 1];
    const { cuts, skipped } = planCuts(t.words, kept, { padUs, trackStartUs: first.targetStartUs, trackEndUs: last.targetStartUs + last.targetDurUs });
    const out = { draft: a.draft, trackIndex: t.trackIndex, wordCount: t.words.length, keptCount: kept.size, removedWordCount: t.words.length - kept.size,
      cutsSec: cuts.map(c => ({ startSec: sec3(c.startUs), endSec: sec3(c.endUs), removesWords: c.firstWord === c.lastWord ? `w${c.firstWord}` : `w${c.firstWord}-w${c.lastWord}`, text: t.words.slice(c.firstWord - 1, c.lastWord).map(w => w.text).join(' ') })),
      ...(skipped.length && { cutsSkipped: skipped }) };
    if (t.skipped.length) warnings.push(`${t.skipped.length} clip(s) on the track have no transcript (skipped in the read) and are cut like the rest where a cut passes them`);
    if (!cuts.length) return { ...out, removedCount: 0, removedSec: 0, note: 'every word is kept; nothing was removed', ...(warnings.length && { warnings }) };
    const o = { padUs: 0, skipTracks: a.skipTracks, dryRun: !!a.dryRun };   // the padding is already in the cuts
    const rs = cuts.map(c => ({ startUs: c.startUs, endUs: c.endUs, noPad: true }));
    const done = a.dryRun ? view(a.draft, a.timeline).d.removeRanges(rs, o) : edit(a, 'keep_transcript', dd => dd.removeRanges(rs, o));
    const w = [...(done.warnings || []), ...warnings]; delete done.warnings;
    return { ...out, ...done, ...(w.length && { warnings: w }), ...(!a.dryRun && { note: 'the earlier transcript is stale now; read it again before another keep' }) };
  }));

let BLEND_LIST = ''; try { BLEND_LIST = ' The installed app offers: ' + blendNames(blendModes()).join(', ') + '.'; } catch { /* listed in the error when used */ }
// capcut_set_text_effect / capcut_set_text_bubble (CC-084): the asset as this timeline already has it, else (effects only) CapCut's catalogue
const removesAsset = v => {
  if (v !== null && !v.trim()) throw new Error('asset is empty; give a name or an id, or null, "none" or "off" to remove; nothing changed');
  return v === null || /^\s*(none|off)\s*$/i.test(v);
};
const oneOfProject = (content, type, q, noun) => {
  const mine = projectAssets(content, type, q);
  if (mine.length > 1) throw new Error(`"${q}" matches ${mine.length} ${noun}s this project uses (${mine.map(m => `${m.name} ${m.resource_id}`).join('; ')}); use the id`);
  return mine[0];
};
async function resolveTextEffect(content, query) {
  const t = oneOfProject(content, 'text_effect', query, 'text effect');
  if (t) {
    const fill = projectFill(content, t) || folderFill(t.path) || folderFill(localAsset(t.resource_id || t.effect_id).path);
    if (!fill) throw new Error(`"${t.name}" is in this project, but no text shows its fill and its folder has none this tool can write; nothing changed. Apply it in CapCut once, or copy it with capcut_copy_asset from a clip that shows it`);
    return { material: t, fill };
  }
  let r;
  try { r = await findTextEffect(query); } catch (e) { throw new Error(`"${query}" is not a text effect this project uses, and the catalogue could not be read: ${e.message}`); }
  if (r.ambiguous) throw new Error(`"${query}" matches several text effects (${r.ambiguous.map(a => `${a.name} [${a.id}]${a.category ? ' in ' + a.category : ''}`).join('; ')}); use the id`);
  if (r.none) throw new Error(`no text effect "${query}" in this project or in CapCut's cached catalogue (see capcut_search_assets with type text_effect)`);
  const f = r.found, id = f.resourceId || f.id, local = localAsset(id);
  const why = restrictedReason({ categoryName: f.category || '', name: f.name, markers: local.markers });
  if (why) throw new Error(`"${f.name}" is refused: ${why}. AI text effects are not supported (the check is a guess from category and file names, UNVERIFIED); nothing changed`);
  if (!local.downloaded) throw new Error(`"${f.name}" is not downloaded in CapCut on this computer (this tool does not download anything and does not invent its folder). Click it in CapCut's Text > Effects panel once, then try again`);
  const fill = folderFill(local.path);
  if (!fill) throw new Error(`"${f.name}" has no picture fill in its folder that this tool knows how to write (only that kind has a real example); nothing changed. Apply it in CapCut, then it can be reused`);
  return { material: textEffectMaterial({ effectId: id, name: f.name, path: local.path, categoryName: f.category }), fill, pro: !!f.isPro };
}
function resolveTextBubble(content, query) {
  const t = oneOfProject(content, 'text_shape', query, 'text bubble');
  if (!t) throw new Error(`no text bubble "${query}" on this timeline, and CapCut's cached catalogue does not say which items are bubbles, so none is invented; nothing changed. Add the bubble in CapCut once, or copy one from another project (capcut_list_used_assets type text_bubble, then capcut_copy_asset)`);
  return { material: t };
}
const textAssetTool = (name, label, description, assetDoc, resolve, method) => s.tool(name, description,
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the text clip (see capcut_read_timeline)'), asset: z.string().nullable().describe(assetDoc), dryRun: z.boolean().optional().describe('only report what would change') },
  wrap(async a => {
    const asset = removesAsset(a.asset) ? null : await resolve(view(a.draft, a.timeline).d.content, a.asset);
    const o = { asset, dryRun: a.dryRun === true };
    if (o.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d[method](a.segmentId, o) };
    return edit(a, label, d => ({ draft: a.draft, ...d[method](a.segmentId, o) }));
  }));
textAssetTool('capcut_set_text_effect', 'set_text_effect', 'Set, change or remove the ready-made text effect of a text clip (CC-084). asset: the effect\'s name or id, looked up among the text effects this timeline already uses, then in CapCut\'s cached catalogue (capcut_search_assets type text_effect; it must be downloaded in CapCut, nothing is downloaded or invented); null, "none" or "off" removes the effect and gives the text a plain fill in its own colour. The effect covers the whole text (every styled part); font, size, bold and italic stay. A clip has one effect: setting another replaces it. Text templates and non-text clips are refused, AI effects are not supported. A text or effect shared with another clip is left as it is there. Session edit, one undo step; call capcut_save to persist.',
  'text effect name or id; null, "none" or "off" removes it', resolveTextEffect, 'setTextEffect');
textAssetTool('capcut_set_text_bubble', 'set_text_bubble', 'Set, change or remove the ready-made bubble of a text clip (CC-084). asset: the name or id of a bubble this timeline already uses (add it once in CapCut, or bring one from another project with capcut_copy_asset); the catalogue cannot be used because it does not say which items are bubbles. null, "none" or "off" removes the bubble. The text and its style are not touched. A clip has one bubble: setting another replaces it. Text templates and non-text clips are refused. No real project with a bubble was available, so the layout is UNVERIFIED in CapCut. Session edit, one undo step; call capcut_save to persist.',
  'bubble name or id; null, "none" or "off" removes it', resolveTextBubble, 'setTextBubble');

s.tool('capcut_set_blend', 'Set, change or remove the blend mode of a video or image clip (CC-041). mode: one of the blend modes of the installed CapCut app (read from the app\'s own MixMode.json, so the list matches the app; an unknown name is refused with the valid ones listed), or null / "normal" to remove the blend. amount: 0 to 1, the strength of the blend (omit to keep the current one; a new blend starts at 1); the clip\'s own opacity is not touched. A clip has one blend: setting another changes it. Text, audio, sticker and compound clips are refused. A clip on the main track (index 0) has nothing below it, so a warning is given. Nothing is downloaded. Session edit, one undo step; call capcut_save to persist.' + BLEND_LIST,
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the video or image clip (see capcut_read_timeline)'), mode: z.string().nullable().optional().describe('blend mode name (e.g. "Multiply"), or null / "normal" to remove it; an unknown name lists the valid ones'), amount: z.number().optional().describe('strength 0 to 1 (omit to keep; 1 for a new blend)') },
  wrap(async (a) => {
    const off = a.mode == null || /^\s*(normal|none|off)?\s*$/i.test(a.mode);
    const mode = off ? null : findBlendMode(blendModes(), a.mode);
    return edit(a, 'set_blend', d => d.setBlend(a.segmentId, { mode, amount: a.amount }));
  }));

s.tool('capcut_set_mask', 'Set, change or remove the mask of a video or image clip (CC-043). shape: line, mirror (parallel lines), circle, rectangle, heart or star, or "none" to remove the mask and its material. Units: x and y are the centre of the mask, -1 to 1 across the clip (0 is the middle, 1 the edge; the sign of y is UNVERIFIED); width and height are fractions 0 to 1 of the clip (a line mask ignores its size); rotation is degrees (-360 to 360); feather and round (rounded corners, only a rectangle shows them) 0 to 1; invert true shows what is outside the shape. Anything left out keeps the mask\'s current value (a new mask: x 0, y 0, width 0.5, height 0.5, rotation 0, feather 0, round 0, invert false); a number outside its range is refused. A clip has one mask: setting another changes it in place (a mask shared with another clip, for example after a split, is copied first). Text, audio, sticker and compound clips are refused. No real project holds a mask: the material is built from CapCut\'s own schema and catalogue, so the stored layout and the units are UNVERIFIED in CapCut. The mask is fixed (not tracked or animated). Session edit, one undo step; call capcut_save to persist.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the video or image clip (see capcut_read_timeline)'), shape: z.enum(MASK_SHAPE_NAMES), x: z.number().optional().describe('centre x, -1 to 1 (0 = middle)'), y: z.number().optional().describe('centre y, -1 to 1 (0 = middle)'),
    width: z.number().optional().describe('0 to 1, fraction of the clip'), height: z.number().optional().describe('0 to 1, fraction of the clip'), rotation: z.number().optional().describe('degrees, -360 to 360'), feather: z.number().optional().describe('0 to 1'),
    invert: z.boolean().optional(), round: z.number().optional().describe('rounded corners, 0 to 1 (rectangle)') },
  wrap(async (a) => {
    const shape = a.shape === 'none' ? null : findMaskShape(a.shape);
    return edit(a, 'set_mask', d => d.setMask(a.segmentId, { shape, x: a.x, y: a.y, width: a.width, height: a.height, rotation: a.rotation, feather: a.feather, round: a.round, invert: a.invert }));
  }));

s.tool('capcut_set_chroma_key', 'Set, change or remove the chroma key (green screen) of a video or image clip (CC-045), so the layer below shows through the key colour. color: "#rrggbb" (or "#rgb"; stored as "#RRGGBBFF", the app\'s #RRGGBBAA form; an alpha other than ff is refused) of the screen; strength and shadow: 0 to 100 as the CapCut panel shows them (stored as 0 to 1). A new key needs a color and starts at strength 50, shadow 0 (my choice: strength 0 removes nothing); on a change anything left out keeps its current value. color null (or remove true) removes the key and its material. capcut_suggest_chroma_color finds the colour from a frame. A clip has one key: setting another changes it in place (a key shared with another clip, for example after a split, is copied first). Text, audio, sticker and compound clips are refused. A clip on the main track has nothing below it, so the key shows black there. No real project holds a chroma key: the material is built from CapCut\'s own schema and effect, so the stored layout is UNVERIFIED in CapCut (the colour form comes from the app\'s own command line tool). Session edit, one undo step; call capcut_save to persist.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the video or image clip (see capcut_read_timeline)'), color: z.string().nullable().optional().describe('"#rrggbb"; null removes the key'), strength: z.number().optional().describe('0 to 100'), shadow: z.number().optional().describe('0 to 100'), remove: z.boolean().optional().describe('true removes the key (same as color null)') },
  wrap(async a => edit(a, 'set_chroma_key', d => d.setChromaKey(a.segmentId, { color: a.color, strength: a.strength, shadow: a.shadow, remove: a.remove === true }))));

s.tool('capcut_set_speed_curve', 'Set, replace or remove the speed curve of a video or audio clip (CC-049) and fit the clip length to it. Give exactly one of: points (a list of { x, y }: x = position in the clip\'s SOURCE range 0..1, first 0, last 1, strictly increasing; y = speed multiplier 0.1..10; 2 to 50 points), preset (our own names: ramp-up, ramp-down, bounce, pulse, hero-time), or remove true (a clip that has a curve goes back to a constant speed: speed, default 1; one without a curve is refused). The source range stays; the clip gets the length the curve implies: source length times the integral of 1/speed, speed taken as a straight line between points (exact for that, rounded to a microsecond; constant-speed curves match set_props speed exactly). The average speed is stored on the clip. Refused with nothing changed when a longer clip would run into the next clip on its track (the answer says how much room is needed) unless ripple true shifts the later clips of that track (other tracks stay); a refused or dryRun call changes nothing, dryRun returns the new length. Keyframes are moved so they stay on the same picture; fades and animations are not refitted (validate warns). A clip with a curve cannot be split, trimmed by length or given a set_props speed: remove the curve first. Photos, text, compound and reversed clips are refused; audio pitch follows the speed (warning). No real project holds a speed curve: the stored layout (curve_speed.speed_points of { x, y }, mode 1) and the straight-line interpolation are UNVERIFIED in CapCut, so the length CapCut shows may differ. Session edit, one undo step; call capcut_save to persist.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the video or audio clip (see capcut_read_timeline)'), points: z.array(z.object({ x: z.number(), y: z.number() })).optional().describe('custom curve: [{ x: 0, y: 1 }, { x: 0.5, y: 3 }, { x: 1, y: 1 }]'), preset: z.enum(['ramp-up', 'ramp-down', 'bounce', 'pulse', 'hero-time']).optional(), remove: z.boolean().optional().describe('true removes the curve'), speed: z.number().optional().describe('with remove: the constant speed to return to (default 1)'), ripple: z.boolean().optional().describe('shift later clips on the same track by the length change'), dryRun: z.boolean().optional().describe('only report the new length') },
  wrap(async a => {
    const o = { points: a.points, preset: a.preset, remove: a.remove === true, speed: a.speed, ripple: a.ripple === true };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.setSpeedCurve(a.segmentId, { ...o, dryRun: true }) };
    return edit(a, 'set_speed_curve', d => ({ draft: a.draft, ...d.setSpeedCurve(a.segmentId, o) }));
  }));

s.tool('capcut_suggest_chroma_color', 'Suggest the colour to key out of a video or image clip (CC-045): one frame of the clip\'s own media is read with ffmpeg, squeezed to 64x64 pixels, and the most common hue among its saturated pixels (12 hue bins, saturation >= 0.3, brightness >= 0.2) gives the answer as "#RRGGBB" (the mean colour of that bin), with its share of the frame. A grey, black or white frame has no saturated colour: the most common colour is returned with saturated false and a warning. atSec is a timeline time inside the clip (default: its first frame). Read-only: nothing is changed. Missing media, compound, text, audio and sticker clips are refused; ffmpeg must be installed.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the video or image clip'), atSec: z.number().min(0).optional().describe('timeline time in seconds, inside the clip') },
  wrap(async a => ({ draft: a.draft, ...view(a.draft, a.timeline).d.suggestChromaColor(a.segmentId, { atSec: a.atSec }) })));

s.tool('capcut_set_background', 'Set the canvas background of a video or image clip: the area around it when it is scaled down (CC-042). type "none" (the default look: no colour), "color" (color "#rrggbb"), "blur" (blur 0..1, snapped to the nearest of the four CapCut levels 0.0625, 0.375, 0.75, 1; default 0.375 or the clip\'s current level) or "image" (file: absolute path of an image; it is checked like a cover image, then COPIED into <project>/Resources/canvas_image when you save, and the result says which files were copied). The clip\'s canvas is changed in place; a canvas shared with another clip is copied first. Text, audio, sticker and compound clips are refused. Only the colour-less default and blur 0.375 were seen in real projects, so colour, the other blur levels and image are UNVERIFIED in CapCut. Session edit: call capcut_save (CapCut closed) to keep it; capcut_undo steps back.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the video or image clip (see capcut_read_timeline)'), type: z.enum(['none', 'color', 'blur', 'image']), color: z.string().optional().describe('"#rrggbb", with type "color"'), blur: z.number().min(0).max(1).optional().describe('0..1, with type "blur"'), file: z.string().optional().describe('absolute path of an image, with type "image"') },
  wrap(async a => edit(a, 'set_background', d => d.setBackground(a.segmentId, { type: a.type, color: a.color, blur: a.blur, file: a.file }))));

// ---- clip animations ----
// Find the animation the caller named: first among the animations this project already uses (the full entry is reused), then in the
// local catalogue. Returns the asset for CapCutDraft.setAnimation. Never downloads anything.
async function resolveAnimation(content, query, kind, allowMissing, family) {
  const type = kind === 'combo' ? 'group' : kind, q = String(query).trim().normalize('NFKC').toLowerCase();
  if (!q) throw new Error('asset must be a name or an id');
  const mine = new Map();
  for (const a of usedAnimations(content, family)) if (a.type === type && [a.id, a.resource_id, a.name].some(x => typeof x === 'string' && x.normalize('NFKC').toLowerCase() === q)) mine.set(a.resource_id || a.id, a);
  let asset, source;
  if (mine.size > 1) throw new Error(`"${query}" matches ${mine.size} ${kind} animations this project uses (${[...mine.values()].map(a => `${a.name} ${a.resource_id || a.id}`).join('; ')}); use the id`);
  if (mine.size === 1) {
    const [t] = mine.values();
    asset = { id: t.id, resourceId: t.resource_id || t.id, name: t.name, template: t }; source = 'this project';
  } else {
    let r;
    try { r = await findAnimation(query, kind, family); } catch (e) { throw new Error(`"${query}" is not an animation this project uses, and the catalogue could not be read: ${e.message}`); }
    if (r.ambiguous) throw new Error(`"${query}" matches several ${kind} animations (${r.ambiguous.map(a => `${a.name} [${a.id}]${a.category ? ' in ' + a.category : ''}`).join('; ')}); use the id`);
    if (r.wrongKind) throw new Error(`"${query}" is ${/^[aeiou]/.test(r.wrongKind[0] || 'u') ? 'an' : 'a'} ${r.wrongKind.map(k => k || 'unknown').join('/')} animation, not ${kind}; ask for it with kind ${r.wrongKind.filter(Boolean).join(' or ') || '(unknown)'}`);
    if (r.otherFamily) throw new Error(family === 'text' ? `"${query}" is a video animation; only text animations work on text clips` : `"${query}" is a text animation; only video and image animations work on video and image clips`);
    if (r.none) throw new Error(`no ${kind} animation "${query}" in this project or in CapCut's cached catalogue (see capcut_search_assets with type ${family === 'text' ? 'text_animation' : 'animation'})`);
    const f = r.found;
    asset = { id: f.resourceId || f.id, resourceId: f.resourceId || f.id, name: f.name, categoryName: f.category || '', isPro: f.isPro }; source = 'catalogue';
  }
  const local = localAsset(asset.resourceId);
  asset.downloaded = local.downloaded;
  if (local.downloaded) { asset.path = local.path; if (local.defaultDurSec) asset.defaultDurUs = Math.round(local.defaultDurSec * US); }
  else if (!asset.template && !allowMissing) throw new Error(`"${asset.name}" is not downloaded in CapCut on this computer (this tool does not download anything). Open it in CapCut's animation panel once, or pass allowMissing: true to write the entry anyway (CapCut may then show it blank until it is downloaded)`);
  return { asset, source };
}

const TEXT_ANIMATION_UNVERIFIED = 'UNVERIFIED in CapCut: no real project with a text animation was available, so check it there';
const LOOP_UNVERIFIED = 'UNVERIFIED in CapCut: a loop is written from the start of the clip to the start of the out animation, with no speed setting (as pyCapCut does); check it there';
const animTarget = { segmentId: z.string().optional().describe('one video, image or text clip'), trackIndex: z.number().int().min(0).optional().describe('instead of segmentId: every clip of this text track (all captions); all or nothing') };

s.tool('capcut_set_animation', 'Set an animation of a video or image clip (in, out or combo) or of a text clip (in, out or loop), or of every clip on a text track (trackIndex). asset: the animation\'s name or id; it is looked up among the animations this project already uses on that kind of clip (reused as written), then in CapCut\'s cached catalogue (capcut_search_assets type animation or text_animation; each is refused on the other kind of clip). durSec is on the timeline; omit it for the animation\'s own default length (cut down to fit). In plus out, or a combo, must fit inside the clip; longer is refused. A loop takes no durSec (refused): it runs from the start of the clip to the start of the out, and follows the out and the clip\'s length (refused when the out leaves no time; setting an out that leaves an existing loop none warns). A combo replaces any in/out, and setting an in or out removes a combo; a text can have in, out and loop together; the same kind is replaced. An animation CapCut has not downloaded is refused, unless allowMissing is true (nothing is downloaded either way). Audio, sticker, text template and compound clips are refused. With trackIndex one refusing clip changes nothing. Trimming or changing the speed later does not refit animations (capcut_validate warns); splitting a text keeps the in on the first half, the out on the second and the loop on both. Text animations are UNVERIFIED in CapCut. dryRun: true shows what would change. Session edit, one undo step; call capcut_save to persist.',
  { draft: z.string(), ...tlArg, ...animTarget, kind: z.enum(['in', 'out', 'combo', 'loop']), asset: z.string().describe('animation name or id'),
    durSec: z.number().positive().optional().describe('length in seconds on the timeline; default is the animation\'s own length. Not for loop'), allowMissing: z.boolean().optional().describe('write the animation even if CapCut has not downloaded it'), dryRun: z.boolean().optional().describe('only report what would change') },
  wrap(async a => {
    const d0 = view(a.draft, a.timeline).d, family = d0.animationFamily(a);
    const { asset, source } = await resolveAnimation(d0.content, a.asset, a.kind, !!a.allowMissing, family);
    const opts = { segmentId: a.segmentId, trackIndex: a.trackIndex, kind: a.kind, asset, durUs: a.durSec == null ? undefined : a.durSec * US };
    const warnings = [...(family === 'text' ? [a.kind === 'loop' ? LOOP_UNVERIFIED : TEXT_ANIMATION_UNVERIFIED] : [])];
    const out = r => ({ draft: a.draft, ...r, ...((r.loopHasNoTime || r.loopsWithNoTime) && warnings.push('the out animation leaves the loop animation no time (zero length); shorten the out or remove the loop') && {}), from: source, downloaded: asset.downloaded, ...(asset.isPro && { isPro: true, note: 'a Pro animation: CapCut may ask for a subscription' }),
      ...(!asset.downloaded && { warning: 'not downloaded in CapCut on this computer; CapCut may show nothing until it is' }), ...(warnings.length && { warnings }) });
    if (a.dryRun) return out(view(a.draft, a.timeline).d.animate('set', { ...opts, dryRun: true }));   // a read: no session is opened
    return edit(a, 'set_animation', d => out(d.animate('set', opts)));
  }));

s.tool('capcut_clear_animation', 'Remove the in, out, combo or loop animation of a video, image or text clip, or of every clip on a text track (trackIndex; all or nothing). Every animation goes when kind is left out. Like CapCut, the clip keeps its empty animation entry. A shared animation entry is copied first, so other clips keep theirs. dryRun: true shows what would change. Session edit, one undo step.',
  { draft: z.string(), ...tlArg, ...animTarget, kind: z.enum(['in', 'out', 'combo', 'loop']).optional(), dryRun: z.boolean().optional() },
  wrap(async a => {
    const opts = { segmentId: a.segmentId, trackIndex: a.trackIndex, kind: a.kind };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.animate('clear', { ...opts, dryRun: true }) };
    return edit(a, 'clear_animation', d => ({ draft: a.draft, ...d.animate('clear', opts) }));
  }));

// ---- video effects (CC-062) ----
// Find the effect the caller named: first among the effects this project already uses (reused as written), then in the local catalogue.
// Never invents an id or a path: an effect that cannot be resolved with its folder is refused. AI, body and face effects are CC-063 and refused.
async function resolveEffect(content, query, target = 'clip') {
  const q = String(query ?? '').trim().normalize('NFKC').toLowerCase();
  if (!q) throw new Error('asset must be a name or an id');
  const same = x => typeof x === 'string' && x.normalize('NFKC').toLowerCase() === q;
  const mine = new Map();
  for (const m of content.materials?.video_effects || []) if (m && m.type === 'video_effect' && [m.id, m.effect_id, m.resource_id, m.name].some(same) && m.resource_id) mine.set(m.resource_id, m);
  let asset, f;
  if (mine.size > 1) throw new Error(`"${query}" matches ${mine.size} effects this project uses (${[...mine.values()].map(m => `${m.name} ${m.resource_id}`).join('; ')}); use the id`);
  if (mine.size === 1) {
    const [t] = mine.values();
    asset = { effectId: t.effect_id || t.resource_id, resourceId: t.resource_id, name: t.name, path: t.path, categoryId: t.category_id, categoryName: t.category_name, template: t };
  } else {
    let r;
    try { r = await findEffect(query); } catch (e) { throw new Error(`"${query}" is not an effect this project uses, and the catalogue could not be read: ${e.message}`); }
    if (r.ambiguous) throw new Error(`"${query}" matches several effects (${r.ambiguous.map(a => `${a.name} [${a.id}]${a.category ? ' in ' + a.category : ''}`).join('; ')}); use the id`);
    if (r.none) {
      let isFilter = false; try { const g = await findFilter(query); isFilter = !!(g.found || g.ambiguous); } catch { /* catalogue unreadable: no hint */ }
      if (isFilter) throw new Error(`"${query}" is a filter, not a video effect; use capcut_set_filter`);
      throw new Error(`no effect "${query}" in this project or in CapCut's cached catalogue (see capcut_search_assets with type effect)`);
    }
    f = r.found;
    asset = { effectId: f.resourceId || f.id, resourceId: f.resourceId || f.id, name: f.name, categoryName: f.category || '' };
  }
  const local = localAsset(asset.resourceId);
  if (!asset.template) {
    if (!local.downloaded) throw new Error(`"${asset.name}" is not downloaded in CapCut on this computer (this tool does not download anything and does not invent its folder). Open it in CapCut's effects panel once, then try again`);
    asset.path = local.path;
  }
  asset.params = local.params;
  asset.needs = [...new Set([...(f?.needs || []), ...(local.needs || [])])].sort();
  if (target === 'face' || target === 'body') {   // CC-063: only an effect that really follows a person, and never a retouching one
    const bad = personTargetReason(target, { name: asset.name, categoryName: asset.categoryName, needs: asset.needs, markers: local.markers });
    if (bad) throw new Error(`"${asset.name}" is refused as a ${target} effect: ${bad}`);
    return asset;
  }
  const why = restrictedReason({ categoryName: asset.categoryName, name: asset.name, markers: local.markers });
  if (why && asset.template) asset.restricted = why;   // already used in this project: allowed, with a warning
  else if (why) throw new Error(`"${asset.name}" is refused: ${why}. AI, body and face effects are not applied as ordinary effects (for one that follows a person use target "face" or "body", CC-063). The check is a guess from category and file names (UNVERIFIED)`);
  return asset;
}
// ---- stickers (CC-091) ----
// First a sticker this project already holds (this timeline, then its others; reused as written), then a downloaded one from the local catalogue.
async function resolveSticker(draft, timeline, query) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('asset must be a name or an id');
  const { d } = view(draft, timeline);
  let mine = stickersNamed([d.content], q);
  if (!mine.length) mine = stickersNamed(listTimelines(draft).timelines.filter(t => t.present).map(t => view(draft, t.id ?? undefined).d.content), q);
  if (mine.length > 1) throw new Error(`"${q}" matches ${mine.length} stickers this project uses (${mine.map(m => `${m.name} ${m.resource_id || m.sticker_id || m.id}`).join('; ')}); use the id`);
  if (mine.length) return { template: mine[0] };
  let r;
  try { r = await findSticker(q); } catch (e) { throw new Error(`"${q}" is not a sticker this project uses, and the catalogue could not be read: ${e.message}`); }
  if (r.ambiguous) throw new Error(`"${q}" matches several stickers (${r.ambiguous.map(a => `${a.name} [${a.id}]${a.category ? ' in ' + a.category : ''}`).join('; ')}); use the id`);
  if (r.none) throw new Error(`no sticker "${q}" in this project or in CapCut's cached catalogue (see capcut_search_assets with type sticker)`);
  const f = r.found, resourceId = f.resourceId || f.id, local = localSticker(resourceId);
  if (!local.downloaded) throw new Error(`"${f.name}" is not downloaded in CapCut on this computer (this tool does not download anything and does not invent its folder). Use it once in CapCut's sticker panel, then try again`);
  return { resourceId, name: f.name, path: local.path, animated: f.animated, isPro: f.isPro };
}
s.tool('capcut_add_sticker', 'Add a CapCut sticker (still or animated) as a clip on a sticker track. asset: name or id of a sticker this project already uses (reused as written), else one from the local catalogue that CapCut has downloaded (capcut_search_assets with type sticker); nothing is downloaded or invented. x, y: position in the same unit as posX / posY in capcut_set_props (0 is the centre); scale: 1 is normal size. A free sticker track is used or a new one made. Move, resize, trim, split, keyframe, delete and copy it with the usual tools. UNVERIFIED in CapCut: no real project with a sticker was available (see the warnings). AI stickers are not covered; your own pictures go through capcut_add_image.',
  { draft: z.string(), ...tlArg, asset: z.string().describe('sticker name or id'), atSec: z.number().min(0), durSec: z.number().positive(), x: z.number().min(-10).max(10).optional().describe('default 0'), y: z.number().min(-10).max(10).optional().describe('default 0'),
    scale: z.number().positive().max(10).optional().describe('default 1'), trackIndex: z.number().int().min(0).optional().describe('an existing sticker track; default: the first free one, else a new one'), dryRun: z.boolean().optional().describe('only report what would change') },
  wrap(async a => {
    const asset = await resolveSticker(a.draft, a.timeline, a.asset);
    const o = { asset, atUs: sec(a.atSec), durUs: sec(a.durSec), posX: a.x, posY: a.y, scale: a.scale, trackIndex: a.trackIndex };
    const pro = asset.isPro && { isPro: true, note: 'a Pro sticker: CapCut may ask for a subscription' };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.addSticker({ ...o, dryRun: true }), ...pro };
    return edit(a, 'add_sticker', d => ({ draft: a.draft, ...d.addSticker(o), ...pro }));
  }));

// ---- shapes (CC-092) ----
const SHAPE_SIZE = z.object({ width: z.number().optional(), height: z.number().optional() }).strict();
const SHAPE_FILL = z.union([z.string(), z.object({ color: z.string().optional(), alpha: z.number().optional() }).strict()]);
const SHAPE_BORDER = z.union([z.literal('none'), z.object({ color: z.string().optional(), width: z.number().optional(), alpha: z.number().optional() }).strict()]);
const SHAPE_SHADOW = z.union([z.literal('none'), z.object({ color: z.string().optional(), alpha: z.number().optional(), distance: z.number().optional(), angle: z.number().optional() }).strict()]);
const shapeArgs = {
  fill: SHAPE_FILL.optional().describe('"#rrggbb", "none" or { color, alpha 0-1 }; rectangle and ellipse only'),
  border: SHAPE_BORDER.optional().describe('"none" or { color "#rrggbb", width 0.1-200 (real shapes: 4 to 32), alpha 0-1 }; the colour and width of an arrow'),
  shadow: SHAPE_SHADOW.optional().describe('"none" or { color "#rrggbb", alpha 0-1, distance 0-100, angle -180 to 180 }'),
};
s.tool('capcut_add_shape', 'Add a shape (CC-092) as a clip on a sticker track: rectangle, ellipse or arrow (the shapes seen in real projects). size is in canvas pixels; an arrow takes width and / or height as the horizontal and vertical span of its line (one may be 0). Which end CapCut draws the head on is unverified: it is assumed to be the second point (larger x, or larger y for an upright arrow; which way y points is unverified too). A plain rectangle or ellipse is white with no border and no shadow; a plain arrow has a grey line. x, y: position in the unit of posX / posY (0 is the centre). A free sticker track is used or a new one made. Change it with capcut_edit_shape; move, rotate, trim, split, keyframe, delete and copy it with the usual tools. UNVERIFIED in CapCut: how it looks (see the warnings).',
  { draft: z.string(), ...tlArg, shape: z.enum(SHAPE_NAMES), size: SHAPE_SIZE.describe('{ width, height } in canvas pixels'), ...shapeArgs, atSec: z.number().min(0), durSec: z.number().positive(),
    x: z.number().min(-10).max(10).optional().describe('default 0'), y: z.number().min(-10).max(10).optional().describe('default 0'), scale: z.number().positive().max(10).optional().describe('default 1'),
    trackIndex: z.number().int().min(0).optional().describe('an existing sticker track; default: the first free one, else a new one'), dryRun: z.boolean().optional().describe('only report what would change') },
  wrap(async a => {
    const o = { shape: a.shape, size: a.size, fill: a.fill, border: a.border, shadow: a.shadow, atUs: sec(a.atSec), durUs: sec(a.durSec), posX: a.x, posY: a.y, scale: a.scale, trackIndex: a.trackIndex };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.addShape({ ...o, dryRun: true }) };
    return edit(a, 'add_shape', d => ({ draft: a.draft, ...d.addShape(o) }));
  }));
s.tool('capcut_edit_shape', 'Change the size (canvas pixels), fill, border or shadow of a shape clip (rectangle, ellipse or arrow; CC-092). Only what is given changes. A shape also used by another clip is copied first. Position, scale, rotation and opacity: capcut_set_props. Session edit, one undo step. UNVERIFIED in CapCut.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the shape clip (see capcut_read_timeline)'), size: SHAPE_SIZE.optional().describe('width, height or both, in canvas pixels'), ...shapeArgs, dryRun: z.boolean().optional().describe('only report what would change') },
  wrap(async a => {
    const o = { size: a.size, fill: a.fill, border: a.border, shadow: a.shadow };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.editShape(a.segmentId, { ...o, dryRun: true }) };
    return edit(a, 'edit_shape', d => ({ draft: a.draft, ...d.editShape(a.segmentId, o) }));
  }));

const EFFECT_SETTINGS = z.record(z.string(), z.number()).describe('settings by name, like { "blur": 0.5 } (the name with or without its "effects_adjust_" start); each value must be inside the range the effect itself gives (shown in the answer)');
s.tool('capcut_add_effect', 'Add a video effect (CC-062), in one of two places: on its own effect track for a time range (atSec and durSec; a free effect track is used or a new one made; effects on the same track may not overlap, effects on different tracks may), or on one video or image clip (segmentId; it covers the whole clip). Give one place only. asset: the effect\'s name or id; it is looked up among the effects this project already uses (reused as written), then in CapCut\'s cached catalogue (capcut_search_assets type effect). The effect must be downloaded in CapCut (nothing is downloaded or invented); a name or id that matches several effects is refused. settings: values by name inside the range the effect gives (an out-of-range value or an unknown name is refused; the answer lists the names and ranges). AI effects are refused. target (CC-063): \'face\' or \'body\' puts an effect that follows a person on ONE clip (segmentId required); it must be a downloaded catalogue effect that asks CapCut for a face (face) or a body or person outline (body); retouching, reshaping, slimming, enlarging, ageing, skin and makeup effects are refused by name, category and files (a conservative word list), and so is an effect that cannot be told from an ordinary one. The person must be in frame: CapCut finds and follows them while it plays, this tool only sets the effect up. Default \'clip\' is an ordinary effect. A time range must stay within the clips of the timeline. dryRun: true shows the result and changes nothing. Session edit: capcut_save keeps it, capcut_undo steps back. Parts not seen in real CapCut projects are listed in the answer\'s warnings as UNVERIFIED.',
  { draft: z.string(), ...tlArg, asset: z.string().describe('effect name or id'), atSec: z.number().min(0).optional().describe('start on the timeline, seconds (own track)'), durSec: z.number().positive().optional().describe('length, seconds (own track)'),
    segmentId: z.string().optional().describe('put the effect on this one video or image clip instead'), trackIndex: z.number().int().min(0).optional().describe('an existing effect track (own track only); default: the first free one, else a new one'),
    settings: EFFECT_SETTINGS.optional(), target: z.enum(['clip', 'face', 'body']).optional().describe('clip (default): an ordinary effect. face or body: an effect that follows a person (needs segmentId); only a catalogue effect that asks CapCut for a face / a body or person outline is accepted, retouching and reshaping effects are refused'),
    dryRun: z.boolean().optional().describe('only report what would change') },
  wrap(async a => {
    const target = a.target ?? 'clip';
    if (target !== 'clip' && a.segmentId == null) throw new Error(`target "${target}" goes on one clip: give segmentId (a face or body effect is set on the clip that shows the person, not on an effect track over everything)`);
    const asset = await resolveEffect(view(a.draft, a.timeline).d.content, a.asset, target);
    const o = { asset, atUs: sec(a.atSec), durUs: sec(a.durSec), segmentId: a.segmentId, trackIndex: a.trackIndex, settings: a.settings, target };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.addEffect({ ...o, dryRun: true }) };
    return edit(a, 'add_effect', d => ({ draft: a.draft, ...d.addEffect(o) }));
  }));
// the settings an existing effect offers (ranges come from the asset's own folder; not downloaded = names only)
const effectParams = (d, a) => { const m = d._effectOf(a.segmentId, a.effectId).m, l = m.resource_id ? localAsset(m.resource_id) : {}; return l.params && l.params.length ? l.params : paramsOfMaterial(m); };
s.tool('capcut_update_effect', 'Change a video effect (CC-062): its settings (values by name, inside the range the effect gives; unknown names and out-of-range values are refused; the range is read from the effect\'s own folder, so an effect that is not downloaded cannot have its settings changed), and for an effect on its own track also atSec and durSec (same rules as capcut_add_effect: within the timeline, no overlap on its track). segmentId is the effect clip, or the video or image clip that carries the effect (then effectId says which when it has several). An effect shared with another clip is copied first. dryRun: true shows the result and changes nothing. Session edit, one undo step.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the effect clip, or the clip that carries the effect'), effectId: z.string().optional().describe('which effect, when a clip carries several (see capcut_read_segment)'),
    settings: EFFECT_SETTINGS.optional(), atSec: z.number().min(0).optional(), durSec: z.number().positive().optional(), dryRun: z.boolean().optional().describe('only report what would change') },
  wrap(async a => {
    const o = { segmentId: a.segmentId, effectId: a.effectId, settings: a.settings, atUs: sec(a.atSec), durUs: sec(a.durSec) };
    if (a.dryRun) { const d = view(a.draft, a.timeline).d; return { draft: a.draft, ...d.updateEffect({ ...o, params: effectParams(d, a), dryRun: true }) }; }
    return edit(a, 'update_effect', d => ({ draft: a.draft, ...d.updateEffect({ ...o, params: effectParams(d, a) }) }));
  }));
s.tool('capcut_remove_effect', 'Remove a video effect (CC-062): an effect clip on its own track (the clip and its effect material go; an emptied effect track is kept), or the effect of a video or image clip (effectId when the clip has several). Nothing else is touched; an effect still used elsewhere is refused. dryRun: true shows the result. Session edit, one undo step.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the effect clip, or the clip that carries the effect'), effectId: z.string().optional(), dryRun: z.boolean().optional().describe('only report what would change') },
  wrap(async a => {
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.removeEffect({ segmentId: a.segmentId, effectId: a.effectId, dryRun: true }) };
    return edit(a, 'remove_effect', d => ({ draft: a.draft, ...d.removeEffect({ segmentId: a.segmentId, effectId: a.effectId }) }));
  }));

// ---- filters (CC-064) ----
// Find the filter the caller named: first among the filters this project already uses (reused as written), then in the local catalogue (type filter).
// A video effect is never taken for a filter. Never invents an id or a path: a filter that is not downloaded is refused.
async function resolveFilter(content, query) {
  const q = String(query ?? '').trim().normalize('NFKC').toLowerCase();
  if (!q) throw new Error('asset must be a name or an id');
  const same = x => typeof x === 'string' && x.normalize('NFKC').toLowerCase() === q;
  const mine = new Map();
  for (const m of content.materials?.filters || []) if (m && m.type === 'filter' && [m.id, m.effect_id, m.resource_id, m.name].some(same) && m.resource_id) mine.set(m.resource_id, m);
  if (mine.size > 1) throw new Error(`"${query}" matches ${mine.size} filters this project uses (${[...mine.values()].map(m => `${m.name} ${m.resource_id}`).join('; ')}); use the id`);
  let asset;
  if (mine.size === 1) {
    const [t] = mine.values();
    asset = { effectId: t.effect_id || t.resource_id, resourceId: t.resource_id, name: t.name, path: t.path, categoryId: t.category_id, categoryName: t.category_name, template: t, params: localAsset(t.resource_id).params };
  } else {
    let r;
    try { r = await findFilter(query); } catch (e) { throw new Error(`"${query}" is not a filter this project uses, and the catalogue could not be read: ${e.message}`); }
    if (r.ambiguous) throw new Error(`"${query}" matches several filters (${r.ambiguous.map(a => `${a.name} [${a.id}]${a.category ? ' in ' + a.category : ''}`).join('; ')}); use the id`);
    if (r.isEffect) throw new Error(`"${query}" is a video effect, not a filter; use capcut_add_effect`);
    if (r.none) throw new Error(`no filter "${query}" in this project or in CapCut's cached catalogue (see capcut_search_assets with type filter)`);
    const f = r.found;
    asset = { effectId: f.resourceId || f.id, resourceId: f.resourceId || f.id, name: f.name, categoryName: f.category || '' };
    const local = localAsset(asset.resourceId);
    if (!local.downloaded) throw new Error(`"${asset.name}" is not downloaded in CapCut on this computer (this tool does not download anything and does not invent its folder). Open it in CapCut's filters panel once, then try again`);
    asset.path = local.path; asset.params = local.params;
  }
  return asset;
}
const STRENGTH = z.number().min(0).max(100).describe('strength 0 to 100, as the slider in CapCut (stored as 0 to 1); 100 when a new filter gets none');
s.tool('capcut_set_filter', 'Add or change a filter (CC-064), in one of two places: on its own filter track for a time range (atSec and durSec; a free filter track is used or a new one made; filters on the same track may not overlap, filters on different tracks may), or on one video or image clip (segmentId; it covers the whole clip, one filter per clip). asset: the filter\'s name or id; looked up among the filters this project already uses (reused as written), then in CapCut\'s cached catalogue (capcut_search_assets type filter). A video effect is refused (use capcut_add_effect). The filter must be downloaded in CapCut (nothing is downloaded or invented). strength: 0 to 100 like the slider (out of range is refused). To change the strength (or the time of a filter clip) give segmentId (the filter clip, or the clip that carries the filter) and strength; asset may be left out. A filter shared with another clip is copied first. A time range must stay within the clips of the timeline. To change which filter a clip has, remove it first (capcut_remove_filter). dryRun: true shows the result and changes nothing. Session edit: capcut_save keeps it, capcut_undo steps back. No real project holds a filter, so the layout is UNVERIFIED in CapCut (the answer says so).',
  { draft: z.string(), ...tlArg, asset: z.string().optional().describe('filter name or id (needed for a new filter)'), strength: STRENGTH.optional(),
    atSec: z.number().min(0).optional().describe('start on the timeline, seconds (own track; or to move a filter clip)'), durSec: z.number().positive().optional().describe('length, seconds (own track; or to change a filter clip)'),
    segmentId: z.string().optional().describe('the clip to put the filter on, or an existing filter clip / filter-carrying clip to change'), trackIndex: z.number().int().min(0).optional().describe('an existing filter track (own track only); default: the first free one, else a new one'),
    dryRun: z.boolean().optional().describe('only report what would change') },
  wrap(async a => {
    const asset = a.asset != null ? await resolveFilter(view(a.draft, a.timeline).d.content, a.asset) : undefined;
    const o = { asset, strength: a.strength, atUs: sec(a.atSec), durUs: sec(a.durSec), segmentId: a.segmentId, trackIndex: a.trackIndex };
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.setFilter({ ...o, dryRun: true }) };
    return edit(a, 'set_filter', d => ({ draft: a.draft, ...d.setFilter(o) }));
  }));
s.tool('capcut_remove_filter', 'Remove a filter (CC-064): a filter clip on its own track (the clip and its filter material go; an emptied filter track is kept), or the filter of a video or image clip. Nothing else is touched; a filter still used elsewhere is refused. dryRun: true shows the result. Session edit, one undo step.',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the filter clip, or the clip that carries the filter'), dryRun: z.boolean().optional().describe('only report what would change') },
  wrap(async a => {
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.removeFilter({ segmentId: a.segmentId, dryRun: true }) };
    return edit(a, 'remove_filter', d => ({ draft: a.draft, ...d.removeFilter({ segmentId: a.segmentId }) }));
  }));

// ---- voice effects (CC-103) ----
// First a voice effect this timeline already uses (reused as written), then a downloaded one from the local catalogue. Never invents an id or a
// path. A voice that clones or imitates a speaker is refused, whether a project or the catalogue says so.
const refuseVoice = (name, why) => new Error(`"${name}" is refused: ${why}. Voice cloning and imitating a person's voice are not supported`);
const CATALOGUE_MARK = 'CapCut\'s catalogue marks it as an AI or user-made voice';
// The one check of whether a voice may be applied or changed: the marks of every material of that voice in `contents`, then the catalogue.
async function voiceRefusal(material, ...contents) {
  const id = material.resource_id;
  const same = id ? contents.flatMap(c => c.materials?.audio_effects || []).filter(m => m?.resource_id === id) : [];
  const why = [material, ...same].map(cloneReason).find(Boolean);
  if (why || !id) return { why };
  try { return { why: await voiceImitates(id) ? CATALOGUE_MARK : null }; }
  catch (e) { return { why: null, warning: `CapCut's catalogue could not be read (${e.message}), so whether "${material.name}" is an AI or cloned voice was checked from the project's own marks only` }; }
}
// the voice effect materials on the given clips
function clipVoices(content, segmentIds) {
  const byId = new Map((content.materials?.audio_effects || []).map(m => [m?.id, m]));
  return (content.tracks || []).flatMap(t => t.segments || []).filter(s => segmentIds.includes(s.id))
    .flatMap(s => (s.extra_material_refs || []).map(r => byId.get(r)).filter(Boolean).map(m => ({ segmentId: s.id, material: m })));
}
// for tools that carry a clip's own voice effect along (copy_segments, replace_media): allowed, but said
async function carriedVoiceWarnings(content, segmentIds) {
  const out = [];
  for (const { segmentId, material } of clipVoices(content, segmentIds)) {
    const { why, warning } = await voiceRefusal(material, content);
    if (why) out.push(`clip ${segmentId} carries the voice effect "${material.name}", which this tool would not apply (${why}); it was kept as it is on the clip (capcut_remove_voice_effect takes it off)`);
    if (warning) out.push(warning);
  }
  return out;
}
const withWarnings = (r, more) => (more.length ? { ...r, warnings: [...new Set([...(r.warnings || []), ...more])] } : r);
async function resolveVoiceEffect(content, query) {
  const q = String(query ?? '').trim().normalize('NFKC').toLowerCase();
  if (!q) throw new Error('asset must be a name or an id');
  const same = x => typeof x === 'string' && x.normalize('NFKC').toLowerCase() === q;
  const all = (content.materials?.audio_effects || []).filter(m => m && m.type === 'audio_effect' && m.resource_id);
  const mine = new Map(all.filter(m => [m.id, m.resource_id, m.name].some(same)).map(m => [m.resource_id, m]));
  if (mine.size > 1) throw new Error(`"${query}" matches ${mine.size} voice effects this timeline uses (${[...mine.values()].map(m => `${m.name} ${m.resource_id}`).join('; ')}); use the id`);
  if (mine.size === 1) {
    const [t] = mine.values(), { why, warning } = await voiceRefusal(t, content);
    if (why) throw refuseVoice(t.name, why);
    return { asset: { resourceId: t.resource_id, name: t.name, path: t.path, params: t.audio_adjust_params, template: t }, warning };
  }
  let r;
  try { r = await findVoiceEffect(query); } catch (e) { throw new Error(`"${query}" is not a voice effect this timeline uses, and the catalogue could not be read: ${e.message}`); }
  if (r.ambiguous) {
    if (r.ambiguous.every(a => a.imitatesVoice)) throw refuseVoice(query, 'every voice of that name is an AI or user-made voice');
    throw new Error(`"${query}" matches several voice effects (${r.ambiguous.map(a => `${a.name} [${a.id}]${a.imitatesVoice ? ' (AI voice, refused)' : ''}`).join('; ')}); use the id`);
  }
  if (r.none) throw new Error(`no voice effect "${query}" in this timeline or in CapCut's cached catalogue (see capcut_search_assets with type voice_effect)`);
  const f = r.found, resourceId = f.resourceId || f.id;
  if (f.imitatesVoice) throw refuseVoice(f.name, CATALOGUE_MARK);
  const { why } = await voiceRefusal({ resource_id: resourceId, name: f.name }, content);   // the project may mark it under another name
  if (why) throw refuseVoice(f.name, why);
  const local = localAsset(resourceId);
  if (!local.downloaded) throw new Error(`"${f.name}" is not downloaded in CapCut on this computer (this tool does not download anything and does not invent its folder). Use it once in CapCut's voice effects panel, then try again`);
  return { asset: { resourceId, name: f.name, path: local.path, params: paramDefs(local.voiceParams) } };
}
const VOICE_VALUE = z.number().min(0).max(100);
s.tool('capcut_set_voice_effect', 'Add or change the voice effect of one audio clip or one video clip with sound (CC-103); a clip holds one, so another asset replaces it. asset: name or id of a voice effect this timeline already uses (reused as written), else one from the local catalogue that CapCut has downloaded (capcut_search_assets type voice_effect); nothing is downloaded or invented. strength: the effect\'s slider, 0 to 100 as in CapCut; an effect with other or several sliders takes params by name, e.g. { "pitch": 80, "timbre": 30 } (the answer lists them). A new effect starts at its own defaults. To change the values give segmentId with strength or params; asset may be left out. Voices that clone or imitate a speaker (AI voice conversion, speech to song, user-made voices) are refused. dryRun: true shows the result and changes nothing. Session edit: capcut_save keeps it, capcut_undo steps back. UNVERIFIED in CapCut (see the warnings).',
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the audio or video clip (see capcut_read_timeline)'), asset: z.string().optional().describe('voice effect name or id (needed for a new one)'),
    strength: VOICE_VALUE.optional().describe('0 to 100'), params: z.record(z.string(), VOICE_VALUE).optional().describe('other sliders by name, 0 to 100'), dryRun: z.boolean().optional().describe('only report what would change') },
  wrap(async a => {
    const content = view(a.draft, a.timeline).d.content, warnings = [];
    let asset;
    if (a.asset != null) {
      const r = await resolveVoiceEffect(content, a.asset);
      asset = r.asset; if (r.warning) warnings.push(r.warning);
    } else {
      for (const { material } of clipVoices(content, [a.segmentId])) {
        const { why, warning } = await voiceRefusal(material, content);
        if (why) throw refuseVoice(material.name, `${why}; it can only be removed`);
        if (warning) warnings.push(warning);
      }
    }
    const o = { segmentId: a.segmentId, asset, strength: a.strength, params: a.params };
    if (a.dryRun) return withWarnings({ draft: a.draft, ...view(a.draft, a.timeline).d.setVoiceEffect({ ...o, dryRun: true }) }, warnings);
    return withWarnings(edit(a, 'set_voice_effect', d => ({ draft: a.draft, ...d.setVoiceEffect(o) })), warnings);
  }));
s.tool('capcut_remove_voice_effect', 'Take the voice effect off a clip (CC-103). The effect material goes when no other clip uses it; nothing else is touched. dryRun: true shows the result. Session edit, one undo step.',
  { draft: z.string(), ...tlArg, segmentId: z.string(), dryRun: z.boolean().optional().describe('only report what would change') },
  wrap(async a => {
    if (a.dryRun) return { draft: a.draft, ...view(a.draft, a.timeline).d.removeVoiceEffect({ segmentId: a.segmentId, dryRun: true }) };
    return edit(a, 'remove_voice_effect', d => ({ draft: a.draft, ...d.removeVoiceEffect({ segmentId: a.segmentId }) }));
  }));

// ---- basic adjustments (CC-065) ----
const ADJUST_SETTING = z.union([z.number(), z.record(z.string(), z.record(z.string(), z.number()))]).describe('the slider value; under the name "hsl": { colour: { hue, saturation, lightness } }');
s.tool('capcut_adjust', `Set or reset the basic picture adjustments of one video or image clip or one adjustment layer (CC-065, CC-066). settings: named values in the sliders' units, only the ones given change; names and ranges: ${ADJUSTS.map(a => `${a.name} ${a.min}..${a.max}`).join(', ')}. Out of range or unknown names are refused. reset: true takes every adjustment off the clip, or a list of names takes just those off (the entries are deleted); give settings or reset, not both. An entry shared with another clip is copied first; deleting, splitting and copying clips handle them like other extras. The stored scale of these sliders (slider / 100) and the entry types are UNVERIFIED in CapCut: every real adjust entry on this computer still has value 0, and the answer says so. HSL (CC-067): settings.hsl = { colour: { hue?, saturation?, lightness? } } with colour ${HSL_BANDS.map(b => b.name).join(', ')} and whole numbers -100..100, one entry per colour, only what is given changes; reset "hsl" takes all of them off (colours picked by hand in CapCut too), "hsl.red" one colour; reset: true includes HSL. No moved HSL slider exists in a real project: UNVERIFIED in CapCut. HSL curves, colour curves, wheels and LUTs are not here. dryRun: true shows the result. Session edit, one undo step.`,
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the video or image clip (see capcut_read_timeline)'),
    settings: z.record(z.string(), ADJUST_SETTING).optional().describe(`{ ${ADJUSTS.slice(0, 3).map(a => `"${a.name}": 20`).join(', ')}, "hsl": { "red": { "saturation": 20 } } }`),
    reset: z.union([z.boolean(), z.array(z.string())]).optional().describe('true = all adjustments of the clip (HSL too), or a list of names, "hsl", "hsl.<colour>"'),
    dryRun: z.boolean().optional().describe('only report what would change') },
  wrap(async a => {
    const live = view(a.draft, a.timeline).d;
    const source = a.settings && Object.keys(a.settings).length ? findSource(live.content, localAsset) : null;
    const o = { segmentId: a.segmentId, settings: a.settings, reset: a.reset, source };
    if (a.dryRun) return { draft: a.draft, ...live.adjust({ ...o, dryRun: true }) };
    return edit(a, 'adjust', d => ({ draft: a.draft, ...d.adjust(o) }));
  }));

// ---- colour match (CC-070) ----
s.tool('capcut_match_color', `Make one clip's colours closer to another's (CC-070), locally (ffmpeg; nothing is sent). Measures the clip segmentId (the target) and referenceSegmentId (both on the same timeline; video or image clips): 6 frames, the one showing at the start of each of 6 equal slots of the part of the file each clip uses (chosen from the file's own frame times; never a frame outside that part, refused when it holds no picture; a still image: its one picture), shrunk to 64x36, as 8-bit RGB in the file's own gamma-encoded values scaled 0 to 1 (luma = Rec.709 weights), pooled: mean and 5th/95th percentile luma, spread (p95 - p5), mean chroma (max - min of r, g, b), mean saturation and the three channel means. Then suggests basic sliders (brightness, contrast, saturation, temperature, tint; capcut_adjust's names and -100..100 range, whole numbers, clamped, zero ones left out) and answers the target's measurements, the reference's, the target's predicted after, and a difference before and after (RMS of the channel means, spread and chroma, in percent of full scale). apply: false (default) only reports. apply: true writes the suggestion as an ordinary capcut_adjust on the target (those five sliders are set; other sliders stay; undo and capcut_save work as for capcut_adjust); dryRun: true with apply shows what would be written and changes nothing. Honest limits: basic adjustments only (no curves, HSL, LUTs or per-region match), so the match is rough, and a clip with a different look in every shot is matched on its average. The measurement is of the SOURCE FILES: filters, effects, other adjustments, keyframes, masks and speed of the clips are not seen, and adjustments the target already has for these five sliders are overwritten. The sliders are solved against a stated model of the sliders (README, Colour match); CapCut's real slider scale is UNVERIFIED, so the predicted after is the model's, not CapCut's, and the result in CapCut may differ: check it by eye and nudge with capcut_adjust. Refused with nothing changed: text, audio, sticker and effect clips, compound clips, a clip with missing media, the same clip as target and reference, and files that are not ordinary image or video files.`,
  { draft: z.string(), ...tlArg, segmentId: z.string().describe('the target clip, which is changed when apply is true'), referenceSegmentId: z.string().describe('the clip whose look is wanted'),
    apply: z.boolean().optional().describe('write the suggested sliders as capcut_adjust would (default false: only report)'), dryRun: z.boolean().optional().describe('with apply: show what would be written, change nothing') },
  wrap(async a => {
    if (a.segmentId === a.referenceSegmentId) throw new Error('the target and the reference are the same clip; give two different clips');
    const live = view(a.draft, a.timeline).d, t = live.colorClip(a.segmentId), r = live.colorClip(a.referenceSegmentId);
    for (const [c, who] of [[t, 'target'], [r, 'reference']]) if (!fs.existsSync(c.file)) throw new Error(`the media file of the ${who} clip is missing on this computer`);
    const m = matchColor(t, r), notes = [...(m.notes || [])];
    delete m.notes;
    const MINE = ['brightness', 'contrast', 'saturation', 'temperature', 'tone'], had = live.clipExtras(a.segmentId, 'effects').filter(x => isAdjustMaterial(x.material) && MINE.includes(x.material.type));
    if (had.length) notes.push(`the target already has ${had.length} adjustment(s) among these five sliders; the measurement ignores them and the suggested sliders replace them`);
    if (!Object.keys(m.suggested).length) notes.push('the clips already look alike by these measurements; no slider is suggested');
    const out = { draft: a.draft, segmentId: a.segmentId, referenceSegmentId: a.referenceSegmentId, ...m, applied: false, ...(notes.length && { notes }),
      limits: 'basic adjustments only; the slider scale of CapCut is UNVERIFIED (the predicted after uses a stated model); the clips were measured without their filters and effects' };
    if (!a.apply) return out;
    if (!Object.keys(m.suggested).length) return out;
    const source = findSource(live.content, localAsset), o = { segmentId: a.segmentId, settings: m.suggested, source };
    if (a.dryRun) return { ...out, dryRun: true, wouldApply: live.adjust({ ...o, dryRun: true }) };
    return { ...out, applied: true, adjust: edit(a, 'match_color', d => d.adjust(o)) };
  }));

// ---- adjustment layers (CC-066) ----
s.tool('capcut_add_adjustment_layer', `Put an adjustment layer over the clips for a time range (CC-066): a clip on its own adjust track (a free adjust track is used or a new one is made before the audio tracks; layers on one track may not overlap, layers on different tracks may; never mixed with other clips), above the video clips, so only clips below it and inside atSec..atSec+durSec are changed and everything else stays as it is. settings: the same names and ranges as capcut_adjust (${ADJUSTS.map(a => `${a.name} ${a.min}..${a.max}`).join(', ')}, and hsl); at least one is needed. The layer must stay within the timeline's clips. The answer lists the video clips it reaches (clipsAffected). Change the layer's sliders later with capcut_adjust (segmentId = the layer, reset too), move it with capcut_move_segment, trim_segment or split_segment, and remove it with capcut_delete_segment; capcut_read_timeline shows it (adjustmentLayer: true, adjust). Masks on the layer are not here. No real project holds an adjustment layer, so the whole layout is UNVERIFIED in CapCut and the answer says so. dryRun: true shows the result. Session edit, one undo step.`,
  { draft: z.string(), ...tlArg, atSec: z.number().min(0).describe('start on the timeline, seconds'), durSec: z.number().positive().describe('length, seconds'),
    settings: z.record(z.string(), ADJUST_SETTING).describe(`{ ${ADJUSTS.slice(0, 3).map(a => `"${a.name}": 20`).join(', ')} }, as for capcut_adjust`),
    trackIndex: z.number().int().min(0).optional().describe('an existing adjust track; default: the first free one, else a new one'), dryRun: z.boolean().optional().describe('only report what would change') },
  wrap(async a => {
    const live = view(a.draft, a.timeline).d;
    const source = a.settings && Object.keys(a.settings).length ? findSource(live.content, localAsset) : null;
    const o = { atUs: sec(a.atSec), durUs: sec(a.durSec), settings: a.settings, trackIndex: a.trackIndex, source };
    if (a.dryRun) return { draft: a.draft, ...live.addAdjustmentLayer({ ...o, dryRun: true }) };
    return edit(a, 'add_adjustment_layer', d => ({ draft: a.draft, ...d.addAdjustmentLayer(o) }));
  }));

s.tool('capcut_set_keyframes', `Animate one property of a clip: replace ALL its keyframes with straight-line points. property: ${KEYFRAME_PROPERTIES.join(', ')}. positionX, positionY and scale (uniform) match real CapCut projects; rotation (degrees), opacity (0-1), volume (0-10, 1 = normal; clips with sound) are unverified in CapCut; brightness, contrast and saturation are refused (need a sample). Works on video-track clips and on sticker clips (stickers unverified). points: [{ timeSec, value }], time measured from the clip's start on the timeline, inside the clip, strictly increasing, 1 to ${MAX_KEYFRAMES} points; values are absolute (position in the same unit as posX/posY of capcut_set_props). The clip's own setting is not changed. Keyframes follow later trims, splits and speed changes. Session edit, one undo step.`,
  { draft: z.string(), ...tlArg, segmentId: z.string(), property: z.string().describe(`one of: ${KEYFRAME_PROPERTIES.join(', ')}`),
    points: z.array(z.object({ timeSec: z.number(), value: z.number() })).describe('[{ timeSec, value }], times increasing') },
  wrap(async a => edit(a, 'set_keyframes', d => d.setKeyframes(a.segmentId, a.property, a.points.map(p => ({ timeUs: p.timeSec * US, value: p.value }))))));

s.tool('capcut_clear_keyframes', 'Remove the keyframes of one property of a clip, or of every property when property is left out. The clip keeps its own setting (which may differ from where the animation ended). Session edit, one undo step.',
  { draft: z.string(), ...tlArg, segmentId: z.string(), property: z.string().optional().describe(`one of: ${KEYFRAME_PROPERTIES.join(', ')}; omit to clear all`) },
  wrap(async a => edit(a, 'clear_keyframes', d => d.clearKeyframes(a.segmentId, a.property))));

s.tool('capcut_raw_patch', 'Advanced escape hatch: deep-merge a JSON patch into draft_content (undocumented ops). Use with care.',
  { draft: z.string(), ...tlArg, patch: z.record(z.string(), z.any()) }, wrap(async (a) => edit(a, 'raw_patch', d => d.rawPatch(a.patch))));

s.tool('capcut_validate', 'Check the (in-session) draft for overlaps, duplicate ids/render_index, missing media. Also warns about library assets (effects, filters, transitions, animations, stickers, text effects, voice effects, songs, sounds) that are not downloaded in CapCut, are Pro, or cannot be checked (CC-012; read-only, from the local catalogue; `assets` counts them, only when there is something to warn about). These warnings never make `ok` false.',
  { draft: z.string(), ...tlArg }, wrap(async ({ draft, timeline }) => {
    const d = get(draft, timeline), v = d.validate(), { warnings, ...assets } = await projectAssetReport(d.content);
    return { ...v, warnings: [...v.warnings, ...warnings], ...(warnings.length && { assets }) };
  }));

s.tool('capcut_undo', 'Undo the latest unsaved edit of this draft and timeline, one step per call (up to 50 steps, and less on a very large project). With no unsaved edit and no `timeline`, it steps back the latest timeline management change of the draft (capcut_create_timeline, _duplicate_, _rename_, _reorder_timelines; this server session only; refused while CapCut is open). Does nothing, and says so, when there is nothing to undo. Cannot undo a save; use capcut_restore_backup for that.',
  { draft: z.string(), ...tlArg },
  wrap(async ({ draft, timeline }) => { const live = open.get(keyOf(draft, timeline)); const r = live ? live.undo() : { undone: false, message: 'nothing to undo: no unsaved edits in this session' }; return !r.undone && !(timeline && timeline.trim()) && /^nothing to undo: no unsaved edits/.test(r.message) ? undoTimelineChange(draft) : r; }));

s.tool('capcut_list_backups', 'List the .mcpbak backups that saves and restores made for a draft, newest first: file name, time, which timeline, size, and clip count and length when cheap to read. Optionally only one timeline. Backups are never deleted by this server.',
  { draft: z.string(), ...tlArg }, wrap(async ({ draft, timeline }) => listBackups(draft, timeline)));

s.tool('capcut_restore_backup', 'Put a backup (a name from capcut_list_backups) back as a timeline. Backs up the current state first (so a restore can itself be restored), writes every synced copy like save, and drops any unsaved session for that draft and timeline. Refuses while CapCut is open; force:true only overrides a stale .locked file.',
  { draft: z.string(), backup: z.string().describe('file name exactly as capcut_list_backups shows it'), ...tlArg, force: z.boolean().optional() },
  wrap(async ({ draft, backup, timeline, force }) => { const k = keyOf(draft, timeline); const had = open.has(k); const r = restoreBackup(draft, backup, timeline, { force: !!force }); open.delete(k); return { ...r, droppedSession: had }; }));

s.tool('capcut_save', 'Write session edits to disk (backs up .mcpbak, validates). Always refuses while CapCut is open; force:true only overrides a stale .locked file.',
  { draft: z.string(), ...tlArg, force: z.boolean().optional() },
  wrap(async ({ draft, timeline, force }) => { const r = get(draft, timeline).save({ force: !!force }); open.delete(keyOf(draft, timeline)); return r; }));

s.tool('capcut_discard', 'Drop unsaved session edits and reload the draft from disk.',
  { draft: z.string(), ...tlArg }, wrap(async ({ draft, timeline }) => { open.delete(timeline && timeline.trim() ? keyOf(draft, timeline) : `${draft}\0main`); return { discarded: draft, ...(timeline && { timeline }) }; }));

// capcut_inspect_media (CC-128)
s.tool('capcut_inspect_media', `Footage overview: look over media files before choosing clips. Give files (absolute paths, at most ${FOOTAGE.maxFiles}) or folder (absolute path; not searched below its own level unless recursive: true, up to maxDepth levels; hidden files and symbolic links leading out of the folder are skipped; at most ${FOOTAGE.maxFiles} files per call, page on with offset). For every readable video, image or audio file it answers: kind, length, size in pixels as displayed (with rotationDeg, clockwise, from the display matrix or old rotate tag; the contact sheet is shown upright), frame rate (variableFrameRate when it varies), size in bytes, and sound as meanDb and peakDb (ffmpeg volumedetect over the whole audio; silent: true when nothing is audible) or "no audio". For video and images it writes a contact sheet, a grid of up to ${FOOTAGE.maxFrames} frames spread evenly through the clip (frames, default ${FOOTAGE.defaultFrames}; thumbWidth ${FOOTAGE.minThumb} to ${FOOTAGE.maxThumb}, default ${FOOTAGE.defaultThumb}; format jpg or png) into outputFolder, or a new folder in the system temp folder if you leave it out; the answer gives that folder and each sheet's file name, plus frameTimesSec (left to right, top to bottom). Open the sheets with an image viewer or Read. transcript: true adds the speech as text (first ${FOOTAGE.transcriptChars} characters, up to ${FOOTAGE.transcriptFiles} files per call) using the local whisper-cli exactly as capcut_transcribe does; if whisper-cli or the model is not installed, transcriptStatus says so and nothing is downloaded (capcut_install_whisper_model asks first). Files that cannot be read (text or other files, empty, damaged, not found) are listed under skipped with the reason, and never stop the rest. Results name files by name only. Changes nothing: the media is only read, and sheets are never written beside the media or into a CapCut project folder (such an outputFolder is refused). Needs ffmpeg; refuses when the output disk has under ${FOOTAGE.minFreeBytes / 1048576} MB free. Does not choose clips or recognise people.`,
  { files: z.array(z.string()).optional().describe('absolute paths of files (instead of folder)'), folder: z.string().optional().describe('absolute path of a folder (instead of files)'),
    recursive: z.boolean().optional(), maxDepth: z.number().int().min(1).max(FOOTAGE.maxDepth).optional().describe(`folder levels when recursive, default ${FOOTAGE.defaultDepth}`),
    offset: z.number().int().min(0).optional().describe('folder: skip this many files (to page past the limit)'),
    frames: z.number().int().min(1).max(FOOTAGE.maxFrames).optional(), thumbWidth: z.number().int().min(FOOTAGE.minThumb).max(FOOTAGE.maxThumb).optional(), format: z.enum(['jpg', 'png']).optional(),
    transcript: z.boolean().optional(), language: speechArgs.language, model: speechArgs.model,
    outputFolder: z.string().optional().describe('absolute path where contact sheets are written (created if missing; never a media or CapCut project folder)') },
  wrap(async a => inspectMedia({ ...a, forbidden: [DRAFTS_DIR] })));

process.stdin.on('end', () => { cleanupNow(); process.exit(0); });   // the client went away: do not leave temp copies behind
const transport = new StdioServerTransport();
await s.connect(transport);
process.stderr.write(`[capcut-mcp] ready. drafts: ${DRAFTS_DIR}\n`);
