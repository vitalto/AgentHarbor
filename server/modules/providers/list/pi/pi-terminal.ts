import { constants } from 'node:fs';
import { copyFile, mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { sessionDraftsDb, sessionsDb } from '@/modules/database/index.js';
import { resolvePiTranscript } from '@/modules/providers/list/pi/pi-history-store.js';
import { piSynchronizer } from '@/modules/providers/list/pi/pi-session-synchronizer.js';
import { piLaunchArguments, piSessionFile } from '@/modules/providers/list/pi/pi-bridge.js';
import { getAgentConfig, quoteForShell, tmuxService, toLocalPath } from '@/modules/tmux/index.js';
import type { AgentPane } from '@/modules/tmux/index.js';
import { AppError, readObjectRecord, stripAnsiSequences } from '@/shared/utils.js';

const switching = new Set<string>();
const starting = new Map<string, Promise<AgentPane>>();
const interrupting = new Map<string, Promise<boolean>>();
const idleClosing = new Map<string, Promise<boolean>>();

type PiSession = NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;

function windowName(id: string) {
  return 'ah-pi-' + id;
}

async function findWindow(id: string) {
  return (await tmuxService.listPanes()).find(pane => pane.windowName === windowName(id));
}

/** A failed Windows child can leave the tmux window open with its exit prompt. */
export async function readPiTerminalFailure(paneId: string): Promise<string | undefined> {
  const lines = await tmuxService.capturePane(paneId);
  const exit = lines.findIndex(line => /^Pi exited \(\d+\)\. Press Enter to close this window\.$/.test(line.trim()));
  if (exit < 0) return undefined;
  return lines.slice(Math.max(0, exit - 4), exit).map(line => line.trim()).filter(Boolean).join(' ') || lines[exit].trim();
}

async function readPaneStatus(session: PiSession, pane: AgentPane) {
  if (pane.dead || pane.windowName !== windowName(session.session_id)) return undefined;
  try {
    const slot = await tmuxService.readWindowOption(pane.windowId, '@ah-pi-slot');
    if (!slot) return undefined;
    const file = piSessionFile(slot);
    const statusPath = file + '.live.json';
    const descriptor = await open(statusPath, 'r');
    try {
      const status = readObjectRecord(JSON.parse(await descriptor.readFile('utf8')));
      if (typeof status?.id !== 'string' || typeof status.file !== 'string' || typeof status.busy !== 'boolean') return undefined;
      const transcript = toLocalPath(status.file, { windowsClaude: process.platform !== 'win32' });
      const matchesSession = session.provider_session_id
        ? status.id === session.provider_session_id
        : slot === session.session_id && transcript === file;
      if (!matchesSession) return undefined;
      // The header's timestamp belongs to the conversation. The observer replaces
      // this file when the terminal opens, starts a turn or settles one.
      const { mtimeMs: updatedAt } = await descriptor.stat();
      return { slot, statusPath, updatedAt, busy: status.busy, requestRunning: status.request?.phase === 'running' };
    } finally {
      await descriptor.close();
    }
  } catch {
    return undefined;
  }
}

async function readActivity(session: PiSession, pane: AgentPane): Promise<'active' | 'idle' | undefined> {
  try {
    const status = await readPaneStatus(session, pane);
    if (!status || (status.busy && await readPiTerminalFailure(pane.paneId))) return undefined;
    return status.busy ? 'active' : 'idle';
  } catch {
    return undefined;
  }
}

async function readIdleStatus(session: PiSession, pane: AgentPane) {
  const status = await readPaneStatus(session, pane);
  const limit = getAgentConfig().idleCloseMinutes * 60_000;
  if (!status || status.busy || status.requestRunning || switching.has(status.slot) || limit <= 0
    || !status.updatedAt || Date.now() - status.updatedAt < limit) return undefined;
  const inboxExists = await stat(status.statusPath + '.request.json').then(() => true, error => {
    if (error.code !== 'ENOENT') throw error;
    return false;
  });
  return inboxExists ? undefined : status;
}

async function waitForExit(id: string, pane: AgentPane): Promise<boolean> {
  for (let attempt = 0; attempt < 30; attempt++) {
    const current = await findWindow(id);
    if (!current || current.paneId !== pane.paneId || current.panePid !== pane.panePid) return true;
    await delay(500);
  }
  return false;
}

async function closeWhenIdle(session: PiSession, pane: AgentPane, isRunActive: (id: string) => boolean): Promise<boolean> {
  const id = session.session_id;
  const hasWork = () => starting.has(id) || isRunActive(id) || sessionDraftsDb.hasPendingDraft(id);
  if (hasWork()) return false;
  const status = await readIdleStatus(session, pane);
  if (!status || await tmuxService.countViewers(pane.windowId, true) > 0) return false;

  const screen = await tmuxService.inspectPane(pane.paneId);
  const lines = screen.lines.map(line => stripAnsiSequences(line).trimEnd());
  const bottom = lines.map(line => /^─+$/u.test(line)).lastIndexOf(true);
  // Pi renders an empty one-line composer between matching rules. Ctrl+D is
  // its native exit there; in a draft the same key can delete a character.
  if (screen.dead || bottom < 2 || lines[bottom - 2] !== lines[bottom] || lines[bottom - 1] !== ''
    || (screen.cursorVisible && screen.cursorY !== bottom - 1)) return false;

  const current = await findWindow(id);
  if (!current || current.windowId !== pane.windowId || current.paneId !== pane.paneId || current.panePid !== pane.panePid) return false;
  const fresh = await readIdleStatus(session, current);
  if (!fresh || fresh.slot !== status.slot || fresh.updatedAt !== status.updatedAt
    || await tmuxService.countViewers(pane.windowId, true) > 0 || hasWork() || switching.has(fresh.slot)) return false;
  await tmuxService.sendKeys(pane.paneId, ['C-d']);
  return waitForExit(id, pane);
}

async function interruptTurn(id: string): Promise<boolean> {
  const pane = await findWindow(id);
  const session = sessionsDb.getSessionById(id);
  if (!pane || session?.provider !== 'pi' || await readActivity(session, pane) !== 'active') return false;

  // Pi handles a single Escape as its native interrupt, also in terminals
  // that were launched before this server started.
  await tmuxService.sendKeys(pane.paneId, ['Escape']);
  const deadline = Date.now() + 8_000;
  do {
    await delay(200);
    const current = await findWindow(id);
    if (!current || current.dead || current.paneId !== pane.paneId || await readActivity(session, current) === 'idle') return true;
  } while (Date.now() < deadline);
  return false;
}

async function startWindow(id: string) {
  const session = sessionsDb.getSessionById(id);
  if (session?.provider !== 'pi' || !session.project_path) {
    throw new AppError('Pi session not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
  }
  const existing = await findWindow(id);
  if (existing) return existing;
  const model = session.model || 'Agent';
  const file = piSessionFile(id);
  await mkdir(path.dirname(file), { recursive: true });
  const cwd = toLocalPath(session.project_path, { windowsClaude: process.platform !== 'win32' });
  const args = await piLaunchArguments(model, cwd, file);
  if (session.jsonl_path && session.jsonl_path !== file) {
    // Preserve the imported transcript, including older formats Pi may migrate when opening a session.
    await copyFile(resolvePiTranscript(id, session.jsonl_path), file, constants.COPYFILE_EXCL).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    await piSynchronizer.synchronizeFile(file);
  }
  // Use the same argument quoting as the other Windows providers.
  const keepStartupError = '"$@"; result=$?; if [ "$result" -ne 0 ]; then printf "\nPi exited (%s). Press Enter to close this window.\n" "$result"; read -r ignored; fi';
  const command = 'exec ' + ['/bin/sh', '-c', keepStartupError, 'pi', ...args].map(quoteForShell).join(' ');
  const status = file + '.live.json';
  await Promise.all([rm(status, { force: true }), rm(status + '.request.json', { force: true })]);
  const pane = await tmuxService.newWindow({ cwd, name: windowName(id), command });
  await tmuxService.setWindowOption(pane.windowId, '@ah-pi-slot', id);
  if (!session.model) sessionsDb.setSessionModel(id, model);
  return pane;
}

// Older live terminals can still report their latest thinking selection in the native transcript.
async function readRecordedThinking(file: string): Promise<string | null> {
  const descriptor = await open(file, 'r');
  try {
    const { size } = await descriptor.stat();
    const buffer = Buffer.alloc(Math.min(size, 256 * 1024));
    const { bytesRead } = await descriptor.read(buffer, 0, buffer.length, size - buffer.length);
    for (const line of buffer.toString('utf8', 0, bytesRead).split('\n').reverse()) {
      if (!line) continue;
      try {
        const row = readObjectRecord(JSON.parse(line));
        const level = row?.type === 'thinking_level_change' ? row.thinkingLevel
          : row?.type === 'message' && row.message?.role === 'assistant' ? row.message.thinkingLevel : null;
        if (typeof level === 'string') return level;
      } catch {
        // The tail can start or end in a partial JSONL record.
      }
    }
    return null;
  } finally {
    await descriptor.close();
  }
}

/** Provider sessions and the Shell websocket share this persistent terminal. */
export const piTerminal = {
  ensure(id: string): Promise<AgentPane> {
    const closing = idleClosing.get(id);
    if (closing) return closing.then(() => piTerminal.ensure(id));
    let pending = starting.get(id);
    if (!pending) {
      pending = startWindow(id).finally(() => starting.delete(id));
      starting.set(id, pending);
    }
    return pending;
  },

  async activity(id: string) {
    const session = sessionsDb.getSessionById(id);
    if (session?.provider !== 'pi') return undefined;
    const pane = await findWindow(id);
    return pane ? readActivity(session, pane) : undefined;
  },

  interrupt(id: string): Promise<boolean> {
    let pending = interrupting.get(id);
    if (!pending) {
      pending = interruptTurn(id).finally(() => interrupting.delete(id));
      interrupting.set(id, pending);
    }
    return pending;
  },

  async liveEffort(id: string): Promise<string | null | undefined> {
    const pane = await findWindow(id);
    if (!pane) return undefined;
    const slot = await tmuxService.readWindowOption(pane.windowId, '@ah-pi-slot');
    if (!slot) return null;
    const pathForSlot = piSessionFile(slot);
    try {
      const status = readObjectRecord(JSON.parse(await readFile(pathForSlot + '.live.json', 'utf8')));
      if (typeof status?.thinkingLevel === 'string') return status.thinkingLevel;
      if (typeof status?.file !== 'string') return null;
      const transcript = toLocalPath(status.file, { windowsClaude: process.platform !== 'win32' });
      if (path.dirname(transcript) !== path.dirname(pathForSlot) || !transcript.endsWith('.jsonl')) return null;
      return await readRecordedThinking(transcript);
    } catch {
      return null;
    }
  },

  async newConversation(id: string): Promise<string> {
    await idleClosing.get(id);
    const pane = await findWindow(id);
    const previous = sessionsDb.getSessionById(id);
    if (!pane || previous?.provider !== 'pi' || !previous.model || !previous.project_path) throw Error('Open the Pi terminal first.');
    const slot = await tmuxService.readWindowOption(pane.windowId, '@ah-pi-slot');
    if (idleClosing.has(id)) throw Error('The idle Pi terminal is closing. Open it again to start a new dialogue.');
    if (!slot || switching.has(slot)) throw Error('Pi is already switching conversations.');
    const root = path.dirname(piSessionFile(slot));
    const statusPath = piSessionFile(slot) + '.live.json';
    const readSelection = async () => JSON.parse(await readFile(statusPath, 'utf8')) as {
      id: string; busy: boolean; file: string; timestamp: string;
    };
    switching.add(slot);
    try {
      const current = await readSelection();
      if (current.busy) throw Error('Wait for Pi to finish its turn before starting a new dialogue.');
      await tmuxService.sendKeys(pane.paneId, ['C-a', 'C-k']);
      await tmuxService.pasteText(pane.paneId, '/new');
      await tmuxService.sendKeys(pane.paneId, ['Enter']);
      for (let attempt = 0; attempt < 40; attempt++) {
        const next = await readSelection();
        if (next.id !== current.id) {
          const file = toLocalPath(next.file, { windowsClaude: process.platform !== 'win32' });
          if (path.dirname(file) !== root || !file.endsWith('.jsonl')) throw Error('Unexpected Pi transcript path.');
          piSessionFile(next.id);
          const newId = sessionsDb.createSession(next.id, 'pi', previous.project_path,
            'Новый диалог Pi', next.timestamp, next.timestamp, file);
          sessionsDb.setSessionModel(newId, previous.model);
          await tmuxService.renameWindow(pane.windowId, windowName(newId));
          return newId;
        }
        await delay(250);
      }
      throw Error('Pi did not report a new dialogue. Check its terminal.');
    } finally {
      switching.delete(slot);
    }
  },

  async close(id: string): Promise<boolean> {
    if (await idleClosing.get(id)) return true;
    const pane = await (starting.get(id) ?? findWindow(id));
    if (!pane) return false;
    const slot = await tmuxService.readWindowOption(pane.windowId, '@ah-pi-slot');
    const ready = slot && await stat(piSessionFile(slot) + '.live.json').then(() => true, () => false);
    try {
      await tmuxService.sendKeys(pane.paneId, ['Escape']);
      // Pi buffers a lone Escape for up to 100 ms on a remote terminal to distinguish Alt chords.
      await delay(120);
      await tmuxService.sendKeys(pane.paneId, ['C-c']);
      if (ready) {
        await tmuxService.pasteText(pane.paneId, '/quit');
        await tmuxService.sendKeys(pane.paneId, ['Enter']);
      } else {
        await tmuxService.sendKeys(pane.paneId, ['C-d']);
      }
    } catch (error) {
      if (await findWindow(id)) throw error;
      return true;
    }
    // Give the launcher its normal finally block so it can release its model and laptop worker.
    if (await waitForExit(id, pane)) return true;
    throw new AppError('Pi has not exited. Use Ctrl+C in its terminal and wait for LocalAgentLab cleanup.', {
      code: 'PI_STOP_PENDING', statusCode: 409,
    });
  },

  async list() {
    const windows = (await tmuxService.listPanes()).flatMap(pane => {
      if (!pane.windowName.startsWith('ah-pi-')) return [];
      const session = sessionsDb.getSessionById(pane.windowName.slice('ah-pi-'.length));
      return session?.provider === 'pi' ? [{ session, pane }] : [];
    });
    return Promise.all(windows.map(async entry => ({ ...entry, activity: await readActivity(entry.session, entry.pane) })));
  },

  /** Called by server startup's idle sweep to release unattended Pi terminals through native shutdown. */
  async sweepIdle(isRunActive: (id: string) => boolean): Promise<void> {
    if (getAgentConfig().idleCloseMinutes <= 0) return;
    for (const { session, pane, activity } of await piTerminal.list()) {
      const id = session.session_id;
      if (activity !== 'idle' || idleClosing.has(id)) continue;
      const pending = closeWhenIdle(session, pane, isRunActive).catch(error => {
        console.error('[AgentHarbor] Pi idle maintenance failed:', error);
        return false;
      }).finally(() => idleClosing.delete(id));
      idleClosing.set(id, pending);
      if (await pending) console.log(`[AgentHarbor] closed idle Pi window: ${pane.windowName}`);
    }
  },
};
