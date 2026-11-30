import path from 'node:path';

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

/** Gives the Shell login modal a native terminal invocation. The environment is server-side only. */
export async function resolveOpenCodeLogin(options?: Parameters<typeof resolveOpenCodeProfile>[0]) {
  const profile = await resolveOpenCodeProfile(options);
  if (!profile) return null;
  return {
    command: 'exec ' + [profile.executable, '--standalone', 'auth', 'login'].map(quoteForShell).join(' '),
    env: openCodeTerminalEnvironment(profile),
  };
}
