import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import Database from 'better-sqlite3';

import { getAntigravityCliConfig, toLocalPath, type AntigravityCliConfig } from '@/modules/tmux/index.js';
import type { AnyRecord } from '@/shared/types.js';
import { getAntigravityHome, readObjectRecord } from '@/shared/utils.js';

export type AntigravityConversationSummary = {
  conversationId: string;
  title: string;
  preview: string;
  stepCount: number;
  lastModifiedTime: string;
  lastUserInputTime: string;
  projectPath: string | null;
  status: string;
  parentConversationId: string;
  nestingDepth: number;
  notFullyIdle: boolean;
  killed: boolean;
};

export type AntigravityToolCall = {
  name: string;
  args: Record<string, unknown>;
};

export type AntigravityTranscriptStep = {
  stepIndex: number;
  source: string;
  type: string;
  status: string;
  createdAt: string;
  content?: string;
  thinking?: string;
  error?: string;
  model?: string;
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  toolCalls?: AntigravityToolCall[];
};

const SAFE_CONVERSATION_ID = /^[a-zA-Z0-9._-]{1,120}$/;
const SQLITE_BUSY_RETRIES = 4;
const SQLITE_BUSY_DELAY_MS = 100;

/**
 * Validates that a conversation id is safe to embed in filesystem paths under `brain/`.
 * Used by the Antigravity session store, sessions provider, and synchronizer.
 */
export function isSafeAntigravityId(id: string): boolean {
  return SAFE_CONVERSATION_ID.test(id);
}

/**
 * Converts a `file://` workspace URI from `conversation_summaries.db` into a local path
 * usable by this server (applying Windows -> WSL translation when running `agy.exe` from WSL).
 * Used by the Antigravity session store and synchronizer.
 */
export function parseAntigravityWorkspaceUri(
  rawUri: string,
  pathConfig = getAntigravityCliConfig().pathConfig,
): string | null {
  const trimmed = rawUri.trim();
  if (!trimmed) return null;
  let fsPath = trimmed;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      let decoded = decodeURIComponent(parsed.pathname);
      // Windows file URLs arrive as `/D:/Develop/Repo`.
      if (/^\/[a-zA-Z]:/.test(decoded)) {
        decoded = decoded.slice(1);
      }
      fsPath = decoded;
    } catch {
      fsPath = trimmed.replace(/^file:\/\//i, '');
    }
  }
  const translated = toLocalPath(fsPath, pathConfig);
  return translated.replace(/[\\/]+$/, '') || translated;
}

function parseWorkspaceUrisField(
  raw: unknown,
  pathConfig: AntigravityCliConfig['pathConfig'],
): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (typeof entry === 'string') {
          const resolved = parseAntigravityWorkspaceUri(entry, pathConfig);
          if (resolved) return resolved;
        }
      }
    }
  } catch {
    return parseAntigravityWorkspaceUri(raw, pathConfig);
  }
  return null;
}

function normalizeOptionalIsoTimestamp(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    return '';
  }
  const normalized = value.trim().replace(' ', 'T');
  const parsed = Date.parse(normalized);
  // Go zero-time ("0001-01-01 00:00:00+00:00") parses as a negative epoch; treat it as unset.
  return Number.isFinite(parsed) && parsed > 0 ? new Date(parsed).toISOString() : '';
}

function normalizeIsoTimestamp(value: unknown): string {
  return normalizeOptionalIsoTimestamp(value) || new Date(0).toISOString();
}

async function openAndQuerySnapshot<T>(
  dbPath: string,
  query: (db: Database.Database) => T,
): Promise<T> {
  // WSL2 9p (/mnt/<drive>) does not support SQLite WAL shared-memory mmap across Windows/Linux.
  // Snapshot the small summaries DB + WAL to local tmpfs/ext4 so SQLite replays WAL cleanly.
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), `ah-agy-db-${randomUUID().slice(0, 6)}-`));
  const copyPath = path.join(tempDir, 'conversation_summaries.db');
  let db: Database.Database | null = null;
  try {
    await fsp.copyFile(dbPath, copyPath);
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(`${dbPath}${suffix}`)) {
        await fsp.copyFile(`${dbPath}${suffix}`, `${copyPath}${suffix}`).catch(() => {});
      }
    }
    db = new Database(copyPath, { readonly: true, fileMustExist: true });
    return query(db);
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
    await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function queryReadOnlySummaries<T>(
  dbPath: string,
  query: (db: Database.Database) => T,
): Promise<T | null> {
  if (!fs.existsSync(dbPath)) return null;
  const isWslMount = process.platform === 'linux' && /^\/mnt\/[a-z]\//i.test(dbPath);
  if (isWslMount) {
    return openAndQuerySnapshot(dbPath, query);
  }
  for (let attempt = 0; attempt <= SQLITE_BUSY_RETRIES; attempt += 1) {
    let db: Database.Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      db.pragma('busy_timeout = 1000');
      return query(db);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if ((code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') && attempt < SQLITE_BUSY_RETRIES) {
        await delay(SQLITE_BUSY_DELAY_MS * (attempt + 1));
        continue;
      }
      if (code === 'SQLITE_IOERR' || code === 'SQLITE_IOERR_SHMOPEN' || code === 'SQLITE_IOERR_SHMSIZE') {
        return openAndQuerySnapshot(dbPath, query);
      }
      if (code === 'SQLITE_CANTOPEN' || code === 'ENOENT') return null;
      throw error;
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors on read-only handles.
      }
    }
  }
  return null;
}

