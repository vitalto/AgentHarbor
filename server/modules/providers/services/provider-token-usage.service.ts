import fsSync from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openCodeProfileFor } from '@/modules/providers/list/opencode/opencode-sessions.provider.js';
import { createOpenCodeSessionStore } from '@/modules/providers/list/opencode/opencode-session-store.js';
import { readAntigravityTranscriptUsage, resolveAntigravityTranscriptPath } from '@/modules/providers/list/antigravity/antigravity-session-store.js';
import { readCodexUsage } from '@/modules/providers/list/codex/codex-usage.js';
import { piContextWindow, piSessionFile } from '@/modules/providers/list/pi/pi-bridge.js';
import { resolvePiTranscript } from '@/modules/providers/list/pi/pi-history-store.js';
import { latestPiUsage, piUsageSnapshot } from '@/modules/providers/list/pi/pi-usage.js';
import { sessionsDb } from '@/modules/database/index.js';
import { claudeProjectDirectory, findAntigravityWindow, isLocalClaudeModel, readAntigravityTelemetry, readAntigravityTelemetryTokenUsage } from '@/modules/tmux/index.js';
import { claudeLocalOptions } from '@/modules/providers/list/claude/claude-local.js';
import type { AnyRecord } from '@/shared/types.js';
import { AppError, getClaudeConfigDir, localClaudeHome } from '@/shared/utils.js';

type SessionRow = NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;

type FileTail = {
  content: string;
  /** True when `content` is the whole file, not just its trailing bytes. */
  isComplete: boolean;
};

type ProviderTokenUsageServiceDependencies = {
  getSessionById: (sessionId: string) => SessionRow | null | undefined;
  getClaudeConfigDir: () => string;
  fileExists: (filePath: string) => boolean;
  readTextFile: (filePath: string) => Promise<string>;
  readTextFileTail: (filePath: string, maxBytes: number) => Promise<FileTail>;
  getClaudeContextWindow: () => string | undefined;
  getPiContextWindow: typeof piContextWindow;
  isProviderSessionSuperseded: (providerSessionId: string, provider: string) => boolean;
};

type TokenUsageResult = {
  used: number;
  total?: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheTokens?: number;
  breakdown: {
    input: number;
    output: number;
  };
  unsupported?: boolean;
  message?: string;
};

/**
 * The JSONL usage reader below only needs the newest usage row, which sits at
 * or near the end of the transcript. Reading just this much of the tail keeps
 * a session-open usage lookup O(1) in the transcript's size; the rare tail
 * with no usage row at all falls back to the full read.
 */
const TOKEN_USAGE_TAIL_BYTES = 4 * 1024 * 1024;

const defaultDependencies: ProviderTokenUsageServiceDependencies = {
  getSessionById: (sessionId) => sessionsDb.getSessionById(sessionId),
  getClaudeConfigDir,
  fileExists: (filePath) => fsSync.existsSync(filePath),
  readTextFile: (filePath) => fsp.readFile(filePath, 'utf8'),
  readTextFileTail: async (filePath, maxBytes) => {
    const handle = await fsp.open(filePath, 'r');
    try {
      const { size } = await handle.stat();
      if (size <= maxBytes) {
        return { content: await handle.readFile({ encoding: 'utf8' }), isComplete: true };
      }

      const buffer = Buffer.alloc(maxBytes);
      await handle.read(buffer, 0, maxBytes, size - maxBytes);
      const content = buffer.toString('utf8');
      // The window almost never starts on a row boundary; dropping everything
      // up to the first newline discards the partial row (and any split
      // multi-byte character with it).
      const firstNewline = content.indexOf('\n');
      return {
        content: firstNewline === -1 ? '' : content.slice(firstNewline + 1),
        isComplete: false,
      };
    } finally {
      await handle.close();
    }
  },
  getClaudeContextWindow: () => process.env.CONTEXT_WINDOW,
  getPiContextWindow: piContextWindow,
  isProviderSessionSuperseded: (providerSessionId, provider) =>
    sessionsDb.isProviderSessionSuperseded(providerSessionId, provider),
};

const CLAUDE_5_GENERATION = /^claude-[a-z]+-5(?:-|$)/;

/** Claude Code gives the Claude 5 generation a 1M window (its /context says "1m tokens"); older models only as a `[1m]` variant. */
export function claudeContextWindowForModel(model: string | undefined): number {
  return model && (CLAUDE_5_GENERATION.test(model) || model.endsWith('[1m]')) ? 1_000_000 : 200_000;
}

function readUsageNumber(value: unknown): number {
  const parsedValue = Number(value);
  return Number.isFinite(parsedValue) ? parsedValue : 0;
}

/**
 * Latest context-window usage from a Claude transcript's already-parsed rows.
 *
 * Exported because the session-messages reader hands the same usage back on
 * every history page. Without that,
 * a Claude session's counter only moved when the session was reselected, and
 * the store's "this provider reports no usage" path overwrote it with zero.
 *
 * Reads the newest assistant turn only: `input_tokens + cache_read +
 * cache_creation` is that one request's whole prompt, i.e. what the context
 * window currently holds. Summing turns would count the same cached prefix
 * once per turn.
 */
