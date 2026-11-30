import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';

import { runWindowsPowerShell, type OpenCodeProfile } from '@/modules/tmux/index.js';
import { findApplicationRoot, readObjectRecord } from '@/shared/index.js';

type SessionRow = {
  id: string;
  project_id: string;
  workspace_id: string | null;
  parent_id: string | null;
  fork_session_id: string | null;
  fork_boundary: string | null;
  directory: string;
  path: string | null;
  title: string | null;
  version: string;
  agent: string | null;
  model: string | null;
  time_created: number;
  time_updated: number;
  time_archived: number | null;
  time_busy: number | null;
  time_idle: number | null;
  idle_outcome: string | null;
  changed_at: number;
  cost: number;
  tokens_input: number;
  tokens_output: number;
  tokens_reasoning: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  project_worktree: string | null;
  project_name: string | null;
  project_vcs: string | null;
};

type IndexedSessionRow = SessionRow & { message_revision: string; part_revision: string };

type HistoryRow = {
  id: string;
  session_id: string;
  seq: number;
  type: string;
  time_created: number;
  time_updated: number;
  data: string;
} & (
  { kind: 'message'; changed_at: number; has_more: 0 | 1; ordinal: null; call_id: null }
  | { kind: 'part'; changed_at: null; has_more: null; ordinal: number; call_id: string | null }
);

type Profile = Pick<OpenCodeProfile, 'windowsInterop' | 'toLocalPath'> & { paths: { database: string } };
type MessageCursor = { seq: number; id: string };
type ReadResult<T> = { ok: true; value: T } | { ok: false; reason: 'missing' | 'unsupported' | 'unavailable' };
type Parameters = (string | number | null)[];
type NativeQuery<T> = { rows: T[] } | { code: string | number; message?: string };

const BUSY_TIMEOUT_MS = 200;
const READ_ATTEMPTS = 2;
const WINDOWS_OUTPUT_LIMIT = 64 * 1024 * 1024;

const sessionColumns = `
  s.id, s.project_id, s.workspace_id, s.parent_id, s.fork_session_id, s.fork_boundary,
  s.directory, s.path, s.title, s.version, s.agent, s.model, s.time_created, s.time_updated,
  s.time_archived, s.time_busy, s.time_idle, s.idle_outcome, s.cost,
  s.tokens_input, s.tokens_output, s.tokens_reasoning, s.tokens_cache_read, s.tokens_cache_write,
  p.worktree AS project_worktree, p.name AS project_name, p.vcs AS project_vcs,
  MAX(s.time_updated,
    COALESCE((SELECT MAX(m.time_updated) FROM session_message m WHERE m.session_id = s.id), 0),
    COALESCE((SELECT MAX(part.time_updated) FROM session_part part WHERE part.session_id = s.id), 0)
  ) AS changed_at
`;

const messageChangeTime = `MAX(m.time_updated, COALESCE((
  SELECT MAX(part.time_updated) FROM session_part part WHERE part.session_id = m.session_id AND part.message_id = m.id
), 0))`;

// OpenCode stores full image bodies in files[].data. Project file metadata on
// the writer's OS, before this row can reach the Windows bridge's output cap.
const messageData = `CASE
  WHEN NOT json_valid(m.data) THEN m.data
  WHEN json_type(m.data, '$.files') = 'array' THEN json_set(m.data, '$.files', json((
    SELECT json_group_array(json(metadata)) FROM (
      SELECT CASE WHEN file.type = 'object' THEN json_remove(file.value, '$.data')
        ELSE m.data -> file.fullkey END AS metadata
      FROM json_each(m.data, '$.files') file ORDER BY file.key
    )
  )))
  ELSE m.data END`;

const partData = `CASE
  WHEN part.type <> 'file' OR NOT json_valid(part.data) THEN part.data
  WHEN lower(substr(json_extract(part.data, '$.url'), 1, 5)) = 'data:' THEN json_remove(part.data, '$.data', '$.url')
  ELSE json_remove(part.data, '$.data') END`;

function pageSize(limit: number | undefined): number {
  return limit === undefined || !Number.isFinite(limit) ? 50 : Math.max(1, Math.min(250, Math.floor(limit)));
}

