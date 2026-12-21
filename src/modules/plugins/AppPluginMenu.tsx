import { Puzzle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useMatch, useNavigate } from 'react-router-dom';

import { usePlugins } from '@/modules/plugins/context/PluginsContext';
import PluginIcon from '@/modules/plugins/PluginIcon';
import { ActionMenu } from '@/shared/ui';
import { cn } from '@/shared/utils';

type AppPluginMenuProps = {
  compact?: boolean;
  mobile?: boolean;
};

/** Used by the expanded and collapsed sidebar to open installed plugins with global pages. */
export function AppPluginMenu({ compact = false, mobile = false }: AppPluginMenuProps) {
  const { t } = useTranslation('settings');
  const { plugins } = usePlugins();
  const navigate = useNavigate();
  const openPluginName = useMatch('/plugins/:pluginName')?.params.pluginName;
  const appPlugins = plugins
    .filter((plugin) => plugin.enabled && (plugin.slot === 'app' || plugin.slot === 'both'))
    .sort((left, right) => left.displayName.localeCompare(right.displayName));

  if (!appPlugins.length) return null;

  const label = t('mainTabs.plugins');
  return (
    <ActionMenu
      label={label}
      icon={Puzzle}
      iconOnly
      portal
      variant="ghost"
      size="icon"
      triggerClassName={cn(
        'shrink-0 rounded-lg text-muted-foreground hover:bg-accent/80 hover:text-foreground',
        'aria-expanded:bg-accent aria-expanded:text-foreground',
        mobile ? 'size-9 bg-muted/50' : compact ? 'size-8' : 'size-7 [&_svg]:size-3.5',
        openPluginName && 'bg-accent text-foreground',
      )}
      menuClassName="w-[260px] min-w-0 max-w-[calc(100vw-1rem)] rounded-xl p-1.5 shadow-xl [&_[role=menuitem]]:min-h-11 [&_[role=menuitem]]:items-center"
      header={<div className="mb-1 border-b border-border/70 px-3 py-2 text-xs font-semibold text-muted-foreground">{label}</div>}
      items={appPlugins.map((plugin) => ({
        key: plugin.name,
        label: plugin.displayName,
        iconContent: plugin.icon ? (
          <PluginIcon
            pluginName={plugin.name}
            iconFile={plugin.icon}
            className="flex size-4 shrink-0 items-center justify-center [&>svg]:size-full"
          />
        ) : <Puzzle className="size-4 shrink-0 text-muted-foreground" />,
        current: plugin.name === openPluginName,
        onSelect: () => navigate(`/plugins/${encodeURIComponent(plugin.name)}`),
      }))}
    />
  );
}
