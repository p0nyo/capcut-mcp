# To check in CapCut

Changes that are built and tested but need Treyson to look or listen. Tick what's right; add a note for anything that isn't.

- [ ] **CC-002** · A `sticker` track is built from the video track template and only its type was changed. When CC-091 adds stickers, confirm CapCut opens a project with such a track without complaint.

- [ ] **CC-003 · Multiple timelines.** Use a copy of a multi-timeline project (make one with `clone_draft`; quit CapCut fully before saving).
  1. `list_timelines`: the names and IDs match the tabs in CapCut, and the main one is flagged.
  2. Add a text clip at 1 s (2 s long) to the second timeline by name, save, open CapCut. The second tab shows it at that time, and the main and other tabs look exactly as before. CapCut does not complain, drop the edit or reset the tab.
  3. Move a clip in the main timeline and save. The main tab shows the change, the project length in the project list matches the main timeline, and the other tabs are unchanged.
  4. Edit two timelines in one session and save each separately. Both tabs keep their own edits.
  5. If two timelines share a name, the tool asks for an ID and the ID works.
  6. Optional: `clone_draft` with `empty:true` gives a project whose tabs are all empty.

- [ ] **CC-006 · Undo and backups.** On a clone of a real project, with CapCut closed:
  1. Move a clip with `move_segment` and `save`, then `list_backups` and `restore_backup` with the listed name. Open the clone in CapCut: clips and positions are as before the edit, and the project length shown matches.
  2. Restore the newest backup (made by the restore). The edit is back.
  3. If the clone has several timelines, repeat on a non-main one. The main timeline did not change.
