import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { resolveOpenCodeProfile } from '@/modules/tmux/index.js';
import { OpenCodeSessionSynchronizer, openCodeSynchronizer } from '@/modules/providers/list/opencode/opencode-sessions.provider.js';
import { searchConversations } from '@/modules/providers/services/session-conversations-search.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { providerTokenUsageService } from '@/modules/providers/services/provider-token-usage.service.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';

test('OpenCode registry normalizes native v2 user, text and tool rows to stable public IDs', () => {
  const sessions = providerRegistry.resolveProvider('opencode').sessions;
  const row = { id: 'm', type: 'assistant', timeCreated: 100, data: {}, parts: [
    { ordinal: 3, type: 'text', data: { text: 'answer' } },
    { ordinal: 5, type: 'tool', callId: 'call', data: { name: 'read', state: { status: 'completed', input: { filePath: 'demo' }, output: 'hello' } } },
  ] };
  const rows = sessions.normalizeMessage(row, 'app');
  assert.deepEqual(rows.map(message => [message.id, message.kind]), [
    ['m:3', 'text'], ['m:tool:call', 'tool_use'], ['m:tool:call:result', 'tool_result'],
  ]);
  assert.equal(rows[1].toolName, 'read');
  assert.equal(rows[2].toolResult?.content, 'hello');
  assert.equal(rows[2].content, 'hello', 'the Chat transcript reads the normalized result body');
  assert.equal(rows[2].isError, false);
  assert.equal(sessions.normalizeMessage({ id: 'u', type: 'user', data: { text: 'hello', files: [{ name: 'image.png', data: 'secretbytes' }] } }, 'app')[0].content, 'hello');
  assert.ok(!JSON.stringify(sessions.normalizeMessage({ id: 'u', type: 'user', data: { files: [{ name: 'image.png', data: 'secretbytes' }] } }, 'app')).includes('secretbytes'));
});

