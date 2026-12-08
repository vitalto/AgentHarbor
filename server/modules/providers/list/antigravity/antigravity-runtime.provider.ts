import { setTimeout as delay } from 'node:timers/promises';

import { sessionsDb } from '@/modules/database/index.js';
import { notifyRunFailed, notifyRunStopped } from '@/modules/notifications/index.js';
import { resolveAntigravityTranscriptPath } from '@/modules/providers/list/antigravity/antigravity-session-store.js';
import {
  applyAntigravitySelection,
  createTranscriptTail,
  deriveAntigravityActivity,
  ensureAntigravityWindow,
  findAntigravityWindow,
  getAntigravityCliConfig,
  interruptAntigravityTurn,
  parseAntigravityTuiPrompt,
  readAntigravityTelemetry,
  readAntigravityTelemetryTokenUsage,
  stageAttachmentForClaude,
  tmuxService,
  typeAntigravityInput,
  type AntigravityLiveWindow,
} from '@/modules/tmux/index.js';
import {
  createCompleteMessage,
  createNormalizedMessage,
  normalizeAttachmentDescriptors,
  readObjectRecord,
} from '@/shared/index.js';
import type { IProviderRuntime } from '@/shared/interfaces.js';
import type { AnyRecord, BackgroundTaskSummary, LLMProvider, ProviderRuntimeContext, ProviderRuntimeWriter } from '@/shared/types.js';

const PROVIDER: LLMProvider = 'antigravity';
const TURN_START_SILENCE_MS = 25_000;
const POLL_MS = 250;

type TurnState = {
  live: Promise<AntigravityLiveWindow | null>;
  startup: AbortController;
  submitted: boolean;
  interrupted: boolean;
};

type Viewer = { readyState: number; send(data: string): void };
type WatchEntry = { viewers: Set<Viewer>; lastPromptFrame?: string; lastSubagentKey?: string };

const activeTurns = new Map<string, TurnState>();
const watches = new Map<string, WatchEntry>();

async function stageAttachments(options: AnyRecord): Promise<string[]> {
  const { pathConfig } = getAntigravityCliConfig();
  const files = normalizeAttachmentDescriptors(options.files);
  const images = normalizeAttachmentDescriptors(options.images);
  const all = [...files, ...images];
  return Promise.all(all.map((item) => stageAttachmentForClaude(item.path, pathConfig)));
}

function broadcastPrompt(sessionId: string, prompt: ReturnType<typeof parseAntigravityTuiPrompt>) {
  const watch = watches.get(sessionId);
  if (!watch) return;
  const frame = JSON.stringify(
    prompt
      ? { kind: 'tui_prompt', sessionId, prompt }
      : { kind: 'tui_prompt_cleared', sessionId },
  );
  if (watch.lastPromptFrame === frame) return;
  watch.lastPromptFrame = frame;
  for (const viewer of watch.viewers) {
    if (viewer.readyState === 1) viewer.send(frame);
  }
}

function broadcastSubagentsIfChanged(sessionId: string, subagents: Array<{ name?: string; status?: string }> | undefined) {
  const watch = watches.get(sessionId);
  if (!watch) return;
  const key = (subagents ?? []).map((s) => `${s.name ?? ''}:${s.status ?? ''}`).sort().join(',');
  if (key === watch.lastSubagentKey) return;
  watch.lastSubagentKey = key;
  if (!key) return;
  const frame = JSON.stringify({ kind: 'subagents_updated', sessionId });
  for (const viewer of watch.viewers) {
    if (viewer.readyState === 1) viewer.send(frame);
  }
}

async function runWatchLoop(sessionId: string, entry: WatchEntry) {
  while (entry.viewers.size > 0 && watches.get(sessionId) === entry) {
    try {
      const live = await findAntigravityWindow(sessionId);
      if (live) {
        const telemetry = await readAntigravityTelemetry(live.telemetryPath) ?? live.telemetry;
        broadcastSubagentsIfChanged(sessionId, telemetry?.subagents);
        const activity = deriveAntigravityActivity(telemetry);
        if (activity === 'waiting') {
          const screenLines = await tmuxService.capturePane(live.pane.paneId).catch(() => [] as string[]);
          broadcastPrompt(sessionId, parseAntigravityTuiPrompt(screenLines.join('\n'), telemetry));
        } else {
          broadcastPrompt(sessionId, null);
        }
      } else {
        broadcastPrompt(sessionId, null);
      }
    } catch {
      // Keep watch loop alive across transient tmux read errors.
    }
    await delay(500);
  }
}

