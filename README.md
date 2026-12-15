# capcut-mcp

An MCP server that lets Claude **read and edit CapCut desktop draft projects** — add/move/trim/split clips, text, audio, images; set transforms; validate; save. It works by cloning real segment/material templates out of an existing draft (the only reliable way to produce valid CapCut JSON), and it saves atomically with a backup and a validation pass.

> **Free & open source (MIT).** Built by [James Aldrin Boncales](https://jmsldrn.com) for editors who want Claude to drive CapCut for them.
>
> **Not affiliated with CapCut or ByteDance.** CapCut's draft format is proprietary and undocumented; this tool reads/writes it defensively (clone-from-template, backups, validation), but a CapCut update can shift the schema. **Keep the backups it makes.**

## Requirements
- **Node 18+**
- **ffmpeg/ffprobe** on PATH (used to read media duration/resolution)
- **CapCut desktop** (Windows layout assumed; macOS path is auto-detected too)

## Configure (env, optional)
- `CAPCUT_DRAFTS_DIR` — your CapCut Drafts folder. Auto-detects the standard `%LOCALAPPDATA%\CapCut\...` (Windows) / `~/Movies/CapCut/...` (macOS) locations; **set this if your drafts live elsewhere** (e.g. a different drive).
- `CAPCUT_TEMPLATE_DRAFT` — name of a draft that contains video **and text** layers, used to harvest templates when the draft you're editing lacks one. **Default `0723` is the author's own draft and won't exist on your machine** — set this to one of *your* drafts that has a text layer, or the `capcut_add_text` tool won't work. (Everything else works without it.)

## Install
```bash
git clone https://github.com/JmsLdrn/capcut-mcp
cd capcut-mcp
npm install
```
Then register it in Claude Code — **use the absolute path to `src/server.js` on your machine**:
```bash
claude mcp add capcut --scope user -- node "/ABSOLUTE/PATH/TO/capcut-mcp/src/server.js"
```
…or add a project-scoped `.mcp.json` at your repo root (copy `mcp.json.example` and edit the paths):
```json
{
  "mcpServers": {
    "capcut": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/capcut-mcp/src/server.js"],
      "env": { "CAPCUT_DRAFTS_DIR": "", "CAPCUT_TEMPLATE_DRAFT": "" }
    }
  }
}
```
Leave the `env` values blank to auto-detect, or fill them in (see **Configure** above). Restart Claude Code; the tools then appear as `mcp__capcut__*`.

## Workflow (important)
1. **Close CapCut** on the draft you want to edit. CapCut autosaves on a timer; writing while it's open gets clobbered. `capcut_save` always refuses while CapCut is running. It also refuses if the draft's `.locked` file is present; `force: true` overrides only that.
2. Edits are a **session**: `capcut_add_*` / `capcut_move_*` etc. accumulate in memory. Nothing hits disk until **`capcut_save`**.
3. `capcut_save` writes the timeline (`draft_content.json` on Windows, `draft_info.json` on macOS), its synced copies and the meta file **atomically** after making a `.mcpbak` backup, and runs `capcut_validate`.
4. Reopen the draft in CapCut.

All times at the tool boundary are in **seconds** (converted to CapCut's microseconds internally).

## Tools
| Tool | Purpose |
|---|---|
| `capcut_list_drafts` | list drafts + duration + lock status |
| `capcut_list_used_assets` | the effects, text effects, blend modes, text styles, shapes, sounds (and stickers) a project uses, on every timeline unless `timeline` is given; `type`, `limit`. Read-only; see **Asset reuse** |
| `capcut_copy_asset` | copy one asset of a clip onto a clip of another project or timeline, fresh ids: `fromDraft`, `fromTimeline?`, `fromSegment`, `asset`, `toDraft`, `toTimeline?`, `toSegment`. Session edit on the target; see **Asset reuse** |
| `capcut_list_timelines` | the timelines of a draft: ID, name, which is main, length, whether its files exist |
| `capcut_read_timeline` | canvas, fps, tracks, every segment; includes unsaved session edits (`unsavedEdits: true`); `detail`: `summary` (default) or `full` |
| `capcut_read_segment` | everything about one clip: times, media, speed, volume, transform, keyframes, text and style, every extra |
| `capcut_clone_draft` | copy a draft (optionally emptied) for a fresh build |
| `capcut_add_video / _image / _audio` | place media at a time on a track |
| `capcut_add_text` | text overlay (needs a text template draft) |
| `capcut_add_track` | new video/audio/text/sticker track |
| `capcut_move_segment` | change start time / track |
| `capcut_trim_segment` | change start / duration / source in-point |
| `capcut_split_segment` | split at a time |
| `capcut_delete_segment` | remove |
| `capcut_edit_text` | reword one text clip and keep its style: `draft`, `timeline?`, `segmentId`, `text`. Session edit; see **Editing text** |
| `capcut_replace_text` | replace every occurrence of `find` with `replace` in the text clips of a timeline: `draft`, `timeline?`, `find`, `replace`, `segmentId?` (only that clip), `caseSensitive?` (default true), `dryRun?` (list matches, change nothing), `limit?` (refuse above this many matches, default 1000). Session edit; see **Editing text** |
| `capcut_set_props` | scale / position / rotation / opacity / volume / speed / visibility |
| `capcut_raw_patch` | advanced deep-merge escape hatch for undocumented ops |
| `capcut_validate` | overlaps, duplicate ids, missing media |
| `capcut_save` / `capcut_discard` | persist / drop the session |
| `capcut_undo` | undo the latest unsaved edit, one step per call |
| `capcut_list_backups` | the `.mcpbak` backups of a draft (optionally one timeline), newest first |
| `capcut_restore_backup` | put a backup back as the timeline, in every synced copy, after backing up the current state |
| `capcut_search_assets` | search the effects, transitions, filters, text effects, text templates, masks, songs (and more) in CapCut's local catalogue: `query`, `type`, `limit` (default 20, max 100). Read-only; see **Asset catalogue** |
| `capcut_find_missing_media` | list media files the project uses that no longer exist, across all timelines; optionally search folders you name: `draft`, `searchFolders?`, `maxDepth?`, `maxEntries?`, `maxSeconds?`, `limit?`. Read-only; see **Missing media** |
| `capcut_relink_media` | point missing media at files you approve: `draft`, `matches` (`[{ materialId, newPath }]`), `acceptUnverifiedLength?`. All or nothing; session edit on every timeline that changed; see **Missing media** |

**Timelines.** A project can hold several timelines (the tabs in CapCut). Every tool except `capcut_list_drafts`, `capcut_clone_draft`, `capcut_list_timelines`, `capcut_search_assets`, `capcut_find_missing_media`, `capcut_relink_media` (they cover every timeline) and `capcut_copy_asset` (which has `fromTimeline` and `toTimeline`, one for each project) takes an optional `timeline` (name or ID); leave it out for the main timeline, exactly as before. An ID always wins; a name shared by two timelines is refused with the matching IDs listed. Each timeline has its own session, so edits to two timelines of one project never mix, and saving one writes nothing of the other. Only the main timeline also updates the project-level copies (`draft_info.json`, `template-2.tmp`) and the meta length; any other timeline writes just its own folder under `Timelines/`, and its backup is named `draft_info.json.<timeline id>.<time>.mcpbak` next to the project file. A project with no `Timelines` folder (typical on Windows) has one implicit timeline and accepts any `timeline` value for it. If `Timelines/project.json` is missing or damaged, the default timeline still works but choosing one or listing them gives a clear error. Clips that a timeline lacks a template for are copied from the project's other timelines before `CAPCUT_TEMPLATE_DRAFT`. `capcut_clone_draft` copies every timeline; with `empty: true` it empties every timeline.

**Undo and backups.** `capcut_undo(draft, timeline?)` steps back over unsaved edits, one per call, for every tool that changes the session (`add_*`, `move`, `trim`, `split`, `delete`, `set_props`, `add_track`, `raw_patch`, `copy_asset`, `relink_media` (one step in each timeline it changed)). After the last step the session equals the file again (no `unsavedEdits`). With nothing to undo it says so and changes nothing. A failed edit is rolled back and leaves no step; an edit that changes nothing leaves none either. History is per project and timeline, kept in memory, and cleared by `save` and `discard`. It keeps the latest 50 steps and at most about 64 million characters of snapshots (a very large project keeps fewer); older steps are dropped and the answer says `olderStepsDropped`. Undo cannot undo a save: use a backup for that.
`capcut_list_backups(draft, timeline?)` lists the backups that saves and restores wrote next to the project file: `backup` (the file name), `time`, `timeline {id,name,main}`, `sizeBytes`, and `clips` and `durationSec` (read from files up to 5 MB; `readable: false` if the file is not a timeline). Other files in the folder are ignored. `capcut_restore_backup(draft, backup, timeline?, force?)` takes a `backup` name exactly as listed (never a path). It backs up the current timeline first (a new backup, so a restore can itself be restored), then writes the backup's exact bytes to every copy `save` writes (main timeline: the project file, `template-2.tmp` and the `Timelines/<id>` copies, plus the meta length; other timelines: their own files only), and drops any open session for that draft and timeline (unsaved edits are lost). It refuses while CapCut is running, on a stale `.locked` unless `force`, for a backup of another timeline or project, and for a file that is not valid timeline JSON; nothing changes in any of those cases.
**Backups are never deleted by this server**, so they pile up with every save and restore (one full copy of the timeline each). Delete old `*.mcpbak` files by hand when the folder gets large.

**Asset reuse.** `capcut_list_used_assets(draft, timeline?, type?, limit?)` lists what a project already uses; an asset used by several clips is listed once with a count (`uses`) and one place to copy it from (`from.timeline`, `from.segmentId`, `from.asset`). `capcut_copy_asset` copies that asset onto a clip of the same or another project, with fresh ids for the copied material and any material it names. Only the target is edited (a session edit, undoable; save it as usual); the source is only read and stays byte-identical. Supported: `text_effect` (onto a text clip; written the way CapCut writes it: two identical materials with one id, listed twice on the clip, and the effect also set in the text's styles), `blend_mode` (onto a video clip), `effect` (video or audio effect, onto a clip of the same track type), `text_style` (look of a text clip; the target keeps its words and its own text effect), `shape` (onto a shape clip) and `sound` (onto an audio clip; the clip is cut to the sound's length if longer). A clip that already has a text effect, blend mode, or the same kind of effect has it replaced and the old material deleted. A wrong match (a text effect on an audio clip) is refused with a clear message and changes nothing. **Stickers are listed but not copyable yet** (no real example to match). Shapes and sounds replace the target clip's own material because making new clips is a separate feature; effect-track clips and whole clips cannot be copied. `capcut_validate` accepts the text effect pair (two identical `text_effect` materials with one id, as CapCut writes) but still reports any other duplicate id. A copied sound also drops keyframes past its new end, shortens fades to fit and removes the old sound's beat marks. A text effect copy replaces only the text's `effectStyle` and fill, so bold, strokes, letter colour and border width of the target stay as they were. Effect and sound files are not copied: an effect that CapCut has not downloaded on this computer may need downloading.

**Editing text.** `capcut_edit_text` sets all the words of a text clip; `capcut_replace_text` swaps every occurrence of a phrase in all text clips of the timeline (or one clip). Only the words change: font, size, colour, effects, animations, position and the clip's length stay. Both are session edits (undo with `capcut_undo`, keep with `capcut_save`).
- **Style ranges.** A text's styles are ranges `[start, end)` counted in *code points* (an emoji is one, a family emoji with joiners is five; line breaks are one `\n`), and they cover the whole text. After an edit every range is moved so it still covers the new text: the part the old and new text share at the start and end is left alone; a range edge before the changed stretch stays, after it moves by the change in length, inside it moves proportionally. So the style at the start of what you changed keeps covering it, text added at a style edge takes the style before it (at the very start: the first style), and a style left with no text is dropped. Everything else in a style (font, colour, size) is untouched.
- **Emoji.** `find`, `replace` and `text` must be whole characters (a lone half of an emoji is refused). A `replace_text` match that would start or end inside one visible character (for example `👨` inside `👨‍👩‍👧`, or a letter without its accent mark) is skipped and counted in `skippedPartialCharacter`.
- **Shared text.** If another clip uses the same text material (a copied clip), the target gets its own copy first and the other clip keeps its words. Word timings of karaoke-style captions belong to the old words and are cleared (`wordTimingsCleared`); `recognize_text` and `translate_original_text` are updated only when they held the old text. Nothing else in the project changes.
- **Not handled.** Text-template clips and texts inside compound clips: `edit_text` refuses them and `replace_text` skips them. An edited text's `content` is re-written compactly (same values; number formatting such as `1.0` may become `1`).
- **Refusals (nothing changes).** Non-string or empty `text`/`find`, more than 20000 characters, a NUL character, an unknown or non-text clip, an unreadable text content (skipped, and counted, by `replace_text` over a whole timeline), a result with no text at all, more matches than `limit`. No match is not an error: `replacements: 0` and a message. `find` is literal, not a pattern, and `$` in `replace` is literal.

**Missing media.** `capcut_find_missing_media(draft, searchFolders?)` lists every video, audio and image material whose file no longer exists, in all timelines and inside compound clips (nested projects under `materials.drafts`), once per material id with the timelines that use it. Real projects keep the file in the material's `path` (absolute; recordings use a `##_draftpath_placeholder_..._##/` path relative to the project folder, which is listed with `relinkable: false` when missing; empty paths are not media). The project stores a length (`duration`) but no file size, so size is reported only for candidates, and images have no usable length. With `searchFolders` (absolute folders you name, nothing else) it looks for files with the same name (case-insensitive) and checks kind and length with `ffprobe` (within 0.1 s): a candidate is `exact` only when name, kind and length all fit; one exact candidate gives status `exact`, several give `ambiguous` (listed, never applied), and same-name files that do not fit are listed under `rejected` with the reason. The search is read-only and bounded: symlinks are never followed (files or folders inside a searched folder, and a symlinked search folder itself, which is skipped with a note in `search.skippedRoots`), depth 8, 50000 entries, 10 s and 100 probed files by default (`maxDepth`, `maxEntries`, `maxSeconds` can lower or raise them up to a cap; `maxSeconds` is one budget for walking and probing together); `search.truncated` says which bound cut it short. Checking the matches of a relink has its own 60 s budget in total. Without `ffprobe`, `lengthCheck` is `unavailable` and candidates are only `unverified`. `capcut_relink_media(draft, matches)` takes explicit `{ materialId, newPath }` pairs, re-checks every one (still missing, file exists, absolute path, kind fits, length fits; the name may differ) and, if any is refused, changes nothing and lists every reason. Otherwise it rewrites the path, and every other string field of that material equal to the old path (`media_path`, `matting.path`, ...), in every timeline and compound clip holding that material id. A `newPath` that is a symlink is judged, and stored, as given, but judged by its target file. It is a session edit on each timeline that changed (`timelinesChanged`): call `capcut_save` once for each (with `timeline`), or `capcut_undo` once for each to step back. **Which copies of the path are rewritten.** On saving the main timeline, also the project's media list in `draft_meta_info.json` (`draft_materials[].value[].file_Path`, exact match of the old path only; every other value is kept; the meta file is backed up first as `draft_meta_info.json.<same time stamp as the timeline backup>.mcpbak`, which `capcut_restore_backup` of that timeline backup puts back, and it refuses to save if the meta file changed on disk since loading; restoring such a backup puts back the whole meta file as it was at that save, so later changes made to it outside this tool are lost). Save the main timeline too, or the media list keeps the old path. **Left alone** (CapCut's own caches and sources; not confirmed to be read by CapCut): `Timelines/<id>/attachment/patch/mini_draft.json` and `patch.json`, `subdraft/<id>/draft_content.json`, `draft_agency_config.json`, and `.bak` files; these may still name the old path. No media file is moved, copied or written. Out of scope: recovering deleted files, moving files, choosing between several matches, rewriting project-relative paths.

**Asset catalogue.** `capcut_search_assets(query, type?, limit?)` finds assets by name or ID in the catalogue CapCut keeps on this computer (`User Data/Cache/ressdk_db/<id>/rp.db`, table `http_cache`, plus the recent changes in the `-wal` file next to each). It never writes to CapCut's folders and never goes online.
- **What it sees:** only what CapCut has cached, that is the lists you have opened in CapCut (and what it fetched on its own). It is not the whole online library; browse a category in CapCut and search again to add more. The answer's `catalogue` part says how recent the data is (`lastChange`), how many assets were indexed and from how many databases.
- **Types:** `text_effect`, `text_template`, `transition`, `filter`, `effect` (video effects), `mask`, `song`, and also `animation` (clip animations, with `kind` in/out/combo), `text_animation`, `sticker`, `font`, `tts_voice` (text-to-speech voices), `voice_effect`. Other kinds in the cache (beauty, digital humans, AI painting...) are not indexed. The mapping comes from the `effect_type` numbers seen in the cached answers.
- **Matching:** case-insensitive, any language. Order: exact ID, exact name, name starts with the text, a word starts with it, then anywhere in the name.
- **Result fields:** `id`, `resourceId`, `name`, `type`, `category`, `isPro` (from the asset's own `is_vip`; `null` when the data does not say), `downloaded` (only that the asset's folder exists in `Cache/effect`, not that the download is complete or current; `null` for songs, whose files cannot be matched), `dbSource` (`catalogue-N`, newest database first). Songs also have `artist`. Nothing else from the cached answers (accounts, devices, urls, tokens) is read out, stored or logged. Whether an asset is really usable is CC-012, not this tool.
- **How it reads safely:** each database and its `-wal` are copied into a private temp folder (retrying when CapCut writes during the copy), read there with the `sqlite3` command line tool, and the copy is deleted straight away. If the server is stopped mid-read (SIGTERM, SIGINT, SIGHUP, or the client closing stdin), the copy is deleted and `sqlite3` is stopped first. A hard kill (SIGKILL) or a crash cannot clean up; such a leftover `capcut-mcp-cat-*` folder in the temp folder is removed by the next search once it is over an hour old (it holds raw cached responses, so delete it by hand if you prefer). Nothing is created next to CapCut's files. It refuses to copy when less than 8 GB of disk would stay free, and skips a database over 2 GB. Only a small in-memory index is kept; it is rebuilt when the files change (at most once a minute). Needs `sqlite3` (on macOS at `/usr/bin/sqlite3`); `node:sqlite` is not used because Node 22.12 only has it behind a flag.
- **Settings (optional):** `CAPCUT_CATALOGUE_DIR` (the `ressdk_db` folder), `CAPCUT_ASSET_CACHE_DIR` (the `Cache/effect` folder), `CAPCUT_SQLITE3` (path of the tool). The Windows default (`%LOCALAPPDATA%\CapCut\User Data\Cache`) is a guess and untested.

**Reading.** `capcut_read_timeline` and `capcut_read_segment` change nothing and never open a session. If the project and timeline have a session with unsaved edits, the answer comes from that session and carries `unsavedEdits: true` and an `unsavedNote`; otherwise it is read from disk (so a change made outside is seen) and the flag is absent. All times are seconds; keyframe times are relative to the clip's start.
- `summary` (default): per clip `id, material, atSec, durSec, srcStartSec, renderIndex, trackRenderIndex`, plus fields that appear only when they matter: `text` (first 60 characters), `speed` (not 1), `volume` (not 1), `visible: false`, `keyframes` (point count), `extras` (one line each for effects, animations, audio fades, masks, unknown kinds and so on; plain speed, canvas, beats and empty animation extras are left out), `missingExtras` (listed ids with no material).
- `full` (and `capcut_read_segment`, which returns `{ draft, timeline?, unsavedEdits?, segment }`): adds `track {index,type,name}`, `endSec`, `srcDurSec`, `material {key,id,type,name,path,width,height,durSec}`, `speed`, `volume`, `visible`, `clip {posX,posY,scaleX,scaleY,rotation,opacity,flipH,flipV}` (null for audio), `keyframes [{property, points:[{atSec,value,curve}]}]` (at most 100 points per property, `pointsTotal` says how many there are), `text {text (cut at 500 characters), styles [{range,size,bold,italic,underline,color,font,stroke}], settings}` for text clips, and `extras`, each `{kind, id, key, type, ...}`: `speed`, `canvas`, `animation {animations:[{type,name,durSec}]}`, `audio_fade {fadeInSec,fadeOutSec}`, `effect {name,value,params}`, `mask`, and a few simple ones (`hsl`, `audio_effect`, `beats`, ...) with a short `settings` object of their plain values. A kind the code does not know is `{ kind: "unknown", key, id, type }` where `key` is its `materials` array; it is never left out.

Reading caps and known limits: at most 20 text styles, 10 animations per extra, 10 effect parameters, 8 plain values in an extra's `settings`, 100 keyframe points per property, text 60 characters (summary) or 500 (full), and names of effects, masks and animations 60 characters (summary) or 200 (full), cut with an ellipsis. Items in a list that are not objects are skipped; a clip whose `extra_material_refs` is not a list shows `extrasError`. A materials key is only treated as a known kind if it is one the code names, so keys like `constructor` or `__proto__` come back as `unknown`. Unverified against real data (none was available): a speed extra's `mode` and `curveSpeed` (from `curve_speed`; shown in the summary when set), `reverse` on a clip (shown when true), and masks under `materials.common_mask` (also read from `materials.masks`; CapCut's own key is probably `common_mask`). Known limits: a text material's `settings` is a plain dump of its simple fields, and a text colour that is a texture rather than a solid colour has no `color`.

## Companion skill
A Claude **skill** ships in [`skills/capcut-reels/`](skills/capcut-reels/SKILL.md). It teaches Claude the full production pipeline these tools were built for — record → captions (WhisperFlow) → motion graphics (HyperFrames) → probe/render (ffprobe/ffmpeg) → assemble & caption the CapCut draft via this MCP. Copy the `capcut-reels` folder into your Claude skills directory to install it.

## Guardrails
- Won't save while CapCut is open (autosave clobber protection).
- `.mcpbak` backup + atomic temp-then-rename write.
- Post-edit validation (overlaps, duplicate material ids, layer-order clashes, missing media).
- New drafts are **cloned from a known-good base**, never built from an empty object.

## Limitations (be honest with these)
- CapCut's draft format is **proprietary and undocumented**, and changes between CapCut versions. This server is defensive (clone-from-template, backup, validate) but a CapCut update can still shift the schema — keep the backups.
- **Effects, transitions, animations, and rich text styling are best-effort.** The well-understood ops (place/move/trim/split media + basic text + transforms) are solid; anything exotic should go through `capcut_raw_patch` against a template you've inspected.
- `capcut_add_text` needs a draft with a text layer to harvest from (`CAPCUT_TEMPLATE_DRAFT`).

## Architecture
- `src/core.js` — pure engine (`CapCutDraft` class + `cloneDraft`/`listDrafts`). Testable without MCP.
- `src/server.js` — thin MCP stdio server; declares the tools and calls the core.
- Clip extras (internal, no tool yet): a clip's `extra_material_refs` point at objects in `materials`. Features that add or change them should use the helpers in `src/core.js` (`clipExtras`, `attachExtra`, `replaceExtra`, `removeExtra`, `copyExtras`, `findReferences`, `deleteMaterialIfUnreferenced`, `unreferencedMaterials`, `danglingExtraRefs`; `CapCutDraft` has a method for each except `copyExtras`) so a shared extra is copied before it is changed and one is deleted only when nothing else refers to it.
- `test/` — automated tests, see below.

## Tests
```bash
npm test
```
Needs `ffmpeg`/`ffprobe` on PATH (and the `sqlite3` tool for the catalogue tests, which skip without it), and nothing else: no CapCut, and it doesn't matter whether CapCut is open. The tests start the real server on small made-up Mac and Windows style projects in a temporary folder. Your own projects are never touched.

- `test/tools.test.js` — what each tool does to a project
- `test/timelines.test.js` — projects with several timelines: choosing, editing and saving one, sessions, damaged indexes
- `test/extras.test.js` — the clip extras helper: attach, read, replace a shared extra, remove, and a save round trip
- `test/assets.test.js` — listing used assets; copying text effects, blend modes, effects, text styles, shapes, sounds across timelines and projects; fresh ids, untouched source, undo, refusals
- `test/undo.test.js` — undo after each kind of edit, bounds, listing and restoring backups on main and other timelines, refusals
- `test/read.test.js` — `read_timeline` / `read_segment`: detail levels, text, keyframes, effects, fades, unknown extras, unsaved edits, other timelines
- `test/catalogue.test.js` — `search_assets` on made-up catalogue databases with a -wal file: names, types, ranking, limit, recent rows, asset fields only, files untouched, errors. Set `CAPCUT_CATALOGUE_SMOKE=1` to also run a read-only check on the real catalogue that prints counts only
- `test/safety.test.js` — synced copies, running-app and stale-file guards, locks, project names
- `test/helpers/` — the made-up projects and media, the harness (`w.save()` checks every file in the project after a save), and the stand-in for the "is CapCut running?" check, which is loaded only by the tests

## License & credits
MIT © 2026 [James Aldrin Boncales](https://jmsldrn.com). Contributions and issues welcome. If this saves you time, a link back to [jmsldrn.com](https://jmsldrn.com) is appreciated — not required.

*Always keep a copy of important drafts before batch-editing. This software is provided "as is", without warranty.*
