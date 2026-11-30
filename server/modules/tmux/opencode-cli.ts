import { createHmac, randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, mkdtemp, open, rm, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import spawn from 'cross-spawn';

import { toClaudePath, toLocalPath } from '@/modules/tmux/path-translation.js';

import { quoteForShell } from './agent-launch.js';

const pathVariables = new Set([
  'OPENCODE_DB', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_TEST_HOME',
  'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
]);

function nativeEnvironment(source: NodeJS.ProcessEnv, windowsInterop: boolean): NodeJS.ProcessEnv {
  const env = { ...source };
  if (!windowsInterop) return env;

  const forwarded = Object.keys(env).filter((key) => env[key] !== undefined
    && (key.startsWith('OPENCODE_') || key === 'TERM' || pathVariables.has(key)));
  const entries = (env.WSLENV ?? '').split(':').filter((entry) => entry && !forwarded.includes(entry.split('/')[0]));
  // WSL only converts absolute POSIX selectors. Native drive/UNC paths, relative DB
  // names and :memory: must arrive as-is for OpenCode to resolve.
  for (const key of forwarded) {
    const value = env[key]!;
    const translate = pathVariables.has(key) && value.startsWith('/') && !value.startsWith('//');
    entries.push(translate ? key + '/p' : key);
  }
  env.WSLENV = entries.join(':');
  return env;
}

async function debugPaths(executable: string, cwd: string | undefined, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(executable, ['debug', 'paths'], {
      cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const timeout = setTimeout(() => {
      child.kill();
      resolve('');
    }, 5_000);
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        child.kill();
        resolve('');
      } else {
        chunks.push(chunk);
      }
    });
    child.once('error', () => {
      clearTimeout(timeout);
      resolve('');
    });
    child.once('close', (code) => {
      clearTimeout(timeout);
      resolve(code === 0 ? Buffer.concat(chunks).toString('utf8') : '');
    });
  });
}

/** Gives the providers history and settings and the tmux launcher the same effective OpenCode profile. */
export async function resolveOpenCodeProfile(options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  const source = options.env ?? process.env;
  const executable = source.AH_OPENCODE_CMD?.trim() || 'opencode';
  const windowsInterop = process.platform === 'linux' && /\.exe$/i.test(executable);
  const pathConfig = { windowsClaude: windowsInterop, wslDistro: process.env.WSL_DISTRO_NAME?.trim() || null };
  const env = nativeEnvironment(source, windowsInterop);
  // WSL interop uses the server's distro to translate forwarded paths.
  if (windowsInterop && pathConfig.wslDistro) env.WSL_DISTRO_NAME = pathConfig.wslDistro;
  const reported = new Map<string, string>();
  try {
    for (const line of (await debugPaths(executable, options.cwd, env)).split(/\r?\n/)) {
      const field = /^([a-z]+)[ \t]+(\S.*)$/.exec(line);
      if (field) reported.set(field[1], field[2]);
    }
  } catch {
    return null;
  }
  const nativePath = windowsInterop || process.platform === 'win32' ? path.win32 : path.posix;
  const absolute = (key: string) => {
    const value = reported.get(key);
    return value && nativePath.isAbsolute(value) ? value : null;
  };
  const data = absolute('data');
  const config = absolute('config');
  const database = reported.get('db') === ':memory:' ? ':memory:' : absolute('db');
  if (!data || !config || !database) return null;

  return {
    executable,
    env,
    windowsInterop,
    paths: { data, config, database, home: absolute('home'), cache: absolute('cache'), state: absolute('state') },
    toLocalPath: (value: string) => toLocalPath(value, {
      windowsClaude: windowsInterop, restrictWslDistro: pathConfig.wslDistro,
    }),
    toNativePath: (value: string) => toClaudePath(value, pathConfig),
  };
}

/** Used by the providers history adapter to accept the profile resolved by the tmux module. */
export type OpenCodeProfile = NonNullable<Awaited<ReturnType<typeof resolveOpenCodeProfile>>>;

/** Gives the OpenCode chat and login terminals the same native profile selectors. */
export function openCodeTerminalEnvironment(profile: OpenCodeProfile): Record<string, string> {
  return Object.fromEntries(Object.entries(profile.env).flatMap(([key, value]) =>
    value !== undefined && (/^(?:OPENCODE_|XDG_)/.test(key) || ['PATH', 'TMP', 'TEMP', 'TMPDIR', 'WSLENV'].includes(key))
      ? [[key, value]] : []));
}