function parseData(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    return readObjectRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

function mapSession(row: SessionRow, toLocalPath: Profile['toLocalPath']) {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    parentId: row.parent_id,
    forkSessionId: row.fork_session_id,
    forkBoundary: row.fork_boundary,
    directory: row.directory,
    localDirectory: toLocalPath(row.directory),
    path: row.path,
    title: row.title,
    version: row.version,
    agent: row.agent,
    model: parseData(row.model),
    timeCreated: row.time_created,
    timeUpdated: row.time_updated,
    timeArchived: row.time_archived,
    timeBusy: row.time_busy,
    timeIdle: row.time_idle,
    idleOutcome: row.idle_outcome,
    changedAt: row.changed_at,
    cost: row.cost,
    tokens: {
      input: row.tokens_input,
      output: row.tokens_output,
      reasoning: row.tokens_reasoning,
      cacheRead: row.tokens_cache_read,
      cacheWrite: row.tokens_cache_write,
    },
    project: {
      id: row.project_id,
      name: row.project_name,
      vcs: row.project_vcs,
      worktree: row.project_worktree,
      localWorktree: row.project_worktree === null ? null : toLocalPath(row.project_worktree),
    },
  };
}

function collectMessages(rows: HistoryRow[]) {
  const messages = new Map<string, {
    id: string;
    sessionId: string;
    seq: number;
    type: string;
    timeCreated: number;
    timeUpdated: number;
    changedAt: number;
    data: Record<string, unknown> | null;
    parts: {
      messageId: string;
      sessionId: string;
      ordinal: number;
      type: string;
      callId: string | null;
      timeCreated: number;
      timeUpdated: number;
      data: Record<string, unknown> | null;
    }[];
  }>();
  for (const row of rows) {
    if (row.kind === 'message') {
      messages.set(row.id, {
        id: row.id,
        sessionId: row.session_id,
        seq: row.seq,
        type: row.type,
        timeCreated: row.time_created,
        timeUpdated: row.time_updated,
        changedAt: row.changed_at,
        data: parseData(row.data),
        parts: [],
      });
    } else {
      messages.get(row.id)?.parts.push({
        messageId: row.id,
        sessionId: row.session_id,
        ordinal: row.ordinal,
        type: row.type,
        callId: row.call_id,
        timeCreated: row.time_created,
        timeUpdated: row.time_updated,
        data: parseData(row.data),
      });
    }
  }
  return [...messages.values()];
}

async function readLocal<T>(database: string, sql: string, params: Parameters): Promise<NativeQuery<T>> {
  try {
    if (!(await stat(database)).isFile()) return { code: 'ENOENT' };
    const db = new Database(database, { readonly: true, fileMustExist: true, timeout: BUSY_TIMEOUT_MS });
    try {
      return { rows: db.prepare<Parameters, T>(sql).all(...params) };
    } finally {
      db.close();
    }
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    return { code: failure.code ?? 'UNKNOWN', message: failure.message };
  }
}

async function readWindows<T>(database: string, sql: string, params: Parameters): Promise<NativeQuery<T>> {
  try {
    const appRoot = findApplicationRoot(fileURLToPath(new URL('.', import.meta.url)));
    const script = await readFile(path.join(appRoot, 'bin', 'agentharbor-opencode-sqlite.ps1'), 'utf8');
    const output = await runWindowsPowerShell(script, 15_000, {
      input: JSON.stringify({ database, sql, params, timeout: BUSY_TIMEOUT_MS }),
      maxBuffer: WINDOWS_OUTPUT_LIMIT,
    });
    return JSON.parse(output) as NativeQuery<T>;
  } catch {
    return { code: 'UNKNOWN' };
  }
}

function isBusy(code: string | number): boolean {
  return code === 5 || code === 6 || /^(SQLITE_BUSY|SQLITE_LOCKED)(?:$|_)/.test(String(code));
}

