// Local speech to text (CC-089): extract a clip's audio with ffmpeg, run the installed whisper-cli on it, turn the result into
// words with times, map those times onto the timeline and group them into short captions. Nothing here edits a project, and nothing
// uses the network: the audio is only handed to local programs (spawned without a shell, with argument lists and absolute paths).
// Everything whisper prints is untrusted data: text is cleaned, times are checked, sizes are capped.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { SAFE_INPUT } from './ffsafe.js';
import { resolveStored } from './media.js';
import { graphemeEdges } from './textstyle.js';

const US = 1e6;
export const MAX_AUDIO_SEC = 3600, MAX_WORDS = 20000, MAX_JSON_BYTES = 20 * 1024 * 1024, MAX_WORD_CHARS = 100, MAX_STDERR = 4000;
const FFMPEG_TIMEOUT_MS = 180e3;

// ---- programs and models ----
const isExe = f => { try { fs.accessSync(f, fs.constants.X_OK); return fs.statSync(f).isFile(); } catch { return false; } };
export function findProgram(name, envVar) {
  const over = process.env[envVar];
  if (over) { if (!path.isAbsolute(over) || !isExe(over)) throw new Error(`${envVar} must be the absolute path of an executable file: ${over}`); return over; }
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(d => d && path.isAbsolute(d)).concat(['/opt/homebrew/bin', '/usr/local/bin']);
  for (const d of dirs) { const f = path.join(d, name); if (isExe(f)) return f; }
  return null;
}
export const MODEL_DIR = () => path.join(os.homedir(), '.capcut-mcp', 'models');
const modelDirs = () => [MODEL_DIR(), path.join(os.homedir(), 'whisper.cpp', 'models'), path.join(os.homedir(), '.cache', 'whisper.cpp'), path.join(os.homedir(), '.cache', 'whisper'),
  '/opt/homebrew/share/whisper.cpp', '/opt/homebrew/share/whisper-cpp', '/usr/local/share/whisper.cpp', '/usr/local/share/whisper-cpp'];
const PREFERRED = ['base.en', 'base', 'small.en', 'small', 'tiny.en', 'tiny'];
export const MODEL_NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
// a real whisper.cpp model file starts with the bytes "lmgg"
function isModelFile(f) {
  let fd; try {
    fd = fs.openSync(f, 'r'); const st = fs.fstatSync(fd); if (!st.isFile() || st.size < 8) return false;
    const b = Buffer.alloc(4); fs.readSync(fd, b, 0, 4, 0); return b.toString('latin1') === 'lmgg';
  } catch { return false; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
}
const NO_MODEL = 'no speech model found. Ask the user, then run capcut_install_whisper_model (name "base.en" is a good start, about 150 MB, downloaded once from the official whisper.cpp repository on Hugging Face), or set CAPCUT_WHISPER_MODEL to a ggml-*.bin file you already have';
// -> { file, name }
export function findModel(name) {
  const over = process.env.CAPCUT_WHISPER_MODEL;
  if (over && !name) {
    if (!path.isAbsolute(over)) throw new Error(`CAPCUT_WHISPER_MODEL must be an absolute path: ${over}`);
    if (!isModelFile(over)) throw new Error(`CAPCUT_WHISPER_MODEL is not a whisper.cpp model file (ggml-*.bin): ${over}`);
    return { file: over, name: path.basename(over).replace(/^ggml-/, '').replace(/\.bin$/, '') };
  }
  if (name !== undefined && !MODEL_NAME.test(name)) throw new Error('model must be a name such as "base.en" (letters, digits, dot, dash)');
  const names = name ? [name] : PREFERRED;
  for (const n of names) for (const d of modelDirs()) { const f = path.join(d, `ggml-${n}.bin`); if (isModelFile(f)) return { file: f, name: n }; }
  if (!name) for (const d of modelDirs()) {
    let list = []; try { list = fs.readdirSync(d); } catch { continue; }
    for (const e of list.sort()) { const m = /^ggml-([a-z0-9._-]+)\.bin$/.exec(e); if (m && !/large/.test(m[1]) && isModelFile(path.join(d, e))) return { file: path.join(d, e), name: m[1] }; }
  }
  throw new Error(name ? `speech model "${name}" is not installed. Ask the user, then run capcut_install_whisper_model with name "${name}"` : NO_MODEL);
}
const LANG = /^(auto|[a-z]{2,3})$/;
export function checkLanguage(language, modelName) {
  const englishOnly = /\.en($|[-_.])/.test(modelName);
  if (language === undefined || language === null || language === '') return englishOnly ? 'en' : 'auto';
  const l = String(language).toLowerCase();
  if (!LANG.test(l)) throw new Error('language must be a two or three letter code such as "en" or "de", or "auto"');
  if (englishOnly && l !== 'en') throw new Error(`the model "${modelName}" only knows English; use a model without ".en" (capcut_install_whisper_model name "base") for language "${l}"`);
  return l;
}

// ---- running programs, temp folders ----
const children = new Set(), temps = new Set();
export function cleanupNow() {
  for (const c of children) { try { c.kill('SIGKILL'); } catch {} }
  children.clear();
  for (const d of temps) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
  temps.clear();
}
process.on('exit', cleanupNow);
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { cleanupNow(); process.exit(sig === 'SIGINT' ? 130 : 143); });
export function makeTemp() { const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'capcut-mcp-whisper-')); fs.chmodSync(d, 0o700); temps.add(d); return d; }
export function dropTemp(d) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} temps.delete(d); }

