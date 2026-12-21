import path from 'node:path';

import { piResourcesDirectory, writePiResourceJson } from '@/modules/providers/list/pi/pi-resources.js';
import { McpProvider } from '@/modules/providers/shared/mcp/mcp.provider.js';
import type { McpScope, ProviderMcpServer, UpsertProviderMcpServerInput } from '@/shared/types.js';
import { AppError, readJsonConfig, readObjectRecord, readOptionalString, readStringArray, readStringRecord } from '@/shared/utils.js';

/** Adapts the shared MCP editor to the native global Pi configuration consumed by the launcher. */
export class PiMcpProvider extends McpProvider {
  constructor(private readonly root: () => string | Promise<string> = piResourcesDirectory) {
    super('pi', ['user'], ['stdio', 'http']);
  }

  protected async readScopedServers() {
    const config = await readJsonConfig(path.join(await this.root(), 'mcp.json'));
    return readObjectRecord(config.mcpServers) ?? {};
  }

  protected async writeScopedServers(_scope: McpScope, _workspace: string, servers: Record<string, unknown>) {
    const names = Object.keys(servers);
    if (new Set(names.map(name => name.toLowerCase().replaceAll('-', '_'))).size !== names.length) {
      throw new AppError('Pi treats dashes and underscores as equivalent in MCP server names.', {
        code: 'MCP_NAME_CONFLICT', statusCode: 409,
      });
    }
    const file = path.join(await this.root(), 'mcp.json');
    const config = await readJsonConfig(file);
    await writePiResourceJson(file, { ...config, mcpServers: servers });
  }

  protected buildServerConfig(input: UpsertProviderMcpServerInput, previous?: unknown) {
    const { enabled, description, exposure, toolExposure, timeout } = readObjectRecord(previous) ?? {};
    const options = { enabled: input.enabled ?? enabled ?? true, description, exposure, toolExposure, timeout };
    const values = input.transport === 'stdio' ? input.env : input.headers;
    if (Object.values(values ?? {}).some(value => value.trimStart().startsWith('!'))) {
      throw new AppError('Use environment variable references for Pi MCP values.', {
        code: 'MCP_CONFIG_INVALID', statusCode: 400,
      });
    }
    if (input.transport === 'stdio' && input.command) {
      return { ...options, type: 'stdio', command: input.command, args: input.args ?? [], cwd: input.cwd, env: input.env };
    }
    if (input.transport === 'http' && input.url && /^https?:\/\//i.test(input.url) && URL.canParse(input.url)) {
      return { ...options, type: 'http', url: input.url, headers: input.headers };
    }
    throw new AppError('A stdio command or an HTTP(S) URL is required.', { code: 'MCP_CONFIG_INVALID', statusCode: 400 });
  }

  protected normalizeServerConfig(scope: McpScope, name: string, rawConfig: unknown): ProviderMcpServer | null {
    const config = readObjectRecord(rawConfig);
    if (!config || !/^[a-z\d_-]+$/i.test(name)) return null;
    const common = { provider: 'pi' as const, scope, name, enabled: config.enabled !== false };
    if (typeof config.command === 'string') {
      return { ...common, transport: 'stdio', command: config.command, args: readStringArray(config.args),
        cwd: readOptionalString(config.cwd), env: readStringRecord(config.env) };
    }
    if (typeof config.url === 'string') {
      return { ...common, transport: 'http', url: config.url, headers: readStringRecord(config.headers) };
    }
    return null;
  }
}
