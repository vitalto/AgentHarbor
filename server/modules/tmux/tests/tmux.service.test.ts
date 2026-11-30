import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { createTmuxService } from '@/modules/tmux/tmux.service.js';

const tmux = createTmuxService({ socketName: `ah-test-${process.pid}`, session: 't' });

async function waitForScreen(paneId: string, predicate: (screen: string) => boolean): Promise<string> {
  let screen = '';
  for (let attempt = 0; attempt < 50; attempt += 1) {
    screen = (await tmux.capturePane(paneId)).join('\n');
    if (predicate(screen)) {
      return screen;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return screen;
}

test('tmux adapter round-trips windows, pasted text and keys', async (t) => {
  await tmux.startDetachedSession(os.tmpdir());
  t.after(() => tmux.killServer());

  assert.equal(await tmux.hasSession(), true);

  const pane = await tmux.newWindow({ cwd: os.tmpdir(), name: 'agent', command: 'cat', env: { AH_TEST: '1' } });
  assert.match(pane.paneId, /^%\d+$/);
  assert.equal(pane.windowName, 'agent');

  const tricky = 'say "quotes" $HOME `tick` юникод\nline2';
  await tmux.pasteText(pane.paneId, tricky);
  await tmux.sendKeys(pane.paneId, ['Enter']);
  const screen = await waitForScreen(pane.paneId, (text) => text.includes('line2'));
  assert.ok(screen.includes('say "quotes" $HOME `tick` юникод'), screen);
  assert.ok(screen.includes('line2'), screen);

  const panes = await tmux.listPanes();
  assert.ok(panes.some((candidate) => candidate.paneId === pane.paneId && candidate.windowName === 'agent'));

  await tmux.killWindow(pane.windowId);
  const remaining = await tmux.listPanes();
  assert.ok(!remaining.some((candidate) => candidate.paneId === pane.paneId));
});

test('without a UTF-8 locale (a bare service or CI) fields and non-ASCII paths still come back intact', async (t) => {
  const localeVariables = ['LANG', 'LC_ALL', 'LC_CTYPE'];
  const savedLocale = Object.fromEntries(localeVariables.map((name) => [name, process.env[name]]));
  for (const name of localeVariables) {
    delete process.env[name];
  }
  const cyrillicDirectory = mkdtempSync(path.join(os.tmpdir(), 'папка-'));
  t.after(async () => {
    await tmux.killServer();
    rmSync(cyrillicDirectory, { recursive: true, force: true });
    for (const name of localeVariables) {
      if (savedLocale[name] !== undefined) {
        process.env[name] = savedLocale[name];
      }
    }
  });

  await tmux.startDetachedSession(cyrillicDirectory);
  const pane = await tmux.newWindow({ cwd: cyrillicDirectory, name: 'agent', command: 'cat' });
  assert.equal(pane.windowName, 'agent');
  // Until the command has started, tmux reports the client's own directory as the pane's.
  let paneCwd = '';
  for (let attempt = 0; attempt < 30 && paneCwd !== cyrillicDirectory; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    paneCwd = (await tmux.listPanes()).find((candidate) => candidate.paneId === pane.paneId)?.cwd ?? '';
  }
  assert.equal(paneCwd, cyrillicDirectory);
});

test('a window a small client left behind is restored to the default size once nobody shows it', async (t) => {
  await tmux.startDetachedSession(os.tmpdir());
  t.after(() => tmux.killServer());
  const pane = await tmux.newWindow({ cwd: os.tmpdir(), name: 'agent', command: 'cat' });
  const run = (args: string[]) => promisify(execFile)('tmux', [...tmux.socketArgs(), ...args]);
  const windowSize = async () => (await run(['display-message', '-p', '-t', pane.windowId, '#{window_width}x#{window_height}'])).stdout.trim();
  await run(['set-option', '-g', 'default-size', '100x30']);

  await run(['resize-window', '-t', pane.windowId, '-x', '45', '-y', '17']);
  assert.equal(await tmux.restoreShrunkWindow(pane.windowId), true);
  assert.equal(await windowSize(), '100x30');
  const windowSizeOption = (await run(['show-options', '-wv', '-t', pane.windowId, 'window-size'])).stdout.trim();
  assert.equal(windowSizeOption, '', 'the window follows its viewers again');

  assert.equal(await tmux.restoreShrunkWindow(pane.windowId), false, 'a window at the default size is left alone');
});

test('hasSession is false when the server is not running', async () => {
  const missing = createTmuxService({ socketName: `ah-missing-${process.pid}`, session: 'nope' });
  assert.equal(await missing.hasSession(), false);
  assert.deepEqual(await missing.listPanes(), []);
});

test('tmux window launch errors discard subprocess output containing private environment values', {
  skip: process.platform === 'win32',
}, async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'ah-tmux-private-env-'));
  const previousPath = process.env.PATH;
  process.env.PATH = directory + path.delimiter + previousPath;
  t.after(() => {
    process.env.PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });
  const executable = path.join(directory, 'tmux');
  const window = { cwd: directory, name: 'login', command: 'opencode', env: { OPENCODE_CONFIG_CONTENT: 'fixture-private-value' } };
  for (const body of [
    'printf "%s\\n" "$@" >&2\nexit 1',
    'printf "%s\\n" "$@" | grep "^OPENCODE_CONFIG_CONTENT="',
  ]) {
    writeFileSync(executable, '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
    await assert.rejects(tmux.newWindow(window), { message: 'tmux could not open the terminal window.' });
  }
  await assert.rejects(tmux.newWindow({ ...window, env: { OPENCODE_CONFIG_CONTENT: 'fixture-private-value\0' } }), {
    message: 'tmux could not open the terminal window.',
  });
});

test('inside tmux, commands address the server named by $TMUX explicitly', () => {
  const previousTmux = process.env.TMUX;
  process.env.TMUX = '/tmp/tmux-1000/default,1234,0';
  try {
    assert.deepEqual(createTmuxService().socketArgs(), ['-S', '/tmp/tmux-1000/default']);
    assert.deepEqual(createTmuxService({ socketName: 'x' }).socketArgs(), ['-L', 'x']);
  } finally {
    if (previousTmux === undefined) delete process.env.TMUX; else process.env.TMUX = previousTmux;
  }
});
