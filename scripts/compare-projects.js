#!/usr/bin/env node
// Read-only structural diff of two CapCut projects' timeline JSON (CC-007).
// Usage: node scripts/compare-projects.js <before> <after> [--max N] [--full] [--timeline NAME_OR_ID] [--all-ids]
// Each of <before>/<after> is a draft name (looked up in the CapCut drafts folder, or CAPCUT_DRAFTS_DIR) or a path to a draft folder
// (anything containing a path separator or starting with a dot is taken as a path).
// Never writes anything and never touches CapCut: it only reads the timeline file.
import fs from 'node:fs';
import path from 'node:path';
import { CapCutDraft, DRAFTS_DIR, contentFile } from '../src/core.js';

const UUID = /^[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/;
// Volatile fields are counted, not listed. They match only at these places: times anywhere, the rest at the top level of the file.
const TIMES = new Set(['create_time', 'update_time', 'createtime', 'updatetime', 'tm_draft_create', 'tm_draft_modified', 'tm_draft_removed', 'tm_duration', 'draft_create_time']);
const ROOT_VOLATILE = new Set(['version', 'platform', 'last_modified_platform', 'app_version', 'draft_root_path', 'draft_fold_path', 'draft_removable_storage_device', 'draft_materials_copy_info']);
const isVolatile = (p, k) => TIMES.has(k) || (p === '' && ROOT_VOLATILE.has(k)) || ((k === 'path' || k === 'media_path') && /^materials\./.test(p));
const ID_KEYS = ['id', 'material_id', 'segment_id', 'key'];
const short = s => (UUID.test(s) ? s.slice(0, 8) : s);
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const isObj = v => v && typeof v === 'object';

function readJson(f) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { throw new Error(`cannot read ${f}: ${e.message}`); }
}
export function readProject(arg, timeline) {
  if (arg.includes('/') || arg.includes(path.sep) || arg.startsWith('.')) {
    const dir = path.resolve(arg), f = contentFile(dir);
    if (!f) throw new Error(`no timeline file in ${path.basename(dir)}`);
    if (timeline) throw new Error('--timeline only works with a draft name, not a path');
    return readJson(f);
  }
  const dir = path.join(DRAFTS_DIR, arg);
  try {
    const real = fs.realpathSync(dir), base = fs.realpathSync(DRAFTS_DIR);
    if (real !== base && !real.startsWith(base + path.sep)) throw new Error(`draft ${arg} resolves outside the drafts folder; pass its path instead`);
  } catch (e) { if (/outside the drafts/.test(e.message)) throw e; }
  const d = new CapCutDraft(arg, timeline);
  try { return JSON.parse(d.raw); } catch (e) { throw new Error(`cannot read ${d.cPath}: ${e.message}`); }
}

function scalar(v, n, full) {
  if (typeof v === 'string') return JSON.stringify(full ? short(v) : clip(short(v), n));
  return String(v);
}
// lines describing a whole added or removed value, indented; capped per item unless full
function dump(v, full, lineCap = 40, strCap = 60) {
  const out = [];
  const go = (x, ind, label) => {
    if (out.length > lineCap && !full) return;
    const pre = `${'  '.repeat(ind)}${label}`;
    if (Array.isArray(x)) {
      if (!x.length) { out.push(`${pre}[]`); return; }
      if (x.every(e => !isObj(e)) && (x.length <= 12 || full)) { out.push(`${pre}[${x.map(e => scalar(e, strCap, full)).join(', ')}]`); return; }
      out.push(`${pre}[${x.length} items]`);
      const shown = full ? x.length : Math.min(x.length, 5);
      for (let i = 0; i < shown; i++) go(x[i], ind + 1, `[${i}] `);
      if (shown < x.length) out.push(`${'  '.repeat(ind + 1)}... ${x.length - shown} more items`);
    } else if (isObj(x)) {
      const ks = Object.keys(x);
      if (!ks.length) { out.push(`${pre}{}`); return; }
      out.push(`${pre}{`);
      for (const k of ks) go(x[k], ind + 1, `${k}: `);
      out.push(`${'  '.repeat(ind)}}`);
    } else out.push(`${pre}${scalar(x, strCap, full)}`);
  };
  go(v, 1, '');
  if (!full && out.length > lineCap) { const n = out.length - lineCap; out.length = lineCap; out.push(`  ... ${n} more lines (use --full)`); }
  return out;
}
const brief = v => (Array.isArray(v) ? `[${v.length} items]` : isObj(v) ? `{${Object.keys(v).length} keys}` : scalar(v, 48, false));

// the id key shared by every element of an array of objects, if the elements are unique under it
function idKeyOf(arr) {
  if (!arr.length || !arr.every(e => isObj(e) && !Array.isArray(e))) return null;
  for (const k of ID_KEYS) {
    if (arr.every(e => typeof e[k] === 'string' && e[k] !== '') && new Set(arr.map(e => e[k])).size === arr.length) return k;
  }
  return null;
}
function longestIncreasing(seq) {   // indices (into seq) of one longest increasing subsequence
  const tails = [], prev = new Array(seq.length).fill(-1), at = [];
  seq.forEach((x, i) => {
    let lo = 0, hi = tails.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (seq[tails[m]] < x) lo = m + 1; else hi = m; }
    if (lo > 0) prev[i] = tails[lo - 1];
    tails[lo] = i; at[lo] = i;
  });
  const res = new Set();
  for (let i = tails.length ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) res.add(i);
  return res;
}

