import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import spawn from 'cross-spawn';

import { resolveOpenCodeProfile, type OpenCodeProfile } from '@/modules/tmux/index.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type { ProviderAuthStatus, ProviderCurrentActiveModel, ProviderModelsDefinition, ProviderSkillSource } from '@/shared/types.js';
import { readJsonRecord, readObjectRecord, readOptionalString, readStringArray } from '@/shared/utils.js';

import { createOpenCodeSessionStore } from './opencode-session-store.js';

type WorkspaceOptions = { workspacePath?: string };
type ModelCapabilities = { tools?: boolean; input?: string[]; output?: string[]; reasoning?: boolean };
type Catalog = { models: ProviderModelsDefinition; capabilities: Record<string, ModelCapabilities> };
type NativeModel = { label?: string; capabilities: ModelCapabilities; variants: Set<string> };

const defaultModel = 'default';

function runNative(profile: OpenCodeProfile, cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(profile.executable, args, {
      cwd, env: profile.env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    const stop = () => {
      child.kill();
      resolve(null);
    };
    const timeout = setTimeout(stop, 12_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) stop();
      else chunks.push(chunk);
    });
    // Native config output and errors can contain resolved credentials.
    child.once('error', () => {
      clearTimeout(timeout);
      resolve(null);
    });
    child.once('close', (code) => {
      clearTimeout(timeout);
      resolve(code === 0 ? Buffer.concat(chunks).toString('utf8') : null);
    });
  });
}

const standaloneReads = new Map<string, Promise<string | null>>();

function readStandalone(profile: OpenCodeProfile, cwd: string, ...args: string[]): Promise<string | null> {
  const database = profile.toLocalPath(profile.paths.database);
  // A cold OpenCode service can fail startup when two standalone commands initialize the same profile.
  const previous = standaloneReads.get(database) ?? Promise.resolve();
  const next = previous.then(() => runNative(profile, cwd, ['--standalone', ...args])).catch(() => null);
  standaloneReads.set(database, next);
  return next.finally(() => {
    if (standaloneReads.get(database) === next) standaloneReads.delete(database);
  });
}

async function configSources(profile: OpenCodeProfile, cwd: string) {
  const raw = await readStandalone(profile, cwd, 'debug', 'config');
  try {
    const entries: unknown = raw && JSON.parse(raw);
    return Array.isArray(entries) ? entries.map(readObjectRecord) : [];
  } catch {
    return [];
  }
}

function namedVariants(value: unknown) {
  return Array.isArray(value)
    ? value.flatMap((item: unknown) => readOptionalString(readObjectRecord(item)?.id) ?? [])
    : [];
}

async function readModelConfig(profile: OpenCodeProfile, cwd: string) {
  const models = new Map<string, NativeModel>();
  const configured = new Set<string>();
  let selected: string | undefined;
  for (const source of await configSources(profile, cwd)) {
    const info = readObjectRecord(source?.info);
    if (!info) continue;
    const model = readObjectRecord(info.model);
    const providerID = readOptionalString(model?.providerID);
    const modelID = readOptionalString(model?.model) ?? readOptionalString(model?.modelID);
    const modelRef = readOptionalString(info.model) ?? (providerID && modelID ? providerID + '/' + modelID : undefined);
    selected = modelRef ?? selected;
    for (const [provider, value] of Object.entries(readObjectRecord(info.providers) ?? {})) {
      const providerConfig = readObjectRecord(value);
      if (readOptionalString(readObjectRecord(providerConfig?.settings)?.apiKey)) configured.add(provider);
      for (const [id, raw] of Object.entries(readObjectRecord(providerConfig?.models) ?? {})) {
        const entry = readObjectRecord(raw);
        if (!entry) continue;
        const key = provider + '/' + id;
        const previous = models.get(key);
        const capability = readObjectRecord(entry.capabilities);
        const reasoning = readObjectRecord(capability?.reasoning);
        const tools = typeof capability?.tools === 'boolean' ? capability.tools : previous?.capabilities.tools;
        const input = readStringArray(capability?.input) ?? previous?.capabilities.input;
        const output = readStringArray(capability?.output) ?? previous?.capabilities.output;
        const reasons = typeof reasoning?.supported === 'boolean' ? reasoning.supported : previous?.capabilities.reasoning;
        models.set(key, {
          label: readOptionalString(entry.name) ?? previous?.label,
          capabilities: {
            ...(tools === undefined ? {} : { tools }),
            ...(input ? { input } : {}),
            ...(output ? { output } : {}),
            ...(reasons === undefined ? {} : { reasoning: reasons }),
          },
          variants: new Set([...previous?.variants ?? [], ...namedVariants(entry.variants)]),
        });
      }
    }
  }
  return { models, configured, selected };
}

