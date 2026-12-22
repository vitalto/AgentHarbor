import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  createProviderTokenUsageService,
  summarizeClaudeTokenUsage,
} from '@/modules/providers/services/provider-token-usage.service.js';
import { AppError } from '@/shared/utils.js';

function createSessionRow(overrides: Record<string, unknown> = {}) {
  return {
    session_id: 'app-session',
    provider: 'claude',
    provider_session_id: 'provider-session',
    project_path: null,
    jsonl_path: null,
    custom_name: null,
    custom_name_is_manual: 0,
    model: null,
    effort: null,
    forked_from_session_id: null,
    isArchived: 0,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

test('token usage lookup requires only the app-facing session id for Claude', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-claude-'));
  const sessionFilePath = path.join(tempDirectory, 'provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      JSON.stringify({
        type: 'assistant',
        message: {
          usage: {
            input_tokens: 100,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 5,
            output_tokens: 30,
          },
        },
      }),
      '{incomplete',
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ jsonl_path: sessionFilePath }),
      getClaudeContextWindow: () => '180000',
    });

    assert.deepEqual(await service.getSessionTokenUsage('app-session'), {
      used: 155,
      total: 180_000,
      inputTokens: 125,
      outputTokens: 30,
      cacheReadTokens: 20,
      cacheCreationTokens: 5,
      cacheTokens: 25,
      breakdown: { input: 125, output: 30 },
    });
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('token usage reports SESSION_NOT_FOUND for an unknown app session id', async () => {
  const service = createProviderTokenUsageService({ getSessionById: () => null });

  await assert.rejects(
    () => service.getSessionTokenUsage('missing-session'),
    (error: unknown) => (
      error instanceof AppError
      && error.code === 'SESSION_NOT_FOUND'
      && error.statusCode === 404
    ),
  );
});

