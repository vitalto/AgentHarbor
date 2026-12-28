import os from 'node:os';
import path from 'node:path';
import { readFile } from 'node:fs/promises';

import { sessionsDb } from '@/modules/database/index.js';
import { retainSessionTranscript } from '@/shared/index.js';
import { claudeHomes, getAgentConfig, isLocalClaudeModel, toLocalPath } from '@/modules/tmux/index.js';
import {
  buildLookupMap,
  extractFirstValidJsonlData,
  findFilesRecursivelyCreatedAfter,
  normalizeSessionName,
  readFileTimestamps,
  readLastTranscriptEntryTime,
  getClaudeConfigDir,
  localClaudeHome,
} from '@/shared/utils.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';

const NON_SESSION_TRANSCRIPT_DIRECTORIES: ReadonlySet<string> = new Set(['subagents', 'tool-results']);

type ParsedSession = {
  sessionId: string;
  projectPath: string;
  sessionName?: string;
  /** The name is a title Claude wrote (`ai-title` or a `/rename`), not a prompt. */
  sessionNameIsProviderTitle: boolean;
};

type TranscriptTitles = {
  /** A `/rename` title, else Claude's generated `ai-title`. */
  providerTitle?: string;
  lastPrompt?: string;
};

const UNTITLED_SESSION_NAME = 'Untitled Claude Session';

// Title rows are a tiny share of a transcript; testing for these markers
// first spares parsing every line of a multi-megabyte file as JSON.
const TITLE_ROW_MARKERS = ['"custom-title"', '"ai-title"', '"last-prompt"'] as const;

/**
 * Session indexer for Claude transcript artifacts.
 */
