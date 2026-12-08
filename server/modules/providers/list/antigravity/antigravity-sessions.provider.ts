import { sessionsDb } from '@/modules/database/index.js';
import {
  extractAntigravityUserText,
  getAntigravityContextWindow,
  isSafeAntigravityId,
  listAntigravityConversationSummaries,
  parseAntigravityTranscriptEntry,
  readAntigravityTranscriptSteps,
  resolveAntigravityTranscriptPath,
  type AntigravityToolCall,
  type AntigravityTranscriptStep,
} from '@/modules/providers/list/antigravity/antigravity-session-store.js';
import { getAntigravityCliConfig } from '@/modules/tmux/index.js';
import type { IProviderSessions } from '@/shared/interfaces.js';
import type {
  FetchHistoryOptions,
  FetchHistoryResult,
  NormalizedMessage,
  SessionSubagent,
  SubagentActivity,
  WorkflowAgentActivity,
} from '@/shared/types.js';
import { createNormalizedMessage, getAntigravityHome, sliceTailPage } from '@/shared/utils.js';

const PROVIDER = 'antigravity' as const;

type PendingToolCall = {
  toolId: string;
  toolName: string;
};

function mapToolName(nativeName: string): string {
  switch (nativeName) {
    case 'run_command':
      return 'Bash';
    case 'read_file':
    case 'view_file':
      return 'Read';
    case 'write_file':
    case 'write_to_file':
      return 'Write';
    case 'edit_file':
      return 'Edit';
    case 'grep_search':
      return 'Grep';
    case 'find_by_name':
    case 'list_dir':
      return 'Glob';
    case 'search_web':
      return 'WebSearch';
    case 'invoke_subagent':
      return 'Agent';
    case 'ask_question':
      return 'AskUserQuestion';
    default:
      return nativeName;
  }
}

function mapToolInput(nativeName: string, args: Record<string, unknown>): Record<string, unknown> {
  if (nativeName === 'run_command') {
    return {
      ...args,
      command: args.CommandLine ?? args.command ?? '',
      description: args.toolSummary ?? args.description ?? '',
    };
  }
  if (nativeName === 'read_file' || nativeName === 'view_file') {
    return {
      ...args,
      file_path: args.Path ?? args.AbsolutePath ?? args.file_path ?? '',
    };
  }
  if (nativeName === 'write_file' || nativeName === 'write_to_file') {
    return {
      ...args,
      file_path: args.Path ?? args.TargetFile ?? args.file_path ?? '',
      content: args.Content ?? args.CodeContent ?? args.content ?? '',
    };
  }
  if (nativeName === 'edit_file') {
    return {
      ...args,
      file_path: args.Path ?? args.file_path ?? '',
      old_string: args.Target ?? args.old_string ?? '',
      new_string: args.Replacement ?? args.new_string ?? '',
    };
  }
  return args;
}

function normalizeStepsToMessages(
  steps: AntigravityTranscriptStep[],
  sessionId: string | null,
): { messages: NormalizedMessage[]; tokenUsage?: { used: number; total: number } } {
  const messages: NormalizedMessage[] = [];
  const pendingCalls: PendingToolCall[] = [];
  let tokenUsage: { used: number; total: number } | undefined;
  const sid = sessionId ?? 'unknown';

  for (const step of steps) {
    const base = {
      sessionId,
      provider: PROVIDER as unknown as NormalizedMessage['provider'],
      timestamp: step.createdAt,
    };

    if (step.type === 'USER_INPUT' && step.source === 'USER_EXPLICIT') {
      pendingCalls.length = 0;
      const text = extractAntigravityUserText(step.content ?? '');
      if (text) {
        messages.push(createNormalizedMessage({
          ...base,
          id: `agy:${sid}:step:${step.stepIndex}:user`,
          role: 'user',
          kind: 'text',
          content: text,
          text,
        }));
      }
      continue;
    }

    if (step.type === 'PLANNER_RESPONSE') {
      if (typeof step.inputTokens === 'number') {
        tokenUsage = {
          used: step.inputTokens + (step.cacheReadTokens ?? 0),
          total: getAntigravityContextWindow(step.model),
        };
      }
      if (step.thinking?.trim()) {
        messages.push(createNormalizedMessage({
          ...base,
          id: `agy:${sid}:step:${step.stepIndex}:thinking`,
          role: 'assistant',
          kind: 'thinking',
          content: step.thinking.trim(),
          text: step.thinking.trim(),
          ...(step.model ? { model: step.model } : {}),
        }));
      }
      if (step.content?.trim()) {
        messages.push(createNormalizedMessage({
          ...base,
          id: `agy:${sid}:step:${step.stepIndex}:text`,
          role: 'assistant',
          kind: 'text',
          content: step.content.trim(),
          text: step.content.trim(),
          ...(step.model ? { model: step.model } : {}),
        }));
      }
      if (step.toolCalls?.length) {
        step.toolCalls.forEach((tc: AntigravityToolCall, idx: number) => {
          const toolId = `agy:${sid}:step:${step.stepIndex}:call:${idx}`;
          const toolName = mapToolName(tc.name);
          pendingCalls.push({ toolId, toolName });
          messages.push(createNormalizedMessage({
            ...base,
            id: `${toolId}:use`,
            role: 'assistant',
            kind: 'tool_use',
            toolId,
            toolName,
            toolInput: mapToolInput(tc.name, tc.args),
            ...(step.model ? { model: step.model } : {}),
          }));
        });
      }
      continue;
    }

    if (step.type === 'GENERIC' && step.source === 'MODEL') {
      const matched = pendingCalls.shift();
      const toolId = matched?.toolId ?? `agy:${sid}:step:${step.stepIndex}:tool`;
      const isError = step.status === 'ERROR' || Boolean(step.error);
      const output = step.error && !step.content ? step.error : (step.content ?? '');
      messages.push(createNormalizedMessage({
        ...base,
        id: `agy:${sid}:step:${step.stepIndex}:result`,
        role: 'assistant',
        kind: 'tool_result',
        toolId,
        ...(matched?.toolName ? { toolName: matched.toolName } : {}),
        content: output,
        toolResult: {
          content: output,
          isError,
        },
        isError,
      }));
      continue;
    }

    if (step.type === 'ERROR_MESSAGE') {
      const text = step.error || step.content || 'Antigravity reported an error.';
      messages.push(createNormalizedMessage({
        ...base,
        id: `agy:${sid}:step:${step.stepIndex}:error`,
        role: 'assistant',
        kind: 'error',
        content: text,
        text,
      }));
    }
  }

  return { messages, tokenUsage };
}

