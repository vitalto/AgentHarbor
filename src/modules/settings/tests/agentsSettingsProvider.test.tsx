import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

import '@/modules/i18n';
import AgentsSettingsTab from '@/modules/settings/tabs/agents-settings/AgentsSettingsTab';
import type { ProviderAuthStatus } from '@/shared/types';

const { readShutdownWhenIdle, saveAgentSettings } = vi.hoisted(() => ({
  readShutdownWhenIdle: vi.fn(),
  saveAgentSettings: vi.fn(),
}));
function runtimeSettings(overrides: Record<string, number> = {}) {
  const defaults = { idleCloseMinutes: 60, attachmentRetentionDays: 7, backgroundReminderMinutes: 60,
    apiErrorRetryAttempts: 3, apiErrorRetryDelayMinutes: 1 };
  const limits = {
    idleCloseMinutes: { minimum: 0, maximum: 10080 },
    attachmentRetentionDays: { minimum: 1, maximum: 365 },
    backgroundReminderMinutes: { minimum: 0, maximum: 10080 },
    apiErrorRetryAttempts: { minimum: 0, maximum: 10 },
    apiErrorRetryDelayMinutes: { minimum: 1, maximum: 60 },
  };
  return Response.json({ settings: { values: { ...defaults, idleCloseMinutes: 30, ...overrides }, defaults, limits } });
}

vi.mock('@/shared/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  api: {
    providers: { claudeSettingsPermissions: async () => Response.json({ success: true, data: { sources: [] } }) },
    settings: { agentSettings: async () => runtimeSettings(), saveAgentSettings },
    power: { shutdownWhenIdle: readShutdownWhenIdle },
  },
}));

