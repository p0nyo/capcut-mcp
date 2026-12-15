// Download one speech model (CC-089) from the official whisper.cpp repository on Hugging Face (ggerganov/whisper.cpp), only when the
// user asks for it through capcut_install_whisper_model. Safety: HTTPS only; the file must have exactly the pinned size and the pinned
// SHA-256 (taken from the repository's own file listing, https://huggingface.co/api/models/ggerganov/whisper.cpp/tree/main, when this
// was written); it goes to a temporary file in the models folder and is renamed only after the check; at least 8 GB stay free.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import https from 'https';
import { MODEL_DIR, MODEL_NAME } from './transcribe.js';

export const MIN_FREE_BYTES = 8 * 2 ** 30, MAX_MODEL_BYTES = 2 * 2 ** 30;
export const REPO = 'ggerganov/whisper.cpp';
// name -> [size in bytes, sha256]; larger models are left out (they are slow and not needed for captions)
export const MODELS = {
  'tiny.en': [77704715, '921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f'],
  'tiny': [77691713, 'be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21'],
  'base.en': [147964211, 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002'],
  'base': [147951465, '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe'],
  'small.en': [487614201, 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d'],
  'small': [487601967, '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b'],
};
const START_HOST = 'huggingface.co';
export const hostAllowed = h => h === 'huggingface.co' || h === 'hf.co' || h.endsWith('.huggingface.co') || h.endsWith('.hf.co');   // Hugging Face's own names, incl. its download servers
const MAX_REDIRECTS = 4, IDLE_MS = 60e3, TOTAL_MS = 30 * 60e3;

export const freeBytes = dir => { const s = fs.statfsSync(dir); return s.bavail * s.bsize; };
const hashFile = f => new Promise((res, rej) => { const h = crypto.createHash('sha256'); fs.createReadStream(f).on('data', d => h.update(d)).on('end', () => res(h.digest('hex'))).on('error', rej); });

// the real HTTPS request: -> Promise<IncomingMessage> (any status)
const httpsRequest = u => new Promise((resolve, reject) => {
  const req = https.get(u, { headers: { 'user-agent': 'capcut-mcp' }, timeout: IDLE_MS }, resolve);
  req.on('timeout', () => req.destroy(new Error('the download stalled')));
  req.on('error', reject);
});
// GET url, following redirects only to HTTPS addresses on Hugging Face's own domains. -> the response (status 200).
// `request` is replaced only by tests (code), never by tool input.
export async function get(url, { request = httpsRequest, hops = 0 } = {}) {
  let u; try { u = new URL(url); } catch { throw new Error('bad download address'); }
  if (u.protocol !== 'https:' || !hostAllowed(u.hostname) || u.username || u.password) throw new Error(`refused to download from ${u.protocol}//${u.hostname}: only HTTPS on Hugging Face is allowed`);
  const res = await request(u);
  if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
    res.resume();
    if (hops >= MAX_REDIRECTS || !res.headers.location) throw new Error('too many redirects');
    let next; try { next = new URL(res.headers.location, u).toString(); } catch { throw new Error('bad redirect'); }
    return get(next, { request, hops: hops + 1 });
  }
  if (res.statusCode !== 200) { res.resume(); throw new Error(`download failed: HTTP ${res.statusCode}`); }
  return res;
}

// partial downloads are removed on exit, SIGTERM and SIGINT too
const parts = new Set();
const dropParts = () => { for (const f of parts) { try { fs.unlinkSync(f); } catch {} } parts.clear(); };
process.on('exit', dropParts);
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { dropParts(); process.exit(sig === 'SIGINT' ? 130 : 143); });

// -> { name, file, bytes, sha256, alreadyInstalled }.
export async function installModel(name = 'base.en', { dir = MODEL_DIR(), fetcher = get, models = MODELS, free = freeBytes } = {}) {
  if (typeof name !== 'string' || !MODEL_NAME.test(name) || !models[name]) throw new Error(`unknown model "${name}". Choose one of: ${Object.keys(models).join(', ')}`);
  const [size, sha] = models[name];
  if (size > MAX_MODEL_BYTES) throw new Error('model is over the size limit');
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const dst = path.join(dir, `ggml-${name}.bin`);
  try {
    const st = fs.lstatSync(dst);
    if (st.isFile() && st.size === size && await hashFile(dst) === sha) return { name, file: dst, bytes: size, sha256: sha, alreadyInstalled: true };
    throw new Error(`${dst} already exists but is not the official ${name} model; move it away first`);
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const room = free(dir);
  if (room - size < MIN_FREE_BYTES) throw new Error(`not enough free disk space: ${(room / 2 ** 30).toFixed(1)} GB free, the model needs ${(size / 2 ** 20).toFixed(0)} MB and 8 GB must stay free`);
  const tmp = path.join(dir, `.ggml-${name}.${crypto.randomBytes(6).toString('hex')}.part`);
  const url = `https://${START_HOST}/${REPO}/resolve/main/ggml-${name}.bin`;
  let fd;
  parts.add(tmp);
  try {
    const res = await fetcher(url);
    const len = Number(res.headers['content-length']);
    if (Number.isFinite(len) && len !== size) { res.destroy(); throw new Error(`the server says the file is ${len} bytes, expected ${size}`); }
    fd = fs.openSync(tmp, 'wx', 0o644);
    const hash = crypto.createHash('sha256'); let got = 0;
    const started = Date.now();
    await new Promise((resolve, reject) => {
      res.on('data', d => {
        got += d.length;
        if (got > size) { res.destroy(new Error(`the download is larger than the expected ${size} bytes`)); return; }
        if (Date.now() - started > TOTAL_MS) { res.destroy(new Error('the download took more than 30 minutes')); return; }
        hash.update(d); fs.writeSync(fd, d);
      });
      let ended = false;
      res.on('end', () => { ended = true; resolve(); }); res.on('error', reject);
      res.on('close', () => { if (!ended) reject(new Error('the download was cut off')); });
    });
    fs.closeSync(fd); fd = undefined;
    if (got !== size) throw new Error(`the download is incomplete (${got} of ${size} bytes)`);
    const digest = hash.digest('hex');
    if (digest !== sha) throw new Error(`the downloaded file does not match the official checksum (got ${digest}); it was deleted`);
    fs.linkSync(tmp, dst); fs.unlinkSync(tmp);   // fails if the name appeared meanwhile; never replaces a file
    return { name, file: dst, bytes: size, sha256: digest, alreadyInstalled: false };
  } catch (e) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  } finally { try { fs.unlinkSync(tmp); } catch {} parts.delete(tmp); }
}
