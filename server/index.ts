#!/usr/bin/env node
// Load environment variables before other imports execute.
import './load-env.js';
import fs, { promises as fsPromises } from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';

import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';

import { AppError, findApplicationRoot, getModuleDirectory, terminalTextStyles } from '@/shared/utils.js';
import {
    antigravityMonitor,
    closeSessionsWatcher,
    createOpenCodeLifecycle,
    openCodeTerminal,
    initializeSessionsWatcher,
    piTerminal,
    providerRuntimeService,
    sessionsService,
    startBackgroundCommandReminders,
    steerAntigravityTurn,
    steerCodexTurn,
    typePromptWithAttachments,
} from '@/modules/providers/index.js';
import {
    chooseAntigravityOption,
    configureSessionMonitor,
    createCodexTerminalMonitor,
    findAgentWindow,
    getAgentConfig,
    loadStoredAgentSettings,
    sendAntigravityKeys,
    startApiErrorRetries,
    startIdleReaper,
    writeHookSettings,
} from '@/modules/tmux/index.js';
import { chatRunRegistry, createChatRouter, createWebSocketServer, hasQueuedOpenCodeWork, listQueuedOpenCodeAppIds, runUnqueuedOpenCodeAction,
    type ChatWebSocketDependencies } from '@/modules/websocket/index.js';

import { getConnectableHost } from '../shared/networkHosts.js';

import { createGitModule } from './modules/git/index.js';
import {
    authenticateToken,
    authenticateWebSocket,
    authRoutes,
    validateApiKey,
} from './modules/auth/index.js';
import { commandsRoutes } from './modules/commands/index.js';
import { settingsRoutes } from './modules/settings/index.js';
import { createSystemModule } from './modules/system/index.js';
import projectModuleRoutes from './modules/projects/projects.routes.js';
import notificationRoutes from './modules/notifications/notifications.routes.js';
import { userRoutes } from './modules/user/index.js';
import {
    getPluginPort,
    pluginsRoutes,
    startEnabledPluginServers,
    stopAllPlugins,
} from './modules/plugins/index.js';
import providerRoutes from './modules/providers/provider.routes.js';
import { assetsRoutes } from './modules/assets/index.js';
import { downloadsRoutes } from './modules/downloads/index.js';
import { elevationRoutes } from './modules/elevation/index.js';
import { powerRoutes, startShutdownWhenIdle } from './modules/power/index.js';
import { fileTreeRoutes } from './modules/file-tree/index.js';
import { worktreesRoutes } from './modules/worktrees/index.js';
import { initializeDatabase, sessionsDb } from './modules/database/index.js';
import { configureWebPush, forgetChatViewer, reportChatViewer, startAgentActivityNotifications } from './modules/notifications/index.js';

const __dirname = getModuleDirectory(import.meta.url);
// The server source runs from /server, while the compiled output runs from /dist-server/server.
// Resolving the app root once keeps every repo-level lookup below aligned across both layouts.
const APP_ROOT = findApplicationRoot(__dirname);
// Windows Claude driven from WSL: git in repos on Windows drives goes to git.exe (see scripts/wsl/git),
// both for speed over the 9p mount and so Claude's git and ours do not keep invalidating each other's index.
if (getAgentConfig().windowsClaude) {
    process.env.PATH = `${path.join(APP_ROOT, 'scripts', 'wsl')}${path.delimiter}${process.env.PATH ?? ''}`;
}
const installMode = fs.existsSync(path.join(APP_ROOT, '.git')) ? 'git' : 'npm';
// Version of the code that is actually running, captured once at process
// startup. This intentionally does NOT re-read package.json per request: after
// an update replaces the files on disk, package.json reflects the NEW version
// while this long-lived process still runs the OLD code. The frontend bundle is
// rebuilt on update, so a mismatch between this value and the frontend's
// build-time version means the server was updated but not restarted.
const RUNNING_VERSION = (() => {
    try {
        return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version || null;
    } catch {
        return null;
    }
})();
const systemRoutes = createSystemModule({
    appRoot: APP_ROOT,
    installMode,
});
console.log('SERVER_PORT from env:', process.env.SERVER_PORT);

