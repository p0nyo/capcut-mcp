# Sample kit

Small before/after projects for the tickets marked Evidence C. Each pair differs by one change, so the compare script can show exactly what CapCut writes for it.

## Rules for every sample

- Use CapCut desktop with any short, boring clip (a few seconds, no faces, no personal content, nothing you would mind keeping in a test). Do not export media.
- Make the BEFORE project first and leave it. Then in the CapCut project list right-click it, choose Duplicate, rename the copy to the `-after` name, open it and make only the one change listed. Do not tidy, trim or move anything else.
- Name projects exactly `sample-<ticket>-before` and `sample-<ticket>-after`, for example `sample-025-before`.
- Close each project and then quit CapCut completely before you tell Claude it is ready. CapCut only writes the timeline file when it closes the project.
- You send back nothing but the names. Claude reads them in place and runs `node scripts/compare-projects.js sample-025-before sample-025-after`. Do not move or edit the project folders.
- Do not use settings you are unsure about: if a menu item is missing in your version, skip that sample and say which one.

A shared base clip is fine: make BEFORE for one sample, then reuse it for several by duplicating it (name each copy with its own ticket number).

## Timeline panel

### S-025 Markers (CC-025)
All copies start from the same BEFORE: one clip, nothing else.
1. New project, add one clip. Name it `sample-025-before`. Close it.
2. Timeline marker: duplicate the BEFORE as `sample-025-timeline-after`, open it, put the playhead at about 1 s, press `M` (or the flag button in the timeline toolbar). Leave the default name and colour. Close it.
3. Clip marker: duplicate the BEFORE as `sample-025-clip-after`, open it, select the clip, put the playhead at about 1 s, add a marker on the clip if CapCut offers that. If not, skip this copy and say so. Close it.
4. Marker with details: duplicate `sample-025-timeline-after` as `sample-025-note-after`, open it, edit that one marker (name, a note, another colour) and nothing else. Its BEFORE is `sample-025-timeline-after`. Close it.
5. Quit CapCut.

Learns: where timeline and clip markers are stored, the time unit, and the name, note and colour fields.

### S-032 Multi-camera clip (CC-032)
1. Only if your CapCut has Multi-camera: import two short clips. Put both on the timeline, select both, choose Multi-camera clip (or Create multi-cam), and name the project `sample-032-before`. Close it.
2. Duplicate as `sample-032-after`, open it, and switch the angle once at about 1 s (click the other angle in the multi-cam monitor while playing or at the playhead).
3. Close the project and quit CapCut.

Learns: how angles and switch points are stored. If your CapCut has no Multi-camera, say so and skip.

### S-048 Keyframe easing (CC-048)
1. Add one clip with two position keyframes (about 0 s and 2 s, the second at a different position). Name it `sample-048-before`. Close it.
2. Make four copies of the BEFORE, each with only the easing of the first keyframe changed: `sample-048-in-after` (Ease in), `sample-048-out-after` (Ease out), `sample-048-both-after` (Ease in and out), `sample-048-custom-after` (custom curve: drag the handles once). Use the keyframe right-click menu or the keyframe curve control. If your CapCut names the options differently, pick the nearest and say which.
3. Close each project and quit CapCut.

Learns: how each easing is stored on a keyframe, and the curve control points.

## Video panel

### S-046 Stabilize (CC-046)
1. Add one clip (handheld footage is best, anything works). Name it `sample-046-before`. Close it.
2. Duplicate as `sample-046-after`, select the clip, Video panel, Basic, tick Stabilize and leave it at the default level.
3. Wait until CapCut finishes analysing (the progress goes away), then close the project and quit CapCut.

Learns: whether stabilize is a stored setting, and whether CapCut analyses on open or writes results into the project. If there is a level choice, make `sample-046-after2` with a different level.

