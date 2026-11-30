// Passive OpenCode v2 TUI plugin. Only tmux delivers terminal input.
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { readComposerAgent, readSelection } from './selection.js';
import { trackRuntime } from './runtime.js';

const digest = (value) => createHash('sha256').update(value).digest('hex');
function messageDigest(message) {
  const sources = message.files?.map(file => file?.source?.uri ?? null) ?? [];
  return digest(sources.length ? '\0' + JSON.stringify([message.text, sources]) : message.text);
}
const eventTypes = [
  'session.created', 'session.inbox.enqueued', 'session.execution.started', 'session.execution.succeeded',
  'session.execution.failed', 'session.execution.interrupted', 'session.step.started', 'session.step.ended',
  'session.retry.scheduled',
  'session.text.delta', 'session.reasoning.delta', 'session.tool.input.started', 'session.tool.called',
  'session.tool.success', 'session.tool.failed', 'permission.asked', 'permission.replied', 'form.created', 'form.replied',
];
const eventLimit = 128 * 1024;

export default {
  id: 'agentharbor.opencode-observer',
  setup(context) {
    const dir = process.env.AH_OPENCODE_OBSERVER_DIR;
    const paneId = process.env.TMUX_PANE;
    if (!dir || !/^%\d+$/.test(paneId ?? '')) return;
    const generation = basename(dir);
    const resumed = process.env.AH_OPENCODE_SESSION_ID || null;
    // Nested CLI processes can inherit this config. Only the original TUI may publish.
    try {
      writeFileSync(join(dir, 'owner'), String(process.pid), { flag: 'wx', mode: 0o600 });
    } catch { return; }
    const events = [];
    let cursor = 0;
    let eventBytes = 0;
    let firstSession = null;
    let homeSeen = false;
    let previousRoute;
    let routeEpoch = 0;
    const created = new Set();
    let lastState;
    let publishedAt = 0;
    let draftText;
    let draftDigest = null;
    let acceptedText;
    let acceptedSources;
    let lastUser = null;
    let receipt = null;
    let turn = null;
    const runtime = trackRuntime(context);
    const write = (name, data) => {
      writeFileSync(join(dir, name + '.tmp'), data, { mode: 0o600 });
      renameSync(join(dir, name + '.tmp'), join(dir, name));
    };
    function record(type, event) {
      const { data } = event;
      const sessionID = data.sessionID ?? data.form?.sessionID;
      const route = context.ui.router.current();
      const bound = resumed ?? firstSession;
      if (!sessionID || (bound && bound !== sessionID)) return;
      if (type === 'session.created' && homeSeen && !firstSession && created.size < 16) created.add(sessionID);
      if (route.sessionID !== sessionID && !created.has(sessionID)) {
        // A bound turn can finish while the user is visiting another native route.
        if (bound === sessionID) runtime.event(type, event, sessionID);
        return;
      }
      if (type === 'session.execution.started') turn = { sessionID, seq: cursor + 1 };
      let payload = runtime.event(type, event, sessionID);
      if (type === 'session.inbox.enqueued') {
        if (data.item?.type !== 'user' || typeof data.item.payload?.text !== 'string') return;
        receipt = { seq: cursor + 1, id: data.inboxID, sessionID, digest: messageDigest(data.item.payload) };
        payload = receipt;
      }
      let bytes = Buffer.byteLength(JSON.stringify(payload));
      if (bytes > 24 * 1024) {
        // Recover large tool results from native storage, retaining the identifiers for reconciliation.
        payload = { sessionID, assistantMessageID: data.assistantMessageID, ordinal: data.ordinal, id: data.id ?? data.form?.id, truncated: true };
        bytes = Buffer.byteLength(JSON.stringify(payload));
      }
      events.push({ seq: ++cursor, type, sessionID, data: payload, bytes });
      eventBytes += bytes;
      while (events.length > 256 || eventBytes > eventLimit) eventBytes -= events.shift().bytes;
    }
    const dispose = eventTypes.map((type) => context.data.on(type, (event) => record(type, event)));
    let savedCursor = -1;
    let selectionChallenge;
    let selection = null;
    let agent = null;
    function observe() {
      const route = context.ui.router.current();
      const sessionID = route.sessionID ?? null;
      const routeKey = JSON.stringify([route.type, sessionID]);
      if (previousRoute !== routeKey) {
        previousRoute = routeKey;
        routeEpoch++;
      }
      if (route.type === 'home') homeSeen = true;
      if (!resumed && !firstSession && homeSeen && created.has(sessionID)) {
        firstSession = sessionID;
        created.clear();
      }
      const bound = resumed ?? firstSession;
      const scoped = bound ? bound === sessionID : route.type === 'home' || created.has(sessionID);
      const focused = scoped ? context.renderer.currentFocusedRenderable : null;
      const text = /^textarea-\d+$/.test(focused?.id ?? '') ? focused.plainText : null;
      if (text !== draftText) {
        draftText = text;
        draftDigest = typeof text === 'string' ? digest(text) : null;
      }
      const session = context.data.session;
      const user = scoped && sessionID && session.message.list(sessionID).findLast((m) => m.type === 'user');
      // Native data can hydrate a user row's file list after its first render under the same ID.
      const sourceKey = user?.files?.length ? JSON.stringify(user.files.map(file => file?.source?.uri ?? null)) : '';
      if (user?.id !== lastUser?.id || user?.text !== acceptedText || sourceKey !== acceptedSources) {
        acceptedText = user?.text;
        acceptedSources = sourceKey;
        lastUser = typeof user?.text === 'string' ? { id: user.id, digest: messageDigest(user) } : null;
      }
      // The pending lists survive missed creation events and AgentHarbor restarts.
      const forms = scoped && sessionID ? session.form.list(sessionID) ?? [] : [];
      const permissions = scoped && sessionID ? session.permission.list(sessionID) ?? [] : [];
      const waiting = forms.length + permissions.length;
      let dialog = null;
      if (waiting === 1) {
        const request = forms[0] ?? permissions[0];
        if (request.sessionID === sessionID && typeof request.id === 'string') {
          dialog = forms.length
            ? { kind: 'form', id: request.id, title: request.title, fields: request.fields, question: request.metadata?.kind === 'question' }
            : { kind: 'permission', id: request.id, action: request.action, resources: request.resources, save: request.save };
          if (Buffer.byteLength(JSON.stringify(dialog)) > 8192) dialog = null;
        }
      }
      const status = !scoped ? null : sessionID ? session.status(sessionID) : route.type === 'home' ? 'idle' : null;
      const runtimeState = scoped ? runtime.snapshot(sessionID) : null;
      const activity = waiting || (draftDigest === null && (status === 'idle' || status === 'running')) ? 'waiting' : status === 'running' || runtimeState?.nativeRetry ? 'active'
        : status === 'idle' ? 'idle' : 'unknown';
      let challenge;
      try { challenge = readFileSync(join(dir, 'request'), 'utf8'); } catch { return; }
      const model = scoped ? context.ui.model.current() : null;
      if (selectionChallenge !== challenge || !scoped) {
        selection = scoped ? readSelection(context, focused, model, challenge) : null;
        agent = scoped && draftDigest !== null ? selection?.agent ?? readComposerAgent(context, focused) : null;
        selectionChallenge = scoped ? challenge : undefined;
      }
      const state = { generation, paneId, pid: process.pid, cwd: context.location.directory, route: route.type, sessionID,
        routeEpoch, firstSession, editor: draftDigest === null ? null : { y: focused.y, height: focused.height }, draft: draftDigest, activity, dialog, focused: scoped ? focused?.id ?? null : null, lastUser, receipt, challenge, cursor, turn: sessionID && turn?.sessionID === sessionID ? turn.seq : null,
        selection, agent: draftDigest === null ? null : agent, runtime: runtimeState,
        model: model ? { providerID: model.providerID, modelID: model.modelID, variant: model.variant ?? null } : null };
      const serialized = JSON.stringify(state);
      if (savedCursor !== cursor) {
        write('events.json', JSON.stringify({ generation, events }));
        savedCursor = cursor;
      }
      if (lastState !== serialized || Date.now() - publishedAt >= 3000) {
        publishedAt = Date.now();
        write('snapshot.json', JSON.stringify({ ...state, at: publishedAt }));
        lastState = serialized;
      }
    }
    const sample = () => { try { observe(); } catch { /* An unavailable getter or output directory yields a stale heartbeat. */ } };
    sample();
    const timer = setInterval(sample, 40);
    return () => { clearInterval(timer); for (const unsubscribe of dispose) unsubscribe(); };
  },
};