function failureReason(code: string | number, message?: string): 'missing' | 'unsupported' | 'unavailable' {
  if (code === 'ENOENT' || code === 1001) return 'missing';
  if (code === 26 || code === 'SQLITE_NOTADB'
    || ((code === 1 || code === 'SQLITE_ERROR') && /no such (?:column|table)/i.test(message ?? ''))) {
    return 'unsupported';
  }
  return 'unavailable';
}

/** The OpenCode providers read persisted v2 history from the same profile the TUI runs. */
export function createOpenCodeSessionStore(profile: Profile) {
  async function query<T>(sql: string, params: Parameters): Promise<ReadResult<T[]>> {
    const database = profile.paths.database;
    if (database === ':memory:') return { ok: false, reason: 'unsupported' };
    const read = profile.windowsInterop ? readWindows<T> : readLocal<T>;
    for (let attempt = 1; attempt <= READ_ATTEMPTS; attempt++) {
      const result = await read(database, sql, params);
      if ('rows' in result) return { ok: true, value: result.rows };
      if (!isBusy(result.code) || attempt === READ_ATTEMPTS) {
        return { ok: false, reason: failureReason(result.code, result.message) };
      }
      await delay(30);
    }
    return { ok: false, reason: 'unavailable' };
  }

  return {
    async readSelection(id: string) {
      // Read the saved choice and its user boundary in one native SQLite snapshot.
      const result = await query<{ model: string | null; agent: string | null; last_user: string | null }>(`
        SELECT s.model, s.agent, (
          SELECT id FROM session_message WHERE session_id = s.id AND type = 'user' ORDER BY seq DESC, id DESC LIMIT 1
        ) AS last_user FROM session_v2 s WHERE s.id = ?
      `, [id]);
      if (!result.ok || !result.value.length) return null;
      const row = result.value[0];
      return { model: parseData(row.model), agent: row.agent, lastUser: row.last_user };
    },
    async lastReplyModel(id: string) {
      const result = await query<{ model: string | null }>(`
        SELECT json_extract(data, '$.model') AS model FROM session_message
        WHERE session_id = ? AND type = 'assistant' ORDER BY seq DESC, id DESC LIMIT 1
      `, [id]);
      return result.ok ? parseData(result.value[0]?.model ?? null) : null;
    },
    async readSession(id: string, ancestorId?: string) {
      // A repeated link ends the UNION without finding a root. Only a complete, acyclic lineage is trusted.
      const ancestry = ancestorId === undefined ? '' : `WITH RECURSIVE lineage(id, parent_id) AS (
        SELECT id, parent_id FROM session_v2 WHERE id = ?
        UNION
        SELECT node.id, node.parent_id FROM session_v2 node JOIN lineage ON node.id = lineage.parent_id
      )`;
      const result = await query<SessionRow>(`
        ${ancestry}
        SELECT ${sessionColumns} FROM session_v2 s LEFT JOIN project p ON p.id = s.project_id
        WHERE s.id = ?
        ${ancestorId === undefined ? '' : `AND s.id <> ?
          AND EXISTS (SELECT 1 FROM lineage WHERE id = ?)
          AND EXISTS (SELECT 1 FROM lineage WHERE parent_id IS NULL)`}
      `, ancestorId === undefined ? [id] : [id, id, ancestorId, ancestorId]);
      if (!result.ok) return result;
      const [row] = result.value;
      return { ok: true, value: row ? mapSession(row, profile.toLocalPath) : null } as const;
    },

    async readRuntime(id: string) {
      const result = await query<{ directory: string; time_busy: number | null; time_idle: number | null;
        idle_outcome: string | null; time_archived: number | null; last_user: string | null }>(`
        SELECT s.directory,s.time_busy,s.time_idle,s.idle_outcome,s.time_archived,
          (SELECT id FROM session_message WHERE session_id = s.id AND type='user' ORDER BY seq DESC, id DESC LIMIT 1) AS last_user
        FROM session_v2 s WHERE s.id=?
      `, [id]);
      if (!result.ok) return result;
      return { ok: true, value: result.value.at(0) ?? null } as const;
    },

    // Native timestamps can predate commit. Reconcile a periodic full scan or
    // observed TUI changes independently of the inclusive timestamp filter.
    async listSessions(options: { afterId?: string; changedSince?: number; limit?: number } = {}) {
      const limit = pageSize(options.limit);
      const after = options.afterId ?? '';
      const since = options.changedSince;
      // ID pagination stays stable while content is updated. Each UNION arm ties a
      // persisted timestamp to the owning session, including edits to older parts.
      const recent = since === undefined ? '' : `
        WITH recent(id) AS (
          SELECT id FROM session_v2 WHERE id > ? AND time_updated >= ?
          UNION SELECT session_id FROM session_message WHERE session_id > ? AND time_updated >= ?
          UNION SELECT session_id FROM session_part WHERE session_id > ? AND time_updated >= ?
        )`;
      // These small source versions also move when a late write does not change MAX(time_updated).
      const result = await query<IndexedSessionRow>(`
        ${recent}
        SELECT ${sessionColumns},
          (SELECT json_array(COUNT(*), COALESCE(SUM(time_updated), 0)) FROM session_message WHERE session_id = s.id) AS message_revision,
          (SELECT json_array(COUNT(*), COALESCE(SUM(time_updated), 0)) FROM session_part WHERE session_id = s.id) AS part_revision
        FROM session_v2 s LEFT JOIN project p ON p.id = s.project_id
        ${since === undefined ? 'WHERE s.id > ?' : 'INNER JOIN recent ON recent.id = s.id'}
        ORDER BY s.id LIMIT ?
      `, since === undefined ? [after, limit + 1] : [after, since, after, since, after, since, limit + 1]);
      if (!result.ok) return result;
      const sessions = result.value.slice(0, limit).map(row => ({
        ...mapSession(row, profile.toLocalPath), messageRevision: row.message_revision, partRevision: row.part_revision,
      }));
      const nextAfterId = result.value.length > limit ? sessions[limit - 1].id : null;
      return { ok: true, value: { sessions, nextAfterId } } as const;
    },

    async readMessages(sessionId: string, options: { after?: MessageCursor; fromUserId?: string; changedSince?: number; limit?: number } = {}) {
      const limit = pageSize(options.limit);
      const { after, changedSince } = options;
      const params: Parameters = [sessionId];
      if (options.fromUserId) params.push(sessionId, options.fromUserId);
      if (after) params.push(after.seq, after.id);
      if (changedSince !== undefined) params.push(changedSince);
      params.push(limit + 1, limit, limit);
      // Look ahead using only IDs and timestamps. Hydrate visible messages and
      // their parts once each, all within the same SQLite snapshot.
      const result = await query<HistoryRow>(`
        WITH candidates AS (
          SELECT m.id, m.session_id, m.seq, ${messageChangeTime} AS changed_at
          FROM session_message m
          WHERE m.session_id = ?
            ${options.fromUserId ? "AND m.seq >= (SELECT seq FROM session_message WHERE session_id=? AND id=? AND type='user')" : ''}
            ${after ? 'AND (m.seq, m.id) > (?, ?)' : ''}
            ${changedSince === undefined ? '' : `AND ${messageChangeTime} >= ?`}
          ORDER BY m.seq, m.id LIMIT ?
        ), page AS (
          SELECT * FROM candidates ORDER BY seq, id LIMIT ?
        )
        SELECT 'message' AS kind, page.id, page.session_id, page.seq, m.type,
          m.time_created, m.time_updated, page.changed_at, ${messageData} AS data,
          (SELECT COUNT(*) FROM candidates) > ? AS has_more, NULL AS ordinal, NULL AS call_id
        FROM page JOIN session_message m ON m.id = page.id
        UNION ALL
        SELECT 'part', page.id, page.session_id, page.seq, part.type,
          part.time_created, part.time_updated, NULL, ${partData}, NULL, part.ordinal, part.call_id
        FROM page JOIN session_part part ON part.session_id = page.session_id AND part.message_id = page.id
        ORDER BY seq, id, kind, ordinal
      `, params);
      if (!result.ok) return result;
      const messages = collectMessages(result.value);
      const last = messages.at(-1);
      const nextAfter = last && result.value[0]?.has_more ? { seq: last.seq, id: last.id } : null;
      return { ok: true, value: { messages, nextAfter } } as const;
    },
  };
}
