import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

import { sessionsDb } from '@/modules/database/index.js';
import { codexPermissions, createCodexPermissionQueue, registerCodexPermissionHook } from '@/modules/tmux/codex-permission-hook.js';
import { createCodexTerminalMonitor } from '@/modules/tmux/codex-terminal-monitor.js';
import { tmuxService } from '@/modules/tmux/tmux.service.js';

test('permission decisions bind one live hook to its owning chat', async () => {
  const queue = createCodexPermissionQueue();
  let live = true;
  const decision = queue.wait('owner', 'Write-Output ok', 1000, () => Promise.resolve(live), new AbortController().signal);
  assert.equal(queue.prompt('owner')?.body[0], 'Write-Output ok');
  const callback = queue.prompt('owner')!.codexQuestionId!;
  assert.equal(await queue.choose('other', callback, 0), false);
  assert.equal(await queue.choose('owner', callback, 0), true);
  assert.equal(await decision, true);
  assert.equal(queue.prompt('owner'), null);
  assert.equal(await queue.choose('owner', callback, 0), false);

  const next = queue.wait('owner', 'Write-Output ok', 1000, () => Promise.resolve(live), new AbortController().signal);
  assert.equal(await queue.choose('owner', callback, 0), false);
  live = false;
  assert.equal(await queue.choose('owner', queue.prompt('owner')!.codexQuestionId!, 0), false);
  assert.equal(await next, false);
});

test('expiration and disconnect deny without any chat subscribers', async () => {
  const queue = createCodexPermissionQueue();
  const connection = new AbortController();
  const expires = queue.wait('owner', 'first command', 20, async () => true, connection.signal);
  const callback = queue.prompt('owner')!.codexQuestionId!;
  await delay(30);
  assert.equal(await expires, false);
  assert.equal(await queue.choose('owner', callback, 0), false);
  const disconnected = queue.wait('owner', 'second command', 1000, async () => true, connection.signal);
  connection.abort();
  assert.equal(await disconnected, false);
  assert.equal(queue.prompt('owner'), null);
});

test('the chat monitor displays and clears the hook without sending terminal keys', async (t) => {
  t.mock.method(sessionsDb, 'getSessionById', () => undefined);
  t.mock.method(tmuxService, 'listPanes', async () => []);
  const keys = t.mock.method(tmuxService, 'sendKeys', async () => {});
  const appId = randomUUID();
  const monitor = createCodexTerminalMonitor(() => false);
  const frames: Array<{ kind: string; prompt?: { codexQuestionId: string } }> = [];
  const socket = { readyState: 1, send: (data: string) => frames.push(JSON.parse(data)) };
  const connection = new AbortController();
  t.after(() => { monitor.unwatchSocket(socket); connection.abort(); });
  const decision = codexPermissions.wait(appId, 'Write-Output ok', 5000,
    async () => true, connection.signal);
  monitor.watch(appId, socket);
  for (let i = 0; i < 250 && !frames.some((frame) => frame.prompt); i++) await delay(10);
  const callback = frames.find((frame) => frame.kind === 'tui_prompt')?.prompt?.codexQuestionId;
  assert.ok(callback);
  assert.equal(await monitor.chooseOption(appId, 1, callback), true);
  assert.equal(await decision, false);
  for (let i = 0; i < 250 && frames.at(-1)?.kind !== 'tui_prompt_cleared'; i++) await delay(10);
  assert.equal(frames.at(-1)?.kind, 'tui_prompt_cleared');
  assert.equal(keys.mock.callCount(), 0);
});

test('the real worker emits the official decision and denies communication errors', async (t) => {
  const appId = randomUUID();
  const launch = await registerCodexPermissionHook(appId, 3000, async (id) => id === 'expected-thread');
  t.after(launch.revoke);
  function runWorker(description?: string) {
    const worker = spawn(process.execPath, ['bin/agentharbor-codex-turn-hook.mjs'], {
      env: { ...process.env, ...launch.env, AH_CODEX_TURN_STATUS: 'unused-on-permission' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    worker.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    worker.stdin.end(JSON.stringify({
      hook_event_name: 'PermissionRequest', session_id: 'expected-thread',
      tool_name: 'Bash', tool_input: { command: 'Write-Output ok', description },
    }));
    return once(worker, 'close').then(([code]) => {
      assert.equal(code, 0);
      // Parse the entire stdout just as Codex does. A trailing second JSON value is invalid.
      return JSON.parse(Buffer.concat(chunks).toString('utf8')).hookSpecificOutput?.decision.behavior;
    });
  }
  assert.equal(await runWorker('network-access example.test:443'), undefined);
  for (const [option, expected] of [[0, 'allow'], [1, 'deny']] as const) {
    const decision = runWorker();
    for (let i = 0; i < 250 && !codexPermissions.prompt(appId); i++) await delay(10);
    const callback = codexPermissions.prompt(appId)?.codexQuestionId;
    assert.ok(callback);
    assert.equal(await codexPermissions.choose(appId, callback, option), true);
    assert.equal(await decision, expected);
  }
  launch.revoke();
  assert.equal(await runWorker(), 'deny');
});
