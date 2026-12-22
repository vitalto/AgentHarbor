import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { piCatalog, piSessionFile } from '@/modules/providers/list/pi/pi-bridge.js';
import { piSynchronizer } from '@/modules/providers/list/pi/pi-session-synchronizer.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';

test('Pi catalog follows launcher profiles and defaults to Agent when available', () => {
  const inventory = { profiles: ['Fast', 'NewProfile'].map(id => ({ id, model: id, context: 32768, slots: 1, lan: false, available: true })), contextMode: false, installed: true, busy: false };
  assert.deepEqual(piCatalog(inventory).OPTIONS.map(option => option.value), ['Fast', 'NewProfile']);
  assert.deepEqual(piCatalog({ ...inventory, contextMode: true }).OPTIONS.map(option => option.value),
    ['Fast', 'Fast+context', 'NewProfile', 'NewProfile+context']);
  assert.equal(piCatalog(inventory).DEFAULT, '');
  const agent = { ...inventory.profiles[0], id: 'Agent', model: 'qwen4-hletrd-stq4', quantization: 'STQ 4 bpw', context: 262144, slots: 2, defaultThinking: 'high' };
  const muse = { ...inventory.profiles[0], id: 'MuseBasaltLan', model: 'muse-glimmer-1.5-basalt-lan', quantization: 'NVFP4', lan: true };
  const catalog = piCatalog({ ...inventory, profiles: [agent, muse, ...inventory.profiles], contextMode: true });
  assert.equal(catalog.DEFAULT, 'Agent');
  assert.match(catalog.OPTIONS[0].label, /Agent · STQ 4 bpw · qwen4-hletrd-stq4/);
  assert.match(catalog.OPTIONS[1].label, /STQ 4 bpw.*Context Mode/);
  assert.match(catalog.OPTIONS[2].label, /MuseBasaltLan · NVFP4 ·/);
  assert.match(catalog.OPTIONS[0].description ?? '', /everyday coding.*262,144 tokens.*2 Basalt slots/);
  assert.match(catalog.OPTIONS[1].description ?? '', /Context Mode helps manage large tool output/);
  assert.deepEqual(catalog.OPTIONS[0].effort?.values.map(level => level.value), ['low', 'high']);
  assert.deepEqual(catalog.OPTIONS[1].effort, catalog.OPTIONS[0].effort);
  assert.equal(catalog.OPTIONS[0].effort?.default, 'high');
  assert.equal(catalog.OPTIONS[0].localProfile?.contextMode, false);
  assert.equal(catalog.OPTIONS[1].localProfile?.contextMode, true);
  assert.deepEqual(catalog.OPTIONS[2].effort?.values.map(level => level.value), ['low', 'medium', 'high']);
  assert.throws(() => piSessionFile('../another-session'), /Invalid Pi session id/);
});

test('Pi publishes the settled status after Windows temporarily locks the status file', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'ah-pi-status-'));
  const transcript = path.join(root, 'session.jsonl');
  const status = transcript + '.live.json';
  const previous = process.env.AH_PI_SESSION_STATUS;
  const rename = fs.rename;
  let blockedRenames = 0;
  t.mock.method(fs, 'rename', async (source: string, destination: string) => {
    if (destination === status && blockedRenames > 0) {
      blockedRenames -= 1;
      throw Object.assign(new Error('Windows sharing violation'), { code: 'EPERM' });
    }
    return rename(source, destination);
  });
  syncBuiltinESMExports();
  process.env.AH_PI_SESSION_STATUS = status;
  const context = {
    isIdle: () => true,
    sessionManager: {
      getSessionFile: () => transcript,
      getHeader: () => ({ id: 'pi-session', timestamp: '2025-01-01T10:00:00Z' }),
    },
  };
  const events = new Map<string, (event: { aborted?: boolean }, ctx: typeof context) => Promise<void>>();
  t.after(async () => {
    await events.get('session_shutdown')?.({}, context);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.AH_PI_SESSION_STATUS;
    else process.env.AH_PI_SESSION_STATUS = previous;
    await rm(root, { recursive: true, force: true });
  });
  const observerPath = new URL('../../../../bin/agentharbor-pi-session.ts', import.meta.url).href;
  const { default: observeSession } = await import(observerPath);
  observeSession({
    getThinkingLevel: () => 'high',
    on: (name: string, listener: NonNullable<ReturnType<typeof events.get>>) => events.set(name, listener),
  });
  await events.get('session_start')?.({}, context);
  await events.get('before_agent_start')?.({}, context);
  assert.equal(JSON.parse(await readFile(status, 'utf8')).busy, true);

  blockedRenames = 2;
  await events.get('agent_settled')?.({ aborted: false }, context);
  assert.equal(JSON.parse(await readFile(status, 'utf8')).busy, false);
  assert.equal(blockedRenames, 0);
});

