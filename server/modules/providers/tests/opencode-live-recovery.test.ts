import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, openCodeDb, sessionsDb } from '@/modules/database/index.js';
import { openCodeRuntime, openCodeTerminal } from '@/modules/providers/list/opencode/opencode-runtime.provider.js';
import { openCodeSessions } from '@/modules/providers/list/opencode/opencode-sessions.provider.js';
import type { NormalizedMessage } from '@/shared/types.js';
import { openCodeWindows } from '@/modules/tmux/index.js';

test('reopened native generation reads from zero and a bounded ring gap retains authoritative text', async t => {
  const priorDatabase = process.env.DATABASE_PATH;
  const root = await mkdtemp(path.join(os.tmpdir(), 'open-code-live-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'app.db');
  await initializeDatabase();
  sessionsDb.createAppSession('app', 'opencode', root);
  let gen = 'first';
  let phase = 'start';
  const afters: number[] = [];
  const frames: { id?: string; content?: string; text?: string }[] = [];
  const viewer = { readyState: 1, send(frame: string) { frames.push(JSON.parse(frame)); } };
  t.after(() => {
    openCodeTerminal.unwatch(viewer);
    closeConnection();
    if (priorDatabase === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = priorDatabase;
    return rm(root, { force: true, recursive: true });
  });
  t.mock.method(openCodeWindows, 'listAppIds', async () => phase === 'closed' ? [] : ['app']);
  t.mock.method(openCodeWindows, 'find', async () => ({ appId: 'app', cwd: root, sessionId: null, generation: gen }));
  t.mock.method(openCodeWindows, 'observe', async (holder: Awaited<ReturnType<typeof openCodeWindows.ensure>>, after = 0) => {
    if (phase === 'closed' || holder.generation !== gen) throw Error('replaced');
    holder.sessionId = 'native';
    const cursor = gen === 'first' ? 500 : phase === 'start' ? 8 : phase === 'gap' ? 600 : 601;
    if (gen === 'second') afters.push(after);
    const delta = phase === 'start' ? 'first live part' : 'retained suffix';
    const event = { seq: cursor, type: 'session.text.delta', data: { ordinal: 1, assistantMessageID: gen, delta } };
    return { generation: gen, cursor, activity: 'active', turn: 1, gap: phase === 'gap' && cursor > after,
      lastUser: { id: 'user' }, events: cursor > after ? [event] : [] };
  });
  t.mock.method(openCodeSessions, 'fetchHistory', async () => ({ messages: phase === 'start' ? [] : [
    { id: 'second:1', kind: 'text', role: 'assistant', content: 'complete native text' },
  ] }));
  async function until(predicate: () => boolean) {
    for (let count = 0; count < 60 && !predicate(); count++) await delay(50);
    assert.ok(predicate());
  }
  openCodeTerminal.watch('app', viewer);
  await until(() => frames.some(frame => frame.id === 'first:1'));
  gen = 'second';
  await until(() => afters.length > 0);
  assert.equal(afters[0], 0);
  assert.ok(frames.some(frame => frame.id === 'second:1' && frame.content === 'first live part'));
  phase = 'gap';
  await until(() => frames.some(frame => frame.content === 'complete native text'));
  phase = 'tail';
  await until(() => afters.includes(601));
  assert.ok(!frames.some(frame => frame.content?.includes('retained suffix')));
  const replay: string[] = [];
  const another = { readyState: 1, send(frame: string) { replay.push(frame); } };
  openCodeTerminal.watch('app', another);
  openCodeTerminal.unwatch(another);
  assert.ok(replay.some(frame => JSON.parse(frame).content === 'complete native text'));
  phase = 'closed';
  await until(() => frames.at(-1)?.text === 'unknown');
  await until(() => frames.at(-1)?.text === 'idle');
});

test('app completion hands the next terminal-origin turn to every viewer at the exact event boundary', async t => {
  const priorDatabase = process.env.DATABASE_PATH;
  const root = await mkdtemp(path.join(os.tmpdir(), 'open-code-handoff-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'app.db');
  await initializeDatabase();
  sessionsDb.createAppSession('mixed', 'opencode', root);
  sessionsDb.assignProviderSessionId('mixed', 'native');
  openCodeDb.bind('db', 'native', 'mixed');
  const holder = { appId: 'mixed', generation: 'gen', sessionId: 'native', cwd: root };
  let suffix = false;
  const events = [
    { seq: 101, type: 'session.inbox.enqueued', data: { id: 'app-user' } },
    { seq: 102, type: 'session.execution.started', data: {} },
    { seq: 103, type: 'session.text.delta', data: { assistantMessageID: 'app-answer', ordinal: 1, delta: 'old answer' } },
    { seq: 104, type: 'session.execution.succeeded', data: {} },
    { seq: 105, type: 'session.inbox.enqueued', data: { id: 'terminal-user' } },
    { seq: 106, type: 'session.execution.started', data: {} },
    { seq: 107, type: 'session.text.delta', data: { assistantMessageID: 'terminal-answer', ordinal: 1, delta: 'new prefix' } },
    { seq: 108, type: 'session.text.delta', data: { assistantMessageID: 'terminal-answer', ordinal: 1, delta: ' + suffix' } },
  ];
  t.mock.method(openCodeWindows, 'observe', async (_holder: unknown, after = 0) => {
    const cursor = after === 0 ? 100 : suffix ? 108 : 107;
    return { generation: 'gen', cursor, activity: cursor === 100 ? 'idle' : 'active',
      turn: cursor === 100 ? 90 : 106, lastUser: { id: 'terminal-user' }, gap: false,
      events: events.filter(event => event.seq > after && event.seq <= cursor) };
  });
  t.mock.method(openCodeWindows, 'send', async () => ({ sessionId: 'native', messageId: 'app-user', receiptCursor: 101 }));
  t.mock.method(openCodeSessions, 'fetchHistory', async (_id: string, options: { fromUserId?: string }) => ({
    messages: (options.fromUserId === 'app-user' ? ['app-user','terminal-user'] : ['terminal-user']).map(id => ({
      id, role: 'user', kind: 'text', content: id,
    })),
  }));
  function viewer() {
    const messages: NormalizedMessage[] = [];
    const socket = { readyState: 1, send(frame: string) { messages.push(JSON.parse(frame)); } };
    t.after(() => openCodeTerminal.unwatch(socket));
    return { messages, socket };
  }
  t.after(() => {
    closeConnection();
    if (priorDatabase === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = priorDatabase;
    return rm(root, { force: true, recursive: true });
  });
  const primary = viewer();
  const appMessages: NormalizedMessage[] = [];
  const run = openCodeRuntime.run('app prompt', { sessionId: 'mixed', preparedOpenCodeWindow: () => holder },
    { send: msg => appMessages.push(msg as NormalizedMessage) }, {} as never);
  openCodeTerminal.watch('mixed', primary.socket);
  await run;
  assert.ok(!appMessages.some(msg => msg.id.startsWith('terminal-')), 'later terminal rows were delivered in the old run');
  assert.ok(appMessages.some(msg => msg.id === 'app-answer:1' && msg.content === 'old answer'));
  assert.ok(appMessages.some(msg => msg.kind === 'complete' && msg.success));
  async function until(predicate: () => boolean) {
    for (let count = 0; count < 60 && !predicate(); count++) await delay(50);
    assert.ok(predicate());
  }
  await until(() => primary.messages.some(msg => msg.kind === 'status' && msg.text === 'active'));
  assert.equal(primary.messages.filter(msg => msg.content === 'new prefix').length, 1);
  const late = viewer();
  openCodeTerminal.watch('mixed', late.socket);
  assert.equal(late.messages.filter(msg => msg.content === 'new prefix').length, 1);
  suffix = true;
  await until(() => late.messages.some(msg => msg.content === 'new prefix + suffix'));
  assert.ok(!primary.messages.some(msg => msg.content === ' + suffix'));
});

test('closing a native picker publishes idle and preserves only actual terminal completions across polls', async t => {
  const priorDatabase = process.env.DATABASE_PATH;
  const root = await mkdtemp(path.join(os.tmpdir(), 'open-code-picker-status-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'app.db');
  await initializeDatabase();
  sessionsDb.createAppSession('picker', 'opencode', root);
  const frames: NormalizedMessage[] = [];
  const viewer = { readyState: 1, send(frame: string) { frames.push(JSON.parse(frame)); } };
  t.after(() => {
    openCodeTerminal.unwatch(viewer);
    closeConnection();
    if (priorDatabase === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = priorDatabase;
    return rm(root, { force: true, recursive: true });
  });

  // Attach while a menu covers a previously completed turn.
  let activity = 'waiting', cursor = 3, turn = 2;
  const events = [
    { seq: 2, type: 'session.execution.started', data: {} },
    { seq: 3, type: 'session.execution.succeeded', data: {} },
    { seq: 4, type: 'session.execution.started', data: {} },
    { seq: 5, type: 'session.execution.interrupted', data: {} },
    { seq: 300, type: 'session.execution.failed', data: {} },
  ];
  t.mock.method(openCodeWindows, 'listAppIds', async () => ['picker']);
  t.mock.method(openCodeWindows, 'find', async () => ({ appId: 'picker', cwd: root, sessionId: null, generation: 'gen' }));
  t.mock.method(openCodeWindows, 'dialog', async () => null);
  t.mock.method(openCodeWindows, 'observe', async (holder: Awaited<ReturnType<typeof openCodeWindows.ensure>>, after = 0) => {
    holder.sessionId = 'native';
    return { generation: 'gen', activity, cursor, turn, gap: cursor === 300 && after < 300,
      lastUser: { id: 'user' }, events: events.filter(e => e.seq > after && e.seq <= cursor) };
  });
  const history = t.mock.method(openCodeSessions, 'fetchHistory', async () => ({ messages: [] }));
  async function nextFrame(change: () => void, predicate: (frame: NormalizedMessage) => boolean) {
    const start = frames.length;
    change();
    for (let count = 0; count < 100; count++) {
      const match = frames.slice(start).find(predicate);
      if (match) return match;
      await delay(50);
    }
    assert.fail('Expected terminal frame after ' + JSON.stringify(frames.slice(start)));
  }
  await nextFrame(() => openCodeTerminal.watch('picker', viewer), m => m.kind === 'status' && m.text === 'waiting');
  const idle = await nextFrame(() => { activity = 'idle'; }, m => m.kind === 'complete' || m.text === 'idle');
  assert.equal(idle.kind, 'status', 'closing a menu must not acknowledge an execution');
  assert.equal(history.mock.callCount(), 1, 'mount recovered history once');

  await nextFrame(() => { activity = 'active'; cursor = turn = 4; }, m => m.text === 'active');
  await nextFrame(() => { activity = 'waiting'; cursor = 5; }, m => m.text === 'waiting');
  const interrupted = await nextFrame(() => { activity = 'idle'; }, m => m.kind === 'complete');
  assert.equal(interrupted.aborted, true, 'the native end can precede the idle snapshot');
  const failed = await nextFrame(() => { cursor = 300; turn = 240; }, m => m.kind === 'complete');
  assert.equal(failed.exitCode, 1, 'an end retained after a ring gap is authoritative');
  assert.equal(frames.filter(m => m.kind === 'complete').length, 2);
});

test('a closed OpenCode pane reports the pending selection only at the same native user boundary, including home', {
  skip: process.platform === 'win32',
}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'open-code-closed-selection-'));
  const cli = path.join(root, 'opencode');
  const database = path.join(root, 'native.db');
  const previous = { DATABASE_PATH: process.env.DATABASE_PATH, AH_OPENCODE_CMD: process.env.AH_OPENCODE_CMD };
  const db = new Database(database);
  t.after(async () => {
    closeConnection();
    db.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { force: true, recursive: true });
  });
  db.exec(await readFile(new URL('./fixtures/opencode-v2.sql', import.meta.url), 'utf8'));
  await writeFile(cli, '#!/bin/sh\nprintf "data %s\\nconfig %s\\ndb %s\\n" "$PWD" "$PWD" "$PWD/native.db"\n', { mode: 0o700 });
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'app.db');
  process.env.AH_OPENCODE_CMD = cli;
  await initializeDatabase();
  sessionsDb.createAppSession('closed', 'opencode', root);
  openCodeDb.claimProfile('closed', database);
  const desired = { model: 'fixture/new', effort: 'deep', agent: 'plan' };
  const ensure = t.mock.method(openCodeWindows, 'ensure', async () => { throw Error('A read opened the terminal'); });
  t.mock.method(openCodeWindows, 'listAppIds', async () => []);
  openCodeDb.rememberSelection('closed', 'home', null, null, desired);
  assert.equal((await openCodeTerminal.currentSelection('closed'))?.model, 'fixture/new');

  sessionsDb.assignProviderSessionId('closed', 'ses_alpha');
  openCodeDb.rememberSelection('closed', 'generation', 'ses_alpha', 'msg_z', desired);
  const pending = await openCodeTerminal.currentSelection('closed');
  assert.equal(pending?.model, 'fixture/new');
  assert.equal(pending?.agent, 'plan');
  assert.equal(pending?.effort, 'deep');

  db.prepare('INSERT INTO session_message VALUES(?,?,?,?,?,?,?)').run('later', 'ses_alpha', 'user', 8, 102, 102, '{}');
  assert.equal((await openCodeTerminal.currentSelection('closed'))?.model, 'fixture/demo');
  openCodeDb.rememberSelection('closed', 'generation', 'another-session', 'later', desired);
  assert.equal((await openCodeTerminal.currentSelection('closed'))?.model, 'fixture/demo');
  assert.equal(ensure.mock.callCount(), 0);
});
