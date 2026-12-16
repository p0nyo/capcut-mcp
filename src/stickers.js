// Stickers (CC-091).
// What is known. No real project on this computer holds a sticker (123 timeline files read: no materials.stickers entry at all), so the
// material below is UNVERIFIED in CapCut. The CLIP follows the real clips of `sticker` tracks (54 shape clips): no extras, no source
// range, render index 14000 and up, track_render_index = the track's index, position and scale in `clip`. The minimal material
// (type, resource_id, sticker_id, source_platform) follows the documented structure; `name` and `path` are the catalogue's name and the
// downloaded folder. The catalogue marks a sticker as still (sticker_type 1) or animated (2); the project material is written the same way
// for both, because no sample shows a difference.
import { buildSegment } from './effects.js';

export const STICKER_RENDER_BASE = 14000;

// `template`: a materials.stickers entry this project already has, kept as written (only the id is new)
export function buildStickerMaterial(asset, id) {
  if (asset.template) return { ...JSON.parse(JSON.stringify(asset.template)), id };
  return { id, type: 'sticker', resource_id: asset.resourceId, sticker_id: asset.resourceId, source_platform: 1, name: asset.name, path: asset.path };
}
export function buildStickerSegment({ id, materialId, start, duration, renderIndex, trackIndex, trackAttribute, posX, posY, scale }) {
  return { ...buildSegment({ id, materialId, start, duration, renderIndex, trackIndex }), track_attribute: trackAttribute,
    clip: { alpha: 1, flip: { horizontal: false, vertical: false }, rotation: 0, scale: { x: scale, y: scale }, transform: { x: posX, y: posY } },
    uniform_scale: { on: true, value: 1 } };
}

const fold = x => (typeof x === 'string' ? x.normalize('NFKC').toLowerCase() : null);
// the stickers of these timeline contents that `query` (id, resource id, sticker id or exact name) names: one per asset
export function stickersNamed(contents, query) {
  const q = fold(String(query).trim()), found = new Map();
  for (const c of contents) for (const m of Array.isArray(c?.materials?.stickers) ? c.materials.stickers : []) {
    if (!m || typeof m !== 'object' || ![m.id, m.resource_id, m.sticker_id, m.name].some(x => fold(x) === q)) continue;
    const key = m.resource_id || m.sticker_id || m.id;
    if (!found.has(key)) found.set(key, m);
  }
  return [...found.values()];
}
