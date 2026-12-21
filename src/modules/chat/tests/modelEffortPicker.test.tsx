import assert from 'node:assert/strict';

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { test, vi } from 'vitest';

import '@/modules/i18n';
import CommandResultModal from '@/modules/chat/modals/CommandResultModal';
import ComposerModelButton from '@/modules/chat/composer/ComposerModelButton';
import { useSessionLastReply } from '@/modules/chat/hooks/useSessionLastReply';
import type { LLMProvider, ProviderModelsDefinition, SessionLastReply } from '@/shared/types';

const okJson = (data: unknown) => Promise.resolve({ ok: true, json: async () => data });

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionLastReply: () => okJson({ success: true, data: { model: 'claude-opus-5-5', effort: 'high' } }),
    },
  },
}));

const CATALOG: Partial<Record<LLMProvider, ProviderModelsDefinition>> = {
  claude: {
    OPTIONS: [
      { value: 'default', label: 'Default (recommended)', isCustom: false },
      {
        value: 'opus',
        label: 'Opus',
        isCustom: false,
        effort: { default: 'high', values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] },
      },
      { value: 'my-model-id', label: 'My Model', isCustom: true, recordId: 3 },
    ],
    DEFAULT: 'default',
  },
};

const NO_MODEL_ACTIONS = {
  create: async () => undefined,
  update: async () => undefined,
  remove: async () => undefined,
};

const mockSelectEffort = () => vi.fn(async (_provider: LLMProvider, effort: string) => ({
  scope: 'session' as const,
  effort,
}));

const modelsModal = (
  onSelectProviderEffort = mockSelectEffort(),
  providerModelCatalog = CATALOG,
  lastReply: SessionLastReply = { model: 'claude-opus-5-5', effort: 'high' },
  providerModelsLoading = false,
) => (
  <CommandResultModal
    payload={{ kind: 'models' }}
    onClose={() => undefined}
    providerModelCatalog={providerModelCatalog}
    providerModelActions={NO_MODEL_ACTIONS}
    providerModelsLoading={providerModelsLoading}
    lastReply={lastReply}
    activeProvider="claude"
    activeProviderModel="opus"
    currentSessionId="session-1"
    onSelectProviderModel={async (_provider, model) => ({ scope: 'session', model })}
    activeProviderEffort="default"
    onSelectProviderEffort={onSelectProviderEffort}
  />
);

test('a built-in model card names the model once; a custom one also shows its ID', () => {
  render(modelsModal());

  const opusCard = screen.getByRole('button', { name: 'Select model opus' });
  assert.equal(within(opusCard).queryByText('opus'), null);
  const customCard = screen.getByRole('button', { name: 'Select model my-model-id' });
  assert.ok(within(customCard).getByText('my-model-id'));
});

test('the models dialog offers the current model\'s effort levels and says what the last reply ran at', async () => {
  const onSelectProviderEffort = mockSelectEffort();
  render(modelsModal(onSelectProviderEffort));

  const picker = screen.getByTestId('effort-picker');
  const levels = within(picker).getAllByRole('button').map((button) => button.textContent);
  assert.deepEqual(levels, ['Default', 'low', 'high', 'max']);
  assert.equal(within(picker).getByRole('button', { name: 'Default' }).getAttribute('aria-pressed'), 'true');
  assert.ok(screen.getByText(/the last reply ran at high/));

  fireEvent.click(within(picker).getByRole('button', { name: 'max' }));

  await waitFor(() => assert.ok(screen.getByText('Effort switches to max with your next message.')));
  assert.deepEqual(onSelectProviderEffort.mock.calls[0], ['claude', 'max', 'session-1']);
});

test('the open dialog shows models as the catalog arrives and adds reply details independently', () => {
  const selectEffort = mockSelectEffort();
  const noReply = { model: null, effort: null };
  const view = render(modelsModal(selectEffort, {}, noReply, true));
  assert.ok(screen.getByRole('dialog'));
  assert.match(screen.getByRole('status').textContent ?? '', /Loading models/);

  view.rerender(modelsModal(selectEffort, CATALOG, noReply));
  assert.ok(screen.getByRole('button', { name: 'Select model opus' }));
  assert.equal(screen.queryByText(/Last reply by/), null);

  view.rerender(modelsModal(selectEffort));
  assert.ok(screen.getByText(/Last reply by/));
});

function ModelButton({ provider, followsClaudeModel, selectedModelLabel, selectedEffort }: {
  provider: LLMProvider;
  followsClaudeModel: boolean;
  selectedModelLabel: string;
  selectedEffort: string;
}) {
  const lastReply = useSessionLastReply(provider, 'session-1', false);
  return (
    <ComposerModelButton
      provider={provider}
      lastReply={lastReply}
      followsClaudeModel={followsClaudeModel}
      selectedModelLabel={selectedModelLabel}
      selectedEffort={selectedEffort}
      onClick={() => undefined}
    />
  );
}

test('on Claude\'s own settings the composer button shows what the last reply ran with', async () => {
  render(
    <ModelButton
      provider="claude"
      followsClaudeModel
      selectedModelLabel="Default (recommended)"
      selectedEffort="default"
    />,
  );

  const button = screen.getByTestId('composer-model-button');
  await waitFor(() => assert.equal(button.textContent, 'Opus· high'));
});

test('an explicit choice is shown as chosen, ahead of the last reply', async () => {
  render(
    <ModelButton
      provider="claude"
      followsClaudeModel={false}
      selectedModelLabel="Sonnet"
      selectedEffort="low"
    />,
  );

  const button = screen.getByTestId('composer-model-button');
  await waitFor(() => assert.match(button.title, /Last reply: claude-opus-5-5, high effort/));
  assert.equal(button.textContent, 'Sonnet· low');
});

test('OpenCode shows its newly selected project default even when the previous reply used another model and variant', async () => {
  render(<ModelButton provider="opencode" followsClaudeModel selectedModelLabel="Harbor First" selectedEffort="default" />);
  const button = screen.getByTestId('composer-model-button');
  await waitFor(() => assert.match(button.title, /Last reply:/));
  assert.equal(button.textContent, 'Harbor First');
});

test('Pi always shows effort and explains Default with the current native level', () => {
  const button = (liveEffort?: string | null) => (
    <ComposerModelButton
      provider="pi"
      lastReply={{ model: null, effort: null, liveEffort }}
      followsClaudeModel={false}
      selectedModelLabel="Agent"
      selectedEffort="default"
      catalogEffort="high"
      onClick={() => undefined}
    />
  );
  const view = render(button());
  const trigger = screen.getByRole('button', { name: 'Change model and reasoning effort' });
  assert.match(trigger.textContent ?? '', /Effort high \(Default\)/);
  view.rerender(button('low'));
  assert.match(trigger.textContent ?? '', /Effort low \(Default\)/);
  view.rerender(button(null));
  assert.match(trigger.textContent ?? '', /Effort Default/);
});
