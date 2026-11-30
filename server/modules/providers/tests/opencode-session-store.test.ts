import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import type { TestContext } from 'node:test';

import Database from 'better-sqlite3';

import { createOpenCodeSessionStore } from '@/modules/providers/list/opencode/opencode-session-store.js';
import { resolveOpenCodeProfile } from '@/modules/tmux/index.js';

const fixture = new URL('./fixtures/opencode-v2.sql', import.meta.url);
const walUpdate = `
  BEGIN;
  UPDATE session_part SET data = '{"text":"Исправлен 🌿"}', time_updated = 201 WHERE message_id = 'msg_a' AND ordinal = 1;
  UPDATE session_part SET data = '{"text":"Второй"}', time_updated = 201 WHERE message_id = 'msg_beta';
  COMMIT;
`;
const largeAttachmentSql = `
  WITH image(body) AS (
    SELECT printf('%.*c', 13981014, 'A') || '=='
  )
  INSERT INTO session_message
  SELECT 'msg_large', 'ses_alpha', 'user', 3, 100, 100, json_object(
    'text', '[Image 1] [Image 2]',
    'files', json_array(
      json_object('name', 'first.png', 'mime', 'image/png', 'data', body,
        'source', json_object('type', 'uri', 'uri', 'file:///C:/Work/Alpha/first.png'),
        'mention', json_object('start', 0, 'end', 9, 'text', '[Image 1]')),
      json_object('name', 'second.png', 'mime', 'image/png', 'data', body,
        'mention', json_object('start', 10, 'end', 19, 'text', '[Image 2]'))
    )
  ) FROM image;
`;

const largeFollowingPartSql = `
  INSERT INTO session_part VALUES (
    'msg_a', 'ses_alpha', 9, 'text', NULL, 100, 100,
    json_object('text', printf('%.*c', 17 * 1024 * 1024, 'X'))
  );
`;

function localStore(database: string) {
  return createOpenCodeSessionStore({ paths: { database }, windowsInterop: false, toLocalPath: (value) => value });
}

function value<T>(result: { ok: true; value: T } | { ok: false; reason: string }): T {
  assert.ok(result.ok, result.ok ? undefined : result.reason);
  return result.value;
}

async function verifyLargeAttachmentPages(store: ReturnType<typeof createOpenCodeSessionStore>) {
  const first = value(await store.readMessages('ses_alpha', { limit: 1 }));
  assert.deepEqual(first.messages.map((message) => message.id), ['msg_z']);
  assert.deepEqual(first.nextAfter, { seq: 2, id: 'msg_z' });
  const next = value(await store.readMessages('ses_alpha', { limit: 1, after: first.nextAfter! }));
  const [message] = next.messages;
  assert.equal(message.id, 'msg_large');
  assert.equal(message.data?.text, '[Image 1] [Image 2]');
  assert.deepEqual(message.data?.files, [
    { name: 'first.png', mime: 'image/png', source: { type: 'uri', uri: 'file:///C:/Work/Alpha/first.png' },
      mention: { start: 0, end: 9, text: '[Image 1]' } },
    { name: 'second.png', mime: 'image/png', mention: { start: 10, end: 19, text: '[Image 2]' } },
  ]);
  assert.deepEqual(next.nextAfter, { seq: 3, id: 'msg_large' });
}

async function createFixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ah-opencode-store-'));
  const database = path.join(root, 'history.db');
  const writer = new Database(database);
  t.after(async () => {
    writer.close();
    await rm(root, { recursive: true, force: true });
  });
  writer.pragma('journal_mode = WAL');
  writer.pragma('wal_autocheckpoint = 0');
  writer.exec(await readFile(fixture, 'utf8'));
  return { database, writer, store: localStore(database) };
}

