import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

import { sessionsDb } from '@/modules/database/index.js';
import { piContextWindow, piSessionFile } from '@/modules/providers/list/pi/pi-bridge.js';
import { piTerminal, readPiTerminalFailure } from '@/modules/providers/list/pi/pi-terminal.js';
import { piUsageSnapshot, readPiUsage } from '@/modules/providers/list/pi/pi-usage.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import { createTranscriptTail, tmuxService, toLocalPath } from '@/modules/tmux/index.js';
import type { AgentPane } from '@/modules/tmux/index.js';
import type { IProviderRuntime } from '@/shared/interfaces.js';
import { createCompleteMessage, createNormalizedMessage, readObjectRecord } from '@/shared/utils.js';

type PiStatus = {
  id: string;
  file: string;
  busy: boolean;
  chat?: boolean;
  effortSelection?: boolean;
  request?: { id: string; phase: 'running' | 'settled' | 'rejected'; aborted?: boolean; error?: string };
};

const turns = new Map<string, { cancel: boolean; done: Promise<void> }>();
const POLL_INTERVAL = 200;

async function readStatus(file: string): Promise<PiStatus | null> {
  const raw = await readFile(file, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  return raw ? JSON.parse(raw) as PiStatus : null;
}

async function writeRequest(inbox: string, request: object): Promise<void> {
  const temp = inbox + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, JSON.stringify(request), { mode: 0o600 });
    await rename(temp, inbox);
  } finally {
    await rm(temp, { force: true });
  }
}

async function checkTerminal(pane: AgentPane) {
  const current = (await tmuxService.listPanes()).find(entry => entry.paneId === pane.paneId);
  if (!current || current.windowName !== pane.windowName) {
    throw new Error('The Pi terminal closed or changed conversations.');
  }
  const failure = await readPiTerminalFailure(pane.paneId);
  if (failure) throw new Error(failure);
}

