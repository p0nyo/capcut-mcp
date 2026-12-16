// Lowering music under speech (CC-102): find where the voice is, work out the music's gain over time, and sign the keyframes.
//
// Speech is found by loudness, not by speech recognition: the caller names the voice tracks, so what sounds there is voice, and
// ducking needs the start and end to a few hundredths of a second, where the recogniser's word times are off by up to about 1 s.
// Music is never analysed, so it cannot count as speech. Sound that stays steady (noise, hum, a held tone) is not speech.
// Everything is local: ffmpeg decodes the file to raw samples.
import crypto from 'crypto';
import path from 'path';
import { spawnSync } from 'child_process';
import { SAFE_INPUT, assertPlainFormat } from './ffsafe.js';

const US = 1e6, RATE = 16000, FRAME = 320;   // 20 ms
export const DUCK = { amountDb: -12, fadeSec: 0.4, mergeGapSec: 1 };
export const DETECT = { silentDb: -55, steadyDb: 8, joinSec: 0.15, minSec: 0.12, loudFloorDb: -40, maxSec: 7200 };

// 16 kHz mono 16-bit samples -> { ranges: [[fromUs, toUs]], reason?: 'silent' | 'steady', loud? }
export function findSpeech(pcm, thresholdDb) {
  const n = Math.floor(pcm.length / FRAME);
  const db = Array.from({ length: n }, (_, i) => {
    let sum = 0; for (let k = i * FRAME; k < (i + 1) * FRAME; k++) sum += pcm[k] * pcm[k];
    return sum ? 10 * Math.log10(sum / FRAME / (32768 * 32768)) : -120;
  });
  if (!n) return { ranges: [], reason: 'silent' };
  const sorted = [...db].sort((a, b) => a - b);
  // the 10th loudest frame, so that one click does not set the level and speech may be a tiny share of a long clip
  const floor = sorted[Math.floor(n * 0.1)], loudest = sorted[Math.max(0, n - 10)];
  let limit = thresholdDb;
  if (limit === undefined) {
    if (loudest < DETECT.silentDb) return { ranges: [], reason: 'silent' };
    if (loudest - floor < DETECT.steadyDb) return { ranges: [], reason: 'steady' };
    limit = Math.min(Math.max(floor + 10, loudest - 30, DETECT.silentDb), loudest - DETECT.steadyDb);
  }
  const runs = [];
  for (let i = 0; i < n; i++) {
    if (!(db[i] > limit)) continue;
    const a = i * FRAME / RATE, b = (i + 1) * FRAME / RATE, last = runs.at(-1);
    if (last && a - last[1] <= DETECT.joinSec) last[1] = b; else runs.push([a, b]);
  }
  return { ranges: runs.filter(([a, b]) => b - a >= DETECT.minSec).map(([a, b]) => [Math.round(a * US), Math.round(b * US)]), ...(floor > DETECT.loudFloorDb && { loud: true }) };
}

// findSpeech over [startUs, startUs + durUs) of the file's first sound stream; times are µs from startUs
export function speechInFile(file, startUs, durUs, thresholdDb) {
  // the samples are held in memory: two hours is about 230 MB
  const tooLong = () => new Error(`it uses ${Math.round(durUs / US)} s of its file; speech can be found in at most ${DETECT.maxSec} s (2 hours) per clip, so split it first`);
  if (durUs > DETECT.maxSec * US) throw tooLong();
  assertPlainFormat(file);
  const r = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', ...SAFE_INPUT, '-ss', (startUs / US).toFixed(6), '-t', (durUs / US).toFixed(6), '-i', `file:${file}`,
    '-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-'], { timeout: 180000, maxBuffer: 1 << 28 });
  if (r.error?.code === 'ENOENT') throw new Error('ffmpeg is not installed, so speech cannot be found');
  if (r.error?.code === 'ENOBUFS') throw tooLong();
  if (r.error) throw new Error(`could not read the sound of ${path.basename(file)} (${r.error.code === 'ETIMEDOUT' ? 'it took too long' : r.error.message})`);
  if (r.status !== 0) throw new Error(/matches no streams/.test(String(r.stderr)) ? 'the file has no sound' : `could not read the sound of ${path.basename(file)}`);
  const b = r.stdout;
  return findSpeech(new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.length & ~1))), thresholdDb);
}

