import { inspectPi, type LocalProfile } from '@/modules/providers/list/pi/pi-bridge.js';
import { getAgentConfig } from '@/modules/tmux/index.js';
import type { ProviderModelOption } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

export function localClaudeCatalog(inventory: { profiles: LocalProfile[] }): ProviderModelOption[] {
  return inventory.profiles.filter(profile => profile.available).map(profile => {
    const { id, model, context, slots, lan, engine = 'Basalt', quantization } = profile;
    const family = model.startsWith('qwen4-') ? 'Qwen4 35B' : model.startsWith('muse-glimmer-') ? 'Muse Glimmer 1.5' : model;
    const name = profile.label ?? [family, quantization, id].filter(Boolean).join(' · ');
    const window = `${context.toLocaleString('en-US')} tokens`;
    const resources = engine === 'ChatGPT'
      ? ['ChatGPT plan', window]
      : [engine, lan ? '2 GPU' : '1 GPU', window, `${slots} ${slots === 1 ? 'slot' : 'slots'}`];
    return {
      value: `local:${id}`,
      label: name,
      description: resources.join(' · '),
      localProfile: { model, context, slots, lan, contextMode: false, engine },
      effort: { default: profile.defaultThinking ?? 'high', values: ['low', 'medium', 'high'].map(value => ({ value })) },
    };
  });
}

export async function claudeLocalOptions(): Promise<ProviderModelOption[]> {
  if (!getAgentConfig().windowsClaude) return [];
  const inventory = await inspectPi().catch(() => null);
  return localClaudeCatalog({ profiles: inventory?.claudeProfiles ?? [] });
}

export async function requireClaudeProfile(model: string): Promise<void> {
  const inventory = await inspectPi(true).catch(() => null);
  const profile = inventory?.claudeProfiles?.find(item => item.available && model === `local:${item.id}`);
  if (!profile || !getAgentConfig().windowsClaude) {
    throw new AppError('Choose an available local Claude Code profile.', { code: 'CLAUDE_PROFILE_REQUIRED', statusCode: 400 });
  }
  if (profile.engine !== 'ChatGPT' && (inventory?.busy || (inventory?.shared && inventory.shared.profile !== profile.id))) {
    const active = inventory.shared ? `Basalt · ${inventory.shared.profile}` : 'Another local backend';
    throw new AppError(`${active} is using the GPU. Close its sessions before starting ${profile.id}.`, {
      code: 'CLAUDE_PROFILE_IN_USE', statusCode: 409,
    });
  }
}
