import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { sessionsDb } from '@/modules/database/index.js';
import {
  getAntigravityCliConfig,
  pasteAntigravityText,
  sendAntigravityEscape,
  sendAntigravityShiftTab,
  writeAntigravitySessionSettings,
} from '@/modules/tmux/antigravity-cli.js';
import {
  deriveAntigravityActivity,
  listAntigravityTelemetrySnapshots,
  mapAntigravityCycleModeToPermissionMode,
  mapPermissionModeToAntigravityFlag,
  readAntigravityTelemetry,
  type AntigravityActivity,
  type AntigravityTelemetrySnapshot,
} from '@/modules/tmux/antigravity-tui.js';
import { tmuxService, type AgentPane } from '@/modules/tmux/tmux.service.js';

export type AntigravityLiveWindow = {
  pane: AgentPane;
  appSessionId: string;
  providerSessionId: string | null;
  telemetryPath: string;
  telemetry: AntigravityTelemetrySnapshot | null;
  activity: AntigravityActivity;
  updatedAt: number;
};

const STARTUP_TIMEOUT_MS = 30_000;
const STARTUP_POLL_MS = 200;
const MODE_CYCLE_SETTLE_MS = 250;

const ownedTelemetryByPane = new Map<string, { appSessionId: string; telemetryPath: string; settingsPath?: string }>();
const launchLocks = new Map<string, Promise<AntigravityLiveWindow>>();

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

async function uniqueWindowName(base: string): Promise<string> {
  const taken = new Set((await tmuxService.listPanes()).map((pane) => pane.windowName));
  if (!taken.has(base)) return base;
  let idx = 2;
  while (taken.has(`${base}#${idx}`)) idx += 1;
  return `${base}#${idx}`;
}

/**
 * Lists all live tmux panes currently running Antigravity CLI with their latest telemetry snapshots.
 * Used by sessions service, idle-reaper, power shutdown guard, and websocket monitor.
 */
export async function listAntigravityLiveSessions(): Promise<AntigravityLiveWindow[]> {
  const [panes, snapshots] = await Promise.all([
    tmuxService.listPanes().catch(() => [] as AgentPane[]),
    listAntigravityTelemetrySnapshots(),
  ]);
  const liveByPaneId = new Map<string, AgentPane>();
  for (const pane of panes) {
    if (!pane.dead) liveByPaneId.set(pane.paneId, pane);
  }

  const results: AntigravityLiveWindow[] = [];
  const seenPaneIds = new Set<string>();

  for (const { filePath, snapshot } of snapshots) {
    const paneId = snapshot.paneId;
    if (!paneId) continue;
    const pane = liveByPaneId.get(paneId);
    if (!pane) continue;
    seenPaneIds.add(paneId);
    const providerSessionId = snapshot.conversation_id?.trim() || null;
    const appSessionId = snapshot.appSessionId?.trim()
      || (providerSessionId ? sessionsDb.getSessionByProviderSessionId(providerSessionId)?.session_id : undefined)
      || providerSessionId
      || paneId;

    results.push({
      pane,
      appSessionId,
      providerSessionId,
      telemetryPath: filePath,
      telemetry: snapshot,
      activity: deriveAntigravityActivity(snapshot),
      updatedAt: snapshot.updatedAt ?? Date.now(),
    });
  }

  // Include panes we launched whose first telemetry tick hasn't landed yet.
  for (const [paneId, meta] of ownedTelemetryByPane.entries()) {
    const pane = liveByPaneId.get(paneId);
    if (!pane) {
      ownedTelemetryByPane.delete(paneId);
      continue;
    }
    if (seenPaneIds.has(paneId)) continue;
    const telemetry = await readAntigravityTelemetry(meta.telemetryPath);
    results.push({
      pane,
      appSessionId: meta.appSessionId,
      providerSessionId: telemetry?.conversation_id?.trim() || null,
      telemetryPath: meta.telemetryPath,
      telemetry,
      activity: deriveAntigravityActivity(telemetry),
      updatedAt: telemetry?.updatedAt ?? Date.now(),
    });
  }

  return results;
}

/**
 * Finds an existing live Antigravity tmux window for an app or provider session id.
 * Used by the runtime, websocket monitor, and shell tab.
 */
export async function findAntigravityWindow(appSessionId: string): Promise<AntigravityLiveWindow | null> {
  const row = sessionsDb.getSessionById(appSessionId) ?? sessionsDb.getSessionByProviderSessionId(appSessionId);
  const nativeId = row?.provider_session_id ?? null;
  const sessions = await listAntigravityLiveSessions();
  return sessions.find((entry) => (
    entry.appSessionId === appSessionId
    || (nativeId && entry.providerSessionId === nativeId)
  )) ?? null;
}

/**
 * Ensures a live tmux window is running `agy` for the given session, launching or resuming it if needed.
 * Used by `antigravity-runtime.provider.ts` and `shell-websocket.service.ts`.
 */
