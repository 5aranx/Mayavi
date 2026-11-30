'use strict';

const $ = (selector) => document.querySelector(selector);
const esc = (value) => String(value).replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const bytes = (value) => new TextEncoder().encode(value).length;
let status = null;
let online = false;
let pending = false;
let profilesLoaded = false;
let identityLoaded = false;
let scriptLoaded = false;
let identityDirty = false;
let networkDirty = false;
let scriptDirty = false;
let savedScript = '';
let identity = null;
const templateLibrary = window.MayaviPresets;
let targetOs = 'linux';
let editorOs = null;
const selectedTemplates = { windows: 'text', linux: 'text', macos: 'text' };
const commandDrafts = Object.fromEntries(Object.entries(templateLibrary.targets).map(([id, os]) => [id, os.command]));
let refreshTask = null;
let rebooting = false;
let requestQueue = Promise.resolve();

function notice(message, bad = false) {
  const el = $('#notice');
  el.textContent = message;
  el.classList.toggle('bad', bad);
  el.hidden = false;
}

function request(url, data) {
  const task = requestQueue.then(() => fetchRequest(url, data));
  requestQueue = task.catch(() => {});
  return task;
}

async function fetchRequest(url, data) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(url, {
      cache: 'no-store', signal: controller.signal,
      ...(data === undefined ? {} : {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(data),
      }),
    });
    let result;
    try { result = await response.json(); }
    catch (_) { throw new Error('The device returned an invalid response. Update both firmware and dashboard.'); }
    if (!response.ok) throw new Error(result.error || `Device error (${response.status})`);
    return result;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Device timed out. Check the connection and device status before trying again.');
    throw error;
  } finally { clearTimeout(timer); }
}
const post = (url, data = {}) => request(url, data);

function controls() {
  const b = status?.ble;
  const active = ['running', 'countdown'].includes(status?.payload.state);
  const unavailable = !online || pending;
  $('#startBtn').disabled = unavailable || !b || b.connected || b.advertising;
  $('#stopBtn').disabled = unavailable || !b || (!b.connected && !b.advertising);
  $('#forgetBtn').disabled = unavailable || !b || b.bonds === 0;
  const wrongTarget = editorOs && editorOs !== targetOs;
  $('#runBtn').disabled = unavailable || !scriptLoaded || !b?.ready || active || wrongTarget || !$('#script').value.trim() || bytes($('#script').value) > 4096;
  $('#runHint').textContent = wrongTarget ? `The editor contains a ${templateLibrary.targets[editorOs].name} payload. Select that OS or load a ${templateLibrary.targets[targetOs].name} template.`
    : !online ? 'Device offline. Editing and template previews still work.'
    : active ? 'Payload in progress. Stop releases all keys.'
    : !b?.ready ? 'Pair a Bluetooth host and wait for Ready before running.'
    : !$('#script').value.trim() ? 'Load a template or write a script to begin.'
    : bytes($('#script').value) > 4096 ? 'Shorten the script to 4096 bytes or fewer.'
    : `Ready for ${templateLibrary.targets[targetOs].name}. Check the script and focus your host.`;
  $('#stopPayloadBtn').disabled = unavailable || !active;
  $('#saveBtn').disabled = unavailable || !scriptLoaded || active || bytes($('#script').value) > 4096;
  $('#saveIdentity').disabled = unavailable || !identityLoaded || b?.connected || b?.advertising;
  $('#saveAp').disabled = unavailable || !identityLoaded || active;
  document.querySelectorAll('.profile').forEach((button) => {
    button.disabled = unavailable || b?.connected || b?.advertising;
  });
  $('#countdown').disabled = active || pending;
}

async function action(task, message) {
  if (pending) return;
  pending = true;
  controls();
  try {
    // Let an outstanding status request finish before a command reaches the ESP.
    if (refreshTask) await refreshTask;
    await task();
    if (message) notice(message);
    if (!rebooting) await refresh();
  } catch (error) { notice(error.message, true); }
  finally { pending = false; if (!rebooting) controls(); }
}

