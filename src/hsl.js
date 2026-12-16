// HSL per colour band (CC-067): the pure parts.
// What real projects (65 entries, read-only survey) and the installed app show:
//  - one `materials.hsl` entry per colour of a clip: { constant_material_id, hsl_color_type, hue, saturation, lightness, interacting, version "1", path, type "hsl",
//    lumi_hub_path, custom_color, resource_id "", source_platform 0 }, path = the app's combined adjust bundle (the one the adjust effects name), listed in the
//    clip's extra_material_refs after the adjust effects and before mix_mode / canvases, with segment.enable_hsl true (true also occurs with no entry).
//  - the app's own draft schema (libvideoeditor) types hue / saturation / lightness as int32, default 0.
//  - its engine turns hsl_color_type 1..8 into HSLRed, HSLOrange, HSLYellow, HSLGreen, HSLCyan, HSLBlue, HSLPurple, HSLMagenta and 9 into a user-picked colour,
//    and each value into the slider position value * 0.005 + 0.5; the bundle's script turns that back into (x * 2 - 1) * 100. So stored = -100..100, 0 = unchanged.
//  - the eight band swatches (custom_color, #AARRGGBB) are the app's colour list; only red (#FFE64444) is in real projects.
//  - every real entry is red with 0, 0, 0, so no moved slider has been seen: UNVERIFIED in CapCut.
import crypto from 'node:crypto';

export const HSL_BANDS = [
  ['red', '#FFE64444'], ['orange', '#FFE69444'], ['yellow', '#FFF2F224'], ['green', '#FF45E644'],
  ['cyan', '#FF45E6E6'], ['blue', '#FF4595E6'], ['purple', '#FF9545E6'], ['magenta', '#FFE644E6'],
].map(([name, color], i) => ({ name, color, type: i + 1 }));
export const HSL_FIELDS = ['hue', 'saturation', 'lightness'];
export const HSL_LIMIT = 100;
const CUSTOM = 9;
const names = () => HSL_BANDS.map(b => b.name).join(', ');
const band = n => HSL_BANDS.find(b => b.name === String(n).trim().toLowerCase());
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
export const bandByType = t => HSL_BANDS.find(b => b.type === t);
export const isHslMaterial = m => isObj(m) && m.type === 'hsl';
export const validHsl = v => Number.isInteger(v) && Math.abs(v) <= HSL_LIMIT;