export function summarizeClaudeTokenUsage(
  entries: AnyRecord[],
  configuredContextWindow: string | undefined = process.env.CONTEXT_WINDOW,
): TokenUsageResult {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let model: string | undefined;

  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    // A subagent's turns report the subagent's context window, not this
    // conversation's; reading one makes the counter drop to the subagent's
    // number and bounce back on the next main-thread turn.
    if (entry?.isSidechain === true) {
      continue;
    }

    const usage = entry?.type === 'assistant' ? entry.message?.usage : null;
    if (!usage) {
      continue;
    }

    const directInputTokens = readUsageNumber(usage.input_tokens ?? usage.inputTokens);
    const rowCacheReadTokens = readUsageNumber(
      usage.cache_read_input_tokens ?? usage.cacheReadInputTokens ?? usage.cacheReadTokens,
    );
    const rowCacheCreationTokens = readUsageNumber(
      usage.cache_creation_input_tokens
        ?? usage.cacheCreationInputTokens
        ?? usage.cacheCreationTokens,
    );
    const rowInputTokens = directInputTokens + rowCacheReadTokens + rowCacheCreationTokens;
    const rowOutputTokens = readUsageNumber(usage.output_tokens ?? usage.outputTokens);

    // `<synthetic>` rows — interrupts, API errors, "No response requested" —
    // are written with an all-zero usage block rather than none at all. They
    // never carried a prompt, so treating one as the newest turn zeroed a
    // counter that a live event had just set correctly.
    if (rowInputTokens === 0 && rowOutputTokens === 0) {
      continue;
    }

    cacheReadTokens = rowCacheReadTokens;
    cacheCreationTokens = rowCacheCreationTokens;
    inputTokens = rowInputTokens;
    outputTokens = rowOutputTokens;
    model = typeof entry.message?.model === 'string' ? entry.message.model : undefined;
    break;
  }

  const parsedContextWindow = Number.parseInt(configuredContextWindow ?? '', 10);
  const contextWindow = Number.isFinite(parsedContextWindow) ? parsedContextWindow : claudeContextWindowForModel(model);
  const cacheTokens = cacheReadTokens + cacheCreationTokens;

  return {
    used: inputTokens + outputTokens,
    total: contextWindow,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheTokens,
    breakdown: { input: inputTokens, output: outputTokens },
  };
}

function parseUsageEntries(fileContent: string): AnyRecord[] {
  const entries: AnyRecord[] = [];
  for (const line of fileContent.trim().split('\n')) {
    try {
      entries.push(JSON.parse(line) as AnyRecord);
    } catch {
      // Skip malformed lines without discarding usage from earlier messages.
    }
  }
  return entries;
}

function latestCodexUsage(entries: AnyRecord[]) {
  for (let index = entries.length - 1; index >= 0; index--) {
    const usage = readCodexUsage(entries[index]);
    if (usage) return usage;
  }
  return null;
}

function claudeEntriesHaveUsage(entries: AnyRecord[]): boolean {
  return entries.some((entry) => entry?.type === 'assistant' && entry.message?.usage);
}

/**
 * Creates the provider token-usage service used by the provider routes. The
 * provider test suite supplies isolated filesystem and session dependencies so
 * every calculator can be exercised without touching a developer's real data.
 */
