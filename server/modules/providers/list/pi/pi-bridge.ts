import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import { getAgentConfig } from '@/modules/tmux/index.js';
import type { ProviderModelsDefinition } from '@/shared/types.js';
import { AppError, findApplicationRoot } from '@/shared/utils.js';

const execute = promisify(execFile);
const windows = process.platform === 'win32';
const pwsh = windows ? 'C:/Program Files/PowerShell/7/pwsh.exe' : '/mnt/c/Program Files/PowerShell/7/pwsh.exe';
const CONTEXT_MODE = '+context';

async function windowsPath(file: string): Promise<string> {
  if (windows) return path.resolve(file);
  if (/^[A-Za-z]:[\\/]/.test(file)) return file;
  const { stdout } = await execute('wslpath', ['-w', path.resolve(file)], { timeout: 5000 });
  return stdout.trim();
}

async function localResourcePath(file: string): Promise<string> {
  if (!/^[A-Za-z]:[\\/]/.test(file)) throw Error('LocalAgentLab returned an invalid resource path.');
  if (windows) return path.resolve(file);
  const { stdout } = await execute('wslpath', ['-u', file], { timeout: 5000 });
  return stdout.trim();
}

let stagedBridge: Promise<string> | undefined;

function stageWindowsBridge(bin: string): Promise<string> {
  stagedBridge ??= (async () => {
    const files = ['agentharbor-pi.ps1', 'agentharbor-pi-preload.cjs', 'agentharbor-pi-session.ts'];
    const contents = await Promise.all(files.map(file => readFile(path.join(bin, file))));
    const hash = createHash('sha256');
    for (const content of contents) hash.update(content).update('\0');
    // PowerShell treats the WSL UNC share as remote under RemoteSigned.
    // Stage immutable copies on the Windows drive so live panes also survive app updates.
    const { stdout } = await execute(pwsh, ['-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); [Environment]::GetFolderPath("LocalApplicationData")',
    ], { timeout: 5000 });
    const data = stdout.trim();
    if (!/^[A-Za-z]:[\\/]/.test(data)) throw Error('Windows LocalAppData is unavailable.');
    const { stdout: local } = await execute('wslpath', ['-u', data], { timeout: 5000 });
    const root = path.join(local.trim(), 'AgentHarbor', 'pi-bridge', hash.digest('hex').slice(0, 20));
    await mkdir(root, { recursive: true });
    await Promise.all(files.map(async (file, index) => {
      const destination = path.join(root, file);
      const current = await readFile(destination).catch(() => null);
      if (current?.equals(contents[index])) return;
      const staging = destination + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(staging, contents[index], { flag: 'wx' });
        await rename(staging, destination);
      } finally {
        await rm(staging, { force: true });
      }
    }));
    return windowsPath(path.join(root, files[0]));
  })().catch(error => {
    stagedBridge = undefined;
    throw error;
  });
  return stagedBridge;
}

async function bridgeArguments(): Promise<string[]> {
  const root = findApplicationRoot(path.dirname(fileURLToPath(import.meta.url)));
  const bin = path.join(root, 'bin');
  const packaged = await windowsPath(path.join(bin, 'agentharbor-pi.ps1'));
  const script = process.env.AH_PI_BRIDGE ? await windowsPath(process.env.AH_PI_BRIDGE)
    : packaged.startsWith('\\\\') ? await stageWindowsBridge(bin) : packaged;
  const launcher = process.env.AH_PI_LAUNCHER || 'D:/Develop/LocalAgentLab/tools/Start-LocalAgent.ps1';
  return ['-NoProfile', '-NonInteractive', '-File', script, '-Launcher', await windowsPath(launcher)];
}

export type LocalProfile = {
  id: string; model: string; quantization?: string | null; context: number; slots: number; lan: boolean;
  available: boolean; defaultThinking?: string; engine?: string; label?: string;
};

type Inventory = {
  profiles: LocalProfile[];
  claudeProfiles?: LocalProfile[];
  codex?: boolean;
  installed: boolean; contextMode: boolean; busy: boolean;
  shared?: { profile: string; phase: string; users: string[] };
};

let inventoryRequest: Promise<Inventory> | undefined;
let cachedInventory: { inventory: Inventory; expires: number } | undefined;

type LauncherResources = {
  resourceDirectory: string;
  userSkills: string;
  skills: string[];
  extensions: Array<{ name: string; path: string; activation: 'always' | 'context-mode' | 'project' }>;
  additionalExtensions: Array<{ name: string; enabled: boolean }>;
};

let resourcesRequest: Promise<LauncherResources | null> | undefined;

/** Reads the launcher's effective resource inventory without starting Pi or Basalt. */
export function inspectPiLauncherResources(): Promise<LauncherResources | null> {
  if (!existsSync(pwsh)) return Promise.resolve(null);
  resourcesRequest ??= (async () => {
    const { stdout } = await execute(pwsh, [...await bridgeArguments(), '-InspectResources'], { timeout: 10000 });
    const resources = JSON.parse(stdout) as LauncherResources | null;
    if (resources === null) return null;
    const [resourceDirectory, userSkills, ...skills] = await Promise.all(
      [resources.resourceDirectory, resources.userSkills, ...resources.skills].map(localResourcePath),
    );
    return { ...resources, resourceDirectory, userSkills, skills };
  })().finally(() => { resourcesRequest = undefined; });
  return resourcesRequest;
}

