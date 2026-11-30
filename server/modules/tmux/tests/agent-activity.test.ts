import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SUBAGENT_ACTIVE_WINDOW_MS,
  claudeProjectDirectoryName,
  findOpenCodeUnfinishedWork,
  findUnfinishedWork,
} from '@/modules/tmux/agent-activity.js';

const now = 1_000_000_000;
const resting = { activity: 'idle', status: 'idle' } as const;

test('a turn and a background command are unfinished work', () => {
  assert.equal(findUnfinishedWork({ activity: 'busy', status: 'busy' }, null, now), 'turn');
  assert.equal(findUnfinishedWork({ activity: 'idle', status: 'shell' }, null, now), 'background-command');
});

test('an agent waiting for an answer has finished unless its subagent still runs', () => {
  const waiting = { activity: 'waiting', status: 'waiting' } as const;
  assert.equal(findUnfinishedWork(waiting, null, now), null);
  assert.equal(findUnfinishedWork(waiting, now - 10_000, now), 'subagent');
});

test('a subagent counts as running while its transcript is still being written', () => {
  assert.equal(findUnfinishedWork(resting, now - 10_000, now), 'subagent');
  assert.equal(findUnfinishedWork(resting, now - SUBAGENT_ACTIVE_WINDOW_MS, now), null);
});

test('a resting agent without subagents has finished', () => {
  assert.equal(findUnfinishedWork(resting, null, now), null);
});

test('only an idle OpenCode route with current storage and no remaining work counts as finished', () => {
  const runtime = { launchedAt: now - 60_000, nativeRetry: null, execution: null, pending: 0, work: [], overflow: false };
  const restingOpenCode = { runtime, activity: 'idle' as const, emptyComposer: true, timeBusy: now - 200, timeIdle: now - 100,
    appBusy: false, awaitingRetry: false };
  const task = { id: 'one', owner: 'ses_1', title: 'hold', startedAt: now - 100, toolUseId: null };
  const find = (overrides: Partial<Parameters<typeof findOpenCodeUnfinishedWork>[0]> = {}) =>
    findOpenCodeUnfinishedWork({ ...restingOpenCode, ...overrides });
  assert.equal(find(), null);
  assert.equal(find({ runtime: null }), 'unknown');
  assert.equal(find({ activity: 'unknown' }), 'unknown');
  assert.equal(find({ timeBusy: now }), 'turn', 'current native time_busy supersedes a previous idle');
  assert.equal(find({ activity: 'active' }), 'turn');
  assert.equal(find({ activity: 'waiting' }), 'waiting');
  assert.equal(find({ emptyComposer: false }), 'waiting');
  assert.equal(find({ appBusy: true }), 'turn');
  assert.equal(find({ runtime: { ...runtime, pending: 1 } }), 'turn');
  assert.equal(find({ runtime: { ...runtime, nativeRetry: { at: now + 60_000, attempt: 2 } } }), 'api-retry');
  assert.equal(find({ awaitingRetry: true }), 'api-retry');
  assert.equal(find({ runtime: { ...runtime, work: [{ ...task, kind: 'shell' }] } }), 'background-command');
  assert.equal(find({ runtime: { ...runtime, work: [{ ...task, kind: 'subagent' }] } }), 'subagent');
});

test('transcript directories are named after the cwd with every non-alphanumeric character as a dash', () => {
  assert.equal(claudeProjectDirectoryName('D:\\Develop\\SampleProject'), 'D--Develop-SampleProject');
  assert.equal(claudeProjectDirectoryName('/home/alice/sandbox'), '-home-alice-sandbox');
  assert.equal(claudeProjectDirectoryName('D:\\Проект'), 'D--------');
});
