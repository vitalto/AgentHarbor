import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { sessionsDb } from '@/modules/database/index.js';
import { codexRuntime, runCodexTmuxTurn, steerCodexTurn } from '@/modules/providers/list/codex/codex-runtime.provider.js';
import { CodexSessionsProvider } from '@/modules/providers/list/codex/codex-sessions.provider.js';
import { tmuxService } from '@/modules/tmux/index.js';
import type { AnyRecord, ProviderRuntimeContext } from '@/shared/index.js';

const nativeId = '01999999-abcd-7123-9876-123456789abc';
const appId = 'app-session';
const event = (type: string, payload: AnyRecord) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n';

test('a working Codex pane can be interrupted without a registered chat turn', async (t) => {
  const title = nativeId.slice(0, 29) + '...';
  const pane = { windowName: 'codex-' + appId, windowId: '@1', paneId: '%1', dead: false, title };
  t.mock.method(sessionsDb, 'getSessionById', () => ({ provider: 'codex', provider_session_id: nativeId }));
  t.mock.method(tmuxService, 'listPanes', async () => [pane]);
  t.mock.method(tmuxService, 'readWindowOption', async () => pane.paneId);
  let working = true;
  let currentTitle = '01999999-1234-7456-9876-123456789abc';
  t.mock.method(tmuxService, 'inspectPane', async () => ({
    title: currentTitle, dead: false, cursorVisible: true, cursorX: 2, cursorY: 1,
    lines: [working ? '• Working (1s • esc to interrupt)' : 'Press esc to interrupt at any time.', '›'],
  }));
  const escape = t.mock.method(tmuxService, 'sendKeys', async (paneId: string, keys: string[], literal?: boolean, expectedTitle?: string) => {
    assert.equal(paneId, pane.paneId);
    assert.deepEqual(keys, ['Escape']);
    assert.equal(literal, false);
    assert.equal(expectedTitle, title);
    working = false;
  });

  assert.equal(await codexRuntime.abort(appId), false);
  currentTitle = title;
  assert.deepEqual(await Promise.all([codexRuntime.abort(appId), codexRuntime.abort(appId)]), [true, true]);
  assert.equal(await codexRuntime.abort(appId), false);
  assert.equal(escape.mock.callCount(), 1);
});

