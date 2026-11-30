const { test } = require('node:test');
const assert = require('node:assert/strict');
const library = require('../data/presets.js');

test('every OS template generates bounded ASCII scripts with supported instructions', () => {
  let total = 0;
  for (const os of Object.keys(library.targets)) {
    for (const preset of library.list(os)) {
      const script = library.build(os, preset.id);
      assert.ok(script.length <= 4096);
      assert.match(script, /^[\x20-\x7e\n]+$/);
      for (const line of script.trimEnd().split('\n')) {
        assert.match(line, /^(REM |STRING |DEFAULTDELAY \d+$|DELAY \d+$|ENTER$|(?:CTRL|ALT|GUI|CMD|SUPER|SHIFT)(?: (?:CTRL|ALT|GUI|CMD|SUPER|SHIFT))* (?:[a-z]|SPACE|ENTER)$)/);
      }
      total++;
    }
  }
  assert.equal(total, 16);
  assert.throws(() => library.build('linux', 'notepad'));
  assert.throws(() => library.build('unknown', 'text'));
});

test('greeting messages quote apostrophes and shell metacharacters as literals', () => {
  const message = "O'Brien \"$USER\" $(printf WRONG) `printf WRONG` ; & \\";
  for (const os of ['linux', 'macos']) {
    const script = library.build(os, 'greeting', { message });
    const command = script.split('\n').find(line => line.startsWith('STRING printf ')).slice(7);
    assert.equal(command, String.raw`printf '%s\n' 'O'\''Brien "$USER" $(printf WRONG) \`printf WRONG\` ; & \'`.replaceAll('\\`', '`'));
  }
  assert.ok(library.build('windows', 'greeting', { message: "O'Brien" }).includes("Write-Output 'O''Brien'"));
});

test('terminal launch sequences and browser modifiers belong to the chosen OS', () => {
  assert.ok(library.build('windows', 'greeting').includes('GUI r\n'));
  assert.ok(library.build('windows', 'greeting').includes('STRING powershell\n'));
  assert.ok(library.build('macos', 'greeting').includes('CMD SPACE\n'));
  assert.ok(library.build('macos', 'greeting').includes('CMD n\n'));
  for (const shortcut of ['CTRL ALT t', 'SUPER ENTER', 'SUPER q']) assert.ok(library.build('linux', 'greeting', { shortcut }).includes(shortcut + '\n'));
  assert.ok(!library.build('linux', 'greeting', { shortcut: 'none' }).includes('CTRL ALT t\n'));
  assert.ok(library.build('macos', 'browser').includes('CMD l\n'));
  assert.ok(library.build('windows', 'browser').includes('CTRL l\n'));
  assert.ok(library.build('linux', 'system').includes('STRING uname -sr\n'));
  assert.ok(library.build('macos', 'system').includes('STRING sw_vers\n'));
});

test('invalid input never becomes additional script instructions', () => {
  for (const message of ['', 'Hello\nENTER', 'Hello\rENTER', 'नमस्ते', 'a\tb']) assert.throws(() => library.build('linux', 'text', { message }));
  for (const command of ['', 'date\nENTER', 'date\rSTRING bad']) assert.throws(() => library.build('macos', 'command', { command }));
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'https://user:pass@example.com', 'https://example.com\nENTER']) assert.throws(() => library.build('windows', 'browser', { url }));
  for (const delay of [0, 10001, 'oops', 1500.5]) assert.throws(() => library.build('linux', 'greeting', { delay }));
  assert.throws(() => library.build('linux', 'greeting', { shortcut: 'CTRL ALT t\nENTER' }));
  assert.throws(() => library.build('linux', 'text', { message: 'a'.repeat(4096) }));
});
