import path from 'node:path';

import { inspectPiLauncherResources, legacyPiResourcesDirectory } from '@/modules/providers/list/pi/pi-bridge.js';
import { SkillsProvider } from '@/modules/providers/shared/skills/skills.provider.js';
import type { ProviderSkillCreateInput, ProviderSkillListOptions, ProviderSkillSource } from '@/shared/types.js';
import { AppError, readProviderSkillMarkdownDefinitionFromContent } from '@/shared/utils.js';

/** Exposes the global skills passed to the native Pi terminal at startup. */
export class PiSkillsProvider extends SkillsProvider<'pi'> {
  constructor(
    private readonly root = legacyPiResourcesDirectory,
    private readonly inspect = inspectPiLauncherResources,
  ) {
    super('pi');
  }

  protected async getSkillSources(): Promise<ProviderSkillSource[]> {
    const catalog = await this.inspect();
    return [
      ...(catalog?.skills ?? []).map(rootDir => ({
        scope: 'system' as const, rootDir, recursive: true, commandForSkill: this.skillCommand,
      })),
      this.legacySource(catalog?.resourceDirectory),
      ...(catalog ? [this.userSource(catalog.userSkills)] : []),
    ];
  }

  override async listSkills(options?: ProviderSkillListOptions) {
    const skills = await super.listSkills(options);
    const names = new Set<string>();
    return skills.filter(skill => {
      if (!skill.description || names.has(skill.name)) return false;
      names.add(skill.name);
      return true;
    });
  }

  protected override async getGlobalSkillSource(): Promise<ProviderSkillSource> {
    const catalog = await this.inspect();
    return catalog ? this.userSource(catalog.userSkills) : this.legacySource();
  }

  private readonly skillCommand = (name: string) => '/skill:' + name;

  private userSource(rootDir: string): ProviderSkillSource {
    return { scope: 'user', rootDir, recursive: true, commandForSkill: this.skillCommand };
  }

  private legacySource(root = this.root()): ProviderSkillSource {
    return this.userSource(path.join(root, 'skills'));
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
