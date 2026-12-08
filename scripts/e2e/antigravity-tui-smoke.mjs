#!/usr/bin/env node
// Live smoke test for Antigravity CLI (`agy` / Windows `agy.exe` from WSL) in an isolated tmux socket.
// Usage (in WSL):
//   AH_ANTIGRAVITY_CMD=/mnt/c/Users/<you>/AppData/Local/agy/bin/agy.exe \
//   AH_ANTIGRAVITY_HOME=/mnt/c/Users/<you>/.gemini/antigravity-cli \
//   node scripts/e2e/antigravity-tui-smoke.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const executable = process.env.AH_ANTIGRAVITY_CMD || '/mnt/c/Users/vital/AppData/Local/agy/bin/agy.exe';
const agyHome = process.env.AH_ANTIGRAVITY_HOME || '/mnt/c/Users/vital/.gemini/antigravity-cli';
const windowsInterop = process.platform === 'linux' && /\.exe$/i.test(executable);
const socket = `ah-agy-smoke-${randomUUID().slice(0, 8)}`;

// Put temp state on /mnt/c when testing Windows agy.exe so Windows node.exe can read/write it.
const baseTemp = windowsInterop ? '/mnt/c/Users/vital/AppData/Local/Temp' : '/tmp';
const tempDir = fs.mkdtempSync(path.join(baseTemp, 'ah-agy-smoke-'));
const telemetryScript = path.join(tempDir, 'telemetry.mjs');
const telemetryFile = path.join(tempDir, 'pane.json');
const settingsFile = path.join(tempDir, 'settings.json');
const workspaceDir = '/mnt/d/Develop/AgentHarbor';

function toWindowsPath(p) {
  const m = /^\/mnt\/([a-z])\/(.*)$/i.exec(p);
  if (!m) return p;
  return `${m[1].toUpperCase()}:/${m[2]}`;
}

function tmux(args, options = {}) {
  return execFileSync('tmux', ['-u', '-L', socket, '-f', '/dev/null', ...args], {
    encoding: 'utf8',
    timeout: 15_000,
    ...options,
  }).trimEnd();
}

function capture(paneId) {
  return tmux(['capture-pane', '-p', '-t', paneId]);
}

function pasteAndSubmit(paneId, text) {
  const buf = `buf-${randomUUID().slice(0, 8)}`;
  tmux(['load-buffer', '-b', buf, '-'], { input: text });
  tmux(['paste-buffer', '-p', '-d', '-b', buf, '-t', paneId]);
}

function readTelemetry() {
  try {
    return JSON.parse(fs.readFileSync(telemetryFile, 'utf8'));
  } catch {
    return null;
  }
}

