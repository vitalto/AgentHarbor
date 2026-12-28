import { randomUUID } from 'node:crypto';
import path from 'node:path';

import type { WebSocket } from 'ws';

import { openCodeDb, sessionsDb } from '@/modules/database/index.js';
import { openCodeInputDigest, openCodeTerminal, piTerminal, providerModelsService, sessionsService } from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import {
  getGlobalImageAssetsDir,
  isImageAttachmentDescriptor,
  normalizeAttachmentDescriptors,
  type ChatAttachmentDescriptor,
} from '@/shared/image-attachments.js';
import type {
  AnyRecord,
  AuthenticatedWebSocketRequest,
  LLMProvider,
  ProviderPermissionDecision,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import { AppError, createNormalizedMessage, parseIncomingJsonObject } from '@/shared/utils.js';

/**
 * Trust boundary for client-supplied image attachments: chat.send options come
 * straight from the browser, and the provider runtimes read the referenced
 * files off disk (Claude base64-encodes them into the prompt). Only images
 * that live directly inside the global upload store (`~/.agentharbor/assets`,
 * where POST /api/assets/images puts them) are allowed through — anything
 * else (absolute paths elsewhere, traversal, subdirectories) is dropped.
 *
 * Exported for tests; `assetsRootOverride` exists only for them.
 */
export function filterAttachmentsToUploadStore(
  attachments: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  const assetsRoot = path.resolve(assetsRootOverride ?? getGlobalImageAssetsDir());

  return normalizeAttachmentDescriptors(attachments).filter((descriptor) => {
    // Relative paths are anchored in the store; absolute ones must already be in it.
    const resolved = path.resolve(assetsRoot, descriptor.path);
    const relative = path.relative(assetsRoot, resolved);
    const isDirectChild =
      relative.length > 0 &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative) &&
      !relative.includes(path.sep) &&
      !relative.includes('/');

    if (!isDirectChild) {
      console.warn(`[Chat] Dropping attachment outside the upload store: ${descriptor.path}`);
    }
    return isDirectChild;
  });
}

/** Backward-compatible image filter consumed by existing websocket tests. */
export function filterImagesToUploadStore(
  images: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  return filterAttachmentsToUploadStore(images, assetsRootOverride);
}

export type BusySendAttachments = {
  images: ChatAttachmentDescriptor[];
  files: ChatAttachmentDescriptor[];
};

/** A send's attachments from every field the client may use, deduplicated and limited to the upload store. */
function readVerifiedAttachments(clientOptions: AnyRecord): BusySendAttachments & { all: ChatAttachmentDescriptor[] } {
  const candidates = [
    ...normalizeAttachmentDescriptors(clientOptions.images),
    ...normalizeAttachmentDescriptors(clientOptions.files),
    ...normalizeAttachmentDescriptors(clientOptions.attachments),
  ];
  const unique = filterAttachmentsToUploadStore(candidates).filter(
    (descriptor, index, all) => all.findIndex((candidate) => candidate.path === descriptor.path) === index,
  );
  return {
    all: unique,
    images: unique.filter(isImageAttachmentDescriptor),
    files: unique.filter((descriptor) => !isImageAttachmentDescriptor(descriptor)),
  };
}

/** Application boundary for dispatching provider runs and approvals. */
export type ProviderRuntimeGateway = {
  hasRuntime(provider: string): boolean;
  run(
    provider: LLMProvider,
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
  ): Promise<unknown>;
  abort(provider: LLMProvider, sessionId: string): Promise<boolean>;
  stopBackgroundTask(provider: LLMProvider, sessionId: string, taskId: string): Promise<boolean>;
  /** Whether a provider runtime still holds background work for the session after its turn ended. */
  hasBackgroundWork(sessionId: string): boolean;
  resolveToolApproval(requestId: string, payload: ProviderPermissionDecision): void;
  getPendingApprovalsForSession(sessionId: string): unknown[];
};

/** The live terminal windows behind sessions, as the chat gateway needs them. */
export type TerminalGateway = {
  watch(sessionId: string, socket: WebSocket): void;
  unwatchSocket(socket: WebSocket): void;
  /** Attach viewers already subscribed before a different browser or the CLI started this run. */
  attachViewers?(sessionId: string): void;
  /** `freeText` answers a free-text option (AskUserQuestion's "Type something."). */
  chooseOption(sessionId: string, optionIndex: number, freeText?: string, codexQuestionId?: string, openCodeDialogId?: string): Promise<boolean>;
  /** Opens the native Codex question queue or returns to the composer without answering. */
  focusQuestions?(sessionId: string, open: boolean): Promise<boolean>;
  /** Moves an AskUserQuestion set to its previous or next question (or the review step). */
  switchQuestion(sessionId: string, step: 'previous' | 'next'): Promise<boolean>;
  sendKeys(sessionId: string, keys: string[]): Promise<boolean>;
  /** Types into the session's window while Claude is busy (the TUI queues it); false when there is no window. */
  typeWhileBusy(sessionId: string, text: string, attachments: BusySendAttachments): Promise<boolean>;
};

