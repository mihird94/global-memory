const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { createInterface } = require('node:readline');

const execFileAsync = require('node:util').promisify(execFile);
const hostPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/;
const remoteActions = new Set(['browse', 'read', 'changes', 'search']);

function validateHost(host) {
  if (typeof host !== 'string' || !hostPattern.test(host)) {
    throw new Error('Enter an SSH host or alias, such as home-server. Configure usernames and ports in your SSH config.');
  }
  return host;
}

// The host is one argv entry. No renderer data is interpolated into the remote command.
function sshArgs(host) {
  return ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no',
    '-o', 'ConnectTimeout=7', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2',
    '--', validateHost(host),
    browseCommand];
}

// Only read literal Host entries. SSH itself resolves usernames, ports and Match rules.
function discover(config) {
  const hosts = new Map();
  const seen = new Set();
  const dir = path.dirname(config);
  function visit(file, depth) {
    if (depth > 12 || seen.has(file) || seen.size >= 256) return;
    seen.add(file);
    let text;
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile() || stat.size > 1024 * 1024) return;
      text = fs.readFileSync(file, 'utf8');
    } catch { return; }
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*(Host|Include)(?:\s*=\s*|\s+)(.*)$/i);
      if (!match) continue;
      const values = match[2].split('#')[0].match(/"[^"]+"|\S+/g) || [];
      for (const value of values) {
        const token = value.replace(/^"|"$/g, '');
        if (match[1].toLowerCase() === 'host') {
          if (hostPattern.test(token) && !hosts.has(token.toLowerCase())) hosts.set(token.toLowerCase(), token);
        } else {
          const pattern = path.resolve(dir, token.replace(/^~\//, path.dirname(dir) + '/'));
          if (pattern.includes('**')) continue;
          try {
            for (const included of fs.globSync(pattern)) visit(included, depth + 1);
          } catch { /* A missing include should not hide the manual option. */ }
        }
      }
    }
  }
  visit(config, 0);
  return [...hosts.values()].sort((a, b) => a.localeCompare(b));
}

// Use the same interpreter selection for both detection and browsing.
// Detection imports the bridge without opening the index or reading memories.
const remoteSetup = [
  'runtime="$HOME/.local/share/brain-desktop/runtime/bin/python"',
  'if [ -x "$runtime" ]; then cd "$HOME/.local/share/brain-desktop" || exit 40',
  'elif [ -x "$HOME/projects/global-memory/.venv/bin/python" ]; then cd "$HOME/projects/global-memory" || exit 40; runtime="$PWD/.venv/bin/python"',

  'else cli=$(command -v brain 2>/dev/null || true)',
  'if [ -z "$cli" ]; then cli="$HOME/.local/bin/brain"; fi',
  'runtime="${cli%/*}/python"',
  'if [ ! -x "$runtime" ] && [ -f "$cli" ]; then runtime=$(head -n 1 "$cli" | sed "s/^#!//"); fi',
  'case "$runtime" in /*/python|/*/python3|/*/python3.[0-9]*) ;; *) runtime=python3 ;; esac',
  'if ! command -v "$runtime" >/dev/null 2>&1; then runtime=python3; fi',
  'fi',
].join('\n');
const checkCommand = remoteSetup + `
"$runtime" -B -c 'import gm; from gm.desktop import Desktop; assert all(callable(getattr(Desktop, a, None)) for a in ["browse","changes","read","search"]); print("BRAIN_VERSION="+gm.__version__)' || exit 40
test -d "\${GM_HOME:-$HOME/memories}" || exit 41`;
const browseCommand = remoteSetup + `
test -d "\${GM_HOME:-$HOME/memories}" || exit 41
exec "$runtime" -u -m gm.desktop`;

async function checkInstallation(host, run = execFileAsync) {
  const args = sshArgs(host);
  args[args.length - 1] = checkCommand;
  let output;
  try {
    output = await run('ssh', args, { timeout: 15000, maxBuffer: 65536 });
  } catch (error) {
    if (error.code === 40) return { host, missing: true };
    if (error.code === 41) throw new Error('Brain is installed, but its memory folder is missing or inaccessible.');
    throw new Error('Could not connect to ' + host + '. Check SSH access and the trusted host key, then retry.');
  }
  const version = output.stdout.match(/^BRAIN_VERSION=([\w.+-]+)\s*$/m)?.[1];
  if (!version) throw new Error('Could not verify the Brain version on ' + host + '.');
  return { host, version };
}

function registry(file) {
  function list() {
    if (!fs.existsSync(file)) return [];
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

module.exports = { discover, checkInstallation, registry, sshArgs, connect, remoteActions };
