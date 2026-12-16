// Shapes (CC-092): materials.shapes, the main material of a clip on a sticker track.
// Copied from real projects (15 shape materials: rectangle, ellipse, arrow): the key set, `name` / `shape_type`, centred points in
// `custom_points` (plus / minus half of `shape_size`), the ellipse's bezier handles, the default shadow and stroke values.
// UNVERIFIED in CapCut (inferred, nothing here has been seen rendered):
//  - `shape_size` is in canvas pixels at clip scale 1;
//  - `check_flag` bits: 32 = stroke shown (every arrow has it), 64 = shadow shown (a guess). Bit 1 is on every real shape and bit 16 on
//    every real rectangle; both are written as found and never changed. Bit 64 may well mean something else: the only two real shapes
//    with it (two thin red rectangles) are also the only ones with `roundness` [0,0,0,0] (all others hold []), so it may be round
//    corners. Turning the shadow on or off sets or clears it either way;
//  - turning a fill off or changing its opacity (`fill_render_style.alpha` and `color.solid.alpha`): every real shape holds 1 in both;
//  - the scales of `border_width`, `shadow_distance` and `shadow_angle`, and which way up y points inside a shape.

export const FLAG_STROKE = 32, FLAG_SHADOW = 64;
const KAPPA = 4 * (Math.SQRT2 - 1) / 3;   // the handle length of the real ellipses
const GRADIENT = ['#CCCCCC', '#CCCCCC', '#CCCCCC'];

// flags: of a plain shape as real projects hold it
export const SHAPES = {
  rectangle: { item: 'rect_item', type: 4, flags: 1 | 16, border: '#CCCCCC', gradient: true, end: 0 },
  ellipse: { item: 'ellipse_item', type: 4, flags: 1, border: '#CCCCCC', gradient: true, end: 0 },
  arrow: { item: 'arrow_item', type: 5, flags: 1 | FLAG_STROKE, border: '#949494', gradient: false, end: 1 },
};
export const SHAPE_NAMES = Object.keys(SHAPES);
export const shapeKind = m => SHAPE_NAMES.find(k => SHAPES[k].item === m?.name && SHAPES[k].type === m?.shape_type);

function geometry(kind, width, height) {
  const x = width / 2, y = height / 2, zeros = n => new Array(n).fill(0);
  if (kind === 'arrow') return { custom_points: [-x, 0 - y, x, y], custom_points_in: zeros(4), custom_points_out: zeros(4) };
  if (kind === 'rectangle') return { custom_points: [-x, y, x, y, x, -y, -x, -y], custom_points_in: zeros(8), custom_points_out: zeros(8) };
  const kx = x * KAPPA, ky = y * KAPPA;
  return { custom_points: [-x, 0, 0, y, x, 0, 0, -y], custom_points_in: [0, -ky, -kx, 0, 0, ky, kx, 0], custom_points_out: [0, ky, kx, 0, 0, -ky, -kx, 0] };
}

export function checkSize(kind, size) {
  const line = kind === 'arrow', { width = line ? 0 : undefined, height = line ? 0 : undefined } = size || {};
  for (const [name, v] of [['width', width], ['height', height]]) checkSide(kind, name, v);
  checkLine(kind, width, height);
  return { width, height };
}
// an arrow is a line, so one of its spans may be zero (flat or upright)
function checkSide(kind, name, v) {
  const min = kind === 'arrow' ? 0 : 1;
  if (!Number.isFinite(v) || v < min || v > 10000) throw new Error(`size.${name} must be from ${min} to 10000 (canvas pixels)`);
}
function checkLine(kind, width, height) {
  if (kind === 'arrow' && !(Math.max(width, height) >= 1)) throw new Error('an arrow needs a size.width or size.height of at least 1 (canvas pixels)');
}
// New size for an existing shape: points and handles are stretched, so an arrow keeps its direction
export function resizeShape(m, size) {
  const kind = shapeKind(m), [w, h] = Array.isArray(m.shape_size) ? m.shape_size : [];
  const points = ['custom_points', 'custom_points_in', 'custom_points_out'];
  if (!(w >= 0) || !(h >= 0) || points.some(k => !Array.isArray(m[k]))) throw new Error('this shape has no readable size or points; its size is not changed');
  // only what is given is range checked: a real line can be thinner than 1
  for (const name of ['width', 'height']) if (size[name] !== undefined) checkSide(kind, name, size[name]);
  const width = size.width ?? w, height = size.height ?? h;
  checkLine(kind, width, height);
  const fx = w > 0 ? width / w : 1, fy = h > 0 ? height / h : 1;
  for (const k of points) m[k] = m[k].map((v, i) => v * (i % 2 === 0 ? fx : fy));
  // a span of zero has no direction to keep: the start takes the lower value, as in a new arrow
  if (w === 0 && width > 0) { m.custom_points[0] = -width / 2; m.custom_points[2] = width / 2; }
  if (h === 0 && height > 0) { m.custom_points[1] = -height / 2; m.custom_points[3] = height / 2; }
  m.shape_size = [width, height];
}