export type ChatWebSocketDependencies = {
  /** Central dispatcher for every provider SDK/CLI runtime. */
  runtime: ProviderRuntimeGateway;
  terminal?: TerminalGateway;
  /** Which chat each page has on screen, so pushes about it are held back (see `chat.viewing`). */
  viewers?: {
    report(connection: object, viewer: { userId: number | null; sessionId: string | null }): void;
    forget(connection: object): void;
  };
};

/**
 * Extracts the authenticated request user id in the formats currently produced
 * by platform and OSS auth code paths.
 */
function readRequestUserId(
  request: AuthenticatedWebSocketRequest | undefined
): string | number | null {
  const user = request?.user;
  if (!user) {
    return null;
  }

  if (typeof user.id === 'string' || typeof user.id === 'number') {
    return user.id;
  }

  if (typeof user.userId === 'string' || typeof user.userId === 'number') {
    return user.userId;
  }

  return null;
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WS_OPEN_STATE) {
    ws.send(JSON.stringify(payload));
  }
}

/**
 * Reports a protocol-level failure to the requesting client.
 *
 * Protocol errors deliberately use their own `kind` (instead of the provider
 * `error` message kind) so the frontend can distinguish "your request was
 * invalid" from "the model run produced an error" without inspecting text.
 */
function sendProtocolError(
  ws: WebSocket,
  code: string,
  error: string,
  sessionId?: string,
  clientMessageId?: string | null,
  receiptUncertain = false,
): void {
  sendJson(ws, {
    kind: 'protocol_error',
    ...(receiptUncertain && { receiptUncertain }),
    ...(clientMessageId && { clientMessageId }),
    code,
    error,
    sessionId: sessionId ?? null,
    timestamp: new Date().toISOString(),
  });
}

function readRequiredSessionId(data: AnyRecord): string | null {
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  return sessionId.length > 0 ? sessionId : null;
}

/**
 * Handles `chat.send`: resolves the session row (provider, project path, and
 * provider-native id all come from the database — never from the client),
 * registers the run, and dispatches to the provider runtime.
 */
async function handleChatSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.send');
  if (!resolved) {
    return;
  }

  if (resolved.provider === 'opencode') {
    await queueOpenCodeSend(ws, userId, resolved, data, dependencies);
    return;
  }
  const activeRun = chatRunRegistry.getRun(resolved.sessionId);
  if (activeRun?.status === 'running') {
    // Claude's TUI queues input typed while it works, so a busy session takes the message too.
    const content = typeof data.content === 'string' ? data.content : '';
    const { images, files } = readVerifiedAttachments((data.options ?? {}) as AnyRecord);
    try {
      if (await dependencies.terminal?.typeWhileBusy(resolved.sessionId, content, { images, files })) {
        activeRun.writer.updateWebSocket(ws);
        acknowledgeSubmittedInput(activeRun, data.clientMessageId);
        return;
      }
    } catch (error) {
      sendProtocolError(ws, 'INPUT_NOT_SUBMITTED', error instanceof Error ? error.message : String(error), resolved.sessionId);
      return;
    }
  }

  await dispatchRun(ws, userId, resolved.sessionId, resolved.session, data, dependencies);
}

type ResolvedSendTarget = {
  sessionId: string;
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;
  provider: LLMProvider;
};

type SendTargetError = { code: string; error: string };

function acknowledgeSubmittedInput(run: NonNullable<ReturnType<typeof chatRunRegistry.getRun>>, clientMessageId: unknown) {
  if (typeof clientMessageId !== 'string' || (run.provider === 'opencode' ? clientMessageId.length > 128 : !/^[0-9a-f]{32}$/.test(clientMessageId))) return;
  run.writer.send(createNormalizedMessage({
    kind: 'input_submitted', provider: run.provider, sessionId: run.appSessionId, clientMessageId,
  }));
}

