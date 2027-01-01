# capcut-mcp tickets

A checklist for bringing CapCut desktop's features to this MCP server. Written against CapCut 9.3.0 on macOS.

Already working: list, read, clone, add video/image/audio/text, add track, move, trim, split, delete, basic properties (size, position, rotation, opacity, volume, speed, visibility), raw patch, validate, save, discard.

## How to use this

1. Take the next unticked ticket in **Suggested order** whose `Needs` are all ticked.
2. Build only what is in `Scope`. If something in `Out of scope` turns out to be necessary, write a new ticket.
3. Finish the ticket's `Done when` line and everything in **Done means**.
4. Tick the box and add a `Result:` line with the date and anything learned about the file format.
5. If a ticket can't be done, leave it unticked, add `Blocked:` with the reason, and move on.

The unattended version of this, with ticket marks and limits, is in `LOOP.md`.

### Done means (every ticket)

- An automated test passes on a synthetic project (once CC-002 exists).
- All copies of the edited timeline are still identical after saving, and a backup was made.
- Project data the ticket doesn't touch is unchanged.
- Bad input gives a clear error and changes nothing.
- For anything visible or audible: Treyson has opened a test project in CapCut and confirmed it looks or sounds right. Until then the ticket is marked `[~]` and listed in `CHECKS.md`.
- The tool table in `README.md` is up to date.

### Ground rules

