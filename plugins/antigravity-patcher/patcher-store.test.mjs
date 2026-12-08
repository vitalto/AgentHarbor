import test from 'node:test';
import assert from 'node:assert/strict';

import { buildManagerArgs, capOutput, parseStatus, runCommand, toWindowsPath, toWslPath } from './patcher-store.mjs';

test('translates Windows drive paths to WSL mount paths', () => {
  assert.equal(toWslPath('C:\\Users\\me\\agy.exe'), '/mnt/c/Users/me/agy.exe');
  assert.equal(toWslPath('D:/Tools/agy.exe'), '/mnt/d/Tools/agy.exe');
  assert.equal(toWslPath('/usr/bin/agy'), null);
  assert.equal(toWslPath('\\\\server\\share\\agy.exe'), null);
});

test('translates WSL mount paths back to Windows paths', () => {
  assert.equal(toWindowsPath('/mnt/c/Users/me/agy.exe'), 'C:\\Users\\me\\agy.exe');
  assert.equal(toWindowsPath('C:\\Users\\me\\agy.exe'), null);
});

test('parses patched, unpatched, and missing status output', () => {
  assert.deepEqual(
    parseStatus('  target: C:\\x\\agy.exe\n  [ok] status: unpatched\n'),
    { state: 'unpatched', target: 'C:\\x\\agy.exe' },
  );
  assert.deepEqual(parseStatus('  [ok] status: patched\n'), { state: 'patched', target: null });
  assert.deepEqual(parseStatus('  [!!] not found (use --path-cli to point at it)\n'), { state: 'not-found', target: null });
  assert.deepEqual(parseStatus(''), { state: 'unknown', target: null });
});

test('builds manager.py arguments with an explicit target', () => {
  assert.deepEqual(
    buildManagerArgs({ scriptPath: '/p/manager.py', agyPath: 'C:\\x\\agy.exe', action: 'patch' }),
    ['/p/manager.py', '--path-cli', 'C:\\x\\agy.exe', 'patch', 'cli'],
  );
  assert.deepEqual(
    buildManagerArgs({ scriptPath: '/p/manager.py', agyPath: null, action: 'status' }),
    ['/p/manager.py', 'status', 'cli'],
  );
});

test('caps output from the end and marks truncation', () => {
  assert.equal(capOutput('abcdefghij', 4), '... (truncated)\nghij');
  assert.equal(capOutput('short', 100), 'short');
});

test('runs a command and collects stdout and stderr', async () => {
  const result = await runCommand({
    command: process.execPath,
    args: ['-e', 'console.log("out"); console.error("err")'],
  });
  assert.equal(result.code, 0);
  assert.match(result.output, /out/);
  assert.match(result.output, /err/);
  assert.equal(result.timedOut, false);
});

test('kills a hung command at the timeout', async () => {
  const result = await runCommand({
    command: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 5000)'],
    timeoutMs: 100,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.code, null);
});
