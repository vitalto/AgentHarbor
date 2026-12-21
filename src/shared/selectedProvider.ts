import { DEFAULT_EFFORT_VALUE, LLM_PROVIDERS } from '@/shared/constants';
import type { LLMProvider } from '@/shared/types';
import { readUserPreference, writeUserPreference } from '@/shared/userSettings';

/**
 * The provider the user last chose, shared by chat, the shell, the git panel and
 * the project workspace.
 *
 * It was read from localStorage in six places with four different hand-rolled
 * readers — only one of which validated the stored string — and written from
 * three modules. Nothing published a same-tab change, so the git panel's reader
 * (which listens only for the cross-tab `storage` event) never saw a switch made
 * in its own tab.
 *
 * The value now lives in `auth.db` through the preference store, which notifies
 * its subscribers synchronously — including in the tab that wrote — so the
 * choice both reaches every reader at once and follows the user between devices.
 */

const DEFAULT_PROVIDER: LLMProvider = 'claude';

export function readSelectedProvider(): LLMProvider {
  const stored = readUserPreference<string | null>('selectedProvider', null);
  return LLM_PROVIDERS.includes(stored as LLMProvider) ? (stored as LLMProvider) : DEFAULT_PROVIDER;
}

export function writeSelectedProvider(provider: LLMProvider): void {
  writeUserPreference('selectedProvider', provider);
}

/** Changes to the same browser defaults used by the model picker and plugin host. */
export const PROVIDER_DEFAULTS_CHANGED = 'provider-defaults-changed';

type ProviderDefaults = { model: string; effort: string };

export function readProviderDefaults(provider: LLMProvider): ProviderDefaults {
  return {
    model: localStorage.getItem(provider + '-model') || 'default',
    effort: localStorage.getItem(provider + '-effort') || DEFAULT_EFFORT_VALUE,
  };
}

export function writeProviderDefaults(provider: LLMProvider, defaults: Partial<ProviderDefaults>): void {
  if (defaults.model !== undefined) localStorage.setItem(provider + '-model', defaults.model);
  if (defaults.effort !== undefined) localStorage.setItem(provider + '-effort', defaults.effort);
  window.dispatchEvent(new CustomEvent(PROVIDER_DEFAULTS_CHANGED, { detail: provider }));
}
