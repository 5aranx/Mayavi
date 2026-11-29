const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const pause = () => new Promise(resolve => setTimeout(resolve, 5));
async function until(check) {
  for (let i = 0; i < 400; i++) { if (check()) return; await pause(); }
  assert.fail('Timed out waiting for dashboard');
}
function fixture() {
  const dom = new JSDOM(readFileSync(path.join(root, 'data/index.html'), 'utf8'), { url: 'http://mayavi.test/', runScripts: 'outside-only' });
  const w = dom.window;
  const $ = selector => w.document.querySelector(selector);
  const calls = [];
  const state = {
    version: '1.1.0', chip: 'ESP32-S3', ssid: 'Mayavi-1234', ip: '192.168.4.1', open: true, uptime: 80, heap: 120000,
    ble: { state: 'idle', ready: false, connected: false, advertising: false, left: 30, name: 'Mayavi', appearance: '0x03C1', profile: 'keyboard', mode: 'beacon', bonds: 1 },
    payload: { state: 'idle', progress: 0, countdown: 0, error: '', steps: 0, current: 0 },
  };
  const settings = { name: 'Mayavi', appearance: '0x03C1', mode: 'beacon', window: 30, ssid: 'Mayavi-1234', password: '' };
  let script = 'STRING Saved script\n';
  const presets = { text: 'REM Focus an empty text editor on the paired host before running\nDELAY 500\nSTRING Hello from Mayavi\n', hello: 'GUI r\nSTRING notepad\nENTER\n', linux: "REM Linux: requires Ctrl+Alt+T to open your terminal\nDELAY 500\nCTRL ALT t\nDELAY 1500\nSTRING printf 'Hello from Mayavi\\n'\nENTER\n" };
  const faults = new Map();
  let offline = false;
  let confirm = true;
  w.TextEncoder = TextEncoder;
  w.AbortController = AbortController;
  w.confirm = () => confirm;
  w.prompt = () => 'Start-Process calc';
  w.fetch = async (url, options) => {
    const body = Object.fromEntries(options.body || []);
    calls.push({ url, method: options.method || 'GET', body });
    if (offline) throw new Error('Network unavailable');
    if (faults.has(url)) return { ok: false, json: async () => ({ error: faults.get(url) }) };
    let data = { ok: true };
    if (!options.method) {
      if (url === '/api/status') data = structuredClone(state);
      if (url === '/api/settings') data = { ...settings };
      if (url === '/api/payload') data = { text: script, presets };
      if (url === '/api/profiles') data = { current: state.ble.profile, profiles: ['keyboard', 'mouse', 'gamepad', 'joystick', 'pen', 'android-tv', 'apple-tv', 'airtag', 'jiotag', 'hrm', 'custom'].map(id => ({ id, label: id, appearance: '0x03C1', hint: 'keyboard' })) };
    } else {
      if (url === '/api/emul/mode') { state.ble.mode = body.mode; settings.mode = body.mode; }
      if (url === '/api/emul/start') Object.assign(state.ble, { state: 'advertising', advertising: true });
      if (url === '/api/emul/stop') Object.assign(state.ble, { state: 'idle', advertising: false, connected: false, ready: false });
      if (url === '/api/emul/profile') state.ble.profile = body.id;
      if (url === '/api/emul/name') settings.name = body.name;
      if (url === '/api/payload' || url === '/api/payload/run') script = body.text;
      if (url === '/api/payload/run') Object.assign(state.payload, { state: 'countdown', countdown: 3 });
      if (url === '/api/payload/stop') state.payload.state = 'aborted';
    }
    return { ok: true, json: async () => data };
  };
  vm.runInContext(readFileSync(path.join(root, 'data/app.js'), 'utf8'), dom.getInternalVMContext());
  async function settled() { await until(() => w.eval('!pending && !refreshTask && identityLoaded && scriptLoaded && profilesLoaded')); }
  const refresh = () => w.eval('refresh()');
  const input = (selector, value) => { $(selector).value = value; $(selector).dispatchEvent(new w.Event('input', { bubbles: true })); };
  return { dom, w, $, calls, state, settings, faults, settled, refresh, input, offline: value => { offline = value; }, confirm: value => { confirm = value; } };
}

test('connection boot, Linux discovery and encrypted-host gating', async t => {
  const f = fixture(); t.after(() => f.dom.window.close());
  await f.settled();
  assert.equal(f.$('#nameMetric').textContent, 'Mayavi');
  assert.equal(f.w.document.querySelectorAll('.profile').length, 11);
  assert.equal(f.$('#runBtn').disabled, true);
  f.$('#startBtn').click(); await f.settled();
  const posts = f.calls.filter(c => c.method === 'POST');
  assert.deepEqual(posts.slice(0, 2).map(c => [c.url, c.body.mode || c.body.duration]), [['/api/emul/mode', 'beacon'], ['/api/emul/start', '30']]);
  Object.assign(f.state.ble, { state: 'connected', advertising: false, connected: true, ready: false });
  await f.refresh(); assert.equal(f.$('#runBtn').disabled, true);
  Object.assign(f.state.ble, { state: 'ready', ready: true });
  await f.refresh(); assert.equal(f.$('#runBtn').disabled, false);
  assert.equal(f.$('#saveIdentity').disabled, true);
});

