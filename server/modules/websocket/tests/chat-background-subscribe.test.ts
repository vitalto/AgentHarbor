import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

import { closeConnection, initializeDatabase, openCodeDb, sessionsDb } from '@/modules/database/index.js';
import { openCodeTerminal, piTerminal } from '@/modules/providers/index.js';
import { handleChatConnection } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

/**
 * A session's turn ends while its agents, workflow or backgrounded command are
 * still going. The run registry marks the run completed at the turn's
 * `complete`, but the runtime keeps producing events through that run's
 * writer — task progress, and the turn the CLI pushes when the task reports.
 * A tab opened during that work has to attach to the run to see them, and the
 * run has to still be there to attach to.
 */

const SESSION_ID = 'held-session';
const FIVE_MINUTES = 5 * 60 * 1000;

function createFakeSocket() {
  const socket = new EventEmitter() as EventEmitter & {
    readyState: number;
    frames: Array<Record<string, unknown>>;
    send: (data: string) => void;
  };
  socket.readyState = 1;
  socket.frames = [];
  socket.send = (data: string) => socket.frames.push(JSON.parse(data) as Record<string, unknown>);
  return socket;
}

async function withIsolatedDatabase(runTest: () => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-background-subscribe-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory);
    await runTest();
  } finally {
    connectedClients.clear();
    chatRunRegistry.clearAll();
    chatRunRegistry.setRetentionGuard(() => false);
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

/** Starts a run for the session and ends its turn, leaving the run completed but registered. */
function startAndCompleteRun(connection: ReturnType<typeof createFakeSocket>) {
  const run = chatRunRegistry.startRun({
    appSessionId: SESSION_ID,
    provider: 'claude',
    providerSessionId: 'native-1',
    connection: connection as never,
    userId: 1,
  });
  assert.ok(run);
  run.writer.send({ kind: 'complete', provider: 'claude', sessionId: 'native-1', exitCode: 0 });
  assert.equal(chatRunRegistry.isProcessing(SESSION_ID), false);
  return run;
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 30); });

test('Chat exposes and stops a Pi turn started in an owned terminal without a Chat run', async (t) => {
  await withIsolatedDatabase(async () => {
    const piId = 'terminal-pi';
    sessionsDb.createAppSession(piId, 'pi', '/tmp/pi-project');
    t.mock.method(piTerminal, 'activity', async (id: string) => id === piId ? 'active' as const : undefined);
    const socket = createFakeSocket();
    const abort = t.mock.fn(async () => true);
    handleChatConnection(socket as never, { user: { id: 1 } } as never, {
      runtime: { abort, hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [] } as never,
    });

    socket.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: piId }] }));
    await settle();
    assert.equal(socket.frames[0]?.kind, 'chat_subscribed');
    assert.equal(socket.frames[0]?.isProcessing, true);
    assert.equal(socket.frames[0]?.canInterrupt, true);
    assert.equal(chatRunRegistry.getRun(piId), undefined);

    socket.emit('message', JSON.stringify({ type: 'chat.abort', sessionId: piId }));
    await settle();
    assert.deepEqual(abort.mock.calls.map(call => call.arguments), [['pi', piId]]);
    assert.equal(socket.frames.length, 1);
  });
});

test('a tab that subscribes during background work receives the run\'s later events', async () => {
  await withIsolatedDatabase(async () => {
    const run = startAndCompleteRun(createFakeSocket());

    const newTab = createFakeSocket();
    handleChatConnection(
      newTab as never,
      { user: { id: 1 } } as never,
      { runtime: { hasBackgroundWork: (sessionId: string) => sessionId === SESSION_ID, getPendingApprovalsForSession: () => [] } as never },
    );
    newTab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] }));
    await settle();

    // Not processing — the composer stays usable — but attached.
    assert.equal(newTab.frames[0]?.kind, 'chat_subscribed');
    assert.equal(newTab.frames[0]?.isProcessing, false);

    run.writer.send({ kind: 'task_status', provider: 'claude', sessionId: 'native-1', event: 'notification', taskId: 't1', status: 'completed' } as never);
    assert.ok(
      newTab.frames.some((frame) => frame.kind === 'task_status'),
      'the task event must reach the tab that subscribed after the turn ended',
    );
  });
});

test('a tab that subscribes to an idle session is not attached to its old run', async () => {
  await withIsolatedDatabase(async () => {
    const run = startAndCompleteRun(createFakeSocket());

    const newTab = createFakeSocket();
    handleChatConnection(
      newTab as never,
      { user: { id: 1 } } as never,
      { runtime: { hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [] } as never },
    );
    newTab.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [{ sessionId: SESSION_ID, lastSeq: 0 }] }));
    await settle();

    run.writer.send({ kind: 'task_status', provider: 'claude', sessionId: 'native-1', event: 'notification', taskId: 't1', status: 'completed' } as never);
    assert.ok(!newTab.frames.some((frame) => frame.kind === 'task_status'));
  });
});

