import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import express, { type NextFunction, type Request, type Response } from 'express';

import { closeConnection, initializeDatabase, openCodeDb, sessionsDb } from '@/modules/database/index.js';
import { openCodeInputDigest } from '@/modules/providers/index.js';
import { createChatRouter } from '@/modules/websocket/chat.routes.js';
import { AppError } from '@/shared/utils.js';
import { sendWithoutSocket } from '@/modules/websocket/services/chat-websocket.service.js';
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
