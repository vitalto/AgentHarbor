import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection } from '@/modules/database/connection.js';
import { initializeDatabase } from '@/modules/database/init-db.js';
import { openCodeDb } from '@/modules/database/repositories/opencode.db.js';
import { sessionsDb } from '@/modules/database/repositories/sessions.db.js';

async function withIsolatedDatabase(runTest: () => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'sessions-mapping-'));
  const databasePath = path.join(tempDirectory, 'auth.db');

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  try {
    await runTest();
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

test('disk-discovered sessions are keyed by the provider id for both columns', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('provider-abc', 'claude', '/workspace/demo', 'From Disk');

    const row = sessionsDb.getSessionById('provider-abc');
    assert.equal(row?.session_id, 'provider-abc');
    assert.equal(row?.provider_session_id, 'provider-abc');

    const byProviderId = sessionsDb.getSessionByProviderSessionId('provider-abc');
    assert.equal(byProviderId?.session_id, 'provider-abc');
  });
});

test('app sessions get the provider id assigned without creating a duplicate row', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-id-1', 'claude', '/workspace/demo', 'Initial AgentHarbor message');
    sessionsDb.assignProviderSessionId('app-id-1', 'provider-xyz');

    // A later synchronizer pass that discovers the transcript on disk must
    // update the app row in place instead of inserting a provider-keyed row.
    const returnedId = sessionsDb.createSession(
      'provider-xyz',
      'claude',
      '/workspace/demo',
      'Synced Name',
      undefined,
      undefined,
      '/fake/path/provider-xyz.jsonl',
    );

    assert.equal(returnedId, 'app-id-1');
    assert.equal(sessionsDb.getAllSessions().length, 1);

    const row = sessionsDb.getSessionById('app-id-1');
    assert.equal(row?.provider_session_id, 'provider-xyz');
    assert.equal(row?.jsonl_path, '/fake/path/provider-xyz.jsonl');
    assert.equal(row?.custom_name, 'Initial AgentHarbor message');
  });
});

test('a title Claude wrote replaces the automatic name, but never a rename by the user', async () => {
  await withIsolatedDatabase(() => {
    const syncTitle = (providerSessionId: string, title: string) => sessionsDb.createSession(
      providerSessionId, 'claude', '/workspace/demo', title, undefined, undefined, `/fake/${providerSessionId}.jsonl`, true,
    );

    sessionsDb.createAppSession('app-auto', 'claude', '/workspace/demo', 'first words of prompt');
    sessionsDb.assignProviderSessionId('app-auto', 'provider-auto');
    syncTitle('provider-auto', 'Claude title');
    assert.equal(sessionsDb.getSessionById('app-auto')?.custom_name, 'Claude title');

    sessionsDb.createAppSession('app-renamed', 'claude', '/workspace/demo', 'first words of prompt');
    sessionsDb.assignProviderSessionId('app-renamed', 'provider-renamed');
    sessionsDb.updateSessionCustomName('app-renamed', 'My own name');
    syncTitle('provider-renamed', 'Claude title');
    assert.equal(sessionsDb.getSessionById('app-renamed')?.custom_name, 'My own name');

    sessionsDb.createSession('disk-renamed', 'claude', '/workspace/demo', 'From Disk');
    sessionsDb.updateSessionCustomName('disk-renamed', 'Renamed on disk row');
    syncTitle('disk-renamed', 'Claude title');
    assert.equal(sessionsDb.getSessionById('disk-renamed')?.custom_name, 'Renamed on disk row');
  });
});

test('assignProviderSessionId merges a watcher-created duplicate into the app row', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createAppSession('app-id-2', 'claude', '/workspace/demo');

    // Simulate the race: the filesystem watcher indexed the provider
    // transcript before the runtime announced its session id to the gateway.
    sessionsDb.createSession(
      'provider-race',
      'claude',
      '/workspace/demo',
      'Watcher Name',
      undefined,
      undefined,
      '/fake/provider-race.jsonl',
    );
    assert.equal(sessionsDb.getAllSessions().length, 2);

    sessionsDb.assignProviderSessionId('app-id-2', 'provider-race');

    const rows = sessionsDb.getAllSessions();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.session_id, 'app-id-2');
    assert.equal(rows[0]?.provider_session_id, 'provider-race');
    // Transcript path and name from the duplicate are adopted.
    assert.equal(rows[0]?.jsonl_path, '/fake/provider-race.jsonl');
    assert.equal(rows[0]?.custom_name, 'Watcher Name');
  });
});

test('legacy provider-keyed rows stay resolvable through both lookups', async () => {
  await withIsolatedDatabase(() => {
    sessionsDb.createSession('legacy-1', 'claude', '/workspace/demo');

    assert.equal(sessionsDb.getSessionById('legacy-1')?.provider, 'claude');
    assert.equal(sessionsDb.getSessionByProviderSessionId('legacy-1')?.session_id, 'legacy-1');
  });
});

test('database restart preserves an unbound OpenCode chat for its first native user receipt', async () => {
  await withIsolatedDatabase(async () => {
    sessionsDb.createAppSession('unbound-open-code', 'opencode', '/workspace/demo');
    sessionsDb.createAppSession('old-self-mapping', 'opencode', '/workspace/demo');
    sessionsDb.assignProviderSessionId('old-self-mapping', 'old-self-mapping');
    sessionsDb.createAppSession('bound-open-code', 'opencode', '/workspace/demo');
    sessionsDb.assignProviderSessionId('bound-open-code', 'ses_exact');
    closeConnection();
    await initializeDatabase();
    assert.equal(sessionsDb.getSessionById('unbound-open-code')?.provider_session_id, null);
    assert.equal(sessionsDb.getSessionById('old-self-mapping')?.provider_session_id, null);
    assert.equal(sessionsDb.getSessionById('bound-open-code')?.provider_session_id, 'ses_exact');
  });
});

test('a native OpenCode failure is claimed once across database restart', async () => {
  await withIsolatedDatabase(async () => {
    const id = 'retry-open-code';
    sessionsDb.createAppSession(id, 'opencode', '/workspace/demo');
    assert.equal(openCodeDb.claimRetry(id, 'ses_exact', 'generation', 4, 1, 25, 'digest'), true);
    closeConnection();
    await initializeDatabase();
    assert.equal(openCodeDb.claimRetry(id, 'ses_exact', 'generation', 4, 1, 25, 'digest'), false);
    assert.equal(openCodeDb.claimRetry(id, 'ses_exact', 'generation', 3, 1, 24, 'old'), false);
    openCodeDb.acceptRetry(id, 'generation', 4, 'msg_receipt');
    assert.equal(openCodeDb.retry(id)?.retry_user_id, 'msg_receipt');
    assert.equal(openCodeDb.claimRetry(id, 'ses_exact', 'generation', 5, 2, 34, 'next'), true);
    assert.equal(openCodeDb.retry(id)?.retry_user_id, null);
  });
});