function mapSummaryRow(
  row: AnyRecord,
  pathConfig: AntigravityCliConfig['pathConfig'],
): AntigravityConversationSummary {
  return {
    conversationId: String(row.conversation_id ?? ''),
    title: typeof row.title === 'string' ? row.title : '',
    preview: typeof row.preview === 'string' ? row.preview : '',
    stepCount: Number(row.step_count ?? 0) || 0,
    lastModifiedTime: normalizeIsoTimestamp(row.last_modified_time),
    lastUserInputTime: normalizeOptionalIsoTimestamp(row.last_user_input_time),
    projectPath: parseWorkspaceUrisField(row.workspace_uris, pathConfig),
    status: typeof row.status === 'string' ? row.status : '',
    parentConversationId: typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id : '',
    nestingDepth: Number(row.nesting_depth ?? 0) || 0,
    notFullyIdle: Boolean(row.not_fully_idle),
    killed: Boolean(row.killed),
  };
}

/**
 * Lists conversation summaries from `<home>/conversation_summaries.db` in read-only mode.
 * Used by the Antigravity session synchronizer and subagent lookup.
 */
export async function listAntigravityConversationSummaries(
  home = getAntigravityHome(),
  pathConfig = getAntigravityCliConfig().pathConfig,
): Promise<AntigravityConversationSummary[]> {
  const dbPath = path.join(home, 'conversation_summaries.db');
  const rows = await queryReadOnlySummaries(dbPath, (db) => {
    return db.prepare(`
      SELECT
        conversation_id,
        title,
        preview,
        step_count,
        last_modified_time,
        workspace_uris,
        status,
        parent_conversation_id,
        nesting_depth,
        not_fully_idle,
        killed,
        last_user_input_time
      FROM conversation_summaries
      ORDER BY last_modified_time DESC
    `).all() as AnyRecord[];
  });
  if (!rows) return [];
  return rows
    .map((row) => mapSummaryRow(row, pathConfig))
    .filter((summary) => isSafeAntigravityId(summary.conversationId));
}

/**
 * Reads a single conversation summary by its native UUID from `conversation_summaries.db`.
 * Used by the Antigravity synchronizer when handling single-file transcript updates.
 */
export async function getAntigravityConversationSummary(
  conversationId: string,
  home = getAntigravityHome(),
  pathConfig = getAntigravityCliConfig().pathConfig,
): Promise<AntigravityConversationSummary | null> {
  if (!isSafeAntigravityId(conversationId)) return null;
  const dbPath = path.join(home, 'conversation_summaries.db');
  const row = await queryReadOnlySummaries(dbPath, (db) => {
    return db.prepare(`
      SELECT
        conversation_id,
        title,
        preview,
        step_count,
        last_modified_time,
        workspace_uris,
        status,
        parent_conversation_id,
        nesting_depth,
        not_fully_idle,
        killed,
        last_user_input_time
      FROM conversation_summaries
      WHERE conversation_id = ?
    `).get(conversationId) as AnyRecord | undefined;
  });
  return row ? mapSummaryRow(row, pathConfig) : null;
}

/**
 * Resolves the best available transcript JSONL path for a conversation (`transcript_full.jsonl`
 * preferred, falling back to `transcript.jsonl`).
 * Used by the Antigravity sessions provider, synchronizer, and token-usage service.
 */
export function resolveAntigravityTranscriptPath(
  conversationId: string,
  home = getAntigravityHome(),
): string | null {
  if (!isSafeAntigravityId(conversationId)) return null;
  const logsDir = path.join(home, 'brain', conversationId, '.system_generated', 'logs');
  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  if (fs.existsSync(fullPath)) return fullPath;
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  if (fs.existsSync(compactPath)) return compactPath;
  return null;
}

/**
 * Strips Antigravity's internal `<USER_REQUEST>`, `<ADDITIONAL_METADATA>`, and
 * `<USER_SETTINGS_CHANGE>` envelopes so user turns display the clean prompt text.
 * Used by the Antigravity sessions provider when normalizing `USER_INPUT` steps.
 */
export function extractAntigravityUserText(rawContent: string): string {
  const userRequestMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(rawContent);
  if (userRequestMatch) {
    return userRequestMatch[1].trim();
  }
  return rawContent
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .trim();
}

