import { useTranslation } from 'react-i18next';

import type { AgentCategory, ProviderAuthStatus, AgentProvider, AgentSettingsProject, ClaudePermissionsState, McpProject, SkillsProject } from '@/shared/types';
import { McpServers } from '@/modules/mcp';
import { ProviderSkills } from '@/modules/skills';
import AccountContent from '@/modules/settings/tabs/agents-settings/sections/content/AccountContent';
import PermissionsContent from '@/modules/settings/tabs/agents-settings/sections/content/PermissionsContent';
import PiExtensionsContent from '@/modules/settings/tabs/agents-settings/sections/content/PiExtensionsContent';
import RuntimeContent from '@/modules/settings/tabs/agents-settings/sections/content/RuntimeContent';

type AgentCategoryContentSectionProps = {
  selectedAgent: AgentProvider;
  selectedCategory: AgentCategory;
  authStatus: ProviderAuthStatus;
  onLogin: () => void;
  claudePermissions: ClaudePermissionsState;
  onClaudePermissionsChange: (value: ClaudePermissionsState) => void;
  projects: AgentSettingsProject[];
};

/** Rendered by AgentsSettingsTab to show the panel for the selected provider and category. */
export default function AgentCategoryContentSection({
  selectedAgent,
  selectedCategory,
  authStatus,
  onLogin,
  claudePermissions,
  onClaudePermissionsChange,
  projects,
}: AgentCategoryContentSectionProps) {
  const { t } = useTranslation('settings');
  const resourceProjects = selectedAgent === 'pi' ? [] : projects;

  return (
    <div className="min-w-0 flex-1 overflow-y-auto overflow-x-hidden p-3 md:p-4">
      {selectedAgent === 'pi' && (selectedCategory === 'mcp' || selectedCategory === 'skills') && (
        <p className="mb-4 text-sm text-muted-foreground">{t('piResources.appliesOnLaunch')}</p>
      )}
      {selectedCategory === 'account' && (
        <AccountContent
          agent={selectedAgent}
          authStatus={authStatus}
          onLogin={onLogin}
        />
      )}

      {selectedAgent === 'claude' && selectedCategory === 'permissions' && (
        <PermissionsContent
          agent="claude"
          skipPermissions={claudePermissions.skipPermissions}
          onSkipPermissionsChange={(value) => {
            onClaudePermissionsChange({ ...claudePermissions, skipPermissions: value });
          }}
          allowedTools={claudePermissions.allowedTools}
          onAllowedToolsChange={(value) => {
            onClaudePermissionsChange({ ...claudePermissions, allowedTools: value });
          }}
          disallowedTools={claudePermissions.disallowedTools}
          onDisallowedToolsChange={(value) => {
            onClaudePermissionsChange({ ...claudePermissions, disallowedTools: value });
          }}
        />
      )}

      {selectedCategory === 'runtime' && <RuntimeContent provider={selectedAgent} />}

      {selectedCategory === 'mcp' && (
        // AgentSettingsProject.name is populated from the DB projectId by
        // normalizeProjectForSettings, so we can map it straight through.
        <McpServers
          selectedProvider={selectedAgent}
          currentProjects={resourceProjects.map<McpProject>((project) => ({
            projectId: project.name,
            displayName: project.displayName,
            fullPath: project.fullPath,
            path: project.path,
          }))}
        />
      )}

      {selectedCategory === 'skills' && (
        <ProviderSkills
          selectedProvider={selectedAgent}
          currentProjects={resourceProjects.map<SkillsProject>((project) => ({
            projectId: project.name,
            displayName: project.displayName,
            fullPath: project.fullPath,
            path: project.path,
          }))}
        />
      )}
      {selectedAgent === 'pi' && selectedCategory === 'extensions' && <PiExtensionsContent />}
    </div>
  );
}
