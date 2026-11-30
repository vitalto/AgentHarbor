import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { openCodeDb, sessionsDb } from '@/modules/database/index.js';
import { openCodeWindows } from '@/modules/tmux/index.js';
import { openCodeProfileFor, openCodeSessions } from '@/modules/providers/list/opencode/opencode-sessions.provider.js';
import { normalizeAttachmentDescriptors } from '@/shared/image-attachments.js';
import type { IProviderRuntime } from '@/shared/interfaces.js';
import type { NormalizedMessage, OpenCodeSelection } from '@/shared/types.js';
import { AppError, readOptionalString, createCompleteMessage, createNormalizedMessage } from '@/shared/utils.js';

import { createOpenCodeSessionStore } from './opencode-session-store.js';

type Holder = Awaited<ReturnType<typeof openCodeWindows.ensure>>;
type Observation = Awaited<ReturnType<typeof openCodeWindows.observe>>;
type Viewer = { readyState: number; send(data: string): void };
type Stream = { generation: string; cursor: number; activity?: Observation['activity']; damagedTurn?: number | null; rows: Map<string, NormalizedMessage> };

function target(appId: string) {
  const row = sessionsDb.getSessionById(appId);
  if (!row?.project_path || row.provider !== 'opencode') throw Error('OpenCode session project unavailable.');
  return { appId, cwd: row.project_path, sessionId: row.provider_session_id };
}

async function bind(holder: Holder, nativeId: string) {
  const current = target(holder.appId);
  if (current.sessionId && current.sessionId !== nativeId) throw Error('OpenCode session identity changed.');
  if (current.sessionId === nativeId && openCodeDb.databaseFor(holder.appId)) return;
  const profile = await openCodeProfileFor(holder.appId, current.cwd);
  if (!current.sessionId) sessionsDb.assignProviderSessionId(holder.appId, nativeId);
  openCodeDb.bind(profile.toLocalPath(profile.paths.database), nativeId, holder.appId);
}

// Closed historical chats remain subscribed. Share a passive discovery pass across their watchers.
let passivePanes: { expires: number; ids: Promise<string[]> } | undefined;
function watchedPaneIds() {
  if (!passivePanes || passivePanes.expires <= Date.now()) {
    passivePanes = { expires: Date.now() + 1000, ids: openCodeWindows.listAppIds() };
  }
  return passivePanes.ids;
}

// OpenCode commits the choice to session_v2 on the next prompt. Reapply a confirmed
// web choice only on a replacement generation with the same native user boundary.
const restoring = new Map<string, Promise<void>>();
async function restoreSelection(holder: Holder) {
  const prior = openCodeDb.pendingSelection(holder.appId);
  if (!prior || prior.generation === holder.generation) return;
  const snapshot = await openCodeWindows.observe(holder, Number.MAX_SAFE_INTEGER);
  if (holder.sessionId !== prior.native_id || (snapshot.lastUser?.id ?? null) !== prior.last_user) {
    openCodeDb.forgetSelection(holder.appId, prior.generation);
    return;
  }
  if (snapshot.activity !== 'idle' || snapshot.draft !== openCodeInputDigest('')) return;
  const applied = await openCodeWindows.select(holder, {
    model: prior.model, effort: prior.variant ?? 'default', permissionMode: prior.agent ?? undefined,
  }, { lastUser: prior.last_user });
  openCodeDb.rememberSelection(holder.appId, holder.generation, holder.sessionId, applied.lastUser, applied);
}

async function getWindow(id: string, ensure: boolean, ownedIds?: string[], allowManual = false) {
  const current = target(id);
  if (ensure) {
    const profile = await openCodeProfileFor(id, current.cwd);
    openCodeDb.claimProfile(id, profile.toLocalPath(profile.paths.database));
  } else if (!(ownedIds ?? await openCodeWindows.listAppIds()).includes(id)) {
    return null;
  }
  const holder = ensure ? await openCodeWindows.ensure(current) : await openCodeWindows.find(current);
  if (holder?.sessionId) {
    if (!ensure) await openCodeProfileFor(id, current.cwd);
    await bind(holder, holder.sessionId);
  }
  if (ensure && holder) {
    let pending = restoring.get(holder.generation);
    if (!pending) {
      pending = restoreSelection(holder).finally(() => restoring.delete(holder.generation));
      restoring.set(holder.generation, pending);
    }
    // Shell remains available when the resumed profile no longer offers the saved selection.
    if (allowManual) await pending.catch(() => {});
    else await pending;
  }
  return holder;
}

