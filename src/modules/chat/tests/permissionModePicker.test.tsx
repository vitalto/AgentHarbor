import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { test, vi } from 'vitest';

let agent = 'plan';
const setOpenCodeAgent = vi.fn(async (_id: string, value: string) => {
  agent = value;
  return new Response(JSON.stringify({ success: true, data: { agent } }));
});
let currentMode = 'bypassPermissions';
const setPermissionMode = vi.fn(async (_sessionId: string, mode: string) => {
  currentMode = mode;
  return new Response(JSON.stringify({ success: true, data: { mode } }));
});

vi.mock('@/shared/api', () => ({
  api: {
    providers: {
      sessionActiveModel: (_provider: string, id: string) => Promise.resolve(new Response(JSON.stringify({ data: { agent, agents: id === 'same' ? ['build', 'plan'] : ['plan', 'review'] } }))),
      setOpenCodeAgent,
      permissionMode: vi.fn(async () => new Response(JSON.stringify({ success: true, data: { mode: currentMode } }))),
      setPermissionMode: (sessionId: string, mode: string) => setPermissionMode(sessionId, mode),
    },
  },
}));

test('shows the window\'s mode and switches it on choice', async () => {
  const { default: PermissionModePicker } = await import('@/modules/chat/composer/PermissionModePicker');
  await act(async () => {
    render(<PermissionModePicker sessionId="s1" />);
  });
  const select = screen.getByLabelText('Permission mode') as HTMLSelectElement;
  assert.equal(select.value, 'bypassPermissions');

  await act(async () => {
    fireEvent.change(select, { target: { value: 'plan' } });
  });
  assert.deepEqual(setPermissionMode.mock.calls, [['s1', 'plan']]);
  assert.equal((screen.getByLabelText('Permission mode') as HTMLSelectElement).value, 'plan');
});

test('the OpenCode agent picker uses the agents visible in this session', async () => {
  const { default: PermissionModePicker } = await import('@/modules/chat/composer/PermissionModePicker');
  await act(async () => { render(<PermissionModePicker sessionId="native" provider="opencode" />); });
  const control = screen.getByRole('combobox', { name: 'OpenCode agent' }) as HTMLSelectElement;
  assert.equal(control.value, 'plan');
  assert.deepEqual([...control.options].map(option => option.value), ['plan', 'review']);
  await act(async () => { fireEvent.change(control, { target: { value: 'review' } }); });
  assert.equal(control.value, 'review');
  assert.deepEqual(setOpenCodeAgent.mock.calls, [['native', 'review']]);
});

test('returning to the same mounted Chat reads an agent changed in Shell without focusing the picker', async () => {
  const { default: PermissionModePicker } = await import('@/modules/chat/composer/PermissionModePicker');
  const picker = (isActive: boolean) => <PermissionModePicker sessionId="same" provider="opencode" isActive={isActive} />;
  agent = 'build';
  const view = render(picker(true));
  const select = screen.getByRole('combobox', { name: 'OpenCode agent' }) as HTMLSelectElement;
  await waitFor(() => assert.equal(select.value, 'build'));
  view.rerender(picker(false));
  agent = 'plan';
  await act(async () => view.rerender(picker(true)));
  assert.equal(select.value, 'plan');
});
