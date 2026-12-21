import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { expandPath, suggestFolders } from '../src/config.js';
import { permissionBody, rememberOption, summarizeContext, toMessages } from '../src/format.js';
import { unitFile } from '../src/service.js';

test('long replies split within the limit, with code fences closed and reopened', () => {
  const code = Array.from({ length: 300 }, (_, i) => `const value${i} = ${i};`).join('\n');
  const messages = toMessages(`Intro\n\`\`\`js\n${code}\n\`\`\`\nOutro`);
  assert.ok(messages.length > 2);
  for (const m of messages) {
    assert.ok(m.length <= 2000);
    assert.equal((m.match(/```/g) ?? []).length % 2, 0);
  }
  assert.ok(messages[1].startsWith('```js\n'));
  assert.equal(messages.join('\n').match(/const value/g).length, 300);
});

test('one enormous line loses nothing', () => {
  const messages = toMessages('x'.repeat(9000));
  assert.ok(messages.every((m) => m.length <= 2000));
  assert.equal(messages.join('').length, 9000);
});

test('tables are fenced, and tables already in code are left alone', () => {
  assert.equal(toMessages('| a | b |\n|---|---|\n| 1 | 2 |\nafter')[0], '```\n| a | b |\n|---|---|\n| 1 | 2 |\n```\nafter');
  const fenced = '```\n| a |\n|---|\n```';
  assert.deepEqual(toMessages(fenced), [fenced]);
});

test('permission previews show the whole change', () => {
  const { text } = permissionBody('Edit', { file_path: '/p/a.js', old_string: 'one\ntwo', new_string: 'three' }, '/p');
  assert.equal(text, 'a.js\n- one\n- two\n+ three');
});

test('remember option never widens a saved rule into a mode change', () => {
  const rule = { type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'ls' }] };
  const mode = { type: 'setMode', mode: 'acceptEdits' };
  assert.deepEqual(rememberOption([rule, mode]).updates, [rule]);
  assert.deepEqual(rememberOption([mode]).updates, [mode]);
  assert.equal(rememberOption([]), undefined);
});

test('context report is boiled down to what uses space', () => {
  const report = [
    '## Context Usage', '', '**Model:** claude-opus-5-5  ', '**Tokens:** 123.8k / 400k (31%)', '',
    '### Estimated usage by category', '', '| Category | Tokens | Percentage |', '|----------|--------|------------|',
    '| System prompt | 2.8k | 0.7% |', '| MCP tools (deferred) | 32.7k | 8.2% |', '| Messages | 711 | 0.2% |', '',
    '### MCP Tools', '', '| Tool | Server | Tokens |', '|---|---|---|', '| x | y | 155 |',
  ].join('\n');
  const summary = summarizeContext(report);
  assert.match(summary, /123\.8k of 400k tokens used \(31%\)/);
  assert.match(summary, /`█{6}░{14}`/);
  assert.match(summary, /System prompt +2\.8k +0\.7%\nMessages +711 +0\.2%\n```/);
  assert.doesNotMatch(summary, /deferred|155/);
  assert.equal(summarizeContext('something new'), 'something new');
});

test('folders resolve and complete against the projects root', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'persimmon-'));
  fs.mkdirSync(path.join(root, 'api/src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'web'));
  fs.writeFileSync(path.join(root, 'notes.txt'), '');
  assert.equal(expandPath('api', root), path.join(root, 'api'));
  assert.equal(expandPath('~/x', root), path.join(os.homedir(), 'x'));
  assert.deepEqual(suggestFolders('', root).map((f) => path.basename(f)).sort(), ['api', 'web']);
  assert.deepEqual(suggestFolders('we', root), [path.join(root, 'web')]);
  assert.deepEqual(suggestFolders('api/', root), [path.join(root, 'api/src')]);
  assert.deepEqual(suggestFolders('missing/x', root), []);
  fs.rmSync(root, { recursive: true });
});

test('systemd unit quotes paths and escapes specifiers', () => {
  const unit = unitFile({ user: 'dev', home: '/home/dev', node: '/usr/bin/node', bin: '/opt/a b/p.js', envPath: '/x%y:/bin', persimmonHome: '/home/dev/.persimmon' });
  assert.match(unit, /^ExecStart="\/usr\/bin\/node" "\/opt\/a b\/p\.js" start$/m);
  assert.match(unit, /^Environment="PATH=\/x%%y:\/bin"$/m);
  assert.match(unit, /^User=dev$/m);
});
