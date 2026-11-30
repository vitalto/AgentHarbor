import path from 'node:path';

import { projectsDb, sessionsDb } from '@/modules/database/index.js';
import { generateDisplayName } from '@/modules/projects/index.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import type { SessionUpsertedEvent } from '@/shared/types.js';

type OpenCodeSessionArchivedEvent = {
  kind: 'session_archived';
  sessionId: string;
  providerSessionId: string | null;
  provider: 'opencode';
  projectId?: string;
  projectSessionTotal?: number;
  timestamp: string;
};

type SessionSidebarDelta = {
  event: SessionUpsertedEvent | OpenCodeSessionArchivedEvent;
  projectPath: string | null;
};

/**
 * The single producer of the `session_upserted` delta.
 *
 * The event carries everything a sidebar needs to upsert a session in place
 * (its summary plus the owning project's metadata), so clients never refetch
 * the whole project list because one transcript changed on disk.
 *
 * It used to be built in two places — the on-disk sessions watcher and the
 * chat run registry — and only the registry's copy set `providerSessionId`.
 * That field is how the client notices a row it is showing has been merged
 * into its canonical app-session row, so a merge announced by any other path
 * left a stale duplicate in the sidebar. One builder, one shape.
 */
async function buildSessionSidebarDelta(
  sessionIdOrProviderSessionId: string,
  { announceArchives = false }: { announceArchives?: boolean } = {},
): Promise<SessionSidebarDelta | null> {
  // Resolving by provider id first covers the watcher, which only ever sees
  // the id written in the transcript. For a row where the two ids are equal
  // — legacy rows, and any session indexed from disk before its mapping
  // existed — both lookups land on the same row anyway.
  const row = sessionsDb.getSessionByProviderSessionId(sessionIdOrProviderSessionId)
    ?? sessionsDb.getSessionById(sessionIdOrProviderSessionId);
  if (!row) return null;
  const projectPath = row.project_path;
  const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;
  if (row.isArchived) {
    if (!announceArchives || row.provider !== 'opencode') return null;
    const event: OpenCodeSessionArchivedEvent = {
      kind: 'session_archived',
      sessionId: row.session_id,
      providerSessionId: row.provider_session_id ?? null,
      provider: 'opencode',
      ...(project && { projectId: project.project_id }),
      timestamp: new Date().toISOString(),
    };
    return { event, projectPath };
  }

  const displayName = project?.custom_project_name?.trim()
    ? project.custom_project_name
    : await generateDisplayName(path.basename(projectPath ?? '') || (projectPath ?? ''), projectPath);

  const event: SessionUpsertedEvent = {
    kind: 'session_upserted',
    sessionId: row.session_id,
    providerSessionId: row.provider_session_id ?? null,
    // The column is a plain TEXT and typed as `string` on the row, but only
    // provider adapters ever write it.
    provider: row.provider as SessionUpsertedEvent['provider'],
    session: {
      id: row.session_id,
      summary: row.custom_name || '',
      messageCount: 0,
      lastActivity: row.updated_at ?? row.created_at ?? new Date().toISOString(),
    },
    project: project
      ? {
        projectId: project.project_id,
        path: project.project_path,
        fullPath: project.project_path,
        displayName,
        isStarred: Boolean(project.isStarred),
      }
      : null,
    timestamp: new Date().toISOString(),
  };
  return { event, projectPath };
}

function sendToConnectedClients(deltas: SessionSidebarDelta[]): void {
  if (deltas.length === 0 || !connectedClients.size) {
    return;
  }

  // Event preparation can await project metadata. Count committed rows after it
  // finishes so all frames for a project use the same total at transmission.
  const projectTotals = new Map<string, number>();
  const payloads = deltas.map(({ event, projectPath }) => {
    if (!projectPath) return JSON.stringify(event);
    let total = projectTotals.get(projectPath);
    if (total === undefined) {
      total = sessionsDb.countSessionsByProjectPath(projectPath);
      projectTotals.set(projectPath, total);
    }
    return JSON.stringify({ ...event, projectSessionTotal: total });
  });

  connectedClients.forEach((client) => {
    if (client.readyState === WS_OPEN_STATE) {
      for (const payload of payloads) {
        client.send(payload);
      }
    }
  });
}

/** Announces one session. Used by the chat run registry when a run reports its provider-native id. */
export async function broadcastSessionUpserted(sessionIdOrProviderSessionId: string): Promise<void> {
  const delta = await buildSessionSidebarDelta(sessionIdOrProviderSessionId);
  if (delta) {
    sendToConnectedClients([delta]);
  }
}

/**
 * Announces a batch of sessions. Used by the providers module's sessions
 * watcher, whose debounced flush can carry dozens of ids at once — the client
 * set is walked once for the whole batch rather than once per session.
 */
export async function broadcastSessionUpsertedBatch(
  sessionIds: Iterable<string>,
): Promise<void> {
  if (!connectedClients.size) return;
  const deltas: SessionSidebarDelta[] = [];
  for (const sessionId of sessionIds) {
    const delta = await buildSessionSidebarDelta(sessionId, { announceArchives: true });
    if (delta) {
      deltas.push(delta);
    }
  }

  sendToConnectedClients(deltas);
}