// ---- the envelope ----
// sorted union of [from, to] ranges, joining those closer than gapUs
export function mergeRanges(ranges, gapUs) {
  const out = [];
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a - last[1] <= gapUs) last[1] = Math.max(last[1], b); else out.push([a, b]);
  }
  return out;
}
// Gain (1 = untouched) of one clip [fromUs, toUs] of the timeline: down to `low` by the time speech starts, back to 1 over fadeUs
// after it ends. `speech` must be merged with gaps over 2 * fadeUs, so ramps never meet. -> [[clipTimeUs, factor]] or [] if untouched
export function duckPoints(speech, fromUs, toUs, fadeUs, low) {
  const knots = speech.flatMap(([a, b]) => [[a - fadeUs, 1], [a, low], [b, low], [b + fadeUs, 1]]);
  const at = t => {
    const i = knots.findIndex(k => k[0] >= t);
    if (i < 0) return 1;
    if (knots[i][0] === t) return knots[i][1];
    if (i === 0) return 1;
    const [t0, v0] = knots[i - 1], [t1, v1] = knots[i];
    return v0 + (v1 - v0) * (t - t0) / (t1 - t0);
  };
  const times = [...new Set([fromUs, ...knots.map(k => k[0]).filter(t => t > fromUs && t < toUs), toUs])];
  let pts = times.map(t => [t - fromUs, at(t)]);
  if (pts.every(p => p[1] === 1)) return [];
  // a point between two equal neighbours of its own value says nothing
  pts = pts.filter((p, i) => !(i > 0 && i < pts.length - 1 && pts[i - 1][1] === p[1] && pts[i + 1][1] === p[1]));
  return pts;
}

// ---- whose keyframes are these, and what volume were they made from ----
// CapCut keeps no field of ours, so all of it is in the point ids (UUID shaped): a fixed first block; three blocks holding the
// clip's volume (`base`) and the ducked gain (`low`) in millionths, because CapCut rewrites a keyframed clip's static value to
// the value at the playhead; and a last block that is a random part (so a copy's ids differ) and a hash of the whole group (how
// many points, and every point's time, value, curve and handles). A point added, deleted or changed by CapCut or the user no longer matches, and the group counts as theirs.
const MARK = 'D0CC0102';
const fix = v => Number(v ?? 0).toFixed(4);
const handle = c => `${fix(c?.x)},${fix(c?.y)}`;
const pointText = p => [p?.time_offset, Array.isArray(p?.values) ? p.values.map(fix).join() : '', p?.curveType || 'Line', handle(p?.left_control), handle(p?.right_control), p?.string_value || '', p?.graphID || ''].join('|');
const inOrder = list => [...list].sort((a, b) => a?.time_offset - b?.time_offset);
const hex6 = v => Math.round(v * US).toString(16).padStart(6, '0').toUpperCase();
const metaOf = p => {
  const m = typeof p?.id === 'string' && /^D0CC0102-([0-9A-F]{4})-([0-9A-F]{4})-([0-9A-F]{4})-[0-9A-F]{12}$/i.exec(p.id);
  return m ? (m[1] + m[2] + m[3]).toUpperCase() : null;
};
const idsFor = (sorted, meta, salt) => {
  const whole = `${meta}\n${salt}\n${sorted.length}\n${sorted.map(pointText).join('\n')}`;
  return sorted.map((p, i) => [MARK, meta.slice(0, 4), meta.slice(4, 8), meta.slice(8), salt + crypto.createHash('sha256').update(`${i}\n${whole}`).digest('hex').slice(0, 8).toUpperCase()].join('-'));
};
const marked = p => typeof p?.id === 'string' && p.id.toUpperCase().startsWith(`${MARK}-`);
// { base, low } from any point that still carries it, else null
export function duckRecord(group) {
  const meta = (Array.isArray(group?.keyframe_list) ? group.keyframe_list : []).map(metaOf).find(Boolean);
  return meta ? { base: parseInt(meta.slice(0, 6), 16) / US, low: parseInt(meta.slice(6), 16) / US } : null;
}
export function signPoints(group, { base, low }) {
  const sorted = inOrder(group.keyframe_list), ids = idsFor(sorted, hex6(base) + hex6(low), crypto.randomBytes(2).toString('hex').toUpperCase());
  sorted.forEach((p, i) => { p.id = ids[i]; });
}
// 'duck': made by this tool and as it left them · 'edited': some are ours, but changed since · 'user': none are ours
export function duckState(group) {
  const list = group.keyframe_list;
  if (!list.some(marked)) return 'user';
  const sorted = inOrder(list), meta = metaOf(sorted[0]);
  if (!meta) return 'edited';
  return idsFor(sorted, meta, String(sorted[0].id).slice(-12, -8).toUpperCase()).every((id, i) => String(sorted[i].id).toUpperCase() === id) ? 'duck' : 'edited';
}
// run `change` (which moves, cuts or re-ids points) and sign again the groups that were intact before it
export function keepDuckMark(groups, change) {
  const mine = (Array.isArray(groups) ? groups : []).filter(g => g?.property_type === 'KFTypeVolume' && Array.isArray(g.keyframe_list) && g.keyframe_list.length && duckState(g) === 'duck')
    .map(g => [g, duckRecord(g), JSON.stringify(g.keyframe_list)]);
  change();
  // a change that left a group alone (speed set to what it was) must not renew its ids: that would count as an edit
  for (const [g, record, was] of mine) if (JSON.stringify(g.keyframe_list) !== was) signPoints(g, record);
}
