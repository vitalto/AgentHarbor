import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { resolveOpenCodeProfile } from '@/modules/tmux/index.js';
import { openCodeSynchronizer } from '@/modules/providers/list/opencode/opencode-sessions.provider.js';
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
  assert.deepEqual((await openCodeSynchronizer.scan(profile)).sort(), ['ses_alpha','ses_beta']);
  assert.equal(sessionsDb.getSessionById('ses_alpha')?.jsonl_path, null);
  const matches = () => searchConversations('shared phrase');
  writer.exec(`UPDATE session_part SET data='{"text":"shared phrase"}', time_updated=200 WHERE type='text'`);
  assert.equal((await matches()).totalMatches, 2);
  assert.deepEqual((await openCodeSynchronizer.scan(profile, 199)).sort(), ['ses_alpha','ses_beta']);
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
  writer.exec(`UPDATE session_part SET data='{"text":"late commit"}',time_updated=101 WHERE message_id='msg_beta'`);
  assert.deepEqual(await openCodeSynchronizer.scan(profile, 299), ['ses_alpha']);
  assert.ok((await openCodeSynchronizer.scan(profile)).includes('ses_beta'));
  assert.equal((await searchConversations('late commit')).totalMatches, 1);
  // A removed workspace is still eligible for app-only deletion.
  await rmdir(alpha);
  assert.deepEqual((await sessionsService.fetchHistory('ses_alpha', { limit: 1 })).messages, first.messages);
  assert.equal((await providerTokenUsageService.getSessionTokenUsage('ses_alpha')).inputTokens, 17);
  await sessionsService.deleteOrArchiveSessionById('ses_alpha', { force: true });
  closeConnection(); await initializeDatabase();
  await openCodeSynchronizer.scan(profile);
  assert.equal(sessionsDb.getSessionById('ses_alpha'), null);
  assert.ok(sessionsDb.getSessionById('ses_beta'));
  assert.equal(writer.prepare('SELECT count(*) AS n FROM session_message').pluck().get(), 3);
  const otherDatabase = path.join(root, 'other-native.db');
  await writer.backup(otherDatabase);
  const other = { ...profile, paths: { ...profile.paths, database: otherDatabase } };
  assert.deepEqual(await openCodeSynchronizer.scan(other), ['ses_alpha']);
  assert.ok(sessionsDb.getSessionById('ses_alpha'), 'suppression applies to the original database only');
});