/** The session row and provider come from the database, never from the client. */
function findSendTarget(
  sessionId: string,
  dependencies: ChatWebSocketDependencies,
): ResolvedSendTarget | SendTargetError {
  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    return {
      code: 'SESSION_NOT_FOUND',
      error: `Session "${sessionId}" was not found. Create it via POST /api/providers/sessions first.`,
    };
  }

  const provider = session.provider as LLMProvider;
  if (!dependencies.runtime.hasRuntime(provider)) {
    return { code: 'UNSUPPORTED_PROVIDER', error: `Provider "${provider}" is not available.` };
  }

  return { sessionId, session, provider };
}

/** Shared front half of `chat.send` and `chat.edit-send`. */
function resolveSendTarget(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  frameName: string,
): ResolvedSendTarget | null {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', `${frameName} requires a sessionId.`);
    return null;
  }

  const target = findSendTarget(sessionId, dependencies);
  if ('code' in target) {
    sendProtocolError(ws, target.code, target.error, sessionId);
    return null;
  }
  return target;
}

export type SocketlessSendResult =
  | { delivery: 'started' | 'queued' }
  | SendTargetError;

/**
 * `chat.send` for callers without a socket (the `ah` CLI over REST). Returns
 * once the message is handed over: a busy session queues it in the TUI (with
 * the model it already runs), an idle one starts the turn in the background.
 */
export async function sendWithoutSocket(
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  signal?: AbortSignal,
): Promise<SocketlessSendResult> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    return { code: 'SESSION_ID_REQUIRED', error: 'A sessionId is required.' };
  }
  const target = findSendTarget(sessionId, dependencies);
  if ('code' in target) {
    return target;
  }

  if (target.provider === 'opencode') return queueOpenCodeSend(null, userId, target, data, dependencies, signal);
  if (data.options?.permissionMode !== undefined) return { code: 'INVALID_AGENT', error: 'The agent option requires an OpenCode session.' };

  if (chatRunRegistry.isProcessing(sessionId)) {
    const content = typeof data.content === 'string' ? data.content : '';
    if (await dependencies.terminal?.typeWhileBusy(sessionId, content, { images: [], files: [] })) {
      return { delivery: 'queued' };
    }
    return { code: 'RUN_IN_PROGRESS', error: `Session "${sessionId}" is busy and has no window to queue into.` };
  }

  void dispatchRun(null, userId, sessionId, target.session, data, dependencies);
  return { delivery: 'started' };
}

// WebSocket and HTTP share one FIFO. Keep the reservation through native completion,
// but resolve each caller as soon as the TUI acknowledges its exact user row.
const openCodeQueues = new Map<string, Array<() => Promise<void>>>();
const openCodeRuntimeInputs = new Map<string, Promise<void>>();
const openCodePendingIds = new Map<string, { viewers: Set<WebSocket>; result: Promise<SocketlessSendResult>; track(signal?: AbortSignal): void }>();
const OPEN_CODE_QUEUE_WAIT_MS = 120_000;

/** Server Runtime treats an admitted Chat or CLI follow-up as live work even before the TUI receives it. */
export function hasQueuedOpenCodeWork(sessionId: string): boolean {
  return openCodeQueues.has(sessionId);
}

/** Server Runtime lists admitted OpenCode input, including a FIFO waiting to open its first pane. */
export function listQueuedOpenCodeAppIds(): string[] {
  return [...openCodeQueues.keys()];
}

/** Server Runtime shares terminal input priority with the user FIFO. A follow-up already admitted wins. */
export async function runUnqueuedOpenCodeAction(sessionId: string, action: () => Promise<boolean>): Promise<boolean> {
  if (hasQueuedOpenCodeWork(sessionId) || openCodeRuntimeInputs.has(sessionId)) return false;
  let release!: () => void;
  openCodeRuntimeInputs.set(sessionId, new Promise<void>(resolve => { release = resolve; }));
  try { return await action(); } finally {
    openCodeRuntimeInputs.delete(sessionId);
    release();
  }
}

async function drainOpenCodeQueue(sessionId: string, queue: Array<() => Promise<void>>) {
  while (queue.length) await queue.shift()!();
  openCodeQueues.delete(sessionId);
}