export async function ensureAntigravityWindow(
  appSessionId: string,
  options: { model?: string; effort?: string; permissionMode?: string } = {},
): Promise<AntigravityLiveWindow> {
  const existing = await findAntigravityWindow(appSessionId);
  if (existing) return existing;

  const inflight = launchLocks.get(appSessionId);
  if (inflight) return inflight;

  const promise = (async () => {
    const row = sessionsDb.getSessionById(appSessionId);
    if (!row?.project_path) {
      throw new Error('Antigravity session project path is unavailable.');
    }

    const config = getAntigravityCliConfig();
    const launchKey = `${appSessionId}-${randomUUID().slice(0, 8)}`;
    const windowBase = `agy:${path.basename(row.project_path) || 'session'}`.slice(0, 28);
    const windowName = await uniqueWindowName(windowBase);

    const { settingsPath, cliSettingsPath, telemetryPath } = await writeAntigravitySessionSettings({
      key: launchKey,
      appSessionId,
      config,
    });

    const args: string[] = ['--settings', cliSettingsPath, ...config.extraArgs];
    if (row.provider_session_id) {
      args.push('--conversation', row.provider_session_id);
    }
    const model = options.model && options.model !== 'default' ? options.model : row.model;
    if (model && model !== 'default') {
      args.push('--model', model);
    }
    const effort = options.effort && options.effort !== 'default' ? options.effort : row.effort;
    if (effort && effort !== 'default' && !(model ?? '').toLowerCase().includes('orchestrator')) {
      args.push('--effort', effort);
    }
    const modeFlag = mapPermissionModeToAntigravityFlag(options.permissionMode);
    if (modeFlag) {
      args.push('--mode', modeFlag);
    }

    const commandLine = [
      `AH_APP_SESSION_ID=${shellQuote(appSessionId)}`,
      `AH_ANTIGRAVITY_TELEMETRY_FILE=${shellQuote(telemetryPath)}`,
      shellQuote(config.executable),
      ...args.map(shellQuote),
    ].join(' ');

    const tmuxEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(config.env)) {
      if (typeof v === 'string' && /^(WSLENV|GEMINI_API_KEY|GOOGLE_GEMINI_BASE_URL|AGY_ADC_AUTH|GOOGLE_CLOUD_PROJECT|GOOGLE_CLOUD_LOCATION|TERM)$/.test(k)) {
        tmuxEnv[k] = v;
      }
    }

    const pane = await tmuxService.newWindow({
      name: windowName,
      cwd: row.project_path,
      command: commandLine,
      env: Object.keys(tmuxEnv).length ? tmuxEnv : undefined,
    });

    ownedTelemetryByPane.set(pane.paneId, { appSessionId, telemetryPath, settingsPath });

    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const telemetry = await readAntigravityTelemetry(telemetryPath);
      if (telemetry) {
        const providerSessionId = telemetry.conversation_id?.trim() || row.provider_session_id || null;
        return {
          pane,
          appSessionId,
          providerSessionId,
          telemetryPath,
          telemetry,
          activity: deriveAntigravityActivity(telemetry),
          updatedAt: telemetry.updatedAt ?? Date.now(),
        };
      }
      const alive = (await tmuxService.listPanes()).some((p) => p.paneId === pane.paneId && !p.dead);
      if (!alive) {
        ownedTelemetryByPane.delete(pane.paneId);
        throw new Error('Antigravity CLI exited right after starting. Open Terminal to inspect the error.');
      }
      const screenLines = await tmuxService.capturePane(pane.paneId).catch(() => [] as string[]);
      const screen = screenLines.join('\n');
      if (screen.includes('>') || /Describe your next|Ask anything|Trust this/i.test(screen)) {
        return {
          pane,
          appSessionId,
          providerSessionId: row.provider_session_id ?? null,
          telemetryPath,
          telemetry: null,
          activity: 'idle' as AntigravityActivity,
          updatedAt: Date.now(),
        };
      }
      await delay(STARTUP_POLL_MS);
    }

    return {
      pane,
      appSessionId,
      providerSessionId: row.provider_session_id ?? null,
      telemetryPath,
      telemetry: await readAntigravityTelemetry(telemetryPath),
      activity: 'idle' as AntigravityActivity,
      updatedAt: Date.now(),
    };
  })().finally(() => {
    launchLocks.delete(appSessionId);
  });

  launchLocks.set(appSessionId, promise);
  return promise;
}

/**
 * Closes an owned Antigravity tmux pane and cleans up its temporary telemetry/settings files.
 * Used by sessions service and idle-reaper.
 */
export async function closeAntigravityWindow(appSessionId: string): Promise<boolean> {
  const live = await findAntigravityWindow(appSessionId);
  if (!live) return false;
  const meta = ownedTelemetryByPane.get(live.pane.paneId);
  ownedTelemetryByPane.delete(live.pane.paneId);
  await tmuxService.killPane(live.pane.paneId).catch(() => {});
  await fsp.rm(live.telemetryPath, { force: true }).catch(() => {});
  if (meta?.settingsPath) {
    await fsp.rm(meta.settingsPath, { force: true }).catch(() => {});
  }
  return true;
}

