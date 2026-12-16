// The six basic masks of CapCut (CC-043). Nothing here comes from a real project (none of the 13 read-only projects holds a mask:
// every `materials.common_mask` is empty). The ids and names are read off CapCut's own catalogue cache (effect_type 97, the entries
// whose extra says {"complex_video_mask": <shape>}, the newer set that has heart and star; the older {"effect_mask_type": ...} set
// has no heart or star) and the shape words are the ones CapCut's own command line tool documents for a mask's resource_type
// (rectangle | circle | heart | pentagram | line | mirror). Evidence B: the field layout follows the app's schema for `common_mask`.
import { localAsset } from './catalogue.js';

// tool shape -> { resourceType (the word CapCut stores), resourceId, name (the catalogue's title), label (the panel's wording) }
export const MASK_SHAPES = {
  line:      { resourceType: 'line',      resourceId: '1068046514', name: 'Split',     label: 'Line' },
  mirror:    { resourceType: 'mirror',    resourceId: '1068046513', name: 'Filmstrip', label: 'Parallel lines' },
  circle:    { resourceType: 'circle',    resourceId: '1068046517', name: 'Circle',    label: 'Circle' },
  rectangle: { resourceType: 'rectangle', resourceId: '1068046516', name: 'Rectangle', label: 'Rectangle' },
  heart:     { resourceType: 'heart',     resourceId: '1068046512', name: 'Heart',     label: 'Heart' },
  star:      { resourceType: 'pentagram', resourceId: '4711699390', name: 'Stars',     label: 'Star' },
};
export const MASK_SHAPE_NAMES = ['none', ...Object.keys(MASK_SHAPES)];

// shape name (any case) -> the table entry plus the folder CapCut has downloaded for it on this computer ('' when it has none)
export function findMaskShape(shape) {
  const key = typeof shape === 'string' ? shape.trim().toLowerCase() : '';
  const hit = Object.hasOwn(MASK_SHAPES, key) ? MASK_SHAPES[key] : null;
  if (!hit) throw new Error(`unknown mask shape ${JSON.stringify(shape)}; use one of: ${MASK_SHAPE_NAMES.join(', ')}`);
  let path = ''; try { const a = localAsset(hit.resourceId); if (a.downloaded && a.path) path = a.path; } catch { /* no local copy */ }
  return { shape: key, ...hit, path };
}
// what the tool accepts, each as [min, max]
export const MASK_RANGES = { x: [-1, 1], y: [-1, 1], width: [0, 1], height: [0, 1], rotation: [-360, 360], feather: [0, 1], round: [0, 1] };
