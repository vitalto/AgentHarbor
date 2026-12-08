// Router mounted at /api/power by server/index.ts: powers the computer off once every agent has finished.
import { sessionsDb } from '@/modules/database/index.js';
import { createNotificationEvent, notifyUserIfEnabled } from '@/modules/notifications/index.js';
import type { createOpenCodeLifecycle } from '@/modules/providers/index.js';
import { createPowerControl } from '@/modules/power/power-control.js';
import { createPowerRouter } from '@/modules/power/power.routes.js';
import { createShutdownWhenIdle } from '@/modules/power/shutdown-when-idle.service.js';
import { findUnfinishedAgents, isAwaitingApiErrorRetry, listAntigravityLiveSessions, listCodexLiveThreads, type UnfinishedAgent } from '@/modules/tmux/index.js';

/** An unfinished agent as Settings lists it: by the chat it belongs to, when AgentHarbor knows that chat. */
type WatchedAgent = UnfinishedAgent & { sessionId: string | null; title: string | null; provider: 'claude' | 'codex' | 'opencode' | 'antigravity' };
type FindOpenCodeAgents = ReturnType<typeof createOpenCodeLifecycle>['findUnfinishedAgents'];
let findOpenCodeAgents: FindOpenCodeAgents = async () => [];

async function findWatchedAgents(): Promise<WatchedAgent[]> {
  const [claude, threads, agySessions] = await Promise.all([
    findUnfinishedAgents(),
    listCodexLiveThreads(),
    listAntigravityLiveSessions(),
  ]);
  const agents: Array<UnfinishedAgent & { provider: WatchedAgent['provider'] }> = claude.map(agent => ({ ...agent, provider: 'claude' }));
  for (const thread of threads) {
    let work: UnfinishedAgent['work'];
    if (thread.activity === 'working' || thread.activity === 'unknown') work = 'turn';
    else if (thread.backgroundTerminalCount) work = 'background-command';
    else if (isAwaitingApiErrorRetry(thread.providerSessionId)) work = 'api-retry';
    else continue;
    agents.push({ providerSessionId: thread.providerSessionId, cwd: thread.pane?.cwd ?? null, work, provider: 'codex' });
  }
  for (const live of agySessions) {
    const hasRunningSubagents = (live.telemetry?.subagents ?? []).some((s) => s.status === 'running');
    const hasBackgroundTasks = (live.telemetry?.task_count ?? 0) > 0;
    let work: UnfinishedAgent['work'];
    if (live.activity === 'working' || live.activity === 'waiting') work = 'turn';
    else if (hasBackgroundTasks || hasRunningSubagents) work = 'background-command';
    else continue;
    agents.push({
      providerSessionId: live.providerSessionId ?? live.appSessionId,
      cwd: live.pane.cwd ?? null,
      work,
      provider: 'antigravity',
    });
  }
  const watched = agents.map((agent) => {
    const session = sessionsDb.getSessionByProviderSessionId(agent.providerSessionId);
    return { ...agent, sessionId: session?.session_id ?? null, title: session?.custom_name ?? null };
  });
  // OpenCode samples its FIFO last, including sends that were admitted during the other providers' reads.
  return [...watched, ...await findOpenCodeAgents()];
}

const shutdownWhenIdle = createShutdownWhenIdle({
  findUnfinishedAgents: findWatchedAgents,
  powerControl: createPowerControl(),
  notify: (userId, message) => {
    if (userId === null) {
      return;
    }
    notifyUserIfEnabled({
      userId,
      event: createNotificationEvent({ provider: 'system', code: 'agent.notification', meta: { message } }),
    });
  },
});

export const powerRoutes = createPowerRouter(shutdownWhenIdle);

/** Called once the database is open: the checks look up chat titles in it. */
export function startShutdownWhenIdle(readOpenCodeAgents: FindOpenCodeAgents): void {
  findOpenCodeAgents = readOpenCodeAgents;
  shutdownWhenIdle.start();
}
