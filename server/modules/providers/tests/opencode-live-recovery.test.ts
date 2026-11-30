import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { openCodeTerminal } from '@/modules/providers/list/opencode/opencode-runtime.provider.js';
import { openCodeSessions } from '@/modules/providers/list/opencode/opencode-sessions.provider.js';
import { openCodeWindows } from '@/modules/tmux/index.js';

test('reopened native generation reads from zero and a bounded ring gap retains authoritative text', async t => {
  const priorDatabase = process.env.DATABASE_PATH;
  const root = await mkdtemp(path.join(os.tmpdir(), 'open-code-live-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(root, 'app.db');
  await initializeDatabase();
  sessionsDb.createAppSession('app', 'opencode', root);
  let gen = 'first';
  let phase = 'start';
  const afters: number[] = [];
  const frames: { id?: string; content?: string; text?: string }[] = [];
  const viewer = { readyState: 1, send(frame: string) { frames.push(JSON.parse(frame)); } };
  t.after(() => {
    openCodeTerminal.unwatch(viewer);
    closeConnection();
    if (priorDatabase === undefined) delete process.env.DATABASE_PATH; else process.env.DATABASE_PATH = priorDatabase;
    return rm(root, { force: true, recursive: true });
  });
  t.mock.method(openCodeWindows, 'listAppIds', async () => phase === 'closed' ? [] : ['app']);
  t.mock.method(openCodeWindows, 'find', async () => ({ appId: 'app', cwd: root, sessionId: null, generation: gen }));
  t.mock.method(openCodeWindows, 'observe', async (holder: Awaited<ReturnType<typeof openCodeWindows.ensure>>, after = 0) => {
    if (phase === 'closed' || holder.generation !== gen) throw Error('replaced');
    holder.sessionId = 'native';
    const cursor = gen === 'first' ? 500 : phase === 'start' ? 8 : phase === 'gap' ? 600 : 601;
    if (gen === 'second') afters.push(after);
    const delta = phase === 'start' ? 'first live part' : 'retained suffix';
    const event = { seq: cursor, type: 'session.text.delta', data: { ordinal: 1, assistantMessageID: gen, delta } };
    return { generation: gen, cursor, activity: 'active', turn: 1, gap: phase === 'gap' && cursor > after,
      lastUser: { id: 'user' }, events: cursor > after ? [event] : [] };
  });
  t.mock.method(openCodeSessions, 'fetchHistory', async () => ({ messages: phase === 'start' ? [] : [
    { id: 'second:1', kind: 'text', role: 'assistant', content: 'complete native text' },
  ] }));
  async function until(predicate: () => boolean) {
    for (let count = 0; count < 60 && !predicate(); count++) await delay(50);
    assert.ok(predicate());
  }
  openCodeTerminal.watch('app', viewer);
  await until(() => frames.some(frame => frame.id === 'first:1'));
  gen = 'second';
  await until(() => afters.length > 0);
  assert.equal(afters[0], 0);
  assert.ok(frames.some(frame => frame.id === 'second:1' && frame.content === 'first live part'));
  phase = 'gap';
  await until(() => frames.some(frame => frame.content === 'complete native text'));
  phase = 'tail';
  await until(() => afters.includes(601));
  assert.ok(!frames.some(frame => frame.content?.includes('retained suffix')));
  const replay: string[] = [];
  const another = { readyState: 1, send(frame: string) { replay.push(frame); } };
  openCodeTerminal.watch('app', another);
  openCodeTerminal.unwatch(another);
  assert.ok(replay.some(frame => JSON.parse(frame).content === 'complete native text'));
  phase = 'closed';
  await until(() => frames.at(-1)?.text === 'unknown');
  await until(() => frames.at(-1)?.text === 'idle');
});
