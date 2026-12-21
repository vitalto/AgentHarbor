import { createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import pty, { type IPty } from 'node-pty';
import { WebSocket, type RawData } from 'ws';

import { openCodeTerminal, piTerminal } from '@/modules/providers/index.js';
import { sessionsDb } from '@/modules/database/index.js';
import {
  ensureAntigravityWindow,
  getCodexCliConfig,
  ensureCodexWindow,
  resolveAntigravityLogin,
  resolveOpenCodeLogin,
  sendWindowsCodexViewerEscape,
  getAgentConfig,
  startAgentWindow,
  toLocalPath,
  tmuxService,
  type AgentPane,
} from '@/modules/tmux/index.js';
import { parseIncomingJsonObject } from '@/shared/utils.js';

type ShellIncomingMessage = {
  type?: string;
  data?: string;
  cols?: number;
  rows?: number;
  projectPath?: string;
  sessionId?: string | null;
  isPlainShell?: boolean;
  loginProvider?: string;
  startPi?: boolean;
};

type ShellAgentWindow = { isolatedViewer?: boolean; pane: AgentPane; ownedPaneId?: string; windowsCodexPaneId?: string };

type ShellTmuxGateway = {
  /** Resolves as soon as the window exists, even while Claude is still starting (trust dialog etc.). */
  ensureAgentWindow: (appSessionId: string, startPi?: boolean) => Promise<ShellAgentWindow>;
  hasSession: () => Promise<boolean>;
  listPanes: () => Promise<AgentPane[]>;
  newWindow: (input: { cwd: string; name: string; command: string; env?: Record<string, string> }) => Promise<AgentPane>;
  countViewers: (windowId: string) => Promise<number>;
  killWindow: (windowId: string) => Promise<void>;
  sessionName: () => string;
  socketArgs: () => string[];
  exitCopyMode: (target: string) => Promise<void>;
  sendWindowsCodexEscape: (target: string, paneId: string) => Promise<boolean>;
};

type ShellWebSocketDependencies = {
  spawnPty?: typeof pty.spawn;
  tmux?: ShellTmuxGateway;
};

const defaultTmuxGateway: ShellTmuxGateway = {
  ensureAgentWindow: (id, startPi) => {
    const provider = sessionsDb.getSessionById(id)?.provider;
    if (provider === 'pi') return piTerminal.openViewer(id, startPi === true).then(pane => ({ pane, ownedPaneId: pane.paneId, isolatedViewer: true }));
    if (provider === 'opencode') return openCodeTerminal.ensure(id).then(holder => ({ pane: holder.pane, ownedPaneId: holder.pane.paneId }));
    if (provider === 'antigravity') return ensureAntigravityWindow(id).then(live => ({ pane: live.pane, ownedPaneId: live.pane.paneId }));
    if (provider === 'codex') {
      return ensureCodexWindow(id).then(({ pane }) => ({
        pane,
        windowsCodexPaneId: getCodexCliConfig().pathConfig.windowsClaude ? pane.paneId : undefined,
      }));
    }
    return startAgentWindow(id);
  },
  hasSession: () => tmuxService.hasSession(),
  listPanes: () => tmuxService.listPanes(),
  newWindow: (input) => tmuxService.newWindow(input),
  countViewers: (windowId) => tmuxService.countViewers(windowId),
  killWindow: (windowId) => tmuxService.killWindow(windowId),
  sessionName: () => tmuxService.sessionName(),
  socketArgs: () => tmuxService.socketArgs(),
  exitCopyMode: (target) => tmuxService.exitCopyMode(target),
  sendWindowsCodexEscape: sendWindowsCodexViewerEscape,
};

const SAFE_SESSION_ID_PATTERN = /^[a-zA-Z0-9_.\-:]+$/;
const LOGIN_SHELL_COMMAND = 'exec "${SHELL:-/bin/bash}" -l';

function readString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function readNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function parseShellMessage(rawMessage: RawData): ShellIncomingMessage | null {
  return parseIncomingJsonObject(rawMessage) as ShellIncomingMessage | null;
}

function sendFrame(ws: WebSocket, frame: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(frame));
  }
}

function viewerEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  delete env.TMUX;
  delete env.TMUX_PANE;
  return env;
}

/**
 * A grouped session shares the windows of the agent session but has its own
 * current window, so a browser switching windows never moves another client
 * (the phone). destroy-unattached removes it as soon as this viewer detaches.
 * `-u`: the browser terminal is UTF-8 whatever the server's locale is.
 */