function state(generation = '', cursor = 0): Stream {
  return { generation, cursor, rows: new Map() };
}

function applyEvents(appId: string, stream: Stream, observation: Observation, send: (msg: NormalizedMessage) => void) {
  const base = { sessionId: appId, provider: 'opencode' as const };
  if (stream.damagedTurn !== observation.turn) delete stream.damagedTurn;
  if (observation.gap && (!observation.turn || (observation.events[0]?.seq ?? Infinity) > observation.turn)) {
    stream.damagedTurn = observation.turn;
  }
  for (const event of observation.events) {
    const { data, type } = event;
    if (event.seq < (observation.turn ?? 0) || typeof data.assistantMessageID !== 'string') continue;
    if (type === 'session.text.delta' || type === 'session.reasoning.delta') {
      if (stream.damagedTurn !== undefined || typeof data.delta !== 'string' || typeof data.ordinal !== 'number') continue;
      const id = `${data.assistantMessageID}:${data.ordinal}`;
      const content = (stream.rows.get(id)?.content ?? '') + data.delta;
      const row = createNormalizedMessage({ ...base, id, role: 'assistant', kind: type === 'session.text.delta' ? 'text' : 'thinking', content, text: content });
      stream.rows.set(id, row);
      send(row);
    } else if (type.startsWith('session.tool.') && typeof data.id === 'string') {
      const toolId = data.id;
      const id = `${data.assistantMessageID}:tool:${toolId}`;
      const existing = stream.rows.get(id);
      const toolName = typeof data.name === 'string' ? data.name : existing?.toolName ?? 'Tool';
      if (type === 'session.tool.called' || type === 'session.tool.input.started') {
        const row = createNormalizedMessage({ ...base, id, role: 'assistant', kind: 'tool_use', toolId, toolName, toolInput: data.input });
        stream.rows.set(id, row);
        send(row);
      } else if (type === 'session.tool.success' || type === 'session.tool.failed') {
        const row = openCodeSessions.normalizeMessage({ id: data.assistantMessageID, type: 'assistant', timeCreated: Date.now(), parts: [
          { type: 'tool', callId: toolId, data: { tool: toolName, state: { status: type === 'session.tool.success' ? 'completed' : 'error', content: data.content ?? data.error } } },
        ] }, appId).at(-1);
        if (row) send(row);
      }
    }
  }
  stream.cursor = observation.cursor;
  if (observation.activity !== stream.activity && observation.activity !== 'idle') {
    send(createNormalizedMessage({ ...base, kind: 'status', text: observation.activity, canInterrupt: observation.activity === 'active' }));
  }
  if (observation.activity === 'idle' && stream.activity === 'unknown') {
    send(createNormalizedMessage({ ...base, kind: 'status', text: 'idle', canInterrupt: false }));
  }
  stream.activity = observation.activity;
}

function isExecutionEnd(event: Observation['events'][number]) {
  return ['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted'].includes(event.type);
}

async function emitHistory(holder: Holder, userId: string | undefined, send: (msg: NormalizedMessage) => void) {
  if (!holder.sessionId || !userId) return;
  const result = await openCodeSessions.fetchHistory(holder.appId, { providerSessionId: holder.sessionId, projectPath: holder.cwd, fromUserId: userId });
  for (const message of result.messages) {
    if (message.role === 'user' && message.id !== userId) break;
    send(message);
  }
}

const watches = new Map<string, {
  viewers: Set<Viewer>; stream: Stream; holder: Holder | null; dialogFrame?: string; childState?: string;
  pendingEnd?: Observation['events'][number];
}>();
const running = new Set<string>();

function publishDialog(id: string, prompt: NonNullable<Awaited<ReturnType<typeof openCodeWindows.dialog>>>['prompt'] | null) {
  const watch = watches.get(id);
  if (!watch) return;
  const frame = JSON.stringify(prompt ? { kind: 'tui_prompt', sessionId: id, prompt } : { kind: 'tui_prompt_cleared', sessionId: id });
  if (watch.dialogFrame === frame) return;
  watch.dialogFrame = frame;
  for (const viewer of watch.viewers) if (viewer.readyState === 1) viewer.send(frame);
}

