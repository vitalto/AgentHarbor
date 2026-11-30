import assert from 'node:assert/strict';

import { renderHook } from '@testing-library/react';
import { test } from 'vitest';

import { useChatRealtimeHandlers } from '@/modules/chat/hooks/useChatRealtimeHandlers';
import type { NormalizedMessage, ProjectSession, ServerEvent, SessionActivity } from '@/shared/types';
import type { SessionStore } from '@/modules/chat/hooks/useSessionStore';

/**
 * The open conversation learns of transcript rows only through the live tail,
 * which a resubscribe restarts at end-of-file. A `session_upserted` for the
 * visible session is the file-watcher's authoritative "the transcript changed"
 * signal, so the handler reconciles against it to recover rows the tail gap
 * dropped — but only when no response is streaming, so it never fights the
 * live stream.
 */

const renderHandlers = () => {
  let listener: ((event: ServerEvent) => void) | null = null;
  const stored: NormalizedMessage[] = [];
  const syncs: string[] = [];
  const activityBySession = new Map<string, SessionActivity>();
  const idled: string[] = [];
  const activityChecks: string[] = [];
  const receipts: unknown[][] = [];

  renderHook(() => useChatRealtimeHandlers({
    isActive: true,
    subscribe: (fn) => {
      listener = fn;
      return () => { listener = null; };
    },
    provider: 'claude',
    selectedSession: { id: 'viewed-session' } as ProjectSession,
    currentSessionId: 'viewed-session',
    setTokenBudget: () => {},
    pendingPermissionRequests: [],
    setPendingPermissionRequests: () => {},
    streamTimerRef: { current: null },
    accumulatedStreamRef: { current: '' },
    lastSeqRef: { current: new Map() },
    statusCheckSentAtRef: { current: new Map() },
    getSessionActivity: (sessionId) => activityBySession.get(sessionId),
    onSessionProcessing: (sessionId, snapshot) => {
      if (sessionId) activityBySession.set(sessionId, {
        statusText: snapshot?.statusText ?? null,
        canInterrupt: snapshot?.canInterrupt ?? true,
        startedAt: 0,
      });
    },
    onAttachmentInputResult: (...args) => { receipts.push(args); },
    onInputRefused: (sessionId: string) => { activityChecks.push(sessionId); },
    onSessionIdle: (sessionId) => { if (sessionId) idled.push(sessionId); },
    requestLatestMessages: async (sessionId) => { syncs.push(sessionId); },
    sessionStore: {
      appendRealtime: (_sessionId: string, msg: NormalizedMessage) => { stored.push(msg); },
      getMessages: () => stored,
      acknowledgeInput: () => {},
      updateStreaming: () => {},
      finalizeStreaming: () => {},
    } as unknown as SessionStore,
  }));

  const dispatch = (event: ServerEvent) => listener?.(event);
  const markResponseInFlight = (sessionId: string) => {
    activityBySession.set(sessionId, { statusText: null, canInterrupt: true, startedAt: 0 });
  };
  const markBackgroundOnly = (sessionId: string) => {
    activityBySession.set(sessionId, { statusText: null, canInterrupt: false, startedAt: 0, background: true });
  };
  return { dispatch, syncs, markResponseInFlight, markBackgroundOnly, activityBySession, idled, activityChecks, receipts };
};

test('a registry-only idle acknowledgement preserves a running terminal turn after switching conversations', () => {
  const { dispatch, activityBySession, idled } = renderHandlers();
  activityBySession.set('viewed-session', { statusText: 'Working', canInterrupt: false, startedAt: 1, terminalOnly: true });
  const ack = { kind: 'chat_subscribed', sessionId: 'viewed-session', isProcessing: false } as ServerEvent;
  dispatch(ack);
  assert.deepEqual(idled, []);
  activityBySession.delete('viewed-session');
  dispatch(ack);
  assert.deepEqual(idled, ['viewed-session']);
});

test('a refused native send rechecks whether the session is idle', () => {
  const { dispatch, markResponseInFlight, activityChecks, idled } = renderHandlers();
  markResponseInFlight('viewed-session');
  dispatch({ kind: 'protocol_error', code: 'INPUT_NOT_SUBMITTED', error: 'Manual draft', sessionId: 'viewed-session' });
  assert.deepEqual(activityChecks, ['viewed-session']);
  assert.deepEqual(idled, [], 'wait for the actual session status before clearing a turn');

  dispatch({ kind: 'chat_subscribed', sessionId: 'viewed-session', activity: 'idle', isProcessing: false });
  assert.deepEqual(idled, ['viewed-session']);
});

test.each(['waiting', 'unknown'])('an OpenCode %s subscription cannot be interrupted', (activity) => {
  const { dispatch, activityBySession, idled } = renderHandlers();
  dispatch({
    kind: 'chat_subscribed',
    sessionId: 'viewed-session',
    isProcessing: activity === 'waiting',
    activity,
    canInterrupt: false,
  });
  assert.equal(activityBySession.get('viewed-session')?.statusText, activity);
  assert.equal(activityBySession.get('viewed-session')?.canInterrupt, false);
  assert.deepEqual(idled, []);
});

const upserted = (sessionId: string): ServerEvent => ({
  id: `event-${Math.random()}`,
  kind: 'session_upserted',
  sessionId,
  provider: 'claude',
  timestamp: '2026-08-21T10:32:10.000Z',
} as unknown as ServerEvent);

test('session_upserted reconciles the visible session when idle', () => {
  const { dispatch, syncs } = renderHandlers();
  dispatch(upserted('viewed-session'));
  assert.deepEqual(syncs, ['viewed-session']);
});

test('session_upserted reconciles the visible session when only background work runs', () => {
  const { dispatch, syncs, markBackgroundOnly } = renderHandlers();
  markBackgroundOnly('viewed-session');
  dispatch(upserted('viewed-session'));
  assert.deepEqual(syncs, ['viewed-session']);
});

test('session_upserted does not reconcile while a response is streaming', () => {
  const { dispatch, syncs, markResponseInFlight } = renderHandlers();
  markResponseInFlight('viewed-session');
  dispatch(upserted('viewed-session'));
  assert.deepEqual(syncs, []);
});

test('session_upserted for another session never reconciles the visible one', () => {
  const { dispatch, syncs } = renderHandlers();
  dispatch(upserted('other-session'));
  assert.deepEqual(syncs, []);
});

test('OpenCode send failures, receipts and subscription recovery carry the exact client input identity', () => {
  const { dispatch, receipts, activityChecks } = renderHandlers();
  const sessionId = 'viewed-session';
  dispatch({ kind: 'protocol_error', code: 'INPUT_NOT_SUBMITTED', error: 'Manual draft', sessionId, clientMessageId: 'refused' });
  dispatch({ kind: 'input_submitted', sessionId, clientMessageId: 'submitted' });
  dispatch({ kind: 'chat_subscribed', sessionId, submittedInputIds: ['recovered'], refusedInputIds: ['missed-refusal'] });
  dispatch({ kind: 'protocol_error', code: 'INPUT_NOT_SUBMITTED', error: 'Native receipt unknown', sessionId,
    clientMessageId: 'uncertain', receiptUncertain: true });
  assert.deepEqual(receipts, [[sessionId, 'refused', false], [sessionId, 'submitted', true], [sessionId, 'recovered', true], [sessionId, 'missed-refusal', false]]);
  assert.deepEqual(activityChecks, [sessionId, sessionId]);
});
