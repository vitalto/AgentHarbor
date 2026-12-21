import path from 'node:path';

import { piResourcesDirectory } from '@/modules/providers/list/pi/pi-resources.js';
import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillCreateInput, ProviderSkillSource } from '@/shared/types.js';
import { AppError, readProviderSkillMarkdownDefinitionFromContent } from '@/shared/utils.js';

/** Exposes the global skills passed to the native Pi terminal at startup. */
export class PiSkillsProvider extends SkillsProvider<'pi'> {
  constructor(private readonly root = piResourcesDirectory) {
    super('pi');
  }

  protected async getSkillSources(): Promise<ProviderSkillSource[]> {
    return [await this.getGlobalSkillSource()];
  }

  protected override async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    return { scope: 'user', rootDir: path.join(this.root(), 'skills'), commandForSkill: name => '/skill:' + name };
  }

  override async addSkills(input: ProviderSkillCreateInput) {
    for (const entry of input.entries) {
      const { name, description } = readProviderSkillMarkdownDefinitionFromContent(entry.content, '');
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || name.length > 64 || !description.trim()) {
        throw new AppError('Pi skills require a name in lowercase kebab case and a description in SKILL.md front matter.', {
          code: 'INVALID_PI_SKILL', statusCode: 400,
        });
      }
    }
    return super.addSkills(input);
  }
}
