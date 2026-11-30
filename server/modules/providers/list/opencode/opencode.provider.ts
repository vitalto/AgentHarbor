import { OpenCodeProviderAuth, OpenCodeProviderModels } from '@/modules/providers/list/opencode/opencode-settings.js';
import { OpenCodeSkillsProvider } from '@/modules/providers/list/opencode/opencode-skills.provider.js';
import { OpenCodeMcpProvider } from '@/modules/providers/list/opencode/opencode-mcp.provider.js';
import { openCodeSessions, openCodeSynchronizer } from '@/modules/providers/list/opencode/opencode-sessions.provider.js';
import { openCodeRuntime } from '@/modules/providers/list/opencode/opencode-runtime.provider.js';
import type { IProvider } from '@/shared/interfaces.js';

const auth = new OpenCodeProviderAuth();
/** Registered provider facets for the native OpenCode TUI and its read-only v2 history. */
export const openCodeProvider: IProvider = {
  id: 'opencode', runtime: openCodeRuntime, models: new OpenCodeProviderModels(),
  mcp: new OpenCodeMcpProvider(), skills: new OpenCodeSkillsProvider(),
  auth: { async getStatus(options?: { workspacePath?: string }) { return { ...await auth.getStatus(options), provider: 'opencode' }; } },
  sessions: openCodeSessions, sessionSynchronizer: openCodeSynchronizer,
};
