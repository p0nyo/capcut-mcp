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

- [ ] **CC-011 · Reuse assets.** With CapCut closed, `clone_draft` a project that has a text effect and a blend mode and name the clone `mcp-check-assets`.
  1. `list_used_assets` on the source, then `copy_asset` the text effect onto a text clip and the blend mode onto a video clip in `mcp-check-assets`, then `save`.
  2. Open `mcp-check-assets` in CapCut. The text clip shows the effect (Text > Effects tab) and the video clip shows the blend mode (Video > Basic > Blend). If the effect looks wrong on a styled text clip, note it: bold, strokes and letter colour are kept from the target.
  3. The source project looks unchanged.

- [ ] **CC-013 · Does CapCut fetch missing assets? (blocks CC-060)** Make a clone `mcp-check-fetch` with CapCut closed. Using `search_assets`, pick one free effect, one free transition and one free filter that show `downloaded: false`, and attach them by id to clips (use `raw_patch`, or CC-062/064 once built). Open the clone. Write down for each: does CapCut download it, show a placeholder, or drop it? Tell me the result and I will record it in TICKETS.md.

- [ ] **CC-014 · Relink media.** With CapCut closed, `clone_draft` a project and name it `mcp-check-media`. Move or rename one media file it uses.
  1. `find_missing_media` with `searchFolders` pointing at the new location, then `relink_media` with the match, then `save` the main timeline and every other timeline listed in `timelinesChanged`.
  2. Open `mcp-check-media` in CapCut. The relinked clips show video, audio or image with no "media missing" badge, and the media pool lists the new path. The pool may still list the old path from CapCut's own caches (deliberately not rewritten); tell me if so.

- [ ] **CC-080 · Edit text.** With CapCut closed, `clone_draft` a project with captions and name it `mcp-check-text`.
  1. `edit_text` on a plain caption, `save`, open in CapCut. Wording changed; font, colour, position and clip length the same.
  2. Edit a caption to include an emoji and a line break. It renders correctly with the same style.
  3. If you have a caption where one word has its own colour, edit it: the coloured part still covers the right word.
  4. `replace_text` over the whole timeline with `dryRun` first, then for real. Undo before saving brings the old text back.
  Note: the saved text content is rewritten compactly (same values, numbers like 1.0 may become 1); tell me if CapCut shows anything different.

- [ ] **CC-081 · Text styling.** With CapCut closed, `clone_draft` a project with captions, name it `mcp-check-style`.
  1. `style_text` with bold, italic and a colour; an outline of about 0.08; letterSpacing -0.05 and lineSpacing 0.27; a Mac font and a CapCut-downloaded font such as Montserrat. `save`, open in CapCut: text panel shows the settings and they render as set.
  2. `style_text` with `background: null` on a caption that has a background: it shows no background and the panel agrees. Recolour a background on a caption that has one.
  3. After `edit_text`, the look stays.
  4. Samples I need from you to build the rest: make one caption with underline, one with opacity under 100%, one aligned left and one right, one with a narrower line width, one with a shadow, one with a glow, and one where you switch a background on (save as `sample-text`), so I can see how CapCut stores them.

- [ ] **CC-083 · Saved caption styles.** With CapCut closed, `save_text_style` from a real caption that has a font, an outline and a text effect, then `add_text` with `stylePreset` into a clone named `mcp-check-presets`, `save`, open it. The new text looks the same as the original including the effect, and the font loads. Then apply a plain saved style to a clip that had an effect: the effect is gone.

- [ ] **CC-088 · SRT captions.** With CapCut closed, clone a project as `mcp-check-srt`. `import_captions` a short SRT containing an emoji, a two-line caption, a caption near 1 minute and two overlapping captions (try once with a `stylePreset`). `save`, open in CapCut: captions at the right times on a `Captions` track (overlapping one on `Captions 2`), look like normal text, emoji and line breaks render, text is editable. Then edit one caption in CapCut, and `export_captions` the track: the `.srt` plays in a video player.

- [ ] **CC-100 · Fades.** With CapCut closed, clone a project as `mcp-check-fades`. `set_fade` on an audio clip (in 1s, out 1.5s) and on a video clip with sound; on a clip sped up about 1.5x; then remove one with both sides 0. Open in CapCut: fade handles show those times and playback ramps, no missing-material warning. Most important: on the sped-up clip, does the handle length match the value we set (timeline time) or is it scaled?

