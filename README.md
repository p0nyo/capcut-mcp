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
| `capcut_list_timelines` | the timelines of a draft: ID, name, which is main, length, whether its files exist |
| `capcut_read_timeline` | full read: canvas, fps, tracks, every segment |
| `capcut_clone_draft` | copy a draft (optionally emptied) for a fresh build |
| `capcut_add_video / _image / _audio` | place media at a time on a track |
| `capcut_add_text` | text overlay (needs a text template draft) |
| `capcut_add_track` | new video/audio/text/sticker track |
| `capcut_move_segment` | change start time / track |
| `capcut_trim_segment` | change start / duration / source in-point |
| `capcut_split_segment` | split at a time |
| `capcut_delete_segment` | remove |
| `capcut_set_props` | scale / position / rotation / opacity / volume / speed / visibility |
| `capcut_raw_patch` | advanced deep-merge escape hatch for undocumented ops |
| `capcut_validate` | overlaps, duplicate ids, missing media |
| `capcut_save` / `capcut_discard` | persist / drop the session |

**Timelines.** A project can hold several timelines (the tabs in CapCut). Every tool except `capcut_list_drafts`, `capcut_clone_draft` and `capcut_list_timelines` takes an optional `timeline` (name or ID); leave it out for the main timeline, exactly as before. An ID always wins; a name shared by two timelines is refused with the matching IDs listed. Each timeline has its own session, so edits to two timelines of one project never mix, and saving one writes nothing of the other. Only the main timeline also updates the project-level copies (`draft_info.json`, `template-2.tmp`) and the meta length; any other timeline writes just its own folder under `Timelines/`, and its backup is named `draft_info.json.<timeline id>.<time>.mcpbak` next to the project file. A project with no `Timelines` folder (typical on Windows) has one implicit timeline and accepts any `timeline` value for it. If `Timelines/project.json` is missing or damaged, the default timeline still works but choosing one or listing them gives a clear error. Clips that a timeline lacks a template for are copied from the project's other timelines before `CAPCUT_TEMPLATE_DRAFT`. `capcut_clone_draft` copies every timeline; with `empty: true` it empties every timeline.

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
Needs `ffmpeg`/`ffprobe` on PATH, and nothing else: no CapCut, and it doesn't matter whether CapCut is open. The tests start the real server on small made-up Mac and Windows style projects in a temporary folder. Your own projects are never touched.

- `test/tools.test.js` — what each tool does to a project
- `test/timelines.test.js` — projects with several timelines: choosing, editing and saving one, sessions, damaged indexes
- `test/extras.test.js` — the clip extras helper: attach, read, replace a shared extra, remove, and a save round trip
- `test/safety.test.js` — synced copies, running-app and stale-file guards, locks, project names
- `test/helpers/` — the made-up projects and media, the harness (`w.save()` checks every file in the project after a save), and the stand-in for the "is CapCut running?" check, which is loaded only by the tests

## License & credits
MIT © 2026 [James Aldrin Boncales](https://jmsldrn.com). Contributions and issues welcome. If this saves you time, a link back to [jmsldrn.com](https://jmsldrn.com) is appreciated — not required.

*Always keep a copy of important drafts before batch-editing. This software is provided "as is", without warranty.*