/**
 * WebSocket monitor hooks for observing Antigravity panes (TUI prompts and subagent updates).
 * Used by `server/index.ts`.
 */
export const antigravityMonitor = {
  watch(sessionId: string, socket: Viewer) {
    let entry = watches.get(sessionId);
    if (!entry) {
      entry = { viewers: new Set() };
      watches.set(sessionId, entry);
      void runWatchLoop(sessionId, entry);
    }
    entry.viewers.add(socket);
  },

  unwatchSocket(socket: Viewer) {
    for (const [sessionId, entry] of watches.entries()) {
      entry.viewers.delete(socket);
      if (entry.viewers.size === 0) {
        watches.delete(sessionId);
      }
    }
  },
};

/**
 * Sends a follow-up message into an already-running Antigravity pane (queuing in the TUI).
 * Used by `chat-websocket.service.ts` when a user sends while a turn is busy.
 */
export async function steerAntigravityTurn(sessionId: string, command: string, options: AnyRecord): Promise<boolean> {
  const turn = activeTurns.get(sessionId);
  if (!turn) return false;
  const live = await turn.live;
  if (!live || turn.interrupted) return false;
  const attachments = await stageAttachments(options);
  await typeAntigravityInput(live.pane.paneId, command, attachments);
  return true;
}

/**
 * Live runtime adapter driving Antigravity CLI inside a managed tmux pane.
 * Used by `AntigravityProvider` via `providerRegistry`.
 */