/**
 * Interrupts an active Antigravity turn by sending Escape to its owned tmux pane.
 * Used by `antigravity-runtime.provider.ts`.
 */
export async function interruptAntigravityTurn(appSessionId: string): Promise<boolean> {
  const live = await findAntigravityWindow(appSessionId);
  if (!live) return false;
  await sendAntigravityEscape(live.pane.paneId);
  return true;
}

/**
 * Applies a mid-session model or reasoning-effort change using `/model` and `/effort` slash commands.
 * Used by `antigravity-runtime.provider.ts` before submitting a new turn.
 */
export async function applyAntigravitySelection(
  live: AntigravityLiveWindow,
  model?: string,
  effort?: string,
): Promise<void> {
  const currentModel = live.telemetry?.model?.id ?? '';
  const currentEffort = live.telemetry?.model?.effort ?? '';
  if (model && model !== 'default' && model !== currentModel) {
    await pasteAntigravityText(live.pane.paneId, `/model ${model}`);
    await delay(150);
    await tmuxService.sendKeys(live.pane.paneId, ['Enter'], false);
    await delay(250);
  }
  const targetModel = model && model !== 'default' ? model : currentModel;
  if (
    effort
    && effort !== 'default'
    && effort !== currentEffort
    && !targetModel.toLowerCase().includes('orchestrator')
  ) {
    await pasteAntigravityText(live.pane.paneId, `/effort ${effort}`);
    await delay(150);
    await tmuxService.sendKeys(live.pane.paneId, ['Enter'], false);
    await delay(200);
  }
}

/**
 * Reads the current Antigravity execution mode from the pane's telemetry.
 * Used by provider routes (`GET /sessions/:id/permission-mode`).
 */
export async function getAntigravityPermissionMode(
  appSessionId: string,
): Promise<'default' | 'acceptEdits' | 'auto' | 'plan' | null> {
  const live = await findAntigravityWindow(appSessionId);
  if (!live) return null;
  const telemetry = await readAntigravityTelemetry(live.telemetryPath) ?? live.telemetry;
  return mapAntigravityCycleModeToPermissionMode(telemetry?.cycle_mode);
}

/**
 * Cycles Shift+Tab on an Antigravity pane until telemetry reports the requested execution mode.
 * Used by provider routes (`POST /sessions/:id/permission-mode`).
 */
export async function setAntigravityPermissionMode(
  appSessionId: string,
  targetMode: string,
): Promise<'default' | 'acceptEdits' | 'auto' | 'plan' | null> {
  const live = await findAntigravityWindow(appSessionId);
  if (!live) return null;
  const normalizedTarget = targetMode === 'accept-edits' ? 'acceptEdits' : targetMode;

  let current = mapAntigravityCycleModeToPermissionMode(
    (await readAntigravityTelemetry(live.telemetryPath) ?? live.telemetry)?.cycle_mode,
  );
  if (current === normalizedTarget) return current;

  for (let step = 0; step < 4; step += 1) {
    await sendAntigravityShiftTab(live.pane.paneId);
    await delay(MODE_CYCLE_SETTLE_MS);
    const updated = await readAntigravityTelemetry(live.telemetryPath);
    current = mapAntigravityCycleModeToPermissionMode(updated?.cycle_mode);
    if (current === normalizedTarget) return current;
  }
  return current;
}

/**
 * Answers a pending Antigravity TUI prompt (permission, trust, or question) from the web UI.
 * Used by `server/index.ts` websocket TUI action handler.
 */
export async function chooseAntigravityOption(
  appSessionId: string,
  optionIndex: number,
  freeText?: string,
): Promise<boolean> {
  const live = await findAntigravityWindow(appSessionId);
  if (!live) return false;
  if (freeText?.trim()) {
    await tmuxService.sendKeys(live.pane.paneId, [String(optionIndex)], false);
    await delay(120);
    await tmuxService.sendKeys(live.pane.paneId, ['Tab'], false);
    await delay(120);
    await pasteAntigravityText(live.pane.paneId, freeText.trim());
    await delay(120);
    await tmuxService.sendKeys(live.pane.paneId, ['Enter'], false);
    return true;
  }
  await tmuxService.sendKeys(live.pane.paneId, [String(optionIndex)], false);
  await delay(100);
  await tmuxService.sendKeys(live.pane.paneId, ['Enter'], false);
  return true;
}

/**
 * Sends raw tmux keys to an owned Antigravity pane.
 * Used by `server/index.ts` websocket `tui_keys` handler.
 */
export async function sendAntigravityKeys(appSessionId: string, keys: string[]): Promise<boolean> {
  const live = await findAntigravityWindow(appSessionId);
  if (!live) return false;
  await tmuxService.sendKeys(live.pane.paneId, keys, false);
  return true;
}
