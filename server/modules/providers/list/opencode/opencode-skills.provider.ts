import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { resolveOpenCodeProfile } from '@/modules/tmux/index.js';
import type { ProviderSkill, ProviderSkillListOptions, ProviderSkillSource } from '@/shared/types.js';
import {
  findProviderSkillMarkdownFiles,
  readProviderSkillMarkdownDefinitionFromContent,
} from '@/shared/utils.js';

import { SkillsProvider } from '../../shared/skills/skills.provider.js';

import { getOpenCodeExplicitSkillSources } from './opencode-settings.js';

type Skill = Omit<ProviderSkill, 'provider'> & { provider: 'opencode' };

function projectRoots(cwd: string, dirname: typeof path.dirname) {
  const roots = [cwd];
  for (let parent = dirname(cwd); parent !== roots[0]; parent = dirname(parent)) roots.unshift(parent);
  return roots;
}

function skillId(file: string) {
  return path.basename(file) === 'SKILL.md' ? path.basename(path.dirname(file)) : path.basename(file, '.md');
}

/** Supplies the Providers skills facet using native V2 source order, display labels and @id invocation. */
export class OpenCodeSkillsProvider extends SkillsProvider<'opencode'> {
  constructor(private readonly env?: NodeJS.ProcessEnv) {
    super('opencode');
  }

  override async listSkills(options?: ProviderSkillListOptions): Promise<Skill[]> {
    const workspacePath = path.resolve(options?.workspacePath ?? process.cwd());
    const sources = await this.getSkillSources(workspacePath);
    const byID = new Map<string, Skill>();
    for (const source of sources) {
      for (const sourcePath of await findProviderSkillMarkdownFiles(source.rootDir, { layout: 'opencode' })) {
        const id = skillId(sourcePath);
        try {
          const { name, description } = readProviderSkillMarkdownDefinitionFromContent(await readFile(sourcePath, 'utf8'), id);
          byID.set(id, { provider: this.provider, name, description, command: '@' + id, scope: source.scope, sourcePath });
        } catch {
          // A malformed skill should not hide other registered skills.
        }
      }
    }
    return [...byID.values()];
  }

  protected async getSkillSources(cwd: string): Promise<ProviderSkillSource[]> {
    const profile = await resolveOpenCodeProfile({ cwd, env: this.env });
    if (!profile) return [];
    const home = profile.paths.home ? profile.toLocalPath(profile.paths.home) : null;
    const nativePath = profile.windowsInterop || process.platform === 'win32' ? path.win32 : path.posix;
    const roots = projectRoots(profile.toNativePath(cwd), nativePath.dirname).map(profile.toLocalPath);
    const sources: ProviderSkillSource[] = [];
    for (const directory of ['.claude', '.agents']) {
      if (home) sources.push({ scope: 'user', rootDir: path.join(home, directory, 'skills') });
      for (const root of roots) sources.push({ scope: 'project', rootDir: path.join(root, directory, 'skills') });
    }
    sources.push({ scope: 'user', rootDir: path.join(profile.toLocalPath(profile.paths.config), 'skills') });
    for (const root of roots) sources.push({ scope: 'project', rootDir: path.join(root, '.opencode', 'skills') });
    return [...sources, ...await getOpenCodeExplicitSkillSources(profile, cwd)];
  }

  protected override getInstalledSkillCommand(_source: ProviderSkillSource, _name: string, directoryName: string): string {
    return '@' + directoryName;
  }

  protected override async getGlobalSkillSource(): Promise<ProviderSkillSource | null> {
    const profile = await resolveOpenCodeProfile({ env: this.env });
    return profile ? { scope: 'user', rootDir: path.join(profile.toLocalPath(profile.paths.config), 'skills') } : null;
  }
}
