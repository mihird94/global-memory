const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const { sshArgs, checkInstallation } = require('./devices');

const run = promisify(execFile);

// Ship only the committed Python package. Never copy the working tree or memory store.
async function packageSource() {
  const { stdout } = await run('git', ['archive', '--format=zip', 'HEAD', '--', 'gm', 'pyproject.toml'], {
    cwd: path.resolve(__dirname, '..'), encoding: 'buffer', maxBuffer: 8 * 1024 * 1024,
  });
  return stdout;
}

const script = `
import io, os, pathlib, shutil, subprocess, sys, tempfile, zipfile
if sys.version_info < (3, 11):
    sys.exit(42)
os.umask(0o077)
home = pathlib.Path.home()
base = home / ".local/share/brain-desktop"
runtime = base / "runtime"
base.mkdir(parents=True, exist_ok=True)
try:
    runtime.mkdir()
except FileExistsError:
    sys.exit(43)
try:
    with tempfile.TemporaryDirectory(dir=base) as stage:
        with zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())) as package:
            for entry in package.namelist():
                if entry == "pyproject.toml" or (entry.startswith("gm/") and entry.endswith(".py")):
                    package.extract(entry, stage)
        python = runtime / "bin/python"
        subprocess.run([sys.executable, "-I", "-m", "venv", str(runtime)], check=True)
        subprocess.run([str(python), "-I", "-m", "pip", "install", "--disable-pip-version-check",
                        "--no-input", "--quiet", stage], check=True)
        subprocess.run([str(python), "-I", "-c", "from gm.desktop import Desktop; from gm.store import gm_home, ensure_layout; ensure_layout(gm_home())"], check=True)
except BaseException:
    shutil.rmtree(runtime, ignore_errors=True)
    raise
`;

// A fixed POSIX command reads the archive on stdin. No host or form values enter the script.
const installCommand = [
  'for py in python3 python3.14 python3.13 python3.12 python3.11; do',
  '  if command -v "$py" >/dev/null 2>&1 && "$py" -I -c \'import sys; sys.exit(sys.version_info < (3,11))\'; then',
  '    exec "$py" -I -c ' +
  "'" + script.replaceAll("'", "'\\''") + "'",
  '  fi',
  'done',
  'exit 42',
].join('\n');

async function install(host, launch = spawn) {
  const args = sshArgs(host);
  args[args.length - 1] = installCommand;
  const archive = await packageSource();
  await new Promise((resolve, reject) => {
    const child = launch('ssh', args, { stdio: ['pipe', 'ignore', 'ignore'], timeout: 600000 });
    child.stdin.on('error', () => {}); // Early exit is reported by close.
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) return resolve();
      const errors = {
        42: 'Install Python 3.11 or newer on this host and retry.',
        43: 'A managed runtime already exists. Check ~/.local/share/brain-desktop/runtime on the host.',
        255: 'SSH disconnected. Check the installation again before retrying.',
      };
      reject(new Error(errors[code] || 'Installation failed. Check Python venv support, free space and pip network access on the host.'));
    });
    child.stdin.end(archive);
  });
}

async function installIfMissing(host, check = checkInstallation, setup = install) {
  const before = await check(host);
  if (!before.missing) return before;
  await setup(host);
  const after = await check(host);
  if (after.missing) throw new Error('Installation finished but the Brain bridge could not be verified.');
  return after;
}

module.exports = { install, installIfMissing };
