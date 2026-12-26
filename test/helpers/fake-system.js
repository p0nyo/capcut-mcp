// Preloaded into the server under test with `node --import`. Replaces the operating system's answer to
// "is CapCut running?" so tests don't depend on the real app. It lives outside src/ on purpose: the
// server has no setting, argument or variable of its own that turns the running-app guard off.
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const { TEST_PLATFORM, TEST_CAPCUT_STATE } = process.env;
Object.defineProperty(process, 'platform', { value: TEST_PLATFORM });

const exit = status => Object.assign(new Error(`fake exit ${status}`), { status });
const answers = {
  '/usr/bin/pgrep -x CapCut': {
    open: () => '4242\n',
    closed: () => { throw exit(1); },
    unknown: () => { throw exit(3); },
  },
  'tasklist /FI IMAGENAME eq CapCut.exe /NH': {
    open: () => 'CapCut.exe                    4242 Console                    1    512,000 K\r\n',
    closed: () => 'INFO: No tasks are running which match the specified criteria.\r\n',
  },
};

const real = cp.execFileSync;
cp.execFileSync = (cmd, args = [], opts) => {
  if (cmd === 'ffprobe' || cmd === 'ffmpeg') return real(cmd, args, opts);
  const answer = answers[[cmd, ...args].join(' ')]?.[fs.readFileSync(TEST_CAPCUT_STATE, 'utf8')];
  if (!answer) { process.stderr.write(`fake-system: no answer for ${cmd} ${args.join(' ')}\n`); process.exit(99); }
  return answer();
};
// a full disk, for the space checks
if (process.env.TEST_FREE_BYTES !== undefined) fs.statfsSync = () => ({ bavail: Number(process.env.TEST_FREE_BYTES), bsize: 1 });
syncBuiltinESMExports();

// TEST_FIXED_UUIDS="a,b,c": the first UUIDs the server makes are these (then real ones), so a test can force a collision
if (process.env.TEST_FIXED_UUIDS) {
  const crypto = await import('node:crypto');
  const queue = process.env.TEST_FIXED_UUIDS.split(',');
  const real = crypto.randomUUID;
  crypto.default.randomUUID = () => queue.shift() ?? real();
}
