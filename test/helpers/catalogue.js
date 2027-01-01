// Made-up CapCut catalogue databases (ressdk_db/<id>/rp.db), built at test time with the sqlite3 command line tool.
// Rows given as `wal` are written after a checkpoint and the files are copied while the writer is still open,
// so they exist only in the -wal file, like recent changes in a real catalogue. All names and ids are invented.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

export const SQLITE = ['/usr/bin/sqlite3', 'sqlite3'].find(c => { try { execFileSync(c, ['-version']); return true; } catch { return false; } });

const SECRET = { log_id: 'LOGID-SECRET', sign: 'SIGN-SECRET', uid: 'USER-SECRET-1', device: 'DEVICE-SECRET-1', token: 'TOKEN-SECRET' };
export const SECRETS = Object.values(SECRET);

// one asset as the server sends it, padded with account/device/url data that must never come out again
export const asset = (id, title, effectType, { vip = false, subType, md5 = 'md5' + id, extra, requirements } = {}) => ({
  common_attr: { id, ...(requirements && { requirements }), effect_id: id, effect_type: effectType, ...(subType && { sub_type: subType }), source: 1, title, md5, item_urls: [`https://cdn.invalid/${id}?token=${SECRET.token}`],
    extra: JSON.stringify({ is_vip: vip, uid: SECRET.uid, ...extra }), business_info: { json_str: JSON.stringify({ is_vip: vip, device_id: SECRET.device }) } },
  author: { name: 'Made Up', uid: SECRET.uid },
});
const wrap = data => JSON.stringify({ ret: '0', log_id: SECRET.log_id, sign: SECRET.sign, data });
export const byCategory = (kind, ...items) => ({ url: `/artist/v1/effect/get_resources_by_category_id_AAAA_${kind}_App Store`, body: wrap({ effect_item_list: items }) });
export const panel = (categoryId, categoryName, ...items) => ({ url: `/artist/v1/panel/get_panel_info_BBBB${categoryId}__App Store_get_all_resource`,
  body: wrap({ categories: [{ category_id: categoryId, category_name: categoryName }], category_resources: { [categoryId]: { effect_item_list: items } } }) });
export const songs = (...list) => ({ url: '/lv/v1/get_collection_songs_CCCC', body: wrap({ songs: list.map(([id, title, author, paid, extra]) => ({ id, web_id: `web${id}`, title, author, paid_type: paid || 'free', ...extra, preview_url: `https://cdn.invalid/p?token=${SECRET.token}` })) }) });

const lit = s => `'${String(s).replace(/'/g, "''")}'`;
const inserts = rows => rows.map((r, i) => `INSERT INTO http_cache(url, response_body, version, timestamp) VALUES (${lit(r.url)}, ${lit(r.body)}, 1, ${i});`).join('\n');

// write <catalogueDir>/<name>/rp.db (+ rp.db-wal when `wal` rows are given)
export async function writeCatalogue(catalogueDir, name, { main = [], wal = [] }) {
  const dest = path.join(catalogueDir, name), work = fs.mkdtempSync(path.join(catalogueDir, '.work-'));
  fs.mkdirSync(dest, { recursive: true });
  const db = path.join(work, 'rp.db');
  const child = spawn(SQLITE, [db], { stdio: ['pipe', 'pipe', 'inherit'] });
  const done = new Promise(resolve => child.stdout.on('data', d => String(d).includes('written') && resolve()));
  child.stdin.write(`PRAGMA journal_mode=WAL;\nPRAGMA wal_autocheckpoint=0;\nCREATE TABLE http_cache(id INTEGER PRIMARY KEY, url TEXT, response_body TEXT, version INTEGER, timestamp INTEGER);\n`
    + `${inserts(main)}\nPRAGMA wal_checkpoint(TRUNCATE);\n${inserts(wal)}\n.print written\n`);
  await done;
  fs.copyFileSync(db, path.join(dest, 'rp.db'));
  if (wal.length) fs.copyFileSync(db + '-wal', path.join(dest, 'rp.db-wal'));
  child.stdin.end();
  await new Promise(r => child.on('close', r));
  fs.rmSync(work, { recursive: true, force: true });
  return dest;
}