async function observeDialog(holder: Holder, state: Observation) {
  const watch = watches.get(holder.appId);
  if (!watch) return;
  const children = (state.runtime?.work ?? []).filter(task => task.kind === 'subagent');
  const childState = children.map(task => `${task.id}:${openCodeWindows.canStopTask(state, task)}`).sort().join(',');
  if (childState !== watch.childState && (childState || watch.childState)) {
    const frame = JSON.stringify({ kind: 'subagents_updated', sessionId: holder.appId });
    for (const viewer of watch.viewers) if (viewer.readyState === 1) viewer.send(frame);
  }
  watch.childState = childState;
  const view = state.activity === 'waiting' ? await openCodeWindows.dialog(holder, state) : null;
  const prompt = view?.prompt;
  // A native text field focused from Shell belongs to that editor until the user finishes it.
  publishDialog(holder.appId, view?.editing && prompt ? { ...prompt, unreadable: true, options: [] } : prompt ?? null);
}

async function watchLoop(id: string, watch: NonNullable<ReturnType<typeof watches.get>>) {
  const emit = (message: NormalizedMessage) => {
    if (running.has(id) || watches.get(id) !== watch) return;
    const frame = JSON.stringify(message);
    for (const viewer of watch.viewers) if (viewer.readyState === 1) viewer.send(frame);
  };
  while (watch.viewers.size && watches.get(id) === watch) {
    try {
      if (running.has(id)) { await delay(350); continue; }
      watch.holder ??= await getWindow(id, false, await watchedPaneIds());
      if (watch.holder) {
        const holder = watch.holder;
        const changed = watch.stream.generation !== holder.generation;
        const snapshot = await openCodeWindows.observe(holder, changed ? 0 : watch.stream.cursor);
        if (snapshot.generation !== holder.generation) throw Error('OpenCode observer generation changed.');
        if (!holder.sessionId && snapshot.firstSession && snapshot.receipt?.sessionID === snapshot.firstSession) {
          watch.holder = await getWindow(id, false);
        }
        if (!running.has(id) && watches.get(id) === watch) await observeDialog(holder, snapshot);
        const wasBusy = watch.stream.activity === 'active' || watch.stream.activity === 'waiting';
        const firstSnapshot = !watch.stream.generation;
        if (changed || (watch.pendingEnd && watch.pendingEnd.seq < (snapshot.turn ?? 0))) delete watch.pendingEnd;
        if (!firstSnapshot) {
          const ended = snapshot.events.find(event => event.seq >= (snapshot.turn ?? 0) && isExecutionEnd(event));
          if (ended) watch.pendingEnd = ended;
        }
        if (changed || snapshot.gap) {
          const previousActivity = watch.stream.activity;
          watch.stream = state(snapshot.generation);
          watch.stream.activity = previousActivity;
        }
        if (snapshot.activity !== 'idle' || !changed || watch.stream.activity === 'unknown' || snapshot.runtime?.work.length) {
          applyEvents(id, watch.stream, snapshot, emit);
        }
        if (changed || snapshot.gap || snapshot.events.some(e => e.type === 'session.inbox.enqueued')) {
          await emitHistory(watch.holder ?? holder, snapshot.lastUser?.id, row => {
            if (row.role === 'assistant') watch.stream.rows.set(row.id, row);
            emit(row);
          });
        }
        watch.stream.cursor = snapshot.cursor;
        watch.stream.activity = snapshot.activity;
        if (snapshot.activity === 'idle' && watch.pendingEnd) {
          await emitHistory(watch.holder ?? holder, snapshot.lastUser?.id, emit);
          const { type } = watch.pendingEnd;
          delete watch.pendingEnd;
          emit(createCompleteMessage({ provider: 'opencode', sessionId: id, exitCode: type === 'session.execution.failed' ? 1 : 0,
            aborted: type === 'session.execution.interrupted' }));
          watch.stream.rows.clear();
        } else if (snapshot.activity === 'idle' && wasBusy) {
          // A picker can take focus from an idle editor without starting an execution.
          emit(createNormalizedMessage({ provider: 'opencode', kind: 'status', sessionId: id, text: 'idle', canInterrupt: false }));
        }
      } else if (!watch.holder && !running.has(id)) {
        publishDialog(id, null);
        if (!watch.stream.activity || watch.stream.activity === 'idle') { await delay(1500); continue; }
        emit(createNormalizedMessage({ provider: 'opencode', kind: 'status', sessionId: id, text: 'idle', canInterrupt: false }));
        watch.stream = state();
        watch.stream.activity = 'idle';
      }
    } catch {
      watch.holder = null;
      if (!running.has(id) && watches.get(id) === watch) publishDialog(id, null);
      if (watch.stream.activity !== 'unknown') emit(createNormalizedMessage({ kind: 'status', provider: 'opencode', sessionId: id, text: 'unknown', canInterrupt: false }));
      watch.stream.activity = 'unknown';
    }
    await delay(watch.holder ? 350 : 1500);
  }
}

