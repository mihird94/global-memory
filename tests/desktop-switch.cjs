// From the repo root: desktop/node_modules/.bin/electron tests/desktop-switch.cjs
// Disposable profiles and a fake SSH transport. No actual hosts or libraries used.
const { app, dialog } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: pause } = require('node:timers/promises');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brain-switch-'));
app.setPath('userData', tmp);
app.commandLine.appendSwitch('user-data-dir', tmp);
process.env.HOME = tmp;
fs.mkdirSync(path.join(tmp, '.ssh'));
fs.writeFileSync(path.join(tmp, '.ssh/config'), 'Host test-host missing-host offline.invalid *\n');
process.env.GM_HOME = path.join(tmp, 'local');
process.env.GM_NO_EMBED = process.env.GM_NO_RERANK = '1';
fs.writeFileSync(path.join(tmp, 'devices.json'), JSON.stringify([{ name: 'Offline', host: 'offline.invalid' }]));
let confirmedHost = '';
dialog.showMessageBox = async (_, opts) => {
  confirmedHost = opts.message;
  return { response: 0 };
};
const fake = path.join(tmp, 'ssh');
fs.writeFileSync(fake, `#!/bin/sh
for arg do
  if [ "$arg" = "missing-host" ]; then exit 40; fi
  if [ "$arg" = "test-host" ]; then
    case "$*" in *BRAIN_VERSION*) echo BRAIN_VERSION=3.2.4; exit 0;; esac
    export GM_HOME="$GM_HOME-remote"
    exec "$TEST_PYTHON" -u -m gm.desktop
  fi
done
exit 1
`, { mode: 0o700 });
process.env.PATH = tmp + path.delimiter + process.env.PATH;
process.env.TEST_PYTHON = process.env.BRAIN_PYTHON || path.resolve('.venv/bin/python');
app.once('will-quit', () => fs.rmSync(tmp, { recursive: true, force: true }));

async function exercise(win) {
  const js = expression => win.webContents.executeJavaScript(expression);
  async function wait(expression) {
    for (let n = 0; n < 200; n++) {
      if (await js(expression).catch(() => false)) return;
      await pause(100);
    }
    throw Error('Timed out waiting for ' + expression);
  }
  async function switchTo(host) {
    const loaded = once(win.webContents, 'did-finish-load');
    await js(`$('device').value=${JSON.stringify(host)}; $('device').dispatchEvent(new Event('change'))`);
    await loaded;
  }
  await wait("!$('device').disabled && $('count-all').textContent==='0'");
  await js("window.brain.request('create',{kind:'decision',title:'Local',content:'Only here'})");
  await switchTo('offline.invalid');
  await wait("$('connection').dataset.status==='offline'");
  assert.equal(await js("$('count-all').textContent"), '');
  await switchTo('');
  await wait("$('count-all').textContent==='1'");
  await js("$('add-device').click()");
  await wait("!$('ssh-host').disabled");
  assert.deepEqual(await js("Array.from($('ssh-host').options,o=>o.value)"), ['', 'missing-host', 'test-host', '*']);
  assert(await js("$('device-connect').disabled"));
  await js("$('ssh-host').value='missing-host'; $('ssh-host').dispatchEvent(new Event('change'))");
  await wait("!$('device-setup').hidden && $('device-check').textContent.includes('No compatible Brain')");
  await js("$('install-brain').click()");
  await wait("!$('install-brain').disabled");
  assert.match(confirmedHost, /missing-host/);
  assert(await js("$('device-connect').disabled && $('device').options.length===2"));
  await js("$('ssh-host').value='test-host'; $('ssh-host').dispatchEvent(new Event('change'))");
  await wait("$('device-check').textContent.includes('3.2.4') && !$('device-connect').disabled");
  assert(await js("$('device-setup').hidden"));
  await js("$('device-name').value='Lab'; $('device-form').requestSubmit()");
  await wait("$('device').value==='test-host' && $('count-all').textContent==='0'");
  assert(await js("$('new-memory').hidden && $('board-nav').hidden && $('reader-content').hidden"));
  assert(await js("window.brain.request('edit',{},'test-host').then(()=>false,e=>e.message.includes('read-only'))"));
  assert(await js("window.brain.request('browse').then(()=>false,e=>e.message.includes('changed'))"));
  await js("$('query').value='remote only'");
  await switchTo('');
  await wait("$('count-all').textContent==='1' && !$('new-memory').hidden");
  assert.equal(await js("$('query').value"), '');
  assert.equal(await js("$('device').options.length"), 3);
  console.log('Device switching passed');
}

const timeout = setTimeout(() => app.exit(1), 60000);
app.once('browser-window-created', (_, win) => {
  win.show = () => {};
  win.webContents.once('did-finish-load', async () => {
    try {
      await exercise(win);
      clearTimeout(timeout);
      app.quit();
    } catch (error) {
      console.error(error);
      app.exit(1);
    }
  });
});
require('../desktop/main');