export function diffProjects(a, b, { allIds = false, full = false } = {}) {
  // pass 1: learn which fresh ids replace which (an `id` that differs between paired objects)
  const idMap = new Map();
  const run = (collect) => {
    const items = [], ignored = {};
    const note = k => { ignored[k] = (ignored[k] || 0) + 1; };
    const push = (sign, p, head, body = []) => items.push({ sign, lines: [`${sign} ${p || '(root)'}${head ? '  ' + head : ''}`, ...body] });
    const walk = (x, y, p, key) => {
      if (isObj(x) && isObj(y) && Array.isArray(x) === Array.isArray(y)) {
        if (Array.isArray(x)) return walkArray(x, y, p);
        for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
          const q = p ? `${p}.${k}` : k;
          if (isVolatile(p, k)) { if (JSON.stringify(x[k]) !== JSON.stringify(y[k])) note(k); continue; }
          if (!(k in x)) push('+', q, '', dump(y[k], full));
          else if (!(k in y)) push('-', q, '', dump(x[k], full));
          else walk(x[k], y[k], q, k);
        }
        return;
      }
      if (x === y) return;
      if (typeof x === 'string' && typeof y === 'string' && UUID.test(x) && UUID.test(y) && !allIds) {
        if (key === 'id') { if (collect) idMap.set(x, y); note('ids renamed'); return; }
        if (!collect && idMap.get(x) === y) return;   // a reference that follows a renamed id
      }
      if (collect) return;
      push('~', p, `${brief(x)} -> ${brief(y)}`);
    };
    const walkArray = (x, y, p) => {
      const kx = idKeyOf(x), ky = idKeyOf(y), k = kx && kx === ky ? kx : null;
      if (k) {
        const mx = new Map(x.map((e, i) => [e[k], i])), my = new Map(y.map((e, i) => [e[k], i]));
        const common = [...mx.keys()].filter(id => my.has(id));
        if (common.length * 2 >= Math.min(x.length, y.length)) {
          for (const [id, i] of mx) if (!my.has(id)) push('-', `${p}[${short(id)}]`, `(was index ${i})`, dump(x[i], full));
          for (const [id, j] of my) if (!mx.has(id)) push('+', `${p}[${short(id)}]`, `(at index ${j})`, dump(y[j], full));
          const keep = longestIncreasing(common.map(id => my.get(id)));
          common.forEach((id, n) => { if (!keep.has(n)) push('>', `${p}[${short(id)}]`, `moved: index ${mx.get(id)} -> ${my.get(id)}`); });
          for (const id of common) walk(x[mx.get(id)], y[my.get(id)], `${p}[${short(id)}]`, null);
          return;
        }
      }
      const n = Math.min(x.length, y.length);
      for (let i = 0; i < n; i++) walk(x[i], y[i], `${p}[${i}]`, null);
      for (let i = n; i < y.length; i++) push('+', `${p}[${i}]`, '', dump(y[i], full));
      for (let i = n; i < x.length; i++) push('-', `${p}[${i}]`, '', dump(x[i], full));
    };
    walk(a, b, '', null);
    return { items, ignored };
  };
  run(true);
  const { items, ignored } = run(false);
  const rank = { '-': 0, '+': 1, '>': 2, '~': 3 };
  items.sort((p, q) => rank[p.sign] - rank[q.sign]);   // stable: removals and additions come before changes
  const counts = { '+': 0, '-': 0, '~': 0, '>': 0 };
  for (const it of items) counts[it.sign]++;
  return { items, counts, ignored };
}

export function render(res, max = 200) {
  const out = [], { counts } = res;
  if (!res.items.length) out.push('No structural differences (ignoring ids, times and paths).');
  else {
    out.push(`${res.items.length} difference(s): ${counts['+']} added, ${counts['-']} removed, ${counts['~']} changed, ${counts['>']} moved  (+ added, - removed, ~ changed, > moved)`);
    // removals and additions are never cut by --max (each is capped on its own); only moves and changes are
    let used = 0, shown = 0;
    for (const it of res.items) {
      const must = it.sign === '+' || it.sign === '-';
      if (!must && shown > 0 && used + it.lines.length > max) break;
      out.push(...it.lines); used += it.lines.length; shown++;
    }
    if (shown < res.items.length) out.push(`... ${res.items.length - shown} more difference(s) not shown (raise --max or use --full; removals and additions are always shown)`);
  }
  const ig = Object.entries(res.ignored);
  if (ig.length) out.push(`ignored volatile fields that differ: ${ig.map(([k, n]) => `${k} x${n}`).join(', ')}`);
  return out.join('\n');
}

function main(argv) {
  const pos = [], o = { max: 200, timeline: undefined, allIds: false, full: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--max') o.max = Math.max(1, parseInt(argv[++i], 10) || 200);
    else if (argv[i] === '--timeline') o.timeline = argv[++i];
    else if (argv[i] === '--all-ids') o.allIds = true;
    else if (argv[i] === '--full') o.full = true;
    else pos.push(argv[i]);
  }
  if (pos.length !== 2) { console.error('usage: compare-projects.js <before> <after> [--max N] [--full] [--timeline NAME_OR_ID] [--all-ids]'); return 2; }
  const [a, b] = pos.map(p => readProject(p, o.timeline));
  console.log(render(diffProjects(a, b, o), o.full ? Infinity : o.max));
  return 0;
}
if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 1; }
}
