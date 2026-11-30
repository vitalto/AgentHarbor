import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import {
  broadcastSessionUpserted,
  broadcastSessionUpsertedBatch,
} from '@/modules/websocket/services/session-upsert-broadcast.service.js';
import { connectedClients } from '@/modules/websocket/services/websocket-state.service.js';

class FakeConnection {
  readyState = 1; // WS_OPEN_STATE
  frames: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.frames.push(JSON.parse(data) as Record<string, unknown>);
  }
}

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'session-upsert-broadcast-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    connectedClients.clear();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('an upsert always carries the provider session id', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-1', 'claude', '/workspace/demo');
    sessionsDb.assignProviderSessionId('app-1', 'native-1');

    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpserted('app-1');

    assert.equal(connection.frames.length, 1);
    assert.equal(connection.frames[0].kind, 'session_upserted');
    assert.equal(connection.frames[0].sessionId, 'app-1');
    assert.equal(connection.frames[0].providerSessionId, 'native-1');
    assert.equal(connection.frames[0].projectSessionTotal, 1);
  });
});

test('the watcher path resolves a provider-native id to the same canonical event', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-2', 'claude', '/workspace/demo');
    sessionsDb.assignProviderSessionId('app-2', 'native-2');

    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    // The sessions watcher only ever knows the id written in the transcript.
    await broadcastSessionUpsertedBatch(['native-2']);

    assert.equal(connection.frames.length, 1);
    assert.equal(connection.frames[0].sessionId, 'app-2');
    assert.equal(connection.frames[0].providerSessionId, 'native-2');
  });
});

test('a session with no provider id yet reports null rather than omitting the field', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-3', 'claude', '/workspace/demo');

    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpserted('app-3');

    assert.equal(connection.frames.length, 1);
    assert.ok('providerSessionId' in connection.frames[0]);
    assert.equal(connection.frames[0].providerSessionId, null);
  });
});

test('an unresolvable id broadcasts nothing', async () => {
  await withIsolatedDatabase(async () => {
    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpserted('does-not-exist');
    await broadcastSessionUpsertedBatch(['also-missing']);

    assert.deepEqual(connection.frames, []);
  });
});

test('a batch delivers every resolvable session and skips the rest', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-4', 'claude', '/workspace/demo');
    sessionsDb.createAppSession('app-5', 'claude', '/workspace/demo');

    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpsertedBatch(['app-4', 'missing', 'app-5']);

    assert.deepEqual(
      connection.frames.map((frame) => frame.sessionId),
      ['app-4', 'app-5'],
    );
  });
});

test('a closed socket is skipped', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-6', 'claude', '/workspace/demo');

    const open = new FakeConnection();
    const closing = new FakeConnection();
    closing.readyState = 3;
    connectedClients.add(open as never);
    connectedClients.add(closing as never);

    await broadcastSessionUpserted('app-6');

    assert.equal(open.frames.length, 1);
    assert.deepEqual(closing.frames, []);
  });
});

test('the watcher removes a natively archived OpenCode row from live sidebars', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('app-opencode', 'opencode', '/workspace/demo');
    sessionsDb.assignProviderSessionId('app-opencode', 'native-opencode');
    sessionsDb.updateSessionIsArchived('app-opencode', true);
    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpsertedBatch(['native-opencode']);

    assert.equal(connection.frames.length, 1);
    assert.equal(connection.frames[0].kind, 'session_archived');
    assert.equal(connection.frames[0].sessionId, 'app-opencode');
    assert.equal(connection.frames[0].providerSessionId, 'native-opencode');
  });
});

const mixedBatchOrders = [
  ['ses_open', 'claude-new'],
  ['claude-new', 'ses_open'],
];

for (const sessionIds of mixedBatchOrders) {
  test(`mixed-provider frames carry the same active project total in order ${sessionIds.join(', ')}`, async () => {
    await withIsolatedDatabase(async () => {
      const projectPath = '/workspace/demo';
      sessionsDb.createSession('codex-existing', 'codex', projectPath);
      sessionsDb.createSession('ses_open', 'opencode', projectPath);
      sessionsDb.createSession('claude-new', 'claude', projectPath);
      const connection = new FakeConnection();
      connectedClients.add(connection as never);

      await broadcastSessionUpsertedBatch(sessionIds);
      await broadcastSessionUpserted('codex-existing');

      assert.deepEqual(connection.frames.map((frame) => [frame.sessionId, frame.projectSessionTotal]), [
        [sessionIds[0], 3], [sessionIds[1], 3], ['codex-existing', 3],
      ]);
    });
  });
}

test('batch totals include writes committed while building earlier frames', async (t) => {
  await withIsolatedDatabase(async () => {
    const projectPath = '/workspace/demo';
    sessionsDb.createSession('ses_first', 'opencode', projectPath);
    sessionsDb.createSession('ses_second', 'opencode', projectPath);
    sessionsDb.createSession('another-project', 'codex', '/workspace/other');
    const getSession = sessionsDb.getSessionByProviderSessionId.bind(sessionsDb);
    t.mock.method(sessionsDb, 'getSessionByProviderSessionId', (id: string) => {
      if (id === 'ses_second') sessionsDb.createSession('claude-later', 'claude', projectPath);
      return getSession(id);
    });
    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpsertedBatch(['ses_first', 'ses_second', 'another-project']);

    assert.deepEqual(connection.frames.map((frame) => frame.projectSessionTotal), [3, 3, 1]);
  });
});

test('a session without a known project path omits the total', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createSession('without-project', 'claude', '/workspace/demo');
    getConnection().prepare('UPDATE sessions SET project_path = NULL WHERE session_id = ?').run('without-project');
    const connection = new FakeConnection();
    connectedClients.add(connection as never);

    await broadcastSessionUpserted('without-project');

    assert.equal(connection.frames[0].kind, 'session_upserted');
    assert.equal(connection.frames[0].project, null);
    assert.ok(!('projectSessionTotal' in connection.frames[0]));
  });
});

test('OpenCode archive deltas carry the actual active project count', async () => {
  await withIsolatedDatabase(async () => {
    const projectPath = '/workspace/demo';
    sessionsDb.createSession('ses_open', 'opencode', projectPath);
    sessionsDb.createSession('claude-other', 'claude', projectPath);
    const connection = new FakeConnection();
    connectedClients.add(connection as never);
    await broadcastSessionUpsertedBatch(['ses_open', 'claude-other']);
    assert.equal(connection.frames[0].projectSessionTotal, 2);
    assert.equal(connection.frames[1].projectSessionTotal, 2);

    sessionsDb.updateSessionIsArchived('ses_open', true);
    await broadcastSessionUpsertedBatch(['ses_open']);
    assert.equal(connection.frames[2].kind, 'session_archived');
    assert.equal(connection.frames[2].projectSessionTotal, 1);
    assert.equal(connection.frames[2].projectId, (connection.frames[0].project as { projectId: string }).projectId);
  });
});