export const antigravityRuntime: IProviderRuntime = {
  async run(
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
    context: ProviderRuntimeContext,
  ): Promise<void> {
    const appId = options.sessionId;
    if (!appId || activeTurns.has(appId)) {
      throw new Error('An Antigravity turn requires an available session.');
    }

    const emit = (message: unknown) => writer.send(writer.isWebSocketWriter ? message : JSON.stringify(message));
    const note = (kind: 'error' | 'status', fields: AnyRecord) => emit(
      createNormalizedMessage({ sessionId: appId, provider: PROVIDER, kind, ...fields }),
    );

    let resolveLive!: (live: AntigravityLiveWindow | null) => void;
    const turn: TurnState = {
      live: new Promise((resolve) => { resolveLive = resolve; }),
      startup: new AbortController(),
      submitted: false,
      interrupted: false,
    };
    activeTurns.set(appId, turn);

    try {
      const model = await context.resolveResumeModel(appId, options.model);
      const session = sessionsDb.getSessionById(appId);
      const effort = options.effort || session?.effort || undefined;
      const live = await ensureAntigravityWindow(appId, {
        model: model || undefined,
        effort,
        permissionMode: options.permissionMode,
      });

      if (live.providerSessionId) {
        writer.setSessionId?.(live.providerSessionId);
        if (!session?.provider_session_id) {
          sessionsDb.assignProviderSessionId(appId, live.providerSessionId);
        }
      }

      if (live.activity === 'idle') {
        await applyAntigravitySelection(live, model || undefined, effort);
      }

      let nativeId = live.providerSessionId;
      let transcriptPath = nativeId ? resolveAntigravityTranscriptPath(nativeId) : null;
      let tail = transcriptPath ? createTranscriptTail(transcriptPath) : null;
      await tail?.poll();

      const attachments = await stageAttachments(options);
      await typeAntigravityInput(live.pane.paneId, command, attachments, { signal: turn.startup.signal });
      turn.submitted = true;
      options.onInputSubmitted?.();
      resolveLive(live);

      const localCommand = command.trimStart().startsWith('/');
      let sawWorking = false;
      let waitingNotified = false;
      let lastActivityAt = Date.now();
      let lastTokenKey = '';
      let aborted = false;

      for (;;) {
        if (turn.interrupted) {
          aborted = true;
          break;
        }

        const telemetry = await readAntigravityTelemetry(live.telemetryPath);
        if (telemetry?.conversation_id && telemetry.conversation_id !== nativeId) {
          nativeId = telemetry.conversation_id;
          writer.setSessionId?.(nativeId);
          const currentRow = sessionsDb.getSessionById(appId);
          if (currentRow && !currentRow.provider_session_id) {
            sessionsDb.assignProviderSessionId(appId, nativeId);
          }
        }

        if (!tail && nativeId) {
          transcriptPath = resolveAntigravityTranscriptPath(nativeId);
          if (transcriptPath) {
            tail = createTranscriptTail(transcriptPath, 0);
          }
        }

        const batch = await tail?.poll();
        for (const raw of batch?.rows ?? []) {
          const entry = readObjectRecord(raw);
          if (!entry) continue;
          lastActivityAt = Date.now();
          for (const msg of context.normalizeMessage(entry, appId)) {
            emit(msg);
          }
        }

        const usage = readAntigravityTelemetryTokenUsage(telemetry);
        if (usage) {
          const tokenKey = `${usage.used}/${usage.total}`;
          if (tokenKey !== lastTokenKey) {
            lastTokenKey = tokenKey;
            note('status', { text: 'token_budget', tokenBudget: usage });
          }
        }

        broadcastSubagentsIfChanged(appId, telemetry?.subagents);

        const activity = deriveAntigravityActivity(telemetry);
        if (activity === 'working') {
          sawWorking = true;
          lastActivityAt = Date.now();
          if (waitingNotified) {
            waitingNotified = false;
            broadcastPrompt(appId, null);
            note('status', { text: 'Working', canInterrupt: true });
          }
        } else if (activity === 'waiting') {
          sawWorking = true;
          lastActivityAt = Date.now();
          const screenLines = await tmuxService.capturePane(live.pane.paneId).catch(() => [] as string[]);
          broadcastPrompt(appId, parseAntigravityTuiPrompt(screenLines.join('\n'), telemetry));
          if (!waitingNotified) {
            waitingNotified = true;
            note('status', { text: 'Antigravity is waiting for your confirmation.', canInterrupt: true });
          }
        } else if (activity === 'idle') {
          if (waitingNotified) {
            waitingNotified = false;
            broadcastPrompt(appId, null);
          }
          if (sawWorking) {
            // Drain any final transcript rows written as the turn settled.
            const finalBatch = await tail?.poll();
            for (const raw of finalBatch?.rows ?? []) {
              const entry = readObjectRecord(raw);
              if (!entry) continue;
              for (const msg of context.normalizeMessage(entry, appId)) {
                emit(msg);
              }
            }
            break;
          }
          if (localCommand && Date.now() - lastActivityAt > 1500) {
            break;
          }
        }

        if (!sawWorking && Date.now() - lastActivityAt > TURN_START_SILENCE_MS) {
          break;
        }

        await delay(POLL_MS);
      }

      const notification = {
        userId: writer.userId ?? null,
        provider: PROVIDER,
        sessionId: appId,
        sessionName: options.sessionSummary,
      };
      if (aborted) {
        notifyRunStopped(notification);
      }
      emit(createCompleteMessage({ sessionId: appId, provider: PROVIDER, exitCode: aborted ? 1 : 0, aborted }));
    } catch (error) {
      resolveLive(null);
      const message = error instanceof Error ? error.message : String(error);
      notifyRunFailed({
        userId: writer.userId ?? null,
        provider: PROVIDER,
        sessionId: appId,
        sessionName: options.sessionSummary,
        error: message,
      });
      note('error', { text: message, content: message });
      emit(createCompleteMessage({ sessionId: appId, provider: PROVIDER, exitCode: 1 }));
      throw error;
    } finally {
      if (activeTurns.get(appId) === turn) {
        activeTurns.delete(appId);
      }
    }
  },

  async abort(sessionId: string): Promise<boolean> {
    const pending = activeTurns.get(sessionId);
    if (pending) {
      pending.interrupted = true;
      if (!pending.submitted) {
        pending.startup.abort();
      }
    }
    return interruptAntigravityTurn(sessionId);
  },

  listBackgroundWork(): Array<{ sessionId: string; tasks: BackgroundTaskSummary[] }> {
    return [];
  },
};
