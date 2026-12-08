import assert from 'node:assert/strict';

import { act, renderHook } from '@testing-library/react';
import type { FormEvent } from 'react';
import { beforeEach, test, vi } from 'vitest';

import { useChatComposerState } from '@/modules/chat/hooks/useChatComposerState';
import { api } from '@/shared/api';
import { readDraftText, resetChatDrafts, writeDraftText } from '@/shared/chatDrafts';
import type { PermissionMode, Project, ProjectSession } from '@/shared/types';

/**
 * Drafts used to be keyed by project, so every session in a project shared one
 * draft and switching sessions carried the previous one's half-typed message
 * across. They are keyed by session now (and by project only for a chat that
 * has not been sent yet), which is what lets a draft be picked up on another
 * device against the session it belongs to.
 *
 * These tests drive the real hook, so the effect ordering that decides which
 * scope a keystroke lands in is exercised rather than described.
 */

const PROJECT: Project = {
  projectId: 'project-1',
  displayName: 'Project One',
  fullPath: '/tmp/project-one',
};

// The composer only ever reaches the network through these; stubbing them keeps
// the test about draft scoping rather than about fetch behaviour in jsdom.
vi.mock('@/shared/api', () => {
  const okJson = (data: unknown) => Promise.resolve({ ok: true, json: async () => data });
  return {
    api: {
      user: {
        drafts: () => okJson({ success: true, drafts: [] }),
        saveDraft: () => okJson({ success: true }),
        deleteDraft: () => okJson({ success: true }),
        preferences: () => okJson({ success: true, preferences: {} }),
        savePreferences: () => okJson({ success: true, preferences: {} }),
      },
      providers: { skills: () => okJson({ data: { skills: [] } }) },
      assets: { uploadFiles: vi.fn(async () => ({ ok: true, json: async () => ({ attachments: [{ name: 'note.txt', path: 'stored-note.txt' }] }) })) },
      commands: {
        list: () => okJson({ builtIn: [{ name: '/models', namespace: 'builtin' }] }),
        execute: vi.fn(() => new Promise<Response>(() => {})),
      },
      getFiles: () => okJson([]),
      files: { search: () => okJson({ success: true, files: [] }) },
    },
  };
});

const renderComposer = (selectedSession: ProjectSession | null, options: Partial<Parameters<typeof useChatComposerState>[0]> = {}) => renderHook(
  ({ session }: { session: ProjectSession | null }) => useChatComposerState({
    selectedProject: PROJECT,
    selectedSession: session,
    currentSessionId: session?.id ?? null,
    provider: 'claude',
    permissionMode: 'default',
    cyclePermissionMode: () => undefined,
    resolvePermissionModeForProvider: () => 'default' as PermissionMode,
    currentProviderModel: 'test-model',
    currentProviderEffort: 'medium',
    isLoading: false,
    canAbortSession: false,
    tokenBudget: null,
    sendMessage: () => undefined,
    scrollToBottom: () => undefined,
    addMessage: () => undefined,
    setIsUserScrolledUp: () => undefined,
    setPendingPermissionRequests: () => undefined,
    ...options,
    ...(session?.provider && { provider: session.provider }),
  }),
  { initialProps: { session: selectedSession } },
);

beforeEach(() => {
  localStorage.clear();
  // The drafts store is a module-level singleton, so its in-memory copy
  // outlives localStorage.clear() and would leak one test's drafts into the next.
  resetChatDrafts();
  vi.mocked(api.commands.execute).mockClear();
});

test('opening the model picker is immediate and preserves the compose draft', async () => {
  const { result } = renderComposer({ id: 'session-a', provider: 'codex' });
  await act(async () => result.current.setInput('My unsent message'));

  act(() => result.current.showModelsModal());

  assert.equal(result.current.commandModalPayload?.kind, 'models');
  assert.equal(result.current.input, 'My unsent message');
  assert.equal(vi.mocked(api.commands.execute).mock.calls.length, 0);
});