const app = express();
const server = http.createServer(app);
const gitRoutes = createGitModule();

// Every Claude session is a TUI in a tmux window; the monitor mirrors its
// activity (from whichever terminal it was typed in) into chat runs.
const sessionMonitor = configureSessionMonitor({
    resolveProviderSessionId: (appSessionId) => sessionsDb.getSessionById(appSessionId)?.provider_session_id ?? null,
    resolveTranscriptPath: (appSessionId) => sessionsDb.getSessionById(appSessionId)?.jsonl_path ?? null,
    normalize: (row, providerSessionId) => sessionsService.normalizeMessage('claude', row, providerSessionId),
    runs: {
        isProcessing: (appSessionId) => chatRunRegistry.isProcessing(appSessionId),
        startRun: (appSessionId, providerSessionId) => chatRunRegistry.startRun({
            appSessionId,
            provider: 'claude',
            providerSessionId,
            connection: null,
            userId: null,
        })?.writer ?? null,
        getWriter: (appSessionId) => (chatRunRegistry.isProcessing(appSessionId) ? chatRunRegistry.getRun(appSessionId)?.writer ?? null : null),
        attach: (appSessionId, socket) => void chatRunRegistry.attachConnection(appSessionId, socket),
        complete: (appSessionId, exitCode) => chatRunRegistry.completeRun(appSessionId, { exitCode }),
    },
});
writeHookSettings(getAgentConfig());
sessionMonitor.start();

// Single WebSocket server that handles chat, shell, and plugin proxy paths.
// A completed run stays subscribable while its session's background work
// (agents, workflows, backgrounded commands) is still reporting through it.
chatRunRegistry.setRetentionGuard((sessionId) => providerRuntimeService.hasBackgroundWork(sessionId));

const codexMonitor = createCodexTerminalMonitor((id) => chatRunRegistry.isProcessing(id));
const isOpenCodeSession = (id: string) => sessionsDb.getSessionById(id)?.provider === 'opencode';
const isCodexSession = (id: string) => sessionsDb.getSessionById(id)?.provider === 'codex';
const isAntigravitySession = (id: string) => sessionsDb.getSessionById(id)?.provider === 'antigravity';
const chatGateway: ChatWebSocketDependencies = {
    runtime: providerRuntimeService,
    terminal: {
        attachViewers: (sessionId) => {
            for (const socket of openCodeTerminal.viewers(sessionId)) chatRunRegistry.attachConnection(sessionId, socket);
            for (const socket of codexMonitor.viewers(sessionId)) chatRunRegistry.attachConnection(sessionId, socket);
        },
        watch: (sessionId, socket) => {
            if (isOpenCodeSession(sessionId)) openCodeTerminal.watch(sessionId, socket);
            else if (isCodexSession(sessionId)) codexMonitor.watch(sessionId, socket);
            else if (isAntigravitySession(sessionId)) antigravityMonitor.watch(sessionId, socket);
            else if (sessionsDb.getSessionById(sessionId)?.provider === 'claude') sessionMonitor.watch(sessionId, socket);
        },
        unwatchSocket: (socket) => {
            sessionMonitor.unwatchSocket(socket);
            codexMonitor.unwatchSocket(socket);
            openCodeTerminal.unwatch(socket);
            antigravityMonitor.unwatchSocket(socket);
        },
        focusQuestions: async (sessionId, open) => isCodexSession(sessionId) && codexMonitor.focusQuestions(sessionId, open),
        chooseOption: (sessionId, optionIndex, freeText, codexQuestionId, openCodeDialogId) => openCodeDialogId
          ? isOpenCodeSession(sessionId) ? openCodeTerminal.chooseDialog(sessionId, openCodeDialogId, optionIndex, freeText) : Promise.resolve(false)
          : isCodexSession(sessionId)
          ? codexMonitor.chooseOption(sessionId, optionIndex, codexQuestionId)
          : isAntigravitySession(sessionId)
          ? chooseAntigravityOption(sessionId, optionIndex, freeText)
          : codexQuestionId || isOpenCodeSession(sessionId) ? Promise.resolve(false) : sessionMonitor.chooseOption(sessionId, optionIndex, freeText),
        switchQuestion: async (sessionId, step) => !isOpenCodeSession(sessionId) && !isCodexSession(sessionId) && !isAntigravitySession(sessionId) && sessionMonitor.switchQuestion(sessionId, step),
        sendKeys: (sessionId, keys) => isOpenCodeSession(sessionId)
          ? Promise.resolve(false)
          : isAntigravitySession(sessionId)
          ? sendAntigravityKeys(sessionId, keys)
          : (isCodexSession(sessionId) ? codexMonitor : sessionMonitor).sendKeys(sessionId, keys),
        typeWhileBusy: async (sessionId, text, attachments) => {
            if (isOpenCodeSession(sessionId)) return false;
            if (isCodexSession(sessionId)) {
                return steerCodexTurn(sessionId, text, attachments);
            }
            if (isAntigravitySession(sessionId)) {
                return steerAntigravityTurn(sessionId, text, attachments);
            }
            const pane = await findAgentWindow(sessionId);
            if (!pane) {
                return false;
            }
            await typePromptWithAttachments(pane.pane.paneId, text, attachments);
            return true;
        },
    },
    viewers: {
        report: (connection, viewer) => reportChatViewer(connection, viewer),
        forget: (connection) => forgetChatViewer(connection),
    },
};

