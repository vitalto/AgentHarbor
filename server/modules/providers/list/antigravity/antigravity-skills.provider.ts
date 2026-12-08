import path from 'node:path';

import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { LLMProvider, ProviderSkillSource } from '@/shared/types.js';
import { addUniqueProviderSkillSource, getAntigravityConfigDir } from '@/shared/utils.js';

const PROVIDER: LLMProvider = 'antigravity';

/**
 * Discovers Antigravity skills from `<workspace>/.agents/skills`, `<workspace>/.agent/skills`,
 * and `~/.gemini/config/skills`.
 * Used by `AntigravityProvider` via `providerRegistry`.
 */
export class AntigravitySkillsProvider extends SkillsProvider {
  constructor() {
    super(PROVIDER);
  }

  protected async getSkillSources(workspacePath: string): Promise<ProviderSkillSource[]> {
    const sources: ProviderSkillSource[] = [];
    const seenRootDirs = new Set<string>();

    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'project',
      rootDir: path.join(workspacePath, '.agents', 'skills'),
      commandPrefix: '/',
    });
    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'project',
      rootDir: path.join(workspacePath, '.agent', 'skills'),
      commandPrefix: '/',
    });
    addUniqueProviderSkillSource(sources, seenRootDirs, {
      scope: 'user',
      rootDir: path.join(getAntigravityConfigDir(), 'skills'),
      commandPrefix: '/',
    });

    return sources;
  }

  protected async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return {
      scope: 'user',
      rootDir: path.join(getAntigravityConfigDir(), 'skills'),
      commandPrefix: '/',
    };
  }
}