async function queueOpenCodeSend(ws: WebSocket | null, userId: string | number | null,
  target: ResolvedSendTarget, data: AnyRecord, dependencies: ChatWebSocketDependencies, signal?: AbortSignal): Promise<SocketlessSendResult> {
  const { sessionId } = target;
  const clientId = typeof data.clientMessageId === 'string' ? data.clientMessageId : null;
  const content = typeof data.content === 'string' ? data.content : '';
  const options = data.options ?? {};
  const attachments = readVerifiedAttachments(options).all;
  const id = clientId ?? (attachments.length ? randomUUID() : null);
  const key = JSON.stringify([sessionId, id]);
  const selection = [options.model, options.effort, options.permissionMode].map(value =>
    typeof value === 'string' && value.trim() && value !== 'default' ? value : null);
  // Preserve the digest of legacy text-only receipts. A NUL cannot occur in a valid composer prompt.
  const digest = openCodeInputDigest(attachments.length || selection.some(Boolean)
    ? '\0' + JSON.stringify([content.replace(/\r\n?/g, '\n'), attachments, selection]) : content);
  const reject = (error: string, receiptUncertain = false) => {
    if (ws) sendProtocolError(ws, 'INPUT_NOT_SUBMITTED', error, sessionId, clientId, receiptUncertain);
    return { code: 'INPUT_NOT_SUBMITTED', error };
  };
  if (data.clientMessageId !== undefined && (!clientId || clientId.length > 128)) return reject('Invalid client message ID.');
  for (const field of ['attachments', 'images', 'files']) {
    const submitted = options[field];
    if (submitted === undefined) continue;
    if (!Array.isArray(submitted)) return reject('Invalid OpenCode attachments.');
    for (const item of submitted) {
      const [descriptor] = normalizeAttachmentDescriptors([item]);
      if (!descriptor || !attachments.some(file => file.path === descriptor.path)) {
        return reject('Unavailable OpenCode attachment: ' + (descriptor?.name || descriptor?.path || field));
      }
    }
  }
  if (id) {
    const prior = openCodeDb.input(sessionId, id);
    if (prior) {
      if (prior.digest !== digest) return reject('This input ID already belongs to a different prompt.');
      if (prior.native_message_id || prior.generation && !openCodePendingIds.has(key) && await openCodeTerminal.reconcileInput(sessionId, id)) {
        if (ws) sendJson(ws, createNormalizedMessage({ kind: 'input_submitted', provider: 'opencode', sessionId, clientMessageId: id }));
        return { delivery: 'started' };
      }
      const pending = openCodePendingIds.get(key);
      if (pending) {
        if (ws) pending.viewers.add(ws);
        pending.track(signal);
        return pending.result;
      }
      if (prior.generation) return reject('OpenCode has not confirmed the earlier submission.', true);
      openCodeDb.forgetUnsent(sessionId, id);
    }
    if (!openCodeDb.admit(sessionId, id, digest)) return reject('This input ID is already reserved.');
  }

  let finish!: (result: SocketlessSendResult) => void;
  const result = new Promise<SocketlessSendResult>(resolve => { finish = resolve; });
  const viewers = new Set<WebSocket>();
  const existing = openCodeQueues.get(sessionId);
  const queue = existing ?? [];
  const controller = new AbortController();
  const interests = new Set<AbortSignal>();
  let persistentClient = false;
  let dispatching = false;
  const onDisconnect = () => {
    if (!dispatching && !persistentClient && [...interests].every(interest => interest.aborted)) {
      cancel('OpenCode input cancelled before submission because the HTTP caller disconnected.');
    }
  };
  const track = (interest?: AbortSignal) => {
    if (dispatching) return;
    if (!interest) { persistentClient = true; return; }
    interests.add(interest);
    interest.addEventListener('abort', onDisconnect, { once: true });
    if (interest.aborted) onDisconnect();
  };
  const stopTracking = () => {
    for (const interest of interests) interest.removeEventListener('abort', onDisconnect);
    interests.clear();
  };
  const cleanup = () => {
    if (!id) return;
    if (!openCodeDb.input(sessionId, id)?.generation) openCodeDb.forgetUnsent(sessionId, id);
    openCodePendingIds.delete(key);
  };
  const failed = (message: string) => {
    const receipt = id && openCodeDb.input(sessionId, id);
    const receiptUncertain = Boolean(receipt && receipt.generation && !receipt.native_message_id);
    for (const viewer of viewers) if (viewer !== ws) sendProtocolError(viewer, 'INPUT_NOT_SUBMITTED', message, sessionId, clientId, receiptUncertain);
    finish(reject(message, receiptUncertain));
  };
  const work = async () => {
    try {
      const automation = openCodeRuntimeInputs.get(sessionId);
      if (automation) await automation;
      const prepared = await openCodeTerminal.waitForInput(sessionId, controller.signal);
      clearTimeout(timer);
      dispatching = true;
      stopTracking();
      const current = sessionsDb.getSessionById(sessionId);
      if (!current) throw Error('OpenCode conversation was removed.');
      let accepted = false;
      const run = await dispatchRun(ws, userId, sessionId, current, data, dependencies, {
        openCodeReservationId: id,
        preparedOpenCodeWindow: () => prepared.holder,
        notifyOpenCodeReceipt: () => {
          accepted = true;
          finish({ delivery: prepared.waited || existing ? 'queued' : 'started' });
        },
      });
      if (!accepted) failed(run.error ?? 'OpenCode did not confirm the submission.');
    } catch (error) {
      failed(controller.signal.aborted ? String(controller.signal.reason) : error instanceof Error ? error.message : 'OpenCode input failed.');
    } finally {
      clearTimeout(timer);
      stopTracking();
      cleanup();
    }
  };
  const cancel = (reason: string) => {
    if (dispatching || controller.signal.aborted) return;
    controller.abort(reason);
    const index = queue.indexOf(work);
    if (index >= 0) {
      clearTimeout(timer);
      queue.splice(index, 1);
      failed(reason);
      stopTracking();
      cleanup();
    }
  };
  const timer = setTimeout(() => cancel('Timed out waiting for the OpenCode composer before submission.'), OPEN_CODE_QUEUE_WAIT_MS);
  if (id) openCodePendingIds.set(key, { viewers, result, track });
  queue.push(work);
  track(signal);
  if (!existing) {
    openCodeQueues.set(sessionId, queue);
    void drainOpenCodeQueue(sessionId, queue);
  }
  return result;
}