const terminalLaunchError = 'OpenCode could not launch the terminal.';
const loginProfileKey = randomBytes(32);

async function launcherPathStat(file: string): Promise<Stats | null> {
  return lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function ownsLauncherDirectory(directory: string, identity: Stats): Promise<boolean> {
  const current = await launcherPathStat(directory);
  return Boolean(current?.isDirectory() && current.dev === identity.dev && current.ino === identity.ino);
}

async function removeLauncher(directory: string, identity: Stats, script?: string) {
  if (!await ownsLauncherDirectory(directory, identity)) return;
  if (script) await rm(script, { force: true });
  if (await ownsLauncherDirectory(directory, identity)) await rmdir(directory);
}

/** Keeps credentials out of tmux arguments for the managed OpenCode TUI and Shell login. */
export async function withOpenCodeTerminalLaunch<T>(
  args: string[], env: Record<string, string>, launch: (command: string) => Promise<T>,
): Promise<T> {
  let directory: string | undefined;
  let script: string | undefined;
  let identity: Stats | null = null;
  let consumed = false;
  try {
    const variables = Object.entries(env);
    if (variables.some(([key, value]) => !/^[a-z_][a-z0-9_]*$/i.test(key) || value.includes('\0'))
      || args.some((arg) => arg.includes('\0'))) throw new Error(terminalLaunchError);
    // Native TMPDIR can point to a Windows drive without POSIX mode support.
    const temporaryRoot = process.platform === 'linux' ? '/tmp' : os.tmpdir();
    directory = await mkdtemp(path.resolve(temporaryRoot, 'ah-opencode-launch-'));
    identity = await launcherPathStat(directory);
    if (!identity?.isDirectory() || (identity.mode & 0o777) !== 0o700) throw new Error(terminalLaunchError);
    script = path.join(directory, 'launch');
    const file = await open(script, 'wx', 0o600);
    try {
      if (((await file.stat()).mode & 0o777) !== 0o600) throw new Error(terminalLaunchError);
      await file.writeFile([
        'set +x', 'set -e',
        '/bin/rm -- ' + quoteForShell(script),
        ...variables.map(([key, value]) => 'export ' + key + '=' + quoteForShell(value)),
        'exec ' + args.map(quoteForShell).join(' '),
        '',
      ].join('\n'));
    } finally {
      await file.close();
    }
    const result = await launch('exec ' + quoteForShell('/bin/sh') + ' ' + quoteForShell(script));
    // The shell unlinks its script before exporting values. Keep the private
    // directory reserved until the parent finishes cleanup.
    const deadline = Date.now() + 5_000;
    while (!consumed) {
      if (!await ownsLauncherDirectory(directory, identity)) throw new Error(terminalLaunchError);
      consumed = await launcherPathStat(script) === null;
      if (consumed) break;
      if (Date.now() >= deadline) throw new Error(terminalLaunchError);
      await delay(25);
    }
    return result;
  } catch {
    throw new Error(terminalLaunchError);
  } finally {
    if (directory && identity) {
      await removeLauncher(directory, identity, consumed ? undefined : script)
        .catch(() => { throw new Error(terminalLaunchError); });
    }
  }
}

/** Gives the Shell login modal a profile identity and a private terminal launch callback. */
export async function resolveOpenCodeLogin(options?: Parameters<typeof resolveOpenCodeProfile>[0]) {
  const profile = await resolveOpenCodeProfile(options);
  if (!profile) return null;
  const env = openCodeTerminalEnvironment(profile);
  // Reuse a login pane only for the same effective launch. Key the fingerprint
  // within this server process because the inputs can contain credentials.
  const profileId = createHmac('sha256', loginProfileKey)
    .update(JSON.stringify([options?.cwd, profile.executable, profile.paths, profile.windowsInterop, Object.entries(env).sort()]))
    .digest('hex').slice(0, 16);
  return {
    profileId,
    launch: <T>(openTerminal: (command: string) => Promise<T>) => withOpenCodeTerminalLaunch(
      [profile.executable, '--standalone', 'auth', 'login'], env, openTerminal,
    ),
  };
}
