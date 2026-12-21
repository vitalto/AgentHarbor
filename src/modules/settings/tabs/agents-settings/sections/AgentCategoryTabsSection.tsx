import { useTranslation } from 'react-i18next';

import { cn } from '@/shared/utils';
import { ScrollableTabs } from '@/shared/ui';
import type { AgentCategory } from '@/shared/types';

type AgentCategoryTabsSectionProps = {
  categories: AgentCategory[];
  selectedCategory: AgentCategory;
  onSelectCategory: (category: AgentCategory) => void;
};

/** Rendered by AgentsSettingsTab to switch between the agent settings categories. */
export default function AgentCategoryTabsSection({
  categories,
  selectedCategory,
  onSelectCategory,
}: AgentCategoryTabsSectionProps) {
  const { t } = useTranslation('settings');

  return (
    <div className="flex-shrink-0 border-b border-border">
      <ScrollableTabs activeItem={selectedCategory}>
        <div role="tablist" className="flex w-max">
          {categories.map((category) => (
            <button
              key={category}
              type="button"
              role="tab"
              aria-selected={selectedCategory === category}
              onClick={() => onSelectCategory(category)}
              className={cn(
                'whitespace-nowrap border-b-2 px-4 py-3 text-sm font-medium touch-manipulation transition-colors duration-150',
                selectedCategory === category
                  ? 'border-primary text-primary'
                  : 'border-transparent text-muted-foreground hover:text-foreground',
              )}
            >
              {category === 'account' && t('tabs.account')}
              {category === 'permissions' && t('tabs.permissions')}
              {category === 'runtime' && t('tabs.runtime')}
              {category === 'mcp' && t('tabs.mcpServers')}
              {category === 'skills' && t('tabs.skills', { defaultValue: 'Skills' })}
            </button>
          ))}
        </div>
      </ScrollableTabs>
    </div>
  );
}
