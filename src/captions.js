// SRT captions (CC-088): read a .srt file into cues, wrap lines, write cues back as .srt. Nothing here touches a project.
// All times are integer microseconds (the project's unit); an SRT time has whole milliseconds, so no float is ever involved.
// A file is only ever read as text and parsed: nothing in it is executed, opened or followed.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { DRAFTS_DIR } from './core.js';

export const MAX_SRT_BYTES = 2 * 1024 * 1024, MAX_CUES = 3000, MAX_CUE_CHARS = 2000, MAX_LANES = 4, MAX_PROBLEMS = 20, MAX_REPORTED = 50;
const MAX_HOURS = 99;
const US_PER_MS = 1000;

// ---- files ----
const isInside = (a, b) => { const r = path.relative(b, a); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
function checkSrtPath(file, what) {
  if (typeof file !== 'string' || !file) throw new Error(`${what} must be a path`);
  if (file.includes('\0')) throw new Error(`${what} contains a NUL character`);
  if (!path.isAbsolute(file)) throw new Error(`${what} must be an absolute path: ${file}`);
  if (path.extname(file).toLowerCase() !== '.srt') throw new Error(`${what} must end in .srt: ${file}`);
}
// the real place of a path whose last parts may not exist yet (nearest existing parent resolved)
function realPlace(p) {
  let real = p, rest = '';
  for (;;) { try { return path.join(fs.realpathSync(real), rest); } catch { const up = path.dirname(real); if (up === real) return p; rest = path.join(path.basename(real), rest); real = up; } }
}
const inCapCut = p => {
  let realDrafts = path.resolve(DRAFTS_DIR); try { realDrafts = fs.realpathSync(realDrafts); } catch {}
  return p.split(/[\\/]/).some(x => /^(capcut|com\.lveditor\.draft)$/i.test(x)) || isInside(p, path.resolve(DRAFTS_DIR)) || isInside(p, realDrafts);
};

// Read a .srt file: a regular file (a link is refused), at most MAX_SRT_BYTES, valid UTF-8 (a BOM is dropped).
export function readSrtFile(file) {
  checkSrtPath(file, 'file');
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)); }
  catch (e) {
    if (e.code === 'ENOENT') throw new Error(`file not found: ${file}`);
    if (e.code === 'ELOOP') throw new Error(`file is a link; give the real path of the .srt file: ${file}`);
    throw new Error(`cannot read ${file}: ${e.code || e.message}`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`not a regular file: ${file}`);
    if (st.size > MAX_SRT_BYTES) throw new Error(`file is too large (${st.size} bytes; the limit is ${MAX_SRT_BYTES}). Split it into parts`);
    const buf = Buffer.alloc(st.size); let n = 0;
    while (n < st.size) { const r = fs.readSync(fd, buf, n, st.size - n, n); if (!r) break; n += r; }
    return decodeSrt(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
}
export function decodeSrt(buf) {
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) throw new Error('the file is UTF-16; save it as UTF-8 first');
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(buf); }   // the decoder drops a leading BOM
  catch { throw new Error('the file is not valid UTF-8 (save it as UTF-8 first)'); }
}

// ---- parse ----
const TIME = /^(\d{1,2}):([0-5]\d):([0-5]\d)[,.](\d{3})$/;
function parseTime(s) {
  const m = TIME.exec(s);
  if (!m) return null;
  if (+m[1] > MAX_HOURS) return null;
  return ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1e6 + +m[4] * US_PER_MS;
}
// <i>, </b>, <font color="..">, and {\an8}-style codes are removed; "<3" and "a < b" are not tags and stay
const TAG = /<\/?[A-Za-z][^<>\n]*>|\{\\[^{}\n]*\}/g;

// text -> { cues: [{ number, line, startUs, endUs, text }], skipped: [{ cue, line, reason }], problems: [{ line, problem }] }
// problems are things that make the file unreadable (a bad time line); skipped are readable cues that are not usable.
export function parseSrt(text) {
  const lines = text.replace(/^﻿/, '').split(/\r\n|\r|\n/);
  const cues = [], skipped = [], problems = [];
  let i = 0, blocks = 0;
  const problem = (line, p) => { problems.push({ line, problem: p }); };
  while (i < lines.length) {
    if (lines[i].trim() === '') { i++; continue; }
    blocks++;
    let number = null;
    if (/^\s*\d+\s*$/.test(lines[i]) && i + 1 < lines.length && lines[i + 1].includes('-->')) { number = lines[i].trim(); i++; }
    const head = lines[i], headLine = i + 1;
    i++;
    const body = [];
    while (i < lines.length && lines[i].trim() !== '') body.push(lines[i++]);
    const label = number ?? `#${blocks}`;
    const arrow = head.indexOf('-->');
    if (arrow < 0) { problem(headLine, `expected a time line like 00:00:01,000 --> 00:00:02,500, found: ${JSON.stringify(head.slice(0, 40))}`); continue; }
    const a = head.slice(0, arrow).trim(), rest = head.slice(arrow + 3).trim().split(/\s+/)[0] || '';   // text after the end time (positions) is ignored
    const s = parseTime(a), e = parseTime(rest);
    if (s == null || e == null) { problem(headLine, `invalid time ${JSON.stringify((s == null ? a : rest).slice(0, 30))}: use HH:MM:SS,mmm (hours up to ${MAX_HOURS}, exactly 3 digits of milliseconds)`); continue; }
    const txt = body.map(l => l.replace(TAG, '').replace(/\s+$/, '')).join('\n').replace(/^\n+|\n+$/g, '').replace(/\n{2,}/g, '\n');
    if (e <= s) { skipped.push({ cue: label, line: headLine, reason: e === s ? 'zero length (start equals end)' : 'ends before it starts' }); continue; }
    if (txt === '' || /^\s+$/.test(txt)) { skipped.push({ cue: label, line: headLine, reason: 'no text' }); continue; }
    if (txt.includes('\0')) { skipped.push({ cue: label, line: headLine, reason: 'contains a NUL character' }); continue; }
    if (Array.from(txt).length > MAX_CUE_CHARS) { skipped.push({ cue: label, line: headLine, reason: `text is longer than ${MAX_CUE_CHARS} characters` }); continue; }
    cues.push({ number: label, line: headLine, startUs: s, endUs: e, text: txt });
    if (cues.length > MAX_CUES) throw new Error(`more than ${MAX_CUES} captions; split the file into parts`);
  }
  return { cues, skipped, problems };
}