test('Pi token usage follows the active branch and uses the selected profile window', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-pi-'));
  const sessionFile = path.join(directory, 'pi.jsonl');
  const rows = [
    { type: 'session', id: 'pi-session' },
    { type: 'message', id: 'base', parentId: null, message: { role: 'user' } },
    { type: 'message', id: 'reply', parentId: 'base', message: { role: 'assistant',
      usage: { input: 20, output: 100, cacheRead: 120_000, cacheWrite: 5, reasoning: 30, totalTokens: 120_125 } } },
    { type: 'message', id: 'other-branch', parentId: 'base', message: { role: 'assistant',
      usage: { input: 240_000, output: 500 } } },
    { type: 'message', id: 'error', parentId: 'reply', message: { role: 'assistant',
      stopReason: 'error', usage: { totalTokens: 1 } } },
  ];
  try {
    await writeFile(sessionFile, rows.map(row => JSON.stringify(row)).join('\n'));
    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ provider: 'pi', model: 'Agent+context', jsonl_path: sessionFile }),
      getPiContextWindow: async profile => profile === 'Agent+context' ? 262_144 : undefined,
    });
    const usage = await service.getSessionTokenUsage('app-session');
    assert.equal(usage.used, 120_125);
    assert.equal(usage.total, 262_144);
    assert.equal(usage.inputTokens, 120_025);
    assert.equal(usage.outputTokens, 100);
    assert.equal(usage.cacheReadTokens, 120_000);

    await writeFile(sessionFile, [...rows, { type: 'compaction', id: 'compact', parentId: 'error',
      tokensBefore: 120_125 }].map(row => JSON.stringify(row)).join('\n'));
    assert.equal((await service.getSessionTokenUsage('app-session')).used, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('the Claude summarizer reads the newest assistant turn, not the whole conversation', () => {
  const entries = [
    { type: 'assistant', message: { usage: { input_tokens: 5, cache_read_input_tokens: 1000, output_tokens: 50 } } },
    { type: 'user', message: { role: 'user', content: 'next' } },
    // The newest turn's prompt is the whole context, so its cache_read already
    // includes everything before it. Summing turns would double-count.
    { type: 'assistant', message: { usage: { input_tokens: 3, cache_read_input_tokens: 4000, cache_creation_input_tokens: 100, output_tokens: 80 } } },
  ];

  assert.deepEqual(summarizeClaudeTokenUsage(entries, '200000'), {
    used: 4183,
    total: 200_000,
    inputTokens: 4103,
    outputTokens: 80,
    cacheReadTokens: 4000,
    cacheCreationTokens: 100,
    cacheTokens: 4100,
    breakdown: { input: 4103, output: 80 },
  });
});

test('the Claude summarizer skips synthetic rows that carry an all-zero usage block', () => {
  // Interrupts, API errors and "No response requested." are written as
  // assistant rows with a fully zeroed usage block. Reading one as the newest
  // turn dropped the composer counter to 0 until the next turn pushed it back.
  const entries = [
    { type: 'assistant', message: { usage: { input_tokens: 3, cache_read_input_tokens: 4000, output_tokens: 80 } } },
    {
      type: 'assistant',
      message: {
        model: '<synthetic>',
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    },
  ];

  assert.equal(summarizeClaudeTokenUsage(entries, '200000').used, 4083);
});

test('the Claude summarizer skips a subagent sidechain turn', () => {
  // A sidechain turn reports the subagent's own context window. Reading it
  // made the counter drop to the subagent's number mid-run.
  const entries = [
    { type: 'assistant', message: { usage: { input_tokens: 3, cache_read_input_tokens: 4000, output_tokens: 80 } } },
    {
      type: 'assistant',
      isSidechain: true,
      message: { usage: { input_tokens: 10, cache_read_input_tokens: 900, output_tokens: 5 } },
    },
  ];

  assert.equal(summarizeClaudeTokenUsage(entries, '200000').used, 4083);
});

test('the Claude summarizer reports zero for a transcript with no assistant turn yet', () => {
  const usage = summarizeClaudeTokenUsage([{ type: 'user', message: { role: 'user', content: 'hi' } }], '200000');

  assert.equal(usage.used, 0);
  assert.equal(usage.total, 200_000);
});

test('without CONTEXT_WINDOW the window follows the model of the newest turn', () => {
  const turnBy = (model: string) => [{ type: 'assistant', message: { model, usage: { input_tokens: 10, output_tokens: 1 } } }];

  assert.equal(summarizeClaudeTokenUsage(turnBy('claude-opus-5-5'), undefined).total, 1_000_000);
  assert.equal(summarizeClaudeTokenUsage(turnBy('claude-haiku-5-5'), undefined).total, 1_000_000);
  assert.equal(summarizeClaudeTokenUsage(turnBy('claude-opus-5'), undefined).total, 1_000_000);
  assert.equal(summarizeClaudeTokenUsage(turnBy('claude-haiku-4-5'), undefined).total, 200_000);
  assert.equal(summarizeClaudeTokenUsage(turnBy('claude-opus-5-5'), '300000').total, 300_000);
});

/** Padding rows large enough to push earlier rows out of the 4MB tail window. */
function paddingLines(totalBytes: number): string {
  const line = JSON.stringify({ type: 'attachment', filler: 'x'.repeat(4096) });
  return Array.from({ length: Math.ceil(totalBytes / line.length) }, () => line).join('\n');
}

test('Claude token usage reads only the tail of a large transcript', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-claude-tail-'));
  const sessionFilePath = path.join(tempDirectory, 'provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      paddingLines(5 * 1024 * 1024),
      JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 7, output_tokens: 2 } } }),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ jsonl_path: sessionFilePath }),
      getClaudeContextWindow: () => '180000',
      // Reading the whole file here would defeat the tail read; fail loudly.
      readTextFile: () => { throw new Error('full read must not happen when the tail has usage'); },
    });

    const usage = await service.getSessionTokenUsage('app-session');
    assert.equal(usage.inputTokens, 7);
    assert.equal(usage.outputTokens, 2);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Claude token usage falls back to the whole file when the tail has no usage row', async () => {
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'provider-token-usage-claude-fallback-'));
  const sessionFilePath = path.join(tempDirectory, 'provider-session.jsonl');

  try {
    await writeFile(sessionFilePath, [
      JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 11, output_tokens: 3 } } }),
      paddingLines(5 * 1024 * 1024),
    ].join('\n'));

    const service = createProviderTokenUsageService({
      getSessionById: () => createSessionRow({ jsonl_path: sessionFilePath }),
      getClaudeContextWindow: () => '180000',
    });

    const usage = await service.getSessionTokenUsage('app-session');
    assert.equal(usage.inputTokens, 11);
    assert.equal(usage.outputTokens, 3);
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
});

test('Codex uses the current context and window from its latest token count', async () => {
  const current = { input_tokens: 1200, cached_input_tokens: 200, output_tokens: 50, total_tokens: 1250 };
  const row = { type: 'event_msg', payload: { type: 'token_count', info: {
    model_context_window: 150000, last_token_usage: current, total_token_usage: { total_tokens: 800000 },
  } } };
  const service = createProviderTokenUsageService({
    getSessionById: () => createSessionRow({ provider: 'codex', jsonl_path: 'rollout.jsonl' }),
    fileExists: () => true,
    readTextFileTail: async () => ({ content: JSON.stringify(row), isComplete: true }),
  });
  const result = await service.getSessionTokenUsage('app-session');
  assert.equal(result.used, 1250);
  assert.equal(result.total, 150000);
  assert.equal(result.cacheReadTokens, 200);
});
