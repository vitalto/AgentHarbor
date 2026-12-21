import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import SettingsCard from '@/modules/settings/SettingsCard';
import SettingsRow from '@/modules/settings/SettingsRow';
import SettingsSection from '@/modules/settings/SettingsSection';
import SettingsToggle from '@/modules/settings/SettingsToggle';
import { api } from '@/shared/api';
import { Badge, Button } from '@/shared/ui';

type PiExtensionInventory = {
  directory: string;
  extensions: Array<{ name: string; enabled: boolean }>;
  launcherExtensions: Array<{ name: string; path: string; activation: 'always' | 'context-mode' | 'project' }>;
};

/** Lists local extensions and controls which ones Pi loads for new AgentHarbor terminals. */
export default function PiExtensionsContent() {
  const { t } = useTranslation('settings');
  // Use the returned inventory as the source for subsequent changes to the enabled selection.
  const [inventory, setInventory] = useState<PiExtensionInventory>();
  // Prevent a refresh or second edit from overwriting an in-flight change.
  const [isPending, setIsPending] = useState(true);
  // Keep the last confirmed settings visible when a request fails.
  const [error, setError] = useState(false);

  const load = useCallback(async (enabled?: string[]) => {
    try {
      const response = await (enabled ? api.providers.savePiExtensions(enabled) : api.providers.piExtensions());
      if (!response.ok) throw new Error('Pi extensions are unavailable.');
      const { data } = await response.json() as { data: PiExtensionInventory };
      setInventory(data);
    } catch {
      setError(true);
    } finally {
      setIsPending(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  function update(enabled?: string[]) {
    setIsPending(true);
    setError(false);
    void load(enabled);
  }

  return (
    <SettingsSection title={t('piResources.extensions')} description={t('piResources.appliesOnLaunch')}>
      {inventory && (
        <div className="space-y-3">
          {inventory.launcherExtensions?.length > 0 && (
            <SettingsCard divided>
              {inventory.launcherExtensions.map(extension => (
                <SettingsRow
                  key={extension.path}
                  label={extension.name}
                  description={t('piResources.launcherManaged')}
                  className="[overflow-wrap:anywhere]"
                >
                  <Badge variant="outline">{t(`piResources.activation.${extension.activation}`)}</Badge>
                </SettingsRow>
              ))}
            </SettingsCard>
          )}
          <p className="text-sm text-muted-foreground">
            {t('piResources.extensionDirectory')}
            <code className="mt-1 block break-all">{inventory.directory}</code>
          </p>
          {inventory.extensions.length > 0 ? (
            <SettingsCard divided>
              {inventory.extensions.map(extension => (
                <SettingsRow key={extension.name} label={extension.name} className="[overflow-wrap:anywhere]">
                  <SettingsToggle
                    checked={extension.enabled}
                    disabled={isPending}
                    ariaLabel={extension.name}
                    onChange={(checked) => update(inventory.extensions
                      .filter(item => item.name === extension.name ? checked : item.enabled)
                      .map(item => item.name))}
                  />
                </SettingsRow>
              ))}
            </SettingsCard>
          ) : <p className="text-sm text-muted-foreground">{t('piResources.noExtensions')}</p>}
        </div>
      )}
      {isPending && !inventory && <p role="status" className="text-sm text-muted-foreground">{t('common:status.loading')}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{t('piResources.extensionError')}</p>}
      <Button type="button" variant="outline" size="sm" disabled={isPending} onClick={() => update()}>
        {t('common:buttons.refresh')}
      </Button>
    </SettingsSection>
  );
}
