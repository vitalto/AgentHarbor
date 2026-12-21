import { inspectPi, piCatalog } from '@/modules/providers/list/pi/pi-bridge.js';
import { piRuntime } from '@/modules/providers/list/pi/pi-runtime.provider.js';
import { piSessions } from '@/modules/providers/list/pi/pi-sessions.provider.js';
import { piSynchronizer } from '@/modules/providers/list/pi/pi-session-synchronizer.js';
import { AbstractProvider } from '@/modules/providers/shared/base/abstract.provider.js';
import type { IProviderAuth, IProviderMcp, IProviderModels, IProviderRuntime, IProviderSkills } from '@/shared/interfaces.js';
import { AppError } from '@/shared/utils.js';

function unsupportedSettings(): never {
  throw new AppError('Pi settings are managed by LocalAgentLab.', { code: 'PI_MANAGED_SETTINGS', statusCode: 409 });
}

/** Provider registry uses Pi for the LocalAgentLab TUI, catalog and native transcripts. */
export class PiProvider extends AbstractProvider {
  readonly models: IProviderModels = {
    async getSupportedModels() {
      try { return piCatalog(await inspectPi()); }
      catch { return { DEFAULT: '', OPTIONS: [], PARTIAL: true }; }
    },
    async getCurrentActiveModel() { return { model: '' }; },
  };

  readonly auth: IProviderAuth = {
    async getStatus() {
      const base = { provider: 'pi' as const, email: null, method: 'local' };
      try {
        const status = await inspectPi();
        const activeProfile = status.profiles.find(profile => profile.id === status.shared?.profile);
        const settings = activeProfile && {
          model: activeProfile.model, context: activeProfile.context, slots: activeProfile.slots, lan: activeProfile.lan,
        };
        return {
          ...base, installed: status.installed, authenticated: status.installed, localBackendBusy: status.busy,
          localBackendShared: status.shared && { ...status.shared, settings },
          ...(!status.installed && { error: 'The LocalAgentLab Pi SDK is unavailable.' }),
        };
      } catch {
        return { ...base, installed: false, authenticated: false, error: 'Cannot reach the Windows LocalAgentLab launcher.' };
      }
    },
  };

  readonly runtime: IProviderRuntime = piRuntime;

  readonly mcp: IProviderMcp = {
    async listServers() { return { user: [], project: [], local: [] }; },
    async listServersForScope() { return []; },
    async upsertServer() { return unsupportedSettings(); },
    async removeServer() { return unsupportedSettings(); },
  };

  readonly skills: IProviderSkills = {
    async listSkills() { return []; },
    async addSkills() { return unsupportedSettings(); },
    async removeSkill() { return unsupportedSettings(); },
  };

  readonly sessions = piSessions;
  readonly sessionSynchronizer = piSynchronizer;

  constructor() {
    super('pi');
  }
}
