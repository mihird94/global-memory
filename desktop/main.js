const { app, BrowserWindow, clipboard, dialog, ipcMain, shell } = require('electron');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { existsSync, mkdirSync } = require('node:fs');
const { homedir } = require('node:os');
const path = require('node:path');
const { connect, registry, remoteActions, discover, checkInstallation } = require('./devices');

const { installIfMissing } = require('./install');
const root = path.resolve(__dirname, '..');
const localPython = path.join(root, '.venv', 'bin', 'python');
const python = process.env.BRAIN_PYTHON || (existsSync(localPython) ? localPython : 'python3');
const actions = new Set([
  'browse', 'changes', 'search', 'read', 'create', 'edit', 'archive', 'context', 'status',
  'board_list', 'board_read', 'board_open', 'board_assign', 'board_post', 'board_inbox', 'board_ack', 'board_agents',
  'export_list', 'export_read', 'export_init', 'export_stage', 'export_approve', 'export_revoke',
  'export_wire', 'export_save_profile', 'export_inventory', 'export_update_config',
  'export_inbox_promote', 'export_inbox_discard', 'export_discover', 'export_add_candidates',
]);
const icon = path.join(__dirname, 'assets', 'brain.png');

let window;
let local;
let remote;
let activeHost = '';
let changing = false;

function startLocal() {
  return spawn(python, ['-u', '-m', 'gm.desktop'], {
    cwd: root, env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, stdio: 'pipe',
  });
}

function request(host, action, params) {
  if (host !== activeHost) throw new Error('The selected device changed. Refresh the library.');
  if (host) {
    if (!remoteActions.has(action)) throw new Error('Remote libraries are read-only.');
    if (!remote || remote.closed) remote = connect(host);
    return remote.request(action, params);
  }
  if (!local || local.closed) local = connect('', startLocal);
  return local.request(action, params);
}

function select(host) {
  remote?.close();
  remote = undefined;
  activeHost = host;
}

ipcMain.handle('brain:devices', async (event, action, data) => {
  if (!fromWindow(event)) return { error: 'Invalid window.' };
  if (action === 'discover') return { hosts: discover(path.join(homedir(), '.ssh', 'config')) };
  if (action === 'check') {
    try { return await checkInstallation(data.host); }
    catch (error) { return { error: error.message }; }
  }
  if (changing) return { error: 'A device change is already in progress.' };
  changing = true;
  try {
    const devices = registry(path.join(app.getPath('userData'), 'devices.json'));
    if (action === 'install') {
      const { host } = data;
      const check = await checkInstallation(host);
      if (!check.missing) return check;
      if (!fromWindow(event)) return { error: 'Window closed.' };
      const { response } = await dialog.showMessageBox(window, {
        type: 'question', title: 'Install Brain', message: 'Install Brain on ' + host + '?',
        detail: 'Send the committed Brain Python package over SSH and download dependencies with pip. Create a private environment in ~/.local/share/brain-desktop/runtime and initialize the remote memory folder. Existing memories are preserved. No administrator privileges are needed.',
        buttons: ['Cancel', 'Install Brain'], defaultId: 0, cancelId: 0,
      });
      if (response !== 1 || !fromWindow(event)) return { cancelled: true };
      return await installIfMissing(host);
    }
    if (action === 'add') {
      await devices.add(data, async host => {
        const test = connect(host);
        try {
          const result = await test.request('changes', {});
          if (!result?.catalog_revision) throw new Error('This device needs a compatible Brain installation.');
        } finally { test.close(); }
      });
      if (!fromWindow(event)) return { error: 'The original window was closed.' };
      select(data.host);
    } else if (action === 'remove') {
      if (data.host === activeHost) throw new Error('Switch away from this device before removing it.');
      devices.remove(data.host);
    } else if (action === 'select') {
      if (data.host !== '' && !devices.list().some(d => d.host === data.host)) throw new Error('Unknown device.');
      select(data.host);
    } else if (action !== 'list') throw new Error('Unknown device action.');
    if (action === 'select' || action === 'add') {
      // Keep the navigation guard intact. Only the main process reloads the library.
      setImmediate(() => window?.webContents.reload());
      return {};
    }
    return { devices: devices.list(), host: activeHost };
  } catch (error) {
    return { error: error.message };
  } finally { changing = false; }
});

function fromWindow(event) {
  return window && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame;
}

ipcMain.handle('brain:request', async (event, host, action, params) => {
  if (!fromWindow(event) || !actions.has(action)) return { error: 'Invalid Brain request.' };
  try {
    return { result: await request(host, action, params) };
  } catch (error) {
    return { error: error.message };
  }
});

ipcMain.handle('brain:copy', (event, value) => {
  if (fromWindow(event) && typeof value === 'string') clipboard.writeText(value);
});

ipcMain.handle('brain:link', async (event, value) => {
  if (!fromWindow(event)) return;
  let url;
  try { url = new URL(value); } catch { return; }
  if (url.protocol === 'https:' || url.protocol === 'http:') await shell.openExternal(url.href);
});

function createWindow() {
  window = new BrowserWindow({
    width: 1450,
    height: 930,
    minWidth: 830,
    minHeight: 610,
    show: false,
    title: 'Brain',
    icon,
    backgroundColor: '#f8f8f4',
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 17, y: 17 } } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  window.on('closed', () => { select(''); window = undefined; });
  window.once('ready-to-show', () => window.show());
  window.loadFile(path.join(__dirname, 'index.html'));
}

app.setName('Brain');
const customRoot = process.env.GM_HOME && path.resolve(process.env.GM_HOME);
if (customRoot && customRoot !== path.join(homedir(), 'memories') && !app.commandLine.hasSwitch('user-data-dir')) {
  const storeKey = createHash('sha256').update(customRoot).digest('hex').slice(0, 16);
  const profile = path.join(app.getPath('userData'), 'stores', storeKey);
  mkdirSync(profile, { recursive: true, mode: 0o700 });
  app.setPath('userData', profile);
}
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.whenReady().then(() => {
    app.dock?.setIcon(icon);
    createWindow();
  });
  app.on('activate', () => { if (!window) createWindow(); });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', () => { local?.close(); remote?.close(); });
}