const colour = (v, what) => {
  if (typeof v !== 'string' || !/^#[0-9a-f]{6}$/i.test(v)) throw new Error(`${what} must be a colour like #rrggbb`);
  return v.toLowerCase();
};
const number = (v, what, min, max) => {
  if (!Number.isFinite(v) || v < min || v > max) throw new Error(`${what} must be from ${min} to ${max}`);
  return v;
};
function only(o, keys, what) {
  if (o === null || typeof o !== 'object' || Array.isArray(o)) throw new Error(`${what} must be "none" or an object with ${keys.join(', ')}`);
  const bad = Object.keys(o).filter(k => !keys.includes(k));
  if (bad.length || !Object.keys(o).length) throw new Error(`${what} takes ${keys.join(', ')}${bad.length ? `, not ${bad.join(', ')}` : ''}`);
  return o;
}

// Put fill / border / shadow on a shape material. Each is left alone when undefined. Returns warnings.
export function styleShape(m, { fill, border, shadow }) {
  const warnings = [], kind = shapeKind(m);
  if (fill !== undefined) {
    if (kind === 'arrow') throw new Error('an arrow is only a line: it has no fill (use border for its colour and width)');
    const f = fill === 'none' ? { alpha: 0 } : typeof fill === 'string' ? { color: fill } : only(fill, ['color', 'alpha'], 'fill');
    const style = m.fill_render_style, paint = style?.color;
    if (!paint?.solid) throw new Error('this shape has no readable fill; nothing changed');
    if (f.color !== undefined) paint.solid.color = colour(f.color, 'fill.color');
    if (fill !== 'none' && paint.render_type !== 'solid') {
      if (f.color === undefined) throw new Error(`this shape has a ${paint.render_type} fill; give fill.color too, to replace it with a solid colour`);
      warnings.push(`the ${paint.render_type} fill was replaced by a solid colour`);
      paint.render_type = 'solid';
    }
    // opacity of the whole fill is written on the solid colour; a new colour or "none" decides it outright
    if (f.alpha !== undefined) paint.solid.alpha = number(f.alpha, 'fill.alpha', 0, 1);
    else if (f.color !== undefined && paint.solid.alpha === 0) paint.solid.alpha = 1;
    if (fill === 'none') style.alpha = 0;
    else if (f.alpha !== undefined || style.alpha === 0) style.alpha = 1;   // so the opacity asked for is the one that shows
    if (fill === 'none' || f.alpha !== undefined) warnings.push('UNVERIFIED: no real shape has its fill turned off or faded, so CapCut has not been seen reading these opacity values');
  }
  if (border !== undefined) {
    if (border === 'none') {
      if (kind === 'arrow') throw new Error('an arrow is only a line: without a border nothing is left (delete the clip instead)');
      m.check_flag &= ~FLAG_STROKE;
    } else {
      const b = only(border, ['color', 'width', 'alpha'], 'border');
      if (b.color !== undefined) m.border_color = colour(b.color, 'border.color');
      if (b.width !== undefined) m.border_width = number(b.width, 'border.width', 0.1, 200);
      if (b.alpha !== undefined) m.border_alpha = number(b.alpha, 'border.alpha', 0, 1);
      m.check_flag |= FLAG_STROKE;
    }
    warnings.push('UNVERIFIED: the border switch (check_flag bit 32) and the width scale of the border have not been seen in CapCut');
  }
  if (shadow !== undefined) {
    if (shadow === 'none') {
      m.check_flag &= ~FLAG_SHADOW;
      warnings.push('UNVERIFIED: shadow "none" clears check_flag bit 64, which may mean round corners rather than the shadow');
    } else {
      const s = only(shadow, ['color', 'alpha', 'distance', 'angle'], 'shadow');
      if (s.color !== undefined) m.shadow_color = colour(s.color, 'shadow.color');
      if (s.alpha !== undefined) m.shadow_alpha = number(s.alpha, 'shadow.alpha', 0, 1);
      if (s.distance !== undefined) m.shadow_distance = number(s.distance, 'shadow.distance', 0, 100);
      if (s.angle !== undefined) m.shadow_angle = number(s.angle, 'shadow.angle', -180, 180);
      m.check_flag |= FLAG_SHADOW;
      warnings.push('UNVERIFIED: the shadow switch (check_flag bit 64) is a guess (it may mean round corners), and the distance and angle scales have not been seen in CapCut');
    }
  }
  return warnings;
}

export function buildShapeMaterial(kind, size, id) {
  const def = SHAPES[kind], grad = def.gradient ? GRADIENT : [];
  return {
    id, type: 'shape', shape_type: def.type, roundness: [], ...geometry(kind, size.width, size.height), shape_size: [size.width, size.height],
    global_alpha: 1, color: '', border_line_style: 0, border_width: 4, border_color: def.border, shadow_color: '#000000', shadow_alpha: 0.5,
    shadow_distance: 10, shadow_angle: 45, check_flag: def.flags, name: def.item, combo_info: { text_templates: [] }, shape_scale: [],
    border_alpha: 1, shadow_ambiguity: 0, endpoint_left_style: 0, endpoint_right_style: def.end, line_style: 0,
    fill_render_style: {
      color: {
        solid: { color: '#ffffff', alpha: 1 },
        gradient: { color: [...grad], alpha: grad.map(() => 1), percent: def.gradient ? [0, 0.5, 1] : [], angle: 0, mode: 'all', style: 'linear' },
        texture: { path: '', flip: [], scale: 1, alpha: 1, angle: 0, blend: 'no', range: 0, fill: 'tile', resource_id: '', effect_id: '', play_speed: 1 },
        render_type: 'solid',
      },
      alpha: 1,
    },
    constant_material_id: '',
  };
}

// What a read shows of a shape; fields that are missing are left out
export function describeShape(m) {
  const paint = m.fill_render_style?.color, [width, height] = Array.isArray(m.shape_size) ? m.shape_size : [];
  const round = v => Number.isFinite(v) ? +v.toFixed(2) : undefined, on = bit => Number.isInteger(m.check_flag) ? !!(m.check_flag & bit) : undefined;
  const kind = shapeKind(m);
  return {
    shape: kind || m.name || 'unknown', width: round(width), height: round(height),
    // the opacity that shows: the fill's own times the colour's
    ...(kind !== 'arrow' && paint && { fill: paint.render_type === 'solid' ? { color: paint.solid?.color, alpha: round((paint.solid?.alpha ?? 1) * (m.fill_render_style.alpha ?? 1)) } : { type: paint.render_type } }),
    border: on(FLAG_STROKE) === false ? 'none' : { color: m.border_color, width: m.border_width, alpha: m.border_alpha },
    shadow: on(FLAG_SHADOW) === false ? 'none' : { color: m.shadow_color, alpha: m.shadow_alpha, distance: m.shadow_distance, angle: m.shadow_angle },
    shadowNote: 'UNVERIFIED: on or off is read from check_flag bit 64, which may mean round corners instead',
  };
}
