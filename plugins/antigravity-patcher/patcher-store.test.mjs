import test from 'node:test';
import assert from 'node:assert/strict';

import { buildManagerArgs, parseStatus, toWindowsPath, toWslPath } from './patcher-store.mjs';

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
