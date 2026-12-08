import path from 'node:path';

import { sessionsDb } from '@/modules/database/index.js';
import {
  extractAntigravityConversationIdFromPath,
  getAntigravityConversationSummary,
  listAntigravityConversationSummaries,
  resolveAntigravityTranscriptPath,
  type AntigravityConversationSummary,
} from '@/modules/providers/list/antigravity/antigravity-session-store.js';
import { getAntigravityCliConfig } from '@/modules/tmux/index.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import type { LLMProvider } from '@/shared/types.js';
import { normalizeSessionName } from '@/shared/utils.js';

const PROVIDER: LLMProvider = 'antigravity';
const FALLBACK_TITLE = 'Untitled Antigravity Session';

/**
 * Indexes Antigravity CLI conversations from `conversation_summaries.db` and `brain/` transcripts
 * into `sessionsDb`. Used by `AntigravityProvider` and `sessionSynchronizerService`.
 */
export class AntigravitySessionSynchronizer implements IProviderSessionSynchronizer {
  private readonly scanned = new Map<string, { modified: string; title: string; transcriptPath: string | null }>();

  async synchronize(since?: Date): Promise<number> {
    const config = getAntigravityCliConfig();
    const summaries = await listAntigravityConversationSummaries(config.home, config.pathConfig);
    const sinceMs = since ? since.getTime() : null;
    let processed = 0;

    for (const summary of summaries) {
      if (summary.parentConversationId) continue;
      if (sinceMs !== null && Date.parse(summary.lastModifiedTime) < sinceMs) continue;
      if (this.indexSummary(summary, config.home)) {
        processed += 1;
      }
    }

    return processed;
  }

  async synchronizeFile(filePath: string): Promise<string | null> {
    const config = getAntigravityCliConfig();
    const base = path.basename(filePath).toLowerCase();
    if (base === 'conversation_summaries.db' || base === 'conversation_summaries.db-wal') {
      await this.synchronize();
      return null;
    }

    const conversationId = extractAntigravityConversationIdFromPath(filePath);
    if (!conversationId) return null;
    const summary = await getAntigravityConversationSummary(conversationId, config.home, config.pathConfig);
    if (!summary || summary.parentConversationId) return null;
    return this.indexSummary(summary, config.home, true);
  }

  private indexSummary(
    summary: AntigravityConversationSummary,
    home: string,
    force = false,
  ): string | null {
    if (!summary.projectPath) return null;
    if (sessionsDb.isProviderSessionSuperseded(summary.conversationId, PROVIDER)) {
      return null;
    }

    const transcriptPath = resolveAntigravityTranscriptPath(summary.conversationId, home);
    const title = normalizeSessionName(summary.title || summary.preview, FALLBACK_TITLE);
    const previous = this.scanned.get(summary.conversationId);
    if (
      !force
      && previous
      && previous.modified === summary.lastModifiedTime
      && previous.title === title
      && previous.transcriptPath === transcriptPath
    ) {
      return null;
    }

    const hasExplicitTitle = Boolean(summary.title?.trim());
    const appId = sessionsDb.createSession(
      summary.conversationId,
      PROVIDER,
      summary.projectPath,
      title,
      summary.lastUserInputTime || summary.lastModifiedTime,
      summary.lastModifiedTime,
      transcriptPath,
      hasExplicitTitle,
    );
    this.scanned.set(summary.conversationId, {
      modified: summary.lastModifiedTime,
      title,
      transcriptPath,
    });
    return appId;
  }
}
