import { readFile } from 'node:fs/promises';

import { sessionsDb } from '@/modules/database/index.js';
import { resolvePiTranscript } from '@/modules/providers/list/pi/pi-history-store.js';
import { piContextWindow, piSessionFile } from '@/modules/providers/list/pi/pi-bridge.js';
import { latestPiUsage, piUsageSnapshot } from '@/modules/providers/list/pi/pi-usage.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type { AnyRecord } from '@/shared/types.js';
import { createNormalizedMessage, readObjectRecord, sliceTailPage } from '@/shared/utils.js';

function normalizeMessage(raw: unknown, sessionId: string | null) {
  const row = readObjectRecord(raw);
  const message = readObjectRecord(row?.message);
  if (!row || !message || !['user', 'assistant', 'toolResult'].includes(String(message.role))) return [];
  const base = {
    sessionId,
    provider: 'pi' as const,
    timestamp: typeof message.timestamp === 'number' && Math.abs(message.timestamp) <= 8.64e15
      ? new Date(message.timestamp).toISOString() : row.timestamp,
  };
  const id = 'pi:' + (row.id ?? message.timestamp ?? 'live') + ':' + message.role;
  const parts: unknown[] = Array.isArray(message.content) ? message.content : [{ type: 'text', text: message.content }];
  if (message.role === 'toolResult') {
    return [createNormalizedMessage({
      ...base, id, role: 'assistant', kind: 'tool_result', toolId: message.toolCallId,
      toolName: message.toolName,
      toolResult: {
        content: parts.map(part => readObjectRecord(part)?.text).filter(text => typeof text === 'string').join('\n'),
        isError: message.isError,
        toolUseResult: message.details,
      },
    })];
  }
  const role = message.role === 'user' ? 'user' : 'assistant';
  return parts.flatMap((part, index) => {
    const content = readObjectRecord(part);
    if (!content) return [];
    const key = id + ':' + index;
    if (content.type === 'toolCall') {
      return [createNormalizedMessage({
        ...base, id: key, role, kind: 'tool_use', toolId: content.id, toolName: content.name, toolInput: content.arguments,
        // Pi can persist a tool call proposed in an interrupted model response without executing it.
        ...(message.stopReason === 'aborted' && { status: 'aborted' }),
      })];
    }
    if (content.type === 'thinking' && typeof content.thinking === 'string') {
      return [createNormalizedMessage({ ...base, id: key, role, kind: 'thinking', content: content.thinking })];
    }
    if (content.type !== 'text' || typeof content.text !== 'string' || !content.text) return [];
    return [createNormalizedMessage({ ...base, id: key, role, kind: 'text', content: content.text, text: content.text })];
  });
}

/** Provider registry uses Pi's native, per-session JSONL as the history source. */
export const piSessions: IProviderSessions = {
  normalizeMessage,
  async fetchHistory(sessionId, options) {
    const offset = options?.offset ?? 0;
    const limit = options?.limit === undefined ? null : options.limit;
    const messages = [];
    const session = sessionsDb.getSessionById(sessionId);
    let transcript: string;
    try {
      const source = session?.jsonl_path ?? piSessionFile(sessionId);
      transcript = await readFile(resolvePiTranscript(sessionId, source), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return { messages: [], total: 0, offset, limit, hasMore: false };
    }
    // Keep on-disk chronology, including messages before compaction and on other branches.
    const rows: AnyRecord[] = [];
    for (const line of transcript.split(/\r?\n/)) {
      let row;
      try { row = readObjectRecord(JSON.parse(line)); } catch { continue; }
      if (!row) continue;
      rows.push(row);
      if (row.type === 'message') messages.push(...normalizeMessage(row, sessionId));
      if (row.type === 'compaction' && typeof row.summary === 'string') {
        messages.push(createNormalizedMessage({
          id: 'pi:' + row.id, sessionId, provider: 'pi', role: 'assistant', kind: 'text',
          content: row.summary, isCompactSummary: true, timestamp: row.timestamp,
        }));
      }
    }
    const { page, hasMore } = sliceTailPage(messages, limit, offset);
    const tokenUsage = piUsageSnapshot(latestPiUsage(rows), await piContextWindow(session?.model));
    return { messages: page, total: messages.length, offset, limit, hasMore, tokenUsage };
  },
};
