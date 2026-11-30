import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';

import express from 'express';

import { WORKSPACES_ROOT } from '../../../shared/utils.js';

import { createCommandsRouter } from '../commands.routes.js';

const openCodeWorkspace = path.resolve(WORKSPACES_ROOT, 'opencode-commands-test');

/**
 * Stands in for `providerModelsService`. `resolveSessionModel` mirrors the real
 * precedence closely enough for the command handlers: a model recorded for the
 * session wins, otherwise the client's requested model, otherwise the catalog
 * default.
 */
function createModelsService(
  sessionModels: Record<string, string> = {},
  answeringModels: Record<string, string> = {},
  answeringEfforts: Record<string, string> = {},
) {
  return {
    getProviderModels: async (provider: string, options?: { workspacePath: string }) => {
      if (provider === 'opencode' && options?.workspacePath === openCodeWorkspace) {
        return {
          OPTIONS: [{
            value: 'local/project-model',
            label: 'Project model',
            effort: { values: [{ value: 'deep', label: 'Deep' }] },
          }],
          DEFAULT: 'local/project-model',
        };
      }
      return { OPTIONS: [{ value: 'default', label: 'Default' }], DEFAULT: 'default' };
    },
    getCurrentActiveModel: async () => ({ model: 'default' }),
    setSessionModel: () => null,
    resolveSessionModel: async (
      provider: string,
      options: { sessionId?: string | null; requestedModel?: string | null } = {},
    ) => {
      const recorded = options.sessionId ? sessionModels[options.sessionId] : undefined;
      const model = recorded || options.requestedModel || 'default';
      return {
        provider,
        sessionId: options.sessionId ?? null,
        model,
        source: model === 'default' ? 'default' : 'session',
      };
    },
    resolveResumeModel: async () => undefined,
    readLastReply: async (_provider: string, sessionId?: string | null) => ({
      model: (sessionId && answeringModels[sessionId]) || null,
      effort: (sessionId && answeringEfforts[sessionId]) || null,
    }),
  };
}

