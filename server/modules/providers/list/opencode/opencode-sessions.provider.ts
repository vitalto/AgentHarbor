import { openCodeDb, sessionsDb } from '@/modules/database/index.js';
import { resolveOpenCodeProfile, type OpenCodeProfile } from '@/modules/tmux/index.js';
import { createOpenCodeSessionStore } from '@/modules/providers/list/opencode/opencode-session-store.js';
import { isImageAttachmentDescriptor, normalizeAttachmentDescriptors } from '@/shared/image-attachments.js';
import type { IProviderSessions, IProviderSessionSynchronizer } from '@/shared/interfaces.js';
import type { FetchHistoryOptions, NormalizedMessage, SessionSubagent, SubagentActivity, WorkflowAgentActivity } from '@/shared/types.js';
import { AppError, readObjectRecord, sliceTailPage } from '@/shared/utils.js';

const record = (value: unknown) => readObjectRecord(value) ?? {};

/** Resolves the selected cwd and checks the stored source before reading or resuming a native ID. */
export async function openCodeProfileFor(
  appId: string,
  cwd?: string,
  { readOnly = false }: { readOnly?: boolean } = {},
) {
  const expected = openCodeDb.databaseFor(appId);
  // A registered transcript remains readable after its working directory is removed.
  const profile = await resolveOpenCodeProfile({ cwd })
    ?? (readOnly && expected && cwd ? await resolveOpenCodeProfile() : null);
  if (!profile) throw new AppError('OpenCode CLI is unavailable.', { code: 'OPENCODE_UNAVAILABLE', statusCode: 503 });
  if (expected && expected !== profile.toLocalPath(profile.paths.database)) {
    throw new AppError('This conversation belongs to a different OpenCode database.', { code: 'OPENCODE_SOURCE_CHANGED', statusCode: 409 });
  }
  return profile;
}

function outputText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (!Array.isArray(output)) return '';
  return output.map(value => record(value)).filter(item => item.type === 'text' && typeof item.text === 'string').map(item => item.text).join('\n');
}

/** Converts native v2 history into stable rows shared by the read-only transcript and TUI event stream. */
export class OpenCodeSessions implements IProviderSessions {
  async listSubagents(sessionId: string): Promise<SessionSubagent[]> {
    const { openCodeTerminal } = await import('./opencode-runtime.provider.js');
    return (await openCodeTerminal.listWork(sessionId)).filter(task => task.kind === 'subagent').map(task => ({
      agentId: task.id, description: task.title || undefined, background: true, running: true, canStop: task.canStop,
      startedAt: task.startedAt === null ? null : new Date(task.startedAt).toISOString(),
      updatedAt: new Date().toISOString(),
    }));
  }

