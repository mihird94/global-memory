const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

const remoteActions = new Set(['browse', 'read', 'changes', 'search']);

function validateHost(host) {
  if (typeof host !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/.test(host)) {
    throw new Error('Enter an SSH host or alias, such as minipc. Configure usernames and ports in your SSH config.');
  }
  return host;
}

// The host is one argv entry. No renderer data is interpolated into the remote command.
function sshArgs(host) {
  return ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no',
    '-o', 'ConnectTimeout=7', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2',
    '--', validateHost(host),
    'test -d "${GM_HOME:-$HOME/memories}" && cd "$HOME/projects/global-memory" && exec .venv/bin/python -u -m gm.desktop'];
}

function registry(file, config) {
  function list() {
    if (!fs.existsSync(file)) {
      const hasMini = fs.existsSync(config) && /^\s*Host\s+minipc(?:\s|$)/im.test(fs.readFileSync(config, 'utf8'));
      return hasMini ? [{ name: 'Mini PC', host: 'minipc' }] : [];
    }
    return JSON.parse(fs.readFileSync(file, 'utf8')).map(({ name, host }) => ({ name, host: validateHost(host) }));
  }
  function save(devices) {
    const temp = file + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(devices), { mode: 0o600 });
    fs.renameSync(temp, file);
    return devices;
  }
  return {
    list,
    async add({ name, host }, probe) {
      host = validateHost(host);
      if (typeof name !== 'string' || !name.trim() || name.length > 40 || /[\x00-\x1f]/.test(name)) {
        throw new Error('Enter a device name up to 40 characters.');
      }
      name = name.trim();
      if (/^this (mac|computer)$/i.test(name)) throw new Error('Choose a name distinct from the local computer.');
      const devices = list();
      if (devices.some(d => d.host.toLowerCase() === host.toLowerCase() || d.name.toLowerCase() === name.toLowerCase())) {
        throw new Error('That device name or SSH host is already saved.');
      }
      await probe(host);
      return save([...devices, { name, host }]);
    },
    remove(host) { return save(list().filter(d => d.host !== host)); },
  };
}

function connect(host, local, launch = spawn) {
  const child = host ? launch('ssh', sshArgs(host), { stdio: 'pipe' }) : local();
  const pending = new Map();
  let seq = 0;
  let closed = false;
  const failure = host
    ? 'Cannot reach ' + host + '. Check SSH access, the host key and the remote Brain installation, then refresh.'
    : 'The Brain backend stopped. Confirm the Python environment is installed, then refresh.';
  if (host) child.stderr.resume();
  else child.stderr.pipe(process.stderr, { end: false });

  function close() {
    if (closed) return;
    closed = true;
    child.kill();
    for (const job of pending.values()) {
      clearTimeout(job.timer);
      job.reject(new Error(failure));
    }
    pending.clear();
  }
  child.once('error', close);
  child.once('close', close);
  child.stdin.on('error', close);
  createInterface({ input: child.stdout }).on('line', line => {
    let reply;
    try { reply = JSON.parse(line); } catch { return; }
    const job = pending.get(reply?.id);
    if (!job) return;
    pending.delete(reply.id);
    clearTimeout(job.timer);
    if (reply.error) job.reject(new Error(reply.error));
    else job.resolve(reply.result);
  });
  async function request(action, params) {
    if (closed) throw new Error(failure);
    if (host && !remoteActions.has(action)) throw new Error('Remote libraries are read-only.');
    const id = ++seq;
    const timeout = ['export_discover', 'export_stage'].includes(action) ? 180000 : 90000;
    const line = JSON.stringify({ id, action, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Brain took too long to respond. Refresh to check the result.'));
        if (host) close();
      }, timeout);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(line + '\n');
    });
  }
  return { request, close, get closed() { return closed; } };
}

module.exports = { registry, sshArgs, connect, remoteActions };
