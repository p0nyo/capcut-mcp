// Chroma key (CC-045): the numbers, the colour parser and the frame colour finder.
// Evidence B: no real project holds a chroma (13 projects: every `materials.chromas` is empty), so nothing here is copied from a
// saved project. The layout comes from the installed app, read-only: its library's schema for the `chromas` material
// (color string, intensity_value, shadow_value, edge_smooth_value, spill_value, should_transfer_color, version, name, path,
// resource_id, effect_id), its downgrade script (a chroma with version "v2" is the Chroma2 material) and its Chroma / Chroma2 effect
// folders, whose script gives INTENSITY and SHADOW as sliders 0 to 1. The app's own command line tool (`draft algo
// chroma_color_matting`, liblyra_cli_client) shows the colour form: "--color expects #RRGGBBAA" (e.g. #00FF00FF), and intensity,
// shadow, edge-smooth and spill as 0..1 (or 0-100%); its default is the bundled Chroma2. So: colour is stored "#RRGGBBFF"
// (alpha FF; input may be #RRGGBB, #rgb or #RRGGBBAA, an alpha other than FF is REFUSED), version "v2", values 0..1. The tool takes
// strength and shadow as the panel's 0 to 100 and stores value / 100. Still unproven: the exact string case, and whether an
// empty path / resource_id / effect_id (or the Chroma2 folder path set here) is what CapCut writes.
import { execFileSync } from 'child_process';
import fs from 'fs';
import { SAFE_INPUT } from './ffsafe.js';

export const CHROMA_RANGES = { strength: [0, 100], shadow: [0, 100] };
export const CHROMA_DEFAULTS = { strength: 50, shadow: 0 };   // a new key starts at strength 50 (0 would remove nothing); shadow 0
export const CHROMA_NAME = 'Chroma key';

// "#rrggbb", "rrggbb", "#rgb", "#rrggbbff" (any case) -> "#RRGGBBFF" (the app's #RRGGBBAA form, opaque). An alpha other than ff
// is refused (a key colour has no transparency); names and arrays are refused.
export function parseHexColor(v) {
  const m = typeof v === 'string' && /^#?([0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{3})$/i.exec(v.trim());
  if (!m) throw new Error('color must be "#rrggbb" (or "#rgb" or "#rrggbbff"), for example "#00ff00"');
  let h = m[1].toUpperCase(); if (h.length === 3) h = [...h].map(x => x + x).join('');
  if (h.length === 8 && h.slice(6) !== 'FF') throw new Error('color must be opaque: an alpha other than ff (#rrggbbaa) is not supported');
  return '#' + h.slice(0, 6) + 'FF';
}
// where the Chroma2 effect folder is, written the way CapCut writes effect paths (<app>/Contents/MacOS/../Resources/<folder>).
// The root is taken from a chroma the project already has, else CAPCUT_CHROMA_DIR (the Chroma2 folder itself), else the app's
// standard place when it has one; '' when none exists (UNVERIFIED that CapCut needs it).
export function chromaPath(content) {
  const known = (content.materials?.chromas || []).map(m => m && typeof m.path === 'string' && /[\\/]/.test(m.path) && m.path).find(Boolean);
  if (known) return known.slice(0, Math.max(known.lastIndexOf('/'), known.lastIndexOf('\\')) + 1) + 'Chroma2';
  if (process.env.CAPCUT_CHROMA_DIR) return fs.existsSync(process.env.CAPCUT_CHROMA_DIR) ? process.env.CAPCUT_CHROMA_DIR : '';
  return fs.existsSync('/Applications/CapCut.app/Contents/Resources/Chroma2') ? '/Applications/CapCut.app/Contents/MacOS/../Resources/Chroma2' : '';
}
export const toStored = v => Math.round(v * 1e4) / 1e6;     // 0..100 (panel) -> 0..1, tidy floats (50 -> 0.5)
export const fromStored = v => Math.round(v * 100 * 1e4) / 1e4;

// ---- the colour of a frame ----
// Method: one frame is scaled to 64x64 pixels (raw rgb24, from ffmpeg; squeezed, which does not matter for colour, so any shape works). Pixels with saturation >= 0.3 and brightness >= 0.2
// are sorted into 12 hue bins of 30 degrees; the bin holding the most pixels wins and its mean colour is the answer (a screen
// is mostly one colour, so the mean is the screen). A frame with no such pixels (grey, black, white) falls back to the most
// common of 4x4x4 rgb cells and says saturated: false. Ties go to the lower hue bin / cell, so the result is repeatable.
export const FRAME_WIDTH = 64;
export function frameArgs(input, seekUs = 0) {
  return ['-nostdin', '-v', 'error', ...SAFE_INPUT, ...(seekUs > 0 ? ['-ss', (seekUs / 1e6).toFixed(6)] : []), '-i', input,
    '-frames:v', '1', '-an', '-sn', '-dn', '-vf', `scale=${FRAME_WIDTH}:${FRAME_WIDTH}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'];
}
export function readFrame(input, seekUs = 0) {
  let buf;
  try { buf = execFileSync('ffmpeg', frameArgs(input, seekUs), { timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 22 }); }
  catch (e) {
    if (e.code === 'ENOENT') throw new Error('ffmpeg is not installed, so a frame cannot be read; install ffmpeg first');
    const tail = String(e.stderr || '').trim().split('\n').slice(-2).join(' ').slice(0, 300);
    throw new Error(`ffmpeg could not read the frame${e.killed ? ' (timed out)' : ''}${tail ? `: ${tail}` : ''}`);
  }
  if (buf.length !== FRAME_WIDTH * FRAME_WIDTH * 3) throw new Error('ffmpeg returned no usable frame (the time may be past the end of the file)');
  return buf;
}
const hex2 = n => Math.round(n).toString(16).padStart(2, '0').toUpperCase();
export function dominantColor(buf) {
  const hue = Array.from({ length: 12 }, () => ({ n: 0, r: 0, g: 0, b: 0 })), cell = new Map();
  const total = Math.floor(buf.length / 3);
  let sat = 0;
  for (let i = 0; i < total; i++) {
    const r = buf[i * 3], g = buf[i * 3 + 1], b = buf[i * 3 + 2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    const k = ((r >> 6) << 4) | ((g >> 6) << 2) | (b >> 6), c = cell.get(k) || cell.set(k, { n: 0, r: 0, g: 0, b: 0 }).get(k);
    c.n++; c.r += r; c.g += g; c.b += b;
    if (!mx || d / mx < 0.3 || mx / 255 < 0.2) continue;
    let h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h = (h * 60 + 360) % 360;
    const bin = hue[Math.min(11, Math.floor(h / 30))];
    bin.n++; bin.r += r; bin.g += g; bin.b += b; sat++;
  }
  let best = null, saturated = sat > 0;
  if (saturated) { for (const b of hue) if (!best || b.n > best.n) best = b; }
  else for (const [, c] of [...cell].sort((x, y) => x[0] - y[0])) if (!best || c.n > best.n) best = c;
  return { color: '#' + hex2(best.r / best.n) + hex2(best.g / best.n) + hex2(best.b / best.n), share: +(best.n / total).toFixed(3), saturated };
}
