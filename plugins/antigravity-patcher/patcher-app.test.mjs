import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

import { createPatcherApp } from './patcher-app.mjs';

function makeApp(overrides = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-patcher-app-'));
  const calls = [];
  const app = createPatcherApp({
    dataDir,
    platform: 'linux',
    env: {},
    fetchImpl: async () => ({ ok: true, text: async () => 'print(1)\n' }),
    findAgy: async () => 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe',
    run: async (command, args) => {
      calls.push({ command, args });
      const output = args.includes('patch')
        ? '  [ok] CLI patched\n'
        : '  target: C:\\x\\agy.exe\n  [ok] status: unpatched\n';
      return { code: 0, output, timedOut: false };
    },
    ...overrides,
  });
  return { app, calls, dataDir };
}

test('GET /state downloads the script, finds agy, and reports status', async () => {
  const { app, calls } = makeApp();
  const { status, payload } = await app.handle({ method: 'GET', path: '/state' });
  assert.equal(status, 200);
  assert.equal(payload.scriptInstalled, true);
  assert.equal(payload.agyPath, 'C:\\Users\\me\\AppData\\Local\\agy\\bin\\agy.exe');
  assert.equal(payload.state.state, 'unpatched');
  assert.equal(calls[0].args.at(-2), 'status');
});

test('POST /action patch runs patch cli and refreshes status', async () => {
  const { app, calls } = makeApp();
  const { payload } = await app.handle({ method: 'POST', path: '/action', body: { action: 'patch' } });
  assert.match(payload.output, /CLI patched/);
  assert.equal(calls.filter((call) => call.args.includes('patch')).length, 1);
});

test('custom agy path from PUT /config is used instead of discovery', async () => {
  const { app, calls } = makeApp();
  await app.handle({ method: 'PUT', path: '/config', body: { agyPath: '/opt/agy.exe', pythonPath: '' } });
  await app.handle({ method: 'GET', path: '/state' });
  const statusCall = calls.find((call) => call.args.includes('status'));
  assert.equal(statusCall.args[2], '/opt/agy.exe');
});

test('requests serialize instead of running concurrently', async () => {
  let active = 0;
  let maxActive = 0;
  const { app } = makeApp({
    run: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return { code: 0, output: 'status: unpatched\n' };
    },
  });
  await Promise.all([
    app.handle({ method: 'POST', path: '/action', body: { action: 'patch' } }),
    app.handle({ method: 'POST', path: '/action', body: { action: 'patch' } }),
  ]);
  assert.equal(maxActive, 1);
});

test('a status timeout is reported as an error payload', async () => {
  const { app } = makeApp({ run: async () => ({ code: null, output: '', timedOut: true }) });
  const { payload } = await app.handle({ method: 'GET', path: '/state' });
  assert.match(payload.error, /timed out/i);
});

test('timeout is reported as an error payload, not an exception', async () => {
  const { app } = makeApp({ run: async () => ({ code: null, output: '', timedOut: true }) });
  const { payload } = await app.handle({ method: 'POST', path: '/action', body: { action: 'patch' } });
  assert.match(payload.error, /timed out/i);
});