- [ ] **CC-047 · Keyframes.** With CapCut closed, clone a project as `mcp-check-keyframes`. (1) `set_keyframes` scale 1 to 1.2 over a video clip: smooth slow zoom, diamonds show in the panel. (2) `volume` 1 then 0.2 midway on an audio clip: level drops, keyframe shows. (3) Split mid-zoom: zoom continues seamlessly across the cut. (4) Same zoom on a 2x clip, then split: does it still play right (tests the speed time base)? (5) Try `rotation` and `opacity` keyframes (unverified): do they work or get ignored? (6) A single-point keyframe group: does CapCut accept it?

- [ ] **CC-061 · Clip animations.** With CapCut closed, clone a project as `mcp-check-animations`. `set_animation` one `in` on a video clip, one `out` on another, one `combo` on a third, an in plus out on a fourth, and one on an image clip (pick animations you have already downloaded). Open in CapCut: each shows the right name and kind in the animation panel and plays; out plays at the clip's end; combo shows as combo. Also: in plus out longer than the clip is refused by the tool. Optional: trim an animated clip afterwards and see what CapCut does with the over-long animation.

- [ ] **CC-089 · Auto captions.** With CapCut closed, clone a project with a voice clip as `mcp-check-autocaption` (trimmed, in-point not 0, sped up 2x). Run `auto_caption` with `dryRun` first, then for real, `save`, open in CapCut. Captions on a `Captions` track should sit on the spoken words within about 0.3 s, nothing for the cut-off part. Style options look like imported SRT captions; undo removes all. Note: base.en is English only and was already downloaded to `~/.capcut-mcp/models` during development (148 MB).

- [ ] **CC-020 · Ripple editing.** With CapCut closed, clone a project with video, audio and captions as `mcp-check-ripple`. `ripple_delete` a middle clip with `scope: all`: everything after it slides left together and stays in sync. `insert_gap` with `splitCrossing: true` across a clip: splits cleanly, gap after the cut. `close_gaps` on a track with gaps. Open in CapCut: opens without errors, nothing overlaps, captions still line up. Also: on a project with captions, does CapCut's own caption list (subtitle panel) still match after the shift?

- [ ] **CC-022 · Replace media.** With CapCut closed, clone a project as `mcp-check-replace`. `replace_media` on a video clip that has a fade, a speed change and a position or scale change: it should open, keep timing and look, and play the new file with sound. Split a clip and replace only the right half: the left half still shows the old footage. Also replace a photo and an audio clip; the audio fade should still apply. A too-short file should be refused.

- [ ] **CC-021 · Copy clips.** With CapCut closed, clone a project as `mcp-check-copy`. `copy_segments` a few clips (a video with a fade and keyframes, a text clip, an audio clip) within the project and into a second clone. Open both in CapCut: copies play, look and sound like the originals, layers are in a sensible order, nothing overlaps, no missing-media warning. Change a copy's fade or delete a keyframe: the original must stay unchanged.

- [ ] **CC-023 · Track controls.** With CapCut closed, clone a multi-track project as `mcp-check-tracks`. `set_track` rename a text track; `move_track` one overlay track above another; `delete_track` (confirm) a text track; `set_track muted` on the main track. Open in CapCut: names show in the track headers, layers stack in the new order, the deleted track is gone and nothing else changed, the main track shows as muted (and unmuting works). Not in real data and unproven: unmuting a track whose attribute is 5 writes 4, muting one whose attribute is 2 writes 3 (check these if you can make such a sample).

- [ ] **CC-024 · Groups.** With CapCut closed, clone a project as `mcp-check-groups`. `group_segments` two text clips on different tracks; open in CapCut and click one: both should select. Also group a video clip with a text clip, and three clips (then `ungroup_segments` one: the other two stay grouped). Ungroup all: they select separately. Note: after ungrouping the last group the file has an empty group list instead of none; check CapCut opens it fine.

- [ ] **CC-030 · Project settings.** With CapCut closed, clone a project as `mcp-check-canvas`. `set_canvas` 16:9 (then separately 1:1, 4:3, and a custom 1000x600), and fps 24/25/50/60 on copies. Open in CapCut: the canvas ratio/size and frame rate show correctly, clip times are unchanged, no repair prompt. Note which ratio strings and fps values CapCut accepts (only 9:16, original, 30 and 60 are proven). Set a non-main timeline: only that tab changes.

- [ ] **CC-033 · Project cover.** With CapCut closed, clone a project as `mcp-check-cover`. `set_cover` once with `atSec` and once with `file`, then `save`. Open CapCut: does the project list show the new cover? Open and save the project in CapCut: does the cover survive or revert to frame 0? If it reverts, set a custom cover in CapCut itself and send the timeline's `retouch_cover`/`cover_extra_info` values plus the new `draft_cover.jpg` so a follow-up can write those fields.

