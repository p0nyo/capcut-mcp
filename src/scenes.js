// Scene detection (CC-120): hard cuts found with ffmpeg's scene score, locally. Nothing is downloaded or sent.
// A hard cut is a frame that differs sharply from the one before it. A fade or dissolve changes a little on every frame and
// never scores high on any one of them, so it is not counted (soft transitions are out of scope).
import path from 'path';
import { spawnSync } from 'child_process';
import { SAFE_INPUT, assertPlainFormat } from './ffsafe.js';

const US = 1e6;
export const SCENES = {
  maxSec: 4 * 3600,        // the longest stretch of picture analysed in one call
  timeoutMs: 600000,       // ffmpeg is stopped after this long
  maxCuts: 5000,           // more candidates than this means the sensitivity is far too high
  minSceneSec: 0.5,        // default shortest scene
  defaultSensitivity: 0.5,
  width: 160,              // the picture is shrunk to this width before it is compared (speed; hard cuts survive it)
};
// sensitivity 0..1 (higher finds more cuts) -> ffmpeg scene threshold: 0 -> 0.5, 0.5 -> 0.3, 1 -> 0.1
export const thresholdFor = sensitivity => +(0.5 - 0.4 * sensitivity).toFixed(4);

// From candidate cuts [{ timeUs, score }] (times from the start of the analysed part, which lasts durUs), keep the strongest ones
// that leave every scene at least minUs long (including the first and last scene), returned in time order.
// cuts (µs in the file) strictly inside the part [lo, hi] of the file a clip plays
export const inSourceRange = (cutsUs, lo, hi) => cutsUs.filter(t => t > lo && t < hi);
// the nearest timeline frame at or after timeUs (never earlier, so a new piece never begins with a frame of the old scene)
export const frameAtOrAfter = (timeUs, fps) => Math.round(Math.ceil(timeUs * fps / US - 1e-6) * US / fps);

export function keepCuts(cands, durUs, minUs) {
  const kept = [];
  for (const c of [...cands].sort((a, b) => b.score - a.score || a.timeUs - b.timeUs)) {
    if (c.timeUs < minUs || (durUs != null && durUs - c.timeUs < minUs)) continue;
    if (kept.some(k => Math.abs(k.timeUs - c.timeUs) < minUs)) continue;
    kept.push(c);
  }
  return kept.sort((a, b) => a.timeUs - b.timeUs);
}

// The hard cuts in [startUs, startUs + durUs) of the file's first picture stream (the whole file without them). Times are from startUs,
// as the time of the first frame of each new scene. Works on variable frame rate: every frame's own timestamp is used.
const PREROLL_US = 2 * US;   // decoding starts this long before the part, so a cut near its start is not lost (MPEG-TS and others seek coarsely)
export function scenesInFile(file, { startUs = 0, durUs, sensitivity = SCENES.defaultSensitivity, minSceneSec = SCENES.minSceneSec } = {}) {
  if (!(sensitivity >= 0 && sensitivity <= 1)) throw new Error('sensitivity must be from 0 to 1');
  if (!(minSceneSec >= 0.04 && minSceneSec <= 3600)) throw new Error('minSceneSec must be from 0.04 to 3600');
  const tooLong = () => new Error(`scenes can be found in at most ${SCENES.maxSec / 3600} hours of picture; analyse a shorter part (trim or split the clip first)`);
  if (durUs > SCENES.maxSec * US) throw tooLong();
  assertPlainFormat(file);
  const pre = Math.min(startUs, PREROLL_US), seek = startUs - pre;
  const args = ['-nostdin', '-v', 'error', ...SAFE_INPUT, ...(seek ? ['-ss', (seek / US).toFixed(6)] : []), '-t', durUs ? ((durUs + pre) / US).toFixed(6) : String(SCENES.maxSec + 1), '-i', `file:${file}`,
    '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', `scale=${SCENES.width}:-2,select='gt(scene,${thresholdFor(sensitivity)})',metadata=print:file=-`, '-fps_mode', 'passthrough', '-f', 'null', '-'];
  const r = spawnSync('ffmpeg', args, { timeout: SCENES.timeoutMs, maxBuffer: 1 << 25 });
  if (r.error?.code === 'ENOENT') throw new Error('ffmpeg is not installed, so scenes cannot be found');
  if (r.error?.code === 'ENOBUFS') throw new Error('far too many cuts were found; lower the sensitivity');
  if (r.error) throw new Error(`could not read the picture of ${path.basename(file)} (${r.error.code === 'ETIMEDOUT' ? `it took longer than ${SCENES.timeoutMs / 60000} minutes; analyse a shorter part` : r.error.message})`);
  if (r.status !== 0) throw new Error(/matches no streams/.test(String(r.stderr)) ? 'the file has no picture' : `could not read the picture of ${path.basename(file)}`);
  const cands = [], text = r.stdout.toString();
  let at = null;
  for (const line of text.split('\n')) {
    const t = /pts_time:(-?[\d.]+)/.exec(line), sc = /lavfi\.scene_score=([\d.]+)/.exec(line);
    if (t) at = Math.round(parseFloat(t[1]) * US) - pre;
    else if (sc && at !== null) { if (at > 0) cands.push({ timeUs: at, score: +parseFloat(sc[1]) }); at = null; }
  }   // candidates at or before the start of the part come from the lead-in and are dropped
  if (cands.length > SCENES.maxCuts) throw new Error('far too many cuts were found; lower the sensitivity');
  return { cuts: keepCuts(cands, durUs, Math.round(minSceneSec * US)), candidates: cands.length };
}
