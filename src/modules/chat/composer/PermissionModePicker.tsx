import { useCallback, useEffect, useRef, useState } from 'react';
import { ShieldCheck } from 'lucide-react';

import { api } from '@/shared/api';

/** Claude Code permission modes, in the order Shift+Tab cycles them. */
const MODES = [
  { value: 'bypassPermissions', label: 'Bypass' },
  { value: 'auto', label: 'Auto' },
  { value: 'default', label: 'Ask' },
  { value: 'acceptEdits', label: 'Accept edits' },
  { value: 'plan', label: 'Plan' },
] as const;

type Mode = string;

type PermissionModePickerProps = {
  sessionId: string;
  provider?: 'claude' | 'opencode' | 'antigravity';
  isActive?: boolean;
  onApplied?: () => void;
};

/**
 * The permission mode of the session's Claude window. Changing it presses
 * Shift+Tab in the window until Claude shows the chosen mode, exactly as a
 * user at the terminal would.
 */
export default function PermissionModePicker({ sessionId, provider = 'claude', isActive = true, onApplied }: PermissionModePickerProps) {
  // Primary agents are scoped to this native OpenCode project and can include custom agents.
  const [agents, setAgents] = useState<string[]>([]);
  const [mode, setMode] = useState<Mode | null>(null);
  const [isSwitching, setIsSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A response started before switching tabs or sessions must not replace the visible native state.
  const loadSequence = useRef(0);
  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    try {
      const response = await (provider === 'opencode' ? api.providers.sessionActiveModel(provider, sessionId) : api.providers.permissionMode(sessionId));
      const body = (await response.json()) as { data?: { mode?: Mode | null; agent?: string | null; agents?: string[] } };
      if (sequence !== loadSequence.current) return;
      setMode(provider === 'opencode' ? body.data?.agent ?? null : body.data?.mode ?? null);
      if (provider === 'opencode') setAgents(body.data?.agents ?? []);
    } catch {
      if (sequence === loadSequence.current) setMode(null);
    }
  }, [sessionId, provider]);

  useEffect(() => {
    if (!isActive) return;
    setError(null);
    void load();
    return () => { loadSequence.current++; };
  }, [isActive, load]);

  const choose = async (target: Mode) => {
    setIsSwitching(true);
    setError(null);
    try {
      const response = await (provider === 'opencode' ? api.providers.setOpenCodeAgent(sessionId, target) : api.providers.setPermissionMode(sessionId, target));
      const body = (await response.json()) as { data?: { mode?: Mode; agent?: string }; error?: { message?: string } };
      if (!response.ok) {
        setError(body.error?.message ?? 'Could not switch the mode');
      }
      setMode(body.data?.agent ?? body.data?.mode ?? mode);
      if (response.ok) onApplied?.();
    } finally {
      setIsSwitching(false);
      void load();
    }
  };

  return (
    <span className="relative inline-flex items-center gap-1" data-testid="permission-mode-picker">
      <ShieldCheck className={mode === 'bypassPermissions' ? 'h-3.5 w-3.5 text-amber-600' : 'h-3.5 w-3.5 text-muted-foreground'} />
      <select
        aria-label={provider === 'opencode' ? 'OpenCode agent' : 'Permission mode'}
        value={mode ?? ''}
        disabled={isSwitching}
        onFocus={() => void load()}
        onChange={(event) => void choose(event.target.value as Mode)}
        className="rounded border border-border bg-background px-1 py-0.5 text-xs text-foreground disabled:opacity-50"
      >
        {mode === null && <option value="">Mode…</option>}
        {(provider === 'opencode' ? (agents.length ? agents : [...new Set([...(mode ? [mode] : []), 'build', 'plan'])]).map(value => ({ value, label: value })) : MODES).map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
      {error && (
        <button
          type="button"
          onClick={() => setError(null)}
          className="absolute bottom-full right-0 z-50 mb-1 w-64 rounded-md border border-red-500/30 bg-background p-2 text-left text-[11px] text-foreground shadow-lg"
        >
          {error}
        </button>
      )}
    </span>
  );
}