describe('agent selection in settings', () => {
  it('shows the OpenCode installation status and opens its login terminal', () => {
    const status: ProviderAuthStatus = { authenticated: false, email: null, method: null, error: null, loading: false };
    const onLogin = vi.fn();
    render(<AgentsSettingsTab
      providerAuthStatus={{ claude: status, codex: status, opencode: { ...status, installed: false }, antigravity: status }}
      onProviderLogin={onLogin}
      claudePermissions={{ allowedTools: [], disallowedTools: [], skipPermissions: false }}
      onClaudePermissionsChange={vi.fn()} projects={[]}
    />);
    fireEvent.click(screen.getByRole('button', { name: 'OpenCode' }));
    expect(screen.getByRole('heading', { name: 'OpenCode' })).toBeTruthy();
    expect(screen.getByText(/OpenCode CLI is missing/i)).toBeTruthy();
    expect(screen.getByRole('tab', { name: /MCP/i })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /skills/i })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^login$/i }));
    expect(onLogin).toHaveBeenCalledWith('opencode');
  });

  it('opens the Codex account and only offers settings supported by its provider', () => {
    const status: ProviderAuthStatus = { authenticated: false, email: null, method: null, error: null, loading: false };
    const onLogin = vi.fn();
    render(<AgentsSettingsTab
      providerAuthStatus={{ claude: status, codex: status, opencode: status, antigravity: status }} onProviderLogin={onLogin}
      claudePermissions={{ allowedTools: [], disallowedTools: [], skipPermissions: false }}
      onClaudePermissionsChange={vi.fn()} projects={[]}
    />);
    fireEvent.click(screen.getByRole('button', { name: 'Claude' }));
    fireEvent.click(screen.getByRole('tab', { name: /permissions/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
    expect(screen.getByRole('heading', { name: 'Codex' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: /permissions/i })).toBeNull();
    expect(screen.getByRole('tab', { name: /MCP/i })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /skills/i })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /log.?in|sign.?in/i }));
    expect(onLogin).toHaveBeenCalledWith('codex');
  });

  it('shows the local Pi SDK status in Agents without offering account login', () => {
    const status: ProviderAuthStatus = { authenticated: false, email: null, method: null, error: null, loading: false };
    const props = {
      onProviderLogin: vi.fn(),
      claudePermissions: { allowedTools: [], disallowedTools: [], skipPermissions: false },
      onClaudePermissionsChange: vi.fn(),
      projects: [],
    };
    const otherProviders = { claude: status, codex: status, opencode: status, antigravity: status };
    const { rerender } = render(<AgentsSettingsTab {...props} providerAuthStatus={otherProviders} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pi' }));
    expect(screen.getByRole('heading', { name: 'Pi' })).toBeTruthy();
    expect(screen.getByText('Checking the local Pi SDK...')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Runtime' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /MCP/i })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Skills' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Extensions' })).toBeTruthy();

    rerender(<AgentsSettingsTab {...props} providerAuthStatus={{
      ...otherProviders, pi: { ...status, installed: true, authenticated: true, method: 'local' },
    }} />);
    expect(screen.getByText('The local Pi SDK is available.')).toBeTruthy();

    rerender(<AgentsSettingsTab {...props} providerAuthStatus={{
      ...otherProviders, pi: { ...status, installed: false, error: 'LocalAgentLab is unavailable.' },
    }} />);
    expect(screen.getByText('LocalAgentLab is unavailable.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /log.?in|sign.?in/i })).toBeNull();
    expect(props.onProviderLogin).not.toHaveBeenCalled();
  });

  it.each(['Codex', 'OpenCode', 'Antigravity', 'Pi'])('edits common agent settings from %s Runtime', async (provider) => {
    const status: ProviderAuthStatus = { authenticated: false, email: null, method: null, error: null, loading: false };
    saveAgentSettings.mockClear().mockImplementation(async (changes) => runtimeSettings(changes));
    readShutdownWhenIdle.mockImplementation(async () => Response.json({
      data: { armed: false, shutdownAt: null, quietPeriodMs: 60_000, shutdownDelaySeconds: 60 },
    }));
    render(<AgentsSettingsTab
      providerAuthStatus={{ claude: status, codex: status, opencode: status, antigravity: status }} onProviderLogin={vi.fn()}
      claudePermissions={{ allowedTools: [], disallowedTools: [], skipPermissions: false }}
      onClaudePermissionsChange={vi.fn()} projects={[]}
    />);
    fireEvent.click(screen.getByRole('button', { name: provider }));
    fireEvent.click(screen.getByRole('tab', { name: 'Runtime' }));
    const timeout = await screen.findByRole('spinbutton', { name: /close idle agents after/i });
    expect((timeout as HTMLInputElement).value).toBe('30');
    expect((screen.getByRole('spinbutton', { name: /keep pasted files/i }) as HTMLInputElement).value).toBe('7');
    expect(screen.getByRole('switch', { name: /shut down when all agents finish/i }).getAttribute('aria-checked')).toBe('false');
    for (const [name, label, value] of [
      ['idleCloseMinutes', /close idle agents after/i, 0],
      ['backgroundReminderMinutes', /remind about background commands/i, 12],
      ['apiErrorRetryAttempts', /continue after a network error/i, 0],
      ['apiErrorRetryDelayMinutes', /first retry after/i, 5],
      ['attachmentRetentionDays', /keep pasted files/i, 14],
    ] as const) {
      const input = screen.getByRole('spinbutton', { name: label });
      fireEvent.change(input, { target: { value: String(value) } });
      fireEvent.blur(input);
      await waitFor(() => expect(saveAgentSettings).toHaveBeenCalledWith({ [name]: value }));
      await waitFor(() => expect((screen.getByRole('spinbutton', { name: label }) as HTMLInputElement).disabled).toBe(false));
    }
  });

  it('explains which OpenCode sessions are holding off shutdown', async () => {
    const status: ProviderAuthStatus = { authenticated: true, email: null, method: 'api_key', error: null, loading: false };
    readShutdownWhenIdle.mockImplementation(async () => Response.json({
      data: {
        armed: true, shutdownAt: null, checkedAt: 60_000, quietPeriodMs: 60_000, shutdownDelaySeconds: 60,
        unfinishedAgents: [
          { providerSessionId: 'native-draft', title: 'Review draft', work: 'waiting' },
          { providerSessionId: 'native-unknown', title: 'Waiting for observer', work: 'unknown' },
        ],
      },
    }));
    render(<AgentsSettingsTab
      providerAuthStatus={{ claude: status, codex: status, opencode: status, antigravity: status }} onProviderLogin={vi.fn()}
      claudePermissions={{ allowedTools: [], disallowedTools: [], skipPermissions: false }}
      onClaudePermissionsChange={vi.fn()} projects={[]}
    />);
    fireEvent.click(screen.getByRole('button', { name: 'OpenCode' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Runtime' }));
    expect(await screen.findByText('Review draft')).toBeTruthy();
    expect(screen.getByText('Draft or waiting for input')).toBeTruthy();
    expect(screen.getByText('Waiting for observer')).toBeTruthy();
    expect(screen.getByText('Activity unknown')).toBeTruthy();
    expect(screen.getByRole('switch', { name: /shut down when all agents finish/i }).getAttribute('aria-checked')).toBe('true');
  });

  it('keeps checking instead of announcing shutdown when the activity scan fails', async () => {
    const status: ProviderAuthStatus = { authenticated: false, email: null, method: null, error: null, loading: false };
    readShutdownWhenIdle.mockImplementation(async () => Response.json({
      data: {
        armed: true, shutdownAt: null, checkedAt: 60_000, idleSince: null,
        quietPeriodMs: 60_000, shutdownDelaySeconds: 60,
        unfinishedAgents: [], lastError: 'OpenCode ownership is unavailable',
      },
    }));
    render(<AgentsSettingsTab
      providerAuthStatus={{ claude: status, codex: status, opencode: status, antigravity: status }} onProviderLogin={vi.fn()}
      claudePermissions={{ allowedTools: [], disallowedTools: [], skipPermissions: false }}
      onClaudePermissionsChange={vi.fn()} projects={[]}
    />);
    fireEvent.click(screen.getByRole('button', { name: 'OpenCode' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Runtime' }));
    expect(await screen.findByText(/Checking agents/)).toBeTruthy();
    expect(screen.queryByText(/All agents have finished/)).toBeNull();
  });
});
