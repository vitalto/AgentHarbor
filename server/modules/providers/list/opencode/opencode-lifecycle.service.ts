import path from 'node:path';

import { openCodeDb, sessionDraftsDb, sessionsDb } from '@/modules/database/index.js';
import { API_ERROR_RETRY_MARKER, findOpenCodeUnfinishedWork, getAgentConfig, openCodeWindows,
  planOpenCodeApiErrorRetry, readApiErrorRetrySettings } from '@/modules/tmux/index.js';
import type { OpenCodeNativeModel } from '@/shared/types.js';

import { remindersDueAfter } from '../../services/background-command-reminder.service.js';

import { openCodeInputDigest, openCodeTerminal } from './opencode-runtime.provider.js';
import { createOpenCodeSessionStore } from './opencode-session-store.js';
import { openCodeProfileFor } from './opencode-sessions.provider.js';

const minute = 60_000;
const day = 24 * 60 * minute;
const emptyDraft = openCodeInputDigest('');

type TerminalReading = NonNullable<Awaited<ReturnType<typeof openCodeTerminal.inspect>>>;
type TerminalSnapshot = Omit<TerminalReading['snapshot'], 'events' | 'gap'>;
type NativeReading = Extract<Awaited<ReturnType<ReturnType<typeof createOpenCodeSessionStore>['readRuntime']>>, { ok: true }>['value'];
type ManagedReading = { holder: TerminalReading['holder']; snapshot: TerminalSnapshot; native: NativeReading };

async function readNative(holder: TerminalReading['holder']): Promise<NativeReading> {
  if (!holder.sessionId) return null;
  const profile = await openCodeProfileFor(holder.appId, holder.cwd, { readOnly: true });
  const result = await createOpenCodeSessionStore(profile).readRuntime(holder.sessionId);
  const native = result.ok ? result.value : null;
  const normalize = (directory: string) => holder.windows ? path.win32.normalize(directory).toLowerCase() : path.posix.resolve(directory);
  if (!native || native.time_archived || normalize(native.directory) !== normalize(holder.nativeCwd)) {
    throw Error('OpenCode native runtime source is unavailable.');
  }
  return native;
}

function sameTurn(a: TerminalSnapshot, b: TerminalSnapshot) {
  return a.generation === b.generation && a.routeEpoch === b.routeEpoch && a.sessionID === b.sessionID
    && a.lastUser?.id === b.lastUser?.id && a.cursor === b.cursor && a.turn === b.turn;
}

function sameModel(current: OpenCodeNativeModel | null, failed: OpenCodeNativeModel | null) {
  const variant = (model: OpenCodeNativeModel) => !model.variant || model.variant === 'default' ? null : model.variant;
  return current && failed && current.providerID === failed.providerID && current.modelID === failed.modelID && variant(current) === variant(failed);
}

function stillRegistered(holder: TerminalReading['holder']) {
  const session = sessionsDb.getSessionById(holder.appId);
  return session?.provider === 'opencode' && session.provider_session_id === holder.sessionId;
}

function canType({ snapshot, native }: ManagedReading) {
  const state = snapshot.runtime;
  return snapshot.activity === 'idle' && Boolean(state && !state.pending && !state.nativeRetry && !state.overflow)
    && (native?.time_busy ?? 0) <= (native?.time_idle ?? 0);
}

function planRetry(reading: ManagedReading, now: number) {
  const { holder, snapshot, native } = reading;
  const execution = snapshot.runtime?.execution;
  if (!canType(reading) || snapshot.runtime?.work.length || !execution || !execution.userId || !execution.at
    || !native?.time_idle || native.time_idle < execution.at || native.idle_outcome !== 'failed'
    || execution.userId !== snapshot.lastUser?.id || execution.userId !== native.last_user
    || !sameModel(snapshot.model, execution.model) || !snapshot.agent || snapshot.agent !== execution.agent) return null;
  const prior = openCodeDb.retry(holder.appId);
  let retriesSent = 0;
  if (prior?.native_id === holder.sessionId) {
    if (prior.generation === holder.generation && prior.failed_seq >= execution.seq) return null;
    const receipt = snapshot.receipt;
    if (prior.retry_user_id === execution.userId || (!prior.retry_user_id && prior.generation === holder.generation
      && receipt?.id === execution.userId && receipt.seq > prior.before_cursor && receipt.digest === prior.digest)) retriesSent = prior.attempt;
  }
  const plan = planOpenCodeApiErrorRetry(execution, readApiErrorRetrySettings(), now, retriesSent);
  return plan.kind === 'retry' ? { ...plan, execution } : null;
}

