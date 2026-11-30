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
const environmentReference = /^\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;
const secretArgument = /(?:key|password|passphrase|secret|token|credential|authorization|header)/i;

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
  if (!url) return undefined;
  if (!url.username && !url.password && !url.search && !url.hash) return String(raw);
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return url.href;
}

function publicArgs(args: string[]) {
  return args.map((value, index) => {
    const key = value.startsWith('-') ? value.split('=', 1)[0] : '';
    const previous = args[index - 1] ?? '';
    if (previous.startsWith('-') && !previous.includes('=') && secretArgument.test(previous)
      && !environmentReference.test(value)) return hidden;
    if (key && value.includes('=') && secretArgument.test(key) && !environmentReference.test(value.slice(key.length + 1))) {
      return key + '=' + hidden;
    }
    return publicEndpoint(value) ?? value;
  });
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

  private async documents(scope: McpScope, cwd: string): Promise<Document[]> {
    const profile = await resolveOpenCodeProfile({ cwd, env: this.env });
    if (!profile) throw new AppError('OpenCode CLI is unavailable.', { code: 'OPENCODE_UNAVAILABLE', statusCode: 503 });
    const roots = scope === 'user' ? [profile.toLocalPath(profile.paths.config)] : [cwd, path.join(cwd, '.opencode')];
    return Promise.all(roots.flatMap((root) => ['opencode.json', 'opencode.jsonc'].map((file) => readDocument(path.join(root, file)))));
  }

  protected async readScopedServers(scope: McpScope, cwd: string) {
    return Object.assign(Object.create(null) as Record<string, unknown>, ...(await this.documents(scope, cwd)).map((item) => item.servers));
  }

  protected async writeScopedServers(scope: McpScope, cwd: string, next: Record<string, unknown>, changedNames: readonly string[]) {
    const documents = await this.documents(scope, cwd);
    const owners = new Map(documents.flatMap((doc) => Object.keys(doc.servers).map((name) => [name, doc] as const)));
    const destination = [...documents].reverse().find((doc) => doc.exists) ?? documents[1];
    for (const doc of documents) {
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
      const sameCommand = previous[0] === executable;
      const previousArgs = sameCommand ? previous.slice(1) : [];
      const disclosedArgs = publicArgs(previousArgs);
      const args = input.args?.map((arg, index) => arg === disclosedArgs[index] ? previousArgs[index] : arg) ?? previousArgs;
      return {
        ...preserved, type: 'local',
        command: [executable, ...args],
        environment: preserveHiddenValues(sameCommand ? environment : undefined, input.env),
        cwd: input.cwd ?? (sameCommand ? cwd : undefined),
      };
    }
    if (!endpoint(input.url)) throw new AppError('An absolute HTTP(S) URL is required for OpenCode MCP servers.', { code: 'MCP_URL_REQUIRED', statusCode: 400 });
    const sameEndpoint = publicEndpoint(url) === publicEndpoint(input.url);
    return {
      ...preserved, type: 'remote',
      url: publicEndpoint(url) === input.url ? url : input.url,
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
      return command ? { ...common, transport: 'stdio' as const, command, args: publicArgs(args),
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
