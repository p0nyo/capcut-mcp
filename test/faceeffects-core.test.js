// The CC-063 rules in src/core.js, called directly (without the server), so each layer's guard is tested on its own. Invented content only.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeMedia, sampleContent, writeProject } from './helpers/fixtures.js';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capcut-mcp-face-core-')));
process.on('exit', () => fs.rmSync(root, { recursive: true, force: true }));
const media = makeMedia(path.join(root, 'media'));
const drafts = path.join(root, 'drafts');
fs.mkdirSync(drafts);
fs.writeFileSync(path.join(root, 'state'), 'closed');
Object.assign(process.env, { CAPCUT_DRAFTS_DIR: drafts, TEST_PLATFORM: 'darwin', TEST_CAPCUT_STATE: path.join(root, 'state'), HOME: root });
await import('./helpers/fake-system.js');
const { CapCutDraft } = await import('../src/core.js');

const asset = over => ({ effectId: '7001', resourceId: '7001', name: 'Aura Outline', path: '/cache/7001/h', params: [], restricted: 'its category "Body and Face" is for AI, body or face effects', ...over });
const fresh = () => { fs.rmSync(path.join(drafts, 'Sample'), { recursive: true, force: true }); writeProject(path.join(drafts, 'Sample'), sampleContent(media), { style: 'mac' }); return new CapCutDraft('Sample'); };

describe('addEffect target (core, no server)', () => {
  test('face and body need segmentId, and take no time range', () => {
    const d = fresh();
    assert.throws(() => d.addEffect({ asset: asset(), atUs: 0, durUs: 1e6, target: 'body' }), /goes on one clip: give segmentId$/);
    assert.throws(() => d.addEffect({ asset: asset(), segmentId: 'SEG-VIDEO', atUs: 0, durUs: 1e6, target: 'face' }), /give one place/);
    assert.throws(() => d.addEffect({ asset: asset(), segmentId: 'SEG-VIDEO', target: 'torso' }), /target must be clip, face or body/);
  });
  test('the restricted warning is for an ordinary add only; a person effect says what it is instead', () => {
    const ordinary = fresh().addEffect({ asset: asset(), segmentId: 'SEG-VIDEO' });
    assert.ok(ordinary.warnings.some(x => /looks like an AI, body or face effect/.test(x)));
    assert.equal(ordinary.followsPerson, undefined);
    const person = fresh().addEffect({ asset: asset(), segmentId: 'SEG-VIDEO', target: 'body' });
    assert.ok(!person.warnings.some(x => /looks like an AI, body or face effect/.test(x)), person.warnings.join('|'));
    assert.ok(person.warnings.some(x => /UNVERIFIED \(CC-063\)/.test(x)));
    assert.deepEqual([person.target, person.followsPerson], ['body', true]);
  });
});