function resumeWatching(holder: Holder, cursor: number) {
  const prior = watches.get(holder.appId);
  if (!prior) return;
  const next = { viewers: prior.viewers, dialogFrame: prior.dialogFrame, childState: prior.childState, holder, stream: state(holder.generation, cursor) };
  next.stream.activity = 'idle';
  watches.set(holder.appId, next);
  void watchLoop(holder.appId, next);
}

/** Server and Shell gateway use the owned native pane for Terminal, reconnect observations and verified input. */
export const openCodeTerminal = {
  async inspect(id: string, ownedIds?: string[]) {
    const holder = await getWindow(id, false, ownedIds);
    if (!holder) return null;
    const snapshot = await openCodeWindows.observe(holder, Number.MAX_SAFE_INTEGER);
    return { holder, snapshot };
  },
  async listWork(id: string) {
    const inspected = await this.inspect(id).catch(() => null);
    const snapshot = inspected?.snapshot;
    return snapshot?.runtime?.work.map(task => ({ ...task, canStop: openCodeWindows.canStopTask(snapshot, task) })) ?? [];
  },
  async chooseDialog(id: string, request: string, index: number, text?: string) {
    try {
      const holder = await getWindow(id, false);
      return !!holder && await openCodeWindows.chooseDialog(holder, request, index, text);
    } catch { return false; }
  },
  async select(id: string, selection: OpenCodeSelection) {
    try {
      const holder = (await getWindow(id, true, undefined, true))!;
      const applied = await openCodeWindows.select(holder, selection);
      openCodeDb.rememberSelection(id, holder.generation, holder.sessionId, applied.lastUser, applied);
      return { model: applied.model, effort: applied.effort, agent: applied.agent };
    } catch (error) {
      throw new AppError(error instanceof Error ? error.message : 'OpenCode selection unavailable.', { code: 'OPENCODE_SELECTION_UNAVAILABLE', statusCode: 409 });
    }
  },
  async currentSelection(id: string) {
    const holder = await getWindow(id, false);
    if (holder) {
      const state = await openCodeWindows.observe(holder, Number.MAX_SAFE_INTEGER, { selection: true });
      if (state.model) return { model: state.model.providerID + '/' + state.model.modelID, effort: state.model.variant,
        agent: state.selection?.agent ?? null, agents: state.selection?.agents ?? [] };
    }
    const session = target(id);
    const pending = holder ? undefined : openCodeDb.pendingSelection(id);
    if (!session.sessionId && !pending) return null;
    const profile = await openCodeProfileFor(id, session.cwd, { readOnly: true });
    const stored = session.sessionId ? await createOpenCodeSessionStore(profile).readSelection(session.sessionId) : null;
    if (pending && pending.native_id === session.sessionId
      && (session.sessionId ? stored !== null && stored.lastUser === pending.last_user : pending.last_user === null)) {
      return { model: pending.model, effort: pending.variant, agent: pending.agent, agents: [], source: 'session' as const };
    }
    if (!stored?.model) return null;
    const { providerID, id: model, variant } = stored.model;
    return typeof providerID === 'string' && typeof model === 'string'
      ? { model: providerID + '/' + model, effort: readOptionalString(variant) ?? null, agent: stored.agent, agents: [] } : null;
  },
  async lastReply(id: string) {
    const session = target(id);
    if (!session.sessionId) return { model: null, effort: null };
    const profile = await openCodeProfileFor(id, session.cwd, { readOnly: true });
    const reply = await createOpenCodeSessionStore(profile).lastReplyModel(session.sessionId);
    return { model: typeof reply?.providerID === 'string' && typeof reply.id === 'string' ? reply.providerID + '/' + reply.id : null,
      effort: readOptionalString(reply?.variant) ?? null };
  },
  async waitForInput(id: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const holder = (await getWindow(id, true))!;
    let waited = false;
    for (;;) {
      signal.throwIfAborted();
      const native = await openCodeWindows.observe(holder, Number.MAX_SAFE_INTEGER);
      signal.throwIfAborted();
      if (!native.dialog && native.draft !== null && native.draft !== openCodeInputDigest('')) throw Error('OpenCode has a manual draft.');
      if (native.activity === 'idle') {
        if (native.draft === null) throw Error('OpenCode composer is not focused.');
        return { holder, waited };
      }
      if (native.activity !== 'active' && native.activity !== 'waiting') throw Error('OpenCode activity is unknown.');
      waited = true;
      await delay(200, undefined, { signal });
    }
  },
  async ensure(id: string) { return (await getWindow(id, true, undefined, true))!; },
  async close(id: string) {
    if (!(await openCodeWindows.listAppIds()).includes(id)) return false;
    const holder = await getWindow(id, false);
    if (!holder) return false;
    await openCodeWindows.close(holder);
    return true;
  },
  async activity(id: string) {
    try {
      const holder = watches.get(id)?.holder ?? await getWindow(id, false);
      return holder ? (await openCodeWindows.observe(holder)).activity : 'idle';
    } catch { return 'unknown'; }
  },
  async list() {
    const rows = await Promise.all((await openCodeWindows.listAppIds()).map(async id => {
      const session = sessionsDb.getSessionById(id);
      if (session?.provider !== 'opencode') return null;
      try {
        const holder = watches.get(id)?.holder ?? await getWindow(id, false);
        if (!holder) return null;
        const snapshot = await openCodeWindows.observe(holder);
        return { session, holder, activity: snapshot.activity, nativeId: holder.sessionId, work: snapshot.runtime?.work ?? [] };
      } catch { return null; }
    }));
    return rows.filter(row => row !== null);
  },
  viewers(id: string) { return watches.get(id)?.viewers ?? []; },
  watch(id: string, viewer: Viewer) {
    let watch = watches.get(id);
    if (!watch) {
      watch = { viewers: new Set([viewer]), stream: state(), holder: null };
      watches.set(id, watch);
      void watchLoop(id, watch);
    } else {
      watch.viewers.add(viewer);
      if (viewer.readyState === 1 && watch.dialogFrame) viewer.send(watch.dialogFrame);
      if (!running.has(id) && watch.stream.activity !== 'idle' && viewer.readyState === 1) {
        for (const row of watch.stream.rows.values()) viewer.send(JSON.stringify(row));
      }
    }
  },
  unwatch(viewer: Viewer) {
    for (const [id, watch] of watches) {
      watch.viewers.delete(viewer);
      if (!watch.viewers.size) watches.delete(id);
    }
  },
  async reconcileInput(id: string, clientId: string) {
    const pending = openCodeDb.input(id, clientId);
    if (!pending?.generation || pending.native_message_id) return pending?.native_message_id ?? null;
    const holder = await getWindow(id, false);
    if (!holder || holder.generation !== pending.generation) return null;
    const snapshot = await openCodeWindows.observe(holder, pending.before_cursor ?? 0);
    const candidates = snapshot.events.filter(event => event.type === 'session.inbox.enqueued');
    if (snapshot.gap || candidates.length !== 1) return null;
    const receipt = snapshot.receipt;
    if (!receipt || candidates[0].seq !== receipt.seq || receipt.seq <= (pending.before_cursor ?? 0) || receipt.digest !== pending.receipt_digest ||
        snapshot.lastUser?.id !== receipt.id || snapshot.lastUser.digest !== pending.receipt_digest || receipt.sessionID !== holder.sessionId) return null;
    await bind(holder, receipt.sessionID);
    openCodeDb.accept(id, clientId, receipt.id);
    return receipt.id;
  },
};

