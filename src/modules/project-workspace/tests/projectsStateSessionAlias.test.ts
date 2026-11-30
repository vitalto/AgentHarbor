import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project, ProjectSession } from '@/shared/types';

/**
 * Regression guard for the `session_upserted` alias rewrite.
 *
 * A session indexed from a transcript on disk is keyed by the provider-native
 * id until the run reports that id back and the two rows are merged. The
 * `providerSessionId` field on the delta is the only signal the client gets
 * that the row it is showing has been merged away — without it the sidebar
 * keeps a duplicate and the URL points at an id no session row has.
 */

const projectsResponse = vi.fn();

vi.mock('@/shared/api', () => ({
  api: {
    projects: () => projectsResponse(),
    sessionDetails: () => Promise.resolve({ ok: false }),
    projectSessions: () => Promise.resolve({ ok: false }),
  },
}));

const PROVIDER_SESSION_ID = 'native-1';
const APP_SESSION_ID = 'app-1';

const buildProject = (sessions: ProjectSession[]): Project => ({
  projectId: 'project-1',
  path: '/repo',
  fullPath: '/repo',
  displayName: 'Repo',
  isStarred: false,
  sessions,
  sessionMeta: { hasMore: false, total: sessions.length },
});

const respondWith = (projects: Project[]) => {
  projectsResponse.mockResolvedValue({ ok: true, json: async () => projects });
};

type ServerEventListener = (event: Record<string, unknown>) => void;

const listeners = new Set<ServerEventListener>();

const emit = (event: Record<string, unknown>) => {
  for (const listener of listeners) {
    listener(event);
  }
};

const buildUpsert = (providerSessionId: string | null) => ({
  kind: 'session_upserted',
  sessionId: APP_SESSION_ID,
  providerSessionId,
  provider: 'claude',
  session: {
    id: APP_SESSION_ID,
    summary: 'merged session',
    messageCount: 0,
    lastActivity: '2026-01-01T00:00:00.000Z',
  },
  project: {
    projectId: 'project-1',
    path: '/repo',
    fullPath: '/repo',
    displayName: 'Repo',
    isStarred: false,
  },
  timestamp: '2026-01-01T00:00:00.000Z',
});

