import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { piCatalog, piSessionFile } from '@/modules/providers/list/pi/pi-bridge.js';
import { localClaudeCatalog } from '@/modules/providers/list/claude/claude-local.js';
import { piSynchronizer } from '@/modules/providers/list/pi/pi-session-synchronizer.js';
import { piTerminal } from '@/modules/providers/list/pi/pi-terminal.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { tmuxService } from '@/modules/tmux/index.js';

test('ChatGPT has a dedicated Claude Code profile and uses no GPU slots', () => {
  const [chat] = localClaudeCatalog({
    profiles: [{ id: 'ChatGPT-gpt-6.3-astra', model: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', context: 272000, slots: 0, lan: false, available: true, engine: 'ChatGPT' }],
  });
  assert.equal(chat.value, 'local:ChatGPT-gpt-6.3-astra');
  assert.match(chat.description ?? '', /ChatGPT/);
  assert.doesNotMatch(chat.description ?? '', /GPU|slot/);
  assert.equal(chat.localProfile?.context, 272000);
});

test('Claude lists the available launch profiles independently of Pi and pins profiles sharing an alias', () => {
  const profile = { id: 'Agent', model: 'qwen4', context: 262144, slots: 2, lan: false, available: true, quantization: 'STQ 4 bpw' };
  const options = localClaudeCatalog({
    profiles: [profile, { ...profile, id: 'QwenStq4', slots: 1 }, { ...profile, id: 'Missing', available: false }],
  });
  assert.deepEqual(options.map(option => option.value), ['local:Agent', 'local:QwenStq4']);
  assert.match(options[0].label, /STQ 4 bpw/);
  assert.match(options[0].description ?? '', /262,144.*2 slots/);
  assert.equal(options[0].localProfile?.slots, 2);
});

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

test('Pi closes an unattended empty terminal after the shared idle limit and keeps its transcript', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'ah-pi-idle-'));
  const keys = ['DATABASE_PATH', 'AH_STATE_DIR', 'AH_IDLE_CLOSE_MINUTES'] as const;
  const previous = keys.map(key => process.env[key]);
  t.after(async () => {
    closeConnection();
    for (const [index, key] of keys.entries()) {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    }
    assert.match(path.relative(tmpdir(), root), /^ah-pi-idle-[^/\\]+$/);
    await rm(root, { recursive: true, force: true });
  });
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  process.env.AH_STATE_DIR = root;
  process.env.AH_IDLE_CLOSE_MINUTES = '30';
  await writeFile(process.env.DATABASE_PATH, '', { flag: 'wx' });
  await initializeDatabase();

  const id = '1dc2b421-b319-4220-8d3c-3a424413cf50';
  const nativeId = '242abc42-c5ad-4490-bb98-e3d867710ced';
  const file = piSessionFile(id);
  const statusPath = file + '.live.json';
  const inbox = statusPath + '.request.json';
  const idleSince = new Date(Date.now() - 3_600_000);
  const transcript = JSON.stringify({ type: 'session', id: nativeId, version: 3, cwd: root, timestamp: idleSince.toISOString() }) + '\n';
  await mkdir(path.dirname(file));
  await writeFile(file, transcript);
  await utimes(file, idleSince, idleSince);
  sessionsDb.createAppSession(id, 'pi', root, 'Idle test', 'Agent');
  async function writeStatus(busy: boolean, lastWrite = idleSince) {
    await writeFile(statusPath, JSON.stringify({ file, id: nativeId, busy, chat: true, timestamp: idleSince.toISOString() }));
    await utimes(statusPath, lastWrite, lastWrite);
  }

  const pane = {
    windowId: '@40', paneId: '%40', windowName: 'ah-pi-' + id, panePid: 40, dead: false,
    cwd: root, command: 'sh', currentCommand: 'pwsh.exe',
  };
  let open = true;
  let viewers = 0;
  let draft = '';
  let activeRun = false;
  let startDuringInspection = false;
  const input: { target: string; keys: string[] }[] = [];
  t.mock.method(tmuxService, 'listPanes', async () => open ? [pane] : []);
  t.mock.method(tmuxService, 'readWindowOption', async () => id);
  t.mock.method(tmuxService, 'countViewers', async () => viewers);
  t.mock.method(tmuxService, 'capturePane', async () => ['Working']);
  t.mock.method(tmuxService, 'inspectPane', async () => {
    if (startDuringInspection) activeRun = true;
    return {
      lines: ['prior reply', '─'.repeat(80), draft, '─'.repeat(80), root, '↑0 ↓0 0.0%'],
      cursorX: 0, cursorY: 2, cursorVisible: false, dead: false, title: '',
    };
  });
  t.mock.method(tmuxService, 'sendKeys', async (target: string, keys: string[]) => {
    input.push({ target, keys });
    if (target === pane.paneId && keys.join() === 'C-d') open = false;
  });
  const sweep = () => piTerminal.sweepIdle(sid => sid === id && activeRun);

  await writeStatus(false, new Date());
  await sweep();
  assert.deepEqual(input, [], 'an old transcript must not age a recently opened terminal');
  await writeStatus(true);
  await sweep();
  assert.deepEqual(input, [], 'a confirmed native turn may be quiet beyond the limit');
  await writeStatus(false);
  process.env.AH_IDLE_CLOSE_MINUTES = '0';
  await sweep();
  assert.deepEqual(input, [], 'the shared off switch applies to Pi');
  process.env.AH_IDLE_CLOSE_MINUTES = '30';
  await writeFile(inbox, '{}');
  await sweep();
  assert.deepEqual(input, [], 'a Chat request waiting in the inbox keeps the terminal open');
  await rm(inbox);
  viewers = 1;
  await sweep();
  assert.deepEqual(input, [], 'a viewer keeps the terminal open');
  viewers = 0;
  draft = 'unfinished native prompt';
  await sweep();
  assert.deepEqual(input, [], 'a native draft must not receive the exit key');
  draft = '';
  startDuringInspection = true;
  await sweep();
  assert.deepEqual(input, [], 'a new Chat run during inspection keeps the terminal open');

  startDuringInspection = false;
  activeRun = false;
  await sweep();
  assert.deepEqual(input, [{ target: '%40', keys: ['C-d'] }]);
  assert.equal(open, false);
  assert.equal(await readFile(file, 'utf8'), transcript);
  assert.equal(sessionsDb.getSessionById(id)?.provider, 'pi');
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