// run a program: no shell, argument list, stdin closed, only what is needed in the environment. Resolves { code, signal, stdout, stderr } (output capped).
function run(exe, args, { timeoutMs, maxOut = 1 << 20 }) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(exe, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH || '', LANG: 'C', HOME: os.homedir() } }); }
    catch (e) { reject(new Error(`could not start ${path.basename(exe)}: ${e.message}`)); return; }
    children.add(child);
    let out = '', errOut = '', timedOut = false;
    const cap = (s, d) => (s.length < maxOut ? s + d.toString('utf8') : s);
    child.stdout.on('data', d => { out = cap(out, d); });
    child.stderr.on('data', d => { errOut = cap(errOut, d); });
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
    child.on('error', e => { clearTimeout(timer); children.delete(child); reject(new Error(`could not run ${path.basename(exe)}: ${e.message}`)); });
    child.on('close', (code, signal) => {
      clearTimeout(timer); children.delete(child);
      if (timedOut) reject(new Error(`${path.basename(exe)} took longer than ${Math.round(timeoutMs / 1000)} s and was stopped`));
      else resolve({ code, signal, stdout: out, stderr: errOut });
    });
  });
}
const tail = s => String(s).replace(/[^\x20-\x7e\n]/g, '?').trim().split('\n').slice(-4).join(' | ').slice(-MAX_STDERR / 4);