async function readServiceModelCatalog(profile: OpenCodeProfile, cwd: string) {
  const models = new Map<string, NativeModel>();
  const status = (await runNative(profile, cwd, ['service', 'status']))?.trim();
  // A standalone API invocation observes a fresh, uninitialized catalog on v2.4.3.
  // Query the native service only when the selected profile already has one.
  if (!status || !/^https?:\/\/\S+$/.test(status)) return { models, available: false };
  const location = '?location%5Bdirectory%5D=' + encodeURIComponent(profile.toNativePath(cwd));
  const [snapshot, defaultSnapshot] = await Promise.all(
    ['/api/model', '/api/model/default'].map(async (route) =>
      readJsonRecord(await runNative(profile, cwd, ['api', 'GET', route + location]))?.data),
  );
  for (const value of Array.isArray(snapshot) ? snapshot : []) {
    const row = readObjectRecord(value);
    const provider = readOptionalString(row?.providerID);
    const id = readOptionalString(row?.id);
    if (!provider || !id) continue;
    const capability = readObjectRecord(row?.capabilities);
    const input = readStringArray(capability?.input);
    const output = readStringArray(capability?.output);
    models.set(provider + '/' + id, {
      label: readOptionalString(row?.name),
      variants: new Set(namedVariants(row?.variants)),
      capabilities: {
        ...(typeof capability?.tools === 'boolean' ? { tools: capability.tools } : {}),
        ...(input ? { input } : {}),
        ...(output ? { output } : {}),
      },
    });
  }
  const selection = readObjectRecord(defaultSnapshot);
  const provider = readOptionalString(selection?.providerID);
  const id = readOptionalString(selection?.id);
  return { models, available: Array.isArray(snapshot), selected: provider && id ? provider + '/' + id : undefined };
}

function modelIds(raw: string | null): string[] {
  return [...new Set(stripVTControlCharacters(raw ?? '').split(/\r?\n/).map((line) => line.trim())
    .filter((line) => /^\S+\/\S+$/.test(line) && !line.startsWith('/')))];
}

async function readNativeModelIds(profile: OpenCodeProfile, cwd: string): Promise<string[] | null> {
  const raw = await readStandalone(profile, cwd, 'models');
  const ids = modelIds(raw);
  if (ids.length) return ids;
  // Cold native startup can return an empty snapshot or fail its first query.
  const retry = await readStandalone(profile, cwd, 'models');
  return retry === null ? null : modelIds(retry);
}

function unavailableModels(): Catalog {
  return { models: { OPTIONS: [], DEFAULT: defaultModel, PARTIAL: true }, capabilities: {} };
}

/** Supplies the Providers catalog and current-model facet from the selected native CLI and its history. */
export class OpenCodeProviderModels implements IProviderModels {
  constructor(private readonly env?: NodeJS.ProcessEnv) {}

  async getModelCatalog(options?: WorkspaceOptions): Promise<Catalog> {
    const cwd = path.resolve(options?.workspacePath ?? process.cwd());
    const profile = await resolveOpenCodeProfile({ cwd, env: this.env });
    if (!profile) return unavailableModels();

    const [ids, configuration, service] = await Promise.all([
      readNativeModelIds(profile, cwd),
      readModelConfig(profile, cwd),
      readServiceModelCatalog(profile, cwd),
    ]);
    if (ids === null) return unavailableModels();
    const selected = configuration.selected ?? service.selected;
    const capabilities = Object.fromEntries(ids.flatMap((id) => {
      const value = { ...service.models.get(id)?.capabilities, ...configuration.models.get(id)?.capabilities };
      return Object.keys(value).length ? [[id, value]] : [];
    }));
    return {
      models: {
        ...(!service.available || ids.some((id) => !service.models.has(id)) ? { PARTIAL: true } : {}),
        DEFAULT: selected && ids.includes(selected) ? selected : defaultModel,
        OPTIONS: ids.map((value) => {
          const definition = configuration.models.get(value);
          const native = service.models.get(value);
          const variants = new Set([...(native?.variants ?? []), ...(definition?.variants ?? [])]);
          return {
            value,
            label: definition?.label ?? native?.label ?? value,
            ...(variants.size
              ? { effort: { values: [...variants].map((variant) => ({ value: variant })) } }
              : {}),
          };
        }),
      },
      capabilities,
    };
  }

