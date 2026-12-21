// Edit by transcript (CC-122). read_transcript lists the speech of one track as numbered words (ids w1, w2 ... in timeline order);
// keep_transcript keeps the chosen words and removes the rest through core.removeRanges (the cutting itself is CC-121's).
import crypto from 'crypto';

export const TRANSCRIPT = { pageWords: 300, maxPageWords: 1000, passageGapUs: 600000, padSec: 0.08, maxCached: 20, maxIds: 20000 };

// a fingerprint of the clips whose speech was read: any change to them (move, trim, split, speed, media) makes an earlier read stale
export function layoutSignature(clips) {
  return crypto.createHash('sha1').update(JSON.stringify(clips.map(c => [c.segmentId, c.trackIndex, c.file, c.srcStartUs, c.srcDurUs, c.speed, c.targetStartUs, c.targetDurUs]))).digest('hex').slice(0, 16);
}

// "w3", 3, "w5-w9", "5-9" -> sorted-as-given list of word numbers (1-based); throws on anything else
export function parseWordIds(list, count) {
  const out = [], bad = [];
  const num = t => { const m = /^w?(\d+)$/i.exec(String(t).trim()); return m ? Number(m[1]) : null; };
  for (const item of list) {
    const s = String(item).trim();
    const r = /^(w?\d+)\s*-\s*(w?\d+)$/i.exec(s);
    if (r) {
      const a = num(r[1]), b = num(r[2]);
      if (a === null || b === null || a > b || a < 1 || b > count) { bad.push(s); continue; }
      for (let i = a; i <= b; i++) out.push(i);
    } else { const n = num(s); if (n === null || n < 1 || n > count) bad.push(s); else out.push(n); }
  }
  if (bad.length) throw new Error(`unknown word id${bad.length > 1 ? 's' : ''}: ${bad.slice(0, 10).join(', ')}${bad.length > 10 ? ' ...' : ''} (this transcript has w1 to w${count}); nothing changed`);
  return out;
}

// Cuts that leave only the kept words. words: [{ startUs, endUs }] in timeline order; kept: Set of 0-based indexes.
// One cut for each run of removed words. Silence next to a kept word keeps padUs of it (never more than there is: the removed word itself is not
// padded back in); a run at the start or end of the track is cut out to the track's edge. Where there is no removed word, nothing is cut, so
// pauses between kept words that follow each other are left as they are.
export function planCuts(words, kept, { padUs, trackStartUs, trackEndUs }) {
  const cuts = [], skipped = [];
  let i = 0;
  while (i < words.length) {
    if (kept.has(i)) { i++; continue; }
    let j = i; while (j + 1 < words.length && !kept.has(j + 1)) j++;
    const first = words[i], last = words[j], prev = i > 0 ? words[i - 1] : null, next = j + 1 < words.length ? words[j + 1] : null;
    const a = prev ? Math.max(prev.endUs, Math.min(first.startUs, prev.endUs + padUs)) : trackStartUs;
    const b = next ? Math.min(next.startUs, Math.max(last.endUs, next.startUs - padUs)) : trackEndUs;
    if (b > a) cuts.push({ startUs: a, endUs: b, firstWord: i + 1, lastWord: j + 1 });
    else skipped.push({ firstWord: i + 1, lastWord: j + 1, reason: 'the kept words on both sides touch it, so there is nothing to cut' });
    i = j + 1;
  }
  return { cuts, skipped };
}

// passages: runs of words in one clip with no pause of passageGapUs or more between them
export function passagesOf(words, from, to) {
  const out = [];
  for (let k = from; k < to; k++) {
    const w = words[k], p = out[out.length - 1];
    if (p && p.segmentId === w.segmentId && w.startUs - p.endUs < TRANSCRIPT.passageGapUs) { p.endUs = Math.max(p.endUs, w.endUs); p.lastId = w.id; p.words.push(w); }
    else out.push({ segmentId: w.segmentId, firstId: w.id, lastId: w.id, startUs: w.startUs, endUs: w.endUs, words: [w] });
  }
  return out;
}

// the latest read of each project + timeline: { signature, words, trackIndex, clips, ... }
const cache = new Map();
export function remember(key, entry) { cache.delete(key); cache.set(key, entry); while (cache.size > TRANSCRIPT.maxCached) cache.delete(cache.keys().next().value); }
export const recall = key => cache.get(key);
