import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getAgentConfig, type AgentConfig } from '@/modules/tmux/agent-config.js';
import { toClaudePath } from '@/modules/tmux/path-translation.js';
import { tmuxService } from '@/modules/tmux/tmux.service.js';
import { findApplicationRoot, getAntigravityConfigDir, getAntigravityHome } from '@/shared/utils.js';

export type AntigravityCliConfig = {
  executable: string;
  home: string;
  configDir: string;
  windowsInterop: boolean;
  extraArgs: string[];
  env: NodeJS.ProcessEnv;
  pathConfig: AgentConfig;
};

function splitCliArgs(raw: string | undefined): string[] {
  if (!raw?.trim()) return [];
  const args: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        args.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) args.push(current);
  return args;
}

/**
 * Resolves the Antigravity CLI executable, home/config directories, and path-translation config.
 * Used by the Antigravity provider facets (models, auth, MCP, skills, sessions) and tmux window driver.
 */
export function getAntigravityCliConfig(): AntigravityCliConfig {
  const executable = process.env.AH_ANTIGRAVITY_CMD?.trim() || 'agy';
  const home = getAntigravityHome();
  const configDir = getAntigravityConfigDir();
  const windowsInterop = process.platform === 'linux' && /\.exe$/i.test(executable);
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (windowsInterop) {
    const forwarded = (env.WSLENV ?? '').split(':').filter((entry) => entry && !/^(TERM|TMUX_PANE)(\/|$)/.test(entry));
    env.WSLENV = [...forwarded, 'TMUX_PANE', 'TERM'].join(':');
  }

  return {
    executable,
    home,
    configDir,
    windowsInterop,
    extraArgs: splitCliArgs(process.env.AH_ANTIGRAVITY_ARGS),
    env,
    pathConfig: { ...getAgentConfig(), windowsClaude: windowsInterop },
  };
}

/**
 * Returns the local directory under `AH_STATE_DIR` holding per-pane Antigravity telemetry snapshots.
 * Used by the Antigravity tmux window driver and runtime monitor.
 */
export function getAntigravityTelemetryDir(stateDir = getAgentConfig().stateDir): string {
  return path.join(stateDir, 'antigravity-panes');
}

/**
 * Computes a filesystem-safe telemetry file path for a tmux pane or launch key.
 * Used by the Antigravity tmux window driver.
 */
export function getAntigravityTelemetryPath(key: string, stateDir = getAgentConfig().stateDir): string {
  const safe = key.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(getAntigravityTelemetryDir(stateDir), `${safe}.json`);
}

function formatCommandArg(value: string, windows: boolean): string {
  if (windows) {
    const normalized = value.replace(/\\/g, '/');
    return /\s/.test(normalized) ? `"${normalized.replace(/"/g, '""')}"` : normalized;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Stages the telemetry helper script in `AH_STATE_DIR` and writes a session-only `--settings` file
 * that wires Antigravity's `title` command without modifying the user's `settings.json`.
 * Used by the Antigravity tmux window driver when launching or resuming a pane.
 */
export async function writeAntigravitySessionSettings(input: {
  key: string;
  paneId?: string;
  appSessionId: string;
  config?: AntigravityCliConfig;
}): Promise<{ settingsPath: string; cliSettingsPath: string; telemetryPath: string }> {
  const config = input.config ?? getAntigravityCliConfig();
  const stateDir = config.pathConfig.stateDir;
  const settingsDir = path.join(stateDir, 'antigravity-settings');
  const telemetryDir = getAntigravityTelemetryDir(stateDir);
  await Promise.all([
    fsp.mkdir(settingsDir, { recursive: true }),
    fsp.mkdir(telemetryDir, { recursive: true }),
  ]);

  const sourceScript = path.join(
    findApplicationRoot(path.dirname(fileURLToPath(import.meta.url))),
    'bin',
    'agentharbor-antigravity-telemetry.mjs',
  );
  const stagedScript = path.join(stateDir, 'antigravity-telemetry.mjs');
  const scriptSource = await fsp.readFile(sourceScript, 'utf8');
  await fsp.writeFile(stagedScript, scriptSource, 'utf8');

  const safeKey = input.key.replace(/[^a-zA-Z0-9._-]/g, '_');
  const telemetryPath = getAntigravityTelemetryPath(safeKey, stateDir);
  const settingsPath = path.join(settingsDir, `${safeKey}.json`);

  const useWindowsPaths = config.windowsInterop || process.platform === 'win32';
  const cliScriptPath = config.windowsInterop ? toClaudePath(stagedScript, config.pathConfig) : stagedScript;
  const cliTelemetryPath = config.windowsInterop ? toClaudePath(telemetryPath, config.pathConfig) : telemetryPath;
  const commandParts = [
    'node',
    formatCommandArg(cliScriptPath, useWindowsPaths),
    formatCommandArg(cliTelemetryPath, useWindowsPaths),
    formatCommandArg(input.paneId || '-', useWindowsPaths),
    formatCommandArg(input.appSessionId, useWindowsPaths),
  ];

  const settingsPayload = {
    title: {
      type: 'command',
      enabled: true,
      command: commandParts.join(' '),
    },
  };
  await fsp.writeFile(settingsPath, `${JSON.stringify(settingsPayload, null, 2)}\n`, 'utf8');

  const rawCliSettings = config.windowsInterop ? toClaudePath(settingsPath, config.pathConfig) : settingsPath;
  const cliSettingsPath = useWindowsPaths ? rawCliSettings.replace(/\\/g, '/') : rawCliSettings;
  return { settingsPath, cliSettingsPath, telemetryPath };
}

/**
 * Resolves the interactive login launch target for the Terminal login tab.
 * Used by the shell websocket service when `loginProvider === 'antigravity'`.
 */
export function resolveAntigravityLogin(): {
  executable: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  profileId: string;
} {
  const config = getAntigravityCliConfig();
  const profileId = createHash('sha256')
    .update(`${config.executable}\0${config.home}`)
    .digest('hex')
    .slice(0, 12);
  return {
    executable: config.executable,
    args: [...config.extraArgs],
    env: config.env,
    profileId,
  };
}

/**
 * Pastes text into an Antigravity tmux pane using bracketed paste.
 * Used by the Antigravity TUI input driver.
 */
export async function pasteAntigravityText(paneId: string, text: string, expectedTitle?: string): Promise<void> {
  await tmuxService.pasteText(paneId, text, expectedTitle);
}

/**
 * Sends Escape to an Antigravity tmux pane to cancel an active turn or close an overlay.
 * Used by the Antigravity TUI driver and runtime abort handler.
 */
export async function sendAntigravityEscape(paneId: string, expectedTitle?: string): Promise<void> {
  await tmuxService.sendKeys(paneId, ['Escape'], false, expectedTitle);
}

/**
 * Sends Shift+Tab to cycle execution modes (`default` -> `accept-edits` -> `auto` -> `plan`).
 * Used by the Antigravity TUI driver when switching permission modes.
 */
export async function sendAntigravityShiftTab(paneId: string, expectedTitle?: string): Promise<void> {
  await tmuxService.sendKeys(paneId, ['BTab'], false, expectedTitle);
}