- [ ] **CC-027 · Detach audio.** With CapCut closed, clone a project as `mcp-check-detach`. Run `detach_audio` on a video clip that has sound (try one with speed changed), save, open CapCut: is there a new audio clip, in sync, same sound, and is the video clip silent? Does playback work with no warning?

- [ ] **CC-040 · Crop, flip and fit.** With CapCut closed, clone a project as `mcp-check-crop`. Use `set_props` with `fit: fill` on a landscape clip and a portrait clip (canvas 9:16): do they fill with no stretching? Then `crop` (e.g. left 0.2), then `fit` again: is the cropped area filled? `flipH: true`: is the picture mirrored? If the cropped picture is the wrong size, say so; the scale reference is unproven.
- [ ] **CC-040b · Rotated phone clip.** If you have a phone clip CapCut shows rotated, try `fit: fill` on it and report whether it fills.

- [ ] **CC-041 · Blend modes.** With CapCut closed, clone a project as `mcp-check-blend`. Put a clip on an overlay track over another and `set_blend` with three different modes (e.g. Multiply, Screen, Overlay), one per copy or one after another with saves. In CapCut: does each mode look like the same-named mode set in the app? Does `amount` 0.5 look like half strength? Does removing it (mode normal) restore the plain look?

- [ ] **CC-042 · Canvas background.** With CapCut closed, clone a project as `mcp-check-background`. Scale a clip down (set_props scale 0.5) and `set_background` colour `#FF0000`, then blur (try levels 0.0625, 0.375, 0.75, 1), then image with a small PNG, saving between. In CapCut: does the area around the clip show each type? For the image case, if it does not work, set an image background in CapCut yourself on a copy and send the folder and the `canvases` entry (path form, `image_id`/`album_image`) so a follow-up can match it.

- [ ] **CC-043 · Basic masks.** With CapCut closed, clone a project as `mcp-check-mask`. On one clip per copy (or one after another with saves) `set_mask` each of the six shapes with defaults, then a rectangle with feather 0.5, invert true, round 0.5. In CapCut: does each look like its shape, centred? Then a circle at `x 0.5`: does it move half way to the edge (range -1..1) or to a corner (range 0..1)? Does `y` positive move up or down? If anything is off, set a mask in CapCut by hand on a copy and send the `common_mask` entry (this is the first real example) so the tool can match it.

- [ ] **CC-045 · Chroma key.** With CapCut closed, clone a project as `mcp-check-chroma`. Put a green-screen clip on an overlay track above another clip. Run `suggest_chroma_color` on it, then `set_chroma_key` with that colour (strength 50, shadow 0), save, open in CapCut: does the layer below show through the green? Try strength 80. If CapCut ignores or drops it, add a chroma key in CapCut by hand on a copy and send the `chromas` entry (first real example).

- [ ] **CC-049 · Speed curves.** With CapCut closed, clone a project as `mcp-check-speedcurve`. On a 10 s clip run `set_speed_curve` with preset `hero-time` (and dryRun first to note `lengthSec`), save, open in CapCut: does the clip show a speed curve, and is its length within one frame of `lengthSec`? Does playback speed up and slow down as the preset says? Then try `remove`. If CapCut ignores it, make a curve by hand in CapCut on a copy and send the `speeds` entry (first real example).

- [ ] **CC-050 · Keep pitch.** Clone a project as `mcp-check-speed` (CapCut closed). On a voice clip run `set_props` with `speed` 1.5 and `keepPitch` true, and on a second copy `keepPitch` false. Open in CapCut: does "Change audio pitch" show on for the false copy and off for the true copy, and does the voice sound normal only in the keepPitch true one?

- [ ] **CC-062 · Video effects.** Clone a project as `mcp-check-effects` (CapCut closed). Use `add_effect` with a downloaded effect on its own track over 2 s, and another attached to one clip; `update_effect` one setting. Open in CapCut: do both effects show, on the right clips/time, and does the changed setting match the slider? Does an effect track sit above the video you expect?

- [ ] **CC-064 · Filters.** Clone a project as `mcp-check-filters` (CapCut closed; the filter must already be downloaded in CapCut). `set_filter` at strength 50 on one clip and 100 on another, plus one on its own filter track over 2 s. Open in CapCut: do the filters show, do 50 and 100 look different, and does the track one cover only its range? If CapCut ignores or breaks it, add one filter by hand on a copy and send that project (first real sample).

