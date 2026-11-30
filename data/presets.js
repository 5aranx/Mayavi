/* Local template library. Building a script never sends it to the device. */
(function (root) {
  'use strict';
  const targets = {
    windows: { name: 'Windows', detail: 'Run dialog · PowerShell', hint: 'Uses Win+R and Windows PowerShell. Keep the desktop unlocked and close any first-run app dialogs.', command: 'Get-Date', system: "Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version" },
    linux: { name: 'Linux', detail: 'Your desktop · Your shortcuts', hint: 'Terminal shortcuts depend on your desktop. Choose the binding you use, or focus an empty shell prompt with “Already open”.', command: 'date', system: 'uname -sr' },
    macos: { name: 'macOS', detail: 'Spotlight · Command shortcuts', hint: 'Uses Command+Space for Spotlight and Command+N for a new Terminal window. Complete any Bluetooth Keyboard Setup Assistant first.', command: 'date', system: 'sw_vers' },
  };
  const catalog = [
    { id: 'text', name: 'Typing test', category: 'START HERE', icon: 'Aa', description: 'Type a message in the editor you already have open.', fields: ['message'], requirement: 'Focus an empty text document before the countdown ends. This template does not open an app.' },
    { id: 'notepad', name: 'Notepad greeting', category: 'WINDOWS APP', icon: '▤', description: 'Launch Notepad and type into a new document.', only: 'windows', fields: ['message', 'delay'], requirement: 'Requires Windows Notepad. Ctrl+N opens a new document after the app launches; dismiss first-run prompts beforehand.' },
    { id: 'greeting', name: 'Terminal greeting', category: 'TERMINAL', icon: '>_', description: 'Open a terminal and print your message.', fields: ['message', 'delay', 'terminal'], requirement: 'Starts a shell using the selected launch sequence, then prints a greeting. Increase app startup wait on slower hosts.' },
    { id: 'system', name: 'System information', category: 'READ ONLY', icon: 'i', description: 'Display the host operating system and version.', fields: ['delay', 'terminal'], requirement: 'Runs a read-only command in the terminal. It does not save or transmit the output.' },
    { id: 'browser', name: 'Open a web page', category: 'BROWSER', icon: '↗', description: 'Navigate to an address in your focused browser.', fields: ['url'], requirement: 'Open and focus a browser before running. This replaces the current tab’s address; the target needs internet for public websites.' },
    { id: 'command', name: 'Custom command', category: 'YOUR SCRIPT', icon: '$', description: 'Prepare one command for the selected host’s shell.', fields: ['command', 'delay', 'terminal'], requirement: 'Review the exact command below. It runs with the permissions of the signed-in user; no elevation is requested.' },
  ];
  const shortcuts = ['CTRL ALT t', 'SUPER ENTER', 'SUPER q', 'none'];
  function singleLine(value, name) {
    const text = String(value ?? '');
    if (!text.trim()) throw new Error(`${name} cannot be empty.`);
    if (!/^[\x20-\x7e]+$/.test(text)) throw new Error(`${name} must be a single line of ASCII text (US keyboard layout).`);
    return text;
  }
  function shellQuote(text) { return "'" + text.replace(/'/g, "'\\''") + "'"; }
  function list(target) { return catalog.filter(item => !item.only || item.only === target); }
  function build(target, id, options = {}) {
    const os = targets[target];
    const preset = list(target).find(item => item.id === id);
    if (!os || !preset) throw new Error('Choose a template for a supported operating system.');
    let delay = Number(options.delay ?? 1500);
    if (preset.fields.includes('delay') && (!Number.isInteger(delay) || delay < 500 || delay > 10000)) throw new Error('App startup wait must be 500–10000 milliseconds.');
    const lines = [`REM ${os.name} / ${preset.name}`, 'DEFAULTDELAY 30'];
    const launchTerminal = () => {
      if (target === 'windows') lines.push('GUI r', 'DELAY 700', 'STRING powershell', 'ENTER', `DELAY ${delay}`);
      if (target === 'linux') {
        const shortcut = options.shortcut || 'CTRL ALT t';
        if (!shortcuts.includes(shortcut)) throw new Error('Select a supported Linux terminal shortcut.');
        if (shortcut !== 'none') lines.push(shortcut, `DELAY ${delay}`);
        else lines.push('REM Focus an empty terminal prompt before running', 'DELAY 500');
      }
      if (target === 'macos') lines.push('CMD SPACE', 'DELAY 700', 'STRING Terminal', 'ENTER', `DELAY ${delay}`, 'CMD n', `DELAY ${delay}`);
    };
    let message;
    if (preset.fields.includes('message')) message = singleLine(options.message ?? 'Hello from Mayavi', 'Message');
    if (id === 'text') lines.push('REM Focus an empty text editor before running', 'DELAY 500', `STRING ${message}`);
    if (id === 'notepad') lines.push('GUI r', 'DELAY 700', 'STRING notepad', 'ENTER', `DELAY ${delay}`, 'CTRL n', 'DELAY 500', `STRING ${message}`);
    if (['greeting', 'system', 'command'].includes(id)) {
      launchTerminal();
      const greeting = target === 'windows' ? `Write-Output '${(message || '').replace(/'/g, "''")}'` : `printf '%s\\n' ${shellQuote(message || '')}`;
      const command = id === 'greeting' ? greeting : id === 'system' ? os.system : singleLine(options.command ?? os.command, 'Command');
      lines.push(`STRING ${command}`, 'ENTER');
    }
    if (id === 'browser') {
      const input = singleLine(options.url ?? 'https://example.com', 'URL');
      let url;
      try { url = new URL(input); } catch (_) { throw new Error('Enter a full http:// or https:// URL.'); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Use an HTTP or HTTPS URL without embedded credentials.');
      lines.push('REM Focus a web browser before running', target === 'macos' ? 'CMD l' : 'CTRL l', 'DELAY 400', `STRING ${url.href}`, 'ENTER');
    }
    const script = lines.join('\n') + '\n';
    if (script.length > 4096) throw new Error('Generated script exceeds the 4096-byte device limit.');
    return script;
  }
  const api = { targets, list, build };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MayaviPresets = api;
})(typeof window !== 'undefined' ? window : globalThis);