test('submitting /models opens the same picker without waiting for the server', async () => {
  const { result } = renderComposer({ id: 'session-a', provider: 'codex' });
  await act(async () => result.current.setInput('/models'));
  await act(() => result.current.handleSubmit({ preventDefault() {} } as FormEvent<HTMLFormElement>));

  assert.equal(result.current.commandModalPayload?.kind, 'models');
  assert.equal(result.current.input, '');
  assert.equal(vi.mocked(api.commands.execute).mock.calls.length, 0);
});

test('a draft is stored under the open session, not the project', async () => {
  const view = renderComposer({ id: 'session-a' });

  await act(async () => {
    view.result.current.setInput('for session A');
  });

  assert.equal(readDraftText('session-a'), 'for session A');
  assert.equal(readDraftText(`project:${PROJECT.projectId}`), '');
});

test('a chat with no session yet is stored under its project', async () => {
  const view = renderComposer(null);

  await act(async () => {
    view.result.current.setInput('not sent yet');
  });

  assert.equal(readDraftText(`project:${PROJECT.projectId}`), 'not sent yet');
});

test('switching sessions swaps the draft instead of carrying it across', async () => {
  writeDraftText('session-b', 'for session B');
  const view = renderComposer({ id: 'session-a' });

  await act(async () => {
    view.result.current.setInput('for session A');
  });

  await act(async () => {
    view.rerender({ session: { id: 'session-b' } });
  });

  assert.equal(view.result.current.input, 'for session B');
  assert.equal(
    readDraftText('session-a'),
    'for session A',
    "the previous session's draft must survive the switch",
  );
  assert.equal(
    readDraftText('session-b'),
    'for session B',
    "the new session's draft must not be overwritten by the previous one's text",
  );
});

test('switching back restores the draft that was left behind', async () => {
  const view = renderComposer({ id: 'session-a' });

  await act(async () => {
    view.result.current.setInput('for session A');
  });
  await act(async () => {
    view.rerender({ session: { id: 'session-b' } });
  });
  await act(async () => {
    view.rerender({ session: { id: 'session-a' } });
  });

  assert.equal(view.result.current.input, 'for session A');
});

test('a draft written on another device is picked up while the session is open', async () => {
  const view = renderComposer({ id: 'session-a' });

  await act(async () => {
    // Stands in for a hydrate delivering what was typed elsewhere.
    writeDraftText('session-a', 'typed on the phone');
  });

  assert.equal(view.result.current.input, 'typed on the phone');
});

test('clearing the composer clears that session\'s stored draft', async () => {
  const view = renderComposer({ id: 'session-a' });

  await act(async () => {
    view.result.current.setInput('typed');
  });
  assert.equal(readDraftText('session-a'), 'typed');

  await act(async () => {
    view.result.current.setInput('');
  });

  assert.equal(readDraftText('session-a'), '');
});

test('a refused OpenCode attachment restores the matching draft and reuses its upload and delivery ID', async () => {
  const send = vi.fn();
  const view = renderComposer({ id: 'session-a' }, { provider: 'opencode', sendMessage: send });
  const file = new File(['original'], 'note.txt');
  await act(async () => {
    view.result.current.setInput('attachment draft');
    view.result.current.setAttachedFiles([file]);
  });
  const submit = () => view.result.current.handleSubmit({ preventDefault() {} } as FormEvent<HTMLFormElement>);
  await act(submit);
  const frame = send.mock.calls.at(-1)![0];
  assert.ok(frame.clientMessageId);
  assert.equal(view.result.current.input, '');
  await act(async () => view.result.current.settleAttachmentInput('session-a', 'another-input', false));
  assert.equal(view.result.current.input, '');
  await act(async () => view.result.current.settleAttachmentInput('session-a', frame.clientMessageId, false));
  assert.equal(view.result.current.input, 'attachment draft');
  assert.deepEqual(view.result.current.attachedFiles, [file]);
  await act(async () => view.result.current.settleAttachmentInput('session-a', frame.clientMessageId, false));
  const uploads = vi.mocked(api.assets.uploadFiles).mock.calls.length;
  await act(submit);
  assert.equal(send.mock.calls.at(-1)![0].clientMessageId, frame.clientMessageId);
  assert.equal(vi.mocked(api.assets.uploadFiles).mock.calls.length, uploads);
  await act(async () => view.result.current.setInput('newer manual text'));
  await act(async () => view.result.current.settleAttachmentInput('session-a', frame.clientMessageId, false));
  assert.equal(view.result.current.input, 'newer manual text');
  assert.deepEqual(view.result.current.attachedFiles, []);
});

