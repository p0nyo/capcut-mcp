// Loudness of the part of a file a clip uses (CC-101), measured with ffmpeg's ebur128 filter (EBU R128).
import { spawnSync } from 'child_process';
import { SAFE_INPUT, assertPlainFormat } from './ffsafe.js';

export const MIN_MEASURE_US = 400000;   // R128 needs one 400 ms block
const SILENCE_LUFS = -69.9;             // ebur128 reports -70 when nothing passes its gate

// { lufs, peakDb } of [startUs, startUs + durUs) of the file's first sound stream; lufs is null for silence.
// dualmono: a mono file counts as playing from both speakers, so mono and stereo clips match by ear.
// More than two channels are downmixed to stereo first, as a phone or a stereo export plays them.
export function measureLoudness(file, startUs, durUs, timeoutMs = 180000) {
  assertPlainFormat(file);
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-v', 'info', ...SAFE_INPUT, '-ss', (startUs / 1e6).toFixed(6), '-t', (durUs / 1e6).toFixed(6), '-i', `file:${file}`,
    '-map', '0:a:0', '-af', 'aformat=channel_layouts=mono|stereo,ebur128=peak=true:dualmono=true:framelog=verbose', '-f', 'null', '-'], { timeout: timeoutMs, maxBuffer: 1 << 24, stdio: ['ignore', 'ignore', 'pipe'] });
  if (r.error?.code === 'ENOENT') throw new Error('ffmpeg is not installed, so loudness cannot be measured');
  if (r.error?.code === 'ETIMEDOUT') throw new Error(`measuring its sound took longer than ${timeoutMs / 1000} s (a very long clip or a slow drive); use a shorter clip or move the file to a local disk`);
  const log = String(r.stderr || '');
  if (r.status !== 0) throw new Error(/matches no streams/.test(log) ? 'the file has no sound' : 'ffmpeg could not read the sound of the file');
  const sum = log.slice(log.lastIndexOf('Summary:'));
  const i = /\bI:\s+(-?[\d.]+) LUFS/.exec(sum), p = /Peak:\s+(-?[\d.]+|-inf) dBFS/.exec(sum);
  if (!i) throw new Error('ffmpeg gave no loudness measurement');
  return { lufs: +i[1] <= SILENCE_LUFS ? null : +i[1], peakDb: p && p[1] !== '-inf' ? +p[1] : null };
}