function parseToolCallArgs(rawArgs: unknown): Record<string, unknown> {
  const record = readObjectRecord(rawArgs);
  if (!record) return {};
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (
        (trimmed.startsWith('"') && trimmed.endsWith('"'))
        || (trimmed.startsWith('{') && trimmed.endsWith('}'))
        || (trimmed.startsWith('[') && trimmed.endsWith(']'))
        || trimmed === 'true'
        || trimmed === 'false'
        || /^-?\d+(?:\.\d+)?$/.test(trimmed)
      ) {
        try {
          result[key] = JSON.parse(trimmed);
          continue;
        } catch {
          // Keep original string if not valid JSON.
        }
      }
    }
    result[key] = value;
  }
  return result;
}

/**
 * Parses a single raw transcript JSON object into a typed `AntigravityTranscriptStep`.
 * Used by both `readAntigravityTranscriptSteps` and live transcript tailing.
 */
export function parseAntigravityTranscriptEntry(raw: unknown): AntigravityTranscriptStep | null {
  const obj = readObjectRecord(raw);
  if (!obj) return null;
  const stepIndex = typeof obj.step_index === 'number' ? obj.step_index : Number(obj.step_index);
  if (!Number.isFinite(stepIndex)) return null;
  const toolCalls: AntigravityToolCall[] | undefined = Array.isArray(obj.tool_calls)
    ? obj.tool_calls
      .map((tc) => readObjectRecord(tc))
      .filter((tc): tc is AnyRecord => Boolean(tc && typeof tc.name === 'string'))
      .map((tc) => ({
        name: String(tc.name),
        args: parseToolCallArgs(tc.args),
      }))
    : undefined;

  return {
    stepIndex,
    source: typeof obj.source === 'string' ? obj.source : '',
    type: typeof obj.type === 'string' ? obj.type : '',
    status: typeof obj.status === 'string' ? obj.status : '',
    createdAt: typeof obj.created_at === 'string' ? obj.created_at : new Date().toISOString(),
    ...(typeof obj.content === 'string' ? { content: obj.content } : {}),
    ...(typeof obj.thinking === 'string' ? { thinking: obj.thinking } : {}),
    ...(typeof obj.error === 'string' ? { error: obj.error } : {}),
    ...(typeof obj.model === 'string' ? { model: obj.model } : {}),
    ...(typeof obj.input_tokens === 'number' ? { inputTokens: obj.input_tokens } : {}),
    ...(typeof obj.cache_read_tokens === 'number' ? { cacheReadTokens: obj.cache_read_tokens } : {}),
    ...(typeof obj.output_tokens === 'number' ? { outputTokens: obj.output_tokens } : {}),
    ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
  };
}

/**
 * Reads and deduplicates all steps from an Antigravity transcript JSONL file.
 * Later entries with the same `step_index` replace earlier ones (e.g., `RUNNING` -> `DONE`).
 * Used by the Antigravity sessions provider and token-usage helper.
 */
export async function readAntigravityTranscriptSteps(filePath: string): Promise<AntigravityTranscriptStep[]> {
  let raw: string;
  try {
    raw = await fsp.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const byIndex = new Map<number, AntigravityTranscriptStep>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const step = parseAntigravityTranscriptEntry(JSON.parse(trimmed));
      if (step) byIndex.set(step.stepIndex, step);
    } catch {
      // Ignore partial trailing line while agy is actively writing.
    }
  }
  return [...byIndex.values()].sort((a, b) => a.stepIndex - b.stepIndex);
}

/**
 * Estimates the context window size for an Antigravity model id.
 * Used by the Antigravity token-usage service and sessions provider.
 */
export function getAntigravityContextWindow(modelId?: string): number {
  const lower = (modelId ?? '').toLowerCase();
  if (lower.includes('gemini-4-neon') || lower.includes('orchestrator')) return 524_288;
  if (lower.includes('gemini')) return 1_048_576;
  if (lower.includes('claude')) return 200_000;
  return 1_048_576;
}

/**
 * Extracts the latest context token usage and model name from a transcript file.
 * Used by the Antigravity sessions provider, models provider, and token-usage service.
 */
export async function readAntigravityTranscriptUsage(
  filePath: string,
): Promise<{ used: number; total: number; model?: string } | null> {
  const steps = await readAntigravityTranscriptSteps(filePath);
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i];
    if (step.type === 'PLANNER_RESPONSE' && typeof step.inputTokens === 'number') {
      const used = step.inputTokens + (step.cacheReadTokens ?? 0);
      return {
        used,
        total: getAntigravityContextWindow(step.model),
        ...(step.model ? { model: step.model } : {}),
      };
    }
  }
  return null;
}

/**
 * Extracts a conversation id from a transcript path under `brain/<id>/.system_generated/logs/`.
 * Used by the Antigravity session synchronizer and watcher.
 */
export function extractAntigravityConversationIdFromPath(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, '/');
  const match = /\/brain\/([a-zA-Z0-9._-]+)\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/i.exec(normalized);
  if (!match) return null;
  return isSafeAntigravityId(match[1]) ? match[1] : null;
}
