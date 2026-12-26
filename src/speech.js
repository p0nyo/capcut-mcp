// Text-to-speech (CC-125), all local: macOS's own `say` makes the speech, ffmpeg turns it into a WAV in the project's
// Resources/mcp_speech folder, core.js (speak) puts it on an audio track. No download, no voice is installed, nothing is sent anywhere.
//
// Safety: `say` is run with a fixed list of arguments (no shell). The text is never an argument: it goes through a temporary file
// (-f), so it cannot look like an option. The voice must be one that `say -v ?` lists. Embedded speech commands ([[ ... ]]) in the
// text are broken up so they are read aloud instead of changing the voice. Every run has a timeout.
// CAPCUT_SAY_BIN (an absolute path) replaces /usr/bin/say; the tests use it for a stub.
// UNVERIFIED: that CapCut plays these WAVs from the project's Resources folder; how `say` voices sound outside this machine.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';
import { SAFE_INPUT } from './ffsafe.js';

export const SPEECH = {
  dir: 'mcp_speech',
  maxChars: 20000,            // one text
  maxLineChars: 5000,         // one caption
  maxLines: 300,              // captions per call
  maxTotalChars: 60000,
  rateMin: 80, rateMax: 400,  // words per minute (say -r)
  fitMax: 1.5,                // the most a line may be sped up
  tolSec: 0.02,               // overrun below this is not reported
  spareBytes: 500e6,
  sayMs: 120000, ffMs: 60000,
  minLevelDb: -55,            // a rendered file whose loudest sample is below this is silent
  maxLanes: 4,
};
const FILLER = /\b(the|and|is|are|to|of|you|that|this|with|for)\b/i;

export const sayBin = () => {
  const own = process.env.CAPCUT_SAY_BIN;
  return own && path.isAbsolute(own) ? own : '/usr/bin/say';
};
const missing = () => new Error('text-to-speech needs the `say` command that comes with macOS; it was not found on this computer, so nothing was changed');

