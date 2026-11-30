import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { createOpenCodeWindows } from '../opencode-windows.service.js';
import { createTmuxService } from '../tmux.service.js';

function fixture(t: TestContext) {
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
  const state = { generation, paneId: pane.paneId, pid: 400, at: Date.now(), cwd, challenge: '', route: 'session', routeEpoch: 2,
    sessionID: nativeId, firstSession: nativeId, draft: null, activity: 'idle', lastUser: { ...user },
    receipt: { seq: 1, sessionID: nativeId, ...user }, cursor: 0 };
  const request = path.join(dir, 'request');
  fs.writeFileSync(request, '');
  const write = () => fs.writeFileSync(path.join(dir, 'snapshot.json'), JSON.stringify({ ...state, at: Date.now() }));
  write();
  let enabled = true;
  const samples = new Set<string>();
  const timer = setInterval(() => {
    if (!enabled) return;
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
  const service = createOpenCodeWindows({ tmux, stateDir: root });
  return { service, nativeId, cwd, tmux, pane, state, samples, stop: () => { enabled = false; }, write };
}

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
  const f = fixture(t);
  const target = { appId: 'one', cwd: f.cwd, sessionId: f.nativeId };
  const h = await f.service.ensure(target);
  f.stop();
  await Promise.all([f.service.ensure(target), f.service.find(target), f.service.observe(h)]
    .map(result => assert.rejects(result, /observer.*unavailable/i)));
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