/**
 * Registers the run and hands the turn to the provider runtime.
 *
 * `extraRuntimeOptions` is how an edited message asks the provider to resume
 * partway instead of continuing from the tip; a normal send passes nothing.
 */
async function dispatchRun(
  ws: WebSocket | null,
  userId: string | number | null,
  sessionId: string,
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  extraRuntimeOptions: AnyRecord = {},
  beforeRun?: (run: NonNullable<ReturnType<typeof chatRunRegistry.startRun>>) => void | Promise<void>,
): Promise<{ started: boolean; error: string | null }> {
  const provider = session.provider as LLMProvider;

  const run = chatRunRegistry.startRun({
    appSessionId: sessionId,
    provider,
    providerSessionId: session.provider_session_id,
    connection: ws,
    userId,
  });

  if (!run) {
    if (ws) {
      sendProtocolError(
        ws,
        'RUN_IN_PROGRESS',
        `Session "${sessionId}" already has a run in progress.`,
        sessionId
      );
    }
    return { started: false, error: 'A run is already in progress for this session.' };
  }

  const clientOptions = (data.options ?? {}) as AnyRecord;
  const command = typeof data.content === 'string' ? data.content : '';

  let failure: string | null = null;
  try {
    // Record what this turn runs with so reopening the session later restores the
    // same model and reasoning effort, and so the resume path has a
    // session-scoped model answer to use.
    if (provider !== 'opencode' && provider !== 'pi' && typeof clientOptions.model === 'string' && clientOptions.model.trim()) {
      providerModelsService.setSessionModel(provider, sessionId, clientOptions.model);
    }
    if (provider !== 'opencode' && provider !== 'pi' && typeof clientOptions.effort === 'string' && clientOptions.effort.trim()) {
      providerModelsService.setSessionEffort(provider, sessionId, clientOptions.effort);
    }

    const verifiedAttachments = readVerifiedAttachments(clientOptions);

    // The provider runtimes receive the stable app session id. When their
    // CLI/SDK needs the provider-native id for resume, they resolve it from the
    // session row themselves (sessionsService.resolveProviderSessionId).
    // Brand-new sessions have no provider id yet, so the runtime starts fresh
    // and announces one, which the gateway writer captures and maps back to the
    // app session id.
    const runtimeOptions: AnyRecord = {
      ...clientOptions,
      ...extraRuntimeOptions,
      clientMessageId: data.clientMessageId,
      onInputSubmitted: () => {
        if (provider === 'opencode' && typeof data.clientMessageId === 'string') {
          for (const waiting of openCodePendingIds.get(JSON.stringify([sessionId, data.clientMessageId]))?.viewers ?? []) {
            if (waiting.readyState === WS_OPEN_STATE) run.writer.updateWebSocket(waiting);
          }
        }
        acknowledgeSubmittedInput(run, data.clientMessageId);
        extraRuntimeOptions.notifyOpenCodeReceipt?.();
      },
      // Attachments are re-validated server-side: only direct children of the
      // global upload store may reach provider runtimes or their file tools.
      attachments: verifiedAttachments.all,
      images: verifiedAttachments.images,
      files: verifiedAttachments.files,
      sessionId,
      cwd: clientOptions.cwd ?? session.project_path ?? undefined,
      projectPath: session.project_path ?? clientOptions.projectPath,
    };

    // Runs only now that the session is reserved, because an edit rewinds the
    // conversation here and a rewind for a run that was never admitted cannot
    // be taken back. Inside the try so a rewind that throws still releases the
    // run instead of leaving the session processing forever.
    dependencies.terminal?.attachViewers?.(sessionId);
    await beforeRun?.(run);
    await dependencies.runtime.run(provider, command, runtimeOptions, run.writer);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    if (error instanceof AppError && error.code === 'CLAUDE_PROFILE_LOCKED') {
      run.writer.send(createNormalizedMessage({ kind: 'error', content: failure, sessionId, provider }));
    }
    console.error(`[Chat] Provider runtime "${provider}" failed`, { sessionId, error: failure });
  } finally {
    // Safety net: a runtime that crashed (or resolved) without emitting its
    // terminal `complete` would otherwise leave the session stuck in
    // "processing" forever on every connected client. Scoped to THIS run —
    // a queued message can start the session's next run before this promise
    // settles, and the session-keyed completeRun would kill that new run.
    chatRunRegistry.completeRunIfCurrent(run, { exitCode: 1 });
  }

  return { started: true, error: failure };
}