// ---- wrap ----
const seg = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
const graphemes = s => seg ? Array.from(seg.segment(s), x => x.segment) : Array.from(s);
const glen = s => graphemes(s).length;
// Break each line of `text` at spaces so that no line is longer than `max` visible characters; a single word longer than
// that is cut at a character boundary (a whole emoji, with its joiners and modifiers, is never split). Existing line breaks stay.
export function wrapText(text, max) {
  if (!Number.isInteger(max) || max < 5 || max > 200) throw new Error('maxLineChars must be a whole number from 5 to 200');
  return text.split('\n').map(line => {
    if (glen(line) <= max) return line;
    const out = []; let cur = '', curLen = 0;
    for (const w of line.split(/[ \t]+/).filter(Boolean)) {
      let g = graphemes(w), wl = g.length;
      while (wl > max) {   // too long for a line of its own
        if (curLen) { out.push(cur); cur = ''; curLen = 0; }
        out.push(g.slice(0, max).join('')); g = g.slice(max); wl = g.length;
      }
      const piece = g.join('');
      if (!curLen) { cur = piece; curLen = wl; }
      else if (curLen + 1 + wl <= max) { cur += ' ' + piece; curLen += 1 + wl; }
      else { out.push(cur); cur = piece; curLen = wl; }
    }
    if (curLen) out.push(cur);
    return out.join('\n');
  }).join('\n');
}

// ---- format ----
export function formatTime(us) {
  const ms = Math.round(us / US_PER_MS);
  if (!(ms >= 0)) throw new Error('a caption starts before 0');
  const h = Math.floor(ms / 3600000);
  if (h > MAX_HOURS) throw new Error(`a caption is past ${MAX_HOURS} hours, which SRT readers do not accept`);
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
}
// cues: [{ startUs, durUs, text }], in order. A line break inside a caption stays; empty lines inside one cannot be written (they end a cue in SRT) and are dropped.
export function formatSrt(cues) {
  return cues.map((c, i) => {
    const start = Math.round(c.startUs / US_PER_MS), end = Math.max(start + 1, Math.round((c.startUs + c.durUs) / US_PER_MS));   // a clip under 0.5 ms still gets 1 ms
    return `${i + 1}\n${formatTime(start * US_PER_MS)} --> ${formatTime(end * US_PER_MS)}\n${c.text}\n`;
  }).join('\n');
}
export function cleanForSrt(text) {
  return text.replace(/\0/g, '').replace(/\r\n|[\r\u2028\u2029]/g, '\n').split('\n').map(l => l.replace(/\s+$/, '')).filter(l => l.trim() !== '').join('\n');
}

// Write an .srt file: absolute, .srt, not a link, not inside CapCut's folders, never replacing a file unless overwrite is true.
// The data goes to a temporary file in the same folder first; it then appears under its name in one step.
export function writeSrtFile(file, data, { overwrite = false } = {}) {
  checkSrtPath(file, 'file');
  const dir = path.dirname(file), real = realPlace(dir);
  if (inCapCut(path.resolve(file)) || inCapCut(path.join(real, path.basename(file)))) throw new Error(`the file must not be inside CapCut's folders: ${file}`);
  let st = null; try { st = fs.lstatSync(file); } catch (e) { if (e.code !== 'ENOENT') throw new Error(`cannot check ${file}: ${e.code || e.message}`); }
  if (st && st.isSymbolicLink()) throw new Error(`the file is a link, which is not followed; give a real path: ${file}`);
  if (st && !st.isFile()) throw new Error(`not a regular file: ${file}`);
  if (st && !overwrite) throw new Error(`the file already exists: ${file}. Use overwrite: true to replace it`);
  let dst; try { dst = fs.statSync(dir); } catch { throw new Error(`the folder does not exist: ${dir}`); }
  if (!dst.isDirectory()) throw new Error(`not a folder: ${dir}`);
  const tmp = path.join(dir, `.${path.basename(file)}.${crypto.randomBytes(6).toString('hex')}.mcptmp`);
  fs.writeFileSync(tmp, data, { flag: 'wx', mode: 0o644 });
  try {
    if (overwrite) fs.renameSync(tmp, file);   // replaces the name itself (a link would be replaced, not followed; links are refused above)
    else { fs.linkSync(tmp, file); fs.unlinkSync(tmp); }   // fails if the name appeared meanwhile
  } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw new Error(`could not write ${file}: ${e.code === 'EEXIST' ? 'the file already exists' : (e.code || e.message)}`); }
  return { bytes: Buffer.byteLength(data) };
}
