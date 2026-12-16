// capcut_style_text: the look of a whole text clip (font, size, bold, italic, colour, spacing, outline, background).
//
// Where each setting lives. A text material keeps its look twice: in top-level fields of the material, and in every entry of
// `styles[]` inside its `content` JSON (one entry per range of the text). CapCut keeps the two in step, so this code does too.
// All of this was read from text materials CapCut wrote (structure and value kinds only):
//   font      font_path + font_resource_id (top level) and styles[].font = { path, id }. A font on this computer has id ""
//             and font_resource_id ""; a font CapCut downloaded lives in its asset cache (.../effect/<resourceId>/<hash>/<file>)
//             and carries its numeric resource id in both places. `fonts[]` (a list of downloaded-font records) is empty in
//             most texts, also those with a downloaded font, so it is emptied and font_source_platform set to 0.
//   size      font_size = styles[].size (`text_size` is 30 in every text and is left alone)
//   bold      styles[].bold = true and bold_width 0.008; plain text has no `bold` key and bold_width 0
//   italic    styles[].italic = true and italic_degree 10; plain text has no `italic` key and italic_degree 0
//   colour    text_color ("#rrggbb") and styles[].fill.content.solid.color = [r, g, b] (0..1)
//   spacing   letter_spacing and line_spacing, top level only (nothing in the styles)
//   outline   border_color + border_width (top level) and styles[].strokes[0] = { width, mode: 0, content: { solid: { color } } };
//             the width is the same number in both
//   background background_color ("#rrggbb", "" when off) and background_alpha
// Settings with no real example in the projects available (underline switched on, text opacity other than 1, alignment other
// than 1, line width, shadow switched on, glow) are refused by name instead of being guessed.
const NOT_DONE = {
  underline: 'underline was never switched on in any text available as an example, so where CapCut writes it is unknown',
  opacity: 'text opacity was always 1 in the texts available as examples, so where CapCut writes it is unknown (the whole clip\'s opacity can be set with capcut_set_props)',
  alignment: 'alignment had the same value in every text available as an example, so the other values are unknown',
  lineWidth: 'the line width (maximum width) never changed in the texts available as examples, so its format is unknown',
  shadow: 'shadow was never switched on in any text available as an example, so its format is unknown',
  glow: 'no text available as an example had a glow, so its format is unknown',
};
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// numeric caps are in the units CapCut stores (not the numbers on its panel); they only keep out values that make no sense
export const LIMITS = { size: [1, 500], letterSpacing: [-1, 1], lineSpacing: [-1, 1], outlineWidth: [0, 0.5], alpha: [0, 1] };
// CapCut stores bold_width as a float32 (0.00800000037997961)
const BOLD_WIDTH = Math.fround(0.008);
export const STYLE_KEYS = ['font', 'size', 'bold', 'italic', 'color', 'letterSpacing', 'lineSpacing', 'outline', 'background'];
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const num = (v, what, [lo, hi]) => { if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${what} must be a number`); if (v < lo || v > hi) throw new Error(`${what} must be between ${lo} and ${hi} (got ${v})`); return v; };
const bool = (v, what) => { if (typeof v !== 'boolean') throw new Error(`${what} must be true or false`); return v; };
const hexColor = (v, what) => { if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) throw new Error(`${what} must be a hex colour like #ff8800`); return v.toLowerCase(); };
function group(v, what, keys) {
  if (!isObj(v)) throw new Error(`${what} must be an object (or null to switch it off)`);
  for (const k of Object.keys(v)) if (!keys.includes(k) || BAD_KEYS.has(k)) throw new Error(`unknown key in ${what}: ${JSON.stringify(k)} (use ${keys.join(', ')})`);
  return v;
}

// Check a `style` argument and return it cleaned (colours lower-case). Refuses unknown keys, bad values and an empty style.
export function normalizeStyle(style) {
  if (!isObj(style)) throw new Error('style must be an object, for example { "size": 40, "bold": true, "color": "#ffffff" }');
  const out = {}, keys = Object.keys(style);
  if (!keys.length) throw new Error(`style is empty; give at least one of: ${STYLE_KEYS.join(', ')}`);
  for (const k of keys) {
    if (BAD_KEYS.has(k)) throw new Error(`unknown style key: ${JSON.stringify(k)}`);
    if (Object.hasOwn(NOT_DONE, k)) throw new Error(`style.${k} is not supported yet: ${NOT_DONE[k]}`);
    if (!STYLE_KEYS.includes(k)) throw new Error(`unknown style key: ${JSON.stringify(k)} (use ${STYLE_KEYS.join(', ')})`);
    const v = style[k];
    switch (k) {
      case 'font':
        if (typeof v !== 'string' || !v.trim() || v.length > 300 || /[\x00-\x1f]/.test(v)) throw new Error('style.font must be a font name (for example "Montserrat Bold") or the absolute path of a .ttf/.otf/.ttc file');
        out.font = v.trim(); break;
      case 'size': out.size = num(v, 'style.size', LIMITS.size); break;
      case 'bold': case 'italic': out[k] = bool(v, `style.${k}`); break;
      case 'color': out.color = hexColor(v, 'style.color'); break;
      case 'letterSpacing': case 'lineSpacing': out[k] = num(v, `style.${k}`, LIMITS[k]); break;
      case 'outline':
        if (v === null) { out.outline = null; break; }
        group(v, 'style.outline', ['color', 'width']);
        if (v.color === undefined && v.width === undefined) throw new Error('style.outline needs a color and/or a width (or null to switch it off)');
        out.outline = {}; if (v.color !== undefined) out.outline.color = hexColor(v.color, 'style.outline.color'); if (v.width !== undefined) out.outline.width = num(v.width, 'style.outline.width', LIMITS.outlineWidth);
        break;
      case 'background':
        if (v === null) { out.background = null; break; }
        group(v, 'style.background', ['color', 'alpha']);
        if (v.color === undefined && v.alpha === undefined) throw new Error('style.background needs a color and/or an alpha (or null to switch it off)');
        out.background = {}; if (v.color !== undefined) out.background.color = hexColor(v.color, 'style.background.color'); if (v.alpha !== undefined) out.background.alpha = num(v.alpha, 'style.background.alpha', LIMITS.alpha);
        break;
    }
  }
  return out;
}

// settings of a whole text (kept in the material only), so part of a text cannot have its own
const WHOLE_TEXT_ONLY = ['letterSpacing', 'lineSpacing', 'background'];
export const RANGE_STYLE_KEYS = STYLE_KEYS.filter(k => !WHOLE_TEXT_ONLY.includes(k));
export function normalizeRangeStyle(style) {
  const out = normalizeStyle(style);
  for (const k of WHOLE_TEXT_ONLY) if (out[k] !== undefined) throw new Error(`style.${k} belongs to the whole text, not to a part of it; set it with capcut_style_text (part of a text takes ${RANGE_STYLE_KEYS.join(', ')})`);
  return out;
}

// The look that covers most of the text, as its first style (ranges that differ only in `range` are one look; the first of
// equals wins): what "the look of this text" means when parts are highlighted.
export function dominantStyle(styles) {
  const key = ({ range, ...look }) => JSON.stringify(look), total = new Map();
  for (const s of styles) total.set(key(s), (total.get(key(s)) || 0) + ((Array.isArray(s.range) ? s.range[1] - s.range[0] : 0) || 0));
  return styles.reduce((a, b) => (total.get(key(b)) > total.get(key(a)) ? b : a), styles[0]);
}

// code-point positions of a text where a visible character (grapheme cluster) starts or ends
export function graphemeEdges(text) {
  const edges = new Set([0]); let at = 0;
  for (const g of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)) { at += Array.from(g.segment).length; edges.add(at); }
  return edges;
}

