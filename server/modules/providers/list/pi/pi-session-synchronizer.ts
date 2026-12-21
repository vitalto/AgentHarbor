import { createReadStream, existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

import { sessionsDb } from '@/modules/database/index.js';
import { retainPiTranscript, resolvePiTranscript } from '@/modules/providers/list/pi/pi-history-store.js';
import { piSessionFile } from '@/modules/providers/list/pi/pi-bridge.js';
import { toLocalPath } from '@/modules/tmux/index.js';
import type { IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import { findFilesRecursivelyCreatedAfter, normalizeSessionName, readObjectRecord } from '@/shared/utils.js';

const managedRoot = () => path.dirname(piSessionFile('00000000-0000-0000-0000-000000000000'));
const localAgentRoot = process.platform === 'win32' ? 'C:/AI/outputs/local-agent' : '/mnt/c/AI/outputs/local-agent';

/** Used by startup and the standard transcript watcher. Explicit roots can include other Pi data directories. */
export function piHistoryRoots() {
  const sources = process.env.AH_PI_HISTORY_ROOTS?.split(path.delimiter) ?? [localAgentRoot, path.join(os.homedir(), '.pi', 'agent', 'sessions')];
  return { managed: managedRoot(), sources: sources.filter(root => root && existsSync(root)) };
}

async function index(file: string) {
  if (!file.endsWith('.jsonl')) return null;
  const details = await stat(file).catch(() => null);
  if (!details?.isFile()) return null;

  const stream = createReadStream(file);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  let id: string | undefined;
  let cwd: string | undefined;
  let createdAt: string | undefined;
  let firstPrompt: string | undefined;
  let name: string | undefined;
  let updatedAt: string | undefined;
  try {
    for await (const line of lines) {
      let row;
      try { row = readObjectRecord(JSON.parse(line)); } catch { continue; }
      if (!row) continue;
      if (!id) {
        if (row.type !== 'session' || typeof row.id !== 'string' || typeof row.cwd !== 'string'
            || !/^[\da-f-]{36}$/i.test(row.id)) return null;
        id = row.id;
        cwd = row.cwd;
        createdAt = row.timestamp;
      }
      if (typeof row.timestamp === 'string') updatedAt = row.timestamp;
      if (row.type === 'session_info' && typeof row.name === 'string') name = row.name;
      if (!firstPrompt && row.type === 'message' && row.message?.role === 'user') {
        const content = row.message.content;
        firstPrompt = typeof content === 'string' ? content
          : Array.isArray(content) ? content.find(part => part?.type === 'text')?.text : undefined;
      }
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  if (!id || !cwd) return null;
  const managed = path.dirname(file) === managedRoot();
  const appId = path.basename(file, '.jsonl');
  const app = managed ? sessionsDb.getSessionById(appId) : null;
  if (app?.provider === 'pi' && app.provider_session_id !== id && (!app.provider_session_id || app.provider_session_id === appId)) {
    sessionsDb.assignProviderSessionId(appId, id);
  }
  const current = sessionsDb.getSessionByProviderSessionId(id);
  // A copied transcript with the same native id is a duplicate, even if it is in another source tree.
  if (!managed && current?.jsonl_path && current.jsonl_path !== file && existsSync(resolvePiTranscript(current.session_id, current.jsonl_path))) return null;
  const indexedId = sessionsDb.createSession(
    id, 'pi', toLocalPath(cwd, { windowsClaude: process.platform !== 'win32' }),
    normalizeSessionName(name ?? firstPrompt, 'Pi session'),
    createdAt, updatedAt ?? details.mtime.toISOString(), file, Boolean(name),
  );
  if (!managed) await retainPiTranscript(indexedId, file);
  return indexedId;
}

/** Pi session indexer for the standard project list, recent sessions and history search. */
export const piSynchronizer: IProviderSessionSynchronizer = {
  synchronizeFile: index,
  async synchronize() {
    const { managed, sources } = piHistoryRoots();
    let count = 0;
    for (const root of [managed, ...sources]) {
      if (!existsSync(root)) continue;
      const files = await findFilesRecursivelyCreatedAfter(root, '', null);
      for (const file of files.sort()) {
        if (await index(file)) count++;
      }
    }
    return count;
  },
};
