import path from 'node:path';

import { newestWrite } from '@/modules/tmux/agent-activity.js';
import { getAgentConfig } from '@/modules/tmux/agent-config.js';
import { isAwaitingApiErrorRetry } from '@/modules/tmux/api-error-retry.service.js';
import { readClaudeProcesses, type ClaudeProcess } from '@/modules/tmux/claude-status.js';
import {
  closeAntigravityWindow,
  listAntigravityLiveSessions,
} from '@/modules/tmux/antigravity-windows.service.js';
import {
  deriveAntigravityActivity,
  isWritingAntigravityInput,
  readAntigravityTelemetry,
} from '@/modules/tmux/antigravity-tui.js';
import { isWritingCodexInput, readCodexScreen } from '@/modules/tmux/codex-tui.js';
import { listCodexLiveThreads } from '@/modules/tmux/codex-windows.service.js';
import { paneRegistry, type PaneSession } from '@/modules/tmux/pane-registry.service.js';
import { tmuxService } from '@/modules/tmux/tmux.service.js';
import { readLastTranscriptEntryTime } from '@/shared/utils.js';

// Short against the limit (minutes, user-set), so a window closes close to the time the user chose.
const SWEEP_INTERVAL_MS = 60_000;

export type IdleAgentFacts = {
  /** Claude's own status for the window's session, if it wrote one. */
  status: Pick<ClaudeProcess, 'activity' | 'status' | 'statusSince'> | null;
  /** Newest timed transcript entry or subagent transcript write (epoch ms). */
  lastWriteAt: number | null;
  /** Attached clients showing this window (browser terminals, the phone on main). */
  viewers: number;
  now: number;
  idleLimitMs: number;
};

/**
 * Whether an agent window has sat unused long enough to close. Closing ends
 * the Claude process only; the conversation is resumed on the next message.
 * Anything still going on keeps it: a turn, a menu waiting for an answer, a
 * background command (`shell`) or subagent, or someone looking at the window.
 */
export function shouldCloseIdleAgent(facts: IdleAgentFacts): boolean {
  if (facts.viewers > 0) {
    return false;
  }
  if (facts.status && (facts.status.activity !== 'idle' || facts.status.status === 'shell')) {
    return false;
  }
  const lastActiveAt = Math.max(facts.lastWriteAt ?? 0, facts.status?.statusSince ?? 0);
  return lastActiveAt > 0 && facts.now - lastActiveAt >= facts.idleLimitMs;
}

async function lastWriteOf(pane: PaneSession): Promise<number | null> {
  if (!pane.transcriptPath || !pane.providerSessionId) {
    return null;
  }
  const subagentsDirectory = path.join(path.dirname(pane.transcriptPath), pane.providerSessionId, 'subagents');
  // Not the transcript's mtime: Claude rewrites its metadata block hourly, which would keep every window alive.
  const lastEntryTime = readLastTranscriptEntryTime(pane.transcriptPath).then((time) => time?.getTime() ?? null);
  const writes = await Promise.all([lastEntryTime, newestWrite(subagentsDirectory)]);
  const known = writes.filter((write): write is number => write !== null);
  return known.length > 0 ? Math.max(...known) : null;
}

// A newly attached terminal can resume a thread whose last turn was days ago.
let codexIdleSince = new Map<string, number>();
let antigravityIdleSince = new Map<string, number>();