function selectTab(tab) {
  if (!['connect', 'payloads', 'settings'].includes(tab)) tab = 'connect';
  document.querySelectorAll('.tab').forEach((button) => {
    const selected = button.dataset.tab === tab;
    button.classList.toggle('active', selected);
    if (selected) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  document.querySelectorAll('.panel').forEach((panel) => panel.classList.toggle('active', panel.id === 'tab-' + tab));
  $('#pageLabel').textContent = { connect: 'Connection', payloads: 'Payload studio', settings: 'Device settings' }[tab];
}
document.querySelectorAll('.tab').forEach((button) => {
  button.onclick = () => { location.hash = button.dataset.tab; selectTab(button.dataset.tab); };
});
window.addEventListener('hashchange', () => selectTab(location.hash.slice(1)));
selectTab(location.hash.slice(1));

const icons = {
  keyboard: '<rect x="2" y="5" width="20" height="14" rx="3"/><path d="M6 9h1m4 0h1m4 0h1M6 13h1m4 0h1m4 0h1M7 16h10"/>',
  mouse: '<rect x="6" y="2" width="12" height="20" rx="6"/><path d="M12 2v8M6 10h12"/>',
  gamepad: '<path d="M7 7h10c3 0 6 12 3 13-2 1-4-4-5-4H9c-1 0-3 5-5 4C1 19 4 7 7 7Z"/><path d="M7 10v5m-2-2h4m7-2h.1m2 3h.1"/>',
  tracker: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3"/><path d="m18 5 3-3M3 22l3-3"/>',
  sensor: '<path d="M2 12h5l3-8 4 16 3-8h5"/>',
  tv: '<rect x="2" y="4" width="20" height="14" rx="2"/><path d="M8 22h8m-4-4v4"/>',
  pen: '<path d="m5 15 11-11 4 4L9 19l-6 2 2-6Zm9-9 4 4"/>',
};
async function loadProfiles() {
  const data = await request('/api/profiles');
  $('#profiles').innerHTML = data.profiles.map((profile) => {
    const icon = profile.id.includes('tv') ? 'tv' : profile.id === 'pen' ? 'pen' : profile.hint;
    return `<button class="profile ${profile.id === data.current ? 'on' : ''}" data-id="${esc(profile.id)}" aria-pressed="${profile.id === data.current}"><span class="profile-icon" aria-hidden="true"><svg viewBox="0 0 24 24">${icons[icon] || icons.keyboard}</svg></span><b>${esc(profile.label)}</b><small>${esc(profile.appearance)}</small></button>`;
  }).join('');
  document.querySelectorAll('.profile').forEach((button) => {
    button.onclick = () => action(async () => {
      await post('/api/emul/profile', { id: button.dataset.id });
      await loadProfiles();
      await loadIdentity();
    }, 'Profile selected. Start discovery to pair your host.');
  });
  profilesLoaded = true;
  controls();
}

function row(key, value) { return `<dt>${esc(key)}</dt><dd>${value}</dd>`; }
function setOffline(message) {
  online = false;
  $('#statePill').textContent = 'Offline';
  $('#statePill').className = 'pill bad';
  $('#linkMetric').textContent = 'Device offline';
  $('#linkHint').textContent = 'Reconnect to the Mayavi Wi-Fi network';
  $('#payloadMeta').textContent = 'Status unavailable';
  $('#payloadMeta').className = 'meta bad';
  controls();
  if (message) notice(message, true);
}
function refresh() {
  if (refreshTask) return refreshTask;
  refreshTask = (async () => {
    try {
      const s = await request('/api/status');
      if (!s.ble || !s.payload || typeof s.ble.ready !== 'boolean') throw new Error('Device status is incomplete. Update both firmware and dashboard.');
      status = s;
      online = true;
      const b = s.ble;
      const p = s.payload;
      const [label, style] = { ready: ['Ready', 'ok'], connected: ['Pairing', 'warn'], advertising: ['Discoverable', 'warn'], idle: ['Standby', ''], error: ['Discovery error', 'bad'] }[b.state] || ['Unknown', 'warn'];
      $('#statePill').textContent = label;
      $('#statePill').className = 'pill ' + style;
      $('#linkMetric').textContent = b.ready ? 'Ready for input' : label;
      $('#linkHint').textContent = b.error || (b.advertising ? `${b.left}s left to pair` : b.ready ? 'Encrypted Bluetooth connection' : b.connected ? 'Waiting for an encrypted HID connection' : 'Start discovery to connect a host');
      $('#discoveryHint').textContent = b.error || (b.connected
        ? 'One host at a time. Disconnect before pairing another computer; turn Bluetooth off on the old host if it reconnects.'
        : b.advertising ? `Look for “${b.name}” in the other computer’s Bluetooth settings. ${b.left}s remaining.`
        : 'Discovery is stopped. Select your profile, then start a new discovery window.');
      $('#nameMetric').textContent = b.name;
      $('#profileMetric').textContent = `${b.profile} · ${b.bonds} saved ${b.bonds === 1 ? 'bond' : 'bonds'}`;
      $('#networkMetric').textContent = s.ssid;
      $('#networkHint').textContent = `${s.ip} · ${s.open ? 'Open network' : 'Password protected'}`;
      $('#connList').innerHTML = row('Link', esc(label)) + row('Profile', esc(b.profile)) + row('Name', esc(b.name)) + row('Appearance', esc(b.appearance)) + row('Advertising', b.mode === 'swift' ? 'Swift Pair' : 'Standard BLE') + row('Saved bonds', esc(b.bonds)) + row('Access point', esc(s.ssid));
      $('#infoList').innerHTML = row('Firmware', esc(s.version)) + row('Chip', esc(s.chip)) + row('Address', esc(s.ip)) + row('Uptime', `${Math.floor(s.uptime / 60)}m ${s.uptime % 60}s`) + row('Free memory', `${Math.round(s.heap / 1024)} KB`);
      const progress = Math.max(0, Math.min(100, Number(p.progress) || 0));
      $('#progBar').style.width = progress + '%';
      $('.progress').setAttribute('aria-valuenow', progress);
      $('#progBar').classList.toggle('hot', ['countdown', 'running'].includes(p.state));
      $('#payloadMeta').classList.toggle('bad', p.state === 'error' || !!p.error);
      $('#payloadMeta').textContent = p.error || (p.state === 'countdown' ? `Starting in ${p.countdown}s…` : p.state === 'running' ? `Typing · ${progress}%` : p.state === 'done' ? 'Complete · 100%' : p.state === 'aborted' ? 'Stopped · keys released' : b.ready ? 'Ready to run' : 'Pair a host to run');
      document.querySelectorAll('.profile').forEach((button) => {
        button.classList.toggle('on', button.dataset.id === b.profile);
        button.setAttribute('aria-pressed', String(button.dataset.id === b.profile));
      });
      controls();
    } catch (error) { setOffline(error.message); }
  })().finally(() => { refreshTask = null; });
  return refreshTask;
}

function hostHint() {
  const linux = $('#hostOs').value === 'linux';
  $('#linuxGuide').hidden = !linux;
  $('#pairHint').textContent = $('#hostOs').value === 'windows'
    ? 'Start discovery enables Swift Pair. Pair from Windows Bluetooth settings or the Swift Pair prompt.'
    : 'Start discovery enables standard BLE. Pair the advertised name from your host’s Bluetooth settings.';
}
hostHint();
$('#hostOs').onchange = () => selectTarget($('#hostOs').value);
$('#startBtn').onclick = () => action(async () => {
  await post('/api/emul/mode', { mode: $('#hostOs').value === 'windows' ? 'swift' : 'beacon' });
  await post('/api/emul/start', { duration: $('#duration').value });
  await loadIdentity();
}, 'Discovery started. Pair Mayavi from the host’s Bluetooth settings.');
$('#stopBtn').onclick = () => action(async () => {
  await post('/api/payload/stop');
  await post('/api/emul/stop');
}, 'Discovery stopped; connected host will be disconnected.');
$('#forgetBtn').onclick = () => {
  if (confirm('Forget all saved Bluetooth bonds? You will need to remove the device on your host and pair again.')) action(() => post('/api/emul/forget'), 'Stored bonds cleared. Remove the device on your host before pairing again.');
};

function scriptChanged() {
  scriptDirty = $('#script').value !== savedScript;
  const length = bytes($('#script').value);
  $('#scriptSize').textContent = `${length} / 4096 bytes`;
  $('#draftState').textContent = length > 4096 ? 'Script exceeds the device limit' : scriptDirty ? 'Unsaved changes' : 'Stored on device';
  controls();
}
$('#script').oninput = scriptChanged;
async function loadScript() {
  const data = await request('/api/payload');
  if (!scriptDirty) { savedScript = data.text; $('#script').value = data.text; }
  scriptLoaded = true;
  scriptChanged();
}
function selectedPreset() {
  return templateLibrary.list(targetOs).find(item => item.id === selectedTemplates[targetOs]);
}
function templateOptions() {
  return {
    message: $('#presetMessage').value,
    command: $('#presetCommand').value,
    url: $('#presetUrl').value,
    shortcut: $('#terminalShortcut').value,
    delay: $('#launchDelay').value,
  };
}
function updatePreview() {
  try {
    $('#presetPreview').textContent = templateLibrary.build(targetOs, selectedTemplates[targetOs], templateOptions());
    $('#presetError').hidden = true;
    $('#loadPresetBtn').disabled = false;
  } catch (error) {
    $('#presetPreview').textContent = 'Fix the field below to generate a script.';
    $('#presetError').textContent = error.message;
    $('#presetError').hidden = false;
    $('#loadPresetBtn').disabled = true;
  }
}
function selectPreset(id) {
  selectedTemplates[targetOs] = id;
  const preset = selectedPreset();
  $('#presetTitle').textContent = preset.name;
  $('#presetRequirement').textContent = preset.requirement;
  $('#templateTarget').textContent = templateLibrary.targets[targetOs].name;
  for (const field of ['message', 'url', 'command']) {
    $('#' + field + 'Field').hidden = !preset.fields.includes(field);
  }
  $('#shortcutField').hidden = targetOs !== 'linux' || !preset.fields.includes('terminal');
  $('#delayField').hidden = !preset.fields.includes('delay');
  $('#commandLabel').textContent = targetOs === 'windows' ? 'PowerShell command' : 'Shell command';
  document.querySelectorAll('.template-card').forEach(button => {
    button.classList.toggle('selected', button.dataset.preset === id);
    button.setAttribute('aria-pressed', String(button.dataset.preset === id));
  });
  updatePreview();
}
function selectTarget(os) {
  if (!Object.hasOwn(templateLibrary.targets, os)) return;
  commandDrafts[targetOs] = $('#presetCommand').value;
  targetOs = os;
  $('#presetCommand').value = commandDrafts[os];
  $('#hostOs').value = os;
  hostHint();
  $('#osHint').textContent = templateLibrary.targets[os].hint;
  $('#libraryTitle').textContent = templateLibrary.targets[os].name + ' library';
  document.querySelectorAll('.os-choice').forEach(button => {
    button.classList.toggle('selected', button.dataset.os === os);
    button.setAttribute('aria-pressed', String(button.dataset.os === os));
  });
  $('#presetLibrary').innerHTML = templateLibrary.list(os).map(item => `<button class="template-card" data-preset="${esc(item.id)}" aria-pressed="false"><span class="template-symbol" aria-hidden="true">${esc(item.icon)}</span><span class="template-copy"><small>${esc(item.category)}</small><b>${esc(item.name)}</b><span>${esc(item.description)}</span></span><span class="template-arrow" aria-hidden="true">↗</span></button>`).join('');
  document.querySelectorAll('.template-card').forEach(button => { button.onclick = () => selectPreset(button.dataset.preset); });
  selectPreset(selectedTemplates[os]);
  controls();
}
document.querySelectorAll('.os-choice').forEach(button => { button.onclick = () => selectTarget(button.dataset.os); });
['presetMessage', 'presetCommand', 'presetUrl', 'terminalShortcut', 'launchDelay'].forEach(id => {
  $('#' + id).addEventListener('input', updatePreview);
  $('#' + id).addEventListener('change', updatePreview);
});
$('#loadPresetBtn').onclick = () => {
  let text;
  try { text = templateLibrary.build(targetOs, selectedTemplates[targetOs], templateOptions()); }
  catch (error) { notice(error.message, true); return; }
  if (scriptDirty && !confirm('Replace the unsaved script with this template?')) return;
  $('#script').value = text;
  editorOs = targetOs;
  $('#editorTarget').textContent = templateLibrary.targets[targetOs].name;
  scriptChanged();
  notice(`${templateLibrary.targets[targetOs].name} template loaded into the editor. Nothing has run yet.`);
};
selectTarget(targetOs);
$('#saveBtn').onclick = () => action(async () => {
  const text = $('#script').value;
  await post('/api/payload', { text });
  savedScript = text;
  scriptChanged();
}, 'Script saved on the device.');
$('#runBtn').onclick = () => action(async () => {
  const text = $('#script').value;
  await post('/api/payload/run', { text, countdown: $('#countdown').value });
  savedScript = text;
  scriptChanged();
}, 'Payload queued. Focus the target window now.');
$('#stopPayloadBtn').onclick = () => action(() => post('/api/payload/stop'), 'Payload stopped and keys released.');

['name', 'appearance', 'mode', 'window'].forEach((id) => $('#' + id).addEventListener('input', () => { identityDirty = true; }));
['apSsid', 'apPass'].forEach((id) => $('#' + id).addEventListener('input', () => { networkDirty = true; }));
function setWindow(value) {
  const select = $('#window');
  if (![...select.options].some((option) => Number(option.value) === value)) select.add(new Option(`${value} seconds`, String(value)));
  select.value = String(value);
}
async function loadIdentity() {
  const s = await request('/api/settings');
  identity = s;
  if (!identityDirty) {
    $('#name').value = s.name;
    $('#appearance').value = s.appearance;
    $('#mode').value = s.mode;
    setWindow(s.window);
  }
  if (!networkDirty) { $('#apSsid').value = s.ssid; $('#apPass').value = s.password; }
  identityLoaded = true;
  controls();
}
$('#saveIdentity').onclick = () => action(async () => {
  const name = $('#name').value.trim();
  const appearance = $('#appearance').value.trim();
  if (!name || bytes(name) > 25) throw new Error('Bluetooth name must be 1–25 bytes.');
  if (!/^(0x)?[\da-f]{1,4}$/i.test(appearance)) throw new Error('Appearance must be a hex code from 0x0000 to 0xFFFF.');
  await post('/api/emul/name', { name });
  if (parseInt(appearance, 16) !== parseInt(identity.appearance, 16)) await post('/api/emul/appearance', { appearance });
  await post('/api/emul/mode', { mode: $('#mode').value });
  await post('/api/emul/duration', { seconds: $('#window').value });
  identityDirty = false;
  await loadProfiles();
  await loadIdentity();
}, 'Bluetooth identity applied.');
$('#saveAp').onclick = () => action(async () => {
  const ssid = $('#apSsid').value.trim();
  const password = $('#apPass').value;
  if (!ssid || bytes(ssid) > 32) throw new Error('Network name must be 1–32 bytes.');
  if (password && (!/^[\x20-\x7e]{8,63}$/.test(password))) throw new Error('Password must be 8–63 ASCII characters, or empty.');
  if (!confirm(`Save network “${ssid}” and reboot? You will need to reconnect to its Wi-Fi network.`)) return;
  await post('/api/settings', { ssid, password });
  rebooting = true;
  document.body.innerHTML = `<main class="centered"><p class="eyebrow">NETWORK UPDATED</p><h1>See you on the other side<span>.</span></h1><p>Mayavi is restarting. Connect to <b>${esc(ssid)}</b>, then return to the dashboard.</p><a href="http://192.168.4.1">Open dashboard →</a></main>`;
});

// One status request at a time; recover initialization after an interrupted boot.
async function poll() {
  if (rebooting) return;
  if (!pending) {
    await refresh();
    if (online && !pending) {
      try {
        if (!profilesLoaded) await loadProfiles();
        if (!scriptLoaded) await loadScript();
        if (!identityLoaded) await loadIdentity();
      } catch (error) { notice(error.message, true); }
    }
  }
  if (!rebooting) setTimeout(poll, document.hidden ? 3000 : 1000);
}
controls();
poll();
