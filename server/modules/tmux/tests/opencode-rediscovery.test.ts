import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { OpenCodeRuntimeSnapshot } from '@/shared/types.js';

import { createOpenCodeWindows } from '../opencode-windows.service.js';
import { createTmuxService } from '../tmux.service.js';

function fixture(t: TestContext, options: { observerTimeoutMs?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-open-live-'));
  const cwd = fs.realpathSync(root);
  const generation = randomUUID();
  const dir = path.join(root, 'opencode-tui', generation);
  fs.mkdirSync(dir, { recursive: true });
  const pane = { windowId: '@2', windowName: 'any', paneId: '%2', panePid: 42, cwd, dead: false, command: '', currentCommand: '' };
  const tag = JSON.stringify({ appId: 'one', cwd, generation, nativeCwd: cwd, windows: false, initialSessionId: null,
    paneId: pane.paneId, panePid: pane.panePid });
  const nativeId = 'ses_bound';
  const user = { id: 'msg_1', digest: 'aa' };
  const runtime: OpenCodeRuntimeSnapshot = { launchedAt: Date.now(), pending: 0, nativeRetry: null, execution: null, work: [], overflow: false };
  const state = { generation, paneId: pane.paneId, pid: 400, at: Date.now(), cwd, challenge: '', route: 'session', routeEpoch: 2,
    sessionID: nativeId, firstSession: nativeId, draft: null as string | null, activity: 'idle', lastUser: { ...user }, runtime,
    editor: { y: 0, height: 1 } as { y: number; height: number } | null,
    receipt: { seq: 1, sessionID: nativeId, ...user }, cursor: 0 };
  const request = path.join(dir, 'request');
  fs.writeFileSync(request, '');
  const write = () => fs.writeFileSync(path.join(dir, 'snapshot.json'), JSON.stringify({ ...state, at: Date.now() }));
  write();
  let enabled = true;
  let pausedUntil = 0;
  const samples = new Set<string>();
  const timer = setInterval(() => {
    if (!enabled || Date.now() < pausedUntil) return;
    const nonce = fs.readFileSync(request, 'utf8');
    if (!nonce || samples.has(nonce)) return;
    samples.add(nonce);
    state.challenge = nonce;
    write();
  }, 15);
  t.after(() => { clearInterval(timer); fs.rmSync(root, { recursive: true, force: true }); });
  const tmux = createTmuxService({ socketName: 'unused' });
  t.mock.method(tmux, 'listPanes', async () => [pane]);
  t.mock.method(tmux, 'readWindowOption', async () => tag);
  const service = createOpenCodeWindows({ tmux, stateDir: root, ...options });
  return { service, nativeId, cwd, tmux, pane, state, dir, samples, stop: () => { enabled = false; },
    pause: (ms: number) => { pausedUntil = Date.now() + ms; }, write };
}

const emptyDraft = createHash('sha256').update('').digest('hex');
const composer = ['', '', '  ┃ Build · Fixture', '  ╹▀', ''];

test('idle closure rechecks the exact pane and gives a draft, viewer or queued input priority', async t => {
  const f = fixture(t);
  f.state.draft = emptyDraft;
  const holder = await f.service.find({ appId: 'one', cwd: f.cwd, sessionId: f.nativeId });
  assert.ok(holder);
  t.mock.method(f.tmux, 'capturePane', async () => composer);
  const kill = t.mock.method(f.tmux, 'killPane', async () => { f.stop(); });
  const viewers = t.mock.method(f.tmux, 'countViewers', async () => 1);
  assert.equal(await f.service.closeWhenIdle(holder, () => true), false);
  viewers.mock.mockImplementation(async () => 0);
  assert.equal(await f.service.closeWhenIdle(holder, () => false), false);
  f.state.draft = 'manual draft digest';
  assert.equal(await f.service.closeWhenIdle(holder, () => true), false);
  f.state.draft = emptyDraft;
  f.state.runtime.pending = 1;
  assert.equal(await f.service.closeWhenIdle(holder, () => true), false);
  f.state.runtime.pending = 0;
  assert.equal(await f.service.closeWhenIdle(holder, async () => { f.state.activity = 'active'; return true; }), false);
  f.state.activity = 'idle';
  assert.equal(kill.mock.callCount(), 0);
  assert.equal(await f.service.closeWhenIdle(holder, () => true), true);
  assert.deepEqual(kill.mock.calls.map(call => call.arguments), [[f.pane.paneId]]);
  assert.equal(fs.existsSync(f.dir), false);
});

test('background stop refuses duplicates and a picker-shaped transcript when the composer still has focus', async t => {
  const f = fixture(t);
  f.state.draft = emptyDraft;
  const holder = await f.service.find({ appId: 'one', cwd: f.cwd, sessionId: f.nativeId });
  assert.ok(holder);
  const keys = t.mock.method(f.tmux, 'sendKeys', async () => {});
  const title = 'sleep 10';
  const task = { id: 'sh_1', kind: 'shell' as const, owner: f.nativeId, title, startedAt: Date.now(), toolUseId: null };
  const screen = ['  ┃  Subagents  Shell  Terminals   esc', '  ┃  sleep 10', '  ┃  output enter  kill ctrl+d  tabs ←/→'];
  t.mock.method(f.tmux, 'capturePane', async () => [...composer.slice(0, -1), '  ↓ 1 shell  ctrl+p commands', ...screen]);
  f.state.runtime.work = [task, { ...task, id: 'sh_2' }];
  assert.equal(await f.service.stopBackgroundTask(holder, task.id), false);
  assert.deepEqual(keys.mock.calls.map(call => call.arguments[1]), []);
  f.state.runtime.work = [task];
  assert.equal(await f.service.stopBackgroundTask(holder, task.id), false);
  assert.deepEqual(keys.mock.calls.map(call => call.arguments[1]), [['Down']]);
});

test('a late Runtime veto clears only its exact injected native draft and sends no Enter', async t => {
  const f = fixture(t);
  f.state.draft = emptyDraft;
  const holder = await f.service.find({ appId: 'one', cwd: f.cwd, sessionId: f.nativeId });
  assert.ok(holder);
  t.mock.method(f.tmux, 'capturePane', async () => composer);
  let blocked = false;
  const keys = t.mock.method(f.tmux, 'sendKeys', async (_id: string, names: string[]) => {
    if (names[0] === 'C-u') f.state.draft = emptyDraft;
  });
  t.mock.method(f.tmux, 'pasteText', async (_id: string, text: string) => {
    f.state.draft = createHash('sha256').update(text).digest('hex');
    blocked = true;
  });
  await assert.rejects(f.service.send(holder, 'automatic continuation', undefined, [], undefined, () => !blocked), /Runtime input changed/);
  assert.equal(f.state.draft, emptyDraft);
  assert.deepEqual(keys.mock.calls.map(call => call.arguments[1]), [['C-u']]);
});

for (const exactFirst of [true, false]) {
  test('single-flight distinguishes a requested new chat and resume, exact first = ' + exactFirst, async t => {
    const f = fixture(t);
    const alias = path.join(f.cwd, 'alias');
    fs.symlinkSync(f.cwd, alias, 'junction');
    const exact = { appId: 'one', cwd: f.cwd, sessionId: f.nativeId };
    const newChat = { ...exact, sessionId: null };
    const [first, second] = exactFirst ? [exact, newChat] : [newChat, exact];
    const other = path.join(f.cwd, 'other');
    fs.mkdirSync(other);
    const [a, b, same, otherCwd] = await Promise.allSettled([f.service.ensure(first), f.service.ensure(second),
      f.service.ensure({ ...first, cwd: alias }), f.service.ensure({ ...first, cwd: other })]);
    assert.equal(a.status, 'fulfilled');
    assert.equal(b.status, 'rejected');
    assert.equal(same.status, 'fulfilled', 'canonical project aliases share the requested target');
    assert.equal(otherCwd.status, 'rejected', 'a different project cannot join the launch');
  });
}

test('stopped observer cannot supply current idle state to find, ensure or observe', async t => {
  const f = fixture(t, { observerTimeoutMs: 400 });
  const target = { appId: 'one', cwd: f.cwd, sessionId: f.nativeId };
  const h = await f.service.ensure(target);
  f.stop();
  await Promise.all([f.service.ensure(target), f.service.find(target), f.service.observe(h)]
    .map(result => assert.rejects(result, /observer.*unavailable/i)));
});

test('a missing observer response can recover from a multi-second pause without failing', async t => {
  const f = fixture(t);
  const h = await f.service.ensure({ appId: 'one', cwd: f.cwd, sessionId: f.nativeId });
  f.pause(2800);
  assert.equal((await f.service.observe(h)).activity, 'idle');
});

test('simultaneous subscribers coalesce a live sample and see current activity', async t => {
  const f = fixture(t);
  const target = { appId: 'one', cwd: f.cwd, sessionId: f.nativeId };
  const h = await f.service.ensure(target);
  const before = f.samples.size;
  f.state.activity = 'active';
  const results = await Promise.all(Array.from({ length: 10 }, () => f.service.observe(h)));
  assert.ok(results.every(s => s.activity === 'active'));
  assert.equal(f.samples.size - before, 1);
});

test('a live subscriber and a send cannot overwrite each other\'s challenge', async t => {
  const f = fixture(t);
  const h = await f.service.ensure({ appId: 'one', cwd: f.cwd, sessionId: f.nativeId });
  for (const observeFirst of [true, false]) {
    const read = observeFirst ? f.service.observe(h) : undefined;
    const send = assert.rejects(f.service.send(h, 'retain draft'), /composer|draft/i);
    const [state] = await Promise.all([read ?? f.service.observe(h), send]);
    assert.equal(state.activity, 'idle');
  }
});

for (const field of ['id', 'digest'] as const) {
  test('Terminal-origin association requires the receipt and native user to share ' + field, async t => {
    const f = fixture(t);
    f.state.receipt[field] = 'different';
    f.write();
    const target = { appId: 'one', cwd: f.cwd, sessionId: null };
    await assert.rejects(f.service.find(target), /switched|receipt|association/i);
    f.state.receipt[field] = f.state.lastUser[field];
    f.write();
    assert.equal((await f.service.find(target))?.sessionId, f.nativeId);
  });
}
