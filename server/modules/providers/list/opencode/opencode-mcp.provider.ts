import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { applyEdits, modify, parse, type ParseError } from 'jsonc-parser';

import { resolveOpenCodeProfile } from '@/modules/tmux/index.js';
import type { McpScope, UpsertProviderMcpServerInput } from '@/shared/types.js';
import { AppError, readObjectRecord, readOptionalString, readStringRecord } from '@/shared/utils.js';

import { McpProvider } from '../../shared/mcp/mcp.provider.js';

type NativeFields = { disabled?: boolean; oauth?: false };
type Document = { file: string; text: string; servers: Record<string, unknown>; exists: boolean };

const serversPath = ['mcp', 'servers'];
const hidden = '[configured]';
const hiddenEndpointPath = '/' + hidden;
const environmentReference = /^\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;
let pendingMutation = Promise.resolve();

function configChanged() {
  return new AppError('OpenCode configuration changed during the edit. Reload it and try again.', {
    code: 'OPENCODE_CONFIG_CHANGED', statusCode: 409,
  });
}

async function readDocument(file: string): Promise<Document> {
  let exists = true;
  const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw new AppError('Could not read OpenCode configuration.');
    exists = false;
    return '{}\n';
  });
  const errors: ParseError[] = [];
  const info = readObjectRecord(parse(text.replace(/^\uFEFF/, ''), errors, { allowTrailingComma: true }));
  const mcp = readObjectRecord(info?.mcp);
  const servers = readObjectRecord(mcp?.servers);
  if (errors.length || !info || info.mcp !== undefined && !mcp || mcp?.servers !== undefined && !servers) {
    throw new AppError('OpenCode configuration is invalid.', { code: 'OPENCODE_CONFIG_INVALID', statusCode: 400 });
  }
  return { file, text, servers: servers ?? {}, exists };
}

function edit(text: string, key: string[], value: unknown) {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const contents = bom ? text.slice(1) : text;
  return bom + applyEdits(contents, modify(contents, key, value, {
    formattingOptions: { insertSpaces: true, tabSize: 2, eol: contents.includes('\r\n') ? '\r\n' : '\n' },
  }));
}

function setServer(text: string, name: string, previous: unknown, next: unknown) {
  const before = readObjectRecord(previous);
  const after = readObjectRecord(next);
  const serverPath = [...serversPath, name];
  if (!before || !after) return edit(text, serverPath, next);
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (!isDeepStrictEqual(before[key], after[key])) text = edit(text, [...serverPath, key], after[key]);
  }
  return text;
}

