// Silences and filler words (CC-121). find: ffmpeg's silencedetect on the part of the file a clip plays, plus filler words from the
// transcript (CC-089). Nothing is changed here; capcut_remove_ranges (core.removeRanges) removes what the user approved.
import path from 'path';
import { spawnSync } from 'child_process';
import { SAFE_INPUT, assertPlainFormat } from './ffsafe.js';
import { findProgram } from './transcribe.js';

const US = 1e6;
export const PAUSES = {
  minSec: 0.5,             // default shortest silence listed
  noiseDb: -35,            // sound quieter than this counts as silence
  padSec: 0.08,            // kept on each side of a removed range, so the edges of speech are not clipped
  maxRanges: 2000,
  timeoutMs: 600000,
};
// Words that are only hesitation. Single words, compared in lower case without punctuation. Whisper often leaves these out of the
// transcript, so the list can be short of what was said.
export const FILLERS = ['um', 'umm', 'uhm', 'uh', 'uhh', 'er', 'err', 'erm', 'ah', 'eh', 'hm', 'hmm', 'mm', 'mmm', 'mhm'];
export const normWord = t => String(t ?? '').toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
export function isFiller(text, extra = []) {
  const w = normWord(text);
  return !!w && (FILLERS.includes(w) || extra.map(normWord).includes(w));
}

// silences in [startUs, startUs + durUs) of the file's first audio stream, as [fromUs, toUs] counted from startUs.
// minSrcSec is the shortest silence in file time.
export function silencesInFile(file, { startUs = 0, durUs, minSrcSec, noiseDb = PAUSES.noiseDb } = {}) {
  if (!(minSrcSec > 0)) throw new Error('minSec must be more than 0');
  if (!(noiseDb <= 0 && noiseDb >= -90)) throw new Error('noiseDb must be from -90 to 0');
  const ffmpeg = findProgram('ffmpeg', 'CAPCUT_FFMPEG');
  if (!ffmpeg) throw new Error('ffmpeg was not found on PATH (it is needed to find silences)');
  assertPlainFormat(file);
  const args = ['-nostdin', '-v', 'info', ...SAFE_INPUT, ...(startUs ? ['-ss', (startUs / US).toFixed(6)] : []), '-t', (durUs / US).toFixed(6), '-i', `file:${file}`,
    '-vn', '-sn', '-dn', '-map', '0:a:0', '-af', `silencedetect=noise=${noiseDb}dB:d=${minSrcSec.toFixed(6)}`, '-f', 'null', '-'];
  const r = spawnSync(ffmpeg, args, { timeout: PAUSES.timeoutMs, maxBuffer: 1 << 25 });
  if (r.error) throw new Error(`could not read the sound of ${path.basename(file)} (${r.error.code === 'ETIMEDOUT' ? 'it took too long; use a shorter clip' : r.error.message})`);
  const err = String(r.stderr);
  if (r.status !== 0) throw new Error(/matches no streams|Stream map/.test(err) ? 'the media has no audio track, so there are no silences to find' : `could not read the sound of ${path.basename(file)}`);
  const out = [];
  let open = null;
  for (const line of err.split('\n')) {
    const a = /silence_start: (-?[\d.]+)/.exec(line), b = /silence_end: (-?[\d.]+)/.exec(line);
    if (a) open = Math.max(0, Math.round(parseFloat(a[1]) * US));
    else if (b && open !== null) { out.push([open, Math.min(durUs, Math.round(parseFloat(b[1]) * US))]); open = null; }
  }
  if (open !== null) out.push([open, durUs]);
  return out.filter(([a, b]) => b > a);
}

// Overlapping or touching ranges [a, b] become one; sorted.
export function mergeSpans(spans) {
  const out = [];
  for (const [a, b] of [...spans].sort((x, y) => x[0] - y[0] || x[1] - y[1])) {
    if (out.length && a <= out[out.length - 1][1]) out[out.length - 1][1] = Math.max(out[out.length - 1][1], b);
    else out.push([a, b]);
  }
  return out;
}