createWebSocketServer(server, {
    verifyClient: {
        authenticateWebSocket,
    },
    chat: chatGateway,
    getPluginPort,
});

app.use(cors({ exposedHeaders: ['X-Refreshed-Token', 'X-Auth-Error'] }));

function createBodyParsers(limit: string) {
    return [
        express.json({
            limit,
            type: (req) => {
                // Skip multipart/form-data requests (for file uploads like images)
                const contentType = req.headers['content-type'] || '';
                if (contentType.includes('multipart/form-data')) {
                    return false;
                }
                return contentType.includes('json');
            }
        }),
        express.urlencoded({ limit, extended: true }),
    ];
}

// Large bodies are parsed only after authenticateToken, so a request without a
// token cannot make the server buffer and parse 50 MB of JSON.
const parseAuthenticatedBody = createBodyParsers('50mb');
const parsePublicBody = createBodyParsers('1mb');

// Public health check endpoint (no authentication required)
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        timestamp: new Date().toISOString(),
        installMode,
        version: RUNNING_VERSION
    });
});

// API responses carry per-request headers such as X-Refreshed-Token. With an
// ETag and no Cache-Control the browser cached them and, on every 304, handed
// the page a days-old refreshed token, which signed the user out once it expired.
// The etag setting covers res.send/res.json only; express.static keeps its own.
app.set('etag', false);
app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
});

// Optional API key validation (if configured)
app.use('/api', validateApiKey);

// Authentication routes (public)
app.use('/api/auth', parsePublicBody, authRoutes);

// File Tree API Routes (protected)
app.use('/api/file-tree', authenticateToken, parseAuthenticatedBody, fileTreeRoutes);

// Projects API Routes (protected)
app.use('/api/projects', authenticateToken, parseAuthenticatedBody, projectModuleRoutes);

// Chat attachment upload/serving (global ~/.agentharbor/assets store, protected)
app.use('/api/assets', authenticateToken, parseAuthenticatedBody, assetsRoutes);

// One-time download links (issuing is protected; the ticket itself is the credential for the GET)
app.use('/api/downloads', parsePublicBody, downloadsRoutes);

// Approvals for commands agents asked to run elevated (UAC cannot be clicked remotely).
app.use('/api/elevation', authenticateToken, parseAuthenticatedBody, elevationRoutes);

// Powers the computer off once every agent has finished, when the user armed it.
app.use('/api/power', authenticateToken, parseAuthenticatedBody, powerRoutes);

// Git API Routes (protected)
app.use('/api/git', authenticateToken, parseAuthenticatedBody, gitRoutes);

// Git worktree management (protected)
app.use('/api/worktrees', authenticateToken, parseAuthenticatedBody, worktreesRoutes);

// Commands API Routes (protected)
app.use('/api/commands', authenticateToken, parseAuthenticatedBody, commandsRoutes);

