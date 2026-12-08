import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  agyFromWhereOutput,
  buildManagerArgs,
  capOutput,
  defaultAgyCandidates,
  downloadScript,
  ensureScript,
  findAgyPath,
  parseStatus,
  readConfig,
  runCommand,
  toWindowsPath,
  toWslPath,
  writeConfig,
} from './patcher-store.mjs';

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

test('downloads manager.py once and reuses it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-patcher-'));
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return { ok: true, text: async () => 'print(1)\n' }; };
  const first = await ensureScript({ dir, fetchImpl });
  const second = await ensureScript({ dir, fetchImpl });
  assert.equal(first.downloaded, true);
  assert.equal(second.downloaded, false);
  assert.equal(calls, 1);
  assert.equal(fs.readFileSync(first.path, 'utf8'), 'print(1)\n');
});

test('reports a failed download with the HTTP status', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-patcher-'));
  const fetchImpl = async () => ({ ok: false, status: 503, text: async () => '' });
  await assert.rejects(() => ensureScript({ dir, fetchImpl }), /download failed \(503\)/i);
});

test('reports the underlying network cause when the download fetch fails', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-patcher-'));
  const fetchImpl = async () => {
    const error = new Error('fetch failed');
    error.cause = new Error('getaddrinfo ENOTFOUND raw.githubusercontent.com');
    throw error;
  };
  await assert.rejects(() => ensureScript({ dir, fetchImpl }), /ENOTFOUND raw\.githubusercontent\.com/);
});

test('aborts a stalled download at the timeout', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-patcher-'));
  const fetchImpl = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')));
  });
  await assert.rejects(() => downloadScript({ dir, fetchImpl, timeoutMs: 50 }), /timed out/i);
});

test('passes an abort signal to the download fetch', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-patcher-'));
  let signal = null;
  const fetchImpl = async (_url, init) => {
    signal = init?.signal ?? null;
    return { ok: true, text: async () => 'print(1)\n' };
  };
  await ensureScript({ dir, fetchImpl });
  assert.ok(signal instanceof AbortSignal);
});

test('round-trips settings and writes owner-only config', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-patcher-'));
  const configPath = path.join(dir, 'config.json');
  assert.deepEqual(readConfig(configPath), { agyPath: '', pythonPath: '' });
  writeConfig(configPath, { agyPath: ' C:\\x\\agy.exe ', pythonPath: '' });
  assert.deepEqual(readConfig(configPath), { agyPath: 'C:\\x\\agy.exe', pythonPath: '' });
});

test('reads the first path from where output', () => {
  assert.equal(agyFromWhereOutput('C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe\r\n'), 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe');
  assert.equal(agyFromWhereOutput('INFO: Could not find files\n'), null);
});

test('offers Windows and WSL fallback candidates', () => {
  assert.deepEqual(
    defaultAgyCandidates({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' } }),
    ['C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe'],
  );
  assert.deepEqual(
    defaultAgyCandidates({ platform: 'linux', env: {}, userNames: ['me', 'you'] }),
    ['/mnt/c/Users/me/AppData/Local/agy/bin/agy.exe', '/mnt/c/Users/you/AppData/Local/agy/bin/agy.exe'],
  );
});

test('falls back to a standard install path when where fails', async () => {
  const found = await findAgyPath({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' },
    run: async () => ({ code: 1, output: 'not found' }),
    existsSync: (p) => p.endsWith('agy.exe'),
  });
  assert.equal(found, 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe');
});

test('falls back to WSL paths already mounted under /mnt when where cannot run', async () => {
  const found = await findAgyPath({
    platform: 'linux',
    env: {},
    userNames: ['me'],
    run: async () => ({ code: 127, output: '' }),
    existsSync: (p) => p === '/mnt/c/Users/me/AppData/Local/agy/bin/agy.exe',
  });
  assert.equal(found, '/mnt/c/Users/me/AppData/Local/agy/bin/agy.exe');
});