/** Submit normal Chat turns to the Pi process that owns the interactive Shell. */
export const piRuntime: IProviderRuntime = {
  async run(command, options, writer, context) {
    const sessionId = options.sessionId;
    if (!sessionId || turns.has(sessionId)) throw new Error('Pi already has an outstanding Chat turn.');
    let finish!: () => void;
    const turn = { cancel: false, done: new Promise<void>(resolve => { finish = resolve; }) };
    turns.set(sessionId, turn);
    const emit = (message: unknown) => writer.send(writer.isWebSocketWriter ? message : JSON.stringify(message));
    const base = { provider: 'pi' as const, sessionId };
    try {
      if (options.attachments?.length) throw new Error('Pi Chat does not support attachments.');
      const selectedEffort = typeof options.effort === 'string' ? options.effort.trim() : undefined;
      const session = sessionsDb.getSessionById(sessionId);
      const sessionEffort = selectedEffort || session?.effort;
      const effort = sessionEffort === 'default' ? undefined : sessionEffort || undefined;
      if (effort && !providerCapabilitiesService.getProviderCapabilities('pi').effortLevels.includes(effort)) {
        throw new Error('Choose an available Pi reasoning effort.');
      }
      const pane = await piTerminal.ensure(sessionId);
      const slot = await tmuxService.readWindowOption(pane.windowId, '@ah-pi-slot');
      if (!slot) throw new Error('The Pi terminal is unavailable.');
      const statusFile = piSessionFile(slot) + '.live.json';
      let current = await readStatus(statusFile);
      const startupDeadline = Date.now() + 300_000;
      let nextCheck = 0;
      const checkAlive = async () => {
        if (Date.now() >= nextCheck) {
          await checkTerminal(pane);
          nextCheck = Date.now() + 2_000;
        }
      };
      while (!current && !turn.cancel && Date.now() < startupDeadline) {
        await checkAlive();
        await delay(POLL_INTERVAL);
        current = await readStatus(statusFile);
      }
      if (turn.cancel) {
        emit(createCompleteMessage({ ...base, exitCode: 0, aborted: true }));
        return;
      }
      if (!current) throw new Error('Pi did not finish starting. Check Shell for details.');
      if (!current.chat) throw new Error('Close this Pi terminal and reopen the session to enable Chat.');
      if (current.busy) throw new Error('Pi is already working on a message in Shell.');
      if (effort && !current.effortSelection) throw new Error('Reopen the Pi terminal to apply a reasoning effort from Chat.');

      const inbox = statusFile + '.request.json';
      const nativeId = current.id;
      const id = randomUUID();
      const request = { id, sessionId: nativeId };
      const tail = createTranscriptTail(toLocalPath(current.file, { windowsClaude: process.platform !== 'win32' }));
      const contextWindow = piContextWindow(session?.model);
      await tail.poll();
      const acceptanceDeadline = Date.now() + 20_000;
      await writeRequest(inbox, { ...request, prompt: command, effort, expiresAt: acceptanceDeadline });
      let acknowledged = false;
      let interruptSent = false;
      let interrupted = false;
      let failure: string | undefined;
      for (;;) {
        const status = await readStatus(statusFile);
        if (!status || status.id !== nativeId) throw new Error('Pi switched conversations before the turn finished.');
        const receipt = status.request?.id === id ? status.request : undefined;
        if (receipt?.phase === 'rejected') throw new Error(receipt.error || 'Pi did not accept the message.');
        if (receipt && !acknowledged) {
          writer.setSessionId?.(nativeId);
          if (selectedEffort) sessionsDb.setSessionEffort(sessionId, selectedEffort);
          options.onInputSubmitted?.();
          acknowledged = true;
        }
        if (turn.cancel && !interruptSent && receipt?.phase === 'running') {
          await writeRequest(inbox, { ...request, abort: true });
          interruptSent = true;
        }
        if (acknowledged) {
          const batch = await tail.poll();
          if (batch.reset) throw new Error('The Pi transcript changed during this turn. Reopen the conversation.');
          for (const raw of batch.rows) {
            const row = readObjectRecord(raw);
            const usage = readPiUsage(row);
            if (usage || row?.type === 'compaction' || row?.type === 'context_edit') {
              emit(createNormalizedMessage({ ...base, kind: 'status', text: 'token_budget',
                tokenBudget: piUsageSnapshot(usage, await contextWindow) }));
            }
            if (row?.type !== 'message') continue;
            const message = readObjectRecord(row.message);
            // The common Chat composer has already published the user's message.
            if (message?.role === 'user') continue;
            if (message?.role === 'assistant') {
              failure = message.stopReason === 'error' ? message.errorMessage || 'Pi reported a model error.' : undefined;
            }
            for (const update of context.normalizeMessage(row, sessionId)) emit(update);
          }
        }
        if (receipt?.phase === 'settled') {
          interrupted = Boolean(receipt.aborted);
          break;
        }
        if (!acknowledged && Date.now() >= acceptanceDeadline) throw new Error('Pi did not accept the message. Check Shell for details.');
        await checkAlive();
        await delay(POLL_INTERVAL);
      }

      if (failure && !interrupted) throw new Error(failure);
      emit(createCompleteMessage({ ...base, actualSessionId: nativeId, exitCode: 0, aborted: interrupted }));
    } catch (error) {
      if (!turn.cancel) emit(createNormalizedMessage({
        ...base, kind: 'error', content: error instanceof Error ? error.message : String(error),
      }));
      emit(createCompleteMessage({ ...base, exitCode: turn.cancel ? 0 : 1, aborted: turn.cancel }));
    } finally {
      turns.delete(sessionId);
      finish();
    }
  },

  async abort(sessionId) {
    const turn = turns.get(sessionId);
    if (!turn) return piTerminal.interrupt(sessionId);
    turn.cancel = true;
    return Promise.race([turn.done.then(() => true), delay(10_000, false, { ref: false })]);
  },
};