// [{ name, lang, sample }] of the voices installed here
export function listVoices() {
  const r = spawnSync(sayBin(), ['-v', '?'], { shell: false, timeout: 15000, maxBuffer: 1 << 22, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (r.error) throw r.error.code === 'ENOENT' ? missing() : new Error(`could not list the voices (${r.error.code || r.error.message})`);
  if (r.status !== 0) throw new Error('could not list the voices (`say -v ?` failed)');
  const out = r.stdout || '';
  const voices = [];
  for (const line of out.split('\n')) {
    const m = /^(.+?)\s{2,}([A-Za-z]{2,3}[_-][A-Za-z0-9]+)\s*(?:#\s*(.*))?$/.exec(line.trimEnd());
    if (m) voices.push({ name: m[1].trim(), lang: m[2], sample: (m[3] || '').trim() });
  }
  if (!voices.length) throw new Error('`say` lists no voices, so nothing can be spoken; nothing was changed');
  return voices;
}

// the voice (as listed) that `name` means, or an error; undefined = the system's default voice
export function chooseVoice(voices, name) {
  if (name === undefined || name === null || name === '') return undefined;
  if (typeof name !== 'string' || name.length > 100) throw new Error('voice must be the name of an installed voice');
  const v = voices.find(x => x.name === name) || voices.find(x => x.name.toLowerCase() === name.toLowerCase());
  if (!v) throw new Error(`unknown voice "${name.slice(0, 60)}"; installed voices: ${voices.slice(0, 40).map(x => x.name).join(', ')}${voices.length > 40 ? ', ...' : ''}; nothing was changed`);
  return v;
}

// text a voice can read: no emoji, controls or embedded speech commands; whitespace (and line breaks) become single spaces
const code = (...n) => String.fromCodePoint(...n);
// zero-width joiner, variation selectors, skin tones, tag characters (parts of emoji); line and paragraph separators
const EMOJI = new RegExp(`[\\p{Extended_Pictographic}${code(0x200d, 0xfe0e, 0xfe0f)}\\u{1f3fb}-\\u{1f3ff}\\u{e0020}-\\u{e007f}]`, 'gu');
const CONTROL = new RegExp(`[\\p{Cc}${code(0x2028, 0x2029)}]`, 'gu');
export function cleanSpeech(text) {
  return String(text ?? '').replace(EMOJI, '').replace(/\[\[/g, '[ [').replace(/\]\]/g, '] ]').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
}

// a warning when the voice's language does not fit the text, else undefined
export function languageWarning(voice, text) {
  if (!voice) return undefined;
  const english = /^en[_-]/i.test(voice.lang);
  const letters = [...text].filter(c => /\p{L}/u.test(c));
  if (!letters.length) return undefined;
  const ascii = letters.filter(c => /[A-Za-z]/.test(c)).length / letters.length;
  if (!english && ascii === 1 && FILLER.test(text)) return `the voice ${voice.name} speaks ${voice.lang}, but the text looks English; it will sound wrong. Pick an English voice (en_US, en_GB, ...)`;
  if (english && ascii < 0.5) return `the voice ${voice.name} speaks ${voice.lang}, but most of the text is not in the Latin alphabet; it may be skipped or spelled out. Pick a voice for that language`;
  return undefined;
}

const lstat = f => { try { return fs.lstatSync(f); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
// <project>/Resources/mcp_speech must be real folders inside the project: a link would send the files somewhere else
export function assertOwnFolder(projectDir) {
  let at = projectDir;
  for (const name of ['Resources', SPEECH.dir]) {
    at = path.join(at, name);
    const st = lstat(at);
    if (!st) return;
    if (st.isSymbolicLink() || !st.isDirectory() || fs.realpathSync(at) !== path.join(fs.realpathSync(path.dirname(at)), name)) {
      throw new Error(`${at} is a link or not a folder, so nothing is written there; nothing was changed`);
    }
  }
}

const ffmpeg = args => {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-nostdin', ...args], { shell: false, timeout: SPEECH.ffMs, encoding: 'utf8', maxBuffer: 1 << 22 });
  if (r.error) throw r.error.code === 'ENOENT' ? new Error('ffmpeg is not installed; install it first') : new Error(`ffmpeg failed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`ffmpeg could not convert the speech: ${(r.stderr || '').trim().split('\n').pop().slice(0, 200)}`);
};
export function probeSec(file) {
  const v = parseFloat(execFileSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', `file:${file}`], { timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim());
  if (!(v > 0)) throw new Error('the speech file has no length');
  return v;
}
// { meanDb, maxDb } of a file (ffmpeg volumedetect)
export function levelOf(file) {
  const r = spawnSync('ffmpeg', ['-v', 'info', '-nostdin', ...SAFE_INPUT, '-i', `file:${file}`, '-af', 'volumedetect', '-f', 'null', '-'], { shell: false, timeout: SPEECH.ffMs, encoding: 'utf8', maxBuffer: 1 << 22 });
  const num = k => { const m = new RegExp(`${k}: (-?[\\d.]+|-inf) dB`).exec(r.stderr || ''); return m ? (m[1] === '-inf' ? -Infinity : Number(m[1])) : -Infinity; };
  return { meanDb: num('mean_volume'), maxDb: num('max_volume') };
}

// Speaks each line: [{ text, windowSec? }] -> [{ file, durSec, rawSec, fit, meanDb, maxDb }]. All or nothing: on any failure the files
// made so far (and a folder made here) are removed. A line longer than windowSec is sped up (pitch kept) by at most fitRate, never cut.
export function synthesize(lines, { projectDir, voice, rate, fitRate }) {
  assertOwnFolder(projectDir);
  const dir = path.join(projectDir, 'Resources', SPEECH.dir), made = [], madeDir = !fs.existsSync(dir);
  let at = dir; while (!fs.existsSync(at)) at = path.dirname(at);
  const fsStat = fs.statfsSync(at);
  if (fsStat.bavail * fsStat.bsize < SPEECH.spareBytes) throw new Error(`not enough disk space (${SPEECH.spareBytes / 1e6} MB must stay free); nothing was changed`);
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  let tmp;
  try {
    fs.mkdirSync(dir, { recursive: true });
    tmp = fs.mkdtempSync(path.join(dir, '.tmp-'));   // the text files and the raw speech; inside our own folder (not the system's temp folder)
    const out = [];
    lines.forEach((line, i) => {
      const txt = path.join(tmp, `t${i}.txt`), raw = path.join(tmp, `s${i}.aiff`);
      fs.writeFileSync(txt, line.text + '\n', { mode: 0o600 });
      const args = [...(voice ? ['-v', voice.name] : []), ...(rate ? ['-r', String(rate)] : []), '-o', raw, '-f', txt];
      const r = spawnSync(sayBin(), args, { shell: false, timeout: SPEECH.sayMs, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
      if (r.error) throw r.error.code === 'ENOENT' ? missing() : new Error(r.error.code === 'ETIMEDOUT' ? `\`say\` took longer than ${SPEECH.sayMs / 1000} s on line ${i + 1}` : `\`say\` failed: ${r.error.message}`);
      if (r.status !== 0) throw new Error(`\`say\` failed on line ${i + 1}: ${(r.stderr || '').trim().slice(0, 200) || `exit ${r.status}`}`);
      if (!fs.existsSync(raw) || !fs.statSync(raw).size) throw new Error(`\`say\` made no sound for line ${i + 1}`);
      let name;
      do { name = `speech-${stamp}-${crypto.randomBytes(4).toString('hex')}-${i + 1}.wav`; } while (fs.existsSync(path.join(dir, name)));
      const part = path.join(dir, `.part-${process.pid}-${name}`), final = path.join(dir, name);
      const convert = tempo => {
        fs.rmSync(part, { force: true });
        ffmpeg(['-y', ...SAFE_INPUT, '-i', `file:${raw}`, ...(tempo ? ['-af', `atempo=${tempo}`] : []), '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', '-f', 'wav', part]);
        return probeSec(part);
      };
      made.push(part);
      let rawSec = convert(0), dur = rawSec, fit = 1;
      if (fitRate > 1 && line.windowSec > 0 && rawSec > line.windowSec + SPEECH.tolSec) {
        fit = Math.min(fitRate, Math.round(rawSec / line.windowSec * 1.01 * 1000) / 1000);
        if (fit > 1) dur = convert(fit); else fit = 1;
      }
      const lv = levelOf(part);
      if (!(lv.maxDb > SPEECH.minLevelDb)) throw new Error(`the speech of line ${i + 1} is silent (loudest sample ${lv.maxDb} dB); the voice made no usable sound, so nothing was changed`);
      fs.renameSync(part, final);
      made[made.length - 1] = final;
      out.push({ file: final, durSec: dur, rawSec, fit, meanDb: lv.meanDb, maxDb: lv.maxDb });
    });
    return out;
  } catch (e) {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    discard(made, madeDir && dir);
    throw e;
  } finally { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); }
}
// remove generated files (and the folder if it was made by this run and is empty)
export function discard(files, dir) {
  for (const f of files) fs.rmSync(f, { force: true });
  if (dir) { try { fs.rmdirSync(dir); } catch {} }   // only if empty
}
