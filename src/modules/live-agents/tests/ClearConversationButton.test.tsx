import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { expect, test, vi } from 'vitest';

import ClearConversationButton from '@/modules/live-agents/ClearConversationButton';
import type { AgentWindow } from '@/shared/hooks/useAgentWindows';

const clearConversation = vi.hoisted(() => vi.fn());

vi.mock('@/shared/hooks/useAgentWindows', () => ({
  useAgentWindows: () => ({ clearConversation }),
}));

test('the Pi new-dialogue action uses an icon and opens the returned session', async () => {
  const agent: AgentWindow = {
    provider: 'pi',
    sessionId: 'original',
    providerSessionId: 'native',
    title: null,
    projectPath: null,
    location: 'tmux',
    windowName: null,
    pid: null,
    activity: 'idle',
    duplicateProcesses: false,
  };
  clearConversation.mockResolvedValueOnce('new-dialogue');

  render(
    <MemoryRouter>
      <Routes>
        <Route path="/" element={<ClearConversationButton agent={agent} />} />
        <Route path="/session/new-dialogue" element={<p>New session opened</p>} />
      </Routes>
    </MemoryRouter>,
  );

  const button = screen.getByRole('button', { name: 'Новый диалог' });
  expect(button.textContent).toBe('');
  expect(button.querySelector('svg.lucide-eraser')).not.toBeNull();
  expect(button.title).toContain('/new');
  fireEvent.click(button);

  expect(clearConversation).toHaveBeenCalledWith('original');
  expect(await screen.findByText('New session opened')).toBeTruthy();
});