test('lists exact session IDs and preserves parent, workspace, project, model and token associations', async (t) => {
  const { store } = await createFixture(t);
  const first = value(await store.listSessions({ limit: 2 }));
  const second = value(await store.listSessions({ afterId: first.nextAfterId!, limit: 2 }));
  assert.deepEqual([...first.sessions, ...second.sessions].map((session) => session.id),
    ['ses_alpha', 'ses_beta', 'ses_child']);
  assert.equal(second.nextAfterId, null);

  const alpha = value(await store.readSession('ses_alpha'));
  const child = value(await store.readSession('ses_child'));
  assert.equal(value(await store.readSession("ses_alpha' OR 1=1 --")), null);
  assert.equal(value(await store.readSession('ses_missing')), null);
  assert.ok(alpha && child);
  assert.equal(child.parentId, alpha.id);
  assert.equal(child.workspaceId, 'ws_alpha');
  assert.equal(alpha.directory, 'C:/Work/Alpha/worktree');
  assert.equal(alpha.localDirectory, 'C:/Work/Alpha/worktree');
  assert.equal(alpha.project.worktree, 'C:/Work/Alpha');
  assert.equal(alpha.project.name, 'Alpha');
  assert.equal(second.sessions[0].project.id, 'proj_alpha');
  assert.equal(first.sessions[1].project.id, 'proj_beta');
  assert.equal(alpha.timeBusy, 102);
  assert.equal(alpha.timeIdle, 101);
  assert.equal(alpha.idleOutcome, 'succeeded');
  assert.equal(alpha.cost, 1.125);
  assert.deepEqual(alpha.tokens, { input: 17, output: 42, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(alpha.model, { providerID: 'fixture', id: 'demo', variant: 'medium' });
});

test('pages tied messages by native sequence and attaches all ordered parts in the same snapshot', async (t) => {
  const { store } = await createFixture(t);
  const first = value(await store.readMessages('ses_alpha', { limit: 1 }));
  assert.deepEqual(first.nextAfter, { seq: 2, id: 'msg_z' });
  assert.equal(first.messages[0].id, 'msg_z');
  assert.deepEqual(first.messages[0].data?.files, [
    { name: 'pixel.png', mime: 'image/png', source: { type: 'uri', uri: 'file:///C:/Work/Alpha/pixel.png' } },
  ]);
  const second = value(await store.readMessages('ses_alpha', { after: first.nextAfter!, limit: 1 }));
  assert.equal(second.nextAfter, null);
  const [assistant] = second.messages;
  assert.equal(assistant.id, 'msg_a');
  assert.equal(assistant.sessionId, 'ses_alpha');
  assert.equal(assistant.type, 'assistant');
  assert.deepEqual(assistant.data?.tokens, { input: 17, output: 42 });
  assert.deepEqual(assistant.data?.model, { providerID: 'fixture', id: 'demo' });
  assert.deepEqual(assistant.parts.map(({ ordinal, type, messageId }) => [ordinal, type, messageId]), [
    [1, 'text', 'msg_a'], [3, 'tool', 'msg_a'], [5, 'file', 'msg_a'],
  ]);
  const [, tool, file] = assistant.parts;
  assert.equal(tool.callId, 'call_fixture');
  assert.deepEqual(tool.data?.state, { status: 'completed', metadata: { answers: [['One']] } });
  assert.equal(file.data?.url, 'file:///C:/Work/Alpha/result.txt');
  assert.deepEqual(file.data, { mime: 'text/plain', url: 'file:///C:/Work/Alpha/result.txt' });
});

test('reads metadata from two 10 MiB attachments and leaves the following message for its own page', async (t) => {
  const { writer, store } = await createFixture(t);
  writer.exec(largeAttachmentSql + largeFollowingPartSql);
  await verifyLargeAttachmentPages(store);
});

test('finds every session with a changed WAL part and re-reads the same native message and part without duplicating entries', async (t) => {
  const { database, store, writer } = await createFixture(t);
  assert.deepEqual(value(await store.listSessions({ changedSince: 201 })).sessions, []);
  writer.exec(walUpdate);
  const originalDb = await readFile(database);
  const originalWal = await readFile(database + '-wal');
  assert.ok(originalWal.length > 0);

  const first = value(await store.listSessions({ changedSince: 201, limit: 1 }));
  const second = value(await store.listSessions({ changedSince: 201, limit: 1, afterId: first.nextAfterId! }));
  assert.deepEqual([...first.sessions, ...second.sessions].map(({ id, changedAt }) => [id, changedAt]),
    [['ses_alpha', 201], ['ses_beta', 201]]);
  assert.equal(second.nextAfterId, null);
  const reread = value(await store.readMessages('ses_alpha', { changedSince: 201 }));
  assert.deepEqual(reread.messages.map(({ id, changedAt }) => [id, changedAt]), [['msg_a', 201]]);
  assert.equal(reread.messages[0].parts[0].ordinal, 1);
  assert.equal(reread.messages[0].parts[0].data?.text, 'Исправлен 🌿');
  assert.deepEqual(await readFile(database), originalDb);
  assert.deepEqual(await readFile(database + '-wal'), originalWal);
});

test('does not create absent or in-memory databases and reports unsupported or temporarily locked SQLite', async (t) => {
  const { database, writer } = await createFixture(t);
  const absent = database + '.absent';
  assert.deepEqual(await localStore(absent).listSessions(), { ok: false, reason: 'missing' });
  await assert.rejects(readFile(absent), { code: 'ENOENT' });
  assert.deepEqual(await localStore(':memory:').listSessions(), { ok: false, reason: 'unsupported' });
  const invalid = database + '.invalid';
  const malformed = 'not an OpenCode database';
  await writeFile(invalid, malformed);
  assert.deepEqual(await localStore(invalid).listSessions(), { ok: false, reason: 'unsupported' });
  assert.equal(await readFile(invalid, 'utf8'), malformed);
  const legacy = new Database(database + '.legacy');
  legacy.exec('CREATE TABLE session (id text PRIMARY KEY)');
  legacy.close();
  assert.deepEqual(await localStore(database + '.legacy').listSessions(), { ok: false, reason: 'unsupported' });

  writer.pragma('journal_mode = DELETE');
  writer.exec('BEGIN EXCLUSIVE');
  assert.deepEqual(await localStore(database).listSessions(), { ok: false, reason: 'unavailable' });
  writer.exec('ROLLBACK');
  assert.equal(value(await localStore(database).listSessions()).sessions.length, 3);
});

test('reads an active Windows WAL from WSL with native SQLite and keeps both workspace paths', {
  skip: !process.env.AH_TEST_OPENCODE_WINDOWS_EXE || !process.env.AH_TEST_WINDOWS_NODE_EXE,
  timeout: 30_000,
}, async (t) => {
  const root = await mkdtemp(path.join('/mnt/c/Users/Public', 'ah-opencode-wal-'));
  let closeWriter: (() => Promise<void>) | undefined;
  t.after(async () => {
    await closeWriter?.();
    await rm(root, { recursive: true, force: true });
  });
  const database = path.join(root, "история OpenCode's.db");
  const profile = await resolveOpenCodeProfile({ env: {
    ...process.env,
    AH_OPENCODE_CMD: process.env.AH_TEST_OPENCODE_WINDOWS_EXE,
    OPENCODE_DB: database,
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
  } });
  assert.ok(profile?.windowsInterop);
  const writer = spawn(process.env.AH_TEST_WINDOWS_NODE_EXE!, [
    '--disable-warning=ExperimentalWarning',
    '--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      import { createInterface } from 'node:readline';
      const db = new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
      for await (const input of createInterface({ input: process.stdin })) {
        db.exec(JSON.parse(input));
        console.log('committed');
      }
      db.close();
    `, profile.paths.database,
  ], { stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = once(writer, 'exit');
  closeWriter = async () => {
    writer.stdin.end();
    await exited;
  };
  const lines = createInterface({ input: writer.stdout });
  async function commit(sql: string) {
    const ack = once(lines, 'line');
    writer.stdin.write(JSON.stringify(sql) + '\n');
    assert.deepEqual(await Promise.race([ack, exited]), ['committed']);
  }

  await commit(await readFile(fixture, 'utf8'));
  const linuxReader = new Database(database, { readonly: true, fileMustExist: true });
  try {
    assert.throws(() => linuxReader.prepare('SELECT id FROM session_v2').all(), /disk I\/O error|readonly/i);
  } finally {
    linuxReader.close();
  }
  const store = createOpenCodeSessionStore(profile);
  await commit(largeAttachmentSql + largeFollowingPartSql);
  await verifyLargeAttachmentPages(store);
  await commit("DELETE FROM session_part WHERE message_id = 'msg_a' AND ordinal = 9");
  const session = value(await store.readSession('ses_alpha'));
  assert.equal(session?.directory, 'C:/Work/Alpha/worktree');
  assert.equal(session.localDirectory, '/mnt/c/Work/Alpha/worktree');
  assert.equal(session.project.localWorktree, '/mnt/c/Work/Alpha');
  assert.deepEqual(value(await store.listSessions({ changedSince: 201 })).sessions, []);
  await commit(walUpdate);
  const originalWal = await readFile(database + '-wal');
  assert.deepEqual(value(await store.listSessions({ changedSince: 201 })).sessions.map((row) => row.id),
    ['ses_alpha', 'ses_beta']);
  const history = value(await store.readMessages('ses_alpha', { changedSince: 201 }));
  assert.equal(history.messages[0].parts[0].data?.text, 'Исправлен 🌿');
  assert.equal(value(await store.readSession("ses_alpha' OR 1=1 --")), null);
  assert.deepEqual(await readFile(database + '-wal'), originalWal);
});