export function createProviderTokenUsageService(
  dependencyOverrides: Partial<ProviderTokenUsageServiceDependencies> = {},
) {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };

  return {
    /**
     * Resolves all provider-specific storage details from one app-facing
     * session id, then returns the latest usage snapshot for that provider.
     */
    async getSessionTokenUsage(sessionId: string): Promise<TokenUsageResult> {
      const session = dependencies.getSessionById(sessionId);
      if (!session) {
        throw new AppError(`Session "${sessionId}" was not found.`, {
          code: 'SESSION_NOT_FOUND',
          statusCode: 404,
        });
      }

      // The fallback covers rows whose provider id was never recorded, and for
      // a session discovered from disk the app id *is* its provider id. That
      // stops being true the moment an edit rewinds the conversation off a
      // thread: until the replacement run announces its own id, the fallback
      // would resolve the retired transcript and report the discarded
      // conversation's usage against an empty one.
      if (
        !session.provider_session_id
        && dependencies.isProviderSessionSuperseded(sessionId, session.provider)
      ) {
        return {
          used: 0,
          inputTokens: 0,
          outputTokens: 0,
          breakdown: { input: 0, output: 0 },
        };
      }

      if (session.provider === 'antigravity') {
        const live = await findAntigravityWindow(session.session_id).catch(() => null);
        const telemetry = live ? (await readAntigravityTelemetry(live.telemetryPath) ?? live.telemetry) : null;
        const liveUsage = readAntigravityTelemetryTokenUsage(telemetry);
        if (liveUsage) {
          return {
            used: liveUsage.used,
            total: liveUsage.total,
            inputTokens: liveUsage.used,
            outputTokens: Number(telemetry?.context_window?.total_output_tokens ?? 0) || 0,
            breakdown: {
              input: liveUsage.used,
              output: Number(telemetry?.context_window?.total_output_tokens ?? 0) || 0,
            },
          };
        }
        const nativeId = session.provider_session_id ?? session.session_id;
        const transcriptPath = session.jsonl_path || resolveAntigravityTranscriptPath(nativeId);
        if (transcriptPath) {
          const fromTranscript = await readAntigravityTranscriptUsage(transcriptPath).catch(() => null);
          if (fromTranscript) {
            return {
              used: fromTranscript.used,
              total: fromTranscript.total,
              inputTokens: fromTranscript.used,
              outputTokens: 0,
              breakdown: { input: fromTranscript.used, output: 0 },
            };
          }
        }
        return { used: 0, total: 0, inputTokens: 0, outputTokens: 0, breakdown: { input: 0, output: 0 } };
      }

      if (session.provider === 'opencode') {
        let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, reasoning = 0;
        if (session.provider_session_id) {
          const profile = await openCodeProfileFor(sessionId, session.project_path ?? undefined, { readOnly: true });
          const result = await createOpenCodeSessionStore(profile).readSession(session.provider_session_id);
          if (!result.ok || !result.value) throw new AppError('OpenCode usage is unavailable.', { code: 'OPENCODE_USAGE_UNAVAILABLE', statusCode: 503 });
          ({ input, output, cacheRead, cacheWrite, reasoning } = result.value.tokens);
        }
        return { used: input + output + reasoning + cacheRead + cacheWrite, inputTokens: input, outputTokens: output,
          reasoningTokens: reasoning, cacheReadTokens: cacheRead, cacheCreationTokens: cacheWrite, breakdown: { input, output } };
      }

      if (session.provider === 'pi') {
        const source = session.jsonl_path ?? piSessionFile(sessionId);
        const file = resolvePiTranscript(sessionId, source);
        const total = await dependencies.getPiContextWindow(session.model);
        if (dependencies.fileExists(file)) {
          const tail = await dependencies.readTextFileTail(file, TOKEN_USAGE_TAIL_BYTES);
          let usage = latestPiUsage(parseUsageEntries(tail.content));
          if (usage === undefined && !tail.isComplete) {
            usage = latestPiUsage(parseUsageEntries(await dependencies.readTextFile(file)));
          }
          return piUsageSnapshot(usage, total);
        }
        return piUsageSnapshot(undefined, total);
      }

      const providerSessionId = session.provider_session_id || sessionId;

      let sessionFilePath = session.jsonl_path;
      if (!sessionFilePath) {
        if (session.provider !== 'claude' || !session.project_path) {
          throw new AppError(`Session file for "${sessionId}" was not found.`, {
            code: 'SESSION_FILE_NOT_FOUND',
            statusCode: 404,
          });
        }

        // Claude names the directory after the cwd it saw, which may be the Windows form of the stored path.
        const home = isLocalClaudeModel(session.model) ? localClaudeHome() : dependencies.getClaudeConfigDir();
        const projectDirectory = claudeProjectDirectory(session.project_path, home);
        sessionFilePath = path.join(projectDirectory, `${providerSessionId}.jsonl`);

        const relativePath = path.relative(path.resolve(projectDirectory), path.resolve(sessionFilePath));
        if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
          throw new AppError('Resolved session path is invalid.', {
            code: 'INVALID_SESSION_PATH',
            statusCode: 400,
          });
        }
      }

      if (!dependencies.fileExists(sessionFilePath)) {
        throw new AppError(`Session file for "${sessionId}" was not found.`, {
          code: 'SESSION_FILE_NOT_FOUND',
          statusCode: 404,
        });
      }

      const tail = await dependencies.readTextFileTail(sessionFilePath, TOKEN_USAGE_TAIL_BYTES);
      let entries = parseUsageEntries(tail.content);
      if (session.provider === 'codex') {
        let usage = latestCodexUsage(entries);
        if (!usage && !tail.isComplete) {
          usage = latestCodexUsage(parseUsageEntries(await dependencies.readTextFile(sessionFilePath)));
        }
        return usage ?? { used: 0, inputTokens: 0, outputTokens: 0, breakdown: { input: 0, output: 0 } };
      }
      if (!claudeEntriesHaveUsage(entries) && !tail.isComplete) {
        entries = parseUsageEntries(await dependencies.readTextFile(sessionFilePath));
      }
      if (isLocalClaudeModel(session.model)) {
        const option = (await claudeLocalOptions()).find(item => item.value === session.model);
        const usage = summarizeClaudeTokenUsage(entries, String(option?.localProfile?.context));
        return { ...usage, total: option?.localProfile?.context ?? 0 };
      }
      return summarizeClaudeTokenUsage(entries, dependencies.getClaudeContextWindow());
    },
  };
}

/**
 * Used by the provider routes to serve token usage from only an app session id.
 */
export const providerTokenUsageService = createProviderTokenUsageService();