async function saveDocument(document: Document, text: string) {
  if (document.text === text) return;
  const target = document.exists ? await realpath(document.file) : document.file;
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = path.join(path.dirname(target), '.' + path.basename(target) + '.' + randomUUID() + '.tmp');
  try {
    const mode = document.exists ? (await stat(target)).mode : 0o600;
    await writeFile(temporary, text, { mode, flag: 'wx' });
    const current = await readFile(document.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (current !== (document.exists ? document.text : null)
      || document.exists && await realpath(document.file) !== target) throw configChanged();
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

function publicValues(raw: unknown) {
  const values = readStringRecord(raw);
  if (!values) return undefined;
  return Object.fromEntries(Object.entries(values).filter(([, value]) => environmentReference.test(value)));
}

function preserveHiddenValues(raw: unknown, input: Record<string, string> | undefined) {
  const values = readStringRecord(raw);
  if (!input) return values;
  return {
    ...Object.fromEntries(Object.entries(values ?? {}).filter(([, value]) => !environmentReference.test(value))),
    ...input,
  };
}

function endpoint(raw: unknown): URL | null {
  const value = readOptionalString(raw);
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

function publicEndpoint(raw: unknown): string | undefined {
  const url = endpoint(raw);
  return url ? url.origin + hiddenEndpointPath : undefined;
}

function opaqueArgs(args: string[]) {
  return args.map(() => hidden);
}

function commandParts(value: unknown): string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string') ? value : [];
}

/** Provides native user and project MCP settings for the Providers MCP service. */
export class OpenCodeMcpProvider extends McpProvider<'opencode', NativeFields> {
  protected override readonly reportWriteInput = false;

  constructor(private readonly env?: NodeJS.ProcessEnv) {
    super('opencode', ['user', 'project'], ['stdio', 'http']);
  }

  protected override serializeMutation<T>(mutate: () => Promise<T>) {
    // Multiple adapters and scopes can resolve to the same native config document.
    const result = pendingMutation.then(mutate);
    pendingMutation = result.then(() => undefined, () => undefined);
    return result;
  }

  private async documents(scope: McpScope, cwd: string): Promise<Document[]> {
    const profile = await resolveOpenCodeProfile({ cwd, env: this.env });
    if (!profile) throw new AppError('OpenCode CLI is unavailable.', { code: 'OPENCODE_UNAVAILABLE', statusCode: 503 });
    const roots = scope === 'user' ? [profile.toLocalPath(profile.paths.config)] : [cwd, path.join(cwd, '.opencode')];
    return Promise.all(roots.flatMap((root) => ['opencode.json', 'opencode.jsonc'].map((file) => readDocument(path.join(root, file)))));
  }

  protected async readScopedServers(scope: McpScope, cwd: string) {
    return Object.assign(Object.create(null) as Record<string, unknown>, ...(await this.documents(scope, cwd)).map((item) => item.servers));
  }

  protected async writeScopedServers(
    scope: McpScope, cwd: string, next: Record<string, unknown>, changedNames: readonly string[], previous: Record<string, unknown>,
  ) {
    const documents = await this.documents(scope, cwd);
    const owners = new Map(documents.flatMap((doc) => Object.keys(doc.servers).map((name) => [name, doc] as const)));
    for (const name of changedNames) {
      if (!isDeepStrictEqual(owners.get(name)?.servers[name], previous[name])) throw configChanged();
    }
    const [oldName, newName] = changedNames;
    const renaming = newName && newName !== oldName;
    if (renaming && documents.filter((doc) => Object.hasOwn(doc.servers, oldName)).length > 1) {
      throw new AppError('This MCP server is defined in multiple configuration files. Remove the duplicate before renaming.', {
        code: 'OPENCODE_MCP_DUPLICATE_CONFIG', statusCode: 409,
      });
    }
    const renamedFrom = renaming ? owners.get(oldName) : undefined;
    const destination = renamedFrom ?? [...documents].reverse().find((doc) => doc.exists) ?? documents[1];
    // A rename changes both keys in one atomic replacement of the owning file.
    for (const doc of [destination, ...documents.filter((item) => item !== destination)]) {
      let text = doc.text;
      for (const name of new Set(changedNames)) {
        if (!Object.hasOwn(next, name)) {
          if (Object.hasOwn(doc.servers, name)) text = setServer(text, name, doc.servers[name], undefined);
        } else if ((owners.get(name) ?? destination) === doc && !isDeepStrictEqual(doc.servers[name], next[name])) {
          text = setServer(text, name, doc.servers[name], next[name]);
        }
      }
      await saveDocument(doc, text);
    }
  }

  protected buildServerConfig(input: UpsertProviderMcpServerInput & NativeFields, previous?: unknown): Record<string, unknown> {
    const existing = readObjectRecord(previous) ?? {};
    const { command, environment, cwd, url, headers, oauth, ...preserved } = existing;
    if (input.disabled !== undefined) preserved.disabled = input.disabled;
    if (input.transport === 'stdio') {
      const executable = readOptionalString(input.command);
      if (!executable) throw new AppError('command is required for stdio MCP servers.', { code: 'MCP_COMMAND_REQUIRED', statusCode: 400 });
      const previous = commandParts(command);
      const nextCwd = input.cwd ?? (previous[0] === executable ? cwd : undefined);
      const sameContext = previous[0] === executable && nextCwd === cwd;
      const previousArgs = sameContext ? previous.slice(1) : [];
      const roundTrip = sameContext && isDeepStrictEqual(input.args, opaqueArgs(previousArgs));
      if (!roundTrip && input.args?.includes(hidden)) {
        throw new AppError('Re-enter all arguments to change the OpenCode MCP command.', {
          code: 'OPENCODE_MCP_ARGS_REQUIRED', statusCode: 400,
        });
      }
      const args = roundTrip ? previousArgs : input.args ?? previousArgs;
      const sameCommand = sameContext && isDeepStrictEqual(args, previousArgs);
      return {
        ...preserved, type: 'local',
        command: [executable, ...args],
        environment: preserveHiddenValues(sameCommand ? environment : undefined, input.env),
        cwd: nextCwd,
      };
    }
    const requestedUrl = endpoint(input.url);
    if (!requestedUrl) throw new AppError('An absolute HTTP(S) URL is required for OpenCode MCP servers.', { code: 'MCP_URL_REQUIRED', statusCode: 400 });
    const roundTrip = publicEndpoint(url) === input.url;
    if (!roundTrip && requestedUrl.pathname === hiddenEndpointPath) {
      throw new AppError('Enter the complete URL to change the OpenCode MCP endpoint.', {
        code: 'OPENCODE_MCP_URL_REQUIRED', statusCode: 400,
      });
    }
    const target = roundTrip ? url : input.url;
    const sameEndpoint = url === target;
    return {
      ...preserved, type: 'remote',
      url: target,
      headers: preserveHiddenValues(sameEndpoint ? headers : undefined, input.headers),
      oauth: input.oauth ?? (sameEndpoint ? oauth : undefined),
    };
  }

  protected normalizeServerConfig(scope: McpScope, name: string, raw: unknown) {
    const config = readObjectRecord(raw);
    if (!config) return null;
    const status = typeof config.disabled === 'boolean' ? { disabled: config.disabled } : {};
    const common = { provider: 'opencode' as const, scope, name, ...status };
    if (config.type === 'local') {
      const [command, ...args] = commandParts(config.command);
      return command ? { ...common, transport: 'stdio' as const, command, args: opaqueArgs(args),
        cwd: readOptionalString(config.cwd), env: publicValues(config.environment) } : null;
    }
    if (config.type === 'remote') {
      const url = publicEndpoint(config.url);
      return url ? { ...common, transport: 'http' as const, url, headers: publicValues(config.headers),
        ...(config.oauth === false ? { oauth: false as const } : {}) } : null;
    }
    return null;
  }
}