// Settings API Routes (protected)
app.use('/api/settings', authenticateToken, parseAuthenticatedBody, settingsRoutes);

app.use('/api/system', authenticateToken, parseAuthenticatedBody, systemRoutes);

app.use('/api/notifications', authenticateToken, parseAuthenticatedBody, notificationRoutes);

// User API Routes (protected)
app.use('/api/user', authenticateToken, parseAuthenticatedBody, userRoutes);

// Plugins API Routes (protected)
app.use('/api/plugins', authenticateToken, parseAuthenticatedBody, pluginsRoutes);

// Unified provider MCP routes (protected)
app.use('/api/providers', authenticateToken, parseAuthenticatedBody, providerRoutes);

// Sending to a session without a websocket (the `ah` CLI)
app.use('/api/chat', authenticateToken, parseAuthenticatedBody, createChatRouter(chatGateway));

// Serve public files
app.use(express.static(path.join(APP_ROOT, 'public')));

// Static files served after API routes
// Add cache control: HTML files should not be cached, but assets can be cached
app.use(express.static(path.join(APP_ROOT, 'dist'), {
    setHeaders: (res, filePath) => {
        if (filePath.endsWith('.html')) {
            // Prevent HTML caching to avoid service worker issues after builds
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
        } else if (filePath.match(/\.(js|css|woff2?|ttf|eot|svg|png|jpg|jpeg|gif|ico)$/)) {
            // Cache static assets for 1 year (they have hashed names)
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
    }
}));

// API Routes (protected)
// /api/config endpoint removed - no longer needed
// Frontend now uses window.location for WebSocket URLs

// Chat uploads live under /api/assets (server/modules/assets), which stores
// images and general files in the global ~/.agentharbor/assets folder.

// Serve React app for all other routes (excluding static files)
app.get('*', (req, res) => {
    // Skip requests for static assets (files with extensions)
    if (path.extname(req.path)) {
        return res.status(404).send('Not found');
    }

    // Only serve index.html for HTML routes, not for static assets
    // Static assets should already be handled by express.static middleware above
    const indexPath = path.join(APP_ROOT, 'dist', 'index.html');

    // Check if dist/index.html exists (production build available)
    if (fs.existsSync(indexPath)) {
        // Set no-cache headers for HTML to prevent service worker issues
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.sendFile(indexPath);
    } else {
        // In development, redirect to Vite dev server only if dist doesn't exist
        const redirectHost = getConnectableHost(req.hostname);
        res.redirect(`${req.protocol}://${redirectHost}:${VITE_PORT}`);
    }
});

// global error middleware must be last
app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
    });
  }

  console.error(err);

  return res.status(500).json({
    success: false,
    error: {
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    },
  });
});

const SERVER_PORT = Number.parseInt(process.env.SERVER_PORT || '3001', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DISPLAY_HOST = getConnectableHost(HOST);
const VITE_PORT = process.env.VITE_PORT || 5173;
const LOCAL_SERVER_MARKER_PATH = path.join(os.homedir(), '.agentharbor', 'local-server.json');

function getErrorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null || !('code' in error)) {
        return undefined;
    }
    return String(error.code);
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

async function writeLocalServerMarker() {
    const marker = {
        pid: process.pid,
        host: HOST,
        port: Number.parseInt(String(SERVER_PORT), 10),
        url: `http://${DISPLAY_HOST}:${SERVER_PORT}`,
        installMode,
        appRoot: APP_ROOT,
        updatedAt: new Date().toISOString(),
    };

    await fsPromises.mkdir(path.dirname(LOCAL_SERVER_MARKER_PATH), { recursive: true });
    await fsPromises.writeFile(LOCAL_SERVER_MARKER_PATH, JSON.stringify(marker, null, 2), 'utf8');
}

async function removeLocalServerMarker() {
    try {
        const raw = await fsPromises.readFile(LOCAL_SERVER_MARKER_PATH, 'utf8');
        const marker = JSON.parse(raw);
        if (marker.pid && marker.pid !== process.pid) return;
    } catch (error) {
        if (getErrorCode(error) === 'ENOENT') return;
    }

    try {
        await fsPromises.unlink(LOCAL_SERVER_MARKER_PATH);
    } catch (error) {
        if (getErrorCode(error) !== 'ENOENT') {
            console.warn('[WARN] Could not remove local server marker:', getErrorMessage(error));
        }
    }
}