async function waitFor(label, fn, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await delay(250);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function writeSettings() {
  const scriptArg = windowsInterop ? toWindowsPath(telemetryScript) : shellQuote(telemetryScript);
  const fileArg = windowsInterop ? toWindowsPath(telemetryFile) : shellQuote(telemetryFile);
  fs.writeFileSync(
    settingsFile,
    JSON.stringify({
      title: {
        type: 'command',
        enabled: true,
        command: `node ${scriptArg} ${fileArg} - smoke-app-session`,
      },
    }, null, 2),
    'utf8',
  );
}

let createdConversationId = null;

try {
  console.log('[smoke] staging telemetry script in', tempDir);
  fs.copyFileSync(path.join(repoRoot, 'bin', 'agentharbor-antigravity-telemetry.mjs'), telemetryScript);
  writeSettings();

  const cliSettings = windowsInterop ? toWindowsPath(settingsFile) : settingsFile;
  const cmd = `WSLENV=TMUX_PANE:TERM ${shellQuote(executable)} --settings ${shellQuote(cliSettings)} --model gemini-4-hydrogen-low`;

  console.log('[smoke] starting isolated tmux session with agy...');
  const paneId = tmux(['new-session', '-d', '-P', '-F', '#{pane_id}', '-s', 'smoke', '-c', workspaceDir, '-x', '140', '-y', '40', cmd]);

  const initial = await waitFor('initial telemetry snapshot', () => {
    const t = readTelemetry();
    return t && t.agent_state === 'idle' ? t : null;
  }, 30_000);
  assert.equal(initial.paneId, paneId, 'Telemetry should carry forwarded TMUX_PANE');
  console.log('[smoke] initial telemetry received:', {
    paneId: initial.paneId,
    agent_state: initial.agent_state,
    cycle_mode: initial.cycle_mode,
    model: initial.model,
    version: initial.version,
  });

  // 1. Test Shift+Tab mode cycling
  const modeBefore = initial.cycle_mode ?? '';
  tmux(['send-keys', '-t', paneId, 'BTab']);
  const afterTab = await waitFor('cycle_mode change after Shift+Tab', () => {
    const t = readTelemetry();
    return t && (t.cycle_mode ?? '') !== modeBefore ? t : null;
  }, 10_000);
  console.log('[smoke] Shift+Tab cycled mode:', modeBefore || 'default', '->', afterTab.cycle_mode || 'default');

  // 2. Send a Cyrillic multiline prompt
  const prompt = 'Привет! Ответь ровно одним словом:\nОК';
  pasteAndSubmit(paneId, prompt);
  await waitFor('pasted prompt visible in composer', () => capture(paneId).includes('Привет!'), 10_000);
  await delay(250);
  tmux(['send-keys', '-t', paneId, 'Enter']);

  const assigned = await waitFor('conversation_id assigned and working', () => {
    const t = readTelemetry();
    return t && t.conversation_id && (t.agent_state === 'working' || t.agent_state === 'tool_use' || fs.existsSync(path.join(agyHome, 'brain', t.conversation_id, '.system_generated', 'logs', 'transcript_full.jsonl'))) ? t : null;
  }, 30_000);
  createdConversationId = assigned.conversation_id;
  console.log('[smoke] conversation_id assigned:', createdConversationId, 'state:', assigned.agent_state);

  const settled = await waitFor('turn returns to idle', () => {
    const t = readTelemetry();
    const tPath = path.join(agyHome, 'brain', createdConversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
    return t && t.conversation_id === createdConversationId && t.agent_state === 'idle' && fs.existsSync(tPath) ? t : null;
  }, 60_000);
  console.log('[smoke] turn completed, context_window:', settled.context_window ? {
    used: settled.context_window.used_percentage,
    size: settled.context_window.context_window_size,
  } : null);

  // Verify transcript_full.jsonl exists and contains our prompt
  const transcriptPath = path.join(agyHome, 'brain', createdConversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  assert.ok(fs.existsSync(transcriptPath), `Expected transcript at ${transcriptPath}`);
  const transcriptContent = fs.readFileSync(transcriptPath, 'utf8');
  assert.ok(transcriptContent.includes('Привет!'), 'Transcript should include Cyrillic prompt');
  console.log('[smoke] transcript verified:', transcriptPath, `(${transcriptContent.length} bytes)`);

  // 3. Close pane and resume exact conversation via --conversation
  tmux(['kill-pane', '-t', paneId]);
  fs.rmSync(telemetryFile, { force: true });

  const resumeCmd = `WSLENV=TMUX_PANE:TERM ${shellQuote(executable)} --settings ${shellQuote(cliSettings)} --conversation ${shellQuote(createdConversationId)}`;
  const resumedPane = tmux(['new-session', '-d', '-P', '-F', '#{pane_id}', '-s', 'smoke2', '-c', workspaceDir, '-x', '140', '-y', '40', resumeCmd]);

  const resumed = await waitFor('resumed conversation telemetry', () => {
    const t = readTelemetry();
    return t && t.conversation_id === createdConversationId ? t : null;
  }, 30_000);
  console.log('[smoke] resumed exact conversation_id:', resumed.conversation_id, 'state:', resumed.agent_state);

  // 4. Send a slow prompt and interrupt with Escape
  pasteAndSubmit(resumedPane, 'Напиши очень подробное эссе на 1000 слов об истории операционных систем.');
  await delay(250);
  tmux(['send-keys', '-t', resumedPane, 'Enter']);

  await waitFor('agent enters working state', () => {
    const t = readTelemetry();
    return t && (t.agent_state === 'working' || t.agent_state === 'tool_use') ? t : null;
  }, 20_000);
  console.log('[smoke] agent working, sending Escape to abort...');
  tmux(['send-keys', '-t', resumedPane, 'Escape']);

  const afterAbort = await waitFor('agent returns to idle after Escape', () => {
    const t = readTelemetry();
    return t && t.agent_state === 'idle' ? t : null;
  }, 20_000);
  console.log('[smoke] abort confirmed, state:', afterAbort.agent_state);

  console.log('[smoke] ALL LIVE AGY TMUX SCENARIOS PASSED!');
} catch (error) {
  console.error('[smoke] FAILED:', error);
  try {
    const panes = tmux(['list-panes', '-a', '-F', '#{pane_id}']).split('\n').filter(Boolean);
    for (const p of panes) {
      console.error(`--- CAPTURE ${p} ---\n${capture(p)}\n--- END ---`);
    }
  } catch {
    // Ignore capture error.
  }
  process.exitCode = 1;
} finally {
  try {
    tmux(['kill-server']);
  } catch {
    // Server may already be stopped.
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
}
