// Explicit integration test. Installs the local package and dependencies in a disposable HOME.
const { install } = require('../desktop/install');
const { checkInstallation } = require('../desktop/devices');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');

async function test() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-install-'));
  const env = { HOME: home, PATH: process.env.PATH, GM_HOME: path.join(home, 'memories') };
  const options = { env, cwd: home };
  const run = (_, args, opts) => promisify(execFile)('/bin/sh', ['-c', args.at(-1)], { ...opts, ...options });
  const launch = (_, args, opts) => spawn('/bin/sh', ['-c', args.at(-1)], {
    ...opts, ...options, stdio: ['pipe','ignore','inherit'],
  });
  try {
    fs.mkdirSync(env.GM_HOME);
    const existing = path.join(env.GM_HOME, 'keep.md');
    fs.writeFileSync(existing, 'preserve');
    await install('example', launch);
    const result = await checkInstallation('example', run);
    assert(result.version);
    assert(fs.existsSync(path.join(env.GM_HOME, '.gm')));
    await assert.rejects(install('example', launch), /already exists/);
    assert.equal(fs.readFileSync(existing, 'utf8'), 'preserve');
    console.log('Installed and verified Brain', result.version);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
}
test().catch(error => { console.error(error); process.exitCode = 1; });
