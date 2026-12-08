import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, before, describe, it } from 'node:test';

import Database from 'better-sqlite3';

import { initializeDatabase } from '@/modules/database/index.js';

import {
  extractAntigravityConversationIdFromPath,
  extractAntigravityUserText,
  listAntigravityConversationSummaries,
  parseAntigravityWorkspaceUri,
  readAntigravityTranscriptSteps,
  readAntigravityTranscriptUsage,
} from '@/modules/providers/list/antigravity/antigravity-session-store.js';
import { AntigravitySessionsProvider } from '@/modules/providers/list/antigravity/antigravity-sessions.provider.js';

const ORIGINAL_HOME = process.env.AH_ANTIGRAVITY_HOME;

function createSummaryDb(home: string) {
  const dbPath = path.join(home, 'conversation_summaries.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT "",
      preview text NOT NULL DEFAULT "",
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL,
      workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT "",
      parent_conversation_id text NOT NULL DEFAULT "",
      nesting_depth integer NOT NULL DEFAULT 0,
      not_fully_idle numeric NOT NULL DEFAULT false,
      killed numeric NOT NULL DEFAULT false,
      last_user_input_time datetime NOT NULL
    );
  `);
  db.prepare(`
    INSERT INTO conversation_summaries VALUES
      ('conv-main-1', 'Add Antigravity CLI', 'preview', 5, '2026-12-06 11:23:54+00:00', '["file:///D:/Develop/AgentHarbor"]', 'CASCADE_RUN_STATUS_IDLE', '', 0, 0, 0, '2026-12-06 11:23:18+00:00'),
      ('conv-sub-1', 'Research backend', 'sub', 2, '2026-12-06 11:24:00+00:00', '["file:///D:/Develop/AgentHarbor"]', 'CASCADE_RUN_STATUS_RUNNING', 'conv-main-1', 1, 1, 0, '0001-01-01 00:00:00+00:00')
  `).run();
  db.close();
}

function writeTranscript(home: string, conversationId: string, lines: object[]) {
  const dir = path.join(home, 'brain', conversationId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'transcript_full.jsonl');
  fs.writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return filePath;
}

describe('Antigravity session store and history normalization', () => {
  const tempDirs: string[] = [];

  let dbDir = '';

  before(async () => {
    dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-agy-db-'));
    process.env.DATABASE_PATH = path.join(dbDir, 'auth.db');
    await initializeDatabase();
  });

  afterEach(() => {
    if (ORIGINAL_HOME === undefined) delete process.env.AH_ANTIGRAVITY_HOME;
    else process.env.AH_ANTIGRAVITY_HOME = ORIGINAL_HOME;
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses file:// workspace URIs including Windows drives and Cyrillic', () => {
    const winPath = parseAntigravityWorkspaceUri('file:///D:/Develop/AgentHarbor', {
      windowsClaude: false,
      wslDistro: null,
    } as never);
    assert.equal(winPath, 'D:/Develop/AgentHarbor');

    const wslPath = parseAntigravityWorkspaceUri('file:///D:/Develop/%D0%9F%D1%80%D0%BE%D0%B5%D0%BA%D1%82', {
      windowsClaude: true,
      wslDistro: 'Ubuntu',
    } as never);
    assert.equal(wslPath, '/mnt/d/Develop/Проект');
  });

  it('strips internal user prompt envelopes', () => {
    const raw = '<USER_REQUEST>\nПривет, Antigravity!\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nTime\n</ADDITIONAL_METADATA>';
    assert.equal(extractAntigravityUserText(raw), 'Привет, Antigravity!');
  });

  it('reads conversation_summaries.db and distinguishes parent and child subagents', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-agy-store-'));
    tempDirs.push(home);
    createSummaryDb(home);

    const summaries = await listAntigravityConversationSummaries(home, {
      windowsClaude: false,
      wslDistro: null,
    } as never);
    assert.equal(summaries.length, 2);
    const main = summaries.find((s) => s.conversationId === 'conv-main-1');
    const sub = summaries.find((s) => s.conversationId === 'conv-sub-1');
    assert.ok(main);
    assert.equal(main.parentConversationId, '');
    assert.equal(main.projectPath, 'D:/Develop/AgentHarbor');
    assert.ok(sub);
    assert.equal(sub.parentConversationId, 'conv-main-1');
    assert.equal(sub.notFullyIdle, true);
  });

  it('deduplicates updated step_index rows, pairs tool calls with outputs, and paginates', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ah-agy-hist-'));
    tempDirs.push(home);
    process.env.AH_ANTIGRAVITY_HOME = home;
    createSummaryDb(home);

    const filePath = writeTranscript(home, 'conv-main-1', [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-06T11:23:18Z',
        content: '<USER_REQUEST>\nCheck package.json\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-06T11:23:19Z',
        model: 'gemini-4-neon-medium',
        input_tokens: 12000,
        cache_read_tokens: 3000,
        output_tokens: 200,
        thinking: 'Let me read package.json first.',
        tool_calls: [{ name: 'read_file', args: { Path: '"package.json"' } }],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-06T11:23:20Z',
        content: 'partial',
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-06T11:23:21Z',
        content: '{"name":"agentharbor"}',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-06T11:23:22Z',
        model: 'gemini-4-neon-medium',
        input_tokens: 14000,
        cache_read_tokens: 4000,
        output_tokens: 80,
        content: 'The package is agentharbor.',
      },
    ]);

    assert.equal(extractAntigravityConversationIdFromPath(filePath), 'conv-main-1');
    const steps = await readAntigravityTranscriptSteps(filePath);
    assert.equal(steps.length, 4);
    assert.equal(steps[2].status, 'DONE');
    assert.equal(steps[2].content, '{"name":"agentharbor"}');

    const usage = await readAntigravityTranscriptUsage(filePath);
    assert.deepEqual(usage, { used: 18000, total: 524288, model: 'gemini-4-neon-medium' });

    const provider = new AntigravitySessionsProvider();
    const full = await provider.fetchHistory('conv-main-1', { providerSessionId: 'conv-main-1', limit: null });
    assert.equal(full.total, 5);
    assert.deepEqual(full.messages.map((m) => m.kind), ['text', 'thinking', 'tool_use', 'tool_result', 'text']);
    assert.equal(full.messages[0].content, 'Check package.json');
    assert.equal(full.messages[2].toolName, 'Read');
    assert.equal(full.messages[3].toolId, full.messages[2].toolId);
    assert.equal(full.messages[3].content, '{"name":"agentharbor"}');
    assert.equal(full.messages[4].content, 'The package is agentharbor.');

    const empty = await provider.fetchHistory('conv-main-1', { providerSessionId: 'conv-main-1', limit: 0 });
    assert.equal(empty.messages.length, 0);
    assert.equal(empty.total, 5);
    assert.equal(empty.hasMore, true);

    const page = await provider.fetchHistory('conv-main-1', { providerSessionId: 'conv-main-1', limit: 2, offset: 0 });
    assert.equal(page.messages.length, 2);
    assert.equal(page.hasMore, true);

    const subagents = await provider.listSubagents('conv-main-1');
    assert.equal(subagents.length, 1);
    assert.equal(subagents[0].agentId, 'conv-sub-1');
    assert.equal(subagents[0].running, true);
    assert.equal(subagents[0].startedAt, '2026-12-06T11:24:00.000Z');
  });
});