export class ClaudeSessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly provider = 'claude' as const;
  private readonly claudeHome = getClaudeConfigDir();

  /**
   * Returns true when a JSONL file is a subagent transcript or tool result
   * rather than a top-level session.
   *
   * Claude stores subagent transcripts under a `subagents/` directory and
   * tool results under a `tool-results/` directory, e.g.
   * `~/.claude/projects/<encoded-cwd>/<session-id>/subagents/agent-<id>.jsonl`.
   * Those files repeat the parent session's `sessionId`, so indexing them as
   * standalone sessions overwrites the parent row's `jsonl_path` and corrupts
   * the main session record. The recursive scan in `synchronize()` reaches
   * them, so both entry points must skip them.
   */
  private isSubagentTranscript(filePath: string): boolean {
    const pathParts = path.normalize(filePath).split(path.sep);
    return pathParts.some((part) => NON_SESSION_TRANSCRIPT_DIRECTORIES.has(part));
  }

  /**
   * Scans ~/.claude/projects and upserts discovered sessions into DB.
   */
  async synchronize(since?: Date): Promise<number> {
    let count = 0;
    for (const home of claudeHomes(getAgentConfig())) count += await this.synchronizeHome(home, since);
    return count;
  }

  private async synchronizeHome(home: string, since?: Date): Promise<number> {
    const files = await findFilesRecursivelyCreatedAfter(
      path.join(home, 'projects'),
      '.jsonl',
      since ?? null,
      { skipDirectoryNames: NON_SESSION_TRANSCRIPT_DIRECTORIES }
    );
    if (files.length === 0) {
      return 0;
    }

    const nameMap = await buildLookupMap(path.join(home, 'history.jsonl'), 'sessionId', 'display');

    let processed = 0;
    for (const filePath of files) {
      if (this.isSubagentTranscript(filePath)) {
        continue;
      }

      const parsed = await this.processSessionFile(filePath, nameMap, home !== this.claudeHome);
      if (!parsed) {
        continue;
      }

      const timestamps = await this.readSessionTimestamps(filePath);
      sessionsDb.createSession(
        parsed.sessionId,
        this.provider,
        parsed.projectPath,
        parsed.sessionName,
        timestamps.createdAt,
        timestamps.updatedAt,
        filePath,
        parsed.sessionNameIsProviderTitle
      );
      await retainSessionTranscript(filePath);
      processed += 1;
    }

    return processed;
  }

  /** Last activity is the newest timed entry; the file's mtime moves every hour while Claude merely runs. */
  private async readSessionTimestamps(filePath: string): Promise<{ createdAt?: string; updatedAt?: string }> {
    const [fileTimestamps, lastEntryTime] = await Promise.all([
      readFileTimestamps(filePath),
      readLastTranscriptEntryTime(filePath),
    ]);
    return { ...fileTimestamps, updatedAt: lastEntryTime?.toISOString() ?? fileTimestamps.updatedAt };
  }

  /**
   * Parses and upserts one Claude session JSONL file.
   */
  async synchronizeFile(filePath: string): Promise<string | null> {
    if (!filePath.endsWith('.jsonl')) {
      return null;
    }
    if (this.isSubagentTranscript(filePath)) {
      return null;
    }

    const local = filePath.startsWith(localClaudeHome() + path.sep);
    const home = local ? localClaudeHome() : this.claudeHome;
    const nameMap = await buildLookupMap(path.join(home, 'history.jsonl'), 'sessionId', 'display');
    const parsed = await this.processSessionFile(filePath, nameMap, local);
    if (!parsed) {
      return null;
    }

    const timestamps = await this.readSessionTimestamps(filePath);
    const sessionId = sessionsDb.createSession(
      parsed.sessionId,
      this.provider,
      parsed.projectPath,
      parsed.sessionName,
      timestamps.createdAt,
      timestamps.updatedAt,
      filePath,
      parsed.sessionNameIsProviderTitle
    );
    await retainSessionTranscript(filePath);
    return sessionId;
  }

  /**
   * Extracts session metadata from one Claude JSONL session file.
   */
  private async processSessionFile(
    filePath: string,
    nameMap: Map<string, string>,
    local: boolean,
  ): Promise<ParsedSession | null> {
    const parsed = await extractFirstValidJsonlData<{ sessionId: string; projectPath: string }>(filePath, (rawData) => {
      const data = rawData as Record<string, unknown>;
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;
      // Stored as a path this server can open; Claude may report a Windows path.
      const projectPath = typeof data.cwd === 'string' ? toLocalPath(data.cwd) : undefined;

      if (!sessionId || !projectPath) {
        return null;
      }

      return {
        sessionId,
        projectPath,
      };
    });

    if (!parsed) {
      return null;
    }

    // App-created sessions are keyed by an app id, so disk-discovered provider
    // ids must be resolved through the provider-id mapping first.
    const existingSession = sessionsDb.getSessionByProviderSessionId(parsed.sessionId)
      ?? sessionsDb.getSessionById(parsed.sessionId);
    // A standalone la session has no pinned profile, and the same alias can serve different windows.
    if (local !== isLocalClaudeModel(existingSession?.model)) return null;
    const existingSessionName = existingSession?.custom_name;
    if (existingSession?.custom_name_is_manual) {
      return {
        ...parsed,
        sessionName: normalizeSessionName(existingSessionName ?? undefined, UNTITLED_SESSION_NAME),
        sessionNameIsProviderTitle: false,
      };
    }

    const titles = await this.extractSessionTitles(filePath, parsed.sessionId);
    if (titles.providerTitle) {
      return {
        ...parsed,
        sessionName: normalizeSessionName(titles.providerTitle, UNTITLED_SESSION_NAME),
        sessionNameIsProviderTitle: true,
      };
    }

    const sessionName = existingSessionName && existingSessionName !== UNTITLED_SESSION_NAME
      ? existingSessionName
      : titles.lastPrompt ?? nameMap.get(parsed.sessionId);

    return {
      ...parsed,
      sessionName: normalizeSessionName(sessionName, UNTITLED_SESSION_NAME),
      sessionNameIsProviderTitle: false,
    };
  }

  /**
   * Reads the titles of one session from its transcript.
   *
   * Scans forward keeping the last match of each event type, then prefers
   * `custom-title` (a manual `/rename`) over `ai-title`. Claude writes
   * `custom-title` immediately before `ai-title`, so a reverse scan that
   * returns its first hit would always lose the manual rename.
   *
   * Returns no titles on a missing or unreadable file so sync can continue.
   */
  private async extractSessionTitles(
    filePath: string,
    sessionId: string
  ): Promise<TranscriptTitles> {
    try {
      const content = await readFile(filePath, 'utf8');
      const lines = content.split(/\r?\n/);

      let foundCustomTitle: string | undefined;
      let foundAiTitle: string | undefined;
      let foundLastPrompt: string | undefined;

      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]?.trim();
        if (!line || !TITLE_ROW_MARKERS.some((marker) => line.includes(marker))) {
          continue;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }

        const data = parsed as Record<string, unknown>;
        const eventType = typeof data.type === 'string' ? data.type : undefined;
        const eventSessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;

        if (eventSessionId !== sessionId) {
          continue;
        }

        if (eventType === 'custom-title') {
          const title = typeof data.customTitle === 'string' ? data.customTitle : undefined;
          if (title?.trim()) {
            foundCustomTitle = title;
          }
        } else if (eventType === 'ai-title') {
          const title = typeof data.aiTitle === 'string' ? data.aiTitle : undefined;
          if (title?.trim()) {
            foundAiTitle = title;
          }
        } else if (eventType === 'last-prompt') {
          const prompt = typeof data.lastPrompt === 'string' ? data.lastPrompt : undefined;
          if (prompt?.trim()) {
            foundLastPrompt = prompt;
          }
        }
      }

      return { providerTitle: foundCustomTitle || foundAiTitle, lastPrompt: foundLastPrompt };
    } catch {
      // Ignore missing/unreadable files so sync can continue.
    }

    return {};
  }
}