test('Linux shortcut presets, saved text and run/stop lifecycle', async t => {
  const f = fixture(); t.after(() => f.dom.window.close()); await f.settled();
  for (const shortcut of ['CTRL ALT t', 'SUPER ENTER', 'SUPER q', 'none']) {
    f.$('#terminalShortcut').value = shortcut; f.$('#linuxBtn').click();
    const text = f.$('#script').value;
    assert.ok(text.includes("STRING printf 'Hello from Mayavi\\n'"));
    if (shortcut === 'none') assert.ok(!text.includes('CTRL ALT t\n'));
    else assert.ok(text.includes(shortcut + '\n'));
    assert.ok(!text.includes('powershell'));
  }
  f.$('#saveBtn').click(); await f.settled();
  assert.equal(f.$('#draftState').textContent, 'Stored on device');
  Object.assign(f.state.ble, { state: 'ready', connected: true, ready: true }); await f.refresh();
  f.$('#runBtn').click(); await f.settled();
  assert.equal(f.$('#runBtn').disabled, true);
  assert.equal(f.$('#stopPayloadBtn').disabled, false);
  assert.equal(f.calls.find(c => c.url === '/api/payload/run').body.countdown, '3000');
  f.$('#stopPayloadBtn').click(); await f.settled();
  assert.equal(f.$('#stopPayloadBtn').disabled, true);
  assert.equal(f.$('#runBtn').disabled, false);
});

test('offline recovery preserves drafts and visible action errors', async t => {
  const f = fixture(); t.after(() => f.dom.window.close()); await f.settled();
  f.input('#script', 'STRING Keep my draft');
  f.offline(true); await f.refresh();
  assert.equal(f.$('#statePill').textContent, 'Offline');
  assert.equal(f.$('#saveBtn').disabled, true);
  assert.equal(f.$('#startBtn').disabled, true);
  f.offline(false); await f.refresh();
  assert.equal(f.$('#script').value, 'STRING Keep my draft');
  f.$('[data-tab="settings"]').click();
  f.faults.set('/api/emul/name', 'Name rejected');
  f.$('#saveIdentity').click(); await f.settled();
  assert.equal(f.$('#notice').hidden, false);
  assert.equal(f.$('#notice').textContent, 'Name rejected');
  assert.ok(f.$('#notice').classList.contains('bad'));
});

test('identity preserves profile, validates appearance before posting, and keeps editing state', async t => {
  const f = fixture(); t.after(() => f.dom.window.close()); await f.settled();
  f.input('#name', 'Linux keyboard');
  await f.w.eval('loadIdentity()');
  assert.equal(f.$('#name').value, 'Linux keyboard');
  f.$('#saveIdentity').click(); await f.settled();
  assert.ok(!f.calls.some(c => c.url === '/api/emul/appearance'));
  const count = f.calls.filter(c => c.method === 'POST').length;
  f.input('#appearance', '0xZZZZ'); f.$('#saveIdentity').click(); await f.settled();
  assert.equal(f.calls.filter(c => c.method === 'POST').length, count);
});

test('UTF-8 limits, preset cancellation and network validation/reboot', async t => {
  const f = fixture(); t.after(() => f.dom.window.close()); await f.settled();
  f.input('#script', 'é'.repeat(2049));
  assert.equal(f.$('#saveBtn').disabled, true);
  assert.ok(f.$('#scriptSize').textContent.startsWith('4098'));
  f.confirm(false); f.$('#textBtn').click();
  assert.equal(f.$('#script').value, 'é'.repeat(2049));
  f.input('#script', 'STRING Keep');
  f.input('#apPass', 'short'); f.$('#saveAp').click(); await f.settled();
  assert.ok(f.$('#notice').textContent.includes('8–63'));
  assert.ok(!f.calls.some(c => c.url === '/api/settings' && c.method === 'POST'));
  f.input('#apPass', 'valid-password'); f.$('#saveAp').click(); await f.settled();
  assert.ok(!f.calls.some(c => c.url === '/api/settings' && c.method === 'POST'));
  f.confirm(true); f.$('#saveAp').click();
  await until(() => f.w.document.body.textContent.includes('NETWORK UPDATED'));
  assert.ok(f.w.document.body.textContent.includes('Mayavi-1234'));
});

test('all tab routes, labels and masked network password', async t => {
  const f = fixture(); t.after(() => f.dom.window.close()); await f.settled();
  for (const tab of ['connect', 'payloads', 'settings']) {
    f.$(`[data-tab="${tab}"]`).click();
    assert.ok(f.$(`#tab-${tab}`).classList.contains('active'));
    assert.equal(f.$(`[data-tab="${tab}"]`).getAttribute('aria-current'), 'page');
  }
  assert.equal(f.$('#apPass').type, 'password');
  const ids = [...f.w.document.querySelectorAll('[id]')].map(el => el.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const input of f.w.document.querySelectorAll('input, select, textarea')) assert.ok(f.$(`label[for="${input.id}"]`), input.id);
});
