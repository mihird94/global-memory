const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { connect, registry, sshArgs } = require('../desktop/devices');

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
  const store = registry(file, config);
  assert.deepEqual(store.list(), []);
  fs.writeFileSync(config, 'Host minipc\n  User test\n');
  assert.equal(store.list()[0].host, 'minipc');
  const device = { name: 'Lab', host: 'lab' };
  await assert.rejects(store.add(device, async () => { throw Error('offline'); }), /offline/);
  assert(!fs.existsSync(file));
  await assert.rejects(store.add({ name: 'This Mac', host: 'remote' }), /local computer/);
  await store.add(device, async host => assert.equal(host, 'lab'));
  assert.deepEqual(registry(file, config).list()[1], device);
  await assert.rejects(store.add(device), /already/);
  store.remove('minipc');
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
