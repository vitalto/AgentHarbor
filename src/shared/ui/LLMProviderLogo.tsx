import { Cpu, Terminal } from 'lucide-react';

import type { LLMProvider } from '@/shared/types';
import AntigravityLogo from '@/shared/ui/AntigravityLogo';
import ClaudeLogo from '@/shared/ui/ClaudeLogo';
import CodexLogo from '@/shared/ui/CodexLogo';

type LLMProviderLogoProps = {
  provider?: LLMProvider | string | null;
  className?: string;
};

/** Used by the chat, onboarding, project-workspace, settings and sidebar modules to show which coding agent a session or project belongs to. */
export function LLMProviderLogo({
  provider,
  className = 'w-5 h-5',
}: LLMProviderLogoProps) {
  if (provider === 'antigravity') return <AntigravityLogo className={className} />;
  if (provider === 'opencode') return <Terminal role="img" aria-label="OpenCode" className={className} />;
  if (provider === 'pi') return <Cpu role="img" aria-label="Pi" className={className} />;
  if (provider === 'codex') return <CodexLogo className={className} />;
  return <ClaudeLogo className={className} />;
}