- [ ] **CC-065 · Basic adjustments.** Clone a project as `mcp-check-adjust` (CapCut closed). On one clip run `adjust` with brightness 30, contrast -20, saturation 40, sharpen 50; on another, temperature 25, tint -25, fade 40. Open in CapCut: does each slider show exactly that number, and does the picture change? Then `reset` one clip. If a slider shows 0 or a different number, note which.

- [ ] **CC-067 · HSL.** Clone a project as `mcp-check-hsl` (CapCut closed). On one clip run `adjust` with `hsl` blue saturation 60 and green hue -40. Open in CapCut: do the HSL sliders for blue and green show exactly those numbers, are the other colours at 0, and does the picture change? If it differs, move one non-red slider by hand on a copy and send that project.

- [ ] **CC-082 · Highlight words.** Clone a project as `mcp-check-highlight` (CapCut closed). Add a text such as `🔥 build in public` and use `style_text_range` to colour the word `public` yellow and make it bigger. Open in CapCut: is exactly that word highlighted (not shifted by a letter), and does the rest keep its look? If not, highlight a word by hand on a copy and send that project.

- [ ] **CC-084 · Text effects and bubbles.** Clone a project as `mcp-check-textfx` (CapCut closed). Put a downloaded text effect on one text with `set_text_effect`, and on a second text set it and then remove it. Open in CapCut: does the first show the effect (also after splitting it), and does the second look plain? For bubbles, add one bubble to a text in CapCut itself and send that project: it is the first real sample to check the format against.

- [ ] **CC-085 · Text animations.** First download one text In, Out and Loop animation in CapCut. Clone a project as `mcp-check-textanim` (CapCut closed). Give one text an in and an out, another a loop, with `set_animation`. Open in CapCut: does each play, does the loop run until the clip ends, and do the panel settings match?

- [ ] **CC-090 · Word-by-word captions.** Clone a project with English speech as `mcp-check-wordcaptions` (CapCut closed). Run `auto_caption` with mode "highlight" on one clip and mode "word" on another. Play in CapCut: does the highlight follow the voice (also after a pause), is there any flicker between words, and is the right word highlighted?

- [ ] **CC-091 · Stickers.** In CapCut, add one still and one animated sticker to a test project and save it (the first real sample to compare the format with). Then clone another project as `mcp-check-stickers` (CapCut closed) and add the same two with `add_sticker`. Open in CapCut: do both show at the right time, place and size, and does the animated one move?

- [ ] **CC-092 · Shapes.** Clone a project as `mcp-check-shapes` (CapCut closed). Add with `add_shape`: a rectangle 540 x 960 (canvas 1080 x 1920) with fill #ff0000 and a #00ff00 border of width 10; an ellipse with no border; an arrow; and a rectangle with a shadow. Open in CapCut: do all show without complaint; is the first exactly half the canvas each way, with those colours; does the panel show Stroke on only where asked and Shadow on only for the last; does the arrow point right? Also set the fill of one rectangle to "none" and another to alpha 0.5 with `edit_shape`: is the first see-through and the second half see-through? And in the project on this computer that already has rectangles, look at its two thin red ones: do they have a shadow, or round corners? (Only they carry the bit the tool treats as the shadow switch.) If CapCut draws the fill, the shadow switch or size differently, change one by hand on a copy and send that project.

- [ ] **CC-101 · Volume and loudness.** Clone a project with a few spoken clips as `mcp-check-volume` (CapCut closed). `set_volume` one clip to -6 dB and another to +6 dB, mute a third. Then `level_loudness` three clips of clearly different loudness to -14. Open in CapCut: does the volume panel show -6.0 dB and +6.0 dB (the muted one muted), do the three levelled clips sound equally loud, and is "Normalize loudness" still off? Export just those three and measure the export if you want the -14 confirmed.

- [ ] **CC-102 · Music under speech.** Clone a project with a music track and a voice track with clear pauses as `mcp-check-ducking` (CapCut closed). Set the music clip to -6 dB, then run `duck_music` (defaults: -12 dB, 0.4 s fades), read the times in `speechSec` and save. Open in CapCut: does the music clip show volume keyframes; at the first time in `speechSec` has the music already dropped, without a click or jump, and is it back about half a second after that stretch ends; does it stay down through short pauses; is it at -18 dB under speech and -6 dB elsewhere? Then change nothing, save in CapCut, close it and run `duck_music` again: it should report `changed: 0` (a refusal means CapCut rewrote the keyframes). Before that second run, park the playhead inside a ducked stretch when saving in CapCut: the second run should warn that the recorded volume was used, and the dips must not get deeper. Try one music clip at speed 1.5, and one trimmed so it starts partway into its song, and check the dips still line up with the speech.
