import assert from 'node:assert/strict';

import { act, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { test, vi } from 'vitest';

import '@/modules/i18n';

const subagents = [
  { agentId: 'a1', description: 'Прогрев шейдеров', agentType: 'general-purpose', background: true, running: true, startedAt: null, updatedAt: new Date().toISOString() },
  { agentId: 'a2', description: 'Разведка: пакет', agentType: 'Explore', background: false, running: false, startedAt: null, updatedAt: new Date(Date.now() - 3_600_000).toISOString() },
];

const { sendMessage } = vi.hoisted(() => ({ sendMessage: vi.fn() }));

vi.mock('@/shared/api', () => ({
  api: {
    sessionSubagents: vi.fn(async (id: string) => Response.json({
      success: true,
      data: id === 'open-code-session' ? [
        { ...subagents[0], agentId: 'native-agent-1', description: 'Native child', canStop: true },
        { ...subagents[0], agentId: 'native-agent-2', description: 'Unconfirmed child', canStop: false },
      ] : subagents,
    })),
    subagentActivity: vi.fn(async () => new Response(JSON.stringify({ success: true, data: { agent: { id: 'a1', status: 'running' }, activity: [], activityCount: 0 } }))),
  },
}));

vi.mock('@/shared/context/WebSocketContext', () => ({
  useWebSocket: () => ({ sendMessage, subscribe: () => () => undefined }),
}));

test('shows how many subagents work, lists the running ones, and reveals finished ones on demand', { timeout: 30_000 }, async () => {
  const { default: SessionAgentsPanel } = await import('@/modules/chat/composer/SessionAgentsPanel');
  await act(async () => {
    render(<SessionAgentsPanel sessionId="s1" createDiff={() => []} />);
  });

  assert.ok(screen.getByText(/Agents · 1 working · 1 finished/));
  assert.equal(screen.queryByText('Прогрев шейдеров'), null, 'collapsed until clicked');

  fireEvent.click(screen.getByText(/Agents · 1 working/));
  assert.ok(screen.getByText('Прогрев шейдеров'));
  assert.equal(screen.queryByText('Разведка: пакет'), null, 'finished agents are folded away');

  fireEvent.click(screen.getByText('Show finished (1)'));
  assert.ok(screen.getByText('Разведка: пакет'));
});

test('stops only a native subagent that advertises the exact action', async () => {
  const { default: SessionAgentsPanel } = await import('@/modules/chat/composer/SessionAgentsPanel');
  render(<SessionAgentsPanel sessionId="open-code-session" createDiff={() => []} />);
  fireEvent.click(await screen.findByText(/Agents.*2 working/));

  assert.ok(screen.getByText('Unconfirmed child'));
  assert.equal(screen.queryByRole('button', { name: 'Stop Unconfirmed child' }), null);
  fireEvent.click(screen.getByRole('button', { name: 'Stop Native child' }));
  assert.deepEqual(sendMessage.mock.calls, [[{
    type: 'chat.stop-task', sessionId: 'open-code-session', taskId: 'native-agent-1',
  }]]);
});