test('v2 index, history, usage and search survive restart, late commits and app-only removal', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'open-code-index-'));
  const alpha = path.join(root, 'alpha');
  const beta = path.join(root, 'beta');
  await Promise.all([mkdir(alpha), mkdir(beta)]);
  const dbPath = path.join(root, 'native.db');
  const writer = new Database(dbPath);
  const oldDatabase = process.env.DATABASE_PATH;
  const oldCmd = process.env.AH_OPENCODE_CMD;
  process.env.DATABASE_PATH = path.join(root, 'ah.db');
  process.env.AH_OPENCODE_CMD = path.join(root, 'profile');
  t.after(async () => {
    closeConnection(); writer.close();
    if (oldDatabase === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = oldDatabase;
    if (oldCmd === undefined) delete process.env.AH_OPENCODE_CMD; else process.env.AH_OPENCODE_CMD = oldCmd;
    await rm(root, { force: true, recursive: true });
  });
  await writeFile(process.env.AH_OPENCODE_CMD, `#!/bin/sh
cat <<'PATHS'
data ${root}
config ${root}
db ${dbPath}
PATHS
`, { mode: 0o700 });
  writer.exec(await readFile(new URL('./fixtures/opencode-v2.sql', import.meta.url), 'utf8'));
  writer.prepare('UPDATE session_v2 SET directory = CASE id WHEN ? THEN ? ELSE ? END').run('ses_beta', beta, alpha);
  closeConnection();
  await initializeDatabase();
  const profile = await resolveOpenCodeProfile();
  assert.ok(profile);
  const [firstScan, overlappingScan] = await Promise.all([openCodeSynchronizer.scan(profile), openCodeSynchronizer.scan(profile)]);
  assert.deepEqual(firstScan.sort(), ['ses_alpha','ses_beta']);
  assert.deepEqual(overlappingScan, []);
  assert.deepEqual(await openCodeSynchronizer.scan(profile), [], 'an identical full reconciliation emits no watcher delta');
  assert.equal(sessionsDb.getSessionById('ses_alpha')?.jsonl_path, null);
  const matches = () => searchConversations('shared phrase');
  writer.exec(`UPDATE session_part SET data='{"text":"shared phrase"}', time_updated=200 WHERE type='text'`);
  assert.equal((await matches()).totalMatches, 2);
  assert.deepEqual((await openCodeSynchronizer.scan(profile, 199)).sort(), ['ses_alpha','ses_beta']);
  assert.deepEqual(await openCodeSynchronizer.scan(profile, 199), [], 'overlapping incremental scans emit the native version once');
  assert.equal((await providerTokenUsageService.getSessionTokenUsage('ses_alpha')).inputTokens, 17);
  const first = await sessionsService.fetchHistory('ses_alpha', { limit: 1 });
  const second = await sessionsService.fetchHistory('ses_alpha', { limit: 1, offset: 1 });
  assert.equal(first.hasMore, true);
  assert.notEqual(first.messages[0].id, second.messages[0].id);
  await sessionsService.deleteOrArchiveSessionById('ses_alpha');
  writer.exec(`UPDATE session_part SET time_updated=300 WHERE message_id='msg_a'`);
  await openCodeSynchronizer.scan(profile, 299);
  assert.equal(sessionsDb.getSessionById('ses_alpha')?.isArchived, 1);
  writer.exec("UPDATE session_v2 SET time_archived=301 WHERE id='ses_alpha'");
  await openCodeSynchronizer.scan(profile);
  writer.exec("UPDATE session_v2 SET time_archived=NULL WHERE id='ses_alpha'");
  await openCodeSynchronizer.scan(profile);
  assert.equal(sessionsDb.getSessionById('ses_alpha')?.isArchived, 1, 'native unarchive preserves the independent local archive');
  await sessionsService.restoreSessionById('ses_alpha');
  // Simulate a commit whose timestamp precedes the already-scanned incremental window.
  writer.exec("UPDATE session_v2 SET time_updated=500 WHERE id='ses_beta'");
  await openCodeSynchronizer.scan(profile);
  writer.exec(`UPDATE session_part SET data='{"text":"late commit"}',time_updated=101 WHERE message_id='msg_beta'`);
  assert.deepEqual(await openCodeSynchronizer.scan(profile, 501), []);
  assert.deepEqual(await openCodeSynchronizer.scan(profile), ['ses_beta'], 'the late part changes even while the latest activity timestamp stays the same');
  assert.equal(sessionsDb.getSessionById('ses_beta')?.updated_at, new Date(500).toISOString());
  assert.deepEqual(await openCodeSynchronizer.scan(profile), []);
  assert.equal((await searchConversations('late commit')).totalMatches, 1);
  writer.exec("UPDATE session_v2 SET time_archived=501 WHERE id='ses_beta'");
  assert.deepEqual(await openCodeSynchronizer.scan(profile), ['ses_beta']);
  assert.equal(sessionsDb.getSessionById('ses_beta')?.isArchived, 1);
  assert.deepEqual(await openCodeSynchronizer.scan(profile), []);
  writer.exec("UPDATE session_v2 SET time_archived=NULL WHERE id='ses_beta'");
  assert.deepEqual(await openCodeSynchronizer.scan(profile), ['ses_beta']);
  assert.equal(sessionsDb.getSessionById('ses_beta')?.isArchived, 0);
  const announcements: string[][] = [];
  const projectSync = new OpenCodeSessionSynchronizer(async ids => { announcements.push([...ids]); });
  writer.exec("UPDATE session_v2 SET title='Updated during project fetch' WHERE id='ses_beta'");
  assert.equal(await projectSync.synchronize(), 1);
  assert.deepEqual(announcements, [['ses_beta']], 'the project scan delivers the change the watcher now considers indexed');
  assert.deepEqual(await openCodeSynchronizer.scan(profile), []);
  // A removed workspace is still eligible for app-only deletion.
  await rmdir(alpha);
  assert.deepEqual((await sessionsService.fetchHistory('ses_alpha', { limit: 1 })).messages, first.messages);
  assert.equal((await providerTokenUsageService.getSessionTokenUsage('ses_alpha')).inputTokens, 17);
  await sessionsService.deleteOrArchiveSessionById('ses_alpha', { force: true });
  closeConnection(); await initializeDatabase();
  assert.deepEqual(await openCodeSynchronizer.scan(profile), [], 'restarting the index retains the revision');
  assert.equal(sessionsDb.getSessionById('ses_alpha'), null);
  assert.ok(sessionsDb.getSessionById('ses_beta'));
  assert.equal(writer.prepare('SELECT count(*) AS n FROM session_message').pluck().get(), 3);
  const otherDatabase = path.join(root, 'other-native.db');
  await writer.backup(otherDatabase);
  const other = { ...profile, paths: { ...profile.paths, database: otherDatabase } };
  assert.deepEqual(await openCodeSynchronizer.scan(other), ['ses_alpha']);
  assert.ok(sessionsDb.getSessionById('ses_alpha'), 'suppression applies to the original database only');
});