### S-051 Smooth slow motion and motion blur (CC-051)
1. Add one clip. Select it, Speed, Normal, set 0.5x, with Smooth slow-mo and Motion blur both off. Name it `sample-051-slow-before`. Close it. This is the BEFORE for both samples below.
2. Smoothing: duplicate it as `sample-051-smooth-after`, open it, switch Smooth slow-mo (or Optical flow) on, wait for processing to end, change nothing else. Close it.
3. Motion blur: duplicate it again as `sample-051-blur-after`, open it, switch Motion blur on, nothing else. Close it.
4. Quit CapCut.

Learns: where the smoothing flag and the motion blur setting are stored, and whether CapCut processes them when the project opens.

### S-044 Newer masks (CC-044)
1. Add one clip. Name it `sample-044-before`. Close it.
2. For each mask type CapCut offers (text, pen, brush, filmstrip), duplicate the BEFORE as `sample-044-text-after`, `sample-044-pen-after`, `sample-044-brush-after`, `sample-044-filmstrip-after`, open it, Video panel, Mask, pick that one type, accept its default look. Skip any type you do not have.
3. Close each project and quit CapCut.

Learns: whether each type has a stored resource name and shape data we can create, or must copy.

### S-068 Curves and colour wheels (CC-068)
1. Add one clip. Name it `sample-068-before`. Close it.
2. `sample-068-curves-after`: duplicate the BEFORE, open it, Video panel, Adjust, Curves. Drag the white (brightness) curve up in the middle once.
3. `sample-068-red-after`: duplicate the BEFORE again, open it, same panel, drag only the red curve once.
4. `sample-068-wheels-after`: duplicate the BEFORE again, open it, Adjust, Colour wheels, move one wheel (for example Shadows) a little.
5. Close each project and quit CapCut.

Learns: how curve points and wheel values are stored, the ranges, and the channel names.

### S-069 LUT files (CC-069)
1. Add one clip. Name it `sample-069-before`. Close it.
2. Duplicate as `sample-069-after`, Filters (or Adjust), Import LUT, pick any `.cube` file you already have (a free one is fine, nothing of yours), apply it, and set strength to 50.
3. Close the project and quit CapCut. Tell Claude the LUT file name only if it is not personal.

Learns: how a LUT is stored, whether it points at the file or copies it, and how strength is saved. A second copy `sample-069-after2` with strength 100 shows the scale.

## Text panel

### S-086 Text template (CC-086)
1. Add one clip. Name it `sample-086-before`. Close it.
2. Duplicate as `sample-086-after`, Text, Templates, download one free two-line template and add it to the timeline. Type any two short words into its fields.
3. Close the project and quit CapCut. Leave the template downloaded.

Learns: how a template clip and its text slots are stored, and where its assets live.

### S-087 Curved text (CC-087)
1. Add one text clip with the words `Curve`. Name it `sample-087-before`. Close it.
2. Duplicate as `sample-087-after`, select the text, Text panel, Basic, find Curve (or Bend) and drag it up to a clear upward bend.
3. Duplicate the BEFORE again as `sample-087-down-after` and drag Curve to a clear downward bend.
4. Close each project and quit CapCut.

Learns: the stored name, range and sign of the bend, up versus down.

## Audio panel

### S-104 Pitch (CC-104)
1. Add one audio or video clip with sound. Name it `sample-104-before`. Close it.
2. Duplicate as `sample-104-after`, select the clip, Audio panel, Basic, Pitch (or Voice changer, Pitch), move it up to a clear value.
3. Duplicate the BEFORE once more as `sample-104-down-after` and move Pitch down to a clear value.
4. Close each project and quit CapCut.

Learns: whether pitch is a stored number or a voice effect, its unit and range, and whether clip length stays the same.

## Already covered elsewhere

CC-013 (does CapCut fetch missing assets) is an experiment with its own steps in `CHECKS.md`.

## Compare

After CapCut is closed:

```bash
node scripts/compare-projects.js sample-025-before sample-025-after
```

See the README section "Sample kit and compare script".