test('Pi indexes the native id once and serves chronology across compaction and branches after restart', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'ah-pi-history-'));
  const keys = ['DATABASE_PATH', 'AH_STATE_DIR', 'AH_PI_HISTORY_ROOTS'] as const;
  const previous = keys.map(key => process.env[key]);
  t.after(async () => {
    closeConnection();
    for (const [index, key] of keys.entries()) {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    }
    await rm(root, { recursive: true, force: true });
  });
  closeConnection();
  const source = path.join(root, 'history');
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  process.env.AH_STATE_DIR = root;
  process.env.AH_PI_HISTORY_ROOTS = source;
  await writeFile(process.env.DATABASE_PATH, '', { flag: 'wx' });
  await initializeDatabase();
  const nativeId = '435c7468-9d4f-4b2f-b622-17e34a4e82f4';
  const appId = 'af5a0135-53d2-48aa-9b9b-4bfba652d480';
  const transcript = [
    { type: 'session', id: nativeId, version: 3, cwd: root, timestamp: '2025-01-01T10:00:00Z' },
    { type: 'message', id: 'm1', parentId: null, message: { role: 'user', content: 'first prompt' } },
    { type: 'message', id: 'm2', parentId: 'm1', message: { role: 'assistant', content: [
      { type: 'toolCall', id: 'read1', name: 'read', arguments: { path: 'example.txt' } },
    ] } },
    { type: 'message', id: 'm3', parentId: 'm2', message: { role: 'toolResult', toolCallId: 'read1', content: [{ type: 'text', text: 'tool output' }] } },
    { type: 'compaction', id: 'm4', parentId: 'm3', summary: 'working context only', firstKeptEntryId: 'm3' },
    { type: 'message', id: 'aborted', parentId: 'm4', message: { role: 'assistant', stopReason: 'aborted', content: [
      { type: 'toolCall', id: 'write1', name: 'write', arguments: { path: 'example.txt' } },
    ] } },
    { type: 'message', id: 'm5', parentId: 'm1', message: { role: 'assistant', content: 'branch reply',
      usage: { input: 20, cacheRead: 2000, output: 100, totalTokens: 2120 } } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n';
  const owned = piSessionFile(appId);
  const external = path.join(source, 'original.jsonl');
  await mkdir(path.dirname(owned), { recursive: true });
  await mkdir(source);
  await writeFile(owned, transcript);
  await writeFile(external, transcript);
  sessionsDb.createAppSession(appId, 'pi', root, 'Pi session', 'Fast');
  await piSynchronizer.synchronize();
  assert.equal(sessionsDb.getAllSessions().filter(row => row.provider === 'pi').length, 1);
  assert.equal(sessionsDb.getSessionById(appId)?.provider_session_id, nativeId);
  assert.deepEqual(sessionsDb.getSessionByProviderSessionId(nativeId)?.session_id, appId);
  assert.throws(() => providerModelsService.setSessionModel('pi', appId, 'MuseDualQ5'), /Start a new Pi session/);

  closeConnection();
  await initializeDatabase();
  await piSynchronizer.synchronize();
  const history = await sessionsService.fetchHistory(appId, { limit: null });
  assert.equal(history.total, 6);
  assert.equal(history.messages[0]?.content, 'first prompt');
  assert.equal(history.messages[1]?.toolId, 'read1');
  assert.equal(history.messages[1]?.status, undefined);
  assert.equal(history.messages[2]?.toolResult?.content, 'tool output');
  assert.equal(history.messages[3]?.isCompactSummary, true);
  assert.equal(history.messages[4]?.toolId, 'write1');
  assert.equal(history.messages[4]?.status, 'aborted');
  assert.equal(history.messages[5]?.content, 'branch reply');
  assert.equal((history.tokenUsage as { used?: number })?.used, 2120);
  assert.deepEqual((await sessionsService.fetchHistory(appId, { limit: 1 })).messages.map(row => row.content), ['branch reply']);
  assert.equal(await readFile(external, 'utf8'), transcript);
  const externalId = 'c0d95f3a-350d-4817-a222-6abd3ef5e921';
  const imported = transcript.replace(nativeId, externalId);
  await writeFile(external, imported);
  await piSynchronizer.synchronizeFile(external);
  await rm(external);
  assert.equal(await readFile(sessionsService.getPiTranscript(externalId), 'utf8'), imported);
  assert.equal((await sessionsService.fetchHistory(externalId, { limit: null })).total, 6);
  assert.equal(await readFile(sessionsService.getPiTranscript(appId), 'utf8'), transcript);
  await assert.rejects(sessionsService.deleteOrArchiveSessionById(appId, { force: true, deletedFromDisk: true }),
    /Pi session archives are retained/);
});
