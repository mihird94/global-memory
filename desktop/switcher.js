let devicesReady = false;
const deviceSelect = $('device');
const deviceDialog = $('device-dialog');

function connectionStatus(status) {
  $('connection').dataset.status = status;
  $('connection-text').textContent = !deviceHost ? 'Live updates' : {
    connecting: 'Connecting…', live: 'Live · Read-only', offline: 'Offline · Retrying',
  }[status];
  $('connection').title = deviceHost
    ? 'Remote library on ' + deviceHost + '. Refresh to retry now.'
    : 'Brain checks for new memories while this window is open';
}

function displayDevices({ devices, host }) {
  deviceHost = host;
  const localName = bridge.platform === 'darwin' ? 'This Mac' : 'This computer';
  deviceSelect.replaceChildren(new Option(localName, ''));
  $('saved-devices').replaceChildren();
  for (const device of devices) {
    deviceSelect.add(new Option(device.name, device.host));
    const row = element('div', 'device-row');
    row.append(element('span', '', device.name + ' · ' + device.host));
    if (device.host === host) row.append(element('span', 'field-hint', 'In use'));
    else {
      const forget = element('button', 'button danger-ghost', 'Remove');
      forget.type = 'button';
      forget.onclick = async () => {
        if (busyDialog) return;
        await submitForm(deviceDialog, forget, $('device-error'), async () => {
          displayDevices(await window.brain.devices('remove', { host: device.host }));
        });
      };
      row.append(forget);
    }
    $('saved-devices').append(row);
  }
  deviceSelect.value = host;
  deviceSelect.title = host || localName;
  for (const id of ['board-nav', 'exports-nav', 'context', 'status', 'new-project', 'new-memory']) {
    $(id).hidden = Boolean(host);
  }
  document.title = host ? 'Brain · ' + deviceSelect.selectedOptions[0].text : 'Brain';
}

function canSwitch() {
  if (board.posting || exportsState.busy || busyDialog) {
    notify('Wait for the current action to finish.');
    return false;
  }
  return !($('board-message').value.trim() || exportsState.profileDirty || exportsState.inboxDirty)
    || window.confirm('Switching devices will discard unsaved drafts. Continue?');
}

async function switchDevice(action, data) {
  deviceSelect.disabled = $('add-device').disabled = true;
  try {
    // Main reloads the document to isolate filters, drafts and pending requests.
    await window.brain.devices(action, data);
  } catch (error) {
    deviceSelect.disabled = $('add-device').disabled = false;
    throw error;
  }
}

deviceSelect.addEventListener('change', async () => {
  const host = deviceSelect.value;
  deviceSelect.value = deviceHost;
  if (host === deviceHost || !canSwitch()) return;
  try { await switchDevice('select', { host }); }
  catch (error) { notify(error.message); }
});

let checkSerial = 0;
let verifiedHost = '';
const picker = $('ssh-host');
const manualHost = $('device-host');

function resetCheck() {
  checkSerial++;
  verifiedHost = '';
  $('device-setup').hidden = true;
  $('device-error').hidden = true;
  $('device-check').textContent = '';
  $('device-name-field').hidden = $('device-name').disabled = $('device-connect').disabled = true;
}

async function verifyHost(host) {
  resetCheck();
  if (!host) return;
  const serial = checkSerial;
  $('device-check').textContent = 'Checking ' + host + ' for Brain…';
  try {
    const result = await window.brain.devices('check', { host });
    if (serial !== checkSerial || !deviceDialog.open) return;
    if (result.missing) {
      $('device-check').textContent = 'SSH connected. No compatible Brain installation found on ' + host + '.';
      $('device-setup').hidden = false;
      $('install-brain').dataset.host = host;
      return;
    }
    verifiedHost = host;
    $('device-check').textContent = 'Brain ' + result.version + ' found on ' + host + '.';
    $('device-name').value = host.slice(0, 40);
    $('device-name-field').hidden = $('device-name').disabled = $('device-connect').disabled = false;
  } catch (error) {
    if (serial !== checkSerial) return;
    $('device-check').textContent = '';
    $('device-error').textContent = error.message;
    $('device-error').hidden = false;
  }
}

$('install-brain').addEventListener('click', async () => {
  const button = $('install-brain');
  const host = button.dataset.host;
  if (busyDialog || $('device-setup').hidden) return;
  picker.disabled = manualHost.disabled = $('check-host').disabled = true;
  button.textContent = 'Installing…';
  await submitForm(deviceDialog, button, $('device-error'), async () => {
    const result = await window.brain.devices('install', { host });
    if (!result.cancelled) await verifyHost(host);
  });
  picker.disabled = manualHost.disabled = $('check-host').disabled = false;
  button.textContent = 'Install Brain…';
});

picker.addEventListener('change', () => {
  resetCheck();
  const manual = picker.value === '*';
  $('manual-device').hidden = !manual;
  if (manual) manualHost.focus();
  else if (picker.value) verifyHost(picker.value);
});
manualHost.addEventListener('input', resetCheck);
manualHost.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !busyDialog) {
    event.preventDefault();
    verifyHost(manualHost.value.trim());
  }
});
$('check-host').addEventListener('click', () => verifyHost(manualHost.value.trim()));
deviceDialog.addEventListener('close', resetCheck);

$('add-device').addEventListener('click', async () => {
  $('device-form').reset();
  resetCheck();
  const serial = checkSerial;
  $('manual-device').hidden = true;
  picker.disabled = true;
  picker.replaceChildren(new Option('Reading SSH config…', ''));
  deviceDialog.showModal();
  let hosts = [];
  try { ({ hosts } = await window.brain.devices('discover')); }
  catch { /* Manual entry remains available. */ }
  if (serial !== checkSerial || !deviceDialog.open) return;
  const saved = new Set(Array.from(deviceSelect.options, o => o.value.toLowerCase()));
  picker.replaceChildren(new Option('Choose a configured host…', ''));
  for (const host of hosts) {
    if (!saved.has(host.toLowerCase())) picker.add(new Option(host, host));
  }
  picker.add(new Option('Enter a host manually…', '*'));
  picker.disabled = false;
  if (picker.options.length === 2) {
    picker.value = '*';
    picker.dispatchEvent(new Event('change'));
  } else picker.focus();
});

$('device-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!verifiedHost || !canSwitch()) return;
  const button = $('device-connect');
  button.textContent = 'Connecting…';
  picker.disabled = manualHost.disabled = $('check-host').disabled = true;
  await submitForm(deviceDialog, button, $('device-error'), () => switchDevice('add', {
    name: $('device-name').value.trim(), host: verifiedHost,
  }));
  picker.disabled = manualHost.disabled = $('check-host').disabled = false;
  button.textContent = 'Add & switch';
});

async function initializeDevices() {
  try {
    displayDevices(await window.brain.devices('list'));
    deviceSelect.disabled = $('add-device').disabled = false;
    $('workspace').inert = false;
    devicesReady = true;
    connectionStatus('connecting');
    await loadList({ refresh: true });
  } catch (error) {
    $('library-subtitle').textContent = 'Devices unavailable';
    libraryMessage('Couldn’t open devices', error.message);
  }
}
initializeDevices();