test('OpenCode child activity includes the latest normalized entries and respects native ancestry', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'open-code-children-'));
  const dbPath = path.join(root, 'native.db');
  const writer = new Database(dbPath);
  const oldDatabase = process.env.DATABASE_PATH;
  const oldCmd = process.env.AH_OPENCODE_CMD;
  process.env.DATABASE_PATH = path.join(root, 'ah.db');
  process.env.AH_OPENCODE_CMD = path.join(root, 'profile');
  t.after(async () => {
    closeConnection(); writer.close();
    if (oldDatabase === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = oldDatabase;
    if (oldCmd === undefined) delete process.env.AH_OPENCODE_CMD; else process.env.AH_OPENCODE_CMD = oldCmd;
    await rm(root, { force: true, recursive: true });
  });
  await writeFile(process.env.AH_OPENCODE_CMD, `#!/bin/sh
cat <<'PATHS'
data ${root}
config ${root}
db ${dbPath}
PATHS
`, { mode: 0o700 });
  writer.exec(await readFile(new URL('./fixtures/opencode-v2.sql', import.meta.url), 'utf8'));
  writer.prepare('UPDATE session_v2 SET directory=?').run(root);
  writer.exec(`INSERT INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated)
    SELECT 'ses_grandchild', project_id, id, 'grandchild', directory, 'Nested', version, time_created, time_updated
    FROM session_v2 WHERE id='ses_child'`);
  const addMessage = writer.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)');
  const addPart = writer.prepare('INSERT INTO session_part VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  writer.transaction(() => {
    for (let seq = 1; seq <= 251; seq++) {
      const id = `child-${seq}`;
      addMessage.run(id, 'ses_child', 'assistant', seq, seq, seq, '{}');
      addPart.run(id, 'ses_child', 1, 'text', null, seq, seq, JSON.stringify({ text: `entry ${seq}` }));
    }
    addPart.run('child-251', 'ses_child', 2, 'tool', 'last-tool', 251, 251,
      JSON.stringify({ name: 'read', state: { status: 'completed', input: { file: 'demo' }, output: 'finished' } }));
    addPart.run('child-251', 'ses_child', 3, 'text', null, 251, 251, '{"text":""}');
    addMessage.run('nested-1', 'ses_grandchild', 'assistant', 1, 150, 150, '{}');
    addPart.run('nested-1', 'ses_grandchild', 1, 'reasoning', null, 150, 150, '{"text":"nested thought"}');
  })();
  closeConnection();
  await initializeDatabase();
  const profile = await resolveOpenCodeProfile();
  assert.ok(profile);
  await openCodeSynchronizer.scan(profile);
  const sessions = providerRegistry.resolveProvider('opencode').sessions;
  const timeline = await sessions.readSubagentActivity?.('ses_alpha', 'ses_child');
  assert.ok(timeline);
  assert.equal(timeline.activityCount, 252);
  assert.equal(timeline.activity.length, 100);
  assert.equal(timeline.activity[0].content, 'entry 153');
  assert.equal(timeline.activity.at(-2)?.content, 'entry 251');
  assert.equal(timeline.activity.at(-1)?.toolResult?.content, 'finished');
  assert.equal((await sessions.readSubagentActivity?.('ses_alpha', 'ses_grandchild'))?.activity[0].content, 'nested thought');
  assert.equal(await sessions.readSubagentActivity?.('ses_beta', 'ses_grandchild'), null);
  assert.equal(await sessions.readSubagentActivity?.('ses_alpha', 'ses_alpha'), null);
  writer.exec("UPDATE session_v2 SET parent_id='ses_grandchild' WHERE id='ses_alpha'");
  assert.equal(await sessions.readSubagentActivity?.('ses_alpha', 'ses_grandchild'), null, 'cyclic parent graphs do not authorize a read');
});
