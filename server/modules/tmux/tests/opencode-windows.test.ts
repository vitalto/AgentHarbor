import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createTmuxService } from '../tmux.service.js';
import { createOpenCodeWindows } from '../index.js';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');

test('terminal binds the submitted native message, retains local edits, and rejects a replaced holder', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-opencode-owner-'));
  const config = path.join(tmp, 'cli.json');
  await fs.writeFile(config, '{ "plugins": ["local-plugin"], // user\n "prompt":{"other":true} }');
  const tmux = createTmuxService({ socketName: 'unused' });
  const pane = { windowId: '@1', windowName: 'arbitrary', paneId: '%1', panePid: 234, cwd: tmp, dead: false, command: '', currentCommand: '', title: 'same' };
  let launched = false;
  const keypresses: string[] = [];
  let tag = '';
  let dir = '';
  let draft = '';
  let lastUser: { id: string; digest: string } | null = null;
  let sessionID: string | null = null;
  let firstSession: string | null = null;
  let mutate: 'draft' | 'tag' | null = null;
  let changeTime = 0;
  let shell = false;
  t.mock.method(tmux, 'capturePane', async () => ['  ┃', '  ┃  '+draft, '  ┃',
    shell ? '  ┃  Shell' : '  ┃  Build · Test model', '  ╹▀▀▀▀', '  footer']);
  const tmuxOptions = new Map<string, string>();
  t.mock.method(tmux, 'listPanes', async () => launched ? [pane] : []);
  t.mock.method(tmux, 'newWindow', async ({ env }: { env: Record<string, string> }) => {
    launched = true;
    const inline = JSON.parse(env.OPENCODE_CLI_CONFIG_CONTENT);
    assert.equal(inline.plugins[0], 'local-plugin');
    assert.ok(inline.plugins[1].startsWith('file:'));
    assert.deepEqual(inline.prompt, { paste: 'full', other: true });
    assert.equal(inline.inlineOnly, 12);
    dir = env.AH_OPENCODE_OBSERVER_DIR;
    tag = path.basename(dir);
    publishing = publish();
    return pane;
  });
  t.mock.method(tmux, 'setWindowOption', async (_id: string, name: string, value: string) => tmuxOptions.set(name, value));
  t.mock.method(tmux, 'readWindowOption', async (_id: string, name: string) => tmuxOptions.get(name) ?? null);
  t.mock.method(tmux, 'pasteText', async (_id: string, text: string) => {
    draft = text;
    changeTime = Date.now();
    if (mutate === 'draft') setTimeout(() => { draft += ' from terminal'; }, 60);
    if (mutate === 'tag') setTimeout(() => { tmuxOptions.clear(); }, 60);
  });
  t.mock.method(tmux, 'sendKeys', async (_id: string, keys: string[]) => {
    keypresses.push(...keys);
    assert.ok(Date.now() - changeTime >= 250, 'native resumed composer settled before Enter');
    firstSession = sessionID = 'ses_one';
    lastUser = { id: 'msg_one', digest: digest(draft) };
    draft = '';
  });
  let timer: ReturnType<typeof setTimeout>;
  let publishing: Promise<void> | undefined;
  let stopped = false;
  async function publish() {
    let challenge = '';
    try { challenge = await fs.readFile(path.join(dir, 'request'), 'utf8'); } catch {}
    const state = { generation: tag, paneId: pane.paneId, pid: 123, cwd: tmp, at: Date.now(), challenge,
      route: sessionID ? 'session' : 'home', sessionID, routeEpoch: sessionID ? 2 : 1,
      firstSession, editor: { y: 1, height: 1 }, draft: digest(draft), activity: 'idle', lastUser, cursor: lastUser ? 1 : 0, receipt: lastUser && { ...lastUser, seq: 1, sessionID } };
    await fs.writeFile(path.join(dir, 'test-temp'), JSON.stringify(state));
    await fs.rename(path.join(dir, 'test-temp'), path.join(dir, 'snapshot.json'));
    if (!stopped) timer = setTimeout(() => { publishing = publish(); }, 15);
  }
  t.after(async () => {
    stopped = true;
    clearTimeout(timer);
    await publishing;
    await fs.rm(tmp, { recursive: true, force: true });
  });
  const native = { executable: '/test/opencode', env: { OPENCODE_CLI_CONFIG_CONTENT: '{"inlineOnly":12}' },
    windowsInterop: false, paths: { config: tmp, database: tmp + '/db', data: tmp, home: tmp, state: tmp, cache: tmp },
    toNativePath: (v: string) => v, toLocalPath: (v: string) => v };
  const opts = { tmux, stateDir: tmp, resolveProfile: async () => native };
  const windows = createOpenCodeWindows(opts);
  const target = { appId: 'one', cwd: tmp, sessionId: null };
  const [a, b] = await Promise.all([windows.ensure(target), windows.ensure(target)]);
  assert.deepEqual(a, b);
  const prompt = 'Привет\n\n\t🙂  ';
  await assert.rejects(windows.send(a, 'bad\u001b[201~'), /control/i);
  const sent = await windows.send(a, 'Привет\r\n\r\t🙂  ');
  assert.equal((lastUser as { digest: string } | null)?.digest, digest(prompt));
  assert.deepEqual([sent.sessionId, sent.messageId], ['ses_one', 'msg_one']);
  assert.equal(a.sessionId, 'ses_one');
  const reopened = await createOpenCodeWindows(opts).find({ ...target, sessionId: sent.sessionId });
  assert.ok(reopened);
  draft = '  ';
  await assert.rejects(windows.send(reopened, 'other'), /draft|composer/i);
  assert.equal(draft, '  ');
  draft = '';
  shell = true;
  await assert.rejects(windows.send(reopened, 'chat text'), /composer|shell/i);
  assert.equal(draft, '');
  shell = false;
  mutate = 'draft';
  await assert.rejects(windows.send(reopened, 'mine'), /draft|composer/i);
  assert.equal(draft, 'mine from terminal');
  draft = '';
  mutate = 'tag';
  await assert.rejects(windows.send(reopened, 'again'), /owner|holder|pane/i);
  assert.deepEqual(keypresses, ['Enter']);
});