/** Server injects the Chat FIFO guard. Runtime uses the same native owner, composer and receipt as Chat and Terminal. */
export function createOpenCodeLifecycle({ isAppBusy, listQueuedAppIds = () => [], whenUnqueued, now = Date.now }: {
  isAppBusy: (id: string) => boolean;
  listQueuedAppIds?: () => string[];
  whenUnqueued: (id: string, action: () => Promise<boolean>) => Promise<boolean>;
  now?: () => number;
}) {
  const lastBlockedAt = new Map<string, number>();
  const reminders = new Map<string, { firstSeenAt: number; count: number }>();

  async function collect() {
    const ids = await openCodeWindows.listAppIds(true);
    return Promise.all(ids.map(async appId => {
      const session = sessionsDb.getSessionById(appId);
      let reading: ManagedReading | null = null;
      if (session?.provider === 'opencode') {
        try {
          const current = await openCodeTerminal.inspect(appId, ids);
          if (current) reading = { ...current, native: await readNative(current.holder) };
        } catch { /* The tagged live pane still protects these operations even when its source is unavailable. */ }
      }
      return { appId, session: session?.provider === 'opencode' ? session : null, reading };
    }));
  }
  let inFlight: ReturnType<typeof collect> | undefined;
  const readings = () => inFlight ??= collect().finally(() => { inFlight = undefined; });

  function workOf(appId: string, reading: ManagedReading | null) {
    if (!reading) return 'unknown' as const;
    const { snapshot, native } = reading;
    const emptyComposer = snapshot.draft === emptyDraft && !sessionDraftsDb.hasPendingDraft(appId);
    return findOpenCodeUnfinishedWork({
      activity: snapshot.activity, runtime: snapshot.runtime, emptyComposer,
      timeBusy: native?.time_busy ?? null, timeIdle: native?.time_idle ?? null, appBusy: isAppBusy(appId),
      awaitingRetry: emptyComposer && Boolean(planRetry(reading, now())),
    });
  }

  return {
    async findUnfinishedAgents() {
      const observed = await readings();
      // Take the FIFO snapshot after native discovery. Admission can start before tmux even exists.
      const observedIds = new Set(observed.map(item => item.appId));
      const queued = listQueuedAppIds().filter(appId => !observedIds.has(appId)).map(appId => {
        const session = sessionsDb.getSessionById(appId);
        return { provider: 'opencode' as const, work: 'turn' as const, providerSessionId: session?.provider_session_id ?? appId,
          cwd: session?.project_path ?? null, sessionId: session?.session_id ?? null, title: session?.custom_name ?? null };
      });
      const panes = observed.flatMap(({ appId, session, reading }) => {
        const work = workOf(appId, reading);
        if (!work) return [];
        return [{ provider: 'opencode' as const, work, providerSessionId: reading?.holder.sessionId ?? appId,
          cwd: reading?.holder.cwd ?? null, sessionId: session?.session_id ?? null, title: session?.custom_name ?? null }];
      });
      return [...panes, ...queued];
    },

    async sweepIdle() {
      const { idleCloseMinutes, attachmentRetentionDays } = getAgentConfig();
      const observedAt = now();
      const cutoff = observedAt - attachmentRetentionDays * day;
      const panes = await readings();
      const live = new Set(panes.map(pane => pane.appId));
      for (const id of lastBlockedAt.keys()) if (!live.has(id)) lastBlockedAt.delete(id);
      for (const { appId, reading } of panes) {
        if (!reading || workOf(appId, reading)) {
          lastBlockedAt.set(appId, observedAt);
          continue;
        }
        const { holder, snapshot, native } = reading;
        const since = Math.max(snapshot.runtime!.launchedAt, native?.time_idle ?? 0, lastBlockedAt.get(appId) ?? 0);
        try {
          if (idleCloseMinutes > 0 && observedAt - since >= idleCloseMinutes * minute) {
            const closed = await whenUnqueued(appId, async () => {
              const current = { ...reading, native: await readNative(holder) };
              return openCodeWindows.closeWhenIdle(holder, s => {
                const limit = getAgentConfig().idleCloseMinutes * minute;
                return limit > 0 && now() - Math.max(since, current.native?.time_idle ?? 0) >= limit && sameTurn(s, snapshot)
                  && stillRegistered(holder) && !isAppBusy(appId) && !sessionDraftsDb.hasPendingDraft(appId)
                  && canType({ ...current, snapshot: s }) && !planRetry({ ...current, snapshot: s }, now());
              });
            });
            if (closed) continue;
          }
          await openCodeWindows.pruneStaging(holder, cutoff);
        } catch (error) {
          console.error('[AgentHarbor] OpenCode idle maintenance failed', error instanceof Error ? error.message : 'unavailable');
        }
      }
      await openCodeWindows.pruneClosedObservers(cutoff);
    },

    async sweepRetries() {
      if (getAgentConfig().apiErrorRetryAttempts <= 0) return 0;
      let sent = 0;
      for (const { appId, reading } of await readings()) {
        if (!reading?.holder.sessionId || reading.snapshot.draft !== emptyDraft || isAppBusy(appId) || sessionDraftsDb.hasPendingDraft(appId)) continue;
        const plan = planRetry(reading, now());
        if (!plan || plan.dueAt > now()) continue;
        const { holder, snapshot } = reading;
        try {
          if (await whenUnqueued(appId, async () => {
            const current = { ...reading, native: await readNative(holder) };
            const settings = readApiErrorRetrySettings();
            const guard = (s: TerminalSnapshot) => {
              if (!sameTurn(s, snapshot) || !sameModel(s.model, snapshot.model) || isAppBusy(appId) || sessionDraftsDb.hasPendingDraft(appId)
                || !stillRegistered(holder)) return false;
              const pending = planRetry({ ...current, snapshot: s }, now());
              return Boolean(pending && pending.attempt === plan.attempt && pending.execution.seq === plan.execution.seq
                && pending.dueAt <= now() && settings.attempts === readApiErrorRetrySettings().attempts);
            };
            const prompt = `${API_ERROR_RETRY_MARKER} ${plan.attempt}/${settings.attempts}: the last response ended with ${plan.errorText}. `
              + 'Continue the task from where you stopped.';
            const receipt = await openCodeWindows.send(holder, prompt, (cursor, digest) => {
              if (!openCodeDb.claimRetry(appId, holder.sessionId!, holder.generation, plan.execution.seq, plan.attempt, cursor, digest)) {
                throw Error('OpenCode retry was already claimed.');
              }
            }, [], undefined, guard);
            openCodeDb.acceptRetry(appId, holder.generation, plan.execution.seq, receipt.messageId);
            return true;
          })) sent++;
        } catch (error) {
          console.error('[AgentHarbor] OpenCode API error retry was not confirmed', error instanceof Error ? error.message : 'unavailable');
        }
      }
      return sent;
    },

    async sweepReminders() {
      const interval = getAgentConfig().backgroundReminderMinutes * minute;
      if (interval <= 0) { reminders.clear(); return 0; }
      const live = new Set<string>();
      let sent = 0;
      for (const { appId, reading } of await readings()) {
        if (!reading) continue;
        const { snapshot, holder } = reading;
        const due = (snapshot.runtime?.work ?? []).flatMap(task => {
          const key = holder.generation + '/' + task.id;
          const seen = reminders.get(key) ?? { firstSeenAt: now(), count: 0 };
          reminders.set(key, seen);
          live.add(key);
          const count = remindersDueAfter(now() - (task.startedAt ?? seen.firstSeenAt), interval);
          return count > seen.count ? [{ task, count, seen }] : [];
        });
        if (!due.length || !canType(reading) || snapshot.draft !== emptyDraft || isAppBusy(appId) || sessionDraftsDb.hasPendingDraft(appId)
          || planRetry(reading, now())) continue;
        try {
          const delivered = await whenUnqueued(appId, async () => {
            const current = { ...reading, native: await readNative(holder) };
            await openCodeWindows.send(holder,
              '[AgentHarbor] OpenCode still shows running background work. Check whether it is still needed.', undefined, [], undefined,
              s => getAgentConfig().backgroundReminderMinutes * minute === interval && sameTurn(s, snapshot)
                && stillRegistered(holder) && !isAppBusy(appId) && !sessionDraftsDb.hasPendingDraft(appId)
                && Boolean(canType({ ...current, snapshot: s })) && due.some(({ task }) => s.runtime?.work.some(item => item.id === task.id)));
            return true;
          });
          if (delivered) { for (const { seen, count } of due) seen.count = count; sent++; }
        } catch (error) {
          console.error('[AgentHarbor] OpenCode background reminder was not confirmed', error instanceof Error ? error.message : 'unavailable');
        }
      }
      for (const key of reminders.keys()) if (!live.has(key)) reminders.delete(key);
      return sent;
    },
  };
}