/** Executes ordinary WebSocket and CLI turns through the same actual OpenCode TUI as Terminal. */
export const openCodeRuntime: IProviderRuntime = {
  async stopBackgroundTask(id, taskId) {
    try {
      const current = await openCodeTerminal.inspect(id);
      return current ? await openCodeWindows.stopBackgroundTask(current.holder, taskId) : false;
    } catch { return false; }
  },
  async run(command, options, writer) {
    const id = String(options.sessionId);
    const clientId = options.openCodeReservationId ?? options.clientMessageId;
    const send = (msg: NormalizedMessage) => writer.send(msg);
    running.add(id);
    try {
      const attachments = normalizeAttachmentDescriptors(options.attachments);
      const original = attachments.length ? JSON.stringify({ content: command, attachments, anonymous: !options.clientMessageId }) : undefined;
      // A prepared holder is supplied by the gateway after native queue admission only.
      const holder: Holder = typeof options.preparedOpenCodeWindow === 'function'
        ? options.preparedOpenCodeWindow() : (await getWindow(id, true))!;
      const initial = await openCodeWindows.observe(holder);
      const selection = { model: options.model, effort: options.effort === 'default' ? undefined : options.effort, permissionMode: options.permissionMode };
      const requested = Object.values(selection).some(value => value !== undefined && value !== 'default');
      const receipt = await openCodeWindows.send(holder, command, (beforeCursor, receiptDigest) => {
        if (clientId) openCodeDb.startInput(id, clientId, holder.generation, beforeCursor, receiptDigest, original);
      }, attachments, requested ? selection : undefined);
      openCodeDb.forgetSelection(id, holder.generation);
      const stream = state(holder.generation, receipt.receiptCursor);
      await bind(holder, receipt.sessionId);
      writer.setSessionId?.(receipt.sessionId);
      if (clientId) openCodeDb.accept(id, clientId, receipt.messageId);
      options.onInputSubmitted?.();
      await emitHistory(holder, receipt.messageId, send);
      for (;;) {
        const snapshot = await openCodeWindows.observe(holder, stream.cursor);
        await observeDialog(holder, snapshot);
        if (snapshot.gap && snapshot.lastUser?.id !== receipt.messageId) {
          await emitHistory(holder, receipt.messageId, send);
          resumeWatching(holder, 0);
          throw Error('OpenCode completion was not observed before the next native turn.');
        }
        // The snapshot describes the latest turn. Its ring can contain the end of our turn and the next one's output.
        const ended = snapshot.events.find(isExecutionEnd);
        const owned = ended ? { ...snapshot, cursor: ended.seq, activity: 'idle' as const,
          events: snapshot.events.filter(event => event.seq <= ended.seq) } : snapshot;
        applyEvents(id, stream, { ...owned, turn: receipt.receiptCursor }, send);
        if (ended || snapshot.activity === 'idle' && snapshot.lastUser?.id === receipt.messageId && snapshot.turn !== initial.turn) {
          await emitHistory(holder, receipt.messageId, send);
          send(createCompleteMessage({ provider: 'opencode', sessionId: id, exitCode: ended?.type === 'session.execution.failed' ? 1 : 0,
            aborted: ended?.type === 'session.execution.interrupted' }));
          resumeWatching(holder, stream.cursor);
          return;
        }
        if (snapshot.gap) await emitHistory(holder, receipt.messageId, send);
        await delay(130);
      }
    } catch (error) {
      publishDialog(id, null);
      send(createNormalizedMessage({ provider: 'opencode', kind: 'error', sessionId: id,
        content: error instanceof Error ? error.message : 'OpenCode input or observation failed.' }));
      throw error;
    } finally { running.delete(id); }
  },
  async abort(id) {
    const holder = await getWindow(id, false);
    if (!holder) return false;
    await openCodeWindows.abort(holder);
    return true;
  },
};

/** Computes the same digest as the native receipt for app admission before any terminal input. */
export const openCodeInputDigest = (content: string) => createHash('sha256').update(content.replace(/\r\n?/g, '\n')).digest('hex');