/** Shared by the provider catalog, auth probe and runtime. These checks do not start a model. */
export function inspectPi(refresh = false): Promise<Inventory> {
  if (!refresh && cachedInventory && cachedInventory.expires > Date.now()) {
    return Promise.resolve(cachedInventory.inventory);
  }
  inventoryRequest ??= (async () => {
    if (!existsSync(pwsh)) throw Error('Windows PowerShell 7 is unavailable.');
    const { stdout } = await execute(pwsh, [...await bridgeArguments(), '-Inspect'], { timeout: 12000 });
    const inventory = JSON.parse(stdout) as Inventory;
    if (!Array.isArray(inventory.profiles) || !inventory.profiles.length
        || !inventory.profiles.every(profile => /^[A-Za-z][A-Za-z0-9]*$/.test(profile.id))) {
      throw Error('The LocalAgentLab launcher did not supply a valid profile allowlist.');
    }
    cachedInventory = { inventory, expires: Date.now() + 10000 };
    return inventory;
  })().finally(() => { inventoryRequest = undefined; });
  return inventoryRequest;
}

/** Gives Pi history and the usage endpoint the configured limit of the selected launch profile. */
export async function piContextWindow(model: string | null | undefined): Promise<number | undefined> {
  if (!model) return undefined;
  const profile = model.replace(/\+context$/, '');
  const inventory = cachedInventory?.inventory ?? await inspectPi().catch(() => undefined);
  return inventory?.profiles.find(option => option.id === profile)?.context;
}

const profileUsage: Record<string, string> = {
  Agent: 'Default for everyday coding, tool use and independent requests in parallel.',
  Fast: 'Quick questions, small fixes and short files.',
  Architecture: 'Cross-module refactoring, architecture and large sets of files.',
  Million: 'Review very large repositories or document collections in one conversation.',
  QwenStq3: 'Use the smaller 3-bit Qwen weights when GPU memory matters.',
  MuseBasaltLan: 'Use Muse for short tasks or compare its answers with Qwen. Requires the PC and laptop GPUs.',
};

/** Resolves the model picker options and preserves the explicit Context Mode choice in session metadata. */
export function piCatalog(inventory: Inventory): ProviderModelsDefinition {
  const { effortLevels } = providerCapabilitiesService.getProviderCapabilities('pi');
  return {
    DEFAULT: inventory.installed && inventory.profiles.some(profile => profile.id === 'Agent' && profile.available) ? 'Agent' : '',
    OPTIONS: inventory.installed ? inventory.profiles.filter(profile => profile.available).flatMap(profile => {
      const label = [profile.id, profile.quantization, profile.model, profile.lan ? '2 GPU' : '1 GPU'].filter(Boolean).join(' · ');
      const resources = `${profile.context.toLocaleString('en-US')} tokens · ${profile.slots} Basalt ${profile.slots === 1 ? 'slot' : 'slots'}`;
      const description = [profileUsage[profile.id], resources].filter(Boolean).join(' ');
      // Basalt's Qwen4 encoder treats medium and high as the same level.
      const effort = {
        ...(profile.defaultThinking && { default: profile.defaultThinking }),
        values: effortLevels
          .filter(value => value !== 'medium' || !profile.model.toLowerCase().startsWith('qwen4'))
          .map(value => ({ value })),
      };
      const { model, context, slots, lan } = profile;
      const localProfile = { model, context, slots, lan, contextMode: false };
      return [
        { value: profile.id, label, description, effort, localProfile },
        ...(inventory.contextMode ? [{ value: profile.id + CONTEXT_MODE, label: label + ' · Context Mode',
          description: description + '. Context Mode helps manage large tool output.', effort,
          localProfile: { ...localProfile, contextMode: true } }] : []),
      ];
    }) : [],
  };
}

/** Validates opaque session ids before resolving native Pi JSONL under the AgentHarbor state directory. */
export function piSessionFile(sessionId: string): string {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(sessionId)) throw Error('Invalid Pi session id.');
  return path.join(getAgentConfig().stateDir, 'pi-sessions', sessionId + '.jsonl');
}

/** Older compatible launchers resolve shared resources from the AgentHarbor state directory. */
export function legacyPiResourcesDirectory(): string {
  return path.join(getAgentConfig().stateDir, 'pi-resources');
}

/** Starts the existing LocalAgentLab launcher with an explicit profile and the session's project directory. */
export async function piLaunchArguments(model: string, projectPath: string, sessionFile: string) {
  const inventory = await inspectPi(true);
  if (!piCatalog(inventory).OPTIONS.some(option => option.value === model)) {
    throw Error('Choose an available Pi profile before opening the terminal.');
  }
  const profile = model.replace(/\+context$/, '');
  if (inventory.shared && inventory.shared.profile !== profile) {
    throw new AppError(`Basalt ${inventory.shared.profile} is in use by ${inventory.shared.users.join(', ')}.`, {
      code: 'PI_PROFILE_IN_USE', statusCode: 409,
    });
  }
  if (inventory.busy) {
    throw new AppError('LocalAgentLab or another backend is using port 8640. Stop it and retry.', {
      code: 'PI_BACKEND_BUSY', statusCode: 409,
    });
  }
  const workspace = await windowsPath(projectPath);
  if (!/^[A-Za-z]:[\\/]/.test(workspace)) throw Error('Pi projects must be on a Windows drive mounted in WSL.');
  const contextMode = model.endsWith(CONTEXT_MODE);
  const args = [...await bridgeArguments(), '-Profile', profile, '-Workspace', workspace,
    '-SessionFile', await windowsPath(sessionFile), '-SessionStatus', await windowsPath(sessionFile + '.live.json'),
    '-ResourcesDirectory', await windowsPath(legacyPiResourcesDirectory())];
  if (contextMode) args.push('-ContextMode');
  return [pwsh, ...args];
}