  async readSubagentActivity(sessionId: string, agentId: string): Promise<WorkflowAgentActivity | null> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session?.provider_session_id || !/^ses_[\w-]+$/.test(agentId)) return null;
    const store = createOpenCodeSessionStore(await openCodeProfileFor(sessionId, session.project_path ?? undefined, { readOnly: true }));
    const child = await store.readSession(agentId);
    if (!child.ok || child.value?.parentId !== session.provider_session_id) return null;
    const { value } = child;
    const messages = await store.readMessages(agentId, { limit: 250 });
    const activity: SubagentActivity[] = [];
    const tools = new Map<string, SubagentActivity>();
    if (messages.ok) for (const raw of messages.value.messages) {
      for (const row of this.normalizeMessage(raw, sessionId)) {
        if (row.role === 'assistant' && (row.kind === 'text' || row.kind === 'thinking')) {
          activity.push({ kind: row.kind, timestamp: row.timestamp, content: row.content });
        } else if (row.kind === 'tool_use' && row.toolId) {
          const tool: SubagentActivity = { kind: 'tool', timestamp: row.timestamp, toolId: row.toolId, toolName: row.toolName, toolInput: row.toolInput };
          activity.push(tool);
          tools.set(row.toolId, tool);
        } else if (row.kind === 'tool_result' && row.toolId) {
          const tool = tools.get(row.toolId);
          if (tool && row.toolResult) tool.toolResult = row.toolResult;
        }
      }
    }
    const status = (value.timeBusy ?? 0) > (value.timeIdle ?? 0) ? 'running'
      : value.idleOutcome === 'succeeded' ? 'completed' : value.idleOutcome === 'failed' ? 'failed' : 'stopped';
    return { agent: { id: agentId, label: value.title ?? undefined, status }, activity: activity.slice(-100), activityCount: activity.length };
  }

  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[] {
    const row = record(raw);
    if (!sessionId || typeof row.id !== 'string') return [];
    const data = record(row.data);
    const base = { sessionId, provider: 'opencode' as const, timestamp: new Date(Number(row.timeCreated) || 0).toISOString() };
    if (row.type === 'user') {
      const files = Array.isArray(data.files) ? data.files.map(record).filter(file => typeof file.name === 'string').map(file => ({
        name: file.name, ...(typeof file.mime === 'string' && { mimeType: file.mime }),
      })) : [];
      return [{ ...base, id: row.id, kind: 'text', role: 'user', content: typeof data.text === 'string' ? data.text : '', ...(files.length && { files }) }];
    }
    if (row.type !== 'assistant' || !Array.isArray(row.parts)) return [];
    const messages: NormalizedMessage[] = [];
    const model = record(data.model);
    const modelId = model.id ?? model.modelID;
    const assistant = { ...base, role: 'assistant' as const, ...(typeof modelId === 'string' && { model: modelId }) };
    for (const part of row.parts.map(record)) {
      const value = record(part.data);
      const id = `${row.id}:${part.ordinal}`;
      if ((part.type === 'text' || part.type === 'reasoning') && typeof value.text === 'string' && value.text) {
        messages.push({ ...assistant, id, kind: part.type === 'text' ? 'text' : 'thinking', content: value.text, text: value.text });
      }
      if (part.type !== 'tool' || typeof part.callId !== 'string') continue;
      const toolId = part.callId;
      const name = value.name ?? value.tool;
      const tool = { ...assistant, toolId, toolName: typeof name === 'string' ? name : 'Tool' };
      const state = record(value.state);
      const toolRow = `${row.id}:tool:${toolId}`;
      messages.push({ ...tool, id: toolRow, kind: 'tool_use', toolInput: state.input });
      if (state.status === 'completed' || state.status === 'error') {
        const result = { content: outputText(state.output ?? state.content ?? state.error), isError: state.status === 'error' };
        messages.push({ ...tool, id: toolRow + ':result', kind: 'tool_result', ...result, toolResult: result });
      }
    }
    return messages;
  }

  async fetchHistory(sessionId: string, options: FetchHistoryOptions & { fromUserId?: string } = {}) {
    const profile = await openCodeProfileFor(sessionId, options.projectPath, { readOnly: true });
    const store = createOpenCodeSessionStore(profile);
    const messages: NormalizedMessage[] = [];
    let after: { seq: number; id: string } | undefined;
    do {
      const result = await store.readMessages(options.providerSessionId ?? sessionId, { after, fromUserId: options.fromUserId, limit: 250 });
      if (!result.ok) throw new AppError('OpenCode history is temporarily unavailable.', { code: 'OPENCODE_HISTORY_UNAVAILABLE', statusCode: 503 });
      for (const message of result.value.messages) messages.push(...this.normalizeMessage(message, sessionId));
      after = result.value.nextAfter ?? undefined;
    } while (after);
    const clients = openCodeDb.messageClients(sessionId);
    for (const message of messages) {
      const accepted = clients.get(message.id);
      if (message.role !== 'user' || !accepted) continue;
      message.clientMessageId = accepted.client_id;
      if (accepted.attachment_message) {
        const original = JSON.parse(accepted.attachment_message);
        const attachments = normalizeAttachmentDescriptors(original.attachments);
        message.content = original.content;
        message.images = attachments.filter(isImageAttachmentDescriptor);
        message.files = attachments.filter(file => !isImageAttachmentDescriptor(file));
        if (original.anonymous) delete message.clientMessageId;
      }
    }
    const offset = Math.max(0, options.offset ?? 0);
    const limit = options.limit ?? null;
    const { page, hasMore } = sliceTailPage(messages, limit, offset);
    return { messages: page, total: messages.length, hasMore, offset, limit };
  }
}

/** Indexes native top-level sessions with exact source and native ID, retaining app-only archives and removals. */
export class OpenCodeSessionSynchronizer implements IProviderSessionSynchronizer {
  async scan(profile: OpenCodeProfile, changedSince?: number): Promise<string[]> {
    const store = createOpenCodeSessionStore(profile);
    const database = profile.toLocalPath(profile.paths.database);
    let afterId: string | undefined;
    const ids = [];
    do {
      const result = await store.listSessions({ afterId, changedSince, limit: 250 });
      if (!result.ok) {
        if (result.reason === 'missing') return ids;
        throw Error('OpenCode native session index unavailable.');
      }
      for (const row of result.value.sessions) {
        if (row.parentId || !row.localDirectory) continue;
        const source = openCodeDb.source(database, row.id);
        if (source?.suppressed) continue;
        const previous = sessionsDb.getSessionByProviderSessionId(row.id);
        if (previous && previous.provider !== 'opencode') continue;
        const previousDatabase = previous && openCodeDb.databaseFor(previous.session_id);
        if (previousDatabase && previousDatabase !== database) continue;
        const occupied = !previous && sessionsDb.getSessionById(row.id);
        if (occupied && occupied.provider !== 'opencode') continue;
        const appId = sessionsDb.createSession(row.id, 'opencode', row.localDirectory, row.title ?? undefined,
          new Date(row.timeCreated).toISOString(), new Date(row.changedAt).toISOString(), null, Boolean(row.title));
        const archived = row.timeArchived !== null;
        const localArchived = source ? Boolean(source.local_archived) : Boolean(previous?.isArchived);
        openCodeDb.bind(database, row.id, appId, archived);
        if (!source && localArchived) openCodeDb.setLocalArchive(appId, true);
        if (localArchived || archived) sessionsDb.updateSessionIsArchived(appId, true);
        else if (source?.native_archived) sessionsDb.updateSessionIsArchived(appId, false);
        ids.push(appId);
      }
      afterId = result.value.nextAfterId ?? undefined;
    } while (afterId);
    return ids;
  }

  async synchronize() {
    const profile = await resolveOpenCodeProfile();
    return profile ? (await this.scan(profile)).length : 0;
  }
  async synchronizeFile() { return null; }
}

/** Shared reader and scanner for history REST, conversation search and filesystem change notifications. */
export const openCodeSessions = new OpenCodeSessions();
/** Shared native indexer for the registry and database/WAL watcher. */
export const openCodeSynchronizer = new OpenCodeSessionSynchronizer();
