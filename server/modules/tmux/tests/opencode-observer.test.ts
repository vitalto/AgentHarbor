import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

test('observer publishes bounded route-scoped events, private receipts and an exclusive generation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-observer-'));
  const oldPane = process.env.TMUX_PANE;
  const oldDir = process.env.AH_OPENCODE_OBSERVER_DIR;
  let dispose: (() => void) | undefined;
  try {
    process.env.TMUX_PANE = '%19';
    process.env.AH_OPENCODE_OBSERVER_DIR = dir;
    const handlers = new Map<string, (event: { data: object }) => void>();
    const route: { type: string; sessionID?: string } = { type: 'home' };
    const user = { id: 'msg_1', type: 'user', text: 'private fixture 🦔', files: [{ source: { type: 'uri', uri: 'file:///test.png' }, data: 'private-base64' }] };
    const context = {
      renderer: { currentFocusedRenderable: { id: 'textarea-12', plainText: user.text, y: 10, height: 2 } },
      location: { directory: dir }, ui: { router: { current: () => route }, model: { current: () => null } },
      data: {
        on: (key: string, handle: (e: { data: object }) => void) => {
          handlers.set(key, handle);
          return () => handlers.delete(key);
        },
        session: { message: { list: () => [user] }, form: { list: () => [{ id: 'current-form', sessionID: 'ses_1', title: 'Questions', fields: [] }] }, permission: { list: () => [] }, status: () => 'idle' },
      },
    };
    await fs.writeFile(path.join(dir, 'request'), '');
    const { default: plugin } = await import(new URL('../../../../bin/agentharbor-opencode-tui-observer/tui.js', import.meta.url).href);
    dispose = plugin.setup(context);
    assert.equal(plugin.setup(context), undefined, 'an inherited configuration cannot replace this writer');
    const emit = (type: string, data: object) => handlers.get(type)!({ data });
    emit('session.created', { sessionID: 'ses_1' });
    emit('session.inbox.enqueued', { sessionID: 'ses_1', inboxID: user.id, item: { type: 'user', payload: { text: user.text, files: user.files } } });
    const acceptedFiles = user.files;
    user.files = [];
    route.type = 'session';
    route.sessionID = 'ses_1';
    emit('session.text.delta', { sessionID: 'foreign', delta: 'foreign text' });
    for (let i = 0; i < 350; i++) emit('session.text.delta', { sessionID: 'ses_1', assistantMessageID: 'msg_2', ordinal: 1, delta: 'x'.repeat(800) });
    emit('session.tool.success', { sessionID: 'ses_1', id: 'tool', content: 'z'.repeat(250_000) });
    await delay(100);
    user.files = acceptedFiles;
    const nonce = randomUUID();
    await fs.writeFile(path.join(dir, 'request'), nonce);
    const end = Date.now() + 2000;
    let state;
    do {
      state = JSON.parse(await fs.readFile(path.join(dir, 'snapshot.json'), 'utf8'));
      if (state.challenge === nonce) break;
      await delay(10);
    } while (Date.now() < end);
    assert.equal(state.challenge, nonce);
    assert.equal(state.firstSession, 'ses_1');
    assert.equal(state.dialog?.id, 'current-form', 'a reconnected observer resolves the pending native form from live state');
    assert.equal(state.receipt.id, user.id);
    assert.equal(state.lastUser.digest, state.receipt.digest);
    assert.notEqual(state.draft, state.receipt.digest, 'a file receipt cannot match a manually typed marker');
    assert.ok(!JSON.stringify(state).includes('private-base64'));
    assert.ok(!JSON.stringify(state).includes(user.text));
    const log = await fs.readFile(path.join(dir, 'events.json'), 'utf8');
    assert.ok(Buffer.byteLength(log) < 256 * 1024);
    assert.ok(!log.includes('foreign text') && !log.includes(user.text));
    const { events } = JSON.parse(log);
    assert.ok(events[0].seq > 1);
    assert.equal(events.at(-1).data.truncated, true);
    assert.equal(events.at(-1).data.id, 'tool');
    route.sessionID = 'ses_foreign';
    emit('session.text.delta', { sessionID: 'ses_foreign', delta: 'other owned account content' });
    const switched = randomUUID();
    await fs.writeFile(path.join(dir, 'request'), switched);
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      state = JSON.parse(await fs.readFile(path.join(dir, 'snapshot.json'), 'utf8'));
      if (state.challenge === switched) break;
      await delay(10);
    }
    assert.equal(state.sessionID, 'ses_foreign', 'the current route still signals a switch');
    assert.equal(state.draft, null, 'a foreign composer stays private');
    assert.ok(!(await fs.readFile(path.join(dir, 'events.json'), 'utf8')).includes('other owned account content'));
  } finally {
    dispose?.();
    if (oldPane === undefined) delete process.env.TMUX_PANE;
    else process.env.TMUX_PANE = oldPane;
    if (oldDir === undefined) delete process.env.AH_OPENCODE_OBSERVER_DIR;
    else process.env.AH_OPENCODE_OBSERVER_DIR = oldDir;
    await fs.rm(dir, { recursive: true, force: true });
  }
});
