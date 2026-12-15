// Runs the real MCP server against a temporary drafts folder, with CapCut's running state faked.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CONTENT_NAME, makeMedia, sampleContent, timelineCopies, writeProject } from './fixtures.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SERVER = path.join(here, '../../src/server.js');
const FAKE_SYSTEM = new URL('./fake-system.js', import.meta.url).href;

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-mcp-test-')));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
export const media = makeMedia(path.join(root, 'media'));
let count = 0;

export async function connect(t, { args = [], env }) {
  const client = new Client({ name: 'tests', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [...args, SERVER], env, stderr: 'ignore' }));
  t.after(() => client.close());
  const raw = async (tool, a = {}) => {
    const r = await client.callTool({ name: `capcut_${tool}`, arguments: a });
    return { failed: !!r.isError, text: r.content[0].text };
  };
  return {
    client,
    // run a tool that should work, and return its result
    async call(tool, a) { const r = await raw(tool, a); assert.equal(r.failed, false, `${tool}: ${r.text}`); return JSON.parse(r.text); },
    // run a tool that should be refused, with a message matching `pattern`
    async refuses(tool, a, pattern) { const r = await raw(tool, a); assert.equal(r.failed, true, `${tool} should have been refused, got: ${r.text}`); assert.match(r.text, pattern); },
  };
}

// A drafts folder holding the project "Sample", and a server pointed at it.
export async function setup(t, { style = 'mac', copies, locked, templateDraft = 'None', pathEnv = process.env.PATH, env: extraEnv = {} } = {}) {
  const home = path.join(root, `world-${++count}`), drafts = path.join(home, 'drafts'), stateFile = path.join(home, 'capcut-state');
  fs.mkdirSync(drafts, { recursive: true });
  const dir = (name = 'Sample') => path.join(drafts, name);
  const main = CONTENT_NAME[style];
  const add = (name, content, opts) => writeProject(dir(name), content, { style, ...opts });
  const setCapCut = state => fs.writeFileSync(stateFile, state);
  setCapCut('closed');
  add('Sample', sampleContent(media), { copies, locked });
  const server = await connect(t, {
    args: ['--import', FAKE_SYSTEM],
    // HOME is redirected too, so a mistake here can never reach the real CapCut folder
    env: { PATH: pathEnv, HOME: home, USERPROFILE: home, CAPCUT_DRAFTS_DIR: drafts, CAPCUT_TEMPLATE_DRAFT: templateDraft,
      TEST_PLATFORM: style === 'mac' ? 'darwin' : 'win32', TEST_CAPCUT_STATE: stateFile, ...extraEnv },
  });
  const file = (rel, name) => path.join(dir(name), rel);
  const w = {
    ...server, style, drafts, dir, file, add, setCapCut,
    mainFile: name => file(main, name),
    content: name => JSON.parse(fs.readFileSync(file(main, name), 'utf8')),
    meta: name => JSON.parse(fs.readFileSync(file('draft_meta_info.json', name), 'utf8')),
    // every file under the drafts folder: relative path -> contents
    disk: () => Object.fromEntries(fs.readdirSync(drafts, { recursive: true }).filter(f => fs.statSync(path.join(drafts, f)).isFile()).sort().map(f => [f, fs.readFileSync(path.join(drafts, f), 'utf8')])),
    // save, check everything the save promises about files, and return the saved timeline
    async save(args = {}) {
      const before = w.disk();
      const result = await w.call('save', { draft: 'Sample', ...args });
      const after = w.disk();
      const targets = timelineCopies(style, { copies }).map(f => path.join('Sample', f));
      const backup = path.relative(drafts, result.backup), metaFile = path.join('Sample', 'draft_meta_info.json');
      for (const f of targets) assert.equal(after[f], after[targets[0]], `${f} is out of sync after saving`);
      assert.equal(result.filesWritten, targets.length);
      assert.equal(after[backup], before[targets[0]], 'the backup should hold the timeline as it was');
      assert.deepEqual(Object.keys(after).sort(), [...Object.keys(before), backup].sort(), 'saving should add only the backup');
      for (const f of Object.keys(before)) if (!targets.includes(f) && f !== metaFile) assert.equal(after[f], before[f], `${f} should not change`);
      const saved = w.content();
      assert.deepEqual(w.meta(), { ...JSON.parse(before[metaFile]), tm_duration: saved.duration });
      return saved;
    },
  };
  return w;
}

export const segmentsOf = content => content.tracks.flatMap(tr => tr.segments);
export const findSegment = (content, id) => segmentsOf(content).find(s => s.id === id);
export const findMaterial = (content, id) => Object.values(content.materials).flat().find(m => m.id === id);
