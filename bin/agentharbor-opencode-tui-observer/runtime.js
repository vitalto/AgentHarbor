const maximumTasks = 20;

const timestamp = (value) => Number.isSafeInteger(value) && value > 0 ? value : null;
const label = (value) => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 160) : '';

function safeFailure(error) {
  if (typeof error?.type !== 'string' || !/^[a-z][a-z.-]{0,80}$/.test(error.type)) return null;
  return {
    type: error.type,
    ...(Number.isInteger(error.status) && error.status >= 100 && error.status <= 599 && { status: error.status }),
    ...(timestamp(error.retryAfterMs) && { retryAfterMs: error.retryAfterMs }),
  };
}

function modelChoice(model) {
  return typeof model?.providerID === 'string' && typeof (model.modelID ?? model.id) === 'string'
    ? { providerID: model.providerID, modelID: model.modelID ?? model.id,
      variant: !model.variant || model.variant === 'default' ? null : model.variant }
    : null;
}

// Used by the TUI observer to retain native runtime state past ring rollover without copying provider errors or prompts.
export function trackRuntime(context) {
  const launchedAt = Date.now();
  let nativeRetry = null;
  let execution = null;
  let executionSerial = 0;
  let currentModel = null;
  let currentAgent = null;

  return {
    event(type, event, sessionID) {
      const { data } = event;
      switch (type) {
        case 'session.execution.started':
          nativeRetry = null;
          execution = null;
          currentModel = null;
          currentAgent = null;
          break;
        case 'session.step.started':
          nativeRetry = null;
          currentModel = modelChoice(data.model) ?? currentModel;
          currentAgent = typeof data.agent === 'string' ? data.agent : currentAgent;
          break;
        case 'session.retry.scheduled':
          if (Number.isSafeInteger(data.attempt) && timestamp(data.at)) nativeRetry = { attempt: data.attempt, at: data.at };
          return { sessionID, assistantMessageID: data.assistantMessageID, ...nativeRetry, error: safeFailure(data.error) };
        case 'session.execution.succeeded':
        case 'session.execution.failed':
        case 'session.execution.interrupted': {
          nativeRetry = null;
          const outcome = type.slice('session.execution.'.length);
          const failure = outcome === 'failed' ? safeFailure(data.error) : null;
          const userId = context.data.session.message.list(sessionID).findLast((message) => message.type === 'user')?.id ?? null;
          execution = { outcome, at: timestamp(event.created), seq: ++executionSerial, userId, model: currentModel, agent: currentAgent, failure };
          if (outcome === 'failed') return { sessionID, error: failure };
          break;
        }
      }
      return data;
    },

    snapshot(sessionID) {
      if (!sessionID) return { launchedAt, pending: 0, work: [], overflow: false, nativeRetry: null, execution: null };
      const { session, shell, job } = context.data;
      if (!session.pending?.list || !session.family || !shell?.listBySession || !job?.list) return null;
      const family = [...new Set([sessionID, ...session.family(sessionID)])];
      const work = new Map();
      let pending = 0;
      for (const owner of family) {
        pending += session.pending.list(owner).length;
        for (const item of shell.listBySession(owner)) {
          if (item.status === 'running' && typeof item.id === 'string') {
            work.set(item.id, { id: item.id, kind: 'shell', owner, title: label(item.command),
              startedAt: timestamp(item.time?.started), toolUseId: item.metadata?.callID ?? null });
          }
        }
        for (const item of job.list(owner)) {
          if (item.status !== 'running' || typeof item.id !== 'string') continue;
          if (item.kind === 'subagent' && typeof item.childSessionID === 'string') {
            work.set(item.childSessionID, { id: item.childSessionID, kind: 'subagent', owner: item.sessionID,
              title: label(`${item.agent ?? ''}: ${item.description ?? item.title ?? ''}`),
              startedAt: timestamp(item.time?.started), toolUseId: null });
          } else if (!work.has(item.id)) {
            work.set(item.id, { id: item.id, kind: item.kind === 'shell' ? 'shell' : 'script', owner: item.sessionID,
              title: label(item.title), startedAt: timestamp(item.time?.started), toolUseId: null });
          }
        }
      }
      // The session family also includes directly started child turns with no matching background job.
      for (const id of family) {
        if (id === sessionID || work.has(id) || session.status(id) !== 'running' &&
          !(session.form.list(id)?.length || session.permission.list(id)?.length)) continue;
        const child = session.get(id);
        work.set(id, { id, kind: 'subagent', owner: child?.parentID ?? sessionID, title: '', startedAt: null, toolUseId: null });
      }
      return { launchedAt, pending, work: [...work.values()].slice(0, maximumTasks), overflow: work.size > maximumTasks,
        nativeRetry, execution };
    },
  };
}