for (const scenario of ['new', 'resume', 'interrupt', 'interrupt Windows Codex via WSL', 'cancel before send', 'draft', 'switched', 'timeout', 'slow completion', 'active hook']) {
  const description = scenario === 'resume' ? 'a busy image follow-up leaves the composer ready for the next turn' : scenario;
  test('Codex TUI transport: ' + description, async (t) => {
    const windowsInterop = scenario === 'interrupt Windows Codex via WSL';
    const interrupt = scenario === 'interrupt' || windowsInterop;
    const home = await mkdtemp(path.join(os.tmpdir(), 'ah-codex-'));
    const originalHome = process.env.AH_CODEX_HOME;
    const originalCommand = process.env.AH_CODEX_CMD;
    const originalStateDir = process.env.AH_STATE_DIR;
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    process.env.AH_CODEX_HOME = home;
    process.env.AH_CODEX_CMD = windowsInterop ? 'codex.exe' : 'codex';
    process.env.AH_STATE_DIR = home;
    if (windowsInterop) Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'linux' });
    t.after(async () => {
      if (originalHome === undefined) delete process.env.AH_CODEX_HOME;
      else process.env.AH_CODEX_HOME = originalHome;
      if (originalCommand === undefined) delete process.env.AH_CODEX_CMD;
      else process.env.AH_CODEX_CMD = originalCommand;
      if (originalStateDir === undefined) delete process.env.AH_STATE_DIR;
      else process.env.AH_STATE_DIR = originalStateDir;
      if (windowsInterop) Object.defineProperty(process, 'platform', originalPlatform);
      await rm(home, { recursive: true, force: true });
    });
    const date = new Date(parseInt(nativeId.slice(0, 13).replace('-', ''), 16)).toISOString().slice(0, 10).split('-');
    const file = path.join(home, 'sessions', ...date, 'rollout-date-' + nativeId + '.jsonl');
    await mkdir(path.dirname(file), { recursive: true });
    await mkdir(path.join(home, 'thread-writer-locks'));
    await writeFile(path.join(home, 'thread-writer-locks', nativeId + '.lock'), '');
    const session = { provider: 'codex', provider_session_id: scenario === 'new' ? null : nativeId, project_path: home,
      model: null, effort: null, jsonl_path: scenario === 'new' ? null : file };
    if (session.jsonl_path) await writeFile(file, event('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'old reply' }] }));
    t.mock.method(sessionsDb, 'getSessionById', () => session);
    t.mock.method(sessionsDb, 'createSession', () => { session.jsonl_path = file; return appId; });
    t.mock.method(sessionsDb, 'assignProviderSessionId', (id: string, native: string) => {
      assert.equal(id, appId);
      session.provider_session_id = native;
    });
    const pane = { windowName: 'codex-' + appId, windowId: '@1', paneId: '%1', dead: false, command: 'codex' };
    t.mock.method(tmuxService, 'listPanes', async () => [pane]);
    t.mock.method(tmuxService, 'readWindowOption', async (_id: string, name: string) =>
      name === '@agentharbor-codex-pane' ? pane.paneId : '["default","default"]');
    let draft = scenario === 'draft' ? 'already typed\nwith another line' : '';
    let captionPastedAt = -Infinity;
    let working = false;
    let waitingForCompletion = false;
    const timeout = scenario === 'timeout';
    const activeHook = scenario === 'active hook';
    const slowCompletion = scenario === 'slow completion' || activeHook;
    const writeHook = async (turnId: string) => {
      const statusDir = path.join(home, 'codex-turn-status');
      await mkdir(statusDir, { recursive: true });
      await writeFile(path.join(statusDir, `${createHash('sha256').update(appId).digest('hex')}.json`),
        JSON.stringify({ sessionId: nativeId, turnId, event: 'UserPromptSubmit' }));
    };
    if (timeout) await writeHook('previous-turn');
    const simulateSilence = timeout || slowCompletion;
    const warn = simulateSilence ? t.mock.method(console, 'warn', (..._args: unknown[]) => {}) : undefined;
    const now = Date.now;
    let clockOffset = 0;
    if (simulateSilence) t.mock.method(Date, 'now', () => now() + clockOffset);
    const finishTurn = async () => {
      await appendFile(file, event('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'new reply' }] })
        + event('event_msg', { type: 'task_complete', turn_id: 'turn' }));
      working = false;
    };
    const title = scenario === 'switched' ? '01999999-1234-7456-9876-123456789abc' : nativeId.slice(0, 29) + '...';
    t.mock.method(tmuxService, 'inspectPane', async () => {
      if (waitingForCompletion) {
        if (slowCompletion) {
          if (clockOffset === 0) clockOffset = 40 * 60_000;
          else {
            waitingForCompletion = false;
            await finishTurn();
          }
          return { title, dead: false, cursorVisible: true, cursorX: 2, cursorY: 0, lines: ['›'] };
        }
        clockOffset = 21_000;
        return { title, dead: false, cursorVisible: false, cursorX: 2, cursorY: 1,
          lines: ['• Working (1s • esc to interrupt)', '› private draft'] };
      }
      const draftLines = draft.split('\n');
      const [firstLine, ...continuation] = draftLines;
      return {
        title, dead: false, cursorVisible: true, cursorX: 2 + draftLines.at(-1)!.length, cursorY: draftLines.length,
        lines: [working ? '• Working (1s • esc to interrupt)' : '',
          draft ? '› ' + firstLine : '› \x1b[2mAsk anything\x1b[0m', ...continuation.map((line) => '  ' + line), '', '  ? for shortcuts'],
      };
    });
    const pasted: string[] = [];
    const submittedDrafts: string[] = [];
    const keys: string[] = [];
    const command = 'line one\nline two';
    const windowsEscape = '\x1b[27;1;27;1;0;1_\x1b[27;1;27;0;0;1_';
    let acknowledgeSubmit!: () => void;
    const submitted = new Promise<void>((resolve) => { acknowledgeSubmit = resolve; });
    t.mock.method(tmuxService, 'pasteText', async (id: string, text: string) => {
      assert.equal(id, pane.paneId);
      if (windowsInterop && text === windowsEscape) {
        keys.push('Escape');
        working = false;
        return;
      }
      pasted.push(text);
      draft += windowsInterop ? command : text.endsWith('.png') ? '[Image #1]' : text;
      if (text === 'follow-up caption') captionPastedAt = performance.now();
    });
    t.mock.method(tmuxService, 'sendKeys', async (id: string, input: string[]) => {
      assert.equal(id, pane.paneId);
      const action = input.at(-1)!;
      assert.deepEqual(input, action === 'Enter' ? ['End', 'Enter'] : [action]);
      keys.push(action);
      if (action === 'C-c') {
        assert.ok(draft);
        draft = '';
        return;
      }
      if (action === 'Escape') {
        if (!windowsInterop) working = false;
        return;
      }
      // While Codex is finishing a paste burst, Enter inserts a newline and the current turn can still finish.
      if (performance.now() - captionPastedAt < 120) draft += '\n';
      else {
        submittedDrafts.push(draft);
        draft = '';
      }
      if (!working) {
        if (!timeout && !activeHook) await appendFile(file, event('event_msg', { type: 'task_started', turn_id: 'turn' }));
        working = true;
        acknowledgeSubmit();
      }
      if ((interrupt || scenario === 'resume') && keys.length === 1) return;
      if (timeout) {
        await appendFile(file, '{"private":"unfinished');
      }
      if (activeHook) await writeHook('turn');
      if (timeout || slowCompletion) return;
      await finishTurn();
    });

    const messages: AnyRecord[] = [];
    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => session.provider_session_id, resolveResumeModel: async () => 'default',
      normalizeMessage: (raw, id) => new CodexSessionsProvider().normalizeMessage(raw, id),
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default' }), isProviderInstalled: async () => true,
    };
    const attachments = windowsInterop ? {} : { images: [{ path: 'one.png' }], files: [{ path: 'notes.txt' }] };
    const run = runCodexTmuxTurn(command, { sessionId: appId, ...attachments,
      onInputSubmitted: () => { waitingForCompletion = simulateSilence; },
    }, {
      isWebSocketWriter: true, send: (msg) => messages.push(msg as AnyRecord),
    }, context);
    if (scenario === 'resume') {
      assert.equal(await steerCodexTurn(appId, 'follow-up caption', { images: [{ path: 'follow-up.png' }] }), true);
    }
    if (interrupt) {
      await submitted;
      assert.equal(working, true);
      assert.equal(await codexRuntime.abort(appId), true);
    }
    if (scenario === 'cancel before send') {
      assert.equal(await codexRuntime.abort(appId), true);
      await run;
      assert.deepEqual(pasted, []);
      assert.equal(messages.at(-1)?.aborted, true);
      return;
    }
    await run;
    if (slowCompletion) {
      assert.deepEqual(messages.filter((msg) => msg.kind === 'text').map((msg) => msg.content), ['new reply']);
      assert.equal(messages.at(-1)?.success, true);
      assert.equal(warn!.mock.callCount(), 0);
      return;
    }
    if (timeout) {
      assert.equal(messages.at(-1)?.success, false);
      assert.equal(warn!.mock.callCount(), 1);
      const [label, diagnostic] = warn!.mock.calls[0]?.arguments ?? [];
      assert.equal(label, '[AgentHarbor] Codex turn completion timeout');
      const details = JSON.parse(String(diagnostic));
      assert.equal(details.sessionId, appId);
      assert.equal(details.providerSessionId, nativeId);
      assert.equal(details.turnId, null);
      assert.equal(details.silenceLimitMs, 20_000);
      assert.equal(details.terminal.activity, 'unknown');
      assert.equal(details.terminal.cursorVisible, false);
      assert.equal(details.terminal.interruptHintRow, 0);
      assert.equal(details.transcript.readErrorCode, null);
      assert.equal(details.transcript.pendingBytes, Buffer.byteLength('{"private":"unfinished'));
      assert.doesNotMatch(String(diagnostic), /private|notes\.txt|line one/);
      return;
    }
    if (scenario === 'switched') {
      assert.deepEqual(pasted, []);
      assert.equal(messages.at(-1)?.success, false);
      return;
    }
    assert.equal(session.provider_session_id, nativeId);
    if (!windowsInterop) {
      assert.deepEqual(pasted.slice(0, 1), ['one.png']);
      assert.match(pasted[1], /line one\nline two/);
      assert.match(pasted[1], /notes\.txt/);
    }
    if (interrupt) {
      assert.deepEqual(keys, ['Enter', 'Escape']);
      assert.equal(working, false, 'the terminal turn should stop after Escape');
    } else {
      assert.deepEqual(keys, scenario === 'resume' ? ['Enter', 'Enter'] : scenario === 'draft' ? ['C-c', 'Enter'] : ['Enter']);
      if (scenario === 'draft') assert.deepEqual(submittedDrafts, ['[Image #1]' + pasted[1]]);
      assert.deepEqual(messages.filter((msg) => msg.kind === 'text').map((msg) => msg.content), ['new reply']);
      assert.equal(messages.at(-1)?.success, true);
    }
    assert.equal(await steerCodexTurn(appId, 'after completion', {}), false);
    if (scenario === 'resume') {
      const nextMessages: AnyRecord[] = [];
      await runCodexTmuxTurn('fixed?', { sessionId: appId }, {
        isWebSocketWriter: true, send: (msg) => nextMessages.push(msg as AnyRecord),
      }, context);
      assert.deepEqual(nextMessages.filter((msg) => msg.kind === 'error').map((msg) => msg.content), []);
      assert.equal(nextMessages.at(-1)?.success, true);
      assert.deepEqual(pasted.slice(2), ['follow-up.png', 'follow-up caption', 'fixed?']);
      assert.deepEqual(submittedDrafts.slice(1), ['[Image #1]follow-up caption', 'fixed?']);
    }
  });
}