test('a late native acknowledgement clears only the unchanged restored OpenCode attachment', async () => {
  const send = vi.fn();
  const view = renderComposer({ id: 'session-a' }, { provider: 'opencode', sendMessage: send });
  const file = new File(['original'], 'note.txt');
  await act(async () => view.result.current.setAttachedFiles([file]));
  await act(() => view.result.current.handleSubmit({ preventDefault() {} } as FormEvent<HTMLFormElement>));
  const { clientMessageId } = send.mock.calls.at(-1)![0];
  await act(async () => view.result.current.settleAttachmentInput('session-a', clientMessageId, false));
  assert.deepEqual(view.result.current.attachedFiles, [file]);
  await act(async () => view.result.current.settleAttachmentInput('session-a', clientMessageId, true));
  assert.deepEqual(view.result.current.attachedFiles, []);
});

test('switching after an OpenCode refusal never sends A files from composer B', async () => {
  const send = vi.fn();
  const view = renderComposer({ id: 'session-a' }, { provider: 'opencode', sendMessage: send });
  const aFile = new File(['secret A'], 'note.txt');
  await act(async () => {
    view.result.current.setInput('session A text');
    view.result.current.setAttachedFiles([aFile]);
  });
  const submit = () => view.result.current.handleSubmit({ preventDefault() {} } as FormEvent<HTMLFormElement>);
  await act(submit);
  await act(async () => view.result.current.settleAttachmentInput('session-a', send.mock.calls.at(-1)![0].clientMessageId, false));
  assert.deepEqual(view.result.current.attachedFiles, [aFile]);
  await act(async () => view.rerender({ session: { id: 'session-b', provider: 'codex' } }));
  assert.equal(view.result.current.input, '');
  await act(async () => view.result.current.setInput('session B text'));
  await act(submit);
  const sentToB = send.mock.calls.at(-1)![0];
  assert.equal(sentToB.sessionId, 'session-b');
  assert.equal(sentToB.content, 'session B text');
  assert.deepEqual(sentToB.options.attachments, []);
  await act(async () => view.rerender({ session: { id: 'session-a' } }));
  assert.deepEqual(view.result.current.attachedFiles, [aFile]);
  await act(submit);
  assert.equal(send.mock.calls.at(-1)![0].clientMessageId, send.mock.calls[0][0].clientMessageId);
});

test('a refusal received while another chat is open restores files only to the original session', async () => {
  const send = vi.fn();
  const view = renderComposer({ id: 'session-a' }, { provider: 'opencode', sendMessage: send });
  const file = new File(['A'], 'note.txt');
  await act(async () => { view.result.current.setInput('from A'); view.result.current.setAttachedFiles([file]); });
  await act(() => view.result.current.handleSubmit({ preventDefault() {} } as FormEvent<HTMLFormElement>));
  const { clientMessageId } = send.mock.calls.at(-1)![0];
  await act(async () => view.rerender({ session: { id: 'session-b' } }));
  await act(async () => view.result.current.setInput('from B'));
  await act(async () => view.result.current.settleAttachmentInput('session-a', clientMessageId, false));
  assert.equal(view.result.current.input, 'from B');
  assert.deepEqual(view.result.current.attachedFiles, []);
  await act(async () => view.rerender({ session: { id: 'session-a' } }));
  assert.equal(view.result.current.input, 'from A');
  assert.deepEqual(view.result.current.attachedFiles, [file]);
  assert.equal(send.mock.calls.length, 1);
});
