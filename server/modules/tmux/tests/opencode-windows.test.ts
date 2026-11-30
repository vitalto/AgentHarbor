import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createTmuxService } from '../tmux.service.js';
import { createOpenCodeWindows } from '../index.js';
import { withOpenCodeTerminalLaunch } from '../opencode-cli.js';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');

test('strict discovery rejects unreadable ownership on a live OpenCode window', async t => {
  const tmux = createTmuxService({ socketName: 'unused' });
  const primary = { windowId: '@1', windowName: 'fixture', paneId: '%1', panePid: 234, cwd: '/fixture',
    dead: false, command: '', currentCommand: '' };
  let owner: string | null = null;
  t.mock.method(tmux, 'listPanes', async () => [primary, { ...primary, paneId: '%2', panePid: 235 }]);
  t.mock.method(tmux, 'readWindowOption', async () => owner);
  const windows = createOpenCodeWindows({ tmux });

  assert.deepEqual(await windows.listAppIds(true), []);
  owner = JSON.stringify({ appId: 'live-without-session-row', paneId: '%1', panePid: 234, cwd: '/fixture',
    nativeCwd: '/fixture', windowId: '@1', generation: '0ebd996c-ca14-45a6-ba01-10c820adfe10', windows: false, initialSessionId: null });
  assert.deepEqual(await windows.listAppIds(true), ['live-without-session-row']);

  for (const invalid of ['{', '{}']) {
    owner = invalid;
    await assert.rejects(windows.listAppIds(true));
    assert.deepEqual(await windows.listAppIds(), []);
  }
});

test('terminal binds the submitted native message, retains local edits, and rejects a replaced holder', {
  skip: process.platform === 'win32',
}, async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-opencode-owner-'));
  const executable = path.join(tmp, "OpenCode fixture's executable");
  const privateValue = "fixture's literal $HOME and newline\nтест";
  await fs.writeFile(executable, '#!/bin/sh\nprintf "%s\\000%s\\000%s" "$OPENCODE_CLI_CONFIG_CONTENT" "$AH_OPENCODE_OBSERVER_DIR" "$OPENCODE_CONFIG_CONTENT"\n', { mode: 0o700 });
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
  let launchDirectory = '';
  t.mock.method(tmux, 'capturePane', async () => ['  ┃', '  ┃  '+draft, '  ┃',
    shell ? '  ┃  Shell' : '  ┃  Build · Test model', '  ╹▀▀▀▀', '  footer']);
  const tmuxOptions = new Map<string, string>();
  t.mock.method(tmux, 'listPanes', async () => launched ? [pane] : []);
  t.mock.method(tmux, 'newWindow', async ({ command, env }: { command: string; env?: Record<string, string> }) => {
    assert.equal(env, undefined);
    assert.ok(!command.includes('fixture'));
    const launcher = /^exec '\/bin\/sh' '([^']+)'$/.exec(command)?.[1] ?? '';
    assert.ok(launcher);
    launchDirectory = path.dirname(launcher);
    const identity = await fs.lstat(launchDirectory);
    assert.equal((await fs.stat(launcher)).mode & 0o777, 0o600);
    const [configContent, directory, environmentValue] = execFileSync('/bin/sh', ['-c', command], { encoding: 'utf8' }).split('\0');
    await assert.rejects(fs.stat(launcher), { code: 'ENOENT' });
    const remaining = await fs.lstat(launchDirectory);
    assert.equal(remaining.ino, identity.ino);
    assert.equal(remaining.mode & 0o777, 0o700);
    assert.equal(environmentValue, privateValue);
    launched = true;
    const inline = JSON.parse(configContent);
    assert.equal(inline.plugins[0], 'local-plugin');
    assert.ok(inline.plugins[1].startsWith('file:'));
    assert.deepEqual(inline.prompt, { paste: 'full', other: true });
    assert.equal(inline.inlineOnly, 12);
    dir = directory;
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
  const native = { executable, env: { OPENCODE_CLI_CONFIG_CONTENT: '{"inlineOnly":12}', OPENCODE_CONFIG_CONTENT: privateValue },
    windowsInterop: false, paths: { config: tmp, database: tmp + '/db', data: tmp, home: tmp, state: tmp, cache: tmp },
    toNativePath: (v: string) => v, toLocalPath: (v: string) => v };
  const opts = { tmux, stateDir: tmp, resolveProfile: async () => native };
  const windows = createOpenCodeWindows(opts);
  const target = { appId: 'one', cwd: tmp, sessionId: null };
  const [a, b] = await Promise.all([windows.ensure(target), windows.ensure(target)]);
  assert.ok(launchDirectory);
  await assert.rejects(fs.lstat(launchDirectory), { code: 'ENOENT' });
  assert.deepEqual(a, b);
  const prompt = 'Привет\n\n\t🙂  ';
  await assert.rejects(windows.send(a, 'bad\u001b[201~'), /control/i);
  await assert.rejects(windows.send(a, 'must not reach the wrong model', undefined, undefined, { model: 'missing/model' }), /model|selection/i);
  assert.equal(draft, '');
  assert.deepEqual(keypresses, []);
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

test('OpenCode failed launch cleanup leaves a replaced directory and its unrelated file untouched', {
  skip: process.platform === 'win32',
}, async (t) => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'ah-opencode-cleanup-test-'));
  const unrelated = path.join(fixture, 'launch');
  await fs.writeFile(unrelated, 'unrelated');
  let launcherDir = '';
  let ownedDir = '';
  t.after(async () => {
    if (launcherDir) await fs.unlink(launcherDir).catch(() => undefined);
    if (ownedDir) await fs.rm(ownedDir, { recursive: true, force: true });
    await fs.rm(fixture, { recursive: true, force: true });
  });
  await assert.rejects(withOpenCodeTerminalLaunch(['/bin/true'], {}, async (command) => {
    const launcher = /^exec '\/bin\/sh' '([^']+)'$/.exec(command)?.[1] ?? '';
    assert.ok(launcher);
    launcherDir = path.dirname(launcher);
    ownedDir = launcherDir + '-fixture';
    await fs.rename(launcherDir, ownedDir);
    await fs.symlink(fixture, launcherDir);
    throw Error('fixture launch failure');
  }), { message: 'OpenCode could not launch the terminal.' });
  assert.equal(await fs.readFile(unrelated, 'utf8'), 'unrelated');
  assert.equal((await fs.lstat(launcherDir)).isSymbolicLink(), true);
});