  async getSupportedModels(options?: WorkspaceOptions): Promise<ProviderModelsDefinition> {
    return (await this.getModelCatalog(options)).models;
  }

  async getCurrentActiveModel(sessionId?: string, options?: WorkspaceOptions): Promise<ProviderCurrentActiveModel> {
    if (sessionId) {
      const cwd = path.resolve(options?.workspacePath ?? process.cwd());
      const profile = await resolveOpenCodeProfile({ cwd, env: this.env });
      if (profile) {
        const session = await createOpenCodeSessionStore(profile).readSession(sessionId);
        const model = session.ok ? readJsonRecord(session.value?.model) : null;
        const providerID = readOptionalString(model?.providerID);
        const modelID = readOptionalString(model?.id) ?? readOptionalString(model?.modelID) ?? readOptionalString(model?.model);
        const variant = readOptionalString(model?.variant);
        if (providerID && modelID) return { model: providerID + '/' + modelID, ...(variant ? { effort: variant } : {}) };
      }
    }
    return { model: (await this.getSupportedModels(options)).DEFAULT };
  }
}

/** Supplies non-secret installed/connected status for the Providers auth facet. */
export class OpenCodeProviderAuth {
  constructor(private readonly env?: NodeJS.ProcessEnv) {}

  async getStatus(options?: WorkspaceOptions): Promise<Omit<ProviderAuthStatus, 'provider'>> {
    const cwd = path.resolve(options?.workspacePath ?? process.cwd());
    const profile = await resolveOpenCodeProfile({ cwd, env: this.env });
    if (!profile) {
      return { installed: false, authenticated: false, email: null, method: null, error: 'OpenCode CLI is unavailable.' };
    }
    const [accounts, available] = await Promise.all([
      readStandalone(profile, cwd, 'auth', 'list'),
      readNativeModelIds(profile, cwd),
    ]);
    const status = stripVTControlCharacters(accounts ?? '').trim();
    if (status.split(/\r?\n/).some((row) => /\S.*\s{2,}(?:stored|connected|active|expires)\b/i.test(row))) {
      return { installed: true, authenticated: true, email: null, method: 'integration' };
    }
    const providers = (available ?? []).map((id) => id.slice(0, id.indexOf('/')));
    if (providers.some((provider) => provider !== 'opencode')
      || providers.includes('opencode') && (await readModelConfig(profile, cwd)).configured.has('opencode')) {
      return { installed: true, authenticated: true, email: null, method: 'configured' };
    }
    const error = accounts === null || available === null
      ? 'OpenCode account status is unavailable.'
      : 'No authenticated OpenCode integrations or configured providers.';
    return { installed: true, authenticated: false, email: null, method: null, error };
  }
}

/** Gives the OpenCode skills facet the effective local paths from native explicit skill configuration. */
export async function getOpenCodeExplicitSkillSources(profile: OpenCodeProfile, cwd: string): Promise<ProviderSkillSource[]> {
  const configDir = profile.toLocalPath(profile.paths.config);
  const home = profile.paths.home ? profile.toLocalPath(profile.paths.home) : null;
  const sources: ProviderSkillSource[] = [];
  for (const source of await configSources(profile, cwd)) {
    const info = readObjectRecord(source?.info);
    const sourcePath = readOptionalString(source?.path);
    const localPath = sourcePath ? profile.toLocalPath(sourcePath) : null;
    const scope = localPath && path.dirname(localPath) === configDir ? 'user' : 'project';
    for (const entry of readStringArray(info?.skills) ?? []) {
      if (/^https?:\/\//i.test(entry)) continue;
      if (entry.startsWith('~/') && !home) continue;
      const rootDir = entry.startsWith('~/')
        ? path.join(home!, entry.slice(2))
        : path.resolve(cwd, profile.toLocalPath(entry));
      sources.push({ scope, rootDir });
    }
  }
  return sources;
}