function buildViewerArgs(gateway: ShellTmuxGateway, windowId: string, viewerName: string, paneId?: string, isolatedViewer?: boolean): string[] {
  if (isolatedViewer) {
    // When Pi exits, the viewer must exit with it. A grouped viewer would fall back
    // to another window in the managed session and could send keystrokes to it.
    return [
      '-u', ...gateway.socketArgs(), 'new-session', '-d', '-s', viewerName, '-n', 'placeholder',
      ';', 'link-window', '-s', windowId, '-t', viewerName + ':1',
      ';', 'unlink-window', '-k', '-t', viewerName + ':placeholder',
      ';', 'set-option', '-t', viewerName, 'destroy-unattached', 'on',
      ';', 'attach-session', '-t', viewerName,
    ];
  }
  return [
    '-u',
    ...gateway.socketArgs(),
    'new-session', '-t', gateway.sessionName(), '-s', viewerName,
    ';', 'set-option', 'destroy-unattached', 'on',
    ';', 'select-window', '-t', windowId,
    ...(paneId ? [';', 'select-pane', '-t', paneId] : []),
  ];
}

function plainShellWindowName(projectPath: string): string {
  return `sh:${path.basename(projectPath) || 'home'}`;
}

const pendingShellWindows = new Map<string, Promise<string>>();

const VIEWER_DETACH_SETTLE_MS = 500;
const IDLE_SHELL_COMMANDS = /^-?(bash|zsh|sh|fish|dash)$/;

/**
 * A project shell window exists for the Shell tab. Once nobody looks at it and
 * nothing runs in it (the shell itself is in the foreground), it is closed so
 * such windows do not pile up in tmux; a running dev server keeps it open.
 */
async function closeShellWindowIfIdle(gateway: ShellTmuxGateway, windowId: string): Promise<void> {
  const pane = (await gateway.listPanes()).find((candidate) => candidate.windowId === windowId);
  if (!pane || !pane.windowName.startsWith('sh:') || !IDLE_SHELL_COMMANDS.test(pane.currentCommand)) {
    return;
  }
  if ((await gateway.countViewers(windowId)) > 0) {
    return;
  }
  await gateway.killWindow(windowId).catch(() => undefined);
}

/** Reuses the project's shell window so reconnecting lands in the same shell; two racing inits share one creation. */
async function ensurePlainShellWindow(gateway: ShellTmuxGateway, cwd: string, loginProvider?: string): Promise<string> {
  let name = plainShellWindowName(cwd);
  let env: Record<string, string> | undefined;
  const login = loginProvider === 'opencode' ? await resolveOpenCodeLogin({ cwd }) : null;
  if (loginProvider === 'opencode') {
    if (!login) throw Error('OpenCode CLI is unavailable.');
    name = `sh:login:opencode:${login.profileId}`;
  }
  if (loginProvider === 'codex') {
    const { executable, env: profile } = getCodexCliConfig();
    env = {
      AH_CODEX_CMD: executable,
      ...(profile.CODEX_HOME && { CODEX_HOME: profile.CODEX_HOME }),
      ...(profile.WSLENV && { WSLENV: profile.WSLENV }),
    };
    // A reconfigured CLI must not reuse a shell opened under the previous profile.
    const profileId = createHash('sha256').update(JSON.stringify([cwd, env])).digest('hex').slice(0, 16);
    name = `sh:login:codex:${profileId}`;
  }
  if (loginProvider === 'antigravity') {
    const agyLogin = resolveAntigravityLogin();
    name = `sh:login:antigravity:${agyLogin.profileId}`;
  }
  const pending = pendingShellWindows.get(name);
  if (pending) {
    return pending;
  }

  const lookupOrCreate = (async () => {
    const existing = (await gateway.listPanes()).find((pane) => pane.windowName === name && !pane.dead);
    if (existing) {
      return existing.windowId;
    }
    if (login) {
      try { return (await login.launch(command => gateway.newWindow({ cwd, name, command }))).windowId; }
      catch { throw Error('Unable to open the OpenCode login terminal.'); }
    }
    const created = await gateway.newWindow({ cwd, name, command: LOGIN_SHELL_COMMAND, ...(env && { env }) });
    return created.windowId;
  })();
  pendingShellWindows.set(name, lookupOrCreate);
  try {
    return await lookupOrCreate;
  } finally {
    pendingShellWindows.delete(name);
  }
}

async function resolveTargetWindow(
  message: ShellIncomingMessage,
  gateway: ShellTmuxGateway,
): Promise<{ windowId: string; paneId?: string; windowsCodexPaneId?: string; isolatedViewer?: boolean }> {
  const sessionId = readString(message.sessionId);
  if (sessionId && message.isPlainShell !== true) {
    if (!SAFE_SESSION_ID_PATTERN.test(sessionId)) {
      throw new Error('Invalid session ID');
    }
    const pane = await gateway.ensureAgentWindow(sessionId, message.startPi === true);
    return { windowId: pane.pane.windowId, paneId: pane.ownedPaneId, windowsCodexPaneId: pane.windowsCodexPaneId, isolatedViewer: pane.isolatedViewer };
  }

  if (!(await gateway.hasSession())) {
    throw new Error(`tmux session "${gateway.sessionName()}" is not running.`);
  }
  const cwd = toLocalPath(readString(message.projectPath), getAgentConfig()) || os.homedir();
  return { windowId: await ensurePlainShellWindow(gateway, cwd, message.loginProvider) };
}

