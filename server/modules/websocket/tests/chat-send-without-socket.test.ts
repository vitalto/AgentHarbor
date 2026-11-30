import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { closeConnection, initializeDatabase, openCodeDb, sessionsDb } from '@/modules/database/index.js';
import { createOpenCodeLifecycle, openCodeInputDigest, openCodeTerminal } from '@/modules/providers/index.js';
import { openCodeWindows } from '@/modules/tmux/index.js';
import { createChatRouter } from '@/modules/websocket/chat.routes.js';
import { AppError } from '@/shared/utils.js';
import { hasQueuedOpenCodeWork, listQueuedOpenCodeAppIds, runUnqueuedOpenCodeAction, sendWithoutSocket } from '@/modules/websocket/services/chat-websocket.service.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import type { AnyRecord } from '@/shared/types.js';

const SESSION_ID = 'cli-session';

type Recorded = {
  runs: Array<{ command: string; options: AnyRecord }>;
  typed: string[];
};

async function withSession(
  { busy, hasWindow = true }: { busy: boolean; hasWindow?: boolean },
  runTest: (recorded: Recorded, dependencies: Parameters<typeof sendWithoutSocket>[2]) => Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'chat-send-without-socket-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  const recorded: Recorded = { runs: [], typed: [] };
  try {
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory);
    if (busy) {
      chatRunRegistry.startRun({ appSessionId: SESSION_ID, provider: 'claude', providerSessionId: null, connection: null, userId: 1 });
    }
    await runTest(recorded, {
      runtime: {
        hasRuntime: () => true,
        run: async (_provider: string, command: string, options: AnyRecord) => {
          recorded.runs.push({ command, options });
        },
      } as never,
      terminal: {
        typeWhileBusy: async (_sessionId: string, text: string) => {
          recorded.typed.push(text);
          return hasWindow;
        },
      } as never,
    });
  } finally {
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('an idle session starts a turn with the requested model and effort', async () => {
  await withSession({ busy: false }, async (recorded, dependencies) => {
    const result = await sendWithoutSocket(1, {
      sessionId: SESSION_ID,
      content: 'continue the migration',
      options: { model: 'sonnet', effort: 'low' },
    }, dependencies);

    assert.deepEqual(result, { delivery: 'started' });
    assert.equal(recorded.runs.length, 1);
    assert.equal(recorded.runs[0].command, 'continue the migration');
    assert.equal(recorded.runs[0].options.model, 'sonnet');
    assert.equal(recorded.runs[0].options.effort, 'low');
  });
});

test('a busy session queues the text in its window instead of starting a run', async () => {
  await withSession({ busy: true }, async (recorded, dependencies) => {
    const result = await sendWithoutSocket(1, { sessionId: SESSION_ID, content: 'also check the tests' }, dependencies);

    assert.deepEqual(result, { delivery: 'queued' });
    assert.deepEqual(recorded.typed, ['also check the tests']);
    assert.equal(recorded.runs.length, 0);
  });
});

test('a busy session without a window reports the conflict', async () => {
  await withSession({ busy: true, hasWindow: false }, async (_recorded, dependencies) => {
    const result = await sendWithoutSocket(1, { sessionId: SESSION_ID, content: 'hello' }, dependencies);
    assert.equal('code' in result && result.code, 'RUN_IN_PROGRESS');
  });
});

test('an unknown session is reported, not created', async () => {
  await withSession({ busy: false }, async (recorded, dependencies) => {
    const result = await sendWithoutSocket(1, { sessionId: 'missing', content: 'hello' }, dependencies);
    assert.equal('code' in result && result.code, 'SESSION_NOT_FOUND');
    assert.equal(recorded.runs.length, 0);
  });
});

test('HTTP retries resolve the existing native input receipt without submitting again', async () => {
  await withSession({ busy: false }, async (recorded, dependencies) => {
    const id = 'native-rest-retry';
    const clientMessageId = 'retry-one';
    const content = '  preserve whitespace  ';
    sessionsDb.createAppSession(id, 'opencode', '/fixture');
    openCodeDb.admit(id, clientMessageId, openCodeInputDigest(content));
    openCodeDb.accept(id, clientMessageId, 'native-user');
    const app = express();
    app.use(express.json(), createChatRouter(dependencies));
    app.use((error: AppError, _request: Request, response: Response, _next: NextFunction) => {
      response.status(error.statusCode).json({ code: error.code });
    });
    const server = app.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/sessions/${id}/messages`;
      const send = (text: string) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientMessageId, content: text }) });
      assert.equal((await send(content)).status, 202);
      assert.equal((await send('different')).status, 409);
      assert.deepEqual(recorded.runs, []);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });
});

test('OpenCode retries distinguish selected attachments and native model options from a text-only receipt', async () => {
  await withSession({ busy: false }, async (recorded, dependencies) => {
    const sessionId = 'native-options';
    const clientMessageId = 'single-receipt';
    const content = 'same';
    sessionsDb.createAppSession(sessionId, 'opencode', '/fixture');
    openCodeDb.admit(sessionId, clientMessageId, openCodeInputDigest(content));
    openCodeDb.accept(sessionId, clientMessageId, 'native-user');
    for (const options of [{ attachments: [{ path: 'image.png' }] }, { model: 'loop/mock' }, { effort: 'high' }, { permissionMode: 'plan' }]) {
      const result = await sendWithoutSocket(1, { sessionId, content, clientMessageId, options }, dependencies);
      assert.equal('code' in result && result.code, 'INPUT_NOT_SUBMITTED');
    }
    openCodeDb.startInput(sessionId, clientMessageId, 'generation', 5, 'native-digest');
    assert.equal(openCodeDb.input(sessionId, clientMessageId)?.receipt_digest, 'native-digest');
    assert.deepEqual(recorded.runs, []);
  });
});

test('OpenCode socketless admission waits for a verified native receipt and preserves FIFO across retries', async t => {
  await withSession({ busy: false }, async (_recorded, dependencies) => {
    const id = 'native-fifo';
    sessionsDb.createAppSession(id, 'opencode', '/fixture');
    let ready!: () => void;
    const nativeIdle = new Promise<void>(resolve => { ready = resolve; });
    t.mock.method(openCodeTerminal, 'waitForInput', async () => {
      await nativeIdle;
      return { holder: {}, waited: true };
    });
    let finishTurn!: () => void;
    const held = new Promise<void>(resolve => { finishTurn = resolve; });
    const commands: string[] = [];
    dependencies.runtime.run = async (_provider, command, options) => {
      commands.push(command);
      options.onInputSubmitted();
      if (command === 'first') await held;
    };
    const send = (content: string) => sendWithoutSocket(1, { sessionId: id, content, clientMessageId: content }, dependencies);
    const first = send('first');
    const retry = send('first');
    const second = send('second');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(commands, []);
    ready();
    assert.deepEqual(await Promise.all([first, retry]), [{ delivery: 'queued' }, { delivery: 'queued' }]);
    assert.deepEqual(commands, ['first']);
    finishTurn();
    assert.deepEqual(await second, { delivery: 'queued' });
    assert.deepEqual(commands, ['first', 'second']);
    await new Promise(resolve => setImmediate(resolve));
  });
});

test('disconnecting the last HTTP waiter removes an unsubmitted OpenCode reservation', async t => {
  await withSession({ busy: false }, async (recorded, dependencies) => {
    const id = 'disconnected-fifo';
    sessionsDb.createAppSession(id, 'opencode', '/fixture');
    t.mock.method(openCodeTerminal, 'waitForInput', async (_id: string, signal: AbortSignal) => {
      await once(signal, 'abort');
      signal.throwIfAborted();
    });
    const data = { sessionId: id, content: 'queued', clientMessageId: 'abandoned' };
    const first = new AbortController();
    const second = new AbortController();
    const a = sendWithoutSocket(1, data, dependencies, first.signal);
    const b = sendWithoutSocket(1, data, dependencies, second.signal);
    first.abort();
    assert.ok(openCodeDb.input(id, 'abandoned'));
    second.abort();
    assert.ok((await Promise.all([a, b])).every(result => 'code' in result && result.code === 'INPUT_NOT_SUBMITTED'));
    assert.equal(openCodeDb.input(id, 'abandoned'), undefined);
    assert.deepEqual(recorded.runs, []);
  });
});

test('a follow-up arriving during Runtime input gets priority before Enter and keeps its FIFO reservation', async t => {
  await withSession({ busy: false }, async (_recorded, dependencies) => {
    const id = 'runtime-fifo-priority';
    sessionsDb.createAppSession(id, 'opencode', '/fixture');
    const wait = t.mock.method(openCodeTerminal, 'waitForInput', async () => ({ holder: {}, waited: false }));
    const commands: string[] = [];
    dependencies.runtime.run = async (_provider, command, options) => {
      commands.push(command);
      options.onInputSubmitted();
    };
    let pressEnter!: () => void;
    const beforeEnter = new Promise<void>(resolve => { pressEnter = resolve; });
    const automation = runUnqueuedOpenCodeAction(id, async () => {
      await beforeEnter;
      return !hasQueuedOpenCodeWork(id);
    });
    const user = sendWithoutSocket(1, { sessionId: id, content: 'next user prompt', clientMessageId: 'next' }, dependencies);
    assert.ok(hasQueuedOpenCodeWork(id));
    assert.equal(wait.mock.callCount(), 0, 'the user queue waits for in-flight native control to release');
    pressEnter();
    assert.equal(await automation, false, 'a newer user request vetoes the automatic Enter');
    assert.deepEqual(await user, { delivery: 'started' });
    assert.deepEqual(commands, ['next user prompt']);
  });
});

test('shutdown discovery sees admitted OpenCode input before an owned pane exists, until it is cancelled', async t => {
  await withSession({ busy: false }, async (_recorded, dependencies) => {
    const id = 'queued-before-pane';
    sessionsDb.createAppSession(id, 'opencode', '/fixture', 'Opening conversation');
    const controller = new AbortController();
    t.mock.method(openCodeTerminal, 'waitForInput', async (_id: string, signal: AbortSignal) => {
      await once(signal, 'abort');
      signal.throwIfAborted();
    });
    let releaseDiscovery!: () => void;
    const nativeDiscovery = new Promise<void>(resolve => { releaseDiscovery = resolve; });
    t.mock.method(openCodeWindows, 'listAppIds', async () => { await nativeDiscovery; return []; });
    const runtime = createOpenCodeLifecycle({
      isAppBusy: hasQueuedOpenCodeWork,
      whenUnqueued: runUnqueuedOpenCodeAction,
      listQueuedAppIds: listQueuedOpenCodeAppIds,
    });
    const shuttingDown = runtime.findUnfinishedAgents();
    const sent = sendWithoutSocket(1, { sessionId: id, content: 'park before launch', clientMessageId: 'parked' }, dependencies, controller.signal);
    try {
      assert.equal(hasQueuedOpenCodeWork(id), true);
      releaseDiscovery();
      assert.deepEqual((await shuttingDown).map(agent => [agent.sessionId, agent.provider, agent.work]), [[id, 'opencode', 'turn']]);
    } finally {
      releaseDiscovery();
      controller.abort();
      await sent;
    }
    assert.deepEqual(await runtime.findUnfinishedAgents(), []);
  });
});