const renderProjectsState = async (navigate: ReturnType<typeof vi.fn>, urlSessionId: string) => {
  const { useProjectsState } = await import(
    '@/modules/project-workspace/hooks/useProjectsState'
  );

  return renderHook(() =>
    useProjectsState({
      sessionId: urlSessionId,
      navigate: navigate as never,
      subscribe: (listener: ServerEventListener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      isMobile: false,
      isSessionProcessing: () => false,
    }),
  );
};

beforeEach(() => {
  localStorage.clear();
  projectsResponse.mockReset();
  listeners.clear();
});

afterEach(() => {
  vi.resetModules();
});

test('an upsert carrying the provider id replaces the aliased row and rewrites the url', async () => {
  respondWith([buildProject([
    { id: PROVIDER_SESSION_ID, summary: 'indexed from disk' } as ProjectSession,
  ])]);
  const navigate = vi.fn();
  const { result } = await renderProjectsState(navigate, PROVIDER_SESSION_ID);

  await waitFor(() => {
    assert.equal(result.current.projects[0]?.sessions?.[0]?.id, PROVIDER_SESSION_ID);
  });

  act(() => {
    result.current.handleSessionSelect({ id: PROVIDER_SESSION_ID } as ProjectSession);
  });
  navigate.mockClear();

  await act(async () => {
    emit(buildUpsert(PROVIDER_SESSION_ID));
  });

  assert.deepEqual(
    (result.current.projects[0]?.sessions ?? []).map((session) => session.id),
    [APP_SESSION_ID],
    'the provider-id row must be replaced, not duplicated',
  );
  assert.equal(result.current.selectedSession?.id, APP_SESSION_ID);
  assert.deepEqual(navigate.mock.calls, [[`/session/${APP_SESSION_ID}`]]);
});

test('an upsert without a provider id leaves the aliased row in place', async () => {
  respondWith([buildProject([
    { id: PROVIDER_SESSION_ID, summary: 'indexed from disk' } as ProjectSession,
  ])]);
  const navigate = vi.fn();
  const { result } = await renderProjectsState(navigate, PROVIDER_SESSION_ID);

  await waitFor(() => {
    assert.equal(result.current.projects[0]?.sessions?.[0]?.id, PROVIDER_SESSION_ID);
  });

  act(() => {
    result.current.handleSessionSelect({ id: PROVIDER_SESSION_ID } as ProjectSession);
  });
  navigate.mockClear();

  // This is what the watcher used to send. The client cannot tell the two rows
  // are the same conversation, so both survive — the bug this field prevents.
  await act(async () => {
    emit(buildUpsert(null));
  });

  assert.deepEqual(
    (result.current.projects[0]?.sessions ?? []).map((session) => session.id).sort(),
    [APP_SESSION_ID, PROVIDER_SESSION_ID],
  );
  assert.equal(result.current.selectedSession?.id, PROVIDER_SESSION_ID);
  assert.deepEqual(navigate.mock.calls, []);
});

test('an upsert for a session that is already canonical does not renavigate', async () => {
  respondWith([buildProject([
    { id: APP_SESSION_ID, summary: 'already merged' } as ProjectSession,
  ])]);
  const navigate = vi.fn();
  // The URL already holds the canonical id, which is the steady state during
  // a run — every watcher tick now carries providerSessionId.
  const { result } = await renderProjectsState(navigate, APP_SESSION_ID);

  await waitFor(() => {
    assert.equal(result.current.projects[0]?.sessions?.[0]?.id, APP_SESSION_ID);
  });

  act(() => {
    result.current.handleSessionSelect({ id: APP_SESSION_ID } as ProjectSession);
  });
  navigate.mockClear();

  // The watcher now sends providerSessionId on every tick during a run; a
  // session already showing its canonical id must not be renavigated each time.
  await act(async () => {
    emit(buildUpsert(PROVIDER_SESSION_ID));
    emit(buildUpsert(PROVIDER_SESSION_ID));
  });

  assert.equal(result.current.selectedSession?.id, APP_SESSION_ID);
  assert.deepEqual(navigate.mock.calls, []);
});

test('an archive delta removes both session spellings and preserves the other project sessions', async () => {
  respondWith([buildProject([
    { id: PROVIDER_SESSION_ID, summary: 'indexed from OpenCode' } as ProjectSession,
    { id: 'keep', summary: 'leave visible' } as ProjectSession,
  ])]);
  const { result } = await renderProjectsState(vi.fn(), PROVIDER_SESSION_ID);
  await waitFor(() => assert.equal(result.current.projects[0]?.sessions?.length, 2));

  act(() => emit({
    kind: 'session_archived',
    provider: 'opencode',
    sessionId: APP_SESSION_ID,
    providerSessionId: PROVIDER_SESSION_ID,
  }));
  assert.deepEqual(result.current.projects[0]?.sessions?.map(({ id }) => id), ['keep']);
  assert.equal(result.current.projects[0]?.sessionMeta?.total, 1);
});

test('OpenCode deltas keep the authoritative project total and the loaded pagination boundary', async () => {
  const project = buildProject(Array.from({ length: 20 }, (_, i) => ({
    id: `open-${i}`, summary: 'indexed', lastActivity: new Date(1000 - i).toISOString(), __provider: 'opencode' as const,
  })));
  project.sessionMeta = { total: 25, hasMore: true };
  respondWith([project]);
  const { result } = await renderProjectsState(vi.fn(), 'open-0');
  await waitFor(() => assert.equal(result.current.projects[0]?.sessions?.length, 20));
  const older = { ...buildUpsert(null), sessionId: 'older', provider: 'opencode', projectSessionTotal: 25,
    session: { ...buildUpsert(null).session, id: 'older', lastActivity: new Date(900).toISOString() } };
  act(() => emit(older));
  assert.equal(result.current.projects[0]?.sessions?.length, 20);
  assert.deepEqual(result.current.projects[0]?.sessionMeta, { total: 25, hasMore: true });

  act(() => emit({ ...older, session: { ...older.session, lastActivity: new Date(2000).toISOString() } }));
  assert.equal(result.current.projects[0]?.sessions?.[0]?.id, 'older');
  assert.equal(result.current.projects[0]?.sessions?.length, 21);
  assert.deepEqual(result.current.projects[0]?.sessionMeta, { total: 25, hasMore: true });

  act(() => emit({ kind: 'session_archived', sessionId: 'unloaded-archived', provider: 'opencode', projectId: project.projectId, projectSessionTotal: 24 }));
  assert.deepEqual(result.current.projects[0]?.sessionMeta, { total: 24, hasMore: true });
});

test.each([
  ['opencode', 'claude'],
  ['claude', 'opencode'],
])('the sidebar counts simultaneous %s and %s insertions once each', async (firstProvider, secondProvider) => {
  const project = buildProject([{
    id: 'existing', summary: 'existing', lastActivity: '2025-12-01T00:00:00.000Z', __provider: 'codex',
  }]);
  respondWith([project]);
  const { result } = await renderProjectsState(vi.fn(), 'existing');
  await waitFor(() => assert.deepEqual(result.current.projects[0]?.sessionMeta, { total: 1, hasMore: false }));

  for (const provider of [firstProvider, secondProvider]) {
    const upsert = buildUpsert(null);
    const sessionId = `${provider}-new`;
    act(() => emit({ ...upsert, provider, sessionId, projectSessionTotal: 3, session: { ...upsert.session, id: sessionId } }));
  }

  assert.deepEqual(result.current.projects[0]?.sessions?.map(({ id }) => id).sort(), ['claude-new', 'existing', 'opencode-new']);
  assert.deepEqual(result.current.projects[0]?.sessionMeta, { total: 3, hasMore: false });
});