// Initialize database and start server
async function startServer() {
    try {
        // Initialize authentication database
        await initializeDatabase();
        loadStoredAgentSettings();
        const openCodeLifecycle = createOpenCodeLifecycle({
            isAppBusy: id => chatRunRegistry.isProcessing(id) || hasQueuedOpenCodeWork(id),
            listQueuedAppIds: listQueuedOpenCodeAppIds,
            whenUnqueued: runUnqueuedOpenCodeAction,
        });
        startIdleReaper((providerSessionId) => {
            const session = sessionsDb.getSessionByProviderSessionId(providerSessionId);
            return Boolean(session && chatRunRegistry.isProcessing(session.session_id));
        }, openCodeLifecycle.sweepIdle, () => piTerminal.sweepIdle(id => chatRunRegistry.isProcessing(id)));
        startBackgroundCommandReminders(openCodeLifecycle.sweepReminders);
        startApiErrorRetries(openCodeLifecycle.sweepRetries);
        startShutdownWhenIdle(openCodeLifecycle.findUnfinishedAgents);

        // Configure Web Push (VAPID keys)
        configureWebPush();
        startAgentActivityNotifications();

        // Check if running in production mode (dist folder exists)
        const distIndexPath = path.join(APP_ROOT, 'dist', 'index.html');
        const isProduction = fs.existsSync(distIndexPath);

        // Log Claude implementation mode
        console.log(`${terminalTextStyles.info('[INFO]')} Claude sessions run in tmux session "${getAgentConfig().tmuxSession}" (${getAgentConfig().claudeCommand})`);
        console.log('');

        if (isProduction) {
            console.log(`${terminalTextStyles.info('[INFO]')} To run in production mode, go to http://${DISPLAY_HOST}:${SERVER_PORT}`);
        }

        console.log(`${terminalTextStyles.info('[INFO]')} To run in development mode with hot-module replacement, go to http://${DISPLAY_HOST}:${VITE_PORT}`);
   
        server.listen(SERVER_PORT, HOST, async () => {
            const appInstallPath = APP_ROOT;
            await writeLocalServerMarker().catch((error) => {
                console.warn('[WARN] Could not write local server marker:', error.message);
            });

            console.log('');
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log(`  ${terminalTextStyles.bright('AgentHarbor Server - Ready')}`);
            console.log(terminalTextStyles.dim('═'.repeat(63)));
            console.log('');
            console.log(`${terminalTextStyles.info('[INFO]')} Server URL:  ${terminalTextStyles.bright('http://' + DISPLAY_HOST + ':' + SERVER_PORT)}`);
            console.log(`${terminalTextStyles.info('[INFO]')} Installed at: ${terminalTextStyles.dim(appInstallPath)}`);
            console.log(`${terminalTextStyles.tip('[TIP]')}  Run "agentharbor status" for full configuration details`);
            console.log('');

            // Start watching the projects folder for changes
            await initializeSessionsWatcher();

            // Start server-side plugin processes for enabled plugins
            startEnabledPluginServers().catch(err => {
                console.error('[Plugins] Error during startup:', err.message);
            });
        });

        await closeSessionsWatcher();
        // Clean up plugin processes on shutdown
        const shutdownRuntimeServices = async () => {
            try {
                await stopAllPlugins();
            } catch (err) {
                console.error('[Plugins] Error stopping plugins during shutdown:', getErrorMessage(err));
            }
            try {
                await removeLocalServerMarker();
            } catch (err) {
                console.error('[Local Server] Error removing server marker during shutdown:', getErrorMessage(err));
            }
            process.exit(0);
        };
        process.on('SIGTERM', () => void shutdownRuntimeServices());
        process.on('SIGINT', () => void shutdownRuntimeServices());
    } catch (error) {
        console.error('[ERROR] Failed to start server:', error);
        process.exit(1);
    }
}

startServer();