/**
 * Antigravity CLI session history and message-normalization adapter.
 * Used by `AntigravityProvider` via `providerRegistry`.
 */
export class AntigravitySessionsProvider implements IProviderSessions {
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[] {
    const step = parseAntigravityTranscriptEntry(raw);
    if (!step) return [];
    return normalizeStepsToMessages([step], sessionId).messages;
  }

  async fetchHistory(sessionId: string, options: FetchHistoryOptions = {}): Promise<FetchHistoryResult> {
    const limit = options.limit ?? null;
    const offset = Math.max(0, options.offset ?? 0);
    const row = sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    const nativeId = options.providerSessionId ?? row?.provider_session_id ?? sessionId;
    const transcriptPath = row?.jsonl_path
      || (isSafeAntigravityId(nativeId) ? resolveAntigravityTranscriptPath(nativeId, getAntigravityHome()) : null);

    if (!transcriptPath) {
      return { messages: [], total: 0, hasMore: false, offset, limit };
    }

    const steps = await readAntigravityTranscriptSteps(transcriptPath);
    const { messages, tokenUsage } = normalizeStepsToMessages(steps, sessionId);
    if (limit === 0) {
      return {
        messages: [],
        total: messages.length,
        hasMore: messages.length > 0,
        offset,
        limit: 0,
        ...(tokenUsage ? { tokenUsage } : {}),
      };
    }

    const { page, hasMore } = sliceTailPage(messages, limit, offset);
    return {
      messages: page,
      total: messages.length,
      hasMore,
      offset,
      limit,
      ...(tokenUsage ? { tokenUsage } : {}),
    };
  }

  async listSubagents(sessionId: string): Promise<SessionSubagent[]> {
    const row = sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    const nativeId = row?.provider_session_id ?? sessionId;
    if (!isSafeAntigravityId(nativeId)) return [];

    const config = getAntigravityCliConfig();
    const summaries = await listAntigravityConversationSummaries(config.home, config.pathConfig);
    const children = summaries.filter((item) => item.parentConversationId === nativeId);
    return children
      .map((child): SessionSubagent => ({
        agentId: child.conversationId,
        description: child.title || child.preview || child.conversationId,
        background: true,
        running: child.status === 'CASCADE_RUN_STATUS_RUNNING' || child.notFullyIdle,
        startedAt: child.lastUserInputTime || child.lastModifiedTime || null,
        updatedAt: child.lastModifiedTime,
      }))
      .sort((a, b) => Number(b.running) - Number(a.running));
  }

  async readSubagentActivity(sessionId: string, agentId: string): Promise<WorkflowAgentActivity | null> {
    if (!isSafeAntigravityId(agentId)) return null;
    const config = getAntigravityCliConfig();
    const transcriptPath = resolveAntigravityTranscriptPath(agentId, config.home);
    if (!transcriptPath) return null;

    const steps = await readAntigravityTranscriptSteps(transcriptPath);
    const { messages } = normalizeStepsToMessages(steps, sessionId);
    const activities: SubagentActivity[] = [];
    const byToolId = new Map<string, SubagentActivity>();
    for (const msg of messages) {
      if (msg.kind === 'tool_use') {
        const entry: SubagentActivity = {
          kind: 'tool',
          toolName: msg.toolName ?? 'Tool',
          toolId: msg.toolId,
          toolInput: msg.toolInput,
          timestamp: msg.timestamp,
        };
        if (msg.toolId) byToolId.set(msg.toolId, entry);
        activities.push(entry);
      } else if (msg.kind === 'tool_result') {
        const existing = msg.toolId ? byToolId.get(msg.toolId) : undefined;
        if (existing) {
          existing.toolResult = msg.toolResult as SubagentActivity['toolResult'];
        }
      } else if (msg.kind === 'thinking' && msg.content) {
        activities.push({ kind: 'thinking', content: msg.content, timestamp: msg.timestamp });
      } else if (msg.kind === 'text' && msg.role === 'assistant' && msg.content) {
        activities.push({ kind: 'text', content: msg.content, timestamp: msg.timestamp });
      }
    }

    const summaries = await listAntigravityConversationSummaries(config.home, config.pathConfig);
    const meta = summaries.find((item) => item.conversationId === agentId);
    const running = meta ? (meta.status === 'CASCADE_RUN_STATUS_RUNNING' || meta.notFullyIdle) : false;

    return {
      agent: {
        id: agentId,
        label: meta?.title || meta?.preview || agentId,
        status: running ? 'running' : 'completed',
      },
      activity: activities,
      activityCount: activities.length,
    };
  }
}
