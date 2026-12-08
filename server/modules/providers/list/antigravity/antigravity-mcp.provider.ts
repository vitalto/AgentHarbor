import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { McpProvider } from '@/modules/providers/shared/mcp/mcp.provider.js';
import type { LLMProvider, McpScope, ProviderMcpServer, UpsertProviderMcpServerInput } from '@/shared/types.js';
import {
  AppError,
  getAntigravityConfigDir,
  readObjectRecord,
  readOptionalString,
  readStringArray,
  readStringRecord,
} from '@/shared/utils.js';

const PROVIDER: LLMProvider = 'antigravity';

async function readJsonConfig(filePath: string): Promise<Record<string, unknown>> {
  try {
    const content = await readFile(filePath, 'utf8');
    return readObjectRecord(JSON.parse(content)) ?? {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw error;
  }
}

async function writeJsonConfig(filePath: string, data: Record<string, unknown>): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

/**
 * Manages Antigravity MCP servers in `~/.gemini/config/mcp_config.json` (user scope)
 * and `<workspace>/.agents/mcp_config.json` (project scope).
 * Used by `AntigravityProvider` via `providerRegistry`.
 */
export class AntigravityMcpProvider extends McpProvider {
  constructor() {
    super(PROVIDER, ['user', 'project'], ['stdio', 'http']);
  }

  private getConfigPath(scope: McpScope, workspacePath: string): string {
    return scope === 'user'
      ? path.join(getAntigravityConfigDir(), 'mcp_config.json')
      : path.join(workspacePath, '.agents', 'mcp_config.json');
  }

  protected async readScopedServers(scope: McpScope, workspacePath: string): Promise<Record<string, unknown>> {
    const config = await readJsonConfig(this.getConfigPath(scope, workspacePath));
    return readObjectRecord(config.mcpServers) ?? {};
  }

  protected async writeScopedServers(
    scope: McpScope,
    workspacePath: string,
    servers: Record<string, unknown>,
  ): Promise<void> {
    const filePath = this.getConfigPath(scope, workspacePath);
    const config = await readJsonConfig(filePath);
    config.mcpServers = servers;
    await writeJsonConfig(filePath, config);
  }

  protected buildServerConfig(input: UpsertProviderMcpServerInput, previous?: unknown): Record<string, unknown> {
    const existing = readObjectRecord(previous);
    const unmanaged = { ...existing };
    for (const key of ['command', 'args', 'env', 'cwd', 'serverUrl', 'url', 'headers']) {
      delete unmanaged[key];
    }

    if (input.transport === 'stdio') {
      if (!input.command?.trim()) {
        throw new AppError('command is required for stdio MCP servers.', {
          code: 'MCP_COMMAND_REQUIRED',
          statusCode: 400,
        });
      }
      const sameCommand = !input.previousName && existing?.command === input.command;
      const cwd = input.cwd ?? (sameCommand ? readOptionalString(existing?.cwd) : undefined);
      return {
        ...unmanaged,
        command: input.command,
        ...(input.args?.length ? { args: input.args } : {}),
        ...(input.env && Object.keys(input.env).length ? { env: input.env } : {}),
        ...(cwd ? { cwd } : {}),
      };
    }

    if (!input.url?.trim()) {
      throw new AppError('url is required for http MCP servers.', {
        code: 'MCP_URL_REQUIRED',
        statusCode: 400,
      });
    }

    return {
      ...unmanaged,
      serverUrl: input.url,
      ...(input.headers && Object.keys(input.headers).length ? { headers: input.headers } : {}),
    };
  }

  protected normalizeServerConfig(
    scope: McpScope,
    name: string,
    rawConfig: unknown,
  ): ProviderMcpServer | null {
    const config = readObjectRecord(rawConfig);
    if (!config) return null;

    if (typeof config.command === 'string' && config.command.trim()) {
      const cwd = readOptionalString(config.cwd);
      return {
        provider: PROVIDER,
        name,
        scope,
        transport: 'stdio',
        command: config.command.trim(),
        args: readStringArray(config.args),
        env: readStringRecord(config.env),
        ...(cwd ? { cwd } : {}),
      };
    }

    const url = readOptionalString(config.serverUrl) ?? readOptionalString(config.url);
    if (url) {
      return {
        provider: PROVIDER,
        name,
        scope,
        transport: 'http',
        url,
        headers: readStringRecord(config.headers),
      };
    }

    return null;
  }
}