async function executeCommand(
  commandName: string,
  context: Record<string, unknown>,
  sessionModels: Record<string, string> = {},
  answeringModels: Record<string, string> = {},
  answeringEfforts: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  const router = createCommandsRouter({
    fileSystem: {
      readFile: async () => JSON.stringify({ name: 'agentharbor', version: '0.0.0-test' }),
    } as unknown as typeof import('node:fs/promises'),
    homeDirectory: () => '/home/test',
    appRoot: '/app',
    models: createModelsService(sessionModels, answeringModels, answeringEfforts) as never,
    runtime: {
      uptime: () => 0,
      memoryUsage: () => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }),
      version: 'v22', platform: 'linux', pid: 1,
    },
  });
  const app = express().use(express.json()).use('/api/commands', router);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/commands/execute`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandName, context }),
    });
    assert.equal(response.status, 200);
    return await response.json() as Record<string, unknown>;
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Codex commands use project instructions and Codex skills', async () => {
  const context = { provider: 'codex', projectPath: '/fixture/project' };
  const memory = await executeCommand('/memory', context);
  assert.match((memory.data as { path: string }).path, /[\\/]AGENTS\.md$/);
  const help = await executeCommand('/help', context);
  const content = (help.data as { content: string }).content;
  assert.match(content, /AGENTS\.md/);
  assert.match(content, /\$skill-name/);
  assert.doesNotMatch(content, /Claude|\.claude/i);
});

test('models command returns models only for the active provider using injected catalog', async () => {
  const result = await executeCommand('/models', { provider: 'claude' });
  const data = result.data as Record<string, unknown>;
  assert.deepEqual(Object.keys(data.available as object), ['claude']);
});

test('OpenCode commands use the project catalog, native selection and AGENTS.md', async () => {
  const context = {
    provider: 'OpenCode', projectPath: openCodeWorkspace, sessionId: 'native-session',
  };
  const models = await executeCommand('/models', context, { 'native-session': 'local/project-model' });
  assert.deepEqual(models.data, {
    current: {
      provider: 'opencode', providerLabel: 'OpenCode', model: 'local/project-model',
      answeringModel: null, answeringEffort: null,
    },
    available: { opencode: ['local/project-model'] },
    availableModels: ['local/project-model'],
    availableOptions: [{
      value: 'local/project-model', label: 'Project model',
      effort: { values: [{ value: 'deep', label: 'Deep' }] },
    }],
    defaultModel: 'local/project-model',
    message: 'Current model: local/project-model',
  });
  const memory = await executeCommand('/memory', context);
  assert.equal((memory.data as { path: string }).path, path.join(openCodeWorkspace, 'AGENTS.md'));
  const help = await executeCommand('/help', context);
  const content = (help.data as { content: string }).content;
  assert.match(content, /OpenCode Commands/);
  assert.match(content, /AGENTS\.md/);
  assert.doesNotMatch(content, /\.claude\/commands/);
});

test('models command falls back to claude for unsupported providers', async () => {
  const result = await executeCommand('/models', { provider: 'unknown-provider' });
  const data = result.data as { current: { provider: string } };
  assert.equal(data.current.provider, 'claude');
});

test('models command reports the model recorded for the session', async () => {
  const result = await executeCommand(
    '/models',
    { provider: 'claude', sessionId: 'session-1', model: 'sonnet' },
    { 'session-1': 'haiku' },
  );

  const data = result.data as { current: { model: string } };
  assert.equal(data.current.model, 'haiku');
});

test('models command reports the composer model for a chat with no session yet', async () => {
  const result = await executeCommand('/models', { provider: 'claude', model: 'haiku' });

  const data = result.data as { current: { model: string } };
  assert.equal(data.current.model, 'haiku');
});

test('cost and status commands report the same resolved model as /models', async () => {
  const context = { provider: 'claude', sessionId: 'session-1', model: 'sonnet' };
  const sessionModels = { 'session-1': 'haiku' };

  const cost = await executeCommand('/cost', context, sessionModels);
  const status = await executeCommand('/status', context, sessionModels);

  assert.equal((cost.data as { model: string }).model, 'haiku');
  assert.equal((status.data as { model: string }).model, 'haiku');
});

test('models and status name the model that wrote the last reply, so "default" is not the whole answer', async () => {
  const context = { provider: 'claude', sessionId: 'session-1', model: 'default' };
  const answeringModels = { 'session-1': 'claude-opus-5-5' };

  const models = await executeCommand('/models', context, {}, answeringModels);
  const status = await executeCommand('/status', context, {}, answeringModels);

  const modelsData = models.data as { current: { model: string; answeringModel: string | null }; message: string };
  assert.equal(modelsData.current.model, 'default');
  assert.equal(modelsData.current.answeringModel, 'claude-opus-5-5');
  assert.equal(modelsData.message, 'Current model: default (last reply: claude-opus-5-5)');
  assert.equal((status.data as { answeringModel: string | null }).answeringModel, 'claude-opus-5-5');

  const fresh = await executeCommand('/models', { provider: 'claude', model: 'default' });
  assert.equal((fresh.data as { current: { answeringModel: string | null } }).current.answeringModel, null);
});

test('models and status name the effort the last reply ran at', async () => {
  const context = { provider: 'claude', sessionId: 'session-1', model: 'default' };
  const answeringModels = { 'session-1': 'claude-opus-5-5' };
  const answeringEfforts = { 'session-1': 'high' };

  const models = await executeCommand('/models', context, {}, answeringModels, answeringEfforts);
  const status = await executeCommand('/status', context, {}, answeringModels, answeringEfforts);

  assert.equal((models.data as { current: { answeringEffort: string | null } }).current.answeringEffort, 'high');
  assert.equal((status.data as { answeringEffort: string | null }).answeringEffort, 'high');
});
