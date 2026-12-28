import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { openCodeDb, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { resolvePiTranscript } from '@/modules/providers/list/pi/pi-history-store.js';
import { piTerminal } from '@/modules/providers/list/pi/pi-terminal.js';
import { inspectPi, piCatalog } from '@/modules/providers/list/pi/pi-bridge.js';
import { broadcastSessionUpserted, chatRunRegistry } from '@/modules/websocket/index.js';
import { openCodeTerminal } from '@/modules/providers/list/opencode/opencode-runtime.provider.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { AgentBusyElsewhereError, AgentWindowError, clearAgentConversation, closeAgentWindow, closeAntigravityWindow, closeCodexWindow, ensureAgentWindow, ensureAntigravityWindow, ensureCodexWindow, getCodexCliConfig, getLiveProcessStartTime, listAntigravityLiveSessions, listCodexLiveThreads, moveSessionToTmux, paneRegistry, readClaudeProcesses, readClaudeStatuses, toLocalPath, trustFolderOnNextStart } from '@/modules/tmux/index.js';
import { listBackgroundCommands, listRunningBackgroundCommands, type SessionBackgroundCommand } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import type {
  BackgroundCommandOutput,
  BackgroundTaskSummary,
  FetchHistoryOptions,
  FetchHistoryResult,
  LLMProvider,
  NormalizedMessage,
  WorkflowAgentActivity,
  SessionSubagent,
} from '@/shared/types.js';
import { AppError, sliceTailPage } from '@/shared/utils.js';
import { isArchivedCodexRollout, recoverSessionTranscript, removeSessionTranscript } from '@/shared/index.js';

const MAX_FINISHED_BACKGROUND_COMMANDS = 20;
const BACKGROUND_OUTPUT_TAIL_BYTES = 16 * 1024;

/**
 * One session the running-sessions poll reports as busy.
 *
 * A chat run in progress is listed as before. A session whose turn has ended
 * but whose background tasks are still outstanding is listed with
 * `background: true` and `canInterrupt: false`: the composer stays usable
 * (the runtime accepts a new turn while the work runs) and there is no run to
 * abort — a task is stopped by id through `chat.stop-task` instead. `tasks`
 * rides along on both kinds whenever the session has any.
 *
 * A turn driven from a terminal is listed with a status even when it has no
 * chat run. An owned Codex terminal can receive an interrupt while its
 * current thread and running state are verified.
 */
type RunningSessionEntry = {
  sessionId: string;
  provider: LLMProvider;
  startedAt?: number;
  lastSeq: number;
  background?: true;
  terminalOnly?: true;
  canInterrupt?: boolean;
  statusText?: string;
  tasks?: BackgroundTaskSummary[];
};

type CreateAppSessionResult = {
  sessionId: string;
  provider: LLMProvider;
  projectPath: string;
  sessionName: string;
};

type ArchivedSessionListItem = {
  sessionId: string;
  provider: LLMProvider;
  projectId: string | null;
  projectPath: string | null;
  projectDisplayName: string;
  sessionTitle: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isProjectArchived: boolean;
};

type RecentSessionListItem = Pick<
  ArchivedSessionListItem,
  'sessionId' | 'provider' | 'projectId' | 'projectDisplayName' | 'sessionTitle' | 'lastActivity'
>;

type RecentSessionsPage = {
  conversations: RecentSessionListItem[];
  total: number;
  hasMore: boolean;
};

type SessionDetails = {
  /** Canonical app-facing session id (may differ from the looked-up id when a provider-native id was given). */
  sessionId: string;
  provider: LLMProvider;
  summary: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isArchived: boolean;
  project: {
    projectId: string;
    path: string;
    fullPath: string;
    displayName: string;
    isStarred: boolean;
    isArchived: boolean;
  } | null;
};

const MAX_SESSION_NAME_WORDS = 4;

function buildSessionNameFromMessage(initialMessage: string): string {
  const words = initialMessage.trim().split(/\s+/).filter(Boolean);
  return words.slice(0, MAX_SESSION_NAME_WORDS).join(' ') || 'Untitled Session';
}

/**
 * Archive rows need a stable project label even when the owning project is not
 * part of the active sidebar payload. This lightweight resolver keeps the
 * archive API self-contained while still matching the project's stored display
 * name when one exists.
 */
function resolveProjectDisplayName(
  projectPath: string | null,
  customProjectName: string | null | undefined,
): string {
  const trimmedCustomName = typeof customProjectName === 'string' ? customProjectName.trim() : '';
  if (trimmedCustomName.length > 0) {
    return trimmedCustomName;
  }

  if (!projectPath) {
    return 'Unknown Project';
  }

  return path.basename(projectPath) || projectPath;
}

/** A live Claude agent as the sidebar lists it. */
export type LiveAgent = {
  provider: LLMProvider;
  sessionId: string;
  providerSessionId: string;
  title: string | null;
  projectPath: string | null;
  /** tmux: fully controllable; windows/elsewhere: Claude runs in another terminal, watch-only. */
  location: 'tmux' | 'windows' | 'elsewhere';
  windowName: string | null;
  pid: number | null;
  activity: 'busy' | 'waiting' | 'idle' | 'unknown';
  pendingQuestionCount?: number;
  /** More than one Claude process holds this session (they would both write its history). */
  duplicateProcesses: boolean;
};


/**
 * Application service for provider-backed session message operations.
 *
 * Callers pass a provider id and this service resolves the concrete provider
 * class, keeping normalization/history call sites decoupled from implementation
 * file layout.
 */
export const sessionsService = {
  /**
   * Lists provider ids that can load session history and normalize live messages.
   */
  listProviderIds(): LLMProvider[] {
    return providerRegistry.listProviders().map((provider) => provider.id);
  },

  /**
   * Returns app-facing ids for provider runs that are currently processing,
   * plus every session whose background work outlived its turn.
   *
   * This is intentionally status-only: callers that only need sidebar activity
   * indicators should not attach to chat streams or request replayed messages.
   */
  async listRunningSessions(): Promise<RunningSessionEntry[]> {
    const entries: RunningSessionEntry[] = chatRunRegistry.listRunningRuns();
    const runningById = new Map(entries.map((entry) => [entry.sessionId, entry]));

    for (const provider of providerRegistry.listProviders()) {
      for (const { sessionId, tasks } of provider.runtime.listBackgroundWork?.() ?? []) {
        const running = runningById.get(sessionId);
        if (running) {
          running.tasks = tasks;
          continue;
        }
        entries.push({
          sessionId,
          provider: provider.id,
          startedAt: Math.min(...tasks.map((task) => task.startedAt)),
          // The completed run stays in the registry for a while, and a client
          // that subscribes with its lastSeq replays the tail it missed.
          lastSeq: chatRunRegistry.getRun(sessionId)?.lastSeq ?? 0,
          background: true,
          canInterrupt: false,
          tasks,
        });
      }
    }

    // Turns typed straight into a Claude window (phone, terminal tab) have no
    // chat run until a viewer subscribes; report them from Claude's own status files.
    const [statuses, codexThreads] = await Promise.all([readClaudeStatuses(), listCodexLiveThreads()]);
    for (const status of statuses.values()) {
      const runsBackgroundCommand = status.status === 'shell';
      if (status.activity === 'idle' && !runsBackgroundCommand) {
        continue;
      }
      const session = sessionsDb.getSessionByProviderSessionId(status.providerSessionId);
      if (!session || runningById.has(session.session_id)) {
        continue;
      }

      if (runsBackgroundCommand) {
        // The turn is over but a backgrounded command still runs: listed as background work, like an SDK run's.
        const commands = session.jsonl_path
          ? await listRunningBackgroundCommands(session.jsonl_path, status.providerSessionId, status.startedAt)
          : [];
        if (commands.length === 0) {
          continue;
        }
        entries.push({
          sessionId: session.session_id,
          provider: session.provider as LLMProvider,
          startedAt: Math.min(...commands.map((command) => command.startedAt)),
          lastSeq: chatRunRegistry.getRun(session.session_id)?.lastSeq ?? 0,
          background: true,
          canInterrupt: false,
          tasks: commands.map((command) => ({
            taskId: command.taskId,
            toolUseId: command.toolUseId,
            taskType: 'local_bash',
            description: command.description ?? command.command,
            startedAt: command.startedAt,
          })),
        });
        runningById.set(session.session_id, entries[entries.length - 1]);
        continue;
      }

      entries.push({
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        startedAt: status.startedAt ?? status.updatedAt,
        lastSeq: chatRunRegistry.getRun(session.session_id)?.lastSeq ?? 0,
        canInterrupt: false,
        statusText: status.activity === 'waiting' ? 'Waiting for your answer' : 'Working in the terminal',
      });
      runningById.set(session.session_id, entries[entries.length - 1]);
    }

    for (const thread of codexThreads) {
      if (thread.activity === 'idle' || thread.activity === 'unknown') continue;
      const session = sessionsDb.getSessionByProviderSessionId(thread.providerSessionId);
      if (!session) continue;
      const active = runningById.get(session.session_id);
      if (active) {
        if (thread.turnStartedAt !== undefined) active.startedAt = thread.turnStartedAt;
        if (thread.statusText) active.statusText = thread.statusText;
        continue;
      }
      if (entries.some((entry) => entry.sessionId === session.session_id)) continue;
      entries.push({
        sessionId: session.session_id, provider: 'codex', startedAt: thread.turnStartedAt, terminalOnly: true,
        lastSeq: chatRunRegistry.getRun(session.session_id)?.lastSeq ?? 0, canInterrupt: thread.canInterrupt === true,
        statusText: thread.statusText ?? (thread.activity === 'waiting' ? 'Waiting for your answer' : 'Working in the terminal'),
      });
    }

    for (const { session, activity, work } of await openCodeTerminal.list()) {
      const tasks = work.map(task => ({ taskId: task.id, toolUseId: task.toolUseId ?? task.id,
        taskType: task.kind === 'subagent' ? 'local_agent' : 'local_bash',
        description: task.title || task.kind, startedAt: task.startedAt ?? Date.now() }));
      const active = runningById.get(session.session_id);
      if (active) {
        if (tasks.length) active.tasks = tasks;
      } else if (activity !== 'idle' || tasks.length) {
        entries.push({ sessionId: session.session_id, provider: 'opencode', terminalOnly: true, lastSeq: 0,
          statusText: activity, ...(activity !== 'active' && { canInterrupt: false as const }),
          ...(tasks.length > 0 && { tasks }), ...(activity === 'idle' && { background: true as const }) });
      }
    }
    for (const { session, activity } of await piTerminal.list()) {
      if (activity !== 'active' || runningById.has(session.session_id)) continue;
      entries.push({
        sessionId: session.session_id, provider: 'pi', terminalOnly: true, canInterrupt: true,
        lastSeq: chatRunRegistry.getRun(session.session_id)?.lastSeq ?? 0,
        statusText: 'Working in the terminal',
      });
    }
    for (const live of await listAntigravityLiveSessions()) {
      const session = sessionsDb.getSessionById(live.appSessionId)
        ?? (live.providerSessionId ? sessionsDb.getSessionByProviderSessionId(live.providerSessionId) : null);
      if (!session) continue;
      if (live.activity === 'idle' && !(live.telemetry?.task_count ?? 0)) continue;
      const active = runningById.get(session.session_id);
      if (active) continue;
      if (entries.some((entry) => entry.sessionId === session.session_id)) continue;
      entries.push({
        sessionId: session.session_id,
        provider: 'antigravity',
        startedAt: live.updatedAt,
        terminalOnly: true,
        lastSeq: chatRunRegistry.getRun(session.session_id)?.lastSeq ?? 0,
        canInterrupt: live.activity === 'working',
        statusText: live.activity === 'waiting' ? 'Waiting for your confirmation' : 'Working in the terminal',
        ...(live.activity === 'idle' && { background: true as const }),
      });
    }
    return entries;
  },

  /**
   * Returns the active conversation feed in true global activity order.
   */
  listRecentSessions(limit: number, offset: number): RecentSessionsPage {
    const page = sessionsDb.getRecentSessionsPage(limit, offset);
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();
    const conversations = page.sessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        lastActivity: session.updated_at ?? session.created_at ?? null,
      };
    });

    return {
      conversations,
      total: page.total,
      hasMore: offset + conversations.length < page.total,
    };
  },

  /**
   * Resolves the provider-native session id a runtime needs for resume.
   *
   * Callers hand provider runtimes the stable app session id; the provider
   * CLIs/SDKs only understand their own native id, which lives on the session
   * row. Ids without a row are assumed to be provider-native already (direct
   * API callers that reference sessions the watcher has not indexed yet).
   */
  resolveProviderSessionId(sessionId: string | null | undefined): string | null {
    if (!sessionId) {
      return null;
    }

    const session = sessionsDb.getSessionById(sessionId);
    return session ? session.provider_session_id : sessionId;
  },

  /**
   * Normalizes one provider-native event into frontend session message events.
   */
  normalizeMessage(
    providerName: string,
    raw: unknown,
    sessionId: string | null,
  ): NormalizedMessage[] {
    return providerRegistry.resolveProvider(providerName).sessions.normalizeMessage(raw, sessionId);
  },

  /** Checks the LocalAgentLab allowlist for the session gateway. */
  async isPiProfile(model?: string): Promise<boolean> {
    if (!model) return false;
    const inventory = await inspectPi().catch(() => null);
    return inventory !== null && piCatalog(inventory).OPTIONS.some(option => option.value === model);
  },

  /**
   * Allocates a stable app-facing session id before any provider run happens.
   *
   * This is the entry point of the session gateway: the frontend calls this
   * (via `POST /api/providers/sessions`) when the user starts a brand-new
   * chat, navigates to the returned id immediately, and the id never changes
   * for the lifetime of the conversation. The provider-native id is mapped to
   * this row later, when the provider runtime announces it mid-run. Its title
   * comes directly from the first visible AgentHarbor message and is limited to
   * four whole words before any provider-owned storage exists. `trustFolder`
   * lets the session's first window answer Claude's folder-trust dialog: the
   * caller (`ah new --trust-folder`) has checked the project folder.
   */
  createAppSession(
    provider: LLMProvider,
    projectPath: string,
    initialMessage: string,
    options: { trustFolder?: boolean; model?: string } = {},
  ): CreateAppSessionResult {
    const normalizedProjectPath = projectPath.trim();
    if (!normalizedProjectPath) {
      throw new AppError('projectPath is required.', {
        code: 'PROJECT_PATH_REQUIRED',
        statusCode: 400,
      });
    }

    const sessionId = randomUUID();
    const sessionName = buildSessionNameFromMessage(initialMessage);
    const model = provider === 'pi' || (provider === 'claude' && options.model?.startsWith('local:')) ? options.model : undefined;
    sessionsDb.createAppSession(sessionId, provider, normalizedProjectPath, sessionName, model);
    if (provider === 'claude' && options.trustFolder) {
      trustFolderOnNextStart(sessionId);
    }

    return {
      sessionId,
      provider,
      projectPath: normalizedProjectPath,
      sessionName,
    };
  },

  /**
   * Branches a session into an independent one containing its conversation up
   * to `upToAnchorId` (the whole thing when omitted).
   *
   * The source is left completely untouched — this is the "try two approaches"
   * action, not a destructive one.
   */
  async forkSessionById(
    sessionId: string,
    options: { upToAnchorId?: string; title?: string } = {},
  ): Promise<CreateAppSessionResult> {
    const source = sessionsDb.getSessionById(sessionId);
    if (!source) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = source.provider as LLMProvider;
    const fork = providerRegistry.resolveProvider(provider).fork;
    if (!fork) {
      throw new AppError(`Sessions cannot be forked for provider "${provider}".`, {
        code: 'FORK_NOT_SUPPORTED',
        statusCode: 409,
      });
    }

    // A session that has never run has no transcript to copy, so there is
    // nothing a fork of it could resume from.
    if (!source.provider_session_id || !source.jsonl_path) {
      throw new AppError('This session has not produced a transcript yet.', {
        code: 'FORK_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }

    const sessionName = options.title?.trim()
      || `${source.custom_name?.trim() || 'Session'} (fork)`;

    const forked = await fork.forkSession({
      providerSessionId: source.provider_session_id,
      jsonlPath: source.jsonl_path,
      projectPath: source.project_path ?? '',
      upToAnchorId: options.upToAnchorId,
      title: sessionName,
    });

    const forkSessionId = randomUUID();
    sessionsDb.createForkedSession({
      sessionId: forkSessionId,
      provider,
      projectPath: source.project_path ?? '',
      customName: sessionName,
      providerSessionId: forked.providerSessionId,
      jsonlPath: forked.jsonlPath,
      forkedFromSessionId: sessionId,
      // A fork that silently dropped to the catalog default would answer
      // differently from the conversation it was branched from.
      model: source.model,
      effort: source.effort,
    });

    await broadcastSessionUpserted(forkSessionId);

    return {
      sessionId: forkSessionId,
      provider,
      projectPath: source.project_path ?? '',
      sessionName,
    };
  },

  /**
   * Resolves the provider-native id only for an explicit user copy action.
   * Normal session payloads continue to expose only the stable app id.
   */
  getProviderSessionId(sessionId: string): string {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (!session.provider_session_id) {
      throw new AppError('This session ID is not available yet.', {
        code: 'PROVIDER_SESSION_ID_NOT_AVAILABLE',
        statusCode: 409,
      });
    }

    return session.provider_session_id;
  },

  /**
   * Fetches persisted history by app session id.
   *
   * Provider and provider-specific lookup hints are resolved from the indexed
   * session metadata in the database. The provider adapter receives the
   * provider-native session id (the one written into transcripts on disk),
   * and every returned message is remapped back to the app session id so
   * provider ids never reach the frontend.
   */
  /**
   * Resolves where a conversation must resume from so that one already-sent
   * message, and everything after it, is replaced.
   *
   * Returns `null` when the provider cannot do this at all, which is how the
   * chat gateway knows to refuse the request rather than silently sending the
   * edit as a new message at the end of the conversation.
   */
  async resolveEditAnchor(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null } | null> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    if (!sessions.resolveEditAnchor) {
      return null;
    }

    return sessions.resolveEditAnchor(sessionId, anchorId);
  },

  /** Native Pi history export for the authenticated Providers route. Includes the session tree and state records. */
  getPiTranscript(sessionId: string): string {
    const session = sessionsDb.getSessionById(sessionId);
    if (session?.provider !== 'pi' || !session.jsonl_path) {
      throw new AppError('Pi session transcript not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    }
    return resolvePiTranscript(sessionId, session.jsonl_path);
  },

  async fetchHistory(
    sessionId: string,
    options: Pick<FetchHistoryOptions, 'limit' | 'offset'> = {},
  ): Promise<FetchHistoryResult> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    // App-created sessions that never produced a provider transcript yet
    // (e.g. first message still streaming) simply have no history.
    if (!session.provider_session_id) {
      return {
        messages: [],
        total: 0,
        hasMore: false,
        offset: options.offset ?? 0,
        limit: options.limit ?? null,
      };
    }

    const provider = session.provider as LLMProvider;
    const providerSessions = providerRegistry.resolveProvider(provider).sessions;
    const providerSessionId = session.provider_session_id;
    const projectPath = session.project_path ?? '';
    const requestedLimit = options.limit ?? null;
    const requestedOffset = options.offset ?? 0;

    // The Claude history reader parses `jsonl_path` itself, so a page can be
    // sliced from the stat-validated full-transcript cache instead of
    // re-parsing the whole file per request.
    let transcriptPath = session.jsonl_path;
    if (transcriptPath) {
      const recovered = await recoverSessionTranscript(transcriptPath);
      if (provider === 'codex' && recovered && recovered !== transcriptPath) {
        await providerRegistry.resolveProvider('codex').sessionSynchronizer.synchronizeFile(recovered);
        transcriptPath = recovered;
      }
    }
    const fullHistory = await sessionHistoryCache.getFullHistory({
      sessionId,
      transcriptPath,
      liveRunStartedAt: provider === 'claude' ? getLiveProcessStartTime(providerSessionId) : null,
      loadFull: () => providerSessions.fetchHistory(sessionId, {
        limit: null,
        offset: 0,
        projectPath,
        providerSessionId,
      }),
    });

    let result: FetchHistoryResult;
    if (fullHistory) {
      // Providers slice with this same helper, so a cached page is identical
      // to what a direct `(limit, offset)` read would have returned.
      const { page, hasMore } = sliceTailPage(fullHistory.messages, requestedLimit, Math.max(0, requestedOffset));
      result = {
        ...fullHistory,
        messages: page,
        hasMore,
        offset: requestedOffset,
        limit: requestedLimit,
      };
    } else {
      result = await providerSessions.fetchHistory(sessionId, {
        limit: requestedLimit,
        offset: requestedOffset,
        projectPath,
        providerSessionId,
      });
    }

    const { codexQuestionMessages, ...historyPage } = result;
    return {
      ...historyPage,
      ...(codexQuestionMessages && requestedOffset === 0
        ? { codexQuestionMessages: codexQuestionMessages.map((message) => ({ ...message, sessionId })) } : {}),
      messages: result.messages.map((message) => ({
        ...message,
        sessionId,
      })),
    };
  },

  /**
   * Reads what one agent of a workflow run did, for the card that opened it.
   *
   * Not found covers both a provider that spawns no workflow agents and a run
   * that left no transcript for this agent: either way there is nothing to
   * show, and the card says so in one line.
   */
  async listSubagents(sessionId: string): Promise<SessionSubagent[]> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    }
    return (await providerRegistry.resolveProvider(session.provider as LLMProvider).sessions.listSubagents?.(sessionId)) ?? [];
  },

  async readSubagentActivity(sessionId: string, agentId: string): Promise<WorkflowAgentActivity> {
    const session = sessionsDb.getSessionById(sessionId);
    const activity = session
      ? await providerRegistry.resolveProvider(session.provider as LLMProvider).sessions.readSubagentActivity?.(sessionId, agentId)
      : null;
    if (!activity) {
      throw new AppError(`Subagent "${agentId}" was not found.`, { code: 'SUBAGENT_NOT_FOUND', statusCode: 404 });
    }
    return activity;
  },

  /**
   * The commands a Claude session backgrounded (`run_in_background`), the
   * still-running ones first, then the most recent finished ones.
   */
  async listBackgroundCommands(sessionId: string): Promise<SessionBackgroundCommand[]> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    }
    if (session.provider === 'opencode') {
      return (await openCodeTerminal.listWork(sessionId)).filter(task => task.kind === 'shell').map(task => ({
        taskId: task.id, toolUseId: task.toolUseId ?? task.id, status: 'running', command: task.title,
        startedAt: task.startedAt ?? Date.now(), canStop: task.canStop,
      }));
    }
    if (session.provider !== 'claude' || !session.jsonl_path || !session.provider_session_id) {
      return [];
    }
    const holders = (await readClaudeProcesses()).filter((claude) => claude.providerSessionId === session.provider_session_id);
    const liveRunStartedAt = holders.length > 0
      ? Math.min(...holders.map((holder) => holder.startedAt ?? Number.POSITIVE_INFINITY))
      : null;
    const commands = await listBackgroundCommands(
      session.jsonl_path,
      session.provider_session_id,
      liveRunStartedAt !== null && Number.isFinite(liveRunStartedAt) ? liveRunStartedAt : null,
    );
    const newestFirst = [...commands].reverse();
    return [
      ...newestFirst.filter((command) => command.status === 'running'),
      ...newestFirst.filter((command) => command.status !== 'running').slice(0, MAX_FINISHED_BACKGROUND_COMMANDS),
    ];
  },

  /** The end of what one backgrounded command has written so far. */
  async readBackgroundCommandOutput(sessionId: string, taskId: string): Promise<BackgroundCommandOutput> {
    const command = (await sessionsService.listBackgroundCommands(sessionId)).find((candidate) => candidate.taskId === taskId);
    if (!command?.outputFile) {
      throw new AppError(`Background command "${taskId}" was not found.`, { code: 'BACKGROUND_COMMAND_NOT_FOUND', statusCode: 404 });
    }
    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(toLocalPath(command.outputFile), 'r');
    } catch {
      return { text: '', truncated: false };
    }
    try {
      const { size } = await handle.stat();
      const start = Math.max(0, size - BACKGROUND_OUTPUT_TAIL_BYTES);
      const buffer = Buffer.alloc(size - start);
      await handle.read(buffer, 0, buffer.length, start);
      const text = buffer.toString('utf8');
      // A tail that starts mid-line (or mid-character) starts at the next full line instead.
      return start > 0 ? { text: text.slice(text.indexOf('\n') + 1), truncated: true } : { text, truncated: false };
    } finally {
      await handle.close();
    }
  },

  async readWorkflowAgentActivity(sessionId: string, runId: string, agentId: string): Promise<WorkflowAgentActivity> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    const activity = await sessions.readWorkflowAgentActivity?.(sessionId, runId, agentId);
    if (!activity) {
      throw new AppError(`Workflow agent "${agentId}" was not found.`, {
        code: 'WORKFLOW_AGENT_NOT_FOUND',
        statusCode: 404,
      });
    }

    return activity;
  },

  /**
   * Resolves one session (by app id, falling back to the provider-native id)
   * to its metadata plus the owning project.
   *
   * This backs deep links like `/session/:sessionId`: the frontend's paginated
   * project payloads only carry each project's first session page, so a
   * session opened directly by URL may not be present client-side at all —
   * this lookup is the authoritative way to learn which project owns it.
   */
  getSessionDetailsById(sessionId: string): SessionDetails {
    const session =
      sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const projectPath = session.project_path?.trim() ? session.project_path : null;
    const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;

    return {
      sessionId: session.session_id,
      provider: session.provider as LLMProvider,
      summary: session.custom_name?.trim() || '',
      createdAt: session.created_at ?? null,
      updatedAt: session.updated_at ?? null,
      lastActivity: session.updated_at ?? session.created_at ?? null,
      isArchived: Boolean(session.isArchived),
      project: project && projectPath
        ? {
            projectId: project.project_id,
            path: projectPath,
            fullPath: projectPath,
            displayName: resolveProjectDisplayName(projectPath, project.custom_project_name),
            isStarred: Boolean(project.isStarred),
            isArchived: Boolean(project.isArchived),
          }
        : null,
    };
  },

  /**
   * Returns archived sessions with enough project metadata for the sidebar to
   * group, filter, open, and restore them without a per-row follow-up query.
   */
  listArchivedSessions(): ArchivedSessionListItem[] {
    const archivedSessions = sessionsDb.getArchivedSessions();
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();

    return archivedSessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectPath,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        createdAt: session.created_at ?? null,
        updatedAt: session.updated_at ?? null,
        lastActivity: session.updated_at ?? session.created_at ?? null,
        isProjectArchived: Boolean(project?.isArchived),
      };
    });
  },

  /**
   * Archives or permanently deletes one persisted session row by id.
   *
   * Soft-delete mirrors the project behavior by toggling `isArchived` so the
   * row disappears from active lists but remains restorable. Force-delete
   * optionally removes the transcript file before deleting the database row.
   */
  async deleteOrArchiveSessionById(
    sessionId: string,
    options: {
      force?: boolean;
      deletedFromDisk?: boolean;
    } = {},
  ): Promise<{ sessionId: string; action: 'archived' | 'deleted'; deletedFromDisk: boolean }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (!options.force) {
      if (session.provider === 'opencode') openCodeDb.setLocalArchive(sessionId, true);
      sessionsDb.updateSessionIsArchived(sessionId, true);
      return {
        sessionId,
        action: 'archived',
        deletedFromDisk: false,
      };
    }

    if (session.provider === 'opencode') {
      await openCodeTerminal.close(sessionId);
      openCodeDb.suppressAndDelete(sessionId);
      return { sessionId, action: 'deleted', deletedFromDisk: false };
    }
    let removedFromDisk = false;
    if (session.provider === 'pi') {
      throw new AppError('Pi session archives are retained. Archive the session to hide it.', { code: 'PI_ARCHIVE_RETAINED', statusCode: 409 });
    }

    if (options.deletedFromDisk) {
      // Every file the conversation has lived in, not just the one the row
      // points at now: editing a message on a provider that rewinds by
      // branching moves the session onto a copy and leaves the earlier
      // transcript behind. Deleting only the current one would leave the
      // replaced turns on disk, and unreachable through the app.
      const transcripts = [
        ...(session.jsonl_path ? [session.jsonl_path] : []),
        ...sessionsDb.getSupersededTranscriptPaths(sessionId),
      ];
      for (const transcript of transcripts) {
        removedFromDisk = (await removeSessionTranscript(transcript)) || removedFromDisk;
      }
    }

    sessionsDb.clearSupersededProviderSessions(sessionId);
    const deleted = sessionsDb.deleteSessionById(sessionId);
    if (!deleted) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    return {
      sessionId,
      action: 'deleted',
      deletedFromDisk: removedFromDisk,
    };
  },

  /**
   * Indexed agents with a live provider process, including ones running outside tmux.
   */
  async listAgentWindows(): Promise<LiveAgent[]> {
    const [panes, statuses, codexThreads] = await Promise.all([
      paneRegistry.refresh(), readClaudeStatuses(), listCodexLiveThreads(),
    ]);
    const describe = (providerSessionId: string) => {
      const session = sessionsDb.getSessionByProviderSessionId(providerSessionId);
      return session
        ? { sessionId: session.session_id, provider: session.provider as LLMProvider, title: session.custom_name, projectPath: session.project_path }
        : null;
    };

    const agents: LiveAgent[] = [];
    const sessionsInTmux = new Set<string>();
    for (const pane of panes) {
      const known = pane.providerSessionId ? describe(pane.providerSessionId) : null;
      if (known?.provider !== 'claude' || !pane.providerSessionId) {
        continue;
      }
      sessionsInTmux.add(pane.providerSessionId);
      const status = statuses.get(pane.providerSessionId);
      agents.push({
        ...known,
        providerSessionId: pane.providerSessionId,
        location: 'tmux',
        windowName: pane.pane.windowName,
        pid: null,
        activity: status?.activity ?? 'idle',
        duplicateProcesses: (status?.processCount ?? 1) > 1,
      });
    }
    for (const status of statuses.values()) {
      const known = sessionsInTmux.has(status.providerSessionId) ? null : describe(status.providerSessionId);
      if (!known) {
        continue;
      }
      agents.push({
        ...known,
        providerSessionId: status.providerSessionId,
        location: status.windowsPid ? 'windows' : 'elsewhere',
        windowName: null,
        pid: status.pid,
        activity: status.activity,
        duplicateProcesses: status.processCount > 1,
      });
    }
    for (const thread of codexThreads) {
      const known = describe(thread.providerSessionId);
      if (known?.provider !== 'codex') continue;
      const activity = thread.activity === 'working' ? 'busy' : thread.activity;
      agents.push({
        ...known, providerSessionId: thread.providerSessionId,
        location: thread.pane ? 'tmux' : 'elsewhere', windowName: thread.pane?.windowName ?? null,
        pid: null, activity, duplicateProcesses: false,
        ...(thread.pendingQuestionCount ? { pendingQuestionCount: thread.pendingQuestionCount } : {}),
      });
    }
    for (const { session, holder, activity, nativeId } of await openCodeTerminal.list()) {
      agents.push({ sessionId: session.session_id, provider: 'opencode', providerSessionId: nativeId ?? '',
        projectPath: session.project_path, title: session.custom_name, location: 'tmux', windowName: holder.pane.windowName,
        pid: holder.pane.panePid, activity: activity === 'active' ? 'busy' : activity, duplicateProcesses: false });
    }
    for (const live of await listAntigravityLiveSessions()) {
      const session = sessionsDb.getSessionById(live.appSessionId)
        ?? (live.providerSessionId ? sessionsDb.getSessionByProviderSessionId(live.providerSessionId) : null);
      if (!session) continue;
      agents.push({
        sessionId: session.session_id,
        provider: 'antigravity',
        providerSessionId: live.providerSessionId ?? '',
        projectPath: session.project_path,
        title: session.custom_name,
        location: 'tmux',
        windowName: live.pane.windowName,
        pid: live.pane.panePid,
        activity: live.activity === 'working' ? 'busy' : live.activity,
        duplicateProcesses: false,
      });
    }
    for (const { session, pane, activity } of await piTerminal.list()) {
      agents.push({
        sessionId: session.session_id, provider: 'pi', providerSessionId: session.provider_session_id ?? '',
        projectPath: session.project_path, title: session.custom_name, location: 'tmux',
        windowName: pane.windowName, pid: pane.panePid, activity: activity === 'active' ? 'busy' : activity ?? 'unknown',
        duplicateProcesses: false,
      });
    }
    return agents;
  },

  /**
   * `/clear` in the session's window. The conversation that follows gets its
   * own session row (keyed by Claude's new session id, like any indexed one),
   * which is returned so the chat can switch to it; the old one stays as it was.
   */
  async clearAgentConversation(sessionId: string): Promise<{ sessionId: string }> {
    const current = sessionsDb.getSessionById(sessionId);
    if (!current) {
      throw new AppError(`Session "${sessionId}" was not found.`, { code: 'SESSION_NOT_FOUND', statusCode: 404 });
    }
    let pane;
    try {
      if (current.provider === 'opencode') throw new AgentWindowError('Start a new OpenCode session to retain this conversation.');
      if (current.provider === 'antigravity') throw new AgentWindowError('Start a new Antigravity session to keep this conversation in history.');
      if (current.provider === 'pi') {
        const newId = await piTerminal.newConversation(sessionId);
        await broadcastSessionUpserted(newId);
        return { sessionId: newId };
      }
      if (current.provider === 'codex') {
        throw new AgentWindowError('Start a new Codex session to keep this conversation in history.');
      }
      pane = await clearAgentConversation(sessionId);
    } catch (error) {
      if (error instanceof AgentWindowError) {
        throw new AppError(error.message, { code: 'AGENT_CLEAR_FAILED', statusCode: 409 });
      }
      throw error;
    }
    const newProviderSessionId = pane.providerSessionId as string;
    const newSessionId = sessionsDb.createSession(
      newProviderSessionId,
      'claude',
      current.project_path ?? pane.cwd,
      undefined,
      undefined,
      undefined,
      pane.transcriptPath,
    );
    if (current.model?.startsWith('local:')) {
      sessionsDb.setSessionModel(newSessionId, current.model);
      if (current.effort) sessionsDb.setSessionEffort(newSessionId, current.effort);
    }
    await broadcastSessionUpserted(newSessionId);
    return { sessionId: newSessionId };
  },

  /** Ends the session's Claude wherever it runs (see closeAgentWindow); busy elsewhere needs force. */
  async closeAgent(sessionId: string, options: { force?: boolean } = {}): Promise<boolean> {
    try {
      if (sessionsDb.getSessionById(sessionId)?.provider === 'opencode') return await openCodeTerminal.close(sessionId);
      if (sessionsDb.getSessionById(sessionId)?.provider === 'antigravity') return await closeAntigravityWindow(sessionId);
      if (sessionsDb.getSessionById(sessionId)?.provider === 'pi') return await piTerminal.close(sessionId);
      if (sessionsDb.getSessionById(sessionId)?.provider === 'codex') return await closeCodexWindow(sessionId);
      return await closeAgentWindow(sessionId, options);
    } catch (error) {
      if (error instanceof AgentBusyElsewhereError) {
        throw new AppError(error.message, {
          code: 'AGENT_BUSY_ELSEWHERE',
          statusCode: 409,
          details: { pid: error.holder.pid, status: error.holder.status, since: error.holder.statusSince },
        });
      }
      throw error;
    }
  },

  /** Moves a session Claude runs in another terminal into tmux (see moveSessionToTmux). */
  async moveAgentToTmux(sessionId: string, options: { force?: boolean } = {}): Promise<{ sessionId: string; windowName: string }> {
    try {
      const provider = sessionsDb.getSessionById(sessionId)?.provider;
      if (provider === 'pi') return { sessionId, windowName: (await piTerminal.ensure(sessionId)).windowName };
      const pane = provider === 'opencode' ? await openCodeTerminal.ensure(sessionId)
        : provider === 'antigravity' ? await ensureAntigravityWindow(sessionId)
        : provider === 'codex' ? await ensureCodexWindow(sessionId)
        : await moveSessionToTmux(sessionId, options);
      return { sessionId, windowName: pane.pane.windowName };
    } catch (error) {
      if (error instanceof AgentBusyElsewhereError) {
        throw new AppError(error.message, {
          code: 'AGENT_BUSY_ELSEWHERE',
          statusCode: 409,
          details: { pid: error.holder.pid, status: error.holder.status, since: error.holder.statusSince },
        });
      }
      if (error instanceof AgentWindowError) {
        throw new AppError(error.message, { code: 'AGENT_MOVE_FAILED', statusCode: 409 });
      }
      throw error;
    }
  },

  /** Starts (or finds) the session's Claude window: `claude --resume` in its project directory. */
  async openAgentWindow(sessionId: string): Promise<{ sessionId: string; windowName: string }> {
    try {
      const provider = sessionsDb.getSessionById(sessionId)?.provider;
      if (provider === 'pi') return { sessionId, windowName: (await piTerminal.ensure(sessionId)).windowName };
      const pane = provider === 'opencode' ? await openCodeTerminal.ensure(sessionId)
        : provider === 'antigravity' ? await ensureAntigravityWindow(sessionId)
        : provider === 'codex' ? await ensureCodexWindow(sessionId)
        : await ensureAgentWindow(sessionId);
      return { sessionId, windowName: pane.pane.windowName };
    } catch (error) {
      if (error instanceof AgentWindowError) {
        throw new AppError(error.message, { code: 'AGENT_WINDOW_FAILED', statusCode: 409 });
      }
      throw error;
    }
  },

  /**
   * Restores one archived session back into the active sidebar lists.
   */
  async restoreSessionById(sessionId: string): Promise<{ sessionId: string; isArchived: false }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (session.provider === 'opencode') {
      const database = openCodeDb.databaseFor(sessionId);
      if (database && session.provider_session_id && openCodeDb.source(database, session.provider_session_id)?.native_archived) {
        throw new AppError('Restore this conversation in OpenCode first.', { code: 'OPENCODE_NATIVELY_ARCHIVED', statusCode: 409 });
      }
      openCodeDb.setLocalArchive(sessionId, false);
    }
    if (session.provider === 'codex' && session.provider_session_id && session.jsonl_path) {
      const source = await recoverSessionTranscript(session.jsonl_path);
      if (source && isArchivedCodexRollout(source)) {
        const cli = getCodexCliConfig();
        await promisify(execFile)(cli.executable, ['--no-daemon', 'unarchive', '--', session.provider_session_id], {
          env: cli.env, windowsHide: true, timeout: 30_000,
        });
        const active = await recoverSessionTranscript(source);
        if (!active || isArchivedCodexRollout(active)) throw new Error('Codex did not restore the archived rollout.');
        await providerRegistry.resolveProvider('codex').sessionSynchronizer.synchronizeFile(active);
      }
    }
    sessionsDb.updateSessionIsArchived(sessionId, false);
    return { sessionId, isArchived: false };
  },

  /**
   * Renames one session by id without requiring the caller to pass provider.
   */
  renameSessionById(sessionId: string, summary: string): { sessionId: string; summary: string } {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionCustomName(sessionId, summary);
    return { sessionId, summary };
  },
};