/**
 * Bridges the Shell tab to a live tmux window: each socket gets its own
 * grouped viewer session, killed as soon as the socket closes. The window
 * itself (a Claude session or a project shell) lives on in tmux.
 */
export function handleShellConnection(ws: WebSocket, dependencies: ShellWebSocketDependencies = {}): void {
  const gateway = dependencies.tmux ?? defaultTmuxGateway;
  const spawnPty = dependencies.spawnPty ?? pty.spawn;
  let viewer: { terminal: IPty; tmuxTarget: string; windowsCodexPaneId?: string; inputQueue: Promise<void> } | null = null;
  let initGeneration = 0;
  let socketClosed = false;
  let terminalSize = { cols: 80, rows: 24 };
  let attachedWindowId: string | null = null;

  const killViewer = () => {
    const current = viewer;
    const windowId = attachedWindowId;
    viewer = null;
    attachedWindowId = null;
    current?.terminal.kill();
    if (windowId) {
      // Give tmux a moment to drop the killed viewer's session before counting who still looks.
      setTimeout(() => void closeShellWindowIfIdle(gateway, windowId).catch(() => undefined), VIEWER_DETACH_SETTLE_MS);
    }
  };

  const attachViewer = async (message: ShellIncomingMessage) => {
    initGeneration += 1;
    const generation = initGeneration;
    killViewer();
    terminalSize = { cols: readNumber(message.cols, 80), rows: readNumber(message.rows, 24) };

    let spawned: IPty;
    let windowId: string;
    let windowsCodexPaneId: string | undefined;
    let isolatedViewer = false;
    const viewerName = `ah-v-${randomBytes(4).toString('hex')}`;
    try {
      const target = await resolveTargetWindow(message, gateway);
      windowId = target.windowId;
      windowsCodexPaneId = target.windowsCodexPaneId;
      isolatedViewer = target.isolatedViewer === true;
      if (socketClosed || generation !== initGeneration) {
        return;
      }
      // The window keeps its own working directory; the viewer client only needs one that exists.
      spawned = spawnPty('tmux', buildViewerArgs(gateway, windowId, viewerName, target.paneId, target.isolatedViewer), {
        name: 'xterm-256color',
        cols: terminalSize.cols,
        rows: terminalSize.rows,
        cwd: os.homedir(),
        env: viewerEnvironment(),
      });
    } catch (error) {
      sendFrame(ws, { type: 'error', message: error instanceof Error ? error.message : String(error) });
      return;
    }
    viewer = { terminal: spawned, tmuxTarget: `=${viewerName}:`, windowsCodexPaneId, inputQueue: Promise.resolve() };
    attachedWindowId = windowId;

    spawned.onData((chunk) => {
      sendFrame(ws, { type: 'output', data: chunk });
    });
    spawned.onExit(({ exitCode }) => {
      if (viewer?.terminal !== spawned) {
        return;
      }
      viewer = null;
      if (isolatedViewer) sendFrame(ws, { type: 'terminal-exit' });
      sendFrame(ws, { type: 'output', data: `\r\n\x1b[33mtmux viewer exited (code ${exitCode})\x1b[0m\r\n` });
    });
  };

  ws.on('message', (rawMessage) => {
    const message = parseShellMessage(rawMessage);
    if (!message?.type) {
      sendFrame(ws, { type: 'error', message: 'Invalid websocket payload' });
      return;
    }

    if (message.type === 'init') {
      void attachViewer(message);
      return;
    }

    if (message.type === 'input') {
      const current = viewer;
      if (!current) return;
      const data = readString(message.data);
      const paneId = current.windowsCodexPaneId;
      if (!paneId) {
        current.terminal.write(data);
        return;
      }
      // Keep input ordered while tmux decides whether this viewer is still on the Codex pane.
      current.inputQueue = current.inputQueue.then(async () => {
        if (viewer !== current) return;
        if (data === '\x1b' && await gateway.sendWindowsCodexEscape(current.tmuxTarget, paneId)) return;
        if (viewer === current) current.terminal.write(data);
      }).catch((error: unknown) => {
        if (viewer === current) sendFrame(ws, { type: 'error', message: error instanceof Error ? error.message : String(error) });
      });
      return;
    }

    if (message.type === 'scroll-to-bottom') {
      const current = viewer;
      if (current) {
        void gateway.exitCopyMode(current.tmuxTarget).catch((error: unknown) => {
          if (viewer === current) {
            sendFrame(ws, { type: 'error', message: error instanceof Error ? error.message : String(error) });
          }
        });
      }
      return;
    }

    if (message.type === 'resize') {
      terminalSize = { cols: readNumber(message.cols, terminalSize.cols), rows: readNumber(message.rows, terminalSize.rows) };
      viewer?.terminal.resize(terminalSize.cols, terminalSize.rows);
    }
  });

  ws.on('close', () => {
    socketClosed = true;
    killViewer();
  });

  ws.on('error', (error) => {
    console.error('[ERROR] Shell WebSocket error:', error);
  });
}