test('a completed run stays registered while its session still has background work', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await withIsolatedDatabase(async () => {
      let working = true;
      chatRunRegistry.setRetentionGuard((sessionId) => sessionId === SESSION_ID && working);
      startAndCompleteRun(createFakeSocket());

      mock.timers.tick(FIVE_MINUTES);
      assert.ok(chatRunRegistry.getRun(SESSION_ID), 'the run must outlive the retention window while work is outstanding');

      working = false;
      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), undefined, 'once the work is gone the run is evicted as before');
    });
  } finally {
    mock.timers.reset();
  }
});

test('a retained run\'s eviction timer cannot evict the session\'s next run early', async () => {
  // Run one completes with work outstanding and is re-armed at five minutes;
  // run two takes the slot and completes with two minutes of retention to
  // go. Run one's timer firing on the slot alone would evict run two.
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    await withIsolatedDatabase(async () => {
      let working = true;
      chatRunRegistry.setRetentionGuard((sessionId) => sessionId === SESSION_ID && working);
      const first = startAndCompleteRun(createFakeSocket());
      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), first);

      working = false;
      mock.timers.tick(FIVE_MINUTES - 2 * 60 * 1000);
      const second = startAndCompleteRun(createFakeSocket());
      assert.equal(chatRunRegistry.getRun(SESSION_ID), second);

      // Run one's re-armed timer fires now; run two's has two minutes left.
      mock.timers.tick(2 * 60 * 1000);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), second, 'run two keeps its own retention window');
      mock.timers.tick(FIVE_MINUTES);
      assert.equal(chatRunRegistry.getRun(SESSION_ID), undefined);
    });
  } finally {
    mock.timers.reset();
  }
});

test('OpenCode reconnect checks exact pending file sends and follows the original admission to refusal', async t => {
  await withIsolatedDatabase(async () => {
    const sessionId = 'files-reconnect';
    sessionsDb.createAppSession(sessionId, 'opencode', '/fixture');
    const attach = () => {
      const socket = createFakeSocket();
      handleChatConnection(socket as never, { user: { id: 1 } } as never, {
        runtime: { hasRuntime: () => true, hasBackgroundWork: () => false, getPendingApprovalsForSession: () => [] } as never,
      });
      return socket;
    };
    t.mock.method(openCodeTerminal, 'activity', async () => 'waiting');
    const reconcile = t.mock.method(openCodeTerminal, 'reconcileInput', async () => null);
    let cancel!: (error: Error) => void;
    const wait = t.mock.method(openCodeTerminal, 'waitForInput', () => new Promise((_ok, fail) => { cancel = fail; }));
    const first = attach();
    first.emit('message', JSON.stringify({ type: 'chat.send', sessionId, content: 'note', clientMessageId: 'live-files' }));
    await settle();
    first.readyState = 3;
    first.emit('close');
    openCodeDb.admit(sessionId, 'ambiguous', 'admission');
    openCodeDb.startInput(sessionId, 'ambiguous', 'generation', 3, 'native-digest');
    openCodeDb.admit(sessionId, 'accepted', 'admission');
    openCodeDb.accept(sessionId, 'accepted', 'native-user');
    openCodeDb.admit(sessionId, 'unsent-at-restart', 'admission');
    const next = attach();
    const subscribe = () => next.emit('message', JSON.stringify({ type: 'chat.subscribe', sessions: [
      { sessionId, pendingInputIds: ['already-refused', 'live-files', 'ambiguous', 'accepted', 'unsent-at-restart'] },
    ] }));
    try {
      subscribe();
      await settle();
      const ack = next.frames.find(frame => frame.kind === 'chat_subscribed')!;
      assert.deepEqual(ack.refusedInputIds, ['already-refused', 'unsent-at-restart']);
      assert.deepEqual(ack.submittedInputIds, ['accepted']);
      assert.equal(reconcile.mock.callCount(), 1);
    } finally { cancel(Error('manual draft')); await settle(); }
    assert.ok(next.frames.some(f => f.kind === 'protocol_error' && f.clientMessageId === 'live-files' && f.error === 'manual draft'));
    subscribe();
    await settle();
    assert.deepEqual(next.frames.at(-1)?.refusedInputIds, ['already-refused', 'live-files', 'unsent-at-restart']);
    assert.equal(wait.mock.callCount(), 1, 'subscribing never starts another send');
  });
});