/** Closes AgentHarbor terminal windows after the configured idle interval (0 disables). */
export async function sweepIdleAgents(listCodexThreads = listCodexLiveThreads, isCodexRunActive: (providerSessionId: string) => boolean = () => false): Promise<string[]> {
  const idleLimitMs = getAgentConfig().idleCloseMinutes * 60_000;
  if (idleLimitMs <= 0) {
    codexIdleSince.clear();
    antigravityIdleSince.clear();
    return [];
  }
  const [panes, processes] = await Promise.all([paneRegistry.refresh(), readClaudeProcesses()]);
  const closed: string[] = [];
  for (const pane of panes) {
    // Its retry types into this window, possibly long after the error if the network stays down.
    if (!pane.registered || !pane.providerSessionId || isAwaitingApiErrorRetry(pane.providerSessionId)) {
      continue;
    }
    const status = processes
      .filter((claude) => claude.providerSessionId === pane.providerSessionId)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
    const facts: IdleAgentFacts = {
      status,
      lastWriteAt: await lastWriteOf(pane),
      viewers: await tmuxService.countViewers(pane.pane.windowId),
      now: Date.now(),
      idleLimitMs,
    };
    if (shouldCloseIdleAgent(facts)) {
      await tmuxService.killWindow(pane.pane.windowId).catch(() => undefined);
      closed.push(pane.pane.windowName);
    }
  }
  const nextIdleSince = new Map<string, number>();
  for (const { pane, providerSessionId, activity, updatedAt, backgroundTerminalCount, pendingQuestionCount } of await listCodexThreads()) {
    if (!pane || activity !== 'idle' || !updatedAt || backgroundTerminalCount || pendingQuestionCount
      || isAwaitingApiErrorRetry(providerSessionId) || isCodexRunActive(providerSessionId)) continue;
    const threadPane = `${pane.paneId}:${providerSessionId}`;
    const idleSince = Math.max(updatedAt, codexIdleSince.get(threadPane) ?? Date.now());
    nextIdleSince.set(threadPane, idleSince);
    if (Date.now() - idleSince < idleLimitMs || await tmuxService.countViewers(pane.windowId) > 0) continue;
    // The shared list is briefly cached; a new turn or draft may already be on screen.
    const screen = await readCodexScreen(pane.paneId).catch(() => null);
    if (screen?.activity !== 'idle' || screen.backgroundTerminalCount || screen.pendingQuestionCount || isWritingCodexInput(pane.paneId)
      || (pane.title && pane.title !== screen.title) || isCodexRunActive(providerSessionId)) {
      nextIdleSince.delete(threadPane);
      continue;
    }
    // A split window may also contain a shell the user opened separately.
    await tmuxService.killPane(pane.paneId);
    closed.push(pane.windowName);
  }
  codexIdleSince = nextIdleSince;

  const nextAgyIdleSince = new Map<string, number>();
  for (const live of await listAntigravityLiveSessions()) {
    const runningSubagents = (live.telemetry?.subagents ?? []).some((s) => s.status === 'running');
    const busyWork = live.activity !== 'idle'
      || (live.telemetry?.task_count ?? 0) > 0
      || (live.telemetry?.pending_input_count ?? 0) > 0
      || runningSubagents
      || isWritingAntigravityInput(live.pane.paneId);
    if (busyWork) continue;
    const key = `${live.pane.paneId}:${live.appSessionId}`;
    const idleSince = Math.max(live.updatedAt, antigravityIdleSince.get(key) ?? Date.now());
    nextAgyIdleSince.set(key, idleSince);
    if (Date.now() - idleSince < idleLimitMs || await tmuxService.countViewers(live.pane.windowId) > 0) continue;
    const fresh = await readAntigravityTelemetry(live.telemetryPath);
    if (
      deriveAntigravityActivity(fresh) !== 'idle'
      || (fresh?.task_count ?? 0) > 0
      || (fresh?.pending_input_count ?? 0) > 0
      || (fresh?.subagents ?? []).some((s) => s.status === 'running')
      || isWritingAntigravityInput(live.pane.paneId)
    ) {
      nextAgyIdleSince.delete(key);
      continue;
    }
    if (await closeAntigravityWindow(live.appSessionId)) {
      closed.push(live.pane.windowName);
    }
  }
  antigravityIdleSince = nextAgyIdleSince;

  if (closed.length > 0) {
    console.log(`[AgentHarbor] closed idle agent windows: ${closed.join(', ')}`);
  }
  return closed;
}

/** Server injects active Codex runs and maintenance for the OpenCode and Pi runtimes. */
export function startIdleReaper(
  isCodexRunActive: (providerSessionId: string) => boolean,
  sweepOpenCode: () => Promise<void>,
  sweepPi: () => Promise<void>,
): void {
  let sweeping = false;
  setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    void Promise.allSettled([sweepIdleAgents(listCodexLiveThreads, isCodexRunActive), sweepOpenCode(), sweepPi()]).then(results => {
      for (const result of results) if (result.status === 'rejected') console.error('[AgentHarbor] idle sweep failed', result.reason);
    }).finally(() => { sweeping = false; });
  }, SWEEP_INTERVAL_MS).unref();
}