const TUI_KEYS = new Set(['Escape', 'Enter', 'Up', 'Down', 'Left', 'Right', 'BTab', 'C-c', 'Tab']);

/**
 * Handles `chat.tui-keys`: answers a menu the Claude TUI shows (`optionIndex`),
 * switches an AskUserQuestion set's question (`questionStep`), or presses raw
 * keys in the session's window (`keys`, whitelisted).
 */
async function handleTuiKeys(ws: WebSocket, data: AnyRecord, dependencies: ChatWebSocketDependencies): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.tui-keys requires a sessionId.');
    return;
  }

  const terminal = dependencies.terminal;
  if (!terminal) {
    sendProtocolError(ws, 'TUI_NOT_AVAILABLE', 'No terminal backend is configured.', sessionId);
    return;
  }
  const delivered = data.questionView === 'open' || data.questionView === 'back'
    ? await terminal.focusQuestions?.(sessionId, data.questionView === 'open')
    : typeof data.optionIndex === 'number'
    ? await terminal.chooseOption(sessionId, data.optionIndex, typeof data.freeText === 'string' ? data.freeText : undefined,
      typeof data.codexQuestionId === 'string' ? data.codexQuestionId : undefined,
      typeof data.openCodeDialogId === 'string' ? data.openCodeDialogId : undefined)
    : data.questionStep === 'previous' || data.questionStep === 'next'
    ? await terminal.switchQuestion(sessionId, data.questionStep)
    : await terminal.sendKeys(
      sessionId,
      (Array.isArray(data.keys) ? data.keys : []).filter((key: unknown): key is string => typeof key === 'string' && TUI_KEYS.has(key)),
    );
  if (!delivered) {
    sendProtocolError(ws, 'TUI_NOT_AVAILABLE', 'The terminal or question changed. Open the current prompt and try again.', sessionId);
  }
}

/**
 * Handles `chat.abort`: cancels the run for one app session and emits the
 * terminal `complete` on its behalf (runtimes skip their own complete for
 * aborted runs, and the registry drops any duplicate).
 */
async function handleChatAbort(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.abort requires a sessionId.');
    return;
  }

  const run = chatRunRegistry.getRun(sessionId);
  const provider = sessionsDb.getSessionById(sessionId)?.provider;
  if (provider === 'opencode' || provider === 'pi') {
    try {
      if (!await dependencies.runtime.abort(provider, sessionId)) {
        throw Error(provider === 'pi' ? 'Pi has no verified active turn to stop.' : 'OpenCode has no verified active turn.');
      }
      if (run?.status === 'running') chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0, aborted: true });
    } catch (error) {
      sendProtocolError(ws, 'TUI_NOT_AVAILABLE', error instanceof Error ? error.message : 'Terminal interrupt unavailable.', sessionId);
    }
    return;
  }
  if (!run || run.status !== 'running') {
    if (provider === 'codex') {
      try {
        if (await dependencies.runtime.abort(provider, sessionId)) return;
      } catch (error) {
        sendProtocolError(ws, 'TUI_NOT_AVAILABLE', error instanceof Error ? error.message : 'Codex interrupt unavailable.', sessionId);
        return;
      }
    }
    sendProtocolError(ws, 'NO_ACTIVE_RUN', `Session "${sessionId}" has no active run.`, sessionId);
    return;
  }

  const success = await dependencies.runtime.abort(run.provider, sessionId);

  chatRunRegistry.completeRunIfCurrent(run, {
    exitCode: success ? 0 : 1,
    aborted: true,
  });
}