- Never test on an original project. Use a synthetic project or a clone.
- CapCut must be fully quit before saving or cloning.
- Downloads and installs follow the limits in `LOOP.md`. Where a ticket says to ask first, those limits are the answer.
- Never overwrite source media. New media goes in a folder that will not be cleaned up.
- [pyCapCut](https://github.com/GuanYixuan/pyCapCut) is a format reference only. GitHub reports no licence for it, so don't copy its code or asset lists.

### Reading a ticket

Tool names leave out the `capcut_` prefix. All times are in seconds.

**Size:** S = one small change · M = a new tool or two with tests · L = several parts; split it if it grows.

**Evidence** is how sure we are of the file format:

- **A** — a real example exists in Treyson's own projects or the installed app
- **B** — documented by pyCapCut, but no example in those projects
- **C** — unknown; needs a sample made in CapCut first (CC-007), or is itself an experiment
- **–** — doesn't depend on an unknown part of the format

## Suggested order

1. **Foundation:** 001 → 002 → 003 → 004 → 005 → 006
2. **Assets:** 010 → 011 → 013 → 014
3. **Most useful for reels:** 080 → 081 → 083 → 088 → 100 → 047 → 060 → 061 → 089
4. Everything else, by section. Do 007 before any other ticket marked C.

---

## 0. Foundation

- [x] **CC-001 · Commit the existing Mac patches** · Size S · Evidence A · Needs none
  - Tool: none
  - Scope: Put the uncommitted changes to `src/core.js`, `src/server.js` and `package-lock.json` on a local branch and commit them.
  - Out of scope: Pushing, or opening a pull request upstream.
  - Done when: `git status` is clean, the server starts, and it still lists 17 tools.
  - Result: 2026-12-16. Patches committed on local branch `feature/tickets`. Server starts and lists 17 tools.

- [x] **CC-002 · Test suite** · Size M · Evidence A · Needs CC-001
  - Tool: none (`npm test`)
  - Scope: Generate small Mac and Windows style projects with ffmpeg-made media. Cover every existing tool, synced copies, stale-file and running-app guards, and invalid names.
  - Out of scope: Personal footage or real projects in the repo; automating CapCut.
  - Done when: `npm test` passes from a clean checkout, and breaking the synced-copy logic makes it fail.
  - Result: 2026-12-16. 61 tests (`npm test`, about 8 s) cover all 17 tools on Mac and Windows style projects, synced copies, the running-app, stale-file and lock guards, and invalid names. Breaking the synced-copy logic fails 21 to 24 tests. Also fixed six small bugs it exposed: `add_track` ignoring the requested type, bad `trackIndex` leaving data behind on add and move, zero-length trims, negative times, and the `set_props` applied list. Known, left for later tickets: `read_timeline` ignores unsaved edits (CC-005); clips are not checked against track types; new clips copy extra settings from the template clip.

- [~] **CC-003 · Multiple timelines** · Size L · Evidence A · Needs CC-002
  - Tool: `list_timelines(draft)`; optional `timeline` (name or ID) on every read and edit tool
  - Scope: Read `Timelines/project.json`, then open, edit, validate and save any timeline. Only the main timeline also updates the project-level copies. Default stays the main one.
  - Out of scope: Creating, renaming or reordering timelines (CC-031).
  - Done when: On a 3-timeline project, editing the second changes only its own files. Duplicate names ask for an ID.
  - Result: 2026-12-16. Built, tested (97 tests) and reviewed twice; waiting for Treyson's check in CapCut (see `CHECKS.md`). `list_timelines` added, optional `timeline` (name or ID) on every other tool except `list_drafts` and `clone_draft`. Saving a non-main timeline writes only its own files plus a backup named per timeline in the project folder; the main timeline behaves as before. Verified against the real project layout: a non-main timeline's `template-2.tmp` is a byte copy of its `draft_info.json`. Two small side effects, both documented in the README: a blank timeline borrows missing clip templates from the project's other timelines first, and `clone_draft` with `empty:true` now empties every timeline.

- [x] **CC-004 · Clip extras helper** · Size M · Evidence A · Needs CC-002
  - Tool: none (internal, in `src/core.js`)
  - Scope: One way to attach, replace, read and remove the extras a clip refers to (effects, fades, masks and so on), copying any extra shared with another clip before changing it.
  - Out of scope: New user-facing features.
  - Done when: Changing a shared extra on one clip leaves the other clip alone, and removal leaves no orphaned data.
  - Result: 2026-12-16. Built, tested (129 tests) and reviewed twice. Helpers in `src/core.js`: `clipExtras`, `danglingExtraRefs`, `attachExtra`, `replaceExtra` (copies before changing anything another clip uses), `removeExtra`, `deleteMaterialIfUnreferenced`, `findReferences`, `unreferencedMaterials` and `copyExtras(source, ids, target, mk)`, with matching `CapCutDraft` methods except `copyExtras`. Checked against 13 real projects: no false orphans, and the embedded audio-fade copy CapCut keeps inside a video's own data is treated as the clip's own. Existing tools produce identical files, except a split of a clip that lists the same extra twice now makes one copy instead of two. Nothing for Treyson to check in CapCut.

- [x] **CC-005 · Full clip details** · Size M · Evidence A · Needs CC-002
  - Tool: `read_timeline(draft, detail)`; new `read_segment(draft, segmentId)`
  - Scope: Show text content and style, effects, animations, fades, speed, volume, transforms and keyframes. Include unsaved edits and say so.
  - Out of scope: Editing. Summary output stays short by default.
  - Done when: Every kind of extra in the test projects is reported, and unknown kinds are listed by name, not hidden.
  - Result: 2026-12-16. Built, tested (153 tests) and reviewed twice. `read_timeline` has `detail` (`summary` default, or `full`); new `read_segment`. Reads include unsaved edits and say so (`unsavedEdits`), never create a session or write anything. Default output for plain clips is unchanged except text clips now show their `text`. Dry run over all 35 timeline files in the real projects: 2108 clips, 0 errors; the only unknown extra kind is `drafts/combination` (compound clips), listed by name. Unverified against real data (none in the projects): speed `mode` and `curve_speed`, `reverse`, `common_mask`; the README says so. Nothing for Treyson to check in CapCut.

- [~] **CC-006 · Undo and backups** · Size M · Evidence A · Needs CC-002
  - Tool: `undo(draft)`, `list_backups(draft)`, `restore_backup(draft, backup)`
  - Scope: Undo unsaved edits one step at a time. List backups by date and restore one, backing up the current state first.
  - Out of scope: CapCut's own undo history; deleting old backups.
  - Done when: Edit, save, restore returns the exact earlier timeline in every synced copy.
  - Result: 2026-12-16. Built, tested (227 tests) and reviewed; waiting for Treyson's check in CapCut (see `CHECKS.md`). `undo` (50 steps / 64M characters, bounded), `list_backups` (newest first, bare names only) and `restore_backup` (backs up the current state first, writes every synced copy byte for byte, same running-app guard as save with no way around it). A failed edit is now rolled back and adds no undo step. Known gaps, left for later: no test covers the rollback or backup-name uniqueness; `list_backups` has no cap (1500 backups of 5 MB took 21 s); a restore that fails halfway leaves the project needing an open/close in CapCut, as `save` does.

- [~] **CC-007 · Sample kit** · Size S · Evidence – · Needs CC-002
  - Tool: none (`SAMPLES.md` and a local compare script)
  - Scope: One short list of before/after samples for Treyson to make in CapCut, covering every other ticket marked C. The script shows what changed between two projects.
  - Out of scope: Building those features; committing sample projects.
  - Done when: Each of those tickets has a named sample, and the script shows a known change clearly.
  - Result: `SAMPLES.md` has 11 before/after samples (one change each, grouped by CapCut panel) covering every Evidence C ticket: 025, 032, 044, 046, 048, 051, 068, 069, 086, 087, 104 (CC-013 stays in CHECKS.md). `scripts/compare-projects.js` is a read-only structural diff of two projects (names or folder paths; both project styles): added/removed items print in full, array items are paired by id so one removed segment of 200 is 1 difference, volatile fields are counted, output is capped (`--max`, `--full`). 2 reviews (round 1: hidden added content, index noise, bundled samples; round 2: weak tests). 2249 tests / 2247 pass. UNVERIFIED: CapCut menu names in the steps are from memory and may differ.

- [~] **CC-008 · Rough preview** · Size L · Evidence – · Needs CC-005
  - Tool: `preview(draft, fromSec, toSec)`, `preview_frame(draft, atSec)`
  - Scope: Low-res ffmpeg video or still showing cuts, layers, transforms, speed, plain text and audio. List anything it could not show.
  - Out of scope: CapCut effects, transitions, animations or exact fonts; final export.
  - Done when: Preview length matches the timeline within one frame, and unsupported features are reported.
  - Result: `capcut_preview` (low-res MP4, 15 fps, up to 640 px, AAC mix, max 60 s) and `capcut_preview_frame` (PNG) in `src/preview.js`. Draws video/image layers in track order with trim, constant speed, position, scale, rotation, flip, crop, opacity; plain text via drawtext (box fallback); audio with volume, speed and fades; gaps black/silent; missing media grey. Every feature it can't show is listed in `notShown` with counts and ids. Never writes the draft, works while CapCut is open, output only under `~/.capcut-mcp/previews/` or a safe `outPath`, never overwrites. Length is always whole 1/15 s frames, within one frame of the range; size cap fails loudly. 2 reviews (round 1: audio fade with speed, `%` in text, font path, seams, PNG written as JPEG; round 2: silent truncation at size cap, fixed without a third review). 2289 tests / 2287 pass. UNVERIFIED: how close it looks to CapCut (position/scale units, rotation direction, text size, fade shape): `mcp-check-preview`.

## 1. Asset library

- [x] **CC-010 · Search the local catalogue** · Size M · Evidence A · Needs CC-002
  - Tool: `search_assets(query, type, limit)`
  - Scope: Search names and IDs in `User Data/Cache/ressdk_db/*/rp.db` (`http_cache` table). Read recent changes too (the `-wal` file) without writing to CapCut's folder. Cover text effects, transitions, filters, effects, text templates, masks and songs.
  - Out of scope: Online search; using the asset; returning raw responses or account data.
  - Done when: Known assets are found by name, only asset fields are returned, and CapCut's files are unchanged.
  - Result: Done as `capcut_search_assets`; reads copies of the catalogue and WAL with the system sqlite3, only asset fields returned, temp copies removed on exit and signals. Tool name has the `capcut_` prefix like the other tools. Windows untested; type names are inferred from data. Nothing to check in CapCut.

- [~] **CC-011 · Reuse assets from own projects** · Size M · Evidence A · Needs CC-004
  - Tool: `list_used_assets(type)`, `copy_asset(fromDraft, fromSegment, asset, toDraft, toSegment)`
  - Scope: List effects, text styles, stickers, shapes and sounds already used, and copy one to a suitable clip with fresh IDs.
  - Out of scope: Copying whole clips (CC-021).
  - Done when: A copied text effect and blend mode both show in CapCut, and the source project is unchanged.
  - Result: Built as `capcut_list_used_assets` and `capcut_copy_asset` (text effect, blend mode, effect, text style, shape, sound; stickers refused as not supported yet). `validate` now accepts CapCut's own pair of identical text-effect materials. Waiting for Treyson's check in CapCut (CHECKS.md).

- [~] **CC-012 · Asset availability check** · Size M · Evidence B · Needs CC-010
  - Tool: `check_asset(assetId)`; also runs in `validate`
  - Scope: Report downloaded, not downloaded, Pro or unknown. Warn about missing assets in a project.
  - Out of scope: Downloading, or getting around Pro limits.
  - Done when: One downloaded, one missing and one Pro asset are each reported correctly.
  - Result: `capcut_check_asset` (status downloaded / not_downloaded / pro / unknown / ambiguous, by catalogue id or resourceId, with cache-folder and material-path fallbacks) and `capcut_validate` now warns about library assets that are missing, Pro, ambiguous or unchecked (warnings only, `ok` unchanged, output identical when nothing to warn about; catalogue copied to temp and read once; 300-asset cap). New `src/availability.js`. 1 review round (no blockers; mutation survivors and the ambiguous reporting fixed). 2182 tests / 2180 pass. UNVERIFIED: Pro badge and download state agreement with CapCut's panel, id match for filters/transitions/stickers/masks (no real examples), see CHECKS.md.

- [!] **CC-013 · Does CapCut fetch missing assets?** · Size S · Evidence C · Needs CC-010
  - Tool: none (experiment)
  - Scope: In a test project, refer to a free asset that isn't downloaded, open it in CapCut, and record what happens. Try one effect, one transition and one filter.
  - Out of scope: Building a downloader.
  - Done when: The result is written here, and CC-060 to CC-064 say whether undownloaded assets are allowed.
  - Blocked: This is an experiment that needs CapCut open, which only Treyson can run. Steps are in CHECKS.md. CC-060 and anything that needs it wait until it is answered.

- [~] **CC-014 · Relink missing media** · Size M · Evidence A · Needs CC-003
  - Tool: `find_missing_media(draft)`, `relink_media(draft, matches)`
  - Scope: List missing files across all timelines, search folders you name by filename, length and size, and update the paths you approve.
  - Out of scope: Recovering deleted files; moving files; guessing between several matches.
  - Done when: Moved files relink on a test project, and a same-name file of a different length is rejected.
  - Result: Built and reviewed (3 reviews). Relink rewrites the timeline files and the media list (`draft_meta_info.json`); CapCut's own caches (`mini_draft.json`, `patch.json`, subdraft, `.bak`) are left alone. Awaiting Treyson's check in CapCut (see CHECKS.md).
## 2. Timeline and clips

- [~] **CC-020 · Ripple editing** · Size M · Evidence A · Needs CC-002
  - Tool: `ripple_delete`, `insert_gap`, `close_gaps`
  - Scope: Shift later clips on chosen tracks or all tracks, keeping captions and audio in step.
  - Out of scope: Cutting clips that cross the edit point unless asked.
  - Done when: Later clips move by exactly the right amount, with no overlaps.
  - Result: Built and reviewed (2 reviews, approved). ripple_delete, insert_gap, close_gaps; only the chosen track(s) shift (scope all = every track except skipTracks); whole call refused if it would create an overlap or flip clip order; refused when markers or other time-anchored data exist; subtitle_fragment_info_list is not shifted (warning). Track locks are unknown in the file format, so skipTracks is used instead. Huge/unsafe times are now refused in all time-taking tools. Awaiting Treyson's check in CapCut.

- [~] **CC-021 · Duplicate and copy clips** · Size M · Evidence A · Needs CC-004
  - Tool: `copy_segments(fromDraft, segmentIds, toDraft, atSec)`
  - Scope: Copy clips with all their extras, within or between projects, keeping relative timing.
  - Out of scope: Copying media files; compound clips (CC-026).
  - Done when: The copy matches the original, and editing it does not affect the original.
  - Note from CC-004: `copyExtras` gives the copy new extra ids but does not update an embedded copy inside a duplicated main material (the audio fade case). Repoint those here; returning an id map from `copyExtras` would help.
  - Result: Built and reviewed (1 review, approved; survivor tests added). `copy_segments` clones the media material and every extra per copy (new ids, audio_fade copy and keyframe ids repointed), same path across projects. Default atSec: end of the selection in the same timeline, 0 elsewhere. Same track if free, else new track; overlaps refused. Compound clips, templates, stickers and unknown kinds refused. Real sweep: 5203 copies, no dangling refs or orphans, source unchanged. Not yet opened in CapCut. Awaiting Treyson's check.

- [~] **CC-022 · Replace media** · Size S · Evidence A · Needs CC-004
  - Tool: `replace_media(draft, segmentId, file, srcStartSec)`
  - Scope: Swap the file behind one clip, keeping timing, transforms and effects.
  - Out of scope: Replacing every use of a file at once.
  - Done when: Only the chosen clip changes, and a file that is too short gives an error.
  - Result: Built and reviewed (2 reviews; the second found only test and README gaps, since fixed with mutation checks). New material cloned for the chosen clip only; old one removed only when unreferenced (self-references handled). No cross-type swaps (video, image, audio). File must cover source start + length x speed (50 ms leeway). Silent file refused only when real fades, effects or sound settings would break. Stale cut-out, stabilization, freeze and separated sound reset with a warning. Real sweep: 741 of 744 clips replaced, 0 orphans, undo exact. Not yet opened in CapCut. Awaiting Treyson's check.

- [~] **CC-023 · Track controls** · Size M · Evidence A · Needs CC-002
  - Tool: `set_track(draft, trackIndex, name, locked, hidden, muted)`, `move_track`, `delete_track`
  - Scope: Rename, lock, hide, mute, reorder and delete tracks, fixing layer order.
  - Out of scope: Deleting a track that still has clips, unless confirmed in the call.
  - Done when: Order and states match in CapCut.
  - Result: Built and reviewed (2 reviews, approved). Shipped: rename (`name`), `move_track` (layer order = track order via track_render_index; main track fixed at 0), `delete_track` (needs confirm for tracks with clips; removes their unshared materials and extras; compound clips refused), and `muted` on the MAIN track only (attribute bit 0, clip track_attribute and config.video_mute, all matching in every real timeline). Refused until a CC-007 sample exists: `locked`, `hidden`, and muted on other tracks. Real sweep: 8886 moves, 343 deletes, undo exact, no orphans. Not yet opened in CapCut. Awaiting Treyson's check.

- [~] **CC-024 · Group and link** · Size S · Evidence A · Needs CC-002
  - Tool: `group_segments`, `ungroup_segments`
  - Scope: Group and ungroup clips. Work out how CapCut stores links and support them if they use the same data.
  - Out of scope: Compound clips.
  - Done when: Grouped clips select together in CapCut, and ungrouping reverses it.
  - Result: Built and reviewed (1 review; blocker was new clips inheriting a grouped template clip's group_id, fixed with tests). A group is a record in `group_container.groups[]` plus `group_id` on each member (always agree in real data; template taken from the 12 real records). Group needs 2+ clips on different tracks, no merging, no compound clips. Ungroup by group id dissolves it; by clip ids removes only those (group dissolves below 2 members). Delete/ripple/split keep groups consistent; validate warns on bad groups. Links: not supported, no link storage in real data (CC-007). Only text clips are grouped in real data, other kinds unverified. Awaiting Treyson's check in CapCut.

- [ ] **CC-025 · Markers** · Size S · Evidence C · Needs CC-007
  - Tool: `add_marker`, `list_markers`, `delete_marker`
  - Scope: Timeline and clip markers with name, note and colour, where the sample shows them.
  - Out of scope: Beat detection (CC-105).
  - Done when: Markers appear at the right frame in CapCut.

- [~] **CC-026 · Compound clips** · Size L · Evidence A · Needs CC-003
  - Tool: `read_compound`, optional `compoundId` on edit tools, `create_compound`, `break_compound`
  - Scope: First read and edit inside existing compound clips, then create and break them apart.
  - Out of scope: Compound clips inside compound clips.
  - Done when: An inner edit shows in CapCut, and create then break returns the same timing.
  - Result: `capcut_read_compound`, `capcut_create_compound`, `capcut_break_compound` built, plus a `compoundId` option on 34 edit tools (read, move, trim, split, delete, props, fades, keyframes, tracks, groups and similar; list in README) that edits inside a compound clip as one undo step; other tools with a `timeline` argument refuse it. Create moves chosen clips into an inner timeline with times rebased to 0 and break restores the same times, tracks and material references (tested on both project styles); break refuses a compound that was trimmed, sped up or transformed, or whose length no longer matches the inside. Nested compounds, grouped clips and clips with keyframe refs are refused. Decisions: an inner edit that changes the inside length does not change the outer clip length (documented); create stores an `mcp_restore` note on the compound record to restore the added track and render order. Review: 1 round, approved; found a leftover empty track, changed render_index, silent length mismatch, missing tests; all fixed. UNVERIFIED in CapCut: that a compound made here opens (the `subdraft/` files and cover are not written, and the `mcp_restore` key is extra); checks in CHECKS.md (mcp-check-compound).

- [~] **CC-027 · Detach audio** · Size M · Evidence B · Needs CC-004
  - Tool: `detach_audio(draft, segmentId)`
  - Scope: Put a video clip's sound on an audio track with the same timing and speed, and mute the video.
  - Out of scope: Separating vocals (CC-108).
  - Done when: It sounds the same and stays in sync. A silent video gives an error.
  - Result: Built and reviewed (1 review, fixes tested). `detach_audio(draft, segmentId)` copies timing, source range, speed (curve too), volume, volume keyframes and fade onto an audio track (first unmuted free one, else a new one); the video gets volume 0 (how CapCut mutes). Refused: no audio stream, images/text/audio/compound, reversed, clip on a muted video track. Audio material is built like add_audio (extract_music, video path), Evidence B since no real example exists. Awaiting Treyson's check in CapCut.

- [~] **CC-028 · Freeze frame** · Size S · Evidence A · Needs CC-022
  - Tool: `freeze_frame(draft, segmentId, atSec, durSec)`
  - Scope: Extract the frame with ffmpeg, split the clip, insert the still with the same framing, and shift later clips on that track.
  - Out of scope: CapCut's native freeze.
  - Done when: The still matches the frame at the cut, with no jump in framing.
  - Result: `capcut_freeze_frame(draft, timeline?, segmentId, atSec, durSec, rippleAllTracks?, dryRun?)` takes the exact frame the clip shows at the cut (ffprobe finds the last frame at or before the source time, ffmpeg decodes it; source start, speed, rotation and variable frame rate handled; checked against a frame-counter video), writes it as a PNG in `Resources/mcp_freeze` with a record, splits the clip, inserts the still of the given length with the clip's framing (transform, scale, rotation, flip, crop, mask, effects; keyframed values baked at the cut) and shifts later clips on that track (other tracks only with `rippleAllTracks`, otherwise a warning). The still has no sound; sound continues in the second half. Refuses cut at clip start or end, images, audio-only, reversed, speed-curve, compound and transition clips, non-square pixels, HDR, missing file, CapCut running (real runs), low disk. The PNG stays after undo (documented). Review: 1 round, approved; fixed the start-offset warning (now checks the video stream), added keyframe tests, bad disk-space setting falls back to default, grouped-clip behaviour documented. UNVERIFIED in CapCut: that it plays the PNG, identical framing, colour match, the source-time convention for files whose video starts late; checks in CHECKS.md (mcp-check-freeze).

- [~] **CC-029 · Reverse clip** · Size S · Evidence A · Needs CC-022
  - Tool: `reverse_segment(draft, segmentId, audio)`
  - Scope: Render the used part backwards with ffmpeg and swap it in, with sound reversed or muted.
  - Out of scope: CapCut's native reverse. Warn about disk use on long clips.
  - Done when: First and last frames are swapped, and length is unchanged.
  - Result: `capcut_reverse_segment(draft, segmentId, audio, dryRun?, restore?)` renders the used range backwards with ffmpeg (H.264 .mov, 16-bit PCM sound reversed or muted) into `Resources/mcp_reverse` and swaps it in; length and timeline position are unchanged, keyframes/effects/animation keep their timeline times, `restore: true` brings the original back. Every render is verified before the swap: frame-time list read without gaps (grows until a frame past the range end is seen), decoded count, and picture i of the copy compared with picture n-1-i of the original; anything unverifiable is refused. 4 review rounds (round 3 found silently dropped frames on sparse/gappy variable-frame-rate sources and an unguarded decode-count check; both fixed and mutation-tested). Own matrix of 438 random cases (mp4/mov/mkv, 24-60 fps, VFR, gaps, B-frames, audio): 0 wrong, 430 exact, 8 refused with a reason. 2376 tests / 2374 pass. UNVERIFIED: that CapCut plays the file and keeps its path on save (`mcp-check-reverse`). Known minors: the original is decoded from file start, so a clip late in a very long file is slow; clips starting within 1 ms of the sound's end are refused.

- [~] **CC-030 · Project settings** · Size S · Evidence A · Needs CC-002
  - Tool: `set_canvas(draft, ratio, width, height, fps)`
  - Scope: Change ratio, resolution and frame rate.
  - Out of scope: Repositioning clips to suit (CC-123).
  - Done when: CapCut shows the new settings, and clip times are unchanged.
  - Result: Built and reviewed (1 review; only test, README and preset-list gaps, since fixed). `set_canvas` writes `canvas_config` ratio/width/height and top-level `fps` per timeline only (nothing in draft_meta_info); clip times and positions untouched (byte-equal tested). Ratios: original, 16:9, 9:16, 4:3, 3:4, 1:1, 2:1, 2.35:1, 1.85:1 (CapCut's own list); custom sizes even 64..8192 within 1% of the ratio; fps 24/25/30/50/60. Only 9:16, original (1080x1920), 30 and 60 fps exist in real data; the rest is unconfirmed, with warnings. Text sizes are absolute, so a size change changes how big text looks. Awaiting Treyson's check in CapCut.

- [~] **CC-031 · Manage timelines** · Size M · Evidence A · Needs CC-003
  - Tool: `create_timeline`, `duplicate_timeline`, `rename_timeline`, `reorder_timelines`
  - Scope: Update the project list, layout file and timeline folders together.
  - Out of scope: Deleting timelines; changing which one is main.
  - Done when: All changes show as tabs in CapCut, and the original timelines are unchanged.
  - Result: `capcut_create_timeline`, `capcut_duplicate_timeline`, `capcut_rename_timeline`, `capcut_reorder_timelines` (new `src/timelines.js`). Names live in the project list and the layout file; new tabs go last, never main; duplicate remaps every track, clip, material and attachment id (and compound inner-draft paths, copying the subdraft folder) while ids CapCut shares with its library stay shared; reorder must list every timeline and keep main in place; `capcut_undo` reverts the latest timeline change. Original timelines are never written (byte-compared in tests). 2 reviews (blockers: stale attachment ids, compound paths; stray temp folder on failure, all fixed). 2165 tests / 2163 pass. UNVERIFIED in CapCut: tabs show up, missing extras accepted, compound subdraft handling; see `mcp-check-timelines`.

- [ ] **CC-032 · Multi-camera clips** · Size L · Evidence C · Needs CC-007, CC-026
  - Tool: `read_multicam`, `switch_angle(draft, segmentId, atSec, angle)`
  - Scope: Read an existing multi-camera clip and change angles.
  - Out of scope: Creating or syncing one from raw footage.
  - Done when: Angle changes happen at the right frame in CapCut.

- [~] **CC-033 · Project cover** · Size S · Evidence A · Needs CC-002
  - Tool: `set_cover(draft, file or atSec)`
  - Scope: Set the cover from an image or an extracted source frame.
  - Out of scope: Cover templates and cover text.
  - Done when: The new cover shows in CapCut's project list.
  - Result: Built and reviewed (1 review; tests only plus a playlist-file hole, since fixed). `set_cover` takes an image `file` or a frame at `atSec` of the timeline (top-most visible video/image clip, source time mapped through speed; reversed, speed-curve, compound, missing media refused). Written as `draft_cover.jpg` (baseline JPEG, canvas size, 72 dpi like real covers) plus the main-timeline copy, staged in the session and written at save (cover files first, old ones backed up, undo/discard drop it). Only the jpg files are written; real data has no custom cover, so `retouch_cover`/`cover_extra_info` are untouched. CapCut redraws the cover on its own saves, so it may revert. Awaiting Treyson's check in CapCut.

## 3. Picture

- [~] **CC-040 · Crop, flip and fit** · Size S · Evidence A · Needs CC-002
  - Tool: more options on `set_props`: `crop`, `flipH`, `flipV`, `fit` (fit or fill)
  - Scope: Crop by edges, mirror, and scale to fit or fill the canvas, allowing for phone video rotation.
  - Out of scope: Tracking a subject (CC-123).
  - Done when: Portrait and landscape clips fill the canvas without stretching.
  - Result: Built and reviewed (1 review, fixes tested). `set_props` gains `crop` (edges or CapCut's 8 corner fields; null removes), `flipH`, `flipV`, `fit: fit|fill` (scale from canvas, media size, crop and 0/90/180/270 rotation; centred). Crop lives on the media material (a shared one is copied first); scale 1 = contain (from real data). `fit` is refused on clips with scale/position keyframes or a tilted clip unless rotation is set in the same call. `read_segment` shows crop. Unproven in CapCut: flip mirrors the picture; whether scale 1 contains the cropped or the full picture; 90/270 sizing. Awaiting Treyson's check.

- [~] **CC-041 · Blend modes** · Size S · Evidence A · Needs CC-004
  - Tool: `set_blend(draft, segmentId, mode, amount)`
  - Scope: The 10 modes listed in the app's `MixMode.json`, plus removing one.
  - Out of scope: Modes not in the installed app.
  - Done when: At least three modes look right on an overlay in CapCut.
  - Result: Built and reviewed (1 review, tests and small fixes). `set_blend(draft, segmentId, mode, amount)` writes a `mix_mode` material (from the installed app's MixMode.json: ten modes, by label/nameId/id) before `canvases` in the clip's refs; changing replaces in place, null/normal/off removes it cleanly; text/audio/sticker/compound refused, main-track clip warned. `amount` 0..1 maps to the material `value`. Real data holds only ONE blended clip (Linear burn), so this is thin evidence; the other nine modes and `value` as strength are inferred. Awaiting Treyson's check.

- [~] **CC-042 · Canvas background** · Size S · Evidence A · Needs CC-004
  - Tool: `set_background(draft, segmentId, type, color, blur, file)`
  - Scope: Colour, blur, own image, or none. Image needs a sample if it doesn't work at first.
  - Out of scope: CapCut's online backgrounds.
  - Done when: The area around a scaled-down clip shows each type.
  - Result: Built and reviewed (approved first time). `set_background(draft, segmentId, type none|color|blur|image, color, blur, file)` edits the clip's one `canvases` material in place (shared one copied; none = the default canvas_color). Colour `#RRGGBB`; blur snaps to 0.0625/0.375/0.75/1 (only 0.375 seen in real data). Image goes through the ffsafe checks, staged and copied at save to `<project>/Resources/canvas_image/<UUID>.<ext>`. Real data has no coloured or image canvas, so colour format, other blur levels and the whole image part are UNVERIFIED (image needs a sample from Treyson). Awaiting Treyson's check.

- [~] **CC-043 · Basic masks** · Size M · Evidence B · Needs CC-004
  - Tool: `set_mask(draft, segmentId, shape, x, y, width, height, rotation, feather, invert, round)`
  - Scope: Line, mirror, circle, rectangle, heart and star, plus removing a mask.
  - Out of scope: Moving masks; other shapes (CC-044).
  - Done when: All six shapes, feather and invert look right in CapCut.
  - Result: Built and reviewed (approved first time). `set_mask(draft, segmentId, shape, x, y, width, height, rotation, feather, invert, round)` writes a `common_mask` material (shapes line, mirror, circle, rectangle, heart, star as `pentagram`; ids from the app's catalogue) before `canvases`; replace in place, shared copied, `none` removes cleanly; text/audio/sticker/compound refused. NO real project holds a mask, so layout and units are UNVERIFIED (every result warns): x/y -1..1 per the effect shader, width/height 0..1, feather/round 0..1, but lyra-cli help says centre 0..1. Awaiting Treyson's check.

- [ ] **CC-044 · Newer masks** · Size M · Evidence C · Needs CC-007, CC-043
  - Tool: more shapes on `set_mask`: `text`, `pen`, `brush`, `filmstrip`
  - Scope: Create each type the samples make clear; copy existing ones where creation is unclear.
  - Out of scope: Mask tracking.
  - Done when: Each type either works in CapCut or is listed as copy-only.

- [~] **CC-045 · Chroma key** · Size M · Evidence B · Needs CC-004
  - Tool: `set_chroma_key(draft, segmentId, color, strength, shadow)`
  - Scope: Remove a chosen colour, with the edge settings CapCut stores. Suggest the colour from a frame.
  - Out of scope: Removing backgrounds that are not one colour (CC-124).
  - Done when: A green-screen test clip shows the layer below.
  - Result: Built and reviewed (1 review, fixes tested). `set_chroma_key(draft, segmentId, color, strength, shadow, remove)` writes a `chromas` material (version v2, Chroma2 path, colour `#RRGGBBFF` per the app's own CLI help, strength/shadow 0..100 stored /100; defaults 50/0); `suggest_chroma_color(draft, segmentId, atSec)` reads one frame and returns the dominant saturated colour. No real project holds a chroma key, so field values are UNVERIFIED (every result warns); edge smoothing/spill not exposed. A main-track clip shows black behind it (warned). Awaiting Treyson's check.

- [ ] **CC-046 · Stabilize** · Size M · Evidence C · Needs CC-007
  - Tool: `stabilize(draft, segmentId, level)`
  - Scope: Use CapCut's setting if it processes the clip on open. Otherwise render a steadier copy locally, if ffmpeg supports it.
  - Out of scope: Rolling-shutter repair.
  - Done when: A shaky clip is visibly steadier, and the method used is reported.

- [~] **CC-047 · Keyframes** · Size M · Evidence A/B · Needs CC-004
  - Tool: `set_keyframes(draft, segmentId, property, points)`, `clear_keyframes`
  - Scope: Position and scale (A); rotation, opacity, volume, brightness, contrast and saturation (B). Straight-line movement. Keep keyframes right after trim, split and speed changes.
  - Out of scope: Curved easing (CC-048); effect settings.
  - Done when: A slow zoom and a volume change play correctly, and still do after a split.
  - Result: Built and reviewed (1 review, approved). Position and scale (real format) plus rotation, opacity, volume (unverified in CapCut). Brightness, contrast, saturation refused until a sample exists (CC-007). Straight lines only; keyframes follow split, trim and speed; speed time base unproven. Awaiting Treyson's check in CapCut.

- [ ] **CC-048 · Keyframe easing** · Size M · Evidence C · Needs CC-007, CC-047
  - Tool: `easing` option on `set_keyframes`
  - Scope: Ease in, ease out, both, and custom curves.
  - Out of scope: Copying CapCut's named presets unless the samples show them.
  - Done when: Each easing matches its CapCut sample's shape.

- [~] **CC-049 · Speed curves** · Size M · Evidence B · Needs CC-004
  - Tool: `set_speed_curve(draft, segmentId, points or preset)`
  - Scope: Custom curves and our own named presets, with the new clip length worked out correctly.
  - Out of scope: Smooth slow motion (CC-051).
  - Done when: Length in CapCut matches our calculation within one frame.
  - Result: Built and reviewed (1 review, fixes tested). `set_speed_curve(draft, segmentId, points | preset | remove, speed, ripple, dryRun)` for video/audio clips; five presets of our own (ramp-up, ramp-down, bounce, pulse, hero-time). New length = source length x integral of 1/speed with straight lines between points (exact per segment, checked against numerical integration on 3000 random curves, error 4e-8). Overlap refused (or ripple later clips on the same track); keyframes retimed; fades/animations not refitted (warned); split/trim/set_props speed and set_cover refuse curve clips; `validate` warns when a clip is off its curve. No real project holds a speed curve, so `speed_points` field name, x as source time, linear interpolation and CapCut's resulting length are UNVERIFIED. Awaiting Treyson's check.

- [~] **CC-050 · Keep pitch** · Size S · Evidence A · Needs CC-004
  - Tool: `keepPitch` option on `set_props`
  - Scope: Choose whether pitch changes with speed, for audio and video clips.
  - Out of scope: Changing pitch alone (CC-104).
  - Done when: A 1.5x voice clip sounds right in both modes.
  - Result: Built and reviewed (1 review, fixes tested). `keepPitch` on `set_props` for video and audio clips, stored as the clip's `is_tone_modify` (keepPitch = not is_tone_modify); can combine with `speed`; works on speed-curve clips; carried by split, copy, replace and detach; new clips start at CapCut's default. Real data supports the direction: default false after a speed change, 5x and 10x video always true. No sample pairs the switch with the field, so polarity is UNVERIFIED in CapCut, and CapCut may force pitch change at some speeds. Awaiting Treyson's check.

- [ ] **CC-051 · Motion blur and smooth slow motion** · Size M · Evidence C · Needs CC-007
  - Tool: `set_motion_blur`, `smoothing` option on speed tools
  - Scope: Store the settings the samples show, if CapCut processes them on open. Otherwise use an ffmpeg copy for smoothing.
  - Out of scope: Matching CapCut's AI quality.
  - Done when: The effect is visible, and the method used is reported.

## 4. Effects, transitions and colour

- [ ] **CC-060 · Transitions** · Size M · Evidence B · Needs CC-004, CC-010, CC-013
  - Tool: `set_transition(draft, segmentId, asset, durSec)`, `remove_transition`
  - Scope: Add, change or remove a transition between touching clips, or the same one at every cut.
  - Out of scope: AI transitions; closing gaps automatically.
  - Done when: Two different transitions play in CapCut. Gaps and clips that are too short give errors.

- [~] **CC-061 · Clip animations** · Size M · Evidence A · Needs CC-004, CC-010
  - Tool: `set_animation(draft, segmentId, kind, asset, durSec)`
  - Scope: In, out and combo animations on video and images, plus removal.
  - Out of scope: Text animations (CC-085).
  - Done when: One of each plays, and in plus out never exceeds the clip length.
  - Result: Built and reviewed (1 review, approved). In, out, combo on video and images; combo and in/out exclude each other; total must fit the clip; durations in timeline time. Only an 'in' had a real example, so out and combo are unverified. A missing asset is refused unless allowMissing. Trim or speed change does not refit animations (validate warns). Awaiting Treyson's check in CapCut.

- [~] **CC-062 · Video effects** · Size M · Evidence A · Needs CC-004, CC-010
  - Tool: `add_effect(draft, asset, atSec, durSec, segmentId, settings)`, `update_effect`, `remove_effect`
  - Scope: Effects on their own track or one clip, with their settings and allowed ranges.
  - Out of scope: AI effects; body and face effects (CC-063).
  - Done when: Both placements work, and changing a setting is visible in CapCut.
  - Result: Built and reviewed (2 reviews, fixes tested). `capcut_add_effect` / `update_effect` / `remove_effect`: effect on its own track (atSec/durSec) or on one clip. Assets resolve project-first, then catalogue; a new effect must be downloaded, ids/paths never invented. Settings use the asset's own `extra.json` names and ranges (out of range refused); a plain add uses the asset default. Same-track overlap refused; effect must end within the clips (validate warns otherwise); new effect track goes before the audio tracks; delete/ripple_delete drop effect materials only the deleted clip used. Face/body/AI effects refused only when marked in their files (unmarked ones cannot be detected). UNVERIFIED in CapCut: effect-clip `render_index`, track position among video/text tracks, clip-attached layout (one real sample), catalogue `category_id`. Awaiting Treyson's check.

- [~] **CC-063 · Body and face effects** · Size M · Evidence B · Needs CC-062
  - Tool: `target` option on `add_effect`
  - Scope: Decorative effects that follow a person, such as outlines and glows.
  - Out of scope: Retouching, reshaping or changing how someone's face or body looks.
  - Done when: One effect follows a person in CapCut.
  - Result: `capcut_add_effect` has a `target` option (`clip` default, `face`, `body`). Face/body accept only catalogue effects whose requirements (or cached algorithm config) ask for a face or a body outline, go on a video or image clip by `segmentId`, and refuse retouch/reshape effects by a documented whole-word deny-list. Written as an ordinary clip effect; the answer says a person must be in frame and CapCut does the following at playback. `capcut_search_assets` shows a derived `needs` list. 1 review (no blockers; deny-list false positive, config file read cap and containment, and mutation-test gaps fixed). 2222 tests / 2220 pass. UNVERIFIED: no real project holds a face or body effect, so whether CapCut follows a person with this layout is unchecked (`mcp-check-face-effect`).

- [~] **CC-064 · Filters** · Size M · Evidence B · Needs CC-004, CC-010
  - Tool: `set_filter(draft, asset, strength, segmentId or time range)`
  - Scope: Filters on one clip or their own track, plus removal.
  - Out of scope: Making new filters.
  - Done when: A filter at 50 and 100 looks different, and covers only the chosen range.
  - Result: Built and reviewed (1 review, fixes tested). `capcut_set_filter` (own filter track by atSec/durSec, or one clip by segmentId, or change strength/time in place) and `capcut_remove_filter`. Strength 0..100 stored as `adjust_params[effects_adjust_filter].value` = strength/100 with range/default from the asset's extra.json (this follows the app's own filter assets and real effects; no real project holds a filter). One filter per clip; same-track overlap refused; must end within clips; delete/ripple_delete/delete_track drop filter materials only the removed clip used. UNVERIFIED in CapCut: the whole layout (materials.filters, filter track, apply_target_type, render indexes). Awaiting Treyson's check.

- [~] **CC-065 · Basic adjustments** · Size M · Evidence A · Needs CC-004
  - Tool: `adjust(draft, segmentId, settings)`
  - Scope: Brightness, contrast, saturation, temperature, tint, highlights, shadows, sharpen, clarity, grain, fade and vignette, as supported by the app's adjustment files. Reset too.
  - Out of scope: HSL, curves, wheels and LUTs.
  - Done when: Each value matches the slider shown in CapCut.
  - Result: Built and reviewed (1 review, test gaps fixed). `capcut_adjust(draft, segmentId, settings | reset)`: brightness, contrast, saturation, temperature, tint, highlights, shadows, exposure, sharpen, clarity, fade, vignette, grain; one `materials.effects` entry per slider, partial update, reset all or named, cleaned up on delete. Layout matches real entries for sharpen, clarity, grain, fade, vignette. UNVERIFIED in CapCut: scale stored = slider/100 (every real value is 0), type names of the other eight sliders, 0..100 limit for sharpen/clarity/grain. Awaiting Treyson's check.

- [~] **CC-066 · Adjustment layers** · Size M · Evidence B · Needs CC-065
  - Tool: `add_adjustment_layer(draft, atSec, durSec, settings)`
  - Scope: Apply the same adjustments to everything below for a time range.
  - Out of scope: Masks on the layer.
  - Done when: Only clips below and inside the range change.
  - Result: `capcut_add_adjustment_layer(draft, timeline?, atSec, durSec, settings, trackIndex?, dryRun?)`: one clip on its own `adjust` track above the video, same slider names and ranges as `capcut_adjust` (also works on the layer's segmentId), answer lists `clipsAffected`; split, delete, undo, dry run, validate warnings and `move_segment` rules (a layer stays on an adjust track, inside the clips, no overlap) handled. 1 review round (approved; test survivors, copy wording and move rules fixed). 2198 tests / 2196 pass. UNVERIFIED (all of it): no real adjustment layer exists in the projects, so the track type `adjust`, material type and layer number 11000+ are guesses; see `mcp-check-adjustment-layer` (make one by hand and send it if CapCut ignores this one).

- [~] **CC-067 · HSL** · Size S · Evidence A · Needs CC-065
  - Tool: `hsl` settings on `adjust`
  - Scope: Hue, saturation and lightness for each colour band.
  - Out of scope: HSL curves.
  - Done when: Changing one colour leaves the others alone and matches CapCut's sliders.
  - Result: Built and reviewed (1 review, no product defect; test gaps fixed). `capcut_adjust` takes `settings.hsl` with hue, saturation and lightness (-100..100) for eight colours, and `reset` "hsl" / "hsl.<colour>"; one `materials.hsl` entry per colour, other colours and fields untouched. Entry layout matches real entries; colour numbers, range and swatches come from the app's own files. UNVERIFIED in CapCut: no real project has a moved HSL slider or a non-red entry. Awaiting Treyson's check.

- [ ] **CC-068 · Curves and colour wheels** · Size L · Evidence C · Needs CC-007, CC-065
  - Tool: `set_curves`, `set_color_wheels`
  - Scope: Brightness and RGB curves, plus the wheels shown in the samples.
  - Out of scope: Animating them.
  - Done when: Values set here appear the same in CapCut's panels.

- [ ] **CC-069 · LUT files** · Size M · Evidence C · Needs CC-007, CC-065
  - Tool: `apply_lut(draft, segmentId, file, strength)`
  - Scope: Apply a local `.cube` file, and flag missing LUTs in `validate`.
  - Out of scope: Downloading or making LUTs.
  - Done when: A strong test LUT shows in CapCut and survives reopening.

- [~] **CC-070 · Colour match** · Size M · Evidence – · Needs CC-065
  - Tool: `match_color(draft, segmentId, referenceSegmentId)`
  - Scope: Measure both clips locally, then suggest or apply basic adjustments.
  - Out of scope: CapCut's own colour match; perfect matching.
  - Done when: The measured difference drops on test clips, and the result is ordinary editable adjustments.
  - Result: `capcut_match_color(draft, timeline?, segmentId, referenceSegmentId, apply?, dryRun?)` measures 6 frames from the used range of each clip (frame list from ffprobe packets, exact frames picked by presentation time and decoded with select-by-pts, counts verified, otherwise refused), solves whole-number brightness/contrast/saturation/temperature/tint against a stated slider model, and with `apply: true` writes an ordinary `capcut_adjust` on those five sliders only. Refuses text, audio, compound, missing media, empty ranges, duplicate timestamps, files whose pictures have no display time (for example AVI with B-frames) and files with no start time. 3 review rounds (sampling blockers: wrong frame for 1-frame and last-frame ranges, silent fallback to frame 0, AVI B-frame pts dropped; all fixed) plus tests for every surviving mutant. 2326 tests / 2324 pass. UNVERIFIED: CapCut's slider scale and the colour result (`mcp-check-colour-match`).

## 5. Text, captions and stickers

- [~] **CC-080 · Edit existing text** · Size S · Evidence A · Needs CC-004
  - Tool: `edit_text(draft, segmentId, text)`, `replace_text(draft, find, replace)`
  - Scope: Reword text and keep its style. Handle emoji, line breaks and mixed styles.
  - Out of scope: Changing the style.
  - Done when: Text changes and the style doesn't. Mixed-style text stays valid.
  - Result: Built and reviewed. Ranges counted in code points (checked on real data); matches cutting through one visible character are skipped; shared text gets its own copy for the edited clip. Awaiting Treyson's check in CapCut (see CHECKS.md).

- [~] **CC-081 · Text styling** · Size L · Evidence A · Needs CC-080
  - Tool: `style_text(draft, segmentIds, style)`; same `style` on `add_text`
  - Scope: Font, size, bold, italic, underline, colour, opacity, alignment, spacing, line width, outline, shadow, glow and background. Fonts from the app, the Mac, or the local catalogue.
  - Out of scope: Ready-made text effects (CC-084).
  - Done when: Each setting matches CapCut's text panel, and a missing font gives an error.
  - Result: Partly done, built and reviewed (3 reviews). Done: font (path or name, installed or CapCut-downloaded), size, bold, italic, colour, outline, letter and line spacing, turning a background off or recolouring one that exists. Needs a sample from Treyson before building: underline, opacity, alignment, line width, shadow, glow, turning a background on. Whole-text only (ranges are CC-082). Size and spacing units are CapCut's stored units, not the panel numbers.

- [~] **CC-082 · Highlight words** · Size M · Evidence A · Needs CC-081
  - Tool: `style_text_range(draft, segmentId, match or range, style)`
  - Scope: Give part of a text its own colour, size or font.
  - Out of scope: Timed highlighting (CC-090).
  - Done when: One highlighted word shows correctly, including after an emoji.
  - Result: Built and reviewed (1 review, 2 bugs fixed). `capcut_style_text_range` colours, resizes, refonts, bolds, italicises or outlines part of a text, by `match` (with occurrence or all) or character `range`. Ranges are counted in code points (rests on three single-style emoji texts in one project; no real text has two styles). UNVERIFIED in CapCut: how a multi-style text renders and that unit. Awaiting Treyson's check.

- [~] **CC-083 · Saved caption styles** · Size M · Evidence A · Needs CC-081
  - Tool: `save_text_style(name, draft, segmentId)`, `list_text_styles`, `stylePreset` on `add_text`
  - Scope: Save a style from any project to a local file and reuse it. This replaces always copying the first text in `capycircle`.
  - Out of scope: Syncing with CapCut's own presets.
  - Done when: A saved style looks the same in a new project, even if the source project is gone.
  - Result: Built and reviewed. One JSON per style in CAPCUT_STYLE_DIR (default ~/.capcut-mcp/text-styles, 0600 files in a 0700 folder); holds the look, first style range, text effect and font, not the text or ids. Clip effects (bloom), text animations and bubbles are not saved. Awaiting Treyson's check in CapCut.

- [~] **CC-084 · Text effects and bubbles** · Size M · Evidence A/B · Needs CC-010, CC-081
  - Tool: `set_text_effect(draft, segmentId, asset)`, `set_text_bubble`
  - Scope: Apply or remove ready-made text effects (A) and bubbles (B).
  - Out of scope: AI text effects.
  - Done when: One of each shows in CapCut, and removing it brings back the plain style.
  - Result: Built and reviewed (1 review, 1 bug fixed). `capcut_set_text_effect` and `capcut_set_text_bubble` set or remove (null/"none"/"off"). Effects come from the project or a downloaded catalogue asset and are stored as the pair real projects use. No real project holds a bubble and the catalogue does not identify them, so only a bubble already on a timeline can be set. UNVERIFIED in CapCut: effect rendering, the look after removal (not necessarily exact; undo is), everything about bubbles. Awaiting Treyson's check.

- [~] **CC-085 · Text animations** · Size M · Evidence B · Needs CC-061
  - Tool: `set_animation` on text, with `in`, `out` and `loop`
  - Scope: Add, change and remove, for one text or all captions on a track.
  - Out of scope: Word-by-word timing (CC-090).
  - Done when: One of each type plays in CapCut.
  - Result: Built and reviewed (2 reviews, fixes tested). `set_animation` / `clear_animation` take text clips (in, out, loop) or `trackIndex` for a whole caption track, all-or-nothing, with dryRun and one undo step. A loop follows pyCapCut: starts at 0 and lasts until the out; `durSec` is refused for loops; new captions start with no animations. Combo, word-by-word caption animations and templates are refused on text. UNVERIFIED in CapCut: no real project holds a text animation. Awaiting Treyson's check.

- [ ] **CC-086 · Text templates** · Size L · Evidence C · Needs CC-007, CC-010
  - Tool: `add_text_template(draft, asset, texts, atSec, durSec)`
  - Scope: Add a downloaded template and fill in its text. Edit the text of existing ones.
  - Out of scope: Making templates; Pro templates without Pro.
  - Done when: A two-line template shows our text and still animates.

- [ ] **CC-087 · Curved text** · Size S · Evidence C · Needs CC-007
  - Tool: `curve` setting in `style_text`
  - Scope: Set and remove the bend amount.
  - Out of scope: Custom drawn paths.
  - Done when: Upward and downward bends match the samples.

- [~] **CC-088 · Import and export SRT** · Size M · Evidence A · Needs CC-083
  - Tool: `import_captions(draft, file, stylePreset)`, `export_captions(draft, trackIndex, file)`
  - Scope: One text clip per caption, with an optional time shift and line-length limit.
  - Out of scope: Transcribing (CC-089); other caption formats.
  - Done when: Import then export gives the same text and times within one frame.
  - Result: Built and reviewed (2 reviews, last one only test gaps, now closed). Overlapping cues go on extra tracks (up to 4); malformed times refuse the import unless skipInvalid; ranges counted in code points (also fixed for add_text with stylePreset). Awaiting Treyson's check in CapCut.

- [~] **CC-089 · Auto captions** · Size L · Evidence – · Needs CC-088
  - Tool: `transcribe(file or draft, language)`, `auto_caption(draft, source, stylePreset)`
  - Scope: Use the installed `whisper-cli` locally, map speech times through trims and speed changes, and group words into short captions. Ask before downloading a speech model.
  - Out of scope: CapCut's own auto captions; translation.
  - Done when: Captions on a trimmed, sped-up voice clip line up with the speech. No audio leaves the Mac.
  - Result: Built and reviewed (1 review; the only blocker was missing download-path tests, since added with mutation checks). Local whisper-cli, speech mapped through trim and speed (timeline = start + (t - source start)/speed), words grouped (32 chars, 4 s, 0.6 s pause). Model install is a separate explicit tool (official whisper.cpp repo, pinned SHA-256, redirects only to huggingface.co/hf.co hosts); base.en was downloaded once for testing into ~/.capcut-mcp/models. Real test: captions within about 0.1 s at 1.5x and 2x. Awaiting Treyson's check in CapCut.

- [~] **CC-090 · Word-by-word captions** · Size M · Evidence B · Needs CC-082, CC-089
  - Tool: `mode: "word"` or `"highlight"` on `auto_caption`
  - Scope: One word at a time, or a full line with the current word highlighted.
  - Out of scope: CapCut's caption templates.
  - Done when: Highlights follow the speech with no flicker between words.
  - Result: Built and reviewed (2 reviews, fixes tested). `capcut_auto_caption` mode "word" or "highlight", with a `highlight` colour/style option (default yellow). One text clip per word, no gaps within a line. Silence at the start and long pauses are now cut before speech recognition, for every caption mode and `transcribe`. Word timing comes from whisper and can still be off (up to about 1 s in halting speech). Only English tried. UNVERIFIED in CapCut: how the highlight renders. Awaiting Treyson's check.

- [~] **CC-091 · Stickers** · Size M · Evidence B · Needs CC-010
  - Tool: `add_sticker(draft, asset, atSec, durSec, x, y, scale)`
  - Scope: Add CapCut stickers, and reuse the existing tools to move or resize them.
  - Out of scope: AI stickers. Own images already work with `add_image`.
  - Done when: A still and an animated sticker both show in CapCut.
  - Result: Built and reviewed (1 review, approved; minor fixes tested). `capcut_add_sticker` adds a sticker the project already has, or a downloaded catalogue one, on a sticker track; the existing move, trim, split, keyframe, delete and copy tools work on it. Pro stickers are flagged. No real project holds a sticker and none is downloaded here, so the material fields and download folder are UNVERIFIED. Awaiting Treyson's check.

- [~] **CC-092 · Shapes** · Size M · Evidence A · Needs CC-004
  - Tool: `add_shape(draft, shape, size, fill, border, shadow, atSec, durSec)`
  - Scope: Rectangles first (a sample exists), then other shapes as samples allow. Edit fill, border and shadow.
  - Out of scope: Freehand drawing.
  - Done when: A rectangle with fill and border matches the requested size and colour.
  - Result: Built and reviewed (1 review; 2 blockers fixed and tested, not re-reviewed). `capcut_add_shape` and `capcut_edit_shape` for rectangle, ellipse and arrow (the ones with real samples): size in canvas pixels, solid fill, border and shadow. Shape clips can be moved, split, deleted, copied and keyframed. UNVERIFIED in CapCut: how shapes render, the size unit, border and shadow scales, the shadow flag (may be round corners), no fill and partial opacity, arrow direction. Awaiting Treyson's check.

## 6. Audio

- [~] **CC-100 · Audio fades** · Size S · Evidence A · Needs CC-004
  - Tool: `set_fade(draft, segmentId, inSec, outSec)`
  - Scope: Fade in and out on audio and on video with sound, plus removal.
  - Out of scope: Crossfading two clips automatically.
  - Done when: CapCut shows the same fade times, and fades longer than the clip are rejected.
  - Result: Built and reviewed (1 review, approved). Fade times are in timeline time (inferred from one real clip, unproven at speed other than 1). Each side and the sum must fit the clip; new fade sits after speeds in the refs like real files; shared fades copied first. Awaiting Treyson's check in CapCut.
  - Note from CC-004: CapCut embeds a copy of the fade in the video's own data (`materials.videos[i].audio_fade`). `removeExtra` deletes the fade but leaves that copy and reports it as `ownedLeft`; clear it here. After a split, both halves share the video data, so the left half's embedded copy counts as someone else's use; pass `owns` or handle the split case explicitly.

- [~] **CC-101 · Volume and loudness** · Size M · Evidence A · Needs CC-004
  - Tool: `set_volume(draft, segmentIds, db or mute)`, `level_loudness(draft, segmentIds, target)`
  - Scope: Set volume in dB. Measure clips with ffmpeg and adjust them to match.
  - Out of scope: Compression and EQ.
  - Done when: Matched clips measure within 1 dB of the target.
  - Result: Built and reviewed (1 review, approved; minor fixes tested). `capcut_set_volume` (dB -60 to +20, or mute) and `capcut_level_loudness` (LUFS, default -14, replaces the clip's volume). Matched clips rendered within 1 dB of target (sped-up clips may differ more). Refuses clips with no or silent sound, or volume keyframes; warns on clipping, no limiter. UNVERIFIED in CapCut: displayed dB and export loudness. Awaiting Treyson's check.

- [~] **CC-102 · Lower music under speech** · Size M · Evidence B · Needs CC-047
  - Tool: `duck_music(draft, musicTrack, voiceTracks, amountDb, fadeSec)`
  - Scope: Find speech locally and add volume keyframes to the music.
  - Out of scope: Live ducking that updates when clips move.
  - Done when: Music drops and returns smoothly, and running it twice doesn't stack.
  - Result: Built and reviewed (2 reviews, approved; last small fixes tested). `capcut_duck_music` adds volume keyframes to one music track under speech on the voice tracks (defaults -12 dB, 0.4 s ramps). Speech is found by local loudness, so other changing sound on a voice track counts too. Running again replaces its own keyframes and never stacks; user or edited keyframes are refused; a volume you set by hand inside the ducked range is not noticed. UNVERIFIED in CapCut: keyframe playback and whether they survive a CapCut save. Awaiting Treyson's check.

- [~] **CC-103 · Voice effects** · Size M · Evidence A · Needs CC-010
  - Tool: `set_voice_effect(draft, segmentId, asset, strength)`
  - Scope: Voice filters and effects already downloaded, plus removal.
  - Out of scope: Cloning or imitating a specific person's voice.
  - Done when: The effect is audible, and its strength matches CapCut's slider.
  - Result: Built and reviewed (2 reviews, approved). `capcut_set_voice_effect` and `capcut_remove_voice_effect`: one voice effect per clip from the project or a downloaded catalogue asset, with its sliders. Cloned, AI-converted, speaker, speech-to-song and user-made voices are refused (existing ones can only be removed). Only one real audio-clip sample: UNVERIFIED audibility, slider scale, video-clip layout. Awaiting Treyson's check.

- [ ] **CC-104 · Pitch** · Size S · Evidence C · Needs CC-007
  - Tool: `set_pitch(draft, segmentId, semitones)`
  - Scope: Change pitch without changing length.
  - Out of scope: Pitch correction.
  - Done when: Up and down shifts match the samples, and length is unchanged.

- [~] **CC-105 · Find beats and cut to them** · Size L · Evidence A · Needs CC-020
  - Tool: `detect_beats(file or segmentId)`, `cut_to_beats(draft, trackIndex, beats, every)`
  - Scope: Find beats locally, save them in CapCut's beat data, and line up cuts. Ask before adding a dependency.
  - Out of scope: Choosing clips or music.
  - Done when: Beats are within 50 ms on a click track, and cuts land within one frame of them.
  - Result: Built and reviewed (1 review; 3 blockers fixed and tested, not re-reviewed). `capcut_detect_beats` (own detector, no new dependency) and `capcut_cut_to_beats` ("trim" packs clips to the beats by shortening ends; "split" moves nothing). Generated click tracks and music met the 50 ms and one-frame targets; real songs are untried and tempo changes give wrong beats. UNVERIFIED in CapCut: saved beat marks (unit and display). Awaiting Treyson's check.

- [~] **CC-106 · Noise reduction** · Size M · Evidence – · Needs CC-022
  - Tool: `reduce_noise(draft, segmentId, strength)`
  - Scope: Make a cleaned copy with ffmpeg and swap it in, keeping the original.
  - Out of scope: CapCut's AI voice enhancement.
  - Done when: Background noise measures lower, and the voice stays in sync.
  - Result: `reduce_noise` (strength 1-100, restore, dryRun) cleans the whole source with ffmpeg afftdn into `Resources/mcp_denoise` and swaps it in; originals kept, re-runs never stack, restore works. Sync verified on mp4/mov/mkv/flv/ts. 3 review rounds. UNVERIFIED in CapCut; checks in CHECKS.md (mcp-check-noise).

- [~] **CC-107 · Music and sounds** · Size M · Evidence A · Needs CC-010
  - Tool: `search_audio(query, kind)`, `add_library_audio(draft, asset, atSec)`
  - Scope: Find and add CapCut songs and sounds already on the Mac, showing any licence information the catalogue holds.
  - Out of scope: Downloading tracks; deciding whether music is safe to post.
  - Done when: One downloaded song and one sound play in CapCut.
  - Result: `search_audio` (name/id/artist, song/sound, licence info, exact big ids) and `add_library_audio` (adds only items CapCut already downloaded; refuses others, non-audio tracks, ambiguous names; Pro warning). 1 review round, test gaps fixed. UNVERIFIED in CapCut; song/sound kind is inferred; checks in CHECKS.md (mcp-check-music).

- [!] **CC-108 · Separate vocals** · Size L · Evidence – · Needs CC-022
  - Tool: `separate_vocals(file or segmentId, keep)`
  - Scope: Choose a local model, ask before installing it, then create voice and music files.
  - Out of scope: CapCut's own vocal isolation; separating individual instruments.
  - Done when: Both files match the source length and play in sync.
  - Result: Blocked, nothing built. No model route fits the install rules: Demucs, Spleeter and Open-Unmix need Python (not allowed), and the only ONNX vocal models (UVR MDX-Net, about 30-70 MB) are hosted on a community GitHub account, not the model authors, with no licence stated. To unblock: accept that source (and allow GitHub release hosts in `src/modelinstall.js`), then build MDX-Net via onnxruntime-node.

## 7. Smart editing with local substitutes

These stand in for CapCut AI features that can't be started from a project file. Results will differ from CapCut's.

- [~] **CC-120 · Scene detection** · Size M · Evidence – · Needs CC-020
  - Tool: `detect_scenes(file or segmentId, sensitivity)`, `split_scenes`
  - Scope: Find hard cuts with ffmpeg, list them, and split the clip if asked.
  - Out of scope: Soft transitions; describing scenes.
  - Done when: All hard cuts in a test video are found within one frame.
  - Result: `detect_scenes` (file or segment; sensitivity, min scene length) and `split_scenes` (one undo step; maps source time to timeline through trim, position and speed; snaps to project frames). Hard cuts found within one frame on generated h264, mpeg4, vp8, mkv and variable-rate videos; fades are not counted. 1 review round, minors fixed. UNVERIFIED on real footage and in CapCut; checks in CHECKS.md (mcp-check-scenes).

- [~] **CC-121 · Remove silences and filler words** · Size L · Evidence – · Needs CC-020, CC-089
  - Tool: `find_pauses(draft, segmentId, minSec)`, `remove_ranges(draft, ranges)`
  - Scope: List silences and words like "um" first, then remove the approved ones, with a little padding.
  - Out of scope: Cutting without showing the list.
  - Done when: Approved ranges are gone, speech isn't clipped, and other tracks stay in sync.
  - Result: `find_pauses` lists silences (ffmpeg) and filler words (local whisper) and changes nothing; `remove_ranges` ripples out only approved ranges on every track (padding default 0.08 s, skipTracks, dry run, one undo step; frame snapping, trim/speed mapping, fades, groups, captions/stickers/effects handled; risky cases refused with nothing changed). Sync across tracks measured. 1 review round, minors fixed. UNVERIFIED on real recorded speech and in CapCut; whisper can miss fillers; checks in CHECKS.md (mcp-check-pauses).

- [~] **CC-122 · Edit by transcript** · Size L · Evidence – · Needs CC-121
  - Tool: `read_transcript(draft)`, `keep_transcript(draft, wordIds)`
  - Scope: Read speech as numbered words, then keep, remove or reorder passages.
  - Out of scope: Generating new speech.
  - Done when: The cut matches the chosen words, and captions still line up.
  - Result: `read_transcript` numbers the speech on one track as words (w1..wN, timeline times, paged, trim and speed followed); `keep_transcript` keeps the chosen words and cuts every removed run on all tracks through `removeRanges` (silence-only padding, dry run, one undo step; stale or unknown ids, out-of-order ids and empty lists refused). Reordering passages is refused (documented). Measured: sound left matches the kept words, captions and picture stay in line; real whisper on synthesized speech gave the expected text. 1 review round, minors fixed. UNVERIFIED on real recorded speech and in CapCut; checks in CHECKS.md (mcp-check-transcript).

- [~] **CC-123 · Reframe for another ratio** · Size L · Evidence – · Needs CC-030, CC-047
  - Tool: `reframe(draft, timeline, ratio)`
  - Scope: On a copy, change the ratio, fill the frame, and keep the main subject in view with position keyframes. Ask before adding a detection model.
  - Out of scope: CapCut's auto reframe; rearranging text.
  - Done when: The subject stays in frame on a test clip, and movement isn't jittery.
  - Result: `reframe` works on a copy: sets the ratio, scales each picture clip to fill the frame, and follows the main subject with smoothed, thinned position keyframes (local ffmpeg heuristic, no model download; `focus` fixed point or manual list as override). Measured on generated clips: subject in frame at every sampled frame, no sign flips, at most 30 keyframes; warnings for scene cuts, many held samples and competing objects. Compound, reversed and speed-curve clips refused. 1 review round, minors fixed. UNVERIFIED in CapCut: position unit, turn direction and flip order; heuristic is not a real detector; checks in CHECKS.md (mcp-check-reframe).

- [~] **CC-124 · Background removal** · Size L · Evidence – · Needs CC-022
  - Tool: `remove_background(draft, segmentId)`
  - Scope: Choose a local model, ask before installing it, then render a copy with a transparent background that CapCut can play.
  - Out of scope: CapCut's auto cutout; hand-painted fixes.
  - Done when: The layer below shows through in CapCut. Time and disk use are reported first.
  - Result: `remove_background` renders a copy of a clip with the background removed using Apple's built-in Vision foreground mask (small Swift helper compiled locally with the machine's own swiftc into a git-ignored folder; nothing downloaded, no model, no account). Video becomes ProRes 4444 with alpha (checked with ffprobe), stills become RGBA PNG; sound kept; edits kept; original untouched; restore; dry run reports frames, estimated time, size and free disk first and refuses when disk is short. Matte is frame by frame (soft edges, flicker possible; quality on real footage untested). 1 review round, minors fixed. UNVERIFIED: that CapCut plays the alpha and the layer below shows through; checks in CHECKS.md (mcp-check-background).

- [~] **CC-125 · Text-to-speech** · Size M · Evidence – · Needs CC-088
  - Tool: `speak(draft, text or captionTrack, voice, atSec)`
  - Scope: Create voiceover with the voices built into macOS and place it on a track, lined up with captions if given.
  - Out of scope: CapCut's voices; cloned voices.
  - Done when: Speech is audible, and any line longer than its caption is reported.
  - Result: `speak` makes voiceover with the voices already on the Mac (`say`, nothing installed), converts it to WAV in the project's own resources folder and places it on an audio track, either as one block of text at a chosen time or one clip per caption line at that caption's start. Lines longer than their caption (or that run into the next clip) are reported with the overrun in seconds; an optional `fitRate` (1 to 1.5) speeds them up but nothing is ever trimmed. Dry run lists voices and per-line estimates. Measured with the real voice: speech audible (peak about -3 dB), reported length matches the file within 1 ms, silent output refused. 1 review round, minors fixed. UNVERIFIED: that CapCut plays the WAV files from the project's folder; checks in CHECKS.md (mcp-check-speech).

- [~] **CC-126 · Object tracking** · Size L · Evidence – · Needs CC-047
  - Tool: `track_object(draft, segmentId, box, atSec)`, `follow_track(draft, targetSegmentId, trackData)`
  - Scope: Track a chosen area locally and make text, an image or a sticker follow it with keyframes. Ask before adding a dependency.
  - Out of scope: CapCut's own tracking; 3D camera tracking.
  - Done when: An overlay follows a moving test object closely, and lost tracking is reported.
  - Result: `capcut_track_object` follows a chosen box through a video clip using ffmpeg frames and plain Node template matching (no dependency, no model), and reports lost tracking (`lostAtSec`, nothing guessed after it). `capcut_follow_track` turns the path into position keyframes on a text, image or sticker clip (at most 100 keys per property, about 2 px tolerance), with `onLost` hold or stop. Ask-before-dependency question answered with the recommended option: none added. Accuracy on synthetic video: within a few pixels, including speed 2, crop, scale and flip. Review found a one-frame sampling lag (fixed with `round=up` and an alignment test). UNVERIFIED: that CapCut keeps the keyframes and the position unit lands exactly on the object, text and sticker keyframes; checks in CHECKS.md (mcp-check-tracking).

- [~] **CC-127 · Use a project as a template** · Size M · Evidence A · Needs CC-022, CC-080
  - Tool: `list_slots(draft)`, `fill_template(draft, newName, media, texts)`
  - Scope: Copy a project, then swap its clips and text while keeping timing and effects.
  - Out of scope: CapCut's online templates.
  - Done when: A filled copy plays with new media, and the original is unchanged.
  - Result: `capcut_list_slots` lists the media and text slots of a project in timeline order; `capcut_fill_template` copies the project and swaps chosen media and text by slot number or segment id, keeping timing, speed, effects, keyframes, fades and text style. A longer file is cut to the slot, a shorter file, wrong kind, missing or relative path is refused; all problems are listed together and nothing is created if any exist (rehearsed on an in-memory copy first). The original is never written (byte hashes before and after, including after saving the copy). Dry run, one undo step, refused while CapCut runs. Review found whitespace-only project names accepted and an inconsistent short-file check; both fixed. UNVERIFIED: that CapCut opens and plays the copy and picks up the new files; checks in CHECKS.md (mcp-check-template).

- [~] **CC-128 · Footage overview** · Size M · Evidence – · Needs CC-089
  - Tool: `inspect_media(files or folder)`
  - Scope: Contact sheet, length, size, rotation, sound level and optional transcript for each file, so clips can be chosen well.
  - Out of scope: Choosing clips automatically; identifying people.
  - Done when: Works on a mixed folder, and skips unreadable files with a reason.
  - Result: `capcut_inspect_media` takes up to 100 files or a folder (non-recursive by default, optional depth, hidden files skipped, paging by offset) and gives each readable file its kind, length, displayed size, rotation, frame rate (variable-rate flag), bytes, sound level (mean and peak dB, or no audio) and a contact sheet of up to 12 frames; optional transcript through the existing whisper-cli only when the model is already installed (nothing is downloaded). Unreadable files are listed as skipped with a reason. Read-only on the media; sheets go to a fresh temp folder or a safe output folder; results use file names only. Checked against ffmpeg's own measurements on a mixed synthetic folder. Review minors fixed (tests for disk guard, budget, transcript cap, `file:` prefix; names only in output). Nothing to check in CapCut since the tool never edits a project; UNVERIFIED: real footage, HEIC and a real whisper model.

- [~] **CC-129 · Upscale and flicker removal** · Size M · Evidence – · Needs CC-022
  - Tool: `enhance_media(draft, segmentId, upscale, deflicker)`
  - Scope: Make an improved copy with ffmpeg and swap it in. Say plainly that upscaling adds no real detail.
  - Out of scope: Matching CapCut's AI enhancement.
  - Done when: Size and framing are right, and flicker measures lower on a test clip.
  - Result: `capcut_enhance_media` makes an upscaled (1.25x to 4x, lanczos, longest side at most 3840 px, optional mild sharpen) and/or deflickered copy of a clip's media with ffmpeg into the project's `Resources/mcp_enhance` folder and swaps the clip onto it, keeping timing, speed, effects and keyframes; images are upscaled only. The tool text, result and README say plainly that upscaling adds no real detail. Flicker is measured before and after (rms of frame brightness against neighbours); on the test clip it fell from 22.3 to 0.5, and the tool warns when it did not drop. Framing: same-shape media shows at the same size (CapCut scale is relative to the fitted clip). Refuses reversed, compound, audio-only, HDR and transparent video (including alpha WebM), an already-enhanced clip (`restore` goes back), CapCut running (real runs), and disk shortage (the size estimate is a checked upper bound). 3 review rounds: estimate was too low on grainy footage, high-bitrate sources failed at 3x/4x, alpha WebM not refused; all fixed, round 3 approved. UNVERIFIED in CapCut: plays the H.264 .mov and .png copies and keeps paths, same on-screen size, phone videos with a rotation flag; checks in CHECKS.md (mcp-check-enhance).

---

## Not possible from project files

| CapCut feature | Why |
|---|---|
| AI avatars, talking photos, lip sync | Made on CapCut's servers |
| AI video, images, stickers, effects and transitions | Made on CapCut's servers |
| CapCut text-to-speech voices and cloned voices | Made on CapCut's servers (macOS voices: CC-125) |
| Video and caption translation | Processed by CapCut. Claude can translate caption text after CC-088 |
| Eye contact, relight, AI object or watermark removal | Processed inside CapCut or on its servers; no realistic local match |
| Retouch, makeup and body reshaping | Processed inside CapCut, and altering how real people look is not a goal here |
| Downloading new library assets, or using Pro assets without Pro | Needs CapCut's account and servers. CC-013 checks what happens on open |
| Brand kit, shared spaces, cloud sync, posting | Account features, not stored in the project file |
| Live voice, camera or screen recording | Happens live in the app. Recorded files can be added |
| Final export from CapCut | No supported way to start it from outside the app. CC-008 gives a rough preview only |

**Not relevant:** snapping, proxies, shortcuts, panel layout and other app preferences. They don't change the finished video.

## Coverage by CapCut panel

| Panel | Tickets |
|---|---|
| Media | 014, 022, 128 (adding media already works) |
| Audio | 100–108 |
| Text-to-speech | 125 (macOS voices) |
| Text | 080–087 |
| Captions | 088–090 |
| Stickers and shapes | 091, 092 |
| Effects | 062, 063 |
| Transitions | 060 |
| Filters | 064 |
| Adjustment | 065–070 |
| Templates | 086, 127 |
| AI avatar, AI media | Not possible |
| Video › Basic | 040–042, 046 (position, size, rotation and opacity already work) |
| Video › Cutout | 045, 124 |
| Video › Mask | 043, 044 |
| Video › Retouch | Not possible |
| Speed | 049–051 (constant speed already works) |
| Animation | 061, 085 |
| Tracking | 126 |
| Keyframes | 047, 048 |
| Enhance (upscale, flicker, noise) | 106, 129 |
| Reframe | 123 |
| Timeline toolbar | 020, 021, 023–029, 032, 120 |
| Timelines and project settings | 003, 030, 031, 033 |
| Transcript editing | 121, 122 |
| Export | 008 (preview only); final export not possible |

Tickets 001, 002, 004–007 and 010–013 support the others and have no panel of their own.