// ---- audio ----
const sec6 = us => (us / US).toFixed(6);
export function checkMediaFile(file, what = 'file') {
  if (typeof file !== 'string' || !file) throw new Error(`${what} must be a path`);
  if (file.includes('\0')) throw new Error(`${what} contains a NUL character`);
  if (!path.isAbsolute(file)) throw new Error(`${what} must be an absolute path: ${file}`);
  let st; try { st = fs.statSync(file); } catch (e) { throw new Error(e.code === 'ENOENT' ? `media file not found: ${file}` : `cannot read ${file}: ${e.code || e.message}`); }
  if (!st.isFile()) throw new Error(`not a regular file: ${file}`);
  try { fs.accessSync(file, fs.constants.R_OK); } catch { throw new Error(`cannot read ${file}: permission denied`); }
  return st;
}
// Extract [startUs, startUs + durUs) of the file's first audio stream as 16 kHz mono wav in `dir`. Read-only on the media.
// -> { wav, durUs } or { wav: null } when there is nothing to listen to (the range is past the end of the file)
export async function extractAudio(file, startUs, durUs, dir) {
  const ffmpeg = findProgram('ffmpeg', 'CAPCUT_FFMPEG'), ffprobe = findProgram('ffprobe', 'CAPCUT_FFPROBE');
  if (!ffmpeg) throw new Error('ffmpeg was not found on PATH (it is needed to read the audio)');
  if (!(durUs > 0)) return { wav: null };
  if (durUs > MAX_AUDIO_SEC * US) throw new Error(`the clip is longer than ${MAX_AUDIO_SEC / 60} minutes of speech; split it first`);
  const input = `file:${file}`;
  if (ffprobe) {
    let r; try { r = await run(ffprobe, ['-v', 'error', ...SAFE_INPUT, '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', input], { timeoutMs: 60e3 }); }
    catch (e) { throw new Error(`could not read the media file: ${e.message}`); }
    if (r.code !== 0) throw new Error(`the media file cannot be read (damaged or not a media file?): ${tail(r.stderr) || 'ffprobe failed'}`);
    if (!/\d/.test(r.stdout)) throw new Error('the media has no audio track, so there is no speech to transcribe');
  }
  const wav = path.join(dir, 'audio.wav');
  let r;
  try { r = await run(ffmpeg, ['-nostdin', '-v', 'error', ...SAFE_INPUT, '-ss', sec6(startUs), '-t', sec6(durUs), '-i', input, '-vn', '-sn', '-dn', '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 'wav', '-y', wav], { timeoutMs: FFMPEG_TIMEOUT_MS }); }
  catch (e) { throw new Error(`could not extract the audio: ${e.message}`); }
  if (r.code !== 0) throw new Error(`could not extract the audio (damaged media?): ${tail(r.stderr) || 'ffmpeg failed'}`);
  let size = 0; try { size = fs.statSync(wav).size; } catch {}
  if (size <= 44 + 320) return { wav: null };   // under 10 ms of samples
  return { wav, durUs: Math.round((size - 44) / 32000 * US) };
}

// ---- silence ----
// whisper places the first word at 0 when the audio starts with silence (and the words after it 1-2 s early), and times the word
// after a long pause badly. So long silent stretches are cut out of the audio before whisper hears it, and the times are put back.
export const SILENCE = { frameMs: 20, leadSec: 0.5, pauseSec: 1, leadPadSec: 0, padSec: 0.3, slackSec: 0.1, tailSec: 0.25, tailWordSec: 0.2, maxNoiseDb: -40 };
export const NO_SILENCE_NOTE = 'the background sound is too loud to find silent stretches; if speech starts late or has long pauses, the word times may be early or late: check them';
// 16-bit mono 16 kHz samples -> { keep: [{ from, to, at, on, off }] | null, loud }. All in samples: [from, to) is kept and lands at
// `at` in the shortened audio; [on, off) is the part of it that is not silence. keep is null when nothing is worth cutting.
export function findSilence(pcm, rate = 16000) {
  const size = rate * SILENCE.frameMs / 1000, n = Math.floor(pcm.length / size);
  const db = Array.from({ length: n }, (_, i) => {
    let sum = 0; for (let k = i * size; k < (i + 1) * size; k++) sum += pcm[k] * pcm[k];
    return sum ? 10 * Math.log10(sum / size / (32768 * 32768)) : -120;
  });
  if (!n) return { keep: null, loud: false };
  const sorted = [...db].sort((a, b) => a - b), floor = sorted[Math.floor(n * 0.05)];
  // The peak is the loudest frame: speech can be a tiny share of the file (a louder click only leaves the other caps in charge).
  const peak = sorted[n - 1];
  if (floor > SILENCE.maxNoiseDb) return { keep: null, loud: true };
  const limit = Math.min(Math.max(floor + 10, -55), peak - 20, -35), pad = Math.round(SILENCE.padSec * rate);
  const cuts = [];
  for (let i = 0; i < n;) {
    if (db[i] > limit) { i++; continue; }
    let j = i; while (j < n && db[j] <= limit) j++;
    const a = i * size, b = j === n ? pcm.length : j * size, lead = i === 0, tail = j === n;
    if (lead && tail) return { keep: null, loud: false };   // nothing but quiet: leave it to whisper
    if (b - a >= (lead ? SILENCE.leadSec : SILENCE.pauseSec) * rate) cuts.push({ a, b, from: lead ? 0 : a + pad, to: tail ? pcm.length : b - (lead ? Math.round(SILENCE.leadPadSec * rate) : pad) });
    i = j;
  }
  if (!cuts.length) return { keep: null, loud: false };
  const keep = []; let from = 0, on = 0, at = 0;
  for (const c of [...cuts, { a: pcm.length, from: pcm.length }]) {
    if (c.from > from) { keep.push({ from, to: c.from, at, on: Math.max(from, on), off: Math.min(c.from, c.a) }); at += c.from - from; }
    from = c.to; on = c.b;
  }
  return { keep, loud: false };
}
// words timed on the shortened audio -> times on the audio as it was (both µs). A word belongs to the piece it starts in (one that
// starts in the quiet tail of a piece belongs to the next), never starts long before that piece's sound and never runs past its end.
export function restoreTimes(words, keep, rate = 16000) {
  const us = x => x / rate * US, slack = SILENCE.slackSec * US;
  const out = [];
  let prev = -1; // the piece the previous word was put in
  for (const [i, w] of words.entries()) {
    let k = keep.findIndex(p => w.startUs < us(p.at + p.to - p.from));
    if (k < 0) k = keep.length - 1;
    const moved = !!keep[k + 1] && us(keep[k].from) + Math.max(0, w.startUs - us(keep[k].at)) >= us(keep[k].off); // timed past the sound
    if (moved) k++;
    // The recogniser often times the last word before a pause after it. It goes back unless it is clearly
    // the first word after the pause: the previous word is punctuated, it runs well into the next sound,
    // or (when it has no punctuation itself) the word after it starts and ends right there too.
    const limit = k > 0 && us(keep[k].at + keep[k].on - keep[k].from) + SILENCE.tailSec * US;
    if (k > 0 && prev === k - 1 && w.endUs <= limit && !/\p{P}$/u.test(words[i - 1].text)
        && (/\p{P}$/u.test(w.text) || words[i + 1]?.endUs > limit)) {
      const off = us(keep[k - 1].off), last = out[i - 1];
      const start = Math.round(Math.max(last.startUs + 1000, off - SILENCE.tailWordSec * US));
      last.endUs = Math.max(last.startUs + 1000, Math.min(last.endUs, start));
      out.push({ ...w, startUs: start, endUs: Math.round(Math.max(off + slack, start + 1000)) });
      continue;
    }
    const p = keep[k];
    const start = moved ? us(p.on) : Math.max(us(p.from) + Math.max(0, w.startUs - us(p.at)), us(p.on) - slack);
    const end = Math.min(us(p.from) + (w.endUs - us(p.at)), keep[k + 1] ? us(p.off) + slack : us(p.to));
    out.push({ ...w, startUs: Math.round(start), endUs: Math.round(Math.max(end, start + 1000)) });
    prev = k;
  }
  return out;
}
// cut the silent stretches out of the wav, in place (it is our temporary file). -> { keep, loud, durUs }
function cutSilence(wav, rate = 16000) {
  const b = fs.readFileSync(wav);
  let at = 12; while (at + 8 <= b.length && b.toString('latin1', at, at + 4) !== 'data') at += 8 + b.readUInt32LE(at + 4) + (b.readUInt32LE(at + 4) & 1);
  if (at + 8 > b.length) return { keep: null, loud: false };
  const data = b.subarray(at + 8), pcm = new Int16Array(data.buffer.slice(data.byteOffset, data.byteOffset + (data.length & ~1)));
  const r = findSilence(pcm, rate);
  if (!r.keep) return r;
  const body = Buffer.concat(r.keep.map(p => data.subarray(p.from * 2, p.to * 2)));
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + body.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(body.length, 40);
  fs.writeFileSync(wav, Buffer.concat([head, body]));
  return { ...r, durUs: Math.round(body.length / 2 / rate * US) };
}

// ---- whisper ----
const CTRL = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁤⁦-⁯﻿￹-￻]/g;
const capChars = (s, n) => (s.length <= n ? s : Array.from(s).slice(0, n).join(''));
export function cleanWord(s) {
  if (typeof s !== 'string') return '';
  return capChars(s.replace(CTRL, ' ').replace(/\s+/g, ' ').trim(), MAX_WORD_CHARS);
}
const NOISE = /^(\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|♪+|♫+|[-–—\s]*)$/;   // [BLANK_AUDIO], (music), *noise*, music notes
const ONLY_PUNCT = /^[\p{P}\p{S}]+$/u;

// Whisper JSON -> [{ text, startUs, endUs }] relative to the start of the audio. Entries are one word each (-ml 1 -sow); a piece with
// no leading space (a comma, "n't") belongs to the word before it. Entries with bad times are dropped and counted.
export function parseWhisperJson(text, { audioUs = Infinity } = {}) {
  let j;
  try { j = JSON.parse(text); } catch { throw new Error('whisper-cli wrote output that is not valid JSON'); }
  const list = j && Array.isArray(j.transcription) ? j.transcription : null;
  if (!list) throw new Error('whisper-cli output has no "transcription" list (an unsupported whisper-cli version?)');
  if (list.length > MAX_WORDS * 4) throw new Error('whisper-cli returned far too many entries; the clip is probably too long or the output is damaged');
  const spaced = list.filter(e => e && typeof e.text === 'string' && /^\s/.test(e.text)).length;
  const splitByTokens = spaced >= Math.min(3, list.length) || list.length < 3;   // an old/new format without leading spaces: every entry is a word
  const words = []; let dropped = 0;
  for (const e of list) {
    if (!e || typeof e !== 'object' || typeof e.text !== 'string') { dropped++; continue; }
    const o = e.offsets;
    const from = o && o.from, to = o && o.to;   // real numbers only: null, [], true and strings are not coerced
    const t = cleanWord(e.text);
    if (t === '' || NOISE.test(t)) continue;
    if (!(typeof from === 'number' && typeof to === 'number' && Number.isFinite(from) && Number.isFinite(to)) || from < 0 || to < from || from > audioUs / 1000 + 1000) { dropped++; continue; }
    const startUs = Math.round(from * 1000), endUs = Math.min(Math.round(to * 1000), Math.round(audioUs));
    const prev = words[words.length - 1];
    const glue = prev && ((splitByTokens && !/^\s/.test(e.text) && startUs - prev.endUs < 100000) || ONLY_PUNCT.test(t));
    if (glue) { prev.text = capChars(prev.text + t, MAX_WORD_CHARS); prev.endUs = Math.max(prev.endUs, endUs); continue; }
    words.push({ text: t, startUs, endUs: Math.max(endUs, startUs + 1000) });   // whisper sometimes gives a word no time at all; it gets 1 ms
    if (words.length > MAX_WORDS) throw new Error(`more than ${MAX_WORDS} words; transcribe a shorter clip`);
  }
  return { words, dropped };
}

// Listen to one audio range of a file. -> { words (µs from the start of the range), dropped, model, language, cli, audioUs }
export async function transcribeRange(file, startUs, durUs, { language, model } = {}) {
  const cli = findProgram('whisper-cli', 'CAPCUT_WHISPER_CLI');
  if (!cli) throw new Error('whisper-cli was not found. Install whisper.cpp (for example "brew install whisper-cpp") or set CAPCUT_WHISPER_CLI to the program');
  const m = findModel(model), lang = checkLanguage(language, m.name);
  checkMediaFile(file);
  const dir = makeTemp();
  try {
    const { wav, durUs: audioUs } = await extractAudio(file, startUs, durUs, dir);
    if (!wav) return { words: [], dropped: 0, model: m.name, language: lang, audioUs: 0 };
    const quiet = cutSilence(wav), heardUs = quiet.keep ? quiet.durUs : audioUs;
    const base = path.join(dir, 'out');
    const args = ['-m', m.file, '-f', wav, '-l', lang, '-ml', '1', '-sow', '-oj', '-of', base, '-np', '-t', String(Math.max(1, Math.min(8, os.cpus().length - 1)))];
    const over = Number(process.env.CAPCUT_WHISPER_TIMEOUT_SEC), timeoutMs = over > 0 ? over * 1000 : Math.min(30 * 60e3, 120e3 + 3 * (heardUs / 1000));
    let r; try { r = await run(cli, args, { timeoutMs }); } catch (e) { throw new Error(`speech recognition failed: ${e.message}`); }
    if (r.code !== 0) throw new Error(`whisper-cli failed (exit ${r.code ?? r.signal}): ${tail(r.stderr || r.stdout) || 'no message'}`);
    const out = `${base}.json`;
    let text;
    try {
      const fd = fs.openSync(out, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) throw new Error('not a file');
        if (st.size > MAX_JSON_BYTES) throw new Error(`whisper-cli output is larger than ${MAX_JSON_BYTES / 1048576} MB`);
        text = fs.readFileSync(fd, 'utf8');
      } finally { fs.closeSync(fd); }
    } catch (e) { throw new Error(e.code === 'ENOENT' ? 'whisper-cli finished but wrote no result (an unsupported whisper-cli version?)' : `cannot read the whisper-cli result: ${e.message}`); }
    const heard = parseWhisperJson(text, { audioUs: heardUs });
    if (quiet.keep) heard.words = restoreTimes(heard.words, quiet.keep);
    return { ...heard, model: m.name, language: lang, audioUs, ...(quiet.loud && { timingNote: NO_SILENCE_NOTE }) };
  } finally { dropTemp(dir); }
}

// ---- the clip: where its audio is and how source time maps to timeline time ----
// The clip's media (video or audio) is read from where the project says; nothing is written. -> { segmentId, trackIndex, file, srcStartUs, srcDurUs, speed, targetStartUs, targetDurUs }
export function clipAudioSource(content, draftDir, segmentId) {
  let found = null;
  (content.tracks || []).forEach((tr, ti) => (tr && tr.segments || []).forEach(seg => { if (seg && seg.id === segmentId) found = { tr, ti, seg }; }));
  if (!found) throw new Error(`segment not found: ${segmentId}`);
  return clipFacts(content, draftDir, found.tr, found.ti, found.seg);
}
export function clipFacts(content, draftDir, tr, ti, seg) {
  if (tr.type !== 'video' && tr.type !== 'audio') throw new Error(`clip ${seg.id} is on a ${tr.type} track; only video and audio clips have speech`);
  const mats = content.materials || {};
  const mat = [...(mats.videos || []), ...(mats.audios || [])].find(m => m && m.id === seg.material_id);
  if (!mat) throw new Error(`clip ${seg.id}: its media is not in this timeline's media list (a compound clip? transcribe the clips inside it)`);
  if (mat.type === 'photo') throw new Error(`clip ${seg.id} is a still image; it has no speech`);
  const sp = (seg.extra_material_refs || []).map(id => (mats.speeds || []).find(m => m && m.id === id)).find(Boolean);
  if (sp && sp.curve_speed !== undefined && sp.curve_speed !== null && sp.curve_speed !== false) throw new Error(`clip ${seg.id} uses a speed curve; the speech cannot be placed exactly. Use a constant speed`);
  if (seg.reverse === true) throw new Error(`clip ${seg.id} plays backwards; its speech cannot be transcribed`);
  const speed = typeof seg.speed === 'number' ? seg.speed : (sp && typeof sp.speed === 'number' ? sp.speed : 1);
  if (!(speed > 0 && speed <= 100)) throw new Error(`clip ${seg.id} has an unusable speed (${speed})`);
  const s = seg.source_timerange, t = seg.target_timerange;
  if (!s || !t || ![s.start, s.duration, t.start, t.duration].every(Number.isFinite) || s.start < 0 || s.duration <= 0 || t.duration <= 0) throw new Error(`clip ${seg.id} has no usable source or timeline range`);
  const r = typeof mat.path === 'string' && mat.path ? resolveStored(mat.path, draftDir) : null;
  if (!r || !r.abs) throw new Error(`clip ${seg.id}: the media path cannot be used on this computer (${mat.path || 'empty'}); relink the media first`);
  return { segmentId: seg.id, trackIndex: ti, file: r.abs, srcStartUs: s.start, srcDurUs: s.duration, speed, targetStartUs: t.start, targetDurUs: t.duration };
}

// source time -> timeline time: timeline = target.start + (srcTime - source.start) / speed
export const toTimeline = (clip, srcUs) => clip.targetStartUs + (srcUs - clip.srcStartUs) / clip.speed;
// words (µs from the start of the extracted range) -> words on the timeline. A word is kept when its middle lies inside the clip's
// source range; its ends are cut to the clip. Times are whole microseconds.
export function mapWords(words, clip) {
  const lo = clip.srcStartUs, hi = clip.srcStartUs + clip.srcDurUs, out = [];
  let outside = 0;
  for (const w of words) {
    const a = clip.srcStartUs + w.startUs, b = clip.srcStartUs + w.endUs, mid = (a + b) / 2;
    if (!(mid >= lo && mid < hi)) { outside++; continue; }
    const s = Math.round(toTimeline(clip, Math.max(a, lo))), e = Math.round(toTimeline(clip, Math.min(b, hi)));
    if (e < s) { outside++; continue; }
    out.push({ text: w.text, startUs: s, endUs: Math.max(e, s + 1) });
  }
  return { words: out, outside };
}

// ---- grouping ----
const SENTENCE_END = /[.!?…。！？]["')\]”’]*$/, SOFT_END = /[,;:，；：、]["')\]”’]*$/;
export const GROUP_DEFAULTS = { maxChars: 32, maxSec: 4, pauseSec: 0.6, minSec: 0.4 };
const clen = s => Array.from(s).length;
// words (timeline µs) -> [{ startUs, durUs, text }]. A caption ends when the next word would make it longer than maxChars or maxSec,
// after a pause of pauseSec or more, after a sentence end, and after a comma once the caption is half full. No two captions overlap;
// a very short caption is held up to minSec when the next one allows.
export function groupWords(words, { maxChars = GROUP_DEFAULTS.maxChars, maxSec = GROUP_DEFAULTS.maxSec, pauseSec = GROUP_DEFAULTS.pauseSec, minSec = GROUP_DEFAULTS.minSec, join = a => a.join(' '), withWords = false } = {}) {
  if (!Number.isInteger(maxChars) || maxChars < 5 || maxChars > 200) throw new Error('maxChars must be a whole number from 5 to 200');
  if (!(maxSec >= 0.5 && maxSec <= 30)) throw new Error('maxSec must be from 0.5 to 30 seconds');
  const maxUs = maxSec * US, pauseUs = pauseSec * US, caps = [];
  let cur = null;
  const flush = () => { if (cur) { caps.push({ startUs: cur.startUs, endUs: cur.endUs, text: join(cur.words), ...(withWords && { items: cur.items }) }); cur = null; } };
  for (const w of words) {
    if (cur) {
      const joined = clen(join([...cur.words, w.text]));
      if (w.startUs - cur.endUs >= pauseUs || joined > maxChars || w.endUs - cur.startUs > maxUs) flush();
    }
    if (!cur) cur = { startUs: w.startUs, endUs: w.endUs, words: [w.text], items: [w] };
    else { cur.words.push(w.text); cur.items.push(w); cur.endUs = Math.max(cur.endUs, w.endUs); }
    const len = clen(join(cur.words));
    if (SENTENCE_END.test(w.text) || (SOFT_END.test(w.text) && len >= maxChars / 2)) flush();
  }
  flush();
  return caps.map((c, i) => {
    const next = caps[i + 1];
    let end = c.endUs;
    if (end - c.startUs < minSec * US) end = Math.min(c.startUs + minSec * US, next ? next.startUs : Infinity);
    if (next && end > next.startUs) end = next.startUs;
    return { startUs: c.startUs, durUs: Math.max(1, Math.round(end - c.startUs)), text: c.text, ...(withWords && { items: c.items }) };
  });
}

// ---- word by word (CC-090) ----
// Scripts written without spaces between words: no space is put between two of their characters.
const NO_SPACE = '[\\p{sc=Han}\\p{sc=Hiragana}\\p{sc=Katakana}\\p{sc=Thai}\\p{sc=Lao}\\p{sc=Khmer}\\p{sc=Myanmar}\\u3000-\\u303f\\uff01-\\uff60ー]';
const ENDS_NO_SPACE = new RegExp(`${NO_SPACE}\\p{M}*$`, 'u'), STARTS_NO_SPACE = new RegExp(`^${NO_SPACE}`, 'u');
const gapBetween = (a, b) => (ENDS_NO_SPACE.test(a) && STARTS_NO_SPACE.test(b) ? '' : ' ');
export const joinWords = list => list.reduce((s, w, i) => (i ? s + gapBetween(list[i - 1], w) + w : w), '');
export const WORD_MIN_US = 100000, LINE_GAP_US = 200000;

// words (timeline µs, one clip) -> one caption per word. mode "word": the text is the word; mode "highlight": the text is the whole
// line and `range` ([start, end) in code points, on grapheme edges) is the current word. Lines are those of groupWords. Within a line
// each caption ends exactly where the next begins, and a gap under LINE_GAP_US between lines is closed, so nothing flickers. A word
// lasts at least one frame and WORD_MIN_US (less only when the clip has no room), so a later word can start a little after it was heard.
// -> { cues: [{ startUs, durUs, text, range? }], lines }
export function wordCues(words, { mode, fps = 30, endUs = Infinity, maxChars, maxSec } = {}) {
  const list = [];
  for (const w of words) {
    const prev = list[list.length - 1];
    if (prev && /^\p{M}/u.test(w.text)) { prev.text += w.text; prev.endUs = Math.max(prev.endUs, w.endUs); }   // a split-off accent or vowel mark
    else list.push({ ...w });
  }
  const n = list.length, first = n ? list.reduce((a, w) => Math.min(a, w.startUs), Infinity) : 0;   // the earliest, should they come out of order
  const step = Math.max(1, Math.min(Math.max(Math.ceil(US / (fps > 0 ? fps : 30)), WORD_MIN_US), Math.floor((endUs - first) / n)));
  for (let i = 1; i < n; i++) list[i].startUs = Math.max(list[i].startUs, list[i - 1].startUs + step);
  for (let i = n - 1, limit = endUs; i >= 0; i--) limit = list[i].startUs = Math.max(first + i * step, Math.min(list[i].startUs, limit - step));
  for (const w of list) w.endUs = Math.max(w.startUs + step, Math.min(w.endUs, endUs));
  const lines = groupWords(list, { maxChars, maxSec, join: joinWords, withWords: true });
  const cues = [];
  lines.forEach((line, li) => {
    const next = lines[li + 1];
    let lineEnd = line.startUs + line.durUs;
    if (next && next.startUs - lineEnd < LINE_GAP_US) lineEnd = next.startUs;
    lineEnd = Math.max(line.items.at(-1).startUs + step, Math.min(lineEnd, endUs));   // the hold of a short line never passes the end of the clip
    const edges = mode === 'highlight' ? [...graphemeEdges(line.text)] : null;
    let at = 0;
    line.items.forEach((w, i) => {
      const startUs = w.startUs, stop = i + 1 < line.items.length ? line.items[i + 1].startUs : lineEnd;
      const cue = { startUs, durUs: Math.max(1, stop - startUs), text: mode === 'highlight' ? line.text : w.text };
      if (edges) {
        if (i) at += clen(gapBetween(line.items[i - 1].text, w.text));
        const a = at, b = at += clen(w.text);
        cue.range = [edges.findLast(x => x <= a), edges.find(x => x >= b)];
      }
      cues.push(cue);
    });
  });
  return { cues, lines: lines.length };
}

// ---- the whole job for one clip ----
// -> { words (timeline µs), model, language, dropped, outside }
export async function transcribeClip(clip, { language, model } = {}) {
  const r = await transcribeRange(clip.file, clip.srcStartUs, clip.srcDurUs, { language, model });
  const m = mapWords(r.words, clip);
  return { words: m.words, model: r.model, language: r.language, dropped: r.dropped, outside: m.outside, timingNote: r.timingNote };
}
