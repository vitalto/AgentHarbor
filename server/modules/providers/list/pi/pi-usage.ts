import type { AnyRecord } from '@/shared/types.js';
import { readObjectRecord } from '@/shared/utils.js';

function tokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/** Reads the model's measured context from a native Pi assistant row for history and live updates. */
export function readPiUsage(entry: unknown) {
  const row = readObjectRecord(entry);
  const message = readObjectRecord(row?.message);
  if (row?.type !== 'message' || message?.role !== 'assistant' ||
      message.stopReason === 'error' || message.stopReason === 'aborted') return null;

  const usage = readObjectRecord(message.usage);
  if (!usage) return null;
  const cacheReadTokens = tokenCount(usage.cacheRead);
  const cacheCreationTokens = tokenCount(usage.cacheWrite);
  const cacheTokens = cacheReadTokens + cacheCreationTokens;
  const inputTokens = tokenCount(usage.input) + cacheTokens;
  const outputTokens = tokenCount(usage.output);
  const used = tokenCount(usage.totalTokens) || inputTokens + outputTokens;
  if (!used) return null;

  return { used, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, cacheTokens,
    breakdown: { input: inputTokens, output: outputTokens } };
}

/**
 * Follows Pi's latest persisted branch for the history reader and usage route.
 * Null invalidates a prior measurement. Undefined allows the usage route to read more of a truncated tail.
 */
export function latestPiUsage(entries: AnyRecord[]) {
  const indices = new Map<string, number>();
  entries.forEach((entry, index) => {
    if (typeof entry?.id === 'string') indices.set(entry.id, index);
  });

  let index = entries.length - 1;
  while (index >= 0) {
    const entry = entries[index];
    if (entry?.type === 'compaction' || entry?.type === 'context_edit') return null;
    const usage = readPiUsage(entry);
    if (usage) return usage;

    const parentId = entry?.parentId;
    if (parentId === null) break;
    const parent = typeof parentId === 'string' ? indices.get(parentId) : index - 1;
    if (parent === undefined || parent >= index) break;
    index = parent;
  }
  return undefined;
}

/** Provides one token budget shape for Pi's history, active Chat turn and usage endpoint. */
export function piUsageSnapshot(usage: ReturnType<typeof latestPiUsage>, total: number | undefined) {
  return { ...(usage ?? { used: 0, inputTokens: 0, outputTokens: 0, breakdown: { input: 0, output: 0 } }), total };
}
