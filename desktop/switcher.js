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

$('add-device').addEventListener('click', () => {
  $('device-error').hidden = true;
  $('device-form').reset();
  deviceDialog.showModal();
  $('device-name').focus();
});
$('device-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!canSwitch()) return;
  const button = $('device-connect');
  button.textContent = 'Connecting…';
  await submitForm(deviceDialog, button, $('device-error'), () => switchDevice('add', {
    name: $('device-name').value.trim(), host: $('device-host').value.trim(),
  }));
  button.textContent = 'Connect & switch';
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
