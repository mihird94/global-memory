const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { connect, registry, sshArgs, discover, checkInstallation } = require('../desktop/devices');

test('SSH uses a single validated destination and a fixed command', () => {
  const args = sshArgs('mini.home');
  assert.equal(args.at(-2), 'mini.home');
  assert.equal(args.at(-1), sshArgs('192.168.1.1').at(-1));
  assert(args.includes('BatchMode=yes'));
  assert(args.includes('StrictHostKeyChecking=yes'));
  for (const value of ['', null, '-oProxyCommand=x', 'hi\nx', 'foo bar', '$(foo)', 'x@y', 'foo;bar']) {
    assert.throws(() => sshArgs(value));
  }
});

test('profiles save after a successful probe, persist, and support removal', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-devices-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const config = path.join(tmp, 'config');
  const file = path.join(tmp, 'devices.json');
  const store = registry(file);
  assert.deepEqual(store.list(), []);
  fs.writeFileSync(config, 'Host example\n  User test\n');
  assert.deepEqual(store.list(), []);
  const device = { name: 'Lab', host: 'lab' };
  await assert.rejects(store.add(device, async () => { throw Error('offline'); }), /offline/);
  assert(!fs.existsSync(file));
  await assert.rejects(store.add({ name: 'This Mac', host: 'remote' }), /local computer/);
  await store.add(device, async host => assert.equal(host, 'lab'));
  assert.deepEqual(registry(file).list()[0], device);
  await assert.rejects(store.add(device), /already/);
  store.remove('lab');
  assert.deepEqual(store.list(), []);
});

function fake() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill() {},
  });
}

test('remote blocks writes and a late reply cannot satisfy a new session', async () => {
  const first = fake(), second = fake();
  const a = connect('one', null, () => first);
  const b = connect('two', null, () => second);
  for (const action of ['create','edit','archive','board_post','export_list','export_approve','context']) {
    await assert.rejects(a.request(action, {}), /read-only/);
  }
  assert.equal(first.stdin.readableLength, 0);
  const old = a.request('browse', {});
  const current = b.request('search', { query: 'abc' });
  a.close();
  await assert.rejects(old, /one/);
  first.stdout.write('{"id":1,"result":"wrong"}\n');
  second.stdout.write('{"id":1,"result":"correct"}\n');
  assert.equal(await current, 'correct');
  const pending = b.request('read', {});
  second.emit('close');
  await assert.rejects(pending, /two/);
  assert(b.closed);
});

test('SSH discovery reads includes and literal aliases only', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-aliases-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const config = path.join(tmp, 'config');
  assert.deepEqual(discover(config), []);
  fs.writeFileSync(config, 'Host alpha "beta" !skip *.domain ?foo # comment\nHostName actual\nInclude parts/*.conf\nhost=ALPHA\n');
  fs.mkdirSync(path.join(tmp, 'parts'));
  fs.writeFileSync(path.join(tmp, 'parts/a.conf'), 'Include config\nHost gamma delta\n');
  assert.deepEqual(discover(config), ['alpha', 'beta', 'delta', 'gamma']);
});

test('installation detection distinguishes missing bridge, missing store and SSH failure', async () => {
  assert.deepEqual(await checkInstallation('lab', async () => { throw { code: 40 }; }), { host: 'lab', missing: true });
  for (const [code, pattern] of [[41,/memory folder/],[255,/Could not connect/]]) {
    await assert.rejects(checkInstallation('lab', async () => { throw { code }; }), pattern);
  }
  const result = await checkInstallation('lab', async (command, args) => {
    assert.equal(command, 'ssh');
    assert.equal(args.at(-2), 'lab');
    assert(!args.at(-1).includes('sync_index'));
    return { stdout: 'BRAIN_VERSION=3.2.4\n' };
  });
  assert.deepEqual(result, { host: 'lab', version: '3.2.4' });
});

test('installer requires missing bridge, checks again and never installs on SSH error', async () => {
  const { installIfMissing } = require('../desktop/install');
  let installs = 0;
  const setup = async () => { installs++; };
  const present = { host: 'lab', version: '3.2.4' };
  const missing = { host: 'lab', missing: true };
  await installIfMissing('lab', async () => present, setup);
  await assert.rejects(installIfMissing('lab', async () => { throw Error('SSH unavailable'); }, setup));
  assert.equal(installs, 0);
  assert.deepEqual(await installIfMissing('lab', async () => installs ? present : missing, setup), present);
  assert.equal(installs, 1);
  await assert.rejects(installIfMissing('lab', async () => missing, setup), /could not be verified/);
});
