import { constants } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { sessionsDb } from '@/modules/database/index.js';
import { resolvePiTranscript } from '@/modules/providers/list/pi/pi-history-store.js';
import { piSynchronizer } from '@/modules/providers/list/pi/pi-session-synchronizer.js';
import { piLaunchArguments, piSessionFile } from '@/modules/providers/list/pi/pi-bridge.js';
import { quoteForShell, tmuxService, toLocalPath } from '@/modules/tmux/index.js';
import type { AgentPane } from '@/modules/tmux/index.js';
import { AppError } from '@/shared/utils.js';

const starting = new Map<string, Promise<AgentPane>>();

function windowName(id: string) {
  return 'ah-pi-' + id;
}

async function findWindow(id: string) {
  return (await tmuxService.listPanes()).find(pane => pane.windowName === windowName(id));
}

async function startWindow(id: string) {
  const session = sessionsDb.getSessionById(id);
  if (session?.provider !== 'pi' || !session.project_path) {
    throw new AppError('Pi session not found.', { code: 'SESSION_NOT_FOUND', statusCode: 404 });
  }
  const existing = await findWindow(id);
  if (existing) return existing;
  if (!session.model) {
    throw new AppError('Choose a Pi profile before opening this session.', { code: 'PI_PROFILE_REQUIRED', statusCode: 409 });
  }
  const file = piSessionFile(id);
  await mkdir(path.dirname(file), { recursive: true });
  const cwd = toLocalPath(session.project_path, { windowsClaude: process.platform !== 'win32' });
  const args = await piLaunchArguments(session.model, cwd, file);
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
  return tmuxService.newWindow({ cwd, name: windowName(id), command });
}

/** Provider sessions and the Shell websocket share this persistent terminal. */
export const piTerminal = {
  ensure(id: string): Promise<AgentPane> {
    let pending = starting.get(id);
    if (!pending) {
      if (starting.size) return Promise.reject(new Error('Another Pi terminal is starting. Retry after it settles.'));
      pending = startWindow(id).finally(() => starting.delete(id));
      starting.set(id, pending);
    }
    return pending;
  },

  async openViewer(id: string, start: boolean): Promise<AgentPane> {
    if (start) return this.ensure(id);
    const pane = await findWindow(id);
    if (pane) return pane;
    throw new AppError('Open Pi from its session or use Reconnect to start the terminal.', {
      code: 'PI_START_REQUIRED', statusCode: 409,
    });
  },

  async close(id: string): Promise<boolean> {
    const pane = await (starting.get(id) ?? findWindow(id));
    if (!pane) return false;
    await tmuxService.sendKeys(pane.paneId, ['Escape', 'C-c', 'C-d']);
    // Give the launcher its normal finally block so it can release its model and laptop worker.
    for (let attempt = 0; attempt < 30; attempt++) {
      if (!(await findWindow(id))) return true;
      await delay(500);
    }
    throw new AppError('Pi has not exited. Use Ctrl+C in its terminal and wait for LocalAgentLab cleanup.', {
      code: 'PI_STOP_PENDING', statusCode: 409,
    });
  },

  async list() {
    return (await tmuxService.listPanes()).flatMap(pane => {
      if (!pane.windowName.startsWith('ah-pi-')) return [];
      const session = sessionsDb.getSessionById(pane.windowName.slice('ah-pi-'.length));
      return session?.provider === 'pi' ? [{ session, pane }] : [];
    });
  },
};
