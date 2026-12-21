import path from 'node:path';
import { access } from 'node:fs/promises';

import { scanStateDb, sessionsDb } from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import type { LLMProvider } from '@/shared/types.js';
import { isManagedClaudeTranscript, recoverSessionTranscript, retainSessionTranscript, retrySessionTranscriptRetention } from '@/shared/index.js';

type SessionSynchronizeResult = {
  processedByProvider: Record<LLMProvider, number>;
  /** Indexed sessions dropped because their transcript file no longer exists. */
  prunedOrphans: number;
  failures: string[];
};

const pathExists = async (target: string): Promise<boolean> => {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
};

let backfilledClaudeRetention = false;
/** Recover indexed native conversations before pruning unmanaged artifacts whose containing directory is present. */
const reconcileIndexedTranscripts = async (): Promise<number> => {
  const knownDirectoryExists = new Map<string, boolean>();
  let pruned = 0;

  // Checked concurrently: each check is a 9p round trip on WSL /mnt/<drive>.
  const indexedTranscripts = sessionsDb.getSessionsWithTranscriptPath();
  const transcriptExists = await Promise.all(indexedTranscripts.map(({ jsonl_path }) => pathExists(jsonl_path)));
  if (!backfilledClaudeRetention) {
    for (const [index, row] of indexedTranscripts.entries()) {
      if (row.provider === 'claude' && transcriptExists[index] && isManagedClaudeTranscript(row.jsonl_path)) {
        await retainSessionTranscript(row.jsonl_path);
      }
    }
    backfilledClaudeRetention = true;
  }
  const missingTranscripts = indexedTranscripts.filter((_, index) => !transcriptExists[index]);

  for (const { session_id: sessionId, provider, jsonl_path: jsonlPath } of missingTranscripts) {
    if (provider === 'pi') continue;
    if (provider === 'codex' || isManagedClaudeTranscript(jsonlPath)) {
      const recovered = await recoverSessionTranscript(jsonlPath);
      if (provider === 'codex' && recovered && recovered !== jsonlPath) {
        await providerRegistry.resolveProvider('codex').sessionSynchronizer.synchronizeFile(recovered);
      }
      continue;
    }
    const directory = path.dirname(jsonlPath);
    let directoryExists = knownDirectoryExists.get(directory);
    if (directoryExists === undefined) {
      directoryExists = await pathExists(directory);
      knownDirectoryExists.set(directory, directoryExists);
    }

    if (!directoryExists) {
      continue;
    }

    if (sessionsDb.deleteSessionById(sessionId)) {
      pruned += 1;
    }
  }

  return pruned;
};

/**
 * The scan that every `synchronizeSessions()` caller shares while it runs.
 *
 * Opening the UI fires `/api/projects` and `/api/projects/archived` at once,
 * and each used to start its own full provider scan from the same
 * `last_scanned_at` cursor: identical work over identical transcripts,
 * contending for the same synchronous SQLite writes and doubling how long the
 * sidebar sits on its loading screen. Callers that arrive while a scan is
 * already running now await that scan instead of starting another.
 */
let inFlightSynchronization: Promise<SessionSynchronizeResult> | null = null;

/**
 * A full scan walks every transcript; over a WSL /mnt/<drive> mount that is
 * seconds of 9p I/O, and the sidebar asks on every load. The polling watcher
 * indexes changed files in between, so a full rescan is needed only rarely.
 */
const FULL_RESCAN_INTERVAL_MS = 60_000;
let lastSynchronization: { completedAt: number; result: SessionSynchronizeResult } | null = null;

/**
 * Runs all provider synchronizers and updates scan_state.last_scanned_at.
 */
async function runSessionSynchronization(): Promise<SessionSynchronizeResult> {
  const lastScanAt = scanStateDb.getLastScannedAt();
  const scanBoundary = new Date();
  const processedByProvider: Record<LLMProvider, number> = {
    claude: 0,
    codex: 0,
    opencode: 0,
    antigravity: 0,
    pi: 0,
  };
  const failures: string[] = [];

  const results = await Promise.allSettled(
    providerRegistry.listProviders().map(async (provider) => ({
      provider: provider.id,
      processed: await provider.sessionSynchronizer.synchronize(lastScanAt ?? undefined),
    }))
  );
  await retrySessionTranscriptRetention();

  for (const result of results) {
    if (result.status === 'fulfilled') {
      processedByProvider[result.value.provider] = result.value.processed;
      continue;
    }

    const reason = result.reason instanceof Error ? result.reason.message : String(result.reason);
    failures.push(reason);
  }

  // Pruning is skipped after a partial sync: a provider that just failed may
  // not have re-indexed transcripts it would otherwise have re-created.
  let prunedOrphans = 0;
  if (failures.length === 0) {
    try {
      prunedOrphans = await reconcileIndexedTranscripts();
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }

  if (failures.length === 0) {
    scanStateDb.updateLastScannedAt(scanBoundary);
  } else {
    console.warn(
      `[Sessions] Skipping scan_state cursor advance because ${failures.length} provider sync(s) failed.`,
    );
  }

  return {
    processedByProvider,
    prunedOrphans,
    failures,
  };
}

/**
 * Orchestrates provider-specific session indexers and indexed-session lifecycle operations.
 */
export const sessionSynchronizerService = {
  /**
   * Scans every provider for new or changed sessions, coalescing concurrent
   * callers onto a single scan.
   */
  async synchronizeSessions(options: { reuseRecentScan?: boolean } = {}): Promise<SessionSynchronizeResult> {
    if (inFlightSynchronization) {
      return inFlightSynchronization;
    }
    if (options.reuseRecentScan && lastSynchronization && Date.now() - lastSynchronization.completedAt < FULL_RESCAN_INTERVAL_MS) {
      return lastSynchronization.result;
    }

    inFlightSynchronization = runSessionSynchronization()
      .then((result) => {
        lastSynchronization = { completedAt: Date.now(), result };
        return result;
      })
      .finally(() => {
        inFlightSynchronization = null;
      });

    return inFlightSynchronization;
  },

  /**
   * Indexes one provider artifact file without running a full provider rescan.
   */
  async synchronizeProviderFile(
    provider: LLMProvider,
    filePath: string
  ): Promise<{ provider: LLMProvider; indexed: boolean; sessionId: string | null }> {
    const resolvedProvider = providerRegistry.resolveProvider(provider);
    const sessionId = await resolvedProvider.sessionSynchronizer.synchronizeFile(filePath);
    return {
      provider,
      indexed: Boolean(sessionId),
      sessionId,
    };
  },
};
