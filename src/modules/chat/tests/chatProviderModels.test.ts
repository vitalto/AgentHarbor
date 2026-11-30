import assert from 'node:assert/strict';

import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test, vi } from 'vitest';

import type { Project } from '@/shared/types';
import { resetUserPreferences, writeUserPreference } from '@/shared/userSettings';

/**
 * The provider's default model is kept in a Record keyed by provider. These
 * tests pin that it is read from and persisted to the provider's own storage key.
 */

const okJson = (data: unknown) => Promise.resolve({
  ok: true,
  json: async () => data,
});

const { models } = vi.hoisted(() => ({ models: vi.fn() }));

vi.mock('@/shared/api', () => ({
  api: {
    // The preference store PATCHes through api.user; it is stubbed rather than
    // exercised here, which keeps these tests about the model record.
    user: {
      preferences: () => okJson({ success: true, preferences: {} }),
      savePreferences: () => okJson({ success: true, preferences: {} }),
    },
    providers: {
      models,
      capabilities: () => okJson({ success: true, data: null }),
      sessionActiveModel: () => okJson({ success: true, data: null }),
      setSessionActiveModel: () => okJson({ success: true, data: null }),
      setSessionActiveEffort: () => okJson({ success: true, data: null }),
      createModel: () => okJson({ success: true, data: null }),
      updateModel: () => okJson({ success: true, data: null }),
      removeModel: () => okJson({ success: true, data: null }),
    },
  },
}));

const renderProviderState = async () => {
  const { useChatProviderState } = await import(
    '@/modules/chat/hooks/useChatProviderState'
  );
  return renderHook(() =>
    useChatProviderState({ selectedSession: null, selectedProject: null }),
  );
};

beforeEach(() => {
  models.mockReset().mockImplementation(() => okJson({ success: true, data: null }));
  localStorage.clear();
  // The preference store is a module-level singleton, so its in-memory copy
  // outlives localStorage.clear() and would leak one test's writes into the next.
  resetUserPreferences();
});

afterEach(() => {
  vi.resetModules();
});

test('the provider reads its model from its own storage key', async () => {
  localStorage.setItem('claude-model', 'claude-stored');

  const { result } = await renderProviderState();

  await waitFor(() => {
    assert.equal(result.current.providerModels.claude, 'claude-stored');
  });
});

test('choosing a model persists it under the provider’s key', async () => {
  const { result } = await renderProviderState();
  await waitFor(() => {
    assert.ok(result.current.providerModels.claude);
  });

  act(() => {
    result.current.setStoredProviderModel('claude', 'claude-chosen');
  });

  assert.equal(result.current.providerModels.claude, 'claude-chosen');
  assert.equal(localStorage.getItem('claude-model'), 'claude-chosen');
});

test('setting the same model twice keeps the record identity stable', async () => {
  const { result } = await renderProviderState();
  await waitFor(() => {
    assert.ok(result.current.providerModels.claude);
  });

  act(() => {
    result.current.setStoredProviderModel('claude', 'pinned');
  });
  const afterFirst = result.current.providerModels;

  act(() => {
    result.current.setStoredProviderModel('claude', 'pinned');
  });

  assert.equal(
    result.current.providerModels,
    afterFirst,
    'a no-op write must not allocate a new record and wake consumers',
  );
});

test('the active provider’s model is what currentProviderModel reports', async () => {
  // The provider selection is a stored preference; the per-provider model is
  // still a plain localStorage key.
  writeUserPreference('selectedProvider', 'claude');
  localStorage.setItem('claude-model', 'claude-active');

  const { result } = await renderProviderState();

  await waitFor(() => {
    assert.equal(result.current.provider, 'claude');
  });
  assert.equal(result.current.currentProviderModel, 'claude-active');
});


test('selects OpenCode and loads models from the current project across project switches', async () => {
  const first: Project = { projectId: 'first', displayName: 'First', fullPath: '/work/first' };
  const second: Project = { projectId: 'second', displayName: 'Second', fullPath: '/work/second' };
  const firstCatalog = { DEFAULT: 'default', OPTIONS: [{ value: 'local/first', label: 'First model' }] };
  const secondCatalog = { DEFAULT: 'default', OPTIONS: [{ value: 'local/second', label: 'Second model' }] };
  let releaseFirst: () => void = () => { throw new Error('First request was not made'); };
  models.mockImplementation((provider, workspacePath) => {
    if (provider === 'opencode' && workspacePath === first.fullPath) {
      return new Promise((resolve) => {
        releaseFirst = () => resolve(okJson({ success: true, data: { models: firstCatalog } }));
      });
    }
    return okJson({ success: true, data: provider === 'opencode' ? { models: secondCatalog } : null });
  });
  writeUserPreference('selectedProvider', 'opencode');

  const { useChatProviderState } = await import('@/modules/chat/hooks/useChatProviderState');
  const { result, rerender } = renderHook(
    ({ project }) => useChatProviderState({ selectedSession: null, selectedProject: project }),
    { initialProps: { project: first } },
  );
  expectOpenCodeRequest(first);
  assert.equal(result.current.provider, 'opencode');

  rerender({ project: second });
  expectOpenCodeRequest(second);
  await waitFor(() => assert.deepEqual(result.current.providerModelCatalog.opencode, secondCatalog));
  await act(async () => releaseFirst());
  assert.deepEqual(result.current.providerModelCatalog.opencode, secondCatalog);
});

function expectOpenCodeRequest(project: Project) {
  assert.ok(models.mock.calls.some(([provider, workspacePath]) => (
    provider === 'opencode' && workspacePath === project.fullPath
  )));
}