const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
const hasOwnSolid = st => isObj(st.fill) && isObj(st.fill.content) && st.fill.content.render_type !== 'texture' && !st.fill.content.texture;

// Apply `st` (from normalizeStyle) to material `m` and its parsed content `c`, both changed in place, every range of the text.
// `font` is { path, id } from fonts.js. Returns nothing; throws before changing anything it cannot do.
export function applyStyle(m, c, st, font, segId = '?') {
  if (!Array.isArray(c.styles) || !c.styles.length) c.styles = [{ range: [0, Array.from(c.text).length] }];
  const styles = c.styles;
  if (st.color !== undefined && styles.some(s => s.effectStyle || !hasOwnSolid(s) && s.fill !== undefined)) throw new Error(`segment ${segId} has a text effect, so its colour belongs to the effect; remove the effect before setting a colour`);
  if (st.font !== undefined && font) {
    m.font_path = font.path; m.font_resource_id = font.id || ''; m.font_id = m.font_id ?? ''; m.fonts = []; m.font_source_platform = 0;
    for (const s of styles) s.font = { path: font.path, id: font.id || '' };
  }
  if (st.size !== undefined) { m.font_size = st.size; for (const s of styles) s.size = st.size; }
  if (st.bold !== undefined) { m.bold_width = st.bold ? BOLD_WIDTH : 0; for (const s of styles) { if (st.bold) s.bold = true; else delete s.bold; } }
  if (st.italic !== undefined) { m.italic_degree = st.italic ? 10 : 0; for (const s of styles) { if (st.italic) s.italic = true; else delete s.italic; } }
  if (st.color !== undefined) {
    m.text_color = st.color;
    for (const s of styles) {
      if (!isObj(s.fill)) s.fill = {};
      if (!isObj(s.fill.content)) s.fill.content = {};
      if (!isObj(s.fill.content.solid)) s.fill.content.solid = {};
      s.fill.content.solid.color = rgb(st.color);
      if (s.fill.content.render_type === undefined) s.fill.content.render_type = 'solid';
    }
  }
  if (st.letterSpacing !== undefined) m.letter_spacing = st.letterSpacing;
  if (st.lineSpacing !== undefined) m.line_spacing = st.lineSpacing;
  if (st.outline !== undefined) {
    const o = st.outline;
    if (o === null) {   // off: a stroke of width 0 where there is one (CapCut's own result at width 0); a text with no stroke has nothing to switch off
      if (styles.some(s => Array.isArray(s.strokes) && s.strokes.length)) m.border_width = 0;
      for (const s of styles) for (const k of Array.isArray(s.strokes) ? s.strokes : []) if (isObj(k)) k.width = 0;
    } else {
      if (o.color !== undefined) m.border_color = o.color;
      if (o.width !== undefined) m.border_width = o.width;
      for (const s of styles) {
        if (!Array.isArray(s.strokes)) s.strokes = [];
        if (!s.strokes.length || !isObj(s.strokes[0])) s.strokes[0] = { width: 0, mode: 0, content: { solid: { color: rgb(typeof m.border_color === 'string' && /^#[0-9a-f]{6}$/i.test(m.border_color) ? m.border_color : '#000000') }, render_type: 'solid' } };
        const k = s.strokes[0];
        if (o.width !== undefined) k.width = o.width;
        else if (!(k.width > 0)) k.width = typeof m.border_width === 'number' && m.border_width > 0 ? m.border_width : 0.08;
        if (o.width === undefined && !(m.border_width > 0)) m.border_width = k.width;
        if (o.color !== undefined) { if (!isObj(k.content)) k.content = { render_type: 'solid' }; if (!isObj(k.content.solid)) k.content.solid = {}; k.content.solid.color = rgb(o.color); }
      }
    }
  }
  if (st.background !== undefined) {
    const b = st.background;
    if (b === null) { m.background_color = ''; m.background_style = 0; }   // every real text with no background colour has background_style 0
    else {
      if (m.background_style !== 1 && m.background_style !== 2) throw new Error(`segment ${segId} has no background yet: turning a background on needs a sample of how CapCut writes it (its shape and size fields), so it is not supported; background can only be changed on a text that already has one, or switched off with null`);
      if (b.color !== undefined) m.background_color = b.color;
      if (b.alpha !== undefined) m.background_alpha = b.alpha;
    }
  }
}