/**
 * Handles `chat.stop-task`: stops one background task of a session — an
 * agent, a workflow or a backgrounded command that is still going after its
 * turn ended. Unlike `chat.abort` there is no run to consult: the task lives
 * in the provider's held process, which is the only thing that can stop it.
 * The provider then reports the task as stopped on the session's stream, so
 * nothing is echoed back here on success.
 */
async function handleChatStopTask(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.stop-task requires a sessionId.');
    return;
  }

  const taskId = typeof data.taskId === 'string' ? data.taskId.trim() : '';
  if (!taskId) {
    sendProtocolError(ws, 'TASK_ID_REQUIRED', 'chat.stop-task requires a taskId.', sessionId);
    return;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(ws, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`, sessionId);
    return;
  }

  const stopped = await dependencies.runtime.stopBackgroundTask(
    session.provider as LLMProvider,
    sessionId,
    taskId,
  );
  if (!stopped) {
    sendProtocolError(
      ws,
      'NO_SUCH_TASK',
      `Session "${sessionId}" has no running background task "${taskId}".`,
      sessionId,
    );
  }
}

async function reconnectOpenCodeInputs(ws: WebSocket, sessionId: string, ids: unknown) {
  const refused: string[] = [];
  if (!Array.isArray(ids)) return refused;
  const requested = new Set(ids.slice(0, 64).filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128));
  for (const id of requested) {
    const pending = openCodePendingIds.get(JSON.stringify([sessionId, id]));
    if (pending) {
      pending.viewers.add(ws);
      continue;
    }
    const input = openCodeDb.input(sessionId, id);
    if (!input?.native_message_id) {
      if (!input?.generation) refused.push(id);
      // A native Enter with no durable acknowledgement must never be treated as a safe new send.
      else await openCodeTerminal.reconcileInput(sessionId, id).catch(() => null);
    }
  }
  return refused;
}

/**
 * Handles `chat.subscribe`: for each requested session, reports whether a run
 * is processing, re-attaches the live stream to this socket, replays missed
 * events (seq > lastSeq), and includes pending permission requests.
 *
 * This single message replaces the old `check-session-status`,
 * `get-pending-permissions`, and Claude-only writer reconnect flows.
 */
async function handleChatSubscribe(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const targets = Array.isArray(data.sessions) ? data.sessions : [];

  for (const target of targets) {
    if (!target || typeof target !== 'object') {
      continue;
    }

    const sessionId = typeof (target as AnyRecord).sessionId === 'string'
      ? ((target as AnyRecord).sessionId as string).trim()
      : '';
    if (!sessionId) {
      continue;
    }

    const lastSeqRaw = (target as AnyRecord).lastSeq;
    const lastSeq = typeof lastSeqRaw === 'number' && Number.isFinite(lastSeqRaw)
      ? Math.max(0, Math.floor(lastSeqRaw))
      : 0;

    // Live tmux session: stream what Claude does there (even when typed elsewhere) to this socket.
    dependencies.terminal?.watch(sessionId, ws);

    const provider = sessionsDb.getSessionById(sessionId)?.provider;
    const native = provider === 'opencode';
    const run = chatRunRegistry.getRun(sessionId);
    const appRunActive = run?.status === 'running';
    const activity = native ? await openCodeTerminal.activity(sessionId)
      : provider === 'pi' && !appRunActive ? await piTerminal.activity(sessionId) : undefined;
    const isProcessing = appRunActive || activity === 'active' || activity === 'waiting';

    // Future live events for this run should land on the socket that asked —
    // this is what makes mid-stream page refreshes work for all providers.
    // A session whose turn ended but whose background work is still going
    // keeps producing events through the same writer (task progress, the
    // turn the CLI pushes when a task reports), so a tab opened during that
    // work attaches too; the registry keeps the run while the work lasts.
    if (appRunActive || dependencies.runtime.hasBackgroundWork(sessionId)) {
      chatRunRegistry.attachConnection(sessionId, ws);
    }

    // Pending approvals are tracked under the app session id inside the
    // Claude runtime, so they can be looked up directly.
    const pendingPermissions = dependencies.runtime.getPendingApprovalsForSession(sessionId);
    const refusedInputIds = native ? await reconnectOpenCodeInputs(ws, sessionId, target.pendingInputIds) : [];

    sendJson(ws, {
      kind: 'chat_subscribed',
      sessionId,
      isProcessing,
      lastSeq: native && !appRunActive ? 0 : run?.lastSeq ?? 0,
      pendingPermissions,
      ...(refusedInputIds.length && { refusedInputIds }),
      ...(activity && { activity, canInterrupt: activity === 'active' }),
      submittedInputIds: native ? openCodeDb.accepted(sessionId) : run?.events.filter(event => event.kind === 'input_submitted').map(event => event.clientMessageId) ?? [],
      timestamp: new Date().toISOString(),
    });

    // Replay only for RUNNING runs, strictly after the ack. Completed runs
    // are fully persisted to the provider transcript and served over REST —
    // replaying them (e.g. after a page reload where the client's lastSeq is
    // 0) would duplicate messages the history fetch already returned.
    if (appRunActive) {
      for (const event of chatRunRegistry.replayEvents(sessionId, lastSeq)) {
        sendJson(ws, event);
      }
    }
  }
}

/**
 * Handles `chat.permission-response`: forwards a tool-approval decision to the
 * pending approval resolver (Claude is the only provider with interactive
 * approvals today, but the message is intentionally provider-neutral).
 */
function handlePermissionResponse(data: AnyRecord, dependencies: ChatWebSocketDependencies): void {
  if (typeof data.requestId !== 'string' || data.requestId.length === 0) {
    return;
  }

  dependencies.runtime.resolveToolApproval(data.requestId, {
    allow: Boolean(data.allow),
    updatedInput: data.updatedInput,
    message: typeof data.message === 'string' ? data.message : undefined,
    rememberEntry: data.rememberEntry,
  });
}

/**
 * Handles authenticated chat websocket messages used by the main chat panel.
 *
 * Inbound protocol (client to server):
 * - `chat.send`                { sessionId, content, options? }
 * - `chat.tui-keys`            { sessionId, optionIndex } | { sessionId, keys: string[] }
 * - `chat.abort`               { sessionId }
 * - `chat.stop-task`           { sessionId, taskId }
 * - `chat.subscribe`           { sessions: [{ sessionId, lastSeq? }] }
 * - `chat.permission-response` { requestId, allow, updatedInput?, message?, rememberEntry? }
 * - `chat.viewing`             { sessionId, visible } (repeated while visible; no reply)
 *
 * Outbound protocol (server to client): every frame is `kind`-based — either
 * a provider `NormalizedMessage` (with `seq`) or a gateway event
 * (`chat_subscribed`, `session_upserted`, `loading_progress`,
 * `protocol_error`).
 */
export function handleChatConnection(
  ws: WebSocket,
  request: AuthenticatedWebSocketRequest,
  dependencies: ChatWebSocketDependencies
): void {
  console.log('[INFO] Chat WebSocket connected');
  connectedClients.add(ws);

  const userId = readRequestUserId(request);

  ws.on('message', async (rawMessage) => {
    try {
      const parsed = parseIncomingJsonObject(rawMessage);
      if (!parsed) {
        throw new Error('Invalid websocket payload');
      }

      const data = parsed as AnyRecord;
      const messageType = typeof data.type === 'string' ? data.type : '';

      switch (messageType) {
        case 'chat.tui-keys':
          await handleTuiKeys(ws, data, dependencies);
          return;
        case 'chat.send':
          await handleChatSend(ws, userId, data, dependencies);
          return;
        case 'chat.abort':
          await handleChatAbort(ws, data, dependencies);
          return;
        case 'chat.stop-task':
          await handleChatStopTask(ws, data, dependencies);
          return;
        case 'chat.subscribe':
          await handleChatSubscribe(ws, data, dependencies);
          return;
        case 'chat.permission-response':
          handlePermissionResponse(data, dependencies);
          return;
        case 'chat.viewing':
          dependencies.viewers?.report(ws, {
            userId: userId === null ? null : Number(userId),
            sessionId: data.visible === true && typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : null,
          });
          return;
        default:
          sendProtocolError(ws, 'UNKNOWN_MESSAGE_TYPE', `Unknown message type "${messageType}".`);
          return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ERROR] Chat WebSocket error:', message);
      sendProtocolError(ws, 'INTERNAL_ERROR', message);
    }
  });

  ws.on('close', () => {
    console.log('[INFO] Chat client disconnected');
    connectedClients.delete(ws);
    for (const pending of openCodePendingIds.values()) pending.viewers.delete(ws);
    dependencies.terminal?.unwatchSocket(ws);
    dependencies.viewers?.forget(ws);
  });
}