// settings.hsl -> [{ band, values }]
export function parseHsl(hsl) {
  if (hsl === undefined || hsl === null) return [];
  if (!isObj(hsl) || !Object.keys(hsl).length) throw new Error(`hsl must be an object like { "red": { "saturation": 20 } }; colours: ${names()}`);
  const out = [];
  for (const [k, v] of Object.entries(hsl)) {
    const b = band(k);
    if (!b) throw new Error(`unknown hsl colour "${k}"; the colours are: ${names()}`);
    if (out.some(o => o.band === b)) throw new Error(`hsl colour "${b.name}" is given twice`);
    if (!isObj(v) || !Object.keys(v).length) throw new Error(`hsl.${b.name} must be an object with ${HSL_FIELDS.join(', ')}`);
    const values = {};
    for (const [f, x] of Object.entries(v)) {
      const field = f.trim().toLowerCase();
      if (!HSL_FIELDS.includes(field)) throw new Error(`unknown hsl setting "${f}"; the settings are: ${HSL_FIELDS.join(', ')}`);
      if (field in values) throw new Error(`hsl.${b.name}.${field} is given twice`);
      if (!validHsl(x)) throw new Error(`hsl.${b.name}.${field} must be a whole number from -${HSL_LIMIT} to ${HSL_LIMIT}`);
      values[field] = x;
    }
    out.push({ band: b, values });
  }
  return out;
}
// splits capcut_adjust's `settings` / `reset` into the slider part (for adjust.js) and the HSL part.
// hslReset: null, or { all: true } (every entry, user-picked colours too), or { bands: [band] }
export function splitHsl(settings, reset) {
  let sliders = settings, hsl;
  if (isObj(settings)) {
    const keys = Object.keys(settings).filter(k => k.trim().toLowerCase() === 'hsl');
    if (keys.length > 1) throw new Error('"hsl" is given twice');
    if (keys.length) { const { [keys[0]]: h, ...rest } = settings; sliders = rest; hsl = h; }
  }
  let sliderReset = reset, hslReset = null;
  if (reset === true) hslReset = { all: true };
  else if (reset !== undefined && reset !== null && reset !== false) {
    const list = Array.isArray(reset) ? reset : [reset], rest = [], bands = [];
    let all = false;
    for (const n of list) {
      const m = typeof n === 'string' && /^\s*hsl(?:\s*[._ -]\s*(.*?))?\s*$/i.exec(n);
      if (!m) { rest.push(n); continue; }
      if (m[1] === undefined) { all = true; continue; }
      const b = band(m[1]);
      if (!b) throw new Error(`unknown hsl colour "${m[1]}" in reset; use "hsl" or "hsl.<colour>": ${names()}`);
      if (!bands.includes(b)) bands.push(b);
    }
    if (all || bands.length) { hslReset = all ? { all } : { bands }; sliderReset = rest.length ? rest : null; }
  }
  return { sliders, sets: parseHsl(hsl), sliderReset, hslReset };
}
// clipExtras(..., 'hsl') results -> { red: { hue, saturation, lightness }, "custom #AARRGGBB": ... }
export function hslName(m) {
  return bandByType(m.hsl_color_type)?.name || (m.hsl_color_type === CUSTOM ? `custom ${String(m.custom_color || '').slice(0, 9)}`.trim() : `type ${m.hsl_color_type}`);
}
export const hslValues = m => Object.fromEntries(HSL_FIELDS.map(f => [f, Number.isFinite(m[f]) ? m[f] : null]));
export function showHsl(list) {
  const out = {};
  for (const { material: m } of list) { const base = hslName(m); let k = base; for (let i = 2; k in out; i++) k = `${base} ${i}`; out[k] = hslValues(m); }
  return out;
}

// the bundle a new entry names: an hsl entry of this project (kept as written), else `source` (findSource of adjust.js)
export function findHslSource(content, source) {
  const t = (content.materials?.hsl || []).find(m => isHslMaterial(m) && m.path);
  if (t) return { template: t };
  if (!source?.path) return null;
  return { path: source.path, lumiHubPath: source.lumiHubPath || source.path.replace(/[\\/]+$/, '') + (source.path.includes('\\') ? '\\' : '/') + 'lumi_hub_path' };
}
export function buildHsl(b, values, source) {
  const base = source.template ? JSON.parse(JSON.stringify(source.template))
    : { constant_material_id: '', hsl_color_type: 0, hue: 0, saturation: 0, lightness: 0, interacting: true, version: '1', path: source.path, type: 'hsl', lumi_hub_path: source.lumiHubPath, custom_color: '', resource_id: '', source_platform: 0 };
  delete base.id;
  return { ...base, constant_material_id: crypto.randomUUID().toUpperCase(), hsl_color_type: b.type, hue: 0, saturation: 0, lightness: 0, ...values, custom_color: b.color };
}
// where a new entry goes in extra_material_refs: after the clip's other hsl entries, else after the speed, effects and adjust entries
export function hslIndex(refs, kindOf, isAdjustRef) {
  for (let i = refs.length - 1; i >= 0; i--) if (kindOf(refs[i]) === 'hsl') return i + 1;
  let at = 0;
  while (at < refs.length && (['drafts', 'speeds', 'placeholder_infos', 'video_effects', 'filters'].includes(kindOf(refs[at])) || isAdjustRef(refs[at]))) at++;
  return at;
}
